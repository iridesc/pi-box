// 票 #552 AC-5：hold 的防死循环兜底——上层 Reporter 压住「已派发」回执后，
// 等待上限（PI_BOX_REPORTER_TIMEOUT_MS，这里调成 3s）到点仍无结论，
// 按「等待超时」文案回流，不无限挂起。
//
// 场景：助理 ← 打工仔 ← 长工（长工被放行前一直干活）。打工仔只答「已派发」回执，
// 上层 Reporter 判树压住；长工始终不回答 → deadline 到 → 助理收到等待超时。
//
// 隔离：数据目录/MCP 配置/工作区全部 mkdtemp 临时目录（pi-box-runtime-guard），
// 不碰生产 /home/agent/.pi-boxd、不监听端口。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-hold-timeout-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
process.env.PI_BOX_USER_SKILLS_DIR = join(root, "skills-user");
process.env.PI_BOX_BUILTIN_SKILLS_DIR = join(root, "skills-builtin");
process.env.PI_BOX_MCP_CONFIG = join(root, "mcp.json");
process.env.PI_BOX_FAUX_TOKENS_PER_SEC = "1000000";
// 等待上限调成 3s：hold 的兜底超时在秒级可观测。
process.env.PI_BOX_REPORTER_TIMEOUT_MS = "3000";
await mkdir(join(root, "workspace"), { recursive: true });
await mkdir(join(root, "meta"), { recursive: true });
await writeFile(join(root, "mcp.json"), JSON.stringify({ mcpServers: {} }));

// 强制隔离断言：任何路径落在生产数据目录内都拒绝执行。
if (process.env.PI_BOXD_DATA_DIR.includes("/home/agent/.pi-boxd")) {
  throw new Error("测试拒绝使用生产数据目录 /home/agent/.pi-boxd");
}

const { initProvider, getFaux } = await import("../src/model.mjs");
const { saveAgentFile, saveAssistantFile } = await import("../src/agents.mjs");
const { createHarness } = await import("../src/harness.mjs");
const { boxSnapshot } = await import("../src/box-snapshot.mjs");
const { loadAllDetailEntries } = await import("./helpers/load-all-detail-entries.mjs");
const { createProjectConversation } = await import("../src/project-conversation.mjs");
const { fauxAssistantMessage, fauxToolCall } = await import("@earendil-works/pi-ai/providers/faux");

const project = "hold-timeout";
await mkdir(join(root, "workspace", project), { recursive: true });
await initProvider();
const faux = getFaux();

// 长工永不回答：一直循环读不存在的文件（持续有活跃工作）。
function speakerText(context) {
  const system = context.messages.find((m) => m.role === "system");
  return Object.values(system?.sections ?? {}).join("\n");
}

faux.appendResponses(
  Array(400).fill((context) => {
    const sys = speakerText(context);
    const all = JSON.stringify(context.messages);
    if (sys.includes("你的身份：挂单处/长工")) {
      return fauxAssistantMessage([fauxToolCall("read", { path: "not-exist-552-t.txt" })], { stopReason: "toolUse" });
    }
    if (sys.includes("你的身份：挂单处\n")) {
      if (!all.includes('"action":"spawn"')) {
        return fauxAssistantMessage([fauxToolCall("subagent", { action: "spawn", title: "干活", name: "长工", message: "盯着", session: "reuse" })], { stopReason: "toolUse" });
      }
      // 只答「已派发」回执；上层压住后不再有新输入，deadline 兜底。
      return fauxAssistantMessage("已派给长工，等回流。");
    }
    if (sys.includes("助理PROMPT")) {
      if (!all.includes('"action":"spawn"')) {
        return fauxAssistantMessage([fauxToolCall("subagent", { action: "spawn", title: "干活", name: "挂单处", message: "接单", session: "reuse" })], { stopReason: "toolUse" });
      }
      return fauxAssistantMessage("已派给挂单处，等回流。");
    }
    throw new Error(`未知角色：${sys.slice(0, 80)}`);
  }),
);

let live = await createHarness();
const context = live.context;

await saveAssistantFile(project, { tools: ["read"], mcps: [], agents: [], instructions: "助理PROMPT-552" });
await saveAgentFile(project, "挂单处", "project", { tools: ["read", "subagent"], instructions: "挂单处PROMPT-552" });
await saveAgentFile(project, "长工", "project", { tools: ["read"], instructions: "长工PROMPT-552" }, "挂单处/长工");

/** 轮询探针直到返回非 undefined；超时判失败（带说明）。 */
async function waitFor(probe, message, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = await probe();
    if (found !== undefined) return found;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.fail(`超时（${timeoutMs}ms）：${message}`);
}

test("AC-5：hold 到等待上限仍无结论 → 按「等待超时」回流，不无限挂起", async () => {
  const { harness } = live;
  await createProjectConversation(harness, project, context);
  harness.resume();
  const snap = await boxSnapshot(harness);
  const top = snap.conversations.find((c) => c.project === project && !c.owner);
  assert.ok(top, "应有项目主会话");

  const conversation = await harness.conversation(top.id, context);
  const submission = await conversation.submit(
    { type: "input", content: "开始-552", whenBusy: "followUp" },
    context,
  );
  submission.wait(context).catch(() => {});

  const readTop = async () => JSON.stringify(await loadAllDetailEntries(harness, top.id, context));

  // deadline（投递 + 3s）到点：助理收到「等待超时」，且等的确实是挂单处。
  await waitFor(async () => {
    const text = await readTop();
    return text.includes("[Agent 挂单处 wait timed out (conversation #") ? true : undefined;
  }, "等待上限到点后，助理应收到挂单处的等待超时回流（AC-5）", 20_000);
});

test.after(async () => {
  await live.harness.close(context).catch(() => {});
  await live.mcpBridge.close().catch(() => {});
  await rm(root, { recursive: true, force: true }).catch(() => {});
});