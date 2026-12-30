// 票 #312（父 spec #311）：引导队列只读/撤回接口 + steeringMode 默认 all。
// 票 #624（父 spec #623）：队列扩展为 steer / followUp 双队列 ——
// - AC-1 每条带 kind（steer|followUp），两类条目并存，按 submissionId 升序；
// - AC-2 忙碌时 whenBusy:"followUp" 以 kind:"followUp" queued 出现；
//        durable inbox 的 mode:"write" 条目不返回；
// - AC-3 followUp placed 后带 entryId（与 steer 的 placed 补齐机制一致）；
// - AC-4 撤回对 queued followUp 同样生效（aborted/already_placed/not_found/settled）；
// - AC-5 followUp 只在轮末（final）边界被 placed，不中途插入当前执行；
// - AC-6 响应不透传图片 base64；会话不存在 404。
//
// 票 #774（父 spec #773）：条目带来源 + 非人类来源不可撤回 ——
// - AC-1 每条带 source（human|schedule|agent），三类来源各走真实链路各覆盖一例；
// - AC-2 来源登记缺失（等价于进程重启后）→ source 缺省、按未知来源拒绝撤回；
// - AC-3 abort 对 source !== "human" 返回 ok:false + 拒绝原因，条目留在队列里；
//        source === "human" 的既有 aborted / already_placed / not_found / settled 语义不变。
//
// 活体验证（真实 durable harness + faux 模型 + buildExtraRoutes 起真 HTTP 服务，不打桩）：
// - AC-1 GET /api/steering-queue：会话不存在 → 404；空队列 → queue: []；
//        每条含 submissionId / 文本 / 入队顺序 / status / kind，附件引导带 attachments 元数据；
// - AC-2 忙碌时经 /api/send 发出的 steer/followUp 以 queued 出现、顺序与发送顺序一致；
//        placed 后状态变为 placed 并带 entryId；
// - AC-3 POST /api/steering-queue/abort：queued → aborted 且队列里消失；已 placed →
//        already_placed；不存在 → not_found；已结算 → settled；均不抛 500；
// - AC-4 默认（all）同一边界把全部 steer 一并落进 transcript（一个边界多条）；
//        one-at-a-time 时每边界只落一条；
// - AC-5 /api/prefs 读写 steerBatchMode：非法值回落 "all"；切换后无需重启、下一次边界即生效；
// - AC-6 缺省 prefs.json 无 steerBatchMode 字段时按 "all" 工作；followUp 消费时机不变。
//
// 隔离（pi-box-runtime-guard）：临时 DATA_DIR / 工作区 / MCP 配置 / 独立端口（listen(0)），
// 不碰生产数据目录、不占用 8790。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-steering-queue-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
process.env.PI_BOX_USER_SKILLS_DIR = join(root, "skills-user");
process.env.PI_BOX_BUILTIN_SKILLS_DIR = join(root, "skills-builtin");
process.env.PI_BOX_MCP_CONFIG = join(root, "mcp.json");
await mkdir(join(root, "workspace"), { recursive: true });
await mkdir(join(root, "meta"), { recursive: true });
await writeFile(join(root, "mcp.json"), JSON.stringify({ mcpServers: {} }));

assert.ok(process.env.PI_BOXD_DATA_DIR.startsWith(tmpdir()), "临时根目录应在系统 tmpdir 下");
assert.ok(!process.env.PI_BOXD_DATA_DIR.includes("/home/agent/.pi-boxd"), "绝不使用生产数据目录");

const { initProvider, getFaux, models } = await import("../src/model.mjs");
const { saveConfig, loadPrefs } = await import("../src/io.mjs");
const { createHarness } = await import("../src/harness.mjs");
const { buildExtraRoutes } = await import("../src/routes.mjs");
const { fauxAssistantMessage } = await import("@earendil-works/pi-ai/providers/faux");

await saveConfig({
  version: 4,
  defaultModel: { provider: "faux", modelId: "faux-1" },
  providers: { faux: {} },
});
await initProvider();
const faux = getFaux();

// 模型请求闸门：每个 gate 按登记顺序钉住一次运行的首个请求（挂起直到 release），
// 用来制造并维持「会话忙碌 / steer 已 placed 但未 done」的窗口。
const gates = [];
let gateAcquired = 0;
const originalStreamSimple = models.streamSimple.bind(models);
models.streamSimple = (model, context, options) => {
  const outer = originalStreamSimple(model, context, options);
  const gate = gates.shift();
  if (!gate) return outer;
  gateAcquired++;
  return {
    [Symbol.asyncIterator]: () => {
      const inner = outer[Symbol.asyncIterator]();
      return {
        async next() {
          await gate.promise;
          return inner.next();
        },
      };
    },
    result: () => outer.result(),
  };
};

