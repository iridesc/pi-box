// 项目包读写与 manifest 编解码测试（票 #603 / spec #602）
// 全部为纯内存字节层测试：不创建目录、不碰文件系统、不碰生产数据目录与 8790（AC-6）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import {
  assertSafePackagePath,
  buildProjectZip,
  readProjectZip,
  encodeManifest,
  decodeManifest,
  readProjectPackage,
} from "../src/project-package.mjs";

/** 从 zip 字节的中央目录提取 [{ name, method }]，用于观测写入侧选定的压缩方式。 */
function centralDirectory(zip) {
  let eocd = -1;
  for (let p = zip.length - 22; p >= 0; p--) {
    if (zip.readUInt32LE(p) === 0x06054b50) {
      eocd = p;
      break;
    }
  }
  assert.notEqual(eocd, -1, "测试包必须含 EOCD");
  const count = zip.readUInt16LE(eocd + 10);
  const cdOffset = zip.readUInt32LE(eocd + 16);
  const out = [];
  let offset = cdOffset;
  for (let i = 0; i < count; i++) {
    const method = zip.readUInt16LE(offset + 10);
    const nameLen = zip.readUInt16LE(offset + 28);
    out.push({ name: zip.toString("utf8", offset + 46, offset + 46 + nameLen), method });
    offset += 46 + nameLen + zip.readUInt16LE(offset + 30) + zip.readUInt16LE(offset + 32);
  }
  return out;
}

/** 手写一个最小 zip（只有中央目录可定制外部属性 / flags），用于符号链接与加密条目测试。 */
function buildHandmadeZip({ name, data, method = 0, flags = 0, externalAttrs = (0o100644 << 16) >>> 0 }) {
  const nameBuf = Buffer.from(name, "utf8");
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(flags, 6);
  local.writeUInt16LE(method, 8);
  local.writeUInt32LE(0, 14); // crc：本用例不校验 crc 路径
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(nameBuf.length, 26);
  const record = Buffer.alloc(46);
  record.writeUInt32LE(0x02014b50, 0);
  record.writeUInt16LE((3 << 8) | 20, 4);
  record.writeUInt16LE(20, 6);
  record.writeUInt16LE(flags, 8);
  record.writeUInt16LE(method, 10);
  record.writeUInt32LE(0, 16);
  record.writeUInt32LE(data.length, 20);
  record.writeUInt32LE(data.length, 24);
  record.writeUInt16LE(nameBuf.length, 28);
  record.writeUInt32LE(externalAttrs, 38);
  record.writeUInt32LE(30, 42);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  const body = Buffer.concat([local, nameBuf, data, record, nameBuf]);
  eocd.writeUInt32LE(46 + nameBuf.length, 12);
  eocd.writeUInt32LE(local.length + nameBuf.length + data.length, 16);
  return Buffer.concat([body, eocd]);
}

const VALID_MANIFEST = {
  format: "pi-box-project",
  version: 1,
  exportedAt: "2026-12-25T20:00:00.000Z",
  project: "代码审计流水线",
  counts: { assistant: 1, agents: 3, reportGroups: 2 },
  files: [
    { path: "docs/design.md", bytes: 128 },
    { path: "文档/说明.txt", bytes: 3 },
  ],
};

// ── AC-2：ZIP 往返保真 ───────────────────────────────────────────────────

test("多条目往返：名称与字节内容逐个相等（含二进制与中文文件名）", () => {
  const entries = [
    { name: "README.md", data: Buffer.from("# 项目包\n\n说明文本".repeat(50)) },
    { name: "文档/设计说明.md", data: Buffer.from("中文文件名与内容") },
    { name: "assets/blob.bin", data: randomBytes(5000) },
    { name: "empty.txt", data: Buffer.alloc(0) },
    { name: "nested/deep/dir/file.txt", data: Buffer.from("deep") },
  ];
  const result = readProjectZip(buildProjectZip(entries));
  assert.equal(result.length, entries.length);
  for (const [i, entry] of entries.entries()) {
    assert.equal(result[i].path, entry.name);
    assert.ok(Buffer.isBuffer(result[i].data));
    assert.deepEqual(result[i].data, entry.data, `条目 ${entry.name} 内容不一致`);
  }
});

