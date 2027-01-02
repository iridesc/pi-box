// 票 #785（父 spec #783）：顶栏「工件库」弹窗（前端侧）。
// 票 #793（父 spec #783）：预览改为浮层（AC-1…AC-5 按 #793 口径重验）。
// 票 #813：text 工件中 Markdown（.md/.markdown/.mdx）走既有 markdownBlock
// 管线默认渲染 + 「渲染 / 源码」切换；非 md 纯文本不变；1 MB 上限不变。
//
// 覆盖（逐条对应 issue AC）：
// - AC-1：顶栏 #open-blobs 按钮 + #blobs-modal 弹窗外壳；ESC / 点遮罩外关闭接线；
//   #open-blobs 是 header 里唯一的 margin-left:auto 靠右推手（两按钮一起
//   顶到右缘，⚙ 设置 自身无 auto 边距），且右侧占用实测从 #open-blobs 左缘起算。
// - AC-2：列表五列（名称 / kind / 大小 / 归属 / 创建时间）；归属缺分量省略、
//   全缺占位；每次打开弹窗重置到第 1 页重新拉取。
// - AC-3：kind 下拉（全部 + 6 枚举）、project 下拉（全部 + 接口 projects）、
//   会话 id 精确搜索；任一条件变化回到第 1 页；无结果显示空态文案。
// - AC-4：每页 50 条；分页条首/末页对应按钮禁用。
// - #793 AC-1…AC-5：点名称弹预览浮层（覆盖列表之上的居中面板）；
//   × / 点遮罩 / Esc 三种方式关闭且不误关主弹窗，关闭后筛选/页码不变；
//   text >1 MB 不内联；binary 不打开浮层；旧列表下预览区已移除。
// - AC-6：旧「Blob 审计」设置页签彻底移除（按钮 / 接线 / 容器 / 旧模块 / 旧 key）。
// - AC-8：新前端模块进 frontend-source.mjs 清单。
//
// 行为检查沿用仓库既有 seam：读真实模块源码，剥掉 import/export 后放进 vm 沙箱，
// 注入 t / el / formatBytes / fetch / 最小 document 垫片跑（环境无浏览器）。

import test from "node:test";
import assert from "node:assert/strict";
import { readFile, access } from "node:fs/promises";
import { join } from "node:path";
import vm from "node:vm";
import { FRONTEND_SCRIPT_FILES, WEB_DIR } from "./frontend-source.mjs";
import { setLocale, t } from "../web/js/i18n.js";
import { formatBytes } from "../web/js/format-bytes.js";

// 本文件断言口径是 zh 文案；与 model-groups-web.test.mjs 同款切到 zh locale。
setLocale("zh");

const indexHtml = await readFile(join(WEB_DIR, "index.html"), "utf8");
const css = await readFile(join(WEB_DIR, "style.css"), "utf8");
const settingsTabsSrc = await readFile(join(WEB_DIR, "js", "settings-tabs.js"), "utf8");
const blobsSrc = await readFile(join(WEB_DIR, "js", "blobs-modal.js"), "utf8");
const selectFieldSrc = await readFile(join(WEB_DIR, "js", "select-field.js"), "utf8");

// ── 最小 DOM 垫片（够本模块用到的 appendChild / innerHTML / classList） ────────

class FakeNode {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.childNodes = [];
    this.className = "";
    this.dataset = {};
    this.disabled = false;
    this.parentNode = null;
    this.attrs = {};
    this._classes = new Set();
    this._text = "";
  }
  setAttribute(name, value) { this.attrs[name] = String(value); }
  get classList() {
    const classes = this._classes;
    return {
      add: (name) => classes.add(name),
      remove: (name) => classes.delete(name),
      contains: (name) => classes.has(name),
      toggle: (name, on) => (on ? classes.add(name) : classes.delete(name)),
    };
  }
  get textContent() { return this._text + this.childNodes.map((c) => c.textContent).join(""); }
  set textContent(value) {
    this.childNodes = [];
    this._text = String(value ?? "");
  }
  get innerHTML() { return this._text; }
  set innerHTML(value) { this.childNodes = []; this._text = String(value ?? ""); }
  appendChild(node) { node.parentNode = this; this.childNodes.push(node); return node; }
  // 票 #813：渲染/源码切换按钮要插到标题栏内（× 之前），需要 insertBefore。
  insertBefore(node, reference) {
    node.parentNode = this;
    const index = this.childNodes.indexOf(reference);
    if (index < 0) this.childNodes.push(node);
    else this.childNodes.splice(index, 0, node);
    return node;
  }
  replaceChildren(...nodes) { this.childNodes = nodes.slice(); this._text = ""; }
  // 票 #793：浮层关闭靠 remove()；父节点引用由 appendChild 维护。
  remove() {
    if (!this.parentNode) return;
    const siblings = this.parentNode.childNodes;
    const index = siblings.indexOf(this);
    if (index >= 0) siblings.splice(index, 1);
    this.parentNode = null;
  }
}

