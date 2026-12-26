// 举手工具端到端（票 #647）：真实 durable harness + faux 模型。
// 覆盖：AC-2 park 后槽位 sleeping（不占 invocation / 模型并发额度）、
// AC-3 park 中途重启槽位仍在 sleeping、请求不丢、随后投递答案仍能唤醒、
// AC-5 唤醒后答案作为工具返回文本进入会话。
//
// 隔离：数据目录/MCP 配置/工作区全部 mkdtemp 临时目录（pi-box-runtime-guard），
// 不碰生产 /home/agent/.pi-boxd、不监听端口。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-awaiting-human-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
process.env.PI_BOX_USER_SKILLS_DIR = join(root, "skills-user");
process.env.PI_BOX_BUILTIN_SKILLS_DIR = join(root, "skills-builtin");
process.env.PI_BOX_MCP_CONFIG = join(root, "mcp.json");
await mkdir(join(root, "workspace"), { recursive: true });
await mkdir(join(root, "meta"), { recursive: true });
await writeFile(join(root, "mcp.json"), JSON.stringify({ mcpServers: {} }));

// 强制隔离断言：任何路径落在生产数据目录内都拒绝执行。
if (process.env.PI_BOXD_DATA_DIR.includes("/home/agent/.pi-boxd")) {
  throw new Error("测试拒绝使用生产数据目录 /home/agent/.pi-boxd");
}

const { initProvider, getFaux } = await import("../src/model.mjs");
const { saveAssistantFile } = await import("../src/agents.mjs");
const { createHarness } = await import("../src/harness.mjs");
const { createProjectConversation } = await import("../src/project-conversation.mjs");
const { AWAITING_HUMAN_TOOL, AwaitingHumanSignal } = await import("../src/awaiting-tools.mjs");
const { loadAllDetailEntries } = await import("./helpers/load-all-detail-entries.mjs");
const { fauxAssistantMessage, fauxToolCall } = await import("@earendil-works/pi-ai/providers/faux");

const project = "awaiting-human";
await mkdir(join(root, "workspace", project), { recursive: true });
await initProvider();
const faux = getFaux();

// 主会话：第一次请求 → 调举手工具；唤醒后的第二次请求 → 收尾。
// appendResponses 收数组；预放多份同一状态机函数（按请求计数分支），避免耗尽。
let requests = 0;
faux.appendResponses(
  Array(50).fill(() => {
    requests += 1;
    if (requests === 1) {
      return fauxAssistantMessage(
        [fauxToolCall(AWAITING_HUMAN_TOOL, { question: "发布到哪个组？", options: ["A组", "B组"] })],
        { stopReason: "toolUse" },
      );
    }
    return fauxAssistantMessage("裁决已收到，继续。");
  }),
);

let live = await createHarness();
// context 是 harness.mjs 的模块级背景上下文，跨 createHarness 重建是同一个。
const context = live.context;
await saveAssistantFile(project, { tools: [AWAITING_HUMAN_TOOL], mcps: [], agents: [], instructions: "助理PROMPT" });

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

/** 找到举手工具的 tool 任务（park 在 AwaitingHumanSignal 上的那个）。 */
async function findAwaitingTask(harness) {
  const inspection = await harness.inspect(context);
  return inspection.tasks.find((t) =>
    t.record.kind === "pi.tool"
    && t.record.state?.signals?.some((s) => s.signal === AwaitingHumanSignal.name));
}

test("AC-2/3/5：park → sleeping 不占 invocation → 重启不丢 → 投递答案唤醒并回流", async () => {
  const { harness } = live;
  const conversation = await createProjectConversation(harness, project, context);
  harness.resume();
  const submission = await conversation.submit(
    { type: "input", content: "请裁决-647", whenBusy: "followUp" },
    context,
  );
  submission.wait(context).catch(() => {});

  // 1) 举手工具 park：槽位 sleeping、无 until（无超时）、signals 单挂一个 key。
  const parked = await waitFor(async () => {
    const task = await findAwaitingTask(harness);
    if (task?.state.kind !== "sleeping") return undefined;
    const state = task.record.state;
    if (state.status !== "sleeping" || state.until !== undefined) return undefined;
    return task;
  }, "举手工具应 park 成 sleeping（无 until）");
  const requestId = parked.record.state.checkpoint?.checkpoint?.requestId;
  assert.ok(typeof requestId === "string" && requestId.length > 0, "park checkpoint 应带 requestId");
  assert.deepEqual(
    parked.record.state.signals,
    [AwaitingHumanSignal.key(requestId)],
    "应单挂在同一 requestId 的 key 上",
  );

  // AC-2：park 期间没有 running 的 generation——不占 invocation / 模型并发额度。
  const runningGeneration = (await harness.inspect(context)).tasks.some(
    (t) => t.record.kind === "pi.generation" && t.state.kind === "running",
  );
  assert.equal(runningGeneration, false, "park 期间不应有 running 的 generation 任务");

  // 2) AC-3：park 中途重启（关闭 harness 再重建，同一数据目录）——槽位仍在、
  //    没有第二条请求（仍然只有一个举手 tool 任务）、requestId 不变。
  await live.harness.close(context).catch(() => {});
  await live.mcpBridge.close().catch(() => {});
  live = await createHarness();
  live.harness.resume();

  const afterRestart = await waitFor(async () => {
    const tasks = (await live.harness.inspect(context)).tasks
      .filter((t) =>
        t.record.kind === "pi.tool"
        && t.record.state?.signals?.some((s) => s.signal === AwaitingHumanSignal.name));
    if (tasks.length !== 1 || tasks[0].state.kind !== "sleeping") return undefined;
    return tasks[0];
  }, "重启后举手槽应仍 sleeping 且只有一条请求");
  assert.equal(
    afterRestart.record.state.checkpoint?.checkpoint?.requestId,
    requestId,
    "重启重入不得新建请求（同一 requestId）",
  );

  // 3) AC-5：人点选项 → 投递 signal → 唤醒 → 答案作为工具返回文本进入会话。
  const mainId = conversation.id;
  const answer = await live.harness.signal(
    afterRestart.record.id,
    AwaitingHumanSignal,
    requestId,
    { kind: "choice", value: "A组" },
    context,
  );
  assert.equal(answer, "delivered", "答案投递应被接受");
  await waitFor(async () => {
    const entries = JSON.stringify(await loadAllDetailEntries(live.harness, mainId, context));
    return entries.includes("人选择了：A组") ? true : undefined;
  }, "唤醒后答案文本应进入会话");
});

test.after(async () => {
  await live.harness.close(context).catch(() => {});
  await live.mcpBridge.close().catch(() => {});
  await rm(root, { recursive: true, force: true }).catch(() => {});
});