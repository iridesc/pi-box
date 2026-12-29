// 票 #112（父 spec #109）：会话 configure 时应用自动压缩配置。
//
// 覆盖（逐条对应 issue 的 AC）：
// - AC-1：会话创建/同步时（项目助理会话同步、子 agent 会话同步、subagent spawn 的新子会话、定时任务会话、
//         手动会话创建）都会把经 resolveCompactionSettings 换算的 compaction 传给 configure；
// - AC-2：Agent 定义改了压缩配置后，同步路径（syncProjectAssistant / syncSubagentInstances）会把新的
//         compaction 写进去；未声明压缩的 Agent 按默认开启（票 #530）写入默认换算值；
// - AC-3：全局 harness 的 settings.compaction.enabled 为 true（票 #530 默认开）；per-conversation
//         的 enabled: false 能越过它（显式关仍有效，断言固定该覆盖行为）；
// - AC-4：配置存百分比、换算在 configure 时发生：同一会话模型换了（窗口变化），下次 configure 按新窗口重算；
// - AC-5：configure 传的 compaction 不覆盖别的字段；未配置压缩的会话其它会话配置不变；
//         显式禁用时写入会话级 enabled:false（压过全局开，票 #530 AC-4），测试固定该选择。
//
// 隔离：全部数据目录 / MCP 配置指向 mkdtemp 临时目录（不碰生产 /home/agent/.pi-boxd、不监听端口）。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-compaction-configure-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
process.env.PI_BOX_USER_SKILLS_DIR = join(root, "skills-user");
process.env.PI_BOX_BUILTIN_SKILLS_DIR = join(root, "skills-builtin");
process.env.PI_BOX_MCP_CONFIG = join(root, "mcp.json");
process.env.PI_BOX_FAUX_TOKENS_PER_SEC = "1000000";
await mkdir(process.env.PI_BOX_WORKSPACE, { recursive: true });
await mkdir(process.env.PI_BOX_META_DIR, { recursive: true });
await writeFile(process.env.PI_BOX_MCP_CONFIG, JSON.stringify({ mcpServers: {} }));

// 强制隔离断言：任何路径落在生产数据目录内都拒绝执行（pi-box-runtime-guard）。
if (process.env.PI_BOXD_DATA_DIR.includes("/home/agent/.pi-boxd")) {
  throw new Error("测试拒绝使用生产数据目录 /home/agent/.pi-boxd");
}

const { initProvider, getFaux, models } = await import("../src/model.mjs");
const {
  saveAgentFile,
  saveAssistantFile,
  resolveCompactionSettings,
  compactionForModel,
  contextWindowOfModel,
} = await import("../src/agents.mjs");
const {
  createHarness,
  createRoleConversation,
  syncAfterConfigChange,
  syncSubagentInstances,
} = await import("../src/harness.mjs");
const { resolveScheduleRole } = await import("../src/extension.mjs");
const { AgentDoc } = await import("@earendil-works/pi-durable");
const { Subagents } = await import("../src/subagent-extension.mjs");
const { ConversationMeta } = await import("../src/conversation-meta.mjs");
const { buildExtraRoutes } = await import("../src/routes.mjs");
const { upsertSchedule, triggerSchedule, loadScheduleStore } = await import("../src/schedules.mjs");
const { fauxProvider, fauxAssistantMessage, fauxToolCall } = await import("@earendil-works/pi-ai/providers/faux");

// 初始化：空 config 下 initProvider 会装 faux provider（faux-1 窗口 128000），全局 currentModel = faux/faux-1。
await initProvider();
const faux = getFaux();
faux.setResponses(Array(200).fill(fauxAssistantMessage("ok")));

const { harness, context, mcpBridge } = await createHarness();
const { createProjectConversation, ensureProjectConversation } = await import("../src/project-conversation.mjs");


test.after(async () => {
  try { await harness.close(context); } catch { /* 已关闭 */ }
  try { await mcpBridge.close(); } catch { /* 已关闭 */ }
  await rm(root, { recursive: true, force: true });
});

const PROJECT = "compaction-test";
await mkdir(join(process.env.PI_BOX_WORKSPACE, PROJECT), { recursive: true });

