// 票 #704：左栏项目树元项目标签只显示项目名本身（去掉「（元项目）」后缀）。
// 票 #737：左栏图标改纯展示 span 后，元项目「固定」语义对齐为
//        entity-icon-fixed class + title「元项目图标固定」（不再是 button）。
//
// 覆盖 AC：
// - AC-1：元项目行的 .tree-label 文本恰好等于项目名（无「（元项目）」后缀）；
// - AC-2：业务项目行标签仍是项目名本身，无回归；
// - AC-3：元项目区分线索保留 —— tree-project-meta class 与固定图标
//        （span.entity-icon-fixed / title「元项目图标固定」）照旧渲染；
// - AC-4：仓库内不再残留 `${proj}（元项目）` 这类 label 拼接（静态断言）。
//
// 沿用既有前端单测 seam（同 tree-agent-tree-layout.test.mjs 口径）：
// 从前端源码按函数名切出真实实现，注入最小假 DOM，不引入浏览器。
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { WEB_DIR, loadFrontendSource, sliceFunction } from "./frontend-source.mjs";
import { setLocale, t } from "../web/js/i18n.js";

// 票 #733：界面文案已迁移到 i18n 字典；本文件断言口径仍是中文，
// 统一切到 zh locale，并把 t 注入全局（new Function 切片代码在全局作用域求值）。
setLocale("zh");
globalThis.t = t;

const source = await loadFrontendSource();

/** 切一个顶层 `const NAME = ...;` 声明（单行常量）。 */
function sliceConst(name) {
  const re = new RegExp(`^(?:export )?const ${name} = [^\\n]*?;`, "m");
  const match = re.exec(source);
  assert.ok(match, `前端源码里找不到常量 ${name}`);
  return match[0].replace(/^export /, "");
}

/** 切一个顶层 `const NAME = {…};` 对象常量（可跨行）。 */
function sliceConstBlock(name) {
  const re = new RegExp(`^(?:export )?const ${name} = \\{[\\s\\S]*?\\};`, "m");
  const match = re.exec(source);
  assert.ok(match, `前端源码里找不到常量 ${name}`);
  return match[0].replace(/^export /, "");
}

const runtimeSource = `
  ${sliceConst("DEFAULT_ICONS")}
  ${sliceConst("FILE_TREE_INDENT")}
  ${sliceConst("FILE_TREE_ROOT_PAD")}
  ${sliceConstBlock("ACTOR_STATUS_RANK")}
  ${sliceFunction(source, "el")}
  ${sliceFunction(source, "treeRowPadding")}
  ${sliceFunction(source, "appendTreeGuides")}
  ${sliceFunction(source, "actorStatusDotNode")}
  ${sliceFunction(source, "flattenConversationTrees")}
  ${sliceFunction(source, "actorStatusFromTree")}
  ${sliceFunction(source, "iconOf")}
  ${sliceConst("COLLAPSED_AGENTS_STORAGE_KEY")}
  ${sliceConst("ASSISTANT_COLLAPSED_PATH")}
  ${sliceFunction(source, "loadCollapsedAgents")}
  ${sliceFunction(source, "saveCollapsedAgents")}
  ${sliceFunction(source, "collapsedAgentKey")}
  ${sliceFunction(source, "agentTreeVisibleFlat")}
  const localStorage = { getItem: () => null, setItem: () => {} };
  const collapsedAgents = loadCollapsedAgents();
  ${sliceFunction(source, "renderTree")}
  const ensureConversationTree = async () => false;
  const conversationTreeIndex = () => null;
  return { DEFAULT_ICONS, el, iconOf, renderTree };
`;

/** 最小假 DOM：只覆盖 renderTree 用到的元素形状。 */
function makeFakeDom() {
  const createElement = (tag) => {
    const node = {
      tagName: tag,
      className: "",
      textContent: "",
      title: "",
      style: {},
      attrs: {},
      dataset: {}, // 票 #741：renderTree 给 actor 行写 data-dot-* 登记身份。
      children: [],
      appendChild(child) { node.children.push(child); return child; },
      setAttribute(name, value) { node.attrs[name] = value; },
    };
    node.classList = {
      add(...names) {
        const set = new Set(node.className.split(/\s+/).filter(Boolean));
        for (const name of names) set.add(name);
        node.className = [...set].join(" ");
      },
    };
    return node;
  };
  const treeRoot = createElement("div");
  Object.defineProperty(treeRoot, "innerHTML", {
    get: () => "",
    set(value) { if (value === "") treeRoot.children.length = 0; },
  });
  return { document: { createElement, getElementById: (id) => (id === "tree" ? treeRoot : null) }, treeRoot };
}

