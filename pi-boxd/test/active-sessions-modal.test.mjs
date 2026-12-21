// 票 #277（父 spec #276）：活跃会话弹窗合并模型运行视图 —— 派生纯函数单测。
// 覆盖 AC-1（助理节点同构）/ AC-2（queued 算活跃）/ AC-3（压缩、定时任务挂所属节点）/
// AC-4（反查不到归属的 run 兜底不丢）/ AC-5（排队位置与已等待时长）/ AC-6（空态判据）/
// AC-8（模型运行弹窗已删除，静态可查）。
//
// 沿用既有 seam（同 active-agent-strip.test.mjs）：从 web/app.js 源文件按函数名
// 切出真实实现（逐字），用 new Function 搭最小求值环境，不引入 DOM。
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { loadFrontendSource } from "./frontend-source.mjs";

const _srcDir = dirname(fileURLToPath(import.meta.url));
const APP_JS = join(dirname(_srcDir), "web", "app.js");
const INDEX_HTML = join(dirname(_srcDir), "web", "index.html");
const source = await loadFrontendSource();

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

/** 从源文件里切一个顶层 `const NAME = ...;` 声明。 */
function sliceConst(name) {
  const re = new RegExp(`^(?:export )?const ${name} = [^\\n]*?;`, "m");
  const match = re.exec(source);
  assert.ok(match, `web/app.js 里找不到常量 ${name}`);
  return match[0].replace(/^export /, "");
}

// 用真实源码搭最小求值环境（纯函数，不需要 DOM）。
const runtimeSource = `
  ${sliceConst("DEFAULT_ICONS")}
  let state = null; // conversationDisplayTitle 会读快照里的助理名
  ${sliceFunction("assistantDisplayNameFor")}
  ${sliceFunction("isActiveConversationStatus")}
  ${sliceFunction("conversationDisplayTitle")}
  ${sliceFunction("activeNodeStatus")}
  ${sliceFunction("formatWaitedMs")}
  ${sliceFunction("activeSessionRowStatusLabel")}
  ${sliceFunction("deriveActiveSessionsModal")}
  return { DEFAULT_ICONS, isActiveConversationStatus, conversationDisplayTitle,
    activeNodeStatus, formatWaitedMs, activeSessionRowStatusLabel, deriveActiveSessionsModal };
`;
// eslint-disable-next-line no-new-func
const {
  DEFAULT_ICONS, conversationDisplayTitle, activeNodeStatus,
  formatWaitedMs, activeSessionRowStatusLabel, deriveActiveSessionsModal,
} = new Function(runtimeSource)();

/** 造一条 agent 会话（字段名与快照契约一致）。 */
function agentConv(over = {}) {
  return {
    actorType: "agent",
    status: "running",
    project: "proj-a",
    agentPath: "team/worker",
    actorName: "worker",
    id: 1,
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
    ...over,
  };
}

test("AC-1：助理会话进树、挂助理根层节点；名字/图标由 assistantByProject 合成", () => {
  const snapshot = {
    conversations: [assistantConv({ id: 2, title: "跑巡检" })],
    assistantByProject: { "proj-a": { name: "小管家", icon: "🧑‍💼" } },
  };
  const derived = deriveActiveSessionsModal(snapshot);
  assert.equal(derived.empty, false);
  const nodes = derived.sections[0].nodes;
  const asst = nodes.find((n) => n.kind === "assistant");
  assert.ok(asst, "助理节点存在");
  assert.equal(asst.path, null, "助理是根层节点（path=null）");
  assert.equal(asst.depth, 1);
  assert.equal(asst.name, "小管家");
  assert.equal(asst.icon, "🧑‍💼");
  assert.equal(asst.skeleton, false);
  assert.deepEqual(asst.rows.map((r) => r.id), [2]);
  assert.equal(asst.rows[0].title, "跑巡检");
  // 与 Agent 节点同构：同样的字段形状。
  for (const key of ["kind", "path", "name", "icon", "depth", "skeleton", "status", "rows"]) {
    assert.ok(key in asst, `助理节点与 Agent 节点同构，缺字段 ${key}`);
  }
});

test("AC-1：assistantByProject 缺省时回落「助理」/ DEFAULT_ICONS.assistant", () => {
  const derived = deriveActiveSessionsModal({ conversations: [assistantConv()] });
  const asst = derived.sections[0].nodes.find((n) => n.kind === "assistant");
  assert.equal(asst.name, "助理");
  assert.equal(asst.icon, DEFAULT_ICONS.assistant);
});

