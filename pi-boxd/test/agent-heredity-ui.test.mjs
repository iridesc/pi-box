// 票 #388：Agent 编辑弹窗「🔗 遗传提示词」tab（一行一条）。
//
// 沿用既有 seam（同 agent-session-mode-ui.test.mjs）：从 web/js/settings.js
// 源码切出真实函数做静态断言 + parseHeredityLines 直接求值。
// 环境无浏览器，弹窗交互需人工复核；服务端 heredity 落库由姊妹票覆盖。
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { loadFrontendSource, sliceFunction, WEB_DIR } from "./frontend-source.mjs";

const source = await loadFrontendSource();
const cssSource = await readFile(join(WEB_DIR, "style.css"), "utf8");

test("AC-3/AC-5：parseHeredityLines 按行拆分、去首尾空白、忽略空行；全空 → 空数组", () => {
  const fnSource = sliceFunction(source, "parseHeredityLines");
  const parseHeredityLines = new Function(`${fnSource}; return parseHeredityLines;`)();
  assert.deepEqual(parseHeredityLines("约定A\n  约定B  \n\n约定C"), ["约定A", "约定B", "约定C"]);
  assert.deepEqual(parseHeredityLines(""), [], "空文本 → 空数组（不是 [\"\"]）");
  assert.deepEqual(parseHeredityLines("  \n\n \n"), [], "全空行 → 空数组");
  assert.deepEqual(parseHeredityLines(null), [], "null → 空数组");
});

test("AC-1/AC-2：openAgentEditor 渲染遗传提示词 tab，文本框按 existing.heredity 初始化", () => {
  const anchor = source.indexOf("function openAgentEditor(");
  assert.ok(anchor >= 0, "找不到 openAgentEditor");
  const segment = source.slice(anchor, anchor + 16000);
  assert.match(segment, /id: "heredity"/, "sections 里有 heredity tab");
  assert.match(segment, /label: "🔗 遗传提示词"/, "tab 标签为「🔗 遗传提示词」");
  assert.match(segment, /heredityInput\.value = \(existing\?\.heredity \?\? \[\]\)\.join\("\\n"\)/,
    "文本框按 existing.heredity 一行一条初始化（null → 空文本框）");
  // heredity tab 与「💬 提示词」tab 并列：源码里 heredity 段在 prompt 段之前紧邻。
  const heredityAt = segment.indexOf('id: "heredity"');
  const promptAt = segment.indexOf('label: "💬 提示词"');
  assert.ok(heredityAt >= 0 && promptAt > heredityAt, "遗传提示词 tab 与提示词 tab 并列");
});

test("AC-3/AC-6：保存 payload 带 heredity（按行拆分），错误分支回显后端消息且不关弹窗", () => {
  const anchor = source.indexOf("function openAgentEditor(");
  const segment = source.slice(anchor, anchor + 16000);
  assert.match(segment, /heredity: parseHeredityLines\(heredityInput\.value\)/,
    "POST /api/agents body 带 heredity 字段（一行一条拆分后的数组）");
  // AC-4：!response.ok 时把后端 error 回显在 form-status err，且先于 close()（弹窗不关、输入不丢）。
  const okBranch = segment.indexOf("if (!response.ok)");
  const closeAt = segment.indexOf("close();", okBranch);
  assert.ok(okBranch > 0 && closeAt > okBranch, "400 分支在 close() 之前 return，用户输入保留");
  assert.match(segment, /response\.json\(\)\)\.error \|\| "保存失败"/, "回显后端 error 消息");
});

test("AC-1 样式：style.css 为遗传提示词输入框提供样式", () => {
  assert.match(cssSource, /\.agent-heredity-input\s*\{/, "style.css 有 .agent-heredity-input 规则");
});