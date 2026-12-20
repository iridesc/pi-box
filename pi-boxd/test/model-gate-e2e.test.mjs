// 票 #209 端到端：真实 Harness + faux 模型，验证模型并发闸门接线。
//
// 覆盖：
// - AC-2：beforeRequest 取额度、afterRun 还额度；
// - AC-3：额度满时排队，前一运行结束后队首自动开跑（无需再操作）；
// - AC-4：正常回答 / 失败 / 中止三条结束路径都归还额度；
// - AC-6：等待中被中止 → 放弃等待、中止正常生效；
// - AC-7：压缩走同一个闸门函数（beforeCompact）；
// - AC-8：重启后账本按 durable 活跃运行重建；超出上限不中止，新会话排队；
// - AC-9：未配置上限时不排队（全部立刻开跑）。
//
// 隔离：数据目录/MCP 配置/工作区全部 mkdtemp 临时目录（pi-box-runtime-guard），
// 不碰生产 /home/agent/.pi-boxd、不监听端口。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-model-gate-e2e-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
process.env.PI_BOX_USER_SKILLS_DIR = join(root, "skills-user");
process.env.PI_BOX_BUILTIN_SKILLS_DIR = join(root, "skills-builtin");
process.env.PI_BOX_MCP_CONFIG = join(root, "mcp.json");
process.env.PI_BOX_FAUX_TOKENS_PER_SEC = "1000000";
// 手动压缩的可压缩阈值调小（默认 8000 tokens）：e2e 用短对话就能触发压缩。
process.env.PI_BOX_COMPACT_KEEP_TOKENS = "200";
await mkdir(process.env.PI_BOX_WORKSPACE, { recursive: true });
await mkdir(process.env.PI_BOX_META_DIR, { recursive: true });
await writeFile(process.env.PI_BOX_MCP_CONFIG, JSON.stringify({ mcpServers: {} }));

// 强制隔离断言：任何路径落在生产数据目录内都拒绝执行。
if (process.env.PI_BOXD_DATA_DIR.includes("/home/agent/.pi-boxd")) {
  throw new Error("测试拒绝使用生产数据目录 /home/agent/.pi-boxd");
}

const { initProvider, getFaux, models } = await import("../src/model.mjs");
const { createHarness, ensureProjectConversations, syncAllConfig } = await import("../src/harness.mjs");
const { saveConfig } = await import("../src/io.mjs");
const { fauxAssistantMessage } = await import("@earendil-works/pi-ai/providers/faux");
const { LiveDoc } = await import("@earendil-works/pi-durable");

/** 先把配置写成「faux/faux-1 上限 N」；limits 传 {} 就是「不限」。 */
async function setLimits(limits) {
  await saveConfig({
    version: 4,
    defaultModel: { provider: "faux", modelId: "faux-1" },
    providers: { faux: {} },
    modelLimits: limits,
  });
}
await setLimits({ "faux/faux-1": { maxConcurrency: 1 } });

await initProvider();
const faux = getFaux();

