// 代理路由只读数据源（票 #611）：GET /api/proxy-routes 的客户端缓存 + 纯派生函数。
//
// 刻意零 import（同 conversation-tree.js）：纯数据 + fetch，避免与
// active-sessions.js / snapshot.js 形成循环依赖。
// 拉取沿用 ensureConversationTree 的 TTL 模式（AC-6）：TTL 门 + 在途去重 +
// 签名判变；失败保留旧缓存不清屏。不新增高频轮询。

/** 客户端缓存 TTL（毫秒）：与会话树同值，路由列表是低频只读数据。 */
export const PROXY_ROUTES_TTL_MS = 10_000;

// ─── 客户端缓存（模块级单例：顶栏入口计数与弹窗列表共享同一份数据） ─────────────

let routesCache = []; // 上一次成功拉取的路由数组（失败保留旧值）
let routesSignature = null; // 上一次响应的 JSON 签名（判「数据是否真的变了」）
let routesLastAttemptAt = 0; // 上一次发起拉取的时刻（失败也记，用于节流重试）
let routesInflight = null; // 在途请求（并发调用共享同一个 Promise）

/** 同步读取当前路由列表（首次成功拉取前为空数组；失败保留旧值）。 */
export function proxyRoutesList() {
  return routesCache;
}

/** 拉取 / 刷新代理路由（TTL 门 + 在途去重，同 ensureConversationTree 模式）。
 *  返回 true 仅当本次拉到了与本地签名不同的新数据（调用方据此重绘）；
 *  TTL 内、数据未变、拉取失败均为 false。fresh=true 跳过 TTL 门。 */
export function ensureProxyRoutes({ fresh = false } = {}) {
  if (routesInflight) return routesInflight;
  if (!fresh && routesSignature !== null && Date.now() - routesLastAttemptAt < PROXY_ROUTES_TTL_MS) {
    return Promise.resolve(false);
  }
  routesInflight = (async () => {
    try {
      const res = await fetch("/api/proxy-routes");
      if (!res.ok) return false;
      const data = await res.json();
      if (!Array.isArray(data?.routes)) return false; // 响应形状不符：当失败，保留旧缓存
      const signature = JSON.stringify(data.routes);
      if (signature === routesSignature) return false;
      routesSignature = signature;
      routesCache = data.routes;
      return true;
    } catch {
      return false; // 网络 / 解析失败：保留旧缓存，等下次触发重拉
    } finally {
      routesLastAttemptAt = Date.now();
      routesInflight = null;
    }
  })();
  return routesInflight;
}

// ─── 纯派生函数（回归测试直接断言，不引入 DOM） ─────────────────

/** 顶栏代理路由区的派生（AC-3/AC-4）：
 * - visible：没有活跃路由时不渲染（入口与竖线都不占位）；
 * - count：入口显示的当前活跃路由数；
 * - showDivider：竖线只在「有路由且活跃 Agent 条可见」时出现
 *   （没有 Agent 条时竖线没有分隔对象，不渲染）。 */
export function deriveProxyRoutesStrip(routes, options = {}) {
  const list = Array.isArray(routes) ? routes : [];
  const stripVisible = options.stripVisible === true;
  return {
    visible: list.length > 0,
    count: list.length,
    showDivider: list.length > 0 && stripVisible,
  };
}

/** 剩余租约的紧凑格式（毫秒 → 「37s」/「4m 05s」/「1h 02m」，
 *  与活跃会话弹窗的时长格式同观感；负数按 0 计）。 */
export function formatLeaseRemainingMs(ms) {
  const total = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  if (total < 60) return `${total}s`;
  const minutes = Math.floor(total / 60);
  if (minutes < 60) return `${minutes}m ${String(total % 60).padStart(2, "0")}s`;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}

/** 弹窗路由列表的派生（AC-5/AC-7）：API 路由数组 → 展示项。
 *  字段由服务端契约保证（routes-proxy.mjs 的视图形状），不做逐字段 ?? 兑底；
 *  只防非数组输入（首次拉取前 / 测试）。每项补 remainingMs / remainingLabel
 *  （用注入的 now 现算，1s ticker 驱动）；按 path 升序（确定性排序，
 *  与拉取时序无关）。 */
export function deriveProxyRouteList(routes, now = Date.now()) {
  const list = Array.isArray(routes) ? routes : [];
  return list
    .map((route) => {
      const expiresAtMs = Date.parse(route.expiresAt);
      const remainingMs = Number.isFinite(expiresAtMs) ? Math.max(0, expiresAtMs - now) : 0;
      return {
        url: route.url,
        path: route.path,
        port: route.port,
        agentName: route.agentName,
        project: route.project,
        conversationId: route.conversationId,
        expiresAt: route.expiresAt,
        remainingMs,
        remainingLabel: t("proxy.timeRemaining", { time: formatLeaseRemainingMs(remainingMs) }),
      };
    })
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}