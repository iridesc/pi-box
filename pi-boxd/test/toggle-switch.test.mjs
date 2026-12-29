// 票 #565：全站 6 处启用/停用入口统一为滑动开关组件（toggle-switch.js）。
//
// 覆盖（逐条对应 issue 的 AC）：
// - AC-1：组件 DOM 结构与状态切换——role="switch"、aria-checked 随点击翻转、
//         aria-label/title 必填、无控件文字；setToggleSwitchChecked 只写状态不回调。
// - AC-2/AC-3/AC-4：6 处调用点全部改用组件（源码断言），端点与 payload 不变，
//         旧控件文字（已启用/已停用/启用这个定时任务/启用）从控件上移除。
// - AC-5：开关样式定义在 style.css（认 aria-checked），app.js 不内联开关样式。
//
// 纯前端切片测试（真实实现逐字切片 + 最小 DOM 垫片），不 import 后端模块、
// 不起网络、不触碰任何数据目录。
import test from "node:test";
import assert from "node:assert/strict";
import { loadFrontendSource, sliceFunction, WEB_DIR } from "./frontend-source.mjs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setLocale, t } from "../web/js/i18n.js";

// 票 #733：界面文案已迁移到 i18n 字典；本文件断言口径仍是中文，
// 统一切到 zh locale，并把 t 注入全局（new Function 切片代码在全局作用域求值）。
setLocale("zh");
globalThis.t = t;

const source = await loadFrontendSource();
const readWeb = (rel) => readFile(join(WEB_DIR, rel), "utf8");

// ── 最小 DOM 垫片（只覆盖 toggle-switch.js 用到的部分） ─────────────────────

class FakeNode {
  constructor(tag) {
    this.tagName = String(tag).toLowerCase();
    this.className = "";
    this.type = "";
    this.title = "";
    this.disabled = false;
    this.textContent = "";
    this._attrs = {};
    this._listeners = new Map();
  }
  setAttribute(name, value) { this._attrs[name] = String(value); }
  getAttribute(name) { return this._attrs[name] ?? null; }
  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    this._listeners.get(type).push(fn);
  }
  click() {
    return Promise.all([...(this._listeners.get("click") ?? [])].map((fn) => fn({ type: "click", target: this })));
  }
}

const document = { createElement: (tag) => new FakeNode(tag) };

/** 求值环境：切出组件的四个真实函数。 */
function makeComponent() {
  const src = [
    sliceFunction(source, "toggleSwitchChecked"),
    sliceFunction(source, "setToggleSwitchChecked"),
    sliceFunction(source, "setToggleSwitchLabel"),
    sliceFunction(source, "toggleSwitch"),
    "return { toggleSwitch, toggleSwitchChecked, setToggleSwitchChecked, setToggleSwitchLabel };",
  ].join("\n");
  return new Function("document", src)(document);
}

// ── AC-1：组件行为 ─────────────────────────────────────────────────────────

test("AC-1：开关是 role=switch 的胶囊按钮，aria-label/title 必填、无控件文字", () => {
  const { toggleSwitch } = makeComponent();
  const node = toggleSwitch({ checked: false, label: "启用报告功能" });
  assert.equal(node.tagName, "button");
  assert.equal(node.type, "button");
  assert.ok(String(node.className).split(/\s+/).includes("toggle-switch"));
  assert.equal(node.getAttribute("role"), "switch", "必须带 role=switch");
  assert.equal(node.getAttribute("aria-checked"), "false", "初值关");
  assert.equal(node.getAttribute("aria-label"), "启用报告功能");
  assert.equal(node.title, "启用报告功能", "裸开关必须带 title");
  assert.equal(node.textContent, "", "控件不得带文字");
  assert.throws(() => toggleSwitch({ checked: true }), /label/, "缺 label 必须报错");
});

test("AC-1：点击翻转 aria-checked 并把新状态交给 onChange；再点翻回", async () => {
  const { toggleSwitch, toggleSwitchChecked } = makeComponent();
  const seen = [];
  const node = toggleSwitch({ checked: false, label: "启停", onChange: (checked) => seen.push(checked) });
  await node.click();
  assert.equal(node.getAttribute("aria-checked"), "true", "点一下 aria-checked 翻到 true");
  assert.equal(toggleSwitchChecked(node), true);
  assert.deepEqual(seen, [true], "onChange 收到新状态 true");
  await node.click();
  assert.equal(node.getAttribute("aria-checked"), "false");
  assert.deepEqual(seen, [true, false], "再点收到新状态 false");
});

test("AC-1：setToggleSwitchChecked 只写状态、不触发 onChange（供失败回滚）", async () => {
  const { toggleSwitch, setToggleSwitchChecked } = makeComponent();
  const seen = [];
  const node = toggleSwitch({ checked: true, label: "启停", onChange: (checked) => seen.push(checked) });
  setToggleSwitchChecked(node, false);
  assert.equal(node.getAttribute("aria-checked"), "false");
  assert.deepEqual(seen, [], "写状态不得触发回调");
  await node.click();
  assert.deepEqual(seen, [true], "回滚后点击从 false 翻到 true");
});

