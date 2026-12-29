// 票 #749（父 spec #747）：会话与 MCP token 重命名改为就地行内编辑。
//
// 覆盖（逐条对应 issue 的 AC-8）：
// - Enter 提交 payload：会话 POST /api/conversation/rename { conversationId, title }（trim 后）；
//   MCP token PATCH /api/mcp-tokens { id, name }。
// - Esc / blur 取消：恢复原标题文本、不发请求。
// - 空名（trim 后为空）：就地提示「名称不能为空」、不发请求、输入框保持可编辑。
// - 名称未变：不发请求。
// - 失败：就地提示服务端 error 文案（不弹 alert），恢复可编辑，可再次进入编辑。
//
// 做法沿用既有 seam：从拼接前端源码按函数名切片（sliceFunction），
// 在 new Function / vm 里配极简假 DOM 执行，不起网络/服务。
import test from "node:test";
import assert from "node:assert/strict";
import { loadFrontendSource, sliceFunction } from "./frontend-source.mjs";
import { setLocale, t } from "../web/js/i18n.js";

// 票 #733：文案走 t()；本文件断言口径是中文，统一切到 zh locale。
setLocale("zh");

const source = await loadFrontendSource();

/** 极简假 DOM：只提供行内编辑用到的接口（appendChild/replaceWith/remove/focus/select）。 */
function makeFakeDom() {
  const makeNode = (tag) => ({
    tagName: String(tag).toUpperCase(),
    className: "",
    textContent: "",
    type: "",
    value: "",
    placeholder: "",
    children: [],
    parentElement: null,
    appendChild(child) {
      child.parentElement = this;
      this.children.push(child);
      return child;
    },
    replaceWith(node) {
      if (!this.parentElement) return;
      const parent = this.parentElement;
      parent.children[parent.children.indexOf(this)] = node;
      this.parentElement = null;
      node.parentElement = parent;
    },
    remove() {
      if (!this.parentElement) return;
      this.parentElement.children = this.parentElement.children.filter((c) => c !== this);
      this.parentElement = null;
    },
    focus() { this.focused = true; },
    select() { this.selected = true; },
  });
  return { document: { createElement: makeNode }, makeNode };
}

const INLINE_SLICES = `
  ${sliceFunction(source, "el")}
  ${sliceFunction(source, "makeInlineRenameInput")}
  ${sliceFunction(source, "focusInlineRenameInput")}
`;

const press = (input, key) => input.onkeydown({ key, stopPropagation() {} });
const tick = () => new Promise((r) => setTimeout(r, 0));

// ── makeInlineRenameInput 本体语义（AC-1/AC-3/AC-4 的输入框契约） ──────────

test("行内输入框：Enter 提交 trim 后的值；提交后 settle，Esc/blur 不再触发", () => {
  const dom = makeFakeDom();
  const calls = { commit: [], cancel: 0, empty: 0 };
  const api = new Function("document", "calls", `
    ${INLINE_SLICES}
    const input = makeInlineRenameInput({
      value: "旧名", placeholder: "新名",
      onCommit: (v) => calls.commit.push(v),
      onCancel: () => { calls.cancel += 1; },
      onEmpty: () => { calls.empty += 1; },
    });
    return { input };
  `)(dom.document, calls);
  const { input } = api;
  assert.equal(input.className.includes("file-inline-input"), true, "外观复用 .file-inline-input（AC-7）");
  input.value = "  新名字  ";
  press(input, "Enter");
  assert.deepEqual(calls.commit, ["新名字"], "Enter 应提交 trim 后的值（AC-2）");
  press(input, "Escape");
  input.onblur();
  assert.equal(calls.cancel, 0, "提交后 settle，Esc/blur 不得再触发取消");
});

test("行内输入框：Esc 与 blur 都取消；keydown/click 阻止冒泡（不连带选中/关弹窗）", () => {
  const dom = makeFakeDom();
  const calls = { commit: [], cancel: 0, empty: 0 };
  const api = new Function("document", "calls", `
    ${INLINE_SLICES}
    const input = makeInlineRenameInput({
      value: "旧名", placeholder: "新名",
      onCommit: (v) => calls.commit.push(v),
      onCancel: () => { calls.cancel += 1; },
      onEmpty: () => { calls.empty += 1; },
    });
    return { input };
  `)(dom.document, calls);
  const { input } = api;
  let stops = 0;
  input.onkeydown({ key: "Escape", stopPropagation() { stops += 1; } });
  assert.equal(calls.cancel, 1, "Esc 取消一次（AC-3）");
  input.onblur();
  assert.equal(calls.cancel, 1, "Esc 后已 settle，blur 不重入");
  input.onkeydown({ key: "Enter", stopPropagation() { stops += 1; } });
  input.onclick({ stopPropagation() { stops += 1; } });
  assert.equal(stops, 3, "keydown / 后续 keydown / click 都阻止冒泡");
  assert.deepEqual(calls.commit, [], "cancel 后 settle，不再提交");
});

