// 票 #748：统一 UI 反馈弹窗封装（uiAlert / uiConfirm / uiPrompt）回归测试。
//
// 沿用 modal-guard-reentry.test.mjs 的 seam 口径：从前端源码按函数名切出
// 真实实现（逐字），new Function 搭最小求值环境 + 极简假 DOM；
// modal-guard.js 是纯模块，直接 import 真实实现（稳定 key 的 claim/release 语义）。
import test from "node:test";
import assert from "node:assert/strict";
import { loadFrontendSource, sliceFunction } from "./frontend-source.mjs";
import { claimModal, releaseModal, isModalActive } from "../web/js/modal-guard.js";
import { setLocale, t } from "../web/js/i18n.js";

// 票 #733：界面文案已迁移到 i18n 字典；本文件断言口径仍是中文，统一切到 zh locale。
setLocale("zh");

const source = await loadFrontendSource();

function sliceFn(name) {
  return sliceFunction(source, name);
}

/** 切一个顶层 `const NAME = ...;` 单行声明（稳定 key 常量）。 */
function sliceConst(name) {
  const re = new RegExp(`^(?:export )?const ${name} = [^\\n]*?;`, "m");
  const match = re.exec(source);
  assert.ok(match, `前端源码里找不到常量 ${name}`);
  return match[0].replace(/^export /, "");
}

// ui-dialog.js 里的稳定 key（与实现内常量一致，测试后统一释放）。
const KEYS = { alert: "ui-dialog:alert", confirm: "ui-dialog:confirm", prompt: "ui-dialog:prompt" };
function releaseAllKeys() {
  for (const key of Object.values(KEYS)) releaseModal(key);
}

