// 票 #176（父 spec #175）：会话详情页「查看提示词」前端（AC-1/AC-4/AC-5/AC-6/AC-7/AC-8/AC-9）。
//
// 沿用既有 seam（同 conversation-detail-polling.test.mjs）：从 web/app.js 源文件按函数名
// 切出真实实现（逐字），配最小 DOM 垫片与可注入的假接口 / 假剪贴板。
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { loadFrontendSource } from "./frontend-source.mjs";
import { claimModal, releaseModal } from "../web/js/modal-guard.js";
import { setLocale, t } from "../web/js/i18n.js";

// 票 #732：createPromptViewButton 的按钮文案改走 t("view.prompt")；
// 本文件断言口径仍是中文，统一切到 zh locale（每测试文件独立进程）。
setLocale("zh");

const _srcDir = dirname(fileURLToPath(import.meta.url));
const APP_JS = join(dirname(_srcDir), "web", "app.js");
const source = await loadFrontendSource();

function sliceFunction(name) {
  const anchor = source.indexOf(`function ${name}(`);
  assert.ok(anchor >= 0, `web/app.js 里找不到函数 ${name}`);
  const start = source.lastIndexOf("async ", anchor) === anchor - 6 ? anchor - 6 : anchor;
  let i = anchor + `function ${name}`.length;
  let parens = 0;
  for (; i < source.length; i += 1) {
    if (source[i] === "(") parens += 1;
    else if (source[i] === ")") {
      parens -= 1;
      if (parens === 0) break;
    }
  }
  const bodyStart = source.indexOf("{", i);
  assert.ok(bodyStart > 0, `函数 ${name} 没有函数体`);
  let depth = 0;
  for (let j = bodyStart; j < source.length; j += 1) {
    if (source[j] === "{") depth += 1;
    else if (source[j] === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(start, j + 1);
    }
  }
  throw new Error(`函数 ${name} 的源码没切完（花括号不配平）`);
}

