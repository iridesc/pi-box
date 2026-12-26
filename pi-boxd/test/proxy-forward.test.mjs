// 票 #608 AC-2..AC-7：/proxy/* 转发核心（真实上游 = 测试内起的临时回环 server）。
// 隔离纪律：动态 import 前显式设置临时数据目录，并断言不在生产路径下。
import test from "node:test";
import assert from "node:assert/strict";
import { createServer, request as httpRequest } from "node:http";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pi-boxd-proxy-forward-"));
process.env.PI_BOXD_DATA_DIR = join(root, "data");
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOX_MCP_CONFIG = join(root, "mcp.json");

if (process.env.PI_BOXD_DATA_DIR.includes("/home/agent/.pi-boxd")) {
  console.error("DATA_DIR 未隔离，拒绝执行");
  process.exit(1);
}

const { createProxyRouteTable } = await import("../src/proxy-routes.mjs");
const {
  createProxyHandler,
  installProxyForward,
  isProxyRequest,
  PROXY_UPSTREAM_TIMEOUT_MS,
} = await import("../src/proxy-forward.mjs");

test.after(async () => {
  await rm(root, { recursive: true, force: true });
});

// ---------- 测试基座 ----------

/** 客户端请求 helper：返回 { status, headers, body }。 */
function requestTo(port, method, path, { headers, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, method, path, headers }, (res) => {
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
let upstreamStreamEndedAt = 0;

// 临时上游：echo 收到的 method/url/headers/body；/stream 模拟 SSE 分段写入。
const upstream = createServer((req, res) => {
  const chunks = [];
  req.on("data", (chunk) => chunks.push(chunk));
  req.on("end", () => {
    const body = Buffer.concat(chunks).toString("utf8");
    if (req.url === "/stream") {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      setTimeout(() => res.write("event: one\ndata: 1\n\n"), 50);
      setTimeout(() => {
        upstreamStreamEndedAt = Date.now();
        res.end();
      }, 450);
      return;
    }
    upstreamHits.push({ method: req.method, url: req.url, headers: req.headers, body });
    if (req.url === "/redirect") {
      res.writeHead(302, { Location: "/elsewhere?x=1", "Set-Cookie": "session=abc; Path=/" });
      res.end();
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ method: req.method, url: req.url, headers: req.headers, body }));
  });
});

// 永不响应的上游（504 用）。
const silentUpstream = createServer(() => {});

await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
await new Promise((resolve) => silentUpstream.listen(0, "127.0.0.1", resolve));
const upstreamPort = upstream.address().port;
const silentPort = silentUpstream.address().port;

test.after(() => {
  upstream.close();
  silentUpstream.close();
});

// 一个已关闭端口（502 用）：先占号再释放，避免与真实服务撞号。
const dead = createServer();
await new Promise((resolve) => dead.listen(0, "127.0.0.1", resolve));
const deadPort = dead.address().port;
await new Promise((resolve) => dead.close(resolve));

const AUTH_PASSWORD_HASH = createHash("sha256").update("s3cret").digest("hex");

function listenFront(routes, options) {
  const front = createServer((req, res) => {
    res.writeHead(418, { "Content-Type": "text/plain" });
    res.end("front-original");
  });
  installProxyForward(front, routes, options);
  return new Promise((resolve) => {
    front.listen(0, "127.0.0.1", () => resolve(front));
  });
}

const routes = createProxyRouteTable({ now: () => Date.now() });
routes.create({ token: "tok", port: upstreamPort, ttlMs: 60_000, conversationId: "c", agentName: "a" });
routes.create({
  token: "authtok", port: upstreamPort, ttlMs: 60_000,
  user: "pi", passwordHash: AUTH_PASSWORD_HASH,
  conversationId: "c", agentName: "a",
});
routes.create({ token: "dead", port: deadPort, ttlMs: 60_000, conversationId: "c", agentName: "a" });

const front = await listenFront(routes);
const frontPort = front.address().port;
test.after(() => front.close());

// ---------- isProxyRequest 边界 ----------

test("isProxyRequest 只认 /proxy 与 /proxy/ 前缀，不误伤同前缀路径", () => {
  assert.equal(isProxyRequest({ url: "/proxy" }), true);
  assert.equal(isProxyRequest({ url: "/proxy/tok" }), true);
  assert.equal(isProxyRequest({ url: "/proxy/tok/a?x=1" }), true);
  assert.equal(isProxyRequest({ url: "/proxyfoo" }), false);
  assert.equal(isProxyRequest({ url: "/proxied" }), false);
  assert.equal(isProxyRequest({ url: "/api/events" }), false);
});

// ---------- AC-2：路径改写 + 所有方法转发 ----------