// 「挂住」的模型请求：把 faux 的 streamSimple 包一层，遇到 gate=hold 的响应就先挂住，
// 直到测试显式放行。这样能把一轮运行钉在「持有额度」的状态，便于观察排队。
const heldGates = [];
const originalStreamSimple = models.streamSimple.bind(models);
models.streamSimple = (model, context, options) => {
  const gate = heldGates.shift();
  if (!gate) return originalStreamSimple(model, context, options);
  const outer = originalStreamSimple(model, context, options);
  // 挂起期间同时尊重 abort 信号：被中止的流立刻放行（否则中止会永远等不到这个流结束）。
  const aborted = new Promise((resolve) => {
    const signal = options?.signal;
    if (!signal) return;
    if (signal.aborted) return resolve();
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
  return {
    [Symbol.asyncIterator]: () => {
      const inner = outer[Symbol.asyncIterator]();
      return {
        async next() {
          await Promise.race([gate.promise, aborted]);
          return inner.next();
        },
      };
    },
    result: () => outer.result(),
  };
};
/** 造一个「挂住」的闸门：返回 { promise, release }。 */
function holdNext() {
  let release;
  const promise = new Promise((resolve) => { release = resolve; });
  const entry = { promise, release, released: false };
  heldGates.push(entry);
  return {
    ...entry,
    release: () => { entry.released = true; release(); },
  };
}

const runtime = await createHarness();
const { harness, context, mcpBridge, modelGate } = runtime;
await ensureProjectConversations(harness);
await syncAllConfig(harness);
harness.resume();

test.after(async () => {
  modelGate?.close();
  try { await harness.close(context); } catch { /* 已关闭 */ }
  try { await mcpBridge.close(); } catch { /* 已关闭 */ }
  await rm(root, { recursive: true, force: true });
});

let seq = 0;
/** 建一个一次性会话（模型 faux/faux-1）。 */
async function newConversation() {
  seq += 1;
  const conv = await harness.createConversation(
    {
      ownership: { kind: "ownerless" },
      agent: {
        model: { provider: "faux", modelId: "faux-1" },
        instructions: `并发闸门端到端测试会话 ${seq}。`,
        tools: [],
        cwd: process.env.PI_BOX_WORKSPACE,
      },
    },
    context,
  );
  return String(conv.id);
}

async function startRun(conversationId, content = "跑一轮") {
  const handle = await harness.conversation(Number(conversationId), context);
  return handle.submit({ type: "input", content }, context);
}

async function waitFor(predicate, label, { timeout = 30_000, interval = 20 } = {}) {
  const deadline = Date.now() + timeout;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) throw new Error(`等待超时：${label}`);
    await new Promise((r) => setTimeout(r, interval));
  }
}

test("AC-2 / AC-3：上限 1 → 第二个运行排队，第一个回答完成后自动开跑", async () => {
  await setLimits({ "faux/faux-1": { maxConcurrency: 1 } });
  const conv1 = await newConversation();
  const conv2 = await newConversation();

  // conv1 的模型请求挂住 → 额度一直被持有。
  const hold = holdNext();
  faux.setResponses([
    fauxAssistantMessage("c1 完成了"),
    fauxAssistantMessage("c2 完成了"),
  ]);
  const sub1 = await startRun(conv1);
  await waitFor(() => modelGate.gate.isHolder("faux/faux-1", conv1), "conv1 持有额度");

  // conv2 进来：上限 1 已满 → 进 FIFO 队列（等待期间不占额度）。
  const sub2 = await startRun(conv2);
  await waitFor(() => modelGate.isQueued(conv2), "conv2 排队等额度");
  assert.equal(modelGate.gate.isHolder("faux/faux-1", conv2), false, "排队期间不占额度");
  assert.equal(modelGate.gate.snapshot("faux/faux-1").holders.length, 1, "同时只有一个持有者");

  // conv1 放行 → 完成 → afterRun 归还 → conv2 自动拿到额度并完成。
  hold.release();
  const settled1 = await sub1.wait(context);
  assert.equal(settled1.status, "done", "conv1 正常完成");
  const settled2 = await sub2.wait(context);
  assert.equal(settled2.status, "done", "conv2 拿到额度后自动完成（无需再操作）");
  await waitFor(() => !modelGate.gate.isHolder("faux/faux-1", conv2), "conv2 完成后归还");
});

test("AC-4：正常回答结束 → 额度归还（afterRun）", async () => {
  await setLimits({ "faux/faux-1": { maxConcurrency: 1 } });
  const conv = await newConversation();
  faux.setResponses([fauxAssistantMessage("答完了")]);
  const sub = await startRun(conv);
  const settled = await sub.wait(context);
  assert.equal(settled.status, "done");
  await waitFor(() => !modelGate.gate.isHolder("faux/faux-1", conv), "正常回答后额度归还");
});

test("AC-4：失败结束 → 额度归还（不走 afterRun 的路径）", async () => {
  await setLimits({ "faux/faux-1": { maxConcurrency: 1 } });
  const conv = await newConversation();
  // 不可重试错误（鉴权）→ 立刻失败。
  faux.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "invalid api key: 401" })]);
  const sub = await startRun(conv);
  const settled = await sub.wait(context);
  assert.notEqual(settled.status, "done", "失败结束");
  await waitFor(() => !modelGate.gate.isHolder("faux/faux-1", conv), "失败后额度归还");
});

