// tool 任务 watchdog 内核单测（票 #381）：纯逻辑，时间靠注入 now() 驱动。
//
// 覆盖：
// - AC-1：running 槽位持续无进度超过阈值 → 判定卡死；阈值内不判；
// - AC-1（不误杀）：正常长运行但持续有活动（进度指纹变化）→ 不判定；
// - AC-2：动作序列——先 abort tool task；abort 后仍无进度 → 升级 abort 会话；
// - AC-3：卡死账本快照形状（会话 / 工具 / 时长可辨识）；
// - AC-4：scheduleLockTargetOf 的纯判定（定时运行会话才释放调度锁）。
import test from "node:test";
import assert from "node:assert/strict";

import {
  createToolWatchdog,
  scheduleLockTargetOf,
  WATCHDOG_ACTIONS,
} from "../src/tool-watchdog.mjs";

const STUCK_MS = 60_000;
const ESCALATE_MS = 30_000;

/** 可控时钟的 watchdog。 */
function makeWatchdog() {
  let t = 1_000_000;
  const watchdog = createToolWatchdog({ now: () => t, stuckAfterMs: STUCK_MS, escalateAfterMs: ESCALATE_MS });
  return { watchdog, advance: (ms) => { t += ms; }, at: () => t };
}

const runningSlot = (over = {}) => ({
  callId: "call-1",
  name: "codemode",
  taskId: 42,
  status: "running",
  ...over,
});

// ── AC-1：判定条件明确且可判定 ─────────────────────────────────────

test("AC-1：running 槽位在阈值内不判定", () => {
  const { watchdog, advance } = makeWatchdog();
  watchdog.observe([{ conversationId: "7", slots: [runningSlot()] }]);
  advance(STUCK_MS - 1);
  assert.deepEqual(watchdog.observe([{ conversationId: "7", slots: [runningSlot()] }]), [], "阈值内不判定");
});

test("AC-1：running 槽位持续无进度达到阈值 → 判定卡死", () => {
  const { watchdog, advance } = makeWatchdog();
  watchdog.observe([{ conversationId: "7", slots: [runningSlot()] }]);
  advance(STUCK_MS);
  const judged = watchdog.observe([{ conversationId: "7", slots: [runningSlot()] }]);
  assert.equal(judged.length, 1);
  assert.equal(judged[0].conversationId, "7");
  assert.equal(judged[0].name, "codemode");
  assert.equal(judged[0].stuckForMs, STUCK_MS);
});

test("AC-1：非 running 槽位（done / pending / waiting）不参与判定", () => {
  const { watchdog, advance } = makeWatchdog();
  const slots = ["done", "pending", "waiting", "sleeping"].map((status, index) => ({
    ...runningSlot({ callId: `call-${index}`, status }),
  }));
  watchdog.observe([{ conversationId: "7", slots }]);
  advance(STUCK_MS * 2);
  assert.deepEqual(watchdog.observe([{ conversationId: "7", slots }]), [], "非 running 槽位不判定");
});

// ── AC-1（不误杀）：正常长运行但持续有活动 ─────────────────────────

test("AC-1：持续有进度输出的长运行不被误杀（output 增长即续期）", () => {
  const { watchdog, advance } = makeWatchdog();
  let bytes = 0;
  // 模拟一个跑了很久、每隔一段就有输出的正常任务：总时长远超阈值。
  for (let round = 0; round < 100; round += 1) {
    bytes += 10;
    const slot = runningSlot({ output: "x".repeat(bytes) });
    watchdog.observe([{ conversationId: "7", slots: [slot] }]);
    advance(STUCK_MS / 2); // 每半程都有输出
  }
  assert.deepEqual(
    watchdog.observe([{ conversationId: "7", slots: [runningSlot({ output: "x".repeat(bytes) })] }]),
    [],
    "持续有活动 → 不判定卡死",
  );
});

test("AC-1：diagnostics / details 变化也算进度（续期判据不止 output）", () => {
  const { watchdog, advance } = makeWatchdog();
  watchdog.observe([{ conversationId: "7", slots: [runningSlot({ diagnostics: [{ at: 1 }] })] }]);
  advance(STUCK_MS); // 只涨 diagnostics 也要续期
  const judged = watchdog.observe([{
    conversationId: "7",
    slots: [runningSlot({ diagnostics: [{ at: 1 }, { at: 2 }] })],
  }]);
  assert.deepEqual(judged, [], "diagnostics 变化视为活着");
});

// ── AC-2：动作序列（abort tool task → 升级 abort 会话） ────────────

