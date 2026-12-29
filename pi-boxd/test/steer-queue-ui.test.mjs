// 悬浮引导队列 + 设置页合并开关（票 #314 / 父 spec #311）前端单测；
// 票 #626 扩展：执行中回车默认引导、主按钮「后续」、引导/后续双队列分组渲染。
//
// 沿用既有前端单测 seam：从 web/app.js / web/js/settings.js 拼接源码按函数名
// 切出真实实现（逐字，不打桩逻辑），配最小 DOM 垫片 + fetch 垫片验证行为；
// 对 style.css / settings.js 做静态断言。像素级效果由 tester 复核。
//
// 覆盖（#314）：
// - AC-1：忙碌时引导内容出现在贴输入区上沿的悬浮框（非 modal、不遮输入区），
//         每条带「引导」标识；
// - AC-2：多条按发送顺序自上而下叠放，各有撤回按钮；内容来自服务端只读接口，
//         刷新页面（新环境重新拉取）后仍一致；
// - AC-3：placed 时播「插入会话流」动画后从队列消失，DOM 不残留浮层节点，
//         且强刷会话详情让消息进会话流；
// - AC-4：撤回成功 → 条目消失、文本回填输入框（不自动重发）；
//         already_placed → 播插入动画；失败 → 可见错误且悬浮项不丢；
// - AC-5：设置页「多条引导合并发出」开关读写 steerBatchMode（默认开）；
// - AC-6：空队列不渲染不占位；会话切换时队列跟随所选会话；
// - AC-7：既有发送/排队/引导按钮门控不回归（静态断言）。
//
// 票 #626 新增覆盖（见文末「票 #626」段落）：AC-1~AC-6 回车/按钮分支
// 与双队列分组渲染、撤回、配色 token 化。
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { loadFrontendSource, sliceFunction as sliceFunctionFrom, WEB_DIR } from "./frontend-source.mjs";
import { setLocale, t } from "../web/js/i18n.js";

// 票 #733：界面文案已迁移到 i18n 字典；本文件断言口径仍是中文，
// 统一切到 zh locale，并把 t 注入全局（new Function 切片代码在全局作用域求值）。
setLocale("zh");
globalThis.t = t;

const source = await loadFrontendSource();
const styleCss = (await readFile(join(WEB_DIR, "style.css"), "utf8")).replace(/\/\*[\s\S]*?\*\//g, "");
const settingsJs = await readFile(join(WEB_DIR, "js", "settings.js"), "utf8");
const appJs = await readFile(join(WEB_DIR, "app.js"), "utf8");
const ioMjs = await readFile(join(dirname(WEB_DIR), "src", "io.mjs"), "utf8");

// ── 切片：被测实现（app.js 悬浮队列 + 纯函数）与 settings.js 开关映射 ────────

/** 从拼接源码按函数名切出实现；seam 的锚点从 `function` 开始，
 *  异步函数需要自己补回 `async` 前缀，否则切片里 await 不合法。 */
function sliceFunction(name) {
  const anchor = `function ${name}(`;
  const idx = source.indexOf(anchor);
  assert.ok(idx >= 0, `前端源码里找不到函数 ${name}`);
  const prefix = idx >= 6 && source.slice(idx - 6, idx) === "async " ? "async " : "";
  return prefix + sliceFunctionFrom(source, name);
}

function sliceConst(name) {
  const re = new RegExp(`^(?:export )?const ${name} = [^\\n]*?;`, "m");
  const match = re.exec(source);
  assert.ok(match, `前端源码里找不到常量 ${name}`);
  return match[0].replace(/^export /, "");
}

const steerSource = [
  sliceConst("STEER_QUEUE_STALE_MS"),
  sliceConst("STEER_PLACING_MS"),
  sliceFunction("el"),
  sliceFunction("steerQueueRowView"),
  sliceFunction("steerAbortOutcome"),
  sliceFunction("steerRefillText"),
  sliceFunction("showSteerItemError"),
  sliceFunction("updateSteerBoxVisibility"),
  sliceFunction("steerGroupEl"),
  sliceFunction("pruneSteerGroups"),
  sliceFunction("createSteerItemEl"),
  sliceFunction("abortSteerItem"),
  sliceFunction("startSteerPlacing"),
  sliceFunction("refreshDetailAfterSteerPlaced"),
  sliceFunction("renderSteerQueueBox"),
  sliceFunction("steerQueueBox"),
  sliceFunction("syncSteerQueue"),
  sliceFunction("steerBatchModeFor"),
].join("\n");

// ── 最小 DOM 垫片（沿用 panel-collapse.test.mjs 风格，按本票需要裁剪） ────────

function makeDocument() {
  class FakeNode {
    constructor(tag) {
      this.tagName = String(tag).toUpperCase();
      this.childNodes = [];
      this.parentNode = null;
      this.className = "";
      this.dataset = {};
      this.type = "";
      this.title = "";
      this.hidden = false;
      this.disabled = false;
      this.value = "";
      this.onclick = null;
      this._text = "";
      this._listeners = {};
    }
    get textContent() {
      if (this.childNodes.length === 0) return this._text;
      return this.childNodes.map((c) => c.textContent).join("");
    }
    /** 垫片里 parentElement 等同 parentNode（本票实现用到 anchor.parentElement）。 */
    get parentElement() { return this.parentNode; }
    set textContent(value) {
      this.childNodes = [];
      this._text = String(value ?? "");
    }
    set innerHTML(value) {
      assert.equal(value, "", "垫片只支持清空 innerHTML");
      this.childNodes = [];
      this._text = "";
    }
    get classList() {
      const self = this;
      const toks = () => self.className.split(/\s+/).filter(Boolean);
      return {
        add: (c) => { if (!toks().includes(c)) self.className = [...toks(), c].join(" "); },
        remove: (c) => { self.className = toks().filter((t) => t !== c).join(" "); },
        contains: (c) => toks().includes(c),
      };
    }
    appendChild(node) {
      if (node.parentNode) node.parentNode.removeChild(node);
      node.parentNode = this;
      this.childNodes.push(node);
      return node;
    }
    insertBefore(node, ref) {
      if (node.parentNode) node.parentNode.removeChild(node);
      node.parentNode = this;
      const i = this.childNodes.indexOf(ref);
      if (i < 0) this.childNodes.push(node);
      else this.childNodes.splice(i, 0, node);
      return node;
    }
    removeChild(node) {
      const i = this.childNodes.indexOf(node);
      if (i >= 0) this.childNodes.splice(i, 1);
      node.parentNode = null;
      return node;
    }
    remove() { this.parentNode?.removeChild(this); }
    addEventListener(type, fn, opts) {
      (this._listeners[type] ??= []).push({ fn, once: !!opts?.once });
    }
    dispatch(type) {
      for (const entry of [...(this._listeners[type] ?? [])]) {
        if (entry.once) this._listeners[type] = this._listeners[type].filter((e) => e !== entry);
        entry.fn({ type, target: this });
      }
    }
    dispatchEvent(ev) { this.dispatch(ev.type); return true; }
    /** 只支持 ".class" 后代选择器（本票实现只用到这一种）。 */
    querySelector(selector) {
      const m = selector.trim().match(/^\.([\w-]+)$/);
      assert.ok(m, `垫片不支持的选择器：${selector}`);
      const walk = (n) => {
        for (const c of n.childNodes) {
          if (c.className.split(/\s+/).includes(m[1])) return c;
          const hit = walk(c);
          if (hit) return hit;
        }
        return null;
      };
      return walk(this);
    }
    focus() { this.focused = true; }
  }
  const document = new FakeNode("body");
  document.createElement = (tag) => new FakeNode(tag);
  return document;
}

// ── fetch 垫片 ───────────────────────────────────────────────────────────────

const jsonResponse = (obj, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => obj,
});

