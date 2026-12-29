// Agent 定义数据库存储层的模块级与迁移回归测试（票 #155，spec #153 expand 第一片）。
// 全部在临时 DATA_DIR 沙箱内运行（pi-box-runtime-guard 规程）：
// 迁移测试会删除旧 .md 文件，PROJECTS_DIR / META_DIR 全部指向临时目录，
// 绝不触碰任何真实 / 生产 .pi/agents 目录与生产数据目录。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm, stat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-defstore-test-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOX_USER_SKILLS_DIR = join(root, "skills-user");
process.env.PI_BOX_BUILTIN_SKILLS_DIR = join(root, "skills-builtin");
process.env.PI_BOX_MCP_CONFIG = join(root, "mcp.json");
process.env.PI_BOX_SANDBOX_DIR = join(root, "sandboxes");
await mkdir(join(root, "workspace"), { recursive: true });
await mkdir(join(root, "meta"), { recursive: true });
await writeFile(join(root, "mcp.json"), JSON.stringify({ mcpServers: {} }));

// 隔离断言：数据目录绝不允许指向生产目录（迁移会删文件，必须双重确认）。
if (process.env.PI_BOXD_DATA_DIR.includes("/home/agent/.pi-boxd")
    || !process.env.PI_BOXD_DATA_DIR.startsWith(tmpdir())) {
  console.error("DATA_DIR 未隔离，拒绝执行");
  process.exit(1);
}

const { initProvider } = await import("../src/model.mjs");
const { createHarness } = await import("../src/harness.mjs");
const {
  AgentDefs,
  AGENT_DEFS_KIND,
  ASSISTANT_RESERVED_NAME,
  agentDefKey,
  splitAgentDefKey,
  initAgentDefStore,
  createAgentDef,
  getAgentDef,
  getAgentDefRecord,
  snapshotAgentDefAsOf,
  updateAgentDef,
  rollbackAgentDef,
  deleteAgentDef,
  renameAgentSubtree,
  listAgentDefKeys,
  migrateAgentDefinitionsFromFileLayer,
} = await import("../src/agent-def-store.mjs");

await initProvider();
const { harness, context, mcpBridge } = await createHarness();
harness.resume();
initAgentDefStore({ harness, context });

test.after(async () => {
  await harness.close(context).catch(() => {});
  await mcpBridge.close().catch(() => {});
  await rm(root, { recursive: true, force: true });
});

// ── AC-1：文档族形态与 key 设计 ────────────────────────────────────────

test("AC-1 文档族 pibox.agent-defs：version 1、session scope、family", () => {
  const def = AgentDefs.definition;
  assert.equal(def.kind, "pibox.agent-defs");
  assert.equal(AGENT_DEFS_KIND, "pibox.agent-defs");
  assert.equal(def.version, 1);
  assert.equal(def.scope, "session");
  assert.equal(def.family, true);
});

test("AC-1 key 形态：<项目>/<agentPath>、meta/<agentPath>、保留 key @assistant", () => {
  assert.equal(agentDefKey("proj", "research"), "proj/research");
  assert.equal(agentDefKey("proj", "research/web"), "proj/research/web");
  assert.equal(agentDefKey("meta", "admin"), "meta/admin");
  // 助理保留 key
  assert.equal(agentDefKey("proj", null), "proj/@assistant");
  assert.equal(agentDefKey("meta"), `meta/${ASSISTANT_RESERVED_NAME}`);
  // `@` 不是合法 Agent 名字符：用户无法创建与保留 key 冲突的定义
  assert.throws(() => agentDefKey("proj", "@assistant"), /Invalid/);
  assert.throws(() => agentDefKey("proj", "../escape"), /Invalid|escape/);
  // 往返一致
  assert.deepEqual(splitAgentDefKey("proj/research/web"), { projectName: "proj", agentPath: "research/web" });
  assert.deepEqual(splitAgentDefKey("meta/@assistant"), { projectName: "meta", agentPath: null });
});

