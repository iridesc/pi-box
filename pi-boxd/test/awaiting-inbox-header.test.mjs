// 票 #659：「待人工」信箱改名「人类信箱」+ 移到 ⚙ 设置左侧 + 红色闪烁未读角标。
// 回归口径：index.html / style.css 文本断言（沿用 header-agent-strip-center.test.mjs
// 的 seam，不引入 DOM）+ 纯函数 deriveActiveStripSideReserve 单测
// （沿用 awaiting-inbox.test.mjs 的 sliceFunction seam）。
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { WEB_DIR, loadFrontendSource, sliceFunction } from "./frontend-source.mjs";

const indexHtml = await readFile(join(WEB_DIR, "index.html"), "utf8");
const css = await readFile(join(WEB_DIR, "style.css"), "utf8");
const source = await loadFrontendSource();

test("AC-1：入口按钮 / title / 弹窗标题 / 空态文案统一为「人类信箱」", () => {
  assert.match(indexHtml,
    /<button id="awaiting-inbox-entry" type="button" title="人类信箱">🙋 人类信箱/,
    "入口按钮文案与 title 都应为「人类信箱」");
  assert.match(indexHtml, /<div id="awaiting-inbox-modal" class="modal hidden" aria-label="人类信箱">/,
    "弹窗 aria-label 应改名");
  assert.match(indexHtml, /<h2>人类信箱<\/h2>/, "弹窗标题应改名");
  assert.match(indexHtml, /人类信箱：当前没有待处理事项/, "空态占位文案应统一");
  // 用户可见处不再出现「待人工」字样（注释里的沿革说明「原『待人工』」允许保留）。
  const visibleHtml = indexHtml.replace(/<!--[\s\S]*?-->/g, "");
  assert.ok(!visibleHtml.includes("待人工"), "index.html 可见文案不应残留「待人工」");
  assert.match(source, /人类信箱：\$\{unread\} 条等待你的裁决/, "入口 title（有未读）应改名");
  assert.ok(!/entry\.title = unread > 0 \? `待人工/.test(source), "旧 title 文案不应残留");
});

test("AC-2：信箱入口紧邻 ⚙ 设置左侧（唯一靠右推手），不居中", () => {
  // 靠右推手（margin-left:auto）只在 #awaiting-inbox-entry 一处；
  // 若 #open-settings 也带 auto，两个 auto 均分空间会把信箱顶到半路（旧缺陷）。
  const entryRule = css.match(/#awaiting-inbox-entry \{[^}]*\}/);
  assert.ok(entryRule && /margin-left: auto/.test(entryRule[0]),
    "信箱入口应是唯一的靠右推手（margin-left:auto）");
  const settingsRule = css.match(/#open-settings \{[^}]*\}/);
  assert.ok(settingsRule && !/margin-left/.test(settingsRule[0]),
    "#open-settings 不再带 margin-left 推手");
  // DOM 顺序：信箱入口在 ⚙ 设置之前（相邻 = 信箱在设置左侧）。
  const iEntry = indexHtml.indexOf('id="awaiting-inbox-entry"');
  const iSettings = indexHtml.indexOf('id="open-settings"');
  assert.ok(iEntry > 0 && iSettings > iEntry, "信箱入口应排在 ⚙ 设置按钮之前");
});

test("AC-3：未读角标为红色闪烁点（既有 danger 红 + 既有 @keyframes，无新依赖）", () => {
  const badge = css.match(/\.awaiting-inbox-badge \{[^}]*\}/);
  assert.ok(badge, "应有 .awaiting-inbox-badge 规则");
  assert.match(badge[0], /background: #f85149/, "角标应为既有 danger 红（与 .agent-dot-error 同色板）");
  assert.ok(!/#1f6feb/.test(badge[0]), "旧蓝色底不应残留");
  assert.match(badge[0], /animation: sse-blink [\d.]+s ease-in-out infinite/,
    "未读 > 0 时应闪烁（复用既有 sse-blink keyframes）");
  assert.match(css, /@keyframes sse-blink \{/, "sse-blink 应是既有 @keyframes（非本票新增动画库）");
  // 数字保留在点里（AC-3 允许的实现选择）：JS 仍写 textContent，hidden 语义不变。
  assert.match(source, /badge\.textContent = String\(unread\)/, "角标数字写入不变");
  assert.match(source, /badge\.classList\.toggle\("hidden", unread === 0\)/,
    "未读 == 0 隐藏判据不变");
});

test("AC-7/AC-8：两侧预留量按实测计算（纯函数），不依赖写死像素", () => {
  // eslint-disable-next-line no-new-func
  const { deriveActiveStripSideReserve } = new Function(`
    ${sliceFunction(source, "deriveActiveStripSideReserve")}
    return { deriveActiveStripSideReserve };
  `)();
  // reserve = 2 × (max(左占用, 右占用) + slack)：strip 居中限宽后，
  // 任一侧到 header 边缘的距离 = reserve/2 ≥ 该侧占用 + slack，互不重叠。
  assert.equal(deriveActiveStripSideReserve(50, 120, 8), 256);
  assert.equal(deriveActiveStripSideReserve(300, 120, 8), 616);
  assert.equal(deriveActiveStripSideReserve(0, 0, 8), 16);
  // 接线：实测值写入 header 变量；resize 时先重算预留、再重摆代理路由区
  // （其摆放依赖头像条实测宽度，票 #611 AC-8）。
  assert.match(source, /header\.style\.setProperty\("--active-strip-side-reserve"/,
    "实测预留应写入 header 的 CSS 变量");
  const resizeBlock = source.match(/window\.addEventListener\("resize", \(\) => \{[\s\S]*?renderActiveAgentStrip\(\);[\s\S]*?\}\);/);
  assert.ok(resizeBlock, "resize 监听应存在");
  assert.ok(resizeBlock[0].indexOf("syncActiveStripSideReserve()") < resizeBlock[0].indexOf("renderProxyRoutesStrip()"),
    "resize 时应先同步两侧预留，再重摆代理路由区");
});

test("AC-9：代理路由区仍按头像条实测右缘摆放（不回归）", () => {
  assert.match(source,
    /zone\.style\.left = `\$\{strip\.getBoundingClientRect\(\)\.right - header\.getBoundingClientRect\(\)\.left \+ 10\}px`;/,
    "layoutProxyRoutesStrip 的贴条口径不变");
});

test("AC-4：行为不变——回答路由 / 已阅本地账本 / 未读计数判据未被触碰", () => {
  assert.match(source, /fetch\("\/api\/awaiting\/answer"/, "点选项仍投既有回答路由");
  assert.match(source, /const AWAITING_READ_STORAGE_KEY = "pi-box\.awaiting-read\.v1"/,
    "已阅账本键不变（不留存量已阅状态）");
});