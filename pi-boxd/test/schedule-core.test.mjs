// 定时任务核心模块单测：exec / schedule-log / schedules 校验（不依赖 durable harness）
// 运行：cd pi-boxd && npm test   或   node --test test/schedule-core.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-sched-"));
process.env.PI_BOX_WORKSPACE = root;
process.env.PI_BOX_PROJECTS_DIR = root;

const { runCommand } = await import("../src/exec.mjs");
const { openRunLog, logLine, markOccurrence, pruneScheduleLogs, readLogTail, scheduleLogDir } =
  await import("../src/schedule-log.mjs");
const {
  acquireScheduleLockInDraft,
  isScheduleLockStale,
  releaseScheduleLockForOccurrenceInDraft,
  releaseScheduleLockInDraft,
  scheduleStoreSeed,
} = await import("../src/schedule-lock.mjs");
const { validateScheduleInput, normalizeExecution, scheduleKind, latestDueRun } = await import("../src/schedules.mjs");

test.after(async () => {
  await rm(root, { recursive: true, force: true });
});

// ── 校验层 ─────────────────────────────────────────────────────────────

test("纯命令任务通过校验", () => {
  const out = validateScheduleInput({
    name: "backlog-monitor",
    command: { run: "echo hi", timeoutSec: 60 },
    rule: { type: "interval", every: 15, unit: "minute" },
  });
  assert.equal(out.command.run, "echo hi");
  assert.equal(out.llm, null);
  assert.equal(scheduleKind(out), "command");
  assert.equal(out.log.retentionDays, 7);
});

test("纯 LLM 任务通过校验（兼容旧 prompt 字段）", () => {
  const out = validateScheduleInput({
    name: "daily-report",
    prompt: "生成日报",
    rule: { type: "daily", time: "16:00" },
  });
  assert.equal(out.llm.prompt, "生成日报");
  assert.equal(out.llm.agent, "assistant");
  assert.equal(out.llm.session, "ephemeral");
  assert.equal(scheduleKind(out), "llm");
});

test("命令 + LLM 任务通过校验", () => {
  const out = validateScheduleInput({
    name: "cmd+llm",
    command: { run: "echo data" },
    llm: { prompt: "分析 {{stdout}}", agent: "assistant", reportTo: "none" },
    cron: "*/15 * * * *",
  });
  assert.equal(scheduleKind(out), "command+llm");
  assert.equal(out.llm.onCommandFailure, "run");
});

test("命令与提示词都没有时报错", () => {
  assert.throws(
    () => validateScheduleInput({ name: "x", rule: { type: "interval", every: 5, unit: "minute" } }),
    /at least one/,
  );
});

test("指定 agent 时禁止 persistent 会话", () => {
  assert.throws(
    () => validateScheduleInput({ name: "x", llm: { prompt: "p", agent: "agent:foo", session: "persistent" }, cron: "*/15 * * * *" }),
    /ephemeral/,
  );
});

test("旧 sessionMode=assistant 映射为 persistent", () => {
  const out = normalizeExecution({ prompt: "p", sessionMode: "assistant" });
  assert.equal(out.llm.session, "persistent");
});

test("日志保留天数可按任务配置并夹紧到合法范围", () => {
  assert.equal(normalizeExecution({ command: { run: "true" }, log: { retentionDays: 3 } }).log.retentionDays, 3);
  assert.equal(normalizeExecution({ command: { run: "true" }, log: { retentionDays: 9999 } }).log.retentionDays, 365);
  assert.equal(normalizeExecution({ command: { run: "true" }, log: { retentionDays: -1 } }).log.retentionDays, 0);
});

// ── 命令执行 ───────────────────────────────────────────────────────────

test("命令正常退出并收集输出", async () => {
  const chunks = [];
  const result = await runCommand({ command: "echo out; echo err 1>&2; exit 3", cwd: root, write: (c) => chunks.push(c) });
  const text = Buffer.concat(chunks).toString();
  assert.equal(result.exitCode, 3);
  assert.match(text, /out/);
  assert.match(text, /err/);
  assert.equal(result.truncated, false);
  assert.match(result.tail, /out/);
});

