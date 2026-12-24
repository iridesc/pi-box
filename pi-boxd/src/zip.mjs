// 只读极简 zip 读取器（票 #510）：zip 字节 → [{ path, data: Buffer }]
//
// 为什么手写而不引 zip 依赖：
//   唯一消费方是「上传 skill 包」（#511 / #512），只需要读出未压缩的文件内容；
//   stored / deflate 覆盖绝大多数真实 zip，node:zlib 的 inflateRawSync 已在依赖链内
//   （compress.mjs / sse.mjs / static.mjs 都用过），零新依赖即可闭环。
//
// 解压限额在解压阶段就强制（防 zip bomb）：
//   1. 中央目录阶段（还没有任何解压发生）先做条目数 / 单条目 / 总字节预检；
//   2. inflate 时再用 maxOutputLength 二次封顶——防「中央目录谎报小尺寸、实际数据很大」。
//
// 结构解析走 EOCD → 中央目录 → local file header（AC-3），不顺序扫描 local header：
//   中央目录永远保存真实尺寸，因此数据描述符（PK\x07\x08，尺寸推迟到数据之后）
//   天然不需要解析；local header 只用来定位数据起始偏移（30 + name + extra）。
import { inflateRawSync } from "node:zlib";

// 限额与 skills.mjs 对齐：MAX_SKILL_BYTES / MAX_TOTAL_BYTES 同值；
// MAX_FILES 是「附加文件」上限，加 SKILL.md 本身，一个 skill 包最多 65 个文件。
const MAX_ENTRIES = 65;
const MAX_ENTRY_BYTES = 256 * 1024;
const MAX_TOTAL_BYTES = 1024 * 1024;

const SIG_LOCAL = 0x04034b50; // PK\x03\x04
const SIG_CENTRAL = 0x02014b50; // PK\x01\x02
const SIG_EOCD = 0x06054b50; // PK\x05\x06

const METHOD_STORED = 0;
const METHOD_DEFLATE = 8;
const FLAG_ENCRYPTED = 0x0001;

// 路径口径对齐 skills.mjs 的 normalizeSkillRelativePath（AC-5）：
// `\` 先归一化为 `/`，拒绝绝对路径、`.` / `..` / 空段、[A-Za-z0-9._/-] 之外的字符。
// 不复用那边的「SKILL.md 请走 content 字段」——那是上传接口的业务规则，不属于通用 zip 读取器。
const RELATIVE_PATH_RE = /^[A-Za-z0-9._/-]+$/;

function requireBytes(buffer, offset, length, what) {
  if (offset + length > buffer.length) throw new Error(`zip 损坏：${what} 超出文件边界`);
}

function normalizeEntryPath(name) {
  const normalized = name.replace(/\\/g, "/");
  if (!normalized || normalized.startsWith("/")) throw new Error(`zip 条目路径不安全：${name}`);
  if (!RELATIVE_PATH_RE.test(normalized)) throw new Error(`zip 条目路径含非法字符：${name}`);
  if (normalized.split("/").some((s) => s === "" || s === "." || s === "..")) {
    throw new Error(`zip 条目路径不能包含 . / .. / 空段：${name}`);
  }
  return normalized;
}

/** EOCD 固定在文件尾（22 字节 + 可变 comment），从尾部倒着找第一个 PK\x05\x06。 */
function findEocd(buffer) {
  for (let p = buffer.length - 22; p >= 0; p--) {
    if (buffer.readUInt32LE(p) !== SIG_EOCD) continue;
    const commentLen = buffer.readUInt16LE(p + 20);
    if (p + 22 + commentLen <= buffer.length) return p;
  }
  throw new Error("不是有效的 zip 文件：找不到 EOCD（PK\\x05\\x06）");
}

/**
 * 中央目录阶段：校验 + 限额 + 路径安全全部在这里完成（AC-4 / AC-5），
 * 任何一项违规都在解压发生之前抛出，条目数据一个字节都不会被解开。
 */
