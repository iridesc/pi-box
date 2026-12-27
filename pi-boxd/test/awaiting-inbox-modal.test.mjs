// 票 #662 AC-2/AC-3/AC-6：信箱弹窗两栏改造的结构断言。
// 沿用 awaiting-inbox-header.test.mjs 的 seam：index.html / style.css / 前端源码
// 文本断言，不引入 DOM；AC-4/AC-5 的接线不回归也用源码断言钉住。
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { WEB_DIR, loadFrontendSource } from "./frontend-source.mjs";

const indexHtml = await readFile(join(WEB_DIR, "index.html"), "utf8");
const css = await readFile(join(WEB_DIR, "style.css"), "utf8");
const source = await loadFrontendSource();

// 信箱弹窗的 HTML 块（从弹窗开头切到下一个弹窗 #settings-modal 之前）。
const modalBlock = indexHtml.slice(
  indexHtml.indexOf('<div id="awaiting-inbox-modal"'),
  indexHtml.indexOf('<div id="settings-modal"'),
);

test("#662 AC-6：弹窗复用设置弹窗骨架（.modal-settings / .modal-settings-body / .drawer-nav / .drawer-content）", () => {
  assert.match(modalBlock, /class="modal-content modal-settings"/,
    "弹窗容器应复用 .modal-settings（不另写一份尺寸/骨架样式）");
  assert.match(modalBlock, /class="modal-body modal-settings-body"/,
    "弹窗主体应复用 .modal-settings-body");
  assert.match(modalBlock, /<nav id="awaiting-inbox-nav" class="drawer-nav/,
    "左列应是 .drawer-nav 骨架");
  assert.match(modalBlock, /<section id="awaiting-inbox-detail" class="drawer-content">/,
    "右列应是 .drawer-content 骨架");
  // 不复制骨架：信箱自己的新增样式类只落在信箱专属选择器上。
  assert.match(css, /\.awaiting-inbox-nav \{/, "信箱左列滚动是信箱专属类");
  assert.match(css, /\.awaiting-inbox-nav-item \{/, "信箱列表项是信箱专属类");
});

test("#662 AC-2/AC-3：左列一行一条（question + 哪个 Agent）、选中高亮、未读区别、右列 MD 详情", () => {
  // 左列条目：标题（question，CSS 截断）+ meta（项目 · Agent）；选中复用 .drawer-nav-item.active。
  assert.match(source, /classes\.push\("active"\)/, "选中条目加 .active（复用 drawer-nav-item 高亮）");
  assert.match(source, /awaiting-inbox-nav-title/, "左列标题 = question");
  assert.match(source, /awaiting-inbox-nav-meta/, "左列 meta = 项目 · Agent");
  assert.match(css, /\.awaiting-inbox-nav-title \{[\s\S]*?text-overflow: ellipsis/,
    "question 过长由 CSS 截断");
  assert.match(css, /\.awaiting-inbox-nav-dot/, "未读圆点是信箱专属样式");
  assert.match(css, /:not\(\.awaiting-inbox-item-read\) \.awaiting-inbox-nav-title \{ font-weight: 700/,
    "未读条目加粗（已阅降级沿用 .awaiting-inbox-item-read）");
  // 右列：正文与 context 走既有 markdownBlock 管线；context 为 null 不留空壳。
  assert.match(source, /import \{ markdownBlock \} from "\.\/conversation-body\.js"/,
    "MD 渲染复用会话正文管线（不自写解析）");
  assert.match(source, /markdownBlock\(item\.question/, "question 正文走 markdownBlock");
  assert.match(source, /if \(item\.context !== null\)/, "context 为 null 时该块不显示");
  assert.match(source, /markdownBlock\(item\.context\)/, "context 走 markdownBlock（markdown-body）");
});

test("#662 AC-6：窄屏（≤760px）回退堆叠单列，不溢出", () => {
  const iRule = css.indexOf("#awaiting-inbox-nav.drawer-nav");
  assert.ok(iRule > 0, "应有信箱左列的窄屏覆盖规则");
  const iMedia = css.lastIndexOf("@media (max-width: 760px)", iRule);
  assert.ok(iMedia >= 0 && iMedia < iRule, "覆盖规则应位于 760px 媒体查询内");
  const ruleBlock = css.slice(iRule, css.indexOf("}", iRule));
  assert.match(ruleBlock, /flex-direction: column/, "窄屏左列回到竖向（列表在上、详情在下堆叠）");
  assert.match(ruleBlock, /max-height/, "左列限高可滚，避免撑破弹窗");
});

test("#662 AC-4/AC-5：选项 signal 与打开会话的接线不回归", () => {
  assert.match(source, /fetch\("\/api\/awaiting\/answer"/, "点选项仍投既有回答路由（signal，不改）");
  assert.match(source, /selectConversation\(conv\.project \?\? item\.project, conv\)/,
    "打开会话仍走 selectConversation 跳转");
  assert.match(source, /awaitingReadRequestIds\.add\(item\.requestId\)/,
    "打开会话仍本地记已阅（localStorage，按 requestId）");
});