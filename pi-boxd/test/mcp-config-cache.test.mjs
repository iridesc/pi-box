// 票 #129：MCP 配置读缓存 + 变更失效。
//
// 覆盖：
// - AC-1：连续两次 GET /api/mcp（TTL 内配置未变）返回相同内容，且只读盘一次
//         （用 loadMcpConfigCached 的读盘计数 / 实际文件读取次数断言）。
// - AC-2：TTL 过期后再次读取会重新读盘并反映磁盘上的变更。
// - AC-3：POST /api/mcp 保存 / 删除（含启停）成功后缓存立即失效，下一次 GET 读到新配置。
// - AC-4：/api/mcp/status 语义不变（全部配置过的 server + 运行时连接状态），不受缓存影响。
// - AC-5：TTL 可用环境变量 PI_BOX_MCP_CACHE_TTL_MS 覆盖（与 snapshot-cache 同口径）。
//
// 全部用例用 mkdtemp 临时目录（env 在动态 import 之前赋值），不触碰生产数据目录。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-mcp-config-cache-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
process.env.PI_BOX_MCP_CONFIG = join(root, "mcp.json");
await mkdir(join(root, "workspace"), { recursive: true });
await mkdir(join(root, "meta"), { recursive: true });

const mcpPath = process.env.PI_BOX_MCP_CONFIG;
const writeMcp = (servers) => writeFile(mcpPath, JSON.stringify({ mcpServers: servers }, null, 2), "utf-8");
const readMcp = async () => JSON.parse(await readFile(mcpPath, "utf-8"));

await writeMcp({});

const { buildExtraRoutes } = await import("../src/routes.mjs");
const {
  loadMcpConfigCached,
  invalidateMcpConfigCache,
  mcpConfigCacheStats,
  saveMcpConfig,
} = await import("../src/io.mjs");
const { getMcpConfigCached } = await import("../src/mcp-config-cache.mjs");

function fakeHarness() {
  return {
    async commit(fn) { return fn({ scanConversations: () => ({ items: [] }) }); },
    async snapshot() { return null; },
  };
}

/** 只读替身：statusCatalog 返回的内容用来证明 /api/mcp/status 与缓存无关（AC-4）。 */
function fakeMcpBridge({ servers = [], onReload } = {}) {
  return {
    reloads: 0,
    async reload() { this.reloads += 1; if (onReload) return onReload(); return {}; },
    async statusCatalog() { return servers; },
  };
}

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

test.after(async () => { await rm(root, { recursive: true, force: true }); });

test("AC-1：TTL 内连续两次 GET /api/mcp 只读盘一次，两次返回相同内容", async () => {
  invalidateMcpConfigCache();
  await writeMcp({ demo: { command: "node", args: ["-v"] } });
  // 用「读盘计数」直接断言：读取期间文件 mtime 不变，只有 loader 被真正调用一次。
  let loaderCalls = 0;
  const loader = async () => {
    loaderCalls += 1;
    return JSON.parse(await readFile(mcpPath, "utf-8"));
  };
  const first = await getMcpConfigCached(loader);
  const second = await getMcpConfigCached(loader);
  assert.equal(loaderCalls, 1, "TTL 内第二次读取不得再读盘");
  assert.equal(second, first, "TTL 内命中同一份缓存对象");

  // 路由口径：GET /api/mcp 两次返回完全相同 JSON。
  invalidateMcpConfigCache();
  const routes = buildExtraRoutes(fakeHarness(), {}, fakeMcpBridge());
  const readsBefore = mcpConfigCacheStats().reads;
  const res1 = await call(routes["/api/mcp"], { method: "GET", url: "/api/mcp", headers: { host: "x" } });
  const res2 = await call(routes["/api/mcp"], { method: "GET", url: "/api/mcp", headers: { host: "x" } });
  assert.equal(res1.status, 200);
  assert.equal(res2.status, 200);
  assert.equal(res1.body, res2.body, "两次 GET /api/mcp 返回相同内容");
  assert.equal(mcpConfigCacheStats().reads, readsBefore + 1, "两次 GET 只读盘一次");
  assert.ok(mcpConfigCacheStats().hits >= 1, "第二次命中缓存");
});

