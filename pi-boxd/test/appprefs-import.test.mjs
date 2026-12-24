// 票 #498：#482 拆分回归——branding.js / settings.js 使用 appPrefs 却没 import，
// 保存系统 icon / 完成提醒开关时抛 ReferenceError: appPrefs is not defined。
//
// 覆盖 AC：
// - AC-2/AC-3：branding.js 与 settings.js 从 ./notifications.js import 了 appPrefs；
// - AC-4：模块级扫描 web/app.js + web/js/*.js，凡引用 appPrefs 标识符的模块
//        （定义处 notifications.js 除外）都必须 import，杜绝同类「用了没 import」回归；
// - AC-5：切片执行 branding.js 的真实 applyBranding——appPrefs 未定义时抛
//        ReferenceError（复现线上故障），注入 appPrefs 后正常合并调用 setAppPrefs。
import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { WEB_DIR, sliceFunction } from "./frontend-source.mjs";

const JS_DIR = join(WEB_DIR, "js");

/** 找出所有引用 appPrefs 标识符的前端脚本（app.js + js/*.js）。 */
async function modulesReferencingAppPrefs() {
  const candidates = ["app.js", ...(await readdir(JS_DIR)).filter((f) => f.endsWith(".js")).map((f) => join("js", f))];
  const hits = [];
  for (const rel of candidates) {
    const src = await readFile(join(WEB_DIR, rel), "utf8");
    // 去掉行注释再匹配，避免注释提及（如 app.js 的历史说明）误报。
    const code = src.replace(/\/\/[^\n]*/g, "");
    if (/\bappPrefs\b/.test(code)) hits.push({ rel, src, code });
  }
  return hits;
}

test("AC-4：引用 appPrefs 的模块（定义处除外）都已 import appPrefs", async () => {
  const hits = await modulesReferencingAppPrefs();
  // 定义处 notifications.js 必须在扫描结果里（否则扫描口径失效）。
  assert.ok(hits.some((h) => h.rel === "js/notifications.js"), "扫描没命中定义处 notifications.js，口径失效");
  const importRe = /import\s*{[^}]*\bappPrefs\b[^}]*}\s*from\s*"\.\/notifications\.js"/;
  for (const { rel, code } of hits) {
    if (rel === "js/notifications.js") {
      assert.match(code, /export let appPrefs/, "notifications.js 应仍是 appPrefs 的定义处");
      continue;
    }
    assert.match(code, importRe, `${rel} 引用了 appPrefs 但没有 import（票 #498 同类回归）`);
  }
});

test("AC-2/AC-3：branding.js 与 settings.js 的 notifications import 含 appPrefs", async () => {
  for (const rel of ["js/branding.js", "js/settings.js"]) {
    const src = await readFile(join(WEB_DIR, rel), "utf8");
    assert.match(src, /import\s*{[^}]*\bappPrefs\b[^}]*}\s*from\s*"\.\/notifications\.js"/, `${rel} 缺少 appPrefs import`);
  }
});

test("AC-5：applyBranding 缺 appPrefs 时抛 ReferenceError，注入后正常合并", async () => {
  const src = await readFile(join(WEB_DIR, "js", "branding.js"), "utf8");
  const applyBranding = sliceFunction(src, "applyBranding");
  const fakeDoc = {
    getElementById: () => ({ href: "" }),
    body: { classList: { toggle() {} } },
  };

  // 未注入 appPrefs：复现线上故障（ReferenceError），证明这条断言盯住了回归点。
  const broken = new Function("document", "setAppPrefs", "updateTitleBadge", "appIconHref",
    `return (${applyBranding});`)(fakeDoc, () => {}, () => {}, () => "/favicon.svg");
  assert.throws(() => broken({ appIcon: { type: "emoji", emoji: "📦" } }), ReferenceError,
    "appPrefs 未注入时应抛 ReferenceError（修复前的故障形态）");

  // 注入模块作用域语义下的 appPrefs：合并旧值 + 新 prefs 后写回，不再抛错。
  const current = { browserNotify: "always", completionSound: true, unreadTitleBadge: true, appTitle: "旧标题" };
  const writes = [];
  const fixed = new Function("document", "setAppPrefs", "updateTitleBadge", "appIconHref", "appPrefs",
    `return (${applyBranding});`)(fakeDoc, (next) => writes.push(next), () => {}, () => "/favicon.svg", current);
  fixed({ appIcon: { type: "emoji", emoji: "📦" } });
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0], { ...current, appIcon: { type: "emoji", emoji: "📦" } });
});