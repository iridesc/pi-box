// 票 #211（AC-1/AC-3/AC-5）：「模型运行」弹窗派生纯函数与会话状态标签单测。
//
// 沿用既有 seam（同 active-sessions-modal.test.mjs）：从 web/app.js 源文件按函数名
// 切出真实实现（逐字），用 new Function 搭最小求值环境，不引入 DOM。
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const _srcDir = dirname(fileURLToPath(import.meta.url));
const APP_JS = join(dirname(_srcDir), "web", "app.js");
const STYLE_CSS = join(dirname(_srcDir), "web", "style.css");
const source = await readFile(APP_JS, "utf8");

/** 从 app.js 源文件里按 `function <name>(` 切出顶层函数的完整源码（花括号配平）。 */
function sliceFunction(name) {
  const anchor = source.indexOf(`function ${name}(`);
  assert.ok(anchor >= 0, `web/app.js 里找不到函数 ${name}`);
  let i = anchor + `function ${name}`.length;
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

/** 从源文件里切一个跨行 `const NAME = { ... };` 声明（花括号配平）。 */
function sliceConstBlock(name) {
  const anchor = source.indexOf(`const ${name} = `);
  assert.ok(anchor >= 0, `web/app.js 里找不到常量 ${name}`);
  let depth = 0;
  let started = false;
  for (let i = anchor; i < source.length; i += 1) {
    if (source[i] === "{") { depth += 1; started = true; }
    else if (source[i] === "}") {
      depth -= 1;
      if (started && depth === 0) {
        const end = source.indexOf(";", i);
        return source.slice(anchor, end + 1);
      }
    }
  }
  throw new Error(`常量 ${name} 的源码没切完`);
}

// 用真实源码搭最小求值环境（纯函数，不需要 DOM）。
const runtimeSource = `
  ${sliceConstBlock("MODEL_RUN_TYPE_LABEL")}
  ${sliceFunction("agentStatusLabel")}
  ${sliceFunction("formatWaitedMs")}
  ${sliceFunction("deriveModelRuns")}
  return { MODEL_RUN_TYPE_LABEL, agentStatusLabel, formatWaitedMs, deriveModelRuns };
`;
// eslint-disable-next-line no-new-func
const { MODEL_RUN_TYPE_LABEL, agentStatusLabel, formatWaitedMs, deriveModelRuns } =
  // eslint-disable-next-line no-new-func
  new Function(runtimeSource)();

const snapshot = {
  modelRuns: {
    groups: [
      {
        key: "local-qwen/qwen3",
        limit: 1,
        runs: [
          { type: "session", status: "running", conversationId: "1", project: "demo", title: "主会话" },
          { type: "compaction", status: "compacting", conversationId: "2", project: "demo", title: "助理" },
          { type: "schedule-llm", status: "running", conversationId: "3", project: "demo", title: "每日巡检", scheduleName: "每日巡检" },
        ],
        queued: [
          { conversationId: "7", project: "demo", title: "排队的会话", position: 1, enqueuedAt: 1_000 },
        ],
      },
    ],
    totals: { groups: 1, runs: 3, queued: 1 },
  },
};

test("AC-1：四类运行都有中文类型标签，行上带项目/会话/状态", () => {
  const sections = deriveModelRuns(snapshot, 61_000);
  assert.equal(sections.length, 1);
  const group = sections[0];
  assert.equal(group.key, "local-qwen/qwen3");
  assert.equal(group.limit, 1);
  const labels = group.runs.map((run) => run.typeLabel);
  assert.deepEqual(labels, ["会话运行", "压缩", "定时任务 LLM 段"]);
  assert.equal(MODEL_RUN_TYPE_LABEL.queued, "排队等待");
  assert.equal(group.runs[0].conversationId, "1");
  assert.equal(group.runs[0].project, "demo");
  assert.equal(group.runs[0].statusLabel, "运行中");
});

test("AC-3：排队条目单列，带位置与已等待时长（now − enqueuedAt）", () => {
  const sections = deriveModelRuns(snapshot, 61_000);
  const queued = sections[0].queued;
  assert.equal(queued.length, 1);
  assert.equal(queued[0].position, 1);
  assert.equal(queued[0].waitedLabel, "1m 00s", "61s − 1s = 60s");
});

test("formatWaitedMs：秒 / 分秒 / 时分三档", () => {
  assert.equal(formatWaitedMs(37_000), "37s");
  assert.equal(formatWaitedMs(60_000), "1m 00s");
  assert.equal(formatWaitedMs(65_400), "1m 05s");
  assert.equal(formatWaitedMs(3_720_000), "1h 02m");
  assert.equal(formatWaitedMs(-5), "0s", "负数钳到 0");
});

test("AC-5：会话状态标签把 queued 与 running / waiting-tool / idle 区分开", () => {
  assert.equal(agentStatusLabel("queued"), "排队中等额度");
  assert.notEqual(agentStatusLabel("queued"), agentStatusLabel("running"));
  assert.notEqual(agentStatusLabel("queued"), agentStatusLabel("waiting-tool"));
  assert.notEqual(agentStatusLabel("queued"), agentStatusLabel("idle"));
});

test("会话行排队徽标样式随票 #150 删除（queued 不再渲染行内状态点）", async () => {
  // 票 #211 AC-5 的「排队中等额度行内黄色徽标」被票 #150 AC-2/AC-6 修订：
  // 会话行只剩三色状态点，排队不属于「在动」→ 不渲染点；排队信息仍由
  // 「模型运行」视图的 queued 区块承载（deriveModelRuns 的断言见上文）。
  const css = await readFile(STYLE_CSS, "utf8");
  assert.ok(!css.includes(".session-dot-queued"), "style.css 不应再有旧的排队行内徽标样式");
  const presentationSrc = sliceFunction("conversationStatusDotPresentation");
  const { conversationStatusDotPresentation } = new Function(
    `${sliceFunction("isHumanFacingConversation")}\n${presentationSrc}\nreturn { conversationStatusDotPresentation };`,
  )();
  assert.equal(conversationStatusDotPresentation({ status: "queued" }), null, "排队中不渲染状态点");
});

test("无数据 / 脏数据：空 groups 与缺字段不炸", () => {
  assert.deepEqual(deriveModelRuns({}), []);
  assert.deepEqual(deriveModelRuns(null), []);
  const sections = deriveModelRuns({
    modelRuns: { groups: [{ key: "a/b", runs: [{}], queued: [{}] }] },
  }, 10_000);
  assert.equal(sections[0].runs[0].conversationId, null);
  assert.equal(sections[0].queued[0].waitedLabel, "—", "没有 enqueuedAt 时显示占位");
});