test("可压缩内容用 deflate，压不小的内容回落 store，两种都能读回", () => {
  const compressible = Buffer.from("x".repeat(20_000));
  const incompressible = randomBytes(4096);
  const entries = [
    { name: "compressible.txt", data: compressible },
    { name: "incompressible.bin", data: incompressible },
    { name: "empty.txt", data: Buffer.alloc(0) }, // 空文件也回落 store
  ];
  const zip = buildProjectZip(entries);
  const methods = Object.fromEntries(centralDirectory(zip).map((e) => [e.name, e.method]));
  assert.equal(methods["compressible.txt"], 8, "可压缩内容应选 deflate");
  assert.equal(methods["incompressible.bin"], 0, "不可压缩内容应回落 store");
  assert.equal(methods["empty.txt"], 0, "空文件应回落 store");

  const result = readProjectZip(zip);
  assert.deepEqual(result[0].data, compressible);
  assert.deepEqual(result[1].data, incompressible);
  assert.deepEqual(result[2].data, Buffer.alloc(0));
});

test("store 条目数据被改动一个字节时 CRC32 校验报错", () => {
  const data = randomBytes(64);
  const zip = buildProjectZip([{ name: "x.bin", data }]);
  zip[30 + "x.bin".length] ^= 0xff; // 单条目布局确定：30 字节 local header + 文件名后即数据
  assert.throws(() => readProjectZip(zip), /CRC32 mismatch/);
});

test("目录条目被写入侧拒绝：目录结构只能由文件路径表达", () => {
  assert.throws(() => buildProjectZip([{ name: "docs/", data: Buffer.alloc(0) }]), /empty segments/);
});

test("EOCD 中央目录尺寸与偏移不自洽时抛错（回归：写入侧 cdSize 算错）", () => {
  const zip = buildProjectZip([{ name: "a.txt", data: Buffer.from("a") }]);
  // 找到 EOCD，篡改中央目录尺寸（offset 12）
  const eocdPos = zip.length - 22;
  zip.writeUInt32LE(zip.readUInt32LE(eocdPos + 12) + 1, eocdPos + 12);
  assert.throws(() => readProjectZip(zip), /inconsistent/);
});

test("读取侧跳过手造 zip 里的目录条目（不计入结果）", () => {
  const zip = buildHandmadeZip({ name: "docs/", data: Buffer.alloc(0) });
  // 目录条目内容为空且无文件：读取结果应为空数组而不是报错
  assert.deepEqual(readProjectZip(zip), []);
});

// ── AC-3：manifest 编解码 ────────────────────────────────────────────────

test("manifest 编解码往返：字段逐项相等", () => {
  const text = encodeManifest(VALID_MANIFEST);
  assert.deepEqual(decodeManifest(text), VALID_MANIFEST);
});

test("整包往返：manifest 与文件条目一起保真", () => {
  const fileEntries = [
    { name: "docs/design.md", data: Buffer.from("# design") },
    { name: "文档/说明.txt", data: Buffer.from("说明") },
  ];
  const zip = buildProjectZip([
    { name: "manifest.json", data: Buffer.from(encodeManifest(VALID_MANIFEST)) },
    ...fileEntries,
  ]);
  const { manifest, entries } = readProjectPackage(zip);
  assert.deepEqual(manifest, VALID_MANIFEST);
  assert.equal(entries.length, fileEntries.length);
  for (const [i, entry] of fileEntries.entries()) {
    assert.equal(entries[i].path, entry.name);
    assert.deepEqual(entries[i].data, entry.data);
  }
});

// ── AC-4：路径安全纯函数 ─────────────────────────────────────────────────

