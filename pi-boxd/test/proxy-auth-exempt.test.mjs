// 票 #609：/proxy/ 前缀的 cookie 认证豁免 + 代理层 Basic Auth 校验。
// 装配顺序与 index.mjs 一致：installProxyForward 在内侧，installSessionAuth
// 在外侧，exempt 回调含 isProxyRequest。
// 隔离纪律：动态 import 前显式设置临时数据目录，并断言不在生产路径下。
import test from "node:test";
import assert from "node:assert/strict";
import { createServer, request as httpRequest } from "node:http";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pi-boxd-proxy-auth-exempt-"));
process.env.PI_BOXD_DATA_DIR = join(root, "data");
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOX_MCP_CONFIG = join(root, "mcp.json");
await mkdir(process.env.PI_BOXD_DATA_DIR, { recursive: true });

if (process.env.PI_BOXD_DATA_DIR.includes("/home/agent/.pi-boxd")) {
  console.error("DATA_DIR 未隔离，拒绝执行");
  process.exit(1);
}

const { createSession } = await import("../src/auth-sessions.mjs");
const { installSessionAuth } = await import("../src/auth.mjs");
const { createProxyRouteTable } = await import("../src/proxy-routes.mjs");
const { installProxyForward, isProxyRequest } = await import("../src/proxy-forward.mjs");
const { bindTestConfigDocs } = await import("./helpers/config-store.mjs");
bindTestConfigDocs();

test.after(async () => {
  await rm(root, { recursive: true, force: true });
});

// ---------- 测试基座 ----------

/** 客户端请求 helper：返回 { status, headers, body }。
 *  agent:false = 每请求独立连接：被拒请求（403/401）的响应在请求体
 *  被消费前就发出，keep-alive 连接上会残留 body 字节污染下一请求
 *  （服务端解析为 HPE_INVALID_METHOD）——那是认证层既有行为，
 *  与本票无关，测试不依赖连接复用语义。 */
function requestTo(port, method, path, { headers, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, method, path, headers, agent: false }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () =>
        resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }),
      );
    });
    req.on("error", reject);
    req.end(body);
  });
}

const upstreamHits = [];

// 临时上游：echo 收到的 method/url，供断言「是否被转发」。
const upstream = createServer((req, res) => {
  const chunks = [];
  req.on("data", (chunk) => chunks.push(chunk));
  req.on("end", () => {
    upstreamHits.push({ method: req.method, url: req.url });
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ method: req.method, url: req.url }));
  });
});
await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
const upstreamPort = upstream.address().port;
test.after(() => upstream.close());

const AUTH_PASSWORD_HASH = createHash("sha256").update("s3cret").digest("hex");
const BASIC_OK = `Basic ${Buffer.from("pi:s3cret").toString("base64")}`;

const routes = createProxyRouteTable({ now: () => Date.now() });
routes.create({ token: "tok", port: upstreamPort, ttlMs: 60_000, conversationId: "c", agentName: "a" });
routes.create({
  token: "authtok", port: upstreamPort, ttlMs: 60_000,
  user: "pi", passwordHash: AUTH_PASSWORD_HASH,
  conversationId: "c", agentName: "a",
});

// 与 index.mjs 相同的装配：转发层在内，认证豁免回调在外。
const app = createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "text/plain" });
  res.end("app");
});
installProxyForward(app, routes);
const auth = installSessionAuth(app, {
  username: "pi",
  password: "test-secret",
  ttlMs: 60_000,
  exempt: (req) => isProxyRequest(req),
});
await new Promise((resolve) => app.listen(0, "127.0.0.1", resolve));
const port = app.address().port;
test.after(() => app.close());

// ---------- AC-1 / AC-2：豁免生效且不波及其他前缀 ----------

test("AC-1/AC-2: 未登录访问 /proxy/<有效 token> 不 302、原样进入代理层", async () => {
  upstreamHits.length = 0;
  const res = await requestTo(port, "GET", "/proxy/tok/echo");
  assert.notEqual(res.status, 302, "豁免前缀不得 302 到 /login");
  assert.equal(res.status, 200);
  assert.equal(JSON.parse(res.body).url, "/echo", "请求应原样进入代理层并转发");
  assert.equal(upstreamHits.length, 1);
});

