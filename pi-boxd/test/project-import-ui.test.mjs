// 票 #605：「+ 新建项目」模态框（web/js/new-project-modal.js）。
//
// AC-1：prompt() 替换为模态框——项目名输入框 + 「从 zip 文件导入」按钮；
//       样式骨架与现有弹窗一致（drawer-submodal-backdrop + modal-content +
//       modal-head/body/foot）；× / 取消 / 遮罩 / Esc 任一关闭路径都可取消关闭。
// AC-2：选 zip → 预检接口预填包内 manifest.project；用户可改名后提交；
//       提交了包 → POST /api/projects/import?name=…（包体原始字节）；
//       没选包 → 既有 POST /api/projects。
//
// 沿用既有 seam（同 project-export-ui 口径）：从拼接源码按函数名切出
// 真实实现（逐字），new Function 注入最小 DOM 垫片与依赖桩。
import test from "node:test";
import assert from "node:assert/strict";
import { loadFrontendSource, sliceFunction } from "./frontend-source.mjs";
import { setLocale, t } from "../web/js/i18n.js";

// 票 #733：界面文案已迁移到 i18n 字典；本文件断言口径仍是中文，
// 统一切到 zh locale，并把 t 注入全局（new Function 切片代码在全局作用域求值）。
setLocale("zh");
globalThis.t = t;

const source = await loadFrontendSource();