function parseCentralDirectory(buffer, cdOffset, entryCount) {
  if (entryCount > MAX_ENTRIES) {
    throw new Error(`zip 条目过多：${entryCount} 个（最多 ${MAX_ENTRIES} 个）`);
  }
  const plans = [];
  let totalUncompressed = 0;
  let offset = cdOffset;
  for (let i = 0; i < entryCount; i++) {
    requireBytes(buffer, offset, 46, `中央目录条目 ${i}`);
    if (buffer.readUInt32LE(offset) !== SIG_CENTRAL) {
      throw new Error(`zip 损坏：中央目录条目 ${i} 签名不是 PK\\x01\\x02`);
    }
    const flags = buffer.readUInt16LE(offset + 8);
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const uncompressedSize = buffer.readUInt32LE(offset + 24);
    const nameLen = buffer.readUInt16LE(offset + 28);
    const extraLen = buffer.readUInt16LE(offset + 30);
    const commentLen = buffer.readUInt16LE(offset + 32);
    const localHeaderOffset = buffer.readUInt32LE(offset + 42);
    requireBytes(buffer, offset + 46, nameLen + extraLen + commentLen, `中央目录条目 ${i} 变长字段`);
    const rawName = buffer.toString("utf8", offset + 46, offset + 46 + nameLen);

    if (flags & FLAG_ENCRYPTED) throw new Error(`不支持加密的 zip 条目：${rawName}`);
    if (method !== METHOD_STORED && method !== METHOD_DEFLATE) {
      throw new Error(`不支持的压缩方法 ${method}：${rawName}（只支持 0=stored / 8=deflate）`);
    }

    // 目录条目（名字以 `/` 结尾）不进入输出：目录由 #511 落盘时按文件路径隐式创建，
    // 这里只负责文件内容；但目录条目仍计入条目数上限，防止空目录灌量。
    const isDirectory = rawName.endsWith("/");
    const path = normalizeEntryPath(isDirectory ? rawName.slice(0, -1) : rawName);

    if (uncompressedSize > MAX_ENTRY_BYTES) {
      throw new Error(`${path} 解压后超过 ${MAX_ENTRY_BYTES / 1024}KB 上限`);
    }
    totalUncompressed += uncompressedSize;
    if (totalUncompressed > MAX_TOTAL_BYTES) {
      throw new Error(`zip 总解压量超过 ${MAX_TOTAL_BYTES / 1024}KB 上限`);
    }

    if (!isDirectory) {
      plans.push({ path, method, compressedSize, uncompressedSize, localHeaderOffset });
    }
    offset += 46 + nameLen + extraLen + commentLen;
  }
  return plans;
}

function extractEntry(buffer, plan) {
  const { localHeaderOffset, path } = plan;
  requireBytes(buffer, localHeaderOffset, 30, "local file header");
  if (buffer.readUInt32LE(localHeaderOffset) !== SIG_LOCAL) {
    throw new Error(`zip 损坏：${path} 的 local file header 签名不是 PK\\x03\\x04`);
  }
  const nameLen = buffer.readUInt16LE(localHeaderOffset + 26);
  const extraLen = buffer.readUInt16LE(localHeaderOffset + 28);
  const dataStart = localHeaderOffset + 30 + nameLen + extraLen;
  requireBytes(buffer, dataStart, plan.compressedSize, `${path} 的压缩数据`);
  const raw = buffer.subarray(dataStart, dataStart + plan.compressedSize);

  if (plan.method === METHOD_STORED) {
    // stored 不压缩：两个尺寸必须一致，不一致说明中央目录或数据已损坏
    if (plan.compressedSize !== plan.uncompressedSize) {
      throw new Error(`zip 损坏：${path} stored 条目压缩尺寸与解压尺寸不一致`);
    }
    return Buffer.from(raw);
  }

  // maxOutputLength 以中央目录声明值为上限：中央目录谎报小尺寸时，
  // inflate 到这里就会被 zlib 拒绝（ERR_BUFFER_TOO_LARGE），不会真的解出大对象。
  let data;
  try {
    data = inflateRawSync(raw, { maxOutputLength: plan.uncompressedSize });
  } catch (error) {
    throw new Error(`zip 条目 ${path} 解压失败：${error.message}`);
  }
  if (data.length !== plan.uncompressedSize) {
    throw new Error(`zip 损坏：${path} 解压尺寸与中央目录声明不一致`);
  }
  return data;
}

/**
 * 读取 zip 字节流，返回 [{ path, data: Buffer }]（按中央目录顺序）。
 * 目录条目不进入结果；加密 / 不支持的压缩方法 / 路径不安全 / 超限 / 非 zip 输入一律抛错。
 */
export function readZip(buffer) {
  if (!Buffer.isBuffer(buffer)) throw new Error("readZip 只接受 Buffer 输入");
  const eocd = findEocd(buffer); // AC-6：非 zip 字节在这里就报错，不会返回空数组
  const entryCount = buffer.readUInt16LE(eocd + 10);
  const cdSize = buffer.readUInt32LE(eocd + 12);
  const cdOffset = buffer.readUInt32LE(eocd + 16);
  if (entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new Error("不支持 zip64");
  }
  const plans = parseCentralDirectory(buffer, cdOffset, entryCount);
  return plans.map((plan) => ({ path: plan.path, data: extractEntry(buffer, plan) }));
}