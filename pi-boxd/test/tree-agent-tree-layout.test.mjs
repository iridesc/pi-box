// 票 #442：左栏项目树把助理挪到 divider 下作为 Agent 树根 + 层级缩进 + 引导线。
//
// 覆盖 AC：
// - AC-1 / AC-6：渲染顺序 —— 文件/报告留在 divider 之前，助理挪到 divider
//   之后、直属 Agent 之前（报告行受 #457 开关约束，默认关；这里显式打开以验证顺序）；
// - AC-2：缩进 —— 助理（树根）28px（tree-level-1），直属 Agent 44px、
//   孙 Agent 60px……每级 +16px；
// - AC-3：引导线 —— 每个祖先一段 1px 竖线（数量 = 深度-1，列位按 16px
//   步长，根列 28px 对齐本树缩进），线样式复用 #371 的 .active-agent-guide，
//   行锚点 .tree-agent-node 为 position:relative；
// - AC-4：空态提示（tree-agent-empty）仍留 divider 下面；
// - AC-5：点击助理行 / Agent 行 / ⚙ 的选中与配置行为不变。
//
// 沿用既有前端单测 seam（同 active-sessions-modal.test.mjs 口径）：
// 从前端源码按函数/常量名切出真实实现，注入最小假 DOM 与计数桩，不引入浏览器。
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
const css = await readFile(join(WEB_DIR, "style.css"), "utf8");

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

// 真实实现（逐字切片）：renderTree 及其在本文件内的依赖；
// 浏览器边界（弹窗 / 选中 / 刷新）用计数桩替换。
// 票 #558：状态点改吃会话树同源索引 —— 树索引函数用真实实现，
// ensureConversationTree 的 fetch 边界用返回 false 的计数桩（不重绘）。
// 票 #737：左栏图标改纯展示 span，iconButton 已删除，不再注入。
function makeRuntimeSource(collapsedAgentsSeed = []) {
  return `
  ${sliceConst("DEFAULT_ICONS")}
  ${sliceConst("FILE_TREE_INDENT")}
  ${sliceConst("FILE_TREE_ROOT_PAD")}
  ${sliceConstBlock("ACTOR_STATUS_RANK")}
  ${sliceFunction(source, "el")}
  ${sliceFunction(source, "treeRowPadding")}
  ${sliceFunction(source, "appendTreeGuides")}
  ${sliceFunction(source, "actorStatusDotNode")}
  ${sliceFunction(source, "iconOf")}
  ${sliceFunction(source, "flattenConversationTrees")}
  ${sliceFunction(source, "actorStatusFromTree")}
  ${sliceConst("COLLAPSED_AGENTS_STORAGE_KEY")}
  ${sliceConst("ASSISTANT_COLLAPSED_PATH")}
  ${sliceFunction(source, "loadCollapsedAgents")}
  ${sliceFunction(source, "saveCollapsedAgents")}
  ${sliceFunction(source, "collapsedAgentKey")}
  ${sliceFunction(source, "agentTreeVisibleFlat")}
  // 票 #738 F-2：预置折叠集合可注入（渲染级断言用），默认空集 = 全展开。
  // 票 #796：setItem 记录到 __writes，断言折叠切换 / 展开的持久化写入。
  const collapsedSeed = ${JSON.stringify(JSON.stringify(collapsedAgentsSeed))};
  const __writes = [];
  const localStorage = { getItem: () => collapsedSeed, setItem: (k, v) => __writes.push([k, String(v)]) };
  const collapsedAgents = loadCollapsedAgents();
  ${sliceFunction(source, "renderTree")}
  const ensureConversationTree = async () => false;
  const conversationTreeIndex = () => null;
  return { DEFAULT_ICONS, el, actorStatusDotNode, iconOf, renderTree, __writes };
`;
}

/** 最小假 DOM：只覆盖 renderTree 用到的元素形状（className / style /
 *  classList.add / setAttribute / appendChild / onclick）。 */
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
  // renderTree 以 root.innerHTML = "" 清空重画；假 DOM 同步清掉子节点。
  Object.defineProperty(treeRoot, "innerHTML", {
    get: () => "",
    set(value) { if (value === "") treeRoot.children.length = 0; },
  });
  return { document: { createElement, getElementById: (id) => (id === "tree" ? treeRoot : null) }, treeRoot };
}

