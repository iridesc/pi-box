// 票 #505：/api/mcp-tokens CRUD 端点（AC-3～AC-8）。
// 隔离纪律：helpers/isolated-env.mjs 在任何动态 import ../src/* 之前隔离 env；
// 服务栈与 index.mjs 同构：业务路由（含 /mcp）→ installSessionAuth。
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { rm } from "node:fs/promises";
import { createIsolatedTestEnv } from "./helpers/isolated-env.mjs";

const root = createIsolatedTestEnv("pibox-mcp-tokens-api-");
assert.ok(!process.env.PI_BOXD_DATA_DIR.includes("/home/agent/.pi-boxd"));

const { installSessionAuth } = await import("../src/auth.mjs");
const { createSession } = await import("../src/auth-sessions.mjs");
const { mcpTokensRoutes } = await import("../src/routes-mcp-tokens.mjs");
const { mcpEndpointRoutes, isMcpEndpointRequest } = await import("../src/mcp-server.mjs");
const { hashMcpToken, loadMcpTokens } = await import("../src/mcp-tokens.mjs");
// 票 #528：token 与登录会话都存 durable 文档（测试用独立内存 Session）。
const { bindTestConfigDocs } = await import("./helpers/config-store.mjs");
bindTestConfigDocs();

test.after(async () => {
  await rm(root, { recursive: true, force: true });
});

const PASSWORD = "s3cret-test";

/** token 存储的当前快照（原读 mcp-tokens.json 文件的等义替代）。 */
const tokensRaw = async () => JSON.stringify(await loadMcpTokens());

// 与 index.mjs 相同的装配顺序：/api/mcp-tokens + /mcp → installSessionAuth（/mcp 豁免）。
async function withStack(fn) {
  const routes = {
    ...mcpTokensRoutes(),
    ...mcpEndpointRoutes({ harness: {}, context: {} }),
  };
  const server = createServer();
  server.on("request", (req, res) => {
    const pathname = new URL(req.url, "http://local").pathname;
    const route = routes[pathname];
    if (!route) {
      res.writeHead(404, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: "not_found" }));
    }
    const methods = route.methods ?? [route.method];
    if (!methods.includes(req.method)) {
      res.writeHead(405, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: "method_not_allowed" }));
    }
    return route.handler(req, res);
  });
  installSessionAuth(server, {
    username: "pi",
    password: PASSWORD,
    exempt: (req) => isMcpEndpointRequest(req),
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const { token: sessionToken } = await createSession({ username: "pi" });
  try {
    await fn({ base, cookie: `pisid=${sessionToken}` });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const jsonFetch = (base, path, options = {}) =>
  fetch(`${base}${path}`, { headers: { "Content-Type": "application/json" }, ...options });

test("AC-7: 未登录一律 401（GET/POST/PATCH/DELETE 都不能管理 token）", async () => {
  await withStack(async ({ base }) => {
    const cases = [
      ["GET", "/api/mcp-tokens"],
      ["POST", "/api/mcp-tokens"],
      ["PATCH", "/api/mcp-tokens"],
      ["DELETE", "/api/mcp-tokens?id=whatever"],
    ];
    for (const [method, path] of cases) {
      const res = await jsonFetch(base, path, { method });
      assert.equal(res.status, 401, `${method} ${path} 未登录应 401`);
    }
  });
});

test("AC-3/AC-7: 创建 → 响应带一次明文；入库只有 hash；GET 列表无明文无 hash", async () => {
  await withStack(async ({ base, cookie }) => {
    const created = await jsonFetch(base, "/api/mcp-tokens", {
      method: "POST", headers: { "Content-Type": "application/json", cookie },
      body: JSON.stringify({ name: "cli-1" }),
    });
    assert.equal(created.status, 200);
    const { token, record } = await created.json();
    assert.ok(token.startsWith("pibx_"), "创建响应应返回明文 token");
    assert.equal(record.name, "cli-1");
    assert.equal(record.enabled, true);
    assert.equal(record.lastUsedAt, null);
    assert.equal(record.hash, undefined, "创建响应也不回传 hash");

    // AC-3：durable 文档里只有 hash，没有明文（票 #528）。
    const raw = await tokensRaw();
    assert.ok(!raw.includes(token), "入库不得含 token 明文");
    assert.ok(raw.includes(hashMcpToken(token)), "入库应只存 sha256 hash");

    // AC-7：列表响应不含 hash 字段、不含明文。
    const list = await jsonFetch(base, "/api/mcp-tokens", { headers: { cookie } });
    assert.equal(list.status, 200);
    const body = await list.text();
    assert.ok(!body.includes(token), "GET 列表不得回传 token 明文");
    assert.ok(!body.includes(record.hash ?? hashMcpToken(token)), "GET 列表不得回传 hash");
    const { tokens } = JSON.parse(body);
    assert.equal(tokens.length, 1);
    assert.deepEqual(Object.keys(tokens[0]).sort(), ["createdAt", "enabled", "id", "lastUsedAt", "name"]);
  });
});

test("AC-4: 重命名只改 name，hash 不变，响应无明文", async () => {
  await withStack(async ({ base, cookie }) => {
    const { token, record } = await (await jsonFetch(base, "/api/mcp-tokens", {
      method: "POST", headers: { "Content-Type": "application/json", cookie },
      body: JSON.stringify({ name: "old-name" }),
    })).json();

    const res = await jsonFetch(base, "/api/mcp-tokens", {
      method: "PATCH", headers: { "Content-Type": "application/json", cookie },
      body: JSON.stringify({ id: record.id, name: "new-name" }),
    });
    assert.equal(res.status, 200);
    const { token: updated } = await res.json();
    assert.equal(updated.name, "new-name");
    assert.equal(updated.hash, undefined, "重命名响应不得回传 hash");

    const raw = await tokensRaw();
    assert.ok(raw.includes(hashMcpToken(token)), "重命名后 hash 不变（原 token 仍可用）");
    assert.ok(raw.includes("new-name"));
  });
});

test("AC-5: 停用立即生效（/mcp → 401），重新启用恢复", async () => {
  await withStack(async ({ base, cookie }) => {
    const { token, record } = await (await jsonFetch(base, "/api/mcp-tokens", {
      method: "POST", headers: { "Content-Type": "application/json", cookie },
      body: JSON.stringify({ name: "toggle-me" }),
    })).json();
    const initialize = {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
    };
    assert.equal((await jsonFetch(base, "/mcp", initialize)).status, 200, "初始应可用");

    const off = await jsonFetch(base, "/api/mcp-tokens", {
      method: "PATCH", headers: { "Content-Type": "application/json", cookie },
      body: JSON.stringify({ id: record.id, enabled: false }),
    });
    assert.equal(off.status, 200);
    assert.equal((await jsonFetch(base, "/mcp", initialize)).status, 401, "停用后 /mcp 应 401");

    const on = await jsonFetch(base, "/api/mcp-tokens", {
      method: "PATCH", headers: { "Content-Type": "application/json", cookie },
      body: JSON.stringify({ id: record.id, enabled: true }),
    });
    assert.equal(on.status, 200);
    assert.equal((await jsonFetch(base, "/mcp", initialize)).status, 200, "重新启用后恢复");
  });
});

test("AC-6: 删除立即生效（/mcp → 401）", async () => {
  await withStack(async ({ base, cookie }) => {
    const { token, record } = await (await jsonFetch(base, "/api/mcp-tokens", {
      method: "POST", headers: { "Content-Type": "application/json", cookie },
      body: JSON.stringify({ name: "delete-me" }),
    })).json();

    const res = await jsonFetch(base, `/api/mcp-tokens?id=${record.id}`, {
      method: "DELETE", headers: { cookie },
    });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).ok, true);

    const mcp = await jsonFetch(base, "/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
    });
    assert.equal(mcp.status, 401, "删除后 /mcp 应 401");
  });
});

