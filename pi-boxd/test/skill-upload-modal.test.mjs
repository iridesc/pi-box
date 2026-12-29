// 票 #512：skill 导入弹窗简化为单一文件输入框——
// AC-1 弹窗结构（仅文件输入 + 覆盖勾选 + 上传/取消 + 状态行）、
// AC-3 拖放只记待上传不自动提交、AC-7 未选文件不发请求、
// AC-4 裸流提交（body 是 File，无 JSON Content-Type）、
// AC-5/AC-6 成功关闭并刷新 / 失败状态行显示后端文案且弹窗不关。
//
// 沿用既有 seam（同 modal-guard-reentry 口径）：从前端拼接源码按函数名切出
// 真实实现（逐字），new Function 注入最小 DOM 垫片与 fetch 桩。
import test from "node:test";
import assert from "node:assert/strict";
import { loadFrontendSource, sliceFunction } from "./frontend-source.mjs";
import { claimModal, releaseModal } from "../web/js/modal-guard.js";
import { setLocale, t } from "../web/js/i18n.js";

// 票 #733：界面文案已迁移到 i18n 字典；本文件断言口径仍是中文，
// 统一切到 zh locale，并把 t 注入全局（new Function 切片代码在全局作用域求值）。
setLocale("zh");
globalThis.t = t;

const source = await loadFrontendSource();

// ── 最小 DOM 垫片（只覆盖 openSkillUpload 用到的部分） ────────────────────────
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
    removeChild(node) {
      const i = this.childNodes.indexOf(node);
      if (i >= 0) { this.childNodes.splice(i, 1); node.parentNode = null; }
      return node;
    }
    remove() { if (this.parentNode) this.parentNode.removeChild(this); }
    setAttribute(name, value) { this._attrs[name] = String(value); }
    addEventListener(name, handler) { (this._listeners[name] ??= []).push(handler); }
    dispatch(name, event) { for (const h of this._listeners[name] ?? []) h(event); }
    get classList() {
      const node = this;
      return {
        add(...names) {
          const set = new Set(node.className.split(/\s+/).filter(Boolean));
          for (const n of names) set.add(n);
          node.className = [...set].join(" ");
        },
        remove(...names) {
          const set = new Set(node.className.split(/\s+/).filter(Boolean));
          for (const n of names) set.delete(n);
          node.className = [...set].join(" ");
        },
        contains(name) { return node.className.split(/\s+/).includes(name); },
      };
    }
  }
  const document = {
    createElement(tag) {
      const node = new FakeNode("element");
      node.tagName = String(tag).toUpperCase();
      return node;
    },
    createTextNode(text) { const n = new FakeNode("text"); n._text = String(text ?? ""); return n; },
    body: new FakeNode("element"),
  };
  return { document, FakeNode };
}

function findAll(root, predicate) {
  const out = [];
  const walk = (node) => {
    for (const c of node.childNodes) {
      if (c.kind === "element" && predicate(c)) out.push(c);
      walk(c);
    }
  };
  walk(root);
  return out;
}

const byClass = (name) => (node) => node.className.split(/\s+/).includes(name);
const byTag = (tag) => (node) => node.tagName === tag.toUpperCase();

/** 搭 openSkillUpload 求值环境（真实实现逐字切片，依赖以参数注入）。 */
function makeRuntime({ respond } = {}) {
  const { document } = createFakeDom();
  const calls = { fetches: [], onDone: 0 };
  const fetchStub = async (url, init) => {
    calls.fetches.push({ url, init });
    return respond ? respond() : { ok: true, json: async () => ({ ok: true }) };
  };
  const runtime = new Function(
    "document", "fetch", "claimModal", "releaseModal", "onDone",
    `
    ${sliceFunction(source, "el")}
    ${sliceFunction(source, "formRow")}
    ${sliceFunction(source, "openSkillUpload")}
    return { openSkillUpload };
    `,
  )(document, fetchStub, claimModal, releaseModal, () => { calls.onDone += 1; });
  return { ...runtime, document, calls };
}

/** 打开弹窗并取出关键节点。 */
function openModal(rt) {
  releaseModal("skill-upload"); // 垫片环境可能残留上一测试的占用
  let done = 0;
  rt.openSkillUpload(() => { done += 1; });
  const overlay = rt.document.body.childNodes[0];
  assert.ok(overlay, "弹窗已挂到 body");
  const modal = overlay.childNodes[0];
  return {
    overlay,
    modal,
    fileInputs: findAll(modal, (n) => n.tagName === "INPUT" && n.type === "file"),
    textInputs: findAll(modal, (n) => n.tagName === "INPUT" && n.type === "text"),
    checkboxes: findAll(modal, (n) => n.tagName === "INPUT" && n.type === "checkbox"),
    textareas: findAll(modal, byTag("textarea")),
    dropZone: findAll(modal, byClass("skill-upload-drop")),
    status: findAll(modal, byClass("form-status"))[0],
    cancelButton: findAll(modal, byTag("button")).find((b) => b.textContent === "取消"),
    submitButton: findAll(modal, byTag("button")).find((b) => b.textContent === "上传"),
    doneRef: () => done,
  };
}

function dropEvent(files) {
  return { prevented: false, preventDefault() { this.prevented = true; }, dataTransfer: { files } };
}

// ── AC-1 / AC-2：弹窗只剩单一文件输入框 ─────────────────────────────────────

