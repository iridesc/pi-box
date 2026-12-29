// 票 #542：页头 <h1>pi-box</h1> 点击弹「关于」弹窗（版本/仓库/协议）。
//   - AC-1：弹窗展示四项——产品名称 pi-box、构建版本 id（commit 短 sha + buildTime）、
//     仓库地址 https://github.com/iridesc/pi-box、协议 MIT（含 Copyright (c) 2026 iridesc）；
//   - AC-2：× 按钮 / 点遮罩 / Escape 三种方式关闭，关闭后遮罩从 body 移除；
//   - AC-3：打开/关闭前后 h1 的文本 / class / title 不被触碰，
//     sse.js 的 onclick 手动重连与弹窗点击共存（不破坏 #435）；
//   - AC-4：/api/system 失败只在版本行内显示一行错误；commit/buildTime 为
//     unknown 时正常显示不崩。
// 沿用既有 seam（同 prompt-modal.test.mjs / sse-indicator-h1.test.mjs）：
// 从前端源码按函数名切出真实实现（逐字），配最小 DOM 垫片，不引入浏览器。
import test from "node:test";
import assert from "node:assert/strict";
import { loadFrontendSource } from "./frontend-source.mjs";
import { claimModal, releaseModal } from "../web/js/modal-guard.js";
import { setLocale, t } from "../web/js/i18n.js";

// 票 #733：界面文案已迁移到 i18n 字典；本文件断言口径仍是中文，
// 统一切到 zh locale，并把 t 注入全局（new Function 切片代码在全局作用域求值）。
setLocale("zh");
globalThis.t = t;

const source = await loadFrontendSource();

