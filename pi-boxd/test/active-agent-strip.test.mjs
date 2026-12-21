// 票 #95（父 spec #93）：顶栏活跃 Agent 条的派生纯函数单测（AC-2/AC-3/AC-4/AC-8）。
//
// 沿用既有 seam（同 conversation-detail-merge.test.mjs）：从 web/app.js 源文件按
// 函数名切出真实实现（逐字），用 new Function 搭最小求值环境，只依赖 DEFAULT_ICONS
// 常量与 isActiveConversationStatus 判据，不引入 DOM。
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { loadFrontendSource } from "./frontend-source.mjs";

const _srcDir = dirname(fileURLToPath(import.meta.url));
const APP_JS = join(dirname(_srcDir), "web", "app.js");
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
  ${sliceFunction("isActiveConversationStatus")}
  ${sliceFunction("deriveActiveAgentStrip")}
  return { DEFAULT_ICONS, isActiveConversationStatus, deriveActiveAgentStrip };
`;
// eslint-disable-next-line no-new-func
const { DEFAULT_ICONS, isActiveConversationStatus, deriveActiveAgentStrip } = new Function(runtimeSource)();

/** 造一条 agent 会话（字段名与快照契约一致）。 */
function agentConv(over = {}) {
  return {
    actorType: "agent",
    status: "running",
    project: "proj-a",
    agentPath: "team/worker",
    actorName: "worker",
    ...over,
  };
}

test("活跃判据与后端 ACTIVE_CONVERSATION_STATUSES 一致（AC-2）", () => {
  assert.equal(isActiveConversationStatus("running"), true);
  assert.equal(isActiveConversationStatus("waiting-tool"), true);
  assert.equal(isActiveConversationStatus("queued"), true);
  assert.equal(isActiveConversationStatus("pending"), false); // 票 #338：pending 档已删
  assert.equal(isActiveConversationStatus("idle"), false);
  assert.equal(isActiveConversationStatus("done"), false);
  assert.equal(isActiveConversationStatus(undefined), false);
});

test("deriveActiveAgentStrip 只收活跃 agent 会话：助理 / 非活跃状态不进（AC-2）", () => {
  const snapshot = {
    conversations: [
      agentConv(), // 收
      agentConv({ status: "waiting-tool", project: "proj-a", agentPath: "team/bot" }),
      agentConv({ status: "queued", project: "proj-b", agentPath: "solo" }),
      agentConv({ actorType: "assistant", actorName: "助理", project: "proj-a" }), // 助理不进
      agentConv({ status: "idle", project: "proj-b", agentPath: "sleeper" }), // idle 不算
      agentConv({ status: "done", project: "proj-c", agentPath: "finished" }),
    ],
  };
  const derived = deriveActiveAgentStrip(snapshot);
  assert.equal(derived.totalAgents, 3);
  assert.equal(derived.totalActiveConversations, 3);
  assert.deepEqual(
    derived.items.map((i) => `${i.project}/${i.agentPath}`),
    ["proj-a/team/bot", "proj-a/team/worker", "proj-b/solo"],
  );
});

test("按 (project, agentPath) 聚合：同一 Agent 多个活跃会话只出一个头像，角标=会话数（AC-3）", () => {
  const snapshot = {
    conversations: [
      agentConv({ id: 1 }),
      agentConv({ id: 2 }),
      agentConv({ id: 3, project: "proj-b", agentPath: "solo" }),
    ],
  };
  const derived = deriveActiveAgentStrip(snapshot);
  assert.equal(derived.items.length, 2);
  const worker = derived.items.find((i) => i.agentPath === "team/worker");
  assert.equal(worker.count, 2, "两个活跃会话应聚合成一个头像、角标为 2");
  assert.equal(worker.name, "worker");
  assert.equal(derived.totalActiveConversations, 3);
});

test("agentPath 缺失时回退 actorName；两者都没有的会话不进（AC-3）", () => {
  const snapshot = {
    conversations: [
      { actorType: "agent", status: "running", project: "p", actorName: "legacy-name" },
      { actorType: "agent", status: "running", project: "p", actorName: "", agentPath: "" },
      null,
    ],
  };
  const derived = deriveActiveAgentStrip(snapshot);
  assert.equal(derived.items.length, 1);
  assert.equal(derived.items[0].agentPath, "legacy-name");
  assert.equal(derived.items[0].count, 1);
});

test("icon 与左栏同源：agentsByProject 里有自定义 icon 用自定义，缺省用 DEFAULT_ICONS.agent（AC-4）", () => {
  const snapshot = {
    conversations: [
      agentConv({ project: "proj-a", agentPath: "team/custom" }),
      agentConv({ project: "proj-a", agentPath: "team/plain" }),
      agentConv({ project: "proj-z", agentPath: "unknown" }), // 注册表里找不到
    ],
    agentsByProject: {
      "proj-a": [
        { path: "team/custom", icon: "🔬", name: "custom" },
        { path: "team/plain", name: "plain" },
      ],
    },
  };
  const derived = deriveActiveAgentStrip(snapshot);
  const byPath = new Map(derived.items.map((i) => [i.agentPath, i]));
  assert.equal(byPath.get("team/custom").icon, "🔬");
  assert.equal(byPath.get("team/plain").icon, DEFAULT_ICONS.agent);
  assert.equal(byPath.get("unknown").icon, DEFAULT_ICONS.agent);
});

test("移动端折叠：maxVisible 限制可见头像，其余计入 overflowCount 与总数（AC-6）", () => {
  const snapshot = {
    conversations: [
      agentConv({ project: "p1", agentPath: "a1" }),
      agentConv({ project: "p2", agentPath: "a2" }),
      agentConv({ project: "p3", agentPath: "a3" }),
      agentConv({ project: "p4", agentPath: "a4" }),
      agentConv({ project: "p4", agentPath: "a4" }), // 聚合后仍是 4 个头像
    ],
  };
  const derived = deriveActiveAgentStrip(snapshot, { maxVisible: 3 });
  assert.equal(derived.items.length, 3);
  assert.equal(derived.overflowCount, 1);
  assert.equal(derived.totalAgents, 4);
  assert.equal(derived.totalActiveConversations, 5);
  // 不传 maxVisible 时不折叠。
  const full = deriveActiveAgentStrip(snapshot);
  assert.equal(full.items.length, 4);
  assert.equal(full.overflowCount, 0);
});

test("空/畸形快照安全：无会话时 items 为空（AC-1 的派生源）", () => {
  assert.deepEqual(deriveActiveAgentStrip({}).items, []);
  assert.deepEqual(deriveActiveAgentStrip(undefined).items, []);
  assert.deepEqual(deriveActiveAgentStrip({ conversations: null }).items, []);
});