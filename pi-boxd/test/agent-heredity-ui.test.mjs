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
import { setLocale, t } from "../web/js/i18n.js";

// 票 #733：界面文案已迁移到 i18n 字典；本文件断言口径仍是中文，
// 统一切到 zh locale，并把 t 注入全局（new Function 切片代码在全局作用域求值）。
setLocale("zh");
globalThis.t = t;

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

test("AC-1/AC-2（票 #431 合并后）：遗传提示词编辑框在「💬 提示词」模块内，按 existing.heredity 初始化", () => {
  const anchor = source.indexOf("function openAgentEditor(");
  assert.ok(anchor >= 0, "找不到 openAgentEditor");
  const segment = source.slice(anchor, anchor + 16000);
  // 票 #431：不再有独立「🔗 遗传提示词」tab，heredity 编辑框并入「💬 提示词」模块。
  assert.ok(!segment.includes('id: "heredity"'), "遗传提示词不再是独立 section（#431 合并）");
  assert.match(segment, /label: t\("common\.prompts"\)/, "heredity 编辑框位于「💬 提示词」模块（票 #733 改走 i18n key）");
  assert.match(segment, /heredityInput\.value = \(existing\?\.heredity \?\? \[\]\)\.join\("\\n"\)/,
    "文本框按 existing.heredity 一行一条初始化（null → 空文本框）");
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
  assert.match(segment, /response\.json\(\)\)\.error \|\| t\("common\.saveFailed"\)/, "回显后端 error 消息（票 #733 改走 i18n key）");
});

test("AC-1 样式：style.css 为遗传提示词输入框提供样式", () => {
  assert.match(cssSource, /\.agent-heredity-input\s*\{/, "style.css 有 .agent-heredity-input 规则");
});