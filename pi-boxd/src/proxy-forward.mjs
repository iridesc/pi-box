// /proxy/* 转发核心（票 #608）：把 /proxy/<token>/<剩余路径> 的所有方法请求
// 原样转发到 127.0.0.1:<路由 port>，响应流式透传。
//
// 安全口径：
// - 上游 host 硬编码 127.0.0.1（AC-5）：目标 host 不可由调用方指定，
//   路由记录里就算混进 host 字段也不消费；
// - 未知 token / 已过期 / 端口非法一律 404，不区分原因；
// - 带凭据的路由缺 Basic / 凭据不符 → 401 + WWW-Authenticate（票 #609 AC-3），
//   不转发给上游；
// - 错误体是固定 JSON，不回显内部路径/堆栈（AC-6）；
// - 不注入 X-Forwarded-*、不改写 Host、不改写响应 Location/Set-Cookie（AC-3）。
import { createHash, timingSafeEqual } from "node:crypto";
import { request as httpRequest } from "node:http";

import { isValidProxyPort } from "./proxy-routes.mjs";

/** 上游响应超时（AC-6）：发出请求后 60s 内收不到响应头 → 504。
 *  响应头到达后不再计时——SSE / 长轮询这类静默流是合法场景（AC-4）。 */
export const PROXY_UPSTREAM_TIMEOUT_MS = 60_000;

/** 上游只允许回环地址（AC-5），不提供任何注入口。 */
const UPSTREAM_HOST = "127.0.0.1";

/** 逐跳（hop-by-hop）响应头：传输层框架由 Node 重新计算，透传会导致响应体损坏。
 *  Location / Set-Cookie 等业务头不在其列，照常原样回传（AC-3）。 */
const HOP_BY_HOP_RESPONSE_HEADERS = new Set(["connection", "transfer-encoding", "keep-alive", "upgrade"]);

/** /proxy 前缀判定：/proxy 本身与 /proxy/... 都归转发层处理（全部 404 或转发），
 *  不能误伤 /proxyfoo 这种同前缀路径。 */
export function isProxyRequest(req) {
  const url = req.url ?? "/";
  const cut = url.indexOf("?");
  const pathname = cut < 0 ? url : url.slice(0, cut);
  return pathname === "/proxy" || pathname.startsWith("/proxy/");
}

/** Basic 凭据校验：Authorization 头解出的口令取 sha256 后与路由记录的
 *  passwordHash 恒时比较（哈希口径与 auth-sessions.mjs 的 hashToken 一致）。 */
function basicCredentialMatches(header, { user, passwordHash }) {
  if (typeof header !== "string" || !header.startsWith("Basic ")) return false;
  const decoded = Buffer.from(header.slice(6).trim(), "base64").toString("utf8");
  const separator = decoded.indexOf(":");
  if (separator < 0) return false;
  const receivedHash = createHash("sha256").update(decoded.slice(separator + 1)).digest("hex");
  return safeEqualHex(decoded.slice(0, separator), user) && safeEqualHex(receivedHash, passwordHash);
}

function safeEqualHex(a, b) {
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

/** 解析 /proxy 路径 → { token, path }。path 是上游路径（含原查询串，保持原样不重编码）。
 *  返回 null = 形态不合法（/proxy、/proxy/ 这类没有 token 的请求）。 */
function parseProxyTarget(url) {
  const queryCut = url.indexOf("?");
  const pathname = queryCut < 0 ? url : url.slice(0, queryCut);
  const query = queryCut < 0 ? "" : url.slice(queryCut);
  // pathname 形如 /proxy/<token> 或 /proxy/<token>/<剩余路径>；从 "/proxy" 后切起，保留前导 "/"。
  const afterPrefix = pathname.slice("/proxy".length);
  const tokenEnd = afterPrefix.indexOf("/", 1);
  const token = tokenEnd < 0 ? afterPrefix.slice(1) : afterPrefix.slice(1, tokenEnd);
  const rest = tokenEnd < 0 ? "" : afterPrefix.slice(tokenEnd);
  if (token.length === 0) return null;
  try {
    return { token: decodeURIComponent(token), path: (rest || "/") + query };
  } catch {
    // token 里是坏的百分号编码 → 按未知 token 处理（404，不区分原因）。
    return null;
  }
}

function sendJson(res, status, error) {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify({ error }));
}

