// 票 #710 引入会话信息弹窗与上下文详情弹窗；票 #725（AC-1）把两者合并为
// 唯一的会话信息弹窗 openConversationInfoModal：信息块（名称/ID/项目/创建方式）
// + 上下文块（上限/当前/占比/图片/消息条数）+ 重命名入口（AC-3）。
// 票 #749：重命名改为弹窗名称行的就地行内编辑（Enter 提交 / Esc・blur 取消）。
//
// 沿用既有 seam（同 prompt-modal.test.mjs）：从拼接前端源码按函数名
// 切出真实实现，配最小 DOM 垫片与可注入的假剪贴板/缓存/重命名；弹窗防重入
// 注入 modal-guard.js 的真实 claim/release 实现。
import test from "node:test";
import assert from "node:assert/strict";
import { loadFrontendSource, sliceFunction } from "./frontend-source.mjs";
import { claimModal, releaseModal } from "../web/js/modal-guard.js";
import { setLocale, t } from "../web/js/i18n.js";

// 票 #732：sessionSourceLabel 的 subagent 文案改走 t()；
// 本文件断言口径仍是中文，统一切到 zh locale（每测试文件独立进程）。
setLocale("zh");

const source = await loadFrontendSource();

/** 切一个顶层 `const NAME = ...;` 声明。 */
function sliceConst(name) {
  const re = new RegExp(`^(?:export )?const ${name} = [^\\n]*?;`, "m");
  const match = re.exec(source);
  assert.ok(match, `前端源码里找不到常量 ${name}`);
  return match[0].replace(/^export /, "");
}

// ── 最小 DOM 垫片（只覆盖弹窗实现用到的部分） ────────────────────────────
function createFakeDom() {
  class FakeNode {
    constructor(kind, tag) {
      this.kind = kind; // "element" | "text"
      this.tagName = tag ?? null;
      this.childNodes = [];
      this.parentNode = null;
      this.className = "";
      this._text = "";
      this._listeners = new Map();
    }
    get textContent() {
      if (this.kind === "text") return this._text;
      return this.childNodes.map((c) => c.textContent).join("");
    }
    set textContent(value) {
      for (const c of this.childNodes) c.parentNode = null;
      this.childNodes = [];
      const text = String(value ?? "");
      if (text) this.appendChild(document.createTextNode(text));
    }
    appendChild(node) {
      if (node.parentNode) node.parentNode.removeChild(node);
      node.parentNode = this;
      this.childNodes.push(node);
      return node;
    }
    append(...nodes) { for (const n of nodes) this.appendChild(n); }
    removeChild(node) {
      const i = this.childNodes.indexOf(node);
      if (i >= 0) { this.childNodes.splice(i, 1); node.parentNode = null; }
      return node;
    }
    remove() { if (this.parentNode) this.parentNode.removeChild(this); }
    // 票 #749：行内编辑用 replaceWith 原位换入/换出输入框；
    // focus/select 供 focusInlineRenameInput 的自动聚焦全选（no-op 即可）。
    replaceWith(node) {
      if (!this.parentNode) return;
      const parent = this.parentNode;
      const i = parent.childNodes.indexOf(this);
      parent.childNodes[i] = node;
      this.parentNode = null;
      node.parentNode = parent;
    }
    focus() {}
    select() {}
    setAttribute() {}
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
    listenerCount(type) { return (this._listeners.get(type) ?? []).length; }
    /** 深度找带某 class 的第一个元素。 */
    findByClass(name) {
      const walk = (node) => {
        for (const c of node.childNodes) {
          if (c.kind === "element" && String(c.className).split(/\s+/).includes(name)) return c;
          const hit = walk(c);
          if (hit) return hit;
        }
        return null;
      };
      return walk(this);
    }
  }
  const document = {
    createElement(tag) { return new FakeNode("element", String(tag).toLowerCase()); },
    createTextNode(text) { const n = new FakeNode("text"); n._text = String(text ?? ""); return n; },
    body: new FakeNode("element", "body"),
    addEventListener(type, fn) {
      if (!this._bodyListeners) this._bodyListeners = new Map();
      if (!this._bodyListeners.has(type)) this._bodyListeners.set(type, []);
      this._bodyListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = this._bodyListeners?.get(type) ?? [];
      const i = list.indexOf(fn);
      if (i >= 0) list.splice(i, 1);
    },
    dispatchDoc(type, event) {
      for (const fn of [...(this._bodyListeners?.get(type) ?? [])]) fn(event);
    },
    docListenerCount(type) { return (this._bodyListeners?.get(type) ?? []).length; },
  };
  return { document };
}

