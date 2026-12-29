// 项目包（ZIP）读写与 manifest 编解码（票 #603，纯逻辑；spec #602）
//
// 为什么手写而不引 zip 依赖（AC-1）：
//   与 src/zip.mjs（skill 上传的只读读取器）同一口径——node:zlib 已在依赖链内，
//   零新依赖即可闭环；项目包需要写入，所以这里同时实现 local header / 中央目录 /
//   EOCD 的生成与解析，并按标准 ZIP 格式写入 CRC32。
//
// 与 zip.mjs 的差异（都是有意为之）：
//   - 不设条目数 / 字节限额：限额属于「导入路由」的上传策略（后续票），
//     本模块是纯字节层，不猜消费方的配额；
//   - 允许中文等非 ASCII 文件名（skill 路径白名单是上传接口的业务规则）：
//     文件名一律按 UTF-8 编码并置 general purpose flag 位 11（0x0800）。
//
// 路径安全（AC-4）：assertSafePackagePath 是纯词法校验——绝对路径、`..` / `.` /
// 空段一律拒绝；符号链接逃逸的两条词法通道（绝对路径、`..` 段）因此被同一函数挡住。
// 文件系统层面的符号链接（realpath 口径）由导入路由走既有路径守卫，不在本模块。
// 读取侧另拒绝 zip 内声明为符号链接的条目（unix mode 0o120000，外部属性高位），
// 这类条目落盘即逃逸，结构层直接拒收。
import { deflateRawSync, inflateRawSync } from "node:zlib";

export const PACKAGE_FORMAT = "pi-box-project";
export const PACKAGE_VERSION = 1;
export const MANIFEST_PATH = "manifest.json";

const METHOD_STORED = 0;
const METHOD_DEFLATE = 8;
const SIG_LOCAL = 0x04034b50; // PK\x03\x04
const SIG_CENTRAL = 0x02014b50; // PK\x01\x02
const SIG_EOCD = 0x06054b50; // PK\x05\x06
const FLAG_UTF8_NAME = 0x0800; // general purpose bit 11：文件名按 UTF-8 编码
const FLAG_ENCRYPTED = 0x0001;
const ZIP64_LIMIT = 0xffffffff; // 本模块不写 zip64：任何维度越界都显式报错
// 固定 DOS 时间戳 1980-01-01 00:00：包内容可复现，读取侧不消费时间
const DOS_TIME = 0;
const DOS_DATE = 0x21; // (1980-1980)<<9 | 1<<5 | 1
const MODE_FILE = (0o100644 << 16) >>> 0; // 外部属性高位 = unix mode：普通文件（>>> 0 转无符号）

// ── CRC32（标准多项式 0xEDB88320，反射实现） ────────────────────────────

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? (0xedb88320 ^ (c >>> 1)) >>> 0 : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = (CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)) >>> 0;
  }
  return (c ^ 0xffffffff) >>> 0;
}

// ── 路径安全（AC-4：纯函数） ─────────────────────────────────────────────

/**
 * 项目包内相对路径校验：`\` 先归一化为 `/`，拒绝绝对路径与 `.` / `..` / 空段。
 * 合法路径原样（归一化后）返回。不含字符白名单：中文文件名是合法的项目包内容。
 */
export function assertSafePackagePath(rawPath) {
  if (typeof rawPath !== "string" || rawPath === "") {
    throw new Error("Path inside project package must not be empty");
  }
  const normalized = rawPath.replace(/\\/g, "/");
  if (normalized.startsWith("/")) {
    throw new Error(`Path inside project package must not be absolute: ${rawPath}`);
  }
  if (normalized.split("/").some((seg) => seg === "" || seg === "." || seg === "..")) {
    throw new Error(`Path inside project package must not contain . / .. / empty segments: ${rawPath}`);
  }
  return normalized;
}

// ── ZIP 写入（AC-1 / AC-2） ──────────────────────────────────────────────

/**
 * entries: [{ name, data: Buffer }]（只支持文件条目，目录结构由文件路径隐式表达）。
 * 可压缩内容用 deflate；压不小（含空文件）回落 store（AC-2）。
 * 返回完整 zip Buffer：local headers + 中央目录 + EOCD，CRC32 按标准写入。
 */