// tail 是 {{stdout}} 的数据通道：只能含 stdout，stderr 的日志行不能混进去。
test("tail 只保留 stdout（stderr 只进日志）", async () => {
  const chunks = [];
  const result = await runCommand({
    command: "echo DATA-A; echo 'log-noise' >&2; echo DATA-B",
    cwd: root,
    write: (c) => chunks.push(c),
  });
  assert.equal(result.tail, "DATA-A\nDATA-B\n");
  assert.doesNotMatch(result.tail, /log-noise/);
  assert.match(Buffer.concat(chunks).toString(), /log-noise/);
});

test("超时杀进程并标记 timedOut", async () => {
  const result = await runCommand({ command: "sleep 30", cwd: root, timeoutSec: 1 });
  assert.equal(result.timedOut, true);
  assert.ok(result.durationMs < 5000, `duration=${result.durationMs}`);
});

test("AbortSignal 中断命令", async () => {
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 300);
  const result = await runCommand({ command: "sleep 30", cwd: root, signal: controller.signal });
  assert.equal(result.aborted, true);
  assert.ok(result.durationMs < 5000);
});

test("输出超过上限时截断", async () => {
  const result = await runCommand({
    command: "head -c 200000 /dev/zero | tr '\\0' 'a'",
    cwd: root,
    maxBytes: 1000,
    write: () => {},
  });
  assert.equal(result.truncated, true);
  assert.ok(result.bytes <= 1000, `bytes=${result.bytes}`);
});

// 票 #347：固定 300ms 等待 + 单次检查对调度延迟零容忍，容器拥挤时会把
// 「kill 已发出但进程尚未退出」误判为残留。改为轮询退出 + 上限：上限 9s
// 覆盖 exec.mjs 的完整终止路径（SIGTERM → 5s 宽限 → SIGKILL，约 spawn+6s），
// 超过上限仍存活才是真残留。容器里 PID 1 不一定回收孤儿，Z 状态算已死（票 #102）。
test("杀进程组：孙子进程不残留", async () => {
  // /proc 状态字符；读不到＝进程已不存在。
  const procState = (pid) => {
    try {
      return readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]?.split(" ")[0] ?? null;
    } catch {
      return null;
    }
  };
  const marker = join(root, "grandchild.pid");
  const result = await runCommand({
    command: `bash -c 'sleep 30 & echo $! > ${marker}; wait'`,
    cwd: root,
    timeoutSec: 1,
  });
  assert.equal(result.timedOut, true, "前提：命令应被 1s 超时终止");
  // marker 写入与超时 kill 存在竞争（kill 落在 echo 之前则文件缺席）：短轮询容忍。
  let pid = 0;
  for (let i = 0; i < 10 && !(pid > 0); i++) {
    try {
      pid = Number((await readFile(marker, "utf8")).trim());
    } catch {
      pid = 0;
    }
    if (!(pid > 0)) await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(pid > 0, "应记录到孙子进程 pid");
  const deadline = Date.now() + 9000;
  let state = procState(pid);
  while (state !== null && state !== "Z" && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 100));
    state = procState(pid);
  }
  assert.ok(state === null || state === "Z", `孙子进程 ${pid} 仍存活（最终状态 ${state ?? "不存在"}）`);
});

// ── 日志 / 运行锁（durable 文档字段，票 #529）/ 幂等 ──────────────────────────────

test("日志写入 + latest 软链 + 尾部读取", async () => {
  const log = await openRunLog({ project: "demo", scheduleId: "sched-1", stamp: "20260101-000000" });
  log.write(logLine("hello"));
  log.write("line2\n");
  await log.close();
  const tail = await readLogTail(log.path, 10);
  assert.ok(tail.lines.join("\n").includes("line2"));
  const files = await readdir(scheduleLogDir("demo", "sched-1"));
  assert.ok(files.includes("latest.log"));
});