// ── 最小 DOM 垫片（只覆盖 openPromptModal 用到的部分） ──────────────────────
function createFakeDom() {
  class FakeNode {
    constructor(kind, tag) {
      this.kind = kind; // "element" | "text"
      this.tagName = tag ?? null;
      this.childNodes = [];
      this.parentNode = null;
      this.className = "";
      this.dataset = {};
      this._text = "";
      this._attrs = {};
      this._listeners = new Map();
    }
    get children() { return this.childNodes.filter((c) => c.kind === "element"); }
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
    listenerCount(type) { return (this._listeners.get(type) ?? []).length; }
    /** 深度找带某 class 的第一个元素（弹窗内定位按钮 / 文本区域用）。 */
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
  return { document, FakeNode };
}

const SLICED_FUNCTIONS = ["el", "createPromptViewButton", "derivePromptAreaText", "openPromptModal"];

/** 搭真实实现 + 假接口 / 假剪贴板。fetchImpl 记录请求 URL。 */
function makeRuntime({ respond }) {
  const { document } = createFakeDom();
  const requests = [];
  const clipboardWrites = [];
  const fetchImpl = async (url) => {
    requests.push(String(url));
    return respond(url);
  };
  const navigator = { clipboard: { writeText: async (text) => { clipboardWrites.push(String(text)); } } };
  // 票 #473：openPromptModal 入口有防重入 claim/release，注入真实 guard 实现。
  const api = new Function("document", "fetch", "navigator", "claimModal", "releaseModal", "t", `
    ${SLICED_FUNCTIONS.map(sliceFunction).join("\n")}
    return { createPromptViewButton, derivePromptAreaText, openPromptModal };
  `)(document, fetchImpl, navigator, claimModal, releaseModal, t);
  return { ...api, document, requests, clipboardWrites };
}

/** 等 openPromptModal 里的 fetch/赋值链跑完（垫片下没有真实 IO，微任务即可）。 */
async function flush() {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

const okResponse = (data) => ({ ok: true, status: 200, json: async () => data });

test("AC-1：createPromptViewButton 生成「提示词」小按钮（票 #710 文案缩短），带 hover 提示且可点击", () => {
  const rt = makeRuntime({ respond: () => okResponse({ prompt: "", tools: [], instructions: null }) });
  const btn = rt.createPromptViewButton({ id: 7 });
  assert.equal(btn.tagName, "button");
  assert.equal(btn.textContent, "提示词");
  assert.equal(btn.title, "查看该会话当前生效的提示词");
  assert.equal(typeof btn.onclick, "function");
});

test("AC-4/AC-5/AC-6：点按钮请求接口并把「提示词全文 + 分隔行 + 工具清单」填进只读文本区域；复制写剪贴板", async () => {
  const rt = makeRuntime({
    respond: () => okResponse({
      conversationId: "7",
      model: "anthropic/claude-x",
      prompt: "<role>\n你是助理\n</role>",
      tools: [
        { name: "read", description: "读取文件内容\n第二行说明" },
        { name: "bash", description: "执行命令" },
      ],
      instructions: null,
    }),
  });
  const btn = rt.createPromptViewButton({ id: 7 });
  await btn.onclick();
  await flush();

  assert.deepEqual(rt.requests, ["/api/prompt?id=7"]);
  const overlay = rt.document.body.childNodes[0];
  assert.ok(overlay, "弹窗遮罩应挂到 body");
  const area = overlay.findByClass("prompt-area");
  assert.ok(area, "弹窗内应有只读文本区域");
  assert.equal(area.readOnly, true);
  // AC-4：原始提示词全文，不分块不折叠。
  assert.ok(area.value.includes("<role>\n你是助理\n</role>"));
  // AC-5：提示词之后接分隔行，再列工具（名称 + 描述首行）。
  const separatorIndex = area.value.indexOf("── 当前生效的工具 ──");
  assert.ok(separatorIndex > area.value.indexOf("</role>"), "分隔行应在提示词正文之后");
  assert.ok(area.value.includes("read — 读取文件内容"), "工具行取描述首行");
  assert.ok(!area.value.includes("第二行说明"), "描述只取首行");
  assert.ok(area.value.includes("bash — 执行命令"));
  // AC-6：顶部标注来源与模型。
  const source = overlay.findByClass("prompt-source");
  assert.equal(source.textContent, "来源：会话 #7 最近一次实际发送 · 模型 anthropic/claude-x");

  // AC-6：复制按钮把文本区域整段内容写入剪贴板并提示「已复制」。
  const copyBtn = overlay.findByClass("btn-secondary");
  await copyBtn.onclick();
  assert.deepEqual(rt.clipboardWrites, [area.value]);
  assert.equal(overlay.findByClass("prompt-status").textContent, "已复制");
});

test("AC-7：尚无请求 → 降级文案 + 创建时快照的角色提示词", async () => {
  const rt = makeRuntime({
    respond: () => okResponse({
      conversationId: "9", model: null, prompt: "", tools: [], instructions: "你是新助理",
    }),
  });
  await rt.openPromptModal({ id: 9 });
  await flush();
  const area = rt.document.body.childNodes[0].findByClass("prompt-area");
  assert.ok(area.value.startsWith("本会话尚未产生请求，没有生效中的提示词"));
  assert.ok(area.value.includes("你是新助理"));
});

test("AC-8：接口 404 → 弹窗内显示「会话不存在」，不抛出", async () => {
  const rt = makeRuntime({
    respond: () => ({ ok: false, status: 404, json: async () => ({ error: "会话不存在" }) }),
  });
  await rt.openPromptModal({ id: 12 });
  await flush();
  const area = rt.document.body.childNodes[0].findByClass("prompt-area");
  assert.equal(area.value, "会话不存在");
  assert.equal(rt.document.body.childNodes.length, 1, "弹窗仍正常打开");
});

test("AC-9：接口失败 → 弹窗内显示错误信息，弹窗可正常关闭（关闭按钮 / 遮罩 / Esc）", async () => {
  const respond = () => ({ ok: false, status: 500, json: async () => ({ error: "内部错误" }) });
  {
    // 关闭按钮
    const rt = makeRuntime({ respond });
    await rt.openPromptModal({ id: 3 });
    await flush();
    const overlay = rt.document.body.childNodes[0];
    assert.ok(overlay.findByClass("prompt-area").value.includes("提示词读取失败：内部错误"));
    overlay.findByClass("btn-primary").onclick();
    assert.equal(overlay.parentNode, null, "关闭按钮应移除弹窗");
    assert.equal(rt.document.docListenerCount("keydown"), 0, "关闭后应摘掉 Esc 监听");
  }
  {
    // 点遮罩
    const rt = makeRuntime({ respond });
    await rt.openPromptModal({ id: 4 });
    await flush();
    const overlay = rt.document.body.childNodes[0];
    overlay.onclick({ target: overlay });
    assert.equal(overlay.parentNode, null, "点遮罩应关闭弹窗");
  }
  {
    // Esc
    const rt = makeRuntime({ respond });
    await rt.openPromptModal({ id: 5 });
    await flush();
    const overlay = rt.document.body.childNodes[0];
    rt.document.dispatchDoc("keydown", { key: "Escape" });
    assert.equal(overlay.parentNode, null, "Esc 应关闭弹窗");
  }
  {
    // 网络异常（fetch 直接抛）
    const rt = makeRuntime({
      respond: async () => { throw new Error("网络断了"); },
    });
    await rt.openPromptModal({ id: 6 });
    await flush();
    const area = rt.document.body.childNodes[0].findByClass("prompt-area");
    assert.ok(area.value.includes("提示词读取失败：网络断了"));
  }
});

test("derivePromptAreaText：无提示词无工具时只给降级文案，不追加空分隔行", () => {
  const rt = makeRuntime({ respond: () => okResponse({}) });
  const text = rt.derivePromptAreaText({ prompt: "", tools: [], instructions: "  " });
  assert.equal(text, "本会话尚未产生请求，没有生效中的提示词");
});