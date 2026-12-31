// 票 #491：统一三处树状展示（左栏项目 Agent 树 / 左栏内联文件树 / 活跃会话弹窗）
// 的层级引导线几何与视觉规范。
//
// 覆盖 AC：
// - AC-1：统一引导线几何 —— 三棵树共用 files.js 的 treeRowPadding（根层 28px、
//         逐级 +16px）与 appendTreeGuides（每层一段 1px #30363d 竖线，列位与缩进对齐），
//         不再有第二套常量与列位公式；
// - AC-2：补横线 —— 每个子行在最后一根竖线列画 10px 横向引导线（.tree-guide-elbow）；
// - AC-3：tree-files / tree-assistant 行作为子树根，用项目分支列（treeRowPadding(0)=12px）
//         的竖段 + 横线连回项目行；
// - AC-4：文件树子项缩进相对根行（`🗄️ 文件` 占层级 1，直接子项从 44px 起）；
// - AC-5：活跃会话弹窗项目行 = 树根（depth 0），会话行缩进 / 竖线列位都走
//         treeRowPadding，不再各写 (depth-1)*16 / (i+1)*16；
// - AC-6：.tree-arrow / .file-arrow 同一盒模型（同字号 / 同宽度 / 同居中）；
// - AC-7：不可展开行不再渲染空箭头占位（源码里不存在空字符串箭头 span）。
//
// 沿用既有前端单测 seam：从源码按函数/常量名切出真实实现 + 最小假 DOM，不引入浏览器。
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { WEB_DIR, loadFrontendSource, sliceFunction } from "./frontend-source.mjs";

const source = await loadFrontendSource();
const css = await readFile(join(WEB_DIR, "style.css"), "utf8");
const filesSrc = await readFile(join(WEB_DIR, "js", "files.js"), "utf8");
const treeSrc = await readFile(join(WEB_DIR, "js", "tree.js"), "utf8");
const reportsSrc = await readFile(join(WEB_DIR, "js", "reports.js"), "utf8");
const activeSessionsSrc = await readFile(join(WEB_DIR, "js", "active-sessions.js"), "utf8");

function makeNode(tag) {
  const node = {
    tagName: tag, className: "", textContent: "", style: {}, children: [],
    appendChild(child) { node.children.push(child); return child; },
  };
  return node;
}
const el = (tag, className, text) => {
  const n = makeNode(tag);
  if (className) n.className = className;
  if (text !== undefined) n.textContent = text;
  return n;
};

/** 切出统一几何的真实实现（treeRowPadding / appendTreeGuides + 其依赖常量）。 */
function constDecl(name) {
  const m = new RegExp(`^(?:export )?const ${name} = `, "m").exec(source);
  assert.ok(m, `找不到常量 ${name}`);
  const start = m.index + m[0].length;
  let depth = 0;
  let i = start;
  for (; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === "{" || ch === "[" || ch === "(") depth += 1;
    else if (ch === "}" || ch === "]" || ch === ")") depth -= 1;
    else if ((ch === ";" || ch === "\n") && depth === 0) break;
  }
  return `const ${name} = ${source.slice(start, i)};`;
}
const { treeRowPadding, appendTreeGuides } = new Function(
  "el",
  `
  ${constDecl("FILE_TREE_INDENT")}
  ${constDecl("FILE_TREE_ROOT_PAD")}
  ${sliceFunction(source, "treeRowPadding")}
  ${sliceFunction(source, "appendTreeGuides")}
  return { treeRowPadding, appendTreeGuides };
`,
)(el);

const guidesOf = (row) => row.children.filter((c) => c.className.split(" ")[0] === "active-agent-guide");
const elbowOf = (row) => row.children.find((c) => c.className.startsWith("tree-guide-elbow"));
const rootStubOf = (row) => row.children.find((c) => c.className === "tree-guide-root");

// ── AC-1：统一几何公式（唯一事实源） ─────────────────────────────────────────

test("AC-1：treeRowPadding 是唯一列位公式 —— 根层 28px、逐级 +16px、depth=0 是项目分支列 12px", () => {
  assert.equal(treeRowPadding(0), 12, "项目分支列 = 28 - 16 = 12px");
  assert.equal(treeRowPadding(1), 28, "根层缩进 28px");
  assert.equal(treeRowPadding(2), 44, "层级 2 = 44px");
  assert.equal(treeRowPadding(3), 60, "层级 3 = 60px");
});