function makeFetch() {
  const calls = [];
  const handlers = [];
  const fn = async (url, opts) => {
    calls.push({ url, opts });
    for (const h of handlers) {
      if (h.match(url, opts)) return typeof h.reply === "function" ? h.reply(url, opts) : h.reply;
    }
    throw new Error(`垫片没有对应的 fetch：${url}`);
  };
  fn.calls = calls;
  fn.on = (match, reply) => { handlers.push({ match, reply }); };
  return fn;
}

// ── 被测环境组装 ─────────────────────────────────────────────────────────────

function setupSteerEnv({ fetchImpl, composer = null } = {}) {
  const document = makeDocument();
  const detailCalls = [];
  const renderCalls = [];
  const composerCache = new Map();
  if (composer) composerCache.set("7", composer);
  const loadConversationDetail = async (id, opts) => { detailCalls.push({ id, opts }); return {}; };
  const renderView = () => { renderCalls.push(Date.now()); };
  const selected = { type: "conversation", id: "7" };
  const factory = new Function(
    "document", "fetch", "composerCache", "loadConversationDetail", "renderView", "selected",
    `${steerSource}\n`
    + "let steerBoxEl = null; let steerBoxConvKey = null;\n"
    + "const steerQueueCache = new Map(); const steerRendered = new Map(); const steerAnimating = new Set();\n"
    + "return { syncSteerQueue, steerQueueBox, steerAnimating, get steerBoxConvKey() { return steerBoxConvKey; } };",
  );
  const api = factory(document, fetchImpl, composerCache, loadConversationDetail, renderView, selected);
  // 视图骨架：view 里挂着 composer 表单（输入区），悬浮队列须插在它之前。
  const view = document.createElement("div");
  const form = document.createElement("form");
  view.appendChild(form);
  return { api, document, view, form, detailCalls, renderCalls };
}

const queueRow = (id, text, status = "queued", extra = {}) => ({
  submissionId: id, text, status, ...extra,
});

/** 悬浮框里某一组容器（票 #626：引导组 / 后续组；没有该组返回 null）。 */
const steerGroup = (box, kind = "steer") =>
  box.querySelector(kind === "followUp" ? ".steer-queue-group-followup" : ".steer-queue-group-steer");
/** 某一组里的条目节点（组不存在时为空数组）。 */
const steerGroupItems = (box, kind = "steer") => steerGroup(box, kind)?.childNodes ?? [];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ── 纯函数：行视图模型 / 撤回结果映射 / 回填文本 ─────────────────────────────

test("steerQueueRowView：queued/placed 判定与撤回按钮门控（AC-1/AC-4）", () => {
  const runtime = new Function(`${sliceFunction("steerQueueRowView")}; return steerQueueRowView;`)();
  assert.deepEqual(runtime(queueRow("11", "补充文本")), {
    submissionId: "11", text: "补充文本", status: "queued", kind: "steer", canAbort: true,
  });
  const placed = runtime({ ...queueRow("12", "已插入", "placed"), entryId: "e1" });
  assert.equal(placed.status, "placed");
  assert.equal(placed.canAbort, false, "placed 条目不再有撤回按钮");
  const follow = runtime(queueRow("13", "排队后续", "queued", { kind: "followUp" }));
  assert.equal(follow.kind, "followUp", "票 #626：kind 透传，缺 kind 按 steer 兜底");
  assert.equal(runtime(null).status, "queued", "缺行不炸，按 queued 兜底");
});