// ── 合并后的会话信息弹窗（票 #725 AC-1/AC-2/AC-3） ───────────────────────

const SUMMARY = {
  conversationId: "1",
  messages: 165,
  tokens: { measured: 57000, estimated: 57000 },
  contextWindow: 1000000,
  images: { count: 3, bytes: 0, sending: { count: 0, bytes: 0 } },
  compactions: [],
  failure: null,
  compaction: null,
};

/** 搭弹窗运行时：缓存/拉取/重命名提交/快照查找全部可注入。
 *  - summaries：初始 contextSummaryCache 内容（key 为会话 id 字符串）；
 *  - loadImpl：loadContextSummary 注入实现（默认解析为 null=失败，不触发重绘）；
 *  - snapshot：模拟 refresh() 刷新后的快照（findConversationById 查这里）；
 *  - submitImpl：submitConversationRename 注入实现（票 #749 行内编辑提交路径）。 */
function makeRuntime({ summaries = new Map(), loadImpl, snapshot = new Map(), submitImpl } = {}) {
  const { document } = createFakeDom();
  const clipboardWrites = [];
  const navigator = { clipboard: { writeText: async (text) => { clipboardWrites.push(String(text)); } } };
  const cache = new Map(summaries);
  const loadCalls = [];
  const submitCalls = [];
  const defaultSubmit = async (conv, value) => { submitCalls.push([conv.id, value]); return { ok: true }; };
  const api = new Function(
    "document", "navigator", "claimModal", "releaseModal", "t",
    "getContextSummary", "loadContextSummary", "submitConversationRename", "findConversationById",
    `
    ${sliceFunction(source, "el")}
    ${sliceFunction(source, "sessionSourceLabel")}
    ${sliceConst("CONTEXT_LEGACY_WARN_RATIO")}
    ${sliceConst("CONTEXT_LEGACY_DANGER_RATIO")}
    ${sliceFunction(source, "formatTokens")}
    ${sliceFunction(source, "contextUsageState")}
    ${sliceFunction(source, "contextDetailRows")}
    ${sliceFunction(source, "makeInlineRenameInput")}
    ${sliceFunction(source, "focusInlineRenameInput")}
    ${sliceFunction(source, "openConversationInfoModal")}
    const conversationDisplayTitle = (conv) => conv.title ?? ("会话 #" + conv.id);
    return { openConversationInfoModal };
    `,
  )(
    document, navigator, claimModal, releaseModal, t,
    (id) => cache.get(String(id)),
    loadImpl ?? ((id) => { loadCalls.push(String(id)); return Promise.resolve(null); }),
    submitImpl ?? defaultSubmit,
    (id) => snapshot.get(String(id)) ?? null,
  );
  return { ...api, document, clipboardWrites, cache, loadCalls, submitCalls };
}

