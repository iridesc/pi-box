// 票 #211「模型运行」视图的数据装配单测（AC-1/AC-2/AC-3）。
// buildModelRuns 是纯函数：会话摘要 + 闸门排队快照 + 定时任务运行记录 → 按模型分组视图。
import test from "node:test";
import assert from "node:assert/strict";
import {
  buildModelRuns,
  emptyModelRuns,
  scheduleRunActive,
  MODEL_RUN_TYPES,
} from "../src/model-runs.mjs";

const conv = (overrides) => ({
  id: "1", project: "demo", title: "会话", status: "running", source: null,
  scheduleId: null, scheduleRunId: null, model: "local-qwen/qwen3", hasRun: true, compactions: [],
  ...overrides,
});

test("AC-1：按模型分组，会话运行带类型 / 项目与会话 / 状态", () => {
  const out = buildModelRuns([
    conv({ id: "1", model: "local-qwen/qwen3", status: "running", title: "主会话" }),
    conv({ id: "2", model: "local-qwen/qwen3", status: "waiting-tool" }),
    conv({ id: "3", model: "deepseek/deepseek-chat", status: "running" }),
  ]);
  assert.deepEqual(out.groups.map((g) => g.key), ["deepseek/deepseek-chat", "local-qwen/qwen3"], "按模型 key 排序分组");
  const qwen = out.groups[1];
  assert.equal(qwen.provider, "local-qwen");
  assert.equal(qwen.modelId, "qwen3");
  assert.equal(qwen.runs.length, 2);
  const run = qwen.runs[0];
  assert.equal(run.type, MODEL_RUN_TYPES.SESSION);
  assert.equal(run.conversationId, "1");
  assert.equal(run.project, "demo");
  assert.equal(run.title, "主会话");
  assert.equal(run.status, "running");
  assert.equal(out.totals.runs, 3);
  assert.equal(out.totals.queued, 0);
});

test("AC-2：压缩取 durable 压缩状态（live.compactions），即使会话没有活跃 run", () => {
  const out = buildModelRuns([
    conv({
      id: "5", hasRun: false, status: "idle", model: "local-qwen/qwen3",
      compactions: [{ taskId: 42, trigger: "manual", blocking: false, attempt: 2 }],
    }),
  ]);
  assert.equal(out.groups.length, 1);
  const run = out.groups[0].runs[0];
  assert.equal(run.type, MODEL_RUN_TYPES.COMPACTION);
  assert.equal(run.status, "compacting");
  assert.equal(run.taskId, 42);
  assert.equal(run.trigger, "manual");
  assert.equal(run.blocking, false);
  assert.equal(run.attempt, 2);
  assert.equal(run.conversationId, "5");
});

test("AC-2：压缩与会话运行可同时出现（同一会话运行内压缩）", () => {
  const out = buildModelRuns([
    conv({
      id: "5", status: "running", model: "local-qwen/qwen3",
      compactions: [{ taskId: 42, trigger: "threshold", blocking: true, attempt: 1 }],
    }),
  ]);
  const types = out.groups[0].runs.map((r) => r.type);
  assert.deepEqual(types.sort(), [MODEL_RUN_TYPES.COMPACTION, MODEL_RUN_TYPES.SESSION]);
});

test("AC-2：定时任务 LLM 段（source=schedule）独立类型，并联上运行记录（occurrenceId 优先）", () => {
  const scheduleRuns = [
    { id: "run-1", scheduleId: "sch-1", scheduleName: "每日巡检", status: "submitted", kind: "llm", triggeredAt: "2026-12-19T01:00:00Z", occurrenceId: "sch-1:2026-12-19T01:00:00Z" },
    { id: "run-0", scheduleId: "sch-1", scheduleName: "每日巡检", status: "completed", kind: "llm", triggeredAt: "2026-12-18T01:00:00Z", occurrenceId: "sch-1:2026-12-18T01:00:00Z" },
  ];
  const out = buildModelRuns([
    conv({
      id: "9", source: "schedule", title: "每日巡检", status: "running",
      model: "local-qwen/qwen3", scheduleId: "sch-1", scheduleRunId: "sch-1:2026-12-19T01:00:00Z",
    }),
  ], { scheduleRuns });
  const run = out.groups[0].runs[0];
  assert.equal(run.type, MODEL_RUN_TYPES.SCHEDULE_LLM);
  assert.equal(run.scheduleName, "每日巡检", "运行记录补出任务名");
  assert.equal(run.runId, "run-1", "联到活跃那条运行记录（不是已完成的旧记录）");
  assert.equal(run.triggeredAt, "2026-12-19T01:00:00Z");
  assert.equal(run.scheduleId, "sch-1");
});

