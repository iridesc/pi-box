// 票 #433：「? 字符图标 + 点击气泡」帮助提示组件与设置页说明文本替换（#568 换图标 + 推广到 app.js）。
//
// 组件行为（AC-1/AC-2/AC-3）：从 web/js/help-tip.js 源文件取真实实现
// （去掉 export 后在 new Function 里求值，每个用例拿到全新的模块态），
// 配最小 DOM 垫片。替换结果（AC-4/AC-6）：对 settings.js / style.css 源码断言。
// #568 新增（AC-6/AC-7）：新图标字符/样式断言 + app.js 说明文本推广断言。
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { setLocale, t } from "../web/js/i18n.js";

// 票 #733：界面文案已迁移到 i18n 字典；本文件断言口径仍是中文，
// 统一切到 zh locale，并把 t 注入全局（new Function 切片代码在全局作用域求值）。
setLocale("zh");
globalThis.t = t;

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const WEB_DIR = join(dirname(TEST_DIR), "web");

// ── 最小 DOM 垫片（只覆盖 help-tip.js 用到的部分） ──────────────────────────
class FakeNode {
  constructor(tag) {
    this.tagName = tag;
    this.childNodes = [];
    this.parentNode = null;
    this.className = "";
    this.id = "";
    this.type = "";
    this.hidden = false;
    this._text = "";
    this._attrs = {};
    this._listeners = new Map();
  }
  get textContent() { return this._text + this.childNodes.map((c) => c.textContent).join(""); }
  set textContent(value) {
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = [];
    this._text = String(value ?? "");
  }
  append(...nodes) {
    for (const n of nodes) {
      if (n.parentNode) n.parentNode.removeChild(n);
      n.parentNode = this;
      this.childNodes.push(n);
    }
  }
  appendChild(node) { this.append(node); return node; }
  removeChild(node) {
    const i = this.childNodes.indexOf(node);
    if (i >= 0) { this.childNodes.splice(i, 1); node.parentNode = null; }
    return node;
  }
  contains(node) {
    if (node === this) return true;
    return this.childNodes.some((c) => c.contains(node));
  }
  setAttribute(name, value) { this._attrs[name] = String(value); }
  getAttribute(name) { return this._attrs[name] ?? null; }
  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    this._listeners.get(type).push(fn);
  }
  removeEventListener(type, fn) {
    const list = this._listeners.get(type) ?? [];
    const i = list.indexOf(fn);
    if (i >= 0) list.splice(i, 1);
  }
  dispatch(type, event = { type }) {
    for (const fn of [...(this._listeners.get(type) ?? [])]) fn(event);
  }
  click() { this.dispatch("click", { type: "click", target: this }); }
}

function createFakeDom() {
  const document = {
    createElement(tag) { return new FakeNode(String(tag).toLowerCase()); },
    _listeners: new Map(),
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = this._listeners.get(type) ?? [];
      const i = list.indexOf(fn);
      if (i >= 0) list.splice(i, 1);
    },
    dispatchDoc(type, event = { type }) {
      for (const fn of [...(this._listeners.get(type) ?? [])]) fn(event);
    },
    docListenerCount(type) { return (this._listeners.get(type) ?? []).length; },
  };
  return { document };
}

/** 每个 runtime 一份全新模块态（active/序号互不串用）。 */
async function makeRuntime() {
  const source = await readFile(join(WEB_DIR, "js", "help-tip.js"), "utf8");
  const { document } = createFakeDom();
  const helpTip = new Function("document", `${source.replaceAll("export ", "")}\nreturn helpTip;`)(document);
  return { document, helpTip };
}

const parts = (wrap) => {
  const btn = wrap.childNodes[0];
  const pop = wrap.childNodes[1];
  return { btn, pop };
};