test("AC-1：引导线不再各写一套常量与列位公式 —— 三棵树都消费 treeRowPadding / appendTreeGuides", () => {
  // 列位公式只出现在 files.js（treeRowPadding 内部）。
  const formula = /FILE_TREE_ROOT_PAD \+ \(depth - 1\) \* FILE_TREE_INDENT/;
  assert.match(filesSrc, formula, "files.js 里是唯一公式");
  // 活跃会话弹窗（#482 拆分后住 js/active-sessions.js）与项目 Agent 树（tree.js）不再手算 *16 偏移。
  assert.doesNotMatch(activeSessionsSrc, /\(node\.depth - 1\) \* 16/, "active-sessions.js 不再手算 (depth-1)*16");
  assert.doesNotMatch(activeSessionsSrc, /\(i \+ 1\) \* 16/, "active-sessions.js 不再手算 (i+1)*16");
  assert.match(activeSessionsSrc, /treeRowPadding\(node\.depth\)/, "弹窗会话行缩进走 treeRowPadding");
  assert.match(activeSessionsSrc, /appendTreeGuides\(nodeEl, node\.depth, node\.guides, nextDepth\)/, "弹窗引导线走 appendTreeGuides（票 #500：传下一行深度）");
  assert.match(treeSrc, /appendTreeGuides\(n, depth, null, agentNextDepth/, "Agent 行引导线走 appendTreeGuides（票 #500：传下一行深度）");
});

// ── AC-2 / AC-3：横线 + 根行连接（真实实现 + 假 DOM） ────────────────────────

test("AC-2：每个子行在最后一根竖线列画 10px 横向引导线（.tree-guide-elbow）", () => {
  const row2 = appendTreeGuides(makeNode("div"), 2);
  assert.deepEqual(guidesOf(row2).map((g) => g.style.left), ["28px"], "层级 2：一段根列竖线");
  assert.equal(elbowOf(row2).style.left, "28px", "横线起点 = 最后一根竖线列（28px）");

  const row3 = appendTreeGuides(makeNode("div"), 3);
  assert.deepEqual(guidesOf(row3).map((g) => g.style.left), ["28px", "44px"], "层级 3：两段竖线");
  assert.equal(elbowOf(row3).style.left, "44px", "横线起点 = 末段竖线列（44px）");
});

test("AC-3：depth=1 行（tree-files / tree-assistant / 弹窗根会话）在项目分支列 12px 画竖段 + 横线", () => {
  const row1 = appendTreeGuides(makeNode("div"), 1);
  assert.equal(guidesOf(row1).length, 0, "depth=1 没有祖先竖线（.active-agent-guide 计数不变）");
  assert.equal(rootStubOf(row1).style.left, "12px", "项目分支列竖段（treeRowPadding(0)=12px）");
  assert.equal(elbowOf(row1).style.left, "12px", "横线从项目分支列出发指向行内容");
});

test("AC-2/AC-3：骨架段淡化（活跃会话弹窗）—— 骨架祖先的竖段与横线都带 skeleton 类", () => {
  const row = appendTreeGuides(makeNode("div"), 3, ["live", "skeleton"]);
  assert.deepEqual(guidesOf(row).map((g) => g.className),
    ["active-agent-guide", "active-agent-guide active-agent-guide-skeleton"],
    "第一段 live、第二段 skeleton");
  assert.ok(elbowOf(row).className.includes("tree-guide-elbow-skeleton"), "末段是骨架 → 横线淡化");

  const rowLive = appendTreeGuides(makeNode("div"), 3, ["live", "live"]);
  assert.ok(!elbowOf(rowLive).className.includes("skeleton"), "全 live → 横线不淡化");
});

test("AC-3：tree.js 里 tree-files / tree-assistant 行接入引导线（票 #500 等义改写：传下一行深度）", () => {
  assert.match(treeSrc, /appendTreeGuides\(filesNode, 1, null, 1\)/, "🗄️ 文件 行连回项目行，下方还有同层行 → 竖段通高（├）");
  assert.match(treeSrc, /appendTreeGuides\(aNode, 1, null, null\)/, "助理行连回项目行，是项目分支列末行 → 竖段 └ 收口");
});

// ── 票 #500：末行竖段 └ 收口（L 形），非末行通高（├） ────────────────
//
// 几何规则：层级 L 祖先的子项线延续 ⟺ 扁平树序里下一行深度 ≥ L+1；
// 不延续时竖段 bottom:50%（在横线 top:50% 处收口，└ 形），
// 不再通高（top:0;bottom:0）穿过横线成「卜」形。

test("#500 AC-1：末行（无后续行）竖段在横线处收口 —— depth≥2 行全部 └", () => {
  const row = appendTreeGuides(makeNode("div"), 3, null, null);
  const guides = guidesOf(row);
  assert.deepEqual(guides.map((g) => g.style.left), ["28px", "44px"], "列位公式不变");
  assert.deepEqual(guides.map((g) => g.style.bottom), ["50%", "50%"],
    "子树末行：两段竖线都在横线处收口（└），不穿出成「卜」");
});

test("#500 AC-2：还有后续兄弟的行竖段通高（├），与下一行共享同一竖线列", () => {
  // depth=2 行，下一行同深度（兄弟）：28px 竖段通高。
  const sib = appendTreeGuides(makeNode("div"), 2, null, 2);
  assert.equal(guidesOf(sib)[0].style.bottom, undefined, "非末行：竖线通高（bottom 不下收）");
  // depth=3 行，下一行深度 2（叔伯行）：根列（28px，层级 1）延续，
  // 直属列（44px，层级 2）在本行子树结束 → 只有末段收口。
  const mixed = appendTreeGuides(makeNode("div"), 3, null, 2);
  assert.deepEqual(guidesOf(mixed).map((g) => g.style.bottom), [undefined, "50%"],
    "外层列延续（下一行仍在根子树内）、内层列收口");
  // depth=3 行，下一行是子行（深度 3）：两列都延续。
  const childNext = appendTreeGuides(makeNode("div"), 3, null, 3);
  assert.deepEqual(guidesOf(childNext).map((g) => g.style.bottom), [undefined, undefined],
    "后面还有本行子树 / 同层行：全部通高");
});

test("#500 AC-1：depth=1 行项目分支竖段 —— 末行 └ 收口、有后续同层行时通高", () => {
  const last = appendTreeGuides(makeNode("div"), 1, null, null);
  assert.equal(rootStubOf(last).style.bottom, "50%", "项目分支列末行（如助理行）：竖段 └ 收口");
  assert.equal(elbowOf(last).style.left, "12px", "横线仍从项目分支列出发（几何不变）");
  const more = appendTreeGuides(makeNode("div"), 1, null, 1);
  assert.equal(rootStubOf(more).style.bottom, undefined, "下方还有同层行：竖段通高（├）");
});

test("#500：不传 nextDepth 保持 #491 通高行为（报告树等未传参调用方不受影响）", () => {
  const row = appendTreeGuides(makeNode("div"), 2);
  assert.equal(guidesOf(row)[0].style.bottom, undefined, "缺省参数：竖线保持通高");
  const row1 = appendTreeGuides(makeNode("div"), 1);
  assert.equal(rootStubOf(row1).style.bottom, undefined, "depth=1 缺省参数：竖段保持通高");
});

test("#500 AC-3：三棵树都传入「下一行深度」（文件树递归 / 弹窗扁平序 / Agent 树 DFS）", () => {
  assert.match(filesSrc, /appendTreeGuides\(row, depth, null, isLast && !childRowsFollow \? outerNextDepth : depth\)/,
    "文件树：末位条目看外层后续行深度，其余通高");
  assert.match(filesSrc, /appendFileRows\(container, fb, item\.path, depth \+ 1, isLast \? outerNextDepth : depth\)/,
    "文件树嵌套目录：后续行深度逐层下传");
  assert.match(activeSessionsSrc, /const nextDepth = p \+ 1 < section\.nodes\.length \? section\.nodes\[p \+ 1\]\.depth : null/,
    "弹窗：分区扁平序取下一节点深度（票 #711：森林根直挂分区，子树末行仍 └ 收口）");
  assert.match(treeSrc, /agentNextDepth\.set\(flat\[i\]\.path, i \+ 1 < flat\.length \? flat\[i \+ 1\]\.depth : null\)/,
    "Agent 树：DFS 展平后逐行记录下一行深度");
});

// ── AC-4：文件树子项相对根行 ─────────────────────────────────────────────────

test("AC-4：文件树根目录条目从层级 2 起（appendFileRows 传 2，不再传 1）", () => {
  assert.match(filesSrc, /appendFileRows\(host, fb, "", 2\)/, "根目录条目按层级 2 渲染（缩进 44px 起）");
  assert.doesNotMatch(filesSrc, /appendFileRows\(host, fb, "", 1\)/, "不再传 depth=1（与根行同列的旧 bug）");
  assert.match(filesSrc, /mkdirInputRow\(fb, "", 2\)/, "根目录的新建文件夹行同样从层级 2 起");
});

// ── AC-6：折叠三角统一盒模型 ─────────────────────────────────────────────────

test("AC-6 + 票 #738 AC-2/AC-3 + 票 #797 AC-3：.tree-arrow / .file-arrow / .report-arrow 共用一条统一规则（同字号/同宽度/同居中，箭头弱化为纯指示）", () => {
  const m = /\.tree-arrow,\s*\.file-arrow,\s*\.report-arrow\s*\{([^}]*)\}/.exec(css);
  assert.ok(m, "存在 .tree-arrow, .file-arrow, .report-arrow 合并规则（三类箭头共用同一条盒模型）");
  const block = m[1];
  assert.match(block, /width:\s*14px/, "同宽度（14px 固定宽，切换时不跳动）");
  assert.match(block, /font-size:\s*11px/, "同字号（票 #738：11px）");
  assert.match(block, /display:\s*inline-flex/, "票 #738 AC-3b：inline-flex 居中");
  assert.match(block, /align-items:\s*center/, "AC-3b：垂直居中");
  assert.match(block, /justify-content:\s*center/, "AC-3b：水平居中（取代 text-align）");
  assert.match(block, /line-height:\s*1/, "固定行高（切换时行高不跳动）");
  assert.match(block, /color:\s*#6e7681/, "票 #738：颜色弱化");
  assert.match(block, /pointer-events:\s*none/, "票 #738 AC-2：箭头纯视觉指示");
  assert.doesNotMatch(block, /text-align/, "AC-3b：不再用 text-align 居中");
  // 票 #797 AC-3：hover 由所属行驱动（项目/普通行 + 文件行 + 报告组行）。
  assert.match(css, /\.tree-project:hover \.tree-arrow, \.tree-item:hover \.tree-arrow,\s*\.file-row:hover \.file-arrow,\s*\.report-group-row:hover \.report-arrow\s*\{\s*color:\s*#58a6ff;\s*\}/,
    "hover 仍亮 #58a6ff，由所属行悬停驱动（含文件行 / 报告行）");
  // 不再有各自独立的 .file-arrow / .report-arrow 盒模型规则。
  assert.doesNotMatch(css, /\.file-arrow\s*\{[^}]*font-size:\s*10px/, "旧的 10px 独立规则已删除");
  assert.doesNotMatch(css, /\n\.report-arrow\s*\{/, "票 #797：.report-arrow 的独立盒模型规则（宽 11px / 字号）已删除");
});

// ── AC-7：不可展开行不留空箭头占位 ───────────────────────────────────────────

test("#738 AC-7：源码里不再有空字符串的箭头占位 span", () => {
  assert.doesNotMatch(treeSrc, /el\("span", "tree-arrow", ""\)/, "tree.js 无空 tree-arrow 占位");
  assert.doesNotMatch(filesSrc, /el\("span", "file-arrow", ""\)/, "files.js 无空 file-arrow 占位");
  // 目录行箭头只在 isDir 时渲染；mkdir 输入行不再画箭头。
  assert.match(filesSrc, /if \(isDir\) row\.appendChild\(el\("span", "file-arrow"/, "file-arrow 仅目录行渲染");
});

// ── 票 #797：文件树 / 报告树箭头统一到 ›/⌄ + 复用统一盒模型 ────────────

test("#797 AC-1/AC-2：文件树与报告树源码不再出现 ▶/▼ 折叠字符，改用 ⌄（展开）/ ›（折叠）", () => {
  assert.doesNotMatch(filesSrc, /"▶"|"▼"/, "files.js 不再用 ▶/▼ 字符");
  assert.doesNotMatch(reportsSrc, /"▶"|"▼"/, "reports.js 不再用 ▶/▼ 字符");
  assert.match(filesSrc, /el\("span", "file-arrow", open \? "⌄" : "›"\)/,
    "文件树目录行：展开态 ⌄ / 折叠态 ›");
  assert.match(reportsSrc, /el\("span", "report-arrow", isOpen \? "⌄" : "›"\)/,
    "报告组行：展开态 ⌄ / 折叠态 ›");
});

test("#797 AC-1/AC-5：目录行仍渲染箭头、文件行不渲染；箭头仍纯视觉（不单独绑 click）", () => {
  assert.match(filesSrc, /if \(isDir\) row\.appendChild\(el\("span", "file-arrow", open \? "⌄" : "›"\)\)/,
    "文件树箭头只在 isDir 时渲染，文件行不留占位");
  const clickable = (treeSrc.match(/\w*[Aa]rrow\.onclick/g) ?? [])
    .concat(reportsSrc.match(/\w*[Aa]rrow\.onclick/g) ?? []);
  assert.deepEqual(clickable, ["assistantArrow.onclick"],
    "票 #797 后仍只有助理行箭头可点；文件/报告箭头不单独绑 click");
  assert.match(reportsSrc, /row\.onclick = \(event\) => \{[\s\S]*?expandedReportGroups\.(delete|add)\(key\)/,
    "报告组行整行点击仍承担展开/收起（AC-5）");
});

// ── AC-1/AC-6：引导线样式参数（CSS） ─────────────────────────────────────────

test("AC-1/AC-2：引导线构件样式 —— 1px #30363d 绝对定位；横线 10px 宽", () => {
  assert.match(css, /\.active-agent-guide\s*\{[^}]*width:\s*1px[^}]*background:\s*#30363d/s, "竖线 1px #30363d");
  assert.match(css, /\.tree-guide-root\s*\{[^}]*width:\s*1px[^}]*background:\s*#30363d/s, "根竖段 1px #30363d");
  assert.match(css, /\.tree-guide-elbow\s*\{[^}]*width:\s*10px[^}]*height:\s*1px[^}]*background:\s*#30363d/s, "横线 10px 宽 1px 高 #30363d");
  assert.match(css, /\.tree-files, \.tree-assistant\s*\{\s*position:\s*relative;\s*\}/, "根行是引导线定位锚点");
});

// ── 票 #738：三行整行可点 + 箭头弱化 ›/⌄ + Agent 层级可折叠（持久化） ────────

test("#738 AC-1：项目行整行可点 toggle；项目行箭头不单独绑 click", () => {
  assert.match(treeSrc, /row\.onclick = \(event\) => \{/, "项目行有 row.onclick");
  // 项目行切换落在 row.onclick 内（整行可点）。
  assert.match(treeSrc, /row\.onclick[\s\S]*?expandedProjects\.add\(proj\);[\s\S]*?saveExpandedProjects\(\);/, "整行点击切 expandedProjects 并持久化");
  assert.doesNotMatch(treeSrc, /\barrow\.onclick/, "项目行箭头（变量 arrow）不单独绑 click（AC-2）");
  assert.match(treeSrc, /if \(event\?\.target\?\.closest\?\.\("button, a, input, \.file-op"\)\) return;\n      if \(open\) expandedProjects\.delete\(proj\);/, "行内交互元素不触发切换");
  // 文件 / 报告行仍整行可点。
  assert.match(treeSrc, /filesNode\.onclick = \(event\) => \{/, "🗄️ 文件行整行可点");
  assert.match(treeSrc, /reportsNode\.onclick = \(event\) => \{/, "📊 报告行整行可点");
});

test("票 #796 AC-3/AC-8：唯一可点的箭头是助理行箭头，其它行箭头仍是纯视觉指示", () => {
  assert.match(treeSrc, /assistantArrow\.onclick = \(ev\) => \{/, "助理行箭头绑 click（票 #796 AC-3）");
  assert.match(treeSrc, /assistantArrow\.onclick[\s\S]*?ev\.stopPropagation\(\);/, "点箭头阻止冒泡，不触发行选中（AC-3）");
  const clickable = treeSrc.match(/\w*[Aa]rrow\.onclick/g) ?? [];
  assert.deepEqual(clickable, ["assistantArrow.onclick"],
    "左栏只有助理行箭头可点；项目/文件/报告/agent 行箭头不绑 click（#738 AC-2 不回归）");
});

test("#738 AC-3：三行 + 助理行 + agent 行箭头都用 ⌄（展开）/›（折叠），不再用 ▶/▼", () => {
  assert.doesNotMatch(treeSrc, /"▶"|"▼"/, "tree.js 不再用 ▶/▼ 字符");
  // 项目 / 文件 / 报告行是 `展开态 ? "⌄" : "›"`；助理行（票 #796）与 agent 行是
  // `折叠态 ? "›" : "⌄"`（条件反向）。
  const pairs = (treeSrc.match(/"⌄" : "›"/g) ?? []).length
    + (treeSrc.match(/"›" : "⌄"/g) ?? []).length;
  assert.equal(pairs, 5, "五处：项目行 / 文件行 / 报告行 / 助理行（票 #796）/ agent 行");
});

test("#738 AC-5：折叠状态持久化读写（localStorage 新 key，默认全展开）", () => {
  const store = new Map();
  const fakeLocalStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
  };
  const makeModule = new Function("localStorage", `
    ${constDecl("COLLAPSED_AGENTS_STORAGE_KEY")}
    ${sliceFunction(source, "loadCollapsedAgents")}
    ${sliceFunction(source, "saveCollapsedAgents")}
    const collapsedAgents = loadCollapsedAgents();
    return { collapsedAgents, loadCollapsedAgents, saveCollapsedAgents, KEY: COLLAPSED_AGENTS_STORAGE_KEY };
  `);
  const mod = makeModule(fakeLocalStorage);
  assert.equal(mod.KEY, "pi-box.collapsed-agents.v1", "新 key 与 expandedProjects 并列");
  assert.equal(mod.loadCollapsedAgents().size, 0, "默认全部展开（空集）");
  mod.collapsedAgents.add("demo/a/b");
  mod.saveCollapsedAgents();
  assert.equal(JSON.parse(store.get(mod.KEY)).join(","), "demo/a/b", "存 project/path 集合");
  const reloaded = makeModule(fakeLocalStorage);
  assert.ok(reloaded.collapsedAgents.has("demo/a/b"), "刷新后保持折叠状态");
});

test("#738 AC-4/AC-6：折叠行后代不渲染、引导线按可见行重算；叶子行无箭头", () => {
  const { agentTreeVisibleFlat } = new Function(`
    ${sliceFunction(source, "agentTreeVisibleFlat")}
    return { agentTreeVisibleFlat };
  `)();
  const agents = [
    { path: "a", depth: 1, parentPath: null, children: ["a/b"] },
    { path: "a/b", depth: 2, parentPath: "a", children: ["a/b/c"] },
    { path: "a/b/c", depth: 3, parentPath: "a/b", children: [] },
    { path: "leaf", depth: 1, parentPath: null, children: [] },
  ];
  const byPath = new Map(agents.map((a) => [a.path, a]));
  const all = agentTreeVisibleFlat(agents, byPath, () => false);
  assert.deepEqual(all.map((r) => r.path), ["a", "a/b", "a/b/c", "leaf"], "默认全展开：DFS 全量");
  // 折叠深层嵌套行 a/b：a/b/c（含更深层）不进入可见序列。
  const collapsed = agentTreeVisibleFlat(agents, byPath, (a) => a.path === "a/b");
  assert.deepEqual(collapsed.map((r) => r.path), ["a", "a/b", "leaf"], "折叠后后代不渲染");
  // 下一行深度按可见行重算：折叠的 a/b 后面是同层 leaf（depth 2）。
  const nextDepth = new Map();
  for (let i = 0; i < collapsed.length; i += 1) {
    nextDepth.set(collapsed[i].path, i + 1 < collapsed.length ? collapsed[i + 1].depth : null);
  }
  assert.equal(nextDepth.get("a/b"), 2, "折叠行自身按可见序列算引导线（下一行 = leaf）");
  assert.equal(nextDepth.get("a"), 3, "a 的下一行是折叠的 a/b（其子层深度仍按 DFS 计）");
  // 源码接线：DFS 扁平序走 agentTreeVisibleFlat；叶子行不渲染箭头。
  assert.match(treeSrc, /agentTreeVisibleFlat\(agents, agentsByPath, isAgentCollapsed\)/, "扁平序按可见行重算");
  assert.match(treeSrc, /const collapsible = childPaths\.length > 0;/, "可折叠 = 有可渲染子节点");
  assert.match(treeSrc, /if \(collapsible\) n\.appendChild\(el\("span", "tree-arrow", isAgentCollapsed\(a\) \? "›" : "⌄"\)\)/, "叶子行不渲染箭头、不留占位");
  // 票 #738 F-1 接线：renderAgentNode 递归处有折叠门控，折叠节点不递归渲染子级。
  assert.match(treeSrc, /if \(!isAgentCollapsed\(a\)\) \{\s*\n\s*for \(const childPath of childPaths\) \{\s*\n\s*renderAgentNode\(agentsByPath\.get\(childPath\), depth \+ 1\);/, "renderAgentNode 递归有折叠门控（AC-6）");
  // 点击语义（方案 X）：带子节点 = 选中 + 切换折叠；叶子行仅选中。
  assert.match(treeSrc, /if \(collapsible\) \{[\s\S]*?collapsedAgents\.add\(key\);[\s\S]*?saveCollapsedAgents\(\);/, "折叠切换落在 row 点击内且持久化");
});