test("AC-2: /proxy/<token> → 上游 /；/proxy/<token>/a/b?x=1 → 上游 /a/b?x=1", async () => {
  upstreamHits.length = 0;
  let res = await requestTo(frontPort, "GET", "/proxy/tok");
  assert.equal(res.status, 200);
  assert.equal(JSON.parse(res.body).url, "/");

  res = await requestTo(frontPort, "GET", "/proxy/tok/a/b?x=1%202&y=%2F");
  assert.equal(res.status, 200);
  // 查询串保持原样（不重编码）。
  assert.equal(JSON.parse(res.body).url, "/a/b?x=1%202&y=%2F");
});

test("AC-2/AC-3: 所有方法（含 HEAD/OPTIONS）都转发，方法/请求体/请求头原样", async () => {
  for (const method of ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
    upstreamHits.length = 0;
    const body = ["GET", "HEAD", "OPTIONS"].includes(method) ? undefined : `payload-${method}`;
    // 判据：Node 客户端对 DELETE 不自动补 Content-Length（POST/PUT/PATCH 会），
    // 不显式设置的话上游会把残留 body 误解析成下一个请求 → 400（测试构造问题，非代理 bug）。
    const headers = { "X-Custom": "yes" };
    if (body !== undefined) headers["Content-Length"] = String(Buffer.byteLength(body));
    const res = await requestTo(frontPort, method, "/proxy/tok/echo", { headers, body });
    assert.equal(res.status, 200, method);
    if (method === "HEAD") continue; // HEAD 无响应体，只断言状态码
    const echo = JSON.parse(res.body);
    assert.equal(echo.method, method);
    assert.equal(echo.url, "/echo");
    assert.equal(echo.body, body ?? "");
    assert.equal(echo.headers["x-custom"], "yes");
  }
});

// ---------- AC-3：不注入 X-Forwarded-*、不改写 Host、响应原样 ----------

test("AC-3: 不注入 X-Forwarded-*、不改写 Host", async () => {
  upstreamHits.length = 0;
  await requestTo(frontPort, "GET", "/proxy/tok/echo");
  const hit = upstreamHits[0];
  assert.equal(hit.headers["x-forwarded-for"], undefined);
  assert.equal(hit.headers["x-forwarded-host"], undefined);
  assert.equal(hit.headers["x-forwarded-proto"], undefined);
  // Host 原样透传（客户端发出的 Host 就是上游看到的 Host）。
  assert.equal(hit.headers.host, `127.0.0.1:${frontPort}`);
});

test("AC-3: 响应状态码 / Location / Set-Cookie 原样回传", async () => {
  const res = await requestTo(frontPort, "GET", "/proxy/tok/redirect");
  assert.equal(res.status, 302);
  assert.equal(res.headers.location, "/elsewhere?x=1");
  // 客户端侧 set-cookie 可能是数组（多张 cookie）；这里只有一张。
  assert.equal([].concat(res.headers["set-cookie"]).join("|"), "session=abc; Path=/");
});

// ---------- AC-4：流式透传 ----------

test("AC-4: SSE 分段到达——客户端在上游结束前就读到第一条", async () => {
  upstreamStreamEndedAt = 0;
  const result = await new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port: frontPort, method: "GET", path: "/proxy/tok/stream" }, (res) => {
      let firstDataAt = 0;
      res.on("data", () => {
        if (!firstDataAt) firstDataAt = Date.now();
      });
      res.on("end", () => resolve({ headers: res.headers, firstDataAt }));
    });
    req.on("error", reject);
    req.end();
  });
  assert.match(result.headers["content-type"], /text\/event-stream/);
  // 第一条在 50ms 写入、上游 450ms 才结束：若被整包缓冲，firstDataAt 会贴近结束时刻。
  assert.ok(
    result.firstDataAt > 0 && result.firstDataAt < upstreamStreamEndedAt - 200,
    `首条数据应在上游结束前至少 200ms 到达（firstDataAt=${result.firstDataAt}, endedAt=${upstreamStreamEndedAt}）`,
  );
});

// ---------- AC-5：404 语义 + host 固定 ----------

test("AC-5: 未知 token / 空 token / 坏编码 token / 端口非法一律 404 且不区分原因", async () => {
  // /proxy/tok%2Fzz：token 解码后含斜杠，查不到 → 404。
  const cases = ["/proxy/nosuchtoken", "/proxy/", "/proxy/%zz", "/proxy/tok%2Fzz"];
  for (const path of cases) {
    const res = await requestTo(frontPort, "GET", path);
    assert.equal(res.status, 404, path);
    assert.deepEqual(JSON.parse(res.body), { error: "not_found" });
  }
});

test("AC-5: 端口非法/越界的路由 → 404（不发起上游连接）", async () => {
  const fakeRoutes = { lookup: () => ({ token: "x", port: 70000 }) };
  const handler = createProxyHandler(fakeRoutes);
  const fakeFront = createServer(handler);
  await new Promise((resolve) => fakeFront.listen(0, "127.0.0.1", resolve));
  const res = await requestTo(fakeFront.address().port, "GET", "/proxy/x/anything");
  assert.equal(res.status, 404);
  fakeFront.close();
});