// ── 最小 DOM 垫片（只覆盖 new-project-modal.js 用到的部分） ─────────
function createFakeDom() {
  class FakeNode {
    constructor(kind) {
      this.kind = kind; // "element" | "text"
      this.childNodes = [];
      this.parentNode = null;
      this.className = "";
      this.dataset = {};
      this.style = {};
      this.attrs = {};
      this.value = "";
      this.files = null;
      this.disabled = false;
      this.clicks = 0;
      this.removed = false;
    }
    get textContent() {
      if (this.kind === "text") return this._text ?? "";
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
    remove() {
      this.removed = true;
      if (this.parentNode) this.parentNode.removeChild(this);
    }
    setAttribute(name, value) { this.attrs[name] = String(value); }
    focus() { this.focused = true; }
    click() { this.clicks += 1; return this.onclick?.(); }
  }
  const body = new FakeNode("element");
  const document = {
    body,
    createElement(tag) {
      const node = new FakeNode("element");
      node.tagName = String(tag).toUpperCase();
      return node;
    },
    createTextNode(text) { const n = new FakeNode("text"); n._text = String(text ?? ""); return n; },
    addEventListener() {},
    removeEventListener() {},
  };
  return { document, body };
}

function findAll(root, predicate) {
  const out = [];
  const walk = (node) => {
    for (const c of node.childNodes) {
      if (c.kind === "element") {
        if (predicate(c)) out.push(c);
        walk(c);
      }
    }
  };
  walk(root);
  return out;
}

const byClass = (name) => (node) => node.className.split(/\s+/).includes(name);
const byTag = (tag) => (node) => node.tagName === tag;
const byText = (text) => (node) => node.textContent === text;

/** 求值 openNewProjectModal：注入 DOM 垫片与全部依赖桩。 */
function makeRuntime({ previewResponse, importResponse } = {}) {
  const { document, body } = createFakeDom();
  const calls = { fetches: [], expanded: [], selected: [], mobilePanels: [], refreshes: 0 };
  const fetchStub = async (url, options) => {
    calls.fetches.push({ url, options });
    if (String(url).includes("/preview")) {
      return previewResponse ?? { ok: true, json: async () => ({
        project: "from-package",
        counts: { assistant: 1, agents: 2, reportGroups: 1 },
        files: 3,
      }) };
    }
    if (String(url).startsWith("/api/projects/import")) {
      return importResponse ?? { ok: true, json: async () => ({ ok: true, project: "x" }) };
    }
    return { ok: true, json: async () => ({ ok: true, conversationId: 7 }) };
  };
  const runtime = new Function(
    "document", "fetch", "claimModal", "releaseModal",
    "refresh", "expandedProjects", "saveExpandedProjects", "setSelected", "setMobilePanel",
    `
    ${sliceFunction(source, "el")}
    ${sliceFunction(source, "openNewProjectModal")}
    return openNewProjectModal;
    `,
  )(document, fetchStub, () => true, () => {},
    async () => { calls.refreshes += 1; },
    { add(name) { calls.expanded.push(name); } },
    () => {},
    (sel) => calls.selected.push(sel),
    (panel) => calls.mobilePanels.push(panel),
  );
  return { open: runtime, document, body, calls };
}

/** 打开弹窗并取出关键节点。 */
function openModal(rt) {
  rt.open();
  const overlay = rt.body.childNodes[0];
  const modal = overlay.childNodes[0];
  return {
    overlay,
    modal,
    nameInput: findAll(modal, (n) => n.tagName === "INPUT" && n.type === "text")[0],
    zipInput: findAll(modal, (n) => n.tagName === "INPUT" && n.type === "file")[0],
    zipBtn: findAll(modal, byTag("BUTTON")).find((b) => b.textContent === "从 zip 文件导入"),
    createBtn: findAll(modal, byTag("BUTTON")).find((b) => b.textContent === "创建项目"),
    cancelBtn: findAll(modal, byTag("BUTTON")).find((b) => b.textContent === "取消"),
    closeBtn: findAll(modal, byClass("close-btn"))[0],
    status: findAll(modal, byClass("form-status"))[0],
  };
}

// ── AC-1：模态框骨架与取消关闭 ─────────────────────────────────────────

test("AC-1：模态框骨架（名称输入框 + 从 zip 导入按钮），× / 取消 / 遮罩都可关闭", () => {
  const rt = makeRuntime();
  const ui = openModal(rt);
  assert.ok(rt.body.childNodes.includes(ui.overlay), "遮罩已挂到 body");
  assert.ok(ui.overlay.className.split(/\s+/).includes("drawer-submodal-backdrop"));
  assert.ok(ui.modal.className.includes("modal-content"), "与现有弹窗同一 modal-content 骨架");
  assert.ok(findAll(ui.modal, byTag("H2")).some((h) => h.textContent === "新建项目"), "标题「新建项目」");
  assert.ok(ui.nameInput, "上方项目名输入框");
  assert.ok(ui.zipBtn, "「从 zip 文件导入」按钮");

  // 三条取消关闭路径：× / 取消按钮 / 点遮罩。
  ui.closeBtn.onclick();
  assert.equal(ui.overlay.removed, true, "× 关闭");
  const second = openModal(rt);
  second.cancelBtn.onclick();
  assert.equal(second.overlay.removed, true, "取消按钮关闭");
  const third = openModal(rt);
  third.overlay.onclick({ target: third.overlay });
  assert.equal(third.overlay.removed, true, "点遮罩关闭");
});

// ── AC-2：选 zip 预填 manifest.project，可改名后提交 ──────────────────

test("AC-2：选 zip → 预检预填包内项目名；改名后提交走导入接口（包体原始字节）", async () => {
  const rt = makeRuntime();
  const ui = openModal(rt);
  const file = { name: "project-src.zip" };
  ui.zipInput.files = [file]; // 模拟用户在文件选择器里选中了包

  await ui.zipInput.onchange();
  assert.equal(rt.calls.fetches[0].url, "/api/projects/import/preview", "先走只读预检");
  assert.equal(rt.calls.fetches[0].options.body, file, "预检包体是文件原始字节");
  assert.equal(ui.nameInput.value, "from-package", "项目名预填 manifest.project");
  assert.match(ui.status.textContent, /已载入/, "载入成功有状态提示");

  // 用户改名后提交：项目名走 query，包体仍是 zip 原始字节。
  ui.nameInput.value = "my-copy";
  await ui.createBtn.onclick();
  const importCall = rt.calls.fetches.find((c) => c.url.startsWith("/api/projects/import?"));
  assert.ok(importCall, "提交了导入接口");
  assert.ok(importCall.url.includes("name=my-copy"), "用户改的名生效");
  assert.equal(importCall.options.body, file);
  assert.deepEqual(rt.calls.expanded, ["my-copy"], "新项目已展开");
  assert.equal(rt.calls.refreshes, 1, "关闭后刷新");
  assert.equal(ui.overlay.removed, true, "成功后关闭弹窗");
});

test("AC-2：不选 zip → 走既有新建接口（JSON 项目名）", async () => {
  const rt = makeRuntime();
  const ui = openModal(rt);
  ui.nameInput.value = "plain";
  await ui.createBtn.onclick();
  const call = rt.calls.fetches.find((c) => c.url === "/api/projects");
  assert.ok(call, "走既有 POST /api/projects");
  assert.deepEqual(JSON.parse(call.options.body), { name: "plain" });
  assert.deepEqual(rt.calls.selected, [{ type: "conversation", project: "plain", id: "7" }], "新建后进入主会话");
});

test("AC-2：非法包预检失败 → 状态行显示后端文案，不预填、不导入", async () => {
  const rt = makeRuntime({ previewResponse: {
    ok: false,
    status: 400,
    json: async () => ({ error: "不是有效的 zip 文件：找不到 EOCD" }),
  } });
  const ui = openModal(rt);
  ui.zipInput.files = [{ name: "bad.zip" }];
  await ui.zipInput.onchange();
  assert.equal(ui.nameInput.value, "", "预检失败不预填项目名");
  assert.match(ui.status.textContent, /不是有效的 zip 文件/, "后端可读文案上屏");

  // 之后提交（即使填了名字）也不带包：预检失败的包没有被记住。
  ui.nameInput.value = "manual";
  await ui.createBtn.onclick();
  assert.ok(!rt.calls.fetches.some((c) => c.url.startsWith("/api/projects/import?")), "不会带着坏包导入");
});