// ── 极简假 DOM（只覆盖 ui-dialog 实现用到的部分） ─────────────────────────
function createFakeDom() {
  class FakeNode {
    constructor(kind) {
      this.kind = kind; // "element" | "text"
      this.childNodes = [];
      this.parentNode = null;
      this.className = "";
      this.style = {};
      this._text = "";
      this._attrs = {};
      this._listeners = {};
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
    addEventListener(type, fn) { (this._listeners[type] ||= []).push(fn); }
    removeEventListener(type, fn) {
      const list = this._listeners[type] || [];
      const i = list.indexOf(fn);
      if (i >= 0) list.splice(i, 1);
    }
    focus() { document.activeElement = this; }
    // 监听器记录 { fn, capture }，dispatch 时按捕获/冒泡分相执行（见 fireDocumentKeydown）。
    addEventListener(type, fn, capture = false) { (this._listeners[type] ||= []).push({ fn, capture }); }
    removeEventListener(type, fn, capture = false) {
      const list = this._listeners[type] || [];
      const i = list.findIndex((e) => e.fn === fn && e.capture === capture);
      if (i >= 0) list.splice(i, 1);
    }
  }
  const document = {
    activeElement: null,
    _listeners: {},
    createElement(tag) {
      const node = new FakeNode("element");
      node.tagName = String(tag).toUpperCase();
      return node;
    },
    createTextNode(text) { const n = new FakeNode("text"); n._text = String(text ?? ""); return n; },
    body: new FakeNode("element"),
    addEventListener(type, fn, capture = false) { (this._listeners[type] ||= []).push({ fn, capture }); },
    removeEventListener(type, fn, capture = false) {
      const list = this._listeners[type] || [];
      const i = list.findIndex((e) => e.fn === fn && e.capture === capture);
      if (i >= 0) list.splice(i, 1);
    },
  };
  return { document };
}

/** 切三个入口 + 两个内部函数，注入假 document 与真实 modal-guard。 */
function makeRuntime() {
  const { document } = createFakeDom();
  const runtime = new Function(
    "document", "claimModal", "releaseModal", "t",
    `
    ${sliceConst("UI_ALERT_KEY")}
    ${sliceConst("UI_CONFIRM_KEY")}
    ${sliceConst("UI_PROMPT_KEY")}
    ${sliceFn("el")}
    ${sliceFn("openDialogShell")}
    ${sliceFn("closeDialogShell")}
    ${sliceFn("uiAlert")}
    ${sliceFn("uiConfirm")}
    ${sliceFn("uiPrompt")}
    return { uiAlert, uiConfirm, uiPrompt };
    `,
  )(document, claimModal, releaseModal, t);
  return { ...runtime, document };
}

function makeEvent(key) {
  return {
    key,
    propagationStopped: false,
    prevented: false,
    stopPropagation() { this.propagationStopped = true; },
    preventDefault() { this.prevented = true; },
  };
}

/** 触发 document 级 keydown，按 DOM 规范分相 dispatch：先捕获阶段（按注册顺序
 * 全部执行，同节点同相位 stopPropagation 不中断），被 stopPropagation 后跳过冒泡阶段。 */
function fireDocumentKeydown(rt, key) {
  const event = makeEvent(key);
  const list = (rt.document._listeners.keydown || []).slice();
  for (const e of list) { if (e.capture) e.fn(event); }
  if (event.propagationStopped) return event;
  for (const e of list) { if (!e.capture) e.fn(event); }
  return event;
}

/** 触发元素级 keydown（模拟输入框回车）。 */
function fireElementKeydown(node, key) {
  const event = makeEvent(key);
  for (const e of (node._listeners.keydown || []).slice()) e.fn(event);
  return event;
}

/** 深度找带某 class 的全部元素。 */
function findAll(root, className) {
  const out = [];
  const walk = (node) => {
    for (const c of node.childNodes) {
      if (c.kind === "element" && String(c.className).split(/\s+/).includes(className)) out.push(c);
      walk(c);
    }
  };
  walk(root);
  return out;
}

/** 深度找 textContent 恰好等于某文案的最深层元素（定位按钮用；
 *  排除「文案恰好来自子节点拼接」的中间容器，只留叶子匹配）。 */
function findByText(root, text) {
  const out = [];
  const walk = (node) => {
    for (const c of node.childNodes) {
      if (c.kind === "element" && c.textContent === text) out.push(c);
      walk(c);
    }
  };
  walk(root);
  return out.filter((n) => !out.some((o) => o !== n && n.childNodes.includes(o)));
}

/** 当前挂在 body 上的 overlay 数。 */
function overlayCount(rt) {
  return rt.document.body.childNodes.filter((n) => String(n.className).includes("drawer-submodal-backdrop")).length;
}

// 每个用例结束都释放稳定 key，避免用例间互相占用。
test.afterEach(releaseAllKeys);

// ── AC-1 / AC-3：uiAlert 防重入与关闭释放 ──────────────────────────────────

test("AC-1/AC-3：uiAlert 已开时重复调用被忽略（立即 resolve），关闭后可再开", async () => {
  const rt = makeRuntime();
  let firstResolved = false;
  const first = rt.uiAlert({ message: "m" }).then(() => { firstResolved = true; });
  assert.equal(overlayCount(rt), 1, "打开一个 overlay");
  // 弹窗在开时重复调用：被忽略，但返回的 Promise 立即 resolve（不悬挂）。
  await rt.uiAlert({ message: "m2" });
  assert.equal(overlayCount(rt), 1, "重复调用不叠第二个 overlay");
  assert.equal(firstResolved, false, "首次调用未关闭，不应提前 resolve");
  // 「知道了」关闭 → resolve。
  const ok = findByText(rt.document.body, "知道了")[0];
  assert.ok(ok, "应有「知道了」按钮");
  ok.onclick();
  await first;
  assert.equal(firstResolved, true, "关闭后 resolve");
  assert.equal(overlayCount(rt), 0, "关闭后 overlay 移除");
  assert.equal(isModalActive(KEYS.alert), false, "关闭后稳定 key 已释放");
  // 关闭后可再次打开（不锁死）。
  const second = rt.uiAlert({ message: "m2" });
  assert.equal(overlayCount(rt), 1, "关闭后可再次打开");
  fireDocumentKeydown(rt, "Escape");
  await second;
  assert.equal(overlayCount(rt), 0, "Esc 也可关闭");
});

// ── AC-2 / AC-4：uiConfirm 结构与危险态 ────────────────────────────────────

test("AC-2：uiConfirm 复用子弹窗骨架类（backdrop / submodal / form-actions）", () => {
  const rt = makeRuntime();
  const p = rt.uiConfirm({ title: "标题", message: "内容" });
  const overlay = rt.document.body.childNodes[0];
  assert.ok(String(overlay.className).split(/\s+/).includes("drawer-submodal-backdrop"));
  const modal = overlay.childNodes[0];
  assert.ok(String(modal.className).split(/\s+/).includes("drawer-submodal"));
  assert.ok(findAll(modal, "form-actions").length === 1, "应有 form-actions 按钮行");
  assert.ok(modal.textContent.includes("标题") && modal.textContent.includes("内容"));
  p.then(() => {}); // 不等待；afterEach 释放 key。
});

test("AC-4：danger 时确认按钮 .btn-danger，默认焦点在取消键；各路径结果正确", async () => {
  const rt = makeRuntime();
  // 危险态：确认按钮 .btn-danger。
  let settled = false;
  const dangerP = rt.uiConfirm({ title: "T", message: "删除？", danger: true }).then((v) => { settled = true; return v; });
  const confirmBtn = findByText(rt.document.body, "确认")[0];
  const cancelBtn = findByText(rt.document.body, "取消")[0];
  assert.ok(String(confirmBtn.className).split(/\s+/).includes("btn-danger"), "danger 时确认按钮用 .btn-danger");
  assert.equal(rt.document.activeElement, cancelBtn, "默认焦点落在取消键，不在危险按钮上");
  // 取消键 → false。
  cancelBtn.onclick();
  assert.equal(await dangerP, false);
  assert.equal(settled, true);
  assert.equal(overlayCount(rt), 0);

  // 确认键 → true（非 danger 用 .btn-primary）。
  const okP = rt.uiConfirm({ confirmText: "删除", cancelText: "留着" });
  const ok2 = findByText(rt.document.body, "删除")[0];
  assert.ok(String(ok2.className).split(/\s+/).includes("btn-primary"), "非 danger 确认按钮 .btn-primary");
  ok2.onclick();
  assert.equal(await okP, true);

  // Esc → false，且事件被 stopPropagation（AC-6，不连带关底层抽屉）。
  const escP = rt.uiConfirm({});
  const escEvent = fireDocumentKeydown(rt, "Escape");
  assert.equal(escEvent.propagationStopped, true, "弹窗内 Esc 必须 stopPropagation");
  assert.equal(await escP, false);

  // 点遮罩 → false；点弹窗本体不关闭。
  const maskP = rt.uiConfirm({});
  const overlay = rt.document.body.childNodes[0];
  const modal = overlay.childNodes[0];
  overlay.onclick({ target: modal });
  assert.equal(overlayCount(rt), 1, "点弹窗本体不应关闭");
  overlay.onclick({ target: overlay });
  assert.equal(await maskP, false, "点遮罩返回 false");

  // 已开时重复调用被忽略：立即 resolve(false)，不叠 overlay。
  const held = rt.uiConfirm({});
  const dup = await rt.uiConfirm({});
  assert.equal(dup, false, "重复调用被忽略，返回 false");
  assert.equal(overlayCount(rt), 1, "重复调用不叠第二个 overlay");
  findByText(rt.document.body, "取消")[0].onclick();
  await held;
});

test("AC-3：uiConfirm 关闭后稳定 key 释放，可再次打开", async () => {
  const rt = makeRuntime();
  const first = rt.uiConfirm({});
  assert.equal(isModalActive(KEYS.confirm), true, "打开后 key 被占用");
  findByText(rt.document.body, "取消")[0].onclick();
  await first;
  assert.equal(isModalActive(KEYS.confirm), false, "关闭后 key 释放");
  const second = rt.uiConfirm({});
  assert.equal(overlayCount(rt), 1, "可再次打开");
  findByText(rt.document.body, "取消")[0].onclick();
  await second;
});

// ── AC-5：uiPrompt 提交 / 校验 / 取消 ──────────────────────────────────────

test("AC-5：回车提交返回 trim 后的值；初始值与 placeholder 生效", async () => {
  const rt = makeRuntime();
  const p = rt.uiPrompt({ title: "重命名", label: "新名称", initialValue: "  abc  ", placeholder: "输入名称" });
  const input = findAll(rt.document.body, "form-row")[0].childNodes.find((n) => n.tagName === "INPUT");
  assert.ok(input, "form-row 内应有 input");
  assert.equal(input.value, "  abc  ", "初始值原样填入");
  assert.equal(input.placeholder, "输入名称");
  assert.equal(rt.document.activeElement, input, "焦点落在输入框");
  const event = fireElementKeydown(input, "Enter");
  assert.equal(event.prevented, true, "回车提交应 preventDefault");
  assert.equal(await p, "abc", "提交值 trim 后返回");
  assert.equal(overlayCount(rt), 0, "提交后弹窗关闭");
});

test("AC-5：validate 返回错误串时留在弹窗内显示 .form-status.err，不发请求；修正后可提交", async () => {
  const rt = makeRuntime();
  let settled = false;
  const p = rt.uiPrompt({
    title: "T",
    validate: (value) => (value.length < 3 ? "至少 3 个字符" : ""),
  }).then((v) => { settled = true; return v; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false, "校验失败时 Promise 不 resolve");
  const input = findAll(rt.document.body, "form-row")[0].childNodes.find((n) => n.tagName === "INPUT");
  input.value = "ab";
  findByText(rt.document.body, "确定")[0].onclick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false, "校验失败不关闭、不 resolve");
  assert.equal(overlayCount(rt), 1, "弹窗保持打开");
  const status = findAll(rt.document.body, "form-status")[0];
  assert.ok(status, "应有 form-status 状态行");
  assert.ok(String(status.className).split(/\s+/).includes("err"), "错误态用 .form-status.err");
  assert.equal(status.textContent, "至少 3 个字符", "错误文案原样显示");
  // 修正后提交成功（说明实现里没有任何 fetch：runtime 未注入 fetch，若有请求早已抛错）。
  input.value = "abcdef";
  findByText(rt.document.body, "确定")[0].onclick();
  assert.equal(await p, "abcdef");
  assert.equal(settled, true);
});

test("AC-5：Esc / 点遮罩 / 取消键均 resolve(null) 并释放 key", async () => {
  const rt = makeRuntime();
  const escP = rt.uiPrompt({});
  fireDocumentKeydown(rt, "Escape");
  assert.equal(await escP, null, "Esc 取消返回 null");

  const maskP = rt.uiPrompt({});
  const overlay = rt.document.body.childNodes[0];
  overlay.onclick({ target: overlay });
  assert.equal(await maskP, null, "点遮罩取消返回 null");

  const cancelP = rt.uiPrompt({});
  findByText(rt.document.body, "取消")[0].onclick();
  assert.equal(await cancelP, null, "取消键返回 null");
  assert.equal(isModalActive(KEYS.prompt), false, "全部关闭后 key 释放");

  // 已开时重复调用被忽略：立即 resolve(null)。
  const held = rt.uiPrompt({});
  const dup = await rt.uiPrompt({});
  assert.equal(dup, null, "重复调用被忽略，返回 null");
  findByText(rt.document.body, "取消")[0].onclick();
  await held;
});

// ── AC-6：a11y 属性与 Esc 不连带底层 ───────────────────────────────────────

test("AC-6：三种弹窗均带 role=dialog / aria-modal=true；Esc 处理 stopPropagation", async () => {
  const rt = makeRuntime();
  const entries = [
    ["uiAlert", KEYS.alert],
    ["uiConfirm", KEYS.confirm],
    ["uiPrompt", KEYS.prompt],
  ];
  for (const [name, key] of entries) {
    releaseModal(key);
    const p = rt[name]({});
    const modal = rt.document.body.childNodes[0].childNodes[0];
    assert.equal(modal._attrs.role, "dialog", `${name} 应有 role="dialog"`);
    assert.equal(modal._attrs["aria-modal"], "true", `${name} 应有 aria-modal="true"`);
    const event = fireDocumentKeydown(rt, "Escape");
    assert.equal(event.propagationStopped, true, `${name} 的 Esc 处理必须 stopPropagation`);
    await p;
    assert.equal(overlayCount(rt), 0, `${name} Esc 后 overlay 移除`);
  }
});

test("AC-6：非 Esc 按键不关闭弹窗、不吞事件", () => {
  const rt = makeRuntime();
  const p = rt.uiAlert({ message: "m" });
  const event = fireDocumentKeydown(rt, "Enter");
  assert.equal(event.propagationStopped, false, "非 Esc 不应 stopPropagation");
  assert.equal(overlayCount(rt), 1, "非 Esc 不关闭");
  p.then(() => {});
});

test("AC-6：同 document 先注册的抽屉冒泡监听，Esc 时被弹窗捕获监听拦住不执行", async () => {
  const rt = makeRuntime();
  // 建模 settings-tabs.js:65：页面加载即在 document 冒泡阶段注册的抽屉 Esc 监听。
  let drawerClosed = false;
  rt.document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") drawerClosed = true;
  });
  const p = rt.uiConfirm({ title: "t" });
  fireDocumentKeydown(rt, "Escape");
  await p;
  assert.equal(drawerClosed, false, "弹窗捕获阶段 stopPropagation 后，冒泡阶段的抽屉监听不得执行");
  assert.equal(overlayCount(rt), 0, "弹窗自身正常关闭");
  // 弹窗未开时 Esc 不被吞，仍能到达抽屉。
  fireDocumentKeydown(rt, "Escape");
  assert.equal(drawerClosed, true, "无弹窗时 Esc 应正常关闭抽屉");
});

