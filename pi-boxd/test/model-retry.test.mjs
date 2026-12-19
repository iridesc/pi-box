// 票 #204（父 spec #202）：provider 级重试循环（withProviderRetry 包装 streamSimple）。
//
// 覆盖（逐条对应 issue 的 AC）：
// - AC-3：maxRetries=N → 最多 N 次重发；0 → 不重试；
// - AC-4：只对 isRetryableAssistantError 判定的错误重试，配额/计费/鉴权类立刻失败；
// - AC-5：已产生可见输出后不再重试；
// - AC-6：退避间隔 = min(1000×2^(n-1), 60000) 抖动后落在 [0.7×, 1.3×] 区间；
// - AC-7：未配置 retry 的 provider 默认 8 次，已配置按配置（读 config.json）；
// - AC-8：假 stream 模型——可重试错误 N 次后成功 → 总尝试 1+N；不可重试 → 1 次；
//         已出字错误 → 1 次；
// - AC-2：每次请求前读配置，中途改配置立刻生效（不用重启）。
//
// 隔离：数据目录/MCP 配置全部指向 mkdtemp 临时目录，动态 import 前设好
// （pi-box-runtime-guard 2.2/2.3），不碰生产 /home/agent/.pi-boxd。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-model-retry-"));
process.env.PI_BOXD_DATA_DIR = join(root, "data");
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOX_MCP_CONFIG = join(root, "mcp.json");
await mkdir(process.env.PI_BOXD_DATA_DIR, { recursive: true });
await writeFile(process.env.PI_BOX_MCP_CONFIG, JSON.stringify({ mcpServers: {} }));

// 强制隔离断言：任何路径落在生产数据目录内都拒绝执行。
if (process.env.PI_BOXD_DATA_DIR.includes("/home/agent/.pi-boxd")) {
  throw new Error("测试拒绝使用生产数据目录 /home/agent/.pi-boxd");
}

const {
  withProviderRetry,
  maxRetriesFromConfig,
  retryDelayMs,
  DEFAULT_MAX_RETRIES,
  BACKOFF_BASE_MS,
  BACKOFF_MAX_MS,
} = await import("../src/model-retry.mjs");
const { saveConfig, loadConfig } = await import("../src/io.mjs");
const { createAssistantMessageEventStream } = await import("@earendil-works/pi-ai/utils/event-stream");
const { isRetryableAssistantError } = await import("@earendil-works/pi-ai/utils/retry");

test.after(async () => {
  await rm(root, { recursive: true, force: true });
});

// ── 测试夹具 ────────────────────────────────────────────────────────────────

const MODEL = { api: "openai-completions", provider: "faux", id: "faux-1" };

function errorMessage(text) {
  return { role: "assistant", content: [], stopReason: "error", errorMessage: text, timestamp: Date.now() };
}

function textMessage(text) {
  return { role: "assistant", content: [{ type: "text", text }], stopReason: "stop", timestamp: Date.now() };
}

function partialEvent(text) {
  return { type: "text_delta", contentIndex: 0, delta: text, partial: textMessage(text) };
}

/**
 * 假 stream 模型（AC-8 的载体）：streamSimple 按脚本逐步产出事件。
 * 脚本步：{ emit: [...] }（按序 push 事件后 end(最后一个事件的消息)）、
 * { fail: errorMessage }、{ emitThenFail: [...] }（吐字后 error 事件收尾）。
 */
function fakeStreamModel(script) {
  const state = { calls: 0 };
  return {
    state,
    streamSimple() {
      const step = script[Math.min(state.calls, script.length - 1)];
      state.calls += 1;
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        if (step.throw) {
          stream.end(step.throw);
          return;
        }
        for (const event of step.emit ?? []) stream.push(event);
        if (step.fail !== undefined) {
          stream.push({ type: "error", reason: "error", error: step.fail });
          stream.end(step.fail);
        } else {
          const message = textMessage("ok");
          stream.push({ type: "done", message });
          stream.end(message);
        }
      });
      return stream;
    },
    getModel() { return MODEL; },
  };
}

const RETRYABLE = "503 overloaded, please retry";
const NON_RETRYABLE = "invalid api key: 401 unauthorized";

