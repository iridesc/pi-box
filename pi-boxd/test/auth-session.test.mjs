// 票 #376：会话 cookie 认证中间件（未认证分流 / next 校验 / CSRF / logout）。
// 隔离纪律：动态 import 前显式设置临时数据目录，并断言不在生产路径下。
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, mkdir, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pi-boxd-auth-session-"));
process.env.PI_BOXD_DATA_DIR = join(root, "data");
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOX_MCP_CONFIG = join(root, "mcp.json");
await mkdir(process.env.PI_BOXD_DATA_DIR, { recursive: true });

if (process.env.PI_BOXD_DATA_DIR.includes("/home/agent/.pi-boxd")) {
  console.error("DATA_DIR 未隔离，拒绝执行");
  process.exit(1);
}

const {
  SESSION_TTL_MS,
  RENEW_WRITE_INTERVAL_MS,
  hashToken,
  loadSessions,
  createSession,
  validateSession,
  deleteSession,
  pruneExpiredSessions,
} = await import("../src/auth-sessions.mjs");
const { installSessionAuth, sessionCookie, safeNext, verifyBasicAuthorization } = await import("../src/auth.mjs");

test.after(async () => {
  await rm(root, { recursive: true, force: true });
});

// ---------- 存储模块（AC-1 / AC-2） ----------

test("AC-1: createSession 落盘 0600，只存哈希不存 token", async () => {
  const dir = join(root, "fresh-nested", "data");
  const { token } = await createSession(dir, { username: "pi", now: 1000 });
  const file = join(dir, "auth-sessions.json");
  const mode = (await stat(file)).mode & 0o777;
  assert.equal(mode, 0o600, "会话文件权限应为 0600");
  const raw = await readFile(file, "utf8");
  assert.ok(!raw.includes(token), "token 本体不得落盘");
  const sessions = JSON.parse(raw);
  assert.deepEqual(Object.keys(sessions), [hashToken(token)]);
  assert.equal(sessions[hashToken(token)].username, "pi");
  assert.equal(sessions[hashToken(token)].createdAt, new Date(1000).toISOString());
});

test("AC-2: TTL 常量 30 天 + 滑动续期 + 过期清理", async () => {
  assert.equal(SESSION_TTL_MS, 30 * 24 * 60 * 60 * 1000);
  const dir = join(root, "ttl");
  const { token } = await createSession(dir, { username: "pi", now: 0, ttlMs: 1000 });
  const key = hashToken(token);

  const renewed = await validateSession(dir, token, { now: 500, ttlMs: 1000 });
  assert.equal(renewed.lastSeenAt, new Date(500).toISOString(), "校验成功应更新 lastSeenAt");
  assert.equal(renewed.expiresAt, new Date(1500).toISOString(), "校验成功应滑动 expiresAt");

  const expired = await validateSession(dir, token, { now: 2000, ttlMs: 1000 });
  assert.equal(expired, null, "过期会话校验应返回无效");
  assert.deepEqual(await loadSessions(dir), {}, "过期条目应被清理");

  // pruneExpiredSessions 独立清理
  await createSession(dir, { username: "pi", now: 0, ttlMs: 10 });
  await createSession(dir, { username: "pi", now: 10_000, ttlMs: 10_000 });
  assert.equal(await pruneExpiredSessions(dir, { now: 15_000 }), 1);
  assert.equal(Object.keys(await loadSessions(dir)).length, 1);
});

test("deleteSession 删除存在的会话并返回 true，不存在返回 false", async () => {
  const dir = join(root, "delete");
  const { token } = await createSession(dir, { username: "pi", now: 0 });
  assert.equal(await deleteSession(dir, token), true);
  assert.equal(await deleteSession(dir, token), false);
});

test("票 #447 AC-7: pruneExpiredSessions 对不存在的会话文件返回 0（不报错）", async () => {
  const dir = join(root, "no-sessions-file");
  assert.equal(await pruneExpiredSessions(dir), 0, "文件不存在是正常初始态，不应报错");
});

// ---------- 并发与续期节流（票 #406） ----------

test("票 #406: 并发校验不会因临时文件撞名而报错", async () => {
  const dir = join(root, "concurrent-validate");
  const now = 1_000_000;
  const { token } = await createSession(dir, { username: "pi", now: 0, ttlMs: 10_000_000 });
  // 关键：renewIntervalMs=0 让 100 个并发请求全部跑到 saveSessions。
  const results = await Promise.all(
    Array.from({ length: 100 }, () =>
      validateSession(dir, token, { now, ttlMs: 10_000_000, renewIntervalMs: 0 }),
    ),
  );
  assert.ok(results.every((s) => s !== null && s.username === "pi"), "并发校验不得抛错或误判无效");
  assert.equal(Object.keys(await loadSessions(dir)).length, 1, "会话条目不得丢失");
});

