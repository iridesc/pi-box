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
import { loadFrontendSource, sliceFunction } from "./frontend-source.mjs";
import { setLocale, t } from "../web/js/i18n.js";

// 票 #733：界面文案已迁移到 i18n 字典；本文件断言口径仍是中文，
// 统一切到 zh locale，并把 t 注入全局（new Function 切片代码在全局作用域求值）。
setLocale("zh");
globalThis.t = t;

const _srcDir = dirname(fileURLToPath(import.meta.url));
const APP_JS = join(dirname(_srcDir), "web", "app.js");
const STYLE_CSS = join(dirname(_srcDir), "web", "style.css");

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

// 票 #152 AC-5：唯一判据是 humanIntervened（覆盖语义），不再看 source。
test("#152 AC-5：面向人类的唯一判据是 humanIntervened===true，不看 source", () => {
  // 无论 source 是什么，humanIntervened===true 即面向人类（含被人类发过消息的子会话）。
  assert.equal(isHumanFacingConversation({ source: "main", humanIntervened: true }), true);
  assert.equal(isHumanFacingConversation({ source: "subagent", humanIntervened: true }), true);
  assert.equal(isHumanFacingConversation({ source: "schedule", humanIntervened: true }), true);
  // 票 #152 行为变更：main/manual 不再无条件面向人类（人类发过消息前跑完不通知）。
  assert.equal(isHumanFacingConversation({ source: "main" }), false);
  assert.equal(isHumanFacingConversation({ source: "manual" }), false);
});

test("#152 AC-5：缺字段 / false / 非布尔一律不面向人类（老会话缺字段按 false 读）", () => {
  assert.equal(isHumanFacingConversation({ source: "subagent" }), false);
  assert.equal(isHumanFacingConversation({ source: null }), false);
  assert.equal(isHumanFacingConversation({}), false);
  assert.equal(isHumanFacingConversation({ humanIntervened: false }), false);
  // 只有布尔 true 才算；其它 truthy 值不算（与后端读取侧 ?? false 同口径）。
  assert.equal(isHumanFacingConversation({ humanIntervened: "yes" }), false);
  assert.equal(isHumanFacingConversation({ humanIntervened: 1 }), false);
});

test("#152 AC-4：空输入不炸", () => {
  assert.equal(isHumanFacingConversation(null), false);
  assert.equal(isHumanFacingConversation(undefined), false);
});

// trackUnreadConversations 行为级运行环境：切片真实实现，桩掉 document/localStorage/角标外部依赖。
const trackSrc = sliceFunction(source, "trackUnreadConversations");
const isActiveSrc = sliceFunction(source, "isActiveConversationStatus");

function makeTrackRuntime(selected = null) {
  const unread = new Set();
  const previous = new Map();
  const track = new Function(
    "document", "selected", "unreadConversations", "previousConvStatus",
    "saveUnread", "updateTitleBadge",
    `${isActiveSrc}\n${humanFacingSrc}\n${trackSrc}\nreturn trackUnreadConversations;`,
  )(
    { visibilityState: "visible" },
    selected, unread, previous,
    () => {}, () => {},
  );
  return { track, unread };
}

test("#152 AC-1：定时任务 persistent 复用主会话跑完不标未读（source=main 但 humanIntervened=false）", () => {
  const { track, unread } = makeTrackRuntime();
  // persistent 复用主会话：提交提示词时 refreshLastActivity 已覆盖写 humanIntervened=false。
  track([{ id: 1, source: "main", humanIntervened: false, status: "running" }]);
  const r = track([{ id: 1, source: "main", humanIntervened: false, status: "idle" }]);
  assert.equal(unread.has("1"), false, "persistent 复用主会话跑完不应标未读");
  assert.deepEqual(r.finished, [], "不产生提醒");
});

test("#152 AC-2：人类发过消息的会话跑完仍标未读", () => {
  const { track, unread } = makeTrackRuntime();
  track([{ id: 2, source: "main", humanIntervened: true, status: "running" }]);
  const r = track([{ id: 2, source: "main", humanIntervened: true, status: "idle" }]);
  assert.equal(unread.has("2"), true, "人类消息触发的运行跑完应标未读");
  assert.equal(r.finished.length, 1, "产生提醒");
});

test("#152 AC-3：覆盖顺序——被定时任务覆盖为 false 后跑完不通知；人类再发则通知", () => {
  const { track, unread } = makeTrackRuntime();
  // 人类发过消息（true）→ 人类未查看 → 定时任务 persistent 提交覆盖写 false → 跑完。
  track([{ id: 4, source: "main", humanIntervened: true, status: "running" }]);
  const r1 = track([{ id: 4, source: "main", humanIntervened: false, status: "idle" }]);
  assert.equal(unread.has("4"), false, "被非人类写入覆盖后跑完不通知");
  assert.deepEqual(r1.finished, []);
  // 定时任务跑完后人类又发消息（覆盖回 true）→ 该轮跑完要通知。
  track([{ id: 4, source: "main", humanIntervened: true, status: "running" }]);
  const r2 = track([{ id: 4, source: "main", humanIntervened: true, status: "idle" }]);
  assert.equal(unread.has("4"), true, "人类再发消息后跑完要通知");
  assert.equal(r2.finished.length, 1);
});

test("#152 AC-4：ephemeral 定时任务会话（source=schedule）跑完仍不通知", () => {
  const { track, unread } = makeTrackRuntime();
  track([{ id: 3, source: "schedule", humanIntervened: false, status: "running" }]);
  const r = track([{ id: 3, source: "schedule", humanIntervened: false, status: "idle" }]);
  assert.equal(unread.has("3"), false, "ephemeral 路径行为不变");
  assert.deepEqual(r.finished, []);
});

// ── AC-2/AC-3：状态 → 点形态映射 ───────────────────────────────────

test("AC-2：运行中 / 等待工具结果 → 绿色闪烁点；pending（已删档）不再特判", () => {
  for (const status of ["running", "waiting-tool"]) {
    const p = conversationStatusDotPresentation({ status });
    assert.deepEqual(p, { kind: "running", label: "运行中" }, `status=${status}`);
  }
  assert.equal(conversationStatusDotPresentation({ status: "pending" }), null);
});

test("AC-2：上次运行出错 → 红色静止点", () => {
  const p = conversationStatusDotPresentation({ status: "error" });
  assert.deepEqual(p, { kind: "error", label: "上次运行出错" });
});

test("AC-2/AC-4：面向人类且有待读 → 蓝色静止点", () => {
  const p = conversationStatusDotPresentation({ status: "idle", humanIntervened: true }, { unread: true });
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
});

test("#741 AC-1/AC-2：排队中（等待并发）→ 黄静点（kind=queued）", () => {
  assert.deepEqual(conversationStatusDotPresentation({ status: "queued" }),
    { kind: "queued", label: "排队中（等待并发）" });
});

test("#741 AC-1：工具卡死 → 红静点，label 与弹窗统一为「工具卡死」", () => {
  assert.deepEqual(conversationStatusDotPresentation({ status: "stuck" }),
    { kind: "error", label: "工具卡死" });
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

test("AC-6：状态点样式齐备（running 绿闪 / queued 黄静 / error 红 / unread 蓝）", async () => {
  const css = await readFile(STYLE_CSS, "utf8");
  assert.ok(css.includes(".session-status-dot"), "应有基础点样式");
  assert.ok(/\.session-status-dot-running\s*\{[^}]*animation/.test(css), "running 应有闪烁动画");
  assert.ok(/\.session-status-dot-queued\s*\{[^}]*var\(--warn-fg\)/.test(css), "queued 应为黄（#741）");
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