// 服务代理工具单测 + 会话删除保底回收（票 #610 AC-1/2/3/4/5/6/7/8/10）。
// 隔离纪律：动态 import 前显式设置临时数据目录，并断言不在生产路径下。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-proxy-tools-"));
process.env.PI_BOXD_DATA_DIR = join(root, "data");
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOX_USER_SKILLS_DIR = join(root, "skills-user");
process.env.PI_BOX_BUILTIN_SKILLS_DIR = join(root, "skills-builtin");
process.env.PI_BOX_MCP_CONFIG = join(root, "mcp.json");

assert.ok(root.startsWith(tmpdir()), "临时根目录应在系统 tmpdir 下");
assert.ok(!process.env.PI_BOXD_DATA_DIR.includes(".pi-boxd"), "数据目录绝不能指向生产数据目录");

const { createProxyRouteTable, isValidProxyPort } = await import("../src/proxy-routes.mjs");
const {
  createProxyToolsExtension,
  ProxyExtension,
  PROXY_TOOL_NAMES,
  proxyRouteTable,
  releaseProxyRoutesForConversations,
  DEFAULT_PROXY_TTL_SECONDS,
  RANDOM_ROUTE_MAX_TTL_SECONDS,
  CUSTOM_PATH_MAX_TTL_SECONDS,
} = await import("../src/proxy-tools.mjs");

const PUBLIC_URL = "https://pi.example.test:8443";
process.env.PI_BOX_PUBLIC_URL = PUBLIC_URL;

/** 模拟一次工具调用：api.snapshot 返回该会话的角色身份。 */
function apiFor(conversationId, actorName = "worker") {
  return {
    conversationId,
    snapshot: async () => ({ project: null, actorType: "agent", actorName }),
  };
}

const textOf = (result) => (result?.output ?? []).map((part) => part.text ?? "").join("");

/** 造一个带可控时钟的工具扩展（租约过期用例）。 */
function timedExtension(initialNow = 0) {
  let now = initialNow;
  const table = createProxyRouteTable({ now: () => now });
  return {
    extension: createProxyToolsExtension({ routeTable: table }),
    table,
    advance: (ms) => { now += ms; },
  };
}

const tool = (ext, name) => ext.tools.find((item) => item.name === name);

// ── AC-1：独立扩展、三个工具、可进目录与白名单 ─────────────────────────

test("AC-1: 独立扩展 pi-box-proxy 注册三个工具，不挂在 pi-box 主扩展上", () => {
  assert.equal(ProxyExtension.name, "pi-box-proxy");
  assert.deepEqual(ProxyExtension.tools.map((item) => item.name), PROXY_TOOL_NAMES);
  assert.deepEqual(PROXY_TOOL_NAMES, ["proxy_route", "proxy_release", "proxy_list"]);
});

test("AC-1: 工具目录可见、可被 tools 白名单勾选；未勾选的会话解析结果里没有代理工具", async () => {
  const { initProvider } = await import("../src/model.mjs");
  const { createHarness } = await import("../src/harness.mjs");
  const { availableToolNames, resolveAgentTools, toolCatalog } = await import("../src/tool-catalog.mjs");
  await initProvider();
  const { harness, context, mcpBridge } = await createHarness();
  try {
    // 工具目录里可见（createHarness 内部已把 registry 快照注入 tool-catalog）。
    for (const name of PROXY_TOOL_NAMES) {
      assert.ok(availableToolNames().includes(name), `目录应可见 ${name}`);
    }
    // 可被白名单勾选。
    const picked = resolveAgentTools(["proxy_route"], [], null, { role: "agent" });
    assert.deepEqual(picked.map((item) => item.name), ["proxy_route"]);
    // 未勾选 = 会话工具集里根本没有代理工具（既有守卫口径：不在集合即不可调用）。
    const unchecked = resolveAgentTools(["read"], [], null, { role: "agent" });
    assert.equal(unchecked.some((item) => PROXY_TOOL_NAMES.includes(item.name)), false);
    // 新增「代理」分组不破坏既有分组（AC-13：报告/系统分组仍在）。
    const catalog = toolCatalog({ role: "agent" });
    const groupNames = catalog.map((item) => item.name);
    assert.ok(groupNames.includes("代理"));
    assert.ok(groupNames.includes("报告"));
    assert.ok(groupNames.includes("系统"));
  } finally {
    await harness.close(context).catch(() => {});
    await mcpBridge.close().catch(() => {});
  }
});