test("AC-2：运行记录按 scheduleId 兜底（会话没有 occurrenceId 时取最近活跃记录）", () => {
  const scheduleRuns = [
    { id: "run-1", scheduleId: "sch-1", scheduleName: "夜间构建", status: "submitted", triggeredAt: "2026-12-19T02:00:00Z" },
  ];
  const out = buildModelRuns([
    conv({ id: "9", source: "schedule", scheduleId: "sch-1", scheduleRunId: null }),
  ], { scheduleRuns });
  const run = out.groups[0].runs[0];
  assert.equal(run.scheduleName, "夜间构建");
  assert.equal(run.runId, "run-1");
});

test("AC-3：排队等待单列一类，带位置与入队时刻；能联到会话则补项目与标题", () => {
  const out = buildModelRuns([
    conv({ id: "1", model: "local-qwen/qwen3", status: "running" }),
    conv({ id: "7", title: "排队的会话", status: "queued", model: "local-qwen/qwen3", hasRun: true }),
  ], {
    queued: [
      { key: "local-qwen/qwen3", limit: 1, owner: "8", position: 2, enqueuedAt: 1_000 },
      { key: "local-qwen/qwen3", limit: 1, owner: "7", position: 1, enqueuedAt: 500 },
    ],
    // 票 #219 AC-2：上限只能从配置的 modelLimits 取，不得从排队条目推导。
    limits: { "local-qwen/qwen3": { maxConcurrency: 1 } },
  });
  const group = out.groups[0];
  assert.equal(group.limit, 1, "上限从配置的 modelLimits 取（票 #219）");
  assert.equal(group.queued.length, 2);
  assert.equal(group.queued[0].position, 1, "按位置排序");
  assert.equal(group.queued[0].conversationId, "7");
  assert.equal(group.queued[0].title, "排队的会话", "排队者能联到会话时补标题");
  assert.equal(group.queued[0].enqueuedAt, 500, "已等待时长由前端用 enqueuedAt 现算");
  assert.equal(group.queued[1].conversationId, "8");
  assert.equal(group.queued[1].title, null, "找不到会话时项目/标题为空但不丢条目");
  assert.equal(group.queued[1].type, MODEL_RUN_TYPES.QUEUED);
  assert.equal(out.totals.queued, 2);
});

test("排队者所在模型没有任何运行时也单独成组（只有排队条目的模型不消失）", () => {
  const out = buildModelRuns([], {
    queued: [{ key: "deepseek/deepseek-chat", limit: 2, owner: "3", position: 1, enqueuedAt: 10 }],
  });
  assert.equal(out.groups.length, 1);
  assert.equal(out.groups[0].key, "deepseek/deepseek-chat");
  assert.equal(out.groups[0].runs.length, 0);
  assert.equal(out.groups[0].queued.length, 1);
});

test("没有模型的运行归到 unknown 组（不丢条目）", () => {
  const out = buildModelRuns([conv({ id: "2", model: null })]);
  assert.equal(out.groups[0].key, "unknown");
  assert.equal(out.groups[0].runs[0].type, MODEL_RUN_TYPES.SESSION);
});

test("scheduleRunActive：submitted 视为在跑，终态不算", () => {
  assert.equal(scheduleRunActive({ status: "submitted" }), true);
  assert.equal(scheduleRunActive({ status: "completed" }), false);
  assert.equal(scheduleRunActive({ status: "failed" }), false);
  assert.equal(scheduleRunActive({ status: "aborted" }), false);
  assert.equal(scheduleRunActive({ status: "skipped-running" }), false);
  assert.equal(scheduleRunActive(null), false);
  assert.equal(scheduleRunActive({}), false);
});

test("空形状与容错：无输入 → 空 groups；脏输入不炸", () => {
  assert.deepEqual(emptyModelRuns(), { groups: [], totals: { groups: 0, runs: 0, queued: 0 } });
  const out = buildModelRuns([null, {}, conv({ id: null })], { queued: [null, { owner: null }], scheduleRuns: [null] });
  assert.deepEqual(out.groups, []);
  assert.equal(out.totals.runs, 0);
});

