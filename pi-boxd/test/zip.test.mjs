// zip 读取器测试（票 #510）：手写 zip 字节构造，不引第三方 zip 库（issue 备注要求）
import { test } from "node:test";
import assert from "node:assert/strict";
import { deflateRawSync } from "node:zlib";
import { readZip } from "../src/zip.mjs";

const MAX_ENTRIES = 65;
const MAX_ENTRY_BYTES = 256 * 1024;
const MAX_TOTAL_BYTES = 1024 * 1024;

/**
 * 手写一个合法 zip（只有 local header + 中央目录 + EOCD，无 extra / comment）。
 * entries: [{ name, diskData, uncompressedSize, method=0, flags=0, localSizesZero=false }]
 *   localSizesZero=true 时 local header 里的尺寸写 0，并追加数据描述符（PK\x07\x08），
 *   模拟流式写入的 zip：真实尺寸只在中央目录里。
 * centralOrder: 可选，中央目录条目的输出顺序（默认按 entries 顺序）。
 */
function buildZip(entries, { centralOrder } = {}) {
  const chunks = [];
  const central = [];
  let offset = 0;
  entries.forEach((entry) => {
    const name = Buffer.from(entry.name, "utf8");
    const flags = entry.flags ?? 0;
    const method = entry.method ?? 0;
    const { diskData, uncompressedSize } = entry;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); // PK\x03\x04
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(0, 14); // crc：读取器不校验，构造值无关紧要
    const zero = entry.localSizesZero ?? false;
    local.writeUInt32LE(zero ? 0 : diskData.length, 18);
    local.writeUInt32LE(zero ? 0 : uncompressedSize, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    chunks.push(local, name, diskData);
    if (flags & 0x0008) {
      const descriptor = Buffer.alloc(16);
      descriptor.writeUInt32LE(0x08074b50, 0); // PK\x07\x08
      descriptor.writeUInt32LE(diskData.length, 8);
      descriptor.writeUInt32LE(uncompressedSize, 12);
      chunks.push(descriptor);
    }
    central.push({
      flags,
      method,
      compressedSize: diskData.length,
      uncompressedSize,
      name,
      localHeaderOffset: offset,
    });
    offset += local.length + name.length + diskData.length + (flags & 0x0008 ? 16 : 0);
  });

  const centralStart = offset;
  for (const entry of centralOrder ? centralOrder.map((i) => central[i]) : central) {
    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50, 0); // PK\x01\x02
    record.writeUInt16LE(20, 4);
    record.writeUInt16LE(20, 6);
    record.writeUInt16LE(entry.flags, 8);
    record.writeUInt16LE(entry.method, 10);
    record.writeUInt32LE(entry.compressedSize, 20);
    record.writeUInt32LE(entry.uncompressedSize, 24);
    record.writeUInt16LE(entry.name.length, 28);
    record.writeUInt32LE(entry.localHeaderOffset, 42);
    chunks.push(record, entry.name);
  }
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // PK\x05\x06
  eocd.writeUInt16LE(central.length, 8);
  eocd.writeUInt16LE(central.length, 10);
  // EOCD 里的中央目录尺寸 / 偏移在拼完整包后回填
  const body = Buffer.concat(chunks);
  eocd.writeUInt32LE(body.length - centralStart, 12);
  eocd.writeUInt32LE(centralStart, 16);
  return Buffer.concat([body, eocd]);
}

const stored = (name, data, extra = {}) =>
  buildZip([{ name, diskData: data, uncompressedSize: data.length, ...extra }]);
const deflateEntry = (name, data, extra = {}) => {
  const diskData = deflateRawSync(data);
  return buildZip([{ name, diskData, uncompressedSize: data.length, method: 8, ...extra }]);
};

// ── AC-2：stored / deflate 可读，加密与不支持的方法明确报错 ─────────────

test("stored 条目原样读出", () => {
  const data = Buffer.from("hello skill");
  const result = readZip(stored("SKILL.md", data));
  assert.equal(result.length, 1);
  assert.equal(result[0].path, "SKILL.md");
  assert.ok(Buffer.isBuffer(result[0].data));
  assert.equal(result[0].data.toString(), "hello skill");
});

test("deflate 条目用 inflateRawSync 解回原文", () => {
  const data = Buffer.from("x".repeat(10_000));
  const result = readZip(deflateEntry("notes/readme.txt", data));
  assert.equal(result[0].path, "notes/readme.txt");
  assert.equal(result[0].data.toString(), "x".repeat(10_000));
});

test("加密条目抛错，不静默跳过", () => {
  const zip = stored("secret.txt", Buffer.from("a"), { flags: 0x0001 });
  assert.throws(() => readZip(zip), /Encrypted zip entries are not supported: secret\.txt/);
});

test("不支持的压缩方法抛错", () => {
  const zip = buildZip([{ name: "lzma.txt", diskData: Buffer.from("a"), method: 14 }]);
  assert.throws(() => readZip(zip), /Unsupported compression method 14/);
});

// ── AC-3：中央目录解析——条目顺序乱序与数据描述符 ────────────────────────

