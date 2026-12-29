// 票 #431（UI 侧静态断言）：agent / 助理编辑器把「🔗 遗传提示词」
// 「💬 提示词」「🔗 当前生效链」合并为一个「💬 提示词」模块，含三个文本框：
// 上级遗传提示词（只读，排除 self）→ 下级传播提示词（heredity）→ 角色提示词。
// 沿用既有 seam（同 agent-session-mode-ui.test.mjs）：从前端源码切片做静态断言
// + 纯函数直接求值。环境无浏览器，弹窗交互需人工复核。
import test from "node:test";
import assert from "node:assert/strict";
import { loadFrontendSource, sliceFunction } from "./frontend-source.mjs";
import { setLocale, t } from "../web/js/i18n.js";

// 票 #733：界面文案已迁移到 i18n 字典；本文件断言口径仍是中文，
// 统一切到 zh locale，并把 t 注入全局（new Function 切片代码在全局作用域求值）。
setLocale("zh");
globalThis.t = t;

const source = await loadFrontendSource();

// ── AC-1：合并为一个「提示词」模块，独立遗传/生效链模块不再存在 ─────────────

test("AC-1：agent 编辑器不再有独立「🔗 遗传提示词」「🔗 当前生效链」模块", () => {
  const segment = sliceFunction(source, "buildAgentEditor");
  assert.ok(!segment.includes('id: "heredity"'), "遗传提示词编辑不再是独立 section");
  assert.ok(!segment.includes('id: "heredity-preview"'), "当前生效链 section 已删除");
  assert.ok(!segment.includes('label: "🔗 遗传提示词"'), "导航里没有独立的遗传提示词入口");
  assert.ok(!segment.includes('label: "🔗 当前生效链"'), "导航里没有独立的当前生效链入口");
  assert.match(segment, /label: t\("common\.prompts"\)/, "只保留一个「💬 提示词」模块（票 #733 改走 i18n key）");
});

test("AC-1：助理编辑器同样合并，无独立遗传提示词模块", () => {
  const segment = sliceFunction(source, "buildAssistantEditor");
  assert.ok(!segment.includes('id: "heredity"'), "助理编辑器遗传提示词不再是独立 section");
  assert.ok(!segment.includes('label: "🔗 遗传提示词"'), "助理导航里没有独立的遗传提示词入口");
  assert.match(segment, /label: t\("common\.prompts"\)/, "助理只保留一个「💬 提示词」模块（票 #733 改走 i18n key）");
});

test("AC-1：合并模块自上而下三个文本框（上级 → 下级传播 → 角色）", () => {
  for (const fn of ["buildAgentEditor", "buildAssistantEditor"]) {
    const segment = sliceFunction(source, fn);
    const upstreamAt = segment.indexOf("appendUpstreamHeredityBox(container");
    const heredityAt = segment.indexOf("container.appendChild(heredityInput)");
    const promptAt = segment.indexOf("container.appendChild(promptEditor.wrapper)");
    assert.ok(upstreamAt >= 0, `${fn}：提示词模块里渲染上级遗传只读框`);
    assert.ok(heredityAt > upstreamAt, `${fn}：下级传播提示词框在上级框之后`);
    assert.ok(promptAt > heredityAt, `${fn}：角色提示词框在下级传播框之后`);
  }
});

// ── AC-2：上级遗传提示词只读 + 空态 ─────────────────────────────────────────

test("AC-2：上级框只读（readOnly）且复用 .cfg-textarea 样式", () => {
  const fn = sliceFunction(source, "appendUpstreamHeredityBox");
  assert.match(fn, /box\.readOnly = true/, "上级框是只读 textarea");
  assert.match(fn, /cfg-textarea agent-upstream-heredity-input/, "复用 .cfg-textarea 样式");
});

test("AC-2：无任何上级条目时显示「暂无遗传提示词」空态，不给空白框", () => {
  assert.match(source, /export const HEREDITY_UPSTREAM_EMPTY_KEY = "agent\.noHeredityPromptsYet"/);
  const fn = sliceFunction(source, "appendUpstreamHeredityBox");
  assert.match(fn, /upstream\.length === 0/);
  assert.match(fn, /HEREDITY_UPSTREAM_EMPTY_KEY/);
});

// ── AC-6：上级不含自己（纯函数求值） ────────────────────────────────────────