export function buildProjectZip(entries) {
  if (!Array.isArray(entries)) throw new Error("buildProjectZip only accepts an array of entries");
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const [index, entry] of entries.entries()) {
    const name = Buffer.from(assertSafePackagePath(entry?.name), "utf8");
    if (!Buffer.isBuffer(entry?.data)) {
      throw new Error(`data of entry ${index} must be a Buffer: ${String(entry?.name)}`);
    }
    const data = entry.data;
    const deflated = deflateRawSync(data);
    const useDeflate = deflated.length < data.length;
    const diskData = useDeflate ? deflated : data;
    const crc = crc32(data);
    if (name.length > ZIP64_LIMIT || data.length > ZIP64_LIMIT) {
      throw new Error(`Entry ${index} exceeds the zip32 limit (this module does not write zip64)`);
    }

    const local = Buffer.alloc(30);
    local.writeUInt32LE(SIG_LOCAL, 0);
    local.writeUInt16LE(20, 4); // version needed：2.0
    local.writeUInt16LE(FLAG_UTF8_NAME, 6);
    local.writeUInt16LE(useDeflate ? METHOD_DEFLATE : METHOD_STORED, 8);
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(diskData.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    chunks.push(local, name, diskData);

    central.push({ name, method: useDeflate ? METHOD_DEFLATE : METHOD_STORED, crc, compressedSize: diskData.length, uncompressedSize: data.length, localHeaderOffset: offset });
    offset += local.length + name.length + diskData.length;
  }
  if (entries.length > 0xffff || offset > ZIP64_LIMIT) {
    throw new Error("Project package exceeds the zip32 limit (this module does not write zip64)");
  }

  const centralStart = offset;
  for (const entry of central) {
    const record = Buffer.alloc(46);
    record.writeUInt32LE(SIG_CENTRAL, 0);
    record.writeUInt16LE((3 << 8) | 20, 4); // version made by：UNIX，2.0（外部属性按 unix mode 解释）
    record.writeUInt16LE(20, 6);
    record.writeUInt16LE(FLAG_UTF8_NAME, 8);
    record.writeUInt16LE(entry.method, 10);
    record.writeUInt16LE(DOS_TIME, 12);
    record.writeUInt16LE(DOS_DATE, 14);
    record.writeUInt32LE(entry.crc, 16);
    record.writeUInt32LE(entry.compressedSize, 20);
    record.writeUInt32LE(entry.uncompressedSize, 24);
    record.writeUInt16LE(entry.name.length, 28);
    record.writeUInt32LE(MODE_FILE, 38);
    record.writeUInt32LE(entry.localHeaderOffset, 42);
    chunks.push(record, entry.name);
    offset += record.length + entry.name.length;
  }

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(SIG_EOCD, 0);
  eocd.writeUInt16LE(central.length, 8);
  eocd.writeUInt16LE(central.length, 10);
  eocd.writeUInt32LE(offset - centralStart, 12);
  eocd.writeUInt32LE(centralStart, 16);
  chunks.push(eocd);
  return Buffer.concat(chunks);
}

// ── ZIP 读取（AC-2 / AC-5） ──────────────────────────────────────────────

function requireBytes(buffer, offset, length, what) {
  if (offset + length > buffer.length) throw new Error(`Corrupted zip: ${what} exceeds the file bounds`);
}

/** EOCD 固定在文件尾（22 字节 + 可变 comment），从尾部倒着找第一个 PK\x05\x06。 */
function findEocd(buffer) {
  for (let p = buffer.length - 22; p >= 0; p--) {
    if (buffer.readUInt32LE(p) !== SIG_EOCD) continue;
    const commentLen = buffer.readUInt16LE(p + 20);
    if (p + 22 + commentLen <= buffer.length) return p;
  }
  throw new Error("Not a valid zip file: EOCD not found (PK\\x05\\x06)");
}

/** 外部属性高位是 unix mode；0o120000 为符号链接——落盘即逃逸，结构层拒收。 */
function assertNotSymlink(externalAttrs, path) {
  if (((externalAttrs >>> 16) & 0xf000) === 0xa000) {
    throw new Error(`Symlink entries are not supported in zip: ${path}`);
  }
}

