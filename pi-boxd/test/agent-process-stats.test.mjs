// 票 #273（父 spec #270）：处理过程框本轮统计 / 步骤耗时 / 估算 token 速率。
//
// 沿用既有 seam（同 agent-process-scroll.test.mjs）：从 web/app.js 源文件
// 按函数名切出真实实现（逐字）+ 常量声明，在纯函数层验证：
// - AC-1/AC-2：本轮耗时推导（时间戳差）与 formatTurnDuration 格式化
//   （14s / 3m 5s / 1h 2m 5s；无法推导 → 不显示）；
// - AC-1：工具调用数从步骤类型统计（toolCall part 与 toolResult 去重）；
// - AC-3：步骤耗时 formatToolDuration（1.3s / 2m 5s；<100ms 或无数据 → 不显示）；
// - AC-4/AC-5：token 估算（CJK ~1 字/token、其余 ~4 chars/token）与速率计算，
//   含「不显示」边界：首帧无基线 / 间隔过短 / 文本无增长 / 会话已结束。
//
// 环境无浏览器，像素级效果需人工复核；这里只验证纯计算逻辑（AC-8 已写明）。
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { loadFrontendSource } from "./frontend-source.mjs";

const _srcDir = dirname(fileURLToPath(import.meta.url));
const WEB_DIR = join(dirname(_srcDir), "web");
const source = await loadFrontendSource();

/** 从 app.js 源文件里按 `function <name>(` 切出顶层函数的完整源码（花括号配平）。 */
function sliceFunction(name) {
  const anchor = source.indexOf(`function ${name}(`);
  assert.ok(anchor >= 0, `web/app.js 里找不到函数 ${name}`);
  let i = anchor + "function".length;
  let parens = 0;
  for (; i < source.length; i += 1) {
    if (source[i] === "(") parens += 1;
    else if (source[i] === ")") {
      parens -= 1;
      if (parens === 0) break;
    }
  }
  const bodyStart = source.indexOf("{", i);
  assert.ok(bodyStart > 0, `函数 ${name} 没有函数体`);
  let depth = 0;
  for (let j = bodyStart; j < source.length; j += 1) {
    if (source[j] === "{") depth += 1;
    else if (source[j] === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(anchor, j + 1);
    }
  }
  throw new Error(`函数 ${name} 的源码没切完（花括号不配平）`);
}

/** 从源文件里切一个顶层 `const NAME = ...;` 声明（行尾可能带注释）。 */
function sliceConst(name) {
  const re = new RegExp(`^(?:export )?const ${name} = [^\\n]*?;`, "m");
  const match = re.exec(source);
  assert.ok(match, `web/app.js 里找不到常量 ${name}`);
  return match[0].replace(/^export /, "");
}

// 把被测函数与它们依赖的常量切成一份可求值的源码（不引 DOM：这组全是纯计算）。
const FUNCTION_NAMES = [
  "timestampMs",
  "turnElapsedMs",
  "formatTurnDuration",
  "formatToolDuration",
  "countProcessToolCalls",
  "estimateTokenCount",
  "assistantText", // currentTurnStreamText 的依赖。
  "messageText", // assistantText 非数组 content 分支的依赖（本组用例不会走到）。
  "currentTurnStreamText",
  "sampleTokenRate",
];
const api = new Function([
  sliceConst("TOOL_DURATION_MIN_MS"),
  sliceConst("TOKEN_RATE_MIN_INTERVAL_MS"),
  sliceConst("tokenRateSamples"),
  ...FUNCTION_NAMES.map(sliceFunction),
  `return { ${FUNCTION_NAMES.join(", ")}, TOOL_DURATION_MIN_MS, TOKEN_RATE_MIN_INTERVAL_MS };`,
].join("\n"))();

// ── AC-1/AC-2：本轮耗时格式化与推导 ─────────────────────────────────