// ── AC-2/3：随机 token 形态 ────────────────────────────────────────────

test("AC-2/3: 默认形态生成 ≥32 字符随机 token，返回 url/path/expires_at/token，无需凭据", async () => {
  const result = await tool(ProxyExtension, "proxy_route").execute({ port: 8080 }, apiFor("conv-a"), {});
  assert.equal(result.details.mode, "random-token");
  assert.match(result.details.token, /^[A-Za-z0-9_-]{32,}$/);
  assert.equal(result.details.path, `/proxy/${result.details.token}`);
  assert.equal(result.details.url, `${PUBLIC_URL}/proxy/${result.details.token}`);
  assert.equal(result.details.port, 8080);
  assert.ok(Number.isFinite(Date.parse(result.details.expires_at)));
  const text = textOf(result);
  assert.match(text, /免凭据/);
  // 随机形态不携带 Basic 凭据。
  const record = proxyRouteTable.find(result.details.token);
  assert.equal(record.user, undefined);
  assert.equal(record.passwordHash, undefined);
  assert.equal(record.conversationId, "conv-a");
});

test("AC-2: 端口非法即拒绝（边界值判定）", async () => {
  for (const port of [0, 70000, 1.5, "8080"]) {
    const result = await tool(ProxyExtension, "proxy_route").execute({ port }, apiFor("conv-a"), {});
    assert.match(textOf(result), /Proxy operation failed.*Invalid port/s, `port=${port} 应被拒绝`);
  }
  assert.ok(isValidProxyPort(1) && isValidProxyPort(65535));
});

test("AC-9: PI_BOX_PUBLIC_URL 未配置时 url 为空并显式说明，不猜 localhost", async () => {
  const saved = process.env.PI_BOX_PUBLIC_URL;
  delete process.env.PI_BOX_PUBLIC_URL;
  try {
    const result = await tool(ProxyExtension, "proxy_route").execute({ port: 9090 }, apiFor("conv-a"), {});
    assert.equal(result.details.url, "");
    assert.match(textOf(result), /PI_BOX_PUBLIC_URL 未配置/);
    assert.match(textOf(result), new RegExp(`path: /proxy/${result.details.token}`));
  } finally {
    process.env.PI_BOX_PUBLIC_URL = saved;
  }
});

// ── AC-4/5：自定义路径形态 ─────────────────────────────────────────────

const STRONG_PASSWORD = "Abcdef12!ghi"; // 12 位，四类全含

test("AC-4: path 必须是 [A-Za-z0-9_-]{3,32} 单段短名，且必须同时传 user 与 password", async () => {
  const bad = await tool(ProxyExtension, "proxy_route").execute(
    { port: 8080, path: "a/b", user: "u", password: STRONG_PASSWORD }, apiFor("conv-a"), {});
  assert.match(textOf(bad), /path must match/);

  const noCred = await tool(ProxyExtension, "proxy_route").execute(
    { port: 8080, path: "myapp" }, apiFor("conv-a"), {});
  assert.match(textOf(noCred), /must provide Basic Auth credentials/);
  assert.match(textOf(noCred), /user and password/);

  const noUser = await tool(ProxyExtension, "proxy_route").execute(
    { port: 8080, path: "myapp", password: STRONG_PASSWORD }, apiFor("conv-a"), {});
  assert.match(textOf(noUser), /missing user/);
});

test("AC-4: 与已有路由（含随机 token 路由）重名即报错", async () => {
  const first = await tool(ProxyExtension, "proxy_route").execute(
    { port: 8080, path: "dup-name", user: "u", password: STRONG_PASSWORD }, apiFor("conv-a"), {});
  assert.equal(first.details.mode, "custom-path");
  const again = await tool(ProxyExtension, "proxy_route").execute(
    { port: 8080, path: "dup-name", user: "u", password: STRONG_PASSWORD }, apiFor("conv-a"), {});
  assert.match(textOf(again), /already taken/);

  // 随机 token 也是「已有路由」：拿活着的随机 token 当自定义路径同样被拒。
  const random = await tool(ProxyExtension, "proxy_route").execute({ port: 8081 }, apiFor("conv-a"), {});
  const clash = await tool(ProxyExtension, "proxy_route").execute(
    { port: 8082, path: random.details.token, user: "u", password: STRONG_PASSWORD }, apiFor("conv-a"), {});
  assert.match(textOf(clash), /already taken/);
});

