// 票 #96（父 spec #93）：活跃会话弹窗派生纯函数单测（AC-1/AC-2/AC-3/AC-7/AC-8）。
//
// 沿用既有 seam（同 active-agent-strip.test.mjs）：从 web/app.js 源文件按函数名
// 切出真实实现（逐字），用 new Function 搭最小求值环境，不引入 DOM。
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const _srcDir = dirname(fileURLToPath(import.meta.url));
const APP_JS = join(dirname(_srcDir), "web", "app.js");
const source = await readFile(APP_JS, "utf8");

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
  const re = new RegExp(`^const ${name} = [^\\n]*?;`, "m");
  const match = re.exec(source);
  assert.ok(match, `web/app.js 里找不到常量 ${name}`);
  return match[0];
}

// 用真实源码搭最小求值环境（纯函数，不需要 DOM）。
const runtimeSource = `
  ${sliceConst("DEFAULT_ICONS")}
  let state = null; // 票 #180：conversationDisplayTitle 会读快照里的助理名
  ${sliceFunction("assistantDisplayNameFor")}
  ${sliceFunction("isActiveConversationStatus")}
  ${sliceFunction("conversationDisplayTitle")}
  ${sliceFunction("activeNodeStatus")}
  ${sliceFunction("deriveActiveSessionsModal")}
  return { DEFAULT_ICONS, isActiveConversationStatus, conversationDisplayTitle,
    activeNodeStatus, deriveActiveSessionsModal };
`;
// eslint-disable-next-line no-new-func
const { DEFAULT_ICONS, conversationDisplayTitle, activeNodeStatus, deriveActiveSessionsModal } =
  new Function(runtimeSource)();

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

test("AC-1/AC-7：无活跃会话时 empty=true、sections 为空（空态派生源）", () => {
  const derived = deriveActiveSessionsModal({ conversations: [] });
  assert.equal(derived.empty, true);
  assert.deepEqual(derived.sections, []);
  // 只有助理会话 / idle 会话时同样算空。
  const onlyIdle = deriveActiveSessionsModal({
    conversations: [
      agentConv({ actorType: "assistant", actorName: "助理" }),
      agentConv({ status: "idle" }),
      agentConv({ status: "done" }),
    ],
  });
  assert.equal(onlyIdle.empty, true);
  assert.deepEqual(onlyIdle.sections, []);
});

test("AC-1/AC-7：按 project 分区，无活跃会话的项目不出现（AC-8 只读快照字段）", () => {
  const snapshot = {
    conversations: [
      agentConv({ project: "proj-b", agentPath: "solo" }),
      agentConv({ project: "proj-a", agentPath: "worker" }),
      agentConv({ project: "proj-c", agentPath: "sleepy", status: "idle" }), // proj-c 无活跃 → 不出现
    ],
    agentsByProject: {
      "proj-a": [{ path: "worker", name: "worker", parentPath: null }],
      "proj-b": [{ path: "solo", name: "solo", parentPath: null }],
      "proj-c": [{ path: "sleepy", name: "sleepy", parentPath: null }],
    },
  };
  const derived = deriveActiveSessionsModal(snapshot);
  assert.equal(derived.empty, false);
  assert.deepEqual(derived.sections.map((s) => s.project), ["proj-a", "proj-b"], "分区按项目名排序");
});

test("AC-2/AC-7：只含有活跃会话的节点与祖先链，骨架祖先 skeleton=true、depth 正确", () => {
  const snapshot = {
    conversations: [agentConv({ agentPath: "team/worker/deep", id: 7 })],
    agentsByProject: {
      "proj-a": [
        { path: "team", name: "team", parentPath: null },
        { path: "team/worker", name: "worker", parentPath: "team" },
        { path: "team/worker/deep", name: "deep", parentPath: "team/worker" },
        { path: "team/worker/idle-branch", name: "idle-branch", parentPath: "team/worker" }, // 无会话 → 不出现
        { path: "unrelated", name: "unrelated", parentPath: null }, // 无会话 → 不出现
      ],
    },
  };
  const derived = deriveActiveSessionsModal(snapshot);
  const nodes = derived.sections[0].nodes;
  assert.deepEqual(nodes.map((n) => n.path), ["team", "team/worker", "team/worker/deep"]);
  assert.deepEqual(nodes.map((n) => n.depth), [1, 2, 3], "按 parentPath 从根递归缩进");
  assert.deepEqual(nodes.map((n) => n.skeleton), [true, true, false], "仅作骨架的祖先链可区分（AC-2）");
});

