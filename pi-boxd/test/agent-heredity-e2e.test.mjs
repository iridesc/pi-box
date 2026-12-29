// 集成验证（票 #90 AC-1）：真实 durable 会话里验证遗传提示词（heredity）链路注入。
// 装配方式沿用 agent-hierarchy-e2e.test.mjs：临时目录 + faux 模型 + createHarness，
// env 在动态 import 之前赋值并断言隔离，绝不触生产数据目录。
//
// 树形：助理（heredity=助理约定）→ lead（Lead约定）→ lead/worker（Worker约定），
// 另有兄弟 sibling（兄弟约定）；系统级 heredity=系统约定-外。
// 验证三点：
//   1. worker 会话的注入段含完整链「系统 → 项目助理 → lead → worker」且外→内有序；
//   2. 兄弟分支（sibling）与祖先（lead）看不到不属于自己分支的条目；
//   3. 助理会话的 heredity 链（系统 → 项目助理）注入在 instructions 里，Agent 层条目不进。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-heredity-e2e-"));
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
if (!process.env.PI_BOXD_DATA_DIR.startsWith(tmpdir())
    || process.env.PI_BOXD_DATA_DIR.includes("/home/agent/.pi-boxd")) {
  console.error("DATA_DIR 未隔离，拒绝执行");
  process.exit(1);
}

const { initProvider, getFaux } = await import("../src/model.mjs");
const { saveAgentFile, saveAssistantFile } = await import("../src/agents.mjs");
const { saveSystemHeredity } = await import("../src/heredity.mjs");
const { createHarness } = await import("../src/harness.mjs");
const { boxSnapshot } = await import("../src/box-snapshot.mjs");
const { fauxAssistantMessage, fauxToolCall } = await import("@earendil-works/pi-ai/providers/faux");

const project = "hered-e2e";
await mkdir(join(root, "workspace", project), { recursive: true });

// 票 #156：定义存储在数据库；种子写入之前先绑定存储层（createHarness 内部接线）。
await initProvider();
const { harness, context, mcpBridge } = await createHarness();
const { createProjectConversation, ensureProjectConversation } = await import("../src/project-conversation.mjs");


await saveSystemHeredity(["系统约定-外"]);
await saveAssistantFile(project, {
  tools: ["read"], mcps: [], agents: [],
  instructions: "助理PROMPT", heredity: ["助理约定"],
});
await saveAgentFile(project, "lead", "project",
  { tools: ["read"], instructions: "第一层LEAD", heredity: ["Lead约定"] });
await saveAgentFile(project, "worker", "project",
  { tools: ["read"], instructions: "第二层WORKER", heredity: ["Worker约定"] }, "lead/worker");
await saveAgentFile(project, "sibling", "project",
  { tools: ["read"], instructions: "兄弟SIBLING", heredity: ["兄弟约定"] });

const faux = getFaux();

/** 各角色第一次请求模型时的 system sections（heredity 注入段就在其中）。 */
const captured = { assistant: null, lead: null, worker: null, sibling: null };

/** 从 system 段取角色首行，判断这次请求是谁在调用模型。 */
function speakerOf(context) {
  const system = context.messages.find((m) => m.role === "system");
  const text = system?.sections?.instructions ?? "";
  const firstLine = text.replace(/<\/?instructions>/g, "").split("\n").map((line) => line.trim()).find(Boolean) ?? "";
  if (firstLine.startsWith("第二层WORKER")) return "worker";
  if (firstLine.startsWith("第一层LEAD")) return "lead";
  if (firstLine.startsWith("兄弟SIBLING")) return "sibling";
  return "assistant";
}

