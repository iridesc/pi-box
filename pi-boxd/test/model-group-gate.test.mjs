// 票 #667（父 spec #664 / ADR 0037）：模型组内顺延 + 模型不可用冷却 + 轮内锁定。
//
// 覆盖（AC-10 点名的六件事）：
// - 顺序选模（AC-1）：按组序取第一个可用候选（未冷却且并发未满）；
// - 并发满跳过不记不可用（AC-2）；
// - 真不可用进冷却（AC-3）：配额/计费/鉴权类错误才记账，带最后报错；
// - 退避档位递增与成功后清零（AC-4）：1/2/4/8/16 封顶 16；
// - 轮内锁定（AC-6）+ 兜底顺延重锁与全组冷却排队等待不失败（AC-7）；
// - 单模型行为不变（AC-8）。
// 另覆盖 AC-9 的状态暴露（cooldownSnapshot / groupStateOf）。
//
// 风格与 model-gate-hook.test.mjs 一致：不需要真 harness，桩 api + 注入时钟。
import test from "node:test";
import assert from "node:assert/strict";
import { createModelGateExtension } from "../src/model-gate-hook.mjs";
import { createModelCooldown, cooldownMs, isUnavailableProviderError, COOLDOWN_STEPS_MS } from "../src/model-cooldown.mjs";
import { createGroupRuntime } from "../src/model-group-runtime.mjs";
import { gateKey, WAIT_ABORTED } from "../src/model-gate.mjs";

const A = { provider: "faux", modelId: "m-a" };
const B = { provider: "faux", modelId: "m-b" };
const KEY_A = gateKey(A.provider, A.modelId);
const KEY_B = gateKey(B.provider, B.modelId);

/** 给 promise 加超时（避免回归时测试挂死）。 */
function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`${label} 超时 ${ms}ms`)), ms)),
  ]);
}

/** 桩 HookApi（同 model-gate-hook.test.mjs 的口径）。 */
function stubApi({ conversationId, taskId = 1, agent = { model: { provider: "faux", modelId: "m-a" } }, abortRequested = false }) {
  const isAborted = typeof abortRequested === "function" ? abortRequested : () => abortRequested;
  return {
    conversationId,
    taskId,
    agent,
    async snapshot(token) {
      if ((token?.definition?.kind ?? token?.kind) === "pi.agent") return agent;
      return {};
    },
    async getTask() {
      return { abortRequested: isAborted() };
    },
  };
}

const ctx = { abortSignal: undefined };

/** 会话当前持有的闸门 key（不限并发的成员不进闸门账本，用持有登记看）。 */
function heldKeyOf(env, owner = "7") {
  return env.gate.holdingSnapshot().find((entry) => entry.owner === owner)?.key ?? null;
}

function handlerOf(gate, taskName, name) {
  for (const h of gate.extension.hooks) {
    if (h.task === taskName && typeof h.handlers[name] === "function") return h.handlers[name];
  }
  throw new Error(`找不到 hook ${taskName}.${name}`);
}

/**
 * 建一套组会话测试环境：members 为组序，limits 为各成员并发上限，
 * clock 可驱动时间；writeModel 调用记录在 writes 里。
 */
function setup({ members = [A, B], limits = {}, agentModel = A, conversationId = 7 } = {}) {
  let clock = 1_000;
  const cooldown = createModelCooldown({ now: () => clock });
  const cfg = { modelLimits: Object.fromEntries(Object.entries(limits).map(([k, v]) => [k, { maxConcurrency: v }])) };
  const gate = createModelGateExtension({
    now: () => clock,
    leaseMs: 60_000,
    readConfig: async () => cfg,
    cooldown,
  });
  gate.attachLiveRunProbe(async () => true); // 运行恒活跃：对账不误收额度
  const writes = [];
  let binding = { groupId: "g1", members };
  gate.attachGroupRuntime({
    bindingOf: async () => binding,
    writeModel: async (_id, modelRef) => { writes.push({ ...modelRef }); },
    readModel: async () => ({ provider: agentModel.provider, modelId: agentModel.modelId }),
  });
  const api = stubApi({ conversationId, agent: { model: { provider: agentModel.provider, modelId: agentModel.modelId } } });
  return {
    gate, cooldown, api, writes,
    clock: () => clock,
    advance: (ms) => { clock += ms; },
    setBinding: (next) => { binding = next; },
    beforeRequest: handlerOf(gate, "pi.generation", "beforeRequest"),
    afterResponse: handlerOf(gate, "pi.generation", "afterResponse"),
    afterRun: handlerOf(gate, "pi.generation", "afterRun"),
  };
}

