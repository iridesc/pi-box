// 票 #525：onYield「半成品答复不算最终结果」（选品官场景根因）。
//
// 三层验证：
// 1. 单元：halfBakedDispatchAnswer 的判定口径（AC-2 判据 / AC-4 不误伤 / AC-5 上限），用迷你 fake api；
// 2. E2E 选品官场景（AC-6，兼 AC-3）：助理派选品官 → 选品官派广场扫描员后只答「已派给扫描员」回执 →
//    onYield 把回执打回继续干（run inputs 保持 open，上层 Reporter 不拿回执结算）→ 扫描员结果回流后
//    选品官给出结论 → 结论才兑现 SubmissionSettled、经上层 Reporter 回到助理会话；
// 3. E2E 正常回答（AC-4）：一轮就干完并给出最终回答的会话不被拦截（无 continue 标记、wait 正常兑现）。
//
// 隔离：数据目录/MCP 配置/工作区全部 mkdtemp 临时目录（pi-box-runtime-guard），
// 不碰生产 /home/agent/.pi-boxd、不监听端口。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-onyield-"));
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
const { LiveDoc } = await import("@earendil-works/pi-durable");
const { fauxAssistantMessage, fauxToolCall } = await import("@earendil-works/pi-ai/providers/faux");
const {
  Subagents,
  halfBakedDispatchAnswer,
  ONYIELD_CONTINUE_MARKER,
  MAX_ONYIELD_CONTINUES,
} = await import("../src/subagent-extension.mjs");

// ─── 单元测试：判定口径（AC-2 / AC-4 / AC-5） ───

/** 迷你 fake api：只满足 halfBakedDispatchAnswer 用到的 snapshot / entries。 */
function fakeApi({ run, reporters, entries }) {
  return {
    conversationId: 1,
    snapshot: async (doc) => {
      if (doc === LiveDoc) return run;
      if (doc === Subagents) return { agents: {}, reporters };
      return {};
    },
    entries: async () => ({ items: entries }),
  };
}

const spawnCall = (action) => ({
  kind: "pi.assistant",
  model: [{
    role: "assistant",
    content: [{ type: "toolCall", id: "t1", name: "subagent", arguments: { action, name: "x" } }],
  }],
});
const markerEntry = {
  kind: "pi.user",
  model: [{ role: "user", content: `${ONYIELD_CONTINUE_MARKER} 你的下游还在跑` }],
};
const markers = (n) => Array.from({ length: n }, () => markerEntry);

// LiveDoc 是文档整体状态，run 是其中一个字段。
const run = { run: { taskId: 5, inputs: [1], first: 2 } };

test("单元：run 缺失或无 first → 不判半成品（防御放行）", async () => {
  assert.equal(await halfBakedDispatchAnswer(fakeApi({ run: {}, reporters: { 7: 7 }, entries: [spawnCall("spawn")] }), undefined), false);
  assert.equal(await halfBakedDispatchAnswer(fakeApi({ run: { taskId: 5 }, reporters: { 7: 7 }, entries: [spawnCall("spawn")] }), undefined), false);
});

test("单元（AC-4）：没有未回流 reporter → 正常回答不判半成品", async () => {
  assert.equal(await halfBakedDispatchAnswer(fakeApi({ run, reporters: {}, entries: [spawnCall("spawn")] }), undefined), false);
  assert.equal(await halfBakedDispatchAnswer(fakeApi({ run, reporters: {}, entries: [] }), undefined), false);
});

test("单元：本 run 没派发过（status/stop 调用不算）→ 不拦截", async () => {
  assert.equal(await halfBakedDispatchAnswer(fakeApi({ run, reporters: { 7: 7 }, entries: [spawnCall("status")] }), undefined), false);
  assert.equal(await halfBakedDispatchAnswer(fakeApi({ run, reporters: { 7: 7 }, entries: [spawnCall("stop")] }), undefined), false);
  assert.equal(await halfBakedDispatchAnswer(fakeApi({ run, reporters: { 7: 7 }, entries: [] }), undefined), false);
});

test("单元（AC-2/AC-3）：本 run 调过 spawn/send 且有活跃下游 → 判半成品", async () => {
  assert.equal(await halfBakedDispatchAnswer(fakeApi({ run, reporters: { 7: 7 }, entries: [spawnCall("spawn")] }), undefined), true);
  assert.equal(await halfBakedDispatchAnswer(fakeApi({ run, reporters: { 7: 7 }, entries: [spawnCall("send")] }), undefined), true);
});