/** 登记一个闸门：下一次（按 FIFO 顺序的）模型请求会被钉住，返回释放函数。 */
function holdNextRun() {
  let release;
  const promise = new Promise((resolve) => { release = resolve; });
  gates.push({ promise });
  return release;
}

const { harness, context, mcpBridge } = await createHarness();
harness.resume();

const routes = buildExtraRoutes(harness, context, mcpBridge);
const server = createServer((req, res) => {
  const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
  const route = routes[pathname];
  if (!route) {
    res.writeHead(404);
    return res.end("not found");
  }
  return route.handler(req, res);
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}`;

test.after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  await harness.close(context);
  await mcpBridge.close();
  await rm(root, { recursive: true, force: true });
});

async function waitFor(predicate, label, { timeout = 30_000, interval = 20 } = {}) {
  const deadline = Date.now() + timeout;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) throw new Error(`等待超时：${label}`);
    await new Promise((r) => setTimeout(r, interval));
  }
}

/** 新建一个独立会话（faux 模型 + 独立工作目录）。 */
async function newConversation() {
  const cwd = join(root, "workspace", `steer-${Math.random().toString(36).slice(2)}`);
  await mkdir(cwd, { recursive: true });
  const created = await harness.createConversation({
    ownership: { kind: "ownerless" },
    agent: {
      model: { provider: "faux", modelId: "faux-1" },
      instructions: "引导队列回归会话。",
      tools: [],
      cwd,
    },
  }, context);
  return { id: String(created.id), cwd };
}

async function getQueue(id) {
  const res = await fetch(`${base}/api/steering-queue?conversationId=${encodeURIComponent(id)}`);
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

async function postJson(pathname, body) {
  const res = await fetch(`${base}${pathname}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

/** 经 /api/send 发一条 steer，返回 submissionId。 */
async function sendSteer(id, text, attachments) {
  const { status, data } = await postJson("/api/send", {
    conversationId: id,
    content: text,
    whenBusy: "steer",
    ...(attachments === undefined ? {} : { attachments }),
  });
  assert.equal(status, 200, `send steer 失败：${JSON.stringify(data)}`);
  return data.submissionId;
}

/** 经 /api/send 发一条 followUp，返回 submissionId（票 #624）。 */
async function sendFollowUp(id, text, attachments) {
  const { status, data } = await postJson("/api/send", {
    conversationId: id,
    content: text,
    whenBusy: "followUp",
    ...(attachments === undefined ? {} : { attachments }),
  });
  assert.equal(status, 200, `send followUp 失败：${JSON.stringify(data)}`);
  return data.submissionId;
}

/** 等到引导队列清空（所有登记的 steer 都已结算），避免未settled 的运行泄漏到下一个用例。 */
async function waitQueueEmpty(id, label) {
  await waitFor(async () => (await getQueue(id)).data.queue.length === 0, label ?? "引导队列清空");
}

/** 等到某条从队列里消失（被消费/结算），替代直接轮询 submission 状态。 */
async function waitRowGone(id, submissionId, label) {
  await waitFor(
    async () => !(await getQueue(id)).data.queue.some((row) => row.submissionId === submissionId),
    label,
  );
}

/**
 * 等一个真实任务跑到终态、再把整个 harness 排空。
 * 票 #774 的用例会创建真实任务（Reporter / ScheduleLlm），它们的回流会再触发
 * 一次模型运行；不排干净就会有一个「无闸门」的运行漏到下一个用例，
 * 抢走它的闸门造成偶发超时。
 */
async function drainTask(taskId, label) {
  await waitFor(
    async () => (await harness.getTask(taskId, context))?.state?.status === "terminal",
    `${label}：任务终态`,
  );
  await harness.waitForIdle(context);
}

/**
 * 占用会话：发一条普通输入并钉住它的运行，返回释放函数。
 * 调用方应紧接着为「消费 steer 的后续运行」再登记一个闸门，
 * 否则 placed 会很快变 done，中间态观察不到。
 */
async function occupyConversation(id, responses) {
  faux.setResponses(responses);
  const before = gateAcquired;
  const release = holdNextRun();
  const sent = await postJson("/api/send", { conversationId: id, content: "占住运行" });
  assert.equal(sent.status, 200);
  await waitFor(() => gateAcquired > before, "占位运行进入模型请求");
  return release;
}

test("AC-6/AC-5：缺省 prefs 无 steerBatchMode 字段时按 all 工作；/api/prefs 可读", async () => {
  const prefs = await loadPrefs();
  assert.equal(prefs.steerBatchMode, "all", "缺省 prefs.json 无该字段时应回落 all");
  const res = await fetch(`${base}/api/prefs`);
  const data = await res.json();
  assert.equal(data.steerBatchMode, "all", "GET /api/prefs 默认返回 all");
});

test("AC-1：会话不存在 → 404；无引导时 queue 为空", async () => {
  const missing = await getQueue("99999999");
  assert.equal(missing.status, 404, "会话不存在应返回 404");
  const { id } = await newConversation();
  const empty = await getQueue(id);
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.data.queue, [], "无引导时 queue 应为空数组");
});

