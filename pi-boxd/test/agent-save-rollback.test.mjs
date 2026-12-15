// Agent 保存/迁移失败回滚与配置同步回滚回归测试。
import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-save-rollback-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
await mkdir(join(root, "workspace", "demo"), { recursive: true });
await mkdir(join(root, "meta"), { recursive: true });

const { saveAgentFile, saveAgentWithRollback, saveAssistantFile, loadAssistant } = await import("../src/agents.mjs");
const { syncAfterConfigChange, renameAgentReferences } = await import("../src/harness.mjs");
const { AgentDoc } = await import("@earendil-works/pi-durable");
const { ConversationMeta } = await import("../src/conversation-meta.mjs");
const { Subagents } = await import("../src/subagent-extension.mjs");
const { GLOBAL_AGENTS_DIR } = await import("../src/paths.mjs");

test.after(async () => {
  await rm(root, { recursive: true, force: true });
});

/** 最小 durable 替身：
 *  - AgentDoc/ConversationMeta/Subagents 都在内存对象里，configure 会真实改状态；
 *  - 可指定某个会话在 configure 时失败一次，用于制造「已部分刷新后失败」；
 *  - 失败前保存当时的会话状态，供断言确实发生过部分刷新。 */
function fakeHarness({ states = {}, metas = {}, subDocs = {}, failOnConfigureFor = null } = {}) {
  let failPending = failOnConfigureFor === null ? null : String(failOnConfigureFor);
  let observed = null;
  const tx = () => ({
    scanConversations: () => ({ items: Object.keys(states).map((id) => ({ id: Number(id), owner: null })) }),
    doc: async (def, id) => {
      const key = String(id);
      if (def === AgentDoc) {
        if (failPending !== null && key === failPending) {
          failPending = null;
          observed = structuredClone(states);
          throw new Error("模拟配置同步失败");
        }
        return states[key];
      }
      if (def === ConversationMeta) return metas[key] ?? {};
      if (def === Subagents || def?.kind === "pibox.subagents") return subDocs[key] ?? { agents: {}, reporters: {} };
      return {};
    },
  });
  return {
    async commit(fn) {
      return fn(tx());
    },
    async snapshot(def, id, _context) {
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

test("配置同步中途失败时，先刷新过的会话配置也被恢复", async () => {
  const cwd = join(process.env.PI_BOX_PROJECTS_DIR, "demo");
  const oldModel = { provider: "openai", modelId: "old-model" };
  const states = {
    101: { cwd, instructions: "旧助理提示词", model: oldModel, tools: ["read"] },
    102: { cwd, instructions: "旧助理提示词", model: oldModel, tools: ["read"] },
  };
  // 101 先被刷新，随后 102 的 configure 失败。
  const harness = fakeHarness({ states, failOnConfigureFor: 102 });
  await assert.rejects(
    () => syncAfterConfigChange(harness, { scope: "project", projectName: "demo", agentName: null }),
    /模拟配置同步失败/,
  );
  // 失败前 101 必须已经被刷新过，否则本测试没有覆盖「部分刷新」路径。
  const partial = harness.getObserved();
  assert.ok(partial, "应在 102 配置失败前观察到 101 已被刷新");
  assert.notEqual(partial[101].instructions, "旧助理提示词");
  // 回滚后全部恢复。
  assert.equal(states[101].instructions, "旧助理提示词");
  assert.equal(states[102].instructions, "旧助理提示词");
  assert.deepEqual(states[101].tools, ["read"]);
  assert.deepEqual(states[102].tools, ["read"]);
  assert.deepEqual(states[101].model, oldModel);
  assert.deepEqual(states[102].model, oldModel);
});

test("全局 Agent 改名跨项目同步中途失败时，磁盘定义、会话引用与会话配置全部恢复", async () => {
  const oldName = "rollback-global-old";
  const newName = "rollback-global-new";
  await saveAgentFile(null, oldName, "global", { tools: ["read"], instructions: "全局旧" });
  await saveAssistantFile("zz-rollback-alpha", { tools: ["read"], mcps: [], agents: [oldName], instructions: "新助理A" });
  await saveAssistantFile("zz-rollback-beta", { tools: ["read"], mcps: [], agents: [oldName], instructions: "新助理B" });
  const cwdA = join(process.env.PI_BOX_PROJECTS_DIR, "zz-rollback-alpha");
  const cwdB = join(process.env.PI_BOX_PROJECTS_DIR, "zz-rollback-beta");
  const oldModel = { provider: "openai", modelId: "old-model" };
  const states = {
    201: { cwd: cwdA, instructions: "旧Agent配置", model: oldModel, tools: ["read"] },
    202: { cwd: cwdB, instructions: "旧Agent配置", model: oldModel, tools: ["read"] },
    301: { cwd: cwdA, instructions: "旧助理A", model: oldModel, tools: ["read"] },
    302: { cwd: cwdB, instructions: "旧助理B", model: oldModel, tools: ["read"] },
  };
  const metas = {
    201: { project: "zz-rollback-alpha", actorType: "agent", actorName: oldName, agentPath: oldName, title: oldName },
    202: { project: "zz-rollback-beta", actorType: "agent", actorName: oldName, agentPath: oldName, title: oldName },
  };
  const harness = fakeHarness({ states, metas, failOnConfigureFor: 302 });
  await assert.rejects(
    () => saveAgentWithRollback(null, {
      name: newName,
      scope: "global",
      oldName,
      fields: { model: null, tools: ["read"], instructions: "全局新" },
      migrateReferences: (from, to) => renameAgentReferences(harness, {
        scope: "global", projectName: null, oldPath: from, newPath: to,
      }),
      sync: ({ agentName }) => syncAfterConfigChange(harness, {
        scope: "global", projectName: null, agentName,
      }),
    }),
    /模拟配置同步失败/,
  );
  // 失败前 alpha 的配置已经被刷新过，证明走的是「部分刷新后同步失败」路径。
  const partial = harness.getObserved();
  assert.ok(partial, "应在 beta 配置失败前观察到 alpha 已刷新");
  assert.notEqual(partial[301].instructions, "旧助理A");
  // 磁盘定义回到旧名，新名不残留。
  assert.match(await readFile(join(GLOBAL_AGENTS_DIR, oldName + ".md"), "utf-8"), /全局旧/);
  await assert.rejects(() => readFile(join(GLOBAL_AGENTS_DIR, newName + ".md"), "utf-8"), {
    code: "ENOENT",
  });
  // 各项目助理里的授权引用恢复旧名。
  assert.deepEqual((await loadAssistant("zz-rollback-alpha")).agents, [oldName]);
  assert.deepEqual((await loadAssistant("zz-rollback-beta")).agents, [oldName]);
  // 会话元数据引用恢复旧名。
  for (const id of [201, 202]) {
    assert.equal(metas[id].agentPath, oldName);
    assert.equal(metas[id].actorName, oldName);
    assert.equal(metas[id].title, oldName);
  }
  // 已部分刷新的会话配置全部恢复。
  for (const id of [201, 202, 301, 302]) {
    assert.equal(states[id].instructions, id < 300 ? "旧Agent配置" : id === 301 ? "旧助理A" : "旧助理B");
    assert.deepEqual(states[id].tools, ["read"]);
    assert.deepEqual(states[id].model, oldModel);
  }
});

test("全局 Agent 改名时目标项目的授权引用写入失败会回滚定义文件与已改项目", async () => {
  const oldName = "auth-global-old";
  const newName = "auth-global-new";
  await saveAgentFile(null, oldName, "global", { tools: ["read"], instructions: "授权旧" });
  await saveAssistantFile("zz-auth-alpha", { tools: ["read"], mcps: [], agents: [oldName], instructions: "A" });
  const betaFile = await saveAssistantFile("zz-auth-beta", { tools: ["read"], mcps: [], agents: [oldName], instructions: "B" });
  await chmod(betaFile, 0o444);
  try {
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
  // alpha 已写入的新授权引用被回滚，beta 保持旧名。
  assert.deepEqual((await loadAssistant("zz-auth-alpha")).agents, [oldName]);
  assert.deepEqual((await loadAssistant("zz-auth-beta")).agents, [oldName]);
  assert.match(await readFile(join(GLOBAL_AGENTS_DIR, oldName + ".md"), "utf-8"), /授权旧/);
  await assert.rejects(() => readFile(join(GLOBAL_AGENTS_DIR, newName + ".md"), "utf-8"), {
    code: "ENOENT",
  });
});

test("目标位置已存在导致迁移未发生时，不误报回滚失败且两边文件不变", async () => {
  await saveAgentFile("demo", "rollback-old", "project", { tools: ["read"], instructions: "旧的源" });
  await saveAgentFile("demo", "rollback-taken", "project", { tools: ["read"], instructions: "已存在的目标" });
  await assert.rejects(
    () => saveAgentWithRollback("demo", {
      name: "rollback-taken",
      oldName: "rollback-old",
      oldPath: "rollback-old",
      agentPath: "rollback-taken",
      scope: "project",
      fields: { model: null, tools: ["read"], instructions: "不应写入" },
    }),
    (error) => {
      assert.match(error.message, /目标位置已存在 Agent/);
      assert.doesNotMatch(error.message, /回滚未完成/);
      return true;
    },
  );
  assert.match(await readFile(join(process.env.PI_BOX_PROJECTS_DIR, "demo/.pi/agents/rollback-old.md"), "utf-8"), /旧的源/);
  assert.match(await readFile(join(process.env.PI_BOX_PROJECTS_DIR, "demo/.pi/agents/rollback-taken.md"), "utf-8"), /已存在的目标/);
});

test("回滚本身失败时抛出包含原始错误与回滚错误的可观测错误", async () => {
  const file = await saveAgentFile("demo", "locked-save", "project", { tools: ["read"], instructions: "旧内容" });
  await chmod(file, 0o444);
  try {
    await assert.rejects(
      () => saveAgentWithRollback("demo", {
        name: "locked-save",
        scope: "project",
        fields: { model: null, tools: ["read"], instructions: "新内容" },
      }),
      (error) => {
        assert.match(error.message, /保存失败且回滚未完成/);
        assert.match(error.message, /回滚错误/);
        return true;
      },
    );
  } finally {
    await chmod(file, 0o644);
  }
});
