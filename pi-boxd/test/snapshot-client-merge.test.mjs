// 客户端 SSE 合并基线（票 #57 AC-2）：web/app.js 的 mergeSnapshotPayload
// 负责把「dynamic 增量 + 变化静态块」合并回本地完整快照，未变化的静态块保留本地副本。
// 不打桩：直接从 web/app.js 源文件里按函数签名切出真实实现（逐字），同
// conversation-detail-merge.test.mjs 的做法。
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { loadFrontendSource } from "./frontend-source.mjs";

const _srcDir = dirname(fileURLToPath(import.meta.url));
const APP_JS = join(dirname(_srcDir), "web", "app.js");

/** 从 app.js 源文件里按 `function <name>(` 切出一个顶层函数的完整源码（花括号配平）。 */
function sliceFunction(source, name) {
  const anchor = source.indexOf(`function ${name}(`);
  assert.ok(anchor >= 0, `web/app.js 里找不到函数 ${name}`);
  const start = source.lastIndexOf("async ", anchor) === anchor - 6 ? anchor - 6 : anchor;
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
      if (depth === 0) return source.slice(start, j + 1);
    }
  }
  throw new Error(`函数 ${name} 的源码没切完（花括号不配平）`);
}

const source = await loadFrontendSource();
// 票 #226：差量帧判定改为严格比对 SSE_DELTA_VERSION 常量，一并从源文件切出定义，
// 保证测试注入的是真实常量值（app.js 改版本号时这里自动跟随，payload 里的
// 硬编码 delta 值若不再匹配会直接暴露）。
const deltaVersionDecl = source.match(/^(?:export )?(const SSE_DELTA_VERSION = \d+;)$/m);
assert.ok(deltaVersionDecl, "web/app.js 里找不到 SSE_DELTA_VERSION 常量定义");
// eslint-disable-next-line no-new-func
// 票 #164：差量帧合并依赖 mergeConversationDelta，一并切出真实实现。
const mergeSnapshotPayload = new Function(
  `${deltaVersionDecl[1]}\n${sliceFunction(source, "mergeConversationDelta")}\n${sliceFunction(source, "mergeSnapshotPayload")}\n return mergeSnapshotPayload;`,
)();

test("旧版全量快照原样透传（向后兼容）", () => {
  const full = { conversations: [{ id: "1" }], agentsByProject: { demo: [] } };
  const merged = mergeSnapshotPayload(null, full, {});
  assert.equal(merged.state, full);
  assert.deepEqual(merged.held, {});
});

test("dynamic 增量合并进本地快照；未变化的静态块保留本地副本（AC-2/AC-5）", () => {
  const prev = {
    conversations: [{ id: "1", status: "idle" }],
    agentsByProject: { demo: [{ path: "web" }] },
    schedulesByProject: { demo: [] },
    staticVersions: { agents: "v1" },
  };
  const payload = { dynamic: { conversations: [{ id: "1", status: "running" }] } };
  const merged = mergeSnapshotPayload(prev, payload, { agents: "v1" });
  assert.deepEqual(merged.state.conversations, [{ id: "1", status: "running" }], "dynamic 覆盖本地");
  assert.deepEqual(merged.state.agentsByProject, { demo: [{ path: "web" }] }, "静态块保留本地副本");
  assert.deepEqual(merged.state.schedulesByProject, { demo: [] });
  assert.deepEqual(merged.state.staticVersions, { agents: "v1" });
  assert.deepEqual(merged.held, { agents: "v1" });
});

test("静态块推送：按块映射覆盖对应字段并更新持有版本（AC-2）", () => {
  const prev = { agentsByProject: { demo: [] }, toolCatalog: [] };
  const payload = {
    static: {
      agents: { version: "v2", data: { agentsByProject: { demo: ["new"] }, metaAgents: [], globalAgents: [] } },
      tools: { version: "t1", data: { availableTools: [], toolCatalog: ["x"], mcpCatalog: {} } },
    },
  };
  const merged = mergeSnapshotPayload(prev, payload, {});
  assert.deepEqual(merged.state.agentsByProject, { demo: ["new"] });
  assert.deepEqual(merged.state.toolCatalog, ["x"]);
  assert.deepEqual(merged.held, { agents: "v2", tools: "t1" });
  assert.deepEqual(merged.state.staticVersions, { agents: "v2", tools: "t1" });
});

test("dynamic + static 同时推送：两部分都生效", () => {
  const prev = { agentsByProject: {}, assistantByProject: {} };
  const payload = {
    dynamic: { agentsStatus: { demo: {} } },
    static: { assistants: { version: "a1", data: { assistantByProject: { demo: { model: "m" } } } } },
  };
  const merged = mergeSnapshotPayload(prev, payload, {});
  assert.deepEqual(merged.state.agentsStatus, { demo: {} });
  assert.deepEqual(merged.state.assistantByProject, { demo: { model: "m" } });
  assert.deepEqual(merged.held, { assistants: "a1" });
});

// ---- 票 #164：差量帧（delta）合并 —— 三类变更各自断言合并后与全量状态等价 ----