/** 跑一次 renderTree（两个项目 + 指定 metaProject），返回树根子节点。 */
function renderTreeOnce({ metaProject = null } = {}) {
  const { document, treeRoot } = makeFakeDom();
  const noop = () => {};
  const state = {
    projects: ["meta", "proj-b"],
    metaProject,
    projectIcons: {},
    assistantByProject: { meta: { icon: null }, "proj-b": { icon: null } },
    assistantStatus: {},
    agentsStatus: {},
    projectReportsEnabled: {},
    conversations: [],
  };
  const runtime = new Function(
    "document", "state", "selected", "expandedProjects", "agentsCache",
    "unreadConversations", "render", "saveExpandedProjects", "setMobilePanel",
    "setSelected", "openProjectSettings",
    "openAssistantEditor", "openAgentEditor", "openIconPicker", "saveEntityIcon",
    "actorStatusDotPresentation", "assistantDisplayNameFor",
    "fileBrowser", "fileTreeCollapsed", "fileTreeRootOps", "renderFileTreeInline", "toggleInlineFileTree",
    "reportBrowser", "reportTreeCollapsed", "renderReportTreeInline", "toggleInlineReportTree",
    runtimeSource,
  )(
    document, state, null, new Set(["meta", "proj-b"]), {},
    null, noop, noop, noop, noop, noop,
    noop, noop, noop, noop,
    // 票 #742：集合版映射恒返回数组，桩同步形状（空 = 无点）。
    () => [], () => "项目助理",
    null, true, () => null, noop,
    { project: null }, true, noop, noop,
  );
  runtime.renderTree();
  return treeRoot.children;
}

const projectRows = (rows) => rows.filter((n) => n.className.includes("tree-project"));
const labelOf = (node) => node.children.find((c) => c.className === "tree-label")?.textContent ?? null;

test("AC-1：元项目行 .tree-label 文本恰好等于项目名 meta（无「（元项目）」后缀）", () => {
  const rows = renderTreeOnce({ metaProject: "meta" });
  const metaRow = projectRows(rows).find((n) => n.className.includes("tree-project-meta"));
  assert.ok(metaRow, "应存在带 tree-project-meta class 的元项目行");
  assert.equal(labelOf(metaRow), "meta", "标签应恰好是项目名本身");
});

test("AC-2：业务项目行标签仍是项目名本身（无回归）", () => {
  const rows = renderTreeOnce({ metaProject: "meta" });
  const businessRow = projectRows(rows).find((n) => !n.className.includes("tree-project-meta"));
  assert.ok(businessRow, "应存在业务项目行");
  assert.equal(labelOf(businessRow), "proj-b");
});

test("AC-3：元项目区分线索保留 —— tree-project-meta class 与固定图标照旧（票 #737 起为纯展示 span）", () => {
  const rows = renderTreeOnce({ metaProject: "meta" });
  const metaRow = projectRows(rows).find((n) => n.className.includes("tree-project-meta"));
  const fixedIcon = metaRow.children.find((c) => c.className.includes("entity-icon"));
  assert.ok(fixedIcon, "元项目行应仍渲染图标");
  assert.equal(fixedIcon.tagName, "span", "图标是纯展示 span，不再是可点击 button");
  assert.equal(fixedIcon.onclick, undefined, "图标不再挂点击动作");
  assert.ok(fixedIcon.className.split(/\s+/).includes("entity-icon-fixed"), "元项目图标应保留 entity-icon-fixed");
  assert.equal(fixedIcon.title, "元项目图标固定");
});

test("AC-4：tree.js 不再残留 label 拼接「（元项目）」", async () => {
  const treeSrc = await readFile(join(WEB_DIR, "js", "tree.js"), "utf8");
  assert.ok(!treeSrc.includes("（元项目）"), "tree.js 不应再有「（元项目）」后缀拼接");
});