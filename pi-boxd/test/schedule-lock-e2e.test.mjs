// 集成验证（票 #38，锁介质票 #529 迁 durable 文档）：运行锁覆盖整轮
// （command→llm→finish）+ 持有者令牌；锁的单一事实来源是 ScheduleStores.locks。
// 真实 durable harness + faux 模型驱动 triggerSchedule：
//   AC-1 command+llm 任务在 llm 阶段期间，第二轮 occurrence 记 skipped-running；终态后下一轮能正常执行。
//   AC-2 纯 LLM 任务同样参与锁：运行期间第二轮记 skipped-running。
//   AC-4 锁在所有终态出口释放：finish 完成、命令失败且 onCommandFailure=skip、无 LLM 段、任务 abort。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-lock-e2e-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
process.env.PI_BOX_USER_SKILLS_DIR = join(root, "skills-user");
process.env.PI_BOX_BUILTIN_SKILLS_DIR = join(root, "skills-builtin");
process.env.PI_BOX_MCP_CONFIG = join(root, "mcp.json");
// 放慢流式输出，让 LLM 段持续到我们能触发第二轮 occurrence 并观察到 skipped-running。
process.env.PI_BOX_FAUX_TOKENS_PER_SEC = "25";
await mkdir(join(root, "workspace"), { recursive: true });
await mkdir(join(root, "meta"), { recursive: true });
await writeFile(join(root, "mcp.json"), JSON.stringify({ mcpServers: {} }));

const { initProvider, getFaux } = await import("../src/model.mjs");
const { saveAssistantFile } = await import("../src/agents.mjs");
const { createHarness } = await import("../src/harness.mjs");
const { createProjectConversation, ensureProjectConversation } = await import("../src/project-conversation.mjs");

const { loadScheduleStore, triggerSchedule, upsertSchedule } = await import("../src/schedules.mjs");
const { scheduleLogDir } = await import("../src/schedule-log.mjs");
const { readScheduleLock } = await import("../src/schedule-lock.mjs");
const { fauxAssistantMessage } = await import("@earendil-works/pi-ai/providers/faux");

await initProvider();

const faux = getFaux();
// 定时任务 LLM 段统一回一个较长的答案（慢流式），保证 llm 阶段有可观察的存活窗口。
faux.appendResponses(
  Array(40).fill(() => fauxAssistantMessage(`巡检完成：一切正常。${"数据".repeat(60)}`)),
);

let harnessCtx = null;
async function ensureHarness() {
  if (!harnessCtx) {
    const { harness, context, mcpBridge } = await createHarness();
    for (const project of projects) await createProjectConversation(harness, project, context);
    harness.resume();
    harnessCtx = { harness, context, mcpBridge };
  }
  return harnessCtx;
}

// 三个场景各用独立项目，避免运行记录/日志目录互相干扰。
const projects = ["lock-cmd-llm", "lock-llm-only", "lock-exits"];
for (const project of projects) {
  await mkdir(join(root, "workspace", project), { recursive: true });
}

// 票 #156：createHarness 内部绑定定义存储层；先建 harness（含项目主会话对账）再写种子。
await ensureHarness();
for (const project of projects) {
  await saveAssistantFile(project, { tools: ["read"], mcps: [], agents: [], instructions: "助理PROMPT" });
}

test.after(async () => {
  if (harnessCtx) {
    await harnessCtx.harness.close(harnessCtx.context);
    await harnessCtx.mcpBridge.close();
  }
  await rm(root, { recursive: true, force: true });
});

async function waitFor(predicate, label, { timeout = 90_000, interval = 150 } = {}) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
  throw new Error(`等待超时：${label}`);
}

// 锁的观测面：durable 文档 ScheduleStores.locks 字段（票 #529）。
async function lockExists(project, scheduleId) {
  return (await readScheduleLock({ project, scheduleId })) !== null;
}

/** 该任务日志目录里所有 .log 的合并文本（latest.log 是软链，内容重复无妨）。 */
async function scheduleLogsText(project, scheduleId) {
  const dir = scheduleLogDir(project, scheduleId);
  const names = await readdir(dir).catch(() => []);
  const texts = await Promise.all(
    names.filter((name) => name.endsWith(".log")).map((name) => readFile(join(dir, name), "utf8").catch(() => "")),
  );
  return texts.join("\n");
}

