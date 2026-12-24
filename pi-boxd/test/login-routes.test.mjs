// 票 #377：/login 登录页 + 登录/退出端点 + 前端退出入口。
// 隔离纪律：动态 import 前显式设置临时数据目录，并断言不在生产路径下。
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, mkdir, rm, readFile } from "node:fs/promises";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const root = await mkdtemp(join(tmpdir(), "pi-boxd-login-"));
process.env.PI_BOXD_DATA_DIR = join(root, "data");
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOX_MCP_CONFIG = join(root, "mcp.json");
await mkdir(process.env.PI_BOXD_DATA_DIR, { recursive: true });

if (process.env.PI_BOXD_DATA_DIR.includes("/home/agent/.pi-boxd")) {
  console.error("DATA_DIR 未隔离，拒绝执行");
  process.exit(1);
}

const WEB_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "web");
const SRC_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "src");

const { installSessionAuth, installLoginRoutes, LOGIN_ERROR_TEXT } = await import("../src/auth.mjs");
const { loadSessions, createSession, hashToken } = await import("../src/auth-sessions.mjs");
// 票 #528：会话存储是 durable 文档（测试用独立内存 Session），
// 不再有按目录隔离的会话文件——断言改为「按哈希键计数」。
const { bindTestConfigDocs } = await import("./helpers/config-store.mjs");
bindTestConfigDocs();

test.after(async () => {
  await rm(root, { recursive: true, force: true });
});

const USERNAME = "pi";
const PASSWORD = "s3cret-test";

/** 与 index.mjs 相同的装配顺序：内层业务 handler → 认证 → 登录路由（最外层）。
 * 内层 handler：/r/* 返回公开报告，其余返回 ok —— 用来观察各层是否放行。 */
async function withStack(fn, { password = PASSWORD } = {}) {
  const server = createServer();
  server.on("request", (req, res) => {
    const pathname = new URL(req.url, "http://inner.local").pathname;
    if (pathname.startsWith("/r/")) {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("public-report");
      return;
    }
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("ok");
  });
  installSessionAuth(server, {
    username: USERNAME,
    password,
    ttlMs: 60_000,
    exempt: (req) => new URL(req.url, "http://inner.local").pathname.startsWith("/r/"),
  });
  installLoginRoutes(server, { username: USERNAME, password, webDir: WEB_DIR });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn(base);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

// ---------- AC-1：login.html 自包含 ----------

test("AC-1: login.html 自包含（内联 CSS、无外部引用），表单字段与产品名齐全", async () => {
  const page = await readFile(join(WEB_DIR, "login.html"), "utf8");
  assert.match(page, /<style>/, "CSS 应内联");
  assert.ok(!/<link\b/.test(page), "不得引用外部样式表");
  assert.ok(!/<script[^>]+src=/.test(page), "不得引用外部脚本");
  assert.ok(!/https?:\/\//.test(page), "不得引用外部 CDN");
  assert.ok(!page.includes("app.js") && !page.includes("style.css"), "不得引用主应用资源");
  assert.match(page, /<form[^>]+method="post"[^>]+action="\/api\/auth\/login"/, "表单应 POST 到登录端点");
  assert.match(page, /name="username"/);
  assert.match(page, /name="password"/);
  assert.match(page, /<input[^>]+type="hidden"[^>]+name="next"/, "应有隐藏字段 next");
  assert.ok(page.includes("pi-box"), "页面应有产品名 pi-box");
  assert.match(page, /<button[^>]*>\s*登录\s*<\/button>/, "应有登录按钮");
});

// ---------- AC-2：GET /login ----------

test("AC-2: 未登录 GET /login 返回 200 登录页（next 回填 + 无长缓存）", async () => {
  await withStack(async (base) => {
    const res = await fetch(`${base}/login?next=${encodeURIComponent("/projects?a=1")}`, { redirect: "manual" });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /text\/html/);
    const cacheControl = res.headers.get("cache-control") ?? "";
    assert.ok(!/immutable/.test(cacheControl), "登录页不得长缓存");
    assert.match(cacheControl, /no-store/);
    const text = await res.text();
    assert.ok(text.includes(LOGIN_ERROR_TEXT) === false, "未出错时不应显示错误提示");
    assert.ok(text.includes('value="/projects?a=1"'), "next 应回填到隐藏字段");
  });
});

test("AC-2: 已登录（有效会话）GET /login 302 到校验后的 next；非法 next 回落 /", async () => {
  const { token } = await createSession({ username: USERNAME, now: Date.now(), ttlMs: 60_000 });
  await withStack(async (base) => {
    const ok = await fetch(`${base}/login?next=${encodeURIComponent("/projects")}`, {
      redirect: "manual", headers: { cookie: `pisid=${token}` },
    });
    assert.equal(ok.status, 302);
    assert.equal(ok.headers.get("location"), "/projects");

    const evil = await fetch(`${base}/login?next=${encodeURIComponent("https://evil.com")}`, {
      redirect: "manual", headers: { cookie: `pisid=${token}` },
    });
    assert.equal(evil.status, 302);
    assert.equal(evil.headers.get("location"), "/", "非法 next 应回落 /");

    const none = await fetch(`${base}/login`, {
      redirect: "manual", headers: { cookie: `pisid=${token}` },
    });
    assert.equal(none.headers.get("location"), "/", "无 next 时应回 /");
  });
});

// ---------- AC-3：POST /api/auth/login ----------

test("AC-3: urlencoded 正确凭据 → 建会话 + Set-Cookie（属性同 #376 AC-3）+ 302 到 next", async () => {
  const before = Object.keys(await loadSessions()).length;
  await withStack(async (base) => {
    const res = await fetch(`${base}/api/auth/login`, {
      method: "POST", redirect: "manual",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ username: USERNAME, password: PASSWORD, next: "/projects?a=1" }),
    });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get("location"), "/projects?a=1");
    assert.equal(res.headers.get("www-authenticate"), null);
    const setCookie = res.headers.get("set-cookie") ?? "";
    assert.match(setCookie, /^pisid=[^;]+; HttpOnly; Path=\/; SameSite=Lax/, "cookie 属性应与 #376 AC-3 一致");
    assert.match(setCookie, /Max-Age=\d+/);
    const token = setCookie.split("=")[1].split(";")[0];
    const sessions = await loadSessions();
    assert.equal(Object.keys(sessions).length, before + 1, "应创建 1 个会话");
    assert.ok(sessions[hashToken(token)], "新会话应以 token 哈希为键");
    assert.equal(sessions[hashToken(token)].username, USERNAME);
    // 下发的 cookie 立即可用：带着它访问 /api/state 应 200。
    const api = await fetch(`${base}/api/state`, { headers: { cookie: `pisid=${token}` } });
    assert.equal(api.status, 200);
  });
});