test("AC-2/AC-1：忙碌时 steer 以 queued 出现（顺序=发送顺序，带附件元数据），placed 后带 entryId", async () => {
  const { id, cwd } = await newConversation();
  // 非图片附件：直接落进会话工作目录的 uploads 下，send 时按路径引用。
  await mkdir(join(cwd, ".pi-box", "uploads"), { recursive: true });
  await writeFile(join(cwd, ".pi-box", "uploads", "note.txt"), "附件内容");

  const release = await occupyConversation(id, [
    fauxAssistantMessage("第一段"),        // 占位运行
    fauxAssistantMessage("steer 消费完成"), // 边界后的 steer 运行（钉住，保持 placed 中间态）
  ]);
  const releaseSteerRun = holdNextRun();
  const s1 = await sendSteer(id, "引导一");
  const s2 = await sendSteer(id, "引导二", [".pi-box/uploads/note.txt"]);

  const queued = await getQueue(id);
  assert.equal(queued.status, 200);
  assert.equal(queued.data.queue.length, 2, "两条 steer 都应排队");
  assert.deepEqual(queued.data.queue.map((row) => row.submissionId), [s1, s2], "顺序与发送顺序一致");
  assert.deepEqual(queued.data.queue.map((row) => row.order), [0, 1], "入队顺序字段");
  assert.deepEqual(queued.data.queue.map((row) => row.status), ["queued", "queued"]);
  assert.equal(queued.data.queue[0].text, "引导一");
  assert.match(queued.data.queue[1].text, /^引导二/, "带附件的引导文本以原文开头");
  assert.equal(queued.data.queue[1].attachments?.[0]?.path, ".pi-box/uploads/note.txt", "附件元数据（如有）");
  assert.equal(queued.data.queue[0].attachments, undefined, "无附件时不带 attachments");

  release();
  await waitFor(async () => {
    const snap = await getQueue(id);
    return snap.data.queue.length === 2 && snap.data.queue.every((row) => row.status === "placed");
  }, "两条 steer 变为 placed");
  const placed = await getQueue(id);
  assert.ok(placed.data.queue.every((row) => typeof row.entryId === "string" && row.entryId),
    "placed 时应带 entryId");

  releaseSteerRun();
  await waitQueueEmpty(id, "AC-2：steer 运行结束后队列清空");
});

test("AC-3：撤回 queued → aborted 且队列消失；重复撤回 → settled；已 placed → already_placed；不存在 → not_found", async () => {
  const { id } = await newConversation();
  const release = await occupyConversation(id, [
    fauxAssistantMessage("第一段"),
    fauxAssistantMessage("keep 消费完成"),
    fauxAssistantMessage("兜底"),
  ]);
  const releaseSteerRun = holdNextRun();
  const keep = await sendSteer(id, "留下继续排队的");
  const toAbort = await sendSteer(id, "被撤回的");

  const aborted = await postJson("/api/steering-queue/abort", { conversationId: id, submissionId: toAbort });
  assert.equal(aborted.status, 200, "撤回不抛 500");
  assert.equal(aborted.data.result, "aborted");
  const after = await getQueue(id);
  assert.deepEqual(after.data.queue.map((row) => row.submissionId), [keep], "撤回后该条从只读接口消失");

  const settled = await postJson("/api/steering-queue/abort", { submissionId: toAbort });
  assert.equal(settled.status, 200);
  assert.equal(settled.data.result, "settled", "已结算的再撤回返回 settled");

  const missing = await postJson("/api/steering-queue/abort", { submissionId: "987654321" });
  assert.equal(missing.status, 200);
  assert.equal(missing.data.result, "not_found", "不存在的 submissionId 返回 not_found，不抛 500");

  // placed 的引导：放行第一段运行 → 边界把 keep 落进 transcript 并开始新运行（被闸门钉住）。
  release();
  await waitFor(async () => {
    const snap = await getQueue(id);
    return snap.data.queue.some((row) => row.submissionId === keep && row.status === "placed");
  }, "keep 变为 placed");
  const placedAbort = await postJson("/api/steering-queue/abort", { conversationId: id, submissionId: keep });
  assert.equal(placedAbort.status, 200);
  assert.equal(placedAbort.data.result, "already_placed", "已 placed 的引导返回 already_placed");

  releaseSteerRun();
  await waitQueueEmpty(id, "AC-3：keep 消费完后队列清空");
});

