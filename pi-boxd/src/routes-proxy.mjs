// 代理路由只读接口（票 #611）：GET /api/proxy-routes。
//
// 安全口径：返回体只含展示字段（url/path/port/agentName/project/
// conversationId/expiresAt/hasCredentials），**不含 token、user、
// passwordHash 或任何口令派生物**——token 虽在 url/path 里可见
// （「完整可访问 URL」是 AC-5 的要求），但字段清单里不单独下发。
//
// 认证：不豁免——installSessionAuth 对 /api/* 一律要求登录 cookie
// （未登录 401 JSON）；豁免的只有 /proxy/* 转发前缀（票 #609）。
//
// AC-2：本接口只读进程内路由表，不写任何快照——/api/state 的结构不变。

import { sendJson } from "./routes-shared.mjs";
import { publicUrl } from "./paths.mjs";
import { proxyRouteTable } from "./proxy-tools.mjs";

/** 表内记录 → 对外展示形状（纯函数；hasCredentials = 有 Basic 凭据哈希）。 */
export function proxyRoutePublicView(record, base) {
  const path = `/proxy/${record.token}`;
  return {
    url: base ? `${base}${path}` : "",
    path,
    port: record.port,
    agentName: record.agentName,
    project: record.project ?? null,
    conversationId: record.conversationId,
    expiresAt: new Date(record.expiresAt).toISOString(),
    hasCredentials: record.passwordHash !== undefined,
  };
}

/** 路由表 → 未过期路由的展示数组（纯函数；有效期判定用表自己的时钟，
 *  与 lookup 的过期口径一致，不另拿进程时钟）。 */
export function listActiveProxyRoutes(routeTable, base = publicUrl()) {
  const now = routeTable.nowMs();
  return routeTable.list()
    .filter((record) => now < record.expiresAt)
    .map((record) => proxyRoutePublicView(record, base));
}

/**
 * 代理路由只读路由。routeTable 可注入（单测用可控时钟的表）。
 * 生产走 proxy-tools 的进程内单例——与转发层 / 工具是同一张表。
 */
export function proxyRoutesRoutes({ routeTable = proxyRouteTable } = {}) {
  return {
    "/api/proxy-routes": {
      methods: ["GET"],
      async handler(_req, res) {
        return sendJson(res, 200, { routes: listActiveProxyRoutes(routeTable) });
      },
    },
  };
}