// ── AC-1：顺序选模 ─────────────────────────────────────────────

test("AC-1：按组序取第一个可用候选 —— 全部可用时选首个", async () => {
  const env = setup();
  await withTimeout(env.beforeRequest({ messages: [] }, env.api, ctx), 2000, "选模");
  assert.equal(heldKeyOf(env), KEY_A, "首个成员立即可用 → 用它");
  assert.deepEqual(env.writes, [], "选中模型与会话当前模型一致 → 不写");
  env.gate.close();
});

test("AC-1：首选并发满 → 顺延下一个；首选冷却中 → 顺延下一个", async () => {
  const env = setup({ limits: { [KEY_A]: 1 } });
  // A 的额度被别的会话占满。
  env.gate.gate.acquire(KEY_A, "other", 1);
  await withTimeout(env.beforeRequest({ messages: [] }, env.api, ctx), 2000, "顺延");
  assert.equal(heldKeyOf(env), KEY_B, "A 满 → 用 B");
  assert.deepEqual(env.writes, [{ provider: "faux", modelId: "m-b" }], "选中模型写回会话");

  // 轮结束，A 空出来但进入冷却 → 新一轮仍顺延到 B（冷却中的模型不再被尝试）。
  await withTimeout(env.afterRun({ reason: "answer" }, env.api, ctx), 2000, "还额度");
  env.cooldown.markUnavailable(KEY_A, "insufficient_quota");
  await withTimeout(env.beforeRequest({ messages: [] }, env.api, ctx), 2000, "冷却顺延");
  assert.equal(heldKeyOf(env), KEY_B, "A 冷却中 → 用 B");
  env.gate.close();
});

// ── AC-2：并发满不算不可用 ─────────────────────────────────────

test("AC-2：并发满只跳过，不进冷却记账、不标红", async () => {
  const env = setup({ limits: { [KEY_A]: 1 } });
  env.gate.gate.acquire(KEY_A, "other", 1);
  await withTimeout(env.beforeRequest({ messages: [] }, env.api, ctx), 2000, "跳过满员");
  assert.equal(env.cooldown.isCooling(KEY_A), false, "并发满不进冷却");
  assert.deepEqual(env.cooldown.snapshot().filter((e) => e.key === KEY_A && e.failures > 0), [], "并发满不记不可用次数");
  env.gate.close();
});

// ── AC-3：真不可用进冷却 ───────────────────────────────────────

test("AC-3：配额/计费/鉴权类错误 → 记不可用进冷却，记录最后报错", async () => {
  const env = setup();
  await withTimeout(env.beforeRequest({ messages: [] }, env.api, ctx), 2000, "选模");
  const errorText = "429 {\"error\":{\"code\":\"insufficient_quota\",\"message\":\"Exceeded your current quota\"}}";
  await env.afterResponse({ stopReason: "error", errorMessage: errorText, provider: "faux", model: "m-a" }, env.api, ctx);
  assert.equal(env.cooldown.isCooling(KEY_A), true, "真不可用 → 进入冷却");
  const entry = env.cooldown.snapshot().find((e) => e.key === KEY_A);
  assert.equal(entry.lastError, errorText, "最后报错记录错误文本");
  assert.equal(entry.failures, 1);
  env.gate.close();
});

