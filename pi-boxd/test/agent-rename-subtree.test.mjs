// 子树重命名/迁移回归（票 #11；票 #156 起为数据库形态：整棵子树的 key 与
// revision 历史在同一事务内搬家）。会话引用迁移 renameAgentReferences 不变。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-rename-subtree-"));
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
const { saveAgentFile, listAgentTree } = await import("../src/agents.mjs");
const { renameAgentSubtree: renameAgentDefsSubtree, getAgentDef } = await import("../src/agent-def-store.mjs");
const { renameAgentReferences } = await import("../src/harness.mjs");
const { AgentDoc } = await import("@earendil-works/pi-durable");
const { ConversationMeta } = await import("../src/conversation-meta.mjs");
const { Subagents } = await import("../src/subagent-extension.mjs");
const { buildExtraRoutes } = await import("../src/routes.mjs");

await initProvider();
const { harness, context, mcpBridge } = await createHarness();

const project = "rename-tree";
const cwd = join(root, "workspace", project);
await mkdir(cwd, { recursive: true });
await saveAgentFile(project, "lead", "project", { tools: ["read"], instructions: "第一层" });
await saveAgentFile(project, "web", "project", { tools: ["read"], instructions: "第二层" }, "lead/web");
await saveAgentFile(project, "seo", "project", { tools: ["read"], instructions: "第三层" }, "lead/web/seo");

test.after(async () => {
  await harness.close(context).catch(() => {});
  await mcpBridge.close().catch(() => {});
  await rm(root, { recursive: true, force: true });
});

test("重命名带直属 Agent：定义与下袋子树整体迁移，层级关系不变", async () => {
  await renameAgentDefsSubtree(project, "lead/web", "lead/web2");
  const tree = await listAgentTree(project);
  assert.deepEqual(
    tree.map((n) => [n.path, n.parentPath]),
    [
      ["lead", null],
      ["lead/web2", "lead"],
      ["lead/web2/seo", "lead/web2"],
    ],
  );
  // 定义内容原样保留
  assert.equal((await getAgentDef(project, "lead/web2")).instructions, "第二层");
  assert.equal((await getAgentDef(project, "lead/web2/seo")).instructions, "第三层");
});

test("目标名字已存在时重命名被拒绝，不覆盖既有定义", async () => {
  await saveAgentFile(project, "taken", "project", { tools: ["read"], instructions: "占位" }, "lead/taken");
  await assert.rejects(
    () => renameAgentDefsSubtree(project, "lead/web2", "lead/taken"),
    /already exists at the target location/,
  );
  // 既有定义没有被覆盖，源也还在
  assert.equal((await getAgentDef(project, "lead/taken")).instructions, "占位");
  assert.equal((await getAgentDef(project, "lead/web2")).instructions, "第二层");
});

test("不能把 Agent 移到自己或自己的后代之下", async () => {
  await assert.rejects(
    () => renameAgentDefsSubtree(project, "lead", "lead/web2/seo"),
    /Cannot move an agent under itself or its own descendant/,
  );
});

test("迁移后已有会话中记录的下级引用同步更新", async () => {
  const metas = {
    5: { project, actorType: "assistant", actorName: "助理" },
    43: { project, actorType: "agent", actorName: "web2", agentPath: "lead/web2", agentDepth: 2, title: "lead/web2" },
    50: { project, actorType: "agent", actorName: "seo", agentPath: "lead/web2/seo", agentDepth: 3, title: "lead/web2/seo" },
  };
  const subDocs = {
    5: {
      agents: {
        web2: { conversationId: 43, reported: [], path: "lead/web2" },
        other: { conversationId: 99, reported: [], path: "ops/other" },
      },
      reporters: {},
    },
    43: {
      agents: { seo: { conversationId: 50, reported: [], path: "lead/web2/seo" } },
      reporters: {},
    },
    50: { agents: {}, reporters: {} },
  };
  const harnessDouble = {
    commit: async (fn) => fn({
      scanConversations: async () => ({ items: [{ id: 5 }, { id: 43 }, { id: 50 }] }),
      doc: async (def, id) => {
        if (def === ConversationMeta) return metas[id];
        if (def === Subagents || def?.kind === "pibox.subagents") return subDocs[id];
        return {};
      },
    }),
    snapshot: async (def) => {
      if (def === AgentDoc) return { cwd };
      return null;
    },
  };
  await renameAgentReferences(harnessDouble, {
    scope: "project", projectName: project, oldPath: "lead/web2", newPath: "lead/web3",
  });
  // ConversationMeta 层级身份更新
  assert.equal(metas[43].agentPath, "lead/web3");
  assert.equal(metas[43].actorName, "web3");
  assert.equal(metas[43].title, "lead/web3");
  assert.equal(metas[50].agentPath, "lead/web3/seo");
  // 上层的 Subagents 引用：key 与 path 都改了，别的分支不动
  assert.equal(subDocs[5].agents.web2, undefined);
  assert.deepEqual(subDocs[5].agents.web3, { conversationId: 43, reported: [], path: "lead/web3" });
  assert.equal(subDocs[5].agents.other.path, "ops/other");
  // 下层的引用：key 不变，path 跟着更新
  assert.deepEqual(subDocs[43].agents.seo, { conversationId: 50, reported: [], path: "lead/web3/seo" });
});

test("HTTP 保存接口按路径迁移（子树一起搬家）", async () => {
  const routes = buildExtraRoutes(harness, context, null);
  const makeReq = (body) => {
    const req = { method: "POST", headers: { host: "x" }, body: JSON.stringify(body) };
    req[Symbol.asyncIterator] = async function* () { yield req.body; };
    return req;
  };
  const res = { status: null, body: "", writeHead(c) { this.status = c; }, end(c) { this.body += c ?? ""; } };
  await routes["/api/agents"].handler(makeReq({
    project,
    name: "web4",
    oldName: "web2",
    oldPath: "lead/web2",
    path: "lead/web4",
    scope: "project",
    model: null,
    tools: ["read"],
    instructions: "第二层",
  }), res);
  const tree = await listAgentTree(project);
  assert.ok(tree.some((n) => n.path === "lead/web4"), "定义应落到新路径");
  assert.ok(tree.some((n) => n.path === "lead/web4/seo"), "下袋子树应一起迁移");
  assert.equal(tree.some((n) => n.path.startsWith("lead/web3/")), false, "旧路径不应残留");
});