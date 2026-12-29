// 票 #710（AC-2/AC-4/AC-7）：会话信息弹窗 与 上下文详情弹窗。
//
// 沿用既有 seam（同 prompt-modal.test.mjs）：从拼接前端源码按函数名
// 切出真实实现，配最小 DOM 垫片与可注入的假剪贴板；弹窗防重入注入
// modal-guard.js 的真实 claim/release 实现。
import test from "node:test";
import assert from "node:assert/strict";
import { loadFrontendSource, sliceFunction } from "./frontend-source.mjs";
import { claimModal, releaseModal } from "../web/js/modal-guard.js";

const source = await loadFrontendSource();

/** 切一个顶层 `const NAME = ...;` 声明。 */
function sliceConst(name) {
  const re = new RegExp(`^(?:export )?const ${name} = [^\\n]*?;`, "m");
  const match = re.exec(source);
  assert.ok(match, `前端源码里找不到常量 ${name}`);
  return match[0].replace(/^export /, "");
}

// ── 最小 DOM 垫片（只覆盖两个弹窗实现用到的部分） ──────────────────────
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

// ── 会话信息弹窗（AC-2/AC-7） ─────────────────────────────────────────────

function makeConvInfoRuntime() {
  const { document } = createFakeDom();
  const clipboardWrites = [];
  const navigator = { clipboard: { writeText: async (text) => { clipboardWrites.push(String(text)); } } };
  const api = new Function("document", "navigator", "claimModal", "releaseModal", `
    ${sliceFunction(source, "el")}
    ${sliceFunction(source, "sessionSourceLabel")}
    ${sliceFunction(source, "openConversationInfoModal")}
    return { openConversationInfoModal };
  `)(document, navigator, claimModal, releaseModal);
  return { ...api, document, clipboardWrites };
}

test("#710 AC-2：会话信息弹窗展示会话 ID（可复制）/ 所属项目 / 创建方式", async () => {
  const rt = makeConvInfoRuntime();
  rt.openConversationInfoModal({ id: 1205250, project: "pi-box-dev", source: "manual" });
  const overlay = rt.document.body.childNodes[0];
  assert.ok(overlay, "弹窗遮罩应挂到 body");
  const text = overlay.textContent;
  assert.ok(text.includes("会话 ID"), "应展示会话 ID 行");
  assert.ok(text.includes("#1205250"), "应展示会话 ID 值");
  assert.ok(text.includes("所属项目") && text.includes("pi-box-dev"), "应展示所属项目行");
  assert.ok(text.includes("创建方式") && text.includes("手动创建"), "创建方式应走 sessionSourceLabel 词表");

  // 点击会话 ID → 写剪贴板并给「已复制 ✓」反馈。
  const idBtn = overlay.findByClass("conv-info-id");
  assert.ok(idBtn, "会话 ID 值应可点击复制");
  await idBtn.onclick();
  assert.deepEqual(rt.clipboardWrites, ["1205250"]);
  assert.equal(overlay.findByClass("conv-info-copy-status").textContent, "已复制 ✓");

  overlay.findByClass("btn-primary").onclick();
  assert.equal(overlay.parentNode, null, "收尾：关闭弹窗");
});

test("#710 AC-7：创建方式复用 sessionSourceLabel —— subagent 为「由上级 <路径>（会话 #N）派发」", () => {
  const rt = makeConvInfoRuntime();
  rt.openConversationInfoModal({
    id: 3, project: "p", source: "subagent", parentConversationId: 9, parentAgentPath: "/agents/x",
  });
  const overlay = rt.document.body.childNodes[0];
  assert.ok(overlay.textContent.includes("由上级 /agents/x（会话 #9）派发"), "subagent 文案原样保留");
  overlay.findByClass("btn-primary").onclick();
});

test("#710 AC-2：弹窗关闭方式对齐 prompt-modal —— 关闭按钮 / 点遮罩 / Esc，且摘掉监听", () => {
  {
    // 关闭按钮
    const rt = makeConvInfoRuntime();
    rt.openConversationInfoModal({ id: 101, project: "p", source: "manual" });
    const overlay = rt.document.body.childNodes[0];
    overlay.findByClass("btn-primary").onclick();
    assert.equal(overlay.parentNode, null, "关闭按钮应移除弹窗");
    assert.equal(rt.document.docListenerCount("keydown"), 0, "关闭后应摘掉 Esc 监听");
  }
  {
    // 点遮罩
    const rt = makeConvInfoRuntime();
    rt.openConversationInfoModal({ id: 102, project: "p", source: "manual" });
    const overlay = rt.document.body.childNodes[0];
    overlay.onclick({ target: overlay });
    assert.equal(overlay.parentNode, null, "点遮罩应关闭弹窗");
  }
  {
    // Esc
    const rt = makeConvInfoRuntime();
    rt.openConversationInfoModal({ id: 103, project: "p", source: "manual" });
    const overlay = rt.document.body.childNodes[0];
    rt.document.dispatchDoc("keydown", { key: "Escape" });
    assert.equal(overlay.parentNode, null, "Esc 应关闭弹窗");
  }
});

