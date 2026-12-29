// 票 #605（spec #602）：项目导入接口 POST /api/projects/import（+ /preview）。
//
// 活体验证（真实 durable harness + buildExtraRoutes 起真 HTTP 服务，不打桩）：
// AC-3 项目名冲突 409 拒绝，不覆盖不合并，磁盘不留新目录；
// AC-4 全量校验先于写入：校验不通过一个字节都不写，项目目录不出现；
// AC-5 写入任一步失败回滚已写入部分（定义 / 公开索引 / 目录）；
// AC-6 导入后 Agent 树与导出时逐字段相等（路径 / 层级 / 全部定义字段）；
// AC-7 报告组定义与公开状态一致：visibility/publicSlug 原样，重建公开索引，
//      不写任何报告条目；
// AC-8 额外文件按包内相对路径还原，层级一致；包内路径冲突即拒绝；
// AC-9 非法包（版本不识别 / 结构缺失 / 路径越界 / ZIP 损坏）返回可读中文错误，
//      且不产生项目目录；
// AC-10 端到端：导出 → 导入到另一项目名 → 逐项相等；冲突场景返回 409。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { tmpdir } from "node:os";

// 运行时隔离（pi-box-runtime-guard）：动态 import 之前先把数据目录指到临时目录。
const root = await mkdtemp(join(tmpdir(), "pibox-project-import-"));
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
const { saveAssistantFile, loadAssistant } = await import("../src/assistant-def.mjs");
const { createAgentDef, listProjectAgentDefs } = await import("../src/agent-def-store.mjs");
const { saveProjectIcon, saveProjectReportsEnabled, loadProjectIcon, loadProjectReportsEnabled } = await import("../src/project-meta.mjs");
const { createGroup, setGroupVisibility, publishReport, loadGroupMeta, findPublicEntry, listReports } = await import("../src/reports.mjs");
const { listProjects } = await import("../src/agents.mjs");
// #603 项目包字节层：造非法包 + 解析导出结果。
const { buildProjectZip, PACKAGE_FORMAT, PACKAGE_VERSION } = await import("../src/project-package.mjs");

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

// ── 夹具：demo 项目（助理 + 3 层 Agent + public/private 报告组 + 额外文件） ──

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
    thinkingLevel: null, heredity: null, compaction: {}, instructions: "研究入口", locked: false, icon: null,
  });
  await createAgentDef("demo", "research/web", {
    model: "faux/web", tools: ["read"], mcps: null, mcpTools: null,
    skills: null, agents: null, reports: null, sessionMode: "new!",
    thinkingLevel: null, heredity: null, compaction: {}, instructions: "查网页", locked: false, icon: null,
  });

  await createGroup("demo", { name: "周报", slug: "weekly", createdBy: "iridesc" });
  await setGroupVisibility("demo", "weekly", "public");
  await createGroup("demo", { name: "内部笔记", slug: "notes" });
  await publishReport("demo", "weekly", { agent: "writer", title: "第 1 周", content: "# 周报正文\n" });
  await saveProjectIcon("demo", "🚀");
  await saveProjectReportsEnabled("demo", true);

  const demo = join(root, "workspace", "demo");
  await mkdir(join(demo, "docs", "nested"), { recursive: true });
  await writeFile(join(demo, "a.md"), "# demo\n");
  await writeFile(join(demo, "docs", "spec-unused.txt"), "未被勾选，不应导出\n");
  await writeFile(join(demo, "docs", "中文笔记.md"), "# 中文文件名\n");
  await writeFile(join(demo, "docs", "nested", "bin.dat"), Buffer.from([0x00, 0x01, 0xff]));
})();

const EXPORTED_FILES = ["a.md", "docs/nested/bin.dat", "docs/中文笔记.md"];

/** POST /api/projects/export，返回导出 zip Buffer。 */
async function exportZip(project = "demo", files = EXPORTED_FILES) {
  const res = await fetch(`${base}/api/projects/export`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ project, files }),
  });
  assert.equal(res.status, 200);
  return Buffer.from(await res.arrayBuffer());
}

