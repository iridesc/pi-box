// 票 #209：durable hook 接线的单元级验证（不需要真 harness，用桩 api 直接调 hook 处理器）。
//
// 覆盖：
// - AC-2：beforeRequest 取额度、afterRun 归还；同一会话重复取幂等（只占 1 份）；
// - AC-5：持有者持续续租 → 超过多个租约周期仍不被回收；失联（心跳停止 + 租约过期）→ 被回收；
// - AC-6：等待中被中止（api.getTask 返回 abortRequested）→ 放弃等待并抛 WAIT_ABORTED；
// - AC-7：压缩 beforeCompact 走同一个闸门函数；已有运行持有 → 不额外占；空闲会话压缩 → 单独占一份。
import test from "node:test";
import assert from "node:assert/strict";
import { createModelGateExtension, compactionNeedsOwnQuota, GATE_POLL_MS } from "../src/model-gate-hook.mjs";
import { WAIT_ABORTED, DEFAULT_LEASE_MS, gateKey } from "../src/model-gate.mjs";

const KEY = gateKey("faux", "faux-1");
const LIMITS = { modelLimits: { "faux/faux-1": { maxConcurrency: 1 } } };
const readConfig = async () => LIMITS;

/** 桩 HookApi：conversationId / taskId / snapshot / getTask。 */
function stubApi({ conversationId, taskId = 1, agent = { model: { provider: "faux", modelId: "faux-1" } }, abortRequested = false }) {
  const isAborted = typeof abortRequested === "function" ? abortRequested : () => abortRequested;
  return {
    conversationId,
    taskId,
    agent,
    async snapshot(token, id) {
      // 只按 AgentDoc 的 kind 分支：其它（LiveDoc 等）在 hook 里不读。
      if ((token?.definition?.kind ?? token?.kind) === "pi.agent") return agent;
      return {};
    },
    async getTask() {
      return { abortRequested: isAborted() };
    },
  };
}

/** 给 promise 加超时（避免回归时测试挂死）。 */
function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`${label} 超时 ${ms}ms`)), ms)),
  ]);
}

const ctx = { abortSignal: undefined };

/** 从扩展里取 hook 处理器（by task name + handler name）。 */
function handlerOf(gate, taskName, name) {
  for (const h of gate.extension.hooks) {
    if (h.task === taskName && typeof h.handlers[name] === "function") return h.handlers[name];
  }
  throw new Error(`找不到 hook ${taskName}.${name}`);
}

test("AC-2：beforeRequest 取额度 → afterRun 归还；重复取额度幂等", async () => {
  const gate = createModelGateExtension({ readConfig });
  const api = stubApi({ conversationId: 7 });
  const beforeRequest = handlerOf(gate, "pi.generation", "beforeRequest");
  const afterRun = handlerOf(gate, "pi.generation", "afterRun");

  await beforeRequest({ messages: [] }, api, ctx);
  assert.equal(gate.gate.isHolder(KEY, "7"), true, "beforeRequest 取到额度");
  assert.equal(gate.gate.snapshot(KEY).holders.length, 1);

  // 同一会话再取一次（同轮内第 2 次请求）：幂等，仍只占 1 份。
  await beforeRequest({ messages: [] }, api, ctx);
  assert.equal(gate.gate.snapshot(KEY).holders.length, 1, "同一会话多次取额度只占 1 份");

  await afterRun({ reason: "answer" }, api, ctx);
  assert.equal(gate.gate.isHolder(KEY, "7"), false, "afterRun 归还额度");
  gate.close();
});

