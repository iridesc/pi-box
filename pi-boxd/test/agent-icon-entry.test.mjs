// 票 #330：agent 头像改图标入口从左栏搬进 agent 设置弹窗（openAgentEditor）。
// 票 #713：头像的作用域圆圈（agent-avatar-project/global）与活跃 Agent 圆形底移除，
// 头像只带中性 class `agent-avatar`，样式只留布局。
//
// 沿用既有前端单测 seam：从拼接后的前端源码里切出真实实现做静态断言。
// 环境无浏览器，弹窗交互的动态验证由 tester 在隔离实例上做（AC-6）。
//
// 覆盖：
// - AC-1：openAgentEditor 提供图标编辑入口（openIconPicker + saveEntityIcon kind:"agent"），
//   基本信息区有「图标」行，且仅对已落盘 Agent 渲染；
// - AC-2：renderAgentNode 的头像不再是图标编辑入口（不挂 openIconPicker，
//   title 不写「点击修改图标」）；
// - AC-3：元项目 Agent（scope==="meta"）在本弹窗也可改图标（票 #451 起与项目 Agent 同一条路径）；
// - AC-4（前端侧）：/api/agents 保存 payload 不带 icon，不会把已自定义图标冲掉。
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { WEB_DIR, loadFrontendSource, sliceFunction } from "./frontend-source.mjs";
import { setLocale, t } from "../web/js/i18n.js";

// 票 #733：界面文案已迁移到 i18n 字典；本文件断言口径仍是中文，
// 统一切到 zh locale，并把 t 注入全局（new Function 切片代码在全局作用域求值）。
setLocale("zh");
globalThis.t = t;

const source = await loadFrontendSource();
const treeSrc = await readFile(join(WEB_DIR, "js", "tree.js"), "utf8");
const styleCss = await readFile(join(WEB_DIR, "style.css"), "utf8");

/** 取 style.css 里某个选择器的规则块（选择器必须在行首，避免误抓 .active-agent-avatar-badge 等）。 */
function cssRule(selector) {
  const m = styleCss.match(new RegExp(`(^|\\n)\\s*${selector.replace(/\./g, "\\.")}\\s*\\{[^}]*\\}`));
  return m ? m[0] : null;
}

// 票 #473：编辑器主体拆到 buildAgentEditor（openAgentEditor 是防重入薄入口），静态断言改切主体。
const editorSrc = sliceFunction(source, "buildAgentEditor");

// renderAgentNode 是箭头函数（const renderAgentNode = ...），sliceFunction 不适用；
// 按标记切出它的源码段（定义起 → 首个根的渲染循环前）。
const nodeStart = treeSrc.indexOf("const renderAgentNode =");
const nodeEnd = treeSrc.indexOf("for (const a of agents.filter");
assert.ok(nodeStart >= 0 && nodeEnd > nodeStart, "tree.js 里找不到 renderAgentNode 源码段");
const agentNodeSrc = treeSrc.slice(nodeStart, nodeEnd);