test("行内输入框：blur 单独也能取消（AC-3）", () => {
  const dom = makeFakeDom();
  const calls = { commit: [], cancel: 0, empty: 0 };
  const api = new Function("document", "calls", `
    ${INLINE_SLICES}
    const input = makeInlineRenameInput({
      value: "旧名", placeholder: "新名",
      onCommit: (v) => calls.commit.push(v),
      onCancel: () => { calls.cancel += 1; },
      onEmpty: () => { calls.empty += 1; },
    });
    return { input };
  `)(dom.document, calls);
  api.input.onblur();
  assert.equal(calls.cancel, 1, "blur 取消一次");
});

test("行内输入框：空名（trim 后为空）就地回调 onEmpty、不 settle，输入框保持可编辑", () => {
  const dom = makeFakeDom();
  const calls = { commit: [], cancel: 0, empty: 0 };
  const api = new Function("document", "calls", `
    ${INLINE_SLICES}
    const input = makeInlineRenameInput({
      value: "旧名", placeholder: "新名",
      onCommit: (v) => calls.commit.push(v),
      onCancel: () => { calls.cancel += 1; },
      onEmpty: () => { calls.empty += 1; },
    });
    return { input };
  `)(dom.document, calls);
  const { input } = api;
  input.value = "   ";
  press(input, "Enter");
  assert.equal(calls.empty, 1, "空名应触发 onEmpty（AC-4）");
  assert.deepEqual(calls.commit, [], "空名不得提交");
  // 未 settle：补上名字后 Enter 仍可提交。
  input.value = "新名字";
  press(input, "Enter");
  assert.deepEqual(calls.commit, ["新名字"], "空名后输入框保持可编辑，可继续提交");
});

// ── submitConversationRename：POST /api/conversation/rename（AC-2） ──────────

function buildSubmitRuntime(fetchImpl) {
  const calls = { refresh: 0 };
  const convHistoryCache = new Map([["proj\u0000x", { items: new Map() }]]);
  const api = new Function("fetchImpl", "convHistoryCache", "refresh", "t", `
    ${sliceFunction(source, "submitConversationRename").replace("function submitConversationRename(", "async function submitConversationRename(")}
    const fetch = (...args) => fetchImpl(...args);
    return { submitConversationRename };
  `)(fetchImpl, convHistoryCache, async () => { calls.refresh += 1; }, t);
  return { ...api, calls, convHistoryCache };
}

test("submitConversationRename：POST /api/conversation/rename，body { conversationId, title }；成功清历史缓存并 refresh", async () => {
  const seen = [];
  const rt = buildSubmitRuntime(async (url, init) => {
    seen.push([url, init]);
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  });
  const result = await rt.submitConversationRename({ id: 42 }, "新名字");
  assert.deepEqual(result, { ok: true });
  assert.equal(seen[0][0], "/api/conversation/rename", "端点不变（AC-9：不改后端 API）");
  assert.equal(seen[0][1].method, "POST");
  assert.deepEqual(JSON.parse(seen[0][1].body), { conversationId: 42, title: "新名字" }, "payload 不变（AC-2）");
  assert.equal(rt.calls.refresh, 1, "成功后应 refresh");
  assert.equal(rt.convHistoryCache.size, 0, "成功后应作废历史缓存（票 #167 口径保留）");
});

test("submitConversationRename：失败返回 { ok:false, error:服务端文案 }，不 refresh、不弹窗", async () => {
  const rt = buildSubmitRuntime(async () => ({
    ok: false, status: 400, json: async () => ({ error: "名称不合法" }),
  }));
  const result = await rt.submitConversationRename({ id: 42 }, "新名字");
  assert.deepEqual(result, { ok: false, error: "名称不合法" }, "失败应带回服务端 error 文案（AC-5）");
  assert.equal(rt.calls.refresh, 0, "失败不 refresh");
});

test("submitConversationRename：网络异常也归一为 { ok:false, error }", async () => {
  const rt = buildSubmitRuntime(async () => { throw new Error("network down"); });
  const result = await rt.submitConversationRename({ id: 42 }, "新名字");
  assert.deepEqual(result, { ok: false, error: "network down" });
});

// ── 会话列表 ✎：startTitleInlineEdit（AC-1～AC-5） ─────────────────────────

