// 会话扫描分页回归：会话数 > 1000 时不再静默截断。
// 旧实现每个调用点都是单页 `scanConversations({}, 1000, undefined)`（按 id 升序只覆盖最早一千条），
// 新建会话落在第一页之外 → 定时任务找不到项目助理会话 / 启动对账重复建会话 / 归属判定漏会话。
// 这里锁住 scanAllConversations 的分页行为，并验证下游调用点能看到第一页之外的会话。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-conversation-scan-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
process.env.PI_BOX_MCP_CONFIG = join(root, "mcp.json");
await mkdir(join(root, "workspace", "demo"), { recursive: true });
await mkdir(join(root, "meta"), { recursive: true });
await mkdir(join(root, "data"), { recursive: true });

const { scanAllConversations } = await import("../src/conversation-scan.mjs");

// 票 #528：配置文档存储绑定（本文件不起完整 harness，用独立内存 Session）。
const { bindTestConfigDocs } = await import("./helpers/config-store.mjs");
bindTestConfigDocs();

const { collectOrphanConversations, collectProjectConversationIds } = await import("../src/project-destroy.mjs");
const { triggerSchedule } = await import("../src/schedules.mjs");
const { AgentDoc } = await import("@earendil-works/pi-durable");
const { ConversationMeta } = await import("../src/conversation-meta.mjs");
const { projectCwd } = await import("../src/paths.mjs");

test.after(async () => { await rm(root, { recursive: true, force: true }); });

/** 可分页假 harness：records 按 id 升序，scanConversations 按 limit/cursor 翻页（同 snapshot-static）。 */
function fakeHarness({ count, metas = {}, agents = {} } = {}) {
  const records = Array.from({ length: count }, (_, index) => ({ id: index + 1, owner: null }));
  const calls = { scans: [], tasks: [] };
  const harness = {
    calls,
    async commit(fn) {
      const tx = {
        async scanConversations(query, limit, cursor) {
          calls.scans.push({ limit, cursor });
          const after = cursor?.after ?? 0;
          const rest = records.filter((record) => record.id > after);
          const items = rest.slice(0, limit);
          const hasMore = rest.length > items.length;
          return hasMore ? { items, next: { after: items.at(-1).id, order: "ascending" } } : { items };
        },
        async createTask(definition, input, options) {
          calls.tasks.push({ input, options });
          return 77;
        },
      };
      return fn(tx);
    },
    async snapshot(def, id) {
      if (def === AgentDoc) return agents[id];
      if (def === ConversationMeta) return metas[id] ?? null;
      return null;
    },
    async conversation(id) {
      return { id, submit: async () => ({ id: 7, wait: async () => ({ status: "done" }) }) };
    },
  };
  return harness;
}

test("scanAllConversations：按游标翻页取完全部会话（>1000 不截断）", async () => {
  const harness = fakeHarness({ count: 1200 });
  const records = await scanAllConversations(harness, {});
  assert.equal(records.length, 1200);
  assert.equal(records.at(-1).id, 1200);
  assert.equal(harness.calls.scans.length, 2, "第一页 1000 条 + 第二页 200 条");
  assert.deepEqual(harness.calls.scans[0], { limit: 1000, cursor: undefined });
  assert.ok(harness.calls.scans[1].cursor !== undefined, "第二页必须带游标继续扫");
});

test("项目归属判定：第一页之外的会话同样能收集到", async () => {
  const harness = fakeHarness({
    count: 1200,
    metas: { 1200: { project: "demo" } },
    agents: { 1200: { cwd: projectCwd("demo") } },
  });
  const ids = await collectProjectConversationIds(harness, {}, "demo");
  assert.deepEqual(ids, [1200]);
});

test("孤儿会话判定：第一页之外的孤儿也能列出来", async () => {
  const harness = fakeHarness({
    count: 1200,
    metas: { 1200: { project: "ghost-project", actorType: "assistant", actorName: "助理", title: "项目主会话" } },
  });
  const orphans = await collectOrphanConversations(harness, {});
  assert.deepEqual(orphans.map((item) => item.conversationId), [1200]);
});

test("定时任务找项目助理会话：第一页之外的主会话也能找到（不报「找不到项目…的助理会话」）", async () => {
  const project = "demo";
  const harness = fakeHarness({
    count: 1200,
    metas: { 1200: { project } },
    agents: { 1200: { cwd: projectCwd(project) } },
  });
  const schedule = {
    id: "sched-1",
    name: "巡检",
    enabled: true,
    prompt: "检查项目",
    rule: { type: "interval", minutes: 5 },
    sessionMode: "assistant",
    execution: { kind: "llm", llm: { prompt: "检查项目", session: "persistent", agent: "assistant" } },
  };
  const run = await triggerSchedule(harness, {}, project, schedule, { scheduledAt: "2026-12-20T19:00:00.000Z" });
  assert.equal(run.taskId, "77");
  assert.equal(harness.calls.tasks[0].input.mainConversationId, 1200);
});
