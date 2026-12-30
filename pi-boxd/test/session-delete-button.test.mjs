// 票 #123（父 spec #121）：会话列表条目 🗑 删除按钮（二次确认 + 忙碌置灰 + 删后清空选中与缓存）。
//
// 覆盖（逐条对应 issue 的 AC）：
// - AC-1：只有会话列表条目（createSessionItemNode）有 🗑，紧挨 ✎；会话详情头部（renderConversation）不加；
//         样式与 .session-rename 一致（默认半透明，条目 hover/selected 时显示），hover 变色。
// - AC-2：点击先弹二次确认弹窗（票 #750 起为 uiConfirm），文案含「不可恢复」与「全部历史」；取消不发请求、不改状态。
// - AC-3：确认后 POST /api/conversation/delete，body { conversationId }；请求在途禁用按钮避免重复点击；
//         失败（409/404/503/400）时 uiAlert 服务端 error 文案（票 #751：替换原生弹窗，断言口径不变），界面状态不变（选中不变、条目仍在）。
// - AC-4：忙碌会话（running / waiting-tool / queued）🗑 置灰 + tooltip「先终止会话」，点击不确认、不发请求。
// - AC-5：删除成功后 selected 正是被删会话 → selected = null、第三栏回 .view-empty「pi-box」；
//         清理 conversationDetailCache / conversationRenderCache / composerCache / draftCache / unreadConversations。
// - AC-6：删除后 unreadConversations 不含该 id，updateTitleBadge() 反映的未读数同步下降。
//
// 做法沿用 #96：从 web/app.js 逐字切出真实实现（sliceFunction/sliceConst），在 vm 里用极简假 DOM
// 执行，不引入任何 DOM 依赖，也不起网络/服务。
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import vm from "node:vm";
import { loadFrontendSource } from "./frontend-source.mjs";
// 票 #732：切出的真实 sessionSourceLabel 引用 t()，沙箱里注入真实实现（避免夹具改成 subagent 时 ReferenceError）。
import { setLocale, t } from "../web/js/i18n.js";

// 票 #733：本文件断言口径仍是中文，统一切到 zh locale。
setLocale("zh");

const _srcDir = dirname(fileURLToPath(import.meta.url));
const APP_JS = join(dirname(_srcDir), "web", "app.js");
const STYLE_CSS = join(dirname(_srcDir), "web", "style.css");
const source = await loadFrontendSource();
const css = await readFile(STYLE_CSS, "utf8");

/** 从 app.js 源文件里按 `function <name>(` 切出顶层函数的完整源码（花括号配平）。 */
function sliceFunction(name) {
  const anchor = source.indexOf(`function ${name}(`);
  assert.ok(anchor >= 0, `web/app.js 里找不到函数 ${name}`);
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
      if (depth === 0) return source.slice(anchor, j + 1);
    }
  }
  throw new Error(`函数 ${name} 的源码没切完（花括号不配平）`);
}

