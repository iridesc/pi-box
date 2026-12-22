// 票 #209 AC-10 生产路径回归（tester round 2 定位的缺陷）：
// 真实 /api/state 走 runtime.mjs 的 forwardProxy 转发代理 —— 旧实现用 WeakMap
// （以裸 harness 为键）挂闸门，代理键永远查不到 → 排队会话在生产路径恒显示
// running、从不出现 queued。这里全程经过 bootRuntime 装配的代理断言：
// - modelGateOf(代理) 必须拿到闸门；
// - boxSnapshot(代理) 里排队等额度的会话 status === "queued"。
//
// 隔离：临时 DATA_DIR / MCP 配置 / 工作区（pi-box-runtime-guard），不碰生产、不监听端口。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-model-gate-proxy-"));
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
await mkdir(join(root, "data"), { recursive: true });
await writeFile(join(root, "mcp.json"), JSON.stringify({ mcpServers: {} }));

assert.ok(root.startsWith(tmpdir()), "临时根目录应在系统 tmpdir 下");
assert.ok(!process.env.PI_BOXD_DATA_DIR.includes("/home/agent/.pi-boxd"), "绝不使用生产数据目录");

const { initProvider, getFaux, models } = await import("../src/model.mjs");
const { saveConfig } = await import("../src/io.mjs");
const { boxSnapshot } = await import("../src/box-snapshot.mjs");
const { modelGateOf } = await import("../src/model-gate-handle.mjs");
const { bootRuntime, getRuntime, closeScheduler, harness: proxyHarness, context } = await import("../src/runtime.mjs");
const { fauxAssistantMessage } = await import("@earendil-works/pi-ai/providers/faux");

// 上限 1：holder 占住后，waiter 必须进闸门排队。
await saveConfig({
  version: 4,
  defaultModel: { provider: "faux", modelId: "faux-1" },
  providers: { faux: {} },
  modelLimits: { "faux/faux-1": { maxConcurrency: 1 } },
});

await initProvider();
const faux = getFaux();

// 挂住 holder 的模型请求（把运行钉在「持有额度」状态）。
const originalStreamSimple = models.streamSimple.bind(models);
let releaseHolder;
const holderGate = new Promise((resolve) => { releaseHolder = resolve; });
let holderHoldActive = false;
models.streamSimple = (model, context, options) => {
  const outer = originalStreamSimple(model, context, options);
  if (!holderHoldActive) return outer;
  holderHoldActive = false;
  return {
    [Symbol.asyncIterator]: () => {
      const inner = outer[Symbol.asyncIterator]();
      return {
        async next() {
          await holderGate;
          return inner.next();
        },
      };
    },
    result: () => outer.result(),
  };
};

const rt = await bootRuntime();
// 生产路径的关键：index.mjs 传给 routes / boxSnapshot 的是 runtime.mjs 模块导出的
// 转发代理（bootRuntime 返回的 rt.harness 是裸对象，不是同一条路径）。

let holderId = null;
let waiterId = null;

async function newConversationId() {
  const conv = await proxyHarness.createConversation(
    {
      ownership: { kind: "ownerless" },
      agent: {
        model: { provider: "faux", modelId: "faux-1" },
        instructions: "代理路径 AC-10 回归会话。",
        tools: [],
        cwd: process.env.PI_BOX_WORKSPACE,
      },
    },
    context,
  );
  return String(conv.id);
}

async function waitFor(predicate, label, { timeout = 30_000, interval = 20 } = {}) {
  const deadline = Date.now() + timeout;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) throw new Error(`等待超时：${label}`);
    await new Promise((r) => setTimeout(r, interval));
  }
}

test.after(async () => {
  releaseHolder?.();
  closeScheduler();
  try {
    await getRuntime().harness.close(getRuntime().context);
    await getRuntime().mcpBridge.close();
  } catch { /* 清理失败不影响测试结论 */ }
  await rm(root, { recursive: true, force: true });
});

test("AC-10（生产路径）：转发代理下 modelGateOf 拿得到闸门，排队会话 status=queued", async () => {
  // 1) 直接证明修复：代理键也能解析出闸门（旧 WeakMap 实现这里返回 null）。
  const gate = modelGateOf(proxyHarness);
  assert.ok(gate, "modelGateOf(转发代理) 必须拿到闸门（WeakMap 裸键缺陷的回归点）");

  // 2) 真实排队场景：holder 占住上限 1，waiter 进闸门。
  holderId = await newConversationId();
  waiterId = await newConversationId();
  faux.setResponses([fauxAssistantMessage("holder 完"), fauxAssistantMessage("waiter 完")]);

  holderHoldActive = true;
  const holderSub = await (await proxyHarness.conversation(Number(holderId), context))
    .submit({ type: "input", content: "占住额度" }, context);
  await waitFor(() => gate.gate.isHolder("faux/faux-1", holderId), "holder 持有额度");
  const waiterSub = await (await proxyHarness.conversation(Number(waiterId), context))
    .submit({ type: "input", content: "排队" }, context);
  await waitFor(() => gate.isQueued(waiterId), "waiter 排队等额度");

  // 3) 生产快照路径（经代理的 boxSnapshot，/api/state 同款）：queued 是独立一档。
  const snap = await boxSnapshot(proxyHarness);
  const waiterEntry = snap.conversations.find((c) => c.id === waiterId);
  const holderEntry = snap.conversations.find((c) => c.id === holderId);
  assert.equal(waiterEntry?.status, "queued", "排队中的会话在生产快照里是 queued（修复前恒为 running）");
  assert.equal(holderEntry?.status, "running", "持有额度的会话是 running");

  // 4) 收尾：放行 → waiter 自动完成 → 回落 idle。
  releaseHolder();
  const settledWaiter = await waiterSub.wait(context);
  assert.equal(settledWaiter.status, "done");
  await holderSub.wait(context).catch(() => {});
  await waitFor(async () => {
    const after = await boxSnapshot(proxyHarness);
    return after.conversations.find((c) => c.id === waiterId)?.status === "idle";
  }, "完成后回落 idle");
});