/**
 * 读取项目包 zip 字节，返回 [{ path, data: Buffer }]（按中央目录顺序）。
 * 目录条目（名字以 `/` 结尾）不进入结果；CRC32 校验不符 / 加密 / 符号链接条目 /
 * 非 zip 输入一律抛可读中文错误，不返回半成品（AC-5）。
 */
export function readProjectZip(buffer) {
  if (!Buffer.isBuffer(buffer)) throw new Error("readProjectZip only accepts Buffer input");
  const eocd = findEocd(buffer);
  const entryCount = buffer.readUInt16LE(eocd + 10);
  const cdSize = buffer.readUInt32LE(eocd + 12);
  const cdOffset = buffer.readUInt32LE(eocd + 16);
  if (entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new Error("zip64 project packages are not supported");
  }
  // 中央目录尺寸 / 偏移必须与 EOCD 位置自洽：防写入侧尺寸算错、手工包谎报范围
  if (cdOffset + cdSize !== eocd) {
    throw new Error("Corrupted zip: central directory size / offset inconsistent with EOCD");
  }

  const results = [];
  let offset = cdOffset;
  for (let i = 0; i < entryCount; i++) {
    requireBytes(buffer, offset, 46, `central directory entry ${i}`);
    if (buffer.readUInt32LE(offset) !== SIG_CENTRAL) {
      throw new Error(`Corrupted zip: central directory entry ${i} signature is not PK\\x01\\x02`);
    }
    const flags = buffer.readUInt16LE(offset + 8);
    const method = buffer.readUInt16LE(offset + 10);
    const crc = buffer.readUInt32LE(offset + 16);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const uncompressedSize = buffer.readUInt32LE(offset + 24);
    const nameLen = buffer.readUInt16LE(offset + 28);
    const extraLen = buffer.readUInt16LE(offset + 30);
    const commentLen = buffer.readUInt16LE(offset + 32);
    const externalAttrs = buffer.readUInt32LE(offset + 38);
    const localHeaderOffset = buffer.readUInt32LE(offset + 42);
    requireBytes(buffer, offset + 46, nameLen + extraLen + commentLen, `variable-length fields of central directory entry ${i}`);
    const rawName = buffer.toString("utf8", offset + 46, offset + 46 + nameLen);

    if (flags & FLAG_ENCRYPTED) throw new Error(`Encrypted project package entries are not supported: ${rawName}`);
    if (method !== METHOD_STORED && method !== METHOD_DEFLATE) {
      throw new Error(`Unsupported compression method ${method}: ${rawName} (only 0=stored / 8=deflate supported)`);
    }

    // 目录条目（名字以 `/` 结尾）不进入结果：目录结构由文件路径隐式表达
    const isDirectory = rawName.endsWith("/");
    const path = assertSafePackagePath(isDirectory ? rawName.slice(0, -1) : rawName);
    assertNotSymlink(externalAttrs, path);

    if (!isDirectory) {
      requireBytes(buffer, localHeaderOffset, 30, "local file header");
      if (buffer.readUInt32LE(localHeaderOffset) !== SIG_LOCAL) {
        throw new Error(`Corrupted zip: local file header signature of ${path} is not PK\\x03\\x04`);
      }
      const localNameLen = buffer.readUInt16LE(localHeaderOffset + 26);
      const localExtraLen = buffer.readUInt16LE(localHeaderOffset + 28);
      const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
      requireBytes(buffer, dataStart, compressedSize, `compressed data of ${path}`);
      const raw = buffer.subarray(dataStart, dataStart + compressedSize);

      let data;
      if (method === METHOD_STORED) {
        if (compressedSize !== uncompressedSize) {
          throw new Error(`Corrupted zip: stored entry of ${path} has compressed size different from uncompressed size`);
        }
        data = Buffer.from(raw);
      } else {
        // maxOutputLength 以中央目录声明值为上限：谎报大尺寸时 inflate 直接被拒
        try {
          data = inflateRawSync(raw, { maxOutputLength: uncompressedSize });
        } catch (error) {
          throw new Error(`zip entry ${path} failed to decompress: ${error.message}`);
        }
        if (data.length !== uncompressedSize) {
          throw new Error(`Corrupted zip: decompressed size of ${path} differs from the central directory`);
        }
      }
      if (crc32(data) !== crc) {
        throw new Error(`Corrupted zip: CRC32 mismatch for ${path}`);
      }
      results.push({ path, data });
    }
    offset += 46 + nameLen + extraLen + commentLen;
  }
  return results;
}

