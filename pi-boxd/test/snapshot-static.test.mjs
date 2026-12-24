// 快照动静分离装配层单测（票 #57 AC-1/AC-2/AC-4/AC-5）：
//   - 静态块缓存命中 / 失效 / TTL / fresh 强制重建；
//   - 每块带内容哈希版本号，内容变化 → 版本号变化；
//   - 会话扫描分页取完（超过 1000 不截断）；
//   - 状态部分（dynamic）随 LiveDoc 跃迁及时反映。
// 沿用既有 seam：假 harness（同 box-snapshot-parent-path.test.mjs）+ 真文件系统（临时目录）。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-snapshot-static-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
process.env.PI_BOX_MCP_CONFIG = join(root, "mcp.json");
await mkdir(join(root, "workspace", "demo"), { recursive: true });
await mkdir(join(root, "meta"), { recursive: true });

const { getStaticBlocks, invalidateStaticCache, staticCacheStats, buildStaticBlocks } =
  await import("../src/snapshot-cache.mjs");
const { boxSnapshot, boxSnapshotParts } = await import("../src/box-snapshot.mjs");
const { projectCwd } = await import("../src/paths.mjs");
const { AgentDoc } = await import("@earendil-works/pi-durable");
const { ConversationMeta } = await import("../src/conversation-meta.mjs");
const { Subagents } = await import("../src/extension.mjs");
// 票 #528：项目元信息存 durable 文档 ProjectMetas（测试用独立内存 Session）。
const { bindTestConfigDocs } = await import("./helpers/config-store.mjs");
const { ProjectMetas, writeFamilyDoc } = await import("../src/config-docs.mjs");
bindTestConfigDocs();

test.after(async () => { await rm(root, { recursive: true, force: true }); });

/** 可分页的假 harness：records 全部按 id 升序，scanConversations 按 limit/cursor 分页。 */
function fakeHarness({ count, metas = {}, lives = {}, agents = {} }) {
  const records = Array.from({ length: count }, (_, index) => ({ id: index + 1, owner: null }));
  return {
    async commit(fn) {
      const tx = {
        async scanConversations(query, limit, cursor) {
          const after = cursor?.after ?? 0;
          const rest = records.filter((record) => record.id > after);
          const items = rest.slice(0, limit);
          const hasMore = rest.length > items.length;
          return hasMore
            ? { items, next: { after: items.at(-1).id, order: "ascending" } }
            : { items };
        },
      };
      return fn(tx);
    },
    async watchTaskGraph() { return { value: null, stop: async () => {} }; },
    async snapshot(def, id) {
      if (def === AgentDoc) return agents[id] ?? { cwd: projectCwd("demo"), instructions: "" };
      if (def === ConversationMeta) return metas[id] ?? null;
      if (def === Subagents) return null;
      return lives[id] ?? null;
    },
  };
}

test("静态缓存：首次构建 → 命中同一份 → 失效后重建（AC-1）", async () => {
  invalidateStaticCache();
  const before = staticCacheStats();
  const first = await getStaticBlocks();
  assert.equal(staticCacheStats().misses, before.misses + 1);
  const hitsBefore = staticCacheStats().hits;
  const second = await getStaticBlocks();
  assert.equal(second, first, "TTL 内应命中同一份缓存对象");
  assert.equal(staticCacheStats().hits, hitsBefore + 1);
  invalidateStaticCache();
  assert.equal(staticCacheStats().cached, false);
  const third = await getStaticBlocks();
  assert.notEqual(third, first, "失效后应重建");
  const fresh = await getStaticBlocks({ fresh: true });
  assert.notEqual(fresh, third, "fresh=true 强制重建");
});

test("静态缓存：TTL 到期自动重建", async () => {
  invalidateStaticCache();
  process.env.PI_BOX_STATIC_CACHE_TTL_MS = "40";
  try {
    const first = await getStaticBlocks();
    assert.equal(await getStaticBlocks(), first);
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.notEqual(await getStaticBlocks(), first, "TTL 到期应重建");
  } finally {
    delete process.env.PI_BOX_STATIC_CACHE_TTL_MS;
    invalidateStaticCache();
  }
});

