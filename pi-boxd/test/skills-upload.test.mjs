// 票 #511：/api/skills/upload 裸流上传回归——按字节分流 zip/md、旧 JSON 形态 400、
// 校验通过才落盘、失败后临时文件与 USER_SKILLS_DIR 无残留。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Readable } from "node:stream";
import { createIsolatedTestEnv } from "./helpers/isolated-env.mjs";

// 票 #102 约定：先隔离平台 env，再动态 import src/*。
const root = createIsolatedTestEnv("pibox-skills-upload-");

const { skillsRoutes } = await import("../src/routes-skills.mjs");
const { USER_SKILLS_DIR, BUILTIN_SKILLS_DIR, invalidateSkillsCache } = await import("../src/skills.mjs");

const routes = skillsRoutes();
const UPLOAD = routes["/api/skills/upload"];

const TEMP_PREFIX = ".pi-box-skill-upload-";

function mockRes() {
  return {
    status: null, body: "", headers: null,
    writeHead(code, hdrs) { this.status = code; this.headers = hdrs; return this; },
    end(chunk) { if (chunk !== undefined) this.body += chunk; return this; },
  };
}

/** req 必须是真 Readable（importSkillStream 用 stream.pipeline 消费），附带 method/url/headers。 */
function mockReq(body, { headers = {}, url = "/api/skills/upload" } = {}) {
  const req = Readable.from([Buffer.isBuffer(body) ? body : Buffer.from(String(body), "utf8")]);
  req.method = "POST";
  req.url = url;
  req.headers = { host: "test", ...headers };
  return req;
}

async function upload(body, opts = {}) {
  const res = mockRes();
  await UPLOAD.handler(mockReq(body, opts), res);
  return res;
}

function skillMd(name) {
  return `---\nname: ${name}\ndescription: 上传回归用技能。\n---\n\n正文\n`;
}

/** 手写 stored zip（不引第三方 zip 库，与 zip.test.mjs 同一套构造）。 */
function buildZip(files) {
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const file of files) {
    const name = Buffer.from(file.path, "utf8");
    const data = Buffer.isBuffer(file.data) ? file.data : Buffer.from(file.data, "utf8");
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); // PK\x03\x04
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 8); // method 0 = stored
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    chunks.push(local, name, data);
    central.push({ name, size: data.length, offset });
    offset += local.length + name.length + data.length;
  }
  const centralStart = offset;
  for (const entry of central) {
    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50, 0); // PK\x01\x02
    record.writeUInt16LE(20, 4);
    record.writeUInt16LE(entry.size, 20);
    record.writeUInt32LE(entry.size, 24);
    record.writeUInt16LE(entry.name.length, 28);
    record.writeUInt32LE(entry.offset, 42);
    chunks.push(record, entry.name);
  }
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // PK\x05\x06
  eocd.writeUInt16LE(central.length, 8);
  eocd.writeUInt16LE(central.length, 10);
  const body = Buffer.concat(chunks);
  eocd.writeUInt32LE(body.length - centralStart, 12);
  eocd.writeUInt32LE(centralStart, 16);
  return Buffer.concat([body, eocd]);
}

async function listTempUploads() {
  const entries = await readdir(tmpdir()).catch(() => []);
  return entries.filter((name) => name.startsWith(TEMP_PREFIX));
}

async function listUserSkills() {
  return readdir(USER_SKILLS_DIR).catch(() => []);
}

test.after(async () => {
  await rm(root, { recursive: true, force: true });
});

// ── AC-2：旧 JSON 形态一律 400 ──────────────────────────────────────────

test("Content-Type: application/json 的旧形态一律 400", async () => {
  const res = await upload(JSON.stringify({ name: "legacy-json", content: skillMd("legacy-json") }), {
    headers: { "content-type": "application/json" },
  });
  assert.equal(res.status, 400);
  assert.match(JSON.parse(res.body).error, /now accepts raw file uploads/);
});

test("body 能 JSON.parse 成对象 → 400（即使 Content-Type 不是 JSON）", async () => {
  const res = await upload('{"name":"legacy-json","content":"x"}', {
    headers: { "content-type": "text/plain" },
  });
  assert.equal(res.status, 400);
  assert.match(JSON.parse(res.body).error, /now accepts raw file uploads/);
});

// ── AC-3：形态按字节判定，不看文件名 / Content-Type ─────────────────────

test("md 内容 + application/zip Content-Type 仍按 md 处理", async () => {
  const res = await upload(skillMd("md-bytes"), { headers: { "content-type": "application/zip" } });
  assert.equal(res.status, 200);
  assert.equal(JSON.parse(res.body).skill.name, "md-bytes");
});

