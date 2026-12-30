// 票 #473：设置类弹窗防重入（AC-1）+ 点击即 loading 反馈（AC-2）+
// 耗时按钮 disable（AC-3）+ 关掉后可再开（AC-1）回归测试。
//
// 沿用既有 seam（同 conversation-select-entry / prompt-modal 口径）：
// 从前端源码按函数名切出真实实现（逐字），用 new Function 搭最小求值环境，
// 配最小 DOM 垫片；modal-guard.js 是纯模块，直接 import 测语义。
import test from "node:test";
import assert from "node:assert/strict";
import { loadFrontendSource, sliceFunction } from "./frontend-source.mjs";
import { claimModal, isModalActive, releaseModal } from "../web/js/modal-guard.js";
import { setLocale, t } from "../web/js/i18n.js";

// 票 #733：界面文案已迁移到 i18n 字典；本文件断言口径仍是中文，
// 统一切到 zh locale，并把 t 注入全局（new Function 切片代码在全局作用域求值）。
setLocale("zh");
globalThis.t = t;

const source = await loadFrontendSource();

/** 切一个顶层函数源码；sliceFunction 从 "function" 起切，async 函数需补回前缀。 */
function sliceFn(name, { async: isAsync = false } = {}) {
  const body = sliceFunction(source, name);
  if (!isAsync) return body;
  assert.ok(source.includes(`async function ${name}(`), `${name} 应为 async 函数`);
  return `async ${body}`;
}

/** 切一个顶层 `const NAME = ...;` 单行声明。 */
function sliceConst(name) {
  const re = new RegExp(`^(?:export )?const ${name} = [^\\n]*?;`, "m");
  const match = re.exec(source);
  assert.ok(match, `前端源码里找不到常量 ${name}`);
  return match[0].replace(/^export /, "");
}

