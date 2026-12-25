// 票 #381 端到端：真实 Harness + faux 模型 + 会挂住的 bash 工具，验证 watchdog 接线。
//
// 覆盖：
// - AC-1 / AC-2 / AC-5：伪装成长期 running 的 tool task 被 watchdog 判定为异常、
//   tool task 被中止（宿主视角终态）、模型并发额度释放、排队会话继续出队；
// - AC-3：watchdog 判定后 deriveAgentStatus 给出独立的 stuck 状态；
// - AC-4：被判定异常的定时运行会话，其调度锁被释放（skipped-running 恢复路径）。
//
// 隔离：数据目录 / MCP 配置 / 工作区全部 mkdtemp 临时目录（pi-box-runtime-guard），
// watchdog 阈值用环境变量压到毫秒级；不碰生产 /home/agent/.pi-boxd、不监听端口。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-tool-watchdog-e2e-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
process.env.PI_BOX_USER_SKILLS_DIR = join(root, "skills-user");
process.env.PI_BOX_BUILTIN_SKILLS_DIR = join(root, "skills-builtin");
process.env.PI_BOX_MCP_CONFIG = join(root, "mcp.json");
process.env.PI_BOX_FAUX_TOKENS_PER_SEC = "1000000";
// watchdog：300ms 无进度判卡死、50ms 扫一次、abort 后 600ms 仍卡死则升级中止会话。
process.env.PI_BOX_TOOL_WATCHDOG_STUCK_MS = "300";
process.env.PI_BOX_TOOL_WATCHDOG_SCAN_MS = "50";
process.env.PI_BOX_TOOL_WATCHDOG_ESCALATE_MS = "600";
await mkdir(process.env.PI_BOX_WORKSPACE, { recursive: true });
await mkdir(process.env.PI_BOX_META_DIR, { recursive: true });
await writeFile(process.env.PI_BOX_MCP_CONFIG, JSON.stringify({ mcpServers: {} }));

// 强制隔离断言：任何路径落在生产数据目录内都拒绝执行。
if (process.env.PI_BOXD_DATA_DIR.includes("/home/agent/.pi-boxd")) {
  throw new Error("测试拒绝使用生产数据目录 /home/agent/.pi-boxd");
}

const { initProvider, getFaux, models } = await import("../src/model.mjs");
const { createHarness, syncAllConfig } = await import("../src/harness.mjs");
const { saveConfig } = await import("../src/io.mjs");
const { fauxAssistantMessage, fauxToolCall } = await import("@earendil-works/pi-ai/providers/faux");
const { LiveDoc } = await import("@earendil-works/pi-durable");
const { deriveAgentStatus } = await import("../src/box-snapshot.mjs");
const { toolWatchdogOf } = await import("../src/tool-watchdog-handle.mjs");
const { releaseScheduleLockForConversation } = await import("../src/tool-watchdog.mjs");
const { setConversationMeta } = await import("../src/extension.mjs");
const { ScheduleStores, updateFamilyDoc } = await import("../src/config-docs.mjs");
const { readScheduleLock } = await import("../src/schedule-lock.mjs");

await saveConfig({
  version: 4,
  defaultModel: { provider: "faux", modelId: "faux-1" },
  providers: { faux: {} },
  modelLimits: { "faux/faux-1": { maxConcurrency: 1 } },
});

await initProvider();
const faux = getFaux();

const runtime = await createHarness();
const { harness, context, mcpBridge, modelGate, toolWatchdog } = runtime;
await syncAllConfig(harness);
harness.resume();

test.after(async () => {
  toolWatchdog?.stop();
  modelGate?.close();
  try { await harness.close(context); } catch { /* 已关闭 */ }
  try { await mcpBridge.close(); } catch { /* 已关闭 */ }
  await rm(root, { recursive: true, force: true });
});

let seq = 0;
/** 建一个一次性会话（模型 faux/faux-1，带 bash 工具）。 */
async function newConversation() {
  seq += 1;
  const conv = await harness.createConversation(
    {
      ownership: { kind: "ownerless" },
      agent: {
        model: { provider: "faux", modelId: "faux-1" },
        instructions: `tool watchdog 端到端测试会话 ${seq}。`,
        tools: [{ name: "bash" }],
        cwd: process.env.PI_BOX_WORKSPACE,
      },
    },
    context,
  );
  return String(conv.id);
}

async function startRun(conversationId, content = "跑一轮") {
  const handle = await harness.conversation(Number(conversationId), context);
  return handle.submit({ type: "input", content }, context);
}