test("zip 字节 + text/plain Content-Type 仍按 zip 处理", async () => {
  const zip = buildZip([{ path: "SKILL.md", data: skillMd("zip-bytes") }]);
  const res = await upload(zip, { headers: { "content-type": "text/plain" } });
  assert.equal(res.status, 200);
  assert.equal(JSON.parse(res.body).skill.name, "zip-bytes");
});

// ── AC-4：md 路径，name 取自 frontmatter ────────────────────────────────

test("md 缺 frontmatter name → 400", async () => {
  const res = await upload("---\ndescription: 描述。\n---\n\n正文\n");
  assert.equal(res.status, 400);
  assert.match(JSON.parse(res.body).error, /must not be empty/);
});

test("md 的 name 非法（大写/下划线）→ 400", async () => {
  const res = await upload("---\nname: Bad_Name\ndescription: 描述。\n---\n\n正文\n");
  assert.equal(res.status, 400);
  assert.match(JSON.parse(res.body).error, /lowercase letters/);
});

test("md 成功：内容作为 SKILL.md 落盘，响应 { ok, skill }（AC-10）", async () => {
  const res = await upload(skillMd("md-ok"));
  assert.equal(res.status, 200);
  const payload = JSON.parse(res.body);
  assert.equal(payload.ok, true);
  assert.equal(payload.skill.name, "md-ok");
  assert.equal(await readFile(join(USER_SKILLS_DIR, "md-ok", "SKILL.md"), "utf8"), skillMd("md-ok"));
});

// ── AC-5：zip 路径的 SKILL.md 位置规则 ──────────────────────────────────

test("zip 根级 SKILL.md → 成功，附加文件一并落盘", async () => {
  const zip = buildZip([
    { path: "SKILL.md", data: skillMd("zip-root") },
    { path: "notes.txt", data: "说明\n" },
  ]);
  const res = await upload(zip);
  assert.equal(res.status, 200);
  assert.equal(JSON.parse(res.body).skill.name, "zip-root");
  assert.equal(await readFile(join(USER_SKILLS_DIR, "zip-root", "notes.txt"), "utf8"), "说明\n");
});

test("zip 一层包装目录 <dir>/SKILL.md → 成功，前缀被剥掉", async () => {
  const zip = buildZip([
    { path: "my-pack/SKILL.md", data: skillMd("zip-wrapper") },
    { path: "my-pack/notes.txt", data: "说明\n" },
  ]);
  const res = await upload(zip);
  assert.equal(res.status, 200);
  assert.equal(await readFile(join(USER_SKILLS_DIR, "zip-wrapper", "notes.txt"), "utf8"), "说明\n");
});

test("zip 找不到 SKILL.md → 400", async () => {
  const zip = buildZip([{ path: "README.txt", data: "x" }]);
  const res = await upload(zip);
  assert.equal(res.status, 400);
  assert.match(JSON.parse(res.body).error, /SKILL\.md not found/);
});

test("zip 多个 SKILL.md → 400", async () => {
  const zip = buildZip([
    { path: "SKILL.md", data: skillMd("zip-multi") },
    { path: "sub/SKILL.md", data: skillMd("zip-multi") },
  ]);
  const res = await upload(zip);
  assert.equal(res.status, 400);
  assert.match(JSON.parse(res.body).error, /only one is allowed/);
});

test("zip 超过一层包装（a/b/SKILL.md）→ 400", async () => {
  const zip = buildZip([
    { path: "a/b/SKILL.md", data: skillMd("zip-deep") },
    { path: "a/x.txt", data: "x" },
  ]);
  const res = await upload(zip);
  assert.equal(res.status, 400);
  assert.match(JSON.parse(res.body).error, /wrapper directory may have at most one level/);
});

test("包装目录 SKILL.md 之外还有条目 → 400", async () => {
  const zip = buildZip([
    { path: "my-pack/SKILL.md", data: skillMd("zip-stray") },
    { path: "other/x.txt", data: "x" },
  ]);
  const res = await upload(zip);
  assert.equal(res.status, 400);
  assert.match(JSON.parse(res.body).error, /outside the wrapper directory/);
});

// ── AC-6：非 SKILL.md 条目必须是文本 ────────────────────────────────────

