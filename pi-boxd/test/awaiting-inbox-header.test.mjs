// 票 #705：人类信箱按钮回居中 + 与活跃 Agent 竖线分隔（活跃左/信箱右，
// 拼成一个居中整体）+ 红点「消息在就亮」不看已阅。
// 回归口径：index.html / style.css 文本断言 + 纯函数单测
// （deriveActiveStripSideReserve / deriveAwaitingInboxLayout，sliceFunction seam）。
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { WEB_DIR, loadFrontendSource, sliceFunction } from "./frontend-source.mjs";
import { setLocale, t } from "../web/js/i18n.js";

// 票 #733：界面文案已迁移到 i18n 字典；本文件断言口径仍是中文，
// 统一切到 zh locale，并把 t 注入全局（new Function 切片代码在全局作用域求值）。
setLocale("zh");
globalThis.t = t;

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
  assert.match(source, /t\("inbox\.humanInboxCountItemsWaitingFor", \{ count: unread \}\)/, "入口 title（有未读）文案不变（票 #733 改走 i18n key，zh 逐字一致）");
});

test("#705 AC-1：信箱入口回居中——绝对定位 + 默认整行居中，不再是靠右推手", () => {
  const entryRule = css.match(/#awaiting-inbox-entry \{[^}]*\}/);
  assert.ok(entryRule, "应有 #awaiting-inbox-entry 规则");
  assert.ok(!/margin-left: auto/.test(entryRule[0]),
    "信箱入口不再是靠右推手（margin-left:auto 已移除）");
  assert.match(entryRule[0], /position: absolute/, "信箱入口应绝对定位（同 proxy-routes-strip 口径）");
  assert.match(entryRule[0], /left: 50%/, "CSS 兜底应为整行居中（left:50%）");
  assert.match(entryRule[0], /transform: translate\(-50%, -50%\)/, "居中回移口径与头像条一致");
  // 靠右推手只在一处（票 #785 起在 #open-blobs：工件库入口紧挨 ⚙ 设置左侧，
  // 两按钮一起贴右缘）。
  const blobsRule = css.match(/#open-blobs \{[^}]*\}/);
  assert.ok(blobsRule && /margin-left: auto/.test(blobsRule[0]),
    "#open-blobs 应是唯一的靠右推手（票 #785）");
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

test("#705 AC-2：deriveAwaitingInboxLayout 纯函数——attach/shift 派生正确",
// 票 #721 AC-2 起签名为 (stripVisible, entryVisible, entryWidthPx)：
// 竖线只在「有活跃 Agent 且有信箱」时出现。
() => {
  // eslint-disable-next-line no-new-func
  const { deriveAwaitingInboxLayout } = new Function(`
    const AWAITING_STRIP_GAP_PX = 10;
    const AWAITING_STRIP_DIVIDER_PX = 1;
    ${sliceFunction(source, "deriveAwaitingInboxLayout")}
    return { deriveAwaitingInboxLayout };
  `)();
  // 有活跃 Agent 条且信箱可见：attachPx = 双间距(20) + 竖线(1) + 入口宽；shiftPx = attach/2。
  assert.deepEqual(deriveAwaitingInboxLayout(true, true, 100), { attached: true, attachPx: 121, shiftPx: 60.5 });
  // 无活跃 Agent 条：信箱单独居中，竖线不显示，attach/shift 归零。
  assert.deepEqual(deriveAwaitingInboxLayout(false, true, 100), { attached: false, attachPx: 0, shiftPx: 0 });
  // 票 #721 AC-2：信箱入口隐藏时组合同样不成形（竖线不显示，归零）。
  assert.deepEqual(deriveAwaitingInboxLayout(true, false, 100), { attached: false, attachPx: 0, shiftPx: 0 });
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
  // 接线：实测值写入 header 变量；右侧占用从 #open-blobs 起算（票 #785：
  // 它是唯一靠右推手、右缘按钮组最左元素；信箱已脱离文档流），
  // 另加「头像条 | 竖线 | 信箱」组合额外宽，防止头像条限满时组合挤到两侧。
  assert.match(source, /header\.style\.setProperty\("--active-strip-side-reserve"/,
    "实测预留应写入 header 的 CSS 变量");
  assert.match(source, /headerRect\.right - blobs\.getBoundingClientRect\(\)\.left/,
    "右侧占用应从「工件库」按钮左缘起算（票 #785）");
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

test("#705 AC-3：不回归——代理路由区贴活跃组合右缘（锚点顺延到组合右缘最后一个元素）", () => {
  // 信箱可见时占住头像条右缘第一个间距位，代理路由区贴信箱入口右缘；
  // 票 #721 AC-3：信箱隐藏时锚点正确回落到头像条（不再误以为信箱占位）；
  // 绝对定位、无头像条时整行居中的口径不变。
  assert.match(source,
    /zone\.style\.left = `\$\{anchor\.getBoundingClientRect\(\)\.right - header\.getBoundingClientRect\(\)\.left \+ AWAITING_STRIP_GAP_PX\}px`;/,
    "layoutProxyRoutesStrip 应贴活跃组合右缘锚点（信箱可见 = 信箱入口）");
  assert.match(source, /const anchor = entryVisible \? entry : strip;/,
    "票 #721 AC-3：信箱隐藏时锚点回落到头像条");
  assert.match(source, /zone\.style\.left = "50%";\s*\n\s*zone\.style\.transform = "translate\(-50%, -50%\)";/,
    "无活跃 Agent 条时代理路由区回退整行居中（#611 口径不变）");
});

// ─── 票 #721：没有消息时整个入口不显示（含布局回落与竖线） ───

test("#721 AC-1：条目数 === 0 时整个入口隐藏（与角标同一判据）；>0 时显示", () => {
  // 入口整体显隐由 unread === 0 驱动（全局 .hidden display:none，不占位）。
  assert.match(source, /const hidden = unread === 0;/,
    "入口显隐判据 = 条目数为零（= unread === 0）");
  assert.match(source, /entry\.classList\.toggle\("hidden", hidden\)/,
    "renderAwaitingInbox 应切换入口 hidden");
  // 全局 .hidden 规则 display:none（绝对定位下同样不占位，无需另写 CSS）。
  assert.match(css, /^\.hidden \{ display: none; \}$/m, "全局 .hidden 规则应为 display:none");
  // 角标显隐判据不变（票 #705 AC-4/AC-5 不回归）。
  assert.match(source, /badge\.classList\.toggle\("hidden", unread === 0\)/,
    "角标显隐判据不变");
});

test("#721 AC-2：隐藏时竖线也 hidden；隐藏态两侧预留不虚增", () => {
  // 布局按入口显隐取 entryVisible（hidden 判定同头像条/路由区口径）。
  assert.match(source, /const entryVisible = !entry\.classList\.contains\("hidden"\);[\s\S]*?deriveAwaitingInboxLayout\(stripVisible, entryVisible,/, 
    "layoutAwaitingInboxEntry 应把入口显隐传入布局派生");
  assert.match(source, /const entryVisible = !entry\.classList\.contains\("hidden"\);\s*\n\s*const attachPx = deriveAwaitingInboxLayout\(true, entryVisible,/,
    "syncActiveStripSideReserve：入口隐藏时组合额外宽归零");
  // 竖线显隐仍由布局唯一驱动（no-attached 分支 add hidden，票 #705 既有口径）。
  assert.match(source, /divider\.classList\.add\("hidden"\)/, "竖线在组合不成形时 hidden");
  // 靠右推手仍在 flex 流内（票 #785 起是 #open-blobs），入口绝对定位不挤压它
  // （#705 既有口径不回归）。
  assert.match(css, /#open-blobs \{[^}]*margin-left: auto/, "⚙ 设置 / 工件库位置不受信箱入口隐藏影响");
});

test("#721 AC-3：显隐翻转后重摆顶栏组合（预留 → 组合 → 路由区，同 resize 顺序）", () => {
  // 重摆入口存在且顺序与 resize 监听一致。
  const relayout = sliceFunction(source, "relayoutHeaderAfterInboxVisibilityChange");
  const order = ["syncActiveStripSideReserve()", "layoutAwaitingInboxEntry()", "renderProxyRoutesStrip()"]
    .map((needle) => relayout.indexOf(needle));
  assert.ok(order.every((i) => i >= 0), "重摆函数应依次调用预留/组合/路由区");
  assert.ok(order[0] < order[1] && order[1] < order[2], "重摆顺序须与 resize 监听一致");
  // 仅在显隐真正翻转后重摆（未翻转不做多余实测，SSE 高频推送下不抖动）。
  assert.match(source, /const wasHidden = entry\.classList\.contains\("hidden"\);/,
    "应记录翻转前显隐");
  assert.match(source, /if \(wasHidden !== hidden\) relayoutHeaderAfterInboxVisibilityChange\(\);/,
    "仅在翻转后重摆顶栏组合");
  // 无活跃 Agent 条且信箱隐藏：没有任何东西占用居中位置
  // （strip/entry/divider 都 hidden，路由区无路由时也 hidden——均为既有口径）。
  assert.match(source, /strip\.style\.left = "";\s*\/\/ 复位到 CSS 的整行居中/,
    "组合不成形时头像条复位整行居中（no-attached 分支）");
});

test("#721 AC-4：弹窗开着且条目归零时保持既有空态（确定、不崩）", () => {
  assert.match(source, /if \(items\.length === 0\) \{\s*\n\s*\/\/ 空态（沿用既有占位样式与文案口径）：/,
    "弹窗空态分支保留");
  assert.match(source, /detail\.appendChild\(el\("div", "active-sessions-placeholder", t\("inbox\.humanInboxNothingPendingRightNow"\)\)\)/,
    "空态占位文案不变（票 #733 改走 i18n key，zh 逐字一致）");
});

test("#721 AC-5：纯显示层改动——筛选/两栏/回答路由/红点判据不变", () => {
  // 数据来源仍是 statusDetail === "waiting-human" 唯一筛选。
  assert.match(source, /conv\?\.statusDetail !== "waiting-human"/);
  // 回答路由不变（不改 signal/send）。
  assert.match(source, /fetch\("\/api\/awaiting\/answer"/);
  // 未读数仍 = 条目数（#705 红点「消息在就亮」判据不变）。
  assert.match(source, /export function awaitingUnreadCount\(items\) \{\s*\n\s*return items\.length;/);
  // 弹窗仍由快照驱动（弹窗开着时随 renderAwaitingInbox 同步重绘）。
  assert.match(source, /if \(modal && !modal\.classList\.contains\("hidden"\)\) renderAwaitingInboxModal\(items\);/);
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