test("AC-3：非配额/计费/鉴权类错误（过载/网络/溢出）不进冷却", () => {
  assert.equal(isUnavailableProviderError("overloaded, please retry"), false);
  assert.equal(isUnavailableProviderError("connection refused"), false);
  assert.equal(isUnavailableProviderError("context length exceeded"), false);
  assert.equal(isUnavailableProviderError(""), false);
  assert.equal(isUnavailableProviderError(undefined), false);
  assert.equal(isUnavailableProviderError("insufficient_quota"), true);
  assert.equal(isUnavailableProviderError("out of budget"), true);
  assert.equal(isUnavailableProviderError("Monthly usage limit reached"), true);
  assert.equal(isUnavailableProviderError("401 Unauthorized: invalid API key"), true);
  assert.equal(isUnavailableProviderError("billing hardship"), true);
});

// ── AC-4：指数退避与成功清零 ───────────────────────────────────

test("AC-4：退避档位 1/2/4/8/16 封顶 16；成功清零并刷新最后可用时间", () => {
  let clock = 0;
  const cooldown = createModelCooldown({ now: () => clock });
  assert.deepEqual(COOLDOWN_STEPS_MS, [60_000, 120_000, 240_000, 480_000, 960_000]);
  assert.equal(cooldownMs(1), 60_000);
  assert.equal(cooldownMs(6), 960_000, "超出档位封顶 16 分钟");
  const expected = [60_000, 120_000, 240_000, 480_000, 960_000, 960_000];
  for (const [i, want] of expected.entries()) {
    cooldown.markUnavailable(KEY_A, `boom-${i}`);
    assert.equal(cooldown.cooldownUntilOf(KEY_A), clock + want, `第 ${i + 1} 次不可用 → 冷却 ${want}ms`);
    clock += want; // 冷却到期后再被撞
  }
  // 成功使用一次：计数清零、退出冷却、刷新最后可用时间。
  clock += 10;
  cooldown.markAvailable(KEY_A);
  assert.equal(cooldown.isCooling(KEY_A), false);
  const entry = cooldown.snapshot().find((e) => e.key === KEY_A);
  assert.equal(entry.failures, 0);
  assert.equal(entry.lastAvailableAt, clock);
  // 清零后再不可用 → 回到 1 分钟档。
  cooldown.markUnavailable(KEY_A, "again");
  assert.equal(cooldown.cooldownUntilOf(KEY_A), clock + 60_000);
});

test("AC-4：冷却到期后再次被撞 → 档位升级；到期前不升级", () => {
  let clock = 0;
  const cooldown = createModelCooldown({ now: () => clock });
  cooldown.markUnavailable(KEY_A, "first");
  assert.equal(cooldown.isCooling(KEY_A), true);
  clock += 60_000; // 首次冷却到期（可被尝试）
  assert.equal(cooldown.isCooling(KEY_A), false);
  cooldown.markUnavailable(KEY_A, "second");
  assert.equal(cooldown.cooldownUntilOf(KEY_A), clock + 120_000, "到期后再撞 → 2 分钟档");
});

// ── AC-6：轮内锁定 ─────────────────────────────────────────────

test("AC-6：轮内锁定 —— 同轮剩余请求继续用锁定模型；轮间重新从组首选", async () => {
  const env = setup({ limits: { [KEY_A]: 1 }, agentModel: B });
  env.gate.gate.acquire(KEY_A, "other", 1); // A 满 → 首轮选 B
  await withTimeout(env.beforeRequest({ messages: [] }, env.api, ctx), 2000, "首轮");
  assert.equal(heldKeyOf(env), KEY_B);
  // A 空出来：轮内第 2、3 次请求仍用 B（不抖动）。
  env.gate.gate.release(KEY_A, "other");
  await withTimeout(env.beforeRequest({ messages: [] }, env.api, ctx), 2000, "轮内第二次");
  await withTimeout(env.beforeRequest({ messages: [] }, env.api, ctx), 2000, "轮内第三次");
  assert.equal(heldKeyOf(env), KEY_B, "轮内不抖动");

  // 轮结束 → 新一轮重新从组首选（A 已空出 → 用 A，不偏爱上一轮的 B）。
  await withTimeout(env.afterRun({ reason: "answer" }, env.api, ctx), 2000, "轮结束");
  await withTimeout(env.beforeRequest({ messages: [] }, env.api, ctx), 2000, "新一轮");
  assert.equal(heldKeyOf(env), KEY_A, "轮间重新从组首选");
  env.gate.close();
});