/** 读会话持久化的 pi.agent 文档（configure 写入的 compaction 就在这里）。 */
async function agentStateOf(conversationId) {
  return harness.snapshot(AgentDoc, Number(conversationId), context);
}

/** 扫出符合元数据条件的会话 id。 */
async function conversationsOf(predicate) {
  const { items } = await harness.commit((tx) => tx.scanConversations({}, 1000, undefined), context);
  const out = [];
  for (const rec of items) {
    const meta = await harness.snapshot(ConversationMeta, rec.id, context);
    if (predicate(meta ?? {}, rec)) out.push(rec.id);
  }
  return out;
}

/** 等下一个小条件成立（轮询，总上限 15s）。 */
async function waitFor(fn, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) return null;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

// 常用配置与换算期望：
//   90/80/30 @ 128000 → reserve 12800 / keep 38400 / background 12800
const C_90_80_30 = { enabled: true, threshold: 90, backgroundStart: 80, keepRatio: 30 };
const W_90_80_30_128K = { enabled: true, reserveTokens: 12800, keepRecentTokens: 38400, backgroundTokens: 12800 };

// ── AC-1 / AC-4：项目助理会话同步（启动对账）按模型窗口换算 ─────────────────────────────
test("AC-1/AC-4：项目助理定义启用压缩 → 项目主会话按当前模型窗口换算写入 compaction", async () => {
  await saveAssistantFile(PROJECT, {
    model: "faux/faux-1",
    tools: ["read"], mcps: [], agents: [],
    compaction: { enabled: true, threshold: 80, backgroundStart: 60, keepRatio: 25 },
    instructions: "助理PROMPT",
  });
  await createProjectConversation(harness, PROJECT, context);

  const [mainId] = await conversationsOf((meta) => meta.project === PROJECT && meta.actorType === "assistant" && meta.source === "main");
  assert.ok(mainId, "应有项目主会话");
  const state = await agentStateOf(mainId);
  // 窗口 128000：reserve = round(128000 × 0.2) = 25600；keep = round(128000 × 0.25) = 32000；
  //             background = max(0, round(128000 × 0.4) − 25600) = 51200 − 25600 = 25600。
  assert.deepEqual(state.compaction, {
    enabled: true, reserveTokens: 25600, keepRecentTokens: 32000, backgroundTokens: 25600,
  });
  // 接线直接复用 #111 的换算函数（不是另算一套）。
  assert.deepEqual(
    state.compaction,
    resolveCompactionSettings({ compaction: { enabled: true, threshold: 80, backgroundStart: 60, keepRatio: 25 } }, 128000),
  );
});

