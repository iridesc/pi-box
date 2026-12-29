// 票 #524 AC-6：Reporter 等待期间不占 invocation（notify + sleeping/park），
// 且重启后能从 sleeping 恢复（sleep 是 durable 存储的）。
//
// 真实 durable harness + faux 模型：助理派发 worker 后，Reporter 投递完即睡在
// SubmissionSettled 信号上。上游调度器只把占 invocation 的任务放进 #invocations，
// 而 harness.inspect() 把「占 invocation」显式区分为 running/pending 与 sleeping——
// 所以断言 reporter 的 inspection kind 为 sleeping，即等价于「#invocations 不含它」。
// worker 在被放行前一直循环读不存在的文件（持续有活跃工作），Reporter 因此
// 稳定停在 sleeping，可以安全地做「关闭 harness → 重建」的 durable 恢复检查，
// 最后放行 worker 回答，验证回流端到端不挂（AC-5 兜底）。
//
// 隔离：数据目录/MCP 配置/工作区全部 mkdtemp 临时目录（pi-box-runtime-guard），
// 不碰生产 /home/agent/.pi-boxd、不监听端口。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-reporter-sleep-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
process.env.PI_BOX_USER_SKILLS_DIR = join(root, "skills-user");
process.env.PI_BOX_BUILTIN_SKILLS_DIR = join(root, "skills-builtin");
process.env.PI_BOX_MCP_CONFIG = join(root, "mcp.json");
process.env.PI_BOX_FAUX_TOKENS_PER_SEC = "1000000";
await mkdir(join(root, "workspace"), { recursive: true });
await mkdir(join(root, "meta"), { recursive: true });
await writeFile(join(root, "mcp.json"), JSON.stringify({ mcpServers: {} }));

// 强制隔离断言：任何路径落在生产数据目录内都拒绝执行。
if (process.env.PI_BOXD_DATA_DIR.includes("/home/agent/.pi-boxd")) {
  throw new Error("测试拒绝使用生产数据目录 /home/agent/.pi-boxd");
}

const { initProvider, getFaux } = await import("../src/model.mjs");
const { saveAgentFile, saveAssistantFile } = await import("../src/agents.mjs");
const { createHarness } = await import("../src/harness.mjs");
const { boxSnapshot } = await import("../src/box-snapshot.mjs");
const { loadAllDetailEntries } = await import("./helpers/load-all-detail-entries.mjs");
const { createProjectConversation } = await import("../src/project-conversation.mjs");
const { fauxAssistantMessage, fauxToolCall } = await import("@earendil-works/pi-ai/providers/faux");

const project = "reporter-sleep";
await mkdir(join(root, "workspace", project), { recursive: true });
await initProvider();
const faux = getFaux();

// worker 在被放行前一直「干活」（读不存在的文件 → 工具报错 → 下一轮请求），
// Reporter 的等待因此稳定停在 sleeping，给重启检查留出确定性的观察窗口。
let workerMayAnswer = false;

/** 从 system 段取角色首行，判断这次请求是谁在调用模型。 */
function speakerOf(context) {
  const system = context.messages.find((m) => m.role === "system");
  const text = system?.sections?.instructions ?? "";
  return text.replace(/<\/?instructions>/g, "").split("\n").map((line) => line.trim()).find(Boolean) ?? "";
}

faux.appendResponses(
  Array(200).fill((context) => {
    const firstLine = speakerOf(context);
    if (firstLine.startsWith("WORKER")) {
      if (workerMayAnswer) return fauxAssistantMessage("worker答案-524");
      return fauxAssistantMessage(
        [fauxToolCall("read", { path: "does-not-exist-524.txt" })],
        { stopReason: "toolUse" },
      );
    }
    // 助理：只派发一次 worker，之后等待回流。
    const all = JSON.stringify(context.messages);
    const spawnCount = (all.match(/"action":"spawn"/g) ?? []).length;
    if (spawnCount === 0) {
      return fauxAssistantMessage(
        [fauxToolCall("subagent", { action: "spawn", title: "干活", name: "worker", message: "派任务-524", session: "reuse" })],
        { stopReason: "toolUse" },
      );
    }
    return fauxAssistantMessage("已派发，等待回流。");
  }),
);

