// 配置同步失败回滚的回归保护（票 #33；票 #156 起为数据库形态）。
//
// 全局 Agent 库已废除（spec #153）：全局改名跨项目同步的回滚用例随概念删除。
// 主线：配置同步中途失败 → 已刷新的会话配置全部恢复；回滚本身失败时暴露可观测错误。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-sync-rollback-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
process.env.PI_BOX_USER_SKILLS_DIR = join(root, "skills-user");
process.env.PI_BOX_BUILTIN_SKILLS_DIR = join(root, "skills-builtin");
process.env.PI_BOX_MCP_CONFIG = join(root, "mcp.json");
await mkdir(join(root, "workspace"), { recursive: true });
await mkdir(join(root, "meta"), { recursive: true });

if (!process.env.PI_BOXD_DATA_DIR.startsWith(tmpdir())
    || process.env.PI_BOXD_DATA_DIR.includes("/home/agent/.pi-boxd")) {
  console.error("DATA_DIR 未隔离，拒绝执行");
  process.exit(1);
}

const { initProvider } = await import("../src/model.mjs");
const { createHarness } = await import("../src/harness.mjs");
const { syncAfterConfigChange } = await import("../src/harness.mjs");
const { AgentDoc } = await import("@earendil-works/pi-durable");
const { ConversationMeta } = await import("../src/conversation-meta.mjs");
const { Subagents } = await import("../src/subagent-extension.mjs");

// 存储层绑定真实 harness（syncProjectAssistant 里的 loadAssistant 走数据库）。
await initProvider();
const { harness, context, mcpBridge } = await createHarness();

test.after(async () => {
  await harness.close(context).catch(() => {});
  await mcpBridge.close().catch(() => {});
  await rm(root, { recursive: true, force: true });
});

/**
 * durable 替身：
 *  - configure 会真实改写 states / metas（doc 返回的就是这些对象本身）；
 *  - failOnConfigureFor：这些会话在 configure 时抛错（模拟刷新失败）；
 *  - observed：失败发生时各会话配置的快照，用来证明「确实先刷新过」。
 */
function fakeHarness({ states = {}, metas = {}, subDocs = {}, failOnConfigureFor = [], cwd = null }) {
  const failing = new Set(failOnConfigureFor.map(String));
  let observed = null;
  const tx = () => ({
    scanConversations: () => ({ items: Object.keys(states).map((id) => ({ id: Number(id), owner: null })) }),
    doc: async (def, id) => {
      const key = String(id);
      if (def === AgentDoc) {
        if (failing.has(key)) {
          // 只记录第一次失败：之后的失败发生在回滚阶段，那时的状态已被恢复，不再是「部分刷新」的证据。
          if (observed === null) observed = structuredClone(states);
          throw new Error(`模拟配置同步失败 ${key}`);
        }
        return states[key];
      }
      if (def === ConversationMeta) return metas[key] ?? {};
      if (def === Subagents || def?.kind === "pibox.subagents") return subDocs[key] ?? { agents: {}, reporters: {} };
      return {};
    },
  });
  return {
    async commit(fn) { return fn(tx()); },
    async snapshot(def, id) {
      const key = String(id);
      if (def === AgentDoc) return states[key] ?? null;
      if (def === ConversationMeta) return metas[key] ?? null;
      if (def === Subagents || def?.kind === "pibox.subagents") return subDocs[key] ?? null;
      return null;
    },
    getObserved() { return observed; },
    states,
    metas,
  };
}

test("配置同步中途失败：先刷新过的会话配置全部恢复，回滚本身失败时暴露可观测错误", async () => {
  const cwd = join(process.env.PI_BOX_PROJECTS_DIR, "sync-demo");
  await mkdir(cwd, { recursive: true });
  const oldModel = { provider: "openai", modelId: "old-model" };
  const states = {
    101: { cwd, instructions: "旧助理提示词", model: oldModel, tools: ["read"] },
    102: { cwd, instructions: "旧助理提示词", model: oldModel, tools: ["read"] },
  };
  const harnessDouble = fakeHarness({ states, failOnConfigureFor: [102], cwd });
  await assert.rejects(
    () => syncAfterConfigChange(harnessDouble, { scope: "project", projectName: "sync-demo", agentName: null }),
    /模拟配置同步失败 102/,
  );
  // 失败前 101 已经被刷新过 —— 否则本用例没覆盖「部分刷新」路径。
  const partial = harnessDouble.getObserved();
  assert.ok(partial, "应在 102 刷新失败前观察到 101 已被刷新");
  assert.notEqual(partial[101].instructions, "旧助理提示词");
  // 全部恢复。
  assert.equal(states[101].instructions, "旧助理提示词");
  assert.equal(states[102].instructions, "旧助理提示词");
  assert.deepEqual(states[101].tools, ["read"]);
  assert.deepEqual(states[102].tools, ["read"]);
  assert.deepEqual(states[101].model, oldModel);
  assert.deepEqual(states[102].model, oldModel);

  // 回滚本身也失败（同样的会话持续报错）→ 抛出可观测错误（含原始错误与回滚错误）。
  const broken = fakeHarness({ states: { ...states }, failOnConfigureFor: [102], cwd });
  await assert.rejects(
    () => syncAfterConfigChange(broken, { scope: "project", projectName: "sync-demo", agentName: null }),
    (error) => {
      assert.match(error.message, /rollback of conversation config did not complete/);
      assert.match(error.message, /模拟配置同步失败/);
      return true;
    },
  );
});