// ── AC-3：全局 harness compaction.enabled 为 true（票 #530）；会话级 enabled:false 能越过 ──────────
test("AC-3：全局 harness 的 settings.compaction.enabled 为 true（票 #530）；会话级 enabled:false 越过它", async () => {
  // 1) 源码层断言：createHarness 仍传 settings.compaction.enabled = true（票 #204 把 settings
  //    收进 harnessSettings()；票 #312 改为函数式传入让 steerBatchMode 即时生效；
  //    票 #530 把全局 compaction 开关改为默认开）。
  const harnessSource = await readFile(new URL("../src/harness.mjs", import.meta.url), "utf-8");
  assert.match(harnessSource, /settings:\s*\(\)\s*=>\s*harnessSettings\(\)/, "createHarness 应仍传 harnessSettings()（函数式）");
  assert.match(harnessSource, /compaction:\s*\{\s*enabled:\s*true/, "全局 harness 的 compaction.enabled 应为 true（票 #530）");

  // 2) 用 durable 的合并语义固定覆盖行为：会话级 enabled:false 胜过全局 enabled:true
  //    （票 #530 AC-4：默认开不等于强制开，显式关仍然有效）。
  const { compactionPolicy } = await import("../node_modules/@earendil-works/pi-durable/dist/harness/compaction.js");
  const model = models.getModel("faux", "faux-1");
  assert.equal(model.contextWindow, 128000);
  const policy = compactionPolicy(
    { compaction: { enabled: true, keepRecentTokens: 8000 } }, // harness 全局（票 #530：enabled:true）
    { provider: "faux", modelId: "faux-1" },
    { enabled: false }, // 会话级显式关（autoCompaction: false 写入的形状）
  );
  assert.equal(policy.enabled, false, "会话级 enabled:false 必须越过全局 enabled:true（显式关仍有效）");
  // 全局的 keepRecentTokens 仍作为字段级回落保留。
  assert.equal(policy.keepRecentTokens, 8000);
});

// ── AC-1：手动会话创建（createRoleConversation，助理与 Agent 两种角色） ─────────────────
test("AC-1：手动会话（createRoleConversation）按助理 / Agent 定义换算 compaction 写入", async () => {
  await saveAgentFile(PROJECT, "worker", "project", {
    tools: ["read"], instructions: "WORKER", compaction: C_90_80_30,
  });
  await saveAssistantFile(PROJECT, {
    model: "faux/faux-1",
    tools: ["read"], mcps: [], agents: ["worker"],
    compaction: { enabled: true, threshold: 80, backgroundStart: 60, keepRatio: 25 },
    instructions: "助理PROMPT",
  });
  const assistantConv = await createRoleConversation(harness, PROJECT, "assistant");
  assert.deepEqual((await agentStateOf(assistantConv)).compaction, {
    enabled: true, reserveTokens: 25600, keepRecentTokens: 32000, backgroundTokens: 25600,
  });

  const agentConv = await createRoleConversation(harness, PROJECT, "agent", "worker");
  const agentState = await agentStateOf(agentConv);
  assert.deepEqual(agentState.compaction, W_90_80_30_128K);
  // AC-5：别的字段没被 compaction 覆盖。
  assert.equal(agentState.instructions, "WORKER");
  assert.ok(Array.isArray(agentState.tools));
});

// ── AC-1：subagent spawn 新建的子会话（真实 submit → tool 调用路径） ──────────────────────
test("AC-1：subagent spawn 的新子会话按该 Agent 定义换算 compaction（真实工具调用路径）", async () => {
  await saveAgentFile(PROJECT, "spawned", "project", {
    tools: ["read"], instructions: "SPAWNED", compaction: C_90_80_30,
  });
  await saveAssistantFile(PROJECT, {
    model: "faux/faux-1",
    tools: ["read"], mcps: [], agents: ["worker", "spawned"],
    compaction: { enabled: true, threshold: 80, backgroundStart: 60, keepRatio: 25 },
    instructions: "助理PROMPT",
  });
  const [mainId] = await conversationsOf((meta) => meta.project === PROJECT && meta.actorType === "assistant" && meta.source === "main");
  assert.ok(mainId, "应有项目主会话");
  // 新会话创建时先复制上级会话的 pi.agent（durable 语义）。先把主会话的 compaction 清空，
  // 这样 child 只会「从上级继承到 undefined」，最后能观察到的是 spawn 路径自己 configure 进去的 compaction。
  await (await harness.conversation(mainId, context)).configure({ compaction: null }, context);
  assert.equal((await agentStateOf(mainId)).compaction, undefined, "前置：主会话 compaction 已清空");
  harness.resume();

  // 主会话这一轮：先派发 spawned（faux 工具调用），再收尾。
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("subagent", { action: "spawn", title: "干活", name: "spawned", message: "干活", session: "new" })], { stopReason: "toolUse" }),
    ...Array(30).fill(fauxAssistantMessage("done")),
  ]);
  const mainConv = await harness.conversation(mainId, context);
  const sub = await mainConv.submit({ type: "input", content: "开始", whenBusy: "followUp" }, context);
  sub.wait(context).catch(() => {});

  const childId = await waitFor(async () => {
    const ids = await conversationsOf((meta) => meta.project === PROJECT && meta.agentPath === "spawned");
    return ids[0] ?? null;
  });
  assert.ok(childId, "应 spawn 出 spawned 的新子会话");
  const state = await agentStateOf(childId);
  assert.deepEqual(state.compaction, W_90_80_30_128K, "spawn 的新子会话应写入手动换算的 compaction");
  assert.equal(state.instructions, "SPAWNED");
  // 注册表里登记到 spawned 名下。
  const subState = await harness.snapshot(Subagents, Number(mainId), context);
  const entries = subState?.agents?.spawned;
  const sessionIds = Object.values(entries?.sessions ?? {}).map((s) => Number(s.conversationId));
  assert.ok(sessionIds.includes(Number(childId)), "新会话应登记在 spawned 名下");
  // 等这轮 run 收尾（不阻塞进程退出）。
  await waitFor(async () => {
    const live = await harness.snapshot((await import("@earendil-works/pi-durable")).LiveDoc, mainId, context);
    return live?.run === undefined;
  }, 8_000);
});

