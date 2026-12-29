// 票 #765（父 spec #763）：系统设置「Blob 审计」页签（前端侧）。
//
// 覆盖（逐条对应 issue AC）：
// - AC-1：index.html 有 data-tab="blobs" 导航按钮（drawer-nav-item 平级）
//   + tab-blobs 容器；settings-tabs.js 接线且每次切入重拉（不进一次性缓存）。
// - AC-2：面板数据来自 GET /api/blobs，无缓存（静态断言调用点 + 接线顺序）。
// - AC-3：逐条渲染 名称/kind/大小/归属/创建时间；归属缺失占位；展示按 createdAt 倒序。
// - AC-4：名称是新标签页链接（target="_blank" rel="noopener noreferrer"）。
// - AC-5：空态占位文案（不渲染空表格）；truncated 时显示截断提示。
// - AC-7：新增前端文件 blobs-drawer.js 已进 frontend-source.mjs 清单。
//
// 行为检查沿用仓库既有 seam：读真实模块源码，去掉 import/export 后放进
// vm 沙箱注入 t / el / formatBytes / fetch 垫片跑（环境无浏览器）。

import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { FRONTEND_SCRIPT_FILES, WEB_DIR } from "./frontend-source.mjs";
import { setLocale, t } from "../web/js/i18n.js";
import { formatBytes } from "../web/js/format-bytes.js";

// 本文件断言口径是 zh 文案；与 model-groups-web.test.mjs 同款切到 zh locale。
setLocale("zh");

const indexHtml = await readFile(join(WEB_DIR, "index.html"), "utf8");
const settingsTabsSrc = await readFile(join(WEB_DIR, "js", "settings-tabs.js"), "utf8");
const blobsSrc = await readFile(join(WEB_DIR, "js", "blobs-drawer.js"), "utf8");

// ── 最小 DOM 垫片（够 appendChild / textContent / innerHTML 用） ────────

class FakeNode {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.childNodes = [];
    this.className = "";
    this.dataset = {};
    this._text = "";
  }
  get textContent() { return this._text + this.childNodes.map((c) => c.textContent).join(""); }
  set textContent(value) {
    this.childNodes = [];
    this._text = String(value ?? "");
  }
  get innerHTML() { return this._text; }
  set innerHTML(value) { this.textContent = ""; this._text = String(value ?? ""); }
  appendChild(node) { this.childNodes.push(node); return node; }
}

/** 收集子树里满足条件的节点（含自身以外的所有后代）。 */
function collect(root, pred) {
  const out = [];
  const walk = (n) => {
    for (const c of n.childNodes) {
      if (pred(c)) out.push(c);
      walk(c);
    }
  };
  walk(root);
  return out;
}

// ── 把真实模块源码放进 vm 沙箱（剥 import/export，注入依赖） ────────────

let fetchImpl = async () => { throw new Error("fetch 未设置"); };
const sandbox = {
  t,
  formatBytes,
  el: (tag, className, text) => {
    const n = new FakeNode(tag);
    if (className) n.className = className;
    if (text !== undefined) n.textContent = text;
    return n;
  },
  fetch: (...args) => fetchImpl(...args),
  console,
};
vm.createContext(sandbox);
vm.runInContext(blobsSrc.replace(/^import .*;\n/gm, "").replace(/^export /gm, ""), sandbox);

/** 以给定 /api/blobs 响应跑一次 renderDrawerBlobs，返回 panel。 */
async function renderWith(data, { ok = true } = {}) {
  fetchImpl = async () => ({ ok, json: async () => data });
  const panel = new FakeNode("div");
  await sandbox.renderDrawerBlobs(panel);
  return panel;
}

const ENTRY_A = {
  id: "11111111-1111-1111-1111-111111111111",
  name: "old.txt",
  size: 2048,
  mime: "text/plain",
  kind: "text",
  project: "proj-a",
  agentPath: "agents/dev",
  createdAt: "2026-12-01T00:00:00.000Z",
};
const ENTRY_B = {
  ...ENTRY_A,
  id: "22222222-2222-2222-2222-222222222222",
  name: "new.txt",
  createdAt: "2026-12-02T00:00:00.000Z",
};

// ── AC-1：导航按钮 + 容器 + settings-tabs 接线 ──────────────────────────

test("AC-1：index.html 有 blobs 导航按钮（drawer-nav-item 平级）与 tab-blobs 容器", () => {
  assert.match(indexHtml, /data-tab="blobs"/, "导航里有 data-tab=\"blobs\"");
  assert.match(indexHtml, /class="drawer-nav-item"[^>]*data-tab="blobs"/,
    "导航项带 drawer-nav-item class（与既有页签平级）");
  assert.match(indexHtml, /<div id="tab-blobs" class="drawer-tab hidden"><\/div>/,
    "右侧有 tab-blobs 容器");
});

