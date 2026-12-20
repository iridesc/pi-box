// 票 #59 AC-6：旧注册表数据（v1，一名一会话）在真 durable 库里升级读取后语义不变。
// 通过真实 harness + sqlite 写入一条 v1 形态的 pibox.subagents 文档，再经 tx.doc 读回。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-subagent-migrate-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
// 票 #156：createHarness 会执行旧文件导入迁移 —— 显式隔离项目/元项目目录。
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
await mkdir(join(root, "meta"), { recursive: true });
process.env.PI_BOX_USER_SKILLS_DIR = join(root, "skills-user");
process.env.PI_BOX_BUILTIN_SKILLS_DIR = join(root, "skills-builtin");
process.env.PI_BOX_MCP_CONFIG = join(root, "mcp.json");
await mkdir(process.env.PI_BOX_WORKSPACE, { recursive: true });

const { initProvider } = await import("../src/model.mjs");
const { createHarness } = await import("../src/harness.mjs");
const { Subagents, currentSessionOf, allSessionsOf } = await import("../src/subagent-extension.mjs");
const { openNodeSqliteDatabase } = await import("@earendil-works/pi-durable/storage/sqlite/node");

test.after(async () => { await rm(root, { recursive: true, force: true }); });

test("AC-6：v1 注册表（一名一会话）在真 durable 库里读回后语义不变，已回流去重记录保留", async () => {
  await initProvider();
  const first = await createHarness();
  const rootId = (await first.harness.root(first.context)).id;
  // 先用新结构写一次，拿到该会话 Subagents 文档行（id/revision 结构固定）。
  await first.harness.commit(async (tx) => {
    const state = await tx.doc(Subagents, rootId);
    state.agents.web = { path: "lead/web", current: 201, sessions: { 201: { conversationId: 201, reported: [] } } };
  }, first.context);
  await first.harness.close(first.context);
  await first.mcpBridge.close();

  // 把这条文档改写成 v1 形态（version 1）：一名一会话。
  const db = await openNodeSqliteDatabase(join(process.env.PI_BOXD_DATA_DIR, "session.sqlite"));
  const docRow = await db.get("SELECT id FROM documents WHERE kind = ?", "pibox.subagents");
  const v1Value = {
    agents: { web: { conversationId: 58, reported: ["旧答案一", "旧答案二"], path: "lead/web" } },
    reporters: { 901: 901 },
  };
  await db.run("UPDATE document_revisions SET version = 1, content = ? WHERE document_id = ? AND kind = 'base'", JSON.stringify(v1Value), docRow.id);
  // 清掉 base 之后的 delta（若写第二次产生了 delta）。
  await db.run("DELETE FROM document_revisions WHERE document_id = ? AND kind = 'delta'", docRow.id);
  await db.close();

  // 重新打开 harness，经 tx.doc 读回：durable 的 migrate 把 v1 升级为 v2。
  const second = await createHarness();
  try {
    second.harness.resume();
    let migrated;
    await second.harness.commit(async (tx) => {
      const state = await tx.doc(Subagents, rootId);
      // tx 里的文档是 tracker 代理，只能在 commit 内读：拷成普通对象。
      migrated = JSON.parse(JSON.stringify({
        agents: Object.fromEntries(Object.entries(state.agents).map(([name, entry]) => [name, {
          path: entry.path,
          current: entry.current,
          sessions: Object.fromEntries(Object.entries(entry.sessions ?? {}).map(([id, session]) => [id, {
            conversationId: session.conversationId,
            reported: [...(session.reported ?? [])],
          }])),
        }])),
        reporters: { ...state.reporters },
      }));
    }, second.context);
    assert.deepEqual(migrated.agents.web.sessions["58"].conversationId, 58);
    assert.deepEqual(migrated.agents.web.sessions["58"].reported, ["旧答案一", "旧答案二"], "旧去重记录不丢");
    assert.equal(migrated.agents.web.current, 58, "既有 Agent 仍沿用原会话");
    assert.equal(migrated.agents.web.path, "lead/web", "归属路径不丢");
    assert.deepEqual(migrated.reporters, { 901: 901 });
    // 语义读取一致：当前会话就是旧会话，全部会话只有一个。
    assert.equal(currentSessionOf(migrated.agents.web).conversationId, 58);
    assert.deepEqual(allSessionsOf(migrated.agents.web).map((s) => s.conversationId), [58]);
  } finally {
    await second.harness.close(second.context);
    await second.mcpBridge.close();
  }
});
