// 票 #589：文件领域 4 个 MCP 工具（list_files / read_file / mkdir / rename_file）。
// 覆盖 AC-1（list 条目与 /api/files/list 同口径 + truncated）、AC-2（read 文本预览同口径、
// 二进制/媒体不假造文本）、AC-3（mkdir / rename 落盘可回读）、AC-4（越界/受保护/不存在 → 可读错误）、
// AC-5（定义进入共享清单 PI_BOX_MCP_TOOL_DEFINITIONS）、AC-6（失败走 executePiBoxTool 的 isError，
// 不是抛异常/JSON-RPC 错误）。
//
// 底层校验与语义已由 files.test.mjs 覆盖，本文件只测 MCP 层的定义、透传与错误映射。
// 隔离纪律：helpers/isolated-env.mjs 在任何动态 import ../src/* 之前隔离 env。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createIsolatedTestEnv } from "./helpers/isolated-env.mjs";

const root = createIsolatedTestEnv("pibox-mcp-file-tools-");
assert.ok(process.env.PI_BOXD_DATA_DIR.startsWith(tmpdir()));
assert.ok(!process.env.PI_BOXD_DATA_DIR.includes("/home/agent/.pi-boxd"));

const { PI_BOX_MCP_TOOL_DEFINITIONS, createPiBoxToolCallers, executePiBoxTool } = await import("../src/mcp-server.mjs");
const { listDirectory, readFilePreview } = await import("../src/files.mjs");
const { PROJECTS_DIR } = await import("../src/paths.mjs");