test("AC-3：setToggleSwitchLabel 同步更新 aria-label 与 title，不触发 onChange", async () => {
  const { toggleSwitch, setToggleSwitchChecked, setToggleSwitchLabel } = makeComponent();
  const seen = [];
  const node = toggleSwitch({ checked: true, label: "点击停用", onChange: (checked) => seen.push(checked) });
  // 失败回滚场景：状态与文案都要能单独回写（票 #565 F-2）。
  setToggleSwitchChecked(node, false);
  setToggleSwitchLabel(node, "点击启用");
  assert.equal(node.getAttribute("aria-checked"), "false");
  assert.equal(node.getAttribute("aria-label"), "点击启用");
  assert.equal(node.title, "点击启用", "title 与 aria-label 同源更新");
  assert.deepEqual(seen, [], "写文案不得触发回调");
});

// ── AC-2：6 处调用点改用组件（源码断言） ─────────────────────────────────────

const schedulesSrc = await readWeb("js/schedules.js");
const skillsSrc = await readWeb("js/skills-drawer.js");
const mcpSrc = await readWeb("js/mcp-drawer.js");
const agentEditorSrc = await readWeb("js/agent-editor.js");
const appSrc = await readWeb("app.js");
const styleSrc = await readWeb("style.css");
const settingsSrc = await readWeb("js/settings.js");

const COMPONENT_IMPORT = /import \{[^}]*toggleSwitch[^}]*\} from "\.\/toggle-switch\.js"/;

