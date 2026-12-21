// 会话行状态点改造（票 #150 / spec #148）前端单测：
//
// 沿用既有前端单测 seam —— 从 web/app.js 源文件里按函数名切出真实实现（逐字），
// 不打桩逻辑；再对 style.css 做静态断言（旧状态点样式已删、三色新样式齐备）。
//
// 覆盖：
// - AC-4/AC-7：「面向人类」判定 isHumanFacingConversation 的各分支；
// - AC-2/AC-3/AC-7：状态 → 点形态映射 conversationStatusDotPresentation 的各分支；
// - AC-6：旧行首圆点及其状态类已从 style.css 删除，新三色样式齐备。
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { loadFrontendSource } from "./frontend-source.mjs";

const _srcDir = dirname(fileURLToPath(import.meta.url));
const APP_JS = join(dirname(_srcDir), "web", "app.js");
const STYLE_CSS = join(dirname(_srcDir), "web", "style.css");

/** 从 app.js 源文件里按 `function <name>(` 切出一个顶层函数的完整源码（花括号配平）。 */
function sliceFunction(source, name) {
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

const source = await loadFrontendSource();
const humanFacingSrc = sliceFunction(source, "isHumanFacingConversation");
const presentationSrc = sliceFunction(source, "conversationStatusDotPresentation");

// 用真实实现搭最小运行环境（两个函数都是纯函数，无外部依赖）。
const runtime = new Function(`
  ${humanFacingSrc}
  ${presentationSrc}
  return { isHumanFacingConversation, conversationStatusDotPresentation };
`)();
const { isHumanFacingConversation, conversationStatusDotPresentation } = runtime;

// ── AC-4：面向人类判定 ─────────────────────────────────────────────

test("AC-4：项目主会话与手动新建是面向人类的会话", () => {
  assert.equal(isHumanFacingConversation({ source: "main" }), true);
  assert.equal(isHumanFacingConversation({ source: "manual" }), true);
});

test("AC-4：派生子会话 / 定时任务会话默认不面向人类", () => {
  assert.equal(isHumanFacingConversation({ source: "subagent" }), false);
  assert.equal(isHumanFacingConversation({ source: "schedule" }), false);
  assert.equal(isHumanFacingConversation({ source: null }), false);
  assert.equal(isHumanFacingConversation({}), false);
});

test("AC-4：被人类发过消息的会话一律面向人类（含派生子会话插话）", () => {
  assert.equal(isHumanFacingConversation({ source: "subagent", humanIntervened: true }), true);
  assert.equal(isHumanFacingConversation({ source: "schedule", humanIntervened: true }), true);
  // 只有布尔 true 才算介入；缺字段 / false / 其它值都不算。
  assert.equal(isHumanFacingConversation({ source: "subagent", humanIntervened: false }), false);
  assert.equal(isHumanFacingConversation({ source: "subagent", humanIntervened: "yes" }), false);
});

test("AC-4：空输入不炸", () => {
  assert.equal(isHumanFacingConversation(null), false);
  assert.equal(isHumanFacingConversation(undefined), false);
});

// ── AC-2/AC-3：状态 → 点形态映射 ───────────────────────────────────

test("AC-2：运行中 / 等待工具结果 / 待启动 → 绿色闪烁点", () => {
  for (const status of ["running", "waiting-tool", "pending"]) {
    const p = conversationStatusDotPresentation({ status });
    assert.deepEqual(p, { kind: "running", label: "运行中" }, `status=${status}`);
  }
});

test("AC-2：上次运行出错 → 红色静止点", () => {
  const p = conversationStatusDotPresentation({ status: "error" });
  assert.deepEqual(p, { kind: "error", label: "上次运行出错" });
});

test("AC-2/AC-4：面向人类且有待读 → 蓝色静止点", () => {
  const p = conversationStatusDotPresentation({ source: "main", status: "idle" }, { unread: true });
  assert.deepEqual(p, { kind: "unread", label: "有新结果未查看，点开对应会话后消失" });
  const p2 = conversationStatusDotPresentation({ source: "subagent", status: "idle", humanIntervened: true }, { unread: true });
  assert.deepEqual(p2, { kind: "unread", label: "有新结果未查看，点开对应会话后消失" });
});

test("AC-4：非面向人类的会话即使有待读也不渲染蓝点", () => {
  assert.equal(
    conversationStatusDotPresentation({ source: "subagent", status: "idle" }, { unread: true }),
    null,
  );
  assert.equal(
    conversationStatusDotPresentation({ source: "schedule", status: "idle" }, { unread: true }),
    null,
  );
});

test("AC-2：空闲且无待读 / 未知状态 → 不渲染状态点元素", () => {
  assert.equal(conversationStatusDotPresentation({ status: "idle" }), null);
  assert.equal(conversationStatusDotPresentation({ status: "unknown" }), null);
  assert.equal(conversationStatusDotPresentation({ status: undefined }), null);
  assert.equal(conversationStatusDotPresentation({}), null);
  // 票 #150 AC-2 的口径没有排队档：排队中等额度不属于「在动」，静默。
  assert.equal(conversationStatusDotPresentation({ status: "queued" }), null);
});

test("AC-6：不再出现「黄色＝等待工具结果」「蓝色＝空闲」——这两种都映射到绿色/蓝待读", () => {
  // 等待工具结果是绿色闪烁（不再是黄色）；空闲无待读不渲染（不再是蓝色静止点）。
  assert.equal(conversationStatusDotPresentation({ status: "waiting-tool" }).kind, "running");
  assert.equal(conversationStatusDotPresentation({ status: "idle" }), null);
});

// ── AC-6：样式清理与三色新样式 ─────────────────────────────────────

test("AC-6：旧行首圆点样式及其状态类已从 style.css 删除", async () => {
  const css = await readFile(STYLE_CSS, "utf8");
  for (const legacy of [
    ".session-dot ", ".session-dot\n", ".session-dot{", ".session-dot {",
    ".session-dot-running", ".session-dot-waiting-tool", ".session-dot-queued", ".session-dot-error",
  ]) {
    assert.ok(!css.includes(legacy), `style.css 不应再含旧样式 ${JSON.stringify(legacy)}`);
  }
});

test("AC-6：三色新样式齐备（running 绿闪 / error 红 / unread 蓝）", async () => {
  const css = await readFile(STYLE_CSS, "utf8");
  assert.ok(css.includes(".session-status-dot"), "应有基础点样式");
  assert.ok(/\.session-status-dot-running\s*\{[^}]*animation/.test(css), "running 应有闪烁动画");
  assert.ok(/\.session-status-dot-error\s*\{[^}]*#f85149/.test(css), "error 应为红色");
  assert.ok(/\.session-status-dot-unread\s*\{[^}]*#58a6ff/.test(css), "unread 应为蓝色");
});

test("AC-1：会话行 grid 不再有行首圆点列", async () => {
  const css = await readFile(STYLE_CSS, "utf8");
  const rule = css.match(/\.session-item\s*\{[^}]*grid-template-columns:\s*([^;]+);/);
  assert.ok(rule, "应有 .session-item 的 grid-template-columns");
  assert.ok(!rule[1].includes("14px"), `行首不应再有 14px 圆点列：${rule[1]}`);
});

// ── 接线断言：app.js 里状态点渲染走纯函数 + 待读走面向人类过滤 ──────

test("AC-5：未读标记逻辑用 isHumanFacingConversation 收窄（不再只排 schedule）", () => {
  const trackSrc = sliceFunction(source, "trackUnreadConversations");
  assert.ok(trackSrc.includes("isHumanFacingConversation(conv)"), "trackUnreadConversations 应调用面向人类判定");
  assert.ok(!trackSrc.includes('conv.source === "schedule"'), "不应再只按 source=schedule 过滤");
});

test("AC-1/AC-3：状态点渲染走 conversationStatusDotPresentation，带 role=img 与 aria-label", () => {
  const createSrc = sliceFunction(source, "createSessionItemNode");
  const patchSrc = sliceFunction(source, "patchSessionItemNode");
  assert.ok(patchSrc.includes("conversationStatusDotPresentation("), "patch 应走纯函数映射");
  assert.ok(patchSrc.includes('role') && patchSrc.includes("img"), "状态点应带 role=\"img\"");
  assert.ok(patchSrc.includes("aria-label"), "状态点应带 aria-label");
  assert.ok(patchSrc.includes("titleDiv.insertBefore"), "状态点应插入标题行操作按钮位（重命名按钮之前）");
  assert.ok(!createSrc.includes('"session-dot"'), "行首不应再创建旧圆点");
});