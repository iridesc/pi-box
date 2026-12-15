// Agent 保存/迁移失败回滚与配置同步回滚回归测试。
import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-save-rollback-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
await mkdir(join(root, "workspace", "demo"), { recursive: true });
await mkdir(join(root, "meta"), { recursive: true });

const { saveAgentFile, saveAgentWithRollback } = await import("../src/agents.mjs");
const { syncAfterConfigChange } = await import("../src/harness.mjs");
const { AgentDoc } = await import("@earendil-works/pi-durable");

test.after(async () => {
  await rm(root, { recursive: true, force: true });
});

/** 最小 durable 替身：内存里保存 AgentDoc，commit 可按次数注入失败。 */
function fakeHarness(states, { failOnCommit = null } = {}) {
  const cwds = new Map(Object.entries(states).map(([id, state]) => [String(id), state.cwd]));
  let commitCalls = 0;
  const tx = () => ({
    scanConversations: () => ({ items: Object.keys(states).map((id) => ({ id: Number(id), owner: null })) }),
    doc: async (_def, id) => states[String(id)],
  });
  return {
    async commit(fn) {
      commitCalls += 1;
      if (failOnCommit !== null && commitCalls === failOnCommit) throw new Error("模拟配置同步失败");
      return fn(tx());
    },
    async snapshot(def, id) {
      if (def === AgentDoc) return states[String(id)];
      return null;
    },
    states,
    cwds,
  };
}

test("配置同步中途失败时已部分刷新的会话配置也被恢复", async () => {
  const cwd = join(process.env.PI_BOX_PROJECTS_DIR, "demo");
  const oldModel = { provider: "openai", model: "old-model" };
  const states = {
    101: { cwd, instructions: "旧助理提示词", model: oldModel, tools: ["read"] },
    102: { cwd, instructions: "旧助理提示词", model: oldModel, tools: ["read"] },
  };
  const harness = fakeHarness(states);
  // 第 1 次 commit 是扫描，第 2 次更新会话 101，第 3 次更新会话 102 时失败。
  const originalCommit = harness.commit;
  let inner = 0;
  harness.commit = async (fn) => {
    inner += 1;
    // inner === 1 扫描；2 = 保存快照前无更新？实际顺序：扫描(1)、config101(2)、config102(3 失败)、回滚101(4)、回滚102(5)。
    if (inner === 3) {
      inner += 1; // 失败后允许后续回滚提交继续
      throw new Error("模拟配置同步失败");
    }
    return originalCommit(fn);
  };
  await assert.rejects(
    () => syncAfterConfigChange(harness, { scope: "project", projectName: "demo", agentName: null }),
    /模拟配置同步失败/,
  );
  // 102 未被刷新；101 虽已刷新也必须回到旧配置。
  assert.equal(states[101].instructions, "旧助理提示词");
  assert.equal(states[102].instructions, "旧助理提示词");
  assert.deepEqual(states[101].tools, ["read"]);
  assert.equal(states[101].model.model, "old-model");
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