test("AC-2/AC-3：定时任务卡片徽标换成开关（无文字），端点与 payload 不变", () => {
  assert.match(schedulesSrc, COMPONENT_IMPORT, "schedules.js 必须引入组件");
  const card = sliceFunction(schedulesSrc, "fillScheduleList");
  assert.match(card, /toggleSwitch\(\{/, "卡片启用/停用改用滑动开关");
  assert.doesNotMatch(card, /schedule-badge|已启用|已停用/, "徽标文字从控件上移除");
  const enabledCall = sliceFunction(schedulesSrc, "setScheduleEnabled");
  assert.match(enabledCall, /"\/api\/schedules\/enabled"/, "端点不变");
  assert.match(enabledCall, /JSON\.stringify\(\{ project, id, enabled \}\)/, "payload 不变");
  // 开关落位标题行最右端（票 #565 F-1：margin-left:auto 只推右缘不改顺序，
  // 开关必须在 kind 徽标与任务名之后追加）。
  assert.match(card, /title\.appendChild\(enabledToggle\)/, "开关挂在标题行（CSS 靠 margin-left:auto 落最右端）");
  const iToggle = card.indexOf("title.appendChild(enabledToggle)");
  const iKind = card.indexOf('"schedule-kind"');
  const iName = card.indexOf('el("strong"');
  assert.ok(iToggle > iKind && iToggle > iName,
    "开关的 append 必须在 kind 徽标与任务名之后（否则 margin-left:auto 不改顺序，开关不在最右端）");
});

test("AC-2/AC-3：定时任务编辑弹窗去掉「启用这个定时任务」控件文字，保存 payload 不变", () => {
  const editor = sliceFunction(schedulesSrc, "openScheduleEditor");
  assert.match(editor, /toggleSwitch\(\{/, "弹窗启用行改用滑动开关");
  assert.match(editor, /enabled: toggleSwitchChecked\(enabled\)/, "保存读开关状态（payload 字段不变）");
  assert.doesNotMatch(editor, /enabled\.checked|checkbox-item schedule-enabled/, "不再用 checkbox 控件");
});

test("AC-2/AC-4：skill 行尾开关改用组件，/api/skills/toggle payload 不变", () => {
  assert.match(skillsSrc, COMPONENT_IMPORT, "skills-drawer.js 必须引入组件");
  assert.match(skillsSrc, /toggleSwitch\(\{/, "skill 行尾改用滑动开关");
  assert.match(skillsSrc, /label: t\("skills\.enableDisableGlobally"\)/, "语义靠 title/aria-label 承载（票 #733 走 i18n key）");
  assert.match(skillsSrc, /"\/api\/skills\/toggle"/, "端点不变");
  assert.match(skillsSrc, /JSON\.stringify\(\{ name: s\.name, enabled: checked \}\)/, "payload 不变");
  assert.doesNotMatch(skillsSrc, /toggle\.type = "checkbox"/, "不再用裸 checkbox");
});

test("AC-2/AC-4：MCP 行尾开关改用组件，/api/mcp payload 不变", () => {
  assert.match(mcpSrc, COMPONENT_IMPORT, "mcp-drawer.js 必须引入组件");
  assert.match(mcpSrc, /toggleSwitch\(\{/, "MCP 行尾改用滑动开关");
  assert.match(mcpSrc, /label: t\("mcp\.enableDisable"\)/, "语义靠 title/aria-label 承载（票 #733 走 i18n key）");
  assert.match(mcpSrc, /config: \{ \.\.\.config, enabled: checked \}/, "payload 不变（enabled 取新状态）");
  assert.doesNotMatch(mcpSrc, /toggle\.type = "checkbox"/, "不再用裸 checkbox");
});

test("AC-2/AC-3：直属 Agent 行「启用」文字换成开关，落位行最右端", () => {
  assert.match(agentEditorSrc, COMPONENT_IMPORT, "agent-editor.js 必须引入组件");
  const row = sliceFunction(agentEditorSrc, "directAgentRow");
  assert.match(row, /toggleSwitch\(\{/, "启用开关改用滑动组件");
  assert.match(row, /checkbox\.onChange\(checked\)/, "回调契约不变");
  assert.doesNotMatch(row, /direct-agent-enable|"启用"/, "行内不再有「启用」文字控件");
  // 开关必须追加在行的所有既有内容之后（行最右端）。
  const switchIdx = row.indexOf("toggleSwitch({");
  const appendIdx = row.indexOf("row.appendChild(toggle)");
  const readOnlyIdx = row.indexOf("只读");
  assert.ok(switchIdx > 0 && appendIdx > switchIdx, "先建开关再追加");
  assert.ok(appendIdx > readOnlyIdx, "追加发生在 readOnly 分支之后（行最右端）");
});

test("AC-2/AC-3/AC-4：项目设置「启用报告功能」换滑动开关，端点与 payload 不变", () => {
  assert.match(appSrc, /from "\.\/js\/toggle-switch\.js"/, "app.js 必须引入组件");
  const reports = sliceFunction(appSrc, "buildReportsToggle");
  assert.match(reports, /reportsToggle = toggleSwitch\(\{/, "改用滑动开关");
  assert.match(reports, /label: t\("app\.enableReports"\)/, "语义靠行标签 + aria-label/title（票 #733 走 i18n key）");
  assert.match(reports, /"\/api\/projects\/reports-enabled"/, "端点不变");
  assert.match(reports, /reportsEnabled: checked/, "payload 不变");
  assert.match(reports, /formRow\(t\("app\.enableReports"\), reportsToggle\)/, "仍在项目设置表单行内（票 #733 走 i18n key）");
  assert.doesNotMatch(reports, /reportsToggle\.type = "checkbox"/, "不再用裸 checkbox");
});

// ── AC-5：样式只在 style.css，认 aria-checked，不内联 ────────────────────────

test("AC-5：开关样式定义在 style.css（认 aria-checked），app.js 不内联开关样式", () => {
  assert.match(styleSrc, /\.toggle-switch\s*\{/, "style.css 有 .toggle-switch 基础样式");
  assert.match(styleSrc, /\.toggle-switch\[aria-checked="true"\]/, "开态样式认 aria-checked");
  assert.match(styleSrc, /\.toggle-switch::after/, "圆形滑块用 ::after，控件无子文字");
  assert.doesNotMatch(styleSrc, /\.schedule-badge/, "被新开关取代的 schedule-badge 补丁样式已清理");
  assert.doesNotMatch(appSrc, /cursor/, "app.js 不内联 cursor（开关交互样式全在 style.css）");
  assert.doesNotMatch(settingsSrc, /toggle-switch|cursor:/, "settings.js 不内联开关样式");
});

test("AC-2：6 处调用点开关都落位行最右端（CSS margin-left:auto 或行尾追加）", () => {
  assert.match(styleSrc, /\.schedule-card-title \.toggle-switch/, "定时任务卡片：标题行内落最右端");
  assert.match(styleSrc, /\.schedule-enabled \.toggle-switch/, "编辑弹窗：启用行内落最右端");
  assert.match(styleSrc, /\.form-row > \.toggle-switch/, "项目设置：表单行内落最右端");
  assert.match(styleSrc, /\.direct-agent-row \.toggle-switch/, "直属 Agent 行内落最右端");
  // skill / MCP 行：开关是 drawer-row-actions 的最后一个子节点（行内最右端）。
  for (const src of [skillsSrc, mcpSrc]) {
    const actionsIdx = src.lastIndexOf("drawer-row-actions");
    const appendIdx = src.indexOf("actions.appendChild(toggle)");
    const mcpAppend = src.indexOf("acts.appendChild(toggle)");
    const toggleAppend = Math.max(appendIdx, mcpAppend);
    assert.ok(actionsIdx >= 0 && toggleAppend > actionsIdx, "开关追加在行操作区");
  }
});