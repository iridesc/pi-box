// 系统维护窗口（状态、配置、日志、数据库与孤儿清理）（票 #481：从 routes.mjs 的 buildExtraRoutes 按职责搬出，条目代码原样保留）。

import { sendJson } from "./routes-shared.mjs";

import { readBody } from "./io.mjs";
import { maintenanceStatus, pruneAllLogs, saveMaintenanceConfig } from "./maintenance.mjs";
import { collectOrphanConversations, findBusyConversationIds, statOrphanConversations } from "./project-destroy.mjs";
import { getMaintenance, restartRuntime } from "./runtime.mjs";
import { join } from "node:path";

export function maintenanceRoutes({harness, context}) {
  return {
    // ── 系统信息（容器 / workspace / 凭据总览） ───────────────────────────────
    // ── 系统维护 ────────────────────────────────────────────────────────
    // 体积 / 配置 / 上次执行结果；维护进行中也能查（前端据此显示进度）。
    "/api/maintenance/status": {
      method: "GET",
      async handler(req, res) {
        try {
          const status = await maintenanceStatus();
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ...status, maintenance: getMaintenance() }));
        } catch (error) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: error.message }));
        }
      },
    },
    "/api/maintenance/config": {
      method: "POST",
      async handler(req, res) {
        const input = await readBody(req);
        try {
          const config = await saveMaintenanceConfig(input);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, config }));
        } catch (error) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: error.message }));
        }
      },
    },
    // 在线清理定时任务日志文件（不中断服务）。
    "/api/maintenance/logs": {
      method: "POST",
      async handler(req, res) {
        try {
          const result = await pruneAllLogs();
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, result }));
        } catch (error) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: error.message }));
        }
      },
    },
    // 清理数据库并压缩：会短暂停止后台任务（清理 + VACUUM 需要独占 Storage）。
    "/api/maintenance/database": {
      method: "POST",
      async handler(req, res) {
        const input = await readBody(req);
        try {
          const outcome = await restartRuntime({
            reason: "manual",
            retentionDays: input.retentionDays,
            vacuum: input.vacuum,
          });
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, ...outcome }));
        } catch (error) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: error.message }));
        }
      },
    },
    // 孤儿会话列表（票 #42）：会话元数据中的项目名指向不存在项目的会话，按项目分组。
    // 只展示不删除（AC-5：系统不做启动自动对账删库；删除只由人工确认触发）。
    "/api/maintenance/orphans": {
      methods: ["GET", "POST"],
      async handler(req, res) {
        if (req.method === "GET") {
          try {
            const orphans = await collectOrphanConversations(harness, context);
            const stats = await statOrphanConversations(orphans.map((item) => item.conversationId));
            const byProject = new Map();
            for (const item of orphans) {
              const group = byProject.get(item.project) ?? { project: item.project, conversations: 0, entries: 0, bytes: 0, conversationIds: [] };
              const stat = stats.get(item.conversationId) ?? { entries: 0, bytes: 0 };
              group.conversations += 1;
              group.entries += stat.entries;
              group.bytes += stat.bytes;
              group.conversationIds.push(item.conversationId);
              byProject.set(item.project, group);
            }
            sendJson(res, 200, {
              ok: true,
              orphans: [...byProject.values()],
              total: { projects: byProject.size, conversations: orphans.length },
            });
          } catch (error) {
            sendJson(res, error?.status ?? 500, { error: error?.message ?? String(error) });
          }
          return;
        }
        // POST：人工确认后的清理。AC-2：必须携带被选中的具体会话标识，
        // 不接受“清空全部”这类无条件入参；AC-6：仍有未结束任务的目标拒绝删除。
        const input = await readBody(req);
        const rawIds = Array.isArray(input?.conversationIds) ? input.conversationIds : [];
        const ids = [...new Set(rawIds.map((id) => Number(id)))];
        if (ids.length === 0 || ids.some((id) => !Number.isInteger(id) || id <= 0)) {
          return sendJson(res, 400, { error: "Provide the specific conversation ids to clean (select at least one orphan conversation); unconditional wipe is not supported" });
        }
        try {
          const orphans = await collectOrphanConversations(harness, context);
          const orphanSet = new Set(orphans.map((item) => item.conversationId));
          const unknown = ids.filter((id) => !orphanSet.has(id));
          if (unknown.length > 0) {
            return sendJson(res, 400, { error: `The following conversations are not orphans; cleanup refused: ${unknown.join(", ")}` });
          }
          // 票 #186 AC-4：清理类动作不再连带中止——平台有未结束任务时不执行清理
          //（旧路径 restartRuntime 会 abort 所有运行中任务），改为拒绝并提示空闲后重试。
          const inspection = await harness.inspect(context);
          const liveTasks = inspection?.tasks ?? [];
          const busySubmissions = (inspection?.submissions ?? []).filter(
            (item) => item.status === "queued" || item.status === "placed",
          );
          if (liveTasks.length > 0 || busySubmissions.length > 0) {
            return sendJson(res, 409, {
              error: "The platform still has running tasks; orphan cleanup skipped; retry when idle",
              rejected: ids.map((conversationId) => ({ conversationId, reason: "Platform has running tasks; retry when idle" })),
            });
          }
          const busy = await findBusyConversationIds(harness, context, ids);
          const deletable = ids.filter((id) => !busy.includes(id));
          const rejected = busy.map((conversationId) => ({ conversationId, reason: "Still has unfinished tasks" }));
          if (deletable.length === 0) {
            return sendJson(res, 409, { error: "Target conversation still has unfinished tasks; cleanup refused", rejected });
          }
          // AC-3：走既有维护通道（停调度 → 中止任务 → 关 Harness → 离线 SQL 删除 → 重建）；
          // 清理失败时 restartRuntime 的 finally 仍会重新拉起服务。
          const outcome = await restartRuntime({ reason: "orphan-maintenance", orphanConversationIds: deletable });
          sendJson(res, 200, {
            ok: true,
            deleted: deletable.length,
            rejected,
            result: outcome.orphanConversations,
            durationMs: outcome.durationMs,
          });
        } catch (error) {
          sendJson(res, error?.status ?? 500, { error: error?.message ?? String(error) });
        }
      },
    },
  };
}