test("#710 AC-2：claimModal 防重入 —— 弹窗打开期间重复点击只挂一个遮罩，关闭后可再开", () => {
  const rt = makeConvInfoRuntime();
  const conv = { id: 104, project: "p", source: "manual" };
  rt.openConversationInfoModal(conv);
  rt.openConversationInfoModal(conv);
  assert.equal(rt.document.body.childNodes.length, 1, "重复打开应被 claimModal 忽略");
  rt.document.body.childNodes[0].findByClass("btn-primary").onclick();
  rt.openConversationInfoModal(conv);
  assert.equal(rt.document.body.childNodes.length, 1, "关闭后可再次打开");
  rt.document.body.childNodes[0].findByClass("btn-primary").onclick();
});

// ── 上下文详情弹窗（AC-4） ────────────────────────────────────────────────

function makeContextDetailRuntime() {
  const { document } = createFakeDom();
  // 不注入 fetch：实现若发请求会直接 ReferenceError，证明「不新拉接口」。
  const api = new Function("document", "claimModal", "releaseModal", `
    ${sliceFunction(source, "el")}
    ${sliceConst("CONTEXT_LEGACY_WARN_RATIO")}
    ${sliceConst("CONTEXT_LEGACY_DANGER_RATIO")}
    ${sliceFunction(source, "formatTokens")}
    ${sliceFunction(source, "contextUsageState")}
    ${sliceFunction(source, "openContextDetailModal")}
    return { openContextDetailModal };
  `)(document, claimModal, releaseModal);
  return { ...api, document };
}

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

test("#710 AC-4：上下文详情弹窗展示上限/当前大小/占比/图片数量/消息条数", () => {
  const rt = makeContextDetailRuntime();
  rt.openContextDetailModal(SUMMARY);
  const overlay = rt.document.body.childNodes[0];
  const text = overlay.textContent;
  assert.ok(text.includes("上下文最大大小") && text.includes("1M"), "应展示上下文最大大小");
  assert.ok(text.includes("当前大小") && text.includes("57k"), "应展示已用 token（measured 口径）");
  assert.ok(text.includes("上下文占比") && text.includes("5.7%"), "应展示上下文占比");
  assert.ok(text.includes("图片数量") && text.includes("3"), "应展示图片数量");
  assert.ok(text.includes("消息条数") && text.includes("165"), "应展示消息条数");
  overlay.findByClass("btn-primary").onclick();
  assert.equal(overlay.parentNode, null, "收尾：关闭弹窗");
});

test("#710 AC-4：上下文详情弹窗关闭方式对齐 —— 关闭按钮 / 点遮罩 / Esc", () => {
  {
    const rt = makeContextDetailRuntime();
    rt.openContextDetailModal(SUMMARY);
    const overlay = rt.document.body.childNodes[0];
    assert.equal(rt.document.docListenerCount("keydown"), 1, "打开后应挂 Esc 监听");
    overlay.findByClass("btn-primary").onclick();
    assert.equal(overlay.parentNode, null, "关闭按钮应移除弹窗");
    assert.equal(rt.document.docListenerCount("keydown"), 0, "关闭后应摘掉 Esc 监听");
  }
  {
    const rt = makeContextDetailRuntime();
    rt.openContextDetailModal(SUMMARY);
    const overlay = rt.document.body.childNodes[0];
    overlay.onclick({ target: overlay });
    assert.equal(overlay.parentNode, null, "点遮罩应关闭弹窗");
  }
  {
    const rt = makeContextDetailRuntime();
    rt.openContextDetailModal(SUMMARY);
    const overlay = rt.document.body.childNodes[0];
    rt.document.dispatchDoc("keydown", { key: "Escape" });
    assert.equal(overlay.parentNode, null, "Esc 应关闭弹窗");
  }
  // claim/release 幂等：关闭后 releaseModal 可重复调用不报错。
  releaseModal("context-detail-modal");
});