async function waitFor(predicate, label, { timeout = 30_000, interval = 20 } = {}) {
  const deadline = Date.now() + timeout;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) throw new Error(`等待超时：${label}`);
    await new Promise((r) => setTimeout(r, interval));
  }
}

test("AC-1 / AC-2 / AC-5：卡死的 tool task 被判定异常并中止，额度释放，排队会话继续出队", async () => {
  const stuckConv = await newConversation();
  const queuedConv = await newConversation();

  // 伪装成长期 running 的 tool task：bash sleep 300（远超 300ms 判定阈值）。
  // 响应队列按请求顺序消费：① 卡死会话的首轮（发工具调用）；
  // ② 工具被中止后的续轮；③ 出队后的排队会话。
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 300" })], { stopReason: "toolUse" }),
    fauxAssistantMessage("工具已结束"),
    fauxAssistantMessage("排队会话完成"),
  ]);

  const stuckSub = await startRun(stuckConv);
  await waitFor(() => modelGate.gate.isHolder("faux/faux-1", stuckConv), "卡死会话持有额度");
  await waitFor(async () => {
    const live = await harness.snapshot(LiveDoc, Number(stuckConv), context);
    return (live?.tools ?? []).some((slot) => slot.status === "running");
  }, "卡死会话有 running 工具槽位");

  // 第二个会话排队（上限 1 已被占）。
  const queuedSub = await startRun(queuedConv);
  await waitFor(() => modelGate.isQueued(queuedConv), "排队会话在等额度");

  // watchdog（50ms 扫描、300ms 阈值）判定卡死 → abort tool task → 生成继续 →
  // 额度归还 → 排队会话自动出队并完成。
  // 卡死会话的收尾两种结局都可接受：tool task 被中止后继续完成，
  // 或 abort 无效时升级中止会话 —— 两者都会归还额度。
  await stuckSub.wait(context).catch(() => null);

  const settledQueued = await queuedSub.wait(context);
  assert.equal(settledQueued.status, "done", "排队会话在额度释放后继续出队并完成（AC-2）");

  // 判定证据：watchdog 判定历史里有 abort-tool 动作且执行成功。
  const history = toolWatchdog.verdictHistory();
  const aborted = history.find((entry) => entry.actionDone === "abort-tool" && entry.conversationId === stuckConv);
  assert.ok(aborted, `判定历史里应有 abort-tool 成功的记录，实际：${JSON.stringify(history)}`);
  assert.ok(aborted.stuckForMs >= 300, "判定发生在阈值之后");

  // AC-3：判定后该会话的状态是独立的 stuck 档。
  // （运行已收尾时账本可能已遗忘，这里验证状态推导本身。）
  assert.equal(deriveAgentStatus({ run: { taskId: 1 }, tools: [{ status: "running" }] }, { stuck: true }), "stuck");
  assert.equal(deriveAgentStatus({ run: { taskId: 1 }, tools: [] }, { queued: true }), "queued");
  assert.equal(deriveAgentStatus({ run: { taskId: 1 }, tools: [] }, {}), "running");
  assert.ok(toolWatchdogOf(harness), "watchdog 挂在 harness 把手上");
});

test("AC-4：被判定异常的定时运行会话，其调度锁被释放（skipped-running 恢复路径）", async () => {
  const project = "wdproj";
  const scheduleId = "sched-1";
  const occurrenceId = "occ-9";
  // 在 durable 文档里写入一轮未释放的锁（票 #529：锁住 ScheduleStores.locks 字段）。
  await updateFamilyDoc(ScheduleStores, project, { version: 1, schedules: [], runs: [], locks: {} }, (draft) => {
    draft.locks = { [scheduleId]: { occurrenceId, lockToken: `999999 ${Date.now()} ${occurrenceId}`, startedAt: new Date().toISOString() } };
  });

  const conv = await newConversation();
  await harness.commit(async (tx) => {
    await setConversationMeta(tx, Number(conv), {
      project,
      source: "schedule",
      scheduleId,
      scheduleRunId: occurrenceId,
      title: "定时运行会话",
    });
  }, context);

  // 会话被判定异常并执行动作后（scanOnce 的动作路径），调度锁按 occurrence 释放。
  const target = await releaseScheduleLockForConversation(harness, context, conv);
  assert.deepEqual(target, { project, scheduleId, occurrenceId });
  assert.equal(await readScheduleLock({ project, scheduleId }), null, "调度锁应已被释放（后续巡检不再 skipped-running）");

  // 非定时会话没有调度锁目标：空操作、返回 null。
  const plain = await newConversation();
  assert.equal(await releaseScheduleLockForConversation(harness, context, plain), null);
});