// ── AC-2：Agent 定义改压缩配置 → syncSubagentInstances 写入新换算值；未配置会话不受影响 ───
test("AC-2：syncSubagentInstances 在定义改压缩配置后写入新换算值；未声明的 Agent 按默认开写入默认换算值", async () => {
  // worker 定义改成 70/50/20 后同步（先把 worker 的手动会话建出来）。
  await saveAgentFile(PROJECT, "worker", "project", { tools: ["read"], instructions: "WORKER", compaction: C_90_80_30 });
  await saveAssistantFile(PROJECT, {
    model: "faux/faux-1", tools: ["read"], mcps: [], agents: ["worker", "spawned", "plain"],
    compaction: C_90_80_30, instructions: "助理PROMPT",
  });
  const workerManual = await createRoleConversation(harness, PROJECT, "agent", "worker");
  assert.deepEqual((await agentStateOf(workerManual)).compaction, W_90_80_30_128K);

  await saveAgentFile(PROJECT, "worker", "project", {
    tools: ["read"], instructions: "WORKER v2",
    compaction: { enabled: true, threshold: 70, backgroundStart: 50, keepRatio: 20 },
  });
  await syncSubagentInstances(harness, PROJECT, "worker");
  const workerIds = await conversationsOf((meta) => meta.project === PROJECT && meta.agentPath === "worker");
  assert.ok(workerIds.length >= 1, "应有 worker 的既有会话");
  for (const id of workerIds) {
    const state = await agentStateOf(id);
    // 70/50/20 @ 128000：reserve round(128000×0.3)=38400；keep 25600；background round(128000×0.5)−38400=25600。
    assert.deepEqual(state.compaction, {
      enabled: true, reserveTokens: 38400, keepRecentTokens: 25600, backgroundTokens: 25600,
    }, `会话 #${id} 应写入新的 compaction`);
    assert.equal(state.instructions, "WORKER v2");
  }

  // 未声明压缩的 Agent（plain）：票 #530 起默认开启 → 按默认 90/80/30 换算写入，别的字段照常刷新。
  // 新建的 task-owned 会话会先从上级会话复制 pi.agent（durable 语义，可能带上上级的 compaction），
  // 所以这里把 plain 会话的 compaction 显式清成「未声明」状态（configure null = 清除），再看创建/同步会不会写入。
  await saveAgentFile(PROJECT, "plain", "project", { tools: ["read"], instructions: "PLAIN" });
  const [mainBeforePlain] = await conversationsOf((meta) => meta.project === PROJECT && meta.actorType === "assistant" && meta.source === "main");
  await (await harness.conversation(mainBeforePlain, context)).configure({ compaction: null }, context);
  const plainConv = await createRoleConversation(harness, PROJECT, "agent", "plain");
  const before = await agentStateOf(plainConv);
  assert.deepEqual(before.compaction, W_90_80_30_128K, "默认开（票 #530）：未声明的 Agent 创建时写入默认换算 compaction");
  await saveAgentFile(PROJECT, "plain", "project", { tools: ["read"], instructions: "PLAIN v2" });
  await syncSubagentInstances(harness, PROJECT, "plain");
  const after = await agentStateOf(plainConv);
  assert.deepEqual(after.compaction, W_90_80_30_128K, "同步后 compaction 仍为默认换算值（未声明字段保留）");
  assert.equal(after.instructions, "PLAIN v2", "同步仍写入其它字段");
});

