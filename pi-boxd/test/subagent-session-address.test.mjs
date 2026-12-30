// 票 #60：按会话寻址 send/stop/status + 回流带会话标识（父 spec #58）。
//
// 覆盖：
// - AC-1：send 按会话标识指定目标会话；不指定时作用于该 Agent 的当前会话；
// - AC-2：stop 按会话标识只停指定会话；不指定时级联停止该 Agent 名下全部会话及其后代会话；
// - AC-3：status 按会话逐行列出（标识 + 忙闲），同名 Agent 的多个会话都在输出里；
// - AC-4：子 Agent 的回答回流文本带来源会话标识；
// - AC-5：「已回流答案」去重按会话算（同名多会话各自答复都能回流、不互吞）。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-subagent-address-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
await mkdir(join(root, "workspace"), { recursive: true });
await mkdir(join(root, "meta"), { recursive: true });

const { makeSubagentTool, Subagents, ReporterTask } = await import("../src/subagent-extension.mjs");
const { saveAgentFile } = await import("../src/agents.mjs");
const { ConversationMeta } = await import("../src/conversation-meta.mjs");
const { LiveDoc } = await import("@earendil-works/pi-durable");

test.after(async () => {
  await harness.close(context).catch(() => {});
  await mcpBridge.close().catch(() => {});
  await rm(root, { recursive: true, force: true });
});

const project = "address-tree";
const cwd = join(process.env.PI_BOX_WORKSPACE, project);
await mkdir(cwd, { recursive: true });
// 票 #156：定义存储在数据库；种子写入之前先绑定存储层。
const { initProvider } = await import("../src/model.mjs");
const { createHarness } = await import("../src/harness.mjs");
await initProvider();
const { harness, context, mcpBridge } = await createHarness();

await saveAgentFile(project, "lead", "project", { tools: ["read"], instructions: "第一层" });
await saveAgentFile(project, "web", "project", { tools: ["read"], instructions: "第二层" }, "lead/web");
await saveAgentFile(project, "seo", "project", { tools: ["read"], instructions: "第三层" }, "web/seo");

const meta = { project, actorType: "agent", actorName: "lead", agentPath: "lead", agentDepth: 1 };
const tool = makeSubagentTool(() => ({ name: "pi-box" }));

/**
 * 假 api：注册表 state 走与生产一致的 tx.doc(Subagents) 读写；LiveDoc 按会话给忙闲；
 * conversation(id) 记录被 abort 的会话。`subDocs` 是子会话自己的注册表（用于后代级联）。
 */
function fakeApi({ state, live = {}, subDocs = {}, conversationId = 44, firstChildId = 500 }) {
  const captured = { tasks: [], childIds: [], aborted: [] };
  let nextChildId = firstChildId;
  const docFor = (def, id) => {
    if (def === ConversationMeta) return id === conversationId ? meta : {};
    if (def === Subagents || def?.kind === "pibox.subagents") {
      return id === conversationId ? state : (subDocs[id] ?? { agents: {}, reporters: {} });
    }
    if (def === LiveDoc) return live[id] ?? {};
    return {};
  };
  const api = {
    conversationId,
    env: { cwd },
    snapshot: async (def, id) => structuredClone(docFor(def, id)),
    conversation: async (id) => ({ abort: async () => { captured.aborted.push(Number(id)); } }),
    commit: async (change) => change({
      doc: async (def, id) => docFor(def, id),
      entry: async () => null,
      createTask: async (definition, input) => {
        captured.tasks.push({ definition: definition.definition?.name ?? definition?.name, input });
        return 900 + captured.tasks.length;
      },
      createConversation: async () => {
        const id = nextChildId++;
        captured.childIds.push(id);
        return { id };
      },
    }),
  };
  return { api, captured };
}

/** 一个有两场会话的 Agent 注册表（当前会话是 #501）。 */
function twoSessionState() {
  return {
    agents: {
      web: {
        path: "web",
        current: 501,
        sessions: {
          500: { conversationId: 500, reported: [] },
          501: { conversationId: 501, reported: [] },
        },
      },
    },
    reporters: {},
  };
}

