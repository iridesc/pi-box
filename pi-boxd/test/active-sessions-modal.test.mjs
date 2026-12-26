// 票 #340（父 spec #337）+ 票 #558（spec #555）+ 票 #629（spec #628）：
// 活跃会话弹窗会话树派生单测。
// 票 #558 起弹窗骨架改吃会话树同源森林（/api/conversation-tree）：
// 派生输入从「快照 conversations[]」换成「森林 trees + 快照（只 join
// statusSince/model 增强字段与图标）」。
// 票 #629 起输出按项目分区、每项目下挂多棵独立树：assistant 节点
// 一律自成树根，树内 depth/guides/skeleton 口径不变。
//
// 沿用既有 seam（同旧 #277 版）：从前端源码按函数名切出真实实现（逐字），
// 用 new Function 搭最小求值环境，不引入 DOM。
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { loadFrontendSource } from "./frontend-source.mjs";

const _srcDir = dirname(fileURLToPath(import.meta.url));
const INDEX_HTML = join(dirname(_srcDir), "web", "index.html");
const source = await loadFrontendSource();

/** 从拼接源码里按 `function <name>(` 切出一个顶层函数的完整源码（花括号配平）。 */
function sliceFunction(name) {
  const anchor = source.indexOf(`function ${name}(`);
  assert.ok(anchor >= 0, `前端源码里找不到函数 ${name}`);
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

/** 从源文件里切一个顶层 `const NAME = ...;` 声明。 */
function sliceConst(name) {
  const re = new RegExp(`^(?:export )?const ${name} = [^\\n]*?;`, "m");
  const match = re.exec(source);
  assert.ok(match, `前端源码里找不到常量 ${name}`);
  return match[0].replace(/^export /, "");
}

// 用真实源码搭最小求值环境（纯函数，不需要 DOM）。
const deriveSrc = sliceFunction("deriveActiveSessionsModal");
const labelSrc = sliceFunction("activeSessionStatusLabel");
const signatureSrc = sliceFunction("activeSessionsModalSignature");
const runtimeSource = `
  ${sliceConst("DEFAULT_ICONS")}
  let state = null; // conversationDisplayTitle 会读快照里的助理名
  ${sliceFunction("assistantDisplayNameFor")}
  ${sliceFunction("isActiveConversationStatus")}
  ${sliceFunction("conversationDisplayTitle")}
  ${sliceFunction("formatWaitedMs")}
  ${labelSrc}
  ${deriveSrc}
  ${signatureSrc}
  return { DEFAULT_ICONS, assistantDisplayNameFor, isActiveConversationStatus,
    conversationDisplayTitle, formatWaitedMs, activeSessionStatusLabel, deriveActiveSessionsModal,
    activeSessionsModalSignature,
    setState: (v) => { state = v; } };
`;
// eslint-disable-next-line no-new-func
const {
  DEFAULT_ICONS, conversationDisplayTitle, formatWaitedMs,
  activeSessionStatusLabel, deriveActiveSessionsModal,
  activeSessionsModalSignature, setState,
} = new Function(runtimeSource)();

// ─── fixture ───────────────────────────────────────────────────────────────
/** 造一个树节点（字段与 /api/conversation-tree 节点契约一致，含 #558 的 actorType）。 */
function treeNode(over = {}) {
  return {
    id: "1",
    title: null,
    actorName: null,
    actorType: "agent",
    agentPath: "team/worker",
    project: "proj-a",
    owner: null,
    parentConversationId: null,
    status: "running",
    statusDetail: null,
    lastActivityAt: null,
    children: [],
    ...over,
  };
}

/** 造一条快照会话摘要（弹窗只从它 join statusSince / model 与图标源）。 */
function snapConv(over = {}) {
  return {
    actorType: "agent",
    status: "running",
    project: "proj-a",
    agentPath: "team/worker",
    actorName: "worker",
    id: 1,
    parentConversationId: null,
    model: null,
    statusSince: null,
    statusDetail: null,
    ...over,
  };
}

// 生产调用是 deriveActiveSessionsModal(forest, state)（同一份快照），
// 测试先 setState 再派生，assistantDisplayNameFor 才能读到快照里的助理名。
// 票 #629：输出按项目分区、每项目下挂多棵独立树，取树用 treesOf、
// 取单棵树的扁平节点用 nodesOf。
const treesOf = (trees, snapshot, now) => {
  setState(snapshot ?? null);
  return deriveActiveSessionsModal(trees, snapshot, now).sections[0].trees;
};
const nodesOf = (trees, snapshot, now) => treesOf(trees, snapshot, now)[0].nodes;

test("#558 AC-1：弹窗树从会话树森林派生，父子关系即树的 children（根层 depth 从 1 起）", () => {
  const parent = treeNode({ id: "10", agentPath: "lead", actorName: "lead" });
  const child = treeNode({ id: "11", agentPath: "lead/web", actorName: "web", parentConversationId: "10" });
  parent.children.push(child);
  const nodes = nodesOf([parent], { conversations: [snapConv({ id: 10 }), snapConv({ id: 11 })] });
  assert.deepEqual(nodes.map((n) => n.id), ["10", "11"], "按树结构排列、同级按 id 排序");
  assert.deepEqual(nodes.map((n) => n.depth), [1, 2]);
  assert.deepEqual(nodes.map((n) => n.skeleton), [false, false]);
  assert.ok(!("rows" in nodes[0]), "旧形态的常驻会话行（rows）已删除");
  assert.ok(!("path" in nodes[0]), "节点不再带 Agent 路径字段");
});

test("#558：不活跃祖先 → 骨架节点入树（skeleton=true）；整棵 idle 子树不入弹窗", () => {
  const root = treeNode({ id: "20", status: "idle", agentPath: "a", actorName: "a" });
  const mid = treeNode({ id: "21", status: "idle", agentPath: "b", actorName: "b", parentConversationId: "20" });
  const leaf = treeNode({ id: "22", status: "running", agentPath: "c", actorName: "c", parentConversationId: "21" });
  const idleBranch = treeNode({ id: "23", status: "idle", agentPath: "d", actorName: "d", parentConversationId: "20" });
  root.children.push(mid, idleBranch);
  mid.children.push(leaf);
  const nodes = nodesOf([root], {});
  assert.deepEqual(nodes.map((n) => n.id), ["20", "21", "22"]);
  assert.deepEqual(nodes.map((n) => n.skeleton), [true, true, false], "只画活跃会话+祖先链，祖先作骨架");
  assert.deepEqual(nodes.map((n) => n.depth), [1, 2, 3]);

  // 整棵子树没有活跃节点 → 该树不入弹窗（旧口径：只画活跃会话及其祖先链）。
  const idleOnly = deriveActiveSessionsModal(
    [treeNode({ id: "30", status: "idle" })], { conversations: [] },
  );
  assert.equal(idleOnly.empty, true);
});

test("#558：共享祖先只挂一份（森林天然去重，无重复节点）", () => {
  const root = treeNode({ id: "40", agentPath: "p", actorName: "p" });
  const x = treeNode({ id: "41", agentPath: "x", actorName: "x", parentConversationId: "40" });
  const y = treeNode({ id: "42", agentPath: "y", actorName: "y", parentConversationId: "40" });
  root.children.push(x, y);
  const nodes = nodesOf([root], {});
  assert.deepEqual(nodes.map((n) => n.id), ["40", "41", "42"]);
  assert.deepEqual(nodes.map((n) => n.depth), [1, 2, 2], "两个子会话并列挂在同一父下");
});

test("#558 AC-1/AC-6：按 project 分区、按项目名排序；空态判据不变（无活跃会话才空）", () => {
  const derived = deriveActiveSessionsModal([
    treeNode({ id: "60", project: "proj-b", agentPath: "b", actorName: "b" }),
    treeNode({ id: "61", project: "proj-a", agentPath: "a", actorName: "a" }),
  ], {});
  assert.equal(derived.empty, false);
  assert.deepEqual(derived.sections.map((s) => s.project), ["proj-a", "proj-b"]);
  assert.deepEqual(derived.sections[0].trees[0].nodes.map((n) => n.id), ["61"]);
  assert.deepEqual(derived.sections[1].trees[0].nodes.map((n) => n.id), ["60"]);

  const onlyIdle = deriveActiveSessionsModal([
    treeNode({ id: "70", status: "idle" }),
    treeNode({ id: "71", status: "idle", actorType: "assistant" }),
  ], {});
  assert.equal(onlyIdle.empty, true, "整窗没有活跃会话才空态");
  assert.deepEqual(onlyIdle.sections, []);
  assert.equal(deriveActiveSessionsModal([], {}).empty, true);
  assert.equal(deriveActiveSessionsModal(null, {}).empty, true);
  assert.equal(deriveActiveSessionsModal(undefined, undefined).empty, true);
});

test("#558 AC-2/AC-3：节点字段 —— 名字取 agent 名、图标取 agent 图标、助理回落", () => {
  const nodes = nodesOf(
    [treeNode({ id: "70", agentPath: "team/worker", actorName: "worker" })],
    { conversations: [snapConv({ id: 70, title: null })] },
  );
  assert.equal(nodes[0].name, "worker");
  assert.equal(nodes[0].icon, DEFAULT_ICONS.agent);
  assert.equal(nodes[0].title, conversationDisplayTitle(snapConv({ id: 70 })), "气泡标题用会话标题派生");

  const withIcon = nodesOf(
    [treeNode({ id: "70", agentPath: "team/worker", actorName: "worker" })],
    {
      conversations: [snapConv({ id: 70 })],
      agentsByProject: { "proj-a": [{ path: "team/worker", name: "worker", icon: "🧩" }] },
    },
  );
  assert.equal(withIcon[0].icon, "🧩");

  // 注册表里查不到的 agent 会话：名字取 agentPath 末段，图标回落缺省。
  const orphanNodes = nodesOf(
    [treeNode({ id: "71", agentPath: "ghost/path", actorName: "" })],
    { agentsByProject: { "proj-a": [] } },
  );
  assert.equal(orphanNodes[0].name, "path");
  assert.equal(orphanNodes[0].icon, DEFAULT_ICONS.agent);

  // 助理会话（#370）：名字恒取当前助理名（快照 assistantByProject），不读 actorName；
  // 快照缺省时回落「助理」。
  const asstNodes = nodesOf(
    [treeNode({ id: "72", actorType: "assistant", actorName: "旧助理", agentPath: null })],
    { assistantByProject: { "proj-a": { name: "小管家", icon: "🧑‍💼" } } },
  );
  assert.equal(asstNodes[0].name, "小管家");
  assert.equal(asstNodes[0].icon, "🧑‍💼");
  const asstFallback = nodesOf(
    [treeNode({ id: "73", actorType: "assistant", actorName: null, agentPath: null })],
  );
  assert.equal(asstFallback[0].name, "助理");
  assert.equal(asstFallback[0].icon, DEFAULT_ICONS.assistant);
});

test("#370 AC-1/AC-2：助理会话节点恒显当前助理名，actorName 旧名/空串/null 都不生效", () => {
  const asst = (over) => treeNode({ actorType: "assistant", agentPath: null, ...over });
  // actorName 是旧名（非空）→ 仍显当前助理名，不出现「actorName 非空但仍显示 actorName」的路径。
  const nodes = nodesOf(
    [asst({ id: "90", actorName: "旧助理" })],
    { assistantByProject: { "proj-a": { name: "小管家" } } },
  );
  assert.equal(nodes[0].name, "小管家");

  // actorName 为空串 / null → 同样是当前助理名（两个独立助理各自一棵树，票 #629）。
  const emptyTrees = treesOf(
    [asst({ id: "91", actorName: "" }), asst({ id: "92", actorName: null })],
    { assistantByProject: { "proj-a": { name: "小管家" } } },
  );
  assert.deepEqual(emptyTrees.map((t) => t.nodes.map((n) => n.name)),
    [["小管家"], ["小管家"]], "每棵树内节点名都是当前助理名");

  // assistantByProject 缺省 → 回落「助理」（assistantDisplayNameFor 既有行为，与左栏/会话标题一致）。
  const fallback = nodesOf([asst({ id: "93", actorName: "旧助理" })]);
  assert.equal(fallback[0].name, "助理", "无快照助理名时回落「助理」，actorName 不生效");
});

test("#370 AC-3：同项目多个独立助理会话 → 各自一棵树（票 #629 树根），同名不合并节点", () => {
  const asst = (over) => treeNode({ actorType: "assistant", agentPath: null, ...over });
  // 两个独立助理会话（森林根、各自成树、同项目）→ 两棵树，按根 id 升序。
  const trees = treesOf(
    [asst({ id: "95", actorName: "助理" }), asst({ id: "94", actorName: "旧助理" })],
    { assistantByProject: { "proj-a": { name: "小管家" } } },
  );
  assert.deepEqual(trees.map((t) => t.root.id), ["94", "95"], "分区内树按根会话 id 升序");
  assert.deepEqual(trees.map((t) => t.nodes.map((n) => n.name)), [["小管家"], ["小管家"]],
    "同名是预期结果（每会话一个节点，不合并）");
});

// ─── 票 #629（spec #628）：assistant 节点自成树根，项目分区下挂多棵独立树 ───

test("#629 AC-7/AC-2：主会话 + 手动助理会话(parent=主) + 其派发链 → 两棵树，不再出现助理→助理层级", () => {
  // 主会话（assistant，森林根）→ 手动助理会话（assistant，parent=主）→ 派发链 agent。
  const main = treeNode({ id: "1", actorType: "assistant", agentPath: null, title: "主会话" });
  const manual = treeNode({ id: "2", actorType: "assistant", agentPath: null, parentConversationId: "1" });
  const worker = treeNode({ id: "3", agentPath: "t/worker", actorName: "worker", parentConversationId: "2" });
  const scout = treeNode({ id: "4", agentPath: "t/scout", actorName: "scout", parentConversationId: "3" });
  main.children.push(manual);
  manual.children.push(worker);
  worker.children.push(scout);

  const trees = treesOf([main], {});
  assert.equal(trees.length, 2, "主会话一棵、手动助理会话自成另一棵");
  assert.deepEqual(trees.map((t) => t.root.id), ["1", "2"], "树按根会话 id 升序");
  // 主会话树：手动助理被提根，不再挂在主会话下。
  assert.deepEqual(trees[0].nodes.map((n) => n.id), ["1"]);
  assert.deepEqual(trees[0].nodes.map((n) => n.depth), [1]);
  // 手动助理树：子孙照旧挂在它下面，depth 从各自树内 1 起。
  assert.deepEqual(trees[1].nodes.map((n) => n.id), ["2", "3", "4"]);
  assert.deepEqual(trees[1].nodes.map((n) => n.depth), [1, 2, 3]);
  assert.deepEqual(trees[1].nodes.map((n) => n.guides), [[], ["live"], ["live", "live"]]);
  // 跨树挂接消失：主会话树与手动助理树各自独立，手动助理不是主会话的子孙。
  assert.ok(!trees[0].nodes.some((n) => n.id === "2"), "手动助理不再是主会话树的节点");
});

test("#629 AC-3：assistant 提根后子孙骨架/引导线只在树内收口，不回归", () => {
  // 手动助理（parent=主）下挂 idle 中间层 + 活跃叶子：骨架祖先照旧，
  // guides 骨架段淡化；主会话树不受影响。
  const main = treeNode({ id: "10", actorType: "assistant", agentPath: null });
  const manual = treeNode({ id: "11", actorType: "assistant", agentPath: null, parentConversationId: "10" });
  const idleMid = treeNode({ id: "12", status: "idle", agentPath: "m", actorName: "m", parentConversationId: "11" });
  const leaf = treeNode({ id: "13", agentPath: "l", actorName: "l", parentConversationId: "12" });
  main.children.push(manual);
  manual.children.push(idleMid);
  idleMid.children.push(leaf);

  const trees = treesOf([main], {});
  assert.deepEqual(trees.map((t) => t.root.id), ["10", "11"]);
  assert.deepEqual(trees[0].nodes.map((n) => n.skeleton), [false]);
  assert.deepEqual(trees[1].nodes.map((n) => n.skeleton), [false, true, false]);
  assert.deepEqual(trees[1].nodes.map((n) => n.depth), [1, 2, 3]);
  assert.deepEqual(trees[1].nodes[2].guides, ["live", "skeleton"],
    "骨架祖先段淡化，且只在手动助理树内");
});

test("#629 AC-3/AC-6：只含 idle 的 assistant 子树不入弹窗；提根后整树 idle 同样不入", () => {
  const main = treeNode({ id: "20", status: "idle", actorType: "assistant", agentPath: null });
  const idleAsst = treeNode({ id: "21", status: "idle", actorType: "assistant", agentPath: null, parentConversationId: "20" });
  const alive = treeNode({ id: "22", agentPath: "a", actorName: "a" });
  main.children.push(idleAsst);
  const derived = deriveActiveSessionsModal([main, alive], {});
  assert.deepEqual(derived.sections.map((s) => s.project), ["proj-a"]);
  const trees = derived.sections[0].trees;
  assert.deepEqual(trees.map((t) => t.root.id), ["22"],
    "idle 主会话树与其 idle 助理子树都不入弹窗，只留活跃树");
});

test("#629 AC-4：同项目多棵树并列，顺序按根会话 id 升序（提根与森林根混排，确定性）", () => {
  // 森林根：id 200（agent）；嵌套提根：id 50（assistant，parent=200）；
  // 再加一个更深层的 assistant 提根（id 300，挂在 50 下面）。
  const root = treeNode({ id: "200", agentPath: "r", actorName: "r" });
  const asst50 = treeNode({ id: "50", actorType: "assistant", agentPath: null, parentConversationId: "200" });
  const asst300 = treeNode({ id: "300", actorType: "assistant", agentPath: null, parentConversationId: "50" });
  root.children.push(asst50);
  asst50.children.push(asst300);
  const trees = treesOf([root], {});
  assert.deepEqual(trees.map((t) => t.root.id), ["50", "200", "300"], "按根会话 id 升序");
  assert.deepEqual(trees.map((t) => t.nodes.map((n) => n.id)),
    [["50"], ["200"], ["300"]], "每个 assistant 提根自成树，子孙不跨树重复");
});

test("#558：statusSince / model 从快照会话摘要按 id join（展示增强字段）", () => {
  const nodes = nodesOf(
    [treeNode({ id: "80" })],
    { conversations: [snapConv({ id: 80, statusSince: 1_000, model: "local/qwen" })] },
    246_000,
  );
  assert.equal(nodes[0].sinceLabel, "已 4m 05s", "245s → 已 4m 05s（1s ticker 驱动）");
  assert.equal(nodes[0].model, "local/qwen");
  assert.equal(nodes[0].statusSince, 1_000);

  // 快照里没有该会话（例如瘦身窗口外）→ 时长/模型缺省，节点仍在。
  const noSince = nodesOf([treeNode({ id: "81" })], {});
  assert.equal(noSince[0].sinceLabel, null, "statusSince 缺省 → 无时长（渲染层给占位文案）");
  assert.equal(noSince[0].model, null);
});

test("AC-7：状态描述两档 statusDetail 分支；queued/running 沿用既有中文文案", () => {
  assert.equal(activeSessionStatusLabel("waiting-tool", "waiting-subagent"), "等待子会话");
  assert.equal(activeSessionStatusLabel("waiting-tool", null), "等待工具结果");
  assert.equal(activeSessionStatusLabel("waiting-tool", undefined), "等待工具结果");
  assert.equal(activeSessionStatusLabel("running"), "运行中");
  assert.equal(activeSessionStatusLabel("queued"), "排队中");
  // waiting-subagent 只细分 waiting-tool：其他档不受 statusDetail 影响。
  assert.equal(activeSessionStatusLabel("queued", "waiting-subagent"), "排队中");

  // 判据随树节点走：statusDetail 原样进节点字段，供渲染层出描述。
  const nodes = nodesOf(
    [treeNode({ id: "90", status: "waiting-tool", statusDetail: "waiting-subagent" })],
  );
  assert.equal(nodes[0].status, "waiting-tool");
  assert.equal(nodes[0].statusDetail, "waiting-subagent");
});

test("票 #649 AC-4：waiting-human →「等待人工」；null / 其它值不回归", () => {
  assert.equal(activeSessionStatusLabel("waiting-tool", "waiting-human"), "等待人工");
  // waiting-subagent 与 null 既有口径不回归（同一函数同一数据源）。
  assert.equal(activeSessionStatusLabel("waiting-tool", "waiting-subagent"), "等待子会话");
  assert.equal(activeSessionStatusLabel("waiting-tool", null), "等待工具结果");
  // waiting-human 只在 waiting-tool 档细分：其它档不受 statusDetail 影响。
  assert.equal(activeSessionStatusLabel("queued", "waiting-human"), "排队中");
  assert.equal(activeSessionStatusLabel("running", "waiting-human"), "运行中");

  // 判据随树节点走：statusDetail 原样进节点字段，供渲染层出描述。
  const nodes = nodesOf(
    [treeNode({ id: "91", status: "waiting-tool", statusDetail: "waiting-human" })],
  );
  assert.equal(nodes[0].statusDetail, "waiting-human");
});

test("AC-8：pending 不出现在判据里（静态可查，无「待启动」文案）", () => {
  for (const src of [deriveSrc, labelSrc]) {
    assert.ok(!src.includes("pending"), "判据源码里不应再出现 pending");
    assert.ok(!src.includes("待启动"), "判据源码里不应再出现「待启动」");
  }
  // 行为兜底：queued 仍算活跃（唯一排队口径）。
  assert.equal(activeSessionStatusLabel("pending"), "pending", "pending 无专属文案，原样返回");
});

test("AC-9：整窗只剩 modelRuns 也不进树（只消费会话树字段）", () => {
  const derived = deriveActiveSessionsModal([], {
    conversations: [],
    modelRuns: { groups: [{ key: "a/b", runs: [
      { type: "compaction", status: "compacting", conversationId: "1", project: "p" },
    ], queued: [] }] },
  });
  assert.equal(derived.empty, true, "会话行形态已删：只剩 run 不点亮弹窗");
});

test("formatWaitedMs：秒 / 分秒 / 时分三档，负数钳到 0", () => {
  assert.equal(formatWaitedMs(37_000), "37s");
  assert.equal(formatWaitedMs(60_000), "1m 00s");
  assert.equal(formatWaitedMs(65_400), "1m 05s");
  assert.equal(formatWaitedMs(3_720_000), "1h 02m");
  assert.equal(formatWaitedMs(-5), "0s");
});

test("AC-8（沿用）：模型运行弹窗与顶栏按钮已从页面与脚本中移除（静态可查）", async () => {
  const html = await readFile(INDEX_HTML, "utf8");
  for (const token of ["model-runs-modal", "open-model-runs", "close-model-runs", "model-runs-body"]) {
    assert.ok(!html.includes(token), `index.html 不应再有 ${token}`);
  }
  for (const token of ["model-runs-modal", "open-model-runs", "renderModelRunsModal",
    "openModelRunsModal", "closeModelRunsModal", "modelRunsTicker", "deriveModelRuns",
    "MODEL_RUN_TYPE_LABEL"]) {
    assert.ok(!source.includes(token), `前端源码不应再有 ${token}`);
  }
  // 合并后的唯一入口与 1s ticker 仍在。
  assert.ok(html.includes("active-sessions-modal"));
  assert.ok(source.includes("activeSessionsTicker"));
});

// ─── 票 #371：竖向层级引导线的派生字段 guides（AC-1 / AC-2 / AC-3 / AC-5） ───
// 语义：guides 下标 i ↔ 深度 i+1 的祖先，值 "live"/"skeleton"。

test("#371 AC-1/AC-5：单子 —— depth 1 无 guides，子节点 1 条", () => {
  const root = treeNode({ id: "100" });
  root.children.push(treeNode({ id: "101", parentConversationId: "100" }));
  const nodes = nodesOf([root], {});
  assert.deepEqual(nodes.map((n) => n.guides), [[], ["live"]]);
});

test("#371 AC-1/AC-5：多子 —— 兄弟行 guides 对齐（同深度同列）", () => {
  const root = treeNode({ id: "100" });
  root.children.push(
    treeNode({ id: "101", parentConversationId: "100" }),
    treeNode({ id: "102", parentConversationId: "100" }),
  );
  const nodes = nodesOf([root], {});
  assert.deepEqual(nodes.map((n) => n.guides), [[], ["live"], ["live"]]);
  assert.equal(nodes[1].depth, nodes[2].depth, "兄弟同深度 → 竖线同一水平位置对齐");
});

test("#371 AC-1/AC-5：多层嵌套 —— guides 长度随深度增长，每层祖先各贡献一段", () => {
  const n100 = treeNode({ id: "100" });
  const n101 = treeNode({ id: "101", parentConversationId: "100" });
  const n102 = treeNode({ id: "102", parentConversationId: "101" });
  const n103 = treeNode({ id: "103", parentConversationId: "102" });
  n100.children.push(n101);
  n101.children.push(n102);
  n102.children.push(n103);
  const nodes = nodesOf([n100], {});
  assert.deepEqual(nodes.map((n) => n.guides.length), [0, 1, 2, 3]);
  assert.deepEqual(nodes[3].guides, ["live", "live", "live"]);
});

test("#371 AC-2/AC-5：换父 —— 子树结束即断开，不贯穿到兄弟父的子树", () => {
  // 100 → 101 → 103（101 的子树）；102 是 100 的另一子（在 101 子树之后）。
  const n100 = treeNode({ id: "100" });
  const n101 = treeNode({ id: "101", parentConversationId: "100" });
  const n102 = treeNode({ id: "102", parentConversationId: "100" });
  const n103 = treeNode({ id: "103", parentConversationId: "101" });
  n100.children.push(n101, n102);
  n101.children.push(n103);
  const byId = new Map(nodesOf([n100], {}).map((n) => [n.id, n]));
  assert.deepEqual(byId.get("103").guides, ["live", "live"], "103 行画出根段与 101 子树段");
  assert.deepEqual(byId.get("102").guides, ["live"],
    "101 的子树结束后，102 只带根段 —— 101 的段线不贯穿进 102 的子树");
});

test("#371 AC-3/AC-5：骨架祖先链 —— 骨架段标 skeleton，普通段仍为 live", () => {
  // 200（idle 根，骨架）→ 201（running）→ 202（running）。
  const n200 = treeNode({ id: "200", status: "idle" });
  const n201 = treeNode({ id: "201", status: "running", parentConversationId: "200" });
  const n202 = treeNode({ id: "202", status: "running", parentConversationId: "201" });
  n200.children.push(n201);
  n201.children.push(n202);
  const nodes = nodesOf([n200], {});
  assert.deepEqual(nodes.map((n) => n.guides), [[], ["skeleton"], ["skeleton", "live"]],
    "骨架祖先那一段线淡化，普通节点段不受影响");

  // 两级骨架：210（idle 根）、211（idle 中间层）都是骨架。
  const n210 = treeNode({ id: "210", status: "idle" });
  const n211 = treeNode({ id: "211", status: "idle", parentConversationId: "210" });
  const n212 = treeNode({ id: "212", status: "running", parentConversationId: "211" });
  n210.children.push(n211);
  n211.children.push(n212);
  const skelNodes = nodesOf([n210], {});
  assert.deepEqual(skelNodes.map((n) => n.skeleton), [true, true, false]);
  assert.deepEqual(skelNodes[2].guides, ["skeleton", "skeleton"],
    "骨架子树下方同样有线（不悬空），且骨架段全部淡化");
});

// ─── 票 #107：内容签名含会话标题 / 节点 name / icon ───
const SIG_NOW = 1_000_000;
const signatureOf = (trees, snapshot, bubble = null) => {
  setState(snapshot); // assistantDisplayNameFor 读快照里的助理名
  return activeSessionsModalSignature(deriveActiveSessionsModal(trees, snapshot, SIG_NOW), bubble);
};

test("#107：title 变化 → 签名变化（重命名触发重建）", () => {
  const base = signatureOf([treeNode({ id: "10", title: "旧标题" })], {});
  const renamed = signatureOf([treeNode({ id: "10", title: "新标题" })], {});
  assert.notEqual(renamed, base, "只有 title 变，签名也必须变");

  // 缺省标题（回落 actorName）→ 显式设了 title 同样改变签名。
  const defaulted = signatureOf([treeNode({ id: "10", title: null })], {});
  assert.notEqual(defaulted, base);
});

test("#107：节点 name / icon 变化 → 签名变化", () => {
  const base = signatureOf(
    [treeNode({ id: "11", agentPath: "team/worker", actorName: "worker" })],
    { agentsByProject: { "proj-a": [{ path: "team/worker", name: "worker", icon: "🧩" }] } },
  );
  const nameChanged = signatureOf(
    [treeNode({ id: "11", agentPath: "team/worker", actorName: "改名后" })],
    { agentsByProject: { "proj-a": [{ path: "team/worker", name: "worker", icon: "🧩" }] } },
  );
  assert.notEqual(nameChanged, base, "agent 名变 → 节点 name 变");

  const iconChanged = signatureOf(
    [treeNode({ id: "11", agentPath: "team/worker", actorName: "worker" })],
    { agentsByProject: { "proj-a": [{ path: "team/worker", name: "worker", icon: "🚀" }] } },
  );
  assert.notEqual(iconChanged, base, "agent 图标变 → 节点 icon 变");

  // 助理会话：助理改名 / 换图标同样进签名（#370 口径，名字不读 actorName）。
  const asst = (over) => treeNode({ actorType: "assistant", agentPath: null, ...over });
  const asstBase = signatureOf(
    [asst({ id: "12" })],
    { assistantByProject: { "proj-a": { name: "小管家", icon: "🧑‍💼" } } },
  );
  const asstRenamed = signatureOf(
    [asst({ id: "12" })],
    { assistantByProject: { "proj-a": { name: "大管家", icon: "🧑‍💼" } } },
  );
  assert.notEqual(asstRenamed, asstBase, "助理名变 → 节点 name 变");
});

test("#107：同森林同快照同 now 签名稳定；气泡开关态参与签名", () => {
  const trees = [treeNode({ id: "13", title: "t" })];
  const snap = { conversations: [snapConv({ id: 13, title: "t" })] };
  assert.equal(signatureOf(trees, snap), signatureOf(trees, snap), "内容没变 → 签名不变（跳过重建分支可信）");
  assert.notEqual(signatureOf(trees, snap, "13"), signatureOf(trees, snap, null), "气泡开关态变化 → 签名变化");
});

test("#107：renderActiveSessionsModal 消费签名函数（非孤儿函数）", () => {
  const renderSrc = sliceFunction("renderActiveSessionsModal");
  assert.ok(renderSrc.includes("activeSessionsModalSignature("),
    "渲染层必须经签名函数算签名，防止有人改回内联拼接漏掉字段");
});

test("#629 AC-5：渲染层按树分组、引导线树内收口、树间分隔（静态可查）", () => {
  const renderSrc = sliceFunction("renderActiveSessionsModal");
  assert.ok(renderSrc.includes("section.trees"), "渲染层必须逐棵消费 section.trees");
  assert.ok(renderSrc.includes("active-sessions-tree-sep"), "树与树之间必须有分隔");
  // nextDepth 只能取自本棵树的 nodes（树内收口，末行不通高到下一棵树）。
  assert.match(renderSrc, /tree\.nodes\[p \+ 1\]\.depth/);
  assert.ok(!/section\.nodes\[p \+ 1\]\.depth/.test(renderSrc), "不得再从分区级 nodes 取 nextDepth");
});

test("#371 AC-6：guides 只是新增派生字段，节点字段集不变", () => {
  const nodes = nodesOf([treeNode({ id: "100" })], {});
  assert.deepEqual(Object.keys(nodes[0]).sort(),
    ["depth", "guides", "icon", "id", "model", "name", "sinceLabel", "skeleton",
      "status", "statusDetail", "statusSince", "title"],
    "节点字段只新增 guides，无删改");
});