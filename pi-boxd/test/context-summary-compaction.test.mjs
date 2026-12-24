// 票 #114（父 spec #109）AC-2 / AC-3：/api/context 的上下文占用摘要要透出该会话的压缩配置
// （summary.compaction），让前端颜色阈值与后端换算同一份 token 数，而不是前端硬编码 0.8/0.95。
//
// 覆盖：
// - AC-3：会话 configure 写入 compaction（#112）→ conversationContextSummary 原样透出
//         { enabled, reserveTokens, backgroundTokens }（durable 换算后的 token 数）；
//         与 resolveCompactionSettings（#111）同一份百分比换算。
// - AC-2：未配置压缩 / 仅 enabled:false 的会话 → compaction.enabled=false（前端回落原有 80/95 语义）。
// - AC-2：压缩失败 → failure 透出（前端红 + 建议样式）。
//
// 隔离：全部数据目录 / MCP 配置指向 mkdtemp 临时目录（不碰生产 /home/agent/.pi-boxd、不监听端口）。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-context-compaction-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
process.env.PI_BOX_USER_SKILLS_DIR = join(root, "skills-user");
process.env.PI_BOX_BUILTIN_SKILLS_DIR = join(root, "skills-builtin");
process.env.PI_BOX_MCP_CONFIG = join(root, "mcp.json");
await mkdir(process.env.PI_BOX_WORKSPACE, { recursive: true });
await mkdir(process.env.PI_BOX_META_DIR, { recursive: true });
await writeFile(process.env.PI_BOX_MCP_CONFIG, JSON.stringify({ mcpServers: {} }));

// 强制隔离断言：任何路径落在生产数据目录内都拒绝执行（pi-box-runtime-guard）。
if (process.env.PI_BOXD_DATA_DIR.includes("/home/agent/.pi-boxd")) {
  throw new Error("测试拒绝使用生产数据目录 /home/agent/.pi-boxd");
}

const { initProvider } = await import("../src/model.mjs");
const { saveAssistantFile, resolveCompactionSettings } = await import("../src/agents.mjs");
const { createHarness } = await import("../src/harness.mjs");
const { conversationContextSummary } = await import("../src/box-snapshot.mjs");
const { createProjectConversation, ensureProjectConversation } = await import("../src/project-conversation.mjs");

const { AgentDoc } = await import("@earendil-works/pi-durable");

// 初始化：空 config 下 initProvider 会装 faux provider（faux-1 窗口 128000）。
await initProvider();
const { harness, context, mcpBridge } = await createHarness();

test.after(async () => {
  try { await harness.close(context); } catch { /* 已关闭 */ }
  try { await mcpBridge.close(); } catch { /* 已关闭 */ }
  await rm(root, { recursive: true, force: true });
});

const PROJECT = "context-compaction-test";
await mkdir(join(process.env.PI_BOX_WORKSPACE, PROJECT), { recursive: true });

/** 扫出符合元数据条件的会话 id。 */
async function conversationsOf(predicate) {
  const { items } = await harness.commit((tx) => tx.scanConversations({}, 1000, undefined), context);
  const out = [];
  for (const rec of items) {
    const meta = await harness.snapshot((await import("../src/conversation-meta.mjs")).ConversationMeta, rec.id, context);
    if (predicate(meta ?? {}, rec)) out.push(rec.id);
  }
  return out;
}

test("AC-3：会话启用了自动压缩 → /api/context 摘要透出该会话的 compaction（与后端换算同一份）", async () => {
  const compaction = { enabled: true, threshold: 80, backgroundStart: 60, keepRatio: 25 };
  await saveAssistantFile(PROJECT, {
    model: "faux/faux-1",
    tools: ["read"], mcps: [], agents: [],
    compaction,
    instructions: "助理PROMPT",
  });
  await createProjectConversation(harness, PROJECT, context);
  const [mainId] = await conversationsOf((meta) => meta.project === PROJECT && meta.actorType === "assistant" && meta.source === "main");
  assert.ok(mainId, "应有项目主会话");

  const agentState = await harness.snapshot(AgentDoc, mainId, context);
  // 换算：#111 那个函数算出来的 token 数（窗口 128000：reserve 25600、keep 32000、background 25600）
  assert.deepEqual(agentState.compaction, resolveCompactionSettings({ compaction }, 128000));
  assert.deepEqual(agentState.compaction, {
    enabled: true, reserveTokens: 25600, keepRecentTokens: 32000, backgroundTokens: 25600,
  });

  const conversation = await harness.conversation(mainId, context);
  const summary = await conversationContextSummary(harness, conversation);
  // AC-3：摘要里透出的阈值就是会话持久化的那一份（前端不另算百分比）。
  assert.deepEqual(summary.compaction, { enabled: true, reserveTokens: 25600, backgroundTokens: 25600 });
  // 换算回 ratio 阈值：黄 = 后台起点 = (128000 − 25600 − 25600)/128000 = 0.6；红 = 阻塞阈值 = 0.8。
  assert.ok(Math.abs((summary.contextWindow - summary.compaction.reserveTokens - summary.compaction.backgroundTokens) / summary.contextWindow - 0.6) < 1e-9);
  assert.ok(Math.abs((summary.contextWindow - summary.compaction.reserveTokens) / summary.contextWindow - 0.8) < 1e-9);
});

test("AC-2：未声明压缩的会话 → 默认开启（票 #530），摘要透出默认换算阈值", async () => {
  const PLAIN = "context-compaction-plain";
  await mkdir(join(process.env.PI_BOX_WORKSPACE, PLAIN), { recursive: true });
  await saveAssistantFile(PLAIN, {
    model: "faux/faux-1",
    tools: ["read"], mcps: [], agents: [],
    instructions: "未声明压缩的助理",
  });
  await createProjectConversation(harness, PLAIN, context);
  const [mainId] = await conversationsOf((meta) => meta.project === PLAIN && meta.actorType === "assistant" && meta.source === "main");
  assert.ok(mainId, "应有项目主会话");
  const agentState = await harness.snapshot(AgentDoc, mainId, context);
  // 默认开（票 #530）：未声明 → 按默认 90/80/30 换算写入（#112 的接线不变，只是默认值翻了）。
  assert.deepEqual(agentState.compaction, {
    enabled: true, reserveTokens: 12800, keepRecentTokens: 38400, backgroundTokens: 12800,
  }, "默认开：未声明压缩 → 会话写入默认换算");

  const conversation = await harness.conversation(mainId, context);
  const summary = await conversationContextSummary(harness, conversation);
  assert.deepEqual(summary.compaction, { enabled: true, reserveTokens: 12800, backgroundTokens: 12800 });
  // 占用摘要其它字段不受影响
  assert.equal(typeof summary.ratio, "number");
  assert.deepEqual(summary.compactions, []);
  assert.equal(summary.failure, null);
});

test("AC-2：会话开启自动压缩但后关掉（enabled:false + 既有 token 字段）→ 摘要仍判为未开启", async () => {
  // durable 的 CompactionSettings 允许 enabled:false 的同时留着 reserveTokens 等数字
  const [mainId] = await conversationsOf((meta) => meta.project === PROJECT && meta.actorType === "assistant" && meta.source === "main");
  const conversation = await harness.conversation(mainId, context);
  await conversation.configure({ compaction: { enabled: false, reserveTokens: 25600, keepRecentTokens: 32000, backgroundTokens: 25600 } }, context);
  const summary = await conversationContextSummary(harness, conversation);
  assert.deepEqual(summary.compaction, { enabled: false, reserveTokens: null, backgroundTokens: null });
});