test("steerAbortOutcome：aborted/already_placed/settled/not_found/失败 的映射（AC-4）", () => {
  const runtime = new Function(`${sliceFunction("steerAbortOutcome")}; return steerAbortOutcome;`)();
  assert.deepEqual(runtime({ ok: true, result: "aborted" }), { kind: "refill" });
  assert.deepEqual(runtime({ ok: true, result: "already_placed" }), { kind: "placed" });
  assert.equal(runtime({ ok: true, result: "settled" }).kind, "error");
  assert.match(runtime({ ok: true, result: "settled" }).message, /已被会话处理/);
  assert.match(runtime({ ok: true, result: "not_found" }).message, /已不存在/);
  assert.equal(runtime({ ok: false, error: "boom" }).kind, "error");
  assert.equal(runtime({ ok: false, error: "boom" }).message, "boom");
  assert.equal(runtime(undefined).kind, "error", "空响应不炸");
});

test("steerRefillText：回填到已有草稿之前，换行分隔（AC-4）", () => {
  const runtime = new Function(`${sliceFunction("steerRefillText")}; return steerRefillText;`)();
  assert.equal(runtime("", "补充文本"), "补充文本");
  assert.equal(runtime("已有草稿", "补充文本"), "补充文本\n已有草稿");
  assert.equal(runtime("   ", "补充文本"), "补充文本", "纯空白草稿视同为空");
});

// ── AC-1：悬浮框贴输入区上沿、带引导标识、不遮输入区 ─────────────────────────

test("AC-1：忙碌时引导进入悬浮框——插在输入区之前、带「引导」标识与撤回按钮", async () => {
  const fetchImpl = makeFetch();
  fetchImpl.on((url) => url.startsWith("/api/steering-queue?"), () => jsonResponse({
    ok: true,
    queue: [queueRow("11", "补充：日志里也有线索", "queued")],
  }));
  const { api, view, form } = setupSteerEnv({ fetchImpl });
  await api.syncSteerQueue("7", view, form);

  // 悬浮框插在 composer 表单（输入区）之前：非 modal、不遮住输入区。
  assert.ok(view.childNodes.includes(api.steerQueueBox()), "悬浮框应挂进视图");
  assert.ok(view.childNodes.indexOf(api.steerQueueBox()) < view.childNodes.indexOf(form),
    "悬浮框须位于输入区上方（不遮住输入区）");
  assert.equal(api.steerQueueBox().hidden, false, "有排队引导时悬浮框可见");

  // 票 #626：引导条目挂在引导组容器里（组容器才是悬浮框直接子节点）。
  const steerG = steerGroup(api.steerQueueBox());
  assert.ok(steerG, "应有引导组容器");
  const item = steerG.childNodes[0];
  assert.ok(item.className.includes("steer-item"), "应有悬浮条目");
  assert.equal(item.querySelector(".steer-item-badge").textContent, "引导", "每条带「引导」标识");
  assert.equal(item.querySelector(".steer-item-text").textContent, "补充：日志里也有线索");
  assert.ok(item.querySelector(".steer-item-abort"), "queued 条目带撤回按钮");
  // 队列内容确实来自服务端只读接口。
  assert.equal(fetchImpl.calls.length, 1);
  assert.equal(fetchImpl.calls[0].url, "/api/steering-queue?conversationId=7");
});

// ── AC-2：多条按发送顺序叠放、各有撤回按钮、刷新后仍一致 ─────────────────────

test("AC-2：多条引导按发送顺序自上而下叠放，各有自己的撤回按钮", async () => {
  const fetchImpl = makeFetch();
  fetchImpl.on((url) => url.startsWith("/api/steering-queue?"), () => jsonResponse({
    ok: true,
    queue: [queueRow("11", "第一条", "queued"), queueRow("12", "第二条", "queued")],
  }));
  const { api, view, form } = setupSteerEnv({ fetchImpl });
  await api.syncSteerQueue("7", view, form);

  const box = api.steerQueueBox();
  assert.equal(box.childNodes.length, 1, "两组中只有一组非空：只渲染一个组容器");
  const steerG = steerGroup(box);
  assert.equal(steerG.childNodes.length, 2);
  assert.equal(steerG.childNodes[0].querySelector(".steer-item-text").textContent, "第一条");
  assert.equal(steerG.childNodes[1].querySelector(".steer-item-text").textContent, "第二条");
  assert.ok(steerG.childNodes[0].querySelector(".steer-item-abort"));
  assert.ok(steerG.childNodes[1].querySelector(".steer-item-abort"));
  assert.notEqual(steerG.childNodes[0].querySelector(".steer-item-abort"),
    steerG.childNodes[1].querySelector(".steer-item-abort"), "撤回按钮各归各条");
});

