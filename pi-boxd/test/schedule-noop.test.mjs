// 空跳信号（票 #48 / ADR 0005）端到端：命令段退出码 3 = 本轮正常完成但无内容。
// 真实 durable harness + faux 模型 + 临时工作区/数据目录：
//   AC-1 command+llm 退出码 3 → 不进 LLM 段（不调模型、不回流）、run 记 skipped、日志留痕、锁释放；
//   AC-2 纯 command 退出码 3 → completed + noop 标记；
//   AC-3 其他非零退出码行为不变（onCommandFailure=skip → failed）；
//   回归：skipped-running（抢锁失败）终态与锁语义不受影响。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-noop-e2e-"));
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

const { initProvider, getFaux } = await import("../src/model.mjs");
const { saveAssistantFile } = await import("../src/agents.mjs");
const { createHarness } = await import("../src/harness.mjs");
const { createProjectConversation, ensureProjectConversation } = await import("../src/project-conversation.mjs");

const { loadScheduleStore, triggerSchedule, upsertSchedule } = await import("../src/schedules.mjs");
const { readScheduleLock } = await import("../src/schedule-lock.mjs");
const { ScheduleStores, updateFamilyDoc } = await import("../src/config-docs.mjs");
const { fauxAssistantMessage } = await import("@earendil-works/pi-ai/providers/faux");

await initProvider();
// 票 #156：createHarness 内部绑定定义存储层，种子写入必须放在其后。
const { harness, context, mcpBridge } = await createHarness();

const projects = ["noop-cmd-llm", "noop-cmd-only", "noop-fail", "noop-lock"];
for (const project of projects) {
  await mkdir(join(root, "workspace", project), { recursive: true });
  await saveAssistantFile(project, { tools: ["read"], mcps: [], agents: [], instructions: "助理PROMPT" });
}

for (const project of projects) await createProjectConversation(harness, project, context);
harness.resume();

test.after(async () => {
  await harness.close(context);
  await mcpBridge.close();
  await rm(root, { recursive: true, force: true });
});

async function waitFor(predicate, label, { timeout = 30_000, interval = 100 } = {}) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
  throw new Error(`等待超时：${label}`);
}

// 锁的观测面：durable 文档 ScheduleStores.locks 字段（票 #529）。
async function lockExists(project, scheduleId) {
  return (await readScheduleLock({ project, scheduleId })) !== null;
}

async function runRecord(project, runId) {
  const store = await loadScheduleStore(project);
  return store.runs.find((item) => item.id === runId);
}

async function entriesCount(conversationId) {
  const handle = await harness.conversation(conversationId, context);
  const page = await handle.entries({ order: "ascending" }, 5000, undefined, context);
  return page.items.length;
}

async function triggerAndWaitTerminal(project, schedule, options = {}) {
  const run = await triggerSchedule(harness, context, project, schedule, { manual: true, ...options });
  const record = await waitFor(async () => {
    const found = await runRecord(project, run.id);
    return found && found.status !== "submitted" ? found : null;
  }, `run ${run.id} 终态`);
  return { run, record };
}

// ── AC-1：command+llm 退出码 3 → 跳过 LLM 段，run 记 skipped ───────────────
test("AC-1 command+llm 退出码 3：不进 LLM 段（不调模型、不回流），run 记 skipped，锁释放", async () => {
  const project = "noop-cmd-llm";
  const schedule = await upsertSchedule(project, {
    name: "空跳巡检",
    command: { run: "exit 3", timeoutSec: 30 },
    llm: { prompt: "不该被调用", session: "persistent", reportTo: "main", onCommandFailure: "run" },
    cron: "0 9 * * *",
    timezone: "Asia/Shanghai",
    enabled: false,
  });

  // 哨兵响应：若模型被调用，它会进入历史/回流主会话——据此断言「没调模型、没回流」。
  getFaux().appendResponses([() => fauxAssistantMessage("哨兵：LLM 段不应被调用")]);
  const snap = await (await import("../src/box-snapshot.mjs")).boxSnapshot(harness);
  const main = snap.conversations.find((c) => c.project === project && !c.owner);
  assert.ok(main, "应有项目主会话");
  const before = await entriesCount(main.id);

  const { run, record } = await triggerAndWaitTerminal(project, schedule);
  assert.equal(record.status, "skipped", "run 记录应记 skipped（空跳），而非 failed/completed");
  assert.equal(record.noop, true, "run 记录应带 noop 标记");
  assert.ok(record.finishedAt, "应记录 finishedAt");
  assert.ok(record.logPath, "应记录日志路径");

  // AC-1：run 日志写入一行跳过原因。
  const logRaw = await readFile(record.logPath, "utf-8");
  assert.match(logRaw, /空跳/);
  assert.match(logRaw, /跳过 LLM 段/);
  assert.doesNotMatch(logRaw, /哨兵/, "LLM 段不应执行");

  // AC-1：不调模型、不回流主会话（主会话历史不变）。
  const after = await entriesCount(main.id);
  assert.equal(after, before, "主会话不应有任何新历史（无回流、无 LLM 调用）");

  // AC-7：task outcome 与 run 记录可对照——completed + result.status="skipped"。
  const task = await waitFor(async () => {
    const rec = await harness.getTask(Number(run.taskId), context);
    return rec && rec.state.status === "terminal" ? rec : null;
  }, `task ${run.taskId} 终态`);
  assert.equal(task.state.outcome.status, "completed");
  assert.equal(task.state.outcome.result.status, "skipped");
  assert.equal(task.state.outcome.result.noop, true);

  // 锁释放路径不被破坏：空跳终态后锁已释放。
  assert.ok(!(await lockExists(project, schedule.id)), "空跳终态后运行锁应已释放");
});

