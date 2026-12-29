// 票 #705：人类信箱按钮回居中 + 与活跃 Agent 竖线分隔（活跃左/信箱右，
// 拼成一个居中整体）+ 红点「消息在就亮」不看已阅。
// 回归口径：index.html / style.css 文本断言 + 纯函数单测
// （deriveActiveStripSideReserve / deriveAwaitingInboxLayout，sliceFunction seam）。
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { WEB_DIR, loadFrontendSource, sliceFunction } from "./frontend-source.mjs";

const indexHtml = await readFile(join(WEB_DIR, "index.html"), "utf8");
const css = await readFile(join(WEB_DIR, "style.css"), "utf8");
const source = await loadFrontendSource();

test("AC-1：入口按钮 / title / 弹窗标题 / 空态文案保持「人类信箱」（#659 不回归）", () => {
  assert.match(indexHtml,
    /<button id="awaiting-inbox-entry" type="button" title="人类信箱">🙋 人类信箱/,
    "入口按钮文案与 title 都应为「人类信箱」");
  assert.match(indexHtml, /<div id="awaiting-inbox-modal" class="modal hidden" aria-label="人类信箱">/,
    "弹窗 aria-label 应为「人类信箱」");
  assert.match(indexHtml, /<h2>人类信箱<\/h2>/, "弹窗标题应为「人类信箱」");
  assert.match(indexHtml, /人类信箱：当前没有待处理事项/, "空态占位文案应统一");
  // 用户可见处不再出现「待人工」字样（注释里的沿革说明「原『待人工』」允许保留）。
  const visibleHtml = indexHtml.replace(/<!--[\s\S]*?-->/g, "");
  assert.ok(!visibleHtml.includes("待人工"), "index.html 可见文案不应残留「待人工」");
  assert.match(source, /人类信箱：\$\{unread\} 条等待你的裁决/, "入口 title（有未读）文案不变");
});