test("AC-5: 强口令校验——长度 ≥12 且四类至少三类，不满足即拒绝", async () => {
  const weak = await tool(ProxyExtension, "proxy_route").execute(
    { port: 8080, path: "weak-pass", user: "u", password: "Ab1!fg" }, apiFor("conv-a"), {});
  assert.match(textOf(weak), /at least 12 characters/);

  const twoClasses = await tool(ProxyExtension, "proxy_route").execute(
    { port: 8080, path: "two-classes", user: "u", password: "abcdefghijkl12" }, apiFor("conv-a"), {});
  assert.match(textOf(twoClasses), /at least three/);

  // 边界：恰好 12 位、恰好三类（上/小写/数字）→ 放行。
  const ok = await tool(ProxyExtension, "proxy_route").execute(
    { port: 8080, path: "boundary-pass", user: "u", password: "Abcdefghij12" }, apiFor("conv-a"), {});
  assert.equal(ok.details.mode, "custom-path");
  // 表里只存哈希，不存明文。
  const record = proxyRouteTable.find("boundary-pass");
  assert.equal(record.passwordHash.length, 64);
  assert.notEqual(record.passwordHash, "Abcdefghij12");
});

// ── AC-6：租约 ─────────────────────────────────────────────────────────

test("AC-6: 默认 300 秒；可显式传；超形态上限报错并回显上限（不静默截断）", async () => {
  const def = await tool(ProxyExtension, "proxy_route").execute({ port: 8080 }, apiFor("conv-a"), {});
  assert.equal(def.details.ttl_seconds, DEFAULT_PROXY_TTL_SECONDS);

  const explicit = await tool(ProxyExtension, "proxy_route").execute(
    { port: 8080, ttl_seconds: 60 }, apiFor("conv-a"), {});
  assert.equal(explicit.details.ttl_seconds, 60);

  const overRandom = await tool(ProxyExtension, "proxy_route").execute(
    { port: 8080, ttl_seconds: RANDOM_ROUTE_MAX_TTL_SECONDS + 1 }, apiFor("conv-a"), {});
  assert.match(textOf(overRandom), new RegExp(`lease limit of ${RANDOM_ROUTE_MAX_TTL_SECONDS}`));

  const overCustom = await tool(ProxyExtension, "proxy_route").execute(
    { port: 8080, path: "long-ttl", user: "u", password: STRONG_PASSWORD, ttl_seconds: CUSTOM_PATH_MAX_TTL_SECONDS + 1 },
    apiFor("conv-a"), {});
  assert.match(textOf(overCustom), new RegExp(`lease limit of ${CUSTOM_PATH_MAX_TTL_SECONDS}`));

  // 边界：恰好等于上限 → 放行。
  const atCap = await tool(ProxyExtension, "proxy_route").execute(
    { port: 8080, ttl_seconds: RANDOM_ROUTE_MAX_TTL_SECONDS }, apiFor("conv-a"), {});
  assert.equal(atCap.details.ttl_seconds, RANDOM_ROUTE_MAX_TTL_SECONDS);

  const badTtl = await tool(ProxyExtension, "proxy_route").execute(
    { port: 8080, ttl_seconds: 0 }, apiFor("conv-a"), {});
  assert.match(textOf(badTtl), /positive integer/);
});

// ── AC-7/8：释放与列表（可控时钟） ─────────────────────────────────────

test("AC-7: proxy_release 释放本会话自己的路由；释放后查表 404（未知）", async () => {
  const { extension, table } = timedExtension();
  const created = await tool(extension, "proxy_route").execute({ port: 8080 }, apiFor("conv-a"), {});
  const token = created.details.token;
  assert.ok(table.find(token));

  const released = await tool(extension, "proxy_release").execute({ token }, apiFor("conv-a"), {});
  assert.match(textOf(released), /已释放/);
  assert.equal(table.find(token), null);

  // 重复释放 → 不存在。
  const again = await tool(extension, "proxy_release").execute({ token }, apiFor("conv-a"), {});
  assert.match(textOf(again), /not found/);
});