// ── AC-7：uiAlert 多行 message 原文渲染 ────────────────────────────────────

test("AC-7：多行 message 原文渲染（保留 \\n 与项目符号），okText 可覆盖", async () => {
  const rt = makeRuntime();
  const message = "将要执行以下操作：\n• 删除全部会话\n• 清空历史\n  缩进行原样保留";
  const p = rt.uiAlert({ title: "注意", message, okText: "好的" });
  const msgEl = findAll(rt.document.body, "ui-dialog-message")[0];
  assert.ok(msgEl, "message 应有独立渲染元素");
  assert.equal(msgEl.textContent, message, "多行 message 原文渲染，不丢内容");
  assert.equal(findByText(rt.document.body, "好的").length, 1, "okText 覆盖默认「知道了」");
  findByText(rt.document.body, "好的")[0].onclick();
  await p;
});

test("AC-7：无 title 时不渲染标题栏；message 为空串时不渲染内容", async () => {
  const rt = makeRuntime();
  const p = rt.uiAlert({ message: "" });
  const modal = rt.document.body.childNodes[0].childNodes[0];
  assert.equal(findAll(modal, "ui-dialog-message").length, 1, "message 元素仍在（空内容）");
  assert.equal(modal.childNodes.filter((n) => n.tagName === "H3").length, 0, "无 title 不渲染 h3");
  findByText(rt.document.body, "知道了")[0].onclick();
  await p;
});