test("formatTurnDuration：秒 / 分秒 / 时分秒三档（同 pi-web 格式）", () => {
  assert.equal(api.formatTurnDuration(14_000), "14s");
  assert.equal(api.formatTurnDuration(185_000), "3m 5s");
  assert.equal(api.formatTurnDuration(3_725_000), "1h 2m 5s");
  assert.equal(api.formatTurnDuration(0), "0s");
});

test("formatTurnDuration：无法推导（null / NaN / 负值）不显示", () => {
  assert.equal(api.formatTurnDuration(null), "");
  assert.equal(api.formatTurnDuration(undefined), "");
  assert.equal(api.formatTurnDuration(Number.NaN), "");
  assert.equal(api.formatTurnDuration(-1), "");
});

test("turnElapsedMs：本轮起点到最后一个步骤的时间戳差", () => {
  const turn = {
    users: [{ role: "user", timestamp: 1_000 }],
    items: [
      { msg: { role: "assistant", timestamp: 5_000 } },
      { msg: { role: "toolResult", timestamp: 9_000 } },
      { msg: { role: "assistant", timestamp: 15_000 } },
    ],
  };
  assert.equal(api.turnElapsedMs(turn), 14_000);
  // 与 formatTurnDuration 组合即摘要行展示的「14s」。
  assert.equal(api.formatTurnDuration(api.turnElapsedMs(turn)), "14s");
});

test("turnElapsedMs：无时间戳 / 部分时间戳缺失 / 无法推导 → null（不显示）", () => {
  assert.equal(api.turnElapsedMs({ users: [], items: [] }), null);
  assert.equal(api.turnElapsedMs({
    users: [{ role: "user" }],
    items: [{ msg: { role: "assistant" } }],
  }), null);
  // 时间戳不可解析。
  assert.equal(api.turnElapsedMs({
    users: [{ role: "user", timestamp: "not-a-date" }],
    items: [{ msg: { role: "assistant", timestamp: "also-bad" } }],
  }), null);
  // 倒序（终点早于起点）视为无法推导。
  assert.equal(api.turnElapsedMs({
    users: [{ role: "user", timestamp: 20_000 }],
    items: [{ msg: { role: "assistant", timestamp: 10_000 } }],
  }), null);
});

// ── AC-1：工具调用数统计 ────────────────────────────────────────────

function assistantStep(toolCalls, ts) {
  return { msg: { role: "assistant", timestamp: ts, content: toolCalls.map((c) => ({ type: "toolCall", name: c })) } };
}
function toolResultStep(name, ts) {
  return { msg: { role: "toolResult", toolName: name, timestamp: ts } };
}

test("countProcessToolCalls：一次调用 = toolCall 步骤 + toolResult 步骤，只算一次", () => {
  const items = [
    assistantStep(["bash", "read"], 2_000),
    toolResultStep("bash", 3_000),
    toolResultStep("read", 4_000),
  ];
  assert.equal(api.countProcessToolCalls(items), 2);
});

test("countProcessToolCalls：调用未回结果 / 结果无对应调用 / 空轮次", () => {
  // 只有调用步骤（还在等工具结果）也计数。
  assert.equal(api.countProcessToolCalls([assistantStep(["bash"], 2_000)]), 1);
  // 只有结果步骤（调用步骤不在本框内）也计数。
  assert.equal(api.countProcessToolCalls([toolResultStep("bash", 3_000)]), 1);
  assert.equal(api.countProcessToolCalls([]), 0);
  assert.equal(api.countProcessToolCalls(null), 0);
});

// ── AC-3：步骤耗时格式化 ────────────────────────────────────────────

test("formatToolDuration：1.3s / 2m 5s（同 pi-web 格式）", () => {
  assert.equal(api.formatToolDuration(1_300), "1.3s");
  assert.equal(api.formatToolDuration(125_000), "2m 5s");
  assert.equal(api.formatToolDuration(3_725_000), "1h 2m 5s");
});