function harness(script, options = {}) {
  const sleeps = [];
  const reads = [];
  const fake = fakeStreamModel(script);
  const models = withProviderRetry(fake, {
    readMaxRetries: options.readMaxRetries ?? (async () => options.maxRetries ?? 0),
    sleep: async (ms) => { sleeps.push(ms); },
    random: options.random ?? (() => 0.5),
  });
  return { models, fake, sleeps, reads };
}

async function runOnce(models) {
  const stream = models.streamSimple(MODEL, { messages: [] }, {});
  const events = [];
  for await (const event of stream) events.push(event);
  return { events, message: await stream.result() };
}

// ── AC-8 / AC-3：尝试次数语义 ──────────────────────────────────────────────

test("AC-8/AC-3：可重试错误 2 次后成功 → 总尝试 3 次，结果成功", async () => {
  const { models, fake, sleeps } = harness(
    [
      { fail: errorMessage(RETRYABLE) },
      { fail: errorMessage(RETRYABLE) },
      { emit: [{ type: "start", partial: textMessage("") }] },
    ],
    { maxRetries: 2 },
  );
  const { message } = await runOnce(models);
  assert.equal(fake.state.calls, 3, "总尝试次数 = 1 + 2");
  assert.equal(message.stopReason, "stop");
  assert.equal(sleeps.length, 2, "每次重发前退避一次");
});

test("AC-3：maxRetries=0 → 可重试错误也只试 1 次", async () => {
  const { models, fake } = harness([{ fail: errorMessage(RETRYABLE) }], { maxRetries: 0 });
  const { message } = await runOnce(models);
  assert.equal(fake.state.calls, 1);
  assert.equal(message.stopReason, "error");
});

test("AC-3/AC-8：错误持续可重试 → 恰好重发 maxRetries 次后以错误收尾", async () => {
  const { models, fake } = harness([{ fail: errorMessage(RETRYABLE) }], { maxRetries: 3 });
  const { message } = await runOnce(models);
  assert.equal(fake.state.calls, 4, "1 次初始 + 3 次重发");
  assert.equal(message.errorMessage, RETRYABLE);
});

// ── AC-4：只重试可重试错误 ─────────────────────────────────────────────────

test("AC-4：不可重试错误（鉴权/配额）立刻失败，只试 1 次", async () => {
  // 先固定分类口径本身：配额/鉴权不可重试，overloaded/网络类可重试。
  assert.equal(isRetryableAssistantError(errorMessage(RETRYABLE)), true);
  assert.equal(isRetryableAssistantError(errorMessage("insufficient_quota: billing hard limit reached")), false);
  assert.equal(isRetryableAssistantError(errorMessage(NON_RETRYABLE)), false);

  const { models, fake } = harness([{ fail: errorMessage(NON_RETRYABLE) }], { maxRetries: 3 });
  const { message } = await runOnce(models);
  assert.equal(fake.state.calls, 1, "不可重试错误不重发");
  assert.equal(message.stopReason, "error");
});

// ── AC-5：已出字不重发 ─────────────────────────────────────────────────────

test("AC-5：流已吐字后再出可重试错误 → 不重发，只试 1 次", async () => {
  const { models, fake, sleeps } = harness(
    [{ emit: [partialEvent("已经开始吐字")], fail: errorMessage(RETRYABLE) }],
    { maxRetries: 3 },
  );
  const { message } = await runOnce(models);
  assert.equal(fake.state.calls, 1, "已产生可见输出后不再重试");
  assert.equal(message.stopReason, "error");
  assert.equal(sleeps.length, 0);
});

test("AC-5：只有空文本块/空 delta 不算已出字，仍可重试", async () => {
  const { models, fake } = harness(
    [
      { emit: [{ type: "start", partial: textMessage("") }], fail: errorMessage(RETRYABLE) },
      { emit: [partialEvent("")], fail: errorMessage(RETRYABLE) },
      { emit: [{ type: "start", partial: textMessage("") }] },
    ],
    { maxRetries: 2 },
  );
  const { message } = await runOnce(models);
  assert.equal(fake.state.calls, 3, "空 delta 不算吐字，应继续重发");
  assert.equal(message.stopReason, "stop");
});

// ── AC-6：退避区间 ─────────────────────────────────────────────────────────