// 三层 Agent 树：w1（直属）→ sub（孙）→ leaf（曾孙）。
const AGENTS = [
  { path: "w1", name: "worker", parentPath: null, children: ["w1/sub"], scope: "project", locked: false },
  { path: "w1/sub", name: "sub", parentPath: "w1", children: ["w1/sub/leaf"], scope: "project", locked: false },
  { path: "w1/sub/leaf", name: "leaf", parentPath: "w1/sub", children: [], scope: "project", locked: false },
];

/** 跑一次 renderTree：返回树根子节点序列 + 各计数桩记录。
 *  票 #444：文件 / 报告两行改为左栏内联树根（点开在左栏内联展开），不再是
 *  「点开占第二栏」的 openProjectFiles / openProjectReports 入口。 */
function renderTreeOnce({ agents = AGENTS, selected = null, reportsEnabled = { "proj-a": true }, collapsedAgents = [] } = {}) {
  const { document, treeRoot } = makeFakeDom();
  const calls = { setSelected: [], setMobilePanel: [], openAssistantEditor: [], openAgentEditor: [], toggleInlineFileTree: [], toggleInlineReportTree: [] };
  const state = {
    projects: ["proj-a"],
    metaProject: null,
    projectIcons: {},
    assistantByProject: { "proj-a": { icon: null } },
    assistantStatus: {},
    agentsStatus: {},
    projectReportsEnabled: reportsEnabled,
    conversations: [],
  };
  const noop = () => {};
  const runtime = new Function(
    "document", "state", "selected", "expandedProjects", "agentsCache",
    "unreadConversations", "render", "saveExpandedProjects", "setMobilePanel",
    "setSelected", "openProjectSettings",
    "openAssistantEditor", "openAgentEditor", "openIconPicker", "saveEntityIcon",
    "actorStatusDotPresentation", "assistantDisplayNameFor",
    "fileBrowser", "fileTreeCollapsed", "fileTreeRootOps", "renderFileTreeInline", "toggleInlineFileTree",
    "reportBrowser", "reportTreeCollapsed", "renderReportTreeInline", "toggleInlineReportTree",
    makeRuntimeSource(collapsedAgents),
  )(
    document, state, selected, new Set(["proj-a"]), { "proj-a": agents },
    null, noop, noop,
    (panel) => calls.setMobilePanel.push(panel),
    (sel) => calls.setSelected.push(sel),
    noop,
    (proj) => calls.openAssistantEditor.push(proj),
    (opts) => calls.openAgentEditor.push(opts),
    noop, noop,
    // 票 #742：集合版映射恒返回数组，桩同步形状（空 = 无点）。
    () => [], () => "项目助理",
    null, true, () => null, noop,
    (proj) => calls.toggleInlineFileTree.push(proj),
    { project: null }, true, noop,
    (proj) => calls.toggleInlineReportTree.push(proj),
  );
  runtime.renderTree();
  return { rows: treeRoot.children, calls, writes: runtime.__writes };
}

/** 按特征 class 给每行定身份。 */
function rowSignature(node) {
  const c = node.className;
  if (c.includes("tree-project")) return "project";
  if (c.includes("tree-files")) return "files";
  if (c.includes("tree-reports")) return "reports";
  if (c.includes("tree-divider")) return "divider";
  if (c.includes("tree-assistant")) return "assistant";
  if (c.includes("tree-agent-node")) return "agent";
  if (c.includes("tree-agent-empty")) return "empty-hint";
  throw new Error(`未识别的行 class：${c}`);
}

const labelOf = (node) => node.children.find((c) => c.className === "tree-label")?.textContent ?? null;
const guidesOf = (node) => node.children.filter((c) => c.className === "active-agent-guide");
const click = (node) => node.onclick({ stopPropagation: () => {}, target: { closest: () => null } });

test("AC-1/AC-6：渲染顺序 —— 文件/报告在 divider 之前，助理挪到 divider 之后、直属 Agent 之前", () => {
  const { rows } = renderTreeOnce();
  assert.deepEqual(
    rows.map(rowSignature),
    ["project", "files", "reports", "divider", "assistant", "agent", "agent", "agent"],
    "展开项目后的行序列：助理不再与文件/报告同组，而是 divider 下的 Agent 树根",
  );
  assert.equal(labelOf(rows[4]), "项目助理", "divider 后第一行是助理");
  assert.equal(labelOf(rows[5]), "worker", "助理之后是直属 Agent（w1）");
});

