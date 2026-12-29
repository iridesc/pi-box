// 票 #604（spec #602）：项目导出接口 POST /api/projects/export。
//
// 活体验证（真实 durable harness + buildExtraRoutes 起真 HTTP 服务，不打桩）：
// AC-3 包布局：manifest.json / project.json / agents.json / report-groups.json / files/**，
//        只含勾选的额外文件；
// AC-4 额外文件保留项目内相对层级；
// AC-5 agents.json 全量定义、按路径排序、字段完整，层级由路径表达；
// AC-6 report-groups.json 只有组定义字段、reports 恒空，包内无报告正文与索引；
// AC-7 包内不含会话历史（条目集合精确断言）；
// AC-8 同步请求-响应：一次 POST 直接返回完整 zip 附件（Content-Length 已知）；
// AC-9 非法项目名 / 不存在项目 / 元项目（meta）导出被拒。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { tmpdir } from "node:os";

// 运行时隔离（pi-box-runtime-guard）：动态 import 之前先把数据目录指到临时目录。
const root = await mkdtemp(join(tmpdir(), "pibox-project-export-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
process.env.PI_BOX_USER_SKILLS_DIR = join(root, "skills-user");
process.env.PI_BOX_BUILTIN_SKILLS_DIR = join(root, "skills-builtin");
process.env.PI_BOX_MCP_CONFIG = join(root, "mcp.json");
await mkdir(join(root, "workspace"), { recursive: true });
await mkdir(join(root, "meta"), { recursive: true });
await writeFile(join(root, "mcp.json"), JSON.stringify({ mcpServers: {} }));
assert.ok(process.env.PI_BOXD_DATA_DIR.startsWith(tmpdir()));
assert.ok(!process.env.PI_BOXD_DATA_DIR.includes("/home/agent/.pi-boxd"));

const { initProvider } = await import("../src/model.mjs");
const { createHarness } = await import("../src/harness.mjs");
const { buildExtraRoutes } = await import("../src/routes.mjs");
const { saveAssistantFile } = await import("../src/assistant-def.mjs");
const { createAgentDef } = await import("../src/agent-def-store.mjs");
const { saveProjectIcon, saveProjectReportsEnabled } = await import("../src/project-meta.mjs");
const { createGroup, publishReport } = await import("../src/reports.mjs");
// #603 的项目包读取器：用它解析导出结果（等于同时验证包格式自洽）。
const { readProjectPackage, PACKAGE_FORMAT, PACKAGE_VERSION } = await import("../src/project-package.mjs");

await initProvider();
const { harness, context, mcpBridge } = await createHarness();
harness.resume();

const routes = buildExtraRoutes(harness, context, mcpBridge);
const server = createServer((req, res) => {
  const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
  const route = routes[pathname];
  if (!route) {
    res.writeHead(404);
    return res.end("not found");
  }
  return route.handler(req, res);
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}`;

test.after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  await harness.close(context);
  await mcpBridge.close();
  await rm(root, { recursive: true, force: true });
});

// ── 夹具：demo 项目 + 助理 + 3 层 Agent + 报告组（含一份已发布报告）+ 额外文件 ──

const AGENT_DEF_FIELDS = ["model", "tools", "mcps", "mcpTools", "skills", "agents", "reports",
  "sessionMode", "thinkingLevel", "heredity", "compaction", "instructions", "locked", "icon"];

await (async () => {
  const created = await fetch(`${base}/api/projects`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "demo" }),
  });
  assert.equal(created.status, 200);

  await saveAssistantFile("demo", {
    name: "演示助理", model: "faux/demo-model", tools: ["read"], mcps: null, mcpTools: null,
    skills: null, agents: null, reports: null, thinkingLevel: "high",
    heredity: ["保持简洁"], compaction: {}, instructions: "你是演示项目助理",
  });
  await createAgentDef("demo", "writer", {
    model: "faux/writer", tools: ["read", "write"], mcps: null, mcpTools: null,
    skills: ["weekly-report"], agents: null, reports: ["weekly"],
    sessionMode: "reuse!", thinkingLevel: "medium", heredity: null,
    compaction: {}, instructions: "写报告", locked: true, icon: "✍️",
  });
  await createAgentDef("demo", "research", {
    model: null, tools: ["read"], mcps: ["srv"], mcpTools: { srv: ["search"] },
    skills: null, agents: null, reports: null, sessionMode: null,
    thinkingLevel: null, heredity: null, compaction: {}, instructions: "", locked: false, icon: null,
  });
  await createAgentDef("demo", "research/web", {
    model: "faux/web", tools: ["read"], mcps: null, mcpTools: null,
    skills: null, agents: null, reports: null, sessionMode: "new!",
    thinkingLevel: null, heredity: null, compaction: {}, instructions: "查网页", locked: false, icon: null,
  });

  await createGroup("demo", { name: "周报", slug: "weekly", createdBy: "iridesc" });
  await publishReport("demo", "weekly", { agent: "writer", title: "第 1 周", content: "# 周报正文\n" });
  await saveProjectIcon("demo", "🚀");
  await saveProjectReportsEnabled("demo", true);

  const demo = join(root, "workspace", "demo");
  await mkdir(join(demo, "docs", "nested"), { recursive: true });
  await writeFile(join(demo, "a.md"), "# demo\n");
  await writeFile(join(demo, "docs", "spec.txt"), "spec body\n");
  await writeFile(join(demo, "docs", "nested", "bin.dat"), Buffer.from([0x00, 0x01, 0xff]));
  await writeFile(join(demo, "docs", "中文笔记.md"), "# 中文文件名\n");
  // 符号链接指向项目外：勾选它必须被拒（AC-9 同源的路径安全口径）。
  await mkdir(join(root, "outside"), { recursive: true });
  await writeFile(join(root, "outside", "secret.txt"), "secret\n");
  await symlink(join(root, "outside"), join(demo, "escape"));
})();

/** POST /api/projects/export，返回 { status, headers, buffer, json? }。 */
async function exportProject(body) {
  const res = await fetch(`${base}/api/projects/export`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const headers = Object.fromEntries(res.headers);
  if ((headers["content-type"] ?? "").includes("application/json")) {
    return { status: res.status, headers, json: await res.json() };
  }
  return { status: res.status, headers, buffer: Buffer.from(await res.arrayBuffer()) };
}

// ── AC-3 / AC-4 / AC-8：同步导出，包布局与额外文件层级 ─────────────────

test("AC-8/AC-3：一次 POST 同步返回完整 zip 附件（含中文文件名）", async () => {
  const result = await exportProject({ project: "demo", files: ["a.md", "docs/nested/bin.dat", "docs/中文笔记.md"] });
  assert.equal(result.status, 200);
  assert.equal(result.headers["content-type"], "application/zip");
  assert.equal(result.headers["content-disposition"], 'attachment; filename="project-demo.zip"');
  assert.equal(Number(result.headers["content-length"]), result.buffer.length, "Content-Length 即完整包尺寸");
  assert.equal(result.buffer.subarray(0, 2).toString("latin1"), "PK", "zip 魔数");

  const { manifest, entries } = readProjectPackage(result.buffer);
  assert.deepEqual(
    entries.filter((entry) => !entry.path.startsWith("files/")).map((entry) => entry.path).sort(),
    ["agents.json", "project.json", "report-groups.json"],
    "除 manifest 外只有三个定义文件（额外文件走 files/ 前缀）",
  );
  assert.equal(manifest.format, PACKAGE_FORMAT);
  assert.equal(manifest.version, PACKAGE_VERSION);
  assert.equal(manifest.project, "demo");
  assert.deepEqual(manifest.counts, { assistant: 1, agents: 3, reportGroups: 1 });
});

test("AC-3/AC-4：files/** 精确集合 = 勾选文件，未勾选不出现，层级保留", async () => {
  const result = await exportProject({ project: "demo", files: ["a.md", "docs/nested/bin.dat", "docs/中文笔记.md"] });
  assert.equal(result.status, 200);
  // 直接读 zip 全量条目名（不经 manifest 过滤），对集合做精确断言。
  const { readProjectZip } = await import("../src/project-package.mjs");
  const names = readProjectZip(result.buffer).map((entry) => entry.path);
  assert.deepEqual(names.sort(), [
    "agents.json",
    "files/a.md",
    "files/docs/nested/bin.dat",
    "files/docs/中文笔记.md",
    "manifest.json",
    "project.json",
    "report-groups.json",
  ]);
  const { manifest } = readProjectPackage(result.buffer);
  assert.deepEqual(manifest.files, [
    { path: "a.md", bytes: Buffer.byteLength("# demo\n") },
    { path: "docs/nested/bin.dat", bytes: 3 },
    { path: "docs/中文笔记.md", bytes: Buffer.byteLength("# 中文文件名\n") },
  ]);
  // 二进制字节逐字节还原。
  const bin = readProjectZip(result.buffer).find((entry) => entry.path === "files/docs/nested/bin.dat");
  assert.deepEqual([...bin.data], [0x00, 0x01, 0xff]);
});

// ── AC-5：agents.json 全量、按路径排序、字段完整 ────────────────────────

test("AC-5：agents.json 含全部 Agent 定义，按路径排序，字段完整，层级由路径表达", async () => {
  const result = await exportProject({ project: "demo", files: [] });
  const { readProjectZip } = await import("../src/project-package.mjs");
  const agentsEntry = readProjectZip(result.buffer).find((entry) => entry.path === "agents.json");
  const agents = JSON.parse(agentsEntry.data.toString("utf8"));
  assert.deepEqual(agents.map((agent) => agent.path), ["research", "research/web", "writer"]);
  for (const agent of agents) {
    assert.deepEqual(Object.keys(agent).sort(), ["path", ...AGENT_DEF_FIELDS].sort(), `字段集合应为 path + ${AGENT_DEF_FIELDS.length} 个定义字段`);
  }
  const web = agents.find((agent) => agent.path === "research/web");
  assert.equal(web.sessionMode, "new!", "层级由路径表达（research/web），sessionMode 原样");
  const writer = agents.find((agent) => agent.path === "writer");
  assert.equal(writer.locked, true);
  assert.equal(writer.icon, "✍️");
  assert.deepEqual(writer.skills, ["weekly-report"]);
  assert.deepEqual(writer.mcps, null);
});

// ── AC-6 / AC-7：报告组只带定义；包内无报告正文、无会话历史 ─────────────

test("AC-6：report-groups.json 只有定义字段且 reports 恒空，包内无报告正文", async () => {
  const result = await exportProject({ project: "demo", files: [] });
  const { readProjectZip } = await import("../src/project-package.mjs");
  const entries = readProjectZip(result.buffer);
  const groups = JSON.parse(entries.find((entry) => entry.path === "report-groups.json").data.toString("utf8"));
  assert.equal(groups.length, 1);
  assert.deepEqual(Object.keys(groups[0]).sort(),
    ["slug", "name", "visibility", "publicSlug", "retentionDays", "createdAt", "createdBy", "reports"].sort());
  assert.deepEqual(groups[0].reports, [], "reports 数组必须为空（不带报告索引）");
  assert.equal(groups[0].slug, "weekly");
  assert.equal(groups[0].createdBy, "iridesc");
  // 包内没有任何报告正文 / .pi / .meta.json 条目。
  assert.ok(!entries.some((entry) => entry.path.includes(".meta.json")), "包内不含组索引文件");
  assert.ok(!entries.some((entry) => /weekly\.\d/.test(entry.path)), "包内不含报告正文");
});

test("AC-7：包内条目集合精确，不含会话 / 消息 / 附件 / 工具输出", async () => {
  const result = await exportProject({ project: "demo", files: ["a.md"] });
  const { readProjectZip } = await import("../src/project-package.mjs");
  const names = readProjectZip(result.buffer).map((entry) => entry.path);
  assert.deepEqual(names.sort(), ["agents.json", "files/a.md", "manifest.json", "project.json", "report-groups.json"]);
  const { manifest } = readProjectPackage(result.buffer);
  assert.deepEqual(Object.keys(manifest).sort(), ["counts", "exportedAt", "files", "format", "project", "version"]);
});

test("AC-3：project.json 含项目元信息（图标 / 报告开关）与助理定义", async () => {
  const result = await exportProject({ project: "demo", files: [] });
  const { readProjectZip } = await import("../src/project-package.mjs");
  const doc = JSON.parse(readProjectZip(result.buffer).find((entry) => entry.path === "project.json").data.toString("utf8"));
  assert.deepEqual(doc.project, { name: "demo", icon: "🚀", reportsEnabled: true });
  assert.equal(doc.assistant.name, "演示助理");
  assert.equal(doc.assistant.instructions, "你是演示项目助理");
  assert.equal(doc.assistant.thinkingLevel, "high");
  assert.deepEqual(doc.assistant.heredity, ["保持简洁"]);
  assert.deepEqual(doc.assistant.tools, ["read"]);
});

// ── AC-9：非法项目名 / 不存在 / 元项目 / 非法额外文件 ───────────────────

test("AC-9：元项目（meta）导出被拒", async () => {
  const result = await exportProject({ project: "meta", files: [] });
  assert.equal(result.status, 400);
  assert.match(result.json.error, /meta-project/);
});

test("AC-9：不存在的项目 / 非法项目名 / 缺参数 / files 非数组均返回明确错误", async () => {
  const missing = await exportProject({ project: "nope", files: [] });
  assert.equal(missing.status, 404);
  assert.match(missing.json.error, /not found/);

  const badName = await exportProject({ project: "bad name!", files: [] });
  assert.equal(badName.status, 400);
  assert.match(badName.json.error, /Project name/);

  const noProject = await exportProject({ files: [] });
  assert.equal(noProject.status, 400);

  const badFiles = await exportProject({ project: "demo", files: "a.md" });
  assert.equal(badFiles.status, 400);
  assert.match(badFiles.json.error, /project-relative paths/);
});

test("AC-9：额外文件不存在 / 是目录 / 符号链接越界均被拒", async () => {
  const missing = await exportProject({ project: "demo", files: ["missing.txt"] });
  assert.equal(missing.status, 404);
  assert.match(missing.json.error, /not found/);

  const dir = await exportProject({ project: "demo", files: ["docs"] });
  assert.equal(dir.status, 400);
  assert.match(dir.json.error, /must be files, not directories/);

  const escape = await exportProject({ project: "demo", files: ["escape/secret.txt"] });
  assert.equal(escape.status, 400);
  assert.match(escape.json.error, /escapes the project/);
});