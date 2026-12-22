// 票 #340（父 spec #337）：活跃会话弹窗改会话树 —— 派生纯函数单测。
// 覆盖 AC-1（项目分区 / 空态）/ AC-2（节点=会话、父子取 parentConversationId、
// 只含活跃会话+祖先链、骨架标记、找不到父按根层）/ AC-3（节点字段收紧）/
// AC-4（statusSince → 持续时长、model 透传）/ AC-7（状态描述两档 statusDetail 分支）/
// AC-8（pending 不出现在判据里，静态可查）。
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

/** 造一条 agent 会话（字段名与快照契约一致，含 #338 新增的三个短字段）。 */
function agentConv(over = {}) {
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

/** 造一条助理会话。 */
function assistantConv(over = {}) {
  return {
    actorType: "assistant",
    status: "running",
    project: "proj-a",
    actorName: "助理",
    id: 2,
    parentConversationId: null,
    model: null,
    statusSince: null,
    statusDetail: null,
    ...over,
  };
}

// 生产调用是 deriveActiveSessionsModal(state)（同一份快照），
// 测试先 setState 再派生，assistantDisplayNameFor 才能读到快照里的助理名。
const nodesOf = (snapshot, now) => {
  setState(snapshot ?? null);
  return deriveActiveSessionsModal(snapshot, now).sections[0].nodes;
};

test("AC-2：节点=会话，父子关系取 parentConversationId（根层 depth 从 1 起）", () => {
  const nodes = nodesOf({
    conversations: [
      agentConv({ id: 10, agentPath: "lead", actorName: "lead", parentConversationId: null }),
      agentConv({ id: 11, agentPath: "lead/web", actorName: "web", parentConversationId: "10" }),
    ],
  });
  assert.deepEqual(nodes.map((n) => n.id), [10, 11], "父子按派生链排列、同级按 id 排序");
  assert.deepEqual(nodes.map((n) => n.depth), [1, 2]);
  assert.deepEqual(nodes.map((n) => n.skeleton), [false, false]);
  assert.ok(!("rows" in nodes[0]), "旧形态的常驻会话行（rows）已删除");
  assert.ok(!("path" in nodes[0]), "节点不再带 Agent 路径字段");
});

test("AC-2：祖先不在活跃集合 → 骨架节点入树（skeleton=true），活跃链完整", () => {
  const nodes = nodesOf({
    conversations: [
      agentConv({ id: 20, status: "idle", agentPath: "a", actorName: "a" }), // 祖先，不活跃
      agentConv({ id: 21, status: "idle", agentPath: "b", actorName: "b", parentConversationId: "20" }),
      agentConv({ id: 22, status: "running", agentPath: "c", actorName: "c", parentConversationId: "21" }),
    ],
  });
  assert.deepEqual(nodes.map((n) => n.id), [20, 21, 22]);
  assert.deepEqual(nodes.map((n) => n.skeleton), [true, true, false], "只画活跃会话+祖先链，祖先作骨架");
  assert.deepEqual(nodes.map((n) => n.depth), [1, 2, 3]);
});

test("AC-2：找不到父（parentConversationId 不在快照里）按根层处理，不丢节点", () => {
  const nodes = nodesOf({
    conversations: [agentConv({ id: 30, parentConversationId: "999" })],
  });
  assert.equal(nodes.length, 1);
  assert.equal(nodes[0].id, 30);
  assert.equal(nodes[0].depth, 1, "找不到父按根层");
  assert.equal(nodes[0].skeleton, false);
});

test("AC-2：父会话本身活跃时不重复标骨架；共享祖先只挂一份", () => {
  const nodes = nodesOf({
    conversations: [
      agentConv({ id: 40, agentPath: "p", actorName: "p" }), // 活跃父
      agentConv({ id: 41, agentPath: "x", actorName: "x", parentConversationId: "40" }),
      agentConv({ id: 42, agentPath: "y", actorName: "y", parentConversationId: "40" }),
    ],
  });
  assert.deepEqual(nodes.map((n) => n.id), [40, 41, 42]);
  assert.deepEqual(nodes.map((n) => n.skeleton), [false, false, false]);
  assert.deepEqual(nodes.map((n) => n.depth), [1, 2, 2], "两个子会话并列挂在同一父下");
});

test("AC-2：派生链成环不死循环（seen 防环）", () => {
  const nodes = nodesOf({
    conversations: [
      agentConv({ id: 50, parentConversationId: "51" }),
      agentConv({ id: 51, parentConversationId: "50" }),
    ],
  });
  // 环从哪端进入都只成一条链（从父端入树），不死循环、不丢节点。
  assert.deepEqual(nodes.map((n) => n.id).sort(), [50, 51]);
  assert.deepEqual(nodes.map((n) => n.depth).sort(), [1, 2]);
});

test("AC-1/AC-6：按 project 分区、按项目名排序；空态判据不变（无活跃会话才空）", () => {
  const derived = deriveActiveSessionsModal({
    conversations: [
      agentConv({ id: 60, project: "proj-b", agentPath: "b", actorName: "b" }),
      agentConv({ id: 61, project: "proj-a", agentPath: "a", actorName: "a" }),
    ],
  });
  assert.equal(derived.empty, false);
  assert.deepEqual(derived.sections.map((s) => s.project), ["proj-a", "proj-b"]);
  assert.deepEqual(derived.sections[0].nodes.map((n) => n.id), [61]);
  assert.deepEqual(derived.sections[1].nodes.map((n) => n.id), [60]);

  const onlyIdle = deriveActiveSessionsModal({
    conversations: [
      agentConv({ status: "idle" }),
      assistantConv({ status: "idle" }),
      agentConv({ status: "done" }),
    ],
  });
  assert.equal(onlyIdle.empty, true, "整窗没有活跃会话才空态");
  assert.deepEqual(onlyIdle.sections, []);
  assert.equal(deriveActiveSessionsModal({}).empty, true);
  assert.equal(deriveActiveSessionsModal(undefined).empty, true);
  assert.equal(deriveActiveSessionsModal({ conversations: null }).empty, true);
});

test("AC-2/AC-3：节点字段收紧 —— 名字取 agent 名、图标取 agent 图标、助理回落", () => {
  const nodes = nodesOf({
    conversations: [agentConv({ id: 70, agentPath: "team/worker", actorName: "worker" })],
    agentsByProject: { "proj-a": [{ path: "team/worker", name: "worker", icon: "🧩", parentPath: null }] },
  });
  assert.equal(nodes[0].name, "worker");
  assert.equal(nodes[0].icon, "🧩");
  assert.equal(nodes[0].title, conversationDisplayTitle(agentConv({ id: 70 })), "气泡标题用会话标题派生");

  // 注册表里查不到的 agent 会话：名字取 agentPath 末段，图标回落缺省。
  const orphanNodes = nodesOf({
    conversations: [agentConv({ id: 71, agentPath: "ghost/path", actorName: "" })],
    agentsByProject: { "proj-a": [] },
  });
  assert.equal(orphanNodes[0].name, "path");
  assert.equal(orphanNodes[0].icon, DEFAULT_ICONS.agent);

  // 助理会话（#370）：名字恒取当前助理名（快照 assistantByProject），不读 actorName；
  // 快照缺省时回落「助理」。
  const asstNodes = nodesOf({
    conversations: [assistantConv({ id: 72, actorName: "旧助理" })],
    assistantByProject: { "proj-a": { name: "小管家", icon: "🧑‍💼" } },
  });
  assert.equal(asstNodes[0].name, "小管家");
  assert.equal(asstNodes[0].icon, "🧑‍💼");
  const asstFallback = nodesOf({ conversations: [assistantConv({ id: 73, actorName: null })] });
  assert.equal(asstFallback[0].name, "助理");
  assert.equal(asstFallback[0].icon, DEFAULT_ICONS.assistant);
});

test("#370 AC-1/AC-2：助理会话节点恒显当前助理名，actorName 旧名/空串/null 都不生效", () => {
  // actorName 是旧名（非空）→ 仍显当前助理名，不出现「actorName 非空但仍显示 actorName」的路径。
  const nodes = nodesOf({
    conversations: [assistantConv({ id: 90, actorName: "旧助理" })],
    assistantByProject: { "proj-a": { name: "小管家" } },
  });
  assert.equal(nodes[0].name, "小管家");

  // actorName 为空串 / null → 同样是当前助理名。
  const emptyNodes = nodesOf({
    conversations: [
      assistantConv({ id: 91, actorName: "" }),
      assistantConv({ id: 92, actorName: null }),
    ],
    assistantByProject: { "proj-a": { name: "小管家" } },
  });
  assert.deepEqual(emptyNodes.map((n) => n.name), ["小管家", "小管家"]);

  // assistantByProject 缺省 → 回落「助理」（assistantDisplayNameFor 既有行为，与左栏/会话标题一致）。
  const fallback = nodesOf({ conversations: [assistantConv({ id: 93, actorName: "旧助理" })] });
  assert.equal(fallback[0].name, "助理", "无快照助理名时回落「助理」，actorName 不生效");
});

test("#370 AC-3：同项目多个活跃助理会话同名、不合并节点（每会话一个，按 id 排序）", () => {
  const nodes = nodesOf({
    conversations: [
      assistantConv({ id: 95, actorName: "助理" }),
      assistantConv({ id: 94, actorName: "旧助理" }),
    ],
    assistantByProject: { "proj-a": { name: "小管家" } },
  });
  assert.deepEqual(nodes.map((n) => n.id), [94, 95], "每会话一个节点，同级按 id 排序，不合并");
  assert.deepEqual(nodes.map((n) => n.name), ["小管家", "小管家"], "同名是预期结果");
});

test("AC-4：statusSince → 持续时长现算（now 注入）；model 透传", () => {
  const nodes = nodesOf({
    conversations: [agentConv({ id: 80, statusSince: 1_000, model: "local/qwen" })],
  }, 246_000);
  assert.equal(nodes[0].sinceLabel, "已 4m 05s", "245s → 已 4m 05s（1s ticker 驱动）");
  assert.equal(nodes[0].model, "local/qwen");
  assert.equal(nodes[0].statusSince, 1_000);

  const noSince = nodesOf({ conversations: [agentConv({ id: 81 })] });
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

  // 判据随快照走：statusDetail 原样进节点字段，供渲染层出描述。
  const nodes = nodesOf({
    conversations: [agentConv({ id: 90, status: "waiting-tool", statusDetail: "waiting-subagent" })],
  });
  assert.equal(nodes[0].status, "waiting-tool");
  assert.equal(nodes[0].statusDetail, "waiting-subagent");
});

test("AC-8：pending 不出现在判据里（静态可查，无「待启动」文案）", () => {
  for (const src of [deriveSrc, labelSrc]) {
    assert.ok(!src.includes("pending"), "判据源码里不应再出现 pending");
    assert.ok(!src.includes("待启动"), "判据源码里不应再出现「待启动」");
  }
  // 行为兜底：queued 仍算活跃（唯一排队口径）。
  assert.equal(activeSessionStatusLabel("pending"), "pending", "pending 无专属文案，原样返回");
});

test("AC-9：整窗只剩 modelRuns 也不进树（快照契约不变、只消费会话字段）", () => {
  const derived = deriveActiveSessionsModal({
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
// 语义：guides 下标 i ↔ 深度 i+1 的祖先，值 "live"/"skeleton"；渲染层按
// 祖先深度*16px 画该祖先的子树段竖线。兄弟线连成一段（含中间嵌套行），
// 子树结束即断开，不贯穿到兄弟父的子树；骨架祖先的段淡化。

test("#371 AC-1/AC-5：单子 —— depth 1 无 guides，子节点 1 条（自身列 = 父段列）", () => {
  const nodes = nodesOf({
    conversations: [
      agentConv({ id: 100 }),
      agentConv({ id: 101, parentConversationId: "100" }),
    ],
  });
  assert.deepEqual(nodes.map((n) => n.guides), [[], ["live"]],
    "根层不画引导线；唯一子节点的竖线落在 (depth-1)*16px 处");
});

test("#371 AC-1/AC-5：多子 —— 兄弟行 guides 对齐（同深度同列，连成一段）", () => {
  const nodes = nodesOf({
    conversations: [
      agentConv({ id: 100 }),
      agentConv({ id: 101, parentConversationId: "100" }),
      agentConv({ id: 102, parentConversationId: "100" }),
    ],
  });
  assert.deepEqual(nodes.map((n) => n.guides), [[], ["live"], ["live"]]);
  assert.equal(nodes[1].depth, nodes[2].depth, "兄弟同深度 → 竖线同一水平位置对齐");
});

test("#371 AC-1/AC-5：多层嵌套 —— guides 长度随深度增长，每层祖先各贡献一段", () => {
  const nodes = nodesOf({
    conversations: [
      agentConv({ id: 100 }),
      agentConv({ id: 101, parentConversationId: "100" }),
      agentConv({ id: 102, parentConversationId: "101" }),
      agentConv({ id: 103, parentConversationId: "102" }),
    ],
  });
  assert.deepEqual(nodes.map((n) => n.guides.length), [0, 1, 2, 3],
    "引导线条数 = depth-1，随嵌套层级递增");
  assert.deepEqual(nodes[3].guides, ["live", "live", "live"],
    "深度 4 的节点画出 16/32/48px 三条段线，含自身 (depth-1)*16px 那条");
});

test("#371 AC-2/AC-5：换父 —— 子树结束即断开，不贯穿到兄弟父的子树", () => {
  // 100 → 101 → 103（101 的子树）；102 是 100 的另一子（在 101 子树之后）。
  const nodes = nodesOf({
    conversations: [
      agentConv({ id: 100 }),
      agentConv({ id: 101, parentConversationId: "100" }),
      agentConv({ id: 102, parentConversationId: "100" }),
      agentConv({ id: 103, parentConversationId: "101" }),
    ],
  });
  const byId = new Map(nodes.map((n) => [n.id, n]));
  assert.deepEqual(byId.get(103).guides, ["live", "live"], "103 行画出根段与 101 子树段");
  assert.deepEqual(byId.get(102).guides, ["live"],
    "101 的子树结束后，102 只带根段 —— 101 的段线不贯穿进 102 的子树");
});

test("#371 AC-3/AC-5：骨架祖先链 —— 骨架段标 skeleton，普通段仍为 live", () => {
  // 200（idle 根，骨架）→ 201（running）→ 202（running）。
  const nodes = nodesOf({
    conversations: [
      agentConv({ id: 200, status: "idle" }),
      agentConv({ id: 201, status: "running", parentConversationId: "200" }),
      agentConv({ id: 202, status: "running", parentConversationId: "201" }),
    ],
  });
  assert.deepEqual(nodes.map((n) => n.guides), [[], ["skeleton"], ["skeleton", "live"]],
    "骨架祖先那一段线淡化，普通节点段不受影响");

  // 两级骨架：210（idle 根）、211（idle 中间层）都是骨架。
  const skelNodes = nodesOf({
    conversations: [
      agentConv({ id: 210, status: "idle" }),
      agentConv({ id: 211, status: "idle", parentConversationId: "210" }),
      agentConv({ id: 212, status: "running", parentConversationId: "211" }),
    ],
  });
  assert.deepEqual(skelNodes.map((n) => n.skeleton), [true, true, false]);
  assert.deepEqual(skelNodes[2].guides, ["skeleton", "skeleton"],
    "骨架子树下方同样有线（不悬空），且骨架段全部淡化");
});

// ─── 票 #107：内容签名含会话标题 / 节点 name / icon ───
// 弹窗打开期间会话被重命名（只改 title，id/status/path 不变）时，签名必须
// 变化并触发 DOM 重建，不能命中「签名未变 → 不动 DOM」停在旧标题上。
// 签名含 statusSince 派生的持续时长，测试注入固定 now 钉住确定性。
const SIG_NOW = 1_000_000;
const signatureOf = (snapshot, bubble = null) => {
  setState(snapshot); // assistantDisplayNameFor 读快照里的助理名
  return activeSessionsModalSignature(deriveActiveSessionsModal(snapshot, SIG_NOW), bubble);
};

test("#107：title 变化 → 签名变化（重命名触发重建）", () => {
  const base = { conversations: [agentConv({ id: 10, title: "旧标题" })] };
  const renamed = { conversations: [agentConv({ id: 10, title: "新标题" })] };
  assert.notEqual(signatureOf(renamed), signatureOf(base), "只有 title 变，签名也必须变");

  // 缺省标题（回落 actorName）→ 显式设了 title 同样改变签名。
  const defaulted = { conversations: [agentConv({ id: 10 })] };
  assert.notEqual(signatureOf(defaulted), signatureOf(base));
});

test("#107：节点 name / icon 变化 → 签名变化", () => {
  const base = {
    conversations: [agentConv({ id: 11, agentPath: "team/worker", actorName: "worker" })],
    agentsByProject: { "proj-a": [{ path: "team/worker", name: "worker", icon: "🧩" }] },
  };
  const nameChanged = {
    conversations: [agentConv({ id: 11, agentPath: "team/worker", actorName: "改名后" })],
    agentsByProject: { "proj-a": [{ path: "team/worker", name: "worker", icon: "🧩" }] },
  };
  assert.notEqual(signatureOf(nameChanged), signatureOf(base), "agent 名变 → 节点 name 变");

  const iconChanged = {
    conversations: [agentConv({ id: 11, agentPath: "team/worker", actorName: "worker" })],
    agentsByProject: { "proj-a": [{ path: "team/worker", name: "worker", icon: "🚀" }] },
  };
  assert.notEqual(signatureOf(iconChanged), signatureOf(base), "agent 图标变 → 节点 icon 变");

  // 助理会话：助理改名 / 换图标同样进签名（#370 口径，名字不读 actorName）。
  const asstBase = {
    conversations: [assistantConv({ id: 12 })],
    assistantByProject: { "proj-a": { name: "小管家", icon: "🧑‍💼" } },
  };
  const asstRenamed = {
    conversations: [assistantConv({ id: 12 })],
    assistantByProject: { "proj-a": { name: "大管家", icon: "🧑‍💼" } },
  };
  assert.notEqual(signatureOf(asstRenamed), signatureOf(asstBase), "助理名变 → 节点 name 变");
});

test("#107：同快照同 now 签名稳定；气泡开关态参与签名", () => {
  const snap = { conversations: [agentConv({ id: 13, title: "t" })] };
  assert.equal(signatureOf(snap), signatureOf(snap), "内容没变 → 签名不变（跳过重建分支可信）");
  assert.notEqual(signatureOf(snap, "13"), signatureOf(snap, null), "气泡开关态变化 → 签名变化");
});

test("#107：renderActiveSessionsModal 消费签名函数（非孤儿函数）", () => {
  const renderSrc = sliceFunction("renderActiveSessionsModal");
  assert.ok(renderSrc.includes("activeSessionsModalSignature("),
    "渲染层必须经签名函数算签名，防止有人改回内联拼接漏掉字段");
});

test("#371 AC-6：guides 只是新增派生字段，既有节点字段与快照契约不变", () => {
  const nodes = nodesOf({ conversations: [agentConv({ id: 100 })] });
  assert.deepEqual(Object.keys(nodes[0]).sort(),
    ["depth", "guides", "icon", "id", "model", "name", "sinceLabel", "skeleton",
      "status", "statusDetail", "statusSince", "title"],
    "节点字段只新增 guides，无删改");
});
