// 左栏 actor 行状态圆点改造（票 #329；票 #742 改多点并列）前端单测：
//
// 沿用既有前端单测 seam —— 从拼接后的前端源码里按函数名切出真实实现（逐字），
// 不打桩逻辑；再对 style.css / tree.js 源做静态断言。
//
// 覆盖：
// - AC-1/AC-2/AC-3/AC-6（票 #742）：actorStatusDotPresentation 集合版映射：
//   状态集合 → 0–4 个 { kind, label }，顺序固定红→绿→黄→蓝，同色去重；
// - AC-4/AC-5：圆点容器 .tree-actor-dots + 每点 title / role="img" + aria-label；
// - AC-3：⚙ 不再挂 tree-settings-busy/unread，相关样式与动画已删；
// - AC-4：.tree-settings 默认隐藏、仅行悬停 / 选中显现的样式存在；
// - AC-5：agent 行不再渲染 scope 文字标签，warn / drawer 的 tree-tag 保持原样；
// - AC-4/AC-9：点组容器承载 margin-left:auto、不缩（⚙ 跟随容器时取消推动）。
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { WEB_DIR, loadFrontendSource, sliceFunction } from "./frontend-source.mjs";
import { setLocale, t } from "../web/js/i18n.js";

// 票 #733：界面文案已迁移到 i18n 字典；本文件断言口径仍是中文，
// 统一切到 zh locale，并把 t 注入全局（new Function 切片代码在全局作用域求值）。
setLocale("zh");
globalThis.t = t;

const STYLE_CSS = join(WEB_DIR, "style.css");
const TREE_JS = join(WEB_DIR, "js", "tree.js");
const SETTINGS_JS = join(WEB_DIR, "js", "settings.js");

const source = await loadFrontendSource();
const css = await readFile(STYLE_CSS, "utf8");
const treeSrc = await readFile(TREE_JS, "utf8");
const settingsSrc = await readFile(SETTINGS_JS, "utf8");

// 用真实实现搭最小运行环境：actorStatusDotPresentation 复用会话行的三色映射。
const runtime = new Function(`
  ${sliceFunction(source, "isHumanFacingConversation")}
  ${sliceFunction(source, "conversationStatusDotPresentation")}
  ${sliceFunction(source, "actorStatusDotPresentation")}
  return { isHumanFacingConversation, conversationStatusDotPresentation, actorStatusDotPresentation };
`)();
const { actorStatusDotPresentation } = runtime;

const unread = new Set(["42", "77"]);

// ── 集合版映射：状态集合 → 0–4 个点，顺序固定红→绿→黄→蓝（AC-2） ──

test("AC-1：无状态（未启动 / 无条目 / 空集合）→ 空数组（不渲染容器）", () => {
  assert.deepEqual(actorStatusDotPresentation(null, unread), []);
  assert.deepEqual(actorStatusDotPresentation(undefined, unread), []);
  assert.deepEqual(actorStatusDotPresentation({ statuses: [], conversationIds: [] }, unread), []);
});

test("AC-1：在动（running/waiting-tool）→ 只 1 个绿闪点（kind=running）", () => {
  for (const status of ["running", "waiting-tool"]) {
    const dots = actorStatusDotPresentation({ statuses: [status], conversationIds: ["9"] }, unread);
    assert.deepEqual(dots, [{ kind: "running", label: "运行中" }], `status=${status}`);
  }
});

test("AC-3：同色去重——running + waiting-tool 并存仍只 1 个绿点", () => {
  const dots = actorStatusDotPresentation(
    { statuses: ["running", "waiting-tool"], conversationIds: ["9", "43"] }, unread);
  assert.deepEqual(dots, [{ kind: "running", label: "运行中" }]);
});

test("AC-1：出错（error）→ 红静点（kind=error）", () => {
  const dots = actorStatusDotPresentation({ statuses: ["error"], conversationIds: ["9"] }, unread);
  assert.deepEqual(dots, [{ kind: "error", label: "上次运行出错" }]);
});

test("AC-3：stuck + error 并存仍只 1 个红点，title 优先说「工具卡死」", () => {
  const dots = actorStatusDotPresentation(
    { statuses: ["stuck", "error"], conversationIds: ["9", "43"] }, unread);
  assert.equal(dots.length, 1, "只 1 个红点");
  assert.equal(dots[0].kind, "error");
  assert.match(dots[0].label, /工具卡死/);
});

test("AC-1：排队（queued）→ 黄静点（label 沿用会话行词表，#741 同色板）", () => {
  const dots = actorStatusDotPresentation({ statuses: ["queued"], conversationIds: ["9"] }, unread);
  assert.deepEqual(dots, [{ kind: "queued", label: "排队中（等待并发）" }]);
});