test("AC-4/AC-5：默认 all 一个边界落全部；切 one-at-a-time 后每边界只落一条且即时生效", async () => {
  // —— 默认 all 的「一个边界多条」已由 AC-2 用例证明（两条 steer 在同一个
  // 边界后一并 placed、由一次运行消费）。这里固定 one-at-a-time 对比。
  const invalid = await postJson("/api/prefs", { steerBatchMode: "not-a-mode" });
  assert.equal(invalid.status, 200);
  assert.equal(invalid.data.steerBatchMode, "all", "非法值写入回落默认 all");
  const reread = await fetch(`${base}/api/prefs`);
  assert.equal((await reread.json()).steerBatchMode, "all", "读取同样稳定为 all");

  const set = await postJson("/api/prefs", { steerBatchMode: "one-at-a-time" });
  assert.equal(set.data.steerBatchMode, "one-at-a-time");

  const { id } = await newConversation();
  const release = await occupyConversation(id, [
    fauxAssistantMessage("第一段"),
    fauxAssistantMessage("steer 一消费完成"),
    fauxAssistantMessage("steer 二消费完成"),
  ]);
  // 预钉消费 steer 一的运行，保持「一 placed 一 queued」中间态可观察。
  const releaseSteerRun = holdNextRun();
  const s1 = await sendSteer(id, "引导一");
  const s2 = await sendSteer(id, "引导二");

  release();
  await waitFor(async () => {
    const snap = await getQueue(id);
    const row1 = snap.data.queue.find((row) => row.submissionId === s1);
    const row2 = snap.data.queue.find((row) => row.submissionId === s2);
    return row1?.status === "placed" && row2?.status === "queued";
  }, "one-at-a-time 下每边界只落一条（一 placed 一 queued）");

  const snap = await getQueue(id);
  assert.ok(snap.data.queue.find((row) => row.submissionId === s1)?.entryId, "placed 带 entryId");

  releaseSteerRun();
  await waitQueueEmpty(id, "AC-4：两条 steer 都被消费后队列清空");
  // 恢复默认，保持环境干净（本文件后续用例不依赖该值）。
  await postJson("/api/prefs", { steerBatchMode: "all" });
});

test("AC-2/AC-5：忙碌排队的 followUp 以 kind:followUp 排队；轮末边界后才被消费（票 #624 更新旧断言）", async () => {
  const { id } = await newConversation();
  const release = await occupyConversation(id, [
    fauxAssistantMessage("第一段"),
    fauxAssistantMessage("followUp 消费完成"),
  ]);
  const fid = await sendFollowUp(id, "排队跟进");

  const snap = await getQueue(id);
  assert.equal(snap.data.queue.length, 1, "followUp 以 kind:followUp 进入队列（票 #624 新契约）");
  assert.deepEqual(snap.data.queue[0], {
    submissionId: fid,
    text: "排队跟进",
    order: 0,
    status: "queued",
    kind: "followUp",
    source: "human",
  }, "队列条目字段形状：submissionId / text / order / status / kind / source");

  release();
  const submission = await harness.submission(Number(fid), context);
  assert.ok(submission, "followUp 提交应可重获");
  await waitFor(async () => {
    const record = await submission.status(context);
    return record.status === "done";
  }, "followUp 最终被消费（done）");
  await waitQueueEmpty(id, "followUp 消费完后队列清空");
});

// 票 #333（follow-up #312/#331）N-1：只读接口不透传整个 UserInput ——
// 带图片附件的 steer 存的是内容块数组（image 块内联 base64），
// 队列视图的 text 应只提取文本块、响应里不出现 base64，附件走元数据。
test("N-1(#333)：带图片附件的 steer → text 为纯字符串、响应不含 base64、附件元数据保留", async () => {
  // 最小 PNG：1×1，够 detectImageMime 认出来。
  const PNG_1X1 = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  );
  const { id, cwd } = await newConversation();
  await mkdir(join(cwd, ".pi-box", "uploads"), { recursive: true });
  await writeFile(join(cwd, ".pi-box", "uploads", "pic.png"), PNG_1X1);

  const release = await occupyConversation(id, [
    fauxAssistantMessage("第一段"),           // 占位运行
    fauxAssistantMessage("图片 steer 消费完成"), // steer 运行（钉住，保持中间态）
  ]);
  const releaseSteerRun = holdNextRun();
  const sid = await sendSteer(id, "看看这张图", [".pi-box/uploads/pic.png"]);

  const queued = await getQueue(id);
  assert.equal(queued.status, 200);
  const row = queued.data.queue.find((item) => item.submissionId === sid);
  assert.ok(row, "图片 steer 应排队");
  assert.equal(typeof row.text, "string", "text 应为提取后的字符串，不是内容块数组");
  assert.equal(row.text, "看看这张图", "text 只含文本块内容");
  const serialized = JSON.stringify(queued.data);
  assert.equal(serialized.includes('"type":"image"'), false, "不原样透传 image 块");
  assert.equal(
    serialized.includes(PNG_1X1.toString("base64").slice(0, 24)),
    false,
    "响应中不泄漏 base64 图片数据",
  );
  assert.equal(row.attachments?.[0]?.path, ".pi-box/uploads/pic.png", "附件元数据来自 entry.data");
  assert.equal(row.attachments?.[0]?.inline, true);

  release();
  await waitFor(async () => {
    const snap = await getQueue(id);
    return snap.data.queue.find((item) => item.submissionId === sid)?.status === "placed";
  }, "图片 steer 变为 placed");

  releaseSteerRun();
  await waitQueueEmpty(id, "N-1：图片 steer 消费完后队列清空");
});

