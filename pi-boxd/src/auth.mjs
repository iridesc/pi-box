import { timingSafeEqual } from "node:crypto";
import { DATA_DIR } from "./paths.mjs";
import { SESSION_TTL_MS, validateSession, deleteSession } from "./auth-sessions.mjs";

function safeEqual(actual, expected) {
  const left = Buffer.from(actual);
  const right = Buffer.from(expected);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/** 校验一个 HTTP Basic Authorization header。未设置密码时表示认证关闭。
 *
 * 票 #376 起认证层不再用它校验请求（改为会话 cookie），但函数保留 ——
 * durable.test.mjs 既有断言继续通过，Basic 校验作为纯函数仍可独立使用。
 */
export function verifyBasicAuthorization(header, { username, password }) {
  if (!password) return true;
  if (typeof header !== "string" || !header.startsWith("Basic ")) return false;
  let decoded;
  try {
    decoded = Buffer.from(header.slice(6), "base64").toString("utf8");
  } catch {
    return false;
  }
  const separator = decoded.indexOf(":");
  if (separator < 0) return false;
  return safeEqual(decoded.slice(0, separator), username) && safeEqual(decoded.slice(separator + 1), password);
}

const COOKIE_NAME = "pisid";

/** 会话 cookie 属性串（票 #376 AC-3）。Secure 仅在 PI_BOX_COOKIE_SECURE 为
 * 1/true 时追加 —— 不解析任何反代头（X-Forwarded-Proto 之类不可信）。 */
export function sessionCookie(token, { maxAgeSeconds } = {}) {
  const parts = [`${COOKIE_NAME}=${token}`, "HttpOnly", "Path=/", "SameSite=Lax"];
  if (typeof maxAgeSeconds === "number") parts.push(`Max-Age=${maxAgeSeconds}`);
  if (process.env.PI_BOX_COOKIE_SECURE === "1" || process.env.PI_BOX_COOKIE_SECURE === "true") {
    parts.push("Secure");
  }
  return parts.join("; ");
}

/** next 参数校验（票 #376 AC-5）：只接受同源相对路径 —— 以单个 / 开头、
 * 不以 // 开头（协议相对 URL）、不以 /\ 开头（浏览器把反斜杠当斜杠，同样构成
 * 协议相对 URL）、非空。其余（含 https://evil.com 这类完整 URL）一律回落 /。 */
export function safeNext(value) {
  if (typeof value !== "string" || value.length < 2) return "/";
  if (value[0] !== "/") return "/";
  if (value[1] === "/" || value[1] === "\\") return "/";
  return value;
}

function parseSessionCookie(req) {
  const header = req.headers.cookie;
  if (typeof header !== "string") return null;
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0) continue;
    if (part.slice(0, separator).trim() === COOKIE_NAME) return part.slice(separator + 1).trim();
  }
  return null;
}

/** CSRF 判定（票 #376 AC-6）：浏览器对跨源写请求（fetch/表单 POST 等）必定携带
 * Origin；无 Origin 的请求是非浏览器客户端（curl/脚本），它们不会自动带 cookie，
 * 不构成 CSRF —— 放行。有 Origin 时必须与 Host 同源，否则 403。
 * 只比较 host（scheme 不在本地判定：不解析反代头，见 AC-3 的同一理由）。 */
function sameOriginWrite(req) {
  const origin = req.headers.origin;
  if (origin === undefined) return true;
  const host = req.headers.host;
  if (typeof host !== "string" || host === "") return false;
  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  return parsed.host === host;
}

/** 在现有 Node HTTP server 最外层安装会话 cookie 认证，覆盖静态资源、API 与 SSE。
 *
 * 未认证分流（票 #376 AC-4）：/api/* 返 401 JSON；其余导航请求 302 到
 * /login?next=。两种响应都不带 WWW-Authenticate —— Basic 弹窗已废弃。
 *
 * exempt：可选的豁免回调。只有公开报告（/r/*）需要它 —— 那是「拿到链接就能看」
 * 的入口。豁免判定只能用极窄的前缀（/r/），具体 slug 是否有效由路由自己校验，
 * 否则一个构造的路径就能绕过认证读到任意文件。
 *
 * options.sessionsDir / ttlMs 可注入（测试隔离）；缺省用 DATA_DIR 与 30 天 TTL。
 */
export function installSessionAuth(server, options = {}) {
  const username = options.username ?? process.env.PI_BOX_AUTH_USERNAME ?? "pi";
  const password = options.password ?? process.env.PI_BOX_AUTH_PASSWORD ?? "";
  const exempt = typeof options.exempt === "function" ? options.exempt : null;
  const sessionsDir = options.sessionsDir ?? DATA_DIR;
  const ttlMs = options.ttlMs ?? SESSION_TTL_MS;
  // 密码为空 = 认证关闭（票 #376 AC-8）：完全放行，不 302、不设 cookie，与现状一致。
  if (!password) return { enabled: false, username };

  const handlers = server.listeners("request");
  server.removeAllListeners("request");
  server.on("request", (req, res) => {
    handleRequest(req, res).catch((error) => {
      console.error("[auth] 认证层异常，按未认证处理:", error?.message ?? error);
      // 后端 handler 已开始响应时不能再接写 401，否则污染已发出的响应。
      if (res.headersSent) return;
      res.writeHead(401, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify({ error: "unauthorized" }));
    });
  });

  function unauthorized(req, res, url) {
    if (url.pathname.startsWith("/api/")) {
      res.writeHead(401, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    res.writeHead(302, {
      Location: `/login?next=${encodeURIComponent(url.pathname + url.search)}`,
      "Cache-Control": "no-store",
    });
    res.end();
  }

  async function handleRequest(req, res) {
    // 公开报告（/r/*）豁免不变（票 #376 AC-9）。
    if (exempt && exempt(req)) {
      for (const handler of handlers) handler.call(server, req, res);
      return;
    }

    // req.url 是请求路径（pathname + search）。用固定 base 解析，不信任 Host。
    const url = new URL(req.url, "http://auth.local");

    // CSRF（票 #376 AC-6）：写请求校验 Origin。/api/auth/login 自身豁免 ——
    // 登录端点的密码校验与防滥用由 ticket 2 负责，这里不越权。
    const isWrite = req.method === "POST" || req.method === "PUT" || req.method === "DELETE";
    if (isWrite && url.pathname !== "/api/auth/login" && !sameOriginWrite(req)) {
      res.writeHead(403, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify({ error: "csrf_rejected" }));
      return;
    }

    const token = parseSessionCookie(req);
    const session = token ? await validateSession(sessionsDir, token, { ttlMs }) : null;

    // 登出（票 #376 AC-7）：删服务端会话 + 清 cookie。未登录时走 AC-4 同一分流，
    // 不额外开豁免。
    if (req.method === "POST" && url.pathname === "/api/auth/logout") {
      if (!session) {
        unauthorized(req, res, url);
        return;
      }
      await deleteSession(sessionsDir, token);
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
        "Set-Cookie": sessionCookie("", { maxAgeSeconds: 0 }),
      });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (session) {
      for (const handler of handlers) handler.call(server, req, res);
      return;
    }
    unauthorized(req, res, url);
  }

  return { enabled: true, username };
}