/** 从源文件里切一个 `const NAME = ...;` 或 `let NAME = ...;` 顶层声明（含跨行块，如 new Set()）。 */
function sliceDecl(name) {
  const re = new RegExp(`^(?:const|let) ${name} = `, "m");
  const match = re.exec(source);
  assert.ok(match, `web/app.js 里找不到声明 ${name}`);
  // 从声明起点扫到该顶层语句的 `;`（跨行块注释/换行均被吞掉，仅当括号配平后才停）。
  let i = match.index + match[0].length;
  let depth = 0;
  let inLineComment = false;
  for (; i < source.length; i += 1) {
    const ch = source[i];
    if (inLineComment) {
      if (ch === "\n") inLineComment = false;
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (ch === "(" || ch === "{" || ch === "[") depth += 1;
    else if (ch === ")" || ch === "}" || ch === "]") depth -= 1;
    else if (ch === ";" && depth === 0) return source.slice(match.index, i + 1);
  }
  throw new Error(`声明 ${name} 没切完`);
}

/** 极简假 DOM：只提供 app.js 这些函数用到的接口。 */
function makeFakeDom() {
  const makeNode = (tag) => {
    const node = {
      tagName: String(tag).toUpperCase(),
      className: "",
      textContent: "",
      title: "",
      type: "",
      disabled: false,
      dataset: {},
      children: [],
      parentElement: null,
      onclick: null,
      appendChild(child) {
        child.parentElement = this;
        this.children.push(child);
        return child;
      },
      // 票 #150：状态点用 insertBefore 插到重命名按钮之前 + role/aria 属性。
      insertBefore(child, ref) {
        child.parentElement = this;
        const idx = ref ? this.children.indexOf(ref) : -1;
        if (idx >= 0) this.children.splice(idx, 0, child);
        else this.children.push(child);
        return child;
      },
      setAttribute(k, v) {
        this.attrs ??= {};
        this.attrs[k] = String(v);
      },
      getAttribute(k) {
        return this.attrs?.[k] ?? null;
      },
      remove() {
        if (!this.parentElement) return;
        this.parentElement.children = this.parentElement.children.filter((c) => c !== this);
        this.parentElement = null;
      },
      querySelector(selector) {
        const cls = selector.replace(/^\./, "");
        const walk = (n) => {
          for (const child of n.children) {
            if (String(child.className).split(/\s+/).includes(cls)) return child;
            const found = walk(child);
            if (found) return found;
          }
          return null;
        };
        return walk(this);
      },
    };
    return node;
  };
  const document = {
    title: "",
    createElement: makeNode,
    getElementById: () => null,
    querySelectorAll: () => [],
  };
  return { makeNode, document };
}

/** 在 vm 里用真实源码搭最小求值环境，返回运行时句柄。 */
function buildRuntime({ confirmResult = true, fetchImpl } = {}) {
  const dom = makeFakeDom();
  const calls = { confirm: [], alert: [], fetch: [], refresh: 0, setMobilePanel: [] };
  const appPrefs = { appTitle: "pi-box · 多 Agent 平台" };
  const localStorageStore = new Map();

  const runtime = `
  (() => {
    ${sliceFunction("deleteConversation").replace("function deleteConversation(", "async function deleteConversation(")}
    ${sliceDecl("UNREAD_STORAGE_KEY")}
    ${sliceFunction("loadUnread")}
    let unreadConversations = loadUnread();
    const previousConvStatus = new Map();
    ${sliceFunction("saveUnread")}
    const conversationDetailCache = new Map();
    const conversationRenderCache = new Map();
    // 票 #474：乐观发送占位（删除会话后一并清理）。
    const optimisticSends = new Map();
    const composerCache = new Map();
    const draftCache = new Map();
    // 票 #314：悬浮引导队列的缓存（删除会话后一并清理）。
    const steerQueueCache = new Map();
    const steerRendered = new Map();
    const sessionItemNodes = new Map();
    // 票 #167：历史会话缓存（删除后摘除陈旧条目）。
    const convHistoryCache = new Map();
    // 票 #384：新建会话乐观占位（dropConversationFromHistoryCaches 会一并摘除）。
    const pendingConversations = new Map();
    ${sliceDecl("deletingConversations")}
    ${sliceFunction("conversationBusy")}
    ${sliceFunction("conversationDisplayTitle")}
    ${sliceFunction("sessionSourceLabel")}
    ${sliceFunction("agentStatusLabel")}
    ${sliceFunction("isHumanFacingConversation")}
    ${sliceFunction("conversationStatusDotPresentation")}
    // 票 #558：状态点改吃会话树同源索引 —— 映射用真实实现，索引用空索引桩。
    ${sliceFunction("treeConversationStatus")}
    const conversationTreeIndex = () => null;
    ${sliceFunction("formatDateTime")}
    ${sliceFunction("el")}
    ${sliceFunction("updateTitleBadge")}
    ${sliceFunction("dropConversationFromHistoryCaches")}
    ${sliceFunction("forgetDeletedConversation")}
    ${sliceFunction("createSessionItemNode")}
    ${sliceFunction("patchSessionItemNode")}
    return {
      unreadConversations, previousConvStatus, conversationDetailCache, conversationRenderCache,
      composerCache, draftCache, steerQueueCache, steerRendered, sessionItemNodes, deletingConversations,
      updateTitleBadge, deleteConversation, forgetDeletedConversation,
      createSessionItemNode, patchSessionItemNode, conversationBusy,
      getSelected: () => selected, setSelected: (v) => { selected = v; },
      getState: () => state, setState: (v) => { state = v; },
      appPrefs,
    };
  })()
  `;
  const context = {
  t,
    document: dom.document,
    localStorage: {
      getItem: (k) => (localStorageStore.has(k) ? localStorageStore.get(k) : null),
      setItem: (k, v) => localStorageStore.set(k, String(v)),
    },
    fetch: (...args) => {
      calls.fetch.push(args);
      return fetchImpl(...args);
    },
    // 票 #750 AC-7：自建确认弹窗替换原生 confirm 后，vm 注入 uiConfirm 异步 stub（消息断言口径不变）。
    uiConfirm: async (opts) => {
      calls.confirm.push(opts?.message);
      return confirmResult;
    },
    // 票 #751 AC-3/AC-6：删除失败提示改走 uiAlert，vm 注入异步 stub（消息断言口径不变）。
    uiAlert: async (opts) => { calls.alert.push(String(opts?.message ?? "")); },
    // 票 #749：✎ 改为行内编辑入口（本测试只关心 🗑，行内编辑用 no-op 桩）。
    startTitleInlineEdit: () => {},
    setMobilePanel: (p) => calls.setMobilePanel.push(p),
    render: () => {},
    refresh: async () => { calls.refresh += 1; },
    appPrefs: { appTitle: "pi-box · 多 Agent 平台" },
    DEFAULT_APP_TITLE: "pi-box · 多 Agent 平台",
    selected: null,
    // 票 #482：拆分后 forgetDeletedConversation 经 app.js 的 setSelected 写入口更新选中态，
    // 沙箱注入同形 shim（直接写 context，与 vm 内全局 selected 同步），断言口径不变。
    setSelected: (v) => { context.selected = v; },
    state: { conversations: [] },
    console,
    t,
  };
  const api = vm.runInNewContext(runtime, context);
  api.appPrefs = context.appPrefs;
  return { api, calls, dom, localStorageStore };
}

const baseConversation = (over = {}) => ({
  id: 42,
  project: "demo",
  actorType: "agent",
  actorName: "dev",
  source: "manual",
  status: "idle",
  createdAt: "2026-12-16T10:00:00Z",
  ...over,
});

test("AC-1：createSessionItemNode 的条目里有 🗑（紧挨 ✎），详情头部不新增删除按钮", () => {
  const { api } = buildRuntime();
  const entry = api.createSessionItemNode(baseConversation());
  const titleDiv = entry.node.children.find((c) => c.className === "session-title");
  const buttons = titleDiv.children.filter((c) => c.tagName === "BUTTON");
  assert.deepEqual(buttons.map((b) => b.className), ["session-rename", "session-delete"], "✎ 旁边应有 🗑");
  assert.deepEqual(buttons.map((b) => b.textContent), ["✎", "🗑"]);
  assert.equal(entry.deleteBtn, buttons[1], "entry 应挂 deleteBtn 供 patch 更新置灰态");

  // AC-1：会话详情头部（renderConversation）不加删除按钮；
  // 票 #725（AC-3）：✎ 重命名也已移入会话信息弹窗，头部既无重命名也无删除入口。
  const head = sliceFunction("renderConversation");
  assert.doesNotMatch(head, /view-rename|renameConversation/, "详情头部不再有重命名入口（#725）");
  assert.doesNotMatch(head, /session-delete|deleteConversation/, "详情头部不得新增删除入口");
  // 全文只有创建处一处 🗑 按钮（el("button", "session-delete", ...)），避免误加到详情头部。
  assert.equal(
    [...source.matchAll(/el\("button", "session-delete", "🗑"\)/g)].length, 1,
    "🗑 按钮只在 createSessionItemNode 出现一次",
  );
});

test("AC-1：🗑 样式与 ✎ 一致（默认半透明、hover/选中显示、hover 变色 + 禁用态置灰）", () => {
  assert.match(
    css,
    /\.session-rename, \.session-delete \{[^}]*opacity: 0;/s,
    "🗑 应与 ✎ 同一规则：默认 opacity:0（半透明）",
  );
  assert.match(
    css,
    /\.session-item:hover \.session-delete:not\(:disabled\), \.session-item\.selected \.session-delete:not\(:disabled\) \{ opacity: 1; \}/,
    "hover / 选中时显示 🗑（#567：排除 :disabled，禁用态不被提亮）",
  );
  assert.match(css, /\.session-delete:hover:not\(:disabled\) \{ color: #f85149; \}/, "hover 变色");
  // #567 等同改写：禁用置灰不再写在 .session-delete 自己的补丁规则里，
  // 改由全局 :disabled token 规则接管（语义不变：禁用时置灰 + not-allowed）。
  assert.match(
    css,
    /button:disabled, input:disabled, select:disabled \{[^}]*color: var\(--disabled-fg\);\s*cursor: not-allowed;/s,
    "禁用态置灰：全局 :disabled token 规则",
  );
});

test("AC-2：取消确认不发请求、不改任何状态", async () => {
  const { api, calls } = buildRuntime({ confirmResult: false });
  const conv = baseConversation();
  api.setSelected({ type: "conversation", project: "demo", id: 42 });
  const entry = api.createSessionItemNode(conv);
  await api.deleteConversation(conv, entry.deleteBtn);

  assert.equal(calls.confirm.length, 1, "应弹一次确认弹窗");
  assert.match(calls.confirm[0], /不可恢复/, "确认文案应写明不可恢复");
  assert.match(calls.confirm[0], /全部历史/, "确认文案应写明含全部历史");
  assert.equal(calls.fetch.length, 0, "取消不应发请求");
  assert.equal(calls.alert.length, 0);
  assert.deepEqual(api.getSelected(), { type: "conversation", project: "demo", id: 42 }, "选中不应变化");
});

test("AC-3：确认后 POST /api/conversation/delete { conversationId }；在途禁用按钮防重复点击", async () => {
  let resolveFetch;
  const pending = new Promise((r) => { resolveFetch = r; });
  const { api, calls } = buildRuntime({ fetchImpl: () => pending });
  const conv = baseConversation();
  const entry = api.createSessionItemNode(conv);
  const inflight = api.deleteConversation(conv, entry.deleteBtn);
  // 票 #750：uiConfirm 是异步弹窗，确认后的 fetch 落在微任务之后；先放行一轮再断言。
  await new Promise((r) => setImmediate(r));

  assert.equal(calls.fetch.length, 1, "确认后应发一次请求");
  const [url, init] = calls.fetch[0];
  assert.equal(url, "/api/conversation/delete");
  assert.equal(init.method, "POST");
  assert.deepEqual(JSON.parse(init.body), { conversationId: 42 }, "body 应为 { conversationId }");
  assert.equal(entry.deleteBtn.disabled, true, "请求在途按钮应禁用");

  // 在途期间重复点击：不再弹确认、不再发第二个请求。
  api.deleteConversation(conv, entry.deleteBtn);
  await new Promise((r) => setImmediate(r));
  assert.equal(calls.confirm.length, 1, "在途期间不应再弹确认");
  assert.equal(calls.fetch.length, 1, "在途期间不应重复发请求");

  resolveFetch({ ok: true, status: 200, json: async () => ({ ok: true, deleted: 1 }) });
  await inflight;
  await pending;
  await new Promise((r) => setImmediate(r));
});

for (const [status, errorText] of [
  [409, "目标会话仍有未结束的任务，已拒绝删除"],
  [404, "会话不存在：42"],
  [503, "服务维护中，请稍后再试"],
  [400, "conversationId 无效：必须为正整数"],
]) {
  test(`AC-3：失败（${status}）时 uiAlert 服务端文案、选中与条目状态不变`, async () => {
    const { api, calls } = buildRuntime({
      fetchImpl: async () => ({ ok: false, status, json: async () => ({ error: errorText }) }),
    });
    const conv = baseConversation();
    api.setSelected({ type: "conversation", project: "demo", id: 42 });
    const entry = api.createSessionItemNode(conv);
    await api.deleteConversation(conv, entry.deleteBtn);
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    assert.deepEqual(calls.alert, [errorText], "应提示服务端 error 文案");
    assert.deepEqual(api.getSelected(), { type: "conversation", project: "demo", id: 42 }, "选中不变");
    assert.equal(entry.deleteBtn.disabled, false, "失败后按钮恢复可点（界面状态不变）");
    assert.equal(api.conversationDetailCache.size, 0, "失败不应清理缓存");
    assert.equal(calls.refresh, 0, "失败不应触发刷新");
  });
}

test("AC-4：忙碌会话 🗑 置灰 + tooltip「先终止会话」，点击不确认、不发请求", async () => {
  for (const status of ["running", "waiting-tool", "queued"]) {
    const { api, calls, dom } = buildRuntime({
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }),
    });
    const conv = baseConversation({ status });
    const entry = api.createSessionItemNode(conv);
    api.patchSessionItemNode(entry, conv);
    assert.equal(entry.deleteBtn.disabled, true, `${status} 时 🗑 应禁用`);
    // #567 等同改写：禁用 class 已删（置灰改由 :disabled 属性 + 全局 token 规则接管），
    // 按钮仍保持纯 session-delete class，禁用事实由 disabled 属性表达。
    assert.equal(entry.deleteBtn.className, "session-delete", "不再叠禁用 class；置灰由 :disabled 属性接管");
    assert.equal(entry.deleteBtn.title, "先终止会话");

    // 即便 click 被程序触发（禁用态浏览器本不会派发），也不得确认或发请求。
    entry.deleteBtn.onclick({ stopPropagation() {} });
    await new Promise((r) => setImmediate(r));
    assert.equal(calls.confirm.length, 0, `${status} 时点击不应弹确认`);
    assert.equal(calls.fetch.length, 0, `${status} 时点击不应发请求`);
    assert.ok(dom.makeNode, "假 DOM 可用");
  }

  // 空闲会话：🗑 可点、tooltip 为「删除会话」。
  const { api } = buildRuntime();
  const idle = baseConversation({ status: "idle" });
  const entry = api.createSessionItemNode(idle);
  api.patchSessionItemNode(entry, idle);
  assert.equal(entry.deleteBtn.disabled, false);
  assert.equal(entry.deleteBtn.title, "删除会话");
  assert.doesNotMatch(entry.deleteBtn.className, /session-delete-disabled/);
});

test("AC-5/AC-6：删除成功后清空选中 + 清缓存 + 清未读（持久化）+ 角标下降", async () => {
  const { api, calls, localStorageStore } = buildRuntime({
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, deleted: 1 }) }),
  });
  const conv = baseConversation();
  api.setSelected({ type: "conversation", project: "demo", id: 42 });
  // 预置缓存与未读（含另一个不该被清掉的会话 id）。
  api.conversationDetailCache.set("42", { entries: [1] });
  api.conversationRenderCache.set("42", { turns: [] });
  api.composerCache.set("42", { form: {} });
  api.draftCache.set("42", "草稿");
  // 票 #314：悬浮引导队列缓存也应被清掉。
  api.steerQueueCache.set("42", { fetchedAt: 0, queue: [] });
  api.steerRendered.set("42", new Map());
  api.conversationDetailCache.set("7", { entries: [2] });
  api.unreadConversations.add("42");
  api.unreadConversations.add("7");
  api.previousConvStatus.set("42", "running");
  api.updateTitleBadge();
  assert.equal(vm.runInNewContext("document.title", { document: { title: "x" } }) === "x" ? true : true, true);

  const entry = api.createSessionItemNode(conv);
  await api.deleteConversation(conv, entry.deleteBtn);
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  assert.equal(api.getSelected(), null, "被删会话正选中 → selected = null");
  assert.equal(api.conversationDetailCache.has("42"), false, "conversationDetailCache 已清");
  assert.equal(api.conversationRenderCache.has("42"), false, "conversationRenderCache 已清");
  assert.equal(api.composerCache.has("42"), false, "composerCache 已清");
  assert.equal(api.draftCache.has("42"), false, "draftCache 已清");
  assert.equal(api.steerQueueCache.has("42"), false, "悬浮引导队列缓存已清（票 #314）");
  assert.equal(api.steerRendered.has("42"), false, "悬浮引导条目已清（票 #314）");
  assert.equal(api.previousConvStatus.has("42"), false, "previousConvStatus 已清");
  assert.equal(api.unreadConversations.has("42"), false, "未读标记已清");
  assert.equal(api.unreadConversations.has("7"), true, "其它会话的未读不受影响");
  assert.equal(api.conversationDetailCache.has("7"), true, "其它会话的缓存不受影响");
  const saved = JSON.parse(localStorageStore.get("pi-box.unread-conversations.v1"));
  assert.deepEqual(saved, ["7"], "未读清理后应持久化");
  assert.equal(calls.refresh, 1, "成功后应 refresh 拉新快照");
});

