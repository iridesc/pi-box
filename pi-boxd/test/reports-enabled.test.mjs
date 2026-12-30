// 票 #452：项目级「是否启用报告功能」开关（默认关；关闭时隐藏 📊 报告入口并停用报告功能）。
//
// 覆盖：
// - AC-1：开关读写（project.json 缺失 / 字段缺失都读作 false；保存后读回 true；与 icon 互不覆盖）
// - AC-3：关闭时 /api/reports/* 一律 403；开启后行为与改造前一致
// - AC-6：新项目 / 老项目一律默认 false
// - AC-7：元项目不提供该开关
// - AC-8：回归测试（开关随快照静态块下发；左栏入口按开关渲染；工具调用被拒见 report-tools.test.mjs）
//
// 隔离：临时 DATA_DIR / 工作区（pi-box-runtime-guard）。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setLocale, t } from "../web/js/i18n.js";

// 票 #733：界面文案已迁移到 i18n 字典；本文件断言口径仍是中文，
// 统一切到 zh locale，并把 t 注入全局（new Function 切片代码在全局作用域求值）。
setLocale("zh");
globalThis.t = t;

const root = await mkdtemp(join(tmpdir(), "pibox-reports-enabled-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
process.env.PI_BOX_USER_SKILLS_DIR = join(root, "skills-user");
process.env.PI_BOX_BUILTIN_SKILLS_DIR = join(root, "skills-builtin");
process.env.PI_BOX_MCP_CONFIG = join(root, "mcp.json");
await mkdir(join(root, "workspace", "demo"), { recursive: true });
await mkdir(join(root, "workspace", "legacy"), { recursive: true });
await mkdir(join(root, "meta"), { recursive: true });

if (!process.env.PI_BOXD_DATA_DIR.startsWith("/tmp")
    || process.env.PI_BOXD_DATA_DIR.includes("/home/agent/.pi-boxd")) {
  console.error("DATA_DIR 未隔离，拒绝执行");
  process.exit(1);
}

const { initProvider } = await import("../src/model.mjs");
const { createHarness } = await import("../src/harness.mjs");
const {
  loadProjectReportsEnabled,
  saveProjectReportsEnabled,
  loadProjectIcon,
  saveProjectIcon,
} = await import("../src/agents.mjs");
const { buildExtraRoutes } = await import("../src/routes.mjs");
const { buildStaticBlocks } = await import("../src/snapshot-cache.mjs");
const { createGroup } = await import("../src/reports.mjs");
// 票 #528：项目元信息存 durable 文档 ProjectMetas（原 .pi/project.json）。
const { ProjectMetas, snapshotConfigDoc } = await import("../src/config-docs.mjs");
const { WEB_DIR } = await import("./frontend-source.mjs");
const { readFile: readTextFile } = await import("node:fs/promises");

await initProvider();
const { harness, context, mcpBridge } = await createHarness();

test.after(async () => {
  await harness.close(context).catch(() => {});
  await mcpBridge.close().catch(() => {});
  await rm(root, { recursive: true, force: true });
});

function mockRes() {
  return {
    status: null, headers: null, body: "", ended: false,
    writeHead(code, headers) { this.status = code; this.headers = headers; return this; },
    end(chunk) { if (chunk !== undefined) this.body += chunk; this.ended = true; return this; },
  };
}

async function call(route, req) {
  const res = mockRes();
  if (req.body !== undefined) {
    const payload = typeof req.body === "string" ? req.body : JSON.stringify(req.body);
    req[Symbol.asyncIterator] = async function* () { yield payload; };
  }
  await route.handler(req, res);
  return res;
}

const routes = () => buildExtraRoutes(harness, context, mcpBridge);

// ── AC-1 / AC-6：读写与默认值 ───────────────────────────────────────────────

test("AC-6：project.json 缺失 / 字段缺失一律读作 false（新老项目都默认关）", async () => {
  assert.equal(await loadProjectReportsEnabled("demo"), false, "缺 project.json → false");
  assert.equal(await loadProjectReportsEnabled("legacy"), false, "缺字段 → false");
});

test("AC-1：保存后读回 true；写入项目元信息文档的 reportsEnabled 字段", async () => {
  assert.equal(await saveProjectReportsEnabled("demo", true), true);
  assert.equal(await loadProjectReportsEnabled("demo"), true);
  const meta = await snapshotConfigDoc(ProjectMetas, "demo");
  assert.equal(meta.reportsEnabled, true);
  // 关掉也能写回 false。
  await saveProjectReportsEnabled("demo", false);
  assert.equal(await loadProjectReportsEnabled("demo"), false);
});

test("AC-1：reportsEnabled 与 icon 互不覆盖；恢复默认图标不删开关", async () => {
  await saveProjectIcon("demo", "🗂️");
  await saveProjectReportsEnabled("demo", true);
  assert.equal(await loadProjectIcon("demo"), "🗂️");
  assert.equal(await loadProjectReportsEnabled("demo"), true);
  // 恢复默认图标：只删 icon 字段，reportsEnabled 保留。
  await saveProjectIcon("demo", null);
  assert.equal(await loadProjectIcon("demo"), null);
  assert.equal(await loadProjectReportsEnabled("demo"), true, "恢复默认图标不应删掉报告开关");
});

test("AC-7：元项目不提供报告开关", async () => {
  await assert.rejects(saveProjectReportsEnabled("meta", true), /Meta-project/);
  assert.equal(await loadProjectReportsEnabled("meta"), false);
});

// ── AC-1：项目级端点 ─────────────────────────────────────────────────────────

test("AC-1：GET /api/projects/reports-enabled 读当前值（缺省 false）", async () => {
  await saveProjectReportsEnabled("demo", false);
  const res = await call(routes()["/api/projects/reports-enabled"], {
    method: "GET", url: "/api/projects/reports-enabled?project=demo", headers: { host: "x" },
  });
  assert.equal(res.status, 200);
  assert.equal(JSON.parse(res.body).reportsEnabled, false);
});

test("AC-1：POST /api/projects/reports-enabled 保存开关", async () => {
  const res = await call(routes()["/api/projects/reports-enabled"], {
    method: "POST", headers: { host: "x" }, body: { project: "demo", reportsEnabled: true },
  });
  assert.equal(res.status, 200);
  assert.equal(JSON.parse(res.body).reportsEnabled, true);
  assert.equal(await loadProjectReportsEnabled("demo"), true);
});

test("AC-1：POST 拒绝不存在的项目 / 非布尔值", async () => {
  const missing = await call(routes()["/api/projects/reports-enabled"], {
    method: "POST", headers: { host: "x" }, body: { project: "ghost", reportsEnabled: true },
  });
  assert.equal(missing.status, 404);
  const badType = await call(routes()["/api/projects/reports-enabled"], {
    method: "POST", headers: { host: "x" }, body: { project: "demo", reportsEnabled: "yes" },
  });
  assert.equal(badType.status, 400);
});

// ── AC-3：关闭时报告 API 被拒 ───────────────────────────────────────────────

test("AC-3：关闭时 /api/reports/* 一律 403（数据不删），开启后恢复", async () => {
  await createGroup("demo", { name: "组一", slug: "group-one" });
  const all = routes();
  const probes = [
    { route: "/api/reports/groups", url: "/api/reports/groups?project=demo" },
    { route: "/api/reports/group", url: "/api/reports/group?project=demo&group=group-one" },
    { route: "/api/reports/items", url: "/api/reports/items?project=demo&group=group-one" },
    { route: "/api/reports/item", url: "/api/reports/item?project=demo&group=group-one" },
    { route: "/api/reports/sensitive", url: "/api/reports/sensitive?project=demo&group=group-one" },
    { route: "/api/reports/content", url: "/api/reports/content?project=demo&group=group-one" },
  ];
  // 关闭（默认）。
  await saveProjectReportsEnabled("demo", false);
  for (const probe of probes) {
    const res = await call(all[probe.route], { method: "GET", url: probe.url, headers: { host: "x" } });
    assert.equal(res.status, 403, `${probe.route} 关闭时应 403`);
    assert.match(res.body, /does not have reports enabled/, `${probe.route} 应给出中文提示`);
  }
  // 开启后行为恢复（groups 正常返回 200）。
  await saveProjectReportsEnabled("demo", true);
  const ok = await call(all["/api/reports/groups"], {
    method: "GET", url: "/api/reports/groups?project=demo", headers: { host: "x" },
  });
  assert.equal(ok.status, 200);
  assert.equal(JSON.parse(ok.body).groups.length, 1);
  await saveProjectReportsEnabled("demo", false);
});

// ── AC-2 / AC-8：开关随快照静态块下发 ───────────────────────────────────────

test("AC-2：开关随快照静态块下发（只下发 true 的项目）", async () => {
  await saveProjectReportsEnabled("demo", true);
  const blocks = await buildStaticBlocks();
  assert.deepEqual(blocks.blocks.icons.projectReportsEnabled, { demo: true });
  await saveProjectReportsEnabled("demo", false);
  const off = await buildStaticBlocks();
  assert.deepEqual(off.blocks.icons.projectReportsEnabled, {});
});

// ── AC-2 / AC-8：前端（无浏览器环境，沿用既有前端单测 seam：源码静态断言）──

const treeSrc = await readTextFile(join(WEB_DIR, "js", "tree.js"), "utf8");
const appSrc = await readTextFile(join(WEB_DIR, "app.js"), "utf8");
const snapshotSrc = await readTextFile(join(WEB_DIR, "js", "snapshot.js"), "utf8");

test("AC-2：左栏 📊 报告入口仅在开关为 true 时渲染（关闭时无空占位）", () => {
  const guard = treeSrc.indexOf("if (state?.projectReportsEnabled?.[proj] === true) {");
  assert.ok(guard >= 0, "tree.js 须按 projectReportsEnabled 判断报告入口显隐");
  const block = treeSrc.slice(guard, guard + 900);
  assert.match(block, /t\("tree\.reports"\)/, "开关开启分支里才创建报告入口（票 #733 走 i18n key）");
  // 票 #444：点报告行改为左栏内联展开 / 收起报告树（不再占第二栏）。
  assert.match(block, /toggleInlineReportTree\(proj\)/, "报告入口点开走内联展开（toggleInlineReportTree）");
  // 报告节点的创建不得出现在守卫之外（关闭时不留空占位）。
  const reportsNodeIdx = treeSrc.indexOf('el("div", "tree-item tree-reports")');
  assert.ok(reportsNodeIdx > guard, "报告节点创建必须在开关守卫内");
});

test("AC-1：项目设置里有「启用报告功能」滑动开关，默认 false，保存走新端点", () => {
  // 票 #782：第三栏 buildProjectSettings 已删，开关块住在弹窗的
  // buildProjectNameForm 与 openProjectDeleteDialog 之间的 buildReportsToggle 里。
  const settingsIdx = appSrc.indexOf("function buildProjectNameForm");
  assert.ok(settingsIdx >= 0, "app.js 须有 buildProjectNameForm");
  const block = appSrc.slice(settingsIdx, appSrc.indexOf("function openProjectDeleteDialog"));
  // 票 #565：勾选框换成滑动开关组件，无控件文字，语义靠行标签 + aria-label/title。
  assert.match(block, /reportsToggle = toggleSwitch\(\{/, "须是滑动开关组件（票 #565）");
  assert.match(block, /checked: state\?\.projectReportsEnabled\?\.\[oldName\] === true/, "初值取当前开关（缺省 false）");
  assert.match(block, /label: t\("app\.enableReports"\)/, "开关须带 aria-label/title 语义（票 #733 走 i18n key）");
  assert.match(block, /reportsEnabled: checked/, "保存 payload 字段不变");
  assert.match(block, /formRow\(t\("app\.enableReports"\), reportsToggle\)/, "须在项目设置里提供该开关（票 #733 走 i18n key）");
  assert.match(block, /"\/api\/projects\/reports-enabled"/, "保存走新的项目级端点");
});

test("AC-2：快照合并保留 projectReportsEnabled，开关变化触发左栏重绘", () => {
  assert.match(snapshotSrc, /"assistantByProject", "projectIcons", "projectReportsEnabled"/, "维护态保留列表须含该字段");
  assert.match(snapshotSrc, /sameJson\(prev\.projectReportsEnabled, next\.projectReportsEnabled\)/, "diff 须比较该字段");
});

// ── AC-3：公开链接 /r/<slug> 同样被拒 ───────────────────────────────────────

test("AC-3：关闭时公开链接 /r/<slug> 也被拒（404），开启时照常可读", async () => {
  const { createServer } = await import("node:http");
  const { installReportPages } = await import("../src/report-pages.mjs");
  const { setGroupVisibility } = await import("../src/reports.mjs");
  const meta = await setGroupVisibility("demo", "group-one", "public");
  const server = createServer();
  installReportPages(server, { webDir: WEB_DIR });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const url = `http://127.0.0.1:${port}/r/${meta.publicSlug}`;
  try {
    await saveProjectReportsEnabled("demo", true);
    const ok = await fetch(url);
    assert.equal(ok.status, 200, "开启时公开链接照常可读");
    await saveProjectReportsEnabled("demo", false);
    const denied = await fetch(url);
    assert.equal(denied.status, 404, "关闭时公开链接被拒");
    assert.match(await denied.text(), /does not have reports enabled/);
  } finally {
    server.close();
  }
});
