// 票 #435：SSE 连接状态改由 <h1>pi-box</h1> 表达（蓝正常 / 橙闪烁重连中），
// 删除 emoji 指示器 span。
//   - AC-4：updateSseIndicator 两分支对 h1 的 class + title + cursor/onclick；
//     重连态点击 → sseRetry=0 + 清 timer + restartSse("手动重连")；
//   - AC-5：index.html 静态 h1 初值即 ok 态（class="sse-ok"）；
//   - AC-3：#sse-indicator 已删干净（index.html 无该 id、sse.js 不再查它、
//     style.css 无 .sse-indicator 规则），@keyframes sse-blink 保留复用。
// 沿用既有 seam（同 active-agent-strip.test.mjs）：从 web/js/sse.js 源文件
// 按函数名切出真实实现（逐字），用 new Function 配假 document/时钟，不引入 DOM。
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { WEB_DIR, loadFrontendSource, sliceFunction } from "./frontend-source.mjs";
import { setLocale, t } from "../web/js/i18n.js";

// 票 #733：界面文案已迁移到 i18n 字典；本文件断言口径仍是中文，
// 统一切到 zh locale，并把 t 注入全局（new Function 切片代码在全局作用域求值）。
setLocale("zh");
globalThis.t = t;

const source = await loadFrontendSource();
const indexHtml = await readFile(join(WEB_DIR, "index.html"), "utf8");
const sseJs = await readFile(join(WEB_DIR, "js", "sse.js"), "utf8");
const styleCss = await readFile(join(WEB_DIR, "style.css"), "utf8");

/** 组装 updateSseIndicator 求值环境：真实切片 + 假 document + 记录桩。 */
function makeRuntime() {
  const restartCalls = [];
  const clearedTimers = [];
  const h1 = { className: "sse-ok", title: "SSE 已连接（15 秒一次心跳）", style: {}, onclick: null, textContent: "pi-box" };
  const selectors = [];
  const document = {
    querySelector(sel) { selectors.push(sel); return h1; },
    getElementById(id) { throw new Error(`updateSseIndicator 不应再查 #${id}（票 #435 AC-3）`); },
  };
  const runtime = new Function(
    "document", "clearTimeout", "restartSse",
    `
    let sseRetry = 3;
    let sseRetryTimer = 123;
    ${sliceFunction(source, "updateSseIndicator")}
    return {
      updateSseIndicator,
      getRetry: () => sseRetry,
      getRetryTimer: () => sseRetryTimer,
    };
    `,
  )(document, (id) => clearedTimers.push(id), (reason) => { restartCalls.push(reason); });
  return { runtime, h1, restartCalls, clearedTimers, selectors };
}

test("AC-4：reconnecting 态把橙色重连行为挂到 h1 上", () => {
  const { runtime, h1, restartCalls, clearedTimers } = makeRuntime();
  runtime.updateSseIndicator("reconnecting", "连接已关闭");
  assert.equal(h1.className, "sse-reconnecting");
  assert.equal(h1.title, "SSE 正在重新连接（连接已关闭）；点击立即重连");
  assert.equal(h1.style.cursor, "pointer");
  assert.equal(typeof h1.onclick, "function");
  assert.equal(h1.textContent, "pi-box"); // 标题文字不动（范围外）

  // 点击立即重连：sseRetry=0 + 清 timer + restartSse("手动重连")
  h1.onclick();
  assert.equal(runtime.getRetry(), 0);
  assert.deepEqual(clearedTimers, [123]);
  assert.equal(runtime.getRetryTimer(), null);
  assert.deepEqual(restartCalls, ["手动重连"]);
});

test("AC-4：reconnecting 无 reason 时 title 不带括号段", () => {
  const { runtime, h1 } = makeRuntime();
  runtime.updateSseIndicator("reconnecting");
  assert.equal(h1.title, "SSE 正在重新连接；点击立即重连");
});

test("AC-4：ok 态恢复默认 cursor 且 onclick 置空", () => {
  const { runtime, h1 } = makeRuntime();
  runtime.updateSseIndicator("reconnecting", "原因");
  runtime.updateSseIndicator("ok");
  assert.equal(h1.className, "sse-ok");
  assert.equal(h1.title, "SSE 已连接（15 秒一次心跳）");
  assert.equal(h1.style.cursor, "default");
  assert.equal(h1.onclick, null);
  assert.equal(h1.textContent, "pi-box");
});

test("AC-4：updateSseIndicator 只操作 header h1，不再查 #sse-indicator", () => {
  const { runtime, selectors } = makeRuntime();
  runtime.updateSseIndicator("ok");
  assert.deepEqual(selectors, ["header h1"]);
});

test("AC-3/AC-5：emoji 指示器 span 已删净，h1 静态初值即 ok 态", () => {
  assert.ok(!indexHtml.includes("sse-indicator"), "index.html 不应再有 #sse-indicator");
  assert.ok(!sseJs.includes("sse-indicator"), "sse.js 不应再引用 sse-indicator");
  const h1 = indexHtml.match(/<h1[^>]*>pi-box<\/h1>/);
  assert.ok(h1, "index.html 应保留 <h1>pi-box</h1>");
  assert.match(h1[0], /class="sse-ok"/, "h1 静态初值应是 ok 态（AC-5）");
  assert.ok(!indexHtml.includes("🟢") && !indexHtml.includes("🟡"), "emoji 指示器应已删除");
});

test("AC-2/AC-3：style.css 删净 .sse-indicator 规则，h1 橙态复用 sse-blink", () => {
  assert.ok(!styleCss.includes(".sse-indicator"), "style.css 不应再有 .sse-indicator 规则");
  assert.match(styleCss, /header h1\.sse-reconnecting\s*\{[^}]*color:\s*var\(--warn-fg\);[^}]*animation:\s*sse-blink 1\.2s ease-in-out infinite;[^}]*\}/,
    "h1 重连态应是 --warn-fg 橙 + 同参 sse-blink 动画（AC-1/AC-2）");
  assert.match(styleCss, /@keyframes sse-blink\s*\{\s*0%,\s*100%\s*\{\s*opacity:\s*1;\s*\}\s*50%\s*\{\s*opacity:\s*0\.4;\s*\}\s*\}/,
    "@keyframes sse-blink 应原样保留（AC-2）");
});