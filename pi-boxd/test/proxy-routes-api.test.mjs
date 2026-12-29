// 票 #611：GET /api/proxy-routes 只读接口 + 顶栏代理路由区/弹窗列表的纯派生单测。
// 隔离纪律（pi-box-runtime-guard）：动态 import 前显式设置临时数据目录，
// 并断言不在生产路径下。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";
import { setLocale, t } from "../web/js/i18n.js";

// 票 #733：界面文案已迁移到 i18n 字典；本文件断言口径仍是中文，
// 统一切到 zh locale，并把 t 注入全局（new Function 切片代码在全局作用域求值）。
setLocale("zh");
globalThis.t = t;

const root = await mkdtemp(join(tmpdir(), "pi-boxd-proxy-routes-api-"));
process.env.PI_BOXD_DATA_DIR = join(root, "data");
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOX_MCP_CONFIG = join(root, "mcp.json");
process.env.PI_BOX_PUBLIC_URL = "https://pi.example.test";

if (process.env.PI_BOXD_DATA_DIR.includes("/home/agent/.pi-boxd")) {
  console.error("DATA_DIR 未隔离，拒绝执行");
  process.exit(1);
}

const { createProxyRouteTable } = await import("../src/proxy-routes.mjs");
const { proxyRoutesRoutes, listActiveProxyRoutes } = await import("../src/routes-proxy.mjs");
const { createProxyToolsExtension } = await import("../src/proxy-tools.mjs");
const {
  deriveProxyRoutesStrip,
  deriveProxyRouteList,
  formatLeaseRemainingMs,
} = await import("../web/js/proxy-routes.js");

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const WEB_DIR = join(dirname(TEST_DIR), "web");

test.after(async () => {
  await rm(root, { recursive: true, force: true });
});

/** 最小 res 替身：记录 writeHead / end。 */
function fakeRes() {
  return {
    statusCode: null,
    body: null,
    writeHead(status) { this.statusCode = status; },
    end(chunk) { this.body = chunk; },
  };
}

/** 可控时钟的路由表 + 两条路由（一条免凭据、一条带 Basic 凭据）。 */
function tableWithRoutes() {
  let now = 0;
  const table = createProxyRouteTable({ now: () => now });
  table.create({
    token: "tok-a", port: 8080, ttlMs: 5000,
    conversationId: "conv-1", agentName: "worker", project: "proj-a",
  });
  table.create({
    token: "myapp", port: 9090, ttlMs: 5000,
    user: "pi", passwordHash: "deadbeefcafe",
    conversationId: "conv-2", agentName: "dev/lead", project: null,
  });
  return { table, advance: (ms) => { now += ms; } };
}

// ── AC-1：GET /api/proxy-routes 返回字段齐全、不含口令 ─────────────────

test("AC-1: 返回 url/path/port/agentName/project/conversationId/expiresAt/hasCredentials 全字段", async () => {
  const { table } = tableWithRoutes();
  const routes = proxyRoutesRoutes({ routeTable: table });
  const res = fakeRes();
  await routes["/api/proxy-routes"].handler({ url: "/api/proxy-routes" }, res);
  assert.equal(res.statusCode, 200);
  const payload = JSON.parse(res.body);
  assert.equal(payload.routes.length, 2);
  const byPath = Object.fromEntries(payload.routes.map((r) => [r.path, r]));
  const plain = byPath["/proxy/tok-a"];
  assert.deepEqual(Object.keys(plain).sort(), [
    "agentName", "conversationId", "expiresAt", "hasCredentials", "path", "port", "project", "url",
  ]);
  assert.equal(plain.url, "https://pi.example.test/proxy/tok-a");
  assert.equal(plain.port, 8080);
  assert.equal(plain.agentName, "worker");
  assert.equal(plain.project, "proj-a");
  assert.equal(plain.conversationId, "conv-1");
  assert.ok(Number.isFinite(Date.parse(plain.expiresAt)));
  assert.equal(plain.hasCredentials, false);
  const custom = byPath["/proxy/myapp"];
  assert.equal(custom.hasCredentials, true);
  assert.equal(custom.project, null);
});

test("AC-1: 响应不含口令 / 口令哈希 / Basic 用户名，也不单独下发 token 字段", async () => {
  const { table } = tableWithRoutes();
  const payload = listActiveProxyRoutes(table);
  const serialized = JSON.stringify(payload);
  assert.ok(!serialized.includes("deadbeefcafe"), "口令哈希不得出现在响应里");
  assert.ok(!/"password"/.test(serialized), "不得出现 password 字段");
  assert.ok(!/"passwordHash"/.test(serialized), "不得出现 passwordHash 字段");
  assert.ok(!/"user"/.test(serialized), "不得出现 Basic 用户名");
  assert.ok(!/"token"/.test(serialized), "token 只在 url/path 里可见，不单独下发字段");
});

test("AC-1: 已过期路由不返回（有效期判定用表自己的时钟）", () => {
  const { table, advance } = tableWithRoutes();
  advance(5000); // 两条路由同时到期
  assert.deepEqual(listActiveProxyRoutes(table), []);
});

// ── 票 #611 数据链：工具创建的路由带创建时刻的 project ─────────────────

test("票 #611: proxy_route 工具把会话 project 记入路由记录，API 视图可见", async () => {
  const table = createProxyRouteTable({ now: () => 1000 });
  const extension = createProxyToolsExtension({ routeTable: table });
  const route = extension.tools.find((item) => item.name === "proxy_route");
  const api = {
    conversationId: "conv-7",
    snapshot: async () => ({ project: "proj-x", actorType: "agent", actorName: "worker" }),
  };
  const result = await route.execute({ port: 8080 }, api, {});
  assert.equal(result.details.mode, "random-token");
  const record = table.find(result.details.token);
  assert.equal(record.project, "proj-x");
  const [view] = listActiveProxyRoutes(table);
  assert.equal(view.project, "proj-x");
});