test("AC-1/AC-2：不再按 actorType 过滤，agent 与 assistant 会话各自挂到对应节点", () => {
  const snapshot = {
    conversations: [
      agentConv({ id: 10, agentPath: "worker" }),
      assistantConv({ id: 11 }),
    ],
    agentsByProject: { "proj-a": [{ path: "worker", name: "worker", parentPath: null }] },
  };
  const nodes = deriveActiveSessionsModal(snapshot).sections[0].nodes;
  assert.deepEqual(nodes.map((n) => n.kind).sort(), ["agent", "assistant"]);
  assert.deepEqual(nodes.find((n) => n.kind === "agent").rows.map((r) => r.id), [10]);
  assert.deepEqual(nodes.find((n) => n.kind === "assistant").rows.map((r) => r.id), [11]);
});

test("AC-2：queued 算活跃（行上带「排队中」状态）；idle 与未知状态不算", () => {
  const snapshot = {
    conversations: [
      agentConv({ id: 20, status: "queued" }),
      agentConv({ id: 21, status: "idle" }),
      agentConv({ id: 22, status: "weird-unknown" }),
    ],
    agentsByProject: { "proj-a": [{ path: "team/worker", name: "worker", parentPath: null }] },
  };
  const derived = deriveActiveSessionsModal(snapshot);
  const rows = derived.sections[0].nodes.find((n) => n.path === "team/worker").rows;
  assert.deepEqual(rows.map((r) => r.id), [20]);
  assert.equal(rows[0].status, "queued");
  assert.equal(activeSessionRowStatusLabel("queued"), "排队中");
  assert.equal(activeSessionRowStatusLabel("running"), "运行中");
  assert.equal(activeSessionRowStatusLabel("waiting-tool"), "等待工具结果");
  assert.equal(activeSessionRowStatusLabel("pending"), "待启动");
  assert.equal(activeSessionRowStatusLabel("compacting"), "压缩中");
});

test("AC-3：压缩 / 定时任务 LLM 段按 conversationId 挂到会话所在节点，带类型标签与状态", () => {
  const snapshot = {
    conversations: [
      assistantConv({ id: 30 }), // 助理会话：压缩挂在助理节点下
      agentConv({ id: 31, agentPath: "worker" }),
    ],
    agentsByProject: { "proj-a": [{ path: "worker", name: "worker", parentPath: null }] },
    modelRuns: {
      groups: [{
        key: "local/qwen",
        runs: [
          { type: "compaction", status: "compacting", conversationId: "30", project: "proj-a", title: "助理会话" },
          { type: "schedule-llm", status: "running", conversationId: "31", project: "proj-a", title: "跑批", scheduleName: "每日巡检" },
        ],
        queued: [],
      }],
    },
  };
  const nodes = deriveActiveSessionsModal(snapshot).sections[0].nodes;
  const asst = nodes.find((n) => n.kind === "assistant");
  const worker = nodes.find((n) => n.path === "worker");
  const compaction = asst.rows.find((r) => r.kind === "run");
  assert.equal(compaction.runType, "compaction");
  assert.equal(compaction.typeLabel, "压缩");
  assert.equal(compaction.status, "compacting");
  assert.equal(activeSessionRowStatusLabel(compaction.status), "压缩中");
  assert.equal(compaction.orphan, false);
  const schedule = worker.rows.find((r) => r.kind === "run");
  assert.equal(schedule.runType, "schedule-llm");
  assert.equal(schedule.typeLabel, "每日巡检", "定时任务标签取 scheduleName/title");
  assert.equal(schedule.status, "running");
  assert.equal(schedule.id, "31", "run 行 id 沿用 conversationId（字符串）");
});

test("AC-3：定时任务 LLM 段的会话停在 idle 也进弹窗（run 本身点亮节点）", () => {
  const snapshot = {
    conversations: [agentConv({ id: 40, agentPath: "worker", status: "idle" })],
    agentsByProject: { "proj-a": [{ path: "worker", name: "worker", parentPath: null }] },
    modelRuns: {
      groups: [{
        key: "local/qwen",
        runs: [{ type: "schedule-llm", status: "running", conversationId: "40", project: "proj-a", title: "巡检", scheduleName: "每日巡检" }],
        queued: [],
      }],
    },
  };
  const derived = deriveActiveSessionsModal(snapshot);
  const worker = derived.sections[0].nodes.find((n) => n.path === "worker");
  assert.ok(worker, "idle 会话的节点被 run 点亮");
  assert.equal(worker.skeleton, false);
  assert.deepEqual(worker.rows.map((r) => r.kind), ["run"]);
});

