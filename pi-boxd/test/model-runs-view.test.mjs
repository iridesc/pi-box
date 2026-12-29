// 票 #277（父 spec #276）：「模型运行」弹窗已并入活跃会话弹窗并删除。
// 本文件保留两类回归：
// 1. 仍在全站使用的纯函数口径（agentStatusLabel / formatWaitedMs / 排队不渲染状态点）；
// 2. 删除后的静态核查（弹窗 id / 开关 / ticker / 派生函数不再存在于脚本与页面）。
//    合并后弹窗判据（AC-1 ~ AC-6）的单测在 active-sessions-modal.test.mjs。
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { loadFrontendSource } from "./frontend-source.mjs";
import { setLocale, t } from "../web/js/i18n.js";

// 票 #733：界面文案已迁移到 i18n 字典；本文件断言口径仍是中文，
// 统一切到 zh locale，并把 t 注入全局（new Function 切片代码在全局作用域求值）。
setLocale("zh");
globalThis.t = t;

const _srcDir = dirname(fileURLToPath(import.meta.url));
const APP_JS = join(dirname(_srcDir), "web", "app.js");
const STYLE_CSS = join(dirname(_srcDir), "web", "style.css");
const INDEX_HTML = join(dirname(_srcDir), "web", "index.html");
const source = await loadFrontendSource();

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

// 用真实源码搭最小求值环境（纯函数，不需要 DOM）。
const { agentStatusLabel, formatWaitedMs } = new Function(`
  ${sliceFunction("agentStatusLabel")}
  ${sliceFunction("formatWaitedMs")}
  return { agentStatusLabel, formatWaitedMs };
`)();

test("票 #277 AC-8：模型运行弹窗的 DOM id / 开关 / ticker / 派生函数已全部移除", async () => {
  const html = await readFile(INDEX_HTML, "utf8");
  const css = await readFile(STYLE_CSS, "utf8");
  for (const token of ["model-runs-modal", "open-model-runs", "close-model-runs", "model-runs-body"]) {
    assert.ok(!html.includes(token), `index.html 不应再有 ${token}`);
  }
  for (const token of ["model-runs-modal", "openModelRunsModal", "closeModelRunsModal",
    "renderModelRunsModal", "modelRunsTicker", "startModelRunsTicker", "stopModelRunsTicker",
    "deriveModelRuns", "MODEL_RUN_TYPE_LABEL", "jumpToModelRunConversation"]) {
    assert.ok(!source.includes(token), `web/app.js 不应再有 ${token}`);
  }
  for (const token of [".model-run-group", ".model-run-row", ".model-run-tag", ".model-run-waited"]) {
    assert.ok(!css.includes(token), `style.css 不应再有已删弹窗的样式 ${token}`);
  }
  // 顶栏不再有独立模型运行入口；活跃会话弹窗仍是唯一入口。
  assert.ok(!html.includes("⚡ 模型运行"), "顶栏不应再有模型运行按钮");
  assert.ok(html.includes("active-sessions-modal"));
});

test("agentStatusLabel：queued 与 running / waiting-tool / idle 仍是独立一档（票 #211 口径不变）", () => {
  assert.equal(agentStatusLabel("queued"), "排队中等额度");
  assert.notEqual(agentStatusLabel("queued"), agentStatusLabel("running"));
  assert.notEqual(agentStatusLabel("queued"), agentStatusLabel("waiting-tool"));
  assert.notEqual(agentStatusLabel("queued"), agentStatusLabel("idle"));
});

test("formatWaitedMs：秒 / 分秒 / 时分三档（合并后的弹窗继续用它现算已等待时长）", () => {
  assert.equal(formatWaitedMs(37_000), "37s");
  assert.equal(formatWaitedMs(60_000), "1m 00s");
  assert.equal(formatWaitedMs(65_400), "1m 05s");
  assert.equal(formatWaitedMs(3_720_000), "1h 02m");
  assert.equal(formatWaitedMs(-5), "0s", "负数钳到 0");
});

test("排队状态点：旧行内徽标已删；票 #741 统一色板后 queued 渲染黄静点（kind=queued）", async () => {
  // 票 #211 AC-5 的「排队中等额度行内黄色徽标」早被票 #150 删除；
  // 票 #741 统一色板后 queued 是独立一档：黄静状态点（票 #742 集合版继续复用）。
  const css = await readFile(STYLE_CSS, "utf8");
  assert.ok(!css.includes(".session-dot-queued"), "style.css 不应再有旧的排队行内徽标样式");
  assert.ok(css.includes(".session-status-dot-queued"), "统一色板应有 queued 黄静点样式");
  const presentationSrc = sliceFunction("conversationStatusDotPresentation");
  const { conversationStatusDotPresentation } = new Function(
    `${sliceFunction("isHumanFacingConversation")}\n${presentationSrc}\nreturn { conversationStatusDotPresentation };`,
  )();
  assert.deepEqual(conversationStatusDotPresentation({ status: "queued" }),
    { kind: "queued", label: "排队中（等待并发）" }, "排队中 → 黄静点");
});