test("formatToolDuration：低于 100ms 下限或无数据不显示（同 TOOL_DURATION_MIN_MS）", () => {
  assert.equal(api.formatToolDuration(99), "");
  assert.equal(api.formatToolDuration(0), "");
  assert.equal(api.formatToolDuration(null), "");
  assert.equal(api.formatToolDuration(undefined), "");
  assert.equal(api.formatToolDuration(Number.NaN), "");
  assert.equal(api.formatToolDuration(-5), "");
  assert.equal(api.formatToolDuration(100), "0.1s"); // 恰好到下限：显示。
});

// ── AC-4/AC-5：token 估算与速率计算 ─────────────────────────────────

test("estimateTokenCount：CJK ~1 token/字，其余 ~4 chars/token", () => {
  assert.equal(api.estimateTokenCount(""), 0);
  assert.equal(api.estimateTokenCount(null), 0);
  assert.equal(api.estimateTokenCount(undefined), 0);
  assert.equal(api.estimateTokenCount("你好"), 2);
  assert.equal(api.estimateTokenCount("abcd"), 1); // 4 chars = 1 token。
  assert.equal(api.estimateTokenCount("hello"), 2); // ceil(5/4)。
  assert.equal(api.estimateTokenCount("你好ab"), 3); // 2 + ceil(2/4)=1。
});

test("sampleTokenRate：速率 = 估算 token 增量 / 两次快照时间差", () => {
  const key = "rate-basic";
  assert.equal(api.sampleTokenRate(key, true, "", 1_000), null); // 首帧无基线。
  // 500ms 后长出「你好」（2 token）→ 2 / 0.5s = 4 t/s。
  assert.equal(api.sampleTokenRate(key, true, "你好", 1_500), 4);
});

test("sampleTokenRate：间隔过短 / 文本无增长不显示", () => {
  const key = "rate-edge";
  api.sampleTokenRate(key, true, "", 1_000);
  // 间隔 < TOKEN_RATE_MIN_INTERVAL_MS：不显示（但基线已更新）。
  assert.equal(api.sampleTokenRate(key, true, "你好", 1_000 + api.TOKEN_RATE_MIN_INTERVAL_MS - 1), null);
  // 文本没有增长：不显示。
  assert.equal(api.sampleTokenRate(key, true, "你好", 3_000), null);
});

test("sampleTokenRate：会话结束后徽章消失且基线清空（新一轮不拿陈旧基线）", () => {
  const key = "rate-stop";
  api.sampleTokenRate(key, true, "你好", 1_000);
  // 会话还在跑：有速率。
  assert.equal(api.sampleTokenRate(key, true, "你好世界", 2_000), 2); // 2 token / 1s。
  // 会话结束（不再运行）：不显示，并清掉基线。
  assert.equal(api.sampleTokenRate(key, false, "你好世界", 2_500), null);
  // 新一轮首帧：没有基线，不显示（不会拿上一轮的陈旧基线算假速率）。
  assert.equal(api.sampleTokenRate(key, true, "又开始了", 3_000), null);
});

test("sampleTokenRate：不同会话各自独立采样", () => {
  api.sampleTokenRate("conv-a", true, "", 1_000);
  api.sampleTokenRate("conv-b", true, "", 1_200);
  // conv-a：2 token / 1s；conv-b：ceil(2/4)=1 token / 1s，互不串摄。
  assert.equal(api.sampleTokenRate("conv-a", true, "你好", 2_000), 2);
  assert.equal(api.sampleTokenRate("conv-b", true, "ab", 2_200), 1);
});

test("currentTurnStreamText：只拼 assistant 文本 part（thinking / toolResult 不计入）", () => {
  const turn = {
    items: [
      { msg: { role: "assistant", content: [{ type: "thinking", thinking: "..." }, { type: "text", text: "第一段" }] } },
      { msg: { role: "toolResult", content: "一大堆工具输出" } },
      { msg: { role: "assistant", content: [{ type: "text", text: "第二段" }] } },
    ],
  };
  assert.equal(api.currentTurnStreamText(turn), "第一段\n第二段");
  assert.equal(api.currentTurnStreamText(null), "");
});