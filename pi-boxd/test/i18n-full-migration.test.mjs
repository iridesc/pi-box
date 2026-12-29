// 票 #733（父 spec #731）：前端文案全量迁移到字典的回归测试。
//
// 覆盖（逐条对应 AC）：
// - AC-1：静态扫描 web/app.js + web/js/*.js——代码位置（非注释）不再有硬编码
//   中文字符串/模板字面量；豁免清单只允许「模型提示词默认值」（GLOSSARY i18n
//   词条：模型/Agent 提示词不在翻译范围）与开发向 throw 消息。
// - AC-2（补强）：源码里出现的每个 t("key") 都必须在 zh/en 两份字典里存在。
// - AC-6：抽样断言迁移后的关键 zh 文案逐字不变（经 t() 求值，zh locale）。
//
// 说明：仓库不引第三方 parser，这里用带 regex-literal 判定的轻量扫描器；
// 判定口径与 AGENTS.md「i18n 约定」一致（注释里的中文不算）。

import test from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const WEB_DIR = join(dirname(TEST_DIR), "web");

const { t, setLocale } = await import("../web/js/i18n.js");
const { STRINGS_EN } = await import("../web/js/strings.en.js");
const { STRINGS_ZH } = await import("../web/js/strings.zh.js");

// 本文件断言口径是 zh 文案逐字一致。
setLocale("zh");

/** 扫描源码，返回代码位置（非注释）里的中文字符串/模板字面量 [{line, text}]。 */
function scanCjkLiterals(src) {
  const CJK = /[\u4e00-\u9fff]/;
  const hits = [];
  let line = 1;
  let i = 0;
  const n = src.length;
  let state = "code"; // code | sq | dq | tpl | lineComment | blockComment | regex
  let start = 0;
  let startLine = 1;
  const push = (kind) => {
    const lit = src.slice(start, i + 1);
    if (CJK.test(lit)) hits.push({ line: startLine, kind, text: lit });
  };
  while (i < n) {
    const c = src[i];
    const nxt = src[i + 1] ?? "";
    if (c === "\n") line += 1;
    switch (state) {
      case "code":
        if (c === "/" && nxt === "/") { state = "lineComment"; i += 2; continue; }
        if (c === "/" && nxt === "*") { state = "blockComment"; i += 2; continue; }
        if (c === "/") {
          // regex-literal 判定：前一个非空白字符是运算符/开括号/关键字结尾才算 regex。
          let j = i - 1;
          while (j >= 0 && /\s/.test(src[j])) j -= 1;
          const prev = j >= 0 ? src[j] : "(";
          if ("(,=:[!&|?{};+-*%~^".includes(prev) || line === startLine && j < 0) {
            state = "regex"; i += 1; continue;
          }
        }
        if (c === '"') { state = "dq"; start = i; startLine = line; }
        else if (c === "'") { state = "sq"; start = i; startLine = line; }
        else if (c === "`") { state = "tpl"; start = i; startLine = line; }
        break;
      case "lineComment":
        if (c === "\n") state = "code";
        break;
      case "blockComment":
        if (c === "*" && nxt === "/") { state = "code"; i += 2; continue; }
        break;
      case "regex":
        if (c === "\\") { i += 2; continue; }
        if (c === "[") { // 字符类里的 / 不结束 regex
          let j = i + 1;
          while (j < n && src[j] !== "]") { if (src[j] === "\\") j += 1; j += 1; }
          i = j; break;
        }
        if (c === "/" || c === "\n") state = "code";
        break;
      case "dq":
        if (c === "\\") { i += 2; continue; }
        if (c === '"' || c === "\n") { push("str"); state = "code"; }
        break;
      case "sq":
        if (c === "\\") { i += 2; continue; }
        if (c === "'" || c === "\n") { push("str"); state = "code"; }
        break;
      case "tpl":
        if (c === "\\") { i += 2; continue; }
        if (c === "`") { push("tpl"); state = "code"; }
        else if (c === "$" && nxt === "{") {
          // 跳到匹配的 }（内部允许嵌套字符串/模板，粗略按花括号深度）。
          let depth = 1;
          let j = i + 2;
          while (j < n && depth > 0) {
            if (src[j] === "{") depth += 1;
            else if (src[j] === "}") depth -= 1;
            else if (src[j] === "\n") line += 1;
            j += 1;
          }
          i = j - 1;
        }
        break;
    }
    i += 1;
  }
  return hits;
}