test("AC-4：反查不到会话的 run 兜底挂项目根层（助理节点），不静默丢弃", () => {
  const snapshot = {
    conversations: [], // 快照瘦身：压缩所属会话已不在列表里
    modelRuns: {
      groups: [{
        key: "local/qwen",
        runs: [{ type: "compaction", status: "compacting", conversationId: "99", project: "proj-a", title: "助理" }],
        queued: [],
      }],
    },
  };
  const derived = deriveActiveSessionsModal(snapshot);
  assert.equal(derived.empty, false);
  const asst = derived.sections[0].nodes.find((n) => n.kind === "assistant");
  assert.ok(asst, "兜底挂到该项目根层（助理节点）");
  const row = asst.rows.find((r) => r.kind === "run");
  assert.equal(row.orphan, true);
  assert.equal(row.id, "99", "run 行 id 沿用 conversationId（字符串）");
});

test("AC-4：run 无 project 也要在结构里可见（project 为空的分区）", () => {
  const snapshot = {
    conversations: [],
    modelRuns: {
      groups: [{
        key: "local/qwen",
        runs: [{ type: "compaction", status: "compacting", conversationId: "98", project: null, title: "无主压缩" }],
        queued: [],
      }],
    },
  };
  const derived = deriveActiveSessionsModal(snapshot);
  assert.equal(derived.empty, false);
  assert.ok(derived.sections.some((s) => s.nodes.some((n) =>
    n.rows.some((r) => String(r.id) === "98"))), "无 project 的 run 在结构里可见");
});

test("AC-5：排队行带位置与已等待时长（now − enqueuedAt）；无关联条目退化为不带位置/时长", () => {
  const snapshot = {
    conversations: [
      agentConv({ id: 50, status: "queued", agentPath: "worker", title: "排队的会话" }),
      agentConv({ id: 51, status: "queued", agentPath: "worker" }),
    ],
    agentsByProject: { "proj-a": [{ path: "worker", name: "worker", parentPath: null }] },
    modelRuns: {
      groups: [{
        key: "local/qwen",
        runs: [],
        queued: [{ conversationId: "50", project: "proj-a", title: "排队的会话", position: 2, enqueuedAt: 1_000 }],
      }],
    },
  };
  const rows = deriveActiveSessionsModal(snapshot, 61_000).sections[0].nodes
    .find((n) => n.path === "worker").rows;
  const q50 = rows.find((r) => r.id === 50);
  assert.equal(q50.status, "queued");
  assert.equal(q50.position, 2);
  assert.equal(q50.waitedLabel, "1m 00s", "61s − 1s = 60s");
  const q51 = rows.find((r) => r.id === 51);
  assert.equal(q51.status, "queued");
  assert.equal(q51.position, null, "无关联条目 → 不带位置");
  assert.equal(q51.waitedLabel, null, "无关联条目 → 不带已等待时长");
});

test("AC-5：排队账本里查不到会话的条目兜底可见（不静默丢弃）", () => {
  const snapshot = {
    conversations: [],
    modelRuns: {
      groups: [{
        key: "local/qwen", runs: [],
        queued: [{ conversationId: "77", project: "proj-a", title: "消失的排队者", position: 1, enqueuedAt: 56_000 }],
      }],
    },
  };
  const derived = deriveActiveSessionsModal(snapshot, 61_000);
  assert.equal(derived.empty, false);
  const asst = derived.sections[0].nodes.find((n) => n.kind === "assistant");
  const row = asst.rows.find((r) => r.kind === "queued");
  assert.equal(row.status, "queued");
  assert.equal(row.position, 1);
  assert.equal(row.waitedLabel, "5s");
});

test("AC-6：只有压缩 / 定时任务 / 排队也算非空；一整窗没有任何行才空态", () => {
  const onlyCompaction = deriveActiveSessionsModal({
    conversations: [],
    modelRuns: { groups: [{ key: "a/b", runs: [
      { type: "compaction", status: "compacting", conversationId: "1", project: "p" },
    ], queued: [] }] },
  });
  assert.equal(onlyCompaction.empty, false, "只有压缩 → 非空");
  const onlyQueued = deriveActiveSessionsModal({
    conversations: [agentConv({ id: 5, status: "queued" })],
  });
  assert.equal(onlyQueued.empty, false, "只有排队 → 非空");
  const onlyIdle = deriveActiveSessionsModal({
    conversations: [
      agentConv({ status: "idle" }),
      assistantConv({ status: "idle" }),
      agentConv({ status: "done" }),
    ],
  });
  assert.equal(onlyIdle.empty, true);
  assert.deepEqual(onlyIdle.sections, []);
  assert.equal(deriveActiveSessionsModal({}).empty, true);
  assert.equal(deriveActiveSessionsModal(undefined).empty, true);
  assert.equal(deriveActiveSessionsModal({ conversations: null }).empty, true);
});

