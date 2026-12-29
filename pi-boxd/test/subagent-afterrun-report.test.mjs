// 票 #552（人工决策 2026-12-25 新口径）：afterRun 判会话树上报父。
//
// 取代 #525 的 onYield continue 与本票曾评估的 onYield 挂起（takesContinuation 已证伪）。
// 新机制：上层 Reporter 拿到「已派发」回执时判子会话的会话树——还有活跃下游就压住
// 回流（collect → concluded 挂起等）；子会话 afterRun 判树死（下游都回流、给出结论）
// 后经 ReportConclusionTask 发结论信号，结论经 Reporter 既有 report 阶段去重回流。
//
// 三层验证：
// 1. 单元：subtreeHasActiveDescendant 的判据（活跃下游 / 降级不可知 / 无子孙）；
// 2. E2E 选品官慢下游场景（AC-2/AC-3/AC-6）：助理 ← 选品官 ← 广场扫描员；
//    扫描员放行前助理收不到选品官的任何回流（回执被压住），
//    放行后选品官的结论才回流到助理；
// 3. E2E 正常回答（AC-4）：没有活跃下游的会话正常回流，不被压住。
//
// 隔离：数据目录/MCP 配置/工作区全部 mkdtemp 临时目录（pi-box-runtime-guard），
// 不碰生产 /home/agent/.pi-boxd、不监听端口。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-afterrun-"));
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
const { fauxAssistantMessage, fauxToolCall } = await import("@earendil-works/pi-ai/providers/faux");
const { subtreeHasActiveDescendant } = await import("../src/subagent-extension.mjs");

// ─── 单元测试：活跃下游判据 ───

const node = (status, children = []) => ({ id: "1", status, children });

test("单元：无子孙 / 子孙全 idle → 无活跃下游", () => {
  assert.equal(subtreeHasActiveDescendant(node("running")), false);
  assert.equal(subtreeHasActiveDescendant(node("running", [node("idle"), node("idle")])), false);
  assert.equal(subtreeHasActiveDescendant(undefined), false);
});

test("单元：任一子孙非 idle（running/queued/stuck…）→ 有活跃下游", () => {
  assert.equal(subtreeHasActiveDescendant(node("idle", [node("running")])), true);
  assert.equal(subtreeHasActiveDescendant(node("idle", [node("idle", [node("queued")])])), true);
  assert.equal(subtreeHasActiveDescendant(node("idle", [node("stuck")])), true);
});

test("单元：降级会话（status=null）观测不到 → 按不活跃处理（不无限挂起，超时兜底）", () => {
  assert.equal(subtreeHasActiveDescendant(node("idle", [node(null)])), false);
});

// ─── E2E：真实 harness + faux 模型 ───

const project = "afterrun-chain";
const plainProject = "afterrun-plain";
await mkdir(join(root, "workspace", project), { recursive: true });
await mkdir(join(root, "workspace", plainProject), { recursive: true });
await initProvider();
const faux = getFaux();

// 选品官慢下游门控：扫描员被放行前一直循环读不存在的文件（持续有活跃工作），
// 放行后才给出扫描结果——模拟「下游耗时远超快速回流」的场景。
let saomiaoMayAnswer = false;

// 会话角色识别：拼接全部 system sections，用「你的身份：<路径>」判角色
//（父会话提示词里含子 Agent 的 instructions 文本，用关键字会误判）。
function speakerText(context) {
  const system = context.messages.find((m) => m.role === "system");
  return Object.values(system?.sections ?? {}).join("\n");
}

faux.appendResponses(
  Array(300).fill((context) => {
    const sys = speakerText(context);
    const all = JSON.stringify(context.messages);
    if (sys.includes("你的身份：选品官/广场扫描员")) {
      // 慢下游：放行前一直「干活」（read 失败 → 工具轮 → 下一轮请求）。
      if (saomiaoMayAnswer) return fauxAssistantMessage("扫描结果-552");
      return fauxAssistantMessage([fauxToolCall("read", { path: "not-exist-552b.txt" })], { stopReason: "toolUse" });
    }
    if (sys.includes("你的身份：选品官\n")) {
      // 下游回流已在上下文里 → 给最终结论。
      if (all.includes("[Agent 广场扫描员 回复")) return fauxAssistantMessage("选品结论：扫描结果-552 汇总");
      if (!all.includes('"action":"spawn"')) {
        return fauxAssistantMessage([fauxToolCall("subagent", { action: "spawn", title: "广场扫描员", name: "广场扫描员", message: "扫描", session: "reuse" })], { stopReason: "toolUse" });
      }
      // 根因场景：本轮只答「已派发」回执 → 应被上层压住，不回流助理。
      return fauxAssistantMessage("已派给广场扫描员，等回流。");
    }
    if (sys.includes("助理链路PROMPT")) {
      if (!all.includes('"action":"spawn"')) {
        return fauxAssistantMessage([fauxToolCall("subagent", { action: "spawn", title: "选品官", name: "选品官", message: "选品", session: "reuse" })], { stopReason: "toolUse" });
      }
      return fauxAssistantMessage("已派给选品官，等回流。");
    }
    if (sys.includes("助理直答PROMPT")) {
      return fauxAssistantMessage("直接回答-552");
    }
    throw new Error(`未知角色：${sys.slice(0, 80)}`);
  }),
);