test("AC-2：刷新页面（全新环境重拉服务端队列）后悬浮队列仍一致；节流不重复打接口", async () => {
  const queue = [queueRow("11", "第一条", "queued"), queueRow("12", "第二条", "queued")];
  const build = () => {
    const fetchImpl = makeFetch();
    fetchImpl.on((url) => url.startsWith("/api/steering-queue?"), () => jsonResponse({ ok: true, queue }));
    const env = setupSteerEnv({ fetchImpl });
    return { ...env, fetchImpl };
  };
  const first = build();
  await first.api.syncSteerQueue("7", first.view, first.form);
  // 节流：缓存新鲜时再渲染不打只读接口。
  await first.api.syncSteerQueue("7", first.view, first.form);
  assert.equal(first.fetchImpl.calls.length, 1, "缓存新鲜时不重复请求");

  // 模拟刷新页面：新环境（内存全清）重新从服务端拉取。
  const fresh = build();
  await fresh.api.syncSteerQueue("7", fresh.view, fresh.form);
  const texts = (box) => steerGroupItems(box).map((n) => n.querySelector(".steer-item-text").textContent);
  assert.deepEqual(texts(fresh.api.steerQueueBox()), texts(first.api.steerQueueBox()));
});

// ── AC-3：placed 插入动画、消失、不残留浮层节点 ──────────────────────────────

test("AC-3：queued → placed 播插入动画，animationend 后节点摘除、详情强刷", async () => {
  let status = "queued";
  const fetchImpl = makeFetch();
  fetchImpl.on((url) => url.startsWith("/api/steering-queue?"),
    () => jsonResponse({ ok: true, queue: [queueRow("11", "要插入的引导", status, status === "placed" ? { entryId: "e1" } : {})] }));
  const { api, view, form, detailCalls } = setupSteerEnv({ fetchImpl });
  await api.syncSteerQueue("7", view, form);

  const item = steerGroupItems(api.steerQueueBox())[0];
  status = "placed";
  fetchImpl.calls.length = 0; // 缓存还新鲜，手动过期：直接再同步一次前先等节流窗口
  await sleep(2600); // 越过 STEER_QUEUE_STALE_MS（2500）触发重拉
  await api.syncSteerQueue("7", view, form);

  assert.ok(item.classList.contains("steer-item-placing"), "placed 条目应播插入动画");
  assert.equal(detailCalls.length, 1, "placed 后应强刷会话详情让消息进会话流");
  assert.deepEqual(detailCalls[0], { id: "7", opts: { force: true } });

  item.dispatch("animationend");
  assert.equal(item.parentNode, null, "动画结束后浮层节点从 DOM 摘除");
  assert.equal(api.steerAnimating.has("11"), false, "动画状态清除");
  assert.equal(api.steerQueueBox().hidden, true, "队列空了整体隐藏（AC-6 不占位）");
});

test("AC-3：animationend 不触发时兜底定时器摘除节点，不残留浮层", async () => {
  const fetchImpl = makeFetch();
  let status = "queued";
  fetchImpl.on((url) => url.startsWith("/api/steering-queue?"),
    () => jsonResponse({ ok: true, queue: [queueRow("11", "引导", status)] }));
  const { api, view, form } = setupSteerEnv({ fetchImpl });
  await api.syncSteerQueue("7", view, form);
  const item = steerGroupItems(api.steerQueueBox())[0];
  status = "placed";
  await sleep(2600);
  await api.syncSteerQueue("7", view, form);
  assert.ok(item.classList.contains("steer-item-placing"));
  // 不 dispatch animationend：等兜底定时器（STEER_PLACING_MS + 150 = 570ms）。
  await sleep(700);
  assert.equal(item.parentNode, null, "兜底定时器应摘除动画节点");
  assert.equal(api.steerAnimating.size, 0);
});

// ── AC-4：撤回 → 回填 / already_placed / 失败保留 ────────────────────────────

function makeComposer(initial = "") {
  const document = makeDocument();
  const input = document.createElement("textarea");
  input.value = initial;
  const events = [];
  input.addEventListener("input", () => events.push(input.value));
  return { input: Object.assign(input, { dispatchEvent: (ev) => { input.dispatch(ev.type); return true; } }), events };
}

test("AC-4：撤回成功 → 悬浮项消失、文本回填输入框，不自动重发", async () => {
  const composer = makeComposer("");
  const fetchImpl = makeFetch();
  fetchImpl.on((url) => url.startsWith("/api/steering-queue?"),
    () => jsonResponse({ ok: true, queue: [queueRow("11", "补充文本", "queued")] }));
  fetchImpl.on((url, opts) => url === "/api/steering-queue/abort", () => jsonResponse({ ok: true, result: "aborted" }));
  const { api, view, form } = setupSteerEnv({ fetchImpl, composer });
  await api.syncSteerQueue("7", view, form);

  const item = steerGroupItems(api.steerQueueBox())[0];
  await item.querySelector(".steer-item-abort").onclick();

  assert.equal(item.parentNode, null, "撤回成功后悬浮项消失");
  assert.equal(composer.input.value, "补充文本", "文本回填输入框可继续编辑");
  assert.deepEqual(composer.events, ["补充文本"], "回填走 input 事件（草稿/高度/门控跟上）");
  const abortCall = fetchImpl.calls.find((c) => c.url === "/api/steering-queue/abort");
  assert.deepEqual(JSON.parse(abortCall.opts.body), { conversationId: "7", submissionId: "11" });
  assert.equal(fetchImpl.calls.some((c) => c.url === "/api/send"), false, "撤回不自动重发");
  assert.equal(api.steerQueueBox().hidden, true, "队列清空后整体隐藏");
});