test("#741 AC-1（票 #742 集合口径下保留等价断言）：工具卡死（stuck）→ 红静点", () => {
  const dots = actorStatusDotPresentation({ statuses: ["stuck"], conversationIds: ["9"] }, unread);
  assert.deepEqual(dots, [{ kind: "error", label: "工具卡死" }]);
});

test("AC-1：有未读（unreadConversations 命中）→ 蓝静点（kind=unread）", () => {
  const dots = actorStatusDotPresentation({ statuses: ["idle"], conversationIds: ["42", "9"] }, unread);
  assert.deepEqual(dots, [{ kind: "unread", label: "有新结果未查看，点开对应会话后消失" }]);
});

test("AC-6：未读与在动并存 → 绿 + 蓝两点（不再是单值择一）", () => {
  const dots = actorStatusDotPresentation({ statuses: ["running"], conversationIds: ["42"] }, unread);
  assert.deepEqual(dots.map((d) => d.kind), ["running", "unread"]);
});

test("AC-1：空闲且无未读 / 未知状态 → 空数组（不渲染容器）", () => {
  assert.deepEqual(actorStatusDotPresentation({ statuses: ["idle"], conversationIds: ["9"] }, unread), []);
  assert.deepEqual(actorStatusDotPresentation({ statuses: ["unknown"], conversationIds: ["9"] }, unread), []);
});

test("AC-2/AC-10：组合用例顺序固定红→绿→黄→蓝（绿+红 / 绿+黄+蓝 / 红+蓝 / 全 4 色）", () => {
  const kinds = (statuses, ids = ["9"]) => actorStatusDotPresentation(
    { statuses, conversationIds: ids }, unread).map((d) => d.kind);
  assert.deepEqual(kinds(["running", "error"]), ["error", "running"], "绿+红 → 红在前");
  assert.deepEqual(kinds(["running", "queued"], ["42", "9"]), ["running", "queued", "unread"], "绿+黄+蓝");
  assert.deepEqual(kinds(["stuck"], ["42", "9"]), ["error", "unread"], "红+蓝");
  assert.deepEqual(kinds(["stuck", "running", "queued"], ["42", "9"]),
    ["error", "running", "queued", "unread"], "全 4 色顺序");
});

test("AC-5：每点 label 都来自 conversationStatusDotPresentation 词表（不新造）", () => {
  const dots = actorStatusDotPresentation(
    { statuses: ["stuck", "running", "queued"], conversationIds: ["9"] }, unread);
  for (const dot of dots) {
    const fromVocabulary = runtime.conversationStatusDotPresentation(
      dot.kind === "unread"
        ? { status: "idle", humanIntervened: true }
        : { status: dot.kind === "error" ? "stuck" : dot.kind === "running" ? "running" : "queued" },
      { unread: dot.kind === "unread" },
    );
    assert.deepEqual(dot, fromVocabulary, `kind=${dot.kind} 的 label 应与词表一致`);
  }
});

// ── AC-1：圆点元素接线（title / role=img / aria-label） ─────────────

test("AC-4/AC-5：actorStatusDotNode 渲染 .tree-actor-dots 容器，空时不渲染；每点带无障碍标签", () => {
  const dotSrc = sliceFunction(source, "actorStatusDotNode");
  assert.ok(dotSrc.includes("tree-actor-dots"), "应渲染 .tree-actor-dots 容器");
  assert.ok(dotSrc.includes("return null"), "空数组 / 无形态时不渲染容器");
  const makeSrc = sliceFunction(source, "makeStatusDot");
  assert.ok(makeSrc.includes("session-status-dot"), "应复用会话行的 session-status-dot 样式类");
  assert.ok(makeSrc.includes("presentation.kind"), "类名应带 kind（running/queued/error/unread）");
  assert.ok(makeSrc.includes('setAttribute("role", "img")'), "圆点应带 role=\"img\"");
  assert.ok(makeSrc.includes("aria-label"), "圆点应带 aria-label");
  assert.ok(makeSrc.includes("dot.title"), "圆点应带 title");
});

// ── AC-2/AC-6：圆点与 ⚙ 都在行尾区 ────────────────────────────────

test("AC-2/AC-6：agent 行内顺序为 label → 圆点 → ⚙（圆点在头像之后）", () => {
  const labelIdx = treeSrc.indexOf('el("span", "tree-label", a.name)');
  const orphanIdx = treeSrc.indexOf('el("span", "tree-tag tree-tag-warn"');
  const dotIdx = treeSrc.indexOf("actorStatusDotNode(actorStatusDotPresentation(agentState");
  const gearIdx = treeSrc.indexOf('el("button", "tree-settings", a.locked ? "🔒" : "⚙")');
  assert.ok(labelIdx > 0 && orphanIdx > labelIdx, "warn 标签应在 label 之后");
  assert.ok(dotIdx > orphanIdx && gearIdx > dotIdx, "圆点应在 warn 标签之后、⚙ 之前（都在行尾区）");
});

