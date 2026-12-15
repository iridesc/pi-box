// S2/S3 seam：重命名带直属 Agent 的 Agent 时子树整体迁移（票 #11）。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-rename-subtree-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
await mkdir(join(root, "workspace"), { recursive: true });
await mkdir(join(root, "meta"), { recursive: true });

const { saveAgentFile, renameAgentSubtree, listAgentTree } = await import("../src/agents.mjs");
const { renameAgentReferences } = await import("../src/harness.mjs");
const { AgentDoc } = await import("@earendil-works/pi-durable");
const { ConversationMeta } = await import("../src/conversation-meta.mjs");
const { Subagents } = await import("../src/subagent-extension.mjs");
const { buildExtraRoutes } = await import("../src/routes.mjs");

const project = "rename-tree";
const cwd = join(root, "workspace", project);
await mkdir(cwd, { recursive: true });
await saveAgentFile(project, "lead", "project", { tools: ["read"], instructions: "第一层" });
await saveAgentFile(project, "web", "project", { tools: ["read"], instructions: "第二层" }, "lead/web");
await saveAgentFile(project, "seo", "project", { tools: ["read"], instructions: "第三层" }, "lead/web/seo");

test.after(async () => { await rm(root, { recursive: true, force: true }); });

test("重命名带直属 Agent：定义与下级目录整体迁移，层级关系不变", async () => {
  await renameAgentSubtree(project, "lead/web", "lead/web2", "project");
  const tree = await listAgentTree(project);
  assert.deepEqual(
    tree.map((n) => [n.path, n.parentPath]),
    [
      ["lead", null],
      ["lead/web2", "lead"],
      ["lead/web2/seo", "lead/web2"],
    ],
  );
  // 下级目录也真的搬走了，旧目录不留残骸
  assert.ok(await readFile(join(cwd, ".pi/agents/lead/web2/seo.md"), "utf-8"));
  await assert.rejects(() => readFile(join(cwd, ".pi/agents/lead/web.md"), "utf-8"));
  await assert.rejects(() => readFile(join(cwd, ".pi/agents/lead/web/seo.md"), "utf-8"));
});

test("目标名字已存在时重命名被拒绝，不覆盖既有定义", async () => {
  await renameAgentSubtree(project, "lead/web2", "lead/web", "project");
  await saveAgentFile(project, "taken", "project", { tools: ["read"], instructions: "占位" }, "lead/taken");
  await assert.rejects(
    () => renameAgentSubtree(project, "lead/web", "lead/taken", "project"),
    /目标位置已存在 Agent/,
  );
  // 既有定义没有被覆盖，源也还在
  assert.match(await readFile(join(cwd, ".pi/agents/lead/taken.md"), "utf-8"), /占位/);
  assert.match(await readFile(join(cwd, ".pi/agents/lead/web.md"), "utf-8"), /第二层/);
  // 下级目录名被占用也要拒绝
  await mkdir(join(cwd, ".pi/agents/lead/web2"), { recursive: true });
  await assert.rejects(
    () => renameAgentSubtree(project, "lead/web", "lead/web2", "project"),
    /目标位置已存在 Agent/,
  );
});

test("不能把 Agent 移到自己或自己的后代之下", async () => {
  await assert.rejects(
    () => renameAgentSubtree(project, "lead", "lead/web/seo", "project"),
    /不能把 Agent 移到自己或自己的后代之下/,
  );
});

test("迁移后已有会话中记录的下级引用同步更新", async () => {
  const metas = {
    5: { project, actorType: "assistant", actorName: "助理" },
    43: { project, actorType: "agent", actorName: "web", agentPath: "lead/web", agentDepth: 2, title: "lead/web" },
    50: { project, actorType: "agent", actorName: "seo", agentPath: "lead/web/seo", agentDepth: 3, title: "lead/web/seo" },
  };
  const subDocs = {
    5: {
      agents: {
        web: { conversationId: 43, reported: [], path: "lead/web" },
        other: { conversationId: 99, reported: [], path: "ops/other" },
      },
      reporters: {},
    },
    43: {
      agents: { seo: { conversationId: 50, reported: [], path: "lead/web/seo" } },
      reporters: {},
    },
    50: { agents: {}, reporters: {} },
  };
  const harness = {
    commit: async (fn) => fn({
      scanConversations: async () => ({ items: [{ id: 5 }, { id: 43 }, { id: 50 }] }),
      doc: async (def, id) => {
        if (def === ConversationMeta) return metas[id];
        if (def === Subagents || def?.kind === "pibox.subagents") return subDocs[id];
        return {};
      },
    }),
    snapshot: async (def, id) => {
      if (def === AgentDoc) return { cwd };
      return null;
    },
  };
  await renameAgentReferences(harness, {
    scope: "project", projectName: project, oldPath: "lead/web", newPath: "lead/web2",
  });
  // ConversationMeta 层级身份更新
  assert.equal(metas[43].agentPath, "lead/web2");
  assert.equal(metas[43].actorName, "web2");
  assert.equal(metas[43].title, "lead/web2");
  assert.equal(metas[50].agentPath, "lead/web2/seo");
  // 上层的 Subagents 引用：key 与 path 都改了，别的分支不动
  assert.equal(subDocs[5].agents.web, undefined);
  assert.deepEqual(subDocs[5].agents.web2, { conversationId: 43, reported: [], path: "lead/web2" });
  assert.equal(subDocs[5].agents.other.path, "ops/other");
  // 下层的引用：key 不变，path 跟着更新
  assert.deepEqual(subDocs[43].agents.seo, { conversationId: 50, reported: [], path: "lead/web2/seo" });
});

test("HTTP 保存接口按路径迁移（子树一起搬家）", async () => {
  // 路由需要 harness 做会话引用迁移与配置同步；这里注入最小替身。
  const fakeHarness = {
    async commit(fn) { return fn({ scanConversations: () => ({ items: [] }) }); },
    async snapshot() { return null; },
  };
  const routes = buildExtraRoutes(fakeHarness, {}, null);
  const makeReq = (body) => {
    const req = { method: "POST", headers: { host: "x" }, body: JSON.stringify(body) };
    req[Symbol.asyncIterator] = async function* () { yield req.body; };
    return req;
  };
  const res = { status: null, body: "", writeHead(c) { this.status = c; }, end(c) { this.body += c ?? ""; } };
  await routes["/api/agents"].handler(makeReq({
    project,
    name: "web3",
    oldName: "web",
    oldPath: "lead/web",
    path: "lead/web3",
    scope: "project",
    model: null,
    tools: ["read"],
    instructions: "第二层",
  }), res);
  const tree = await listAgentTree(project);
  assert.ok(tree.some((n) => n.path === "lead/web3"), "定义应落到新路径");
  assert.ok(tree.some((n) => n.path === "lead/web3/seo"), "下级目录应一起迁移");
  assert.equal(tree.some((n) => n.path.startsWith("lead/web/")), false, "旧路径不应残留");
});
