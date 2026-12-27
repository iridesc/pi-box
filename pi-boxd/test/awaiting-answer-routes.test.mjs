// 票 #650 单测（AC-6）：人的两条动作路径的路由分支。
// - AC-2：POST /api/send 在「该会话有等待人工槽」时同时投 {kind:"text"} signal；
//         无槽时行为完全不变（不投 signal、响应不多字段）。
// - AC-3：投递失败（not_found/closed/invalid）不假装成功——send 响应带出上游结果、
//         答题路由按结果报非 2xx；槽位已不在 → 明确 404。
// - AC-4：duplicate（人重复答/值已存）不当成错误，照常 200。
//
// 沿用既有路由单测 seam：假 harness + 假响应对象 + 临时数据目录
// （同 conversation-human-intervened.test.mjs），不依赖真实模型、不监听端口。
import test from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { createIsolatedTestEnv } from "./helpers/isolated-env.mjs";

const root = createIsolatedTestEnv("pibox-awaiting-answer-routes-");

const { AwaitingHumanSignal } = await import("../src/awaiting-tools.mjs");
const { conversationRoutes } = await import("../src/routes-conversation.mjs");

/** 一个 park 在 AwaitingHumanSignal 上的举手工具任务（形状对齐 harness.inspect）。 */
function awaitingTask({ conversationId = 7, taskId = 55, requestId = "req-1" } = {}) {
  return {
    record: {
      id: taskId,
      kind: "pi.tool",
      conversationId,
      state: {
        status: "sleeping",
        checkpoint: { phase: "parked", arguments: {}, replay: "safe", checkpoint: { requestId } },
        signals: [AwaitingHumanSignal.key(requestId)],
      },
    },
  };
}

/**
 * 假 harness：metas 决定会话存在性；tasks 进 inspect；
 * signalResults 按 key 决定上游 signal() 的返回（缺省 "delivered"）。
 */
function fakeHarness({ metas = { 7: {} }, tasks = [], signalResults = {} } = {}) {
  const state = { submits: [], signals: [] };
  return {
    state,
    async conversation(id) {
      if (!metas[Number(id)]) return undefined;
      return {
        id: Number(id),
        async submit(input) {
          state.submits.push(input);
          return { id: 901, wait: async () => {} };
        },
      };
    },
    async snapshot() { return null; },
    async commit(fn) {
      return fn({ async doc() { return {}; } });
    },
    async inspect() { return { tasks }; },
    async signal(taskId, token, key, value) {
      state.signals.push({ taskId, token, key, value });
      return signalResults[key] ?? "delivered";
    },
  };
}

function mockRes() {
  return {
    status: null, body: "", ended: false,
    writeHead(code) { this.status = code; return this; },
    end(chunk) { if (chunk !== undefined) this.body += chunk; this.ended = true; return this; },
    json() { return JSON.parse(this.body); },
  };
}

async function post(harness, path, body) {
  const res = mockRes();
  const req = { url: path, headers: { host: "localhost" } };
  req[Symbol.asyncIterator] = async function* () { yield JSON.stringify(body); };
  const conversationRoutesInjected = conversationRoutes({ harness, context: {} });
  await conversationRoutesInjected[path].handler(req, res);
  return res;
}

/** 静音 console.error（AC-3 失败分支会留日志），跑完恢复。 */
async function silentErrors(fn) {
  const original = console.error;
  console.error = () => {};
  try { return await fn(); } finally { console.error = original; }
}

test.after(() => rm(root, { recursive: true, force: true }));

// ── AC-2：/api/send 有槽 → 同时投 text signal ──────────────────────────────

test("AC-2a：会话有等待人工槽 → submit 之外同时投 {kind:text} signal，响应带 awaitingSignal", async () => {
  const harness = fakeHarness({ tasks: [awaitingTask()] });
  const res = await post(harness, "/api/send", { conversationId: 7, content: "先等等" });
  assert.equal(res.status, 200);
  assert.equal(res.json().ok, true);
  assert.equal(res.json().awaitingSignal, "delivered");
  assert.equal(harness.state.submits.length, 1, "消息本身照常提交");
  assert.equal(harness.state.signals.length, 1, "有槽必须投一次 signal");
  const [signal] = harness.state.signals;
  assert.equal(signal.taskId, 55);
  assert.equal(signal.token, AwaitingHumanSignal);
  assert.equal(signal.key, "req-1");
  assert.deepEqual(signal.value, { kind: "text", value: "先等等" });
});

test("AC-2b：会话没有等待人工槽 → 不投 signal、响应与改动前完全一致", async () => {
  const harness = fakeHarness({ tasks: [] });
  const res = await post(harness, "/api/send", { conversationId: 7, content: "普通消息" });
  assert.equal(res.status, 200);
  assert.deepEqual(res.json(), { ok: true, submissionId: "901" }, "无槽时不得多出 awaitingSignal 字段");
  assert.equal(harness.state.signals.length, 0, "无槽不得投 signal");
  assert.equal(harness.state.submits.length, 1);
});

test("AC-2c：槽属于别的会话 → 本会话发送不受影响（conversationId 过滤）", async () => {
  const harness = fakeHarness({ tasks: [awaitingTask({ conversationId: 8 })] });
  const res = await post(harness, "/api/send", { conversationId: 7, content: "与我无关" });
  assert.equal(harness.state.signals.length, 0);
  assert.equal(res.json().awaitingSignal, undefined);
});

// ── AC-3：send 路径投递失败不假装成功 ─────────────────────────────────────