/** 切出顶层函数源码；openAboutModal 带 async 前缀，一并切进来。 */
function sliceFunction(name) {
  const anchor = source.indexOf(`function ${name}(`);
  assert.ok(anchor >= 0, `前端源码里找不到函数 ${name}`);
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

/** 从拼接源码里切一个顶层 `const NAME = ...;` 声明（同 active-agent-strip.test.mjs 的 seam）。 */
function sliceConst(name) {
  const re = new RegExp(`^(?:export )?const ${name} = [^\\n]*?;`, "m");
  const match = re.exec(source);
  assert.ok(match, `前端源码里找不到常量 ${name}`);
  return match[0].replace(/^export /, "");
}

// ── 最小 DOM 垫片（只覆盖 about-modal.js / sse.js 指示器用到的部分） ──
function createFakeDom() {
  class FakeNode {
    constructor(kind, tag) {
      this.kind = kind; // "element" | "text"
      this.tagName = tag ?? null;
      this.childNodes = [];
      this.parentNode = null;
      this.className = "";
      this.style = {};
      this.onclick = null;
      this._text = "";
      this._attrs = {};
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
    querySelector(sel) {
      assert.equal(sel, "header h1", "只应查 header h1");
      return h1;
    },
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
  const h1 = new FakeNode("element", "h1");
  h1.className = "sse-ok";
  h1.title = "SSE 已连接（15 秒一次心跳）";
  h1.textContent = "pi-box";
  return { document, h1 };
}

/** 等 openAboutModal 里的 fetch/赋值链跑完（垫片下没有真实 IO，微任务即可）。 */
async function flush() {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

const okResponse = (data) => ({ ok: true, status: 200, json: async () => data });

const SYSTEM_OK = { container: { commit: "abc1234", buildTime: "2026-12-25T01:02:03Z", version: "0.1.0" } };

/** 搭真实实现：el / openAboutModal / wireAboutModal / updateSseIndicator（sse.js 逐字切片）。 */
function makeRuntime({ respond, onRestart } = {}) {
  // modal-guard 是模块级状态：每个用例开头释放入口，避免跨用例残留。
  releaseModal("about-modal");
  const { document, h1 } = createFakeDom();
  const requests = [];
  const fetchImpl = async (url) => {
    requests.push(String(url));
    return respond(url);
  };
  const restartCalls = [];
  const api = new Function(
    "document", "fetch", "claimModal", "releaseModal", "restartSse",
    `
    let sseRetry = 3;
    let sseRetryTimer = 123;
    ${sliceConst("ABOUT_REPO_URL")}
    ${sliceConst("ABOUT_LICENSE_LINE")}
    ${sliceFunction("node")}
    ${sliceFunction("openAboutModal")}
    ${sliceFunction("wireAboutModal")}
    ${sliceFunction("updateSseIndicator")}
    return { openAboutModal, wireAboutModal, updateSseIndicator };
    `,
  )(document, fetchImpl, claimModal, releaseModal, (reason) => { restartCalls.push(reason); });
  return { ...api, document, h1, requests, restartCalls };
}

// ── AC-1：四项展示 ────────────────────────────────────────────────

test("AC-1：弹窗展示产品名称 / 构建版本 id / 仓库地址 / 协议四项", async () => {
  const rt = makeRuntime({ respond: () => okResponse(SYSTEM_OK) });
  await rt.openAboutModal();
  await flush();

  assert.deepEqual(rt.requests, ["/api/system"]);
  const overlay = rt.document.body.childNodes[0];
  assert.ok(overlay, "弹窗遮罩应挂到 body");
  const text = overlay.textContent;
  assert.ok(text.includes("pi-box"), "应展示产品名称 pi-box");
  assert.ok(text.includes("abc1234 · 2026-12-25T01:02:03Z"), "构建版本 id = commit 短 sha · buildTime");
  assert.ok(text.includes("https://github.com/iridesc/pi-box"), "应展示仓库地址");
  assert.ok(text.includes("MIT"), "应展示协议 MIT");
  assert.ok(text.includes("Copyright (c) 2026 iridesc"), "应含版权行");
  // 仓库地址是可点的链接
  const links = [];
  const walk = (node) => {
    for (const c of node.childNodes) {
      if (c.kind === "element" && c.tagName === "a") links.push(c);
      walk(c);
    }
  };
  walk(overlay);
  assert.equal(links.length, 1);
  assert.equal(links[0].href, "https://github.com/iridesc/pi-box");
});

// ── AC-2：三种关闭方式 ────────────────────────────────────────────

test("AC-2：× 按钮、点遮罩、Escape 都能关闭，关闭后遮罩移除、监听清理", async () => {
  const rt = makeRuntime({ respond: () => okResponse(SYSTEM_OK) });

  // × 按钮
  await rt.openAboutModal();
  await flush();
  let overlay = rt.document.body.childNodes[0];
  overlay.findByClass("close-btn").onclick();
  assert.equal(rt.document.body.childNodes.length, 0, "× 关闭后遮罩应移除");
  assert.equal(rt.document.docListenerCount("keydown"), 0, "关闭后 Escape 监听应清理");

  // 点遮罩（target === overlay 才算，点在弹窗内部不算）
  await rt.openAboutModal();
  await flush();
  overlay = rt.document.body.childNodes[0];
  const modal = overlay.childNodes[0];
  overlay.onclick({ target: modal });
  assert.equal(rt.document.body.childNodes.length, 1, "点在弹窗内部不应关闭");
  overlay.onclick({ target: overlay });
  assert.equal(rt.document.body.childNodes.length, 0, "点遮罩应关闭");

  // Escape
  await rt.openAboutModal();
  await flush();
  assert.equal(rt.document.docListenerCount("keydown"), 1);
  rt.document.dispatchDoc("keydown", { key: "Escape" });
  assert.equal(rt.document.body.childNodes.length, 0, "Escape 应关闭");
  rt.document.dispatchDoc("keydown", { key: "a" }); // 关闭后其他按键不再有效果
});

test("AC-2：关闭后可再次打开（防重入入口已释放）", async () => {
  const rt = makeRuntime({ respond: () => okResponse(SYSTEM_OK) });
  await rt.openAboutModal();
  await flush();
  rt.document.body.childNodes[0].findByClass("close-btn").onclick();
  await rt.openAboutModal();
  await flush();
  assert.equal(rt.document.body.childNodes.length, 1, "关闭后应能重新打开");
});

// ── AC-3：不破坏 #435 的 h1 连接状态表达 ─────────────────────────

test("AC-3：wireAboutModal + 打开/关闭弹窗前后，h1 文本/title/class 不变", async () => {
  const rt = makeRuntime({ respond: () => okResponse(SYSTEM_OK) });
  rt.wireAboutModal();
  assert.equal(rt.h1.listenerCount("click"), 1, "h1 应挂上弹窗点击（addEventListener）");
  assert.equal(rt.h1.listenerCount("keydown"), 1, "h1 应挂上 Enter 键处理");

  // sse.js 照常切换状态
  rt.updateSseIndicator("ok");
  rt.updateSseIndicator("reconnecting", "连接已关闭");
  assert.equal(rt.h1.className, "sse-reconnecting");
  assert.equal(rt.h1.title, "SSE 正在重新连接（连接已关闭）；点击立即重连");

  // 打开并关闭关于弹窗
  await rt.openAboutModal();
  await flush();
  rt.document.body.childNodes[0].findByClass("close-btn").onclick();

  // h1 的三项表达原封不动
  assert.equal(rt.h1.textContent, "pi-box", "h1 文本不动");
  assert.equal(rt.h1.className, "sse-reconnecting", "class 仍由 sse.js 维护");
  assert.equal(rt.h1.title, "SSE 正在重新连接（连接已关闭）；点击立即重连", "title 仍由 sse.js 维护");

  // 弹窗点击与手动重连共存：click 事件既触发弹窗，onclick 重连逻辑也在
  rt.h1.dispatch("click");
  rt.h1.onclick();
  await flush();
  assert.deepEqual(rt.restartCalls, ["手动重连"], "reconnecting 态点击仍手动重连（onclick 未被覆盖）");
  assert.equal(rt.document.body.childNodes.length, 1, "同一次 click 也打开了关于弹窗");
});

test("AC-3：Enter 键打开关于弹窗（键盘路径）", async () => {
  const rt = makeRuntime({ respond: () => okResponse(SYSTEM_OK) });
  rt.wireAboutModal();
  rt.h1.dispatch("keydown", { key: "Enter" });
  await flush();
  assert.equal(rt.document.body.childNodes.length, 1, "Enter 应打开关于弹窗");
  rt.document.dispatchDoc("keydown", { key: "Escape" });
  rt.h1.dispatch("keydown", { key: "a" });
  assert.equal(rt.document.body.childNodes.length, 0, "非 Enter 键不打开");
});

// ── AC-4：接口失败 / unknown 字段降级 ────────────────────────────

test("AC-4：/api/system 请求失败只在版本行内显示一行错误，不抛未捕获异常", async () => {
  const rt = makeRuntime({ respond: async () => { throw new Error("network down"); } });
  await rt.openAboutModal(); // 不应 reject
  await flush();
  const overlay = rt.document.body.childNodes[0];
  const version = overlay.findByClass("about-version");
  assert.equal(version.textContent, "构建版本加载失败：network down");
  // 其余三项不受影响
  assert.ok(overlay.textContent.includes("https://github.com/iridesc/pi-box"));
});

test("AC-4：commit/buildTime 为 unknown 时正常显示", async () => {
  const rt = makeRuntime({
    respond: () => okResponse({ container: { commit: "unknown", buildTime: "unknown", version: "0.1.0" } }),
  });
  await rt.openAboutModal();
  await flush();
  const overlay = rt.document.body.childNodes[0];
  assert.equal(overlay.findByClass("about-version").textContent, "unknown · unknown");
});

test("AC-4：响应非 2xx 时显示一行错误", async () => {
  const rt = makeRuntime({
    respond: () => ({ ok: false, status: 500, json: async () => ({ error: "服务异常" }) }),
  });
  await rt.openAboutModal();
  await flush();
  const overlay = rt.document.body.childNodes[0];
  assert.equal(overlay.findByClass("about-version").textContent, "构建版本加载失败：服务异常");
});