test("AC-3: JSON 请求体同样可登录；非法 next 回落 /", async () => {
  const before = Object.keys(await loadSessions()).length;
  await withStack(async (base) => {
    const res = await fetch(`${base}/api/auth/login`, {
      method: "POST", redirect: "manual",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: USERNAME, password: PASSWORD, next: "//evil.com" }),
    });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get("location"), "/", "协议相对 URL 应回落 /");
    assert.equal(Object.keys(await loadSessions()).length, before + 1);
  });
});

test("AC-3: 凭据错误 → 登录页 + 「用户名或密码错误」，不分叉、无 WWW-Authenticate、不建会话", async () => {
  const before = Object.keys(await loadSessions()).length;
  await withStack(async (base) => {
    const post = (body) => fetch(`${base}/api/auth/login`, {
      method: "POST", redirect: "manual",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(body),
    });
    const wrongPassword = await post({ username: USERNAME, password: "wrong", next: "/x" });
    assert.equal(wrongPassword.status, 200);
    assert.match(wrongPassword.headers.get("content-type") ?? "", /text\/html/);
    assert.equal(wrongPassword.headers.get("www-authenticate"), null, "错误响应不得带 WWW-Authenticate");
    const wrongPasswordText = await wrongPassword.text();
    assert.ok(wrongPasswordText.includes(LOGIN_ERROR_TEXT), "应显示统一错误文案");
    assert.ok(wrongPasswordText.includes('value="/x"'), "失败重渲染应保留 next");

    const wrongUsername = await post({ username: "nobody", password: PASSWORD, next: "/x" });
    assert.equal(wrongUsername.status, 200);
    assert.equal(wrongUsername.headers.get("www-authenticate"), null);
    const wrongUsernameText = await wrongUsername.text();
    // 两种失败的响应体完全相同 —— 无法据此区分是用户名错还是密码错。
    assert.equal(wrongUsernameText, wrongPasswordText, "错误响应不得区分用户名/密码");

    assert.equal(Object.keys(await loadSessions()).length, before, "凭据错误不得创建会话");
  });
});

// ---------- AC-4：认证关闭 ----------

test("AC-4: 认证关闭时 GET /login 与 POST /api/auth/login 都 302 到 /，不创建会话", async () => {
  const before = Object.keys(await loadSessions()).length;
  await withStack(async (base) => {
    const get = await fetch(`${base}/login`, { redirect: "manual" });
    assert.equal(get.status, 302);
    assert.equal(get.headers.get("location"), "/");
    assert.equal(get.headers.get("set-cookie"), null, "认证关闭时不得设 cookie");

    const post = await fetch(`${base}/api/auth/login`, {
      method: "POST", redirect: "manual",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ username: USERNAME, password: "" }),
    });
    assert.equal(post.status, 302);
    assert.equal(post.headers.get("location"), "/");
    assert.equal(Object.keys(await loadSessions()).length, before, "认证关闭时不得创建会话");
  }, { password: "" });
});

// ---------- AC-6：装配顺序（源码断言）+ 外侧可达性 ----------