// ———— 票 #624：双队列（steer + followUp 并列暴露，可撤回） ————

test("AC-1/AC-2(#624)：steer 与 followUp 并列、每条带 kind；durable write 条目不返回；按 submissionId 升序", async () => {
  const { id } = await newConversation();
  const release = await occupyConversation(id, [
    fauxAssistantMessage("第一段"),
    fauxAssistantMessage("边界消费完成"),
  ]);
  // 预钉边界后的运行，保持「两条都 placed」中间态可观察。
  const releaseBoundaryRun = holdNextRun();

  const s1 = await sendSteer(id, "引导一");
  const f1 = await sendFollowUp(id, "跟进一");

  // durable write 条目：忙碌时提交非 display-only 的 write（带 model）→
  // inbox mode:"write"；队列视图不得返回它（AC-2）。
  const conversation = await harness.conversation(Number(id), context);
  const write = await conversation.submit({
    type: "write",
    entry: { kind: "app.test-write", model: [{ role: "user", content: "不应出现在队列里", timestamp: new Date().toISOString() }] },
  }, context);
  const writeRecord = await write.status(context);
  assert.equal(writeRecord.status, "queued", "前置条件：write 条目应在 durable inbox 里排队");

  const queued = await getQueue(id);
  assert.equal(queued.status, 200);
  assert.deepEqual(queued.data.queue.map((row) => row.submissionId), [s1, f1], "两类条目并存、按 submissionId 升序");
  assert.deepEqual(queued.data.queue.map((row) => row.kind), ["steer", "followUp"], "每条带 kind");
  assert.deepEqual(queued.data.queue.map((row) => row.order), [0, 1], "入队顺序字段");
  assert.deepEqual(queued.data.queue.map((row) => row.status), ["queued", "queued"]);
  assert.equal(queued.data.queue[0].text, "引导一");
  assert.equal(queued.data.queue[1].text, "跟进一");
  const serialized = JSON.stringify(queued.data);
  assert.equal(serialized.includes("不应出现在队列里"), false, "durable inbox 的 write 条目不返回");

  release();
  await waitFor(async () => {
    const snap = await getQueue(id);
    return snap.data.queue.length === 2 && snap.data.queue.every((row) => row.status === "placed");
  }, "steer 与 followUp 在同一边界后都变为 placed");
  const placed = await getQueue(id);
  assert.ok(placed.data.queue.every((row) => typeof row.entryId === "string" && row.entryId),
    "placed 时带 entryId（AC-1）");

  releaseBoundaryRun();
  await waitQueueEmpty(id, "AC-1：边界运行结束后队列清空");
});

test("AC-3/AC-5(#624)：followUp 只在轮末边界被 placed，不中途插入；placed 带 entryId；已 placed 撤回 → already_placed", async () => {
  const { id } = await newConversation();
  const release = await occupyConversation(id, [
    fauxAssistantMessage("第一段"),
    fauxAssistantMessage("followUp 消费完成"),
  ]);
  // 预钉消费 followUp 的运行，保持 placed 中间态可观察。
  const releaseFollowRun = holdNextRun();
  const fid = await sendFollowUp(id, "轮末跟进");

  // 运行执行中：followUp 仍在队列里 queued（未被中途插入当前执行）。
  const during = await getQueue(id);
  assert.deepEqual(during.data.queue.map((row) => [row.submissionId, row.kind, row.status]),
    [[fid, "followUp", "queued"]], "运行期间 followUp 保持 queued，不中途插入");

  release();
  await waitFor(async () => {
    const snap = await getQueue(id);
    return snap.data.queue.find((row) => row.submissionId === fid)?.status === "placed";
  }, "followUp 在轮末（final）边界被 placed");
  const row = (await getQueue(id)).data.queue.find((item) => item.submissionId === fid);
  assert.ok(typeof row.entryId === "string" && row.entryId, "placed 带 entryId");

  const placedAbort = await postJson("/api/steering-queue/abort", { conversationId: id, submissionId: fid });
  assert.equal(placedAbort.status, 200);
  assert.equal(placedAbort.data.result, "already_placed", "已 placed 的 followUp 撤回返回 already_placed");

  releaseFollowRun();
  await waitQueueEmpty(id, "AC-3：followUp 消费完后队列清空");
});

