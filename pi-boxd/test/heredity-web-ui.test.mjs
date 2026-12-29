// 票 #389：项目助理弹窗「🔗 遗传提示词」tab + 系统设置系统级 heredity 入口。
//
// 沿用既有 seam（同 agent-session-mode-ui.test.mjs / assistant-name-web.test.mjs）：
// 从 web/js/settings.js 源码切出真实函数做静态断言 + parseHeredityLines 直接求值。
// 环境无浏览器，弹窗交互需人工复核；服务端 /api/heredity 落库由姊妹票 #387 覆盖。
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

test("AC-1/AC-2：parseHeredityLines 按行拆分、去首尾空白、忽略空行；全空 → 空数组", () => {
  const fnSource = sliceFunction(source, "parseHeredityLines");
  const parseHeredityLines = new Function(`${fnSource}; return parseHeredityLines;`)();
  assert.deepEqual(parseHeredityLines("约定A\n  约定B  \n\n约定C"), ["约定A", "约定B", "约定C"]);
  assert.deepEqual(parseHeredityLines(""), [], "空文本 → 空数组（不是 [\"\"]）");
  assert.deepEqual(parseHeredityLines("  \n\n \n"), [], "全空行 → 空数组");
  assert.deepEqual(parseHeredityLines(null), [], "null → 空数组");
});

test("AC-1（票 #431 合并后）：遗传提示词编辑框并入「💬 提示词」模块，按 asst.heredity 一行一条初始化", () => {
  const segment = sliceFunction(source, "buildAssistantEditor");
  assert.ok(!segment.includes('id: "heredity"'), "遗传提示词不再是独立 section（#431 合并）");
  assert.match(segment, /label: t\("common\.prompts"\)/, "heredity 编辑框位于「💬 提示词」模块（票 #733 改走 i18n key）");
  assert.match(segment, /heredityInput\.value = \(asst\.heredity \?\? \[\]\)\.join\("\\n"\)/,
    "文本框按 asst.heredity 一行一条初始化（null → 空文本框）");
});

test("AC-2/AC-5：助理保存 payload 带 heredity（按行拆分）；400 分支回显后端消息且不关弹窗", () => {
  const segment = sliceFunction(source, "buildAssistantEditor");
  assert.match(segment, /heredity: parseHeredityLines\(heredityInput\.value\)/,
    "POST /api/assistant body 带 heredity 字段（一行一条拆分后的数组；空数组 = 清空语义）");
  const okBranch = segment.indexOf("if (!res.ok)");
  const closeAt = segment.indexOf("close();", okBranch);
  assert.ok(okBranch > 0 && closeAt > okBranch, "400 分支在 close() 之前 return，用户输入保留");
  assert.match(segment, /res\.json\(\)\)\.error \|\| t\("common\.saveFailed"\)/, "回显后端 error 消息（票 #733 改走 i18n key）");
});

test("AC-3/AC-4/AC-5：renderDrawerSystem 有系统级 heredity 小节：GET 读回、POST 保存、错误回显、清空提示", () => {
  const segment = sliceFunction(source, "renderDrawerSystem");
  assert.match(segment, /系统级遗传提示词/, "系统 tab 内有系统级遗传提示词小节");
  assert.match(segment, /fetch\("\/api\/heredity"\)\.then/, "打开时 GET /api/heredity 读回当前条目");
  assert.match(segment, /heredityTextarea\.value = \(data\.heredity \?\? \[\]\)\.join\("\\n"\)/,
    "读回的条目按一行一条填进文本框");
  assert.match(segment, /body: JSON\.stringify\(\{ heredity: parseHeredityLines\(heredityTextarea\.value\) \}\)/,
    "保存 POST /api/heredity，body 为按行拆分后的条目数组（空数组 = 清空）");
  assert.match(segment, /throw new Error\(data\.error \|\| t\("common\.saveFailed"\)\)/, "非 2xx 时抛出后端 error（票 #733 改走 i18n key）");
  assert.match(segment, /form-status err/, "错误回显在 form-status err 状态位");
  assert.match(segment, /t\("system.clearedNoLongerPartOfThe"\)/, "清空保存成功后给出明确状态（票 #733 走 i18n key）");
});

test("AC-1/AC-3 样式：style.css 为遗传提示词输入框提供样式", () => {
  assert.match(cssSource, /\.agent-heredity-input\s*\{/, "style.css 有 .agent-heredity-input 规则");
});