test("AC-6：退避延迟落在 [0.7×, 1.3×] × min(1000×2^(n-1), 60000)", async () => {
  for (const random of [() => 0, () => 1, () => 0.37]) {
    for (let n = 1; n <= 12; n += 1) {
      const base = Math.min(BACKOFF_BASE_MS * 2 ** (n - 1), BACKOFF_MAX_MS);
      const delay = retryDelayMs(n, random);
      assert.ok(delay >= 0.7 * base - 1, `n=${n} random=${random()} 下界：${delay} < ${0.7 * base}`);
      assert.ok(delay <= 1.3 * base + 1, `n=${n} random=${random()} 上界：${delay} > ${1.3 * base}`);
    }
  }
  // 60s 封顶后仍然有界。
  assert.ok(retryDelayMs(50, () => 1) <= 1.3 * BACKOFF_MAX_MS + 1);
});

test("AC-6：包装器实际 sleep 的间隔在退避区间内", async () => {
  const { models, sleeps } = harness(
    [{ fail: errorMessage(RETRYABLE) }, { fail: errorMessage(RETRYABLE) }, { fail: errorMessage(RETRYABLE) }],
    { maxRetries: 3, random: () => 1 },
  );
  await runOnce(models);
  // random=1 → 抖动系数 1.3：第 n 次重发 = 1.3 × min(1000×2^(n-1), 60000)。
  assert.deepEqual(sleeps, [Math.round(1.3 * 1000), Math.round(1.3 * 2000), Math.round(1.3 * 4000)]);
});

// ── AC-7 / AC-2：配置读取 ──────────────────────────────────────────────────

test("AC-7：maxRetriesFromConfig —— 未配置默认 8，已配置按配置，非法值回落默认", () => {
  assert.equal(DEFAULT_MAX_RETRIES, 8);
  assert.equal(maxRetriesFromConfig({ providers: {} }, "faux"), 8);
  assert.equal(maxRetriesFromConfig({ providers: { faux: {} } }, "faux"), 8);
  assert.equal(maxRetriesFromConfig({ providers: { faux: { retry: { maxRetries: 0 } } } }, "faux"), 0);
  assert.equal(maxRetriesFromConfig({ providers: { faux: { retry: { maxRetries: 5 } } } }, "faux"), 5);
  assert.equal(maxRetriesFromConfig({ providers: { faux: { retry: { maxRetries: -1 } } } }, "faux"), 8);
  assert.equal(maxRetriesFromConfig({ providers: { faux: { retry: { maxRetries: "abc" } } } }, "faux"), 8);
  assert.equal(maxRetriesFromConfig(null, "faux"), 8);
});

test("AC-7：默认读取路径真读 config.json（providers.<id>.retry.maxRetries）", async () => {
  await saveConfig({
    version: 4,
    defaultModel: null,
    providers: { faux: { retry: { maxRetries: 2 } }, other: { retry: { maxRetries: 6 } } },
  });
  const cfg = await loadConfig();
  assert.equal(cfg.providers.faux.retry.maxRetries, 2, "未知字段 retry 透传保留");
  const { readMaxRetriesFromDisk } = await import("../src/model-retry.mjs");
  assert.equal(await readMaxRetriesFromDisk("faux"), 2);
  assert.equal(await readMaxRetriesFromDisk("other"), 6);
  assert.equal(await readMaxRetriesFromDisk("missing"), DEFAULT_MAX_RETRIES);
});

test("AC-2：每次请求前读配置 —— 流内重发前改配置立刻生效", async () => {
  // 第一次请求读 2（允许重发）；重发前把配置改小 → 下一次请求读到 0，不再重发。
  let configured = 2;
  const readCount = { n: 0 };
  const fake = fakeStreamModel([{ fail: errorMessage(RETRYABLE) }]);
  const models = withProviderRetry(fake, {
    readMaxRetries: async () => { readCount.n += 1; return configured; },
    sleep: async () => { configured = 0; }, // 模拟退避期间用户保存了新配置
    random: () => 0.5,
  });
  await runOnce(models);
  assert.equal(readCount.n, 2, "初始请求与每次重发前各读一次");
  assert.equal(fake.state.calls, 2, "改小后只剩 1 次初始 + 1 次重发就停");
});

// ── 透传：其余成员不受影响 ─────────────────────────────────────────────────

test("包装器：非 streamSimple 成员原样透传", () => {
  const marker = { sentinel: true };
  const models = withProviderRetry({ getModel: () => marker, other: 42 });
  assert.equal(models.getModel(), marker);
  assert.equal(models.other, 42);
});