/**
 * 创建 /proxy/* 转发处理器（只依赖 lookup 形状，测试可用假路由源）。
 * @param {{ lookup: (token: string) => object | null }} routes
 * @param {{ upstreamTimeoutMs?: number }} options
 */
export function createProxyHandler(routes, { upstreamTimeoutMs = PROXY_UPSTREAM_TIMEOUT_MS } = {}) {
  return function handleProxy(req, res) {
    const target = parseProxyTarget(req.url ?? "/");
    const route = target ? routes.lookup(target.token) : null;
    if (!route || !isValidProxyPort(route.port)) return sendJson(res, 404, "not_found");
    // 票 #609 AC-3：自定义路径路由的 Basic 校验独立于主站会话——
    // 缺凭据或凭据不符一律 401 + realm 提示，绝不转发给上游。
    if (route.user !== undefined && !basicCredentialMatches(req.headers.authorization, route)) {
      res.writeHead(401, {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
        "WWW-Authenticate": 'Basic realm="pi-box proxy"',
      });
      res.end(JSON.stringify({ error: "basic_auth_required" }));
      return;
    }

    // 请求头原样透传：req.headers 里含原始 Host，Node 会照发（不注入、不改写，AC-3）。
    const upstreamReq = httpRequest(
      {
        host: UPSTREAM_HOST,
        port: route.port,
        method: req.method,
        path: target.path,
        headers: req.headers,
      },
      (upstreamRes) => {
        clearTimeout(timer);
        const headers = {};
        for (const [name, value] of Object.entries(upstreamRes.headers)) {
          if (!HOP_BY_HOP_RESPONSE_HEADERS.has(name)) headers[name] = value;
        }
        res.writeHead(upstreamRes.statusCode, headers);
        // pipe 是流式透传：上游每到一个 chunk 就写给客户端，不整包缓冲（AC-4）。
        upstreamRes.pipe(res);
      },
    );

    // 上游响应超时（AC-6）：只在响应头未回传前计时，已开流后不再打断（SSE 合法静默）。
    const timer = setTimeout(() => {
      if (res.writableEnded || res.headersSent) return;
      upstreamReq.destroy();
      sendJson(res, 504, "upstream_timeout");
    }, upstreamTimeoutMs);

    upstreamReq.on("error", (err) => {
      clearTimeout(timer);
      // 判据：客户端已断开或响应头已回传 → 状态码已定，只能收尾；
      // 否则统一 502，错误体不含 err.message（可能带内部路径/堆栈，AC-6）。
      if (res.headersSent || !res.writable) {
        res.end();
        return;
      }
      sendJson(res, 502, "upstream_unreachable");
    });

    // 客户端断开 → 连带掐掉上游请求，避免悬挂连接。
    res.on("close", () => {
      if (!res.writableEnded) upstreamReq.destroy();
    });

    req.pipe(upstreamReq);
  };
}

/** 把转发处理器装到 server 上：/proxy/* 走转发，其余请求原样交给既有 handler 链。
 *  手法与 sse.mjs / report-pages.mjs 一致（拦截 request 监听再分发）。 */
export function installProxyForward(server, routes, options) {
  const handlers = server.listeners("request");
  const handleProxy = createProxyHandler(routes, options);
  server.removeAllListeners("request");
  server.on("request", (req, res) => {
    if (isProxyRequest(req)) {
      handleProxy(req, res);
      return;
    }
    for (const handler of handlers) handler.call(server, req, res);
  });
  return server;
}