test("AC-5：租约心跳 —— 持续续租超过多个租约周期不被回收；失联后租约过期被回收", async () => {
  let clock = 1_000;
  const gate = createModelGateExtension({ readConfig, now: () => clock, leaseMs: 1_000 });
  // 探针说「活跃运行还在」→ reconcile 会续租。
  gate.attachLiveRunProbe(async () => true);
  const api = stubApi({ conversationId: 11 });
  const beforeRequest = handlerOf(gate, "pi.generation", "beforeRequest");
  await beforeRequest({ messages: [] }, api, ctx);
  assert.equal(gate.gate.isHolder(KEY, "11"), true);

  // 走过 5 个租约周期：每次推进半个租约 + reconcile（模拟心跳）→ 续租，不被回收。
  for (let i = 0; i < 10; i++) {
    clock += 500;
    await gate.reconcile();
    assert.equal(gate.gate.isHolder(KEY, "11"), true, `第 ${i + 1} 次心跳后仍持有（续租）`);
  }
  // 失联：探针说 run 没了（不再续租）→ reconcile 立刻归还（不等租约过期）。
  gate.attachLiveRunProbe(async () => false);
  await gate.reconcile();
  assert.equal(gate.gate.isHolder(KEY, "11"), false, "持有者失联后额度归还");
  gate.close();

  // 没有探针（纯租约口径）：续租停止 + 时间过期 → tick 回收。
  let clock2 = 1_000;
  const gate2 = createModelGateExtension({ readConfig, now: () => clock2, leaseMs: 1_000 });
  const api2 = stubApi({ conversationId: 12 });
  await handlerOf(gate2, "pi.generation", "beforeRequest")({ messages: [] }, api2, ctx);
  assert.equal(gate2.gate.isHolder(KEY, "12"), true);
  clock2 += 1_000; // 一个租约周期（不续租）
  assert.equal(gate2.gate.tick(), 1, "过期租约被回收");
  assert.equal(gate2.gate.isHolder(KEY, "12"), false, "失联持有者租约过期后额度空出");
  gate2.close();
});

test("AC-6：等待中被请求中止 → 放弃等待、不占额度（抛 WAIT_ABORTED）", async () => {
  const gate = createModelGateExtension({ readConfig, pollMs: 10 });
  const holderApi = stubApi({ conversationId: 20 });
  const beforeRequest = handlerOf(gate, "pi.generation", "beforeRequest");
  await beforeRequest({ messages: [] }, holderApi, ctx);
  assert.equal(gate.gate.isHolder(KEY, "20"), true, "20 持有额度");

  // 等待者：getTask 返回 abortRequested=true（被请求中止）。
  const abortedApi = stubApi({ conversationId: 21, abortRequested: true });
  await assert.rejects(
    () => beforeRequest({ messages: [] }, abortedApi, ctx),
    (error) => error.code === WAIT_ABORTED,
    "等待被中止时应抛 WAIT_ABORTED 放弃等待",
  );
  assert.equal(gate.gate.isHolder(KEY, "21"), false, "被中止的等待者不占额度");
  assert.equal(gate.gate.waitingKeyOf("21"), null, "被中止的等待者不再排队");
  assert.equal(gate.gate.snapshot(KEY).queued.length, 0, "队列里没有残留");
  gate.close();
});

test("AC-7：压缩 beforeCompact 走同一个闸门函数 —— 已有运行持有不额外占；空闲会话压缩单独占一份", async () => {
  const gate = createModelGateExtension({ readConfig });
  const beforeRequest = handlerOf(gate, "pi.generation", "beforeRequest");
  const beforeCompact = handlerOf(gate, "pi.compaction", "beforeCompact");

  // 1) 已有运行持有：压缩再取一次是幂等的（不额外占份）。
  const busyApi = stubApi({ conversationId: 30 });
  await beforeRequest({ messages: [] }, busyApi, ctx);
  await beforeCompact({ reason: "manual" }, busyApi, ctx);
  assert.equal(gate.gate.snapshot(KEY).holders.filter((h) => h.owner === "30").length, 1, "压缩不额外占额度");
  assert.equal(gate.gate.snapshot(KEY).holders.length, 1);

  // 2) 空闲会话上的压缩：单独占一份 —— 上限 1 已被 30 占着 → 会话 31 的压缩排队（同一闸门）。
  const idleApi = stubApi({ conversationId: 31 });
  const pending = beforeCompact({ reason: "manual" }, idleApi, ctx);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(gate.gate.waitingKeyOf("31"), KEY, "空闲会话压缩撞上限 → 排队（同一闸门）");

  // 30 放行后，31 的压缩立刻拿到额度。
  handlerOf(gate, "pi.generation", "afterRun")({}, busyApi, ctx);
  await pending;
  assert.equal(gate.gate.isHolder(KEY, "31"), true, "释放后 31 的压缩立刻拿到额度");
  gate.close();

  // 3) 复用口径的纯函数：有活跃 run → 压缩不额外占；空闲 → 单独占。
  assert.equal(compactionNeedsOwnQuota({ run: { taskId: 1 } }), false);
  assert.equal(compactionNeedsOwnQuota({}), true);
  assert.equal(compactionNeedsOwnQuota(undefined), true);
});