test("AC-4(#624)：撤回 queued 的 followUp → aborted 且从队列消失；重复撤回 → settled", async () => {
  const { id } = await newConversation();
  const release = await occupyConversation(id, [
    fauxAssistantMessage("第一段"),
    fauxAssistantMessage("留下继续排队的"),
  ]);
  const releaseSteerRun = holdNextRun();
  const keep = await sendSteer(id, "留下继续排队的");
  const fid = await sendFollowUp(id, "被撤回的跟进");

  const aborted = await postJson("/api/steering-queue/abort", { conversationId: id, submissionId: fid });
  assert.equal(aborted.status, 200, "撤回 followUp 不抛 500");
  assert.equal(aborted.data.result, "aborted");
  const after = await getQueue(id);
  assert.deepEqual(after.data.queue.map((row) => row.submissionId), [keep], "撤回后 followUp 从队列消失，steer 不受影响");

  const settled = await postJson("/api/steering-queue/abort", { submissionId: fid });
  assert.equal(settled.status, 200);
  assert.equal(settled.data.result, "settled", "已结算的 followUp 再撤回返回 settled");

  const missing = await postJson("/api/steering-queue/abort", { submissionId: "987654322" });
  assert.equal(missing.status, 200);
  assert.equal(missing.data.result, "not_found", "不存在的 submissionId 返回 not_found");

  release();
  await waitFor(async () => {
    const snap = await getQueue(id);
    return snap.data.queue.find((row) => row.submissionId === keep)?.status === "placed";
  }, "keep 变为 placed");

  releaseSteerRun();
  await waitQueueEmpty(id, "AC-4：keep 消费完后队列清空");
});

test("AC-6(#624)：带图片附件的 followUp → text 为纯字符串、响应不含 base64；会话不存在仍 404", async () => {
  const PNG_1X1 = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  );
  const { id, cwd } = await newConversation();
  await mkdir(join(cwd, ".pi-box", "uploads"), { recursive: true });
  await writeFile(join(cwd, ".pi-box", "uploads", "pic.png"), PNG_1X1);

  const missing = await getQueue("99999998");
  assert.equal(missing.status, 404, "会话不存在仍返回 404");

  const release = await occupyConversation(id, [
    fauxAssistantMessage("第一段"),
    fauxAssistantMessage("图片 followUp 消费完成"),
  ]);
  const releaseFollowRun = holdNextRun();
  const fid = await sendFollowUp(id, "看看这张图", [".pi-box/uploads/pic.png"]);

  const queued = await getQueue(id);
  assert.equal(queued.status, 200);
  const row = queued.data.queue.find((item) => item.submissionId === fid);
  assert.ok(row, "图片 followUp 应排队");
  assert.equal(row.kind, "followUp");
  assert.equal(typeof row.text, "string", "text 应为提取后的字符串，不是内容块数组");
  assert.equal(row.text, "看看这张图", "text 只含文本块内容");
  const serialized = JSON.stringify(queued.data);
  assert.equal(serialized.includes('"type":"image"'), false, "不原样透传 image 块");
  assert.equal(
    serialized.includes(PNG_1X1.toString("base64").slice(0, 24)),
    false,
    "响应中不泄漏 base64 图片数据",
  );
  assert.equal(row.attachments?.[0]?.path, ".pi-box/uploads/pic.png", "附件元数据保留");

  release();
  await waitFor(async () => {
    const snap = await getQueue(id);
    return snap.data.queue.find((item) => item.submissionId === fid)?.status === "placed";
  }, "图片 followUp 变为 placed");

  releaseFollowRun();
  await waitQueueEmpty(id, "AC-6：图片 followUp 消费完后队列清空");
});

// ———— 票 #774：条目带来源（human|schedule|agent）+ 非人类来源不可撤回 ————
//
// 三类来源都走真实链路（活体 durable harness + faux 模型 + 真 HTTP，与本文件
// 上方用例同 seam），不打桩：
// - human：经 /api/send 提交（下方用例）；
// - agent：在活体 harness 上创建真实 ReporterTask，其 deliver 阶段向忙碌的子会话
//   submit 派发消息；
// - schedule：在活体 harness 上创建真实 ScheduleLlmTask，其 submit 阶段向忙碌
//   会话 submit 定时任务提示词；
// - source 缺省：绕过 HTTP 路由直接经 durable `conversation.submit()` 排队
//   （不经过任何 trackIfQueued 登记）——等价于进程重启后「条目还在 inbox、
//   内存登记已丢」的状态，不为此在生产代码里开测试钩子。

const { ReporterTask } = await import("../src/subagent-extension.mjs");
const { ScheduleLlmTask } = await import("../src/extension.mjs");

/** 在活体 harness 上创建一个真实任务，返回 taskId。 */
async function createTask(task, input, conversationId) {
  const id = await harness.commit(
    (tx) => tx.createTask(task, input, { ownership: { kind: "conversation" }, conversationId }),
    context,
  );
  return id;
}