test("AC-7: 释放别人的路由被拒绝并说明", async () => {
  const { extension } = timedExtension();
  const created = await tool(extension, "proxy_route").execute({ port: 8080 }, apiFor("conv-a"), {});
  const stolen = await tool(extension, "proxy_release").execute(
    { token: created.details.token }, apiFor("conv-b"), {});
  assert.match(textOf(stolen), /belongs to another conversation/);
  // 没被释放。
  const listed = await tool(extension, "proxy_list").execute({}, apiFor("conv-a"), {});
  assert.match(textOf(listed), /1 条有效代理路由/);
});

test("AC-8: proxy_list 只列本会话仍有效的路由，含 url/path/port/expires_at/剩余租约", async () => {
  const { extension, advance } = timedExtension(1_000);
  await tool(extension, "proxy_route").execute(
    { port: 8080, path: "list-me", user: "u", password: STRONG_PASSWORD }, apiFor("conv-a"), {});
  await tool(extension, "proxy_route").execute({ port: 9090 }, apiFor("conv-a"), {});
  await tool(extension, "proxy_route").execute({ port: 7070 }, apiFor("conv-b"), {});

  const listed = await tool(extension, "proxy_list").execute({}, apiFor("conv-a"), {});
  assert.equal(listed.details.length, 2, "只应列出本会话的 2 条");
  assert.equal(listed.details.some((item) => item.token === "list-me"), true);
  assert.equal(listed.details.every((item) => item.url.startsWith(PUBLIC_URL)), true);
  assert.equal(listed.details.every((item) => typeof item.expires_at === "string" && item.port > 0), true);
  assert.match(textOf(listed), /剩余租约 \d+ 秒/);

  // 租约到期后不再列出（lookup 口径：过期即失效）。
  advance(301_000);
  const after = await tool(extension, "proxy_list").execute({}, apiFor("conv-a"), {});
  assert.match(textOf(after), /没有仍有效/);
});

// ── AC-10：会话删除保底回收（真实 harness + 临时数据目录） ─────────────

test("AC-10: 会话记账删除 / 离线物理清理都会回收该会话的代理路由", async () => {
  const { initProvider } = await import("../src/model.mjs");
  const { createHarness } = await import("../src/harness.mjs");
  const { saveAssistantFile } = await import("../src/agents.mjs");
  const { createProjectConversation } = await import("../src/project-conversation.mjs");
  const { markConversationDestroyed, savePendingDestroy, cleanDestroyedProjects } =
    await import("../src/project-destroy.mjs");

  const PROJECT = "proxy-reclaim";
  await mkdir(join(root, "workspace", PROJECT), { recursive: true });

  const rt = await createHarness();
  const { harness, context, mcpBridge } = rt;
  // 票 #156：定义存储在数据库里，种子写入必须在 createHarness 之后。
  await saveAssistantFile(PROJECT, { tools: [], mcps: [], agents: [], instructions: "助理PROMPT" });
  const convA = await createProjectConversation(harness, PROJECT, context);
  const convB = await createProjectConversation(harness, PROJECT, context);

  // 直接经工具面申请（与生产同一条路径：token 记在会话名下）。
  const routeA = await tool(ProxyExtension, "proxy_route").execute({ port: 8080 }, apiFor(String(convA.id)), {});
  const routeB = await tool(ProxyExtension, "proxy_route").execute({ port: 9090 }, apiFor(String(convB.id)), {});
  assert.ok(proxyRouteTable.find(routeA.details.token));
  assert.ok(proxyRouteTable.find(routeB.details.token));

  // 路径一：单会话删除记账（markConversationDestroyed）→ 立即回收。
  await markConversationDestroyed({ conversationId: convA.id });
  assert.equal(proxyRouteTable.find(routeA.details.token), null, "记账删除后路由应立即回收");
  assert.ok(proxyRouteTable.find(routeB.details.token), "其它会话的路由不受影响");

  // 路径二：离线物理清理（cleanDestroyedProjects）→ 兜底回收。
  await savePendingDestroy([{ kind: "conversation", conversationId: convB.id, recordedAt: new Date().toISOString() }]);
  await harness.close(context).catch(() => {});
  const result = await cleanDestroyedProjects([{ kind: "conversation", conversationId: convB.id }]);
  assert.equal(result.error, null);
  assert.equal(proxyRouteTable.find(routeB.details.token), null, "物理清理后路由应被回收");
  await mcpBridge.close().catch(() => {});

  // releaseProxyRoutesForConversations 对不存在的会话幂等。
  assert.deepEqual(releaseProxyRoutesForConversations([999999]), []);
});

test.after(async () => {
  await rm(root, { recursive: true, force: true });
});