// ── fixture：项目 filedemo（文本 / 二进制 / 图片 / 子目录 / 逃逸符号链接 / 受保护目录）──
const PROJECT = "filedemo";
const projectDir = join(PROJECTS_DIR, PROJECT);
await mkdir(join(projectDir, "subdir"), { recursive: true });
await writeFile(join(projectDir, "README.md"), "# demo\n\n内容\n");
await writeFile(join(projectDir, "bin.dat"), Buffer.from([0, 1, 2]));
await writeFile(join(projectDir, "logo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
await writeFile(join(projectDir, "subdir", "inner.txt"), "inside\n");
await writeFile(join(projectDir, "escape.txt"), "safe\n");
await mkdir(join(root, "outside-target"), { recursive: true });
await writeFile(join(root, "outside-target", "secret.txt"), "secret\n");
await symlink(join(root, "outside-target"), join(projectDir, "escape-link"));
await mkdir(join(projectDir, ".git"), { recursive: true });

test.after(async () => { await rm(root, { recursive: true, force: true }); });

// 文件类工具不消费 harness/context（纯文件系统实现），传 null 即可。
const callers = createPiBoxToolCallers({ harness: null, context: null });

// 经 executePiBoxTool 调用的便捷封装：成功返回解析后的 payload。
async function call(name, args) {
  const result = await executePiBoxTool(callers, name, args);
  assert.ok(!result.isError, `${name} 不应 isError：${result.content?.[0]?.text}`);
  return JSON.parse(result.content[0].text);
}

// 失败路径：断言走 isError（AC-6），且错误文案可读（AC-4）。
async function expectError(name, args) {
  const result = await executePiBoxTool(callers, name, args);
  assert.equal(result.isError, true, `${name} 应返回 isError 结果`);
  const message = result.content[0].text;
  assert.ok(message.length > 0 && !message.includes("undefined"), `错误文案应可读：${message}`);
  return message;
}

// ---------- AC-5：定义进入共享清单（内外同源的唯一事实来源） ----------

test("AC-5: 4 个文件工具都在 PI_BOX_MCP_TOOL_DEFINITIONS 里且 schema 完整", () => {
  const byName = new Map(PI_BOX_MCP_TOOL_DEFINITIONS.map((tool) => [tool.name, tool]));
  for (const [name, required] of [
    ["list_files", ["project"]],
    ["read_file", ["project", "path"]],
    ["mkdir", ["project", "path"]],
    ["rename_file", ["project", "path", "name"]],
  ]) {
    const tool = byName.get(name);
    assert.ok(tool, `${name} 应在共享定义里`);
    assert.ok(tool.description, `${name} 应有 description`);
    assert.equal(tool.inputSchema.type, "object");
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.deepEqual([...tool.inputSchema.required].sort(), [...required].sort());
  }
  assert.equal(byName.size, PI_BOX_MCP_TOOL_DEFINITIONS.length, "工具名不重复");
});

// ---------- AC-1：list_files 与 /api/files/list 同口径 + truncated ----------

test("AC-1: list_files 条目字段与 listDirectory（HTTP 端点同源实现）完全一致", async () => {
  const viaTool = await call("list_files", { project: PROJECT });
  const viaEndpoint = await listDirectory(PROJECT, "");
  assert.deepEqual(viaTool, viaEndpoint);
  // 关键字段抽查（不依赖实现细节，只钉契约里点名的字段）。
  const readme = viaTool.entries.find((entry) => entry.name === "README.md");
  assert.equal(readme.type, "file");
  assert.equal(readme.path, "README.md");
  assert.ok(readme.size > 0);
  assert.ok(!Number.isNaN(Date.parse(readme.mtime)));
  const subdir = viaTool.entries.find((entry) => entry.name === "subdir");
  assert.equal(subdir.type, "dir");
  assert.equal(viaTool.truncated, false, "条目未超上限时 truncated=false");
});

test("AC-1: list_files 可指定子目录，path 缺省即项目根", async () => {
  const sub = await call("list_files", { project: PROJECT, path: "subdir" });
  assert.deepEqual(sub.entries.map((entry) => entry.name), ["inner.txt"]);
  assert.equal(sub.path, "subdir");
  const omitted = await call("list_files", { project: PROJECT });
  assert.equal(omitted.path, "");
});

// ---------- AC-2：read_file 文本预览同口径；二进制/媒体不假造文本 ----------

test("AC-2: read_file 文本预览字段与 readFilePreview（HTTP 端点同源实现）一致", async () => {
  const viaTool = await call("read_file", { project: PROJECT, path: "README.md" });
  const viaEndpoint = await readFilePreview(PROJECT, "README.md");
  assert.deepEqual(viaTool, viaEndpoint);
  assert.equal(viaTool.kind, "text");
  assert.ok(viaTool.content.includes("内容"));
  assert.equal(viaTool.truncated, false);
  assert.equal(viaTool.language, "markdown");
});

test("AC-2: 二进制文件返回 kind=binary 且无 content；图片返回 kind=media 且无 content", async () => {
  const binary = await call("read_file", { project: PROJECT, path: "bin.dat" });
  assert.equal(binary.kind, "binary");
  assert.equal(binary.content, undefined);

  const image = await call("read_file", { project: PROJECT, path: "logo.png" });
  assert.equal(image.kind, "media");
  assert.equal(image.mediaKind, "image");
  assert.equal(image.content, undefined);
});

// ---------- AC-3：mkdir / rename_file 落盘效果可读回 ----------

test("AC-3: mkdir 建目录成功且 list_files 可读回（不支持递归，逐级建）", async () => {
  const made = await call("mkdir", { project: PROJECT, path: "docs" });
  assert.equal(made.path, "docs");
  const nested = await call("mkdir", { project: PROJECT, path: "docs/guide" });
  assert.equal(nested.path, "docs/guide");
  const listing = await call("list_files", { project: PROJECT, path: "docs" });
  assert.ok(listing.entries.some((entry) => entry.name === "guide" && entry.type === "dir"));
  // 上级不存在 → 可读错误（与 /api/files/mkdir 同口径）。
  await expectError("mkdir", { project: PROJECT, path: "no-such-parent/dir" });
});

test("AC-3: rename_file 同目录改名成功且新名可读回", async () => {
  const renamed = await call("rename_file", { project: PROJECT, path: "escape.txt", name: "safe.txt" });
  assert.equal(renamed.path, "safe.txt");
  assert.equal(renamed.changed, true);
  const content = await call("read_file", { project: PROJECT, path: "safe.txt" });
  assert.equal(content.content, "safe\n");
  // 同名改名幂等（与 /api/files/rename 同口径）：changed=false。
  const same = await call("rename_file", { project: PROJECT, path: "safe.txt", name: "safe.txt" });
  assert.equal(same.changed, false);
});

// ---------- AC-4：复用既有越界与保护校验，不自造路径规则 ----------

test("AC-4: 绝对路径 / .. 逃逸 → isError 可读错误", async () => {
  await expectError("list_files", { project: PROJECT, path: "/etc" });
  await expectError("read_file", { project: PROJECT, path: "../escape" });
  await expectError("mkdir", { project: PROJECT, path: "../escape-dir" });
  await expectError("rename_file", { project: PROJECT, path: "../escape", name: "x" });
});

test("AC-4: 符号链接逃逸 → isError（符号链接指向项目外部）", async () => {
  const message = await expectError("read_file", { project: PROJECT, path: "escape-link" });
  assert.match(message, /escapes/);
});

test("AC-4: 写入受保护目录（.git/.pi/.pi-box）→ isError", async () => {
  await expectError("mkdir", { project: PROJECT, path: ".git/hooks" });
  await expectError("mkdir", { project: PROJECT, path: ".pi/agents" });
  await expectError("rename_file", { project: PROJECT, path: ".git/hooks", name: "hooks2" });
});

test("AC-4: 项目不存在 / 路径不存在 → isError 可读错误", async () => {
  const missingProject = await expectError("list_files", { project: "no-such-project", path: "" });
  assert.match(missingProject, /Project not found/);
  const missingPath = await expectError("read_file", { project: PROJECT, path: "nope.txt" });
  assert.match(missingPath, /Path not found/);
  await expectError("rename_file", { project: PROJECT, path: "nope.txt", name: "x" });
});

test("AC-4: 缺 project / 缺必填参数 → isError 可读错误", async () => {
  await expectError("list_files", {});
  await expectError("read_file", { project: PROJECT });
  await expectError("mkdir", { project: PROJECT, path: "" });
});

// ---------- AC-6：失败是协议内正常结果（isError），不抛异常 ----------

test("AC-6: 失败经 executePiBoxTool 返回 isError:true 而非抛出", async () => {
  // 直接调 callers 会抛（fileError）；executePiBoxTool 把它包成 isError 结果——
  // 这里验证「包」这一层：不 reject，且结构合规。
  const result = await executePiBoxTool(callers, "list_files", { project: "no-such-project" });
  assert.equal(result.isError, true);
  assert.ok(Array.isArray(result.content));
  assert.equal(result.content[0].type, "text");
});