// ── AC-2：创建 / 读取 / 更新 / 删除 / 改名 + revision 历史 ─────────────

test("AC-2 创建与读取：定义入库、字段完整、助理保留 key 可读写", async () => {
  const created = await createAgentDef("crud", "research/web", {
    icon: "🔬",
    model: null,
    tools: ["read", "bash"],
    instructions: "第一版提示词",
    sessionMode: "new",
    heredity: ["约定A", "约定B"],
  }, { at: 1000 });
  assert.equal(created.instructions, "第一版提示词");
  assert.deepEqual(created.tools, ["read", "bash"]);
  assert.equal(created.sessionMode, "new");
  assert.deepEqual(created.heredity, ["约定A", "约定B"]);
  assert.equal(created.locked, false);

  const record = await getAgentDefRecord("crud", "research/web");
  assert.equal(record.key, "crud/research/web");
  const loaded = await getAgentDef("crud", "research/web");
  assert.equal(loaded.instructions, "第一版提示词");
  assert.deepEqual(loaded.heredity, ["约定A", "约定B"]);

  // 助理保留 key：读取与创建
  assert.equal(await getAgentDef("crud", null), null);
  await createAgentDef("crud", null, { instructions: "助理提示词", tools: ["read"] }, { at: 1001 });
  const assistant = await getAgentDef("crud", null);
  assert.equal(assistant.instructions, "助理提示词");

  // 已存在时创建报错（不覆盖）
  await assert.rejects(
    () => createAgentDef("crud", "research/web", { instructions: "覆盖" }),
    /already exists/,
  );
  assert.equal((await getAgentDef("crud", "research/web")).instructions, "第一版提示词");
});

test("AC-2 更新留 revision：部分更新保留未传字段，snapshotAsOf 按时间点回读旧值", async () => {
  await createAgentDef("hist", "agent-a", {
    tools: ["read"], instructions: "v1", model: null,
  }, { at: 100 });
  await updateAgentDef("hist", "agent-a", { instructions: "v2" }, { at: 200 });
  await updateAgentDef("hist", "agent-a", { tools: ["read", "bash"] }, { at: 300 });

  // 当前值：v2 + 新 tools（部分更新保留未传字段）
  const current = await getAgentDef("hist", "agent-a");
  assert.equal(current.instructions, "v2");
  assert.deepEqual(current.tools, ["read", "bash"]);

  // 时间点回读
  assert.equal((await snapshotAgentDefAsOf("hist", "agent-a", 150)).instructions, "v1");
  assert.equal((await snapshotAgentDefAsOf("hist", "agent-a", 250)).instructions, "v2");
  assert.deepEqual((await snapshotAgentDefAsOf("hist", "agent-a", 250)).tools, ["read"]);
  assert.equal((await snapshotAgentDefAsOf("hist", "agent-a", 300)).instructions, "v2");
  // 早于第一条修订
  assert.equal(await snapshotAgentDefAsOf("hist", "agent-a", 50), null);
  // 不存在的定义
  assert.equal(await snapshotAgentDefAsOf("hist", "nope", 300), null);

  // 回滚：把 t=150 时刻的定义写回为新修订（留痕）
  const rolled = await rollbackAgentDef("hist", "agent-a", 150, { now: 400 });
  assert.equal(rolled.instructions, "v1");
  assert.deepEqual(rolled.tools, ["read"], "回滚 = 把 t=150 的完整快照写回为新修订");
  // 回滚本身也留痕
  assert.equal((await snapshotAgentDefAsOf("hist", "agent-a", 350)).instructions, "v2");
});