test("AC-4/AC-9：点组容器承载 auto 边距推到行尾且不缩（⚙ 跟随容器时取消自身推动）", () => {
  assert.match(css, /\.tree-actor-dots\s*\{[^}]*margin-left:\s*auto/, "容器承载 margin-left:auto");
  assert.match(css, /\.tree-actor-dots\s*\{[^}]*display:\s*inline-flex/, "容器应为 inline-flex");
  assert.match(css, /\.tree-actor-dots\s*\{[^}]*gap:\s*3px/, "点间距 3px");
  assert.match(css, /\.tree-actor-dots\s*\{[^}]*flex-shrink:\s*0/, "点组不缩（窄侧栏不换行不溢出）");
  assert.match(css, /\.tree-item \.tree-actor-dots \+ \.tree-settings\s*\{[^}]*margin-left:\s*0/);
});

// ── AC-3：⚙ 去状态化 ──────────────────────────────────────────────

test("AC-3：tree.js 不再给 ⚙ 挂 tree-settings-busy/unread 或按状态改写 title", () => {
  assert.ok(!treeSrc.includes("tree-settings-busy"), "不应再有 tree-settings-busy");
  assert.ok(!treeSrc.includes("tree-settings-unread"), "不应再有 tree-settings-unread");
  assert.ok(!treeSrc.includes("有新结果未查看"), "⚙ 不再改写未读 title（文案只属于圆点）");
});

test("AC-3：style.css 已删 busy/unread 规则与 gear-spin/gear-blink 动画", () => {
  for (const gone of ["tree-settings-busy", "tree-settings-unread", "gear-spin", "gear-blink"]) {
    assert.ok(!css.includes(gone), `style.css 不应再含 ${gone}`);
  }
});

// ── AC-4：⚙ 默认隐藏、仅悬停 / 选中显现，不产生布局跳动 ────────────

test("AC-4：.tree-settings 默认 opacity:0，行悬停 / 选中时显现", () => {
  assert.match(
    css,
    /:where\(\.tree-item, \.tree-project\) \.tree-settings\s*\{[^}]*opacity:\s*0/,
    "应有默认隐藏规则（opacity: 0；#567 用 :where 归零前缀特异性，让全局 :disabled token 规则能压过隐藏）",
  );
  assert.match(
    css,
    /\.tree-item:hover \.tree-settings[^{]*\{[^}]*opacity:\s*1/,
    "行悬停时应显现",
  );
  assert.match(
    css,
    /\.tree-item\.selected \.tree-settings[^{]*\{[^}]*opacity:\s*1/,
    "选中时应显现（移动端无 hover 仍可点）",
  );
  assert.match(
    css,
    /\.tree-project:hover \.tree-settings[^{]*\{[^}]*opacity:\s*1/,
    "项目行悬停时其 ⚙ 也应显现",
  );
});

test("AC-4：隐藏用 opacity 而非 display（按钮占位不塌陷），锁定项压暗改由全局 token 规则接管", () => {
  const hideRule = css.match(/:where\(\.tree-item, \.tree-project\) \.tree-settings\s*\{[^}]*\}/);
  assert.ok(hideRule, "应有隐藏规则");
  assert.ok(!hideRule[0].includes("display"), "不应使用 display 隐藏（会造成布局跳动）");
  // #567 等同改写：锁定项压暗不再单写 .tree-settings:disabled（原 opacity:.4），
  // 改由全局 :disabled token 规则接管，不再各处写死数值。
  assert.doesNotMatch(css, /\.tree-settings:disabled/, "不应再有 .tree-settings:disabled 独立补丁");
  assert.match(
    css,
    /button:disabled, input:disabled, select:disabled \{[^}]*opacity: var\(--disabled-opacity\)/s,
    "锁定项压暗由全局 :disabled token 规则接管",
  );
});

// ── AC-5：scope 文字标签移除，其它 tree-tag 保持原样 ───────────────

test("AC-5：agent 行不再渲染 scope 文字标签（项目/元）", () => {
  assert.ok(!treeSrc.includes('el("span", "tree-tag", tag)'), "不应再渲染 scope 标签");
  assert.ok(!treeSrc.includes('"meta" ? "元" : "项目"'), "scope 文案三元式应已删除");
});

test("AC-5：上级失效（tree-tag-warn）与锁定标识不被误删", () => {
  assert.ok(treeSrc.includes('tree-tag tree-tag-warn'), "agent 行应保留「上级失效」warn 标签");
  // 票 #451：系统设置「🌐 Agents」tab 已删除，抽屉里的 🔒锁 标签随之消失；
  // 锁定标识仍在左栏 Agent 行（🔒 按钮）上，不丢能力。
  assert.ok(treeSrc.includes('a.locked ? "🔒" : "⚙"'), "左栏 Agent 行仍区分锁定项");
  assert.ok(settingsSrc.includes("drawer-tag-"), "抽屉里的 tree-tag drawer-tag-* 应保持原样");
});