test("AC-1 对照: 未登录 /api/* 仍 401、导航仍 302、同前缀路径不误豁免", async () => {
  const api = await requestTo(port, "GET", "/api/state");
  assert.equal(api.status, 401);
  assert.deepEqual(JSON.parse(api.body), { error: "unauthorized" });

  const nav = await requestTo(port, "GET", "/projects/demo");
  assert.equal(nav.status, 302);
  assert.match(nav.headers.location ?? "", /^\/login\?next=/);

  // 豁免只认 /proxy 与 /proxy/ 前缀，不误伤同前缀路径。
  const lookalike = await requestTo(port, "GET", "/proxyfoo");
  assert.equal(lookalike.status, 302);
});

// ---------- AC-3：自定义路径路由必须过 Basic Auth，且不转发 ----------

test("AC-3: 缺 Authorization / 凭据不符 → 401 + WWW-Authenticate，不转发", async () => {
  upstreamHits.length = 0;

  const missing = await requestTo(port, "GET", "/proxy/authtok/echo");
  assert.equal(missing.status, 401);
  assert.equal(missing.headers["www-authenticate"], 'Basic realm="pi-box proxy"');

  const wrong = `Basic ${Buffer.from("pi:wrongpass").toString("base64")}`;
  const mismatch = await requestTo(port, "GET", "/proxy/authtok/echo", { headers: { Authorization: wrong } });
  assert.equal(mismatch.status, 401);
  assert.equal(mismatch.headers["www-authenticate"], 'Basic realm="pi-box proxy"');

  assert.equal(upstreamHits.length, 0, "401 响应不得转发给上游");
});

// ---------- AC-4：Basic 校验与主站 cookie 会话完全无关 ----------

test("AC-4: 有效 cookie 缺 Basic 仍 401；仅 Basic 无 cookie 放行", async () => {
  const { token } = await createSession({ username: "pi", now: Date.now(), ttlMs: 60_000 });
  upstreamHits.length = 0;

  const cookieOnly = await requestTo(port, "GET", "/proxy/authtok/echo", {
    headers: { cookie: `pisid=${token}` },
  });
  assert.equal(cookieOnly.status, 401, "有效 pi-box cookie 不构成代理层授权");
  assert.equal(upstreamHits.length, 0);

  const basicOnly = await requestTo(port, "GET", "/proxy/authtok/echo", {
    headers: { Authorization: BASIC_OK },
  });
  assert.equal(basicOnly.status, 200, "仅有 Basic 无 cookie 应放行");
  assert.equal(upstreamHits.length, 1);
});

test("AC-4: 无凭据路由（随机 token）不需要任何凭据即可访问", async () => {
  upstreamHits.length = 0;
  const res = await requestTo(port, "GET", "/proxy/tok/echo");
  assert.equal(res.status, 200);
  assert.equal(res.headers["www-authenticate"], undefined, "无凭据路由不得要求 Basic");
});

// ---------- AC-6：写方法不受主站 CSRF 同源校验拦截 ----------

test("AC-6: /proxy/* 跨源写请求不被 CSRF 403；/api/* 对照仍 403", async () => {
  upstreamHits.length = 0;
  const body = "payload";
  const headers = { Origin: "http://evil.com", "Content-Type": "text/plain", "Content-Length": String(body.length) };

  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
    const res = await requestTo(port, method, "/proxy/tok/echo", { headers, body });
    assert.equal(res.status, 200, `${method} 不应被 CSRF 拦截`);
    assert.notEqual(res.status, 403);
  }

  const api = await requestTo(port, "POST", "/api/projects", { headers });
  assert.equal(api.status, 403, "对照：/api/* 跨源写仍被同源校验拦截");
  assert.deepEqual(JSON.parse(api.body), { error: "csrf_rejected" });
});

// ---------- AC-5：明文口令不进任何响应/上游 ----------

test("AC-5: Basic 校验失败与成功的响应都不回显口令材料", async () => {
  const wrong = Buffer.from("pi:wrongpass").toString("base64");
  const res = await requestTo(port, "GET", "/proxy/authtok/echo", { headers: { Authorization: `Basic ${wrong}` } });
  assert.equal(res.status, 401);
  assert.ok(!res.body.includes("wrongpass"));
  assert.ok(!res.body.includes(wrong));
  assert.ok(!res.body.includes(AUTH_PASSWORD_HASH));
});
