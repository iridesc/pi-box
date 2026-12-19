// 项目/会话栏收起为竖窄条（#144 / spec #142）静态守卫：
// 收起交互（按钮/竖窄条/持久化/移动端不渲染/三模式生效）的关键实现点必须存在，
// 且收起宽度仍走 #143 的四槽变量收口，不允许绕过变量硬编码列宽。
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const WEB_DIR = join(dirname(dirname(fileURLToPath(import.meta.url))), "web");
const appJs = await readFile(join(WEB_DIR, "app.js"), "utf8");
const styleCss = (await readFile(join(WEB_DIR, "style.css"), "utf8")).replace(/\/\*[\s\S]*?\*\//g, "");
const indexHtml = await readFile(join(WEB_DIR, "index.html"), "utf8");

test("AC-1：项目/会话两栏 panel-head 各挂一个 ‹ 折叠按钮，title 为「收起项目栏」「收起会话栏」", () => {
  assert.match(appJs, /el\("button",\s*"panel-collapse-btn",\s*"‹"\)/, "折叠按钮须由 JS 动态创建、文字为 ‹");
  for (const name of ["项目栏", "会话栏"]) {
    assert.match(appJs, new RegExp(`title = \`收起\\$\{name\}\``, ""), `按钮 title 模板应拼接「收起${name}」`);
  }
  assert.match(appJs, /COLLAPSE_PANELS = \[\s*\{ id: "tree", name: "项目栏" \},\s*\{ id: "sessions", name: "会话栏" \},?\s*\]/,
    "两栏 id 与中文名须齐全");
  // 两个 panel-head 都要有 .panel-head-actions 容器供按钮挂载
  const heads = indexHtml.match(/<div class="panel-head">[\s\S]*?<\/div>\s*<\/div>/g) || [];
  assert.ok(indexHtml.includes('id="panel-tree"') && indexHtml.includes('id="panel-sessions"'));
  const treeBlock = indexHtml.slice(indexHtml.indexOf('id="panel-tree"'), indexHtml.indexOf('id="panel-sessions"'));
  const sessionsBlock = indexHtml.slice(indexHtml.indexOf('id="panel-sessions"'), indexHtml.indexOf('id="panel-view"'));
  assert.match(treeBlock, /panel-head-actions/, "项目栏 panel-head 须有 actions 容器");
  assert.match(sessionsBlock, /panel-head-actions/, "会话栏 panel-head 须有 actions 容器");
  assert.ok(heads.length >= 2);
});

test("AC-2：竖窄条可点击展开还原，折叠按钮在收起状态仍为 ‹", () => {
  assert.match(appJs, /panel-collapse-strip/, "应存在竖窄条元素");
  assert.match(appJs, /strip\.addEventListener\("click", \(\) => setPanelCollapsed\(id, false\)\)/,
    "点竖窄条须以 false 展开还原");
  // 按钮文字只在创建时写死为 ‹，没有改成 › 的分支
  assert.doesNotMatch(appJs, /panel-collapse-btn[^;]*"›"/, "折叠按钮不应被改写为 ›");
});

test("AC-5：收起状态写入带版本号 key 的 localStorage，且读写有容错", () => {
  assert.match(appJs, /COLLAPSED_PANELS_STORAGE_KEY = "pi-box\.collapsed-panels\.v1"/, "key 须带 .v1 版本号");
  assert.match(appJs, /localStorage\.getItem\(COLLAPSED_PANELS_STORAGE_KEY/, "须从 localStorage 读取");
  assert.match(appJs, /localStorage\.setItem\(COLLAPSED_PANELS_STORAGE_KEY/, "须写入 localStorage");
  const block = appJs.slice(appJs.indexOf("function loadCollapsedPanels"), appJs.indexOf("function isCollapseMobile"));
  assert.match(block, /try \{[\s\S]*\} catch/, "读取须有 try/catch 容错");
});

test("AC-6：≤760px 移动端不渲染折叠按钮/竖窄条，且断点变化时重渲染", () => {
  assert.match(appJs, /COLLAPSE_MOBILE_MEDIA = "\(max-width: 760px\)"/, "移动端断点须与 CSS 760px 一致");
  const block = appJs.slice(appJs.indexOf("function renderCollapseControls"), appJs.indexOf("function initPanelCollapse"));
  assert.match(block, /if \(mobile\) \{\s*button\?\.remove\(\);\s*strip\?\.remove\(\);\s*continue;/,
    "移动端分支须移除按钮与竖窄条（不渲染）");
  assert.match(appJs, /mq\.addEventListener\("change", onChange\)/, "须监听断点变化重渲染");
  assert.match(appJs, /document\.body\.classList\.toggle\(`\$\{id\}-collapsed`, !mobile && collapsedPanels\[id\]\)/,
    "移动端须强制清除收起 class");
});

test("AC-3/AC-4：收起只覆盖第 1/2 槽变量，规则位于 mode-files/mode-reports 之后（三模式生效），第 3 槽自动吃宽", () => {
  assert.match(styleCss, /:root \{\s*--col-collapse-width:\s*44px;\s*\}/, "收起宽度须以变量定义");
  assert.match(styleCss, /body\.tree-collapsed main \{\s*--col-tree:\s*var\(--col-collapse-width\);\s*\}/);
  assert.match(styleCss, /body\.sessions-collapsed main \{\s*--col-sessions:\s*var\(--col-collapse-width\);\s*\}/);
  const filesIdx = styleCss.indexOf("body.mode-files main");
  const reportsIdx = styleCss.indexOf("body.mode-reports main");
  const treeIdx = styleCss.indexOf("body.tree-collapsed main");
  const sessionsIdx = styleCss.indexOf("body.sessions-collapsed main");
  assert.ok(filesIdx > 0 && reportsIdx > 0 && treeIdx > 0 && sessionsIdx > 0, "四个规则块都应存在");
  // 同优先级下靠源序取胜：收起规则必须在两个模式块之后，否则模式内栏宽会把收起顶掉
  assert.ok(treeIdx > filesIdx && treeIdx > reportsIdx, "收起规则须位于 mode-files/mode-reports 块之后");
  assert.ok(sessionsIdx > filesIdx && sessionsIdx > reportsIdx);
  // 收起不得触碰第 3/4 槽变量（对话栏吃宽由 1fr 自然发生，任务图栏宽不变）
  const collapseSection = styleCss.slice(styleCss.indexOf("--col-collapse-width: 44px"));
  assert.doesNotMatch(collapseSection, /--col-view:/, "收起规则不得覆盖 --col-view");
  assert.doesNotMatch(collapseSection, /--col-tasks:/, "收起规则不得覆盖 --col-tasks");
});

test("STANDARDS：收起交互不新增硬编码列宽（grid-template-columns 仍只走变量）", () => {
  const collapseSection = styleCss.slice(styleCss.indexOf("--col-collapse-width: 44px"));
  assert.doesNotMatch(collapseSection, /grid-template-columns:/, "收起段不得直接声明列模板");
});