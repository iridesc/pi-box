// 客户端 SSE 合并基线（票 #57 AC-2）：web/app.js 的 mergeSnapshotPayload
// 负责把「dynamic 增量 + 变化静态块」合并回本地完整快照，未变化的静态块保留本地副本。
// 不打桩：直接从 web/app.js 源文件里按函数签名切出真实实现（逐字），同
// conversation-detail-merge.test.mjs 的做法。
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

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

const source = await readFile(APP_JS, "utf8");
// eslint-disable-next-line no-new-func
const mergeSnapshotPayload = new Function(
  `${sliceFunction(source, "mergeSnapshotPayload")}\n return mergeSnapshotPayload;`,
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

test("非法/异常 payload 不炸：透传或跳过坏块", () => {
  const prev = { agentsByProject: {} };
  assert.equal(mergeSnapshotPayload(prev, null, {}).state, null);
  assert.equal(mergeSnapshotPayload(prev, "string", {}).state, "string");
  const broken = mergeSnapshotPayload(prev, { dynamic: {}, static: { agents: null, icons: { data: {} } } }, {});
  assert.deepEqual(broken.state.agentsByProject, {}, "坏静态块条目被跳过，不覆盖本地副本");
  assert.deepEqual(broken.held, {}, "无版本号的条目不记账");
});