test("AC-6：excludeSelfHeredityLayers 排除 self:true 的层，外→内顺序不变", () => {
  const fnSource = sliceFunction(source, "excludeSelfHeredityLayers");
  const excludeSelfHeredityLayers = new Function(`${fnSource}; return excludeSelfHeredityLayers;`)();
  const chain = [
    { source: "系统", entries: ["系统约定"], self: false },
    { source: "项目助理", entries: ["助理约定"], self: false },
    { source: "lead/worker", entries: ["自己约定"], self: true },
  ];
  assert.deepEqual(excludeSelfHeredityLayers(chain).map((l) => l.source), ["系统", "项目助理"]);
  assert.deepEqual(excludeSelfHeredityLayers([{ source: "项目助理", self: true }]), [], "self 层被排除后可以为空");
  assert.deepEqual(excludeSelfHeredityLayers(null), []);
});

test("AC-2：上级框文本保留来源（[来源] 前缀，外→内），不只列条目", () => {
  const fnSource = sliceFunction(source, "formatUpstreamHeredityText");
  const formatUpstreamHeredityText = new Function(`${fnSource}; return formatUpstreamHeredityText;`)();
  const text = formatUpstreamHeredityText([
    { source: "系统", entries: ["系统约定"], self: false },
    { source: "项目助理", entries: ["助理约定"], self: false },
  ]);
  assert.equal(text, "[系统] 系统约定\n[项目助理] 助理约定");
});

// ── AC-5：助理编辑器不传 path（后端允许缺省） ───────────────────────────────

test("AC-5：助理编辑器以上级链取数不传 path（等价 agentPath:null）", () => {
  const segment = sliceFunction(source, "buildAssistantEditor");
  assert.match(segment, /appendUpstreamHeredityBox\(container, \{ project: proj, path: null, excludeSelf: true \}\)/,
    "助理编辑器 path:null + 排除 self（项目助理层=自己）");
});

test("AC-5/AC-6：agent 编辑器按自身路径拉链并排除 self；新建 Agent 用上级路径整条作上级", () => {
  const segment = sliceFunction(source, "buildAgentEditor");
  assert.match(segment, /existing\?\.path\s*\n?\s*\? \{ path: existing\.path, excludeSelf: true \}/,
    "已落盘 Agent：按自身路径拉取并排除 self 层");
  assert.match(segment, /currentParent\s*\n?\s*\? \{ path: currentParent, excludeSelf: false \}/,
    "新建 Agent：上级路径的链整条都是上级，不排除 self");
  assert.match(segment, /\{ path: null, excludeSelf: false \}/,
    "新建根层 Agent：无 path（系统 + 助理层都是上级）");
});

test("AC-5：预览组件只发 GET 请求，不写回任何字段", () => {
  const fn = sliceFunction(source, "appendUpstreamHeredityBox");
  assert.match(fn, /\/api\/agents\/heredity-preview\?project=/);
  assert.doesNotMatch(fn, /method:\s*"POST"/, "上级框组件不发任何写请求");
  // path 缺省时不带 path 参数（助理路径）。
  assert.match(fn, /path \? `&path=\$\{encodeURIComponent\(path\)\}` : ""/);
});

// ── AC-7：保存仍提交 heredity + instructions，字段不变 ──────────────────────

test("AC-7：两套编辑器保存仍提交 heredity（按行拆分）与 instructions", () => {
  const agentSegment = sliceFunction(source, "buildAgentEditor");
  assert.match(agentSegment, /heredity: parseHeredityLines\(heredityInput\.value\)/);
  assert.match(agentSegment, /instructions: prompt/);
  const asstSegment = sliceFunction(source, "buildAssistantEditor");
  assert.match(asstSegment, /heredity: parseHeredityLines\(heredityInput\.value\)/);
  assert.match(asstSegment, /instructions: prompt/);
});

test("回归：弹窗各 section id 唯一（合并后不互相覆盖）", () => {
  // openSectionedModal 用 section.id 做 Map 键切换 tab；重复 id 会让前一个 tab 永远无法显示。
  for (const fn of ["buildAgentEditor", "buildAssistantEditor"]) {
    const anchor = source.indexOf(`function ${fn}(`);
    const end = source.indexOf("openSectionedModal(", anchor);
    const segment = source.slice(anchor, end);
    const ids = [...segment.matchAll(/id: "([a-z-]+)"/g)].map((m) => m[1]);
    assert.ok(ids.length >= 2, `${fn} sections 数量异常：${ids.join(", ")}`);
    assert.equal(new Set(ids).size, ids.length, `${fn} 重复 section id：${ids.join(", ")}`);
  }
});