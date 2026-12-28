// pi-boxd 入口：装配 + 启动
import { createWebServer } from "pi-durable-web/src/core.mjs";
import { WORKSPACE, PROJECTS_DIR, DATA_DIR, PORT, WEB_DIR, META_DIR, META_PROJECT } from "./paths.mjs";
import { initProvider, refreshProvider, getUseFaux, currentModel, getHasKey } from "./model.mjs";
import { ensureConfigMigrated } from "./io.mjs";
import { buildExtraRoutes } from "./routes.mjs";
import { join } from "node:path";
import { bootRuntime, closeScheduler, context, createSnapshotGetter, createSnapshotPartsGetter, harness, mcpBridge, startMaintenanceScheduler, startMcpWatchdog } from "./runtime.mjs";
import { installSessionAuth, installLoginRoutes } from "./auth.mjs";
import { isMcpEndpointRequest } from "./mcp-server.mjs";
import { installStaticOptimizer } from "./static.mjs";
import { installApiCompression } from "./compress.mjs";
import { installReportPages, isPublicReportRequest } from "./report-pages.mjs";
import { installBlobRoutes } from "./routes-blobs.mjs";
import { installSseHeartbeat } from "./sse.mjs";
import { proxyRouteTable } from "./proxy-tools.mjs";
import { installProxyForward, isProxyRequest } from "./proxy-forward.mjs";
import { releaseAllSandboxes } from "./runtime-guard.mjs";
import { acquireDataDirLock, releaseDataDirLock } from "./data-dir-lock.mjs";

// 数据目录的跨进程独占（票 #73 / ADR 0009）：必须在任何读写数据目录的动作之前拿到锁。
// 被别的进程占用时立即失败并输出可读原因，不进入半可用状态（不降级只读、不静默继续）。
try {
  await acquireDataDirLock();
} catch (error) {
  if (error?.code === "DATA_DIR_OCCUPIED") {
    console.error(`[startup] ${error.message}`);
    process.exit(1);
  }
  throw error;
}

// 旧版配置（v1/v2/v3）在启动时一次性落盘成 v4，之后磁盘上就是新结构。
const migration = await ensureConfigMigrated();
if (migration.migrated) console.log(`[config] 已把旧版配置迁移到 version ${migration.version}`);

// 初始化 model（用 config.json 或回退到 faux）
await initProvider();
await refreshProvider();

// 装配运行时（Harness + 项目会话 + 定时任务调度）。系统维护后会在同进程内重建。
await bootRuntime();

// 主动恢复上次进程遗留的 generation/tool/reporter 等持久任务。
harness.resume();

// 定时系统维护（备份 → 日志/登录会话清理 → 待销毁/数据库清理，全部在同一个时间点；
// 数据库清理需空闲并会短暂中断，见 runtime.mjs）。
const maintenanceScheduler = startMaintenanceScheduler();

// 状态快照的入口（维护态 / 逐会话容错都在 createSnapshotGetter / createSnapshotPartsGetter 里，见 runtime.mjs）。
// /api/state 走展平形状且强制重建静态块（staticFresh，保存配置后立即可见，#57 语义）；
// SSE 动静分离通道走 parts 形状（{ dynamic, static: { blocks, versions } }，命中缓存）。
const getSnapshotState = createSnapshotGetter({ staticFresh: true });
const getSnapshotParts = createSnapshotPartsGetter();

// MCP 看门狗：外部服务晚起或临时掉线时自动重连（只重连失败的 server）。
const mcpWatchdog = startMcpWatchdog();

// 启动 HTTP 服务。harness/context 是转发代理，维护重建后自动指向新实例。
const server = createWebServer({
  harness,
  context,
  // /api/state 是用户/页面触发的读取：静态块强制重建（保存配置后立即可见），
  // 300ms 热循环走下面的 SSE 动静分离通道（命中缓存）。
  // 维护态 / 逐会话容错都在 createSnapshotGetter 里（票 #75），见 runtime.mjs。
  getSnapshot: getSnapshotState,
  // 票 #112 AC-1：手动（页面）新建的普通会话没有对应 Agent 定义 → 不带 compaction（不写 = 未配置的会话保持现状）。
  // 有角色归属的手动会话走 /api/role-conversations（createRoleConversation），那里按定义换算压缩配置。
  createConversation: () =>
    harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: currentModel, cwd: PROJECTS_DIR } }, context),
  extraRoutes: buildExtraRoutes(harness, context, mcpBridge),
  webDir: WEB_DIR,
});

// 静态资源优化：gzip + ETag + 缓存头。装在认证内侧，认证仍然覆盖静态资源。
installStaticOptimizer(server, { webDir: WEB_DIR });

