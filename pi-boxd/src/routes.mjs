// HTTP 路由组合器（票 #481：82 个路由 handler 已按职责拆入 routes-*.mjs，
// 本文件只负责按原注册顺序组装，并保留 guardErrors / guardMaintenance 包装层）。
import { guardCompression } from "./compress.mjs";
import { harness as runtimeHarness, context as runtimeContext, mcpBridge as runtimeMcpBridge, getMaintenance, isMaintenance } from "./runtime.mjs";
import { faviconRoute, vendorRoutes } from "./routes-static.mjs";
import { conversationRoutes } from "./routes-conversation.mjs";
import { schedulesRoutes } from "./routes-schedules.mjs";
import { projectsRoutes } from "./routes-projects.mjs";
import { filesRoutes } from "./routes-files.mjs";
import { blobRoutes } from "./routes-blobs.mjs";
import { settingsRoutes } from "./routes-settings.mjs";
import { agentsRoutes } from "./routes-agents.mjs";
import { mcpRoutes } from "./routes-mcp.mjs";
import { mcpTokensRoutes } from "./routes-mcp-tokens.mjs";
import { skillsRoutes } from "./routes-skills.mjs";
import { preferencesRoutes } from "./routes-preferences.mjs";
import { reportsRoutes } from "./routes-reports.mjs";
import { degradedRoutes } from "./routes-degraded.mjs";
import { backupsRoutes } from "./routes-backups.mjs";
import { maintenanceRoutes } from "./routes-maintenance.mjs";
import { conversationDeleteRoute } from "./routes-conversation-delete.mjs";
import { systemRoute } from "./routes-system.mjs";
import { proxyRoutesRoutes } from "./routes-proxy.mjs";
import { mcpEndpointRoutes } from "./mcp-server.mjs";

export function buildExtraRoutes(harnessArg, contextArg, mcpBridgeArg) {
  // 生产环境由 index.mjs 传入运行时代理（系统维护会在同进程内重建 Harness，代理始终指向新实例）；
  // 未传入时回退到代理，测试可注入替身。
  const harness = harnessArg ?? runtimeHarness;
  const context = contextArg ?? runtimeContext;
  const mcpBridge = mcpBridgeArg ?? runtimeMcpBridge;
  const deps = { harness, context, mcpBridge };
  // 响应压缩装在 guardErrors 内侧、guardMaintenance 外侧：先判维护窗口（503 也是 JSON，
  // 一样可以压），再给 handler 的响应装上 gzip；抛错的 500 由 guardErrors 自己写，不经压缩层。
  // 展开顺序即原路由注册顺序（键序不变，见 test/routes-split-order.test.mjs）。
  return guardErrors(guardMaintenance(guardCompression({
    ...faviconRoute(deps),
    ...conversationRoutes(deps),
    ...schedulesRoutes(deps),
    ...projectsRoutes(deps),
    ...filesRoutes(deps),
    // 票 #690：blob（工件）用户审计入口的列表路由（GET /api/blobs）；
    // /api/blobs/<id> 带路径参数，走 routes-blobs.mjs 的 installBlobRoutes（见 index.mjs）。
    ...blobRoutes(deps),
    ...vendorRoutes(deps),
    ...settingsRoutes(deps),
    ...agentsRoutes(deps),
    ...mcpRoutes(deps),
    // 票 #505：/api/mcp-tokens CRUD（受 cookie 认证保护，与 #504 的 /mcp 共用存储）。
    ...mcpTokensRoutes(deps),
    ...skillsRoutes(deps),
    ...preferencesRoutes(deps),
    ...reportsRoutes(deps),
    ...degradedRoutes(deps),
    ...backupsRoutes(deps),
    ...maintenanceRoutes(deps),
    ...conversationDeleteRoute(deps),
    ...systemRoute(deps),
    // 票 #611：代理路由只读接口（GET /api/proxy-routes）。
    // 只读进程内路由表，不进 /api/state 快照（AC-2）。
    ...proxyRoutesRoutes(deps),
    // 票 #504：/mcp Streamable HTTP 端点。自带 MCP token 认证，
    // installSessionAuth 对本路径豁免（见 index.mjs 的 exempt 组合）。
    ...mcpEndpointRoutes(deps),
  })));
}


/** 兜底原因：pi-durable-web 是 `return extra.handler(req, res)`，没有 try/catch。
 *  任一 handler 抛出的异常都会变成 unhandledRejection，Node 默认终止整个进程——
 *  也就是「一个接口写错，所有人被踢下线」。这里统一兜住：单个请求失败就返回 500，
 *  绝不允许单个接口的错误连累整个服务。 */
export function guardErrors(routes) {
  for (const [path, route] of Object.entries(routes)) {
    if (typeof route?.handler !== "function") continue;
    const original = route.handler;
    route.handler = async (req, res) => {
      try {
        return await original(req, res);
      } catch (error) {
        console.error(`[routes] ${path} 处理失败:`, error);
        try {
          if (!res.headersSent) {
            res.writeHead(500, { "Content-Type": "application/json" });
          }
          if (!res.writableEnded) {
            res.end(JSON.stringify({ error: error?.message ?? String(error) }));
          }
        } catch {
          // 判据：写 500 响应本身失败（客户端已提前断开，EPIPE/ERR_STREAM）
          // → 无法再告知，忽略；错误已在上方 console.error 记录。
        }
      }
    };
  }
  return routes;
}

/** 维护窗口内（重建 Harness 期间）拒绝其它写/读请求，避免撞上正在关闭的存储。 */
function guardMaintenance(routes) {
  const allow = new Set(["/api/maintenance/status", "/api/maintenance/database", "/api/degraded", "/api/backups", "/api/backups/config"]);
  for (const [path, route] of Object.entries(routes)) {
    if (allow.has(path) || typeof route?.handler !== "function") continue;
    const original = route.handler;
    route.handler = async (req, res) => {
      if (isMaintenance()) {
        res.writeHead(503, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ error: "Service is under maintenance; please retry later", maintenance: getMaintenance() }));
      }
      return original(req, res);
    };
  }
  return routes;
}
