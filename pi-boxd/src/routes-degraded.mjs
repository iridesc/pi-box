// 服务降级状态与恢复操作（票 #481：从 routes.mjs 的 buildExtraRoutes 按职责搬出，条目代码原样保留）。

import { readBody } from "./io.mjs";
import { clearDegraded, getDegraded, listDegraded, markDegraded, repairGuidance, requestRecovery } from "./resilience.mjs";
import { clearRecoveryFailure, getRecoveryState } from "./runtime.mjs";
import { AgentDoc } from "@earendil-works/pi-durable";

export function degradedRoutes({harness, context}) {
  return {
    // ── 会话级故障隔离（票 #75 / ADR 0010）─────────────────────────────
    // 降级会话列表；带 ?id= 时单独查询一个降级会话（降级会话可被单独查询）。
    // 附可执行的修复指引（备份位置 + 会话隔离入口）。
    "/api/degraded": {
      method: "GET",
      async handler(req, res) {
        const url = new URL(req.url, `http://${req.headers.host}`);
        const id = url.searchParams.get("id");
        if (id !== null && id !== "") {
          const record = getDegraded(id);
          if (!record) {
            res.writeHead(404, { "Content-Type": "application/json" });
            return res.end(JSON.stringify({ error: `Conversation #${id} is not degraded` }));
          }
          res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
          return res.end(JSON.stringify({ degraded: record, repair: repairGuidance({ conversationId: id }) }));
        }
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        res.end(JSON.stringify({
          degradedConversations: listDegraded(),
          repair: repairGuidance(),
          recovery: getRecoveryState(),
        }));
      },
    },
    // 人工隔离入口（会话隔离入口）：把一个会话标成降级（isolated），确认后由运维修数据。
    "/api/degraded/isolate": {
      method: "POST",
      async handler(req, res) {
        const input = await readBody(req);
        const id = input?.id;
        if (id === undefined || id === null || String(id).trim() === "") {
          res.writeHead(400, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: "Missing conversation id to isolate" }));
        }
        const record = await markDegraded(String(id), input?.reason ?? "人工隔离", { isolated: true });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, degraded: record, repair: repairGuidance({ conversationId: record.id }) }));
      },
    },
    // 重新检查降级会话：现在能读（数据已修复 / 隔离已解除）→ 自动回到正常会话列表。
    "/api/degraded/recheck": {
      method: "POST",
      async handler(req, res) {
        const input = await readBody(req);
        const wanted = input?.id === undefined || input?.id === null ? null : String(input.id);
        const ids = wanted === null ? listDegraded().map((item) => item.id) : [wanted];
        const results = [];
        for (const id of ids) {
          const record = getDegraded(id);
          if (!record) {
            results.push({ id, ok: true, degraded: false });
            continue;
          }
          try {
            await harness.snapshot(AgentDoc, Number(id), context);
            await clearDegraded(id);
            results.push({ id, ok: true, degraded: false });
          } catch (error) {
            // 仍读不出来：维持降级，并把 durable 会话（已被这一下打 failed）重建一次。
            await markDegraded(id, error, { project: record.project, isolated: record.isolated });
            results.push({ id, ok: false, degraded: true, error: error?.message ?? String(error) });
            await requestRecovery({ reason: "degraded-recheck", conversationId: id });
            break;
          }
        }
        // 全部通过（修复成功）：把之前的恢复失败记录也清掉。
        if (results.length > 0 && results.every((item) => item.ok !== false)) clearRecoveryFailure();
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          ok: results.every((item) => item.ok !== false),
          results,
          degradedConversations: listDegraded(),
          recovery: getRecoveryState(),
        }));
      },
    },
  };
}