test("AC-4：撤回时已有草稿 → 撤回文本置前、换行分隔", async () => {
  const composer = makeComposer("已有草稿");
  const fetchImpl = makeFetch();
  fetchImpl.on((url) => url.startsWith("/api/steering-queue?"),
    () => jsonResponse({ ok: true, queue: [queueRow("11", "补充文本", "queued")] }));
  fetchImpl.on((url) => url === "/api/steering-queue/abort", () => jsonResponse({ ok: true, result: "aborted" }));
  const { api, view, form } = setupSteerEnv({ fetchImpl, composer });
  await api.syncSteerQueue("7", view, form);
  await api.steerQueueBox().childNodes[0].querySelector(".steer-item-abort").onclick();
  assert.equal(composer.input.value, "补充文本\n已有草稿");
});

test("AC-4：撤回返回 already_placed → 按 AC-3 播插入动画", async () => {
  const fetchImpl = makeFetch();
  fetchImpl.on((url) => url.startsWith("/api/steering-queue?"),
    () => jsonResponse({ ok: true, queue: [queueRow("11", "引导", "queued")] }));
  fetchImpl.on((url) => url === "/api/steering-queue/abort", () => jsonResponse({ ok: true, result: "already_placed" }));
  const { api, view, form, detailCalls } = setupSteerEnv({ fetchImpl });
  await api.syncSteerQueue("7", view, form);
  const item = steerGroupItems(api.steerQueueBox())[0];
  await item.querySelector(".steer-item-abort").onclick();
  assert.ok(item.classList.contains("steer-item-placing"), "already_placed 应播插入动画");
  assert.equal(detailCalls.length, 1, "并强刷会话详情");
});

test("AC-4：撤回 already_placed 后缓存新鲜期内 syncSteerQueue 不复活条目、不重播动画", async () => {
  let pulls = 0;
  const fetchImpl = makeFetch();
  fetchImpl.on((url) => url.startsWith("/api/steering-queue?"), () => {
    pulls += 1;
    // 首次拉到 queued；之后服务端已变为 placed（旧代码会复用缓存的旧快照）。
    return jsonResponse({ ok: true, queue: pulls === 1 ? [queueRow("11", "引导", "queued")] : [queueRow("11", "引导", "placed", { entryId: "e1" })] });
  });
  fetchImpl.on((url) => url === "/api/steering-queue/abort", () => jsonResponse({ ok: true, result: "already_placed" }));
  const { api, view, form } = setupSteerEnv({ fetchImpl });
  await api.syncSteerQueue("7", view, form);
  const item = steerGroupItems(api.steerQueueBox())[0];
  await item.querySelector(".steer-item-abort").onclick();
  item.dispatch("animationend"); // 动画结束：节点摘除，steerRendered 同步清空
  assert.equal(item.parentNode, null);

  // 缓存新鲜期内再次同步：旧代码复用未作废的 queued 快照，条目被重建回悬浮框。
  await api.syncSteerQueue("7", view, form);
  const refetched = fetchImpl.calls.filter((c) => c.url.startsWith("/api/steering-queue?")).length;
  assert.equal(refetched, 2, "缓存已作废，应重新拉取而非复用旧快照");
  assert.equal(api.steerQueueBox().childNodes.length, 0, "已撤回条目不得被重建回悬浮框");
  assert.equal(api.steerQueueBox().hidden, true, "重拉的 placed 条目不展示，队列空则隐藏");
});

test("AC-4：撤回失败（settled / 网络错误）→ 可见错误且悬浮项不丢", async () => {
  // settled：条目保留、错误可见、按钮恢复可用。
  let result = "settled";
  const fetchImpl = makeFetch();
  fetchImpl.on((url) => url.startsWith("/api/steering-queue?"),
    () => jsonResponse({ ok: true, queue: [queueRow("11", "引导", "queued")] }));
  fetchImpl.on((url) => url === "/api/steering-queue/abort", () => jsonResponse({ ok: true, result }));
  const { api, view, form } = setupSteerEnv({ fetchImpl });
  await api.syncSteerQueue("7", view, form);
  const steerG = steerGroup(api.steerQueueBox());
  const item = steerG.childNodes[0];
  await item.querySelector(".steer-item-abort").onclick();
  const errorEl = item.querySelector(".steer-item-error");
  assert.equal(errorEl.hidden, false, "错误可见");
  assert.match(errorEl.textContent, /已被会话处理/);
  assert.equal(item.parentNode, steerG, "悬浮项不丢（仍在组容器里）");
  assert.equal(item.querySelector(".steer-item-abort").disabled, false, "按钮恢复可用");

  // 网络错误：同样可见错误、条目保留。
  const netFetch = makeFetch();
  netFetch.on((url) => url.startsWith("/api/steering-queue?"),
    () => jsonResponse({ ok: true, queue: [queueRow("11", "引导", "queued")] }));
  netFetch.on((url) => url === "/api/steering-queue/abort", () => { throw new Error("网络错误"); });
  const env2 = setupSteerEnv({ fetchImpl: netFetch });
  await env2.api.syncSteerQueue("7", env2.view, env2.form);
  const item2 = steerGroupItems(env2.api.steerQueueBox())[0];
  await item2.querySelector(".steer-item-abort").onclick();
  assert.equal(item2.parentNode?.parentNode, env2.api.steerQueueBox(), "网络失败时悬浮项不丢");
  assert.match(item2.querySelector(".steer-item-error").textContent, /网络错误/);
});

// ── AC-5：设置页「多条引导合并发出」开关 ─────────────────────────────────────

