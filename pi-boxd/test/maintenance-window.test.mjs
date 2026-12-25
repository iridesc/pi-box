// 票 #528 返工（verifier F-1/F-5）：维护窗口时序回归——真实 Harness 重启路径。
//
// 为什么单独一个测试文件：单测大多用 MemoryStorage 绑独立 Session，覆盖不到
// 「Harness 已关闭、新 Harness 未建」的维护窗口时序。F-1 的漏网原因正是：
// cleanDatabase 在窗口内调 recordMaintenanceRun（durable 文档写）→
// Session.assertUsable() 抛 "Session is closed" → restartRuntime 断链、
// POST /api/maintenance/database 由 200+skipped 变 500、lastRuns.database 丢失。
//
// 本文件用真实 Harness（bootRuntime 装配）跑 restartRuntime，覆盖窗口内
// cleanDatabase 的两个早退分支：
// - 跳过分支（retentionDays <= 0）：窗口不得抛出，lastRuns.database 由
//   restartRuntime 重建后回写；
// - SQL 失败分支：同样不得抛出、如实回写 error 结果。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-maintenance-window-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
process.env.PI_BOX_USER_SKILLS_DIR = join(root, "skills-user");
process.env.PI_BOX_BUILTIN_SKILLS_DIR = join(root, "skills-builtin");
process.env.PI_BOX_MCP_CONFIG = join(root, "mcp.json");
await mkdir(join(root, "workspace"), { recursive: true });
await mkdir(join(root, "meta"), { recursive: true });
await mkdir(join(root, "data"), { recursive: true });
await writeFile(join(root, "mcp.json"), JSON.stringify({ mcpServers: {} }));

const DATA_DIR = join(root, "data");

// 隔离断言——临时根与数据目录都在系统临时目录内，绝不触碰生产数据目录。
assert.ok(root.startsWith(tmpdir()), "临时根目录应在系统 tmpdir 下");
assert.ok(!DATA_DIR.includes("/home/agent/.pi-boxd"), "绝不能指向生产数据目录");

const { initProvider } = await import("../src/model.mjs");
const { bootRuntime, getRuntime, restartRuntime } = await import("../src/runtime.mjs");
const { loadMaintenanceConfig } = await import("../src/maintenance.mjs");

await initProvider();

const rt = await bootRuntime();

test.after(async () => {
  try {
    await getRuntime().harness.close(getRuntime().context);
    await getRuntime().mcpBridge.close();
  } catch { /* 清理失败不影响测试结论 */ }
  await rm(root, { recursive: true, force: true });
});

test("F-1 回归：retentionDays=0 的跳过分支在维护窗口内不得抛出，lastRuns.database 重建后回写", async () => {
  // 窗口内 Session 已关闭——旧实现在此分支调 recordMaintenanceRun 会抛
  // "Session is closed"，restartRuntime 断链且 lastRuns 丢失。
  const outcome = await restartRuntime({ reason: "manual", retentionDays: 0 });

  assert.ok(outcome.result !== null, "窗口应返回清理结果（跳过也算结果）");
  assert.ok(outcome.result.skipped, "retentionDays=0 应走跳过分支");
  assert.equal(outcome.result.error, null, "跳过分支不应有 error");

  // lastRuns.database 由 restartRuntime 在重建 Harness 之后回写。
  const config = await loadMaintenanceConfig();
  assert.equal(config.lastRuns.database?.at, outcome.result.at, "lastRuns.database 应在窗口重建后回写");

  // 重建后的运行时可用：loadMaintenanceConfig 已证明新 Harness 的文档读路径正常。
  assert.ok(await loadMaintenanceConfig(), "重建后的运行时应可继续读配置");
});

test("F-1 回归：SQL 失败分支在维护窗口内不得抛出，error 结果如实回写", async () => {
  // 制造 SQL 失败：把 session.sqlite 挪走 → cleanDatabase 打开的是一个没有
  // tasks 表的新库 → 查询抛错 → 走 catch 分支（旧实现在此调
  // recordMaintenanceRun 同样会抛 "Session is closed"）。
  const dbPath = join(DATA_DIR, "session.sqlite");
  await rename(dbPath, `${dbPath}.moved`);
  await rm(`${dbPath}-wal`, { force: true });
  await rm(`${dbPath}-shm`, { force: true });

  const outcome = await restartRuntime({ reason: "manual", retentionDays: 90 });

  assert.ok(outcome.result !== null, "SQL 失败也应返回结果而不是抛出");
  assert.ok(outcome.result.error, "应如实记录 error");
  assert.equal(outcome.result.skipped, null);

  const config = await loadMaintenanceConfig();
  assert.equal(config.lastRuns.database?.at, outcome.result.at, "失败结果也应回写 lastRuns.database");

  // 重建后的运行时可用（空库上 Storage 自行建表，文档读路径正常）。
  assert.ok(await loadMaintenanceConfig(), "SQL 失败后重建的运行时应可继续读配置");
});