test("AC-1(#774)：经 /api/send 提交的条目带 source:human", async () => {
  const { id } = await newConversation();
  const release = await occupyConversation(id, [
    fauxAssistantMessage("第一段"),
    fauxAssistantMessage("消费完成"),
  ]);
  const releaseRun = holdNextRun();
  const sid = await sendSteer(id, "人类的引导");

  const queued = await getQueue(id);
  assert.equal(queued.data.queue.find((row) => row.submissionId === sid)?.source, "human");

  release();
  await waitFor(async () => {
    const snap = await getQueue(id);
    return snap.data.queue.find((row) => row.submissionId === sid)?.status === "placed";
  }, "placed");
  // placed 态同样带来源（补齐 placed 走的是内存登记）。
  assert.equal(
    (await getQueue(id)).data.queue.find((row) => row.submissionId === sid).source,
    "human",
    "placed 态仍带 source",
  );

  releaseRun();
  await waitQueueEmpty(id, "AC-1(#774)：队列清空");
});

test("AC-1(#774)：Agent 侧 submit（subagent deliver 派发）→ source:agent", async () => {
  const { id: mainId } = await newConversation();
  const { id: childId } = await newConversation();

  // 子会话先忙起来：派发提交才会真的排队（空闲即 placed，不进队列）。
  const releaseChild = await occupyConversation(childId, [fauxAssistantMessage("子会话第一段")]);
  // 预钉消费派发 steer 的运行，保持 queued 中间态可观察。
  const releaseDeliverRun = holdNextRun();

  const taskId = await createTask(
    ReporterTask,
    { conversationId: Number(childId), message: "派发给子会话-774", followUp: false },
    Number(mainId),
  );

  await waitFor(async () => (await getQueue(childId)).data.queue.length === 1, "agent 派发进入队列");
  const row = (await getQueue(childId)).data.queue[0];
  assert.equal(row.text, "派发给子会话-774");
  assert.equal(row.kind, "steer");
  assert.equal(row.source, "agent", "Agent 侧 submit 登记为 agent 来源");

  releaseChild();
  releaseDeliverRun();
  await waitRowGone(childId, row.submissionId, "agent 派发被消费");
  await waitQueueEmpty(childId, "AC-1(#774)：子会话队列清空");
  await drainTask(taskId, "AC-1(#774)：agent 派发");
});

test("AC-1(#774)：定时任务 submit → source:schedule", async () => {
  const { id } = await newConversation();
  const release = await occupyConversation(id, [
    fauxAssistantMessage("第一段"),
    fauxAssistantMessage("定时提示词消费完成"),
  ]);
  const releaseRun = holdNextRun();

  const taskId = await createTask(
    ScheduleLlmTask,
    { conversationId: Number(id), prompt: "定时任务提示词-774", occurrenceId: "774-schedule-source" },
    Number(id),
  );

  await waitFor(async () => (await getQueue(id)).data.queue.length === 1, "定时任务 submit 进入队列");
  const row = (await getQueue(id)).data.queue[0];
  assert.equal(row.text, "定时任务提示词-774");
  assert.equal(row.source, "schedule", "定时任务 submit 登记为 schedule 来源");

  release();
  releaseRun();
  await waitRowGone(id, row.submissionId, "定时提示词被消费");
  await waitQueueEmpty(id, "AC-1(#774)：队列清空");
  await drainTask(taskId, "AC-1(#774)：定时任务");
});

test("AC-3(#774)：非 human 来源拒绝撤回且留在队列；human 撤回仍可用", async () => {
  const { id } = await newConversation();
  const release = await occupyConversation(id, [
    fauxAssistantMessage("第一段"),
    fauxAssistantMessage("边界消费完成"),
  ]);
  const releaseRun = holdNextRun();

  // 同一个队列里混两条：human 一条 + agent 一条。
  const humanId = await sendSteer(id, "人类的引导");
  const agentTaskId = await createTask(
    ReporterTask,
    { conversationId: Number(id), message: "派发消息-774", followUp: false },
    Number(id),
  );
  await waitFor(async () => (await getQueue(id)).data.queue.length === 2, "human + agent 两条同时排队");
  const agentRow = (await getQueue(id)).data.queue.find((row) => row.text === "派发消息-774");
  assert.equal(agentRow.source, "agent");

  // —— 非 human 来源：拒绝撤回，条目留在队列里。
  const rejected = await postJson("/api/steering-queue/abort", {
    conversationId: id,
    submissionId: agentRow.submissionId,
  });
  assert.equal(rejected.status, 200, "拒绝撤回不抛 500");
  assert.equal(rejected.data.ok, false, "响应能看出被拒（ok:false）");
  assert.equal(rejected.data.result, "source_not_human", "拒绝原因可读");
  assert.deepEqual(
    (await getQueue(id)).data.queue.map((row) => row.submissionId).sort(),
    [humanId, agentRow.submissionId].sort(),
    "被拒后 agent 条目仍留在队列里",
  );

  // —— human 来源：撤回照常可用。
  const humanAbort = await postJson("/api/steering-queue/abort", {
    conversationId: id,
    submissionId: humanId,
  });
  assert.equal(humanAbort.status, 200);
  assert.equal(humanAbort.data.ok, true, "human 撤回仍然成功");
  assert.equal(humanAbort.data.result, "aborted");
  assert.deepEqual(
    (await getQueue(id)).data.queue.map((row) => row.submissionId),
    [agentRow.submissionId],
    "撤回后只剩 agent 条目",
  );

  release();
  releaseRun();
  await waitRowGone(id, agentRow.submissionId, "agent 派发被消费");
  await waitQueueEmpty(id, "AC-3(#774)：队列清空");
  await drainTask(agentTaskId, "AC-3(#774)：agent 派发");
});

