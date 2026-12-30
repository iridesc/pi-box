// 票 #430：会话视图残留「选择一个会话」等文本节点。
// renderView() 清理循环原来只遍历 view.children（仅 Element），漏掉
// 4 处 view.textContent = ... 写入的直接文本子节点，导致从 actor / project /
// 未选中 / 已删除会话状态切到正常会话后残留文本。
//
// 票 #782（AC-3）：第三栏项目设置面板删除后，renderProjectForm 不复存在，
// project 态与 actor 态共用同一空态分支（不再是独立文本入口）。
//
// 覆盖（逐条对应 issue 的 AC）：
// - AC-1：各 view.textContent 入口各一条回归测试：从该状态切到正常会话后，
//         #view 直接子节点里不再出现残留文本节点。
// - AC-2：反复「actor → conversation」切换后，子节点结构与正常状态一致
//         （view-head → view-body → composer），无多余节点。
// - AC-3：增量渲染语义不变：同一会话刷新时 preserve 的 .view-body 不被摘下重挂、
//         composerCache 的输入框 form 不被重建。
//
// 做法沿用既有前端测试：从 web/app.js（经 loadFrontendSource 拼接源码）逐字
// 切出真实 renderView / renderConversation，在 vm 里用
// 支持 childNodes 文本节点的极简假 DOM 执行，不引入 DOM 依赖、不起网络/服务。
import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { loadFrontendSource, sliceFunction } from "./frontend-source.mjs";
import { setLocale, t } from "../web/js/i18n.js";

// 票 #732：renderConversation 的「终止」按钮改走 t("view.stop")；
// 本文件的断言口径仍是中文，统一切到 zh locale（node --test 每文件独立进程，不串其它测试）。
setLocale("zh");

const source = await loadFrontendSource();

/** 极简假 DOM：childNodes 区分 element / text 节点，textContent setter 落文本节点。 */
function makeFakeDom() {
  const makeText = (text) => ({
    kind: "text",
    textContent: String(text),
    parentElement: null,
    // 挂载次数：用于断言「preserve 的 body 没被摘下重挂」。
    attachCount: 0,
    remove() {
      if (!this.parentElement) return;
      this.parentElement.removeChild(this);
    },
  });

  class FakeElement {
    constructor(tag) {
      this.kind = "element";
      this.tagName = String(tag).toUpperCase();
      this.className = "";
      this.dataset = {};
      this.title = "";
      this.type = "";
      this.disabled = false;
      this.childNodes = [];
      this.parentElement = null;
      this.attachCount = 0; // 被 append/insert 进父节点的次数
      this.scrollTop = 0;
      this.clientHeight = 100;
      this.scrollHeight = 0;
      this.onclick = null;
    }
    get textContent() {
      return this.childNodes.map((c) => c.textContent).join("");
    }
    // 与真实 DOM 一致：children 只含 Element 子节点（#430 正是漏了文本节点）。
    get children() {
      return this.childNodes.filter((c) => c.kind === "element");
    }
    set textContent(value) {
      // 与真实 DOM 一致：清掉全部子节点，非空则落一个文本节点。
      for (const c of this.childNodes) c.parentElement = null;
      this.childNodes = [];
      const text = String(value ?? "");
      if (text) this.appendChild(makeText(text));
    }
    appendChild(child) {
      if (child.parentElement) child.parentElement.removeChild(child);
      child.parentElement = this;
      if (child.kind === "element") child.attachCount += 1;
      this.childNodes.push(child);
      return child;
    }
    insertBefore(child, ref) {
      if (child.parentElement) child.parentElement.removeChild(child);
      const idx = ref ? this.childNodes.indexOf(ref) : -1;
      child.parentElement = this;
      if (child.kind === "element") child.attachCount += 1;
      if (idx >= 0) this.childNodes.splice(idx, 0, child);
      else this.childNodes.push(child);
      return child;
    }
    removeChild(node) {
      const i = this.childNodes.indexOf(node);
      if (i >= 0) { this.childNodes.splice(i, 1); node.parentElement = null; }
      return node;
    }
    remove() {
      if (this.parentElement) this.parentElement.removeChild(this);
    }
    querySelector(selector) {
      const cls = String(selector).replace(/^\./, "");
      const walk = (n) => {
        for (const c of n.childNodes) {
          if (c.kind === "element") {
            if (String(c.className).split(/\s+/).includes(cls)) return c;
            const found = walk(c);
            if (found) return found;
          }
        }
        return null;
      };
      return walk(this);
    }
    querySelectorAll(selector) {
      const cls = String(selector).replace(/^\./, "");
      const out = [];
      const walk = (n) => {
        for (const c of n.childNodes) {
          if (c.kind === "element") {
            if (String(c.className).split(/\s+/).includes(cls)) out.push(c);
            walk(c);
          }
        }
      };
      walk(this);
      return out;
    }
  }

  const view = new FakeElement("div");
  const createElement = (tag) => new FakeElement(tag);
  const document = {
    getElementById: (id) => (id === "view" ? view : null),
    createElement,
  };
  return { view, document };
}

