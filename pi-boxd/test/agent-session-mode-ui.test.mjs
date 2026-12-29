// 票 #284（AC-8）：Agent 编辑弹窗提供会话模式五选一下拉
// （未指定 / 倾向新会话 / 强制新会话 / 倾向复用 / 强制复用）。
//
// 沿用既有 seam（同 agent-process-flex.test.mjs）：从 web/app.js 源文件切出
// 真实常量/函数源码做静态断言。环境无浏览器，弹窗交互需人工复核。
// 后端侧「保存时未传该字段则保留原值」由 agent-spawn-session.test.mjs 覆盖。
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { loadFrontendSource } from "./frontend-source.mjs";
import { setLocale, t } from "../web/js/i18n.js";

// 票 #733：界面文案已迁移到 i18n 字典；本文件断言口径仍是中文，
// 统一切到 zh locale，并把 t 注入全局（new Function 切片代码在全局作用域求值）。
setLocale("zh");
globalThis.t = t;

const _srcDir = dirname(fileURLToPath(import.meta.url));
const source = await loadFrontendSource();

test("AC-8：SESSION_MODE_OPTIONS 是五选一下拉，标签与值口径正确", () => {
  const match = /const SESSION_MODE_OPTIONS = (\[[\s\S]*?\]);/.exec(source);
  assert.ok(match, "web/app.js 里找不到 SESSION_MODE_OPTIONS 常量");
  const options = new Function("t", `return ${match[1]}`)(t);
  assert.equal(options.length, 5, "五个选项");
  // 票 #733：选项标签改存 i18n key，渲染时 t()；断言口径仍是 zh 文案。
  assert.deepEqual(
    options.map((o) => t(o.labelKey)),
    ["未指定", "倾向新会话", "强制新会话", "倾向复用", "强制复用"],
  );
  assert.deepEqual(
    options.map((o) => o.value),
    ["", "new", "new!", "reuse", "reuse!"],
    "未指定 = 空串；强制声明带 ! 后缀（与后端 SESSION_MODES 同口径）",
  );
});

test("AC-8：Agent 编辑弹窗渲染会话模式下拉，保存 payload 带 sessionMode（未指定 = null）", () => {
  const anchor = source.indexOf("function buildAgentEditor(");
  assert.ok(anchor >= 0, "web/app.js 里找不到 buildAgentEditor（票 #473 拆分后的编辑器主体）");
  // 从 openAgentEditor 起截取到下一个顶层函数之前的源码段做静态断言。
  const segment = source.slice(anchor, anchor + 12000);
  assert.match(segment, /formRow\(t\("agent\.sessionMode"\), sessionModeSelect\)/, "基本信息区渲染会话模式下拉（票 #733 改走 i18n key）");
  assert.match(segment, /SESSION_MODE_OPTIONS/, "下拉选项来自 SESSION_MODE_OPTIONS 常量");
  assert.match(
    segment,
    /sessionMode: sessionModeSelect\.value \|\| null/,
    "保存 payload 带 sessionMode（未指定 = 空串 → null）",
  );
});

test("AC-7（UI 侧）：前端不再有 spawnSession 的任何引用", () => {
  assert.doesNotMatch(source, /spawnSession/, "web/app.js 中 spawnSession 已全部移除");
});