// 会话扫描上限回归（票 #57 AC-4）：用真 Harness + 真 sqlite 验证
// 快照扫描不再有 1000 条静默上限——库里 1005 条会话时扫描不截断。
// 票 #167 后快照只带「活跃 + 最近 60 条」，扫描完整性改由游标接口
// /api/conversations/query 翻页拉全承载（同一扫描管线，同口径）。
// 隔离：临时 DATA_DIR / 工作区 / MCP 配置（同 durable.test.mjs 的做法）。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-snapshot-cap-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
process.env.PI_BOX_MCP_CONFIG = join(root, "mcp.json");
process.env.PI_BOX_USER_SKILLS_DIR = join(root, "skills-user");
process.env.PI_BOX_BUILTIN_SKILLS_DIR = join(root, "skills-builtin");
await mkdir(process.env.PI_BOX_WORKSPACE, { recursive: true });

const { initProvider } = await import("../src/model.mjs");
const { createHarness } = await import("../src/harness.mjs");
const { boxSnapshotParts, queryConversationSummaries } = await import("../src/box-snapshot.mjs");

test.after(async () => { await rm(root, { recursive: true, force: true }); });

test("1005 条会话扫描不截断：快照瘦身但 coverage 报全量，游标接口能拉全（旧实现会在 1000 条处静默截断）", async () => {
  await initProvider();
  const { harness, context } = await createHarness();
  try {
    const TOTAL = 1005;
    await harness.commit(async (tx) => {
      for (let index = 0; index < TOTAL; index += 1) {
        await tx.createConversation({ ownership: { kind: "ownerless" } });
      }
    }, context);
    const parts = await boxSnapshotParts(harness);
    // 票 #167：快照只带活跃 + 最近 60 条；总量由 convCoverage 如实上报。
    assert.ok(parts.dynamic.conversations.length <= 60,
      `快照应瘦身，实际 ${parts.dynamic.conversations.length}`);
    assert.equal(parts.dynamic.convCoverage.total, TOTAL, `coverage 应报全量 ${TOTAL}`);
    const ids = new Set(parts.dynamic.conversations.map((item) => item.id));
    assert.equal(ids.size, parts.dynamic.conversations.length, "会话 id 不应重复");
    // 扫描完整性（#57 AC-4 原意）：游标接口翻页拉全 1005 条，不重不漏。
    const seen = [];
    let cursor = null;
    for (;;) {
      const page = await queryConversationSummaries(harness, { limit: 500, cursor });
      seen.push(...page.conversations.map((item) => item.id));
      if (page.nextCursor === null) break;
      cursor = page.nextCursor;
    }
    assert.equal(new Set(seen).size, TOTAL, `游标接口应拉全 ${TOTAL} 条`);
  } finally {
    await harness.close(context);
  }
});