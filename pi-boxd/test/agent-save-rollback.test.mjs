// Agent 保存/迁移失败回滚与配置同步回滚回归测试。
// 票 #156 起定义存储在数据库（agent-def-store）；全局 Agent 库已废除（spec #153），
// 全局改名跨项目回滚用例随概念删除。全部在临时 DATA_DIR 沙箱内运行。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-save-rollback-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
process.env.PI_BOX_USER_SKILLS_DIR = join(root, "skills-user");
process.env.PI_BOX_BUILTIN_SKILLS_DIR = join(root, "skills-builtin");
process.env.PI_BOX_MCP_CONFIG = join(root, "mcp.json");
await mkdir(join(root, "workspace", "demo"), { recursive: true });
await mkdir(join(root, "meta"), { recursive: true });

if (!process.env.PI_BOXD_DATA_DIR.startsWith(tmpdir())
    || process.env.PI_BOXD_DATA_DIR.includes("/home/agent/.pi-boxd")) {
  console.error("DATA_DIR 未隔离，拒绝执行");
  process.exit(1);
}

const { initProvider } = await import("../src/model.mjs");
const { createHarness } = await import("../src/harness.mjs");
const { saveAgentFile, saveAgentWithRollback, saveAssistantFile, loadAssistant } = await import("../src/agents.mjs");
const { initAgentDefStore, getAgentDef } = await import("../src/agent-def-store.mjs");
const { syncAfterConfigChange, renameAgentReferences } = await import("../src/harness.mjs");
const { AgentDoc } = await import("@earendil-works/pi-durable");
const { ConversationMeta } = await import("../src/conversation-meta.mjs");
const { Subagents } = await import("../src/subagent-extension.mjs");

await initProvider();
const { harness, context, mcpBridge } = await createHarness();

test.after(async () => {
  await harness.close(context).catch(() => {});
  await mcpBridge.close().catch(() => {});
  await rm(root, { recursive: true, force: true });
});

/** 最小 durable 替身（只用于会话配置同步：AgentDoc/ConversationMeta/Subagents 在内存里）。 */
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

/** 把存储层重新绑定到一个可让 commit 按次失败的代理 harness（测回滚失败路径用）。 */
function rebindFailingStore(failFrom) {
  let calls = 0;
  const proxy = new Proxy(harness, {
    get(target, prop) {
      if (prop === "commit") {
        return async (fn, ctx) => {
          calls += 1;
          if (calls >= failFrom) throw new Error("模拟存储故障");
          return target.commit(fn, ctx);
        };
      }
      const value = target[prop];
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  initAgentDefStore({ harness: proxy, context });
}

test("配置同步中途失败时，先刷新过的会话配置也被恢复", async () => {
  const cwd = join(process.env.PI_BOX_PROJECTS_DIR, "demo");
  const oldModel = { provider: "openai", modelId: "old-model" };
  const states = {
    101: { cwd, instructions: "旧助理提示词", model: oldModel, tools: ["read"] },
    102: { cwd, instructions: "旧助理提示词", model: oldModel, tools: ["read"] },
  };
  // 101 先被刷新，随后 102 的 configure 失败。
  const harnessDouble = fakeHarness({ states, failOnConfigureFor: 102 });
  await assert.rejects(
    () => syncAfterConfigChange(harnessDouble, { scope: "project", projectName: "demo", agentName: null }),
    /模拟配置同步失败/,
  );
  // 失败前 101 必须已经被刷新过，否则本测试没有覆盖「部分刷新」路径。
  const partial = harnessDouble.getObserved();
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

test("保存成功但同步失败时，定义回滚为旧内容", async () => {
  await saveAgentFile("demo", "rbsave", "project", { tools: ["read"], instructions: "旧内容" });
  await assert.rejects(
    () => saveAgentWithRollback("demo", {
      name: "rbsave",
      scope: "project",
      fields: { model: null, tools: ["read"], instructions: "新内容" },
      sync: async () => { throw new Error("模拟同步失败"); },
    }),
    /模拟同步失败/,
  );
  const def = await getAgentDef("demo", "rbsave");
  assert.equal(def.instructions, "旧内容", "同步失败后定义应回到旧内容");
});

test("新建定义但同步失败时，刚创建的定义被撤销", async () => {
  await assert.rejects(
    () => saveAgentWithRollback("demo", {
      name: "rbnew",
      scope: "project",
      fields: { model: null, tools: ["read"], instructions: "新内容" },
      sync: async () => { throw new Error("模拟同步失败"); },
    }),
    /模拟同步失败/,
  );
  const def = await getAgentDef("demo", "rbnew");
  assert.equal(def, null, "不应残留刚创建的定义");
});

test("目标位置已存在导致迁移未发生时，不误报回滚失败且两边定义不变", async () => {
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
      assert.match(error.message, /already exists at the target location/);
      assert.doesNotMatch(error.message, /rollback did not complete/);
      return true;
    },
  );
  const oldDef = await getAgentDef("demo", "rollback-old");
  const takenDef = await getAgentDef("demo", "rollback-taken");
  assert.equal(oldDef.instructions, "旧的源");
  assert.equal(takenDef.instructions, "已存在的目标");
});

test("回滚本身失败时抛出包含原始错误与回滚错误的可观测错误", async () => {
  await saveAgentFile("demo", "locked-save", "project", { tools: ["read"], instructions: "旧内容" });
  // 存储层 commit 从第一次起就失败：保存写入失败 → 恢复旧内容也失败。
  rebindFailingStore(1);
  try {
    await assert.rejects(
      () => saveAgentWithRollback("demo", {
        name: "locked-save",
        scope: "project",
        fields: { model: null, tools: ["read"], instructions: "新内容" },
      }),
      (error) => {
        assert.match(error.message, /Save failed and rollback did not complete/);
        assert.match(error.message, /rollback error/);
        return true;
      },
    );
  } finally {
    // 恢复真实绑定，避免影响后续测试。
    initAgentDefStore({ harness, context });
  }
});