test("#725 AC-1：单弹窗同时含会话信息块与上下文块（缓存命中直接用）", async () => {
  const rt = makeRuntime({ summaries: new Map([["1205250", SUMMARY]]) });
  rt.openConversationInfoModal({ id: 1205250, project: "pi-box-dev", source: "manual", title: "会话一" });
  const overlay = rt.document.body.childNodes[0];
  assert.ok(overlay, "弹窗遮罩应挂到 body");
  assert.equal(rt.document.body.childNodes.length, 1, "只挂一个弹窗");
  const text = overlay.textContent;
  // 信息块（AC-1）：名称 / 会话 ID / 所属项目 / 创建方式。
  assert.ok(text.includes("会话信息 · #1205250"), "弹窗标题为 会话信息 · #<id>");
  assert.ok(text.includes("会话名称") && text.includes("会话一"), "应展示会话名称行");
  assert.ok(text.includes("会话 ID") && text.includes("#1205250"), "应展示会话 ID 行");
  assert.ok(text.includes("所属项目") && text.includes("pi-box-dev"), "应展示所属项目行");
  assert.ok(text.includes("创建方式") && text.includes("手动创建"), "创建方式应走 sessionSourceLabel 词表");
  // 上下文块（AC-1，口径同 contextUsageState：measured 优先）。
  assert.ok(text.includes("上下文最大大小") && text.includes("1M"), "应展示上下文最大大小");
  assert.ok(text.includes("当前大小") && text.includes("57k"), "应展示已用 token（measured 口径）");
  assert.ok(text.includes("上下文占比") && text.includes("5.7%"), "应展示上下文占比");
  assert.ok(text.includes("图片数量") && text.includes("3"), "应展示图片数量");
  assert.ok(text.includes("消息条数") && text.includes("165"), "应展示消息条数");
  // 票 #722 的 token 口径说明随合并保留在弹窗内。
  assert.ok(text.includes("token 取模型最近一次请求上报的实测值"), "应保留 #722 token 口径说明");
  // 缓存命中：不触发拉取。
  assert.deepEqual(rt.loadCalls, [], "缓存命中不应触发 loadContextSummary");

  // 点击会话 ID → 写剪贴板并给「已复制 ✓」反馈。
  const idBtn = overlay.findByClass("conv-info-id");
  assert.ok(idBtn, "会话 ID 值应可点击复制");
  await idBtn.onclick();
  assert.deepEqual(rt.clipboardWrites, ["1205250"]);
  assert.equal(overlay.findByClass("conv-info-copy-status").textContent, "已复制 ✓");

  overlay.findByClass("btn-primary").onclick();
  assert.equal(overlay.parentNode, null, "收尾：关闭弹窗");
});

test("#725 AC-2：未缓存时显示加载态并触发 loadContextSummary，到达后重绘", async () => {
  let resolveLoad;
  const rt = makeRuntime({
    loadImpl: (id) => new Promise((resolve) => {
      rt.loadCalls.push(String(id));
      resolveLoad = () => resolve(SUMMARY);
    }),
  });
  rt.openConversationInfoModal({ id: 1205250, project: "p", source: "manual", title: "会话一" });
  const overlay = rt.document.body.childNodes[0];
  assert.ok(overlay.textContent.includes("正在计算…"), "未缓存应先显示加载态");
  assert.deepEqual(rt.loadCalls, ["1205250"], "应触发一次 loadContextSummary");
  // 模拟到达（真实实现先写缓存再 resolve）：重绘出上下文块。
  rt.cache.set("1205250", SUMMARY);
  resolveLoad();
  await new Promise((r) => setTimeout(r, 0));
  const text = overlay.textContent;
  assert.ok(!text.includes("正在计算…"), "到达后加载态应消失");
  assert.ok(text.includes("上下文最大大小") && text.includes("5.7%"), "到达后应重绘出上下文块");
  overlay.findByClass("btn-primary").onclick();
});

test("#725 AC-2：拉取失败保持加载态，不循环重试", async () => {
  const rt = makeRuntime(); // loadImpl 默认 resolve(null)（失败）
  rt.openConversationInfoModal({ id: 1, project: "p", source: "manual", title: "会话一" });
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(rt.loadCalls, ["1"], "失败后不应再触发第二次拉取");
  assert.ok(rt.document.body.childNodes[0].textContent.includes("正在计算…"), "失败时保持加载文案");
  rt.document.body.childNodes[0].findByClass("btn-primary").onclick();
});

