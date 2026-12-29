// 集成验证（票 #6）：真实 durable harness + faux 模型跑通两级派发与答案逐级回流。
// 助理 → lead → worker：worker 的原始答案只到 lead，助理只拿到 lead 的汇总。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-hierarchy-e2e-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
process.env.PI_BOX_USER_SKILLS_DIR = join(root, "skills-user");
process.env.PI_BOX_BUILTIN_SKILLS_DIR = join(root, "skills-builtin");
process.env.PI_BOX_MCP_CONFIG = join(root, "mcp.json");
process.env.PI_BOX_FAUX_TOKENS_PER_SEC = "1000000";
await mkdir(join(root, "workspace"), { recursive: true });
await mkdir(join(root, "meta"), { recursive: true });
await writeFile(join(root, "mcp.json"), JSON.stringify({ mcpServers: {} }));

const { initProvider, getFaux } = await import("../src/model.mjs");
const { saveAgentFile, saveAssistantFile } = await import("../src/agents.mjs");
const { createHarness } = await import("../src/harness.mjs");
const { boxSnapshot } = await import("../src/box-snapshot.mjs");
const { loadAllDetailEntries } = await import("./helpers/load-all-detail-entries.mjs");
const { ConversationMeta } = await import("../src/conversation-meta.mjs");
const { fauxAssistantMessage, fauxToolCall } = await import("@earendil-works/pi-ai/providers/faux");

const project = "hier-e2e";
await mkdir(join(root, "workspace", project), { recursive: true });
// 票 #156：定义存储在数据库；种子写入之前先绑定存储层（createHarness 内部接线）。
await initProvider();
const { harness, context, mcpBridge } = await createHarness();
const { createProjectConversation, ensureProjectConversation } = await import("../src/project-conversation.mjs");


await saveAssistantFile(project, { tools: ["read"], mcps: [], agents: [], instructions: "助理PROMPT" });
await saveAgentFile(project, "lead", "project", { tools: ["read"], instructions: "第一层LEAD" });
await saveAgentFile(project, "worker", "project", { tools: ["read"], instructions: "第二层WORKER" }, "lead/worker");

const faux = getFaux();

/** 从 system 段取角色首行，判断这次请求是谁在调用模型。 */
function speakerOf(context) {
  const system = context.messages.find((m) => m.role === "system");
  const text = system?.sections?.instructions ?? "";
  const firstLine = text.replace(/<\/?instructions>/g, "").split("\n").map((line) => line.trim()).find(Boolean) ?? "";
  if (firstLine.startsWith("第二层WORKER")) return "worker";
  if (firstLine.startsWith("第一层LEAD")) return "lead";
  return "assistant";
}

// 票 #102：队列容量必须远大于真实流程的消耗。实测（容器内 6 进程并行负载）
// 一轮完整两级派发会消耗 34~52 条响应（助理/lead/worker 多轮 + 工具回合），
// 原来只排 20 条，负载下会在回流完成前耗尽（"No more faux responses queued"）。
faux.appendResponses(
  Array(200).fill((context) => {
    const who = speakerOf(context);
    const all = JSON.stringify(context.messages);
    const last = context.messages[context.messages.length - 1];
    const lastTool = last?.role === "toolResult" ? JSON.stringify(last.content) : "";
    const spawned = lastTool.includes("已启动") || lastTool.includes("已复用");
    if (who === "worker") return fauxAssistantMessage("第二层原始答案-秘密标记");
    if (who === "lead") {
      // 票 #60：回流文本带来源会话标识（`[Agent worker 回复（会话 #id）] …`）。
      if (/\[Agent worker 回复（会话 #\d+）\]/.test(all)) return fauxAssistantMessage("第一层汇总答案");
      if (spawned) return fauxAssistantMessage("已派发给 worker，等待结果。");
      return fauxAssistantMessage(
        [fauxToolCall("subagent", { action: "spawn", title: "干活", name: "worker", message: "请干第二层的活", session: "reuse" })],
        { stopReason: "toolUse" },
      );
    }
    if (/\[Agent lead 回复（会话 #\d+）\] 第一层汇总答案/.test(all)) return fauxAssistantMessage("助理最终回复");
    if (spawned) return fauxAssistantMessage("已派发给 lead，等待结果。");
    return fauxAssistantMessage(
      [fauxToolCall("subagent", { action: "spawn", title: "干活", name: "lead", message: "请安排工作", session: "reuse" })],
      { stopReason: "toolUse" },
    );
  }),
);

test("两级派发与答案逐级回流（worker 原始答案不进入助理历史）", async () => {
  {
    await createProjectConversation(harness, project, context);
    harness.resume();
    const snap = await boxSnapshot(harness);
    const main = snap.conversations.find((c) => c.project === project && !c.owner);
    assert.ok(main, "应有项目主会话");

    const conversation = await harness.conversation(main.id, context);
    const submission = await conversation.submit(
      { type: "input", content: "开始两级任务", whenBusy: "followUp" },
      context,
    );
    submission.wait(context).catch(() => {});

    let assistantText = "";
    for (let i = 0; i < 100; i++) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      const entries = await loadAllDetailEntries(harness, main.id, context);
      assistantText = JSON.stringify(entries);
      if (assistantText.includes("助理最终回复")) break;
    }
    assert.match(assistantText, /第一层汇总答案/, "助理应拿到第一层汇总后的答案");
    // 票 #60 AC-4：助理拿到的回流文本带来源会话标识（`[Agent lead 回复（会话 #24）]`）。
    assert.match(assistantText, /\[Agent lead 回复（会话 #\d+）\] 第一层汇总答案/, "回流文本应带来源会话标识");
    assert.doesNotMatch(assistantText, /第二层原始答案/, "助理不应看到第二层的原始答案");

    // 会话元数据记录层级身份：lead 深度 1，lead/worker 深度 2。
    const { items } = await harness.commit((tx) => tx.scanConversations({}, 100, undefined), context);
    const metas = [];
    for (const rec of items) {
      const meta = await harness.snapshot(ConversationMeta, rec.id, context);
      if (meta?.project === project) metas.push(meta);
    }
    const lead = metas.find((meta) => meta.agentPath === "lead");
    const worker = metas.find((meta) => meta.agentPath === "lead/worker");
    assert.ok(lead, "应有第一层 Agent 会话（agentPath=lead）");
    assert.equal(lead.actorType, "agent");
    assert.equal(lead.agentDepth, 1);
    assert.ok(worker, "应有第二层 Agent 会话（agentPath=lead/worker）");
    assert.equal(worker.actorName, "worker");
    assert.equal(worker.agentDepth, 2);
  }
});

test.after(async () => {
  await harness.close(context).catch(() => {});
  await mcpBridge.close().catch(() => {});
  await rm(root, { recursive: true, force: true }).catch(() => {});
});
