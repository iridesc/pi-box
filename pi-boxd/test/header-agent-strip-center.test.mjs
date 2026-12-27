// 票 #518：顶栏活跃 Agent 条在 header 水平居中（含窄屏）+ 限宽横向滚动。
// 纯 CSS 改动，回归口径 = style.css / index.html 的文本断言
// （沿用 sse-indicator-h1.test.mjs 读 style.css + model-tab-hierarchy.test.mjs
// 的「选择器规则块 / 媒体块内」seam，不引入 DOM）。
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { WEB_DIR } from "./frontend-source.mjs";

const css = await readFile(join(WEB_DIR, "style.css"), "utf8");
const indexHtml = await readFile(join(WEB_DIR, "index.html"), "utf8");

/** 找出选择器在文件里的全部规则块（按 `selector {` 到最近 `}` 截取）。 */
function rulesOf(selector) {
  const found = [];
  let i = 0;
  for (;;) {
    const start = css.indexOf(selector + " {", i);
    if (start === -1) break;
    const end = css.indexOf("}", start);
    found.push({ start, end, body: css.slice(start, end + 1) });
    i = end + 1;
  }
  return found;
}

/** 判断偏移 pos 是否落在某个 ≤760px 媒体块内（最近媒体起点 + 花括号深度 ≥ 1）。 */
function insideNarrowMedia(pos) {
  const mediaStart = css.lastIndexOf("@media (max-width: 760px) {", pos);
  if (mediaStart === -1) return false;
  const between = css.slice(mediaStart, pos);
  return (between.match(/\{/g)?.length ?? 0) - (between.match(/\}/g)?.length ?? 0) >= 1;
}

const headerRules = rulesOf("header");
const stripRules = rulesOf(".active-agent-strip");
const hiddenRule = css.match(/\.active-agent-strip\.hidden \{[^}]*\}/);