test("AC-2：syncProjectAssistant（syncAfterConfigChange）在助理定义改压缩配置后写入新换算值；禁用时不覆盖", async () => {
  await saveAssistantFile(PROJECT, {
    model: "faux/faux-1",
    tools: ["read"], mcps: [], agents: ["worker", "spawned", "plain"],
    compaction: { enabled: true, threshold: 50, backgroundStart: 25, keepRatio: 10 },
    instructions: "助理PROMPT v2",
  });
  await syncAfterConfigChange(harness, { scope: "project", projectName: PROJECT, agentName: null });
  const assistantIds = await conversationsOf((meta) => meta.project === PROJECT && meta.actorType === "assistant");
  assert.ok(assistantIds.length >= 2, "应有主会话 + 手动助理会话");
  for (const id of assistantIds) {
    const state = await agentStateOf(id);
    // 50/25/10 @ 128000：reserve 64000；keep 12800；background round(128000×0.75)−64000 = 32000。
    assert.deepEqual(state.compaction, {
      enabled: true, reserveTokens: 64000, keepRecentTokens: 12800, backgroundTokens: 32000,
    }, `助理会话 #${id} 应写入新的 compaction`);
    assert.match(state.instructions, /助理PROMPT v2/);
  }

  // AC-4（票 #530）：助理定义改成「显式禁用」→ 同步写入会话级 enabled:false（压过全局开）。
  await saveAssistantFile(PROJECT, {
    model: "faux/faux-1",
    tools: ["read"], mcps: [], agents: ["worker", "spawned", "plain"],
    compaction: { enabled: false },
    instructions: "助理PROMPT v3",
  });
  await syncAfterConfigChange(harness, { scope: "project", projectName: PROJECT, agentName: null });
  const afterDisable = await agentStateOf(assistantIds[0]);
  assert.deepEqual(afterDisable.compaction, { enabled: false }, "显式禁用：会话级写入 enabled:false（压过全局开，AC-4）");
  assert.match(afterDisable.instructions, /助理PROMPT v3/, "别的字段照常更新");

  // 恢复：助理定义重新启用压缩并同步（后续用例继续用启用态）。
  await saveAssistantFile(PROJECT, {
    model: "faux/faux-1",
    tools: ["read"], mcps: [], agents: ["worker", "spawned", "plain"],
    compaction: C_90_80_30,
    instructions: "助理PROMPT",
  });
  await syncAfterConfigChange(harness, { scope: "project", projectName: PROJECT, agentName: null });
});

// ── AC-4：模型窗口变化 → 下次 configure 按新窗口重算 ─────────────────────────────────────
test("AC-4：同一会话换成大窗口模型后，下次同步（configure）按新窗口重算 token 数", async () => {
  // 在 models 注册表补一个 1M 窗口的模型（独立 provider id，不覆盖默认 faux，避免影响其它用例）。
  const big = fauxProvider({ provider: "bigwin", models: [{ id: "faux-1m", contextWindow: 1000000 }] });
  big.setResponses(Array(20).fill(fauxAssistantMessage("ok")));
  models.setProvider(big.provider);
  assert.equal(contextWindowOfModel({ provider: "bigwin", modelId: "faux-1m" }), 1000000);
  assert.ok(models.getModel("bigwin", "faux-1m"), "bigwin/faux-1m 应已注册");

  await saveAgentFile(PROJECT, "window", "project", {
    model: "faux/faux-1", tools: ["read"], instructions: "WINDOW", compaction: C_90_80_30,
  });
  await saveAssistantFile(PROJECT, {
    model: "faux/faux-1", tools: ["read"], mcps: [], agents: ["window", "worker", "spawned", "plain"],
    compaction: C_90_80_30, instructions: "助理PROMPT",
  });
  const conv = await createRoleConversation(harness, PROJECT, "agent", "window");
  assert.deepEqual((await agentStateOf(conv)).compaction, W_90_80_30_128K);

  // 定义换模型（窗口 128000 → 1000000），同步触发 configure 重算。
  await saveAgentFile(PROJECT, "window", "project", {
    model: "bigwin/faux-1m", tools: ["read"], instructions: "WINDOW", compaction: C_90_80_30,
  });
  await syncSubagentInstances(harness, PROJECT, "window");
  const large = await agentStateOf(conv);
  // 90/80/30 @ 1000000：reserve 100000；keep 300000；background round(1000000×0.2)−100000 = 100000。
  assert.deepEqual(large.compaction, {
    enabled: true, reserveTokens: 100000, keepRecentTokens: 300000, backgroundTokens: 100000,
  }, "窗口变化后应重算 token 数（不是沿用旧的 128000 换算值）");

  // 定义还原回去（后面用例继续用 faux-1）。
  await saveAgentFile(PROJECT, "window", "project", {
    model: "faux/faux-1", tools: ["read"], instructions: "WINDOW", compaction: C_90_80_30,
  });
});