test("AC-3：排队中的会话不再重复出现在「会话运行」里（单列一类）", () => {
  const out = buildModelRuns([
    conv({ id: "1", status: "running", model: "a/b" }),
    conv({ id: "2", status: "queued", model: "a/b" }), // 排队中：只进 queued，不进 runs
  ], {
    queued: [{ key: "a/b", limit: 1, owner: "2", position: 1, enqueuedAt: 100 }],
  });
  const group = out.groups[0];
  assert.equal(group.runs.length, 1, "只有会话 1 算运行");
  assert.equal(group.runs[0].conversationId, "1");
  assert.equal(group.queued.length, 1);
  assert.equal(out.totals.runs, 1);
  assert.equal(out.totals.queued, 1);
});

// ── 票 #219：分组上限与排队无关，只从 config 的 modelLimits 取 ──

test("#219 AC-1/AC-5：无人排队时分组上限也显示配置值（不再误报「不限并发」）", () => {
  const out = buildModelRuns(
    [conv({ id: "1", model: "local-qwen/qwen3", status: "running" })],
    { limits: { "local-qwen/qwen3": { maxConcurrency: 4 } } },
  );
  assert.equal(out.groups.length, 1);
  assert.equal(out.groups[0].limit, 4, "配置了上限 → 显示 4，与有没有人排队无关");
  assert.equal(out.totals.queued, 0);
});

test("#219 AC-5：有人排队时显示同一个配置值（与无人排队恒等）", () => {
  const limits = { "local-qwen/qwen3": { maxConcurrency: 4 } };
  const withQueue = buildModelRuns(
    [conv({ id: "1", status: "running", model: "local-qwen/qwen3" })],
    {
      queued: [{ key: "local-qwen/qwen3", limit: 4, owner: "2", position: 1, enqueuedAt: 100 }],
      limits,
    },
  );
  const withoutQueue = buildModelRuns(
    [conv({ id: "1", status: "running", model: "local-qwen/qwen3" })],
    { limits },
  );
  assert.equal(withQueue.groups[0].limit, withoutQueue.groups[0].limit, "两种情形显示同一个数");
  assert.equal(withQueue.groups[0].limit, 4);
});

test("#219 AC-2：上限不从排队条目推导（排队快照里的 limit 字段被忽略）", () => {
  const out = buildModelRuns(
    [conv({ id: "1", status: "running", model: "a/b" })],
    {
      // 闸门快照带了 limit，但配置里没配 —— 显示侧必须按「未配置」处理。
      queued: [{ key: "a/b", limit: 9, owner: "2", position: 1, enqueuedAt: 100 }],
      limits: {},
    },
  );
  assert.equal(out.groups[0].limit, null, "配置未配 → 不限，不从排队者推导");
});

test("#219 AC-3：实例 id ≠ 配置来源 id 时（minimax → minimax-cn）上限仍命中", () => {
  const limits = { "minimax-cn/MiniMax-M2.7": { maxConcurrency: 4 } };
  const candidatesOf = (provider) =>
    provider === "minimax" ? ["minimax", "minimax-cn"] : [provider];
  const out = buildModelRuns(
    [conv({ id: "1", model: "minimax/MiniMax-M2.7", status: "running" })],
    { limits, candidatesOf },
  );
  assert.equal(out.groups[0].limit, 4, "配置用 minimax-cn 设的上限，分组键是 minimax 也要命中");
  // 非法值仍按不限处理。
  const bad = buildModelRuns(
    [conv({ id: "1", model: "minimax/MiniMax-M2.7", status: "running" })],
    { limits: { "minimax-cn/MiniMax-M2.7": { maxConcurrency: 0 } }, candidatesOf },
  );
  assert.equal(bad.groups[0].limit, null);
});

test("#219 AC-4：未配置上限的模型不受影响（null = 前端显示不限并发）", () => {
  const out = buildModelRuns(
    [
      conv({ id: "1", model: "local-qwen/qwen3", status: "running" }),
      conv({ id: "2", model: "deepseek/deepseek-chat", status: "running" }),
    ],
    { limits: { "local-qwen/qwen3": { maxConcurrency: 2 } } },
  );
  assert.equal(out.groups[0].limit, null, "deepseek 未配置 → 不限");
  assert.equal(out.groups[1].limit, 2);
});