test("AC-5: 路由记录里混进 host 字段也不消费——上游固定 127.0.0.1", async () => {
  const fakeRoutes = { lookup: () => ({ token: "x", port: deadPort, host: "example.invalid" }) };
  const handler = createProxyHandler(fakeRoutes);
  const fakeFront = createServer(handler);
  await new Promise((resolve) => fakeFront.listen(0, "127.0.0.1", resolve));
  // 若真去解析 example.invalid，会得到 DNS 错误而非回环拒连；两者都是 502，
  // 但拒连是即时的——DNS 失败在这个环境里通常更慢，这里主要断言不回显目标 host。
  const res = await requestTo(fakeFront.address().port, "GET", "/proxy/x/", {
    headers: {},
  });
  assert.equal(res.status, 502);
  assert.ok(!res.body.includes("example.invalid"));
  fakeFront.close();
});

test("票 #609 AC-3: Basic 凭据——缺失/错误 401 + WWW-Authenticate 且不转发，正确则原样转发", async () => {
  upstreamHits.length = 0;
  let res = await requestTo(frontPort, "GET", "/proxy/authtok/echo");
  assert.equal(res.status, 401);
  assert.equal(res.headers["www-authenticate"], 'Basic realm="pi-box proxy"');
  assert.deepEqual(JSON.parse(res.body), { error: "basic_auth_required" });

  const wrong = Buffer.from("pi:wrongpass").toString("base64");
  res = await requestTo(frontPort, "GET", "/proxy/authtok/echo", { headers: { Authorization: `Basic ${wrong}` } });
  assert.equal(res.status, 401);
  assert.equal(res.headers["www-authenticate"], 'Basic realm="pi-box proxy"');

  // 401 不得触碰上游：两次失败后 hits 仍为空。
  assert.equal(upstreamHits.length, 0);

  const ok = Buffer.from("pi:s3cret").toString("base64");
  res = await requestTo(frontPort, "GET", "/proxy/authtok/echo", { headers: { Authorization: `Basic ${ok}` } });
  assert.equal(res.status, 200);
  assert.equal(JSON.parse(res.body).url, "/echo");
  assert.equal(upstreamHits.length, 1);
});

// ---------- AC-6：502 / 504 ----------

test("AC-6: 上游连不上 → 502 JSON，不含内部路径/堆栈", async () => {
  const res = await requestTo(frontPort, "GET", "/proxy/dead/anything");
  assert.equal(res.status, 502);
  assert.deepEqual(JSON.parse(res.body), { error: "upstream_unreachable" });
  assert.ok(!res.body.includes("/home"));
  assert.ok(!/\bat\s/.test(res.body)); // 无堆栈帧
});

test("AC-6: 上游 60s 内无响应 → 504 JSON；默认超时常量 = 60000", async () => {
  assert.equal(PROXY_UPSTREAM_TIMEOUT_MS, 60_000);
  const timeoutRoutes = { lookup: () => ({ token: "slow", port: silentPort }) };
  const timeoutFront = createServer(createProxyHandler(timeoutRoutes, { upstreamTimeoutMs: 150 }));
  await new Promise((resolve) => timeoutFront.listen(0, "127.0.0.1", resolve));
  const res = await requestTo(timeoutFront.address().port, "GET", "/proxy/slow/");
  assert.equal(res.status, 504);
  assert.deepEqual(JSON.parse(res.body), { error: "upstream_timeout" });
  timeoutFront.close();
});

// ---------- AC-7：租约到期 → 404（注入时钟） ----------

test("AC-7: 租约到期后转发一律 404", async () => {
  let clock = 0;
  const expiringRoutes = createProxyRouteTable({ now: () => clock });
  expiringRoutes.create({ token: "lease", port: upstreamPort, ttlMs: 1000, conversationId: "c", agentName: "a" });
  const expiringFront = await listenFront(expiringRoutes);
  let res = await requestTo(expiringFront.address().port, "GET", "/proxy/lease/echo");
  assert.equal(res.status, 200);
  clock = 1000;
  res = await requestTo(expiringFront.address().port, "GET", "/proxy/lease/echo");
  assert.equal(res.status, 404);
  expiringFront.close();
});

// ---------- installProxyForward：非 /proxy 请求原样放行 ----------

test("installProxyForward: 非 /proxy 请求原样交给既有 handler", async () => {
  for (const path of ["/", "/api/state", "/proxyfoo"]) {
    const res = await requestTo(frontPort, "GET", path);
    assert.equal(res.status, 418, path);
    assert.equal(res.body, "front-original");
  }
});