test("AC-4：中止结束 → 额度立刻可被下一个等待者使用（不等租约过期）", async () => {
  await setLimits({ "faux/faux-1": { maxConcurrency: 1 } });
  const conv1 = await newConversation();
  const conv2 = await newConversation();
  // 两个会话的模型请求都挂住：conv1 的挂住是「占用」，conv2 的挂住让「拿到额度」可观察。
  const hold1 = holdNext();
  const hold2 = holdNext();
  faux.setResponses([fauxAssistantMessage("c1 完"), fauxAssistantMessage("c2 跑完了")]);

  const sub1 = await startRun(conv1);
  await waitFor(() => modelGate.gate.isHolder("faux/faux-1", conv1), "conv1 持有");
  await waitFor(async () => Boolean((await harness.snapshot(LiveDoc, Number(conv1), context))?.run?.taskId), "conv1 有活跃运行");
  const sub2 = await startRun(conv2);
  await waitFor(() => modelGate.isQueued(conv2), "conv2 排队");

  const live = await harness.snapshot(LiveDoc, Number(conv1), context);
  await harness.abortTask(live.run.taskId, context);
  // 中止后立刻（不需要等 30s 租约过期）额度给到 conv2。
  await waitFor(() => modelGate.gate.isHolder("faux/faux-1", conv2), "中止后 conv2 立刻拿到额度");
  hold2.release();
  const settled2 = await sub2.wait(context);
  assert.equal(settled2.status, "done");
  hold1.release();
  await sub1.wait(context).catch(() => {});
});

test("AC-6：等待中被中止 → 放弃等待、中止生效（不会卡在排队里）", async () => {
  await setLimits({ "faux/faux-1": { maxConcurrency: 1 } });
  const holder = await newConversation();
  const waiter = await newConversation();
  const hold = holdNext();
  faux.setResponses([fauxAssistantMessage("holder 完"), fauxAssistantMessage("waiter 完")]);

  const holderSub = await startRun(holder);
  await waitFor(() => modelGate.gate.isHolder("faux/faux-1", holder), "holder 持有");
  const waiterSub = await startRun(waiter);
  await waitFor(() => modelGate.isQueued(waiter), "waiter 排队");
  await waitFor(async () => Boolean((await harness.snapshot(LiveDoc, Number(waiter), context))?.run?.taskId), "waiter 有活跃运行");

  // 请求中止正在排队的会话。
  const waiterLive = await harness.snapshot(LiveDoc, Number(waiter), context);
  await harness.abortTask(waiterLive.run.taskId, context);
  // 等待被放弃：不再排队、不占额度。
  await waitFor(() => !modelGate.isQueued(waiter), "waiter 放弃排队");
  assert.equal(modelGate.gate.isHolder("faux/faux-1", waiter), false, "被中止的等待者不占额度");
  const settledWaiter = await waiterSub.wait(context).catch(() => ({ status: "aborted" }));
  assert.notEqual(settledWaiter.status, "done", "被中止的等待不会正常完成");

  // 持有者放行 → 正常结束 → 额度归还。
  hold.release();
  await holderSub.wait(context).catch(() => {});
  await waitFor(() => !modelGate.gate.isHolder("faux/faux-1", holder), "holder 归还");
});

test("AC-9：未配置上限时不排队（多个会话立刻并行）", async () => {
  await setLimits({});
  const convs = await Promise.all([newConversation(), newConversation(), newConversation()]);
  faux.setResponses([fauxAssistantMessage("a"), fauxAssistantMessage("b"), fauxAssistantMessage("c")]);
  const subs = [];
  for (const conv of convs) subs.push(await startRun(conv));
  const settled = await Promise.all(subs.map((sub) => sub.wait(context)));
  assert.deepEqual(settled.map((s) => s.status), ["done", "done", "done"], "不限并发时全部正常完成");
  assert.deepEqual(modelGate.gate.queuedOwners(), [], "没有排队的人");
});