/** 收集子树里满足条件的节点（不含自身）。 */
function collect(root, pred) {
  const out = [];
  const walk = (node) => {
    for (const child of node.childNodes) {
      if (pred(child)) out.push(child);
      walk(child);
    }
  };
  walk(root);
  return out;
}

/** 按 id 找节点（垫片没有真实 id 索引，遍历一次）。 */
function findById(root, id) {
  return collect(root, (node) => node.id === id)[0] ?? null;
}

// ── 把真实模块源码放进 vm 沙箱（剥 import/export，注入依赖） ────────────

let fetchUrls = [];
let fetchImpl = async () => { throw new Error("fetch 未设置"); };
// 票 #813：markdownBlock 探针——真实渲染由 conversation-body 自己的测试覆盖，
// 这里只验工件库的路由：.md 走 markdownBlock、非 md 不走。
const markdownBlockCalls = [];
const body = new FakeNode("div");
const modal = new FakeNode("div");
modal.id = "blobs-modal";
const modalTitle = new FakeNode("h2");
modalTitle.id = "blobs-modal-title";
const entryButton = new FakeNode("button");
entryButton.id = "open-blobs";
const knownNodes = new Map([
  ["blobs-body", body],
  ["blobs-modal", modal],
  ["blobs-modal-title", modalTitle],
  ["open-blobs", entryButton],
  ["close-blobs", new FakeNode("button")],
]);

// 票 #793：document 级 keydown 监听要捕获下来，才能测 Esc 关浮层/关主弹窗。
const keydownListeners = [];
const documentShim = {
  createElement: (tag) => new FakeNode(tag),
  // 弹窗内容里由本模块创建的节点（筛选栏建完就有了）按 id 现查。
  getElementById: (id) => findById(body, id) ?? knownNodes.get(id) ?? null,
  addEventListener: (type, fn) => {
    if (type === "keydown") keydownListeners.push(fn);
  },
};

/** 模拟按 Esc（逐个触发已注册的 keydown 监听）。 */
function pressEscape() {
  for (const fn of keydownListeners) fn({ key: "Escape" });
}

/** 当前预览浮层节点（不在则 null）。 */
function previewOverlay() {
  return findById(body, "blobs-preview-overlay");
}