test("AC-6: index.mjs 中登录路由装在认证之后（外侧），报告页仍在外侧", async () => {
  const src = await readFile(join(SRC_DIR, "index.mjs"), "utf8");
  const reportIdx = src.indexOf("installReportPages(server");
  const authIdx = src.indexOf("installSessionAuth(server");
  const loginIdx = src.indexOf("installLoginRoutes(server");
  assert.ok(reportIdx >= 0 && authIdx >= 0 && loginIdx >= 0, "三个装配调用都应存在");
  // 安装越靠后 = 监听器越外层。登录路由必须比认证更靠后（外侧）。
  assert.ok(loginIdx > authIdx, "登录路由必须装在认证外侧");
  assert.ok(authIdx > reportIdx, "认证仍装在报告页外侧（#376 既有约束不变）");
});

test("AC-6: 未登录可达 /login 与 POST /api/auth/login（不被 302/401 分流拦掉）", async () => {
  await withStack(async (base) => {
    const login = await fetch(`${base}/login`, { redirect: "manual" });
    assert.equal(login.status, 200, "未登录 GET /login 应到登录页而不是 302");
    const post = await fetch(`${base}/api/auth/login`, {
      method: "POST", redirect: "manual",
      body: "username=x&password=y",
    });
    assert.equal(post.status, 200, "未登录 POST /api/auth/login 应到登录页而不是 401");
  });
});

// ---------- AC-8：/r/* 公开报告豁免回归 ----------

test("AC-8: /r/* 公开报告豁免不受登录路由影响", async () => {
  await withStack(async (base) => {
    const res = await fetch(`${base}/r/some-slug/stamp`, { redirect: "manual" });
    assert.equal(res.status, 200);
    assert.equal(await res.text(), "public-report", "豁免路径应直达内层报告 handler");
  });
});

// ---------- AC-5：前端退出入口 ----------

/** 从源码里按 `function <name>(` 切出顶层函数完整源码（花括号配平，含 async 前缀）。 */
function sliceFunction(source, name) {
  let anchor = source.indexOf(`function ${name}(`);
  assert.ok(anchor >= 0, `源码里找不到函数 ${name}`);
  // async function 的 async 关键字也在函数定义内，切片起点要一并包含。
  if (source.slice(anchor - 6, anchor) === "async ") anchor -= 6;
  let depth = 0;
  let bodyStart = -1;
  for (let i = anchor; i < source.length; i += 1) {
    if (source[i] === "{") { depth += 1; if (bodyStart < 0) bodyStart = i; }
    else if (source[i] === "}") { depth -= 1; if (depth === 0) return source.slice(anchor, i + 1); }
  }
  throw new Error(`函数 ${name} 的源码没切完`);
}

test("AC-1: 退出入口在系统设置弹窗导航里（不再在页头）；logout 成功后跳 /login、失败不跳；样式独立", async () => {
  const indexHtml = await readFile(join(WEB_DIR, "index.html"), "utf8");
  assert.match(indexHtml, /<nav id="drawer-nav"[\s\S]*id="logout-btn"[\s\S]*<\/nav>/, "退出入口应在系统设置弹窗的导航里");
  const headerSrc = indexHtml.slice(indexHtml.indexOf("<header>"), indexHtml.indexOf("</header>"));
  assert.ok(!headerSrc.includes("logout-btn"), "退出按钮不应再在页头");
  const logoutBtnTag = indexHtml.match(/<button[^>]*id="logout-btn"[^>]*>/)[0];
  assert.ok(!logoutBtnTag.includes("drawer-nav-item"), "退出按钮不应带 drawer-nav-item class，免得被 tab 切换逻辑当成 tab");
  assert.ok(indexHtml.includes("退出登录"));

  const settingsSrc = await readFile(join(WEB_DIR, "js", "settings.js"), "utf8");
  assert.match(settingsSrc, /getElementById\("logout-btn"\)\.onclick = logout/, "退出按钮应接到 logout");
  const logoutSrc = sliceFunction(settingsSrc, "logout");
  assert.match(logoutSrc, /\/api\/auth\/logout/, "应 POST 到退出端点");

  // 成功（200）→ 跳 /login
  const okSandbox = { fetch: async () => ({ ok: true }), location: { href: "" } };
  vm.createContext(okSandbox);
  vm.runInContext(logoutSrc, okSandbox);
  await okSandbox.logout();
  assert.equal(okSandbox.location.href, "/login");

  // 失败 → 不跳转，页面状态不变
  const failSandbox = { fetch: async () => ({ ok: false }), location: { href: "" } };
  vm.createContext(failSandbox);
  vm.runInContext(logoutSrc, failSandbox);
  await failSandbox.logout();
  assert.equal(failSandbox.location.href, "", "失败时不应跳转");

  const css = await readFile(join(WEB_DIR, "style.css"), "utf8");
  assert.match(css, /#drawer-nav #logout-btn \{/, "导航底部的退出按钮应有独立样式");
  assert.match(css, /#drawer-nav #logout-btn:hover/, "hover 态也应有区分样式");
  assert.doesNotMatch(css, /#open-settings, #logout-btn/, "不应再与 #open-settings 共用规则");
});