test("AC-8: 写请求走 CSRF 同源校验（跨源 403，同源放行）", async () => {
  await withStack(async ({ base, cookie }) => {
    const host = new URL(base).host;
    const writes = [
      { method: "POST", path: "/api/mcp-tokens", body: JSON.stringify({ name: "csrf-1" }) },
      { method: "PATCH", path: "/api/mcp-tokens", body: JSON.stringify({ id: "x", enabled: false }) },
      { method: "DELETE", path: "/api/mcp-tokens?id=x" },
    ];
    for (const write of writes) {
      const cross = await jsonFetch(base, write.path, {
        method: write.method,
        headers: { "Content-Type": "application/json", cookie, Origin: "http://evil.com" },
        body: write.body,
      });
      assert.equal(cross.status, 403, `${write.method} 跨源应 403`);

      const same = await jsonFetch(base, write.path, {
        method: write.method,
        headers: { "Content-Type": "application/json", cookie, Origin: `http://${host}` },
        body: write.body,
      });
      assert.notEqual(same.status, 403, `${write.method} 同源不得被 CSRF 拦`);
    }
  });
});

test("入口校验：name 缺失/为空 → 400；未知 id → 404", async () => {
  await withStack(async ({ base, cookie }) => {
    const headers = { "Content-Type": "application/json", cookie };
    assert.equal((await jsonFetch(base, "/api/mcp-tokens", { method: "POST", headers, body: "{}" })).status, 400);
    assert.equal((await jsonFetch(base, "/api/mcp-tokens", { method: "POST", headers, body: JSON.stringify({ name: "  " }) })).status, 400);
    assert.equal((await jsonFetch(base, "/api/mcp-tokens", { method: "PATCH", headers, body: JSON.stringify({ name: "x" }) })).status, 400, "缺 id → 400");
    assert.equal((await jsonFetch(base, "/api/mcp-tokens", { method: "PATCH", headers, body: JSON.stringify({ id: "nope", name: "x" }) })).status, 404);
    assert.equal((await jsonFetch(base, "/api/mcp-tokens", { method: "DELETE", headers })).status, 400, "DELETE 缺 id → 400");
    assert.equal((await jsonFetch(base, "/api/mcp-tokens?id=nope", { method: "DELETE", headers })).status, 404);
  });
});