function buildSessionRuntime({ submitImpl = async () => ({ ok: true }) } = {}) {
  const dom = makeFakeDom();
  const submits = [];
  const api = new Function("document", "submits", "submitImpl", "t", `
    ${INLINE_SLICES}
    ${sliceFunction(source, "startTitleInlineEdit")}
    const conversationDisplayTitle = (conv) => conv.title;
    const submitConversationRename = (conv, value) => {
      submits.push([conv.id, value]);
      return submitImpl(conv, value);
    };
    const entry = {
      editing: false,
      conv: { id: 42, title: "旧名" },
      titleDiv: document.createElement("div"),
      titleText: document.createElement("span"),
      titleError: document.createElement("span"),
    };
    entry.titleText.textContent = "旧名";
    entry.titleDiv.appendChild(entry.titleText);
    entry.titleDiv.appendChild(entry.titleError);
    return { entry, startTitleInlineEdit };
  `)(dom.document, submits, submitImpl, t);
  return { ...api, submits, dom };
}

const titleInput = (entry) => entry.titleDiv.children.find((c) => c.className.includes("inline-rename-input")) ?? null;

test("会话列表 ✎：点 ✎ 就地换成输入框并自动聚焦全选；Enter 提交 trim 后的名字（AC-1/AC-2）", async () => {
  const rt = buildSessionRuntime();
  const { entry } = rt;
  rt.startTitleInlineEdit(entry);
  assert.equal(titleInput(entry), entry.titleDiv.children[0], "输入框应原地替换 .session-title-text");
  assert.equal(titleInput(entry).value, "旧名", "预填当前显示名");
  await tick();
  assert.equal(titleInput(entry).focused, true, "自动聚焦");
  assert.equal(titleInput(entry).selected, true, "自动全选");
  titleInput(entry).value = "  新名字  ";
  press(titleInput(entry), "Enter");
  assert.deepEqual(rt.submits, [[42, "新名字"]], "Enter 提交 trim 后的名字");
  await tick();
  assert.equal(titleInput(entry), null, "成功后退出编辑");
  assert.equal(entry.titleDiv.children[0], entry.titleText, "标题文本回到行内");
});

test("会话列表 ✎：Esc / blur 取消 —— 恢复原标题、不发请求、不改选中（AC-3）", async () => {
  for (const cancel of [
    (input) => press(input, "Escape"),
    (input) => input.onblur(),
  ]) {
    const rt = buildSessionRuntime();
    const { entry } = rt;
    rt.startTitleInlineEdit(entry);
    const input = titleInput(entry);
    input.value = "改成这个";
    cancel(input);
    assert.deepEqual(rt.submits, [], "取消不应发请求");
    assert.equal(titleInput(entry), null, "取消后恢复标题文本");
    assert.equal(entry.titleText.textContent, "旧名", "原标题不变");
    assert.equal(entry.editing, false);
  }
});

test("会话列表 ✎：空名就地提示、不发请求、输入框保持可编辑（AC-4）", async () => {
  const rt = buildSessionRuntime();
  const { entry } = rt;
  rt.startTitleInlineEdit(entry);
  const input = titleInput(entry);
  input.value = "   ";
  press(input, "Enter");
  assert.deepEqual(rt.submits, [], "空名不发请求");
  assert.equal(entry.titleError.textContent, "名称不能为空", "就地提示错误文案");
  assert.equal(titleInput(entry), input, "输入框保持可编辑");
});

test("会话列表 ✎：名称与当前显示名相同不发请求（AC-2）", async () => {
  const rt = buildSessionRuntime();
  const { entry } = rt;
  rt.startTitleInlineEdit(entry);
  const input = titleInput(entry);
  input.value = " 旧名 ";
  press(input, "Enter");
  assert.deepEqual(rt.submits, [], "名称未变不应发请求");
  assert.equal(titleInput(entry), null, "未变提交退出编辑");
});

test("会话列表 ✎：失败就地提示服务端文案并恢复可编辑，可再次点 ✎ 重试（AC-5）", async () => {
  let fail = true;
  const rt = buildSessionRuntime({
    submitImpl: async () => (fail ? { ok: false, error: "服务端拒绝" } : { ok: true }),
  });
  const { entry } = rt;
  rt.startTitleInlineEdit(entry);
  const input = titleInput(entry);
  input.value = "新名字";
  press(input, "Enter");
  await tick();
  assert.deepEqual(rt.submits, [[42, "新名字"]]);
  assert.equal(titleInput(entry), null, "失败后恢复标题文本");
  assert.equal(entry.titleError.textContent, "服务端拒绝", "失败就地提示服务端文案（不弹 alert）");
  // 重试：再次点 ✎ 进入编辑并提交成功。
  fail = false;
  entry.conv.title = "旧名";
  rt.startTitleInlineEdit(entry);
  assert.ok(titleInput(entry), "失败后可再次进入编辑");
  const retry = titleInput(entry);
  assert.equal(entry.titleError.textContent, "", "重新进入编辑时清掉旧错误");
  retry.value = "新名字";
  press(retry, "Enter");
  await tick();
  assert.deepEqual(rt.submits, [[42, "新名字"], [42, "新名字"]], "重试正常提交");
});

