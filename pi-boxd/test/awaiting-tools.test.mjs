// 举手工具单测（票 #647 AC-6）：首次 park 形状、带 checkpoint 重入不新建请求、
// wake 后返回值、signal schema 正/反例、投递出口。
// 隔离：先 createIsolatedTestEnv 再动态 import（pi-box-runtime-guard）。
import test from "node:test";
import assert from "node:assert/strict";
import { compile } from "@earendil-works/pi-schema";
import { createIsolatedTestEnv } from "./helpers/isolated-env.mjs";

createIsolatedTestEnv("pibox-awaiting-tools-");

const {
  AWAITING_HUMAN_TOOL,
  AwaitingAnswerSchema,
  AwaitingHumanSignal,
  AwaitingHumanExtension,
  deliverAwaitingAnswer,
} = await import("../src/awaiting-tools.mjs");

const tool = AwaitingHumanExtension.tools.find((item) => item.name === AWAITING_HUMAN_TOOL);
const textOf = (result) => (result?.output ?? []).map((part) => part.text ?? "").join("");

/** 假 api：记录 details 调用；readSignal 按脚本返回值，并记录是否被调用。 */
function apiFor({ wake, checkpoint, signalState }) {
  const calls = { details: [], readSignal: 0 };
  return {
    calls,
    wake,
    checkpoint,
    details: async (value) => { calls.details.push(value); },
    readSignal: async () => { calls.readSignal += 1; return signalState; },
  };
}

test("AC-6a：首次调用返回 park——sleep + checkpoint.requestId + signals，无 until", async () => {
  assert.ok(tool, "扩展应注册 await_human 工具");
  const api = apiFor({ wake: undefined, checkpoint: undefined });
  const park = await tool.execute(
    { question: "发布到哪个组？", options: ["A", "B"], context: "背景" },
    api,
    {},
  );
  assert.equal(park.kind, "sleep", "首次调用必须返回 park 而不是结果");
  assert.equal(park.until, undefined, "无超时：park 不得带 until");
  assert.ok(typeof park.checkpoint?.requestId === "string" && park.checkpoint.requestId.length > 0,
    "park 必须带 checkpoint.requestId");
  assert.deepEqual(park.signals, [AwaitingHumanSignal.key(park.checkpoint.requestId)],
    "signals 必须单挂在同一 requestId 的 key 上");
  assert.equal(park.output, undefined, "park 不得带结果字段");
  // 通知详情来源：question / options / context 进槽位 details。
  assert.deepEqual(api.calls.details, [{
    requestId: park.checkpoint.requestId,
    question: "发布到哪个组？",
    options: ["A", "B"],
    context: "背景",
  }]);
});

test("AC-6b：首次调用省略可选参数时 details 有确定缺省", async () => {
  const api = apiFor({ wake: undefined, checkpoint: undefined });
  const park = await tool.execute({ question: "q" }, api, {});
  assert.equal(park.kind, "sleep");
  assert.deepEqual(api.calls.details, [{
    requestId: park.checkpoint.requestId,
    question: "q",
    options: [],
    context: null,
  }]);
});

test("AC-6c：带 checkpoint 重入不新建请求——同一 requestId、不读信号", async () => {
  const api = apiFor({ wake: undefined, checkpoint: { requestId: "req-1" } });
  const park = await tool.execute({ question: "q" }, api, {});
  assert.equal(park.kind, "sleep");
  assert.equal(park.checkpoint.requestId, "req-1", "重入必须沿用已有 requestId");
  assert.deepEqual(park.signals, [AwaitingHumanSignal.key("req-1")], "重入 park 在同一 key 上");
  assert.equal(api.calls.readSignal, 0, "非唤醒重入不得读信号");
});

test("AC-6d：wake 后返回值——choice 给「人选择了」、text 给「人说」", async () => {
  const wake = { reason: "signal", signal: AwaitingHumanSignal.name, key: "req-1" };
  const choice = await tool.execute(
    { question: "q" },
    apiFor({ wake, checkpoint: { requestId: "req-1" }, signalState: { kind: "value", value: { kind: "choice", value: "选项A" } } }),
    {},
  );
  assert.equal(choice.kind, undefined, "唤醒后必须返回结果而不是 park");
  assert.match(textOf(choice), /人选择了：选项A/);

  const said = await tool.execute(
    { question: "q" },
    apiFor({ wake, checkpoint: { requestId: "req-1" }, signalState: { kind: "value", value: { kind: "text", value: "先等等" } } }),
    {},
  );
  assert.match(textOf(said), /人说：先等等/);
});

test("AC-6e：唤醒但读不到值（理论不可达）→ 按同一 requestId 重新 park，不丢请求", async () => {
  const wake = { reason: "signal", signal: AwaitingHumanSignal.name, key: "req-1" };
  const park = await tool.execute(
    { question: "q" },
    apiFor({ wake, checkpoint: { requestId: "req-1" }, signalState: undefined }),
    {},
  );
  assert.equal(park.kind, "sleep");
  assert.equal(park.checkpoint.requestId, "req-1");
});

test("AC-6f：signal schema 正/反例", () => {
  const validate = compile(AwaitingAnswerSchema);
  assert.equal(validate.check({ kind: "choice", value: "A" }), true);
  assert.equal(validate.check({ kind: "text", value: "随便说" }), true);
  assert.equal(validate.check({ kind: "voice", value: "A" }), false, "kind 只允许 choice|text");
  assert.equal(validate.check({ kind: "text", value: 42 }), false, "value 必须是字符串");
  assert.equal(validate.check({ value: "A" }), false, "kind 必填");
  assert.equal(validate.check({ kind: "text" }), false, "value 必填");

  assert.equal(AwaitingHumanSignal.name, "pibox.awaiting.human");
  assert.equal(AwaitingHumanSignal.version, 1);
  assert.throws(() => AwaitingHumanSignal.key(""), "空 key 必须拒绝");
});

test("AC-6g：投递出口把答案投到 (taskId, requestId) 上", async () => {
  const sent = [];
  const fakeHarness = {
    signal: async (...args) => { sent.push(args); return "delivered"; },
  };
  const context = { ctx: true };
  const answer = { kind: "choice", value: "A" };
  const result = await deliverAwaitingAnswer(fakeHarness, context, "task-9", "req-1", answer);
  assert.equal(result, "delivered");
  assert.equal(sent.length, 1);
  const [taskId, token, key, value, ctx] = sent[0];
  assert.equal(taskId, "task-9");
  assert.equal(token, AwaitingHumanSignal);
  assert.equal(key, "req-1");
  assert.deepEqual(value, answer);
  assert.equal(ctx, context);
});