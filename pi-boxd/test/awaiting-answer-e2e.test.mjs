// 票 #650 端到端（AC-5）：人的两条动作路径都走真实 HTTP + 真实 durable harness + faux 模型。
// - 路径一：Agent 调 await_human park → 人 POST /api/awaiting/answer 点选项 →
//   会话被唤醒、模型收到「人选择了：…」文本，parked 槽消失（waiting-human 消失的底层不变量）。
// - 路径二：Agent 再次举手 park → 人 POST /api/send 发消息 → 同时投 text signal →
//   会话被唤醒、模型收到「人说：…」文本，parked 槽同样消失。
//
// 隔离：createIsolatedTestEnv 临时数据目录（pi-box-runtime-guard）；HTTP 只监听
// 127.0.0.1 内核随机端口（listen(0)，绝不碰 8790 / 生产实例），退出即关。
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { writeFile, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { createIsolatedTestEnv } from "./helpers/isolated-env.mjs";

const root = createIsolatedTestEnv("pibox-awaiting-answer-e2e-");
await writeFile(join(root, "mcp.json"), JSON.stringify({ mcpServers: {} }));
assert.ok(!process.env.PI_BOXD_DATA_DIR.includes("/home/agent/.pi-boxd"), "拒绝使用生产数据目录");

const { initProvider, getFaux } = await import("../src/model.mjs");
const { saveAssistantFile } = await import("../src/agents.mjs");
const { createHarness } = await import("../src/harness.mjs");
const { createProjectConversation } = await import("../src/project-conversation.mjs");
const { AWAITING_HUMAN_TOOL, AwaitingHumanSignal } = await import("../src/awaiting-tools.mjs");
const { conversationRoutes } = await import("../src/routes-conversation.mjs");
const { loadAllDetailEntries } = await import("./helpers/load-all-detail-entries.mjs");
const { fauxAssistantMessage, fauxToolCall } = await import("@earendil-works/pi-ai/providers/faux");

const project = "awaiting-answer-e2e";
await mkdir(join(root, "workspace", project), { recursive: true });
await initProvider();
const faux = getFaux();

// 状态机：请求 1、2 → 调举手工具（两轮 park）；请求 3 → 收尾文本。
let requests = 0;
faux.appendResponses(
  Array(60).fill(() => {
    requests += 1;
    if (requests <= 2) {
      return fauxAssistantMessage(
        [fauxToolCall(AWAITING_HUMAN_TOOL, { question: `请裁决-${requests}` })],
        { stopReason: "toolUse" },
      );
    }
    return fauxAssistantMessage("两条路径都验证完毕。");
  }),
);

const live = await createHarness();
const context = live.context;
await saveAssistantFile(project, { tools: [AWAITING_HUMAN_TOOL], mcps: [], agents: [], instructions: "助理PROMPT" });
const conversation = await createProjectConversation(live.harness, project, context);
live.harness.resume();

// 真实 HTTP 层：只挂 conversation 路由（本票两条路径都在里面），随机端口。
const routes = conversationRoutes({ harness: live.harness, context });
const server = createServer(async (req, res) => {
  const route = routes[req.url.split("?")[0]];
  if (route === undefined) {
    res.writeHead(404, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ error: "no route" }));
  }
  await route.handler(req, res);
});
await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
const base = `http://127.0.0.1:${server.address().port}`;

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

/** 当前 parked 的举手槽（parked 槽 = waiting-human 的唯一事实源）。 */
async function awaitingSlot() {
  const { tasks } = await live.harness.inspect(context);
  return tasks.find((t) =>
    t.record.kind === "pi.tool"
    && t.record.state?.status === "sleeping"
    && t.record.state?.signals?.some((s) => s.signal === AwaitingHumanSignal.name));
}

async function postJson(path, body) {
  const response = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

test("AC-5：答题路由与 /api/send 两条路径都唤醒 park 的会话，槽位随之消失", async () => {
  // 起点：人发一条消息 → Agent 调举手工具 park（请求 1）。
  const submission = await conversation.submit(
    { type: "input", content: "请裁决-第一轮", whenBusy: "followUp" },
    context,
  );
  submission.wait(context).catch(() => {});

  // 路径一：人在「待人工」信箱点选项 → POST /api/awaiting/answer。
  const first = await waitFor(async () => {
    const task = await awaitingSlot();
    return task?.record.state?.checkpoint?.checkpoint?.requestId ?? undefined;
  }, "第一轮举手应 park 出槽位");
  const answered = await postJson("/api/awaiting/answer", { requestId: first, choice: "A组" });
  assert.equal(answered.status, 200);
  assert.equal(answered.body.ok, true);
  assert.equal(answered.body.result, "delivered");
  // 模型收到答案文本，并发起第二轮举手（请求 2 → 新 park）。
  await waitFor(async () => {
    const entries = JSON.stringify(await loadAllDetailEntries(live.harness, conversation.id, context));
    return entries.includes("人选择了：A组") ? true : undefined;
  }, "答题路由唤醒后答案文本应进入会话");
  const second = await waitFor(async () => {
    const task = await awaitingSlot();
    const requestId = task?.record.state?.checkpoint?.checkpoint?.requestId;
    return requestId !== undefined && requestId !== first ? requestId : undefined;
  }, "Agent 应带着新 requestId 再次 park");

  // 路径二：人在会话里发消息 = 答案 → POST /api/send 同时投 text signal。
  const sent = await postJson("/api/send", {
    conversationId: String(conversation.id),
    content: "先再想想",
    whenBusy: "followUp",
  });
  assert.equal(sent.status, 200);
  assert.equal(sent.body.ok, true);
  assert.equal(sent.body.awaitingSignal, "delivered", "有槽时 /api/send 必须同时投 signal");
  // 模型收到「人说：…」并收尾（请求 3）。
  await waitFor(async () => {
    const entries = JSON.stringify(await loadAllDetailEntries(live.harness, conversation.id, context));
    return entries.includes("人说：先再想想") ? true : undefined;
  }, "/api/send 唤醒后答案文本应进入会话");
  await waitFor(async () => (await awaitingSlot()) === undefined ? true : undefined,
    "两条路径走完后 parked 槽应消失（waiting-human 的底层不变量）");

  // AC-3 收尾核验：槽已醒 → 再答同一 requestId 明确报 not_found，不假装成功。
  const stale = await postJson("/api/awaiting/answer", { requestId: second, choice: "B组" });
  assert.equal(stale.status, 404);
  assert.equal(stale.body.result, "not_found");
}, { timeout: 90_000 });

test.after(async () => {
  server.close();
  await live.harness.close(context).catch(() => {});
  await live.mcpBridge.close().catch(() => {});
  await rm(root, { recursive: true, force: true }).catch(() => {});
});