// ── AC-7：兜底顺延重锁 + 全组冷却排队等待不失败 ────────────────

test("AC-7：锁定模型轮内进冷却 → 顺延下一个并重新锁定", async () => {
  const env = setup();
  await withTimeout(env.beforeRequest({ messages: [] }, env.api, ctx), 2000, "首轮锁 A");
  assert.equal(heldKeyOf(env), KEY_A);
  // 轮内 A 被撞出配额错误（别的会话报的，全局账本）。
  env.cooldown.markUnavailable(KEY_A, "insufficient_quota");
  await withTimeout(env.beforeRequest({ messages: [] }, env.api, ctx), 2000, "顺延重锁");
  assert.equal(heldKeyOf(env), KEY_B, "顺延到 B 并重新锁定");
  assert.deepEqual(env.writes, [{ provider: "faux", modelId: "m-b" }], "重新锁定的模型写回会话");
  env.gate.close();
});

test("AC-7：全组冷却 → 排队等待而不失败；等待可被 abort 打断（WAIT_ABORTED）", async () => {
  const env = setup();
  env.cooldown.markUnavailable(KEY_A, "insufficient_quota");
  env.cooldown.markUnavailable(KEY_B, "billing overdue");
  let aborted = false;
  env.api.getTask = async () => ({ abortRequested: aborted });
  const pending = env.beforeRequest({ messages: [] }, env.api, ctx);
  let settled = false;
  void pending.then(() => { settled = true; }, () => { settled = true; });
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(settled, false, "全组冷却中：这一轮继续等，不失败也不立即返回");
  aborted = true;
  await assert.rejects(withTimeout(pending, 2000, "abort"), (error) => error?.code === WAIT_ABORTED, "等待被 abort 打断");
  env.gate.close();
});

test("AC-7：全组冷却 → 最早到期后自动放行（不失败）", async () => {
  const env = setup({ limits: { [KEY_A]: 2, [KEY_B]: 2 } });
  env.cooldown.markUnavailable(KEY_A, "insufficient_quota");
  env.cooldown.markUnavailable(KEY_B, "insufficient_quota");
  const pending = env.beforeRequest({ messages: [] }, env.api, ctx);
  // 两个都在冷却（1 分钟档）：推进时钟到最早到期之后。
  env.advance(61_000);
  await withTimeout(pending, 3000, "到期放行");
  assert.equal(heldKeyOf(env), KEY_A, "A 冷却到期 → 重新可被尝试 → 放行");
  env.gate.close();
});

test("AC-7：整组并发全满 → FIFO 排队等额度释放，不失败", async () => {
  const env = setup({ limits: { [KEY_A]: 1, [KEY_B]: 1 } });
  env.gate.gate.acquire(KEY_A, "other-1", 1);
  env.gate.gate.acquire(KEY_B, "other-2", 1);
  const pending = env.beforeRequest({ messages: [] }, env.api, ctx);
  let settled = false;
  void pending.then(() => { settled = true; }, () => { settled = true; });
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(settled, false, "整组全满：排队等，不失败");
  env.gate.gate.release(KEY_B, "other-2"); // 组内 B 空出来 → 等 B 即可放行
  await withTimeout(pending, 3000, "等释放");
  assert.equal(heldKeyOf(env), KEY_B, "B 释放后放行");
  env.gate.close();
});

// ── AC-8：单模型行为不变 ───────────────────────────────────────

