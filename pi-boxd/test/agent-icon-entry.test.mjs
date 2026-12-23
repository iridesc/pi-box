// 票 #330：agent 头像改图标入口从左栏搬进 agent 设置弹窗（openAgentEditor）。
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

const source = await loadFrontendSource();
const treeSrc = await readFile(join(WEB_DIR, "js", "tree.js"), "utf8");

// 票 #473：编辑器主体拆到 buildAgentEditor（openAgentEditor 是防重入薄入口），静态断言改切主体。
const editorSrc = sliceFunction(source, "buildAgentEditor");

// renderAgentNode 是箭头函数（const renderAgentNode = ...），sliceFunction 不适用；
// 按标记切出它的源码段（定义起 → 首个根的渲染循环前）。
const nodeStart = treeSrc.indexOf("const renderAgentNode =");
const nodeEnd = treeSrc.indexOf("for (const a of agents.filter");
assert.ok(nodeStart >= 0 && nodeEnd > nodeStart, "tree.js 里找不到 renderAgentNode 源码段");
const agentNodeSrc = treeSrc.slice(nodeStart, nodeEnd);

test("AC-1：openAgentEditor 基本信息区提供图标编辑入口（选择器 + 保存到 /api/entities/icon）", () => {
  assert.match(editorSrc, /formRow\("图标", iconRowControl\)/, "基本信息区渲染「图标」行");
  assert.match(editorSrc, /if \(!isNew\) \{[\s\S]*?iconRowControl = el\("div", "agent-icon-row"/, "仅已落盘 Agent 构建图标行");
  assert.match(editorSrc, /openIconPicker\(\{[\s\S]*?title: `Agent 图标 · /, "图标行打开既有 emoji 选择器");
  assert.match(editorSrc, /const iconTarget = existing\.path \?\? existing\.name/, "身份统一用 path（缺省 name）");
  assert.match(
    editorSrc,
    /saveEntityIcon\(\{ kind: "agent", project, name: iconTarget, scope, icon \}\)/,
    "保存走既有 saveEntityIcon（POST /api/entities/icon，kind=agent）",
  );
  assert.match(editorSrc, /iconPreview\.textContent = icon \|\| DEFAULT_ICONS\.agent/, "保存后弹窗内预览立即反映新图标");
});

test("AC-2：renderAgentNode 的头像不再以 openIconPicker 为点击动作，title 不写「点击修改图标」", () => {
  assert.doesNotMatch(agentNodeSrc, /openIconPicker/, "头像行内不得再打开 emoji 选择器");
  assert.doesNotMatch(agentNodeSrc, /点击修改图标/, "头像 title 不再提示点击修改图标");
  assert.doesNotMatch(agentNodeSrc, /iconButton/, "头像不再是可点击的 iconButton");
  assert.match(agentNodeSrc, /el\("span", `agent-avatar agent-avatar-\$\{a\.scope\}`, avatarText\)/, "头像改为纯展示 span");
  assert.match(agentNodeSrc, /avatar\.title = scopeLabel/, "title 只写 scope 名称");
  // 左栏项目 / 助理的图标入口不在本票范围内，保持不变。
  assert.match(treeSrc, /openIconPicker\(\{[\s\S]*?title: `项目图标/, "项目图标入口保留在左栏");
  assert.match(treeSrc, /openIconPicker\(\{[\s\S]*?title: `助理图标/, "助理图标入口保留在左栏");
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