test(`单元（AC-5）：本 run 已连续 continue 满 ${MAX_ONYIELD_CONTINUES} 次 → 放行，不再判半成品`, async () => {
  const entries = [spawnCall("spawn"), ...markers(MAX_ONYIELD_CONTINUES)];
  assert.equal(await halfBakedDispatchAnswer(fakeApi({ run, reporters: { 7: 7 }, entries }), undefined), false);
  const below = [spawnCall("spawn"), ...markers(MAX_ONYIELD_CONTINUES - 1)];
  assert.equal(await halfBakedDispatchAnswer(fakeApi({ run, reporters: { 7: 7 }, entries: below }), undefined), true);
});

// ─── E2E：真实 harness + faux 模型 ───

const project = "onyield-chain";
const plainProject = "onyield-plain";
await mkdir(join(root, "workspace", project), { recursive: true });
await mkdir(join(root, "workspace", plainProject), { recursive: true });
await initProvider();
const faux = getFaux();

// 选品官链路的状态门：选品官看到 continue 标记后置位（扫描员才许回答）；
// 扫描员回答后置位（选品官才许给结论）。门控让整条链路无竞态。
let xuanpinguanSawMarker = false;
let saomiaoDone = false;

// 会话角色识别：拼接全部 system sections（「你的身份」在 agent-hierarchy 段，
// 不在 instructions 段），并用「你的身份：<路径>」而非 instructions 关键字判角色：
// 父会话的提示词里含有子 Agent 的 instructions 文本（层级名单），用关键字会误判。
function speakerText(context) {
  const system = context.messages.find((m) => m.role === "system");
  return Object.values(system?.sections ?? {}).join("\n");
}

faux.appendResponses(
  Array(300).fill((context) => {
    const sys = speakerText(context);
    const all = JSON.stringify(context.messages);
    if (sys.includes("你的身份：选品官/广场扫描员")) {
      if (xuanpinguanSawMarker) {
        saomiaoDone = true;
        return fauxAssistantMessage("扫描结果-525");
      }
      return fauxAssistantMessage([fauxToolCall("read", { path: "not-exist-525b.txt" })], { stopReason: "toolUse" });
    }
    if (sys.includes("你的身份：选品官\n")) {
      // 回流已在上下文里 → 给最终结论。
      if (all.includes("[Agent 广场扫描员 回复")) return fauxAssistantMessage("选品结论：扫描结果-525 汇总");
      if (all.includes(ONYIELD_CONTINUE_MARKER)) {
        xuanpinguanSawMarker = true;
        // 下游没回完就继续等（read 失败 → 工具轮 → 下一轮请求），不提前作答。
        if (!saomiaoDone) return fauxAssistantMessage([fauxToolCall("read", { path: "not-exist-525.txt" })], { stopReason: "toolUse" });
        return fauxAssistantMessage("选品结论：扫描结果-525 汇总");
      }
      if (!all.includes('"action":"spawn"')) {
        return fauxAssistantMessage([fauxToolCall("subagent", { action: "spawn", name: "广场扫描员", message: "扫描", session: "reuse" })], { stopReason: "toolUse" });
      }
      // 根因场景：本轮只答「已派发」回执 → 应被 onYield 打回继续干。
      return fauxAssistantMessage("已派给广场扫描员，等回流。");
    }
    if (sys.includes("助理链路PROMPT")) {
      if (!all.includes('"action":"spawn"')) {
        return fauxAssistantMessage([fauxToolCall("subagent", { action: "spawn", name: "选品官", message: "选品", session: "reuse" })], { stopReason: "toolUse" });
      }
      return fauxAssistantMessage("已派给选品官，等回流。");
    }
    if (sys.includes("助理直答PROMPT")) {
      return fauxAssistantMessage("直接回答-525");
    }
    throw new Error(`未知角色：${sys.slice(0, 80)}`);
  }),
);

let live = await createHarness();
const context = live.context;