test("AC-8：重启后按 durable 活跃运行重建账本（活跃运行计入占用；超出上限不中止但要排队）", async () => {
  await setLimits({ "faux/faux-1": { maxConcurrency: 1 } });
  const active = await newConversation();
  const hold = holdNext();
  faux.setResponses([fauxAssistantMessage("活跃运行完"), fauxAssistantMessage("新会话完")]);
  const activeSub = await startRun(active);
  await waitFor(() => modelGate.gate.isHolder("faux/faux-1", active), "活跃运行占用额度");

  // 模拟重启：新建一个空的闸门（内存账本清空），按 durable 活跃运行重建。
  const { createModelGateExtension } = await import("../src/model-gate-hook.mjs");
  const fresh = createModelGateExtension({ readConfig: async () => ({ modelLimits: { "faux/faux-1": { maxConcurrency: 1 } } }) });
  const rebuilt = await fresh.rebuildFromDurable(harness, context);
  const found = rebuilt.find((item) => item.conversationId === active);
  assert.ok(found, "重建出来的账本里包含活跃运行");
  assert.equal(found.key, "faux/faux-1");
  assert.equal(fresh.gate.isHolder("faux/faux-1", active), true, "活跃运行计入占用");

  // 超出上限不强行中止，但新会话要排队到占用降下来为止。
  const result = fresh.gate.acquire("faux/faux-1", "newcomer", 1);
  assert.equal(result.granted, false, "占用已满 → 新会话排队");
  assert.equal(fresh.gate.isHolder("faux/faux-1", active), true, "超出上限的部分不强行中止");

  // 收尾：放行活跃运行。
  hold.release();
  await activeSub.wait(context).catch(() => {});
  fresh.close();
});