for (const failure of ["not_found", "closed", "invalid"]) {
  test(`AC-3 send：signal 返回 ${failure} → 响应原样带出结果、不冒充 delivered`, async () => {
    const harness = fakeHarness({ tasks: [awaitingTask()], signalResults: { "req-1": failure } });
    const res = await silentErrors(() => post(harness, "/api/send", { conversationId: 7, content: "x" }));
    assert.equal(res.status, 200, "消息本身已提交，发送不失败");
    assert.equal(res.json().awaitingSignal, failure, "失败结果必须可见，不得静默吞掉");
  });
}

// ── AC-1/AC-3/AC-4：答题路由 ───────────────────────────────────────────────

test("AC-1：requestId+choice → 找到槽 → 投 {kind:choice} signal → 200", async () => {
  const harness = fakeHarness({ tasks: [awaitingTask()] });
  const res = await post(harness, "/api/awaiting/answer", { requestId: "req-1", choice: "A组" });
  assert.equal(res.status, 200);
  assert.deepEqual(res.json(), { ok: true, result: "delivered" });
  assert.deepEqual(harness.state.signals, [{
    taskId: 55, token: AwaitingHumanSignal, key: "req-1", value: { kind: "choice", value: "A组" },
  }]);
});

test("AC-4：duplicate（人重复答/值已存）不当成错误，照常 200", async () => {
  const harness = fakeHarness({ tasks: [awaitingTask()], signalResults: { "req-1": "duplicate" } });
  const res = await post(harness, "/api/awaiting/answer", { requestId: "req-1", choice: "A组" });
  assert.equal(res.status, 200);
  assert.deepEqual(res.json(), { ok: true, result: "duplicate" });
});

test("AC-3：槽位已不在（查无此 requestId）→ 404 明确报，不投 signal", async () => {
  const harness = fakeHarness({ tasks: [] });
  const res = await post(harness, "/api/awaiting/answer", { requestId: "req-gone", choice: "A组" });
  assert.equal(res.status, 404);
  assert.equal(res.json().result, "not_found");
  assert.equal(harness.state.signals.length, 0, "找不到槽不得投递");
});

test("AC-3：requestId 对不上槽的 key → 404（不误投别人的槽）", async () => {
  const harness = fakeHarness({ tasks: [awaitingTask({ requestId: "req-1" })] });
  const res = await post(harness, "/api/awaiting/answer", { requestId: "req-other", choice: "A组" });
  assert.equal(res.status, 404);
  assert.equal(harness.state.signals.length, 0);
});

for (const [failure, status] of [["not_found", 404], ["closed", 409], ["invalid", 400]]) {
  test(`AC-3：signal 返回 ${failure} → ${status}，结果原样报出`, async () => {
    const harness = fakeHarness({ tasks: [awaitingTask()], signalResults: { "req-1": failure } });
    const res = await post(harness, "/api/awaiting/answer", { requestId: "req-1", choice: "A组" });
    assert.equal(res.status, status);
    assert.equal(res.json().result, failure, "不得假装成功，上游结果必须可见");
  });
}

test("AC-1 入口校验：缺 requestId / choice 或类型不对 → 400，不投 signal", async () => {
  const harness = fakeHarness({ tasks: [awaitingTask()] });
  for (const body of [
    { choice: "A组" },
    { requestId: "req-1" },
    { requestId: "", choice: "A组" },
    { requestId: 1, choice: "A组" },
    { requestId: "req-1", choice: 42 },
  ]) {
    const res = await post(harness, "/api/awaiting/answer", body);
    assert.equal(res.status, 400, `应 400：${JSON.stringify(body)}`);
  }
  assert.equal(harness.state.signals.length, 0);
});
// ── 票 #658：「等待人工」会话的 /api/send 明确走 steer ─────────────────────
// 判据：park 的会话（waiting-human）永远给不出 final boundary，
// followUp 条目会卡死在 pi.inbox（AC-3 的 park 场景根因）。

test("#658 AC-2：有等待人工槽时 /api/send 按 whenBusy=steer 提交（park 会话收不到 followUp）", async () => {
  const harness = fakeHarness({ tasks: [awaitingTask()] });
  const res = await post(harness, "/api/send", {
    conversationId: 7, content: "先再想想", whenBusy: "followUp",
  });
  assert.equal(res.status, 200);
  assert.equal(harness.state.submits.length, 1, "消息本身照常提交");
  assert.equal(harness.state.submits[0].whenBusy, "steer", "有槽的会话必须按 steer 提交");
  assert.equal(res.json().awaitingSignal, "delivered", "signal 唤醒照旧（#650 行为不变）");
});

test("#658 AC-2/AC-6：无槽会话保持原归一口径——非 steer 仍按 followUp（双队列语义不变）", async () => {
  const harness = fakeHarness({ tasks: [] });
  const res = await post(harness, "/api/send", {
    conversationId: 7, content: "排队消息", whenBusy: "followUp",
  });
  assert.equal(res.status, 200);
  assert.equal(harness.state.submits[0].whenBusy, "followUp", "无槽会话的 followUp 语义不变");
  assert.equal(res.json().awaitingSignal, undefined);
});

test("#658：有槽时显式 steer 与 followUp 殊途同归（都按 steer 提交）", async () => {
  const harness = fakeHarness({ tasks: [awaitingTask()] });
  const res = await post(harness, "/api/send", {
    conversationId: 7, content: "插话", whenBusy: "steer",
  });
  assert.equal(res.status, 200);
  assert.equal(harness.state.submits[0].whenBusy, "steer");
});