test("AC-1/AC-2：settings-tabs.js 接线 blobs，且每次切入重拉（不进一次性缓存）", () => {
  assert.match(settingsTabsSrc, /"tab-blobs"/, "隐藏/显示切换清单包含 tab-blobs");
  assert.match(settingsTabsSrc, /import \{ renderDrawerBlobs \} from "\.\/blobs-drawer\.js"/,
    "settings-tabs.js 引入 renderDrawerBlobs");
  const branch = settingsTabsSrc.indexOf('if (tab === "blobs")');
  assert.ok(branch > 0, "switchSettingsTab 有 blobs 分支");
  assert.match(settingsTabsSrc.slice(branch, branch + 200),
    /await renderDrawerBlobs\(panel\);\s*\n\s*return;/,
    "blobs 分支渲染后直接 return");
  const cacheGate = settingsTabsSrc.indexOf("if (!settingsLoadedTabs.has(tab))");
  assert.ok(branch < cacheGate, "blobs 分支在 settingsLoadedTabs 缓存判定之前 return（不缓存）");
});

// ── AC-2：数据来自 GET /api/blobs ───────────────────────────────────────

test("AC-2：面板调用既有 GET /api/blobs，不新增接口/参数", () => {
  assert.match(blobsSrc, /fetch\("\/api\/blobs"\)/, "渲染入口 fetch /api/blobs");
  assert.ok(!/fetch\("\/api\/blobs\?/.test(blobsSrc), "不带查询参数");
});

// ── AC-3：逐条渲染 + 倒序 + 归属占位 ────────────────────────────────────

test("AC-3：列表按 createdAt 倒序渲染，字段齐全（名称/kind/大小/归属/时间）", async () => {
  const panel = await renderWith({ entries: [ENTRY_A, ENTRY_B], truncated: false });
  const rows = collect(panel, (n) => n.tagName === "TR" && n.childNodes.some((c) => c.tagName === "TD" && c.className === "v"));
  assert.equal(rows.length, 2, "两条 blob 各一行（表头行不算数据行）");
  const firstRowText = rows[0].textContent;
  assert.ok(firstRowText.includes("new.txt"), "最新一条（B）排在第一行");
  assert.ok(rows[1].textContent.includes("old.txt"));
  assert.ok(firstRowText.includes("text"), "kind 列");
  assert.ok(firstRowText.includes(formatBytes(2048)), `大小列走 formatBytes（${formatBytes(2048)}）`);
  assert.ok(firstRowText.includes("proj-a / agents/dev"), "归属列 project + agentPath");
  assert.ok(!firstRowText.includes("2026-12-"), "时间列是本格式，不是原始 ISO 串");
});

test("AC-3：归属缺失显示占位；只有一边时只显示有的那一边", () => {
  assert.equal(sandbox.blobOwnerText({ project: null, agentPath: null }), t("blobs.unattributed"));
  assert.equal(sandbox.blobOwnerText({ project: "", agentPath: "" }), t("blobs.unattributed"));
  assert.equal(sandbox.blobOwnerText({ project: "p", agentPath: null }), "p");
  assert.equal(sandbox.blobOwnerText({ project: null, agentPath: "a/b" }), "a/b");
});

test("AC-3：倒序是纯拷贝（不改后端返回的原数组）", () => {
  const input = [ENTRY_A, ENTRY_B];
  const out = sandbox.blobsNewestFirst(input);
  assert.equal(out[0].id, ENTRY_B.id);
  assert.equal(input[0].id, ENTRY_A.id, "原数组顺序不变（后端语义不动）");
});

// ── AC-4：名称在新标签页打开 ────────────────────────────────────────────

test("AC-4：名称链接 target=_blank + rel=noopener noreferrer，href 指向 /api/blobs/<id>", async () => {
  const panel = await renderWith({ entries: [ENTRY_B], truncated: false });
  const links = collect(panel, (n) => n.tagName === "A");
  assert.equal(links.length, 1);
  assert.equal(links[0].href, `/api/blobs/${ENTRY_B.id}`);
  assert.equal(links[0].target, "_blank");
  assert.equal(links[0].rel, "noopener noreferrer");
});

// ── AC-5：空态与截断提示 ────────────────────────────────────────────────

test("AC-5：空态显示占位文案，不渲染表格", async () => {
  const panel = await renderWith({ entries: [], truncated: false });
  assert.equal(collect(panel, (n) => n.tagName === "TABLE").length, 0, "空态不渲染空表格");
  assert.ok(panel.textContent.includes(t("blobs.empty")), "有空态占位文案");
});

test("AC-5：truncated=true 时显示「只显示前 N 条」提示", async () => {
  const panel = await renderWith({ entries: [ENTRY_A, ENTRY_B], truncated: true });
  const notice = collect(panel, (n) => n.className === "muted")
    .map((n) => n.textContent)
    .join("");
  assert.ok(notice.includes("已截断"), `截断提示含「已截断」：${notice}`);
  assert.ok(notice.includes("2"), `截断提示含条数 {count}=2：${notice}`);
});

test("错误路径：接口失败显示错误信息（不白屏）", async () => {
  const panel = await renderWith({ error: "boom" }, { ok: false });
  assert.ok(panel.textContent.includes("boom"), `错误面板展示后端 error：${panel.textContent}`);
  assert.equal(collect(panel, (n) => n.tagName === "TABLE").length, 0);
});

// ── AC-7：新前端文件进清单 ──────────────────────────────────────────────

test("AC-7：blobs-drawer.js 在 frontend-source.mjs 的脚本清单里", () => {
  assert.ok(FRONTEND_SCRIPT_FILES.includes("js/blobs-drawer.js"),
    "FRONTEND_SCRIPT_FILES 应包含 js/blobs-drawer.js");
});