test("AC-1：openAgentEditor 基本信息区提供图标编辑入口（选择器 + 保存到 /api/entities/icon）", () => {
  assert.match(editorSrc, /formRow\(t\("common\.icon"\), iconRowControl\)/, "基本信息区渲染「图标」行");
  assert.match(editorSrc, /if \(!isNew\) \{[\s\S]*?iconRowControl = el\("div", "agent-icon-row"/, "仅已落盘 Agent 构建图标行");
  assert.match(editorSrc, /openIconPicker\(\{[\s\S]*?title: t\("agent\.agentIconName"/, "图标行打开既有 emoji 选择器");
  assert.match(editorSrc, /const iconTarget = existing\.path \?\? existing\.name/, "身份统一用 path（缺省 name）");
  assert.match(
    editorSrc,
    /saveEntityIcon\(\{ kind: "agent", project, name: iconTarget, scope, icon \}\)/,
    "保存走既有 saveEntityIcon（POST /api/entities/icon，kind=agent）",
  );
  assert.match(editorSrc, /iconPreview\.textContent = icon \|\| DEFAULT_ICONS\.agent/, "保存后弹窗内预览立即反映新图标");
});

test("票 #713 AC-2：agent-editor 图标预览只带中性 agent-avatar class", () => {
  assert.match(editorSrc, /el\("span", "agent-avatar", existing\.icon \|\| DEFAULT_ICONS\.agent\)/, "弹窗图标预览不再拼作用域 class");
  assert.doesNotMatch(editorSrc, /agent-avatar-/, "弹窗内不再出现 agent-avatar-<scope>");
});

test("AC-2：renderAgentNode 的头像不再以 openIconPicker 为点击动作，title 不写「点击修改图标」", () => {
  assert.doesNotMatch(agentNodeSrc, /openIconPicker/, "头像行内不得再打开 emoji 选择器");
  assert.doesNotMatch(agentNodeSrc, /点击修改图标/, "头像 title 不再提示点击修改图标");
  assert.doesNotMatch(agentNodeSrc, /iconButton/, "头像不再是可点击的 iconButton");
  // 票 #713：不再拼作用域 class，只带中性 agent-avatar。
  assert.match(agentNodeSrc, /el\("span", "agent-avatar", avatarText\)/, "头像是纯展示 span，只带中性 agent-avatar class");
  assert.doesNotMatch(agentNodeSrc, /agent-avatar-/, "不再拼 agent-avatar-<scope> 作用域 class");
  // 票 #737：项目 / 助理图标入口也已从左栏搬进各自配置弹窗，左栏不再有可点图标。
  assert.doesNotMatch(treeSrc, /openIconPicker\(\{[\s\S]*?title: t\("app\.projectIconName"/, "项目图标入口不再在左栏");
  assert.doesNotMatch(treeSrc, /openIconPicker\(\{[\s\S]*?title: t\("asst\.assistantIconProject"/, "助理图标入口不再在左栏");
  assert.doesNotMatch(treeSrc, /点击修改图标/, "左栏不再有「点击修改图标」文案");
  assert.doesNotMatch(treeSrc, /iconButton/, "iconButton 已从 tree.js 删除");
});

test("票 #737 AC-2：项目设置弹窗（buildProjectNameForm）提供图标编辑入口", () => {
  // 票 #782：元项目判定收敛为 isMeta 局部量（同一判据：oldName === state.metaProject）。
  const formSrc = sliceFunction(source, "buildProjectNameForm");
  assert.match(formSrc, /const isMeta = oldName === state\.metaProject/, "元项目判据不变（oldName === state.metaProject）");
  assert.match(formSrc, /if \(!isMeta\) \{[\s\S]*?openIconPicker/, "元项目不提供图标修改入口");
  assert.match(formSrc, /formRow\(t\("common\.icon"\), iconRowControl\)/, "基本信息区渲染「图标」行");
  assert.match(formSrc, /openIconPicker\(\{[\s\S]*?title: t\("app\.projectIconName"/, "图标行打开既有 emoji 选择器");
  assert.match(
    formSrc,
    /saveEntityIcon\(\{ kind: "project", project: oldName, icon \}\)/,
    "保存走既有 saveEntityIcon（POST /api/entities/icon，kind=project）",
  );
  assert.match(formSrc, /iconPreview\.textContent = iconOf\("project", oldName\)/, "保存后弹窗内预览立即更新");
});

test("票 #737 AC-3：助理编辑弹窗（buildAssistantEditor）提供图标编辑入口", () => {
  const editorSrc = sliceFunction(source, "buildAssistantEditor");
  assert.match(editorSrc, /formRow\(t\("common\.icon"\), iconRowControl\)/, "基本信息区渲染「图标」行");
  assert.match(editorSrc, /openIconPicker\(\{[\s\S]*?title: t\("asst\.assistantIconProject"/, "图标行打开既有 emoji 选择器");
  assert.match(
    editorSrc,
    /saveEntityIcon\(\{ kind: "assistant", project: proj, icon \}\)/,
    "保存走既有 saveEntityIcon（POST /api/entities/icon，kind=assistant）",
  );
  assert.match(editorSrc, /iconPreview\.textContent = iconOf\("assistant", proj\)/, "保存后弹窗内预览立即更新");
});

test("票 #713 AC-3：头像不再写 scope title（pathHint 属于 label，保留）", () => {
  assert.doesNotMatch(agentNodeSrc, /avatar\.title/, "agent-avatar 上不再有 title");
  assert.doesNotMatch(agentNodeSrc, /scopeLabel/, "scope 名称展示已删除");
  assert.match(agentNodeSrc, /label\.title = `\$\{a\.path\}（\$\{pathHint\}）`/, "label 的 pathHint title 保留");
});

test("票 #713 AC-1/AC-4/AC-6：头像圆圈装饰从 style.css 移除（#727：允许显式透明底）", () => {
  const avatarRule = cssRule(".agent-avatar");
  assert.ok(avatarRule, ".agent-avatar 布局规则保留");
  assert.doesNotMatch(avatarRule, /box-shadow|border\s*:/, ".agent-avatar 只保留布局，不设描边");
  // 票 #727 AC-2：防御性显式透明底（唯一允许的 background 取值）。
  assert.match(avatarRule, /background:\s*transparent;/, ".agent-avatar 背景只允许 transparent");
  assert.doesNotMatch(avatarRule.replace(/background:\s*transparent;/g, ""), /background/, ".agent-avatar 背景只允许 transparent");
  assert.match(avatarRule, /border-radius/, "border-radius 可留以容纳字符");

  assert.doesNotMatch(styleCss, /\.agent-avatar-project\s*\{[^}]*(background|box-shadow)/, ".agent-avatar-project 无背景/描边样式");
  assert.doesNotMatch(styleCss, /agent-avatar-global/, ".agent-avatar-global 死样式整条删除");

  const activeAvatarRule = cssRule(".active-agent-avatar");
  assert.ok(activeAvatarRule, ".active-agent-avatar 布局规则保留（尺寸/对齐不回归）");
  // 票 #727 AC-1：显式透明底 + 无边框（不再回落到 UA 默认按钮底色）。
  assert.match(activeAvatarRule, /background:\s*transparent;/, ".active-agent-avatar 显式透明底");
  assert.match(activeAvatarRule, /border:\s*none;/, ".active-agent-avatar 显式无边框");
  assert.doesNotMatch(activeAvatarRule, /box-shadow|border-radius/, ".active-agent-avatar 无圆圈装饰残留");
  assert.match(activeAvatarRule, /width: 24px/, "尺寸保留");
  assert.doesNotMatch(styleCss, /\.active-agent-avatar:hover\s*\{[^}]*background/, "hover 不再改背景");

  // AC-5：.active-agent-more 胶囊样式不动。
  assert.match(styleCss, /\.active-agent-more\s*\{[^}]*background: #21262d/, ".active-agent-more 胶囊样式保留");
});

test("AC-3：元项目 Agent 的图标入口在本弹窗（票 #451 起「🌐 Agents」tab 已删除）", () => {
  // 票 #451：系统设置里的「🌐 Agents」tab 已删除，元项目 Agent 的图标改入口
  // 与项目 Agent 统一到本弹窗（后端 /api/entities/icon 支持 scope=meta）。
  assert.doesNotMatch(editorSrc, /if \(isMeta\) \{[\s\S]*?只读展示/, "元项目 Agent 不再只读展示图标");
  assert.doesNotMatch(editorSrc, /系统设置 → 元项目 Agents/, "不得再指向已删除的 tab");
  const pickerCalls = editorSrc.match(/openIconPicker\(/g) ?? [];
  assert.equal(pickerCalls.length, 1, "弹窗内只有一个图标选择器入口（元项目与项目共用）");
});

test("AC-4（前端侧）：/api/agents 保存 payload 不带 icon，改其它字段不会冲掉图标", () => {
  const bodyStart = editorSrc.indexOf('body: JSON.stringify({');
  assert.ok(bodyStart >= 0, "openAgentEditor 应构造 /api/agents 请求体");
  const bodyEnd = editorSrc.indexOf("});", bodyStart);
  const payload = editorSrc.slice(bodyStart, bodyEnd);
  assert.doesNotMatch(payload, /icon/, "保存其它字段的 payload 不得携带 icon（后端未传即保留现有值）");
});