test("AC-2：缩进 —— 助理 28px（tree-level-1），直属 44 / 孙 60 / 曾孙 76，每级 +16px", () => {
  const { rows } = renderTreeOnce();
  const assistant = rows.find((n) => n.className.includes("tree-assistant"));
  // 助理是树根：28px 来自 tree-level-1 class，不写行内 padding。
  assert.ok(assistant.className.split(/\s+/).includes("tree-level-1"), "助理保留 tree-level-1（28px 根缩进）");
  assert.equal(assistant.style.paddingLeft, undefined, "助理不写行内 padding（由 class 给 28px）");
  const agents = rows.filter((n) => n.className.includes("tree-agent-node"));
  assert.deepEqual(
    agents.map((n) => n.style.paddingLeft),
    ["44px", "60px", "76px"],
    "直属 Agent 44px、孙 60px、曾孙 76px（步长 16px）",
  );
});

test("AC-3：引导线 —— 数量 = 深度-1、列位按 16px 步长（根列 28px），助理根不画线", () => {
  const { rows } = renderTreeOnce();
  const assistant = rows.find((n) => n.className.includes("tree-assistant"));
  assert.equal(guidesOf(assistant).length, 0, "助理（树根）不画自己的线");
  const agents = rows.filter((n) => n.className.includes("tree-agent-node"));
  const guideColumns = (node) => guidesOf(node).map((g) => g.style.left);
  assert.deepEqual(guideColumns(agents[0]), ["28px"], "直属 Agent 画 1 段（根列）");
  assert.deepEqual(guideColumns(agents[1]), ["28px", "44px"], "孙 Agent 画 2 段（根列 + 直属列）");
  assert.deepEqual(guideColumns(agents[2]), ["28px", "44px", "60px"], "曾孙 Agent 画 3 段");
});

test("AC-3：线样式复用 #371 的 .active-agent-guide（同色值/线宽/不占布局），行锚点 position:relative", () => {
  assert.match(
    css,
    /\.active-agent-guide\s*\{[^}]*position:\s*absolute[^}]*width:\s*1px[^}]*background:\s*#30363d[^}]*pointer-events:\s*none/s,
    ".active-agent-guide 保持 #371 的线参数（1px / #30363d / 绝对定位不占布局）",
  );
  assert.match(css, /\.tree-agent-node\s*\{\s*position:\s*relative;\s*\}/, "Agent 行是引导线的定位锚点");
});

test("票 #500 AC-1：助理行项目分支竖段 └ 收口，子树末行各列竖段收口、非末行通高", () => {
  const { rows } = renderTreeOnce();
  const assistant = rows.find((n) => n.className.includes("tree-assistant"));
  const stub = assistant.children.find((c) => c.className === "tree-guide-root");
  assert.equal(stub.style.bottom, "50%", "助理行是项目分支列（12px）末行：竖段 └ 收口，不穿成「卜」");
  const files = rows.find((n) => n.className.includes("tree-files"));
  const filesStub = files.children.find((c) => c.className === "tree-guide-root");
  assert.equal(filesStub.style.bottom, undefined, "文件行下方还有同层行：竖段通高（├）");
  // Agent 链 w1 → sub → leaf：w1 / sub 后面还有后续行（通高），
  // leaf 是整棵树末行：三段竖线全部收口。
  const agents = rows.filter((n) => n.className.includes("tree-agent-node"));
  assert.deepEqual(guidesOf(agents[0]).map((g) => g.style.bottom), [undefined],
    "w1（直属）后面还有子树 / 兄弟位：通高");
  assert.deepEqual(guidesOf(agents[1]).map((g) => g.style.bottom), [undefined, undefined],
    "sub 后面还有 leaf：通高");
  assert.deepEqual(guidesOf(agents[2]).map((g) => g.style.bottom), ["50%", "50%", "50%"],
    "leaf 是子树末行：各列竖段都在横线处收口（└）");
});

test("票 #737 AC-1：左栏项目行 / 助理行图标是纯展示 span，不带点击动作与「点击修改图标」 title", () => {
  const { rows } = renderTreeOnce();
  const project = rows.find((n) => n.className.includes("tree-project"));
  const assistant = rows.find((n) => n.className.includes("tree-assistant"));
  const projIcon = project.children.find((c) => c.className.includes("entity-icon"));
  const asstIcon = assistant.children.find((c) => c.className.includes("entity-icon"));
  assert.ok(projIcon && asstIcon, "两行都应仍渲染图标（展示不回归）");
  for (const [name, icon] of [["项目行", projIcon], ["助理行", asstIcon]]) {
    assert.equal(icon.tagName, "span", `${name}图标是 span，不再是 button`);
    assert.equal(icon.onclick, undefined, `${name}图标不挂点击动作`);
    assert.notEqual(icon.title, "点击修改图标", `${name}图标不再提示点击修改图标`);
  }
});