test("AC-2：TTL 过期后再次读取会重新读盘并反映磁盘上的变更", async () => {
  invalidateMcpConfigCache();
  process.env.PI_BOX_MCP_CACHE_TTL_MS = "40";
  try {
    await writeMcp({ demo: { command: "node", args: ["-v"] } });
    const first = await loadMcpConfigCached();
    assert.ok(first.mcpServers.demo, "首次读到 demo");

    // 磁盘变更（绕过 saveMcpConfig，故意不触发主动失效）→ TTL 内仍命中旧值。
    await writeMcp({ demo: { command: "node", args: ["-v"] }, added: { url: "http://example.com/mcp" } });
    const cached = await loadMcpConfigCached();
    assert.equal(cached.mcpServers.added, undefined, "TTL 内仍命中旧缓存");

    // 等 TTL 过期 → 重新读盘并看到新内容。
    await new Promise((resolve) => setTimeout(resolve, 80));
    const fresh = await loadMcpConfigCached();
    assert.ok(fresh.mcpServers.added, "TTL 过期后重读应看到磁盘上的新增 server");
    assert.deepEqual(fresh, JSON.parse(await readFile(mcpPath, "utf-8")));
  } finally {
    delete process.env.PI_BOX_MCP_CACHE_TTL_MS;
    invalidateMcpConfigCache();
  }
});

test("AC-3：POST /api/mcp 保存 / 删除成功后缓存立即失效，下一次 GET 读到新配置", async () => {
  invalidateMcpConfigCache();
  await writeMcp({});
  const routes = buildExtraRoutes(fakeHarness(), {}, fakeMcpBridge());

  // 先读一次把缓存填上。
  const before = await call(routes["/api/mcp"], { method: "GET", url: "/api/mcp", headers: { host: "x" } });
  assert.deepEqual(JSON.parse(before.body).mcpServers, {});

  // 保存（含启停：enabled=false 也是一次配置保存）。
  const saved = await call(routes["/api/mcp"], {
    method: "POST",
    headers: { host: "x" },
    body: { name: "demo", config: { command: "node", args: ["-v"], enabled: false } },
  });
  assert.equal(saved.status, null);
  assert.equal(JSON.parse(saved.body).ok, true, "保存应成功");
  const afterSave = await call(routes["/api/mcp"], { method: "GET", url: "/api/mcp", headers: { host: "x" } });
  const savedPayload = JSON.parse(afterSave.body);
  assert.ok(savedPayload.mcpServers.demo, "保存后 GET 应立刻看到新配置");
  assert.equal(savedPayload.mcpServers.demo.enabled, false);
  assert.deepEqual(await readMcp(), savedPayload, "磁盘与 GET 结果一致");

  // 启停（改 enabled=true 再存）→ 再次立即失效。
  const toggled = await call(routes["/api/mcp"], {
    method: "POST",
    headers: { host: "x" },
    body: { name: "demo", config: { command: "node", args: ["-v"], enabled: true } },
  });
  assert.equal(JSON.parse(toggled.body).ok, true, "启停保存应成功");
  const afterToggle = await call(routes["/api/mcp"], { method: "GET", url: "/api/mcp", headers: { host: "x" } });
  assert.equal(JSON.parse(afterToggle.body).mcpServers.demo.enabled, true, "启停后 GET 立刻反映");

  // 删除 → 立即失效，且磁盘已删除。
  const deleted = await call(routes["/api/mcp"], {
    method: "POST",
    headers: { host: "x" },
    body: { name: "demo", delete: true },
  });
  assert.equal(JSON.parse(deleted.body).ok, true, "删除应成功");
  const afterDelete = await call(routes["/api/mcp"], { method: "GET", url: "/api/mcp", headers: { host: "x" } });
  assert.equal(JSON.parse(afterDelete.body).mcpServers.demo, undefined, "删除后 GET 立刻看不到");
  assert.deepEqual((await readMcp()).mcpServers, {});
  assert.ok(mcpConfigCacheStats().invalidations >= 3, "三次写入各失效一次");
});