let live = await createHarness();
const context = live.context;

await saveAssistantFile(project, { tools: ["read"], mcps: [], agents: [], instructions: "助理链路PROMPT-552" });
await saveAgentFile(project, "选品官", "project", { tools: ["read", "subagent"], instructions: "选品官PROMPT-552" });
await saveAgentFile(project, "广场扫描员", "project", { tools: ["read"], instructions: "扫描员PROMPT-552" }, "选品官/广场扫描员");
await saveAssistantFile(plainProject, { tools: ["read"], mcps: [], agents: [], instructions: "助理直答PROMPT-552" });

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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("AC-2/AC-3/AC-6：慢下游场景——回执被压住不回流，结论才回流到助理", async () => {
  const { harness } = live;
  await createProjectConversation(harness, project, context);
  harness.resume();
  const snap = await boxSnapshot(harness);
  const top = snap.conversations.find((c) => c.project === project && !c.owner);
  assert.ok(top, "应有项目主会话");

  const conversation = await harness.conversation(top.id, context);
  const submission = await conversation.submit(
    { type: "input", content: "开始选品-552", whenBusy: "followUp" },
    context,
  );
  submission.wait(context).catch(() => {});

  const readTop = async () => JSON.stringify(await loadAllDetailEntries(harness, top.id, context));

  // 等选品官给出「已派发」回执（它自己的会话里出现），并找到选品官会话。
  await waitFor(async () => {
    const s = await boxSnapshot(harness);
    const xuan = s.conversations.find((c) => c.title === "选品官" && c.project === project);
    if (!xuan) return undefined;
    const text = JSON.stringify(await loadAllDetailEntries(harness, xuan.id, context));
    return text.includes("已派给广场扫描员") ? xuan : undefined;
  }, "选品官会话应出现「已派发」回执");

  // AC-2：回执被压住——扫描员还在跑（未放行）期间，助理会话收不到选品官的任何回流。
  // 给一个观察窗（回流若发生会在毫秒级到达），窗口内持续断言助理没有选品官回流。
  const windowEnd = Date.now() + 1500;
  while (Date.now() < windowEnd) {
    const text = await readTop();
    assert.doesNotMatch(text, /\[Agent 选品官 回复/, "扫描员未完成期间，助理不得收到选品官的回执（AC-2）");
    await sleep(100);
  }

  // 放行慢下游：扫描员回答 → 回流选品官 → 选品官给结论 → afterRun 判树死 → 结论回流助理。
  saomiaoMayAnswer = true;

  // 中间层回流照常：选品官会话应收到扫描员的回答。
  const xuan = (await boxSnapshot(harness)).conversations.find((c) => c.title === "选品官" && c.project === project);
  await waitFor(async () => {
    const text = JSON.stringify(await loadAllDetailEntries(harness, xuan.id, context));
    return text.includes("[Agent 广场扫描员 回复（会话 #") ? true : undefined;
  }, "扫描员的回答应正常回流到选品官会话（中间层不受影响）");

  // AC-3：选品官的最终结论经上层 Reporter 回到助理会话。
  await waitFor(async () => {
    const text = await readTop();
    return text.includes("[Agent 选品官 回复（会话 #") ? true : undefined;
  }, "选品官的最终结论应回流到助理会话（AC-3）");

  const finalTop = await readTop();
  assert.match(finalTop, /\[Agent 选品官 回复（会话 #\d+\）\] 选品结论：扫描结果-552 汇总/, "回流的必须是结论，不是回执");
  // AC-2（终态复核）：助理会话全程没收到过选品官的「已派发」回执。
  assert.doesNotMatch(finalTop, /已派给广场扫描员/, "助理会话不得出现选品官的派发回执（AC-2）");
});

test("AC-4：正常一轮干完的回答不被压住，wait() 正常兑现", async () => {
  const { harness } = live;
  await createProjectConversation(harness, plainProject, context);
  const snap = await boxSnapshot(harness);
  const main = snap.conversations.find((c) => c.project === plainProject && !c.owner);
  assert.ok(main, "应有项目主会话");

  const conversation = await harness.conversation(main.id, context);
  const submission = await conversation.submit(
    { type: "input", content: "你好-552", whenBusy: "followUp" },
    context,
  );
  // 没有活跃下游 → wait() 正常兑现，回流不被压住。
  const settled = await submission.wait(context);
  assert.ok(settled, "正常回答应正常兑现 wait()");
  const text = JSON.stringify(await loadAllDetailEntries(harness, main.id, context));
  assert.ok(text.includes("直接回答-552"), "正常回答应原样成立");
});

test.after(async () => {
  await live.harness.close(context).catch(() => {});
  await live.mcpBridge.close().catch(() => {});
  await rm(root, { recursive: true, force: true }).catch(() => {});
});