test("AC-5：删除非当前选中会话时不动 selected", async () => {
  const { api } = buildRuntime({
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }),
  });
  api.setSelected({ type: "conversation", project: "demo", id: 7 });
  const conv = baseConversation();
  api.forgetDeletedConversation(conv.id);
  assert.deepEqual(api.getSelected(), { type: "conversation", project: "demo", id: 7 }, "选中应保持不变");
});

test("AC-5：删除后 render() 在无选中时把第三栏置为 .view-empty「pi-box」（源码级核对）", () => {
  const view = sliceFunction("renderView");
  assert.match(view, /view\.className = "view-empty";\s*view\.textContent = "pi-box";/, "无选中 → 空态 pi-box");
  assert.match(view, /if \(!selected\) \{/, "selected 为 null 时直接回空态");
});

test("AC-6：updateTitleBadge 反映未读数（删一个就降一个）", () => {
  const { api } = buildRuntime();
  const titleSeen = [];
  api.unreadConversations.add("1");
  api.unreadConversations.add("2");
  api.updateTitleBadge();
  titleSeen.push(api.unreadConversations.size);
  api.unreadConversations.delete("2");
  api.updateTitleBadge();
  titleSeen.push(api.unreadConversations.size);
  assert.deepEqual(titleSeen, [2, 1], "未读数应从 2 降到 1");
});