// ── AC-2：/api/state 快照结构不变（快照装配模块不引用代理路由表） ────────

test("AC-2: 快照装配（box-snapshot.mjs）不引用代理路由——/api/proxy-routes 数据不进快照", async () => {
  const snapshotSource = await readFile(join(dirname(TEST_DIR), "src", "box-snapshot.mjs"), "utf8");
  assert.ok(!/proxyRoute|proxy-tools|proxy-routes/.test(snapshotSource),
    "快照装配不得触碰代理路由表（AC-2：快照结构不变）");
});

// ── AC-3/AC-9：空路由时竖线/入口不渲染（纯函数 + 源码断言） ─────────────

test("AC-3: 空路由时 visible=false（入口与竖线都不渲染，不占位）", () => {
  const empty = deriveProxyRoutesStrip([], { stripVisible: true });
  assert.equal(empty.visible, false);
  assert.equal(empty.count, 0);
  assert.equal(empty.showDivider, false);
  assert.equal(deriveProxyRoutesStrip(null).visible, false);
  const withRoutes = deriveProxyRoutesStrip([{ path: "/proxy/a" }], { stripVisible: true });
  assert.equal(withRoutes.visible, true);
  assert.equal(withRoutes.count, 1);
  assert.equal(withRoutes.showDivider, true, "有路由且有 Agent 条时才出竖线");
  const noStrip = deriveProxyRoutesStrip([{ path: "/proxy/a" }], { stripVisible: false });
  assert.equal(noStrip.showDivider, false, "没有 Agent 条时竖线无分隔对象，不渲染");
});

test("AC-3: 顶栏容器初始 hidden，CSS 保证无路由时不占位（源码断言）", async () => {
  const indexHtml = await readFile(join(WEB_DIR, "index.html"), "utf8");
  assert.match(indexHtml, /<div id="proxy-routes-strip" class="proxy-routes-strip hidden"/,
    "代理路由区初始即 hidden（无路由不占位）");
  const css = await readFile(join(WEB_DIR, "style.css"), "utf8");
  assert.match(css, /\.proxy-routes-strip\.hidden \{ display: none; \}/,
    "hidden 态必须 display:none（绝对定位下同样不占位）");
});

// ── AC-5/AC-7：路由列表派生字段正确（注入 now 的纯函数） ────────────────

test("AC-5: 剩余租约由注入 now 现算，格式与既有 duration 口径一致", () => {
  assert.equal(formatLeaseRemainingMs(37_000), "37s");
  assert.equal(formatLeaseRemainingMs(4 * 60_000 + 5_000), "4m 05s");
  assert.equal(formatLeaseRemainingMs(3_600_000 + 120_000), "1h 02m");
  assert.equal(formatLeaseRemainingMs(-1), "0s", "负数按 0 计");
  const routes = [{
    url: "https://pi.example.test/proxy/a", path: "/proxy/a", port: 8080,
    agentName: "worker", project: "proj-a", conversationId: "conv-1",
    expiresAt: new Date(10_000 + 65_000).toISOString(), hasCredentials: false,
  }];
  const [item] = deriveProxyRouteList(routes, 10_000);
  assert.equal(item.remainingMs, 65_000);
  assert.equal(item.remainingLabel, "剩余 1m 05s");
  assert.equal(item.url, routes[0].url);
  assert.equal(item.agentName, "worker");
  assert.equal(item.project, "proj-a");
});

test("AC-5: 列表按 path 升序（确定性排序，与拉取时序无关）；空数组派生为空列表", () => {
  const routes = [
    { url: "", path: "/proxy/z", port: 1, agentName: "b", project: null, conversationId: "c2", expiresAt: new Date(2000).toISOString() },
    { url: "", path: "/proxy/a", port: 2, agentName: "a", project: null, conversationId: "c1", expiresAt: new Date(2000).toISOString() },
  ];
  const derived = deriveProxyRouteList(routes, 0);
  assert.deepEqual(derived.map((item) => item.path), ["/proxy/a", "/proxy/z"]);
  assert.deepEqual(deriveProxyRouteList([], 0), []);
  assert.deepEqual(deriveProxyRouteList(null, 0), []);
});

// ── AC-4/AC-6/AC-7：入口打开同一弹窗、TTL 拉取模式（源码断言） ──────────

test("AC-4/AC-6/AC-7: 入口打开同一个弹窗的 routes 模式；拉取沿用 TTL 门模式", async () => {
  const stripSource = await readFile(join(WEB_DIR, "js", "active-sessions.js"), "utf8");
  assert.match(stripSource, /openActiveSessionsModal\(null, "routes"\)/,
    "代理路由区入口必须打开同一个弹窗（routes 模式）");
  assert.match(stripSource, /activeSessionsMode === "routes"/,
    "routes 模式必须与既有会话树分支互斥（不展示会话树）");
  assert.match(stripSource, /t\("actives\.noActiveProxyRoutesRightNow"\)/, "空态必须有明确文案（票 #733 走 i18n key，zh 逐字一致）");
  const data = await readFile(join(WEB_DIR, "js", "proxy-routes.js"), "utf8");
  assert.match(data, /PROXY_ROUTES_TTL_MS/, "拉取必须有 TTL 门（AC-6：不新增高频轮询）");
  assert.match(data, /routesInflight/, "必须沿用 TTL 门 + 在途去重模式");
  assert.match(data, /catch \{\s*return false;/, "拉取失败保留旧缓存不清屏");
});