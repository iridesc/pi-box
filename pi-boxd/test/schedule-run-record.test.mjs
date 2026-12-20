// 票 #46：run 记录终态回写与 appendRun 落盘的竞态。
// 背景：triggerSchedule 先 createTask 再 appendRun；durable 任务可能在 appendRun 落盘前
// 就到达早期终态出口（skipped-running 等），finalizeRun 按 runId 找不到记录即静默返回，
// run 永远停在 submitted。
// 测试一确定性复现「finalizeRun 先于记录落盘」的时序；测试二用真实 harness + 持锁
// 验证 skipped-running 终态能回写、且 triggerSchedule 返回时记录已落盘。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-run-record-"));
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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const { initProvider } = await import("../src/model.mjs");
const { saveAssistantFile } = await import("../src/agents.mjs");
const { finalizeRun, loadScheduleStore, triggerSchedule, upsertSchedule } = await import("../src/schedules.mjs");
const { projectCwd } = await import("../src/paths.mjs");
const { scheduleLogDir } = await import("../src/schedule-log.mjs");

function schedulesPath(project) {
  return join(projectCwd(project), ".pi", "schedules.json");
}

async function writeStore(project, store) {
  await mkdir(join(projectCwd(project), ".pi"), { recursive: true });
  await writeFile(schedulesPath(project), `${JSON.stringify(store, null, 2)}\n`, "utf-8");
}

test.after(async () => {
  await rm(root, { recursive: true, force: true });
});

// ── 复现（确定性）：finalizeRun 在 run 记录落盘之前被调用 ─────────────────
test("finalizeRun 先于记录落盘时，记录出现后终态仍能回写（不再停在 submitted）", async () => {
  const project = "run-record-race";
  await mkdir(join(root, "workspace", project), { recursive: true });
  await writeStore(project, { version: 1, schedules: [], runs: [] });

  // 任务先到终态：此刻 runs 里还没有这条记录（模拟 createTask 早于 appendRun 落盘）。
  const finalize = finalizeRun(project, "run-late", { status: "skipped-running", logPath: "/tmp/x.log" });

  // 稍后 appendRun 才把 submitted 记录落盘。
  await sleep(300);
  await writeStore(project, {
    version: 1,
    schedules: [],
    runs: [{ id: "run-late", scheduleId: "s1", scheduleName: "竞态", status: "submitted", occurrenceId: "s1:t" }],
  });
  await finalize;

  const after = await loadScheduleStore(project);
  const run = after.runs.find((item) => item.id === "run-late");
  assert.ok(run, "记录应仍在");
  assert.equal(run.status, "skipped-running", "终态应在记录出现后回写成功，而不是停在 submitted");
  assert.equal(run.logPath, "/tmp/x.log");
  assert.ok(run.finishedAt, "应记录 finishedAt");
});

// ── 端到端：持锁任务的 skipped-running 终态回写 + 触发返回时记录已落盘 ─────
test("抢锁失败的 run 终态回写为 skipped-running；triggerSchedule 返回时记录已落盘", async () => {
  const project = "run-record-e2e";
  await mkdir(join(root, "workspace", project), { recursive: true });
  await initProvider();

  // 票 #156：createHarness 内部绑定定义存储层；先建 harness 再写种子。
  const { createHarness } = await import("../src/harness.mjs");
  const { createProjectConversation } = await import("../src/project-conversation.mjs");
  const { harness, context, mcpBridge } = await createHarness();
  await saveAssistantFile(project, { tools: ["read"], mcps: [], agents: [], instructions: "助理PROMPT" });
  await createProjectConversation(harness, project, context);
  harness.resume();
  try {
    const schedule = await upsertSchedule(project, {
      name: "锁占用巡检",
      command: { run: "echo hi" },
      cron: "0 9 * * *",
      timezone: "Asia/Shanghai",
      enabled: false, // 不让调度器自动触发，只手动 trigger
    });

    // 模拟上一轮仍在运行：锁文件持有者 pid 存活 → 本次抢锁必失败（skip → skipped-running）。
    const lockPath = join(scheduleLogDir(project, schedule.id), ".lock");
    await mkdir(join(scheduleLogDir(project, schedule.id)), { recursive: true });
    await writeFile(lockPath, `${process.pid} ${Date.now()} other-occurrence\n`, "utf-8");

    const run = await triggerSchedule(harness, context, project, schedule, { manual: true });

    // 顺序保证：triggerSchedule 返回时，run 记录已经落盘（先记账后建任务）。
    const immediate = await loadScheduleStore(project);
    const recorded = immediate.runs.find((item) => item.id === run.id);
    assert.ok(recorded, "triggerSchedule 返回时 run 记录必须已落盘");

    // 等任务到达终态出口并回写。
    let final = recorded;
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline && (!final || final.status === "submitted")) {
      await sleep(150);
      const store = await loadScheduleStore(project);
      final = store.runs.find((item) => item.id === run.id);
    }
    assert.ok(final, "run 记录应存在");
    assert.equal(final.status, "skipped-running", "抢锁失败应回写 skipped-running，而不是停在 submitted");
    assert.ok(final.finishedAt, "应记录 finishedAt");
    assert.ok(final.logPath, "skipped 留痕日志路径应回写");
    // 日志侧留痕正常（与 #38 行为一致）。
    const logRaw = await readFile(final.logPath, "utf-8");
    assert.match(logRaw, /跳过本次运行/);
  } finally {
    await harness.close(context);
    await mcpBridge.close();
  }
});