// 豁免清单：文件 → 允许保留中文的行内容特征（模型提示词默认值 / 开发向 throw）。
const ALLOWED = [
  { file: "js/agent-editor.js", match: "你是一个专注、可靠的" },
  { file: "js/assistant-editor.js", match: "你是项目「" },
  { file: "js/schedules.js", match: "请检查当前项目的状态" },
  { file: "js/toggle-switch.js", match: "toggleSwitch 需要 label" },
  // i18n.js 自身的 throw/console.warn 是开发向消息，不是界面文案。
  { file: "js/i18n.js", match: "未知的界面语言" },
  { file: "js/i18n.js", match: "[i18n]" },
];

test("AC-1：web/app.js + web/js/*.js 代码位置无硬编码中文文案（豁免仅模型提示词/开发向 throw）", async () => {
  const files = ["app.js", ...(await readdir(join(WEB_DIR, "js")))
    .filter((f) => f.endsWith(".js") && !f.startsWith("strings."))
    .map((f) => join("js", f))];
  const violations = [];
  for (const rel of files) {
    const src = await readFile(join(WEB_DIR, rel), "utf8");
    for (const hit of scanCjkLiterals(src)) {
      const allowed = ALLOWED.some((a) => a.file === rel && hit.text.includes(a.match));
      if (!allowed) violations.push(`${rel}:${hit.line}: ${hit.text.slice(0, 60)}`);
    }
  }
  assert.deepEqual(violations, [], `发现未迁移的硬编码中文文案：\n${violations.join("\n")}`);
});

test("AC-2（补强）：源码里每个 t(\"key\") 在 zh/en 字典都存在", async () => {
  const files = ["app.js", ...(await readdir(join(WEB_DIR, "js")))
    .filter((f) => f.endsWith(".js") && !f.startsWith("strings."))
    .map((f) => join("js", f))];
  const used = new Set();
  for (const rel of files) {
    const src = await readFile(join(WEB_DIR, rel), "utf8");
    for (const m of src.matchAll(/\bt\(\s*"([^"]+)"/g)) used.add(m[1]);
  }
  const missingZh = [...used].filter((k) => !(k in STRINGS_ZH));
  const missingEn = [...used].filter((k) => !(k in STRINGS_EN));
  assert.deepEqual(missingZh, [], "zh 字典缺 key");
  assert.deepEqual(missingEn, [], "en 字典缺 key");
  assert.ok(used.size > 500, `全量迁移后 t() key 用量应远超骨架期（实际 ${used.size}）`);
});

test("AC-3（抽样）：迁移后的 zh 文案经 t() 求值与迁移前逐字一致", () => {
  // 按钮 / 空态 / confirm / 插值各抽样一条，锁定「逐字一致」不被后续改动破坏。
  assert.equal(t("common.cancel"), "取消");
  assert.equal(t("common.save"), "保存");
  assert.equal(t("app.send"), "发送");
  assert.equal(t("app.noConversationsYet"), "暂无会话。");
  assert.equal(t("conv.deleteConfirm", { title: "demo" }),
    "删除会话「demo」？\n删除后不可恢复，该会话的全部历史都会一并删除。");
  assert.equal(t("context.compactConfirm"),
    "把早期历史压缩成一段摘要？\n\n· 压缩后早期消息不再发给模型，原始记录仍能在页面里翻看\n· 需要保留的细节，先让助理写进文件或笔记再压");
  assert.equal(t("agent.scopeLine", { scope: "元项目", project: "demo", parentSuffix: "，直属助理" }),
    "元项目专属（demo，直属助理）");
});

test("AC-3（抽样）：英文译文非空且与 zh 不同句式可渲染（插值走同一名）", () => {
  setLocale("en");
  try {
    assert.equal(t("conv.deleteConfirm", { title: "demo" }),
      'Delete conversation "demo"?\nThis cannot be undone; all history of the conversation is deleted too.');
    assert.equal(t("common.cancel"), "Cancel");
  } finally {
    setLocale("zh");
  }
});