test("AC-9：未配置上限时 beforeRequest / beforeCompact 不排队、立即返回", async () => {
  const gate = createModelGateExtension({ readConfig: async () => ({ modelLimits: {} }) });
  const beforeRequest = handlerOf(gate, "pi.generation", "beforeRequest");
  const beforeCompact = handlerOf(gate, "pi.compaction", "beforeCompact");
  for (let i = 0; i < 20; i++) await beforeRequest({ messages: [] }, stubApi({ conversationId: 100 + i }), ctx);
  await beforeCompact({ reason: "manual" }, stubApi({ conversationId: 999 }), ctx);
  assert.deepEqual(gate.gate.queuedOwners(), [], "没有上限不产生任何排队");
  assert.deepEqual(gate.gate.snapshot(KEY), { limit: null, holders: [], queued: [] }, "账本为空");
  gate.close();
});

test("空值：读不到模型的会话不阻塞（返回 undefined 而不是抛错）", async () => {
  const gate = createModelGateExtension({ readConfig });
  const beforeRequest = handlerOf(gate, "pi.generation", "beforeRequest");
  const noModel = stubApi({ conversationId: 50, agent: {} });
  assert.equal(await beforeRequest({ messages: [] }, noModel, ctx), undefined);
  assert.equal(gate.gate.isHolder(KEY, "50"), false);
  gate.close();
});

// —— 票 #456 回归：排队等额度时目标模型变了 ——

test("AC-1：排队中换了目标模型 → 撤旧排队、用新 key 重新取（新模型不阻塞就立刻放行）", async () => {
  const gate = createModelGateExtension({ readConfig, pollMs: 10 });
  const holderApi = stubApi({ conversationId: 60 });
  await handlerOf(gate, "pi.generation", "beforeRequest")({ messages: [] }, holderApi, ctx);
  assert.equal(gate.gate.isHolder(KEY, "60"), true, "60 占着 faux/faux-1 的唯一一份额度");

  const waiterApi = stubApi({ conversationId: 61 });
  const pending = handlerOf(gate, "pi.generation", "beforeRequest")({ messages: [] }, waiterApi, ctx);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(gate.gate.waitingKeyOf("61"), KEY, "61 在旧 key 上排队");

  // 换模型：faux/faux-2 没有配上限（不阻塞）。
  waiterApi.agent.model = { provider: "faux", modelId: "faux-2" };
  const NEW_KEY = gateKey("faux", "faux-2");
  await withTimeout(pending, 2_000, "换模型后应立刻放行");
  const held = gate.holdingSnapshot().find((h) => h.owner === "61");
  assert.equal(held?.key, NEW_KEY, "拿额度用的 key 是新模型");
  assert.equal(gate.gate.isHolder(KEY, "61"), false, "没有占旧 key 的额度");
  assert.equal(gate.gate.waitingKeyOf("61"), null, "旧 key 上的排队已撤销");
  assert.equal(gate.gate.isHolder(KEY, "60"), true, "已在跑的持有者不受影响（不被抢占）");
  gate.close();
});

test("AC-2：排队中模型没变 → 继续按 FIFO 等原 key 的额度", async () => {
  const gate = createModelGateExtension({ readConfig, pollMs: 10 });
  const holderApi = stubApi({ conversationId: 62 });
  const afterRun = handlerOf(gate, "pi.generation", "afterRun");
  await handlerOf(gate, "pi.generation", "beforeRequest")({ messages: [] }, holderApi, ctx);

  const waiterApi = stubApi({ conversationId: 63 });
  const pending = handlerOf(gate, "pi.generation", "beforeRequest")({ messages: [] }, waiterApi, ctx);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(gate.gate.waitingKeyOf("63"), KEY, "模型没变 → 仍等原 key");
  assert.equal(gate.gate.isHolder(KEY, "63"), false, "等待期间不占额度");

  await afterRun({ reason: "answer" }, holderApi, ctx);
  await withTimeout(pending, 2_000, "额度释放后应立刻拿到");
  assert.equal(gate.gate.isHolder(KEY, "63"), true, "拿到的是原 key 的额度");
  gate.close();
});

