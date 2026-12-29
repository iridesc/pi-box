// 集成验证（票 #13）：端到端级联停止。
// 助理 → lead → worker；worker 缓慢流式回答期间，助理对 lead 发出 stop，
// 运行中的 worker 会话应被一并中止。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-stop-e2e-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
process.env.PI_BOX_USER_SKILLS_DIR = join(root, "skills-user");
process.env.PI_BOX_BUILTIN_SKILLS_DIR = join(root, "skills-builtin");
process.env.PI_BOX_MCP_CONFIG = join(root, "mcp.json");
// 故意放慢流式输出，让 worker 在我们发出 stop 时仍在运行。
process.env.PI_BOX_FAUX_TOKENS_PER_SEC = "10";
await mkdir(join(root, "workspace"), { recursive: true });
await mkdir(join(root, "meta"), { recursive: true });
await writeFile(join(root, "mcp.json"), JSON.stringify({ mcpServers: {} }));

const { initProvider, getFaux } = await import("../src/model.mjs");
const { saveAgentFile, saveAssistantFile } = await import("../src/agents.mjs");
const { createHarness } = await import("../src/harness.mjs");
const { boxSnapshot } = await import("../src/box-snapshot.mjs");
const { loadAllDetailEntries } = await import("./helpers/load-all-detail-entries.mjs");
const { fauxAssistantMessage, fauxToolCall } = await import("@earendil-works/pi-ai/providers/faux");

const project = "stop-e2e";
await mkdir(join(root, "workspace", project), { recursive: true });
// 票 #156：定义存储在数据库；种子写入之前先绑定存储层（createHarness 内部接线）。
await initProvider();
const { harness, context, mcpBridge } = await createHarness();
const { createProjectConversation, ensureProjectConversation } = await import("../src/project-conversation.mjs");


await saveAssistantFile(project, { tools: ["read"], mcps: [], agents: [], instructions: "助理PROMPT" });
await saveAgentFile(project, "lead", "project", { tools: ["read"], instructions: "第一层LEAD" });
await saveAgentFile(project, "worker", "project", { tools: ["read"], instructions: "第二层WORKER" }, "lead/worker");

const faux = getFaux();

function speakerOf(context) {
  const system = context.messages.find((m) => m.role === "system");
  const text = system?.sections?.instructions ?? "";
  const firstLine = text.replace(/<\/?instructions>/g, "").split("\n").map((line) => line.trim()).find(Boolean) ?? "";
  if (firstLine.startsWith("第二层WORKER")) return "worker";
  if (firstLine.startsWith("第一层LEAD")) return "lead";
  return "assistant";
}

faux.appendResponses(
  Array(30).fill((context) => {
    const who = speakerOf(context);
    const all = JSON.stringify(context.messages);
    const last = context.messages[context.messages.length - 1];
    const lastTool = last?.role === "toolResult" ? JSON.stringify(last.content) : "";
    const spawned = lastTool.includes("已启动") || lastTool.includes("已复用");
    if (who === "worker") return fauxAssistantMessage(`第二层长输出-${"内容".repeat(120)}-WORKER_END`);
    if (who === "lead") {
      if (spawned || lastTool.includes("已停止")) return fauxAssistantMessage("已派发给 worker，等待结果。");
      return fauxAssistantMessage(
        [fauxToolCall("subagent", { action: "spawn", title: "干活", name: "worker", message: "请干第二层的活", session: "new" })],
        { stopReason: "toolUse" },
      );
    }
    // 助理：第二次输入（含「停止任务」）→ 对 lead 发 stop
    if (all.includes("停止任务")) {
      if (lastTool.includes("已停止")) return fauxAssistantMessage("已停止完成");
      return fauxAssistantMessage(
        [fauxToolCall("subagent", { action: "stop", name: "lead" })],
        { stopReason: "toolUse" },
      );
    }
    if (spawned) return fauxAssistantMessage("已派发给 lead，等待结果。");
    return fauxAssistantMessage(
      [fauxToolCall("subagent", { action: "spawn", title: "干活", name: "lead", message: "请安排工作", session: "reuse" })],
      { stopReason: "toolUse" },
    );
  }),
);

test("端到端级联停止：停止 lead 时运行中的 worker 会话被一并中止", async () => {
  {
    await createProjectConversation(harness, project, context);
    harness.resume();
    const snap = await boxSnapshot(harness);
    const main = snap.conversations.find((c) => c.project === project && !c.owner);
    assert.ok(main);

    const conversation = await harness.conversation(main.id, context);
    const submission = await conversation.submit(
      { type: "input", content: "开始任务", whenBusy: "followUp" },
      context,
    );
    submission.wait(context).catch(() => {});

    // 等 lead 与 worker 都建出来，并且 worker 处于运行中（慢流式输出）。
    let workerRunning = false;
    for (let i = 0; i < 150; i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      const current = await boxSnapshot(harness);
      const worker = current.conversations.find((c) => c.agentPath === "lead/worker");
      if (worker?.status === "running") {
        workerRunning = true;
        break;
      }
    }
    assert.ok(workerRunning, "worker 应处于运行中（缓慢输出中）");

    // 助理发出停止指令 → subagent stop lead → 级联中止运行中的 worker。
    const stopSubmission = await conversation.submit(
      { type: "input", content: "停止任务", whenBusy: "followUp" },
      context,
    );
    stopSubmission.wait(context).catch(() => {});

    let assistantText = "";
    for (let i = 0; i < 150; i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      const entries = await loadAllDetailEntries(harness, main.id, context);
      assistantText = JSON.stringify(entries);
      if (assistantText.includes("已停止完成")) break;
    }
    assert.match(assistantText, /已停止 lead/);
    assert.match(assistantText, /已停止完成/);

    // worker 会话不再运行，也没有把完整的长输出写进历史。
    const after = await boxSnapshot(harness);
    const workerAfter = after.conversations.find((c) => c.agentPath === "lead/worker");
    assert.ok(workerAfter);
    assert.notEqual(workerAfter.status, "running", "worker 应已停止");
    const workerEntries = await loadAllDetailEntries(harness, workerAfter.id, context);
    assert.doesNotMatch(JSON.stringify(workerEntries), /WORKER_END/, "被中止的回答不应完整落库");
  }
});

test.after(async () => {
  await harness.close(context).catch(() => {});
  await mcpBridge.close().catch(() => {});
  await rm(root, { recursive: true, force: true }).catch(() => {});
});