test("AC-2 更新/删除的存在性与保留 key 约束", async () => {
  await assert.rejects(() => updateAgentDef("hist", "missing", { instructions: "x" }), /not found/);
  // 助理保留 key 不可删除
  await createAgentDef("hist", null, { instructions: "助理" }, { at: 10 });
  await assert.rejects(() => deleteAgentDef("hist", null), /reserved key/);
  // 删除不存在的定义 = 成功（与文件时代「不存在也算成功」一致）
  assert.deepEqual(await deleteAgentDef("hist", "nope"), []);
});

// ── AC-3 / AC-4：首次启动导入迁移 + 幂等 ──────────────────────────────

const LEGACY_ASSISTANT_MD = `---
icon: 🤖
tools: [read, bash]
spawnSession: new
---

遗留项目助理提示词
`;
const LEGACY_AGENT_MD = `---
model: anthropic/claude-x
tools: [read]
agents: [worker]
locked: true
---

遗留直属 Agent
`;
const LEGACY_NESTED_MD = `---
tools: [read]
---

嵌套 Agent 正文
`;

test("AC-3 迁移：扫描旧文件导入数据库，全部导入成功后删除旧文件", async () => {
  const legacy = join(root, "workspace", "legacy");
  await mkdir(join(legacy, ".pi", "agents", "research"), { recursive: true });
  await mkdir(join(root, "meta", "agents"), { recursive: true });
  await writeFile(join(legacy, ".pi", "assistant.md"), LEGACY_ASSISTANT_MD);
  await writeFile(join(legacy, ".pi", "agents", "research.md"), LEGACY_AGENT_MD);
  await writeFile(join(legacy, ".pi", "agents", "research", "web.md"), LEGACY_NESTED_MD);
  await writeFile(join(root, "meta", "assistant.md"), LEGACY_ASSISTANT_MD);
  await writeFile(join(root, "meta", "agents", "admin.md"), LEGACY_AGENT_MD);

  const result = await migrateAgentDefinitionsFromFileLayer({ at: 9000 });
  assert.deepEqual(result.imported.sort(), [
    "legacy/@assistant",
    "legacy/research",
    "legacy/research/web",
    "meta/@assistant",
    "meta/admin",
  ].sort());
  assert.deepEqual(result.skipped, []);
  assert.equal(result.deletedFiles, 5);

  // 数据库内容正确（frontmatter 全量入库）
  const assistant = await getAgentDef("legacy", null);
  assert.equal(assistant.instructions, "遗留项目助理提示词");
  assert.equal(assistant.icon, "🤖");
  assert.deepEqual(assistant.tools, ["read", "bash"]);
  // 票 #284：旧配置残留的 spawnSession 键静默忽略（不报错、不入库）
  assert.equal(assistant.spawnSession, undefined, "spawnSession 已删除，迁移后不保留");

  const research = await getAgentDef("legacy", "research");
  assert.equal(research.model, "anthropic/claude-x");
  assert.deepEqual(research.agents, ["worker"]);
  assert.equal(research.locked, true);

  const web = await getAgentDef("legacy", "research/web");
  assert.equal(web.instructions, "嵌套 Agent 正文");

  const metaAdmin = await getAgentDef("meta", "admin");
  assert.equal(metaAdmin.instructions, "遗留直属 Agent");

  // 旧文件全部删除
  for (const file of [
    join(legacy, ".pi", "assistant.md"),
    join(legacy, ".pi", "agents", "research.md"),
    join(legacy, ".pi", "agents", "research", "web.md"),
    join(root, "meta", "assistant.md"),
    join(root, "meta", "agents", "admin.md"),
  ]) {
    await assert.rejects(() => stat(file), { code: "ENOENT" }, `旧文件应已删除：${file}`);
  }
});