test("#705 AC-1：信箱入口回居中——绝对定位 + 默认整行居中，不再是靠右推手", () => {
  const entryRule = css.match(/#awaiting-inbox-entry \{[^}]*\}/);
  assert.ok(entryRule, "应有 #awaiting-inbox-entry 规则");
  assert.ok(!/margin-left: auto/.test(entryRule[0]),
    "信箱入口不再是靠右推手（margin-left:auto 已移除）");
  assert.match(entryRule[0], /position: absolute/, "信箱入口应绝对定位（同 proxy-routes-strip 口径）");
  assert.match(entryRule[0], /left: 50%/, "CSS 兜底应为整行居中（left:50%）");
  assert.match(entryRule[0], /transform: translate\(-50%, -50%\)/, "居中回移口径与头像条一致");
  // 靠右推手回到 #open-settings 一处（信箱脱离文档流后设置按钮须自行贴右缘）。
  const settingsRule = css.match(/#open-settings \{[^}]*\}/);
  assert.ok(settingsRule && /margin-left: auto/.test(settingsRule[0]),
    "#open-settings 应是唯一的靠右推手");
  // 无活跃 Agent 时信箱单独居中：JS 复位分支写回 left:50% + translate(-50%,-50%)。
  assert.match(source, /entry\.style\.left = "50%";\s*\n\s*entry\.style\.transform = "translate\(-50%, -50%\)";/,
    "无活跃 Agent 条时信箱复位为整行居中");
});

test("#705 AC-2：分隔竖线照 .proxy-routes-divider 成例（1px×16px、#30363d），默认 hidden", () => {
  const dividerRule = css.match(/\.awaiting-inbox-divider \{[^}]*\}/);
  assert.ok(dividerRule, "应有 .awaiting-inbox-divider 规则");
  assert.match(dividerRule[0], /width: 1px/, "竖线宽 1px");
  assert.match(dividerRule[0], /height: 16px/, "竖线高 16px");
  assert.match(dividerRule[0], /background: #30363d/, "竖线颜色照 .proxy-routes-divider 成例");
  assert.match(dividerRule[0], /position: absolute/, "竖线绝对定位（同贴条口径）");
  // HTML 里竖线初始 hidden（无活跃 Agent 条时不显示）。
  assert.match(indexHtml, /<div id="awaiting-inbox-divider" class="awaiting-inbox-divider hidden"><\/div>/,
    "竖线元素初始 hidden");
  // JS：有活跃 Agent 条时显示并贴头像条右缘；无则隐藏。
  assert.match(source, /divider\.classList\.remove\("hidden"\)/, "有活跃 Agent 条时显示竖线");
  assert.match(source, /divider\.classList\.add\("hidden"\)/, "无活跃 Agent 条时隐藏竖线");
  // 组合居中：头像条左移半个组合额外宽，竖线与信箱贴其右缘。
  assert.match(source, /strip\.style\.left = `calc\(50% - \$\{layout\.shiftPx\}px\)`/,
    "头像条应左移 shiftPx 实现组合整体居中");
});

test("#705 AC-2：deriveAwaitingInboxLayout 纯函数——attach/shift 派生正确", () => {
  // eslint-disable-next-line no-new-func
  const { deriveAwaitingInboxLayout } = new Function(`
    const AWAITING_STRIP_GAP_PX = 10;
    const AWAITING_STRIP_DIVIDER_PX = 1;
    ${sliceFunction(source, "deriveAwaitingInboxLayout")}
    return { deriveAwaitingInboxLayout };
  `)();
  // 有活跃 Agent 条：attachPx = 双间距(20) + 竖线(1) + 入口宽；shiftPx = attach/2。
  assert.deepEqual(deriveAwaitingInboxLayout(true, 100), { attached: true, attachPx: 121, shiftPx: 60.5 });
  // 无活跃 Agent 条：信箱单独居中，竖线不显示，attach/shift 归零。
  assert.deepEqual(deriveAwaitingInboxLayout(false, 100), { attached: false, attachPx: 0, shiftPx: 0 });
});

test("#705 AC-3：不回归——两侧预留量按实测（含组合额外宽），右侧占用从 ⚙ 设置起算", () => {
  // eslint-disable-next-line no-new-func
  const { deriveActiveStripSideReserve } = new Function(`
    ${sliceFunction(source, "deriveActiveStripSideReserve")}
    return { deriveActiveStripSideReserve };
  `)();
  // reserve = 2 × (max(左占用, 右占用) + slack)：口径不变（#659 纯函数不回归）。
  assert.equal(deriveActiveStripSideReserve(50, 120, 8), 256);
  assert.equal(deriveActiveStripSideReserve(300, 120, 8), 616);
  assert.equal(deriveActiveStripSideReserve(0, 0, 8), 16);
  // 接线：实测值写入 header 变量；右侧占用改从 #open-settings 起算（信箱已脱离文档流），
  // 另加「头像条 | 竖线 | 信箱」组合额外宽，防止头像条限满时组合挤到两侧。
  assert.match(source, /header\.style\.setProperty\("--active-strip-side-reserve"/,
    "实测预留应写入 header 的 CSS 变量");
  assert.match(source, /headerRect\.right - settings\.getBoundingClientRect\(\)\.left/,
    "右侧占用应从 ⚙ 设置按钮左缘起算");
  assert.match(source, /deriveActiveStripSideReserve\(leftUsedPx, rightUsedPx, ACTIVE_STRIP_SIDE_SLACK_PX\) \+ attachPx/,
    "预留量应加上组合额外宽（竖线 + 双间距 + 信箱实测宽）");
  // resize 顺序：先同步两侧预留、再重绘头像条（内含信箱组合摆放）、最后代理路由区。
  const resizeBlock = source.match(/window\.addEventListener\("resize", \(\) => \{[\s\S]*?renderActiveAgentStrip\(\);[\s\S]*?\}\);/);
  assert.ok(resizeBlock, "resize 监听应存在");
  assert.ok(resizeBlock[0].indexOf("syncActiveStripSideReserve()") < resizeBlock[0].indexOf("renderActiveAgentStrip()"),
    "resize 时应先同步两侧预留，再重绘头像条");
  assert.ok(resizeBlock[0].indexOf("renderActiveAgentStrip()") < resizeBlock[0].indexOf("renderProxyRoutesStrip()"),
    "resize 时代理路由区应在信箱组合摆放之后重摆");
});

test("#705 AC-3：不回归——代理路由区贴活跃组合右缘（锚点顺延到信箱入口）", () => {
  // 信箱已占住头像条右缘第一个间距位，代理路由区继续排在组合之后
  // （绝对定位、贴右缘、无头像条时整行居中的口径不变）。
  assert.match(source,
    /zone\.style\.left = `\$\{entry\.getBoundingClientRect\(\)\.right - header\.getBoundingClientRect\(\)\.left \+ 10\}px`;/,
    "layoutProxyRoutesStrip 应贴活跃组合（信箱入口）右缘");
  assert.match(source, /zone\.style\.left = "50%";\s*\n\s*zone\.style\.transform = "translate\(-50%, -50%\)";/,
    "无活跃 Agent 条时代理路由区回退整行居中（#611 口径不变）");
});

test("#705 AC-4/AC-5：未读 = 条目数；已阅账本彻底删除（不留死状态）", () => {
  // 未读计数 = items.length（不看 read）。
  assert.match(source, /export function awaitingUnreadCount\(items\) \{\s*\n\s*return items\.length;/,
    "awaitingUnreadCount 应直接返回条目数");
  // 已阅账本（键 / 集合 / 读写函数）不得残留——读它但不影响行为也不行。
  for (const dead of ["AWAITING_READ_STORAGE_KEY", "awaitingReadRequestIds", "saveAwaitingRead", "loadAwaitingRead", "pi-box.awaiting-read"]) {
    assert.ok(!source.includes(dead), `已阅账本残留应删除：${dead}`);
  }
  // 红点只在条目消失时熄灭：角标 hidden 判据 = unread === 0（= 条目数为 0）。
  assert.match(source, /badge\.classList\.toggle\("hidden", unread === 0\)/,
    "角标显隐判据不变（条目数为 0 才隐藏）");
});

test("#705 AC-7：点「打开会话」只跳转，不记已阅、不改计数", () => {
  assert.match(source, /selectConversation\(conv\.project \?\? item\.project, conv\)/,
    "打开会话仍走 selectConversation 跳转");
  assert.match(source, /fetch\("\/api\/awaiting\/answer"/, "点选项仍投既有回答路由");
  // 打开会话路径上不得再有已阅/计数写入。
  const openFn = sliceFunction(source, "openAwaitingConversation");
  assert.ok(!/awaitingRead|saveAwaitingRead|renderAwaitingInbox\(\)/.test(openFn),
    "openAwaitingConversation 不得记已阅或触发计数重绘");
});

test("#705 AC-6：已阅降级样式删除，条目一律同一样式", () => {
  assert.ok(!css.includes("awaiting-inbox-item-read"),
    ".awaiting-inbox-item-read 降级样式应删除");
  assert.ok(!source.includes("awaiting-inbox-item-read"),
    "JS 不应再引用 .awaiting-inbox-item-read");
  // 加粗对所有条目生效（不再用 :not(.awaiting-inbox-item-read) 区分）。
  assert.match(css, /\.awaiting-inbox-nav-title \{ font-weight: 700; \}/,
    "标题加粗应对所有条目生效");
});