test("票 #737 AC-6：tree.js 已删除 iconButton，左栏不再有「点击修改图标」文案", async () => {
  const treeSrc = await readFile(join(WEB_DIR, "js", "tree.js"), "utf8");
  assert.doesNotMatch(treeSrc, /iconButton/, "iconButton 已删除");
  assert.doesNotMatch(treeSrc, /点击修改图标/, "左栏不再有「点击修改图标」文案");
});

test("AC-4：空态提示仍留 divider 下面", () => {
  const { rows } = renderTreeOnce({ agents: [] });
  assert.deepEqual(rows.map(rowSignature), ["project", "files", "reports", "divider", "assistant", "empty-hint"]);
  const hint = rows.find((n) => n.className.includes("tree-agent-empty"));
  assert.ok(rows.indexOf(hint) > rows.findIndex((n) => n.className.includes("tree-divider")), "空态提示在 divider 之后");
});

test("AC-5：交互不变 —— 点助理行选中项目助理、点 Agent 行选中该 Agent、⚙ 打开编辑器", () => {
  const { rows, calls } = renderTreeOnce();
  const assistant = rows.find((n) => n.className.includes("tree-assistant"));
  click(assistant);
  assert.deepEqual(calls.setSelected.at(-1), {
    type: "actor", project: "proj-a", actorType: "assistant", actorName: "助理",
  }, "点助理行 → setSelected actor/assistant");

  const worker = rows.filter((n) => n.className.includes("tree-agent-node"))[0];
  click(worker);
  assert.deepEqual(calls.setSelected.at(-1), {
    type: "actor", project: "proj-a", actorType: "agent",
    actorName: "w1", agentPath: "w1", agentDepth: undefined,
  }, "点 Agent 行 → setSelected actor/agent（path 为身份）");

  // ⚙：助理行打开助理编辑器，Agent 行打开 Agent 编辑器。
  const assistantGear = assistant.children.find((c) => c.className === "tree-settings");
  click(assistantGear);
  assert.deepEqual(calls.openAssistantEditor, ["proj-a"], "助理 ⚙ → openAssistantEditor(proj)");
  const workerGear = worker.children.find((c) => c.className === "tree-settings");
  click(workerGear);
  assert.equal(calls.openAgentEditor.length, 1, "Agent ⚙ → openAgentEditor 一次");
  assert.equal(calls.openAgentEditor[0].existing.path, "w1", "openAgentEditor 收到被点的 Agent");

  // 票 #444：文件 / 报告行改为左栏内联树根 —— 点开不再占第二栏（不再 openProjectFiles / openProjectReports）。
  click(rows.find((n) => n.className.includes("tree-files")));
  click(rows.find((n) => n.className.includes("tree-reports")));
  assert.deepEqual(calls.toggleInlineFileTree, ["proj-a"], "文件根 → 内联展开/收起（toggleInlineFileTree）");
  assert.deepEqual(calls.toggleInlineReportTree, ["proj-a"], "报告根 → 内联展开/收起（toggleInlineReportTree）");
});

// 票 #457 的报告开关：未启用时报告行不渲染（无空占位），启用了才出现；
// 开关不影响 divider / 助理 / Agent 树的行顺序。
test("AC-1/AC-6：报告入口随 #457 开关显隐，divider + Agent 树结构不变", () => {
  const off = renderTreeOnce({ reportsEnabled: {} });
  assert.deepEqual(
    off.rows.map(rowSignature),
    ["project", "files", "divider", "assistant", "agent", "agent", "agent"],
    "报告开关关闭（默认）→ 无报告行，divider 之下仍是助理 + Agent 树",
  );
  const on = renderTreeOnce({ reportsEnabled: { "proj-a": true } });
  assert.deepEqual(
    on.rows.map(rowSignature),
    ["project", "files", "reports", "divider", "assistant", "agent", "agent", "agent"],
    "报告开关开启 → 报告行回到 divider 之前",
  );
});

