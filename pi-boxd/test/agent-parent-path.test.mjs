// 直接上级 Agent 路径只有一处推导实现（票 #34）。
//
// 后端：agent-parent.mjs 是唯一实现（directParentAgentPath），
//       会话快照下发的 parentAgentPath 就来自它。
// 前端：来源文案直接读快照里的 parentAgentPath，不再自己从父会话推导 ——
//       否则前后端两套逻辑会漂移（快照说 lead、前端说 助理）。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-parent-path-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
await mkdir(join(root, "workspace", "demo"), { recursive: true });
await mkdir(join(root, "meta"), { recursive: true });

const { boxSnapshot } = await import("../src/box-snapshot.mjs");

// 票 #528：配置文档存储绑定（本文件不起完整 harness，用独立内存 Session）。
const { bindTestConfigDocs } = await import("./helpers/config-store.mjs");
bindTestConfigDocs();

const { directParentAgentPath } = await import("../src/agent-parent.mjs");
const { projectCwd } = await import("../src/paths.mjs");
const { AgentDoc } = await import("@earendil-works/pi-durable");
const { ConversationMeta } = await import("../src/conversation-meta.mjs");

test.after(async () => { await rm(root, { recursive: true, force: true }); });

/** 最小 harness：给定的会话元数据 → 快照。 */
function fakeHarness(metas) {
  const cwd = projectCwd("demo");
  return {
    async commit(fn) {
      return fn({
        scanConversations: () => ({ items: Object.keys(metas).map((id) => ({ id: Number(id), owner: null })) }),
      });
    },
    async watchTaskGraph() { return { value: null, stop: async () => {} }; },
    async snapshot(def, id) {
      if (def === AgentDoc) return { cwd, instructions: "" };
      if (def === ConversationMeta) return metas[id] ?? null;
      return null;
    },
  };
}

test("直接上级路径推导：元数据已记录的上级优先，否则由自身 Agent 路径推导", () => {
  assert.equal(directParentAgentPath({ actorType: "agent", actorName: "web", agentPath: "lead/web" }), "lead");
  assert.equal(directParentAgentPath({ actorType: "agent", actorName: "web", agentPath: "a/b/web" }), "a/b");
  assert.equal(directParentAgentPath({ actorType: "agent", actorName: "lead", agentPath: "lead" }), null);
  assert.equal(directParentAgentPath({ actorType: "agent", actorName: "web", agentPath: "lead/web", parentAgentPath: "ops" }), "ops");
});

test("会话快照与来源文案对同一会话给出一致的直接上级路径", async () => {
  const metas = {
    1: { project: "demo", actorType: "assistant", actorName: "助理", agentPath: null, agentDepth: 0, source: "main", title: "项目主会话" },
    // 嵌套会话：元数据里没有上级路径，由自身 Agent 路径推导。
    3: { project: "demo", actorType: "agent", actorName: "web", agentPath: "lead/web", agentDepth: 2, source: "subagent", title: "lead/web", parentConversationId: "2" },
    // 根层 Agent：上级是助理，没有上级 Agent 路径。
    4: { project: "demo", actorType: "agent", actorName: "lead", agentPath: "lead", agentDepth: 1, source: "subagent", title: "lead", parentConversationId: "1" },
  };
  const snap = await boxSnapshot(fakeHarness(metas));
  const byId = new Map(snap.conversations.map((c) => [c.id, c]));

  assert.equal(byId.get("3").parentAgentPath, "lead", "嵌套会话的直接上级路径应与唯一实现一致");
  assert.equal(byId.get("3").parentAgentPath, directParentAgentPath(metas[3]));
  assert.equal(byId.get("4").parentAgentPath, null, "根层 Agent 的上级是助理，不应有上级 Agent 路径");
  assert.equal(byId.get("1").parentAgentPath, null);
});