// ── AC-1：定时任务会话（resolveScheduleRole 直接返回值 + 真实 triggerSchedule 的 ephemeral 会话） ──
test("AC-1：定时任务会话（resolveScheduleRole）带换算后的 compaction；未声明时按默认开带默认换算值（票 #530）", async () => {
  await saveAssistantFile(PROJECT, {
    model: "faux/faux-1", tools: ["read"], mcps: [], agents: ["worker", "spawned", "plain", "window"],
    compaction: C_90_80_30, instructions: "助理PROMPT",
  });
  const assistantRole = await resolveScheduleRole(PROJECT, "assistant");
  assert.deepEqual(assistantRole.config.compaction, W_90_80_30_128K);

  const agentRole = await resolveScheduleRole(PROJECT, "agent:worker");
  // worker 此时是 70/50/20 @ 128000（见上）。
  assert.deepEqual(agentRole.config.compaction, {
    enabled: true, reserveTokens: 38400, keepRecentTokens: 25600, backgroundTokens: 25600,
  });

  // 未声明压缩的 Agent（plain）：票 #530 起默认开 → config 里带默认换算值（90/80/30 @ 128000）。
  const plainRole = await resolveScheduleRole(PROJECT, "agent:plain");
  assert.deepEqual(plainRole.config.compaction, W_90_80_30_128K, "默认开：未声明的 Agent 也带默认换算的 compaction");
});

test("AC-1：定时任务 ephemeral 会话通过真实 triggerSchedule 创建时，pi.agent 里带 compaction", async () => {
  await saveAssistantFile(PROJECT, {
    model: "faux/faux-1", tools: ["read"], mcps: [], agents: ["worker", "spawned", "plain", "window"],
    compaction: C_90_80_30, instructions: "助理PROMPT",
  });
  await createProjectConversation(harness, PROJECT, context);
  harness.resume();
  faux.setResponses(Array(50).fill(fauxAssistantMessage("ok")));
  const schedule = await upsertSchedule(PROJECT, {
    name: "压缩巡检", prompt: "检查", cron: "0 9 * * *", timezone: "Asia/Shanghai", enabled: false,
  });
  const run = await triggerSchedule(harness, context, PROJECT, schedule, { manual: true });
  const scheduleConv = await waitFor(async () => {
    const ids = await conversationsOf((meta) => meta.project === PROJECT && meta.source === "schedule");
    return ids[0] ?? null;
  });
  assert.ok(scheduleConv, "定时任务应创建 ephemeral 会话");
  const state = await agentStateOf(scheduleConv);
  assert.deepEqual(state.compaction, W_90_80_30_128K, "定时任务会话应按助理定义 + 窗口换算写入 compaction");
  const store = await loadScheduleStore(PROJECT);
  assert.ok(store.runs.find((item) => item.id === run.id), "run 记录已落盘");
});

