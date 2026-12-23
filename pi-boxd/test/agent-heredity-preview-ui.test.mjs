// 票 #390（UI 侧静态断言）：Agent 编辑弹窗有只读「当前生效链」tab；
// 预览无任何输入控件；空链显示明确空态文案；数据来自只读 GET 端点。
// 沿用既有 seam（同 agent-session-mode-ui.test.mjs）：从前端源码切片做静态断言。
// 环境无浏览器，弹窗交互需人工复核。
import test from "node:test";
import assert from "node:assert/strict";
import { loadFrontendSource, sliceFunction } from "./frontend-source.mjs";

const source = await loadFrontendSource();

test("AC-1：Agent 编辑弹窗有「当前生效链」只读 tab，接入 appendHeredityPreview", () => {
  const anchor = source.indexOf("function openAgentEditor(");
  assert.ok(anchor >= 0, "前端源码里找不到 openAgentEditor");
  const segment = source.slice(anchor, anchor + 16000);
  assert.match(segment, /label: "🔗 当前生效链"/, "sections 里有当前生效链 tab");
  assert.match(segment, /appendHeredityPreview\(container, \{ project, path: existing\.path \}\)/,
    "tab 渲染时以该 Agent 路径拉预览");
});

test("AC-1：层标签口径为 系统 / 项目助理 / 祖先 / 本 Agent", () => {
  const fn = sliceFunction(source, "heredityLayerLabel");
  assert.match(fn, /layer\.self[\s\S]*"本 Agent"/);
  assert.match(fn, /"系统"[\s\S]*"系统"/);
  assert.match(fn, /"项目助理"[\s\S]*"项目助理"/);
  assert.match(fn, /return "祖先"/);
});

test("AC-2：整条链为空时显示「暂无遗传提示词」空态文案", () => {
  const fn = sliceFunction(source, "appendHeredityPreview");
  assert.match(source, /const HEREDITY_PREVIEW_EMPTY = "暂无遗传提示词"/);
  assert.match(fn, /chain\.length === 0/);
  assert.match(fn, /HEREDITY_PREVIEW_EMPTY/);
});

test("AC-3：预览只发 GET 请求拉 /api/agents/heredity-preview，不写回任何字段", () => {
  const fn = sliceFunction(source, "appendHeredityPreview");
  assert.match(fn, /\/api\/agents\/heredity-preview\?project=/);
  assert.doesNotMatch(fn, /method:\s*"POST"/, "预览组件不发任何写请求");
  // 保存行为不因票 #390 改变：本票新增的「当前生效链」tab 区块内
  // 没有 heredity 保存字段、没有任何写请求。
  // （openAgentEditor 保存 payload 里的 heredity 字段由票 #388 引入，不属本票。）
  const anchor = source.indexOf("function openAgentEditor(");
  const segment = source.slice(anchor, anchor + 16000);
  const previewStart = segment.indexOf('label: "🔗 当前生效链"');
  assert.ok(previewStart >= 0, "找不到当前生效链 tab 区块");
  const previewBlock = segment.slice(Math.max(0, previewStart - 400), previewStart + 400);
  assert.doesNotMatch(previewBlock, /heredity:/, "#390 新增 tab 区块不写 heredity 字段");
  assert.doesNotMatch(previewBlock, /POST/, "#390 新增 tab 区块不发写请求");
});

test("回归：弹窗各 tab 的 section id 唯一（#388 遗传提示词编辑 tab 与 #390 预览 tab 不互相覆盖）", () => {
  // openSectionedModal 用 section.id 做 Map 键切换 tab；重复 id 会让前一个 tab 永远无法显示。
  const anchor = source.indexOf("function openAgentEditor(");
  const end = source.indexOf("openSectionedModal(", anchor);
  const segment = source.slice(anchor, end);
  const ids = [...segment.matchAll(/id: "([a-z-]+)"/g)].map((m) => m[1]);
  assert.ok(ids.length >= 2, `sections 数量异常：${ids.join(", ")}`);
  assert.equal(new Set(ids).size, ids.length, `重复 section id：${ids.join(", ")}`);
});

test("AC-4：预览区没有输入控件（无 input / textarea / select / contenteditable）", () => {
  const fn = sliceFunction(source, "appendHeredityPreview");
  assert.doesNotMatch(fn, /el\("input"/);
  assert.doesNotMatch(fn, /el\("textarea"/);
  assert.doesNotMatch(fn, /el\("select"/);
  assert.doesNotMatch(fn, /contenteditable/);
});