test("AC-1：helpTip 渲染 ? 字符按钮 + 隐藏气泡，带 aria-expanded / aria-controls", async () => {
  const { helpTip } = await makeRuntime();
  const wrap = helpTip("说明文本");
  assert.equal(wrap.tagName, "span");
  assert.ok(wrap.className.includes("help-tip"));
  const { btn, pop } = parts(wrap);
  assert.equal(btn.tagName, "button");
  assert.equal(btn.type, "button");
  // #568：图标不再是 ❓ emoji，改成 ASCII「?」（跨平台渲染尺寸一致）。
  assert.equal(btn.textContent, "?");
  assert.equal(btn.getAttribute("aria-expanded"), "false");
  assert.equal(btn.getAttribute("aria-controls"), pop.id);
  assert.ok(pop.id, "气泡必须有 id 供 aria-controls 引用");
  assert.equal(pop.hidden, true);
  assert.equal(pop.textContent, "说明文本");
});

test("AC-2：点击 ? 图标打开气泡；再点收起", async () => {
  const { helpTip } = await makeRuntime();
  const wrap = helpTip("说明");
  const { btn, pop } = parts(wrap);
  btn.click();
  assert.equal(pop.hidden, false);
  assert.equal(btn.getAttribute("aria-expanded"), "true");
  btn.click();
  assert.equal(pop.hidden, true);
  assert.equal(btn.getAttribute("aria-expanded"), "false");
});

test("AC-2：按 ESC 关闭气泡", async () => {
  const { document, helpTip } = await makeRuntime();
  const wrap = helpTip("说明");
  const { btn, pop } = parts(wrap);
  btn.click();
  document.dispatchDoc("keydown", { type: "keydown", key: "Escape" });
  assert.equal(pop.hidden, true);
  assert.equal(document.docListenerCount("keydown"), 0, "关闭后应摘掉文档级监听");
});

test("AC-2：点击气泡外部关闭；点击气泡内部不关闭", async () => {
  const { document, helpTip } = await makeRuntime();
  const wrap = helpTip("说明");
  const { btn, pop } = parts(wrap);
  btn.click();
  document.dispatchDoc("click", { type: "click", target: pop }); // 气泡内部
  assert.equal(pop.hidden, false);
  const outside = new FakeNode("div");
  document.dispatchDoc("click", { type: "click", target: outside }); // 外部
  assert.equal(pop.hidden, true);
  assert.equal(document.docListenerCount("click"), 0);
});

test("AC-2：同一时刻只开一个气泡（开新关旧）；hover 不弹出", async () => {
  const { document, helpTip } = await makeRuntime();
  const wrap1 = helpTip("说明一");
  const wrap2 = helpTip("说明二");
  const { btn: btn1, pop: pop1 } = parts(wrap1);
  const { btn: btn2, pop: pop2 } = parts(wrap2);
  btn1.click();
  btn2.dispatch("mouseenter"); // hover 不弹出（无悬停监听）
  btn2.dispatch("mouseover");
  assert.equal(pop2.hidden, true);
  assert.equal(pop1.hidden, false);
  btn2.click();
  assert.equal(pop1.hidden, true, "开新气泡应关闭旧气泡");
  assert.equal(pop2.hidden, false);
  assert.equal(btn1.getAttribute("aria-expanded"), "false");
  assert.equal(document.docListenerCount("click"), 1, "文档级 click 监听只保留一份");
});

test("AC-3：说明文本以纯文本展示（反引号/换行原样保留）", async () => {
  const { helpTip } = await makeRuntime();
  const raw = "第一行 `code`\n第二行 **不是 markdown**";
  const wrap = helpTip(raw);
  const { pop } = parts(wrap);
  assert.equal(pop.textContent, raw);
});

// ── AC-4/AC-6：设置页替换结果（源码断言，取真实 settings.js） ──────────────
const settingsSrc = await readFile(join(WEB_DIR, "js", "settings.js"), "utf8");
const styleSrc = await readFile(join(WEB_DIR, "style.css"), "utf8");

