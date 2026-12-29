// 票 #592：定时任务 2 个 MCP 工具（save_schedule / set_schedule_enabled）。
// 覆盖 AC-1（save 新建/更新 + 复用 upsertSchedule/validateScheduleInput 校验）、
// AC-2（启停改状态可读回；enabled 非布尔 / 任务不存在 → isError 可读消息）、
// AC-3（保存/启停后 invalidateStaticCache 被触发，与 POST /api/schedules* 同口径）、
// AC-4（定义进入共享清单 PI_BOX_MCP_TOOL_DEFINITIONS；失败一律 isError）、
// AC-5（list_schedules 行为不回归：既有字段与 runs 不变）。
//
// 底层校验与落盘已由 schedule-core.test.mjs 覆盖，本文件只测 MCP 层的定义、透传与错误映射。
// 隔离纪律：helpers/isolated-env.mjs 在任何动态 import ../src/* 之前隔离 env。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createIsolatedTestEnv } from "./helpers/isolated-env.mjs";

const root = createIsolatedTestEnv("pibox-mcp-schedule-tools-");
assert.ok(process.env.PI_BOXD_DATA_DIR.startsWith(tmpdir()));
assert.ok(!process.env.PI_BOXD_DATA_DIR.includes("/home/agent/.pi-boxd"));

// schedules.mjs 落盘走 durable 文档（ScheduleStores），需要配置存储已绑定：
// 用 helpers/config-store.mjs 的 MemoryStorage session 替代完整 Harness（同票 #557 约定）。
const { bindTestConfigDocs } = await import("./helpers/config-store.mjs");
bindTestConfigDocs();

const { PI_BOX_MCP_TOOL_DEFINITIONS, createPiBoxToolCallers, executePiBoxTool } = await import("../src/mcp-server.mjs");
const { listSchedules } = await import("../src/schedules.mjs");
const { staticCacheStats } = await import("../src/snapshot-cache.mjs");
const { PROJECTS_DIR } = await import("../src/paths.mjs");

// ── fixture：项目 scheduledemo ──
const PROJECT = "scheduledemo";
await mkdir(join(PROJECTS_DIR, PROJECT), { recursive: true });

// 定时任务写工具不消费 harness/context（落盘走 schedules.mjs 自身实现），传 null 即可。
const callers = createPiBoxToolCallers({ harness: null, context: null });

// 经 executePiBoxTool 调用的便捷封装：成功返回解析后的 payload。
async function call(name, args) {
  const result = await executePiBoxTool(callers, name, args);
  assert.ok(!result.isError, `${name} 不应 isError：${result.content?.[0]?.text}`);
  return JSON.parse(result.content[0].text);
}

// 失败路径：断言走 isError（AC-4），且错误文案可读（不假装成功）。
async function expectError(name, args) {
  const result = await executePiBoxTool(callers, name, args);
  assert.equal(result.isError, true, `${name} 应返回 isError 结果`);
  const message = result.content[0].text;
  assert.ok(message.length > 0 && !message.includes("undefined"), `错误文案应可读：${message}`);
  return message;
}

// 有效的纯命令任务字段（校验规则与 schedule-core.test.mjs 同款）。
const VALID_FIELDS = {
  name: "backlog-monitor",
  command: { run: "echo hi" },
  rule: { type: "interval", every: 15, unit: "minute" },
};

// ---------- AC-4：定义进入共享清单（内外同源的唯一事实来源） ----------