test("既有结构行为：只含有活跃行的节点与祖先链，骨架祖先 skeleton=true、depth 正确", () => {
  const snapshot = {
    conversations: [agentConv({ agentPath: "team/worker/deep", id: 7 })],
    agentsByProject: {
      "proj-a": [
        { path: "team", name: "team", parentPath: null },
        { path: "team/worker", name: "worker", parentPath: "team" },
        { path: "team/worker/deep", name: "deep", parentPath: "team/worker" },
        { path: "team/worker/idle-branch", name: "idle-branch", parentPath: "team/worker" }, // 无行 → 不出现
        { path: "unrelated", name: "unrelated", parentPath: null }, // 无行 → 不出现
      ],
    },
  };
  const nodes = deriveActiveSessionsModal(snapshot).sections[0].nodes;
  assert.deepEqual(nodes.map((n) => n.path), ["team", "team/worker", "team/worker/deep"]);
  assert.deepEqual(nodes.map((n) => n.depth), [1, 2, 3]);
  assert.deepEqual(nodes.map((n) => n.skeleton), [true, true, false]);
});

test("既有结构行为：同一 Agent 多会话全部挂同一节点、按 id 排序；节点状态取最高优先级", () => {
  const snapshot = {
    conversations: [
      agentConv({ id: 30, status: "waiting-tool" }),
      agentConv({ id: 10 }),
      agentConv({ id: 20, title: "跑批任务" }),
      agentConv({ id: 40, agentPath: "team/worker/idle-branch", status: "idle" }),
    ],
    agentsByProject: {
      "proj-a": [
        { path: "team", name: "team", parentPath: null, icon: "🧩" },
        { path: "team/worker", name: "worker", parentPath: "team" },
      ],
    },
  };
  const worker = deriveActiveSessionsModal(snapshot).sections[0].nodes
    .find((n) => n.path === "team/worker");
  assert.deepEqual(worker.rows.map((r) => r.id), [10, 20, 30], "全部可见、按 id 排序");
  assert.equal(worker.status, "running");
  assert.equal(worker.rows[1].title, "跑批任务");
  assert.equal(worker.rows[0].title, conversationDisplayTitle(agentConv({ id: 10 })));
  assert.equal(deriveActiveSessionsModal(snapshot).sections[0].nodes
    .find((n) => n.path === "team").icon, "🧩");
  // 节点状态优先级：running > compacting > waiting-tool > pending > queued。
  assert.equal(activeNodeStatus([{ status: "pending" }, { status: "waiting-tool" }]), "waiting-tool");
  assert.equal(activeNodeStatus([{ status: "queued" }, { status: "pending" }]), "pending");
  assert.equal(activeNodeStatus([{ status: "queued" }, { status: "running" }]), "running");
  assert.equal(activeNodeStatus([{ status: "compacting" }, { status: "waiting-tool" }]), "compacting");
  assert.equal(activeNodeStatus([]), null);
});

test("formatWaitedMs：秒 / 分秒 / 时分三档，负数钳到 0", () => {
  assert.equal(formatWaitedMs(37_000), "37s");
  assert.equal(formatWaitedMs(60_000), "1m 00s");
  assert.equal(formatWaitedMs(65_400), "1m 05s");
  assert.equal(formatWaitedMs(3_720_000), "1h 02m");
  assert.equal(formatWaitedMs(-5), "0s");
});

test("边界：注册表里没有的活跃路径按根层节点展示，会话不丢", () => {
  const snapshot = {
    conversations: [agentConv({ agentPath: "ghost/path", actorName: "" })],
    agentsByProject: { "proj-a": [] },
  };
  const nodes = deriveActiveSessionsModal(snapshot).sections[0].nodes;
  assert.equal(nodes.length, 1);
  assert.equal(nodes[0].path, "ghost/path");
  assert.equal(nodes[0].name, "path");
  assert.equal(nodes[0].depth, 1);
  assert.equal(nodes[0].skeleton, false);
  assert.equal(nodes[0].icon, DEFAULT_ICONS.agent);
});

test("AC-8：模型运行弹窗与顶栏按钮已从页面与脚本中移除（静态可查）", async () => {
  const html = await readFile(INDEX_HTML, "utf8");
  for (const token of ["model-runs-modal", "open-model-runs", "close-model-runs", "model-runs-body"]) {
    assert.ok(!html.includes(token), `index.html 不应再有 ${token}`);
  }
  for (const token of ["model-runs-modal", "open-model-runs", "renderModelRunsModal",
    "openModelRunsModal", "closeModelRunsModal", "modelRunsTicker", "deriveModelRuns",
    "MODEL_RUN_TYPE_LABEL"]) {
    assert.ok(!source.includes(token), `web/app.js 不应再有 ${token}`);
  }
  // 合并后的唯一入口与 1s ticker 仍在。
  assert.ok(html.includes("active-sessions-modal"));
  assert.ok(source.includes("activeSessionsTicker"));
});