// ── AC-5：未配置压缩的会话其它配置不变；传 compaction 不覆盖别的字段 ────────────────────
test("AC-5：模型窗口未知时 compactionForModel 返回 null（不写、不阻断）；显式禁用返回 { enabled:false }（票 #530 AC-4）", () => {
  const def = { compaction: { enabled: true } };
  assert.equal(compactionForModel(def, { provider: "nope", modelId: "missing" }), null);
  assert.equal(compactionForModel(def, null), null);
  assert.equal(contextWindowOfModel({ provider: "nope", modelId: "missing" }), null);
  // 定义未声明（默认开，票 #530）→ 窗口已知时按默认 90/80/30 换算。
  assert.deepEqual(compactionForModel({ compaction: {} }, { provider: "faux", modelId: "faux-1" }), W_90_80_30_128K);
  // 显式禁用 → { enabled: false }（会话级显式关压过全局开；与窗口是否已知无关）。
  assert.deepEqual(compactionForModel({ compaction: { enabled: false } }, { provider: "faux", modelId: "faux-1" }), { enabled: false });
  assert.deepEqual(compactionForModel({ compaction: { enabled: false } }, { provider: "nope", modelId: "missing" }), { enabled: false });
  // 启用了且有窗口 → 换算值。
  assert.deepEqual(compactionForModel(def, { provider: "faux", modelId: "faux-1" }), W_90_80_30_128K);
});

test("AC-5：助理未声明压缩的新项目主会话（POST /api/projects 创建）按默认开写入默认换算值，其它字段正常（票 #530）", async () => {
  const NEW = "fresh-project";
  const routes = buildExtraRoutes(harness, context, mcpBridge);
  assert.ok(routes["/api/projects"], "应有 /api/projects 路由");
  // 用 fake req/res 调 handler（不监听端口）。
  let status = 0;
  let body = "";
  const req = {
    method: "POST",
    headers: {},
    async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify({ name: NEW })); },
  };
  const res = {
    writeHead(code) { status = code; },
    end(chunk) { if (chunk) body += chunk; },
    setHeader() {},
  };
  await routes["/api/projects"].handler(req, res);
  assert.equal(status, 200, `创建项目应成功，实际 ${status} ${body}`);
  const { conversationId } = JSON.parse(body);
  const state = await agentStateOf(conversationId);
  assert.deepEqual(state.compaction, W_90_80_30_128K, "助理未声明压缩 → 默认开，新项目主会话写入默认换算（票 #530）");
  assert.ok(state.cwd?.endsWith(NEW), "cwd 应指向新项目");
  assert.ok(Array.isArray(state.tools) && state.tools.length > 0, "默认工具集应照常写入");
  assert.equal(typeof state.instructions, "string");
});

test("AC-5：configure 不传 compaction 时既有 compaction 不变；传 compaction 时其它字段（instructions/tools）不被覆盖", async () => {
  const [mainId] = await conversationsOf((meta) => meta.project === PROJECT && meta.actorType === "assistant" && meta.source === "main");
  await saveAssistantFile(PROJECT, {
    model: "faux/faux-1", tools: ["read"], mcps: [], agents: ["worker", "spawned", "plain", "window"],
    compaction: C_90_80_30, instructions: "助理PROMPT",
  });
  await syncAfterConfigChange(harness, { scope: "project", projectName: PROJECT, agentName: null });
  const state = await agentStateOf(mainId);
  assert.deepEqual(state.compaction, W_90_80_30_128K, "主会话应有 compaction（同步写入）");
  const conv = await harness.conversation(mainId, context);

  // 只改 instructions（不传 compaction）：compaction 应保持原样（undefined = 不改该字段）。
  await conv.configure({ instructions: "临时改提示词" }, context);
  const after = await agentStateOf(mainId);
  assert.deepEqual(after.compaction, state.compaction, "不传 compaction 时不应改动已有 compaction");
  assert.equal(after.instructions, "临时改提示词");

  // 传 compaction 时其它字段（instructions / tools）不被覆盖。
  await conv.configure({ compaction: { enabled: true, reserveTokens: 1, keepRecentTokens: 2, backgroundTokens: 3 } }, context);
  const afterCompaction = await agentStateOf(mainId);
  assert.equal(afterCompaction.instructions, "临时改提示词", "传 compaction 不改 instructions");
  assert.deepEqual(afterCompaction.tools, after.tools, "传 compaction 不改 tools");
  assert.deepEqual(afterCompaction.compaction, { enabled: true, reserveTokens: 1, keepRecentTokens: 2, backgroundTokens: 3 });
});