test("票 #406: 并发创建不互相覆盖（读-改-写串行化）", async () => {
  const dir = join(root, "concurrent-create");
  const created = await Promise.all(
    Array.from({ length: 40 }, (_v, i) => createSession(dir, { username: `u${i}`, now: 1000 })),
  );
  const sessions = await loadSessions(dir);
  assert.equal(Object.keys(sessions).length, 40, "40 个并发会话必须全部落盘");
  for (const { token } of created) {
    assert.ok(sessions[hashToken(token)], "每个刚创建的会话都应存在");
  }
});

test("票 #406: 续期写盘节流 —— 间隔内只返回续期结果不写盘，超过阀值才落盘", async () => {
  const dir = join(root, "renew-throttle");
  const ttlMs = 10_000_000;
  const { token } = await createSession(dir, { username: "pi", now: 0, ttlMs });
  const key = hashToken(token);

  // 间隔内（60s 阀值）：返回值已续期，但盘上仍是旧值。
  const throttled = await validateSession(dir, token, { now: 1_000, ttlMs });
  assert.equal(throttled.lastSeenAt, new Date(1_000).toISOString(), "返回值应已续期");
  const onDisk = (await loadSessions(dir))[key];
  assert.equal(onDisk.lastSeenAt, new Date(0).toISOString(), "节流窗口内不应落盘");

  // 超过阀值：落盘生效。
  const afterWindow = Date.parse(onDisk.lastSeenAt) + RENEW_WRITE_INTERVAL_MS;
  await validateSession(dir, token, { now: afterWindow, ttlMs });
  assert.equal(
    (await loadSessions(dir))[key].lastSeenAt,
    new Date(afterWindow).toISOString(),
    "超过阀值应落盘续期",
  );
});

// ---------- Cookie 属性（AC-3） ----------

test("AC-3: cookie 属性默认无 Secure，PI_BOX_COOKIE_SECURE=1/true 时追加", () => {
  delete process.env.PI_BOX_COOKIE_SECURE;
  assert.equal(
    sessionCookie("abc"),
    "pisid=abc; HttpOnly; Path=/; SameSite=Lax",
  );
  process.env.PI_BOX_COOKIE_SECURE = "0";
  assert.ok(!sessionCookie("abc").includes("Secure"));
  process.env.PI_BOX_COOKIE_SECURE = "1";
  assert.equal(sessionCookie("abc"), "pisid=abc; HttpOnly; Path=/; SameSite=Lax; Secure");
  process.env.PI_BOX_COOKIE_SECURE = "true";
  assert.ok(sessionCookie("abc").endsWith("; Secure"));
  delete process.env.PI_BOX_COOKIE_SECURE;
});

// ---------- next 校验（AC-5） ----------

test("AC-5: safeNext 只接受同源相对路径，其余回落 /", () => {
  assert.equal(safeNext("/projects"), "/projects");
  assert.equal(safeNext("/projects?a=1"), "/projects?a=1");
  assert.equal(safeNext("//evil.com"), "/", "协议相对 URL 必须拒绝");
  assert.equal(safeNext("https://evil.com"), "/", "完整 URL 必须拒绝");
  assert.equal(safeNext("/\\evil.com"), "/", "反斜杠开头必须拒绝");
  assert.equal(safeNext(""), "/", "空值必须拒绝");
  assert.equal(safeNext(undefined), "/");
});

// ---------- HTTP 端到端（AC-4 / AC-6 / AC-7 / AC-8 / AC-9 / AC-10） ----------

const PASSWORD = "test-secret";