// ── AC-1：send 按会话标识寻址 ───────────────────────────────────────────────

test("AC-1：send 传 conversation → 发给指定会话（即使它不是当前会话）；不传 → 当前会话", async () => {
  const state = twoSessionState();
  const { api, captured } = fakeApi({ state });

  // 当前会话是 #501；显式指定 #500（非当前会话）
  const toOld = await tool.execute({ action: "send", name: "web", message: "给旧会话", conversation: 500 }, api, {});
  assert.match(toOld.output[0].text, /已发送给 web（会话 #500）/);
  assert.deepEqual(captured.tasks.at(-1).input, { name: "web", conversationId: 500, message: "给旧会话", followUp: false });
  assert.deepEqual(toOld.details, { name: "web", conversationId: 500 }, "details 里的会话标识应是这次寻址的会话");
  assert.equal(state.agents.web.current, 501, "send 不改变当前会话指针");

  // 不传 conversation → 当前会话 #501（与既有行为一致）
  const toCurrent = await tool.execute({ action: "send", name: "web", message: "给当前会话" }, api, {});
  assert.match(toCurrent.output[0].text, /已发送给 web（会话 #501）/);
  assert.deepEqual(captured.tasks.at(-1).input, { name: "web", conversationId: 501, message: "给当前会话", followUp: false });

  // followUp 语义照旧：true 排在当前回答后
  await tool.execute({ action: "send", name: "web", message: "排队", conversation: 500, followUp: true }, api, {});
  assert.deepEqual(captured.tasks.at(-1).input, { name: "web", conversationId: 500, message: "排队", followUp: true });
});

test("AC-1：send 指定的会话不存在 → 明确报错并列出可选的会话标识，不创建任务", async () => {
  const state = twoSessionState();
  const { api, captured } = fakeApi({ state });

  const result = await tool.execute({ action: "send", name: "web", message: "x", conversation: 999 }, api, {});
  const text = result.output[0].text;
  assert.match(text, /No conversation #999/);
  assert.match(text, /#500/, "报错里列出可选会话");
  assert.match(text, /#501/);
  assert.deepEqual(captured.tasks, [], "没找到会话不得创建任何任务");
});

test("AC-1：send 的会话标识必须是该 Agent 名下的（别的 Agent 的会话不算）", async () => {
  const state = {
    agents: {
      web: { path: "web", current: 501, sessions: { 501: { conversationId: 501, reported: [] } } },
      ops: { path: "ops", current: 700, sessions: { 700: { conversationId: 700, reported: [] } } },
    },
    reporters: {},
  };
  const { api, captured } = fakeApi({ state });
  const result = await tool.execute({ action: "send", name: "web", message: "x", conversation: 700 }, api, {});
  assert.match(result.output[0].text, /No conversation #700/);
  assert.deepEqual(captured.tasks, []);
});

// ── AC-2：stop 按会话标识寻址 ───────────────────────────────────────────────

test("AC-2：stop 传 conversation → 只停那一场会话，不动该 Agent 名下其它会话", async () => {
  const state = twoSessionState();
  const subDocs = { 500: { agents: {}, reporters: {} }, 501: { agents: {}, reporters: {} } };
  const live = { 500: { run: { id: 1 } }, 501: { run: { id: 2 } } };
  const { api, captured } = fakeApi({ state, live, subDocs });

  const result = await tool.execute({ action: "stop", name: "web", conversation: 500 }, api, {});
  assert.match(result.output[0].text, /已停止 web 的会话 #500/);
  assert.deepEqual(captured.aborted, [500], "只中止指定会话；#501 不受影响");
  assert.equal(state.agents.web.current, 501, "stop 不改变当前会话指针");
});

test("AC-2：stop 不传 conversation → 级联停止该 Agent 名下全部会话及其后代会话", async () => {
  const state = twoSessionState();
  const subDocs = {
    // 会话 #500 名下有一个后代 Agent（deep）正在跑
    500: { agents: { seo: { path: "web/seo", current: 800, sessions: { 800: { conversationId: 800, reported: [] } } } }, reporters: {} },
    501: { agents: {}, reporters: {} },
    800: { agents: {}, reporters: {} },
  };
  const live = { 800: { run: { id: 3 } }, 501: { run: { id: 2 } } };
  const { api, captured } = fakeApi({ state, live, subDocs });

  const result = await tool.execute({ action: "stop", name: "web" }, api, {});
  assert.match(result.output[0].text, /已停止 web/);
  // 两场会话都停（即使是空闲的也停）+ 后代里正在跑的 #800
  assert.deepEqual([...captured.aborted].sort((a, b) => a - b), [500, 501, 800]);
});

test("AC-2：stop 传的会话不存在 → 明确报错，不中止任何会话", async () => {
  const state = twoSessionState();
  const { api, captured } = fakeApi({ state, live: { 500: { run: { id: 1 } } } });
  const result = await tool.execute({ action: "stop", name: "web", conversation: 999 }, api, {});
  assert.match(result.output[0].text, /No conversation #999/);
  assert.deepEqual(captured.aborted, [], "没找到会话不得中止任何东西");
});

// ── AC-3：status 按会话逐行列出 ─────────────────────────────────────────────

test("AC-3：status 逐会话列出（标识 + 忙闲），同名 Agent 的多场会话都在输出里", async () => {
  const state = twoSessionState();
  const live = { 500: { run: { id: 1 } }, 501: {} };
  const { api } = fakeApi({ state, live });

  const result = await tool.execute({ action: "status", name: "web" }, api, {});
  const lines = result.output[0].text.split("\n");
  assert.equal(lines.length, 2, `两场会话应各占一行：\n${result.output[0].text}`);
  assert.match(result.output[0].text, /^web: 工作中（会话 #500）$/m);
  assert.match(result.output[0].text, /^web: 空闲（会话 #501）$/m);
  // 两行都是同一个 Agent 名（同名多会话），靠会话标识区分
  assert.ok(lines.every((line) => line.startsWith("web:")));
});

test("AC-3：status 传 conversation → 只看那一场会话", async () => {
  const state = twoSessionState();
  const live = { 500: { run: { id: 1 } }, 501: {} };
  const { api } = fakeApi({ state, live });

  const result = await tool.execute({ action: "status", name: "web", conversation: 500 }, api, {});
  assert.equal(result.output[0].text.trim(), "web: 工作中（会话 #500）");
  const unknown = await tool.execute({ action: "status", name: "web", conversation: 999 }, api, {});
  assert.match(unknown.output[0].text, /No conversation #999/);
});

// ── AC-4 / AC-5：回流文本带会话标识、去重按会话 ────────────────────────────

/** 假 runtime 的固定时钟（Harness now()）。 */
const FAKE_NOW = 1_700_000_000_000;

/**
 * 跑一次 ReporterTask 的 deliver + collect 两个阶段（假 runtime）：
 * deliver 投递并挂起（sleeping），collect 读结算信号并算出回流文本。
 * `answer` 是该会话给出的答复；`readSignalImpl` 可替换 collect 读到的信号（缺省为「已回答」）。
 * 返回 { sleeping, submitted, outcome }：sleeping 是 deliver 提交的睡眠状态，
 * submitted 是投递给子会话的草案（含 notify），outcome 是 collect 提交的 checkpoint（含回流文本）。
 */
async function deliverFor(conversationId, answer, state, reporterId = 1, readSignalImpl) {
  const { deliver, collect } = ReporterTask.definition.phases;
  let sleeping;
  let submitted;
  let outcome;
  const runtime = {
    conversationId: 44,
    taskId: reporterId,
    now: () => FAKE_NOW,
    // 票 #774：deliver 阶段会把进入排队的提交登记进双队列视图，
    // 所以要像真 TaskRuntime 那样提供 snapshot 与带 id 的 submit 返回值。
    // 这里 inbox 为空 → 投递未排队（空闲即 placed）→ 不做来源登记。
    snapshot: async () => ({ items: [] }),
    conversation: async () => ({
      submit: async (draft) => {
        submitted = draft;
        // 故意不返回 wait()：若回归到「phase 内 await submission.wait()」会直接报错。
        return { id: 900 };
      },
    }),
    // 上游的结算信号：缺省给「已回答」的值。
    readSignal: readSignalImpl ?? (async () => ({ kind: "value", value: { status: "done", type: "input", answer } })),
    // commit 不把返回值透出来：在假 commit 里接住它（就是下一步的 checkpoint）。
    commit: async (change) => {
      const next = await change({
        doc: async () => state,
        entry: async () => ({ model: [{ role: "assistant", content: [{ type: "text", text: "答案正文" }] }] }),
      });
      if (next?.status === "sleeping") sleeping = next;
      else if (next !== undefined) outcome = next;
    },
  };
  const reporter = {
    id: reporterId,
    input: { name: "web", conversationId, message: "go", followUp: false },
    state: { checkpoint: { phase: "deliver" } },
  };
  await deliver(reporter, runtime, {});
  reporter.state = { checkpoint: sleeping.checkpoint };
  await collect(reporter, runtime, {});
  return { sleeping, submitted, outcome };
}

test("AC-4/AC-5：回流文本带来源会话标识；同名两场会话各自答复都回流、不互吞", async () => {
  const state = {
    agents: {
      web: {
        path: "lead/web",
        current: 501,
        sessions: { 500: { conversationId: 500, reported: [] }, 501: { conversationId: 501, reported: [] } },
      },
    },
    reporters: {},
  };

  // 两场会话给出同一个答案字符串（去重若按 Agent 名算，后一场就会被吞掉）。
  const for500 = await deliverFor(500, "answer-same", state);
  assert.match(for500.outcome.checkpoint.report, /\[Agent web 回复（会话 #500）\] 答案正文/, "回流文本带来源会话标识 #500");
  const for501 = await deliverFor(501, "answer-same", state);
  assert.match(for501.outcome.checkpoint.report, /\[Agent web 回复（会话 #501）\] 答案正文/, "回流文本带来源会话标识 #501");
  // AC-5：同一答案字符串在两场会话里各自回流（去重按会话，不按 Agent 名）
  assert.deepEqual(state.agents.web.sessions["500"].reported, ["answer-same"]);
  assert.deepEqual(state.agents.web.sessions["501"].reported, ["answer-same"]);
  // 同一场会话收到重复答案 → 去重生效（不再回流）
  const again500 = await deliverFor(500, "answer-same", state);
  assert.equal(again500.outcome.checkpoint.report, undefined, "同一场会话的同一答案不重复回流");
  // 另一场会话再给新答案 → 仍然能回流
  const next501 = await deliverFor(501, "answer-new", state);
  assert.match(next501.outcome.checkpoint.report, /\[Agent web 回复（会话 #501）\] 答案正文/);
});

// ── 票 #524：notify + sleeping（park），等待不占 invocation ─────────────

test("AC-1/AC-2/AC-3：投递带 notify，任务睡在唯一 key 上且带 until（默认 2 小时）", async () => {
  const state = { agents: {}, reporters: {} };
  const one = await deliverFor(500, "answer-a", state, 11);
  const two = await deliverFor(501, "answer-b", state, 12);

  // AC-1：投递带 notify（结算时把信号投给本 reporter 任务），且不再靠 wait 阻塞——
  // deliver 阶段提交的是 sleeping 状态，不是 running。
  assert.equal(one.sleeping.status, "sleeping", "deliver 提交 sleeping（不占 invocation）");
  assert.deepEqual(one.submitted.notify, { taskId: 11, key: "answered-11" }, "notify 指向本任务与本次 key");
  assert.equal(one.submitted.requestId, "pibox-reporter:11", "requestId 仍按 reporter id（幂等不变）");

  // AC-2：key 按 reporter 任务一一对应，两个任务不共用 key。
  assert.deepEqual(two.submitted.notify, { taskId: 12, key: "answered-12" });
  assert.notEqual(one.submitted.notify.key, two.submitted.notify.key, "不同 reporter 的 key 不同");

  // AC-3：sleeping 带 until（默认常量 2 小时）+ 睡在 SubmissionSettled 的 key 上。
  assert.equal(one.sleeping.until, FAKE_NOW + 2 * 60 * 60 * 1000, "until = now + 默认 2 小时上限");
  assert.deepEqual(one.sleeping.signals, [{ signal: "pi.submission-settled", key: "answered-11" }]);
  // 票 #552：checkpoint 额外携带 deadline（等待上限时刻，hold 阶段沿用）。
  assert.deepEqual(
    one.sleeping.checkpoint,
    { phase: "collect", key: "answered-11", deadline: FAKE_NOW + 2 * 60 * 60 * 1000 },
    "醒来后进入 collect 读信号，deadline 存等待上限时刻",
  );
});

test("AC-3：PI_BOX_REPORTER_TIMEOUT_MS 覆盖 until；非法值显式报错，不静默退默认", async () => {
  process.env.PI_BOX_REPORTER_TIMEOUT_MS = "5000";
  try {
    const overridden = await deliverFor(600, "answer-ov", { agents: {}, reporters: {} }, 13);
    assert.equal(overridden.sleeping.until, FAKE_NOW + 5000, "until = now + 覆盖值");
  } finally {
    delete process.env.PI_BOX_REPORTER_TIMEOUT_MS;
  }
  // 非法值（例如写了 "2h"）必须报错——静默退回 2 小时会把配置错误藏起来。
  process.env.PI_BOX_REPORTER_TIMEOUT_MS = "2h";
  try {
    await assert.rejects(
      deliverFor(601, "answer-x", { agents: {}, reporters: {} }, 14),
      /PI_BOX_REPORTER_TIMEOUT_MS/,
      "非法值应显式报错，而不是隐式退默认",
    );
  } finally {
    delete process.env.PI_BOX_REPORTER_TIMEOUT_MS;
  }
});

test("AC-4：醒来的三种情况都有出路——expired → 等待超时，undefined → 等待结果丢失", async () => {
  const state = { agents: {}, reporters: {} };
  // expired（睡到 until 上限仍无回答；上游醒来时会把没值的 key 标 expired）→ 超时回流。
  const expired = await deliverFor(700, undefined, state, 21, async () => ({ kind: "expired" }));
  assert.equal(expired.outcome.status, "running", "expired 后进入 report phase，不挂死");
  assert.match(expired.outcome.checkpoint.report, /\[Agent web wait timed out \(conversation #700\)\]/);
  // undefined（既没值也没过期的兜底）→ 明确按失败回流，不静默丢。
  const lost = await deliverFor(701, undefined, state, 22, async () => undefined);
  assert.equal(lost.outcome.status, "running");
  assert.match(lost.outcome.checkpoint.report, /\[Agent web failed \(conversation #701\): wait result lost\]/);
});

// ── 票 #658：回流投递统一走 steer ──────────────────────────────────────────
// 判据：park（sleeping）的父会话永远给不出 final boundary，
// followUp 回流会卡死在 pi.inbox；steer 在 postTools boundary 被 place，
// park 被 signal 唤醒、工具返回后即进转录。

test("#658 AC-1：report 阶段回流以 whenBusy=steer 投递（不再用 followUp）", async () => {
  const { report } = ReporterTask.definition.phases;
  let submitted;
  const state = { agents: {}, reporters: { "7": { id: 7 } } };
  const runtime = {
    conversationId: 44,
    // 票 #774：report 阶段同样做来源登记（inbox 为空 → 未排队 → 不登记）。
    snapshot: async () => ({ items: [] }),
    conversation: async () => ({ submit: async (draft) => { submitted = draft; return { id: 901 }; } }),
    commit: async (change) => change({ doc: async () => state }),
  };
  await report(
    { id: 7, input: {}, state: { checkpoint: { phase: "report", report: "[Agent web 回复（会话 #500）] 回流正文" } } },
    runtime,
    {},
  );
  assert.equal(submitted.whenBusy, "steer", "回流必须走 steer（followUp 会卡死 park 会话）");
  assert.equal(submitted.type, "input");
  assert.equal(submitted.requestId, "pibox-report:7", "requestId 幂等口径不变");
  assert.equal(state.reporters["7"], undefined, "回流后 reporter 记账被清掉");
});