test("AC-7：压缩走同一闸门函数（beforeCompact 接在同一个 waitForQuota 上）", async () => {
  // 静态断言：闸门扩展注册了 CompactionTask 的 beforeCompact 钩子，且走的是同一个 waitForQuota。
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(new URL("../src/model-gate-hook.mjs", import.meta.url), "utf-8");
  assert.match(source, /hook\(CompactionTask, \{[\s\S]*?beforeCompact/);
  assert.match(source, /beforeCompact[\s\S]*?await waitForQuota\(/);
});

test("AC-10：状态快照能区分排队等额度的会话（queued）与 running / waiting-tool / idle", async () => {
  // 纯函数口径：queued 是独立的一档状态，优先级高于 running（它抢了「最活跃」的代表权）。
  const { deriveAgentStatus, aggregateActorStatus } = await import("../src/harness.mjs");
  assert.equal(deriveAgentStatus(undefined), "idle");
  assert.equal(deriveAgentStatus({ run: {} }), "running");
  assert.equal(deriveAgentStatus({ run: {}, tools: [{ status: "done" }] }), "waiting-tool");
  assert.equal(deriveAgentStatus({ run: {}, tools: [{ status: "running" }] }), "running");
  assert.equal(deriveAgentStatus({ run: {} }, { queued: true }), "queued", "排队中的会话有独立状态值 queued");
  assert.equal(deriveAgentStatus({ run: {}, tools: [{ status: "running" }] }, { queued: true }), "queued", "排队优先于 running");

  // 聚合：排队中的会话在左栏仍是「最活跃」的代表。
  const { assistant } = aggregateActorStatus([
    { id: "1", actorType: "assistant", actorName: "助理", status: "running" },
    { id: "2", actorType: "assistant", actorName: "助理", status: "queued" },
    { id: "3", actorType: "assistant", actorName: "助理", status: "idle" },
  ]);
  assert.equal(assistant.status, "queued");

  // 端到端：真实快照里，排队等额度的会话 status === "queued"；拿到额度后回落 runnning→idle。
  await setLimits({ "faux/faux-1": { maxConcurrency: 1 } });
  const { boxSnapshot } = await import("../src/harness.mjs");
  const holderConv = await newConversation();
  const waiterConv = await newConversation();
  const hold = holdNext();
  faux.setResponses([fauxAssistantMessage("holder 完"), fauxAssistantMessage("waiter 完")]);
  const holderSub = await startRun(holderConv);
  await waitFor(() => modelGate.gate.isHolder("faux/faux-1", holderConv), "holder 持有额度");
  const waiterSub = await startRun(waiterConv);
  await waitFor(() => modelGate.isQueued(waiterConv), "waiter 排队");

  const snap = await boxSnapshot(harness);
  const waiterEntry = snap.conversations.find((c) => c.id === waiterConv);
  const holderEntry = snap.conversations.find((c) => c.id === holderConv);
  assert.equal(waiterEntry?.status, "queued", "排队中的会话在快照里是 queued");
  assert.equal(holderEntry?.status, "running", "持有额度的会话是 running");
  assert.notEqual(waiterEntry.status, "running");
  assert.notEqual(waiterEntry.status, "idle");

  hold.release();
  await holderSub.wait(context);
  await waiterSub.wait(context);
  await waitFor(async () => {
    const after = await boxSnapshot(harness);
    return after.conversations.find((c) => c.id === waiterConv)?.status === "idle";
  }, "完成后回落 idle");
});

// —— 评审 finding F-1 回归（端到端）：空闲会话压缩期间额度不释放 ——
//
// 背景：pi-durable 的 LiveDoc.run 只被 pi.generation 持有，压缩从不写 live.run；
// 修复前 reconcile 只看 live.run，会把空闲压缩的额度在 ≤200ms 内误归还。
// 这里真实驱动一次手动压缩（conversation.compact）并挂住它的模型调用，
// 断言压缩期间额度一直被占（对账不误还、新会话排队），压缩结束后归还。
test("F-1（e2e）：空闲会话压缩期间额度不释放，压缩结束后归还", async () => {
  await setLimits({ "faux/faux-1": { maxConcurrency: 2 } });

  // 1) 先给「压缩会话」造出可压缩的上下文（两轮短对话），然后闲置。
  const contentConv = await newConversation();
  faux.setResponses([
    fauxAssistantMessage("你好"),
    fauxAssistantMessage("收到"),
    fauxAssistantMessage("明白"),
  ]);
  await (await startRun(contentConv, "你好")).wait(context);
  await (await startRun(contentConv, "大段内容 " + "压缩测试内容 ".repeat(300))).wait(context);
  await waitFor(async () => {
    const live = await harness.snapshot(LiveDoc, Number(contentConv), context);
    return !live?.run;
  }, "压缩会话闲置");

  // 2) holder 会话持住 1/2 额度（generation 模型调用挂住）。
  const holderConv = await newConversation();
  const hold = holdNext();
  faux.setResponses([
    fauxAssistantMessage("holder 的摘要"), // 压缩摘要（先被消费，见下）
    fauxAssistantMessage("holder 完"),
    fauxAssistantMessage("waiter 完"),
  ]);
  const holderSub = await startRun(holderConv, "占住额度");
  await waitFor(() => modelGate.gate.isHolder("faux/faux-1", holderConv), "holder 持有额度");

  // 3) 挂住压缩的模型调用（completeSimple 是压缩 summarize 用的入口）。
  const originalCompleteSimple = models.completeSimple.bind(models);
  let releaseCompaction;
  const compactionGate = new Promise((resolve) => { releaseCompaction = resolve; });
  let compactionCalled = false;
  models.completeSimple = async (model, context, options) => {
    compactionCalled = true;
    await compactionGate;
    // 挂起期间不让内部 streamSimple 误消费 generation 的挂住闸门。
    const saved = models.streamSimple;
    models.streamSimple = originalStreamSimple;
    try { return await originalCompleteSimple(model, context, options); }
    finally { models.streamSimple = saved; }
  };

  // 4) 空闲会话上触发手动压缩 → beforeCompact 取到第二份额度 → 摘要调用挂住。
  const contentHandle = await harness.conversation(Number(contentConv), context);
  await contentHandle.compact("请压缩", context);
  await waitFor(() => compactionCalled, "压缩的模型调用发生");
  await waitFor(() => modelGate.gate.isHolder("faux/faux-1", contentConv), "压缩持有额度");

  // 5) 核心断言（F-1）：该会话没有 live.run（压缩不写 run），但额度必须一直被占。
  const liveMid = await harness.snapshot(LiveDoc, Number(contentConv), context);
  assert.equal(Boolean(liveMid?.run), false, "压缩会话没有 generation 运行（压缩不写 live.run）");
  assert.ok((liveMid?.compactions?.length ?? 0) > 0, "durable 里压缩任务活跃（compactions 有记录）");
  for (let i = 0; i < 5; i++) {
    await modelGate.reconcile(); // 修复前：run=false → 误归还
    assert.equal(modelGate.gate.isHolder("faux/faux-1", contentConv), true, `第 ${i + 1} 次对账后压缩额度仍被占用`);
  }

  // 6) 额度确实被占满：第三个会话的运行要排队。
  const waiterConv = await newConversation();
  const waiterSub = await startRun(waiterConv, "排队");
  await waitFor(() => modelGate.isQueued(waiterConv), "压缩占着额度 → 新会话排队");

  // 7) 压缩结束 → 额度归还 → 排队者自动开跑；holder 放行 → 全部正常完成。
  releaseCompaction();
  await waitFor(() => !modelGate.gate.isHolder("faux/faux-1", contentConv), "压缩结束后额度归还");
  // waiter 离开队列即证明额度自动放行到它（faux 极快，isHolder 窗口可能小于轮询间隔，
  // 所以判「离队」而不是判「持有」；真正的完成由 sub.wait 判定）。
  await waitFor(() => !modelGate.isQueued(waiterConv), "归还后 waiter 离队自动开跑");
  hold.release();
  const settledWaiter = await waiterSub.wait(context);
  assert.equal(settledWaiter.status, "done", "waiter 拿到额度后自动完成");
  const settledHolder = await holderSub.wait(context);
  assert.equal(settledHolder.status, "done");
  models.completeSimple = originalCompleteSimple;
});

test("#218：运行期新增并发上限 → 已开跑的会话补记入账本（不抢占、只记账；新会话按新上限排队）", async () => {
  // 复现 issue #218：无上限时两个会话开跑（都持有模型请求），
  // 然后运行期把该模型上限保存为 1（不重启）。
  await setLimits({});
  const conv1 = await newConversation();
  const conv2 = await newConversation();
  const hold1 = holdNext();
  const hold2 = holdNext();
  faux.setResponses([
    fauxAssistantMessage("c1 完"),
    fauxAssistantMessage("c2 完"),
    fauxAssistantMessage("c3 完"),
  ]);
  const sub1 = await startRun(conv1);
  await waitFor(async () => Boolean((await harness.snapshot(LiveDoc, Number(conv1), context))?.run?.taskId), "conv1 有活跃运行");
  const sub2 = await startRun(conv2);
  await waitFor(async () => Boolean((await harness.snapshot(LiveDoc, Number(conv2), context))?.run?.taskId), "conv2 有活跃运行");

  // 运行期保存上限 1（不重启）+ 补记入账本（与 /api/settings 保存路径同一动作）。
  await setLimits({ "faux/faux-1": { maxConcurrency: 1 } });
  const adopted = await modelGate.adoptActiveRuns(harness, context, ["faux/faux-1"]);
  assert.equal(adopted.length, 2, "两个已开跑的会话都补记入账本（不抢占）");
  assert.equal(modelGate.gate.snapshot("faux/faux-1").limit, 1, "上限落回配置值");
  assert.equal(modelGate.gate.isHolder("faux/faux-1", conv1), true, "conv1 计入占用");
  assert.equal(modelGate.gate.isHolder("faux/faux-1", conv2), true, "conv2 计入占用");

  // 第三个会话不再被放行：占用 2 已达上限 1 → 排队（修复前它会被放行到模型端）。
  const conv3 = await newConversation();
  const sub3 = await startRun(conv3);
  await waitFor(() => modelGate.isQueued(conv3), "第 3 个会话按新上限排队");

  // 放行两个旧持有者 → 排队者自动开跑并完成（不抢占的旧运行自然退场）。
  hold1.release();
  hold2.release();
  const settled1 = await sub1.wait(context);
  const settled2 = await sub2.wait(context);
  assert.equal(settled1.status, "done");
  assert.equal(settled2.status, "done");
  await waitFor(() => !modelGate.isQueued(conv3), "占用降下来后 conv3 离队开跑");
  const settled3 = await sub3.wait(context);
  assert.equal(settled3.status, "done", "conv3 排队后正常完成");
});