test("静态块带版本号；内容不变版本稳定，内容变化版本变化（AC-2）", async () => {
  invalidateStaticCache();
  const first = await getStaticBlocks();
  assert.deepEqual(Object.keys(first.versions).sort(), ["agents", "assistants", "icons", "schedules", "tools"]);
  for (const version of Object.values(first.versions)) {
    assert.match(version, /^[0-9a-f]{16}$/);
  }
  // 内容未变：重建后版本号不变（SSE 因此不会重传）。
  const rebuilt = await buildStaticBlocks();
  assert.deepEqual(rebuilt.versions, first.versions);
  // 改一个静态源（票 #528：项目图标在元信息文档里）→ icons 块内容变化 → 版本变化。
  await writeFamilyDoc(ProjectMetas, "demo", { icon: "🚀" });
  const changed = await buildStaticBlocks();
  assert.notEqual(changed.versions.icons, first.versions.icons, "图标文件变化应反映在 icons 版本号上");
  assert.equal(changed.versions.agents, first.versions.agents, "无关块版本不受影响");
});

test("会话扫描分页取完：超过 1000 条不截断（AC-4；票 #167 后完整性由游标接口承载）", async () => {
  const harness = fakeHarness({ count: 1205 });
  const parts = await boxSnapshotParts(harness);
  // 票 #167：快照只带「活跃 + 最近 60 条」，总量由 convCoverage 如实上报；
  // 扫描不截断的原意（#57 AC-4）改由游标接口翻页拉全验证。
  assert.ok(parts.dynamic.conversations.length <= 60, `快照应瘦身，实际 ${parts.dynamic.conversations.length}`);
  assert.equal(parts.dynamic.convCoverage.total, 1205, "coverage 应报全量总数");
  const { queryConversationSummaries } = await import("../src/box-snapshot.mjs");
  const seen = [];
  let cursor = null;
  for (;;) {
    const page = await queryConversationSummaries(harness, { limit: 500, cursor });
    seen.push(...page.conversations.map((item) => item.id));
    if (page.nextCursor === null) break;
    cursor = page.nextCursor;
  }
  assert.equal(new Set(seen).size, 1205, "游标翻页应拉全 1205 条（扫描不截断）");
});

test("dynamic 状态随 LiveDoc 跃迁及时反映，静态裁剪不影响（AC-5）", async () => {
  const harness = fakeHarness({
    count: 2,
    metas: { 2: { project: "demo", actorType: "agent", actorName: "web", agentPath: "web" } },
    lives: { 2: { run: { id: "r1" }, tools: [{ status: "running" }] } },
  });
  const parts = await boxSnapshotParts(harness);
  assert.equal(parts.dynamic.conversations.find((item) => item.id === "1").status, "idle");
  assert.equal(parts.dynamic.conversations.find((item) => item.id === "2").status, "running");
  assert.deepEqual(Object.keys(parts.dynamic.agentsStatus.demo.web ?? {}), ["status", "conversationId", "conversationIds"]);
  assert.equal(parts.dynamic.agentsStatus.demo.web.status, "running");
});

test("boxSnapshot 兼容包装：旧字段布局 + staticVersions（/api/state 语义不变）", async () => {
  const harness = fakeHarness({ count: 3 });
  const snapshot = await boxSnapshot(harness);
  for (const field of [
    "conversations", "taskGraph", "model", "hasKey", "projects", "metaProject", "metaDir",
    "agentsStatus", "assistantStatus", "agentsByProject", "assistantByProject", "projectIcons",
    "schedulesByProject", "availableTools", "toolCatalog", "mcpCatalog",
    "staticVersions",
  ]) {
    assert.ok(field in snapshot, `快照应包含字段 ${field}`);
  }
  assert.equal(snapshot.conversations.length, 3);
  assert.deepEqual(Object.keys(snapshot.staticVersions).sort(),
    ["agents", "assistants", "icons", "schedules", "tools"]);
});