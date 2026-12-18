// 会话扫描上限回归（票 #57 AC-4）：用真 Harness + 真 sqlite 验证
// 快照扫描不再有 1000 条静默上限——库里 1005 条会话时快照包含全部 1005 条。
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
const { createHarness, boxSnapshotParts } = await import("../src/harness.mjs");

test.after(async () => { await rm(root, { recursive: true, force: true }); });

test("1005 条会话全部出现在快照里（旧实现会在 1000 条处静默截断）", async () => {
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
    assert.equal(parts.dynamic.conversations.length, TOTAL,
      `快照应包含全部 ${TOTAL} 条会话`);
    const ids = new Set(parts.dynamic.conversations.map((item) => item.id));
    assert.equal(ids.size, TOTAL, "会话 id 不应重复");
  } finally {
    await harness.close(context);
  }
});