test("AC-3：换模型后 afterRun 归还的是拿额度那个 key（旧 key 的额度不泄漏）", async () => {
  const gate = createModelGateExtension({ readConfig });
  const api = stubApi({ conversationId: 64 });
  await handlerOf(gate, "pi.generation", "beforeRequest")({ messages: [] }, api, ctx);
  assert.equal(gate.gate.isHolder(KEY, "64"), true, "先拿到旧 key 的额度");

  // 运行期间换成新模型：afterRun 现读到的是新模型，但归还必须用拿额度时的旧 key。
  api.agent.model = { provider: "faux", modelId: "faux-2" };
  await handlerOf(gate, "pi.generation", "afterRun")({ reason: "answer" }, api, ctx);
  assert.equal(gate.gate.isHolder(KEY, "64"), false, "旧 key 的额度已归还（不泄漏）");
  assert.equal(gate.gate.isHolder(gateKey("faux", "faux-2"), "64"), false, "没有把额度还到新 key 上");
  gate.close();
});

test("AC-5：排队期间换模型 + 被中止 → 仍抛 WAIT_ABORTED，且不占任何额度", async () => {
  let aborted = false;
  const gate = createModelGateExtension({ readConfig, pollMs: 10 });
  const holderApi = stubApi({ conversationId: 65 });
  await handlerOf(gate, "pi.generation", "beforeRequest")({ messages: [] }, holderApi, ctx);

  const waiterApi = stubApi({ conversationId: 66, abortRequested: () => aborted });
  const pending = handlerOf(gate, "pi.generation", "beforeRequest")({ messages: [] }, waiterApi, ctx);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(gate.gate.waitingKeyOf("66"), KEY);

  waiterApi.agent.model = { provider: "faux", modelId: "faux-2" };
  aborted = true;
  await assert.rejects(
    () => withTimeout(pending, 2_000, "中止应立刻结束等待"),
    (error) => error.code === WAIT_ABORTED,
    "换模型不影响中止语义：仍抛 WAIT_ABORTED",
  );
  assert.equal(gate.gate.isHolder(gateKey("faux", "faux-2"), "66"), false, "被中止的等待者不占额度");
  assert.equal(gate.gate.waitingKeyOf("66"), null, "被中止的等待者不再排队");
  gate.close();
});

test("导出常量：GATE_POLL_MS / DEFAULT_LEASE_MS 是正整数（等待轮询口径）", () => {
  assert.ok(Number.isInteger(GATE_POLL_MS) && GATE_POLL_MS > 0);
  assert.ok(Number.isInteger(DEFAULT_LEASE_MS) && DEFAULT_LEASE_MS > 0);
});

// —— 评审 finding F-1 回归：压缩不写 live.run，存活判据必须含 compaction ——

test("F-1：空闲会话压缩持有额度 —— reconcile（run 不在）不误回收，压缩结束才归还", async () => {
  const gate = createModelGateExtension({ readConfig });
  // 关键：attach 探针（旧测试的盲区）。探针按 F-1 修复后的契约返回 { run, compaction }。
  let busy = { run: false, compaction: false };
  gate.attachLiveRunProbe(async () => ({ ...busy }));

  const beforeCompact = handlerOf(gate, "pi.compaction", "beforeCompact");
  const idleApi = stubApi({ conversationId: 40 });
  await beforeCompact({ reason: "manual" }, idleApi, ctx);
  assert.equal(gate.gate.isHolder(KEY, "40"), true, "空闲会话压缩单独占一份");

  // 压缩进行中：live.run 不存在（压缩从不写 run），但 compactions 有它 → 不得误归还。
  busy = { run: false, compaction: true };
  for (let i = 0; i < 3; i++) await gate.reconcile();
  assert.equal(gate.gate.isHolder(KEY, "40"), true, "压缩期间对账不误归还（F-1 核心）");

  // 压缩结束：run 和 compaction 都没了 → 下一轮对账立刻归还（不等租约过期）。
  busy = { run: false, compaction: false };
  await gate.reconcile();
  assert.equal(gate.gate.isHolder(KEY, "40"), false, "压缩结束后额度归还");
  gate.close();
});