// ── MCP token ✎：startTokenRename（AC-6） ─────────────────────────────────

function buildTokenRuntime(fetchImpl) {
  const dom = makeFakeDom();
  const api = new Function("document", "fetchImpl", "t", `
    ${INLINE_SLICES}
    ${sliceFunction(source, "startTokenRename")}
    const fetch = (...args) => fetchImpl(...args);
    const token = { id: 9, name: "旧名" };
    const nameSpan = document.createElement("span");
    nameSpan.textContent = "旧名";
    const errorSlot = document.createElement("span");
    const main = document.createElement("div");
    main.appendChild(nameSpan);
    main.appendChild(errorSlot);
    const state = { settled: 0, renamed: 0 };
    startTokenRename(token, nameSpan, errorSlot,
      () => { state.settled += 1; },
      async () => { state.renamed += 1; });
    return { nameSpan, errorSlot, main, state };
  `)(dom.document, fetchImpl, t);
  return { ...api, dom };
}

const tokenInput = (main) => main.children.find((c) => c.className.includes("inline-rename-input")) ?? null;

test("MCP token ✎：就地输入框，Enter 提交 PATCH /api/mcp-tokens { id, name }（AC-6/AC-2）", async () => {
  const seen = [];
  const rt = buildTokenRuntime(async (url, init) => {
    seen.push([url, init]);
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  });
  assert.equal(tokenInput(rt.main), rt.main.children[0], "名称就地变为输入框");
  const input = tokenInput(rt.main);
  input.value = "  新名  ";
  press(input, "Enter");
  await tick();
  assert.equal(seen.length, 1, "应发一次请求");
  assert.equal(seen[0][0], "/api/mcp-tokens", "端点不变（AC-6/AC-9）");
  assert.equal(seen[0][1].method, "PATCH");
  assert.deepEqual(JSON.parse(seen[0][1].body), { id: 9, name: "新名" }, "payload 不变（AC-6）");
  assert.equal(rt.state.renamed, 1, "成功后重绘列表");
  assert.equal(tokenInput(rt.main), null, "成功后退出编辑");
  assert.equal(rt.main.children[0], rt.nameSpan, "名称文本回到行内");
});

test("MCP token ✎：Esc / blur 取消、空名就地提示、名称未变 —— 都不发请求（AC-6/AC-3/AC-4）", async () => {
  let fetchCount = 0;
  const okResponse = async () => { fetchCount += 1; return { ok: true, status: 200, json: async () => ({}) }; };
  {
    const rt = buildTokenRuntime(okResponse);
    press(tokenInput(rt.main), "Escape");
    assert.equal(fetchCount, 0, "Esc 取消不发请求");
    assert.equal(tokenInput(rt.main), null, "Esc 后恢复名称");
  }
  {
    const rt = buildTokenRuntime(okResponse);
    tokenInput(rt.main).onblur();
    assert.equal(fetchCount, 0, "blur 取消不发请求");
    assert.equal(tokenInput(rt.main), null, "blur 后恢复名称");
  }
  {
    const rt = buildTokenRuntime(okResponse);
    const input = tokenInput(rt.main);
    input.value = "  ";
    press(input, "Enter");
    assert.equal(fetchCount, 0, "空名不发请求");
    assert.equal(rt.errorSlot.textContent, "名称不能为空", "空名就地提示");
    assert.equal(tokenInput(rt.main), input, "空名时输入框保持可编辑");
  }
  {
    const rt = buildTokenRuntime(okResponse);
    const input = tokenInput(rt.main);
    input.value = "旧名";
    press(input, "Enter");
    await tick();
    assert.equal(fetchCount, 0, "名称未变不发请求");
    assert.equal(tokenInput(rt.main), null, "未变提交退出编辑");
  }
});

test("MCP token ✎：失败就地提示服务端 error 文案并恢复可编辑（AC-5 同口径）", async () => {
  const rt = buildTokenRuntime(async () => ({
    ok: false, status: 400, json: async () => ({ error: "名称已存在" }),
  }));
  const input = tokenInput(rt.main);
  input.value = "新名";
  press(input, "Enter");
  await tick();
  assert.equal(tokenInput(rt.main), null, "失败后恢复名称文本");
  assert.equal(rt.errorSlot.textContent, "名称已存在", "失败就地提示服务端文案");
  assert.equal(rt.state.renamed, 0, "失败不触发重绘");
});

test("MCP token ✎：网络异常归一为就地提示，不留未处理 rejection", async () => {
  const rt = buildTokenRuntime(async () => { throw new Error("network down"); });
  const input = tokenInput(rt.main);
  input.value = "新名";
  press(input, "Enter");
  await tick();
  assert.equal(rt.errorSlot.textContent, "network down", "网络异常就地提示");
  assert.equal(tokenInput(rt.main), null, "异常后恢复名称文本");
});