let live = await createHarness();
// context 是 harness.mjs 的模块级背景上下文，跨 createHarness 重建是同一个。
const context = live.context;

// Agent 定义的存储在 createHarness 里初始化（initAgentDefStore），保存定义必须在其后。
await saveAssistantFile(project, { tools: ["read"], mcps: [], agents: [], instructions: "助理PROMPT" });
await saveAgentFile(project, "worker", "project", { tools: ["read"], instructions: "WORKER提示词" });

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

test("AC-6：Reporter 等待时 sleeping 不占 invocation；重启后从 sleeping 恢复，回流不挂", async () => {
  const { harness } = live;
  await createProjectConversation(harness, project, context);
  harness.resume();
  const snap = await boxSnapshot(harness);
  const main = snap.conversations.find((c) => c.project === project && !c.owner);
  assert.ok(main, "应有项目主会话");

  const conversation = await harness.conversation(main.id, context);
  const submission = await conversation.submit(
    { type: "input", content: "开始任务-524", whenBusy: "followUp" },
    context,
  );
  submission.wait(context).catch(() => {});

  // 1) Reporter 投递后睡在信号上；此刻 worker 仍有活跃工作（循环读文件），
  //    说明 harness 的活跃不是因 Reporter 而来——它不在任何 invocation 里。
  const slept = await waitFor(async () => {
    const inspection = await harness.inspect(context);
    const reporter = inspection.tasks.find((t) => t.record.kind === "pibox.reporter");
    if (reporter?.state.kind !== "sleeping") return undefined;
    const workerActive = inspection.tasks.some(
      (t) => t.record.kind !== "pibox.reporter"
        && t.state.kind !== "sleeping"
        && t.state.kind !== "blocked",
    );
    return workerActive ? reporter : undefined;
  }, "Reporter 应在 worker 工作期间处于 sleeping（不占 invocation）");
  assert.ok(Number.isFinite(slept.state.until), "sleeping 必须带 until 兜底（AC-3）");

  // 2) durable 恢复：关闭 harness 再重建（同一数据目录），sleeping 任务是
  //    durable 存储的——重建后应从 sleeping 原地恢复，而不是重跑 deliver 再投一遍。
  await live.harness.close(context).catch(() => {});
  await live.mcpBridge.close().catch(() => {});
  live = await createHarness();
  live.harness.resume();

  const afterRestart = await waitFor(async () => {
    const inspection = await live.harness.inspect(context);
    const reporter = inspection.tasks.find((t) => t.record.kind === "pibox.reporter");
    return reporter ?? undefined;
  }, "重启后 Reporter 任务应仍在（sleep 是 durable 存储的）");
  assert.equal(afterRestart.state.kind, "sleeping", "重启后 Reporter 从 sleeping 恢复，不重跑 deliver");
  assert.equal(afterRestart.record.input.message, "派任务-524", "恢复的是同一个 Reporter（input 未变）");

  // 3) 放行 worker 回答：信号唤醒 Reporter，回流端到端进入主会话（AC-5 兜底）。
  workerMayAnswer = true;
  let assistantText = "";
  await waitFor(async () => {
    assistantText = JSON.stringify(await loadAllDetailEntries(live.harness, main.id, context));
    return assistantText.includes("[Agent worker 回复（会话 #") ? true : undefined;
  }, "放行后回流文本应进入主会话");
  assert.match(assistantText, /\[Agent worker 回复（会话 #\d+）\] worker答案-524/, "回流文本格式与改前一致");
});

test.after(async () => {
  await live.harness.close(context).catch(() => {});
  await live.mcpBridge.close().catch(() => {});
  await rm(root, { recursive: true, force: true }).catch(() => {});
});
