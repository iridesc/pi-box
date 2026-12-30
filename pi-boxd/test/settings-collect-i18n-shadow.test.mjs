// 票 #778：settings.js collect() 的局部 const t 遮蔽 i18n 翻译函数 t（TDZ），
// 导致保存 Agent 必现 ReferenceError（can't access lexical declaration 't' before initialization）。
//
// 覆盖（逐条对应 AC）：
// - AC-1/AC-2：从 settings.js 切出 appendCompactionSection 真实实现（new Function + 最小 DOM 垫片，
//   同 help-tip.test.mjs 手法），collect() 在「表单默认值 / 留空回落默认 / 非法值报错」三种输入下
//   不再抛 ReferenceError，且返回值正确（threshold/backgroundStart/keepRatio/enabled 随表单提交）。
// - AC-3：conversation-body.js 三处局部 const t 已改名，文件中不再存在局部 t。
// - AC-4：全库扫描 web/js —— 不存在「import 了 i18n t 且同文件存在局部变量 t」的文件。
// - AC-5：node --check 改动文件通过。
//
// 隔离（pi-box-runtime-guard）：本测试只切片前端源码做断言，不 import 任何后端模块、
// 不打开数据目录、不监听端口。
import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const WEB_DIR = join(dirname(TEST_DIR), "web");
const SETTINGS_JS = join(WEB_DIR, "js", "settings.js");
const CONVERSATION_BODY_JS = join(WEB_DIR, "js", "conversation-body.js");

const { t, setLocale } = await import("../web/js/i18n.js");
const {
  COMPACTION_DEFAULTS, COMPACTION_PERCENT_RANGE, deriveCompactionForm, readCompactionPercent,
} = await import("../web/js/compaction-form.js");

setLocale("en");
// compaction-form.js 的 readCompactionPercent 引用全局 t（模块内未 import），
// 与 help-tip.test.mjs 同口径注入全局，保证错误分支可走通。
globalThis.t = t;

// ── 最小 DOM 垫片（只覆盖 appendCompactionSection 用到的部分） ──────────────
const created = [];
class FakeEl {
  constructor(tag) {
    this.tagName = tag;
    this.childNodes = [];
    this.parentNode = null;
    this.className = "";
    this.textContent = "";
    this.type = "";
    this.value = "";
    this.checked = false;
    this.disabled = false;
    this.min = "";
    this.max = "";
    this.step = "";
    this.placeholder = "";
  }
  get firstChild() { return this.childNodes[0] ?? null; }
  append(...nodes) { for (const n of nodes) { n.parentNode = this; this.childNodes.push(n); } }
  appendChild(node) { this.append(node); return node; }
}
const documentStub = { createElement(tag) { const e = new FakeEl(tag); created.push(e); return e; } };
const elStub = (tag, className, text) => {
  const e = documentStub.createElement(tag);
  if (className) e.className = className;
  if (text !== undefined) e.textContent = text;
  return e;
};
// 与 web/app.js 的 formRow 同形（label + control 两行的 form-row）。
const formRowStub = (label, control) => {
  const row = elStub("div", "form-row");
  row.appendChild(elStub("label", "", label));
  row.appendChild(control);
  return row;
};
const helpTipStub = (text) => elStub("span", "help-tip", text);

// 从 settings.js 切出 appendCompactionSection 真实实现（含闭包内的 collect）。
const settingsSrc = await readFile(SETTINGS_JS, "utf8");
const startMarker = "export function appendCompactionSection";
const endMarker = "return { section, collect, initial };";
const start = settingsSrc.indexOf(startMarker);
const end = settingsSrc.indexOf(endMarker);
assert.ok(start >= 0 && end > start, "settings.js 里应能找到 appendCompactionSection 实现");
const fnSrc = settingsSrc
  .slice(start + "export ".length, end + endMarker.length + 2) // 含收尾的 "\n}"
  .replace(/\bexport\s+function\b/, "function");
const appendCompactionSection = new Function(
  "document", "el", "formRow", "helpTip", "t",
  "deriveCompactionForm", "readCompactionPercent", "COMPACTION_DEFAULTS", "COMPACTION_PERCENT_RANGE",
  `${fnSrc}\nreturn appendCompactionSection;`,
)(documentStub, elStub, formRowStub, helpTipStub, t,
  deriveCompactionForm, readCompactionPercent, COMPACTION_DEFAULTS, COMPACTION_PERCENT_RANGE);

// ── AC-1/AC-2：collect() 行为 ─────────────────────────────────────────────

test("AC-1/AC-2：collect() 不再抛 TDZ ReferenceError，三种输入返回值正确", () => {
  const container = new FakeEl("div");
  const api = appendCompactionSection(container, {
    compaction: { enabled: true, threshold: 95, backgroundStart: 85, keepRatio: 25 },
  });
  const nums = created.filter((e) => e.type === "number");
  assert.equal(nums.length, 3, "三个百分比输入框（threshold/backgroundStart/keepRatio）");

  // 修复前这里必现 ReferenceError（第二个实参 t(...) 撞上局部 const t 的 TDZ）。
  const filled = api.collect();
  assert.equal(filled.error, undefined, `表单值原样提交，不应报错：${JSON.stringify(filled)}`);
  assert.deepEqual(filled.compaction, { enabled: true, threshold: 95, backgroundStart: 85, keepRatio: 25 });

  // 留空 → 回落默认值提交（不写空值让后端报错）。
  for (const input of nums) input.value = "";
  const defaulted = api.collect();
  assert.equal(defaulted.error, undefined);
  assert.deepEqual(defaulted.compaction, {
    enabled: true,
    threshold: COMPACTION_DEFAULTS.threshold,
    backgroundStart: COMPACTION_DEFAULTS.backgroundStart,
    keepRatio: COMPACTION_DEFAULTS.keepRatio,
  });

  // 非法值（越界）→ { error }（错误分支经全局 t 取文案，同样不应抛）。
  nums[0].value = "150";
  const bad = api.collect();
  assert.ok(bad.error, "越界百分比应返回 { error }");
});

// ── AC-3：conversation-body.js 局部 t 已改名 ───────────────────────────────

test("AC-3：conversation-body.js 不再存在遮蔽 i18n t 的局部变量", async () => {
  const src = await readFile(CONVERSATION_BODY_JS, "utf8");
  assert.doesNotMatch(src, /(?:const|let|var)\s+t\b/,
    "局部 t 会与 import 的 i18n 翻译函数同名（同类遮蔽隐患），必须改名");
});

// ── AC-4：全库 web/js 无「import i18n t + 局部 t」模式 ─────────────────────

test("AC-4：web/js 下不存在 import i18n t 且同文件有局部变量 t 的文件", async () => {
  const dir = join(WEB_DIR, "js");
  const offenders = [];
  for (const name of (await readdir(dir)).filter((f) => f.endsWith(".js"))) {
    const src = await readFile(join(dir, name), "utf8");
    if (/import\s*\{\s*t\s*\}\s*from\s*"\.\/i18n\.js"/.test(src)
      && /(?:const|let|var)\s+t\b/.test(src)) {
      offenders.push(name);
    }
  }
  assert.deepEqual(offenders, [], "以下文件仍有 t 遮蔽：");
});

// ── AC-5：node --check ─────────────────────────────────────────────────────

test("AC-5：node --check 全部改动文件通过", () => {
  for (const file of [SETTINGS_JS, CONVERSATION_BODY_JS]) {
    execFileSync(process.execPath, ["--check", file]);
  }
});