test("AC-2(#774)：来源登记缺失（等价于进程重启后）→ source 缺省、按未知来源拒绝撤回", async () => {
  const { id } = await newConversation();
  const release = await occupyConversation(id, [
    fauxAssistantMessage("第一段"),
    fauxAssistantMessage("重启后的排队条目"),
  ]);
  const releaseRun = holdNextRun();

  // 不经 HTTP 路由、直接经 durable 句柄排队：条目进 inbox，但没有任何来源登记。
  const conversation = await harness.conversation(Number(id), context);
  const orphan = await conversation.submit(
    { type: "input", content: "重启后来源未知的排队条目", whenBusy: "steer" },
    context,
  );
  await waitFor(async () => (await getQueue(id)).data.queue.length === 1, "未登记的条目进入队列");

  const row = (await getQueue(id)).data.queue[0];
  assert.equal(row.submissionId, String(orphan.id));
  assert.equal(row.source, undefined, "查不到来源登记时 source 缺省（不返回该字段）");
  assert.equal("source" in row, false, "响应里不出现 source 键");

  const rejected = await postJson("/api/steering-queue/abort", {
    conversationId: id,
    submissionId: row.submissionId,
  });
  assert.equal(rejected.status, 200, "拒绝撤回不抛 500");
  assert.equal(rejected.data.ok, false);
  assert.equal(rejected.data.result, "source_unknown", "未知来源按不可撤回处理");
  assert.deepEqual(
    (await getQueue(id)).data.queue.map((r) => r.submissionId),
    [row.submissionId],
    "被拒的条目仍留在队列里",
  );

  release();
  releaseRun();
  await waitRowGone(id, row.submissionId, "未登记的条目被消费");
  await waitQueueEmpty(id, "AC-2(#774)：队列清空");
});

// AC-1 第一条同时点名 MCP send_message —— 它走的是 mcp-server.mjs 自己的
// trackIfQueued 登记（不是 /api/send 那条），单独覆盖一例。
test("AC-1(#774)：MCP send_message 提交的排队条目同样带 source:human", async () => {
  const { createMcpToken } = await import("../src/mcp-tokens.mjs");
  const { token } = await createMcpToken({ name: "steering-queue-774" });
  const rpc = async (body, sessionId) => {
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        ...(sessionId === undefined ? {} : { "Mcp-Session-Id": sessionId }),
      },
      body: JSON.stringify(body),
    });
    return { status: res.status, headers: res.headers, data: await res.json().catch(() => null) };
  };
  const init = await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } });
  assert.equal(init.status, 200);
  const sessionId = init.headers.get("mcp-session-id");

  const { id } = await newConversation();
  const release = await occupyConversation(id, [
    fauxAssistantMessage("第一段"),
    fauxAssistantMessage("MCP 消息消费完成"),
  ]);
  const releaseRun = holdNextRun();

  const called = await rpc({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "send_message", arguments: { conversationId: id, content: "经 MCP 提交的引导" } },
  }, sessionId);
  assert.equal(called.status, 200);
  const sent = JSON.parse(called.data.result.content[0].text);
  assert.equal(sent.ok, true);

  await waitFor(async () => (await getQueue(id)).data.queue.length === 1, "MCP 提交进入队列");
  const row = (await getQueue(id)).data.queue[0];
  assert.equal(row.submissionId, sent.submissionId);
  assert.equal(row.source, "human", "MCP send_message 登记的来源同样是人");

  // 经 MCP 提交同样归人类可撤回。
  const aborted = await postJson("/api/steering-queue/abort", { conversationId: id, submissionId: row.submissionId });
  assert.equal(aborted.data.result, "aborted");

  release();
  releaseRun();
  await waitQueueEmpty(id, "AC-1(#774)：队列清空");
});