test("AC-4: save_schedule / set_schedule_enabled 都在 PI_BOX_MCP_TOOL_DEFINITIONS 里且 schema 完整", () => {
  const byName = new Map(PI_BOX_MCP_TOOL_DEFINITIONS.map((tool) => [tool.name, tool]));
  for (const [name, required] of [
    ["save_schedule", ["project", "fields"]],
    ["set_schedule_enabled", ["project", "id", "enabled"]],
  ]) {
    const tool = byName.get(name);
    assert.ok(tool, `${name} 应在共享定义里`);
    assert.ok(tool.description, `${name} 应有 description`);
    assert.equal(tool.inputSchema.type, "object");
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.deepEqual([...tool.inputSchema.required].sort(), [...required].sort());
    assert.equal(typeof callers[name], "function", `${name} 应由 createPiBoxToolCallers 提供`);
  }
  assert.equal(byName.size, PI_BOX_MCP_TOOL_DEFINITIONS.length, "工具名不重复");
});

// ---------- AC-1：save_schedule 新建 / 更新，复用既有校验 ----------

test("AC-1: save_schedule 新建任务后 list_schedules 可读回", async () => {
  const saved = await call("save_schedule", { project: PROJECT, fields: VALID_FIELDS });
  assert.equal(saved.ok, true);
  assert.equal(saved.schedule.name, "backlog-monitor");
  assert.ok(saved.schedule.id, "应有 id");

  const listed = await call("list_schedules", { project: PROJECT });
  const found = listed.schedules.find((item) => item.id === saved.schedule.id);
  assert.ok(found, "新建任务应出现在 list_schedules 里");
  assert.equal(found.name, "backlog-monitor");
  assert.equal(found.command.run, "echo hi");
  assert.equal(found.enabled, true, "未指定 enabled 时默认启用");
  return found.id;
});

test("AC-1: save_schedule 带 id 时更新该任务（不新建）", async () => {
  const saved = await call("save_schedule", { project: PROJECT, fields: VALID_FIELDS });
  const id = saved.schedule.id;
  const updated = await call("save_schedule", {
    project: PROJECT,
    id,
    fields: { ...VALID_FIELDS, name: "renamed-task" },
  });
  assert.equal(updated.schedule.id, id, "更新不应换 id");
  assert.equal(updated.schedule.name, "renamed-task");

  const listed = await call("list_schedules", { project: PROJECT });
  const same = listed.schedules.filter((item) => item.id === id);
  assert.equal(same.length, 1, "更新不产生重复条目");
  assert.equal(same[0].name, "renamed-task");
});

test("AC-1: 非法输入被既有校验拒绝（执行规则 / 时区 / llm.agent 不存在）", async () => {
  // 名称为空。
  await expectError("save_schedule", { project: PROJECT, fields: { ...VALID_FIELDS, name: "" } });
  // 执行规则无效（cron 非法）。
  await expectError("save_schedule", { project: PROJECT, fields: { ...VALID_FIELDS, cron: "not a cron", rule: null } });
  // 时区无效。
  await expectError("save_schedule", {
    project: PROJECT,
    fields: { ...VALID_FIELDS, timezone: "Mars/Olympus" },
  });
  // llm.agent 不存在（upsertSchedule 的 Agent 存在性校验）。
  const missingAgent = await expectError("save_schedule", {
    project: PROJECT,
    fields: { name: "llm-task", llm: { prompt: "生成日报", agent: "no-such-agent" }, rule: { type: "daily", time: "16:00" } },
  });
  assert.match(missingAgent, /not found|not enabled in the current project/);
  // 命令与提示词都没有。
  await expectError("save_schedule", { project: PROJECT, fields: { name: "empty", rule: { type: "daily", time: "16:00" } } });
  // 校验失败不落盘。
  const listed = await call("list_schedules", { project: PROJECT });
  assert.ok(!listed.schedules.some((item) => item.name === "llm-task" || item.name === "empty"));
});

test("AC-1: 缺必填参数 / fields 非对象 → isError 可读错误", async () => {
  await expectError("save_schedule", { project: PROJECT });
  await expectError("save_schedule", { fields: VALID_FIELDS });
  await expectError("save_schedule", { project: PROJECT, fields: "not-an-object" });
  await expectError("save_schedule", { project: PROJECT, fields: [1, 2] });
  await expectError("save_schedule", { project: "no-such-project", fields: VALID_FIELDS });
});