/** POST 导入接口（项目名走 query，包体是 zip 原始字节）。 */
async function importZip(zip, name) {
  const res = await fetch(`${base}/api/projects/import?name=${encodeURIComponent(name)}`, {
    method: "POST",
    body: zip,
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}

async function dirExists(path) {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

/** 递归收集目录下所有文件的相对路径 → 内容 Buffer（跳过报告目录 .pi/）。 */
async function collectFiles(dir, prefix = "") {
  const out = {};
  for (const item of await readdir(dir, { withFileTypes: true })) {
    if (item.name === ".pi") continue; // 报告组定义不属于「额外文件」比对范围
    if (item.isDirectory()) {
      Object.assign(out, await collectFiles(join(dir, item.name), `${prefix}${item.name}/`));
    } else {
      out[`${prefix}${item.name}`] = await readFile(join(dir, item.name));
    }
  }
  return out;
}

// ── AC-10 / AC-6 / AC-7 / AC-8：导出 → 导入到另一项目名，逐项相等 ────────

test("AC-10/AC-6：导入 demo2 后，助理定义与 Agent 树逐字段相等（含 research/web 层级）", async () => {
  const zip = await exportZip();
  const result = await importZip(zip, "demo2");
  assert.equal(result.status, 200, JSON.stringify(result.json));
  assert.equal(result.json.ok, true);
  assert.equal(result.json.project, "demo2");

  // 助理定义逐字段相等（loadAssistant 是助理定义的读取口径）。
  assert.deepEqual(await loadAssistant("demo2"), await loadAssistant("demo"));

  // Agent 树：路径集合与每份定义逐字段相等（含 sessionMode/heredity/compaction/locked/icon 等）。
  const demoDefs = await defsByPath("demo");
  const demo2Defs = await defsByPath("demo2");
  assert.deepEqual(Object.keys(demo2Defs).sort(), ["research", "research/web", "writer"]);
  assert.deepEqual(demo2Defs, demoDefs);

  // 项目元信息（图标 / 报告开关）随包还原。
  assert.equal(await loadProjectIcon("demo2"), "🚀");
  assert.equal(await loadProjectReportsEnabled("demo2"), true);
});

test("AC-10/AC-8：额外文件按包内相对路径还原，层级与字节一致", async () => {
  // demo2 已由上一测试导入；逐项比对包内勾选的额外文件。
  const imported = await collectFiles(join(root, "workspace", "demo2"));
  assert.deepEqual(Object.keys(imported).sort(), [
    "a.md", "docs/nested/bin.dat", "docs/中文笔记.md",
  ].sort());
  assert.equal(imported["a.md"].toString(), "# demo\n");
  assert.equal(imported["docs/中文笔记.md"].toString(), "# 中文文件名\n");
  assert.deepEqual([...imported["docs/nested/bin.dat"]], [0x00, 0x01, 0xff], "二进制逐字节还原");
  // 未勾选的文件仍在源项目里，但不在包内、也不会被导入。
  assert.ok(!("docs/spec-unused.txt" in imported));
});

test("AC-7：报告组定义与公开状态一致（publicSlug 沿用、公开索引重建、无报告条目）", async () => {
  const weekly = await loadGroupMeta("demo", "weekly");
  const imported = await loadGroupMeta("demo2", "weekly");
  assert.equal(imported.visibility, "public");
  assert.equal(imported.publicSlug, weekly.publicSlug, "沿用同一个 publicSlug");
  assert.deepEqual(
    { name: imported.name, retentionDays: imported.retentionDays, createdBy: imported.createdBy },
    { name: weekly.name, retentionDays: weekly.retentionDays, createdBy: weekly.createdBy },
  );
  // 公开索引条目按导入项目重建。
  assert.deepEqual(await findPublicEntry(weekly.publicSlug), { project: "demo2", group: "weekly" });
  // 不写任何报告条目（导出恒空 reports；源项目 weekly 里已发布过 1 份）。
  const importedReports = await listReports("demo2", "weekly");
  assert.equal(importedReports.reports.length, 0);
  assert.equal(importedReports.group.reportCount, 0);
  // private 组原样还原。
  const notes = await loadGroupMeta("demo2", "notes");
  assert.equal(notes.visibility, "private");
  assert.equal(notes.publicSlug, null);
});

// ── AC-3：项目名冲突 409 拒绝 ────────────────────────────────────────────

test("AC-3：项目名冲突返回 409，不覆盖不合并，磁盘不留新目录", async () => {
  const before = await listProjects();
  const result = await importZip(await exportZip(), "demo");
  assert.equal(result.status, 409);
  assert.match(result.json.error, /already exists/);
  assert.deepEqual(await listProjects(), before, "项目列表不变");
  // demo 的定义未被覆盖：仍是你我他三件套。
  assert.deepEqual(Object.keys(await defsByPath("demo")).sort(), ["research", "research/web", "writer"]);
});

// ── AC-4 / AC-9：非法包可读报错，且不产生项目目录 ────────────────────────

/** 造一个可控的项目包（默认字段自洽；可整段替换某一节）。 */
function buildPackage({ manifestOverrides = {}, projectDoc, agents, groups, files = [] } = {}) {
  const agentsValue = agents ?? [];
  const groupsValue = groups ?? [];
  const manifest = {
    format: PACKAGE_FORMAT,
    version: PACKAGE_VERSION,
    exportedAt: new Date().toISOString(),
    project: "source",
    counts: { assistant: 1, agents: agentsValue.length, reportGroups: groupsValue.length },
    files: files.map(({ rel, data }) => ({ path: rel, bytes: data.length })),
    ...manifestOverrides,
  };
  const entries = [
    { name: "manifest.json", data: Buffer.from(JSON.stringify(manifest)) },
    { name: "project.json", data: Buffer.from(JSON.stringify(projectDoc ?? {
      project: { name: "source", icon: null, reportsEnabled: false },
      assistant: { instructions: "x" },
    })) },
    { name: "agents.json", data: Buffer.from(JSON.stringify(agentsValue)) },
    { name: "report-groups.json", data: Buffer.from(JSON.stringify(groupsValue)) },
    ...files.map(({ rel, data }) => ({ name: `files/${rel}`, data })),
  ];
  return buildProjectZip(entries);
}

const VALID_AGENT = { path: "worker", model: null, tools: ["read"], mcps: null, mcpTools: null,
  skills: null, agents: null, reports: null, sessionMode: null, thinkingLevel: null,
  heredity: null, compaction: {}, instructions: "干活", locked: false, icon: null };
const VALID_GROUP = { slug: "daily", name: "日报", visibility: "private", publicSlug: null,
  retentionDays: 30, createdAt: "2026-12-25T00:00:00.000Z", createdBy: "human", reports: [] };

test("AC-9：ZIP 损坏（非 zip 字节）→ 可读中文错误，不产生项目目录", async () => {
  const result = await importZip(Buffer.from("这不是一个 zip"), "broken1");
  assert.equal(result.status, 400);
  assert.match(result.json.error, /zip/);
  assert.ok(!(await dirExists(join(root, "workspace", "broken1"))));
});

test("AC-9：版本不识别 → 报错说明版本，不产生项目目录", async () => {
  const result = await importZip(
    buildPackage({ manifestOverrides: { version: 99 } }),
    "broken2",
  );
  assert.equal(result.status, 400);
  assert.match(result.json.error, /version/);
  assert.ok(!(await dirExists(join(root, "workspace", "broken2"))));
});

test("AC-9：manifest 结构缺失（counts 与实际不符）→ 拒绝，一个字节都不写", async () => {
  const result = await importZip(
    buildPackage({ agents: [VALID_AGENT], manifestOverrides: { counts: { assistant: 1, agents: 5, reportGroups: 0 } } }),
    "broken3",
  );
  assert.equal(result.status, 400);
  assert.match(result.json.error, /manifest/);
  assert.ok(!(await dirExists(join(root, "workspace", "broken3"))));
  assert.ok(!(await listProjects()).includes("broken3"));
});

test("AC-4：包内路径越界（files/../x）→ 拒绝，不产生项目目录", async () => {
  // 把合法包里的条目名换成等长的越界路径（同名出现两处：local header + 中央目录）。
  const zip = await exportZip("demo", ["a.md"]);
  const tampered = zip.toString("latin1").replaceAll("files/a.md", "files/../a");
  const result = await importZip(Buffer.from(tampered, "latin1"), "broken4");
  assert.equal(result.status, 400);
  assert.match(result.json.error, /\.\./);
  assert.ok(!(await dirExists(join(root, "workspace", "broken4"))));
});

test("AC-4：Agent 路径不合法（..）→ 拒绝，不产生项目目录", async () => {
  const result = await importZip(
    buildPackage({ agents: [{ ...VALID_AGENT, path: "../evil" }] }),
    "broken5",
  );
  assert.equal(result.status, 400);
  assert.match(result.json.error, /Invalid agent path/);
  assert.ok(!(await dirExists(join(root, "workspace", "broken5"))));
});

test("AC-8：包内额外文件路径冲突（同名两份）→ 拒绝，不产生项目目录", async () => {
  // buildProjectZip 允许重复条目名；导入侧必须在写盘前拒绝。
  const zip = buildProjectZip([
    { name: "manifest.json", data: Buffer.from(JSON.stringify({
      format: PACKAGE_FORMAT, version: PACKAGE_VERSION, exportedAt: new Date().toISOString(),
      project: "source", counts: { assistant: 1, agents: 0, reportGroups: 0 },
      files: [{ path: "dup.txt", bytes: 1 }, { path: "dup.txt", bytes: 2 }],
    })) },
    { name: "project.json", data: Buffer.from(JSON.stringify({
      project: { name: "source", icon: null, reportsEnabled: false }, assistant: {},
    })) },
    { name: "agents.json", data: Buffer.from("[]") },
    { name: "report-groups.json", data: Buffer.from("[]") },
    { name: "files/dup.txt", data: Buffer.from("a") },
    { name: "files/dup.txt", data: Buffer.from("bb") },
  ]);
  const result = await importZip(zip, "broken6");
  assert.equal(result.status, 400);
  assert.match(result.json.error, /conflict|does not match/);
  assert.ok(!(await dirExists(join(root, "workspace", "broken6"))));
});

// ── AC-5：写入失败回滚已写入部分 ─────────────────────────────────────────

test("AC-5：额外文件写入失败（a 是文件又当目录用）→ 整单回滚：目录/定义/公开索引都不留", async () => {
  const publicSlug = "a".repeat(22); // 合法 hex 长度：16~64
  const zip = buildPackage({
    agents: [VALID_AGENT],
    groups: [{ ...VALID_GROUP, visibility: "public", publicSlug }],
    files: [
      { rel: "a", data: Buffer.from("file") },
      { rel: "a/b", data: Buffer.from("under-file") }, // mkdir(dirname) 必失败（ENOTDIR）
    ],
  });
  const result = await importZip(zip, "rollback1");
  assert.ok(!result.json.ok, "导入必须失败");
  assert.ok(!(await dirExists(join(root, "workspace", "rollback1"))), "项目目录已回滚");
  assert.ok(!(await listProjects()).includes("rollback1"));
  assert.deepEqual(await listProjectAgentDefs("rollback1"), [], "助理与 Agent 定义已回滚");
  assert.equal(await findPublicEntry(publicSlug), null, "公开索引条目已回滚");
});

// ── AC-2：preview 只读校验并返回 manifest.project ───────────────────────

test("AC-2：preview 返回包内 manifest.project 与计数；非法包 400 且不写盘", async () => {
  const res = await fetch(`${base}/api/projects/import/preview`, {
    method: "POST",
    body: await exportZip(),
  });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.project, "demo");
  assert.deepEqual(data.counts, { assistant: 1, agents: 3, reportGroups: 2 });
  assert.equal(data.files, 3);
  assert.ok(!(await dirExists(join(root, "workspace", "previewed"))));

  const bad = await fetch(`${base}/api/projects/import/preview`, {
    method: "POST",
    body: Buffer.from("junk"),
  });
  assert.equal(bad.status, 400);
  const badData = await bad.json();
  assert.match(badData.error, /zip/);
});

// ── 路由入参 ──────────────────────────────────────────────────────────────

test("导入接口：缺少 / 非法项目名 → 400（元项目保留字同样拒绝）", async () => {
  const zip = await exportZip();
  const missing = await fetch(`${base}/api/projects/import`, { method: "POST", body: zip });
  assert.equal(missing.status, 400);
  const meta = await importZip(zip, "meta");
  assert.equal(meta.status, 400);
  assert.match(meta.json.error, /reserved/);
});

/** 项目全部 Agent 定义：agentPath → def（不含助理保留 key）。 */
async function defsByPath(project) {
  const out = {};
  for (const { agentPath, def } of await listProjectAgentDefs(project)) {
    if (agentPath === null) continue;
    out[agentPath] = def;
  }
  return out;
}