// 票 #738 F-2：渲染级接线断言 —— 折叠集合经 loadCollapsedAgents → collapsedAgents
// → renderAgentNode 真正接进渲染路径：折叠行的后代不出现在 DOM 行序列里，
// 折叠行引导线按可见行序列收口（纯函数 agentTreeVisibleFlat 测不到这类接线缺陷）。
test("票 #738 AC-6（渲染级）：预置折叠集合后，折叠 agent 行的后代不渲染、引导线按可见行重算", () => {
  // 折叠 w1（proj-a/w1）：sub / leaf 应整体消失。
  const { rows } = renderTreeOnce({ collapsedAgents: ["proj-a/w1"] });
  const agentRows = rows.filter((n) => n.className.includes("tree-agent-node"));
  assert.deepEqual(agentRows.map(labelOf), ["worker"], "折叠 w1 后 sub / leaf 不再渲染成 DOM 行");
  // 折叠行自身箭头为 ›（折叠态字符）。
  const arrow = agentRows[0].children.find((c) => c.className === "tree-arrow");
  assert.equal(arrow.textContent, "›", "折叠行箭头为 ›");
  // 引导线按可见行重算：w1 是可见序列末行（无后续行）→ 根列竖段 └ 收口，
  // 不给被隐藏的子树留通高竖线段。
  assert.deepEqual(guidesOf(agentRows[0]).map((g) => g.style.bottom), ["50%"],
    "折叠行是可见末行：竖段收口（bottom:50%），不留被隐藏子树的竖线段");
  // 折叠折叠行（重新展开）：不预置折叠时后代照常渲染（默认全展开不回归）。
  const expanded = renderTreeOnce();
  assert.deepEqual(
    expanded.rows.filter((n) => n.className.includes("tree-agent-node")).map(labelOf),
    ["worker", "sub", "leaf"],
    "默认无折叠集合：后代全量渲染（回归保护）",
  );
});

// ── 票 #796：左栏项目根 Agent（助理行）支持折叠 ────────────────────────────────

test("票 #796 AC-1：项目下有 Agent 时助理行渲染折叠箭头（默认展开态 ⌄，带 aria-label）", () => {
  const { rows } = renderTreeOnce();
  const assistant = rows.find((n) => n.className.includes("tree-assistant"));
  const arrow = assistant.children.find((c) => c.className === "tree-arrow");
  assert.ok(arrow, "有 Agent 时助理行渲染折叠箭头");
  assert.equal(arrow.textContent, "⌄", "默认展开态显示 ⌄");
  assert.ok(arrow.attrs["aria-label"], "箭头带 aria-label（票 #796 AC-9 走字典）");
});

test("票 #796 AC-1：项目下没有 Agent 时助理行不渲染箭头（不留空占位）", () => {
  const { rows } = renderTreeOnce({ agents: [] });
  const assistant = rows.find((n) => n.className.includes("tree-assistant"));
  assert.equal(assistant.children.find((c) => c.className === "tree-arrow"), undefined, "无 Agent 时无箭头");
});

test("票 #796 AC-2/AC-5：助理折叠（proj-a/@assistant）后全部 Agent 行不渲染；默认展开不回归", () => {
  const { rows } = renderTreeOnce({ collapsedAgents: ["proj-a/@assistant"] });
  assert.equal(rows.filter((n) => n.className.includes("tree-agent-node")).length, 0,
    "折叠后第一层及更深层 Agent 行都不渲染");
  const assistant = rows.find((n) => n.className.includes("tree-assistant"));
  // 助理行本身、⚙ 配置入口在折叠态下仍可见（AC-2）。
  assert.ok(assistant.children.find((c) => c.className === "tree-settings"), "折叠态 ⚙ 仍可见");
  const arrow = assistant.children.find((c) => c.className === "tree-arrow");
  assert.equal(arrow.textContent, "›", "折叠态箭头显示 ›");
  // 键沿用「项目 + 路径」结构（AC-5），折叠态持久化在既有 key 里（下一测试断言写入）。
  const expanded = renderTreeOnce();
  assert.equal(expanded.rows.filter((n) => n.className.includes("tree-agent-node")).length, 3,
    "默认（空折叠集合）全展开：三层 Agent 全渲染");
});