async function findRun(project, occurrenceId) {
  const store = await loadScheduleStore(project);
  return store.runs.find((run) => run.occurrenceId === occurrenceId);
}

async function waitForRunStatus(project, occurrenceId, statuses, label) {
  const wanted = new Set(Array.isArray(statuses) ? statuses : [statuses]);
  await waitFor(async () => wanted.has((await findRun(project, occurrenceId))?.status), label);
}

const RULE = { type: "interval", every: 5, unit: "minute" };
let occurrenceSeq = 0;
async function trigger(project, schedule, tag = `occ${(occurrenceSeq += 1)}`) {
  const scheduledAt = new Date(Date.now() + occurrenceSeq).toISOString();
  return triggerSchedule(harnessCtx.harness, harnessCtx.context, project, schedule, {
    scheduledAt,
    occurrenceId: `${schedule.id}:${tag}`,
  });
}

test("AC-1：command+llm 任务在 llm 阶段持有运行锁，第二轮记 skipped-running，终态后恢复执行", async () => {
  const { harness, context } = await ensureHarness();
  const project = "lock-cmd-llm";
  const schedule = await upsertSchedule(project, {
    name: "锁覆盖-命令加LLM",
    rule: RULE,
    timezone: "Asia/Shanghai",
    command: { run: "echo LOCK-PROBE-1", concurrency: "skip" },
    llm: { prompt: "总结命令输出：{{stdout}}", session: "ephemeral" },
  });

  const run1 = await trigger(project, schedule, "occ1");
  assert.equal(run1.status, "submitted");
  // 等命令段结束、进入 LLM 段（日志里出现 --- llm ---）；此刻锁必须仍在持有中。
  await waitFor(async () => (await scheduleLogsText(project, schedule.id)).includes("--- llm ---"), "occ1 进入 llm 段");
  assert.ok(await lockExists(project, schedule.id), "llm 阶段运行锁应仍被持有（旧行为：命令段结束即释放）");

  // llm 阶段期间触发第二轮：抢不到锁 → skipped-running + 留痕，不执行命令。
  const run2 = await trigger(project, schedule, "occ2");
  await waitForRunStatus(project, run2.occurrenceId, "skipped-running", "occ2 记为 skipped-running");
  const logs2 = await scheduleLogsText(project, schedule.id);
  assert.match(logs2, /跳过本次运行：上一轮仍在运行（并发策略 skip）/, "skipped 要写日志留痕");
  const run2Record = await findRun(project, run2.occurrenceId);
  assert.ok(run2Record.logPath, "skipped-running 应带日志路径");

  // 第一轮走到终态后：锁释放，下一轮 occurrence 能正常抢锁并执行。
  await waitForRunStatus(project, run1.occurrenceId, "completed", "occ1 完成");
  assert.equal(await lockExists(project, schedule.id), false, "终态后不应残留运行锁");

  const run3 = await trigger(project, schedule, "occ3");
  await waitForRunStatus(project, run3.occurrenceId, "completed", "occ3 完成");
  const run3Record = await findRun(project, run3.occurrenceId);
  assert.equal(run3Record.status, "completed");
  const run3Logs = await readFile(run3Record.logPath, "utf8");
  assert.match(run3Logs, /LOCK-PROBE-1/, "恢复后的下一轮应真正执行了命令");
  assert.equal(await lockExists(project, schedule.id), false, "occ3 终态后也不应残留锁");
  void harness; void context;
});

