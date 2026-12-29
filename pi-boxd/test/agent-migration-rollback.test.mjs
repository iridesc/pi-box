// 子树迁移中途失败的完整回滚（票 #32；票 #156 起为数据库形态）。
//
// 数据库形态下的等价语义：
//   1. 子树迁移在单个 commit 事务里整体搬家，事务失败 → 什么都没发生；
//   2. 引用迁移在迁移之后单独执行，失败 → 逆向搬回，树与定义回到操作前；
//   3. 目标已存在 → 原始拒绝错误，不误报「回滚未完成」；
//   4. 回滚本身失败 → 抛出同时包含原始错误与回滚错误的可观测错误。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-migrate-rollback-"));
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
const { saveAgentFile, listAgentTree, saveAgentWithRollback } = await import("../src/agents.mjs");
const { initAgentDefStore, getAgentDef } = await import("../src/agent-def-store.mjs");

await initProvider();
const { harness, context, mcpBridge } = await createHarness();

test.after(async () => {
  await harness.close(context).catch(() => {});
  await mcpBridge.close().catch(() => {});
  await rm(root, { recursive: true, force: true });
});

/** 每个用例一个独立项目：避免上一个用例留下的定义污染下一个用例的断言。 */
let seq = 0;
async function seedTree() {
  const project = `migrate-rb-${++seq}`;
  await mkdir(join(root, "workspace", project), { recursive: true });
  await saveAgentFile(project, "lead", "project", { tools: ["read"], instructions: "第一层" });
  await saveAgentFile(project, "web", "project", { tools: ["read"], instructions: "第二层" }, "lead/web");
  return { project };
}

/** 把存储层重新绑定到可让 commit 按次失败的代理 harness（测回滚失败路径用）。 */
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

test("迁移事务失败时，定义与子树全部保持原状（原子搬家）", async () => {
  const { project } = await seedTree();
  rebindFailingStore(1);
  try {
    await assert.rejects(
      () => saveAgentWithRollback(project, {
        name: "lead2",
        scope: "project",
        oldName: "lead",
        oldPath: "lead",
        agentPath: "lead2",
        fields: { model: null, tools: ["read"], instructions: "改名后的第一层" },
      }),
      /模拟存储故障/,
    );
  } finally {
    initAgentDefStore({ harness, context });
  }
  assert.deepEqual((await listAgentTree(project)).map((n) => n.path), ["lead", "lead/web"]);
  const lead = await getAgentDef(project, "lead");
  assert.equal(lead.instructions, "第一层");
});

test("目标位置已存在导致迁移未发生时，返回原始拒绝错误且不误报回滚失败", async () => {
  const { project } = await seedTree();
  await saveAgentFile(project, "taken", "project", { tools: ["read"], instructions: "占位" });
  await assert.rejects(
    () => saveAgentWithRollback(project, {
      name: "taken",
      scope: "project",
      oldName: "lead",
      oldPath: "lead",
      agentPath: "taken",
      fields: { model: null, tools: ["read"], instructions: "不应写入" },
    }),
    (error) => {
      assert.match(error.message, /already exists at the target location/);
      assert.doesNotMatch(error.message, /rollback did not complete/);
      return true;
    },
  );
  assert.equal((await getAgentDef(project, "lead")).instructions, "第一层");
  assert.equal((await getAgentDef(project, "taken")).instructions, "占位");
});

test("引用迁移中途失败时，定义与子树逆向搬回、会话引用未被改动", async () => {
  const { project } = await seedTree();
  let refCalls = 0;
  await assert.rejects(
    () => saveAgentWithRollback(project, {
      name: "lead2",
      scope: "project",
      oldName: "lead",
      oldPath: "lead",
      agentPath: "lead2",
      fields: { model: null, tools: ["read"], instructions: "改名后的第一层" },
      migrateReferences: async () => {
        refCalls += 1;
        if (refCalls === 1) throw new Error("模拟引用迁移失败");
        // 回滚时的逆向迁移正常完成。
      },
    }),
    (error) => {
      assert.match(error.message, /模拟引用迁移失败/);
      assert.doesNotMatch(error.message, /rollback did not complete/, "回滚成功时不应误报回滚失败");
      return true;
    },
  );
  assert.equal(refCalls, 2, "应发生一次正向 + 一次逆向引用迁移");
  assert.deepEqual((await listAgentTree(project)).map((n) => n.path), ["lead", "lead/web"]);
  assert.equal((await getAgentDef(project, "lead")).instructions, "第一层");
  assert.equal((await getAgentDef(project, "lead/web")).instructions, "第二层");
});

test("回滚本身失败时抛出同时包含原始错误与回滚错误的可观测错误", async () => {
  const { project } = await seedTree();
  // commit #1（子树迁移）成功；#2（保存写入）失败 → 回滚里的恢复 commit #3 也失败。
  rebindFailingStore(2);
  try {
    await assert.rejects(
      () => saveAgentWithRollback(project, {
        name: "lead2",
        scope: "project",
        oldName: "lead",
        oldPath: "lead",
        agentPath: "lead2",
        fields: { model: null, tools: ["read"], instructions: "改名后的第一层" },
      }),
      (error) => {
        assert.match(error.message, /Save failed and rollback did not complete/);
        assert.match(error.message, /rollback error/);
        return true;
      },
    );
  } finally {
    initAgentDefStore({ harness, context });
  }
});