test("#749 AC-1/AC-2：弹窗重命名就地行内编辑，Enter 提交 trim 后的名字，成功后从快照重取并重绘", async () => {
  const conv = { id: 7, project: "p", source: "manual", title: "旧名字" };
  const snapshot = new Map(); // 初始无快照条目 → 首绘用传入的 conv
  const rt = makeRuntime({
    snapshot,
    // 模拟真实提交：成功后 refresh() 已把新名字写进快照。
    submitImpl: async (c, value) => {
      rt.submitCalls.push([c.id, value]);
      snapshot.set("7", { id: 7, project: "p", source: "manual", title: value });
      return { ok: true };
    },
  });
  rt.openConversationInfoModal(conv);
  const overlay = rt.document.body.childNodes[0];
  assert.ok(overlay.textContent.includes("旧名字"), "打开时展示原名字");
  const renameBtn = overlay.findByClass("conv-info-rename");
  assert.ok(renameBtn, "弹窗内应有重命名按钮");
  renameBtn.onclick();
  const input = overlay.findByClass("inline-rename-input");
  assert.ok(input, "点重命名后名称应就地变为输入框");
  assert.equal(input.value, "旧名字", "输入框预填当前名字");
  input.value = "  新名字  ";
  input.onkeydown({ key: "Enter", stopPropagation() {} });
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(rt.submitCalls, [[7, "新名字"]], "Enter 应提交 trim 后的名字");
  const text = overlay.textContent;
  assert.ok(text.includes("新名字"), "重命名后弹窗内容应反映新名字（按 refresh() 后的快照）");
  assert.ok(!text.includes("旧名字"), "旧名字不应残留");
  overlay.findByClass("btn-primary").onclick();
});

test("#749 AC-3/AC-4：弹窗行内编辑 Esc・blur 取消不发请求；空名就地提示；名称未变不发请求", async () => {
  // Esc 取消
  {
    const rt = makeRuntime();
    rt.openConversationInfoModal({ id: 1, project: "p", source: "manual", title: "原名" });
    const overlay = rt.document.body.childNodes[0];
    overlay.findByClass("conv-info-rename").onclick();
    const input = overlay.findByClass("inline-rename-input");
    input.value = "改成这个";
    input.onkeydown({ key: "Escape", stopPropagation() {} });
    assert.deepEqual(rt.submitCalls, [], "Esc 取消不应发请求");
    assert.equal(overlay.findByClass("inline-rename-input"), null, "Esc 后应恢复名字文本");
    assert.ok(overlay.textContent.includes("原名"), "应恢复原标题文本");
    assert.ok(overlay.parentNode, "弹窗不应被 Esc 连带关闭");
    overlay.findByClass("btn-primary").onclick();
  }
  // blur 取消
  {
    const rt = makeRuntime();
    rt.openConversationInfoModal({ id: 2, project: "p", source: "manual", title: "原名" });
    const overlay = rt.document.body.childNodes[0];
    overlay.findByClass("conv-info-rename").onclick();
    const input = overlay.findByClass("inline-rename-input");
    input.onblur();
    assert.deepEqual(rt.submitCalls, [], "blur 取消不应发请求");
    assert.equal(overlay.findByClass("inline-rename-input"), null, "blur 后应恢复名字文本");
    overlay.findByClass("btn-primary").onclick();
  }
  // 空名：就地提示、不发请求、输入框保持可编辑
  {
    const rt = makeRuntime();
    rt.openConversationInfoModal({ id: 3, project: "p", source: "manual", title: "原名" });
    const overlay = rt.document.body.childNodes[0];
    overlay.findByClass("conv-info-rename").onclick();
    const input = overlay.findByClass("inline-rename-input");
    input.value = "   ";
    input.onkeydown({ key: "Enter", stopPropagation() {} });
    assert.deepEqual(rt.submitCalls, [], "空名不应发请求");
    assert.ok(overlay.textContent.includes("名称不能为空"), "空名应就地提示");
    assert.ok(overlay.findByClass("inline-rename-input"), "输入框应保持可编辑");
    overlay.findByClass("btn-primary").onclick();
  }
  // 名称未变：不发请求
  {
    const rt = makeRuntime();
    rt.openConversationInfoModal({ id: 4, project: "p", source: "manual", title: "原名" });
    const overlay = rt.document.body.childNodes[0];
    overlay.findByClass("conv-info-rename").onclick();
    const input = overlay.findByClass("inline-rename-input");
    input.onkeydown({ key: "Enter", stopPropagation() {} });
    assert.deepEqual(rt.submitCalls, [], "名称未变不应发请求");
    assert.equal(overlay.findByClass("inline-rename-input"), null, "未变提交应退出编辑");
    overlay.findByClass("btn-primary").onclick();
  }
});

