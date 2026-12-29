// 单会话删除（记账+立刻隐藏，ADR 0016）（票 #481：从 routes.mjs 的 buildExtraRoutes 按职责搬出，条目代码原样保留）。

import { sendJson } from "./routes-shared.mjs";

import { readBody } from "./io.mjs";
import { findBusyConversationIds, isConversationPendingDestroy, markConversationDestroyed } from "./project-destroy.mjs";
import { disableSchedules, findSchedulesPointingToConversation } from "./schedules.mjs";
import { invalidateStaticCache } from "./snapshot-cache.mjs";

export function conversationDeleteRoute({harness, context}) {
  return {
    // 单会话删除（ADR 0016 / 票 #184，修订票 #122 的执行通道）：
    // 「在线记账 + 立刻隐藏」——只写一条持久化、幂等、可追溯的待销毁记录，成功后该会话
    // 立刻从状态快照 / 会话详情 / 会话列表消失（无恢复入口）。不进入维护窗口、不中止任何
    // 任务、不触发全局保留期清理与 VACUUM；物理销毁由下一个空闲维护窗口的离线清理器
    // 执行（零连带：不删同属主任务的兄弟会话）。
    // 主会话不做特殊处理（ownerless 主会话同样可删）；忙碌拒绝只看目标会话自身（不自动 abort）。
    "/api/conversation/delete": {
      method: "POST",
      async handler(req, res) {
        const input = await readBody(req);
        // 只接受正整数的会话标识（JSON 里可能出现字符串/负数/NaN/缺参）。
        const rawId = input?.conversationId;
        const numericId = typeof rawId === "string" && rawId.trim() !== "" ? Number(rawId) : rawId;
        if (typeof numericId !== "number" || !Number.isSafeInteger(numericId) || numericId <= 0) {
          return sendJson(res, 400, { error: "Invalid conversationId: must be a positive integer" });
        }
        try {
          // 已记账待销毁的会话对用户侧即「不存在」（AC-3：不提供恢复入口；重复删除也不报错）。
          if (await isConversationPendingDestroy(numericId)) {
            return sendJson(res, 404, { error: `Conversation not found: ${numericId}` });
          }
          // 库里不存在该会话 → 404（沿用 harness.conversation 存在性口径；主会话/角色会话一视同仁）。
          const conversation = await harness.conversation(numericId, context);
          if (!conversation) {
            return sendJson(res, 404, { error: `Conversation not found: ${numericId}` });
          }
          // AC-7：忙碌拒绝只看目标会话自身（沿用 findBusyConversationIds 口径）——
          // 不自动 abort，不检查也不影响其它会话的运行状态。
          const busy = await findBusyConversationIds(harness, context, [numericId]);
          if (busy.includes(numericId)) {
            return sendJson(res, 409, {
              error: "Target conversation still has unfinished tasks; deletion refused",
              rejected: [{ conversationId: numericId, reason: "Still has unfinished tasks" }],
            });
          }
          // AC-4：先记账后隐藏——记账写入失败时抛出（→ 500），会话保持可见，
          // 不产生「界面已删、库里无账」的中间态。记账成功后会话即被快照/详情/列表过滤。
          // 票 #187 AC-1：记账前算出「指向该会话 id」的定时任务（运行 home 是被删会话），
          // 记账成功后一并停用；其它定时任务不受影响。
          const pointing = await findSchedulesPointingToConversation(harness, context, numericId);
          const record = await markConversationDestroyed({ conversationId: numericId });
          // 票 #187 AC-4：停用失败不影响删除成功（记账与隐藏是主路径），失败项如实回传。
          const { disabled, failed } = await disableSchedules(pointing[0]?.project, pointing.map((item) => item.id));
          if (disabled.length > 0) invalidateStaticCache(); // 停用清单进快照静态块，立即生效
          // AC-9：回传被记入账本的会话 id 与记账时间，便于界面提示与人工核对；
          // 票 #187 AC-2：同时回传受影响的定时任务清单（id / 名称）。
          sendJson(res, 200, {
            ok: true,
            deleted: 1,
            conversationId: record.conversationId,
            recordedAt: record.recordedAt,
            disabledSchedules: disabled,
            scheduleDisableFailures: failed,
          });
        } catch (error) {
          sendJson(res, error?.status ?? 500, { error: error?.message ?? String(error) });
        }
      },
    },
  };
}