test("AC-5：开关选中态 ↔ steerBatchMode 映射（开=all，关=one-at-a-time）", () => {
  const runtime = new Function(`${sliceFunction("steerBatchModeFor")}; return steerBatchModeFor;`)();
  assert.equal(runtime(true), "all");
  assert.equal(runtime(false), "one-at-a-time");
});

test("AC-5：设置页开关读取/保存 steerBatchMode，默认开，无需刷新即保存", () => {
  // 开关存在：checkbox 挂进设置页，读取 prefs.steerBatchMode（缺省按 "all" 即默认开）。
  assert.match(settingsJs, /steerBatchChk\.type = "checkbox"/);
  assert.match(settingsJs, /steerBatchChk\.checked = \(prefs\.steerBatchMode \?\? "all"\) === "all"/);
  // 改变即保存（POST /api/prefs 补丁），服务端每次现读 → 无需刷新页面即时生效；
  // prefs.json 持久化 → 重开页面保持。
  assert.match(settingsJs, /savePrefsPatch\(\{ steerBatchMode: steerBatchModeFor\(steerBatchChk\.checked\) \}\)/);
  assert.match(settingsJs, /多条引导合并发出/);
  // 服务端默认值（#312）确认默认开。
  assert.match(ioMjs, /steerBatchMode: "all"/);
});

// ── AC-6：空队列不渲染不占位；会话切换队列跟随 ───────────────────────────────

test("AC-6：空队列 / 空闲会话不渲染悬浮框，不占位", async () => {
  const fetchImpl = makeFetch();
  fetchImpl.on((url) => url.startsWith("/api/steering-queue?"), () => jsonResponse({ ok: true, queue: [] }));
  const { api, view, form } = setupSteerEnv({ fetchImpl });
  await api.syncSteerQueue("7", view, form);
  assert.equal(api.steerQueueBox().hidden, true, "空队列整体隐藏");
  assert.equal(api.steerQueueBox().childNodes.length, 0, "不残留条目节点");
});

test("AC-6：会话切换时悬浮队列跟随所选会话", async () => {
  const fetchImpl = makeFetch();
  fetchImpl.on((url) => url.includes("conversationId=7"), () => jsonResponse({
    ok: true, queue: [queueRow("11", "会话7的引导", "queued")],
  }));
  fetchImpl.on((url) => url.includes("conversationId=8"), () => jsonResponse({ ok: true, queue: [] }));
  const { api, view, form } = setupSteerEnv({ fetchImpl });
  await api.syncSteerQueue("7", view, form);
  assert.equal(steerGroupItems(api.steerQueueBox()).length, 1);
  assert.equal(api.steerBoxConvKey, "7");

  // 切到会话 8（空队列）：旧会话的悬浮条目被清掉，不再显示。
  await api.syncSteerQueue("8", view, form);
  assert.equal(api.steerBoxConvKey, "8");
  assert.equal(api.steerQueueBox().childNodes.length, 0, "会话7的悬浮条目不跟到新会话");
  assert.equal(api.steerQueueBox().hidden, true);
});

// ── AC-7：既有发送/排队/引导按钮门控不回归（静态断言） ───────────────────────

test("AC-7：忙碌态引导按钮门控与发送路径保持原状", async () => {
  const appJs = await readFile(join(WEB_DIR, "app.js"), "utf8");
  // 引导按钮仍只在「忙碌且有内容」时出现，内容清空即隐藏。
  assert.match(appJs, /steerBtn\.hidden = !\(busy && hasContent\);/);
  assert.match(appJs, /steerBtn\.disabled = !hasContent;/);
  // 发送仍走 followUp、引导仍走 steer。
  assert.match(appJs, /form\.onsubmit = \(ev\) => \{ ev\.preventDefault\(\); send\("followUp"\); \};/);
  assert.match(appJs, /steerBtn\.onclick = \(\) => send\("steer"\);/);
  // 引导发送成功后强刷悬浮队列（内容以服务端为准）。
  assert.match(appJs, /steerQueueCache\.delete\(convKey\);\s*\n\s*if \(form\.parentElement\) syncSteerQueue\(convKey, form\.parentElement, form\)/);
});

// ── 样式：悬浮框与插入动画走现有变量、时长与 JS 常量一致 ─────────────────────