/** 切出三个真实函数 + 最小依赖，搭出可切换 selected 的运行时。 */
function buildRuntime() {
  const dom = makeFakeDom();
  const conversations = [
    { id: 1, project: "demo", actorType: "agent", actorName: "worker", title: "会话一" },
  ];

  const template = `
  (() => {
    const composerCache = new Map();
    const conversationDetailCache = new Map();
    const conversationRenderCache = new Map();
    const detailRefreshState = new Map();
    // 票 #782：project 态与 actor 态共用空态分支，不再需要 state.projects 兼容。
    const state = { projects: [] };
    let selected = null;
    let lastViewKey = "";
    let viewScrollState = { top: 0, atBottom: true };
    // renderConversation 的依赖垫片：只模拟「挂载」语义，渲染内容不参与断言。
    const conversations = ${JSON.stringify(conversations)};
    const findConversationById = (id) => conversations.find((c) => String(c.id) === String(id)) ?? null;
    const conversationDisplayTitle = (conv) => conv.title;
    const actorIcon = () => "";
    const sessionSourceLabel = () => "实时";
    const conversationBusy = () => false;
    const renderContextBar = () => el("div", "ctx-bar");
    const createPromptViewButton = () => el("button", "prompt-view");
    // 票 #725：记录弹窗入口被点击时的会话（只断言挂载语义，不弹真弹窗）。
    let openedInfoModalConv = null;
    const openConversationInfoModal = (conv) => { openedInfoModalConv = conv; };
    const loadConversationDetail = async () => {};
    const noteConversationDetailLoaded = () => {};
    const updateStreamingTokenRate = () => {};
    const stickProcessLists = () => {};
    const requestAnimationFrame = () => {};
    const syncSteerQueue = async () => {};
    // 与真实实现同语义：同一会话复用已挂载的 .view-body（增量渲染）。
    const renderConversationBody = (key) => {
      let body = conversationRenderCache.get(key);
      if (!body) {
        body = el("div", "view-body");
        body.dataset.convId = key;
        conversationRenderCache.set(key, body);
      }
      return { body, rebuilt: false };
    };
    // 与真实 getComposer 同语义：composerCache 命中即复用 form，不重建。
    const getComposer = (key) => {
      let composer = composerCache.get(key);
      if (!composer) { composer = { form: el("form", "composer") }; composerCache.set(key, composer); }
      return composer;
    };
    function el(tag, cls, text) {
      const node = document.createElement(tag);
      if (cls) node.className = cls;
      if (text !== undefined) node.textContent = text;
      return node;
    }
    ${sliceFunction(source, "renderConversation")}
    ${sliceFunction(source, "renderView")}
    // 预置会话 #1 的详情缓存，让正常渲染路径同步走完。
    conversationDetailCache.set("1", { messages: [] });
    return {
      renderView, composerCache,
      setSelected: (v) => { selected = v; },
      getView: () => document.getElementById("view"),
      getOpenedInfoModal: () => openedInfoModalConv,
    };
  })()
  `;
  const context = {
  t, document: dom.document, console, t };
  const api = vm.runInNewContext(template, context);
  return { api, view: dom.view };
}

/** 断言 #view 直接子节点全部是 Element、无文本节点。 */
function assertNoTextNodeResidue(view, label) {
  const textNodes = view.childNodes.filter((c) => c.kind === "text");
  assert.equal(textNodes.length, 0,
    `${label}：#view 残留文本节点 ${JSON.stringify(textNodes.map((t) => t.textContent))}`);
}

/** 断言 #view 直接子节点结构为 view-head → view-body → composer form。 */
function assertConvStructure(view) {
  const elements = view.childNodes;
  assertNoTextNodeResidue(view, "结构检查");
  assert.equal(elements.length, 3, `#view 直接子节点应为 3 个（head/body/form），实际 ${elements.length}`);
  assert.ok(String(elements[0].className).split(/\s+/).includes("view-head"), "第 1 个子节点应是 view-head");
  assert.ok(String(elements[1].className).split(/\s+/).includes("view-body"), "第 2 个子节点应是 view-body");
  assert.equal(String(elements[2].tagName).toLowerCase(), "form", "第 3 个子节点应是 composer form");
}

const CONV = { type: "conversation", project: "demo", id: 1 };

// ── AC-1：4 个 view.textContent 入口各一条 ─────────────────────────

test("AC-1a：未选中态「pi-box」文本 → 切到正常会话后无残留", () => {
  const { api, view } = buildRuntime();
  api.setSelected(null);
  api.renderView();
  assert.equal(view.textContent, "pi-box", "未选中态应显示 pi-box");
  assert.ok(view.childNodes.some((c) => c.kind === "text"), "前置：未选中态落文本节点");

  api.setSelected(CONV);
  api.renderView();
  assertNoTextNodeResidue(view, "pi-box → conversation");
  assertConvStructure(view);
});

test("AC-1b：actor 态「选择一个会话」文本 → 切到正常会话后无残留", () => {
  const { api, view } = buildRuntime();
  api.setSelected({ type: "actor", project: "demo", actorName: "worker" });
  api.renderView();
  assert.equal(view.textContent, "选择一个会话", "actor 态应显示 选择一个会话");

  api.setSelected(CONV);
  api.renderView();
  assertNoTextNodeResidue(view, "选择一个会话 → conversation");
  assertConvStructure(view);
});