test("AC-4：说明文本改挂 helpTip（覆盖 3 个已知设置项），原文本不再平铺", async () => {
  // ① 自动压缩「保留比例」说明：挂到字段标签，不再是平铺 .muted 段落。
  assert.match(settingsSrc, /field\(t\("settings\.compactionKeepRatio"\), initial\.keepRatio, t\("settings\.default30"\),\s*t\("settings\.keepRatioTheShareOfThe"\)/);
  assert.doesNotMatch(settingsSrc, /el\("div", "muted", "保留比例/);
  // ② 模型作用域说明（助理 + Agent 两处；票 #668 改为「具体模型 / 模型组」二选一）：
  assert.equal(settingsSrc.split('helpTip(t("settings.eitherWayWorksAnExactProvider")').length - 1, 2);
  assert.doesNotMatch(settingsSrc, /el\("div", "muted", "只支持 provider\/modelId/);
  // ③ 孤儿会话清理说明：挂到 section 标题，不再是平铺 .muted。
  assert.match(settingsSrc, /helpTip\(t\("settings\.orphanedConversationsConversationsWhoseMetad"/);
  assert.doesNotMatch(settingsSrc, /el\("div", "muted", `?"?孤儿会话：/);
});

test("AC-6：状态型 / 错误文案保持平铺，不改 helpTip", async () => {
  // 上级遗传提示词加载失败是错误状态文案。
  assert.match(settingsSrc, /el\("div", "muted agent-editor-section-desc", t\("settings\.failedToLoadUpstreamHeredityPrompts"/);
  // 上级定义失效告警是状态型文案。
  assert.match(settingsSrc, /el\("div", "muted agent-parent-hint", t\("settings\.theParentDefinitionIsMissingThe"\)/);
  // 空态占位不改。
  assert.match(settingsSrc, /el\("div", "muted", t\("settings\.nothingToChoose"\)\)/);
  assert.match(settingsSrc, /el\("div", "muted", t\("settings\.theToolCatalogIsEmpty"\)\)/);
  assert.match(settingsSrc, /el\("div", "muted", t\("settings\.noMcpServerConfiguredYet"\)\)/);
});

test("AC-3/AC-5：气泡样式全站统一；死样式清理", async () => {
  assert.match(styleSrc, /\.help-tip-btn \{/);
  assert.match(styleSrc, /\.help-tip-pop \{/);
  assert.match(styleSrc, /white-space: pre-line/);
  // agent-icon-hint 的唯一使用处已改 helpTip，样式规则应一并删除。
  assert.doesNotMatch(styleSrc, /\.agent-icon-hint/);
  assert.doesNotMatch(settingsSrc, /agent-icon-hint/);
});

// ── 票 #568：图标改小改低调（非 emoji）+ 推广到 app.js 说明文本 ─────────────
const appSrc = await readFile(join(WEB_DIR, "app.js"), "utf8");
const helpTipSrc = await readFile(join(WEB_DIR, "js", "help-tip.js"), "utf8");
const schedulesSrc = await readFile(join(WEB_DIR, "js", "schedules.js"), "utf8");
const projectFormSrc = await readFile(join(WEB_DIR, "js", "project-form.js"), "utf8");
const contextUsageSrc = await readFile(join(WEB_DIR, "js", "context-usage.js"), "utf8");
const viewsSrc = await readFile(join(WEB_DIR, "js", "views.js"), "utf8");

test("#568 AC-1：图标不再是 ❓ emoji，样式小号低对比度、hover 才变亮", async () => {
  // 源码里不再出现 ❓（注释也不留，避免回潮）。
  assert.doesNotMatch(helpTipSrc, /❓/);
  // 小号（10px，比原 11px 更小）+ 低对比度前景色 + hover 变亮到 .muted 同色。
  assert.match(styleSrc, /\.help-tip-btn \{[^}]*font-size: 10px/);
  assert.match(styleSrc, /\.help-tip-btn \{[^}]*color: #484f58/);
  assert.match(styleSrc, /\.help-tip-btn:hover \{ color: #8b949e; \}/);
});

test("#568 AC-3/AC-5：app.js 说明性长句改挂 helpTip，原文本不再平铺", () => {
  // ① 嵌套 Agent 提示：票 #708 改口径（可手动建会话），票 #709 又移除身份条——
  // 提示节点整体随 renderSessions 删除，app.js 里两代口径都不再出现。
  assert.doesNotMatch(appSrc, /helpTip\("派发时只能由直属上级派发；也可在这里手动新建独立会话"\)/);
  assert.doesNotMatch(appSrc, /helpTip\("只能由上级派发，不能直接建会话"\)/);
  assert.doesNotMatch(appSrc, /嵌套 Agent 不能直接新建会话/);
  // ② 保存后重命名工作区说明：收进项目名称标签，不再是平铺 .muted 段落。
  assert.match(appSrc, /nameRow\.firstChild\.appendChild\(helpTip\(t\("app\.savingAlsoRenamesTheWorkspaceDirectory"\)\)/);
  assert.doesNotMatch(appSrc, /el\("div", "muted", `?保存后会同时重命名工作区目录/);
  // ③ 报告开关说明：收进开关标签，reportsHint 只承载状态文案。
  assert.match(appSrc, /reportsRow\.firstChild\.appendChild\(helpTip\(t\("app\.whenOffHidesTheReportsEntry"\)\)/);
  assert.doesNotMatch(appSrc, /el\("span", "muted", "关闭时隐藏左栏/);
  // ④ 定时任务两处说明（schedules.js）。
  assert.match(schedulesSrc, /commandLabel\.appendChild\(helpTip\(t\("sched\.outputGoesToTheProjectS"\)\)/);
  assert.doesNotMatch(schedulesSrc, /el\("div", "muted", `?"?输出写入项目/);
  assert.match(schedulesSrc, /roleLabel\.appendChild\(helpTip\(t\("sched\.theModelMayDispatchEnabledDirect"\)/);
  assert.doesNotMatch(schedulesSrc, /el\("div", "muted", "模型可以派发当前项目/);
  // ⑤ 任务分类说明（project-form.js）：收进标题，intro 平铺段与死样式一并删除。
  assert.match(projectFormSrc, /headerTitle\.appendChild\(helpTip\(t\("projform\.tasksComeInThreeKindsRun"\)/);
  assert.doesNotMatch(projectFormSrc, /muted schedule-intro/);
  assert.doesNotMatch(styleSrc, /schedule-intro/);
  // ⑥ 超长 token 说明：先入帮助提示（#568），票 #722 移入弹窗内 muted 说明行，
  //    票 #725 弹窗合并为会话信息弹窗（views.js），说明行随之住在 openConversationInfoModal 里。
  const infoModalFn = viewsSrc.slice(viewsSrc.indexOf("function openConversationInfoModal"));
  assert.match(
    infoModalFn,
    /el\(\s*"p",\s*"muted context-detail-note",\s*t\("views\.tokensUseTheMeasuredValueReported"\)/,
  );
  assert.doesNotMatch(contextUsageSrc, /token 取模型/);
  assert.doesNotMatch(contextUsageSrc, /text\.title = "token 取模型/);
});

test("#568 AC-4：状态文案 / 空态 / 短 title 例外保留，不改帮助提示", () => {
  // 状态型文案仍平铺：reportsHint 只写保存状态。
  assert.match(appSrc, /reportsHint\.textContent = t\("common\.saving"\)/);
  assert.match(appSrc, /reportsHint\.textContent = t\("app\.savedTheReportsEntryInThe"\)/);
  // 空态占位不改（票 #782：第三栏删除后，「项目已不存在」空态住在
  // project-form.js 的 openProjectSettings 弹窗 section 里，仍为平铺 muted 文本）。
  assert.match(projectFormSrc, /el\("div", "muted", t\("common\.projectNoLongerExists"\)\)/);
  // 计算中状态不改。
  assert.match(contextUsageSrc, /t\("context\.contextCalculating"\)/);
  // ≤ 20 字的按钮/动作说明保留原生 title。
  assert.match(appSrc, /attachBtn\.title = t\("app\.addAnImageOrFileYou"\)/);
  assert.match(appSrc, /createButton\.title = !actor/);
});