// 运行锁的单一事实来源是 ScheduleStores 文档的 locks 字段：
// 抢锁/放锁是 draft 上的纯函数，调用方（durable task / updateFamilyDoc）
// 在同一个 commit 里应用——以下直接对 draft 断言检查-写入的原子语义。

test("运行锁：同一任务持有期间第二次抢不到（skip），释放后可再抢", () => {
  const draft = scheduleStoreSeed();
  const first = acquireScheduleLockInDraft(draft, { scheduleId: "sched-lock", occurrenceId: "occ-1" });
  assert.equal(first.acquired, true);
  const second = acquireScheduleLockInDraft(draft, { scheduleId: "sched-lock", occurrenceId: "occ-2" });
  assert.deepEqual(second, { acquired: false, token: null, blocked: true }, "skip 抢不到应记 skipped-running");
  assert.equal(releaseScheduleLockInDraft(draft, { scheduleId: "sched-lock", token: first.token }), true);
  const third = acquireScheduleLockInDraft(draft, { scheduleId: "sched-lock", occurrenceId: "occ-3" });
  assert.equal(third.acquired, true, "释放后应能再次获取");
});

test("锁令牌形状：pid + 时间戳 + occurrenceId；放锁按令牌比对不误删他人锁", () => {
  const draft = scheduleStoreSeed();
  const first = acquireScheduleLockInDraft(draft, { scheduleId: "sched-token", occurrenceId: "sched-token:occ-A" });
  const [pid, stamp, occurrenceId] = first.token.split(" ");
  assert.equal(Number(pid), process.pid);
  assert.ok(Number(stamp) > 0, "应含时间戳");
  assert.equal(occurrenceId, "sched-token:occ-A");
  // queue 抢不到：照常执行（token=null，blocked=false），放锁是空操作。
  const queued = acquireScheduleLockInDraft(draft, { scheduleId: "sched-token", occurrenceId: "sched-token:occ-B", concurrency: "queue" });
  assert.deepEqual(queued, { acquired: false, token: null, blocked: false }, "queue 抢不到锁也照常执行");
  assert.equal(releaseScheduleLockInDraft(draft, { scheduleId: "sched-token", token: null }), false);
  assert.ok(draft.locks["sched-token"], "queue 无锁句柄的放锁不应删锁");
  // 令牌不匹配（别人的 occurrence）：不误删。
  assert.equal(releaseScheduleLockInDraft(draft, { scheduleId: "sched-token", token: `${process.pid} 1 sched-token:occ-elsewhere` }), false);
  assert.ok(draft.locks["sched-token"], "令牌不匹配的放锁不应删锁");
  // 自己的令牌才能删；重复放锁幂等。
  assert.equal(releaseScheduleLockInDraft(draft, { scheduleId: "sched-token", token: first.token }), true);
  assert.equal(draft.locks["sched-token"], undefined);
  assert.equal(releaseScheduleLockInDraft(draft, { scheduleId: "sched-token", token: first.token }), false, "重复放锁幂等");
});

test("陈旧锁：持有者 pid 已死可抢占，仍存活则不抢（AC-5 重启不自锁死）", () => {
  const draft = scheduleStoreSeed();
  // 伪造一个不可能存活的 pid（999999 超出 pid 上限）——模拟进程崩溃重启后遗留的锁。
  draft.locks["sched-stale"] = { occurrenceId: "sched-stale:old", lockToken: "999999 1700000000000 sched-stale:old", startedAt: "2026-01-01T00:00:00.000Z" };
  assert.equal(isScheduleLockStale(draft.locks["sched-stale"]), true);
  const lock = acquireScheduleLockInDraft(draft, { scheduleId: "sched-stale", occurrenceId: "sched-stale:new" });
  assert.equal(lock.acquired, true, "陈旧锁应被抢占");
  assert.equal(draft.locks["sched-stale"].occurrenceId, "sched-stale:new");
  // 持有者还活着（本进程）：不陈旧、不被抢占。
  assert.equal(isScheduleLockStale(draft.locks["sched-stale"]), false);
  const second = acquireScheduleLockInDraft(draft, { scheduleId: "sched-stale", occurrenceId: "sched-stale:next" });
  assert.equal(second.acquired, false, "存活持有者的锁不应被抢占");
});