test("中央目录顺序与写入顺序不同也能正确读出", () => {
  const a = Buffer.from("AAA");
  const b = Buffer.from("BBB");
  const zip = buildZip(
    [
      { name: "a.txt", diskData: a, uncompressedSize: a.length },
      { name: "b.txt", diskData: b, uncompressedSize: b.length },
    ],
    { centralOrder: [1, 0] },
  );
  const result = readZip(zip);
  assert.deepEqual(
    result.map((f) => [f.path, f.data.toString()]),
    [
      ["b.txt", "BBB"],
      ["a.txt", "AAA"],
    ],
  );
});

test("数据描述符条目（local 尺寸为 0 + PK\\x07\\x08）按中央目录尺寸读出", () => {
  const data = Buffer.from("descriptor payload");
  const zip = stored("dd.txt", data, { flags: 0x0008, localSizesZero: true });
  const result = readZip(zip);
  assert.equal(result[0].path, "dd.txt");
  assert.equal(result[0].data.toString(), "descriptor payload");
});

test("空 zip（0 条目）返回空数组", () => {
  assert.deepEqual(readZip(buildZip([])), []);
});

// ── AC-4：解压期限额（条目数 / 单条目 / 总量），超限在解压前报错 ─────────

test(`条目数超过 ${MAX_ENTRIES} 在解压前抛错`, () => {
  const entries = Array.from({ length: MAX_ENTRIES + 1 }, (_, i) => ({
    name: `f${i}.txt`,
    diskData: Buffer.alloc(1024 * 1024, 0), // 每条都是潜在炸弹，预检必须先拦住
  }));
  assert.throws(() => readZip(buildZip(entries)), /Too many zip entries.*max 65/);
});

test(`恰好 ${MAX_ENTRIES} 个条目可以通过`, () => {
  const entries = Array.from({ length: MAX_ENTRIES }, (_, i) => ({
    name: `f${i}.txt`,
    diskData: Buffer.from("ok"),
    uncompressedSize: 2,
  }));
  assert.equal(readZip(buildZip(entries)).length, MAX_ENTRIES);
});

test(`单条目解压后超过 ${MAX_ENTRY_BYTES / 1024}KB 抛错`, () => {
  const zip = stored("big.bin", Buffer.alloc(MAX_ENTRY_BYTES + 1));
  assert.throws(() => readZip(zip), /big\.bin exceeds 256KB after decompression/);
});

test("总量超过 1MB 抛错，恰好 1MB 通过", () => {
  const part = Buffer.alloc(MAX_ENTRY_BYTES); // 256KB × 4 = 恰好 1MB
  const atLimit = Array.from({ length: 4 }, (_, i) => ({ name: `p${i}.bin`, diskData: part, uncompressedSize: part.length }));
  assert.equal(readZip(buildZip(atLimit)).length, 4);
  const over = [...atLimit, { name: "p4.bin", diskData: Buffer.alloc(1), uncompressedSize: 1 }];
  assert.throws(() => readZip(buildZip(over)), /Total zip decompressed size exceeds the 1024KB limit/);
});

test("中央目录谎报小尺寸时 inflate 阶段被 maxOutputLength 拦下", () => {
  const real = Buffer.alloc(300 * 1024, 1); // 实际解压 300KB > 单条目上限
  const zip = buildZip([
    {
      name: "lie.deflate",
      diskData: deflateRawSync(real),
      uncompressedSize: 100, // 谎报
      method: 8,
    },
  ]);
  assert.throws(() => readZip(zip), /failed to decompress/);
});

// ── AC-5：路径安全 ──────────────────────────────────────────────────────

test("路径穿越 / 绝对路径 / 空段 / 非法字符都抛错", () => {
  const bad = [
    ["../evil.txt", /must not contain/],
    ["a/../../evil.txt", /must not contain/],
    ["/etc/passwd", /Unsafe zip entry path/],
    ["a//b.txt", /must not contain/],
    ["a b.txt", /invalid characters/],
    ["中文.txt", /invalid characters/],
  ];
  for (const [name, pattern] of bad) {
    assert.throws(() => readZip(stored(name, Buffer.from("x"))), pattern, `应拒绝：${name}`);
  }
});

test("`\\` 先归一化为 `/` 再判定", () => {
  const zip = stored("a\\b.txt", Buffer.from("x"));
  const result = readZip(zip);
  assert.equal(result[0].path, "a/b.txt");
  assert.throws(() => readZip(stored("sub\\..\\x.txt", Buffer.from("x"))), /must not contain/);
});

test("目录条目不进入结果，但计入条目数上限", () => {
  const zip = buildZip([
    { name: "docs/", diskData: Buffer.alloc(0), uncompressedSize: 0 },
    { name: "docs/a.txt", diskData: Buffer.from("a"), uncompressedSize: 1 },
  ]);
  const result = readZip(zip);
  assert.deepEqual(result.map((f) => f.path), ["docs/a.txt"]);
});

// ── AC-6：非 zip 字节明确报错 ───────────────────────────────────────────

test("非 zip 字节抛错而不是返回空数组", () => {
  assert.throws(() => readZip(Buffer.from("hello, this is just text!")), /Not a valid zip file/);
  assert.throws(() => readZip(Buffer.alloc(0)), /Not a valid zip file/);
  // 只有 local header 签名、没有 EOCD 也不算 zip
  assert.throws(
    () => readZip(Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(64)])),
    /Not a valid zip file/,
  );
});

test("非 Buffer 输入抛错", () => {
  assert.throws(() => readZip("PK\u0003\u0004"), /only accepts Buffer/);
});