test("F-1：运行内压缩共享额度 —— afterRun 不因压缩未结束而提前丢失，压缩结束后归还", async () => {
  const gate = createModelGateExtension({ readConfig });
  let busy = { run: true, compaction: false };
  gate.attachLiveRunProbe(async () => ({ ...busy }));

  const beforeRequest = handlerOf(gate, "pi.generation", "beforeRequest");
  const beforeCompact = handlerOf(gate, "pi.compaction", "beforeCompact");
  const afterRun = handlerOf(gate, "pi.generation", "afterRun");
  const api = stubApi({ conversationId: 41 });

  await beforeRequest({ messages: [] }, api, ctx);
  await beforeCompact({ reason: "auto" }, api, ctx); // 幂等：不额外占
  assert.equal(gate.gate.snapshot(KEY).holders.length, 1);

  // generation 结束（afterRun），但压缩还在跑：共享的那份额度不能提前释放。
  busy = { run: false, compaction: true };
  await afterRun({}, api, ctx);
  assert.equal(gate.gate.isHolder(KEY, "41"), true, "压缩进行中：afterRun 不提前归还");

  // 压缩结束 → 对账归还。
  busy = { run: false, compaction: false };
  await gate.reconcile();
  assert.equal(gate.gate.isHolder(KEY, "41"), false, "压缩结束后归还");
  gate.close();
});

test("F-1：无压缩时 afterRun 仍立即归还（正常路径不劣化）", async () => {
  const gate = createModelGateExtension({ readConfig });
  gate.attachLiveRunProbe(async () => ({ run: false, compaction: false }));
  const api = stubApi({ conversationId: 42 });
  await handlerOf(gate, "pi.generation", "beforeRequest")({ messages: [] }, api, ctx);
  assert.equal(gate.gate.isHolder(KEY, "42"), true);
  await handlerOf(gate, "pi.generation", "afterRun")({}, api, ctx);
  assert.equal(gate.gate.isHolder(KEY, "42"), false, "无压缩时 afterRun 立即归还");
  gate.close();
});

// ── 票 #218：运行期新增并发上限时，已开跑的活跃运行补记入账本 ──────────

/** 桩 harness：scanConversations + snapshot(LiveDoc/AgentDoc)，供 adoptActiveRuns / rebuildFromDurable 用。 */
async function stubHarness(convs) {
  const { LiveDoc } = await import("@earendil-works/pi-durable");
  return {
    async commit(fn) {
      return fn({ scanConversations: async () => ({ items: convs.map((c) => ({ id: c.id })) }) });
    },
    async snapshot(token, id) {
      const conv = convs.find((c) => String(c.id) === String(id));
      if (!conv) return null;
      if (token === LiveDoc) return { run: conv.run ? { taskId: 1 } : undefined };
      return { model: conv.model };
    },
  };
}

test("#218：adoptActiveRuns 把新上限 key 的活跃运行补记入账本（不抢占、幂等）", async () => {
  const gate = createModelGateExtension({ readConfig: async () => ({ modelLimits: { "faux/faux-1": { maxConcurrency: 1 } } }) });
  const harness = await stubHarness([
    { id: 11, run: true, model: { provider: "faux", modelId: "faux-1" } },  // 活跃 → 补记
    { id: 12, run: false, model: { provider: "faux", modelId: "faux-1" } }, // 不活跃 → 不记
    { id: 13, run: true, model: { provider: "faux", modelId: "faux-2" } },  // 别的 key → 不记
  ]);

  const adopted = await gate.adoptActiveRuns(harness, {}, ["faux/faux-1"]);
  assert.deepEqual(adopted.map((a) => a.conversationId), ["11"], "只补记目标 key 的活跃运行");
  assert.equal(gate.gate.isHolder("faux/faux-1", "11"), true, "补记后计入占用");
  assert.equal(gate.gate.snapshot("faux/faux-1").limit, 1, "补记后上限落回配置值");
  assert.equal(gate.gate.isHolder("faux/faux-2", "13"), false, "非目标 key 不进账本");

  // 幂等：重复调用不重复记账。
  const again = await gate.adoptActiveRuns(harness, {}, ["faux/faux-1"]);
  assert.deepEqual(again, [], "已记账的会话不重复补记");
  assert.equal(gate.gate.snapshot("faux/faux-1").holders.length, 1);
  gate.close();
});