test("拒绝绝对路径、.. / . / 空段与符号链接逃逸的词法通道", () => {
  const bad = [
    ["/etc/passwd", /must not be absolute/],
    ["../evil.txt", /must not contain/],
    ["a/../b.txt", /must not contain/],
    ["files/../../etc/shadow", /must not contain/], // 符号链接逃逸的词法通道之一
    ["a/./b.txt", /must not contain/],
    ["a//b.txt", /empty segments/],
    ["", /must not be empty/],
    [null, /must not be empty/],
    [42, /must not be empty/],
  ];
  for (const [input, pattern] of bad) {
    assert.throws(() => assertSafePackagePath(input), pattern, `应拒绝：${String(input)}`);
  }
});

test("反斜杠先归一化为 / 再判定；合法相对路径原样通过", () => {
  assert.equal(assertSafePackagePath("a\\b.txt"), "a/b.txt");
  assert.equal(assertSafePackagePath("docs/design.md"), "docs/design.md");
  assert.equal(assertSafePackagePath("文档/说明.txt"), "文档/说明.txt");
  assert.throws(() => assertSafePackagePath("sub\\..\\x.txt"), /must not contain/);
});

test("读取侧拒收 zip 内声明为符号链接的条目", () => {
  const zip = buildHandmadeZip({
    name: "link.txt",
    data: Buffer.from("target"),
    externalAttrs: (0o120777 << 16) >>> 0,
  });
  assert.throws(() => readProjectZip(zip), /Symlink entries are not supported in zip: link\.txt/);
});

// ── AC-5：版本闸门与结构错误 ─────────────────────────────────────────────

test("version 不是 1 / format 不对 / 缺字段都抛可读中文错误", () => {
  assert.throws(
    () => decodeManifest(JSON.stringify({ ...VALID_MANIFEST, version: 2 })),
    /Unsupported project package version: expected version 1, got 2/,
  );
  assert.throws(
    () => decodeManifest(JSON.stringify({ ...VALID_MANIFEST, format: "other-format" })),
    /format mismatch: expected pi-box-project/,
  );
  assert.throws(() => decodeManifest(JSON.stringify({ ...VALID_MANIFEST, project: undefined })), /is missing project/);
  assert.throws(
    () => decodeManifest(JSON.stringify({ ...VALID_MANIFEST, counts: { assistant: 1 } })),
    /counts\.agents must be a non-negative integer/,
  );
});

test("manifest 缺失 / 非法 JSON / 空输入抛错，不返回半成品", () => {
  assert.throws(() => decodeManifest(""), /is missing manifest\.json/);
  assert.throws(() => decodeManifest(null), /is missing manifest\.json/);
  assert.throws(() => decodeManifest("{ not json"), /not valid JSON/);
});

test("包里缺 manifest.json 时 readProjectPackage 抛错", () => {
  const zip = buildProjectZip([{ name: "project.json", data: Buffer.from("{}") }]);
  assert.throws(() => readProjectPackage(zip), /is missing manifest\.json/);
});

test("ZIP 结构错误（非 zip / 坏签名 / 加密 / zip64）抛可读中文错误", () => {
  assert.throws(() => readProjectZip(Buffer.from("not a zip at all")), /Not a valid zip file/);
  assert.throws(() => readProjectZip(Buffer.alloc(0)), /Not a valid zip file/);
  assert.throws(() => readProjectZip("PK\u0003\u0004"), /only accepts Buffer/);
  assert.throws(
    () => readProjectZip(buildHandmadeZip({ name: "secret.txt", data: Buffer.from("a"), flags: 0x0001 })),
    /Encrypted project package entries are not supported/,
  );
  const eocdOnly = Buffer.alloc(22);
  eocdOnly.writeUInt32LE(0x06054b50, 0);
  eocdOnly.writeUInt16LE(0xffff, 10);
  assert.throws(() => readProjectZip(eocdOnly), /zip64 project packages are not supported/);
});

test("manifest 含未知字段时编解码都拒绝（version 1 schema 冻结）", () => {
  const dirty = { ...VALID_MANIFEST, sessions: 42 };
  assert.throws(() => encodeManifest(dirty), /unknown field: sessions/);
  assert.throws(() => decodeManifest(JSON.stringify(dirty)), /unknown field: sessions/);
});