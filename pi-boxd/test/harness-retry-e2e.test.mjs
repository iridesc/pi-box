// 票 #204（父 spec #202）端到端：真实 Harness + faux 模型，验证
// 「durable 全局重试已关 + pi-box 按 provider 配置重试」整条链路。
//
// 覆盖：
// - AC-1：harnessSettings() 显式 retry:{maxRetries:0}，且该 settings 真被传给
//         Harness.open —— 用持续可重试错误验证 durable 不叠加自己的 3 次重试
//         （若 durable 仍重试，faux 收到的请求数会是 1+配置N+3 以上）；
// - AC-2/AC-3/AC-4/AC-7：包装器按 config.json providers.faux.retry.maxRetries 执行：
//         可重试错误 N 次后成功 → 恰好 1+N 个请求；不可重试（鉴权）→ 只 1 个请求；
//         未配置时默认 8（用单测覆盖区间，这里只验证配置生效路径）。
//
// 隔离：数据目录/MCP 配置/工作区全部 mkdtemp 临时目录（pi-box-runtime-guard），
// 不碰生产 /home/agent/.pi-boxd、不监听端口。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-harness-retry-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
process.env.PI_BOX_USER_SKILLS_DIR = join(root, "skills-user");
process.env.PI_BOX_BUILTIN_SKILLS_DIR = join(root, "skills-builtin");
process.env.PI_BOX_MCP_CONFIG = join(root, "mcp.json");
process.env.PI_BOX_FAUX_TOKENS_PER_SEC = "1000000";
await mkdir(process.env.PI_BOX_WORKSPACE, { recursive: true });
await mkdir(process.env.PI_BOX_META_DIR, { recursive: true });
await writeFile(process.env.PI_BOX_MCP_CONFIG, JSON.stringify({ mcpServers: {} }));

// 强制隔离断言：任何路径落在生产数据目录内都拒绝执行。
if (process.env.PI_BOXD_DATA_DIR.includes("/home/agent/.pi-boxd")) {
  throw new Error("测试拒绝使用生产数据目录 /home/agent/.pi-boxd");
}

const { initProvider, getFaux } = await import("../src/model.mjs");
const { createHarness, harnessSettings } = await import("../src/harness.mjs");
const { saveConfig } = await import("../src/io.mjs");
const { fauxAssistantMessage } = await import("@earendil-works/pi-ai/providers/faux");

// 配置：faux 来源额外重试 2 次（保存即生效，测试期间不重启进程）。
await saveConfig({
  version: 4,
  defaultModel: { provider: "faux", modelId: "faux-1" },
  providers: { faux: { retry: { maxRetries: 2 } } },
});

await initProvider();
const faux = getFaux();

const { harness, context, mcpBridge } = await createHarness();

test.after(async () => {
  try { await harness.close(context); } catch { /* 已关闭 */ }
  try { await mcpBridge.close(); } catch { /* 已关闭 */ }
  await rm(root, { recursive: true, force: true });
});

let seq = 0;
/** 建一个一次性会话并跑一轮，返回提交结果与 faux 收到的请求数。 */
async function runOne() {
  seq += 1;
  const conv = await harness.createConversation(
    {
      ownership: { kind: "ownerless" },
      agent: {
        model: { provider: "faux", modelId: "faux-1" },
        instructions: `测试会话 ${seq}：重试链路验证。`,
        tools: [],
        cwd: process.env.PI_BOX_WORKSPACE,
      },
    },
    context,
  );
  const before = faux.state.callCount;
  const handle = await harness.conversation(conv.id, context);
  const submission = await handle.submit({ type: "input", content: "跑一轮" }, context);
  const settled = await submission.wait(context);
  return { status: settled.status, calls: faux.state.callCount - before };
}

test("AC-1：Harness.open 的 settings 显式 retry.maxRetries=0", () => {
  const settings = harnessSettings();
  assert.equal(settings.retry?.maxRetries, 0, "durable 全局重试必须显式关掉（默认是 3）");
  assert.equal(settings.compaction?.enabled, true, "自动压缩默认开启（票 #530）");
});

test("AC-2/AC-3/AC-8（端到端）：可重试错误 2 次后成功 → faux 恰好收到 3 个请求，运行完成", async () => {
  faux.setResponses([
    fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 overloaded, please retry" }),
    fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 overloaded, please retry" }),
    fauxAssistantMessage("成功了"),
  ]);
  const { status, calls } = await runOne();
  assert.equal(calls, 3, "1 次初始 + 2 次按配置重发");
  assert.equal(status, "done", "重试后运行应完成");
});

test("AC-1/AC-4（端到端）：持续可重试错误 → durable 不叠加自己的重试，请求数 = 1+配置(2)", async () => {
  // 若 durable 的全局重试还开着（默认 3），这里会看到远多于 3 个请求。
  faux.setResponses(
    Array(20).fill(fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 overloaded" })),
  );
  const { status, calls } = await runOne();
  assert.equal(calls, 3, "pi-box 重发 2 次后失败；durable 不得再自己重试");
  assert.notEqual(status, "done", "错误耗尽后运行应失败");
});

test("AC-4（端到端）：不可重试错误（鉴权）→ 只 1 个请求，立刻失败", async () => {
  faux.setResponses(
    Array(20).fill(fauxAssistantMessage("", { stopReason: "error", errorMessage: "invalid api key: 401 unauthorized" })),
  );
  const { status, calls } = await runOne();
  assert.equal(calls, 1, "鉴权类错误不重发");
  assert.notEqual(status, "done");
});