// ── AC-2：纯 command 退出码 3 → completed + noop 标记 ──────────────────────
test("AC-2 纯 command 退出码 3：run 记 completed + noop，不记 failed", async () => {
  const project = "noop-cmd-only";
  const schedule = await upsertSchedule(project, {
    name: "空跳纯命令",
    command: { run: "exit 3", timeoutSec: 30 },
    cron: "0 9 * * *",
    timezone: "Asia/Shanghai",
    enabled: false,
  });
  const { run, record } = await triggerAndWaitTerminal(project, schedule);
  assert.equal(record.status, "completed", "纯命令空跳应记 completed（成功空终止）");
  assert.equal(record.noop, true);
  assert.equal(record.exitCode, 3);
  const logRaw = await readFile(record.logPath, "utf-8");
  assert.match(logRaw, /空跳/);
  const task = await harness.getTask(Number(run.taskId), context);
  assert.equal(task.state.outcome.status, "completed");
  assert.equal(task.state.outcome.result.noop, true);
  assert.ok(!(await lockExists(project, schedule.id)), "终态后锁应已释放");
});

// ── AC-3 回归：其他非零退出码行为不变 ──────────────────────────────────────
test("AC-3 退出码 7 + onCommandFailure=skip：仍记 failed，失败路径不变", async () => {
  const project = "noop-fail";
  const schedule = await upsertSchedule(project, {
    name: "失败巡检",
    command: { run: "exit 7", timeoutSec: 30 },
    llm: { prompt: "处置失败", session: "persistent", reportTo: "none", onCommandFailure: "skip" },
    cron: "0 9 * * *",
    timezone: "Asia/Shanghai",
    enabled: false,
  });
  const { run, record } = await triggerAndWaitTerminal(project, schedule);
  assert.equal(record.status, "failed");
  assert.equal(record.noop, undefined, "非空跳不应带 noop 标记");
  const task = await harness.getTask(Number(run.taskId), context);
  assert.equal(task.state.outcome.status, "failed");
  assert.match(task.state.outcome.error.message, /exit code 7/);
  assert.ok(!(await lockExists(project, schedule.id)), "失败出口锁应已释放");
});

// ── 回归：skipped-running（抢锁失败）语义不受影响 ─────────────────────────
test("回归：抢锁失败仍记 skipped-running，且不误删他人锁", async () => {
  const project = "noop-lock";
  const schedule = await upsertSchedule(project, {
    name: "锁占用巡检",
    command: { run: "echo hi", timeoutSec: 30 },
    cron: "0 9 * * *",
    timezone: "Asia/Shanghai",
    enabled: false,
  });
  // 模拟上一轮仍在运行：durable 文档里写入存活持有者（本进程 pid）的锁记录。
  // 存活 pid → 抢锁必失败（skip → skipped-running）。
  const foreignToken = `${process.pid} ${Date.now()} other-occurrence`;
  await updateFamilyDoc(ScheduleStores, project, { version: 1, schedules: [], runs: [], locks: {} }, (draft) => {
    draft.locks = { [schedule.id]: { occurrenceId: "other-occurrence", lockToken: foreignToken, startedAt: new Date().toISOString() } };
  });
  const { record } = await triggerAndWaitTerminal(project, schedule);
  assert.equal(record.status, "skipped-running");
  assert.equal(record.noop, undefined);
  // 他人持有的锁不应被误删（按令牌比对）。
  const held = await readScheduleLock({ project, scheduleId: schedule.id });
  assert.ok(held, "抢锁失败不应删除他人锁");
  assert.equal(held.lockToken, foreignToken, "他人锁的记录不应被改写");
  await updateFamilyDoc(ScheduleStores, project, { version: 1, schedules: [], runs: [], locks: {} }, (draft) => {
    delete draft.locks[schedule.id];
  });
});