// 配置同步失败与全局改名跨项目同步失败的回归保护（票 #33）。
//
// 两条主线：
//   1. 配置同步中途失败 → 已刷新的会话配置全部恢复；回滚本身失败时暴露可观测错误；
//   2. 全局 Agent 改名跨多个项目同步中途失败 → 各项目磁盘定义、会话引用与会话配置都保持操作前状态。
import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-sync-rollback-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
await mkdir(join(root, "workspace"), { recursive: true });
await mkdir(join(root, "meta"), { recursive: true });

const { saveAgentFile, saveAssistantFile, loadAssistant } = await import("../src/agents.mjs");
const { syncAfterConfigChange, renameAgentReferences } = await import("../src/harness.mjs");
const { AgentDoc } = await import("@earendil-works/pi-durable");
const { ConversationMeta } = await import("../src/conversation-meta.mjs");
const { Subagents } = await import("../src/subagent-extension.mjs");
const { GLOBAL_AGENTS_DIR } = await import("../src/paths.mjs");

test.after(async () => { await rm(root, { recursive: true, force: true }); });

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
  const harness = fakeHarness({ states, failOnConfigureFor: [102], cwd });
  await assert.rejects(
    () => syncAfterConfigChange(harness, { scope: "project", projectName: "sync-demo", agentName: null }),
    /模拟配置同步失败 102/,
  );
  // 失败前 101 已经被刷新过 —— 否则本用例没覆盖「部分刷新」路径。
  const partial = harness.getObserved();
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
      assert.match(error.message, /配置同步失败且回滚会话配置未完成/);
      assert.match(error.message, /模拟配置同步失败/);
      return true;
    },
  );
});

test("全局 Agent 改名跨项目同步中途失败：各项目磁盘定义、会话引用与会话配置保持操作前状态", async () => {
  const oldName = "cross-global-old";
  const newName = "cross-global-new";
  const projectA = "cross-alpha";
  const projectB = "cross-beta";
  await saveAgentFile(null, oldName, "global", { tools: ["read"], instructions: "全局旧" });
  await saveAssistantFile(projectA, { tools: ["read"], mcps: [], agents: [oldName], instructions: "助理A" });
  await saveAssistantFile(projectB, { tools: ["read"], mcps: [], agents: [oldName], instructions: "助理B" });
  // 项目内另有自己的 Agent 定义：全局改名不应触碰它。
  await saveAgentFile(projectA, "local", "project", { tools: ["read"], instructions: "项目内本地" });

  const cwdA = join(process.env.PI_BOX_PROJECTS_DIR, projectA);
  const cwdB = join(process.env.PI_BOX_PROJECTS_DIR, projectB);
  const oldModel = { provider: "openai", modelId: "old-model" };
  const states = {
    201: { cwd: cwdA, instructions: "旧Agent配置", model: oldModel, tools: ["read"] },
    202: { cwd: cwdB, instructions: "旧Agent配置", model: oldModel, tools: ["read"] },
    301: { cwd: cwdA, instructions: "旧助理A", model: oldModel, tools: ["read"] },
    302: { cwd: cwdB, instructions: "旧助理B", model: oldModel, tools: ["read"] },
  };
  const metas = {
    201: { project: projectA, actorType: "agent", actorName: oldName, agentPath: oldName, title: oldName },
    202: { project: projectB, actorType: "agent", actorName: oldName, agentPath: oldName, title: oldName },
  };
  const harness = fakeHarness({ states, metas, failOnConfigureFor: [302] });
  const { saveAgentWithRollback } = await import("../src/agents.mjs");

  await assert.rejects(
    () => saveAgentWithRollback(null, {
      name: newName,
      scope: "global",
      oldName,
      fields: { model: null, tools: ["read"], instructions: "全局新" },
      migrateReferences: (from, to) => renameAgentReferences(harness, { scope: "global", projectName: null, oldPath: from, newPath: to }),
      sync: ({ agentName }) => syncAfterConfigChange(harness, { scope: "global", projectName: null, agentName }),
    }),
    /模拟配置同步失败 302/,
  );

  // 失败前 beta 的配置已经被刷新过 —— 证明走的是「部分刷新后同步失败」路径。
  const partial = harness.getObserved();
  assert.ok(partial, "应在 beta 配置失败前观察到 alpha 已刷新");
  assert.notEqual(partial[301].instructions, "旧助理A");

  // 全局定义文件保持旧名，新名不残留。
  assert.match(await readFile(join(GLOBAL_AGENTS_DIR, oldName + ".md"), "utf-8"), /全局旧/);
  await assert.rejects(() => readFile(join(GLOBAL_AGENTS_DIR, newName + ".md"), "utf-8"), { code: "ENOENT" });
  // 项目内自己的定义文件不受影响。
  assert.match(await readFile(join(cwdA, ".pi/agents/local.md"), "utf-8"), /项目内本地/);
  // 各项目助理里的授权引用保持旧名。
  assert.deepEqual((await loadAssistant(projectA)).agents, [oldName]);
  assert.deepEqual((await loadAssistant(projectB)).agents, [oldName]);
  // 会话引用保持旧名。
  for (const id of [201, 202]) {
    assert.equal(metas[id].agentPath, oldName);
    assert.equal(metas[id].actorName, oldName);
    assert.equal(metas[id].title, oldName);
  }
  // 已部分刷新的会话配置全部恢复。
  assert.equal(states[201].instructions, "旧Agent配置");
  assert.equal(states[202].instructions, "旧Agent配置");
  assert.equal(states[301].instructions, "旧助理A");
  assert.equal(states[302].instructions, "旧助理B");
  for (const id of [201, 202, 301, 302]) {
    assert.deepEqual(states[id].tools, ["read"]);
    assert.deepEqual(states[id].model, oldModel);
  }
});

test("全局 Agent 改名时目标项目的授权引用写入失败会回滚定义文件与已改项目", async () => {
  const oldName = "auth2-global-old";
  const newName = "auth2-global-new";
  const projectA = "auth2-alpha";
  const projectB = "auth2-beta";
  await saveAgentFile(null, oldName, "global", { tools: ["read"], instructions: "授权旧" });
  await saveAssistantFile(projectA, { tools: ["read"], mcps: [], agents: [oldName], instructions: "A" });
  const betaFile = await saveAssistantFile(projectB, { tools: ["read"], mcps: [], agents: [oldName], instructions: "B" });
  await chmod(betaFile, 0o444);
  try {
    const { saveAgentWithRollback } = await import("../src/agents.mjs");
    await assert.rejects(
      () => saveAgentWithRollback(null, {
        name: newName,
        scope: "global",
        oldName,
        fields: { model: null, tools: ["read"], instructions: "授权新" },
      }),
      (error) => {
        assert.doesNotMatch(error.message, /回滚未完成/);
        return true;
      },
    );
  } finally {
    await chmod(betaFile, 0o644);
  }
  assert.deepEqual((await loadAssistant(projectA)).agents, [oldName]);
  assert.deepEqual((await loadAssistant(projectB)).agents, [oldName]);
  assert.match(await readFile(join(GLOBAL_AGENTS_DIR, oldName + ".md"), "utf-8"), /授权旧/);
  await assert.rejects(() => readFile(join(GLOBAL_AGENTS_DIR, newName + ".md"), "utf-8"), { code: "ENOENT" });
});
