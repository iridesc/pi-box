// 票 #527 AC-3/AC-5：sleeping 的 until 超时（signal.kind === "expired"）有出路——
// 按「等待超时」失败结算，不静默丢；失败文案是本次改造新增（PR 已说明）。
// 手法：faux 低速吐字（PI_BOX_FAUX_TOKENS_PER_SEC=5 + 长回答）让 submission
// 在 until（PI_BOX_SCHEDULE_LLM_TIMEOUT_MS=2000）内不可能结算，稳定落在 expired 分支。
//
// 隔离：createIsolatedTestEnv（pi-box-runtime-guard），不碰生产 /home/agent/.pi-boxd、不监听端口。
import test from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";

const root = await import("./helpers/isolated-env.mjs").then(({ createIsolatedTestEnv }) =>
  createIsolatedTestEnv("pibox-schedule-llm-timeout-"));
process.env.PI_BOX_FAUX_TOKENS_PER_SEC = "5";
process.env.PI_BOX_SCHEDULE_LLM_TIMEOUT_MS = "2000";

// 强制隔离断言：任何路径落在生产数据目录内都拒绝执行。
if (process.env.PI_BOXD_DATA_DIR.includes("/home/agent/.pi-boxd")) {
  throw new Error("测试拒绝使用生产数据目录 /home/agent/.pi-boxd");
}

const { initProvider, getFaux } = await import("../src/model.mjs");
const { saveAssistantFile } = await import("../src/agents.mjs");
const { createHarness } = await import("../src/harness.mjs");
const { boxSnapshot } = await import("../src/box-snapshot.mjs");
const { ScheduleLlmTask } = await import("../src/extension.mjs");
const { createProjectConversation } = await import("../src/project-conversation.mjs");
const { fauxAssistantMessage } = await import("@earendil-works/pi-ai/providers/faux");

const project = "schedule-llm-timeout";
await initProvider();
const faux = getFaux();
// 1000 token 的回答 @5 token/s ≈ 200s，远超 2000ms 的 until。
faux.appendResponses(Array(10).fill(() => fauxAssistantMessage("超".repeat(1000))));

const live = await createHarness();

/** 轮询探针直到返回非 undefined；超时判失败（带说明）。 */
async function waitFor(probe, message, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = await probe();
    if (found !== undefined) return found;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail(`超时（${timeoutMs}ms）：${message}`);
}

test("AC-3：until 到点仍未回答 → expired → 按「LLM 等待超时」失败结算，不静默丢", async () => {
  const { harness, context } = live;
  await saveAssistantFile(project, { tools: [], mcps: [], agents: [], instructions: "助理PROMPT" });
  await createProjectConversation(harness, project, context);
  harness.resume();

  const snap = await boxSnapshot(harness);
  const main = snap.conversations.find((c) => c.project === project && !c.owner);
  assert.ok(main, "应有项目主会话");
  const conversationId = Number(main.id);

  const taskId = await harness.commit(async (tx) => tx.createTask(
    ScheduleLlmTask,
    {
      conversationId,
      prompt: "超时巡检-527",
      occurrenceId: "occ-527-timeout-test",
      project,
      scheduleId: 1,
      logStamp: "20261224-timeout-test",
    },
    { ownership: { kind: "conversation" }, conversationId, background: true },
  ), context);

  // sleeping 带 until，且 until ≈ 投递时刻 + PI_BOX_SCHEDULE_LLM_TIMEOUT_MS（AC-3）。
  const slept = await waitFor(async () => {
    const inspection = await harness.inspect(context);
    const task = inspection.tasks.find((t) => t.record.kind === "pibox.schedule.llm");
    return task?.state.kind === "sleeping" ? task : undefined;
  }, "ScheduleLlmTask 应在投递后处于 sleeping");
  assert.ok(Number.isFinite(slept.state.until), "sleeping 必须带 until（AC-3）");

  // until 到点（2s）→ expired 分支 → terminal failed，文案明确「等待超时」。
  const state = await waitFor(async () => {
    const record = await harness.getTask(taskId, context);
    return record?.state?.status === "terminal" ? record.state : undefined;
  }, "任务应在 until 到点后以 terminal 结束");
  assert.equal(state.outcome.status, "failed", "超时应按失败结算");
  assert.equal(state.outcome.error.message, "LLM wait timed out: no answer within 2000ms");
});

test.after(async () => {
  await live.harness.close(live.context).catch(() => {});
  await live.mcpBridge.close().catch(() => {});
  await rm(root, { recursive: true, force: true }).catch(() => {});
});