test("AC-8：单模型会话 —— 仍按既有闸门限制，不进冷却记账、不顺延", async () => {
  const env = setup({ agentModel: A });
  env.setBinding(null); // 解析不到组绑定（单模型会话）
  await withTimeout(env.beforeRequest({ messages: [] }, env.api, ctx), 2000, "单模型取额度");
  assert.equal(heldKeyOf(env), KEY_A, "仍按既有闸门取额度");
  // 配额错误也不进冷却记账（单模型不参与组语义）。
  await env.afterResponse({ stopReason: "error", errorMessage: "insufficient_quota", provider: "faux", model: "m-a" }, env.api, ctx);
  assert.equal(env.cooldown.isCooling(KEY_A), false, "单模型不进冷却记账");
  assert.equal(env.gate.groupStateOf("7"), null, "单模型无组状态");
  env.gate.close();
});

test("AC-8：没接组接线（groupRuntime）时所有会话走原路径", async () => {
  let clock = 1_000;
  const cfg = { modelLimits: { [KEY_A]: { maxConcurrency: 1 } } };
  const gate = createModelGateExtension({ now: () => clock, readConfig: async () => cfg });
  gate.attachLiveRunProbe(async () => true);
  const api = stubApi({ conversationId: 9 });
  const beforeRequest = handlerOf(gate, "pi.generation", "beforeRequest");
  await withTimeout(beforeRequest({ messages: [] }, api, ctx), 2000, "原路径");
  assert.equal(gate.gate.isHolder(KEY_A, "9"), true);
  assert.equal(gate.groupStateOf("9"), null);
  gate.close();
});

// ── AC-9：状态暴露 ─────────────────────────────────────────────

test("AC-9：快照能看出会话当前用的组内模型与各成员不可用状态/冷却到期时刻", async () => {
  const env = setup();
  await withTimeout(env.beforeRequest({ messages: [] }, env.api, ctx), 2000, "选模");
  env.cooldown.markUnavailable(KEY_B, "insufficient_quota");
  const state = env.gate.groupStateOf("7");
  assert.equal(state.groupId, "g1");
  assert.equal(state.current.key, KEY_A, "当前用的是组内 A");
  const byKey = Object.fromEntries(state.members.map((m) => [m.key, m]));
  assert.equal(byKey[KEY_A].unavailable, false);
  assert.equal(byKey[KEY_B].unavailable, true);
  assert.ok(Number.isFinite(byKey[KEY_B].cooldownUntil), "冷却到期时刻可读");
  const cooldown = env.gate.cooldownSnapshot();
  assert.equal(cooldown.find((e) => e.key === KEY_B)?.lastError, "insufficient_quota");
  env.gate.close();
});

// ── 组绑定解析（model-group-runtime）───────────────────────────

