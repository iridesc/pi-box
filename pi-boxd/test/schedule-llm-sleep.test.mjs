// 票 #527 AC-4/AC-5/AC-6：ScheduleLlmTask 等待期间不占 invocation（notify + sleeping/park），
// 且重启后能从 sleeping 恢复（sleep 是 durable 存储的），端到端拿到答案、不双发提示词。
//
// 与 subagent-reporter-sleep.test.mjs（票 #524）同款判据：上游调度器只把占 invocation
// 的任务放进 #invocations，而 harness.inspect() 把「占 invocation」显式区分为
// running/pending 与 sleeping——所以断言任务 inspection kind 为 sleeping，
// 即等价于「#invocations 不含它」。
//
// 隔离：createIsolatedTestEnv 摘除继承的 PI_BOX_*/PI_BOXD_*/PORT 并指向临时目录
// （pi-box-runtime-guard），不碰生产 /home/agent/.pi-boxd、不监听端口。
import test from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";

const root = await import("./helpers/isolated-env.mjs").then(({ createIsolatedTestEnv }) =>
  createIsolatedTestEnv("pibox-schedule-llm-sleep-"));
process.env.PI_BOX_FAUX_TOKENS_PER_SEC = "1000000";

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
const { loadAllDetailEntries } = await import("./helpers/load-all-detail-entries.mjs");
const { fauxAssistantMessage } = await import("@earendil-works/pi-ai/providers/faux");
const { SubmissionSettled } = await import("@earendil-works/pi-durable");

const project = "schedule-llm-sleep";
await initProvider();
const faux = getFaux();

// 模型回答门门：不释放前 faux 调用一直挂着 → submission 不结算 →
// 任务稳定停在 sleeping，给「观察 sleeping → 重启 → 再从 sleeping 恢复」
// 留出确定性窗口（同 #524 测试用 worker 循环占住的判据，这里用门门更直接）。
// 门门必须兼容 harness 关闭：close 会 abort 进行中的模型调用（runtime.signal），
// 挂死的门会让 close 永远等不完 → 与 abort 竞赛，abort 时拒掉。
let releaseAnswer;
const answerGate = new Promise((resolve) => { releaseAnswer = resolve; });
faux.appendResponses(
  Array(50).fill(async (context, streamOptions) => {
    const signal = streamOptions?.signal;
    const aborted = signal
      ? new Promise((_, reject) => {
          const fail = () => reject(new Error("gate: harness closed"));
          if (signal.aborted) fail();
          else signal.addEventListener("abort", fail, { once: true });
        })
      : new Promise(() => {});
    await Promise.race([answerGate, aborted]);
    return fauxAssistantMessage("定时答案-527");
  }),
);

let live = await createHarness();

/** 轮询探针直到返回非 undefined；超时判失败（带说明）。 */
async function waitFor(probe, message, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = await probe();
    if (found !== undefined) return found;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.fail(`超时（${timeoutMs}ms）：${message}`);
}

test("AC-4：ScheduleLlmTask 等待时 sleeping 不占 invocation；重启后从 sleeping 恢复，端到端拿到答案", async () => {
  const { harness, context } = live;
  await saveAssistantFile(project, { tools: [], mcps: [], agents: [], instructions: "助理PROMPT" });
  await createProjectConversation(harness, project, context);
  harness.resume();

  const snap = await boxSnapshot(harness);
  const main = snap.conversations.find((c) => c.project === project && !c.owner);
  assert.ok(main, "应有项目主会话");
  // 快照里的 id 是字符串（给前端用）；durable 的会话/任务 id 是数字。
  const conversationId = Number(main.id);

  // 直接建任务：input 形状与 ScheduleCommandTask 创建子任务时一致。
  const taskId = await harness.commit(async (tx) => tx.createTask(
    ScheduleLlmTask,
    {
      conversationId,
      prompt: "巡检提示词-527",
      occurrenceId: "occ-527-sleep-test",
      project,
      scheduleId: 1,
      logStamp: "20261224-sleep-test",
    },
    { ownership: { kind: "conversation" }, conversationId, background: true },
  ), context);

  // 1) 投递后任务睡在 SubmissionSettled 信号上（AC-1），不占 invocation，带 until 兜底（AC-3）。
  //    inspect 的 sleeping 投影只带 until；完整 state（signals）用 getTask 读。
  const slept = await waitFor(async () => {
    const inspection = await harness.inspect(context);
    const task = inspection.tasks.find((t) => t.record.kind === "pibox.schedule.llm");
    return task?.state.kind === "sleeping" ? task : undefined;
  }, "ScheduleLlmTask 应在投递后处于 sleeping（不占 invocation）");
  assert.ok(Number.isFinite(slept.state.until), "sleeping 必须带 until 兜底（AC-3）");
  const record = await harness.getTask(taskId, context);
  assert.ok(record, "任务记录应可读");
  assert.deepEqual(record.state.signals, [SubmissionSettled.key(`answered-${taskId}`)], "sleeping 必须睡在本任务的 SubmissionSettled 信号上（AC-1/AC-2）");

  // 2) durable 恢复：关闭 harness 再重建（同一数据目录），sleeping 任务是 durable 存储的——
  //    重建后应从 sleeping 原地恢复，而不是重跑 submit 再投一遍（AC-4/AC-5 requestId 语义）。
  await live.harness.close(context).catch(() => {});
  await live.mcpBridge.close().catch(() => {});
  live = await createHarness();
  live.harness.resume();

  const afterRestart = await waitFor(async () => {
    const inspection = await live.harness.inspect(context);
    return inspection.tasks.find((t) => t.record.kind === "pibox.schedule.llm") ?? undefined;
  }, "重启后 ScheduleLlmTask 应仍在（sleep 是 durable 存储的）");
  assert.equal(afterRestart.state.kind, "sleeping", "重启后从 sleeping 恢复，不重跑 submit");
  assert.equal(afterRestart.record.input.prompt, "巡检提示词-527", "恢复的是同一个任务（input 未变）");

  // 3) 端到端：释放门门 → 模型回答 → 信号唤醒 → 任务 terminal completed，
  //    答案与切片语义一致（AC-5）。terminal 任务不再出现在 inspect（只列未完成），
  //    所以用 getTask 轮询完整记录。
  releaseAnswer();
  const settled = await waitFor(async () => {
    const record = await live.harness.getTask(taskId, context);
    return record?.state?.status === "terminal" ? record.state : undefined;
  }, "任务应以 terminal 结束");
  assert.equal(settled.outcome.status, "completed", "端到端应 completed");
  assert.equal(settled.outcome.result.answer, "定时答案-527");
  assert.equal(settled.outcome.result.answerChars, "定时答案-527".length);

  // 4) AC-5 requestId 去重：提示词只投喂了一次（重启恢复不重跑 submit、不双发）。
  const entries = await loadAllDetailEntries(live.harness, conversationId, context);
  const promptEntries = entries.filter((e) => JSON.stringify(e).includes("巡检提示词-527"));
  assert.equal(promptEntries.length, 1, "提示词只应投递一次（requestId 去重 + sleeping 恢复不重投）");
});

test.after(async () => {
  await live.harness.close(live.context).catch(() => {});
  await live.mcpBridge.close().catch(() => {});
  await rm(root, { recursive: true, force: true }).catch(() => {});
});