test("票 #796 AC-3/AC-5：点助理箭头只切换折叠并持久化，不选中、不切栏；点行其余区域仍选中助理", () => {
  const { rows, calls, writes } = renderTreeOnce();
  const assistant = rows.find((n) => n.className.includes("tree-assistant"));
  const arrow = assistant.children.find((c) => c.className === "tree-arrow");
  let stopped = false;
  arrow.onclick({ stopPropagation: () => { stopped = true; }, target: { closest: () => null } });
  assert.ok(stopped, "箭头点击阻止冒泡（不触发行选中）");
  assert.equal(calls.setSelected.length, 0, "点箭头不选中助理");
  assert.equal(calls.setMobilePanel.length, 0, "点箭头不切到会话栏");
  const savedKeys = writes.flatMap(([k, v]) => (k === "pi-box.collapsed-agents.v1" ? JSON.parse(v) : []));
  assert.deepEqual(savedKeys, ["proj-a/@assistant"], "折叠态写入既有 pi-box.collapsed-agents.v1（proj/@assistant 键）");
  // 点行其余区域：保持现有行为（选中该助理 + 切到会话栏）。
  click(assistant);
  assert.deepEqual(calls.setSelected.at(-1), {
    type: "actor", project: "proj-a", actorType: "assistant", actorName: "助理",
  }, "点助理行其余区域仍选中该助理");
  assert.equal(calls.setMobilePanel.at(-1), "sessions", "点助理行其余区域仍切到会话栏");
});

test("票 #796 AC-6：expandAssistantTree 清助理折叠键并持久化；未折叠时不写存储", () => {
  const store = new Map();
  let setCount = 0;
  const fakeLocalStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { setCount += 1; store.set(k, String(v)); },
  };
  const mod = new Function("localStorage", `
    ${sliceConst("COLLAPSED_AGENTS_STORAGE_KEY")}
    ${sliceConst("ASSISTANT_COLLAPSED_PATH")}
    ${sliceFunction(source, "loadCollapsedAgents")}
    ${sliceFunction(source, "saveCollapsedAgents")}
    ${sliceFunction(source, "collapsedAgentKey")}
    ${sliceFunction(source, "expandAssistantTree")}
    const collapsedAgents = loadCollapsedAgents();
    return { collapsedAgents, expandAssistantTree, KEY: COLLAPSED_AGENTS_STORAGE_KEY };
  `)(fakeLocalStorage);
  store.set(mod.KEY, JSON.stringify(["proj-a/@assistant", "proj-a/w1"]));
  // 重新加载（模拟刷新后读取持久化的折叠态）。
  const reloaded = new Function("localStorage", `
    ${sliceConst("COLLAPSED_AGENTS_STORAGE_KEY")}
    ${sliceConst("ASSISTANT_COLLAPSED_PATH")}
    ${sliceFunction(source, "loadCollapsedAgents")}
    ${sliceFunction(source, "saveCollapsedAgents")}
    ${sliceFunction(source, "collapsedAgentKey")}
    ${sliceFunction(source, "expandAssistantTree")}
    const collapsedAgents = loadCollapsedAgents();
    return { collapsedAgents, expandAssistantTree, KEY: COLLAPSED_AGENTS_STORAGE_KEY };
  `)(fakeLocalStorage);
  assert.ok(reloaded.collapsedAgents.has("proj-a/@assistant"), "刷新后折叠态保持（AC-5 持久化）");
  reloaded.expandAssistantTree("proj-a");
  assert.ok(!reloaded.collapsedAgents.has("proj-a/@assistant"), "展开清掉助理折叠键");
  assert.ok(reloaded.collapsedAgents.has("proj-a/w1"), "其它 Agent 的折叠键不受影响");
  assert.equal(JSON.parse(store.get(mod.KEY)).join(","), "proj-a/w1", "展开结果已持久化");
  const countAfterExpand = setCount;
  reloaded.expandAssistantTree("proj-a");
  assert.equal(setCount, countAfterExpand, "未折叠时再调用不写存储（幂等）");
});

test("票 #796 AC-6：新建直属 Agent 保存路径接线 expandAssistantTree；删除路径不接线", () => {
  const saveSection = source.slice(source.indexOf("async function buildAgentEditor("));
  assert.match(saveSection, /if \(!existing && !currentParent && project\) expandAssistantTree\(project\);/,
    "新建（根层）Agent 保存成功后自动展开该助理");
  const deleteFn = sliceFunction(source, "deleteAgentWithSubtreeConfirm");
  assert.doesNotMatch(deleteFn, /expandAssistantTree/, "删除 Agent 不自动展开（保持当前折叠选择）");
});