test("组绑定解析：meta 角色 → 定义 model=group:<id> → 组内成员按序解析", async () => {
  // 隔离（pi-box-runtime-guard）：数据目录 / 工作区全部指向临时目录，绝不碰生产路径。
  const { mkdtemp, mkdir, rm } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const runtimeRoot = await mkdtemp(join(tmpdir(), "pibox-model-group-gate-"));
  process.env.PI_BOX_WORKSPACE = join(runtimeRoot, "workspace");
  process.env.PI_BOXD_DATA_DIR = join(runtimeRoot, "data");
  process.env.PI_BOX_USER_SKILLS_DIR = join(runtimeRoot, "skills-user");
  process.env.PI_BOX_BUILTIN_SKILLS_DIR = join(runtimeRoot, "skills-builtin");
  await mkdir(process.env.PI_BOX_WORKSPACE, { recursive: true });
  assert.ok(!process.env.PI_BOXD_DATA_DIR.startsWith("/home/agent/.pi-boxd"), "绝不使用生产数据目录");
  test.after(async () => { await rm(runtimeRoot, { recursive: true, force: true }); });

  const { initProvider } = await import("../src/model.mjs");
  const { saveConfig } = await import("../src/io.mjs");
  await saveConfig({
    version: 4,
    defaultModel: null,
    providers: {
      "local-test": { baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions", models: [{ id: "m-a" }, { id: "m-b" }] },
    },
    modelGroups: [{ id: "g1", name: "主力组", models: ["local-test/m-a", "local-test/m-b", "nope/gone"] }],
  });
  await initProvider();
  const harness = {
    async snapshot(token) {
      if ((token?.definition?.kind ?? token?.kind) === "pibox.conversation-meta") {
        return { project: "p", actorType: "agent", agentPath: "worker" };
      }
      return null;
    },
    async commit() {},
  };
  const runtime = createGroupRuntime({
    harness,
    context: {},
    readDefModel: async (meta) => (meta?.agentPath === "worker" ? "group:g1" : "local-test/m-a"),
  });
  const binding = await runtime.bindingOf(3);
  assert.equal(binding?.groupId, "g1");
  assert.deepEqual(binding?.members.map((m) => `${m.provider}/${m.modelId}`), ["local-test/m-a", "local-test/m-b"],
    "成员保持组序，解析不到的成员跳过");
  // 非组引用 → null（单模型路径）。
  const single = await createGroupRuntime({
    harness, context: {}, readDefModel: async () => "local-test/m-a",
  }).bindingOf(3);
  assert.equal(single, null);
  // 组不存在 → null。
  const missing = await createGroupRuntime({
    harness, context: {}, readDefModel: async () => "group:ghost",
  }).bindingOf(3);
  assert.equal(missing, null);
});
// ── F-1（动态验证返工）：创建/提交前预选，堵 prepare 时序缺口 ──────────

test("F-1：preselectConversation 提交输入前 —— 首选冷却中写回可用成员", async () => {
  const env = setup();
  env.cooldown.markUnavailable(KEY_A, "insufficient_quota");
  await withTimeout(env.gate.preselectConversation(7), 2000, "预选");
  assert.deepEqual(env.writes, [{ provider: "faux", modelId: "m-b" }], "首选 A 冷却 → 写回 B");
  env.gate.close();
});

test("F-1：preselectConversation 轮内锁定进行中不覆盖锁定模型（AC-6 轮内不抖动）", async () => {
  const env = setup();
  await withTimeout(env.beforeRequest({ messages: [] }, env.api, ctx), 2000, "轮内锁定");
  assert.deepEqual(env.writes, [], "锁定模型与会话当前模型一致 → 不写");
  env.cooldown.markUnavailable(KEY_A, "insufficient_quota"); // A 轮内进冷却
  await withTimeout(env.gate.preselectConversation(7), 2000, "预选");
  assert.deepEqual(env.writes, [], "锁定进行中 → 不改锁定的模型");
  env.gate.close();
});

test("F-1：首选冷却中新会话（创建时已预选 B）第一轮直接打到 B，不顺退", async () => {
  // 创建路径的可用性预选（resolveAgentModelForCreate，见 model-group-preselect.test.mjs）
  // 已把会话文档初始模型写成 B；第一轮 prepare 定死 B，hook 里 A 冷却跳过、不写回。
  const env = setup({ agentModel: B });
  env.cooldown.markUnavailable(KEY_A, "insufficient_quota");
  await withTimeout(env.beforeRequest({ messages: [] }, env.api, ctx), 2000, "首轮选模");
  assert.equal(heldKeyOf(env), KEY_B, "第一轮请求落在预选的 B（不撞冷却中的 A）");
  assert.deepEqual(env.writes, [], "B 与文档模型一致 → 无需写回");
  env.gate.close();
});

test("F-1：preselectConversation 全组冷却 → 不写（留给轮内 hook 兜底等待）", async () => {
  const env = setup();
  env.cooldown.markUnavailable(KEY_A, "insufficient_quota");
  env.cooldown.markUnavailable(KEY_B, "invalid_api_key");
  await withTimeout(env.gate.preselectConversation(7), 2000, "预选");
  assert.deepEqual(env.writes, [], "无可用成员 → 不写");
  env.gate.close();
});