// API 响应压缩（票 #128）：按 Accept-Encoding 对 JSON/文本响应做 gzip。
// 装在静态优化之后、认证之前：静态层直接命中文件就返回，这里只管穿过去的 API 响应；
// 认证 401 是短文本，小于阈值不会压。阈值（PI_BOX_API_COMPRESS_MIN_BYTES）由
// installApiCompression 在装配期解析一次，这里不用重复读 env。
installApiCompression(server);

// SSE 加固（心跳 + 错误降级 + 失败自断 + 动静分离，票 #57；维护态/容错同 createSnapshotPartsGetter，票 #75）。
// 也必须装在 basicAuth 内侧：事件流是登录后的资源，只是把它换成一条不会「假死」的连接。
// SSE 快照 tick 默认 1s（票 #132；旧值 300ms）走 parts 通道（静态块命中缓存，只推变化块）；
// /api/state 走上面的 getSnapshot。
installSseHeartbeat(server, { getSnapshotParts: getSnapshotParts });

// 服务代理转发核心（票 #608）：/proxy/* 前缀的纯转发层。
// 路由表用 proxy-tools 里的进程内单例（票 #610）：工具申请的路由与
// 转发层查的是同一张表；harness 重建（维护窗口）也不换表。
installProxyForward(server, proxyRouteTable);

// 报告阅读页（/reports）与公开报告（/r/<slug>）。
// 必须在会话认证之前安装，否则豁免后的请求还得再穿过一层。
installReportPages(server, { webDir: WEB_DIR });

// blob（工件）审计入口的下载路由（票 #690）：/api/blobs/<id>。
// 必须在会话认证之前安装：/api/* 仍被 installSessionAuth 保护（不豁免，AC-3）。
installBlobRoutes(server);

// 会话 cookie 认证（票 #376）：/api/* 未认证返 401 JSON，其余 302 到 /login?next=。
// 公开报告（/r/*）豁免不变：这是「拿到链接就能看」的入口，
// 只豁免 /r 前缀，且 slug 有效性由 report-pages 自己校验。
// /mcp 同样豁免（票 #504 AC-2）：它走独立的 MCP token 校验（Bearer），
// cookie 会话不构成 MCP 授权；token 校验在 mcp-server.mjs 里自己做。
// /proxy/* 同样豁免（票 #609 AC-1）：它是「拿到 token 就能用」的入口，
// 授权由转发层自己做（自定义路径路由走 Basic Auth）；豁免在 CSRF 校验
// 之前生效，所以 /proxy/* 的写方法也不受主站同源校验拦截（AC-6，
// 该校验只服务 /api/* 语义）。
const auth = installSessionAuth(server, {
  exempt: (req) => isMcpEndpointRequest(req) || isPublicReportRequest(req) || isProxyRequest(req),
});

// 登录页与登录端点（票 #377）：装在认证最外侧 —— 未登录请求必须先经过这一层
// 才能到达 /login 与 POST /api/auth/login，否则会被上面的 302/401 分流拦掉。
installLoginRoutes(server, { webDir: WEB_DIR });

server.listen(PORT, "0.0.0.0", () => {
  console.log(`pi-boxd 已启动: http://localhost:${PORT}`);
  console.log(`项目目录: ${PROJECTS_DIR}`);
  console.log(`元项目目录: ${META_DIR}（项目名: ${META_PROJECT}）`);
  console.log(`存储: ${join(DATA_DIR, "session.sqlite")}`);
  console.log(`模型: ${getUseFaux() ? "faux（离线）" : `${currentModel.provider}/${currentModel.modelId}`}`);
  console.log(`会话认证: ${auth.enabled ? `已启用（用户 ${auth.username}）` : "未启用"}`);
});

// 进程级兜底：任何漏网的 Promise 拒绝都只记日志，不让服务整体退出。
// 单个请求/任务出错不该导致所有人掉线；真正的 bug 看日志修。
process.on("unhandledRejection", (reason) => {
  console.error("[unhandledRejection] 未捕获的 Promise 拒绝（服务继续运行）:", reason);
});

let shuttingDown = false;
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[shutdown] 收到 ${signal}：停止调度并中断运行中的任务`);
    closeScheduler();
    maintenanceScheduler.close();
    mcpWatchdog.close();
    // 关闭 harness 会让运行中的任务收到 abort：命令进程被终止、日志收尾、状态记为 aborted。
    await Promise.race([
      harness.close(context).catch((error) => console.error("[shutdown] 关闭失败:", error?.message ?? error)),
      new Promise((resolve) => setTimeout(resolve, 5000)),
    ]);
    // 进程退出兜底：把子进程的一次性沙箱一并清掉（失败不阻塞退出）。
    await Promise.race([releaseAllSandboxes(), new Promise((resolve) => setTimeout(resolve, 2000))]);
    // 正常退出时把数据目录锁也一并释放（不需等陈旧锁接管）；失败不阻塞退出。
    await Promise.race([releaseDataDirLock(), new Promise((resolve) => setTimeout(resolve, 1000))]);
    process.exit(0);
  });
}