async function withServer(sessionsDir, fn) {
  const server = createServer();
  server.on("request", (_req, res) => {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("ok");
  });
  const auth = installSessionAuth(server, {
    username: "pi",
    password: PASSWORD,
    sessionsDir,
    ttlMs: 60_000,
    // 关掉续期写盘节流，让下面的 AC-2 端到端用例能断言续期确实落盘（票 #406）。
    renewIntervalMs: 0,
    // 与 index.mjs 相同的豁免口径：极窄 /r/ 前缀。
    exempt: (req) => new URL(req.url, "http://auth.local").pathname.startsWith("/r/"),
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn(base, auth);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test("AC-4: 未认证 /api/* 返 401 JSON，导航请求 302 /login?next=，均无 WWW-Authenticate", async () => {
  await withServer(join(root, "branch"), async (base) => {
    const api = await fetch(`${base}/api/state`, { redirect: "manual" });
    assert.equal(api.status, 401);
    assert.match(api.headers.get("content-type") ?? "", /application\/json/);
    assert.deepEqual(await api.json(), { error: "unauthorized" });
    assert.equal(api.headers.get("www-authenticate"), null, "401 不得带 WWW-Authenticate");

    // SSE 端点同样走 /api/ 分流
    const events = await fetch(`${base}/api/events`, { redirect: "manual" });
    assert.equal(events.status, 401);
    assert.equal(events.headers.get("www-authenticate"), null);
    await events.body?.cancel().catch(() => {});

    const nav = await fetch(`${base}/projects/demo?tab=chat`, { redirect: "manual" });
    assert.equal(nav.status, 302);
    assert.equal(nav.headers.get("location"), `/login?next=${encodeURIComponent("/projects/demo?tab=chat")}`);
    assert.equal(nav.headers.get("www-authenticate"), null, "302 不得带 WWW-Authenticate");
  });
});

test("AC-2/AC-4: 有效 cookie 放行且滑动续期", async () => {
  const dir = join(root, "sliding");
  const createdAt = Date.now();
  const { token } = await createSession(dir, { username: "pi", now: createdAt, ttlMs: 60_000 });
  await withServer(dir, async (base) => {
    const res = await fetch(`${base}/api/state`, { headers: { cookie: `pisid=${token}` } });
    assert.equal(res.status, 200);
    assert.equal(await res.text(), "ok");
  });
  const session = await loadSessions(dir);
  const expiresAt = Date.parse(session[hashToken(token)].expiresAt);
  assert.ok(expiresAt >= createdAt + 60_000, "expiresAt 应已被续期到校验时刻 + TTL");
  assert.ok(Date.parse(session[hashToken(token)].lastSeenAt) > createdAt, "lastSeenAt 应已刷新");
});

test("AC-6: 写请求 Origin 校验 —— 跨源 403，同源放行，无 Origin 放行，/api/auth/login 豁免", async () => {
  const dir = join(root, "csrf");
  const { token } = await createSession(dir, { username: "pi", now: Date.now() });
  await withServer(dir, async (base) => {
    const host = new URL(base).host;

    const cross = await fetch(`${base}/api/projects`, { method: "POST", headers: { origin: "http://evil.com" } });
    assert.equal(cross.status, 403);

    // 同源写请求（带有效会话）→ 放行到后端
    const same = await fetch(`${base}/api/projects`, {
      method: "POST", headers: { origin: `http://${host}`, cookie: `pisid=${token}` },
    });
    assert.equal(same.status, 200);

    // 无 Origin（非浏览器客户端）→ 放行；未登录仍是 401 分流
    const noOrigin = await fetch(`${base}/api/projects`, { method: "POST" });
    assert.equal(noOrigin.status, 401);

    // /api/auth/login 豁免 CSRF：跨源 Origin 不因 CSRF 403（登录逻辑由 ticket 2 负责）
    const login = await fetch(`${base}/api/auth/login`, { method: "POST", headers: { origin: "http://evil.com" } });
    assert.equal(login.status, 401, "应走未认证分流而不是 403");
  });
});

test("AC-7: logout 删会话 + 清 cookie；未登录 logout 走 401 分流", async () => {
  const dir = join(root, "logout");
  const { token } = await createSession(dir, { username: "pi", now: Date.now() });
  await withServer(dir, async (base) => {
    const anonymous = await fetch(`${base}/api/auth/logout`, { method: "POST" });
    assert.equal(anonymous.status, 401);
    assert.deepEqual(await anonymous.json(), { error: "unauthorized" });

    const res = await fetch(`${base}/api/auth/logout`, {
      method: "POST", headers: { cookie: `pisid=${token}` },
    });
    assert.equal(res.status, 200);
    const setCookie = res.headers.get("set-cookie") ?? "";
    assert.match(setCookie, /^pisid=;/);
    assert.match(setCookie, /Max-Age=0/);
    assert.equal(await res.text(), JSON.stringify({ ok: true }));

    assert.deepEqual(await loadSessions(dir), {}, "服务端会话应已删除");
    const after = await fetch(`${base}/api/state`, { headers: { cookie: `pisid=${token}` } });
    assert.equal(after.status, 401, "已登出的 cookie 应失效");
  });
});

test("AC-8: 密码为空 = 认证关闭 —— 完全放行，不 302、不设 cookie", async () => {
  const server = createServer();
  server.on("request", (_req, res) => {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("ok");
  });
  const auth = installSessionAuth(server, { username: "pi", password: "" });
  assert.equal(auth.enabled, false);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const nav = await fetch(`${base}/projects`, { redirect: "manual" });
    assert.equal(nav.status, 200, "认证关闭时不应 302");
    assert.equal(nav.headers.get("set-cookie"), null, "认证关闭时不应设 cookie");
    const api = await fetch(`${base}/api/state`);
    assert.equal(api.status, 200, "认证关闭时 API 不应 401");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("AC-9: /r/* 公开报告豁免保持不变", async () => {
  await withServer(join(root, "exempt"), async (base) => {
    const res = await fetch(`${base}/r/some-slug/stamp`, { redirect: "manual" });
    assert.equal(res.status, 200, "豁免路径应直达后端");
    assert.equal(res.headers.get("location"), null);
  });
});

test("AC-10: verifyBasicAuthorization 保留且语义不变", () => {
  const valid = `Basic ${Buffer.from("pi:secret").toString("base64")}`;
  assert.equal(verifyBasicAuthorization(valid, { username: "pi", password: "secret" }), true);
  assert.equal(verifyBasicAuthorization(undefined, { username: "pi", password: "secret" }), false);
  assert.equal(verifyBasicAuthorization(undefined, { username: "pi", password: "" }), true);
});