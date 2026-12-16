// 子树迁移中途失败的完整回滚（票 #32）。
//
// 覆盖三条失败路径：
//   1. 定义文件已搬走、下级目录迁移失败 → 磁盘与会话引用都回到操作前状态；
//   2. 目标位置已存在导致迁移根本没发生 → 返回原始拒绝错误，不误报「回滚未完成」；
//   3. 回滚本身也失败 → 抛出同时包含原始错误与回滚错误的可观测错误。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-migrate-rollback-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
await mkdir(join(root, "workspace"), { recursive: true });
await mkdir(join(root, "meta"), { recursive: true });

const {
  saveAgentFile,
  listAgentTree,
  renameAgentSubtree,
  saveAgentWithRollback,
} = await import("../src/agents.mjs");
const { renameAgentReferences } = await import("../src/harness.mjs");
const { AgentDoc } = await import("@earendil-works/pi-durable");
const { ConversationMeta } = await import("../src/conversation-meta.mjs");
const { Subagents } = await import("../src/subagent-extension.mjs");

test.after(async () => {
  await rm(root, { recursive: true, force: true });
});

const exists = async (p) => {
  try { await stat(p); return true; } catch { return false; }
};

/** 每个用例一个独立项目目录：避免上一个用例留下的定义污染下一个用例的断言。 */
let seq = 0;
async function seedTree() {
  const project = `migrate-rb-${++seq}`;
  const agentsDir = join(root, "workspace", project, ".pi", "agents");
  const cwd = join(root, "workspace", project);
  await mkdir(cwd, { recursive: true });
  await saveAgentFile(project, "lead", "project", { tools: ["read"], instructions: "第一层" });
  await saveAgentFile(project, "web", "project", { tools: ["read"], instructions: "第二层" }, "lead/web");
  return { project, agentsDir, cwd };
}

/** 会话引用替身：记录每个会话的 agentPath / 直属 Agent 引用。 */
function fakeHarness(cwd, metas, subDocs) {
  return {
    async commit(fn) {
      return fn({
        scanConversations: () => ({ items: Object.keys(metas).map((id) => ({ id: Number(id) })) }),
        doc: async (def, id) => {
          const key = String(id);
          if (def === ConversationMeta) return metas[key] ?? {};
          if (def === Subagents || def?.kind === "pibox.subagents") return subDocs[key] ?? { agents: {}, reporters: {} };
          return {};
        },
      });
    },
    async snapshot(def, id) {
      const key = String(id);
      if (def === AgentDoc) return { cwd };
      if (def === ConversationMeta) return metas[key] ?? null;
      if (def === Subagents || def?.kind === "pibox.subagents") return subDocs[key] ?? null;
      return null;
    },
  };
}

/** 构造一个底层 rename：让第 n 次失败，其余走真实 fs.rename。 */
function failRenameAt(n, message) {
  let count = 0;
  return async (from, to) => {
    count += 1;
    if (count === n) throw new Error(message);
    const { rename } = await import("node:fs/promises");
    return rename(from, to);
  };
}

test("定义文件已迁移、下级目录迁移失败时，定义文件、下级目录与会话引用全部恢复", async () => {
  const { project, agentsDir, cwd } = await seedTree();
  const metas = {
    7: { project, actorType: "agent", actorName: "web", agentPath: "lead/web", agentDepth: 2, title: "lead/web" },
  };
  const subDocs = {
    1: { agents: { lead: { conversationId: 7, reported: [], path: "lead" } }, reporters: {} },
  };
  const harness = fakeHarness(cwd, metas, subDocs);

  // 第 2 次 rename 是「下级目录」这一步（定义文件是第 1 次）→ 让它失败。
  const rename = failRenameAt(2, "模拟下级目录迁移失败");
  await assert.rejects(
    () => renameAgentSubtree(project, "lead", "lead2", "project", { rename }),
    (error) => {
      assert.match(error.message, /模拟下级目录迁移失败/);
      assert.doesNotMatch(error.message, /回滚未完成/, "回滚成功时不应误报回滚失败");
      return true;
    },
  );
  // 磁盘：定义文件回到原路径，下级目录仍在原处，新路径不留残骸。
  assert.ok(await exists(join(agentsDir, "lead.md")), "定义文件应回到原路径");
  assert.ok(await exists(join(agentsDir, "lead", "web.md")), "下级目录应留在原处");
  assert.equal(await exists(join(agentsDir, "lead2.md")), false, "新路径不应残留");
  assert.equal(await exists(join(agentsDir, "lead2")), false, "新目录不应残留");
  assert.match(await readFile(join(agentsDir, "lead.md"), "utf-8"), /第一层/);

  // 会话引用：迁移未完成，引用不应被动过。
  assert.equal(metas[7].agentPath, "lead/web");
  assert.deepEqual(subDocs[1].agents.lead, { conversationId: 7, reported: [], path: "lead" });
});

