// 首屏快照：父会话不在快照中的嵌套会话，也要从自身 Agent 路径推导出直接上级路径。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-box-parent-"));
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

const { projectCwd } = await import("../src/paths.mjs");
const { AgentDoc } = await import("@earendil-works/pi-durable");
const { ConversationMeta } = await import("../src/conversation-meta.mjs");

test.after(async () => { await rm(root, { recursive: true, force: true }); });

test("父会话不在快照时，boxSnapshot 由会话自身 Agent 路径给出直接上级路径", async () => {
  const cwd = projectCwd("demo");
  const metas = {
    1: {
      project: "demo", actorType: "assistant", actorName: "助理", agentPath: null, agentDepth: 0,
      source: "main", title: "项目主会话",
    },
    // 会话 #2（父会话 lead）不在扫描结果里；#3 的元数据缺 parentAgentPath。
    3: {
      project: "demo", actorType: "agent", actorName: "web", agentPath: "lead/web", agentDepth: 2,
      source: "subagent", title: "lead/web", parentConversationId: "2", parentAgentPath: null,
    },
  };
  const harness = {
    async commit(fn) {
      return fn({
        scanConversations: () => ({ items: [{ id: 1, owner: null }, { id: 3, owner: null }] }),
      });
    },
    async watchTaskGraph() { return { value: null, stop: async () => {} }; },
    async snapshot(def, id) {
      if (def === AgentDoc) return { cwd, instructions: "" };
      if (def === ConversationMeta) return metas[id] ?? null;
      return null;
    },
  };
  const snap = await boxSnapshot(harness);
  const child = snap.conversations.find((item) => item.id === "3");
  assert.ok(child);
  assert.equal(child.parentAgentPath, "lead");
  assert.equal(child.actorName, "web");
  assert.equal(child.agentPath, "lead/web");
});