test("AC-4：/api/mcp/status 语义不变，仍返回全部配置过的 server 与运行时连接状态", async () => {
  invalidateMcpConfigCache();
  await writeMcp({
    good: { command: "node", args: ["-v"] },
    off: { command: "node", args: ["-v"], enabled: false },
  });
  const runtimeCatalog = [
    { server: "good", enabled: true, connected: true, error: null, attempts: 0, at: null, tools: [] },
    { server: "off", enabled: false, connected: false, error: "disabled", attempts: 0, at: null, tools: [] },
  ];
  const routes = buildExtraRoutes(fakeHarness(), {}, fakeMcpBridge({ servers: runtimeCatalog }));

  const status = await call(routes["/api/mcp/status"], { method: "GET", url: "/api/mcp/status", headers: { host: "x" } });
  assert.equal(status.status, 200);
  const payload = JSON.parse(status.body);
  assert.deepEqual(payload.servers.map((entry) => entry.server), ["good", "off"]);
  assert.equal(payload.servers.find((entry) => entry.server === "good").connected, true);
  assert.equal(payload.servers.find((entry) => entry.server === "off").error, "disabled");

  // 缓存命中与失效都不影响 status（数据来自 mcpBridge.statusCatalog，不是配置缓存）。
  await call(routes["/api/mcp"], { method: "GET", url: "/api/mcp", headers: { host: "x" } });
  invalidateMcpConfigCache();
  const statusAgain = await call(routes["/api/mcp/status"], { method: "GET", url: "/api/mcp/status", headers: { host: "x" } });
  assert.deepEqual(JSON.parse(statusAgain.body), payload);
});

test("AC-5：TTL 可用 PI_BOX_MCP_CACHE_TTL_MS 覆盖（与 snapshot-cache 同口径）", async () => {
  invalidateMcpConfigCache();
  delete process.env.PI_BOX_MCP_CACHE_TTL_MS;
  assert.equal(mcpConfigCacheStats().ttlMs, 2000, "默认 2s（与 PI_BOX_STATIC_CACHE_TTL_MS 默认一致）");

  process.env.PI_BOX_MCP_CACHE_TTL_MS = "7";
  assert.equal(mcpConfigCacheStats().ttlMs, 7, "环境变量可覆盖 TTL");
  process.env.PI_BOX_MCP_CACHE_TTL_MS = "0";
  assert.equal(mcpConfigCacheStats().ttlMs, 0, "0 表示每次读取都重读（等价于不缓存）");
  process.env.PI_BOX_MCP_CACHE_TTL_MS = "not-a-number";
  assert.equal(mcpConfigCacheStats().ttlMs, 2000, "非法值回退默认");
  process.env.PI_BOX_MCP_CACHE_TTL_MS = "";
  assert.equal(mcpConfigCacheStats().ttlMs, 2000, "空串回退默认");
  delete process.env.PI_BOX_MCP_CACHE_TTL_MS;

  // TTL=0：每次读取都重新读盘。
  process.env.PI_BOX_MCP_CACHE_TTL_MS = "0";
  try {
    invalidateMcpConfigCache();
    await writeMcp({ zero: { command: "node", args: ["-v"] } });
    const readsBefore = mcpConfigCacheStats().reads;
    await loadMcpConfigCached();
    await loadMcpConfigCached();
    assert.equal(mcpConfigCacheStats().reads, readsBefore + 2, "TTL=0 时每次读取都读盘");
  } finally {
    delete process.env.PI_BOX_MCP_CACHE_TTL_MS;
    invalidateMcpConfigCache();
  }
});