test("AC-3/AC-7：同一 Agent 多个并发会话全部挂在同一节点下，不合并、按 id 排序", () => {
  const snapshot = {
    conversations: [
      agentConv({ id: 30, status: "waiting-tool" }),
      agentConv({ id: 10 }),
      agentConv({ id: 20, title: "跑批任务" }),
      agentConv({ id: 40, agentPath: "team/worker/idle-branch", status: "idle" }), // idle 不算活跃
    ],
    agentsByProject: {
      "proj-a": [
        { path: "team", name: "team", parentPath: null, icon: "🧩" },
        { path: "team/worker", name: "worker", parentPath: "team" },
        { path: "team/worker/idle-branch", name: "idle-branch", parentPath: "team/worker" },
      ],
    },
  };
  const derived = deriveActiveSessionsModal(snapshot);
  const worker = derived.sections[0].nodes.find((n) => n.path === "team/worker");
  assert.equal(worker.skeleton, false);
  assert.deepEqual(worker.conversations.map((c) => c.id), [10, 20, 30], "全部可见、按 id 排序");
  assert.deepEqual(worker.conversations.map((c) => c.status), ["running", "running", "waiting-tool"]);
  // 节点状态取优先级最高：running > waiting-tool > pending。
  assert.equal(worker.status, "running");
  // 会话行显示 id 与标题（沿用既有标题派生）。
  assert.equal(worker.conversations[1].title, "跑批任务");
  assert.equal(worker.conversations[0].title, conversationDisplayTitle(agentConv({ id: 10 })));
  // 节点 icon 与左栏同源，缺省回落 DEFAULT_ICONS.agent。
  assert.equal(derived.sections[0].nodes.find((n) => n.path === "team").icon, "🧩");
  assert.equal(worker.icon, DEFAULT_ICONS.agent);
});

test("AC-3：节点状态优先级 running > waiting-tool > pending（activeNodeStatus）", () => {
  assert.equal(activeNodeStatus([{ status: "pending" }, { status: "waiting-tool" }]), "waiting-tool");
  assert.equal(
    activeNodeStatus([{ status: "waiting-tool" }, { status: "running" }, { status: "pending" }]),
    "running",
  );
  assert.equal(activeNodeStatus([]), null);
});

test("AC-3：会话标题沿用 conversationDisplayTitle 派生（title > actorName > 会话 #id）", () => {
  const snapshot = {
    conversations: [
      agentConv({ id: 1, title: "自定义标题" }),
      agentConv({ id: 2, title: "", actorName: "worker" }),
      agentConv({ id: 3, title: "", actorName: "" }),
    ],
  };
  const derived = deriveActiveSessionsModal(snapshot);
  const node = derived.sections[0].nodes[0];
  assert.deepEqual(node.conversations.map((c) => c.title), ["自定义标题", "worker", "会话 #3"]);
});

test("边界：注册表里没有的活跃路径按根层节点展示，会话不丢；空/畸形快照安全", () => {
  const snapshot = {
    conversations: [agentConv({ agentPath: "ghost/path", actorName: "" })],
    agentsByProject: { "proj-a": [] },
  };
  const derived = deriveActiveSessionsModal(snapshot);
  assert.equal(derived.sections.length, 1);
  const nodes = derived.sections[0].nodes;
  assert.equal(nodes.length, 1);
  assert.equal(nodes[0].path, "ghost/path");
  assert.equal(nodes[0].name, "path");
  assert.equal(nodes[0].depth, 1);
  assert.equal(nodes[0].skeleton, false);
  assert.equal(nodes[0].icon, DEFAULT_ICONS.agent);

  assert.equal(deriveActiveSessionsModal({}).empty, true);
  assert.equal(deriveActiveSessionsModal(undefined).empty, true);
  assert.equal(deriveActiveSessionsModal({ conversations: null }).empty, true);
});