test("#725 AC-7（沿 #710）：创建方式复用 sessionSourceLabel —— subagent 文案原样", () => {
  const rt = makeRuntime();
  rt.openConversationInfoModal({
    id: 3, project: "p", source: "subagent", parentConversationId: 9, parentAgentPath: "/agents/x", title: "s",
  });
  const overlay = rt.document.body.childNodes[0];
  assert.ok(overlay.textContent.includes("由上级 /agents/x（会话 #9）派发"), "subagent 文案原样保留");
  overlay.findByClass("btn-primary").onclick();
});

test("#725 AC-4：关闭方式对齐 —— 关闭按钮 / 点遮罩 / Esc，且摘掉监听", () => {
  {
    // 关闭按钮
    const rt = makeRuntime();
    rt.openConversationInfoModal({ id: 101, project: "p", source: "manual", title: "t" });
    const overlay = rt.document.body.childNodes[0];
    assert.equal(rt.document.docListenerCount("keydown"), 1, "打开后应挂 Esc 监听");
    overlay.findByClass("btn-primary").onclick();
    assert.equal(overlay.parentNode, null, "关闭按钮应移除弹窗");
    assert.equal(rt.document.docListenerCount("keydown"), 0, "关闭后应摘掉 Esc 监听");
  }
  {
    // 点遮罩
    const rt = makeRuntime();
    rt.openConversationInfoModal({ id: 102, project: "p", source: "manual", title: "t" });
    const overlay = rt.document.body.childNodes[0];
    overlay.onclick({ target: overlay });
    assert.equal(overlay.parentNode, null, "点遮罩应关闭弹窗");
  }
  {
    // Esc
    const rt = makeRuntime();
    rt.openConversationInfoModal({ id: 103, project: "p", source: "manual", title: "t" });
    const overlay = rt.document.body.childNodes[0];
    rt.document.dispatchDoc("keydown", { key: "Escape" });
    assert.equal(overlay.parentNode, null, "Esc 应关闭弹窗");
  }
  // claim/release 幂等：关闭后可再次 claim 同一 key（原两个弹窗 key 已合为一个）。
  assert.ok(claimModal("conv-info:103"), "关闭后同 key 可重新 claim");
  releaseModal("conv-info:103");
});

test("#725 AC-4：claimModal 防重入 —— 打开期间重复点击只挂一个遮罩，关闭后可再开", () => {
  const rt = makeRuntime();
  const conv = { id: 104, project: "p", source: "manual", title: "t" };
  rt.openConversationInfoModal(conv);
  rt.openConversationInfoModal(conv);
  assert.equal(rt.document.body.childNodes.length, 1, "重复打开应被 claimModal 忽略");
  rt.document.body.childNodes[0].findByClass("btn-primary").onclick();
  rt.openConversationInfoModal(conv);
  assert.equal(rt.document.body.childNodes.length, 1, "关闭后可再次打开");
  rt.document.body.childNodes[0].findByClass("btn-primary").onclick();
});

test("#725 AC-1：合并后不再有第二个上下文详情弹窗", () => {
  assert.ok(
    source.includes("function openConversationInfoModal("),
    "唯一弹窗 openConversationInfoModal 应存在",
  );
  assert.ok(!source.includes("openContextDetailModal"), "openContextDetailModal 应已删除");
  assert.ok(!source.includes("上下文详情"), "不应再有「上下文详情」弹窗文案");
});