// 票 #732（父 spec #731）：前端 i18n 骨架的测试 seam（AC-1/AC-2/AC-3/AC-6）。
//
// 覆盖（逐条对应 AC）：
// - AC-1：t() 插值（{name} 替换）、缺变量保留占位并 console.warn、
//   未知 key 返回 key 本身并 console.warn；getLocale/setLocale/applyLocale/subscribe 行为。
// - AC-2：zh/en 字典 key 集合相等，且无空值 / 无 TODO 占位。
// - AC-3：DEFAULT_PREFS.uiLanguage 默认 "en"；normalizePrefs（经 loadPrefs/savePrefs）
//   对非法 uiLanguage 回落 "en"；savePrefs 写入 + loadPrefs 读回（跨端同步走同一 durable 文档）。
// - AC-4（静态半）：system-drawer.js 的「界面语言」下拉走 savePrefsPatch({ uiLanguage }) + setLocale。
// - AC-7：<html lang> 随 applyLocale 更新（"en" / "zh-CN"）。
//
// 隔离（pi-box-runtime-guard）：后端部分先设临时 DATA_DIR 等再动态 import io.mjs。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";

// ── AC-3 后端：io.mjs 的 prefs.uiLanguage（隔离 env 后再 import）──
const root = await mkdtemp(join(tmpdir(), "pibox-i18n-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
process.env.PI_BOX_MCP_CONFIG = join(root, "mcp.json");
assert.ok(process.env.PI_BOXD_DATA_DIR.startsWith(tmpdir())
  && !process.env.PI_BOXD_DATA_DIR.includes("/home/agent/.pi-boxd"), "DATA_DIR 未隔离，拒绝执行");

const { DEFAULT_PREFS, loadPrefs, savePrefs } = await import("../src/io.mjs");
const { bindTestConfigDocs } = await import("./helpers/config-store.mjs");
const { PrefsDoc, writeSingletonDoc } = await import("../src/config-docs.mjs");
bindTestConfigDocs();

// ── AC-1/AC-2/AC-7 前端：i18n.js + 字典（模块顶层不碰 DOM，可直接 import）──
const { t, getLocale, setLocale, applyLocale, subscribe, UI_LANGUAGES } = await import("../web/js/i18n.js");
const { STRINGS_EN } = await import("../web/js/strings.en.js");
const { STRINGS_ZH } = await import("../web/js/strings.zh.js");

test.after(async () => { await rm(root, { recursive: true, force: true }); });

/** 直接往偏好文档写一份未归一化的原始内容，再经 loadPrefs 读出。 */
async function loadRawPrefs(raw) {
  await writeSingletonDoc(PrefsDoc, raw);
  return loadPrefs();
}

/** 收集 console.warn 调用；fn 执行完恢复原实现。 */
async function captureWarnings(fn) {
  const original = console.warn;
  const calls = [];
  console.warn = (...args) => { calls.push(args.join(" ")); };
  try { return { result: await fn(), calls }; } finally { console.warn = original; }
}

// ── AC-3：prefs.uiLanguage 默认与归一化 ─────────────────────────

test("AC-3：DEFAULT_PREFS.uiLanguage 默认 \"en\"（无偏好默认 English）", () => {
  assert.equal(DEFAULT_PREFS.uiLanguage, "en");
});

test("AC-3：缺字段时 loadPrefs 补默认 \"en\"；\"zh\"/\"en\" 原样保持", async () => {
  assert.equal((await loadRawPrefs({ theme: "light" })).uiLanguage, "en", "缺 uiLanguage → 默认 en");
  assert.equal((await loadRawPrefs({ uiLanguage: "zh" })).uiLanguage, "zh");
  assert.equal((await loadRawPrefs({ uiLanguage: "en" })).uiLanguage, "en");
});

test("AC-3：normalizePrefs 对非法 uiLanguage 回落 \"en\"（字符串/数字/null/大小写都不放过）", async () => {
  for (const bad of ["fr", "ZH", "zh-CN", 42, null, "", true]) {
    const prefs = await loadRawPrefs({ uiLanguage: bad });
    assert.equal(prefs.uiLanguage, "en", `非法值 ${JSON.stringify(bad)} 应回落 "en"`);
  }
});

test("AC-3：savePrefs 写入 + loadPrefs 读回（同一 durable 文档，跨端同源）", async () => {
  const saved = await savePrefs({ uiLanguage: "zh" });
  assert.equal(saved.uiLanguage, "zh");
  assert.equal((await loadPrefs()).uiLanguage, "zh");
  await savePrefs({ uiLanguage: "en" });
});

// ── AC-1：t() 插值与缺失行为 ────────────────────────────────────

test("AC-1：默认 locale 是 \"en\"，不读浏览器语言", () => {
  assert.equal(getLocale(), "en");
  assert.equal(t("view.stop"), "Stop");
});

test("AC-1：{name} 插值——zh 下「由上级 X（会话 #N）派发」逐字还原", () => {
  setLocale("zh");
  assert.equal(
    t("session.sourceSubagentPath", { path: "/agents/x", id: 9 }),
    "由上级 /agents/x（会话 #9）派发",
  );
  assert.equal(t("session.sourceSubagentAssistant", { id: "—" }), "由助理会话 #— 派发");
  setLocale("en");
  assert.equal(
    t("session.sourceSubagentPath", { path: "/agents/x", id: 9 }),
    "Dispatched by parent /agents/x (session #9)",
  );
});

test("AC-1：缺插值变量保留 {name} 占位并 console.warn", async () => {
  setLocale("zh");
  const { result, calls } = await captureWarnings(() =>
    t("session.sourceSubagentPath", { path: "/agents/x" }));
  assert.equal(result, "由上级 /agents/x（会话 #{id}）派发", "缺失变量应保留占位");
  assert.equal(calls.length, 1);
  assert.match(calls[0], /\{id\}/, "warn 应点名缺失的变量");
  setLocale("en");
});

test("AC-1：未知 key 返回 key 本身并 console.warn", async () => {
  const { result, calls } = await captureWarnings(() => t("no.such.key"));
  assert.equal(result, "no.such.key");
  assert.equal(calls.length, 1);
  assert.match(calls[0], /no\.such\.key/);
});

test("AC-1：setLocale 只认 UI_LANGUAGES，非法值直接抛（不静默回落）", () => {
  assert.deepEqual(UI_LANGUAGES, ["en", "zh"]);
  assert.throws(() => setLocale("fr"), /未知的界面语言/);
  assert.equal(getLocale(), "en", "抛错后 locale 不变");
});

test("AC-1：subscribe 在 setLocale 后收到新 locale；退订后不再收", () => {
  const seen = [];
  const unsubscribe = subscribe((locale) => seen.push(locale));
  setLocale("zh");
  setLocale("en");
  assert.deepEqual(seen, ["zh", "en"]);
  unsubscribe();
  setLocale("zh");
  setLocale("en");
  assert.deepEqual(seen, ["zh", "en"], "退订后不再触发");
});

// ── AC-2：字典骨架约束 ──────────────────────────────────────────

test("AC-2：zh/en 字典 key 集合相等，且无空值 / 无 TODO 占位", () => {
  const enKeys = Object.keys(STRINGS_EN);
  const zhKeys = Object.keys(STRINGS_ZH);
  assert.deepEqual([...enKeys].sort(), [...zhKeys].sort(), "两份字典 key 集合必须相等");
  for (const [locale, dict] of [["en", STRINGS_EN], ["zh", STRINGS_ZH]]) {
    for (const [key, value] of Object.entries(dict)) {
      assert.equal(typeof value, "string", `${locale}.${key} 应为字符串`);
      assert.ok(value.trim().length > 0, `${locale}.${key} 不允许空值`);
      assert.ok(!value.includes("TODO"), `${locale}.${key} 不允许 TODO 占位：${value}`);
    }
  }
});

// ── AC-7：<html lang> 随 locale 更新 ────────────────────────────

test("AC-7：applyLocale 写 <html lang>（en → \"en\"，zh → \"zh-CN\"）", () => {
  const documentElement = {};
  globalThis.document = { documentElement };
  try {
    setLocale("en");
    applyLocale();
    assert.equal(documentElement.lang, "en");
    setLocale("zh");
    applyLocale();
    assert.equal(documentElement.lang, "zh-CN");
  } finally {
    delete globalThis.document;
    setLocale("en");
  }
});

// ── AC-4（静态半）：系统设置抽屉的「界面语言」入口 ────────────────

test("AC-4：system-drawer.js 有「界面语言」下拉，切换走 savePrefsPatch({uiLanguage}) + setLocale", async () => {
  const src = await readFile(join(dirname(fileURLToPath(import.meta.url)), "..", "web", "js", "system-drawer.js"), "utf8");
  assert.match(src, /t\("settings\.language"\)/, "应有「界面语言」标签（走 i18n）");
  assert.match(src, /value: "en", text: t\("settings\.language\.en"\)/, "应有 English 选项");
  assert.match(src, /value: "zh", text: t\("settings\.language\.zh"\)/, "应有中文选项");
  assert.match(src, /savePrefsPatch\(\{ uiLanguage: langSel\.value \}\)/, "切换应经 savePrefsPatch 发 /api/prefs");
  assert.match(src, /setLocale\(langSel\.value\)/, "保存后应 setLocale（applyLocale + 重绘由 app.js 订阅者统一做）");
});

// ── AC-7：index.html 初值与默认一致 ─────────────────────────────

test("AC-7：index.html 初始 lang=\"en\"，与默认 locale 一致", async () => {
  const html = await readFile(join(dirname(fileURLToPath(import.meta.url)), "..", "web", "index.html"), "utf8");
  assert.match(html, /<html lang="en">/);
});