// 票 #547（来源 #537 follow-up）：手动压缩的保留量口径统一为按 keepRatio 比例计算，
// PI_BOX_COMPACT_KEEP_TOKENS 只作兜底。
//
// 覆盖（逐条对应 issue 的 AC）：
// - AC-1：/api/compact 的「上下文太短跳过」判断改用该会话实际生效的 keepRecentTokens
//         （窗口 × keepRatio，#112 已写入 AgentDoc.compaction），不再固定用全局 8000；
// - AC-2：跳过判断读的与自动压缩是同一份策略（AgentDoc.compaction），不再是两套口径；
// - AC-4：兜底链路仍生效——会话没有按 keepRatio 算出的值时，
//         PI_BOX_COMPACT_KEEP_TOKENS 生效，都没有时 8000。
//
// 隔离：全部数据目录 / MCP 配置指向 mkdtemp 临时目录（不碰生产 /home/agent/.pi-boxd、不监听端口）。
// 注意：所有 harness 操作都放在测试体内——test() 注册间隙若有顶层 await，
// 测试 runner 会在最后一个已注册测试结束时提前触发 test.after（会话被提前关闭）。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-manual-keep-"));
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
const { saveAssistantFile } = await import("../src/agents.mjs");
const { effectiveKeepRecentTokens } = await import("../src/agent-compaction.mjs");
const { createHarness } = await import("../src/harness.mjs");
const { createProjectConversation } = await import("../src/project-conversation.mjs");
const { buildExtraRoutes } = await import("../src/routes.mjs");

// 初始化：空 config 下 initProvider 会装 faux provider（faux-1 窗口 128000）。
await initProvider();
const { harness, context, mcpBridge } = await createHarness();

test.after(async () => {
  delete process.env.PI_BOX_COMPACT_KEEP_TOKENS;
  try { await harness.close(context); } catch { /* 已关闭 */ }
  try { await mcpBridge.close(); } catch { /* 已关闭 */ }
  await rm(root, { recursive: true, force: true });
});

// ── 单元：effectiveKeepRecentTokens 的口径（AC-1 / AC-4） ──────────────────

test("AC-1：按 keepRatio 换算出的 keepRecentTokens 优先（即使配了环境变量兜底也不用）", () => {
  // #112 写进 AgentDoc.compaction 的那份（窗口 128000 × 25% = 32000）。
  const policy = { enabled: true, reserveTokens: 25600, keepRecentTokens: 32000, backgroundTokens: 25600 };
  assert.equal(effectiveKeepRecentTokens(policy, {}), 32000);
  assert.equal(effectiveKeepRecentTokens(policy, { PI_BOX_COMPACT_KEEP_TOKENS: "999" }), 32000);
});

test("AC-4：没有按 keepRatio 算出的值 → 回落环境变量 PI_BOX_COMPACT_KEEP_TOKENS", () => {
  assert.equal(effectiveKeepRecentTokens(undefined, { PI_BOX_COMPACT_KEEP_TOKENS: "12345" }), 12345);
  // 会话压缩字段在但没有 keepRecentTokens（如只有 enabled:false）→ 同样兜底。
  assert.equal(effectiveKeepRecentTokens({ enabled: false }, { PI_BOX_COMPACT_KEEP_TOKENS: "12345" }), 12345);
  // 环境变量非法 → 继续兜底到 8000。
  assert.equal(effectiveKeepRecentTokens(undefined, { PI_BOX_COMPACT_KEEP_TOKENS: "abc" }), 8000);
});

test("AC-4：会话值与环境变量都不可得 → 兜底 8000", () => {
  assert.equal(effectiveKeepRecentTokens(undefined, {}), 8000);
  assert.equal(effectiveKeepRecentTokens({ keepRecentTokens: -1 }, {}), 8000);
});

// ── 路由：/api/compact 的跳过判断按会话生效值（AC-1 / AC-2 / AC-4） ────────

function mockRes() {
  return {
    status: null, body: "",
    writeHead(code) { this.status = code; return this; },
    end(chunk) { if (chunk !== undefined) this.body += chunk; return this; },
    setHeader() {},
  };
}

async function callCompact(routes, conversationId) {
  const res = mockRes();
  const req = {
    method: "POST",
    headers: {},
    async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify({ conversationId })); },
  };
  await routes["/api/compact"].handler(req, res);
  return { status: res.status, body: res.body ? JSON.parse(res.body) : null };
}

test("AC-1/AC-2：/api/compact 跳过判断用会话的 keepRecentTokens（窗口 × keepRatio），不是全局 8000", async () => {
  const PROJECT = "manual-keep-ratio";
  await mkdir(join(process.env.PI_BOX_WORKSPACE, PROJECT), { recursive: true });
  // keepRatio 25 @ 窗口 128000 → keep 32000（不是全局 8000）。
  await saveAssistantFile(PROJECT, {
    model: "faux/faux-1",
    tools: ["read"], mcps: [], agents: [],
    compaction: { enabled: true, threshold: 80, backgroundStart: 60, keepRatio: 25 },
    instructions: "助理PROMPT",
  });
  const conv = await createProjectConversation(harness, PROJECT, context);

  const routes = buildExtraRoutes(harness, context, null);
  const { status, body } = await callCompact(routes, String(conv.id));
  assert.equal(status, 200);
  assert.ok(body.skipped, `空上下文应跳过压缩，实际：${JSON.stringify(body)}`);
  assert.ok(body.skipped.includes("32000"), `保留窗口应是 128000 × 25% = 32000，实际：${body.skipped}`);
  assert.ok(!body.skipped.includes("8000"), `不应再出现全局 8000 口径：${body.skipped}`);
});

test("AC-4：会话没有压缩换算值时，/api/compact 兜底走 PI_BOX_COMPACT_KEEP_TOKENS，未配置则 8000", async () => {
  const PROJECT = "manual-keep-fallback";
  await mkdir(join(process.env.PI_BOX_WORKSPACE, PROJECT), { recursive: true });
  await saveAssistantFile(PROJECT, {
    model: "faux/faux-1",
    tools: ["read"], mcps: [], agents: [],
    instructions: "未声明压缩的助理",
  });
  const conv = await createProjectConversation(harness, PROJECT, context);
  // 模拟「没有按 keepRatio 算出值的会话」：清掉 AgentDoc.compaction（configure null = 删除字段）。
  const conversation = await harness.conversation(String(conv.id), context);
  await conversation.configure({ compaction: null }, context);

  const routes = buildExtraRoutes(harness, context, null);
  try {
    process.env.PI_BOX_COMPACT_KEEP_TOKENS = "12345";
    const withEnv = await callCompact(routes, String(conv.id));
    assert.equal(withEnv.status, 200);
    assert.ok(withEnv.body.skipped?.includes("12345"), `兜底应走环境变量 12345，实际：${JSON.stringify(withEnv.body)}`);
  } finally {
    delete process.env.PI_BOX_COMPACT_KEEP_TOKENS;
  }
  const withoutEnv = await callCompact(routes, String(conv.id));
  assert.equal(withoutEnv.status, 200);
  assert.ok(withoutEnv.body.skipped?.includes("8000"), `无环境变量时兜底 8000，实际：${JSON.stringify(withoutEnv.body)}`);
});