test("AC-3 迁移失败回滚：导入事务失败 → 抛出且旧文件一个都不删（原子语义）", async () => {
  const legacy = join(root, "workspace", "atomic");
  await mkdir(join(legacy, ".pi", "agents"), { recursive: true });
  await writeFile(join(legacy, ".pi", "assistant.md"), LEGACY_ASSISTANT_MD);
  await writeFile(join(legacy, ".pi", "agents", "worker.md"), LEGACY_NESTED_MD);

  // 注入 commit 失败：导入事务抛错时，迁移必须整体失败且不删任何旧文件。
  const failingHarness = new Proxy(harness, {
    get(target, prop) {
      if (prop === "commit") {
        return async () => {
          throw new Error("模拟存储层写入失败");
        };
      }
      const value = target[prop];
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  initAgentDefStore({ harness: failingHarness, context });
  try {
    await assert.rejects(
      () => migrateAgentDefinitionsFromFileLayer({ at: 9600 }),
      /模拟存储层写入失败/,
    );
  } finally {
    initAgentDefStore({ harness, context });
  }

  // 旧文件完好无损（「全部导入成功后才删除」）
  for (const file of [
    join(legacy, ".pi", "assistant.md"),
    join(legacy, ".pi", "agents", "worker.md"),
  ]) {
    await stat(file);
  }
  // 数据库里没有任何本次迁移的写入
  assert.equal(await getAgentDef("atomic", null), null);
  assert.equal(await getAgentDef("atomic", "worker"), null);

  // 恢复后重跑成功（失败不留半提交状态）
  const result = await migrateAgentDefinitionsFromFileLayer({ at: 9700 });
  assert.deepEqual(result.imported.sort(), ["atomic/@assistant", "atomic/worker"]);
  assert.equal(result.deletedFiles, 2);
});

test("AC-4 迁移幂等：已存在的定义不重复导入、不覆盖；残留旧文件只清理", async () => {
  // 数据库里已有 legacy/research，且被人工编辑过
  await updateAgentDef("legacy", "research", { instructions: "数据库里的新版本" }, { at: 9500 });
  // 残留旧文件（例如上次导入后删除失败）
  const legacyFile = join(root, "workspace", "legacy", ".pi", "agents", "research.md");
  await writeFile(legacyFile, LEGACY_AGENT_MD);

  const result = await migrateAgentDefinitionsFromFileLayer({ at: 9900 });
  assert.deepEqual(result.imported, [], "已存在的 key 不重复导入");
  assert.deepEqual(result.skipped, ["legacy/research"]);
  assert.equal(result.deletedFiles, 1, "已存在 key 对应的残留旧文件被清理");

  // 没有被旧文件覆盖
  const research = await getAgentDef("legacy", "research");
  assert.equal(research.instructions, "数据库里的新版本");
  // 历史保留：迁移前的人工编辑修订仍在
  const record = await getAgentDefRecord("legacy", "research");
  assert.ok(record.revisions.length >= 2);

  // 再跑一次：无文件、无变化
  const again = await migrateAgentDefinitionsFromFileLayer({ at: 9999 });
  assert.deepEqual(again.imported, []);
  assert.deepEqual(again.skipped, []);
  assert.equal(again.deletedFiles, 0);
});

// ── AC-5：改名/删除的引用迁移与失败回滚（数据库形态等价语义） ─────────

test("AC-5 改名下整棵子树搬家、revision 历史保留、引用迁移在同一事务内执行", async () => {
  await createAgentDef("rt", "alpha", { instructions: "A-v1" }, { at: 10 });
  await updateAgentDef("rt", "alpha", { instructions: "A-v2" }, { at: 20 });
  await createAgentDef("rt", "alpha/beta", { instructions: "B" }, { at: 30 });
  await createAgentDef("rt", "alpha/beta/gamma", { instructions: "C" }, { at: 40 });

  const calls = [];
  const result = await renameAgentSubtree("rt", "alpha", "zeta", {
    migrateReferences: async (tx, { projectName, from, to }) => {
      calls.push({ projectName, from, to, hasTx: typeof tx?.doc === "function" });
    },
  });
  assert.equal(result, "zeta");
  assert.deepEqual(calls, [{ projectName: "rt", from: "alpha", to: "zeta", hasTx: true }],
    "引用迁移回调收到事务句柄，与子树搬家在同一 commit 内");

  assert.equal((await getAgentDef("rt", "zeta")).instructions, "A-v2");
  assert.equal((await getAgentDef("rt", "zeta/beta")).instructions, "B");
  assert.equal((await getAgentDef("rt", "zeta/beta/gamma")).instructions, "C");
  assert.equal(await getAgentDef("rt", "alpha"), null);
  assert.equal(await getAgentDef("rt", "alpha/beta"), null);

  // revision 历史原样保留（时间点回读仍可用）
  assert.equal((await snapshotAgentDefAsOf("rt", "zeta", 15)).instructions, "A-v1");
  assert.equal((await snapshotAgentDefAsOf("rt", "zeta", 25)).instructions, "A-v2");
});

test("AC-5 改名失败回滚：引用迁移抛错 → 子树与引用都保持原状（无半提交）", async () => {
  await createAgentDef("rb", "team", { instructions: "T" }, { at: 10 });
  await createAgentDef("rb", "team/lead", { instructions: "L" }, { at: 20 });

  await assert.rejects(
    () => renameAgentSubtree("rb", "team", "squad", {
      migrateReferences: async () => {
        throw new Error("模拟引用迁移失败");
      },
    }),
    /模拟引用迁移失败/,
  );

  // 回滚等价：旧路径完好，新路径不存在
  assert.equal((await getAgentDef("rb", "team")).instructions, "T");
  assert.equal((await getAgentDef("rb", "team/lead")).instructions, "L");
  assert.equal(await getAgentDef("rb", "squad"), null);
  assert.equal(await getAgentDef("rb", "squad/lead"), null);
});

test("AC-5 改名的拒绝语义：目标已存在 / 移到自己后代之下 / 源不存在", async () => {
  await createAgentDef("rj", "one", { instructions: "1" }, { at: 10 });
  await createAgentDef("rj", "two", { instructions: "2" }, { at: 20 });

  await assert.rejects(() => renameAgentSubtree("rj", "one", "two"), /already exists at the target location/);
  await assert.rejects(() => renameAgentSubtree("rj", "one", "one/child"), /under itself or its own descendant/);
  await assert.rejects(() => renameAgentSubtree("rj", "ghost", "x"), /not found/);
  // 同名改名 = 无操作
  assert.equal(await renameAgentSubtree("rj", "one", "one"), "one");
});

test("AC-5 删除：子树内有 locked 定义则整次拒绝；无 locked 时整棵子树删除", async () => {
  await createAgentDef("dl", "root-a", { instructions: "A" }, { at: 10 });
  await createAgentDef("dl", "root-a/mid", { instructions: "M" }, { at: 20 });
  await createAgentDef("dl", "root-a/mid/leaf", { instructions: "L", locked: true }, { at: 30 });
  await createAgentDef("dl", "other", { instructions: "O" }, { at: 40 });

  await assert.rejects(() => deleteAgentDef("dl", "root-a"), /locked agents/);
  // 拒绝后什么都没删
  assert.equal((await getAgentDef("dl", "root-a")).instructions, "A");
  assert.equal((await getAgentDef("dl", "root-a/mid/leaf")).instructions, "L");

  // 解锁后整棵子树删除，兄弟定义不受影响
  await updateAgentDef("dl", "root-a/mid/leaf", { locked: false }, { at: 50 });
  const deleted = await deleteAgentDef("dl", "root-a");
  assert.deepEqual(deleted.sort(), ["root-a", "root-a/mid", "root-a/mid/leaf"]);
  assert.equal(await getAgentDef("dl", "root-a"), null);
  assert.equal(await getAgentDef("dl", "root-a/mid"), null);
  assert.equal((await getAgentDef("dl", "other")).instructions, "O");

  // key 枚举反映删除结果
  const keys = await listAgentDefKeys("dl");
  assert.deepEqual(keys, ["dl/other"]);
});