test("AC-1c：project 态（票 #782 后与 actor 同空态）→ 切到正常会话后无残留", () => {
  const { api, view } = buildRuntime();
  // 票 #782（AC-3）：project 态不再渲染项目设置面板，走同一空态分支。
  api.setSelected({ type: "project", project: "ghost" });
  api.renderView();
  assert.equal(view.textContent, "选择一个会话", "project 态应显示空态文本");

  api.setSelected(CONV);
  api.renderView();
  assertNoTextNodeResidue(view, "（项目已不存在） → conversation");
  assertConvStructure(view);
});

test("AC-1d：已删除会话「（会话已不存在）」文本 → 切到正常会话后无残留", () => {
  const { api, view } = buildRuntime();
  api.setSelected({ type: "conversation", project: "demo", id: 99 });
  api.renderView();
  assert.equal(view.textContent, "（会话已不存在）", "会话缺失应显示占位文本");

  api.setSelected(CONV);
  api.renderView();
  assertNoTextNodeResidue(view, "（会话已不存在） → conversation");
  assertConvStructure(view);
});

// ── AC-2：反复 actor ↔ conversation 切换后结构一致 ─────────────────

test("AC-2：actor → conversation 反复切换后 #view 无多余节点", () => {
  const { api, view } = buildRuntime();
  const actor = { type: "actor", project: "demo", actorName: "worker" };
  for (let round = 1; round <= 3; round += 1) {
    api.setSelected(actor);
    api.renderView();
    assert.equal(view.textContent, "选择一个会话", `第 ${round} 轮 actor 态文本`);

    api.setSelected(CONV);
    api.renderView();
    assertNoTextNodeResidue(view, `第 ${round} 轮切换后`);
    assertConvStructure(view);
  }
});

// ── AC-3：增量渲染语义不变（preserve body / keep composer） ─────────

test("AC-3：同一会话刷新时 preserve 的 body 不摘下重挂、composer form 不重建", () => {
  const { api, view } = buildRuntime();
  api.setSelected(CONV);
  api.renderView();

  const body = view.querySelector(".view-body");
  const form = api.composerCache.get("1").form;
  assert.ok(body && form, "前置：首轮渲染挂载了 body 与 composer form");
  const bodyAttachAfterFirst = body.attachCount;
  const formAttachAfterFirst = form.attachCount;
  assert.equal(bodyAttachAfterFirst, 1, "body 首轮挂载 1 次");
  assert.equal(formAttachAfterFirst, 1, "form 首轮挂载 1 次");

  // 同一会话再刷新一次（SSE tick 语义）：清理循环必须保留 body/form。
  api.renderView();

  assert.equal(view.querySelector(".view-body"), body, "刷新后 .view-body 仍是原节点（未被替换）");
  assert.equal(body.attachCount, bodyAttachAfterFirst, "preserve 的 body 未被摘下重挂");
  assert.equal(form.attachCount, formAttachAfterFirst, "keep 的 composer form 未被摘下重挂");
  assert.equal(api.composerCache.get("1").form, form, "composerCache 里的 form 未被重建");
  assertNoTextNodeResidue(view, "同会话刷新后");
  assertConvStructure(view);
});
// ── 票 #710 AC-1：头部标题只有「图标 + 会话名称」，view-sub 整条移除；
//    票 #725（AC-3/AC-5）：✎ 重命名移入弹窗，头部不再有 view-rename。 ───

test("#710 AC-1/#725 AC-3：标题无「Agent · 」前缀、无「（#id）」后缀，view-sub 移除，✎ 不在头部，按钮文案「终止」", () => {
  const { api, view } = buildRuntime();
  api.setSelected(CONV);
  api.renderView();
  const head = view.querySelector(".view-head");
  const title = head.querySelector(".view-title");
  assert.ok(title, "view-head 应含 view-title");
  const text = title.textContent;
  assert.ok(text.includes("会话一"), `标题应含会话名称，实际：${JSON.stringify(text)}`);
  assert.ok(!text.includes("Agent ·"), "标题不应再有「Agent · 」前缀");
  assert.ok(!text.includes("（#"), "标题不应再拼（#id）");
  assert.equal(head.querySelector(".view-sub"), null, "view-sub 行应整条移除");
  assert.equal(title.querySelector(".view-rename"), null, "✎ 已移入会话信息弹窗，不在视图头（#725 AC-3）");
  assert.equal(view.querySelector(".view-stop").textContent, "终止", "终止按钮文案缩短（AC-5）");
});

test("#725 AC-2：点会话标题打开会话信息弹窗（携带当前会话）", () => {
  const { api, view } = buildRuntime();
  api.setSelected(CONV);
  api.renderView();
  const title = view.querySelector(".view-head").querySelector(".view-title");
  title.onclick();
  const conv = api.getOpenedInfoModal();
  assert.ok(conv, "点标题应触发 openConversationInfoModal");
  assert.equal(String(conv.id), "1", "应携带当前会话");
});