test("AC-2：纯 LLM 任务同样参与运行锁，运行期间第二轮记 skipped-running", async () => {
  const project = "lock-llm-only";
  const schedule = await upsertSchedule(project, {
    name: "锁覆盖-纯LLM",
    rule: RULE,
    timezone: "Asia/Shanghai",
    llm: { prompt: "独立巡检项目状态。", session: "ephemeral" },
  });

  const run1 = await trigger(project, schedule, "occ1");
  // 纯 LLM 任务在 llm 段入口抢锁：锁文件出现即代表已进入受保护运行。
  await waitFor(() => lockExists(project, schedule.id), "纯 LLM occ1 持有运行锁");

  const run2 = await trigger(project, schedule, "occ2");
  await waitForRunStatus(project, run2.occurrenceId, "skipped-running", "纯 LLM occ2 记为 skipped-running");
  const logs = await scheduleLogsText(project, schedule.id);
  assert.match(logs, /跳过本次运行/, "纯 LLM 的 skipped 也要留痕");

  await waitForRunStatus(project, run1.occurrenceId, "completed", "纯 LLM occ1 完成");
  assert.equal(await lockExists(project, schedule.id), false, "纯 LLM 终态后锁应释放");

  const run3 = await trigger(project, schedule, "occ3");
  await waitForRunStatus(project, run3.occurrenceId, "completed", "纯 LLM occ3 完成");
});

test("AC-4：各终态出口都释放运行锁（命令失败跳过LLM / 无LLM段 / abort）", async () => {
  const { harness, context } = await ensureHarness();

  // 出口 1：命令失败且 onCommandFailure=skip → command 段提前终止，锁必须释放。
  {
    const project = "lock-exits";
    const schedule = await upsertSchedule(project, {
      name: "出口-命令失败跳过LLM",
      rule: RULE,
      timezone: "Asia/Shanghai",
      // 退出码 3 自票 #48 起是空跳信号（记 skipped）；失败出口用其他非零码。
      command: { run: "echo FAILING-CMD; exit 7", concurrency: "skip" },
      llm: { prompt: "总结：{{stdout}}", session: "ephemeral", onCommandFailure: "skip" },
    });
    const run1 = await trigger(project, schedule, "fail1");
    await waitForRunStatus(project, run1.occurrenceId, "failed", "命令失败的任务记为 failed");
    assert.equal(await lockExists(project, schedule.id), false, "提前终止出口应释放锁");
    // 锁已释放：下一轮能正常进入执行（而不是被 skipped-running 挡住）。
    const run2 = await trigger(project, schedule, "fail2");
    await waitForRunStatus(project, run2.occurrenceId, ["failed", "skipped-running"], "第二轮到达终态");
    const run2Record = await findRun(project, run2.occurrenceId);
    assert.equal(run2Record.status, "failed", "第二轮应真正执行了命令（再次失败），而非 skipped-running");
  }

  // 出口 2：无 LLM 段的纯命令任务 → command 段终态即释放。
  {
    const project = "lock-exits";
    const schedule = await upsertSchedule(project, {
      name: "出口-纯命令",
      rule: RULE,
      timezone: "Asia/Shanghai",
      command: { run: "echo NO-LLM-ONLY", concurrency: "skip" },
    });
    const run1 = await trigger(project, schedule, "cmd1");
    await waitForRunStatus(project, run1.occurrenceId, "completed", "纯命令任务完成");
    assert.equal(await lockExists(project, schedule.id), false, "无 LLM 段出口应释放锁");
    const run2 = await trigger(project, schedule, "cmd2");
    await waitForRunStatus(project, run2.occurrenceId, "completed", "纯命令第二轮完成");
    assert.equal((await findRun(project, run2.occurrenceId)).status, "completed");
  }

  // 出口 3：任务 abort（harness.abortTask）→ abort 路径释放锁。
  {
    const project = "lock-exits";
    const schedule = await upsertSchedule(project, {
      name: "出口-abort",
      rule: RULE,
      timezone: "Asia/Shanghai",
      command: { run: "sleep 8", concurrency: "skip" },
    });
    const run1 = await trigger(project, schedule, "abort1");
    await waitFor(() => lockExists(project, schedule.id), "abort 场景 occ1 持锁");
    await harness.abortTask(Number(run1.taskId), context);
    await waitFor(async () => (await findRun(project, run1.occurrenceId))?.status === "aborted", "abort 后运行记录记为 aborted");
    await waitFor(() => lockExists(project, schedule.id).then((exists) => !exists), "abort 出口应释放锁");
    // 锁释放后，下一轮不再被挡。
    const run2 = await trigger(project, schedule, "abort2");
    await waitForRunStatus(project, run2.occurrenceId, ["completed", "aborted"], "abort 后下一轮可执行");
    assert.notEqual((await findRun(project, run2.occurrenceId)).status, "skipped-running");
  }
});