test("差量帧：字段变化（changed）合并后与全量状态等价", () => {
  const prev = {
    conversations: [
      { id: "1", title: "a", status: "idle" },
      { id: "2", title: "b", status: "idle" },
    ],
    agentsByProject: { demo: [] },
  };
  // 只有会话 2 的 status 变了 → 服务端只推 changed 里那一条。
  const payload = { delta: 2, conv: { added: [], changed: [{ id: "2", title: "b", status: "running" }], removed: [] } };
  const merged = mergeSnapshotPayload(prev, payload, {});
  assert.deepEqual(merged.state.conversations, [
    { id: "1", title: "a", status: "idle" },
    { id: "2", title: "b", status: "running" },
  ], "合并后应与全量快照一致（changed 按 id 原位替换，顺序稳定）");
  assert.deepEqual(merged.state.agentsByProject, { demo: [] }, "未推送字段保留本地副本");
});

test("差量帧：新增会话（added）追加合并", () => {
  const prev = { conversations: [{ id: "1", title: "a" }] };
  const payload = { delta: 2, conv: { added: [{ id: "3", title: "c" }], changed: [], removed: [] } };
  const merged = mergeSnapshotPayload(prev, payload, {});
  assert.deepEqual(merged.state.conversations, [
    { id: "1", title: "a" },
    { id: "3", title: "c" },
  ], "added 追加到尾部");
});

test("差量帧：删除会话（removed）按 id 移除", () => {
  const prev = { conversations: [{ id: "1" }, { id: "2" }, { id: "3" }] };
  const payload = { delta: 2, conv: { added: [], changed: [], removed: ["2"] } };
  const merged = mergeSnapshotPayload(prev, payload, {});
  assert.deepEqual(merged.state.conversations, [{ id: "1" }, { id: "3" }]);
});

test("差量帧：三类变更同时发生；合并结果 = 对全量快照做同样三类变更", () => {
  const prev = {
    conversations: [
      { id: "1", status: "idle" },
      { id: "2", status: "idle" },
      { id: "4", status: "idle" },
    ],
  };
  const payload = {
    delta: 2,
    conv: {
      added: [{ id: "5", status: "idle" }],
      changed: [{ id: "4", status: "running" }],
      removed: ["1"],
    },
  };
  const merged = mergeSnapshotPayload(prev, payload, {});
  // 等价基准：手工对 prev 做同样的三类变更。
  assert.deepEqual(merged.state.conversations, [
    { id: "2", status: "idle" },
    { id: "4", status: "running" },
    { id: "5", status: "idle" },
  ]);
});

test("差量帧：fields 整键覆盖、removedFields 删除本地键", () => {
  const prev = { conversations: [], taskGraph: { old: true }, model: "m1", hasKey: true };
  const payload = { delta: 2, fields: { taskGraph: { now: 1 } }, removedFields: ["hasKey"] };
  const merged = mergeSnapshotPayload(prev, payload, {});
  assert.deepEqual(merged.state.taskGraph, { now: 1 });
  assert.equal("hasKey" in merged.state, false, "removedFields 里的键应被删除");
  assert.equal(merged.state.model, "m1", "未推送键保留");
});

test("差量帧 + 静态块同帧：两部分都生效", () => {
  const prev = { conversations: [{ id: "1" }] };
  const payload = {
    delta: 2,
    conv: { added: [{ id: "2" }], changed: [], removed: [] },
    static: { agents: { version: "v9", data: { agentsByProject: { demo: ["x"] } } } },
  };
  const merged = mergeSnapshotPayload(prev, payload, {});
  assert.deepEqual(merged.state.conversations, [{ id: "1" }, { id: "2" }]);
  assert.deepEqual(merged.state.agentsByProject, { demo: ["x"] });
  assert.deepEqual(merged.held, { agents: "v9" });
});

test("非法差量帧不炸：坏条目跳过，本地状态不被污染", () => {
  const prev = { conversations: [{ id: "1" }] };
  const broken = mergeSnapshotPayload(prev, {
    delta: 2,
    conv: { added: [null, { noId: true }, { id: "2" }], changed: [null], removed: [null, "9"] },
    removedFields: null,
    fields: null,
  }, {});
  assert.deepEqual(broken.state.conversations, [{ id: "1" }, { id: "2" }], "坏条目被跳过");
  const empty = mergeSnapshotPayload(prev, { delta: 2 }, {});
  assert.deepEqual(empty.state.conversations, [{ id: "1" }]);
});

test("票 #226：数字 delta ≠ SSE_DELTA_VERSION 的裸快照不被误判为差量帧（严格比对）", () => {
  const prev = { conversations: [{ id: "1", status: "idle" }], model: "m1" };
  // 未来若裸快照偶然带一个数字 delta 字段（如 delta: 7 / delta: 1），
  // 应走非差量帧分支（无 dynamic/static 键 → 原样透传），而不是被当成差量帧合并。
  for (const fake of [1, 3, 7]) {
    const payload = { delta: fake, foo: "bar" };
    const merged = mergeSnapshotPayload(prev, payload, {});
    assert.equal(merged.state, payload, `delta=${fake} 不应被当作差量帧`);
    assert.deepEqual(merged.held, {}, "held 不变");
  }
});

test("非法/异常 payload 不炸：透传或跳过坏块", () => {
  const prev = { agentsByProject: {} };
  assert.equal(mergeSnapshotPayload(prev, null, {}).state, null);
  assert.equal(mergeSnapshotPayload(prev, "string", {}).state, "string");
  const broken = mergeSnapshotPayload(prev, { dynamic: {}, static: { agents: null, icons: { data: {} } } }, {});
  assert.deepEqual(broken.state.agentsByProject, {}, "坏静态块条目被跳过，不覆盖本地副本");
  assert.deepEqual(broken.held, {}, "无版本号的条目不记账");
});