test("AC-1/AC-2：弹窗只有文件输入（accept=.md,.zip）、覆盖勾选、上传/取消、状态行；名称框/textarea/整目录选择器已删", () => {
  const rt = makeRuntime();
  const m = openModal(rt);
  assert.equal(m.fileInputs.length, 1, "只有一个文件输入框");
  assert.equal(m.fileInputs[0].accept, ".md,.zip");
  assert.equal(m.textInputs.length, 0, "名称输入框已删除");
  assert.equal(m.textareas.length, 0, "SKILL.md textarea 已删除");
  assert.equal(m.fileInputs[0]._attrs.webkitdirectory, undefined, "webkitdirectory 整目录选择器已删除");
  assert.equal(m.checkboxes.length, 1, "只有覆盖勾选一个 checkbox");
  assert.match(m.checkboxes[0].parentNode.textContent, /同名用户 Skill 已存在时覆盖/);
  assert.ok(m.status, "有状态行");
  assert.ok(m.cancelButton && m.submitButton, "有取消/上传按钮");
  // 弹窗内不再有名称 placeholder / 内容 label 等旧文案
  assert.equal(source.includes("webkitdirectory"), false, "前端源码不再有 webkitdirectory");
  assert.equal(source.includes("autoFillName"), false, "autoFillName 已删除");
});

// ── AC-3 / AC-4：拖放不自动上传，点上传才裸流提交 ──────────────────────────

test("AC-3：拖入 .zip 只记待上传文件，不发请求；状态行提示已选择", () => {
  const rt = makeRuntime();
  const m = openModal(rt);
  const file = { name: "pdf-tools.zip" };
  const event = dropEvent([file]);
  m.dropZone[0].dispatch("drop", event);
  assert.equal(event.prevented, true, "drop 阻止默认行为（不触发浏览器跳转）");
  assert.equal(rt.calls.fetches.length, 0, "拖入不自动上传");
  assert.match(m.status.textContent, /pdf-tools\.zip/);
});

test("AC-4：点上传后 body 直接是 File 裸流，URL 带 overwrite 参数，不设 JSON Content-Type", async () => {
  const rt = makeRuntime();
  const m = openModal(rt);
  const file = { name: "SKILL.md" };
  m.dropZone[0].dispatch("drop", dropEvent([file]));

  // overwrite 未勾选 → overwrite=0
  await m.submitButton.onclick();
  assert.equal(rt.calls.fetches.length, 1);
  const call = rt.calls.fetches[0];
  assert.equal(call.url, "/api/skills/upload?overwrite=0");
  assert.equal(call.init.method, "POST");
  assert.equal(call.init.body, file, "body 就是 File 本身（裸流）");
  assert.equal(call.init.headers, undefined, "不设置 headers（无 Content-Type: application/json）");
});

test("AC-4：勾选覆盖后 URL 为 overwrite=1", async () => {
  const rt = makeRuntime();
  const m = openModal(rt);
  m.checkboxes[0].checked = true;
  m.fileInputs[0].files = [{ name: "a.zip" }]; // 点选路径：直接写入 input.files
  await m.submitButton.onclick();
  assert.equal(rt.calls.fetches[0].url, "/api/skills/upload?overwrite=1");
  assert.equal(typeof rt.calls.fetches[0].init.body, "object");
});

test("AC-3：点选新文件后拖入待上传被清掉（点选为准）", async () => {
  const rt = makeRuntime();
  const m = openModal(rt);
  const dropped = { name: "dropped.zip" };
  m.dropZone[0].dispatch("drop", dropEvent([dropped]));
  const picked = { name: "picked.zip" };
  m.fileInputs[0].files = [picked];
  m.fileInputs[0].onchange(); // 真实浏览器点选会触发 onchange
  await m.submitButton.onclick();
  assert.equal(rt.calls.fetches[0].init.body, picked, "提交的是点选文件而非拖入文件");
});

// ── AC-7：未选文件点上传 → 提示且不发请求 ─────────────────────────────────

test("AC-7：未选文件点上传只提示，不发请求", async () => {
  const rt = makeRuntime();
  const m = openModal(rt);
  await m.submitButton.onclick();
  assert.equal(rt.calls.fetches.length, 0, "不发请求");
  assert.equal(m.status.textContent, "请选择或拖入 .zip / .md 文件");
  assert.match(m.status.className, /\berr\b/);
});

// ── AC-5 / AC-6：成功关闭并刷新；失败显示后端文案且不关 ──────────────────

test("AC-5：成功后关闭弹窗并回调刷新列表", async () => {
  const rt = makeRuntime({ respond: () => ({ ok: true, json: async () => ({ ok: true }) }) });
  const m = openModal(rt);
  m.fileInputs[0].files = [{ name: "SKILL.md" }];
  await m.submitButton.onclick();
  assert.equal(m.overlay.parentNode, null, "弹窗已关闭");
  assert.equal(m.doneRef(), 1, "刷新列表回调被调用");
});

test("AC-6：失败时状态行显示后端 error 文案，弹窗不关", async () => {
  const rt = makeRuntime({
    respond: () => ({ ok: false, json: async () => ({ error: "zip 包里找不到 SKILL.md" }) }),
  });
  const m = openModal(rt);
  m.fileInputs[0].files = [{ name: "bad.zip" }];
  await m.submitButton.onclick();
  assert.notEqual(m.overlay.parentNode, null, "弹窗未关闭");
  assert.match(m.status.textContent, /zip 包里找不到 SKILL\.md/);
  assert.match(m.status.className, /\berr\b/);
  assert.equal(m.submitButton.disabled, false, "失败后上传按钮恢复可用");
});

test.after(() => { releaseModal("skill-upload"); });