test("zip 内条目含 NUL → 整包 400「skill 只支持文本文件」", async () => {
  const zip = buildZip([
    { path: "SKILL.md", data: skillMd("zip-nul") },
    { path: "bin.dat", data: Buffer.from([0x61, 0x00, 0x62]) },
  ]);
  const res = await upload(zip);
  assert.equal(res.status, 400);
  assert.match(JSON.parse(res.body).error, /only support text files/);
});

test("zip 内条目非法 UTF-8 字节 → 整包 400", async () => {
  const zip = buildZip([
    { path: "SKILL.md", data: skillMd("zip-badutf8") },
    { path: "bin.dat", data: Buffer.from([0xff, 0xfe, 0xfd]) },
  ]);
  const res = await upload(zip);
  assert.equal(res.status, 400);
  assert.match(JSON.parse(res.body).error, /only support text files/);
});

// ── AC-9：同名冲突与 overwrite ──────────────────────────────────────────

test("同名已存在且未勾 overwrite → 400「已存在」；勾了 → 200 且内容被替换", async () => {
  const first = await upload(skillMd("overwrite-demo"));
  assert.equal(first.status, 200);

  const v2 = skillMd("overwrite-demo").replace("正文", "正文v2");
  const second = await upload(v2);
  assert.equal(second.status, 400);
  assert.match(JSON.parse(second.body).error, /already exists/);

  const replaced = await upload(v2, { url: "/api/skills/upload?overwrite=1" });
  assert.equal(replaced.status, 200);
  assert.equal(await readFile(join(USER_SKILLS_DIR, "overwrite-demo", "SKILL.md"), "utf8"), v2);
});

test("内置库同名 → 覆盖被拒（只读），overwrite 也救不了", async () => {
  await mkdir(join(BUILTIN_SKILLS_DIR, "builtin-demo"), { recursive: true });
  await writeFile(
    join(BUILTIN_SKILLS_DIR, "builtin-demo", "SKILL.md"),
    "---\nname: builtin-demo\ndescription: 内置技能。\n---\n\n正文\n",
    "utf8",
  );
  invalidateSkillsCache(); // 直接建目录绕过了写入路径的缓存失效，扫描前必须手动失效。
  const body = skillMd("builtin-demo");
  const denied = await upload(body);
  assert.equal(denied.status, 400);
  assert.match(JSON.parse(denied.body).error, /already exists|read-only/);
  const forced = await upload(body, { url: "/api/skills/upload?overwrite=1" });
  assert.equal(forced.status, 400);
  assert.match(JSON.parse(forced.body).error, /read-only/);
  // 内置库的 SKILL.md 原封未动，用户库没有冒出同名目录
  assert.equal(await readFile(join(BUILTIN_SKILLS_DIR, "builtin-demo", "SKILL.md"), "utf8").then((t) => t.includes("内置技能")), true);
  assert.ok(!(await listUserSkills()).includes("builtin-demo"));
});

// ── AC-7 / AC-8：失败不留痕（临时文件 + USER_SKILLS_DIR） ───────────────

test("失败上传后临时文件已删、USER_SKILLS_DIR 无新增", async () => {
  const beforeTemp = await listTempUploads();
  const beforeSkills = await listUserSkills();
  const cases = [
    '{"name":"x","content":"y"}', // 旧 JSON 形态 → AC-2 拒绝
    "---\ndescription: 缺 name\n---\n\n正文\n", // 缺 name → AC-4 拒绝
    buildZip([ // 条目含 NUL → AC-6 拒绝
      { path: "SKILL.md", data: skillMd("fail-residue") },
      { path: "bin.dat", data: Buffer.from([0x00, 0x00]) },
    ]),
  ];
  for (const body of cases) {
    const res = await upload(body);
    assert.equal(res.status, 400);
    assert.deepEqual(await listUserSkills(), beforeSkills); // AC-8：用户库不出现新目录/文件
    assert.deepEqual(await listTempUploads(), beforeTemp); // AC-7：临时文件必须不存在
  }
});

test("成功上传也不留临时文件", async () => {
  const before = await listTempUploads();
  const res = await upload(skillMd("md-ok"), { url: "/api/skills/upload?overwrite=1" });
  assert.equal(res.status, 200);
  assert.deepEqual(await listTempUploads(), before);
});

// ── AC-1：参数走 query，不再有 name 参数 ────────────────────────────────

test("name 参数被忽略：名字只来自 frontmatter", async () => {
  const res = await upload(skillMd("query-only"), { url: "/api/skills/upload?name=whatever" });
  assert.equal(res.status, 200);
  assert.equal(JSON.parse(res.body).skill.name, "query-only");
});