await saveAssistantFile(project, { tools: ["read"], mcps: [], agents: [], instructions: "助理链路PROMPT-525" });
await saveAgentFile(project, "选品官", "project", { tools: ["read", "subagent"], instructions: "选品官PROMPT-525" });
await saveAgentFile(project, "广场扫描员", "project", { tools: ["read"], instructions: "扫描员PROMPT-525" }, "选品官/广场扫描员");
await saveAssistantFile(plainProject, { tools: ["read"], mcps: [], agents: [], instructions: "助理直答PROMPT-525" });

/** 轮询探针直到返回非 undefined；超时判失败（带说明）。 */
async function waitFor(probe, message, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = await probe();
    if (found !== undefined) return found;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail(`超时（${timeoutMs}ms）：${message}`);
}

test("AC-6/AC-3：选品官场景——回执不算最终答复，结论才回流到上一层；AC-5：continue 有上限", async () => {
  const { harness } = live;
  await createProjectConversation(harness, project, context);
  harness.resume();
  const snap = await boxSnapshot(harness);
  const top = snap.conversations.find((c) => c.project === project && !c.owner);
  assert.ok(top, "应有项目主会话");

  const conversation = await harness.conversation(top.id, context);
  const submission = await conversation.submit(
    { type: "input", content: "开始选品-525", whenBusy: "followUp" },
    context,
  );
  let settled = false;
  submission.wait(context).then(() => { settled = true; }).catch(() => {});

  const readTop = async () => JSON.stringify(await loadAllDetailEntries(harness, top.id, context));

  // AC-5（兼 AC-1/AC-3）：助理自己的「已派发」回执也被打回，continue 恰好 MAX_ONYIELD_CONTINUES 次后放行。
  await waitFor(async () => {
    const text = await readTop();
    const count = text.split(ONYIELD_CONTINUE_MARKER).length - 1;
    return count >= MAX_ONYIELD_CONTINUES ? count : undefined;
  }, `助理会话应出现 ${MAX_ONYIELD_CONTINUES} 条 continue 标记（回执被打回继续干）`);
  await waitFor(async () => (settled ? true : undefined), "达到上限后回执放行，本轮 submission 应兑现");
  assert.equal(
    (await readTop()).split(ONYIELD_CONTINUE_MARKER).length - 1,
    MAX_ONYIELD_CONTINUES,
    "continue 次数必须封顶，不得无限循环（AC-5）",
  );

  // AC-6/AC-3：上层 Reporter 拿到的是选品官的**结论**，不是「已派给扫描员」回执
  //（回执若当场结算 SubmissionSettled，这里会先回流回执文本——那正是根因）。
  await waitFor(async () => {
    const text = await readTop();
    assert.doesNotMatch(text, /\[Agent 选品官 回复（会话 #\d+）\] 已派给/, "回流给上层的不得是选品官的派发回执");
    return text.includes("[Agent 选品官 回复（会话 #") ? true : undefined;
  }, "选品官的最终结论应回流到助理会话");
  assert.match(await readTop(), /\[Agent 选品官 回复（会话 #\d+）\] 选品结论：扫描结果-525 汇总/);
});

test("AC-4：正常一轮干完的回答不被 onYield 拦截", async () => {
  const { harness } = live;
  await createProjectConversation(harness, plainProject, context);
  const snap = await boxSnapshot(harness);
  const main = snap.conversations.find((c) => c.project === plainProject && !c.owner);
  assert.ok(main, "应有项目主会话");

  const conversation = await harness.conversation(main.id, context);
  const submission = await conversation.submit(
    { type: "input", content: "你好-525", whenBusy: "followUp" },
    context,
  );
  // 没有活跃下游 → wait() 正常兑现，不被 continue 拦住。
  const settled = await submission.wait(context);
  assert.ok(settled, "正常回答应正常兑现 wait()");
  const text = JSON.stringify(await loadAllDetailEntries(harness, main.id, context));
  assert.doesNotMatch(text, new RegExp(ONYIELD_CONTINUE_MARKER.replace(/[.[\]]/g, "\\$&")), "正常回答的会话不得出现 continue 标记");
  assert.ok(text.includes("直接回答-525"), "正常回答应原样成立");
});

test.after(async () => {
  await live.harness.close(context).catch(() => {});
  await live.mcpBridge.close().catch(() => {});
  await rm(root, { recursive: true, force: true }).catch(() => {});
});