test("按 occurrence 放锁：只删同轮次的锁（阶段重入收漏）", () => {
  const draft = scheduleStoreSeed();
  acquireScheduleLockInDraft(draft, { scheduleId: "sched-occ", occurrenceId: "occ-1" });
  assert.equal(releaseScheduleLockForOccurrenceInDraft(draft, { scheduleId: "sched-occ", occurrenceId: "occ-2" }), false, "其他轮次的锁不动");
  assert.ok(draft.locks["sched-occ"]);
  assert.equal(releaseScheduleLockForOccurrenceInDraft(draft, { scheduleId: "sched-occ", occurrenceId: "occ-1" }), true);
  assert.equal(draft.locks["sched-occ"], undefined);
  assert.equal(releaseScheduleLockForOccurrenceInDraft(draft, { scheduleId: "sched-occ", occurrenceId: "occ-1" }), false, "无锁可清是幂等空操作");
});

test("幂等标记：同一 occurrence 只放行一次", async () => {
  const a = await markOccurrence({ project: "demo", scheduleId: "sched-mark", occurrenceId: "occ-1" });
  const b = await markOccurrence({ project: "demo", scheduleId: "sched-mark", occurrenceId: "occ-1" });
  assert.equal(a, true);
  assert.equal(b, false);
});

test("按天数清理过期日志", async () => {
  const dir = scheduleLogDir("demo", "sched-prune");
  await mkdir(dir, { recursive: true });
  const old = join(dir, "20200101-000000.log");
  await writeFile(old, "old\n");
  const past = new Date(Date.now() - 10 * 86_400_000);
  await utimes(old, past, past);
  const result = await pruneScheduleLogs({ project: "demo", scheduleId: "sched-prune", retentionDays: 7 });
  assert.equal(result.removed, 1);
  const exists = await stat(old).then(() => true).catch(() => false);
  assert.equal(exists, false);
});

// croner 9.x 的 previousRun() 恒返回 null，latestDueRun 用 nextRun 推进兜底；
// 回归：纯 cron 任务（没有 legacy rule）必须能算出 due。
test("cron 任务的 due 计算（previousRun 不可用时的兜底）", () => {
  const cursor = new Date("2026-11-05T11:57:07.733Z"); // 周四 19:57 CST
  const anomaly = { cron: "0 10-19 * * 1-5", timezone: "Asia/Shanghai" };
  // 周五 10:05 CST：应补 10:00
  assert.equal(latestDueRun(anomaly, cursor, new Date("2026-11-06T02:05:00Z")), "2026-11-06T02:00:00.000Z");
  // 周五 09:55 CST：还没到点
  assert.equal(latestDueRun(anomaly, cursor, new Date("2026-11-06T01:55:00Z")), null);
  // 周六 10:05 CST：周六不匹配，最近一次是周五 19:00 CST（policy=latest 只补这一次）
  assert.equal(latestDueRun(anomaly, cursor, new Date("2026-11-07T02:05:00Z")), "2026-11-06T11:00:00.000Z");
  // daily 任务
  const daily = { cron: "0 16 * * *", timezone: "Asia/Shanghai" };
  assert.equal(latestDueRun(daily, cursor, new Date("2026-11-06T02:05:00Z")), null);
  assert.equal(latestDueRun(daily, cursor, new Date("2026-11-06T08:05:00Z")), "2026-11-06T08:00:00.000Z");
  // 漏跑多次只补最近一次（policy=latest）
  const q = { cron: "*/15 * * * *", timezone: "Asia/Shanghai" };
  assert.equal(latestDueRun(q, cursor, new Date("2026-11-06T02:20:00Z")), "2026-11-06T02:15:00.000Z");
});