test("目标位置已存在导致迁移未发生时，返回原始拒绝错误且不误报回滚失败", async () => {
  const { project, agentsDir } = await seedTree();
  await saveAgentFile(project, "taken", "project", { tools: ["read"], instructions: "占位" });
  await assert.rejects(
    () => renameAgentSubtree(project, "lead", "taken", "project"),
    (error) => {
      assert.match(error.message, /目标位置已存在 Agent/);
      assert.doesNotMatch(error.message, /回滚未完成/);
      return true;
    },
  );
  // 两边文件都没变。
  assert.match(await readFile(join(agentsDir, "lead.md"), "utf-8"), /第一层/);
  assert.match(await readFile(join(agentsDir, "taken.md"), "utf-8"), /占位/);
});

test("回滚本身失败时抛出同时包含原始错误与回滚错误的可观测错误", async () => {
  const { project } = await seedTree();

  // 第 2 次（下级目录）失败，第 3 次（把定义文件搬回去）也失败 → 回滚没完成。
  let count = 0;
  const rename = async (from, to) => {
    count += 1;
    if (count === 1) {
      const { rename: realRename } = await import("node:fs/promises");
      return realRename(from, to);
    }
    if (count === 2) throw new Error("模拟下级目录迁移失败");
    if (count === 3) throw new Error("模拟回滚失败");
    throw new Error("模拟不应发生的迁移");
  };
  await assert.rejects(
    () => renameAgentSubtree(project, "lead", "lead2", "project", { rename }),
    (error) => {
      assert.match(error.message, /模拟下级目录迁移失败/);
      assert.match(error.message, /模拟回滚失败/);
      return true;
    },
  );
});

test("保存链路：迁移中途失败时定义文件、下级目录与会话引用都回到操作前状态", async () => {
  const { project, agentsDir, cwd } = await seedTree();
  const metas = {
    7: { project, actorType: "agent", actorName: "web", agentPath: "lead/web", agentDepth: 2, title: "lead/web" },
  };
  const subDocs = {
    1: { agents: { lead: { conversationId: 7, reported: [], path: "lead" } }, reporters: {} },
  };
  const harness = fakeHarness(cwd, metas, subDocs);

  const rename = failRenameAt(2, "模拟下级目录迁移失败");
  await assert.rejects(
    () => saveAgentWithRollback(project, {
      rename,
      name: "lead2",
      scope: "project",
      oldName: "lead",
      oldPath: "lead",
      agentPath: "lead2",
      fields: { model: null, tools: ["read"], instructions: "改名后的第一层" },
      migrateReferences: (from, to) => renameAgentReferences(harness, { scope: "project", projectName: project, oldPath: from, newPath: to }),
    }),
    (error) => {
      assert.match(error.message, /模拟下级目录迁移失败/);
      assert.doesNotMatch(error.message, /回滚未完成/);
      return true;
    },
  );
  // 磁盘回到操作前：定义文件在原路径、内容未变，下级目录在原处。
  assert.ok(await exists(join(agentsDir, "lead.md")));
  assert.ok(await exists(join(agentsDir, "lead", "web.md")));
  assert.equal(await exists(join(agentsDir, "lead2.md")), false);
  assert.match(await readFile(join(agentsDir, "lead.md"), "utf-8"), /第一层/);
  // 会话引用没被动过。
  assert.equal(metas[7].agentPath, "lead/web");
  assert.deepEqual(subDocs[1].agents.lead, { conversationId: 7, reported: [], path: "lead" });
  // 树结构保持不变。
  assert.deepEqual(
    (await listAgentTree(project)).map((n) => n.path),
    ["lead", "lead/web"],
  );
});