test("AC-1/AC-3：style.css 悬浮队列与插入动画齐备，[hidden] 兜底，时长与 JS 一致", () => {
  assert.ok(styleCss.includes(".steer-queue"), "应有悬浮队列容器样式");
  assert.match(styleCss, /\.steer-queue\[hidden\] \{ display: none; \}/, "display 覆盖需自带 hidden 隐藏规则");
  assert.match(styleCss, /\.steer-item-badge/, "应有引导标识样式");
  assert.match(styleCss, /\.steer-item-error/, "应有撤回失败错误样式");
  const rule = styleCss.match(/\.steer-item-placing \{\s*animation: steer-insert ([.\d]+)s/);
  assert.ok(rule, "placed 条目应有插入动画");
  const jsMs = Number(sliceConst("STEER_PLACING_MS").match(/= (\d+);/)[1]);
  assert.equal(Math.round(Number(rule[1]) * 1000), jsMs, "CSS 动画时长须与 STEER_PLACING_MS 一致");
  assert.match(styleCss, /@keyframes steer-insert/);
  // 引导标识沿用现有告警色变量（不引入新配色体系）。
  assert.match(styleCss, /\.steer-item-badge \{[^}]*var\(--warn-fg\)/);
});
// ═══ 票 #626：执行中回车默认引导 + 主按钮「后续」+ 引导/后续双队列 ═══════════

test("#626 AC-1/AC-2：回车分支——执行中默认引导、空闲仍普通发送（源码级核对）", () => {
  // 执行中（conversationBusy：running / waiting-tool / queued / stuck）回车 → steer。
  assert.match(appJs, /if \(conversationBusy\(composer\.conv\)\) send\("steer"\);/, "执行中回车默认引导");
  assert.match(appJs, /else form\.requestSubmit\(\);/, "空闲回车仍走 submit 路径（followUp，AC-2）");
  // 既有守卫不回归：Shift+Enter 换行、输入法组合中不拦。
  assert.match(appJs, /event\.key !== "Enter" \|\| event\.shiftKey/);
  assert.match(appJs, /if \(event\.isComposing\) return;/);
  // submit 路径口径不变：仍是 send("followUp")。
  assert.match(appJs, /form\.onsubmit = \(ev\) => \{ ev\.preventDefault\(\); send\("followUp"\); \};/);
});

test("#626 AC-3：主按钮文案空闲/执行中切换为 发送/后续，title 说明；引导按钮不变（源码级核对）", () => {
  assert.match(appJs, /sendBtn\.textContent = busy \? t\("common\.later"\) : t\("app\.send"\);/);
  assert.match(appJs, /sendBtn\.title = busy \? t\("app\.laterHandleItAfterThisTurn"\) : t\("app\.send"\);/);
  // 「引导」按钮文案与行为不变。
  assert.match(appJs, /el\("button", "view-steer", t\("common\.steer"\)\)/);
  assert.match(appJs, /steerBtn\.onclick = \(\) => send\("steer"\);/);
});

test("#626 AC-4：send() 接线——执行中 followUp 不插乐观条目、成功后强刷队列（源码级核对）", () => {
  assert.match(appJs, /const queued = whenBusy === "steer" \|\| \(whenBusy === "followUp" && busy\);/,
    "steer 与执行中的 followUp 都走队列通道");
  assert.match(appJs, /if \(!queued\) \{\s*\n\s*optimistic = addOptimisticSend\(convKey/,
    "队列通道（含执行中 followUp）排除在乐观插入之外");
  assert.match(appJs, /if \(queued\) \{\s*\n\s*steerQueueCache\.delete\(convKey\);/,
    "队列条目提交成功后强刷悬浮队列视图");
});

test("#626 AC-5：双队列按 kind 分组渲染——引导组恒在后续组之上，组内按发送顺序", async () => {
  const fetchImpl = makeFetch();
  fetchImpl.on((url) => url.startsWith("/api/steering-queue?"), () => jsonResponse({
    ok: true,
    queue: [
      queueRow("11", "引导一", "queued", { kind: "steer" }),
      queueRow("12", "后续一", "queued", { kind: "followUp" }),
      queueRow("13", "引导二", "queued", { kind: "steer" }),
    ],
  }));
  const { api, view, form } = setupSteerEnv({ fetchImpl });
  await api.syncSteerQueue("7", view, form);

  const box = api.steerQueueBox();
  assert.equal(box.hidden, false, "任一组非空整体可见");
  assert.equal(box.childNodes.length, 2, "两组非空 → 两个组容器");
  const steerG = steerGroup(box);
  const followG = steerGroup(box, "followUp");
  assert.ok(box.childNodes.indexOf(steerG) < box.childNodes.indexOf(followG), "引导组恒在后续组之上");
  assert.deepEqual(steerGroupItems(box).map((n) => n.querySelector(".steer-item-text").textContent),
    ["引导一", "引导二"], "引导组内按发送顺序");
  assert.equal(followG.childNodes.length, 1);
  const fItem = followG.childNodes[0];
  assert.ok(fItem.className.includes("steer-item-followup"), "后续条目带另一套配色 class");
  assert.equal(steerG.childNodes[0].querySelector(".steer-item-badge").textContent, "引导");
  assert.equal(fItem.querySelector(".steer-item-badge").textContent, "后续");
});

test("#626 AC-5：后续条目先到时，引导组仍插在后续组之上", async () => {
  const fetchImpl = makeFetch();
  fetchImpl.on((url) => url.startsWith("/api/steering-queue?"), () => jsonResponse({
    ok: true,
    queue: [
      queueRow("12", "后续一", "queued", { kind: "followUp" }),
      queueRow("13", "引导二", "queued", { kind: "steer" }),
    ],
  }));
  const { api, view, form } = setupSteerEnv({ fetchImpl });
  await api.syncSteerQueue("7", view, form);
  const box = api.steerQueueBox();
  assert.ok(box.childNodes.indexOf(steerGroup(box)) < box.childNodes.indexOf(steerGroup(box, "followUp")),
    "引导组位置与条目到达顺序无关");
});

test("#626 AC-5/AC-7：空组不渲染不占位——只有后续非空时无引导组节点", async () => {
  const fetchImpl = makeFetch();
  fetchImpl.on((url) => url.startsWith("/api/steering-queue?"), () => jsonResponse({
    ok: true,
    queue: [queueRow("12", "排队后续", "queued", { kind: "followUp" })],
  }));
  const { api, view, form } = setupSteerEnv({ fetchImpl });
  await api.syncSteerQueue("7", view, form);
  const box = api.steerQueueBox();
  assert.equal(box.childNodes.length, 1, "只渲染后续一个组容器");
  assert.equal(steerGroup(box), null, "空的引导组不渲染");
  assert.equal(box.hidden, false, "后续组非空整体可见");
});

test("#626 AC-6：后续条目撤回 → 条目消失、文本回填输入框、不自动重发", async () => {
  const composer = makeComposer("已有草稿");
  const fetchImpl = makeFetch();
  fetchImpl.on((url) => url.startsWith("/api/steering-queue?"), () => jsonResponse({
    ok: true,
    queue: [queueRow("12", "排队后续", "queued", { kind: "followUp" })],
  }));
  fetchImpl.on((url) => url === "/api/steering-queue/abort", () => jsonResponse({ ok: true, result: "aborted" }));
  const { api, view, form } = setupSteerEnv({ fetchImpl, composer });
  await api.syncSteerQueue("7", view, form);

  const item = steerGroupItems(api.steerQueueBox(), "followUp")[0];
  assert.ok(item.querySelector(".steer-item-abort"), "queued 后续条目同样带撤回按钮");
  await item.querySelector(".steer-item-abort").onclick();

  assert.equal(item.parentNode, null, "撤回成功后条目消失");
  assert.equal(composer.input.value, "排队后续\n已有草稿", "文本回填（置前、换行分隔）");
  assert.equal(fetchImpl.calls.some((c) => c.url === "/api/send"), false, "不自动重发");
  assert.equal(api.steerQueueBox().hidden, true, "组空后整体隐藏");
  assert.equal(steerGroup(api.steerQueueBox(), "followUp"), null, "空的后续组不占位");
});

test("#626 AC-6：后续条目 queued → placed 播插入动画，动画后从队列消失", async () => {
  let status = "queued";
  const fetchImpl = makeFetch();
  fetchImpl.on((url) => url.startsWith("/api/steering-queue?"), () => jsonResponse({
    ok: true,
    queue: [queueRow("12", "排队后续", status, { kind: "followUp" })],
  }));
  const { api, view, form, detailCalls } = setupSteerEnv({ fetchImpl });
  await api.syncSteerQueue("7", view, form);

  const item = steerGroupItems(api.steerQueueBox(), "followUp")[0];
  status = "placed";
  await sleep(2600); // 越过缓存 TTL 触发重拉
  await api.syncSteerQueue("7", view, form);
  assert.ok(item.classList.contains("steer-item-placing"), "placed 播插入动画");
  assert.deepEqual(detailCalls[0], { id: "7", opts: { force: true } }, "并强刷会话详情");
  item.dispatch("animationend");
  assert.equal(item.parentNode, null, "动画后从队列消失");
  assert.equal(api.steerQueueBox().hidden, true, "队列空了整体隐藏");
});

test("#626 AC-6：会话切换清空后续条目；刷新页面（新环境重拉）后与服务端一致", async () => {
  const queue = [
    queueRow("11", "引导一", "queued", { kind: "steer" }),
    queueRow("12", "后续一", "queued", { kind: "followUp" }),
  ];
  const fetchImpl = makeFetch();
  fetchImpl.on((url) => url.includes("conversationId=7"), () => jsonResponse({ ok: true, queue }));
  fetchImpl.on((url) => url.includes("conversationId=8"), () => jsonResponse({ ok: true, queue: [] }));
  const { api, view, form } = setupSteerEnv({ fetchImpl });
  await api.syncSteerQueue("7", view, form);
  assert.equal(steerGroupItems(api.steerQueueBox(), "followUp").length, 1);

  // 切到空队列会话：后续/引导条目都不跟随。
  await api.syncSteerQueue("8", view, form);
  assert.equal(api.steerQueueBox().childNodes.length, 0, "会话7的条目不跟到新会话");
  assert.equal(api.steerQueueBox().hidden, true);

  // 模拟刷新页面：全新环境重拉，两组视图与服务端一致（TTL 节流仍生效）。
  const freshFetch = makeFetch();
  freshFetch.on((url) => url.startsWith("/api/steering-queue?"), () => jsonResponse({ ok: true, queue }));
  const fresh = setupSteerEnv({ fetchImpl: freshFetch });
  await fresh.api.syncSteerQueue("7", fresh.view, fresh.form);
  await fresh.api.syncSteerQueue("7", fresh.view, fresh.form);
  assert.equal(freshFetch.calls.length, 1, "缓存 TTL 节流不重复打接口");
  assert.equal(steerGroupItems(fresh.api.steerQueueBox()).length, 1);
  assert.equal(steerGroupItems(fresh.api.steerQueueBox(), "followUp")[0]
    .querySelector(".steer-item-text").textContent, "后续一");
});

test("#626 AC-5/AC-7：style.css 后续配色 token 化，双队列组容器样式齐备", () => {
  assert.match(styleCss, /--followup-fg:\s*#/, "后续前景色 token 定义在 :root");
  assert.match(styleCss, /--followup-border:\s*(#|rgba\()/, "后续边框色 token");
  assert.match(styleCss, /--followup-bg:\s*(#|rgba\()/, "后续背景色 token");
  assert.match(styleCss, /\.steer-queue-group \{/, "双队列组容器样式");
  assert.match(styleCss, /\.steer-item-followup \{[^}]*var\(--followup-border\)/, "后续条目边框走 token");
  assert.match(styleCss, /\.steer-item-followup \.steer-item-badge \{[^}]*var\(--followup-fg\)/, "后续徽标前景/背景走 token");
  // 引导徽标沿用既有 warn token（两套配色可区分）。
  assert.match(styleCss, /\.steer-item-badge \{[^}]*var\(--warn-fg\)/);
});