// ── manifest 编解码（AC-3 / AC-5） ───────────────────────────────────────

// manifest schema（version 1 冻结；新增字段属于 version 2）：
// { format, version, exportedAt, project, counts: { assistant, agents, reportGroups },
//   files: [{ path, bytes }] }
const COUNT_KEYS = ["assistant", "agents", "reportGroups"];

function requireShape(manifest) {
  if (manifest === null || typeof manifest !== "object" || Array.isArray(manifest)) {
    throw new Error("manifest.json must be a JSON object");
  }
  const known = new Set(["format", "version", "exportedAt", "project", "counts", "files"]);
  for (const key of Object.keys(manifest)) {
    if (!known.has(key)) throw new Error(`manifest.json has unknown field: ${key}`);
  }
  if (manifest.format !== PACKAGE_FORMAT) {
    throw new Error(`Project package format mismatch: expected ${PACKAGE_FORMAT}, got ${JSON.stringify(manifest.format)}`);
  }
  if (manifest.version !== PACKAGE_VERSION) {
    throw new Error(`Unsupported project package version: expected version ${PACKAGE_VERSION}, got ${JSON.stringify(manifest.version)}`);
  }
  if (typeof manifest.exportedAt !== "string" || manifest.exportedAt === "") {
    throw new Error("manifest.json is missing exportedAt");
  }
  if (typeof manifest.project !== "string" || manifest.project === "") {
    throw new Error("manifest.json is missing project");
  }
  if (manifest.counts === null || typeof manifest.counts !== "object" || Array.isArray(manifest.counts)) {
    throw new Error("manifest.json is missing counts");
  }
  for (const key of COUNT_KEYS) {
    const value = manifest.counts[key];
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new Error(`manifest.json counts.${key} must be a non-negative integer, got ${JSON.stringify(value)}`);
    }
  }
  if (!Array.isArray(manifest.files)) throw new Error("manifest.json is missing files");
  for (const [index, file] of manifest.files.entries()) {
    if (file === null || typeof file !== "object" || Array.isArray(file)) {
      throw new Error(`manifest.json files[${index}] must be an object`);
    }
    if (Object.keys(file).length !== 2) {
      throw new Error(`manifest.json files[${index}] may only contain the fields path and bytes`);
    }
    assertSafePackagePath(file.path);
    if (!Number.isSafeInteger(file.bytes) || file.bytes < 0) {
      throw new Error(`manifest.json files[${index}].bytes must be a non-negative integer`);
    }
  }
}

/** manifest 对象 → JSON 字符串（入口严格校验，非法形状不落盘）。 */
export function encodeManifest(manifest) {
  requireShape(manifest);
  return JSON.stringify(manifest);
}

/**
 * manifest.json 文本 → 对象。缺失 / 非法 JSON / format 不对 / version 不是 1 /
 * 字段缺失一律抛可读中文错误（AC-5），不返回半成品。
 */
export function decodeManifest(text) {
  if (typeof text !== "string" || text.trim() === "") {
    throw new Error("Project package is missing manifest.json");
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("manifest.json is not valid JSON");
  }
  requireShape(parsed);
  return parsed;
}

/**
 * 项目包 zip 字节 → { manifest, entries }：entries 是不含 manifest.json 的
 * [{ path, data }]。manifest 缺失或版本闸门不过时抛错，不返回半成品（AC-5）。
 */
export function readProjectPackage(buffer) {
  const entries = readProjectZip(buffer);
  const manifestEntry = entries.find((entry) => entry.path === MANIFEST_PATH);
  if (!manifestEntry) throw new Error(`Project package is missing ${MANIFEST_PATH}`);
  const manifest = decodeManifest(manifestEntry.data.toString("utf8"));
  return { manifest, entries: entries.filter((entry) => entry.path !== MANIFEST_PATH) };
}