// ── 最小 DOM 垫片（只覆盖本票切片函数用到的部分） ──────────────────────────
function createFakeDom() {
  class FakeNode {
    constructor(kind) {
      this.kind = kind; // "element" | "text"
      this.childNodes = [];
      this.parentNode = null;
      this.className = "";
      this.dataset = {};
      this.style = {};
      this._text = "";
      this._attrs = {};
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
    insertBefore(node, ref) {
      if (node.parentNode) node.parentNode.removeChild(node);
      node.parentNode = this;
      const i = ref ? this.childNodes.indexOf(ref) : -1;
      if (i >= 0) this.childNodes.splice(i, 0, node);
      else this.childNodes.push(node);
      return node;
    }
    remove() { if (this.parentNode) this.parentNode.removeChild(this); }
    setAttribute(name, value) { this._attrs[name] = String(value); }
    focus() {}
    select() {}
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
  return { document };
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

/** 深度找 textContent 恰好等于某文案的全部元素（定位按钮用）。 */
function findByText(root, text) {
  const out = [];
  const walk = (node) => {
    for (const c of node.childNodes) {
      if (c.kind === "element" && c.textContent === text) out.push(c);
      walk(c);
    }
  };
  walk(root);
  return out;
}

// ── 三个求值环境（真实实现逐字切片，依赖以参数注入） ────────────────────────

/** settings.js：openEditorWithSkeleton / createModalSkeleton / directAgentRow。 */
function makeSettingsRuntime() {
  const { document } = createFakeDom();
  const runtime = new Function(
    "document", "claimModal", "releaseModal",
    `
    ${sliceFn("el")}
    ${sliceConst("DEFAULT_ICONS")}
    ${sliceFn("createModalSkeleton")}
    ${sliceFn("openEditorWithSkeleton", { async: true })}
    ${sliceFn("directAgentRow")}
    return { openEditorWithSkeleton, createModalSkeleton, directAgentRow };
    `,
  )(document, claimModal, releaseModal);
  return { ...runtime, document };
}

/** tree.js：openIconPicker（图标数据常量是纯数据，垫片里给最小替身）。 */
function makeTreeRuntime() {
  const { document } = createFakeDom();
  const calls = { render: 0 };
  // 票 #751 AC-6：图标保存失败提示改走 uiAlert，注入异步 stub。
  const runtime = new Function(
    "document", "claimModal", "releaseModal", "uiAlert", "render",
    `
    ${sliceFn("el")}
    const ICON_EMOJI_GROUPS = [["常用", ["📁", "🤖"]]];
    const ICON_MAX_POINTS = 8;
    ${sliceFn("openIconPicker")}
    return { openIconPicker };
    `,
  )(document, claimModal, releaseModal, async () => {}, () => { calls.render += 1; });
  return { ...runtime, document, calls };
}

/** reports.js：openReportGroupEditor。 */
function makeReportsRuntime({ respond, confirmOk = true }) {
  const { document } = createFakeDom();
  const calls = { render: 0, invalidate: 0, alerts: [] };
  // 票 #751 AC-6：已公开链接等一次性提示改走 uiAlert，注入异步 stub（断言口径不变）。
  const runtime = new Function(
    "document", "fetch", "uiConfirm", "uiAlert", "render",
    "invalidateReportCaches", "expandedReportGroups", "claimModal", "releaseModal",
    `
    ${sliceFn("el")}
    ${sliceFn("openReportGroupEditor")}
    return { openReportGroupEditor };
    `,
  )(
    document, respond, async () => confirmOk, (opts) => calls.alerts.push(String(opts?.message ?? "")),
    () => { calls.render += 1; }, () => { calls.invalidate += 1; }, new Set(),
    claimModal, releaseModal,
  );
  return { ...runtime, document, calls };
}

// ── AC-1：登记本身的语义 ────────────────────────────────────────────────

test("AC-1：claim/release 语义（占用中忽略、不同入口互不影响、关掉可再开、释放幂等）", () => {
  const key = "t:guard";
  releaseModal(key);
  assert.equal(claimModal(key), true, "首次点击占用成功");
  assert.equal(isModalActive(key), true);
  assert.equal(claimModal(key), false, "占用期间重复点击被忽略");
  assert.equal(claimModal("t:guard-other"), true, "不同入口互不影响");
  releaseModal(key);
  assert.equal(claimModal(key), true, "释放后可再次打开");
  releaseModal(key);
  releaseModal(key); // 幂等：重复释放不炸
  releaseModal("t:guard-other");
});

// ── AC-1 + AC-2：async 编辑器入口（openAssistantEditor / openAgentEditor 的共用 seam） ──

test("AC-1/AC-2：pending 期间重复点击被忽略，点击后立刻有 loading 占位", async () => {
  const rt = makeSettingsRuntime();
  let loadCalls = 0;
  let resolveLoad = null;
  const load = (host) => {
    loadCalls += 1;
    return new Promise((resolve) => {
      resolveLoad = () => resolve(host.isAbandoned() ? null : "shell");
    });
  };
  const first = rt.openEditorWithSkeleton({ key: "t:editor", title: "T", load });
  // AC-2：不等数据 —— 点击后 body 上立刻挂出带「加载中…」的骨架。
  const overlays = rt.document.body.childNodes.filter((n) => String(n.className).includes("drawer-submodal-backdrop"));
  assert.equal(overlays.length, 1, "点击后应立刻有一个骨架 overlay");
  assert.ok(overlays[0].textContent.includes("加载中…"), "骨架应含「加载中…」占位");
  // AC-1：pending 期间重复点击直接被忽略（不再走第二个 async 流程）。
  const second = await rt.openEditorWithSkeleton({ key: "t:editor", title: "T", load });
  assert.equal(second, null, "重复点击返回 null（被忽略）");
  assert.equal(loadCalls, 1, "重复点击不得触发第二次 load");
  // 数据回来：骨架移除，返回真实弹窗结果。
  resolveLoad();
  assert.equal(await first, "shell");
  assert.equal(rt.document.body.childNodes.length, 0, "真实弹窗打开后骨架应被移除");
});

test("AC-1：取消骨架后入口释放（可再开），迟到的数据不再弹窗", async () => {
  const rt = makeSettingsRuntime();
  let resolveLoad = null;
  const first = rt.openEditorWithSkeleton({
    key: "t:editor2",
    title: "T",
    load: (host) => new Promise((resolve) => {
      resolveLoad = () => resolve(host.isAbandoned() ? null : "shell");
    }),
  });
  // 用户点骨架上的 × 取消等待。
  const closeBtn = findAll(rt.document.body, "close-btn")[0];
  assert.ok(closeBtn, "骨架应有关闭按钮");
  closeBtn.onclick();
  assert.equal(rt.document.body.childNodes.length, 0, "取消后骨架移除");
  // 入口立即释放：第二次点击可以重新打开（不锁死）。
  const second = await rt.openEditorWithSkeleton({
    key: "t:editor2",
    title: "T",
    load: async (host) => (host.isAbandoned() ? null : "shell2"),
  });
  assert.equal(second, "shell2", "取消后可重新打开");
  // 第一次流程的迟到数据：被 isAbandoned 短路，不再弹窗。
  resolveLoad();
  assert.equal(await first, null, "迟到的数据不弹第二个窗");
  // 说明：seam 测试里 load 只返回结果、不挂真实 overlay，真实弹窗由
  // openSectionedModal 在 build* 里挂（骨架路径已由上面两个用例覆盖）。
  assert.equal(findAll(rt.document.body, "drawer-submodal-backdrop").length, 0,
    "两个流程的骨架都已移除，无残留 overlay");
});

test("AC-1：load 抛错时骨架移除且入口释放（不锁死，可再开）", async () => {
  const rt = makeSettingsRuntime();
  await assert.rejects(
    rt.openEditorWithSkeleton({
      key: "t:editor3",
      title: "T",
      load: async () => { throw new Error("boom"); },
    }),
    /boom/,
  );
  assert.equal(rt.document.body.childNodes.length, 0, "抛错后骨架移除");
  assert.equal(claimModal("t:editor3"), true, "失败后入口已释放，可再开");
  releaseModal("t:editor3");
});

// ── AC-1：同步入口（弹窗立即出现，但已打开期间重复点击同样忽略） ──────────────

test("AC-1：openIconPicker 重复点击只弹一个 overlay；关闭后可再开", () => {
  const rt = makeTreeRuntime();
  const opts = { title: "T·icon", current: null, onPick: async () => {} };
  rt.openIconPicker(opts);
  rt.openIconPicker(opts);
  assert.equal(rt.document.body.childNodes.length, 1, "重复点击不叠第二个 overlay");
  // 点「关闭」→ 释放入口。
  const closeBtn = findByText(rt.document.body, "关闭")[0];
  assert.ok(closeBtn, "应有「关闭」按钮");
  closeBtn.onclick();
  assert.equal(rt.document.body.childNodes.length, 0, "关闭后 overlay 移除");
  // 关掉后可再开（不锁死）。
  rt.openIconPicker(opts);
  assert.equal(rt.document.body.childNodes.length, 1, "关闭后可再次打开");
  // 清理：Esc 路径同样释放入口。
  const input = findAll(rt.document.body, "icon-picker-input")[0];
  input.onkeydown({ key: "Escape" });
  assert.equal(rt.document.body.childNodes.length, 0);
});

// ── AC-3：耗时按钮 disable + 文案变化（代表操作 1：删除直属 Agent） ─────────

test("AC-3：直属 Agent 删除按钮在请求在途期间 disable + 文案变化，完成后恢复", async () => {
  const rt = makeSettingsRuntime();
  let resolveDel = null;
  const row = rt.directAgentRow({
    agent: { name: "a1", icon: null },
    tag: "项目",
    meta: null,
    readOnly: false,
    onEdit: null,
    onDelete: () => new Promise((resolve) => { resolveDel = resolve; }),
  });
  const remove = findAll(row, "drawer-danger")[0];
  assert.ok(remove, "行内应有删除按钮");
  assert.equal(remove.disabled, false);
  const pending = remove.onclick();
  assert.equal(remove.disabled, true, "在途期间按钮 disable");
  assert.equal(remove.textContent, "删除中…", "在途期间文案变化");
  resolveDel();
  await pending;
  assert.equal(remove.disabled, false, "完成后恢复可用");
  assert.equal(remove.textContent, "删除");
});

test("AC-3：locked Agent 的删除按钮保持 disable", () => {
  const rt = makeSettingsRuntime();
  const row = rt.directAgentRow({
    agent: { name: "a", icon: null, locked: true },
    tag: "项目",
    meta: null,
    readOnly: false,
    onEdit: null,
    onDelete: async () => {},
  });
  const remove = findAll(row, "drawer-danger")[0];
  assert.equal(remove.disabled, true, "locked Agent 删除按钮不可点");
});

// ── AC-1 + AC-3：报告组编辑器（代表操作 2：删除报告组） ─────────────────────

test("AC-1：openReportGroupEditor 重复点击只弹一个 overlay；取消后可再开", () => {
  const rt = makeReportsRuntime({ respond: async () => ({ ok: true, json: async () => ({}) }) });
  rt.openReportGroupEditor({ project: "p", group: null });
  rt.openReportGroupEditor({ project: "p", group: null });
  assert.equal(rt.document.body.childNodes.length, 1, "重复点击不叠第二个 overlay");
  const cancelBtn = findByText(rt.document.body, "取消")[0];
  cancelBtn.onclick();
  assert.equal(rt.document.body.childNodes.length, 0, "取消后 overlay 移除");
  rt.openReportGroupEditor({ project: "p", group: null });
  assert.equal(rt.document.body.childNodes.length, 1, "取消后可再次打开");
});

test("AC-3：删除报告组按钮在途 disable + 文案变化；成功关窗，失败恢复可点", async () => {
  const group = { name: "g1", slug: "g1", reportCount: 2, retentionDays: 30, visibility: "private" };
  // 成功路径：请求在途 → 按钮 disable；resolve 后弹窗关闭。
  let resolveDel = null;
  const rt = makeReportsRuntime({
    respond: () => new Promise((resolve) => {
      resolveDel = () => resolve({ ok: true, json: async () => ({}) });
    }),
  });
  rt.openReportGroupEditor({ project: "p", group });
  const removeBtn = findByText(rt.document.body, "删除报告组")[0];
  assert.ok(removeBtn, "编辑态应有「删除报告组」按钮");
  const pending = removeBtn.onclick();
  // 票 #750：删除前先过 uiConfirm 异步弹窗，确认后的 disable/fetch 落在微任务之后。
  await new Promise((r) => setImmediate(r));
  assert.equal(removeBtn.disabled, true, "在途期间按钮 disable");
  assert.equal(removeBtn.textContent, "删除中…", "在途期间文案变化");
  resolveDel();
  await pending;
  assert.equal(rt.document.body.childNodes.length, 0, "删除成功后弹窗关闭（入口释放）");
  // 失败路径：文案与可用态恢复，弹窗保持打开。
  const rt2 = makeReportsRuntime({
    respond: async () => ({ ok: false, json: async () => ({ error: "nope" }) }),
  });
  rt2.openReportGroupEditor({ project: "p", group });
  const remove2 = findByText(rt2.document.body, "删除报告组")[0];
  await remove2.onclick();
  assert.equal(remove2.disabled, false, "失败后恢复可点");
  assert.equal(remove2.textContent, "删除报告组", "失败后文案还原");
  assert.equal(rt2.document.body.childNodes.length, 1, "失败时弹窗保持打开");
});