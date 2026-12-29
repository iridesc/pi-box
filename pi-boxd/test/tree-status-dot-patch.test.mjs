// 票 #741 AC-5：会话状态变化不重绘左栏——applySnapshotDiff 在
// diff.conversations.size > 0 且未整树重建时，调用 patchTreeStatusDots
// 只 patch 左栏 actor 行的状态点（票 #742 后为 .tree-actor-dots 多点容器）。
//
// seam 沿用既有模式：映射 / 点构造 / patch 从拼接源码切真实实现；
// actorStatusFromTree 直接 import 零依赖的 conversation-tree.js；
// DOM 用最小 FakeElement 桩（dataset / querySelector(:scope > …) /
// insertBefore / remove）。
import test from "node:test";
import assert from "node:assert/strict";
import { loadFrontendSource, sliceFunction } from "./frontend-source.mjs";
import { setLocale, t } from "../web/js/i18n.js";

// 票 #733：界面文案已迁移到 i18n 字典；本文件断言口径仍是中文，
// 统一切到 zh locale，并把 t 注入全局（new Function 切片代码在全局作用域求值）。
setLocale("zh");
globalThis.t = t;

const source = await loadFrontendSource();

// ─── 最小 DOM 桩 ─────────────────────────────────────────────
class FakeEl {
  constructor(tag = "div") {
    this.tagName = tag;
    this.children = [];
    this.dataset = {};
    this.className = "";
    this.title = "";
    this.attrs = {};
    this.parentNode = null;
  }

  setAttribute(name, value) { this.attrs[name] = String(value); }

  getAttribute(name) { return name in this.attrs ? this.attrs[name] : null; }

