// 票 #69（F-2，父 spec #58 Testing Decisions S4）：真实 durable 会话验证
// 「同一 Agent 两个会话并发跑、各自回流」——助理对 worker 派两场会话
// （先 session=reuse 建第一场，再 session=new 建第二场），两场并发执行、
// 各自给出答案，两条回流都带来源会话标识进入助理历史、互不吞掉。
//
// 与 S3（假 api seam，subagent-session-address.test.mjs）的差别：这里走真实
// durable harness + faux 模型，验证的是端到端投递/并发/回流链路本身。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-two-sessions-e2e-"));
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
const { Subagents } = await import("../src/subagent-extension.mjs");
const { fauxAssistantMessage, fauxToolCall } = await import("@earendil-works/pi-ai/providers/faux");

const project = "two-sessions-e2e";
await mkdir(join(root, "workspace", project), { recursive: true });
await initProvider();
const { harness, context, mcpBridge } = await createHarness();
const { createProjectConversation } = await import("../src/project-conversation.mjs");

await saveAssistantFile(project, { tools: ["read"], mcps: [], agents: [], instructions: "助理PROMPT" });
await saveAgentFile(project, "worker", "project", { tools: ["read"], instructions: "WORKER提示词" });

const faux = getFaux();

/** 从 system 段取角色首行，判断这次请求是谁在调用模型。 */
function speakerOf(context) {
  const system = context.messages.find((m) => m.role === "system");
  const text = system?.sections?.instructions ?? "";
  return text.replace(/<\/?instructions>/g, "").split("\n").map((line) => line.trim()).find(Boolean) ?? "";
}

// 每条回复按「当前上下文」判定（faux 按 FIFO 消费，函数在每个请求处求值）：
// - worker：按收到的任务消息（任务A / 任务B）给出不同答案；
// - 助理：按已派发出几场（spawn 回执计数）决定 spawn 哪一场；
//   两场都派完后按收到的回流标记（标记A / 标记B）汇报进度。
faux.appendResponses(
  Array(30).fill((context) => {
    const firstLine = speakerOf(context);
    const all = JSON.stringify(context.messages);
    const spawnCount = (all.match(/已启动|已复用/g) ?? []).length;
    if (firstLine.startsWith("WORKER")) {
      return fauxAssistantMessage(all.includes("任务A") ? "A路答案-标记A" : "B路答案-标记B");
    }
    if (spawnCount === 0) {
      return fauxAssistantMessage(
        [fauxToolCall("subagent", { action: "spawn", title: "干活", name: "worker", message: "任务A", session: "reuse" })],
        { stopReason: "toolUse" },
      );
    }
    if (spawnCount === 1) {
      return fauxAssistantMessage(
        [fauxToolCall("subagent", { action: "spawn", title: "干活", name: "worker", message: "任务B", session: "new" })],
        { stopReason: "toolUse" },
      );
    }
    const hasA = all.includes("标记A");
    const hasB = all.includes("标记B");
    if (hasA && hasB) return fauxAssistantMessage("两路回流都收到");
    if (hasA || hasB) return fauxAssistantMessage("已收到一路回流，等待另一路。");
    return fauxAssistantMessage("两路已派发，等待回流。");
  }),
);

test("S4：同一 Agent 两场会话并发跑、各自回流（回流文本带各自的会话标识，互不吞掉）", async () => {
  await createProjectConversation(harness, project, context);
  harness.resume();
  const snap = await boxSnapshot(harness);
  const main = snap.conversations.find((c) => c.project === project && !c.owner);
  assert.ok(main, "应有项目主会话");

  const conversation = await harness.conversation(main.id, context);
  const submission = await conversation.submit(
    { type: "input", content: "开始双会话任务", whenBusy: "followUp" },
    context,
  );
  submission.wait(context).catch(() => {});

  let assistantText = "";
  for (let i = 0; i < 150; i++) {
    await new Promise((resolve) => setTimeout(resolve, 200));
    assistantText = JSON.stringify(await loadAllDetailEntries(harness, main.id, context));
    if (assistantText.includes("两路回流都收到")) break;
  }
  assert.match(assistantText, /两路回流都收到/, "助理应在两条回流都到达后给出最终回复");

  // 两条回流都进了助理历史，且各自带来源会话标识、id 不同（同名 Agent 两会话可分辨）。
  const reports = [...assistantText.matchAll(/\[Agent worker 回复（会话 #(\d+)）\] ([AB]路答案-标记[AB])/g)]
    .map((match) => ({ id: Number(match[1]), marker: match[2] }));
  assert.ok(reports.length >= 2, `应有两条回流记录，实际：${assistantText.slice(0, 400)}`);
  const ids = new Set(reports.map((report) => report.id));
  const markers = new Set(reports.map((report) => report.marker));
  assert.equal(ids.size, 2, "两条回流来自两场不同的会话");
  assert.equal(markers.size, 2, "两场会话各自的答案都回流了（没有互吞）");

  // durable 注册表：worker 名下两场会话并存，current 指向后建的第二场。
  const registry = await harness.snapshot(Subagents, Number(main.id), context);
  const entry = registry?.agents?.worker;
  assert.ok(entry, "助理注册表里应有 worker");
  const sessionIds = Object.keys(entry.sessions).map(Number).sort((a, b) => a - b);
  assert.equal(sessionIds.length, 2, "worker 名下应有两场会话");
  assert.equal(entry.current, Math.max(...sessionIds), "current 指向第二场（后建的会话）");
  for (const report of reports) {
    assert.ok(sessionIds.includes(report.id), `回流会话 #${report.id} 应在注册表里`);
    assert.ok(entry.sessions[String(report.id)].reported.length > 0, `会话 #${report.id} 的回流已记账`);
  }
});

test.after(async () => {
  await harness.close(context).catch(() => {});
  await mcpBridge.close().catch(() => {});
  await rm(root, { recursive: true, force: true }).catch(() => {});
});