// 队列容量注（票 #525）：onYield 钩子会把「已派发」回执打回继续干（每份回执最多 3 次 continue），
// 助理/lead 每次派发都比以前多几轮模型请求；放宽的是队列容量，不是断言语义。
faux.appendResponses(
  Array(60).fill((context) => {
    const who = speakerOf(context);
    if (!captured[who]) {
      const system = context.messages.find((m) => m.role === "system");
      captured[who] = system?.sections ?? {};
    }
    const all = JSON.stringify(context.messages);
    const last = context.messages[context.messages.length - 1];
    const lastTool = last?.role === "toolResult" ? JSON.stringify(last.content) : "";
    const spawned = lastTool.includes("已启动") || lastTool.includes("已复用");
    if (who === "worker") return fauxAssistantMessage("Worker完成标记");
    if (who === "sibling") return fauxAssistantMessage("Sibling完成标记");
    if (who === "lead") {
      if (/\[Agent worker 回复（会话 #\d+）\] Worker完成标记/.test(all)) return fauxAssistantMessage("Lead汇总标记");
      if (spawned) return fauxAssistantMessage("已派发给 worker，等待结果。");
      return fauxAssistantMessage(
        [fauxToolCall("subagent", { action: "spawn", title: "干活", name: "worker", message: "请干第二层的活", session: "reuse" })],
        { stopReason: "toolUse" },
      );
    }
    // 助理：先派 lead，任何 lead 回流后再派 sibling；两路都给出最终标记后收尾。
    // 注意：lead 的中间回流（「已派发给 worker，等待结果。」）也算「已派发」，
    // 不能据此重复 spawn（否则并行负载下轮次爆炸、耗尽 faux 队列）。
    const leadAnyReport = /\[Agent lead 回复（会话 #\d+）\]/.test(all);
    const siblingAnyReport = /\[Agent sibling 回复（会话 #\d+）\]/.test(all);
    const leadDone = /\[Agent lead 回复（会话 #\d+）\] Lead汇总标记/.test(all);
    const siblingDone = /\[Agent sibling 回复（会话 #\d+）\] Sibling完成标记/.test(all);
    if (leadDone && siblingDone) return fauxAssistantMessage("助理最终回复");
    if (spawned) return fauxAssistantMessage("已派发，等待结果。");
    if (!leadAnyReport) {
      return fauxAssistantMessage(
        [fauxToolCall("subagent", { action: "spawn", title: "干活", name: "lead", message: "请安排工作", session: "reuse" })],
        { stopReason: "toolUse" },
      );
    }
    if (!siblingAnyReport) {
      return fauxAssistantMessage(
        [fauxToolCall("subagent", { action: "spawn", title: "干活", name: "sibling", message: "再做一件事", session: "reuse" })],
        { stopReason: "toolUse" },
      );
    }
    return fauxAssistantMessage("已派发，等待结果。");
  }),
);

test.after(async () => {
  await harness.close(context).catch(() => {});
  await mcpBridge.close().catch(() => {});
  await rm(root, { recursive: true, force: true }).catch(() => {});
});

test("AC-1：真实 durable 会话按系统→助理→祖先→自己注入 heredity 链（外→内），兄弟/祖先不可见", async () => {
  {
    await createProjectConversation(harness, project, context);
    harness.resume();
    const snap = await boxSnapshot(harness);
    const main = snap.conversations.find((c) => c.project === project && !c.owner);
    assert.ok(main, "应有项目主会话");

    const conversation = await harness.conversation(main.id, context);
    const submission = await conversation.submit(
      { type: "input", content: "开始任务", whenBusy: "followUp" },
      context,
    );
    submission.wait(context).catch(() => {});

    // 同步点：等四个角色（助理/lead/worker/sibling）都在真实 durable 会话里请求过模型。
    // 它们的 system sections 在首次调用时就包含 heredity 注入段，这正是 AC-1 要验证的内容；
    // 不依赖助理会话跑完全程（lead 的第二轮答案需要上级再次 send 才回流，与 heredity 无关）。
    for (let i = 0; i < 150; i++) {
      if (captured.assistant && captured.lead && captured.worker && captured.sibling) break;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }

    // 四个角色的会话都应真实请求过模型，sections 被抓到。
    assert.ok(captured.assistant, "助理会话应请求过模型");
    assert.ok(captured.lead, "lead 会话应请求过模型");
    assert.ok(captured.worker, "worker 会话应请求过模型");
    assert.ok(captured.sibling, "sibling 会话应请求过模型");

    // ── worker：完整链，外→内，自己这一层在最后；兄弟不可见 ──
    const workerHeredity = captured.worker["agent-heredity"] ?? "";
    assert.match(workerHeredity, /<agent_heredity>/, "worker 应有 heredity 注入段");
    const at = (text, s) => {
      const i = text.indexOf(s);
      assert.ok(i >= 0, `注入段应包含「${s}」`);
      return i;
    };
    assert.ok(at(workerHeredity, "系统约定-外") < at(workerHeredity, "助理约定"), "系统在最外");
    assert.ok(at(workerHeredity, "助理约定") < at(workerHeredity, "Lead约定"), "项目助理在祖先之前");
    assert.ok(at(workerHeredity, "Lead约定") < at(workerHeredity, "Worker约定"), "祖先在自己之前");
    assert.match(workerHeredity, /- \[lead\/worker\] Worker约定（你自己这一层）/);
    assert.doesNotMatch(workerHeredity, /兄弟约定/, "兄弟分支的条目不应出现在 worker 的链里");

    // ── lead：链 = 系统 → 助理 → 自己；看不到后代与兄弟的条目 ──
    const leadHeredity = captured.lead["agent-heredity"] ?? "";
    assert.match(leadHeredity, /<agent_heredity>/);
    assert.match(leadHeredity, /- \[lead\] Lead约定（你自己这一层）/);
    assert.doesNotMatch(leadHeredity, /Worker约定|兄弟约定/, "祖先看不到后代的条目，也看不到兄弟的条目");

    // ── sibling：链 = 系统 → 助理 → 自己；看不到 lead 分支的条目 ──
    const siblingHeredity = captured.sibling["agent-heredity"] ?? "";
    assert.match(siblingHeredity, /<agent_heredity>/);
    assert.match(siblingHeredity, /- \[sibling\] 兄弟约定（你自己这一层）/);
    assert.doesNotMatch(siblingHeredity, /Lead约定|Worker约定/, "sibling 不应看到 lead 分支的条目");

    // ── 助理：heredity 链（系统 → 项目助理）注入在 instructions；Agent 层条目不进 ──
    const assistantInstructions = captured.assistant.instructions ?? "";
    assert.match(assistantInstructions, /<agent_heredity>/, "助理 instructions 应含 heredity 链");
    assert.ok(
      assistantInstructions.indexOf("系统约定-外") < assistantInstructions.indexOf("助理约定"),
      "助理的链也是外→内（系统 → 项目助理）",
    );
    assert.doesNotMatch(assistantInstructions, /Lead约定|Worker约定|兄弟约定/, "Agent 层条目不进助理 instructions");
    assert.equal(captured.assistant["agent-heredity"], undefined, "助理会话不单独渲染 agent-heredity 段");
  }
});