test("#218：补记不抢占——已持有者 + 补记者都保留，超出上限只让新会话排队", async () => {
  const gate = createModelGateExtension({ readConfig: async () => ({ modelLimits: { "faux/faux-1": { maxConcurrency: 1 } } }) });
  const harness = await stubHarness([
    { id: 21, run: true, model: { provider: "faux", modelId: "faux-1" } },
    { id: 22, run: true, model: { provider: "faux", modelId: "faux-1" } },
  ]);
  const adopted = await gate.adoptActiveRuns(harness, {}, ["faux/faux-1"]);
  assert.equal(adopted.length, 2, "两个活跃运行都补记（不抢占）");
  assert.equal(gate.gate.snapshot("faux/faux-1").limit, 1, "上限仍是配置值");
  // 新会话来取额度：占用 2 >= 上限 1 → 排队（issue 复现里第 3 个会话不再被放行）。
  const result = gate.gate.acquire("faux/faux-1", "newcomer", 1);
  assert.equal(result.granted, false, "占用已达上限 → 新会话排队");
  gate.close();
});

// ── 票 #219：上限键口径统一（配置来源 id ↔ 运行时 provider 实例 id） ──

test("#219 AC-3：配置键用来源 id（minimax-cn）、运行时实例是 minimax → 上限仍生效", async () => {
  const cfg = { modelLimits: { "minimax-cn/MiniMax-M2.7": { maxConcurrency: 2 } } };
  const gate = createModelGateExtension({
    readConfig: async () => cfg,
    sourceIdsOf: (provider) => (provider === "minimax" ? ["minimax", "minimax-cn"] : [provider]),
  });
  const beforeRequest = handlerOf(gate, "pi.generation", "beforeRequest");
  const mmKey = gateKey("minimax", "MiniMax-M2.7");

  // 前 2 个会话直接放行（上限 2）。
  await beforeRequest({ messages: [] }, stubApi({ conversationId: 60, agent: { model: { provider: "minimax", modelId: "MiniMax-M2.7" } } }), ctx);
  await beforeRequest({ messages: [] }, stubApi({ conversationId: 61, agent: { model: { provider: "minimax", modelId: "MiniMax-M2.7" } } }), ctx);
  assert.equal(gate.gate.snapshot(mmKey).holders.length, 2, "上限 2 内直接放行");

  // 第 3 个会话进入排队（上限真的生效，没有被当成未配置）。
  const pending = beforeRequest({ messages: [] }, stubApi({ conversationId: 62, agent: { model: { provider: "minimax", modelId: "MiniMax-M2.7" } } }), ctx);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(gate.gate.waitingKeyOf("62"), mmKey, "第 N+1 个会话排队（键口径统一后上限生效）");
  assert.equal(gate.gate.snapshot(mmKey).limit, 2);

  gate.gate.release(mmKey, "60");
  await pending;
  assert.equal(gate.gate.isHolder(mmKey, "62"), true, "额度释放后排队者放行");
  gate.close();
});

test("#219 AC-4：候选展开不影响未配置模型（无候选命中 → 不限、不排队）", async () => {
  const gate = createModelGateExtension({
    readConfig: async () => ({ modelLimits: { "minimax-cn/MiniMax-M2.7": { maxConcurrency: 1 } } }),
    sourceIdsOf: (provider) => (provider === "minimax" ? ["minimax", "minimax-cn"] : [provider]),
  });
  const beforeRequest = handlerOf(gate, "pi.generation", "beforeRequest");
  for (let i = 0; i < 10; i++) {
    await beforeRequest({ messages: [] }, stubApi({
      conversationId: 70 + i,
      agent: { model: { provider: "minimax", modelId: "other-model" } },
    }), ctx);
  }
  assert.deepEqual(gate.gate.queuedOwners(), [], "别的模型未配上限 → 不限并发");
  gate.close();
});