// ---------- AC-2：set_schedule_enabled 启停 ----------

test("AC-2: set_schedule_enabled 停用后读回 enabled=false，再启用读回 true", async () => {
  const saved = await call("save_schedule", { project: PROJECT, fields: VALID_FIELDS });
  const id = saved.schedule.id;

  const off = await call("set_schedule_enabled", { project: PROJECT, id, enabled: false });
  assert.equal(off.ok, true);
  assert.equal(off.schedule.enabled, false);
  let listed = await call("list_schedules", { project: PROJECT });
  assert.equal(listed.schedules.find((item) => item.id === id).enabled, false, "停用应读回一致");

  const on = await call("set_schedule_enabled", { project: PROJECT, id, enabled: true });
  assert.equal(on.schedule.enabled, true);
  listed = await call("list_schedules", { project: PROJECT });
  assert.equal(listed.schedules.find((item) => item.id === id).enabled, true, "启用应读回一致");
});

test("AC-2: enabled 非布尔 / 任务不存在 → isError 可读消息（不假装成功）", async () => {
  const saved = await call("save_schedule", { project: PROJECT, fields: VALID_FIELDS });
  const id = saved.schedule.id;

  const notBoolean = await expectError("set_schedule_enabled", { project: PROJECT, id, enabled: "true" });
  assert.match(notBoolean, /boolean/);
  await expectError("set_schedule_enabled", { project: PROJECT, id, enabled: 1 });
  await expectError("set_schedule_enabled", { project: PROJECT, id });

  const missing = await expectError("set_schedule_enabled", { project: PROJECT, id: "no-such-id", enabled: true });
  assert.match(missing, /Schedule not found/);
  // 失败不改状态。
  const listed = await call("list_schedules", { project: PROJECT });
  assert.equal(listed.schedules.find((item) => item.id === id).enabled, true);
});

// ---------- AC-3：保存 / 启停触发 invalidateStaticCache（与端点同口径） ----------

test("AC-3: save_schedule 与 set_schedule_enabled 成功后失效静态缓存", async () => {
  const before = staticCacheStats().invalidations;
  const saved = await call("save_schedule", { project: PROJECT, fields: VALID_FIELDS });
  assert.ok(staticCacheStats().invalidations > before, "save_schedule 应失效静态缓存");

  const mid = staticCacheStats().invalidations;
  await call("set_schedule_enabled", { project: PROJECT, id: saved.schedule.id, enabled: false });
  assert.ok(staticCacheStats().invalidations > mid, "set_schedule_enabled 应失效静态缓存");

  // 失败不失效（端点同口径：只有成功路径调 invalidateStaticCache）。
  const failMid = staticCacheStats().invalidations;
  await expectError("set_schedule_enabled", { project: PROJECT, id: "no-such-id", enabled: true });
  assert.equal(staticCacheStats().invalidations, failMid, "失败不应失效静态缓存");
});

// ---------- AC-5：list_schedules 行为不回归 ----------

test("AC-5: list_schedules 既有字段与 runs 不变（写入前后同源一致）", async () => {
  const saved = await call("save_schedule", { project: PROJECT, fields: VALID_FIELDS });
  const viaTool = await call("list_schedules", { project: PROJECT });
  const viaImpl = await listSchedules(PROJECT);
  assert.deepEqual(viaTool, viaImpl, "MCP 层与实现层返回应完全一致");

  const item = viaTool.schedules.find((entry) => entry.id === saved.schedule.id);
  // 钉住契约点名的既有字段。
  for (const field of ["name", "enabled", "sessionMode", "rule", "description", "kind", "nextRunAt"]) {
    assert.ok(field in item, `既有字段 ${field} 不应丢失`);
  }
  assert.ok(Array.isArray(viaTool.runs), "runs 字段应保持不变");
});

test.after(async () => { await rm(root, { recursive: true, force: true }); });