test("AC-2：首次判定给出 abort-tool 动作；markAborted 后到升级等待 → 无新动作", () => {
  const { watchdog, advance } = makeWatchdog();
  watchdog.observe([{ conversationId: "7", slots: [runningSlot()] }]);
  advance(STUCK_MS);
  let judged = watchdog.observe([{ conversationId: "7", slots: [runningSlot()] }]);
  assert.equal(judged[0].action, WATCHDOG_ACTIONS.ABORT_TOOL);

  const key = judged[0].key;
  watchdog.markAborted(key);
  advance(ESCALATE_MS - 1);
  judged = watchdog.observe([{ conversationId: "7", slots: [runningSlot()] }]);
  assert.equal(judged[0].action, null, "abort 后升级等待期内不再出手");

  advance(1);
  judged = watchdog.observe([{ conversationId: "7", slots: [runningSlot()] }]);
  assert.equal(judged[0].action, WATCHDOG_ACTIONS.ABORT_CONVERSATION, "升级等待期满 → abort 会话");

  watchdog.markEscalated(key);
  judged = watchdog.observe([{ conversationId: "7", slots: [runningSlot()] }]);
  assert.equal(judged[0].action, null, "已升级的槽位不重复出手");
});

test("AC-2：无 taskId 的 running 槽位只标异常不出手", () => {
  const { watchdog, advance } = makeWatchdog();
  watchdog.observe([{ conversationId: "7", slots: [runningSlot({ taskId: undefined })] }]);
  advance(STUCK_MS);
  const judged = watchdog.observe([{ conversationId: "7", slots: [runningSlot({ taskId: undefined })] }]);
  assert.equal(judged.length, 1, "仍判定卡死（可见）");
  assert.equal(judged[0].action, null, "无 task 可中止");
});

// ── 账本遗忘：槽位消失即遗忘，重新出现按新槽位计 ───────────────────

test("槽位消失（运行结束 / 槽位终态）→ 账本遗忘；重新出现从 0 计", () => {
  const { watchdog, advance } = makeWatchdog();
  watchdog.observe([{ conversationId: "7", slots: [runningSlot()] }]);
  advance(STUCK_MS); // 已接近阈值
  watchdog.observe([{ conversationId: "7", slots: [] }]); // 槽位终态
  assert.deepEqual(watchdog.snapshot(), [], "槽位消失即遗忘");

  watchdog.observe([{ conversationId: "7", slots: [runningSlot()] }]); // 新的一轮
  advance(STUCK_MS - 1);
  assert.deepEqual(watchdog.observe([{ conversationId: "7", slots: [runningSlot()] }]), [], "重新出现按新槽位计");
});

// ── AC-3：卡死账本快照形状 ─────────────────────────────────────────

test("AC-3：snapshot 给出会话 / 工具 / 时长 / 动作状态（可见性字段齐备）", () => {
  const { watchdog, advance } = makeWatchdog();
  watchdog.observe([{ conversationId: "7", slots: [runningSlot({ name: "bash", callId: "c9" })] }]);
  advance(STUCK_MS);
  watchdog.observe([{ conversationId: "7", slots: [runningSlot({ name: "bash", callId: "c9" })] }]);
  const [entry] = watchdog.snapshot();
  assert.equal(entry.conversationId, "7");
  assert.equal(entry.callId, "c9");
  assert.equal(entry.name, "bash");
  assert.equal(entry.taskId, 42);
  assert.equal(typeof entry.runningSinceMs, "number");
  assert.equal(typeof entry.lastProgressAtMs, "number");
  assert.equal(entry.stuckForMs, STUCK_MS);
  assert.equal(entry.aborts, 0);
  assert.equal(entry.escalated, false);
  assert.deepEqual([...watchdog.stuckConversationIds()], ["7"]);
});

// ── AC-4：调度锁目标判定（纯函数） ─────────────────────────────────

test("AC-4：只有定时任务派生会话（source=schedule + scheduleId + scheduleRunId + project）才有调度锁目标", () => {
  assert.deepEqual(
    scheduleLockTargetOf({ source: "schedule", scheduleId: "s1", scheduleRunId: "occ-9", project: "p" }),
    { project: "p", scheduleId: "s1", occurrenceId: "occ-9" },
  );
  assert.equal(scheduleLockTargetOf({ source: "main", project: "p" }), null);
  assert.equal(scheduleLockTargetOf({ source: "schedule", project: "p" }), null, "缺 scheduleId/occurrence");
  assert.equal(scheduleLockTargetOf({ source: "schedule", scheduleId: "s1", scheduleRunId: "o", project: "" }), null, "缺项目");
  assert.equal(scheduleLockTargetOf(null), null);
});