const sandbox = {
  t,
  formatBytes,
  document: documentShim,
  URLSearchParams,
  el: (tag, className, text) => {
    const node = new FakeNode(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  },
  fetch: (url, ...rest) => {
    fetchUrls.push(String(url));
    return fetchImpl(url, ...rest);
  },
  markdownBlock: (text) => {
    markdownBlockCalls.push(String(text ?? ""));
    const node = new FakeNode("div");
    node.className = "markdown-body";
    node.textContent = String(text ?? "");
    return node;
  },
  console,
};
vm.createContext(sandbox);
// selectField / setSelectOptions 也要在同一沙箱里跑：它们在宿主 realm 会
// 引用到宿主不存在的全局 document。
const stripModuleSyntax = (src) => src.replace(/^import .*;\n/gm, "").replace(/^export /gm, "");
vm.runInContext(stripModuleSyntax(selectFieldSrc), sandbox);
vm.runInContext(stripModuleSyntax(blobsSrc), sandbox);

/** 以给定 /api/blobs 响应跑一次 openBlobsModal，返回记录的请求 URL。 */
async function openWith(data, { ok = true } = {}) {
  fetchUrls = [];
  fetchImpl = async () => ({ ok, status: ok ? 200 : 500, json: async () => data });
  sandbox.openBlobsModal();
  // openBlobsModal 不返回 promise；让出一轮微任务队列等 loadBlobs 走完。
  await new Promise((resolve) => setImmediate(resolve));
  return fetchUrls;
}

const LIST = {
  entries: [
    {
      id: "11111111-1111-1111-1111-111111111111",
      name: "old.txt",
      size: 2048,
      kind: "text",
      project: "proj-a",
      agentPath: "agents/dev",
      createdAt: "2026-12-01T00:00:00.000Z",
    },
    {
      id: "22222222-2222-2222-2222-222222222222",
      name: "new.txt",
      size: 4096,
      kind: "text",
      project: "proj-b",
      agentPath: null,
      createdAt: "2026-12-02T00:00:00.000Z",
    },
  ],
  total: 2,
  page: 1,
  pageSize: 50,
  projects: ["proj-a", "proj-b"],
};

// ── AC-1：顶栏入口 + 弹窗外壳 + 关闭接线 ────────────────────────────────

test("AC-1：顶栏有 #open-blobs 按钮，位置紧挨 #open-settings 之前", () => {
  const visible = indexHtml.replace(/<!--[\s\S]*?-->/g, "");
  const settingsAt = visible.indexOf('id="open-settings"');
  const blobsAt = visible.indexOf('id="open-blobs"');
  assert.ok(settingsAt > 0, "⚙ 设置 按钮仍在");
  assert.ok(blobsAt > 0 && blobsAt < settingsAt, "工件库入口在 ⚙ 设置 之前（同排相邻）");
  assert.match(visible, /<button id="open-blobs"[^>]*>/, "入口是 button");
  // 顶栏既有摆放不回归：头像条 / 信箱入口 / 代理路由区元素都还在原位。
  for (const id of ["active-agent-strip", "proxy-routes-strip", "awaiting-inbox-entry"]) {
    assert.ok(visible.indexOf(`id="${id}"`) < blobsAt, `${id} 仍排在新按钮之前`);
  }
});

// 布局前提（票 #785 返工 F-1）：DOM 顺序本身不决定靠右；只有
// margin-left:auto 推手 + 元素顺序共同决定布局。推手若在 ⚙ 设置 上，
// 工件库会停在 h1 右侧；推手必须在 #open-blobs 上才能两按钮一起贴右缘。
test("AC-1：#open-blobs 是唯一靠右推手，#open-settings 无 auto 边距", () => {
  // 注释里也提到 margin-left，先剥掉注释再扫规则。
  const noComments = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const pushers = [...noComments.matchAll(/([^{}]+)\{[^}]*margin-left: auto[^}]*\}/g)]
    .map((m) => m[1].trim())
    .filter((sel) => sel.includes("open-settings") || sel.includes("open-blobs"));
  assert.deepEqual(pushers, ["#open-blobs"], "顶栏靠右推手只有 #open-blobs");
  const settingsRules = [...noComments.matchAll(/#open-settings \{[^}]*\}/g)].map((m) => m[0]);
  assert.ok(settingsRules.length > 0, "#open-settings 规则存在");
  for (const rule of settingsRules) {
    assert.ok(!/margin-left/.test(rule), `#open-settings 不得带 margin-left 声明：${rule}`);
  }
});

test("AC-1：右侧占用实测从 #open-blobs 左缘起算（不是 ⚙ 设置）", async () => {
  const activeSessionsSrc = await readFile(join(WEB_DIR, "js", "active-sessions.js"), "utf8");
  const fnStart = activeSessionsSrc.indexOf("function syncActiveStripSideReserve");
  const fnEnd = activeSessionsSrc.indexOf("export function relayoutHeaderAfterInboxVisibilityChange", fnStart);
  assert.ok(fnStart > 0 && fnEnd > fnStart, "syncActiveStripSideReserve 可定位");
  const reserveFn = activeSessionsSrc.slice(fnStart, fnEnd);
  assert.ok(reserveFn.includes('document.getElementById("open-blobs")'),
    "syncActiveStripSideReserve 应实测 #open-blobs");
  assert.match(reserveFn, /headerRect\.right - blobs\.getBoundingClientRect\(\)\.left/,
    "右侧占用从 #open-blobs 左缘起算");
  assert.ok(!reserveFn.includes('getElementById("open-settings")'),
    "不再从 ⚙ 设置 起算（两按钮一起被推手顶到右缘）");
});

test("AC-1：有 #blobs-modal 弹窗外壳（modal-content + head + × 关闭）", () => {
  const visible = indexHtml.replace(/<!--[\s\S]*?-->/g, "");
  const modalHtml = visible.slice(visible.indexOf('<div id="blobs-modal"'));
  assert.match(modalHtml.slice(0, 600), /class="modal hidden"/, "默认 hidden");
  assert.match(modalHtml.slice(0, 600), /class="modal-content modal-settings"/, "复用既有弹窗骨架类");
  assert.match(modalHtml.slice(0, 600), /id="close-blobs" class="close-btn"/, "× 关闭按钮");
  assert.match(modalHtml.slice(0, 600), /id="blobs-body"/, "内容容器");
});

test("AC-1：ESC / 点遮罩外关闭接线（同既有弹窗口径）", () => {
  assert.match(blobsSrc, /document\.addEventListener\("keydown", \(event\) => \{/, "有 keydown 监听");
  const esc = blobsSrc.indexOf('if (event.key !== "Escape") return;');
  assert.ok(esc > 0, "ESC 分支存在");
  assert.match(blobsSrc.slice(esc, esc + 300), /closeBlobsModal\(\);/, "ESC 关弹窗");
  assert.match(blobsSrc, /if \(event\.target\.id === "blobs-modal"\) closeBlobsModal\(\);/,
    "点遮罩外（target 是遮罩本身）关闭");
});

test("AC-1：打开弹窗显示（去 hidden）、关闭加回 hidden，标题走 t()", async () => {
  await openWith(LIST);
  assert.ok(!modal.classList.contains("hidden"), "打开后不 hidden");
  assert.equal(modalTitle.textContent, t("blobs.modalTitle"), "标题走 i18n");
  sandbox.closeBlobsModal();
  assert.ok(modal.classList.contains("hidden"), "关闭后 hidden");
  assert.equal(entryButton.textContent, t("blobs.entryLabel"), "入口按钮文案走 i18n");
});

// ── AC-2：列表五列 + 归属/时间列口径 + 每次打开重拉 ──────────────────────

test("AC-2：数据来自 GET /api/blobs，且每次打开都重新拉取", async () => {
  const urls = await openWith(LIST);
  assert.equal(urls.length, 1, "打开弹窗恰好拉一次");
  assert.match(urls[0], /^\/api\/blobs\?/, "请求打 /api/blobs");
  const again = await openWith(LIST);
  assert.equal(again.length, 1, "再次打开再拉一次（无缓存）");
});

test("AC-2：五列表头齐全，逐行渲染 名称/kind/大小/归属/创建时间", async () => {
  await openWith(LIST);
  const table = collect(body, (node) => node.tagName === "TABLE")[0];
  assert.ok(table, "渲染出表格");
  const [headRow, ...dataRows] = table.childNodes;
  assert.equal(headRow.textContent,
    t("blobs.colName") + t("blobs.colKind") + t("blobs.colSize")
    + t("blobs.colOwner") + t("blobs.colCreated"), "表头五列按 AC-2 顺序");
  assert.equal(dataRows.length, 2, "两条数据行");
  const row = dataRows[0];
  assert.ok(row.textContent.includes("old.txt"), "名称列");
  assert.ok(row.textContent.includes("text"), "kind 列");
  assert.ok(row.textContent.includes(formatBytes(2048)), "大小列走 formatBytes");
  assert.ok(row.textContent.includes("proj-a / agents/dev"), "归属列 project + agentPath");
  assert.ok(!row.textContent.includes("2026-12-"), "时间列是本地时间格式，不是原始 ISO 串");
});

test("AC-2：归属缺失分量省略、全缺显示占位；时间不可解析时原样显示", () => {
  assert.equal(sandbox.blobOwnerText({ project: null, agentPath: null }), t("blobs.unattributed"));
  assert.equal(sandbox.blobOwnerText({ project: "", agentPath: "" }), t("blobs.unattributed"));
  assert.equal(sandbox.blobOwnerText({ project: "p", agentPath: null }), "p");
  assert.equal(sandbox.blobOwnerText({ project: null, agentPath: "a/b" }), "a/b");
  assert.equal(sandbox.blobCreatedText({ createdAt: "not-a-date" }), "not-a-date");
  assert.equal(sandbox.blobCreatedText({ createdAt: "" }), t("blobs.unattributed"));
});

// ── AC-3：筛选与搜索 → 请求参数 ────────────────────────────────────────

test("AC-3：kind 下拉是「全部 + 6 个枚举」，project 下拉是「全部 + 接口 projects」", async () => {
  await openWith(LIST);
  const kind = findById(body, "blobs-filter-kind");
  const project = findById(body, "blobs-filter-project");
  assert.ok(kind && project, "两个下拉都建出来了");
  assert.deepEqual(kind.childNodes.map((o) => o.value), ["", "image", "audio", "video", "pdf", "text", "binary"]);
  assert.equal(kind.childNodes[0].textContent, t("blobs.filterAll"), "首项是「全部」");
  assert.deepEqual(project.childNodes.map((o) => o.value), ["", "proj-a", "proj-b"]);
  assert.equal(project.childNodes[0].textContent, t("blobs.filterAll"), "首项是「全部」");
});

test("AC-3：project 下拉填入接口返回的 projects，并保留当前选中值", async () => {
  await openWith(LIST);
  const project = findById(body, "blobs-filter-project");
  assert.deepEqual(project.childNodes.map((o) => o.value), ["", "proj-a", "proj-b"]);
  sandbox.applyBlobsView({ project: "proj-a" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(project.value, "proj-a", "重新拉取后选中值仍在");
});

test("AC-3：会话 id 搜索框提交 ?conversationId=（精确）", async () => {
  await openWith(LIST);
  const search = findById(body, "blobs-search-conversation");
  assert.ok(search, "有会话 id 搜索框");
  search.value = " 42 ";
  findById(body, "blobs-search-apply").onclick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(fetchUrls.at(-1), /conversationId=42/, "搜索词去空白后作为精确参数");
  assert.match(fetchUrls.at(-1), /page=1/, "搜索后回到第 1 页");
});

test("AC-3：筛选条件变化回到第 1 页；空筛选不带该参数", async () => {
  await openWith(LIST);
  assert.equal(fetchUrls[0], "/api/blobs?page=1&pageSize=50", "初始请求只带分页参数");
  sandbox.applyBlobsView({ kind: "image" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(fetchUrls.at(-1), "/api/blobs?kind=image&page=1&pageSize=50");
  sandbox.applyBlobsView({ project: "proj-b", conversationId: "7" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(fetchUrls.at(-1),
    "/api/blobs?kind=image&project=proj-b&conversationId=7&page=1&pageSize=50",
    "多条件叠加（后端支持叠加筛选），且回到第 1 页");
  sandbox.applyBlobsView({ page: 3 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(fetchUrls.at(-1),
    "/api/blobs?kind=image&project=proj-b&conversationId=7&page=3&pageSize=50", "翻页保留既有筛选");
});

test("AC-3：无结果显示空态文案，不渲染空表格", async () => {
  await openWith({ entries: [], total: 0, page: 1, pageSize: 50, projects: [] });
  assert.equal(collect(body, (node) => node.tagName === "TABLE").length, 0, "空态不渲染空表格");
  assert.ok(body.textContent.includes(t("blobs.empty")), "有空态占位文案");
});

test("错误路径：接口失败显示后端 error（不白屏、不假装空列表）", async () => {
  await openWith({ error: "boom" }, { ok: false });
  const status = findById(body, "blobs-status");
  assert.ok(status.textContent.includes("boom"), `状态区展示后端 error：${status.textContent}`);
  assert.equal(collect(body, (node) => node.tagName === "TABLE").length, 0);
});

test("错误路径：响应形状不符按错误显示（不当空列表吞掉）", async () => {
  await openWith({ entries: "nope", total: 0, projects: [] });
  assert.ok(findById(body, "blobs-status").textContent.includes("读取工件列表失败"));
});

// ── AC-4：分页 ─────────────────────────────────────────────────────────

test("AC-4：每页 50 条，分页条是 ‹上一页 / 第 x/N 页 / 下一页›", async () => {
  const urls = await openWith({ ...LIST, total: 120 });
  assert.match(urls[0], /pageSize=50/, "每页 50 条");
  const pager = findById(body, "blobs-pager");
  const buttons = pager.childNodes.filter((n) => n.tagName === "BUTTON");
  assert.equal(buttons.length, 2, "上一页 / 下一页两个按钮");
  assert.equal(buttons[0].textContent, t("blobs.prevPage"));
  assert.equal(buttons[1].textContent, t("blobs.nextPage"));
  assert.equal(pager.childNodes[1].textContent, t("blobs.pageInfo", { page: 1, total: 3 }));
  assert.equal(buttons[0].disabled, true, "第 1 页禁用上一页");
  assert.equal(buttons[1].disabled, false, "非末页可下一页");
});

test("AC-4：末页禁用下一页；上一页拉前一页", async () => {
  await openWith({ ...LIST, total: 120 });
  const pager = findById(body, "blobs-pager");
  pager.childNodes.filter((n) => n.tagName === "BUTTON")[1].onclick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(fetchUrls.at(-1), /page=2/);
  sandbox.applyBlobsView({ page: 3 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(findById(body, "blobs-pager").childNodes[1].textContent,
    t("blobs.pageInfo", { page: 3, total: 3 }), "末页页码正确");
  assert.equal(findById(body, "blobs-pager").childNodes
    .filter((n) => n.tagName === "BUTTON")[1].disabled, true, "末页禁用下一页");
});

test("AC-4：总页数至少 1（空结果显示 1/1，不是 1/0）", () => {
  assert.equal(sandbox.blobPageCount(0), 1);
  assert.equal(sandbox.blobPageCount(1), 1);
  assert.equal(sandbox.blobPageCount(50), 1);
  assert.equal(sandbox.blobPageCount(51), 2);
});

// ── 票 #793 AC-1…AC-5：预览浮层 ────────────────────────────────────────

test("#793 AC-5：binary 名称不接预览处理器（原生新标签页下载，不打开浮层）", async () => {
  await openWith({
    entries: [{
      id: "b1", name: "archive.zip", size: 10, kind: "binary",
      project: null, agentPath: null, createdAt: "2026-12-02T00:00:00.000Z",
    }],
    total: 1, page: 1, pageSize: 50, projects: [],
  });
  const link = collect(body, (n) => n.tagName === "A")[0];
  assert.equal(link.onclick, undefined, "binary 不挂预览处理器");
  assert.equal(link.target, "_blank");
  assert.equal(link.rel, "noopener noreferrer");
  assert.equal(previewOverlay(), null, "binary 不产生浮层节点");
});

test("#793 AC-1：点可预览 kind 名称弹出浮层（阻止默认跳转，挂在弹窗内）", async () => {
  await openWith(LIST);
  const link = collect(body, (n) => n.tagName === "A")[0];
  assert.equal(typeof link.onclick, "function", "text 类型挂预览处理器");
  fetchImpl = async () => ({ ok: true, status: 200, text: async () => "" });
  let prevented = false;
  link.onclick({ preventDefault: () => { prevented = true; } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(prevented, "预览在弹窗内完成，阻止新标签页跳转");
  assert.match(fetchUrls.at(-1), /\/api\/blobs\//, "点名称后取该 blob 的预览内容");
  const overlay = previewOverlay();
  assert.ok(overlay, "浮层节点已建");
  assert.ok(overlay.parentNode === body, "浮层挂在 #blobs-body 内（工件库弹窗内）");
  assert.ok(overlay.className.includes("blobs-preview-backdrop"), "遮罩类");
  assert.equal(collect(overlay, (n) => n.className === "blobs-preview-panel").length, 1,
    "居中面板在遮罩内");
  assert.ok(overlay.textContent.includes("old.txt"), "浮层内显示工件名称");
});

test("#793 AC-3：image → <img>；audio/video → 原生播放器（带 controls）；pdf → iframe", async () => {
  await openWith(LIST);
  for (const [kind, tagName] of [["image", "IMG"], ["audio", "AUDIO"], ["video", "VIDEO"], ["pdf", "IFRAME"]]) {
    sandbox.showBlobPreview({ id: "x1", name: `f.${kind}`, size: 1, kind });
    const overlay = previewOverlay();
    const media = collect(overlay, (n) => n.tagName === tagName)[0];
    assert.ok(media, `${kind} 渲染出 <${tagName.toLowerCase()}>`);
    assert.equal(media.src, "/api/blobs/x1");
    if (tagName === "AUDIO" || tagName === "VIDEO") {
      assert.equal(media.controls, true, `${kind} 播放器带 controls`);
    }
    sandbox.closeBlobPreview();
  }
});

test("#793 AC-3：浮层提供「在新标签页打开」（target=_blank rel=noopener noreferrer）", async () => {
  await openWith(LIST);
  sandbox.showBlobPreview({ id: "x1", name: "a.png", size: 1, kind: "image" });
  const overlay = previewOverlay();
  const link = collect(overlay, (n) => n.tagName === "A")[0];
  assert.equal(link.textContent, t("blobs.openInNewTab"));
  assert.equal(link.href, "/api/blobs/x1");
  assert.equal(link.target, "_blank");
  assert.equal(link.rel, "noopener noreferrer");
});

test("#793 AC-2：× / 点遮罩 / Esc 三种方式关闭浮层，且都不误关主弹窗", async () => {
  await openWith(LIST);
  fetchImpl = async () => ({ ok: true, status: 200, text: async () => "" });

  const openPreview = () => {
    sandbox.showBlobPreview({ id: "x1", name: "a.png", size: 1, kind: "image" });
    assert.ok(previewOverlay(), "前置：浮层已打开");
    assert.ok(!modal.classList.contains("hidden"), "前置：主弹窗打开中");
  };

  // 方式 1：× 按钮。
  openPreview();
  const closeBtn = collect(previewOverlay(), (n) => n.tagName === "BUTTON")[0];
  assert.ok(closeBtn, "浮层内有 × 按钮");
  closeBtn.onclick();
  assert.equal(previewOverlay(), null, "× 关闭浮层");
  assert.ok(!modal.classList.contains("hidden"), "× 只关浮层，不关主弹窗");

  // 方式 2：点遮罩（target 是遮罩本身）；点面板内部不关。
  openPreview();
  const backdrop = previewOverlay();
  const panel = collect(backdrop, (n) => n.className === "blobs-preview-panel")[0];
  backdrop.onclick({ target: panel });
  assert.ok(previewOverlay(), "点面板内容不关闭");
  backdrop.onclick({ target: backdrop });
  assert.equal(previewOverlay(), null, "点遮罩关闭浮层");
  assert.ok(!modal.classList.contains("hidden"), "点遮罩只关浮层，不关主弹窗");

  // 方式 3：Esc。
  openPreview();
  pressEscape();
  assert.equal(previewOverlay(), null, "Esc 关闭浮层");
  assert.ok(!modal.classList.contains("hidden"), "Esc 只关浮层，不关主弹窗");

  // 浮层不在时 Esc 才关主弹窗（既有口径不回归）。
  pressEscape();
  assert.ok(modal.classList.contains("hidden"), "浮层关闭后 Esc 关主弹窗");
});

test("#793 AC-2：关闭浮层后筛选 / 页码状态不变（不重拉列表）", async () => {
  await openWith(LIST);
  sandbox.applyBlobsView({ kind: "image", page: 2 });
  await new Promise((resolve) => setImmediate(resolve));
  fetchUrls = [];
  sandbox.showBlobPreview({ id: "x1", name: "a.png", size: 1, kind: "image" });
  sandbox.closeBlobPreview();
  assert.deepEqual(fetchUrls, [], "开 / 关浮层都不触发列表重拉");
  assert.ok(collect(body, (n) => n.tagName === "TABLE").length > 0, "列表 DOM 未被重建");
});

test("#793 AC-5：旧列表下预览区已移除（无 #blobs-preview，源码 / 样式无残留）", async () => {
  await openWith(LIST);
  assert.equal(findById(body, "blobs-preview"), null, "弹窗内不再建预览区容器");
  assert.ok(!blobsSrc.includes('"blobs-preview"'), "模块源码不再引用旧预览区 id");
  assert.ok(!css.includes("#blobs-preview"), "样式无旧预览区 id 残留");
});

test("#793 AC-3：text ≤1 MB 取正文显示在浮层 <pre>", async () => {
  await openWith(LIST);
  fetchUrls = [];
  fetchImpl = async () => ({ ok: true, status: 200, text: async () => "hello artifacts" });
  sandbox.showBlobPreview({ id: "x1", name: "a.txt", size: 5, kind: "text" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(fetchUrls, ["/api/blobs/x1"], "text 预览取正文");
  const pre = collect(previewOverlay(), (n) => n.tagName === "PRE")[0];
  assert.ok(pre, "正文显示在浮层 <pre>");
  assert.equal(pre.textContent, "hello artifacts");
});

test("#793 AC-3：text >1 MB 不内联，浮层只留体积提示与下载入口", async () => {
  await openWith(LIST);
  fetchUrls = [];
  fetchImpl = async () => { throw new Error("不该取正文"); };
  sandbox.showBlobPreview({
    id: "x1", name: "big.txt", size: 1024 * 1024 + 1, kind: "text",
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(fetchUrls, [], "超限不 fetch 正文");
  const overlay = previewOverlay();
  assert.ok(overlay.textContent.includes(t("blobs.textTooLargeNotice", { size: formatBytes(1024 * 1024 + 1) })),
    `提示仅下载：${overlay.textContent}`);
  assert.equal(collect(overlay, (n) => n.tagName === "PRE").length, 0, "不渲染空 <pre>");
  assert.ok(collect(overlay, (n) => n.tagName === "A").length > 0, "下载入口仍在");
});

test("#793 AC-3：预览正文取失败时显示失败原因（不静默）", async () => {
  await openWith(LIST);
  fetchImpl = async () => ({ ok: false, status: 404 });
  sandbox.showBlobPreview({ id: "x1", name: "a.txt", size: 5, kind: "text" });
  await new Promise((resolve) => setImmediate(resolve));
  const overlay = previewOverlay();
  assert.ok(overlay.textContent.includes(t("blobs.previewFailedMessage", { status: 404 })),
    `展示失败原因：${overlay.textContent}`);
});

// ── 票 #813：Markdown 工件走既有 markdownBlock 管线 ────────

test("#813：Markdown 预览复用既有 markdownBlock（不自写解析、不引新依赖）", async () => {
  assert.match(blobsSrc, /import \{ markdownBlock \} from "\.\/conversation-body\.js"/,
    "从会话正文既有模块导入 markdownBlock");
});

test("#813 AC-1：.md / .markdown / .mdx（含大小写）的 text 工件按 Markdown 渲染，不出纯文本 <pre>", async () => {
  await openWith(LIST);
  for (const name of ["doc.md", "guide.markdown", "page.mdx", "UP.MD"]) {
    markdownBlockCalls.length = 0;
    const content = `# 标题\n\n- 条目\n\n\`\`\`js\nconst a = 1;\n\`\`\`\n`;
    fetchImpl = async () => ({ ok: true, status: 200, text: async () => content });
    sandbox.showBlobPreview({ id: "m1", name, size: content.length, kind: "text" });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(markdownBlockCalls, [content], `${name} 的正文交给 markdownBlock`);
    const overlay = previewOverlay();
    assert.equal(collect(overlay, (n) => n.className === "markdown-body").length, 1,
      `${name} 渲染出 markdown-body 节点`);
    assert.equal(collect(overlay, (n) => n.tagName === "PRE").length, 0,
      `${name} 不再以原始纯文本 <pre> 展示`);
    sandbox.closeBlobPreview();
  }
});

test("#813 AC-2：非 Markdown 的 text 工件仍按纯文本展示（不走 markdownBlock）", async () => {
  await openWith(LIST);
  markdownBlockCalls.length = 0;
  fetchImpl = async () => ({ ok: true, status: 200, text: async () => "plain text" });
  sandbox.showBlobPreview({ id: "x2", name: "notes.txt", size: 10, kind: "text" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(markdownBlockCalls, [], "非 md 不调 markdownBlock");
  const pre = collect(previewOverlay(), (n) => n.tagName === "PRE")[0];
  assert.ok(pre, "非 md 仍是 <pre> 纯文本");
  assert.equal(pre.textContent, "plain text");
  assert.equal(collect(previewOverlay(), (n) => n.tagName === "BUTTON").length, 1,
    "非 md 没有渲染/源码切换按钮（只有 ×）");
});

test("#813 AC-2：Markdown 默认渲染，「渲染 / 源码」切换复用文件面板文案与按钮口径", async () => {
  await openWith(LIST);
  markdownBlockCalls.length = 0;
  const content = "# t\n\n正文\n";
  fetchImpl = async () => ({ ok: true, status: 200, text: async () => content });
  sandbox.showBlobPreview({ id: "m2", name: "doc.md", size: content.length, kind: "text" });
  await new Promise((resolve) => setImmediate(resolve));
  const overlay = previewOverlay();
  const head = collect(overlay, (n) => n.className === "blobs-preview-head")[0];
  const buttons = head.childNodes.filter((n) => n.tagName === "BUTTON");
  assert.equal(buttons.length, 2, "标题栏内 × 与切换按钮各一");
  const [toggle, closeBtn] = buttons;
  assert.equal(toggle.textContent, t("files.source"), "默认渲染态，按钮文案是「源码」");
  assert.equal(toggle.className, "btn-secondary", "按钮口径同文件面板");
  assert.equal(closeBtn.textContent, "×", "× 仍在切换按钮之后");

  // 切到源码：原始文本进 <pre>，不再走 markdownBlock；文案变「渲染」。
  markdownBlockCalls.length = 0;
  toggle.onclick();
  assert.equal(toggle.textContent, t("files.rendered"), "源码态按钮文案是「渲染」");
  const pre = collect(overlay, (n) => n.tagName === "PRE")[0];
  assert.ok(pre && pre.textContent === content, "源码态展示原始正文");
  assert.deepEqual(markdownBlockCalls, [], "源码态不调 markdownBlock");

  // 切回渲染：重新走 markdownBlock，<pre> 消失。
  toggle.onclick();
  assert.equal(toggle.textContent, t("files.source"));
  assert.deepEqual(markdownBlockCalls, [content], "切回渲染重新走 markdownBlock");
  assert.equal(collect(overlay, (n) => n.tagName === "PRE").length, 0);
});

test("#813 AC-5：text >1 MB 不内联的上限行为保持（.md 同样受限，不 fetch、不渲染）", async () => {
  await openWith(LIST);
  fetchUrls = [];
  markdownBlockCalls.length = 0;
  fetchImpl = async () => { throw new Error("不该取正文"); };
  sandbox.showBlobPreview({
    id: "m3", name: "big.md", size: 1024 * 1024 + 1, kind: "text",
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(fetchUrls, [], "超限不 fetch 正文");
  assert.deepEqual(markdownBlockCalls, [], "超限不走 markdownBlock");
  const overlay = previewOverlay();
  assert.ok(overlay.textContent.includes(t("blobs.textTooLargeNotice", { size: formatBytes(1024 * 1024 + 1) })));
});

test("#813 AC-3：预览长行不撑破面板——源码/纯文本视图换行，宽块靠 .markdown-body 内滚", async () => {
  assert.match(css,
    /\.blobs-preview-panel pre\.file-code \{[^}]*white-space: pre-wrap/,
    "面板内 pre 改 pre-wrap（长行按容器宽度换行）");
  // 渲染视图的宽代码块 / 宽表格内滚复用 .markdown-body 既有样式，不另写一份。
  assert.match(css, /\.markdown-body pre \{[^}]*overflow: auto/);
  assert.match(css, /\.markdown-body table \{[^}]*max-width: 100%/);
});


// ── AC-6：旧「Blob 审计」页签移除 ───────────────────────────────────────

test("AC-6：设置页签的按钮 / 接线 / 容器都已移除", async () => {
  const visible = indexHtml.replace(/<!--[\s\S]*?-->/g, "");
  assert.ok(!visible.includes('data-tab="blobs"'), "导航里没有 blobs 页签");
  assert.ok(!visible.includes('id="tab-blobs"'), "没有 tab-blobs 容器");
  assert.ok(!settingsTabsSrc.includes("blobs"), "settings-tabs.js 不再涉及 blobs");
  await access(join(WEB_DIR, "js", "blobs-drawer.js")).then(
    () => assert.fail("旧渲染模块 blobs-drawer.js 应已删除"),
    () => {},
  );
});

test("AC-6：不再被复用的旧 i18n key 已清理，新 key 齐备", async () => {
  const zh = await readFile(join(WEB_DIR, "js", "strings.zh.js"), "utf8");
  const en = await readFile(join(WEB_DIR, "js", "strings.en.js"), "utf8");
  for (const stale of ["blobs.title", "blobs.truncatedNotice"]) {
    assert.ok(!zh.includes(`"${stale}"`), `zh 字典不该再有 ${stale}`);
    assert.ok(!en.includes(`"${stale}"`), `en 字典不该再有 ${stale}`);
  }
  const used = new Set([...blobsSrc.matchAll(/\bt\("([^"]+)"/g)].map((m) => m[1]));
  for (const key of used) {
    assert.ok(zh.includes(`"${key}"`), `zh 字典缺 ${key}`);
    assert.ok(en.includes(`"${key}"`), `en 字典缺 ${key}`);
  }
});

// ── AC-8：模块进清单 ────────────────────────────────────────────────────

test("AC-8：blobs-modal.js 在 frontend-source.mjs 的脚本清单里", () => {
  assert.ok(FRONTEND_SCRIPT_FILES.includes("js/blobs-modal.js"),
    "FRONTEND_SCRIPT_FILES 应包含 js/blobs-modal.js");
  assert.ok(!FRONTEND_SCRIPT_FILES.includes("js/blobs-drawer.js"),
    "旧模块不再留在清单里");
});

test("AC-8：入口模块已进 app.js 的模块图（副作用导入）", async () => {
  const appSrc = await readFile(join(WEB_DIR, "app.js"), "utf8");
  assert.match(appSrc, /import "\.\/js\/blobs-modal\.js";/, "app.js 副作用导入 blobs-modal.js");
});