test("AC-1：header 为定位锚点，strip 绝对定位整行居中；h1 在左、设置在右不受影响", () => {
  const header = headerRules.find((r) => !insideNarrowMedia(r.start) && r.body.includes("display: flex"));
  assert.ok(header, "应有桌面 header 规则（display:flex）");
  assert.match(header.body, /position: relative/, "header 需 position:relative 作为 strip 的定位锚点");

  const strip = stripRules.find((r) => r.body.includes("overflow-x: auto"));
  assert.ok(strip, "应有 .active-agent-strip 主规则（overflow-x:auto）");
  assert.match(strip.body, /position: absolute/, "strip 应绝对定位（脱离 flex 流，不挤压 h1 / 设置按钮）");
  assert.match(strip.body, /left: 50%/, "strip 应以 50% 定位实现水平居中");
  assert.match(strip.body, /transform: translate\(-50%, -50%\)/, "strip 应以 translate(-50%,-50%) 回移实现居中");
  assert.ok(!insideNarrowMedia(strip.start), "strip 主规则应是全局规则（桌面与窄屏共用同一居中定位）");

  // h1 在左、右侧两按钮（票 #659：「人类信箱」+ ⚙ 设置）：定位方案不得动 h1 规则；
  // 靠右推手已从 #open-settings 移到 #awaiting-inbox-entry（票 #659 AC-2，
  // 两个 auto 会把信箱推到半路，必须只剩一个推手）。
  assert.match(css, /#awaiting-inbox-entry \{[^}]*margin-left: auto/, "右侧靠右推手在 #awaiting-inbox-entry（票 #659）");
  const settingsRule = css.match(/#open-settings \{[^}]*\}/);
  assert.ok(settingsRule && !/margin-left/.test(settingsRule[0]),
    "#open-settings 不再自带 margin-left（推手只在信箱入口一处）");
  assert.match(indexHtml, /<h1 class="sse-ok"/, "h1 仍在 header 首位（SSE 变色语义保留）");
});

test("AC-2：窄屏（≤760px）不重置 strip 定位，居中同样成立", () => {
  // 窄屏媒体块内允许出现 .active-agent-strip 覆盖（gap），但不得重置
  // position / transform / max-width 等居中与限宽相关声明。
  const narrowStripRules = stripRules.filter((r) => insideNarrowMedia(r.start));
  assert.ok(narrowStripRules.length >= 1, "窄屏媒体块内应有 .active-agent-strip 覆盖规则（gap:4px）");
  for (const r of narrowStripRules) {
    assert.ok(!/position:/.test(r.body), `窄屏覆盖不得重置 position：${r.body}`);
    assert.ok(!/transform:/.test(r.body), `窄屏覆盖不得重置 transform：${r.body}`);
    assert.ok(!/max-width:/.test(r.body), `窄屏覆盖不得重置 max-width：${r.body}`);
    assert.ok(!/left:/.test(r.body), `窄屏覆盖不得重置 left：${r.body}`);
  }
});

test("AC-3：限宽 + 横向滚动语义保留（overflow-x:auto / overflow-y:hidden / min-width:0）", () => {
  const strip = stripRules.find((r) => r.body.includes("overflow-x: auto"));
  assert.ok(strip, "应有 .active-agent-strip 主规则");
  assert.match(strip.body, /overflow-x: auto/, "超宽应横向滚动");
  assert.match(strip.body, /overflow-y: hidden/, "纵向仍裁掉（角标内收约束保留）");
  assert.match(strip.body, /min-width: 0/, "flex 子项 min-width:0 保留（允许收缩到 max-width）");
  assert.match(strip.body, /max-width: calc\(100% - var\(--active-strip-side-reserve\)\)/,
    "max-width 应为「整宽 − 两侧预留」的自适应上限");
});

test("AC-4：宽度上限随断点自适应（桌面/窄屏各有 CSS 兜底值，实际预留由 JS 实测覆盖）", () => {
  const header = headerRules.find((r) => !insideNarrowMedia(r.start) && r.body.includes("display: flex"));
  assert.ok(header, "应有桌面 header 规则");
  assert.match(header.body, /--active-strip-side-reserve: 200px/, "桌面 header 应定义兜底两侧预留量");
  const narrowHeader = headerRules.find((r) => insideNarrowMedia(r.start));
  assert.ok(narrowHeader, "窄屏媒体块内应覆盖 header 规则");
  assert.match(narrowHeader.body, /--active-strip-side-reserve: 150px/,
    "窄屏应覆盖为更小的兜底两侧预留量（JS 跑起来前生效）");
  // 预留量必须真的被 strip 的 max-width 消费（AC-3 已断言 calc，这里锁定变量名一致）。
  assert.match(css, /var\(--active-strip-side-reserve\)/, "max-width 应消费两侧预留变量");
});

test("AC-5：无活跃 Agent 时 strip 仍不占位（.hidden display:none 保留）", () => {
  assert.ok(hiddenRule, "应有 .active-agent-strip.hidden 规则");
  assert.match(hiddenRule[0], /display: none/, ".hidden 应 display:none（绝对定位下同样不占位）");
});

test("AC-6：其它既有行为不被破坏（h1 SSE 变色、.mobile-nav、窄屏 #open-settings）", () => {
  // ok 态 = header h1 默认蓝不另写规则；reconnecting 态橙色规则必须保留（票 #435 语义）。
  assert.match(css, /header h1\.sse-reconnecting/, "h1 SSE 变色规则应保留");
  assert.match(css, /header h1 \{[^}]*color: #58a6ff/, "header h1 应有 ok 态默认蓝色");
  assert.match(css, /\.mobile-nav/, "移动端导航规则应保留");
  const narrowSettings = rulesOf("#open-settings").find((r) => insideNarrowMedia(r.start));
  assert.ok(narrowSettings, "窄屏媒体块内应保留 #open-settings 覆盖");
  // 票 #659：margin-left 推手已全局移到信箱入口，窄屏不再需要 margin-left:0 抵消；
  // padding 收窄覆盖保留。
  assert.match(narrowSettings.body, /padding: 5px 8px/, "窄屏 #open-settings 内边距覆盖保留");
  assert.ok(!/margin-left/.test(narrowSettings.body),
    `窄屏 #open-settings 不再有 margin-left 声明：${narrowSettings.body}`);
});