  appendChild(child) {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  insertBefore(child, ref) {
    child.parentNode = this;
    const index = this.children.indexOf(ref);
    if (index < 0) this.children.push(child);
    else this.children.splice(index, 0, child);
    return child;
  }

  remove() {
    if (!this.parentNode) return;
    const index = this.parentNode.children.indexOf(this);
    if (index >= 0) this.parentNode.children.splice(index, 1);
    this.parentNode = null;
  }

  querySelector(selector) {
    if (selector === ":scope > .tree-actor-dots") {
      return this.children.find((c) => c.className.split(" ").includes("tree-actor-dots")) ?? null;
    }
    if (selector === ":scope > .tree-settings") {
      return this.children.find((c) => c.className.split(" ").includes("tree-settings")) ?? null;
    }
    throw new Error(`FakeEl 不支持的选择器：${selector}`);
  }

  querySelectorAll(selector) {
    if (selector === "[data-dot-actor]") {
      return this.children.filter((c) => c.dataset.dotActor !== undefined);
    }
    throw new Error(`FakeEl 不支持的选择器：${selector}`);
  }
}

// ─── 运行环境：真实映射 / 点构造 / patch + 真实 conversation-tree 聚合 ───
const treeModule = await import("../web/js/conversation-tree.js");
const { flattenConversationTrees, actorStatusFromTree } = treeModule;

const root = new FakeEl("div");
const stubDocument = {
  createElement: (tag) => new FakeEl(tag),
  getElementById: (id) => (id === "tree" ? root : null),
};

// 注意：new Function 的参数按值绑定，集合只能原地增删、不能重新赋值。
const unreadIds = new Set();
const runtimeSource = `
  ${sliceFunction(source, "el")}
  ${sliceFunction(source, "isHumanFacingConversation")}
  ${sliceFunction(source, "conversationStatusDotPresentation")}
  ${sliceFunction(source, "actorStatusDotPresentation")}
  ${sliceFunction(source, "makeStatusDot")}
  ${sliceFunction(source, "actorStatusDotNode")}
  ${sliceFunction(source, "patchTreeStatusDots")}
  return { el, patchTreeStatusDots };
`;

function makeRuntime() {
  return new Function(
    "document", "conversationTreeIndex", "actorStatusFromTree", "unreadConversations",
    runtimeSource,
  )(stubDocument, () => index, actorStatusFromTree, unreadIds);
}

// 一行 actor（助理 / Agent）：与 renderTree 写入的 data-dot-* 属性同形。
function actorRow(kind, project, path = null) {
  const row = new FakeEl("div");
  row.dataset.dotProject = project;
  row.dataset.dotActor = kind;
  if (path !== null) row.dataset.dotPath = path;
  return row;
}

const node = (over) => ({
  id: "1", title: null, actorName: "w", actorType: "agent", agentPath: "w",
  project: "proj-a", owner: null, parentConversationId: null,
  status: "idle", statusDetail: null, lastActivityAt: null, children: [],
  ...over,
});

let index = flattenConversationTrees([]);
const { patchTreeStatusDots } = makeRuntime();

// ─── 行为断言 ─────────────────────────────────────────────────

test("#741 AC-5：状态变化只改点容器（子点原位重建），不动行结构", () => {
  index = flattenConversationTrees([node({ status: "running" })]);
  const row = actorRow("agent", "proj-a", "w");
  const label = new FakeEl("span");
  const gear = new FakeEl("button");
  gear.className = "tree-settings";
  root.appendChild(row);
  row.appendChild(label);
  row.appendChild(gear);

  patchTreeStatusDots();
  let dots = row.querySelector(":scope > .tree-actor-dots");
  assert.ok(dots, "running 应补出点容器");
  assert.ok(row.children.indexOf(dots) < row.children.indexOf(gear),
    "点容器应在 ⚙ 之前（行尾区顺序 [容器][⚙]）");
  assert.equal(dots.children.length, 1);
  assert.ok(dots.children[0].className.includes("session-status-dot-running"), "绿闪点类");

  index = flattenConversationTrees([node({ status: "queued" })]);
  patchTreeStatusDots();
  assert.equal(row.children.length, 3, "行结构不变（label / 点容器 / ⚙）");
  dots = row.querySelector(":scope > .tree-actor-dots");
  assert.ok(dots.children[0].className.includes("session-status-dot-queued"), "queued → 黄静点类");
  assert.equal(dots.children[0].getAttribute("aria-label"), "排队中（等待并发）");
  assert.equal(dots.children[0].title, "排队中（等待并发）");

  index = flattenConversationTrees([node({ status: "idle" })]);
  unreadIds.clear();
  patchTreeStatusDots();
  assert.equal(row.querySelector(":scope > .tree-actor-dots"), null,
    "idle 且无未读 → 点容器移除");
  assert.equal(row.children.length, 2, "只剩 label / ⚙");
  root.children.length = 0;
});

test("#741 AC-5：多状态集合 → 容器内多点并列（红→绿→黄→蓝），容器仍只 1 个", () => {
  index = flattenConversationTrees([
    node({ id: "1", status: "running" }),
    node({ id: "2", status: "stuck" }),
    node({ id: "3", status: "queued" }),
  ]);
  unreadIds.add("1");
  const row = actorRow("agent", "proj-a", "w");
  root.appendChild(row);
  patchTreeStatusDots();
  const dots = row.querySelector(":scope > .tree-actor-dots");
  assert.equal(dots.children.length, 4, "红+绿+黄+蓝 4 点");
  assert.deepEqual(dots.children.map((d) => d.className.split(" ")[1]), [
    "session-status-dot-error", "session-status-dot-running",
    "session-status-dot-queued", "session-status-dot-unread",
  ], "顺序固定红→绿→黄→蓝");
  root.children.length = 0;
});

test("#741 AC-5：助理行按 assistant 聚合 patch；未读命中 → 蓝静点", () => {
  index = flattenConversationTrees([
    node({ id: "5", actorType: "assistant", actorName: null, agentPath: null, status: "idle", humanIntervened: true }),
  ]);
  const row = actorRow("assistant", "proj-a");
  root.appendChild(row);
  row.appendChild(new FakeEl("span"));
  unreadIds.add("5");
  patchTreeStatusDots();
  const dots = row.querySelector(":scope > .tree-actor-dots");
  assert.ok(dots, "有未读应补出点容器");
  assert.ok(dots.children[0].className.includes("session-status-dot-unread"));
  unreadIds.clear();
  root.children.length = 0;
});

// ─── 接线断言（静态）──────────────────────────────────────────

test("#741 AC-5：applySnapshotDiff 在 diff.conversations 变化时调 patchTreeStatusDots", () => {
  const diffSrc = sliceFunction(source, "applySnapshotDiff");
  assert.ok(diffSrc.includes("patchTreeStatusDots()"), "applySnapshotDiff 应调用 patch 函数");
  assert.match(diffSrc, /else if \(diff\.conversations\.size > 0\) patchTreeStatusDots\(\);/,
    "仅在未整树重建（renderTree 未走）且 diff.conversations 变化时 patch");
});

test("#741 AC-5：patch 只动 .tree-actor-dots 容器，不整树重建（无 innerHTML 清空）", () => {
  const patchSrc = sliceFunction(source, "patchTreeStatusDots");
  assert.ok(!patchSrc.includes("innerHTML"), "patch 不应整树重建（避免丢滚动 / 折叠态）");
  assert.ok(patchSrc.includes("tree-actor-dots"), "patch 只操作点容器元素（票 #742 多点）");
  const treeSrc = sliceFunction(source, "renderTree");
  assert.ok(treeSrc.includes("dataset.dotActor"), "renderTree 应登记 actor 身份供 patch 定位");
});