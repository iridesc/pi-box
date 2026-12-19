// 票 #203（父 spec #202）：providers.<id>.retry 配置形状 + 退避纯函数与默认值。
//
// 隔离：数据目录 / 工作区 / MCP 配置全部指向 mkdtemp 临时目录，动态 import 前设好；
// 断言不含生产路径（pi-box-runtime-guard 规程）。

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-retry-backoff-test-"));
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
  RETRY_BACKOFF_BASE_MS,
  RETRY_BACKOFF_FACTOR,
  RETRY_BACKOFF_CAP_MS,
  RETRY_JITTER_RATIO,
  DEFAULT_MAX_RETRIES,
  MAX_MAX_RETRIES,
  baseRetryDelayMs,
  retryDelayMs,
  parseMaxRetries,
  maxRetriesFromConfig,
} = await import("../src/retry-backoff.mjs");
const { loadConfig, saveConfig } = await import("../src/io.mjs");

test.after(async () => {
  await rm(root, { recursive: true, force: true });
});

// ---------- AC-1：normalizeSourceEntry 支持 retry 的读写 ----------

test("AC-1：retry.maxRetries 写进 config.json 再读回等价，未知字段照旧透传", async () => {
  await saveConfig({
    version: 4,
    defaultModel: null,
    providers: {
      faux: {
        name: "Faux",
        apiKey: "k",
        baseUrl: "http://faux/v1",
        api: "openai-completions",
        models: [],
        enabledModels: ["faux-1"],
        retry: { maxRetries: 5 },
        futureField: "keep-me", // 条目级未知字段：透传不丢
      },
    },
    modelLimits: {},
  });
  const cfg = await loadConfig();
  assert.deepEqual(cfg.providers.faux.retry, { maxRetries: 5 });
  assert.equal(cfg.providers.faux.futureField, "keep-me", "条目未知字段透传");

  // 再写回（模拟「读回 → 保存」一轮）：retry 与未知字段都保持等价。
  await saveConfig(cfg);
  const cfg2 = await loadConfig();
  assert.deepEqual(cfg2, cfg, "写→读→写→读 等价");

  // retry 内部的未来未知字段同样透传。
  await saveConfig({
    version: 4,
    defaultModel: null,
    providers: { faux: { retry: { maxRetries: 3, futureKnob: true } } },
    modelLimits: {},
  });
  const cfg3 = await loadConfig();
  assert.deepEqual(cfg3.providers.faux.retry, { maxRetries: 3, futureKnob: true });
});

test("AC-1：没有 retry 字段的条目不会被打上 retry 键（配置不被污染）", async () => {
  await saveConfig({
    version: 4,
    defaultModel: null,
    providers: { plain: { name: "P", apiKey: "", baseUrl: "", api: "", models: [], enabledModels: [] } },
    modelLimits: {},
  });
  const cfg = await loadConfig();
  assert.equal("retry" in cfg.providers.plain, false);
});

// ---------- AC-2：缺省 8；显式 0 得到 0（0 ≠ 缺省） ----------

test("AC-2：retry / maxRetries 缺失时解析给默认 8，显式 0 得到 0", async () => {
  assert.equal(DEFAULT_MAX_RETRIES, 8);

  await saveConfig({
    version: 4,
    defaultModel: null,
    providers: {
      noRetry: {},
      emptyRetry: { retry: {} },
      noMaxRetries: { retry: { futureKnob: 1 } },
      zero: { retry: { maxRetries: 0 } },
      five: { retry: { maxRetries: 5 } },
    },
    modelLimits: {},
  });
  const cfg = await loadConfig();

  assert.equal(maxRetriesFromConfig(cfg, "noRetry"), 8, "retry 缺失 → 默认 8");
  assert.equal(maxRetriesFromConfig(cfg, "emptyRetry"), 8, "retry:{} → 默认 8");
  assert.equal(maxRetriesFromConfig(cfg, "noMaxRetries"), 8, "maxRetries 缺失 → 默认 8");
  assert.equal(maxRetriesFromConfig(cfg, "zero"), 0, "显式 0 → 0（0 ≠ 缺省，本条固定该口径）");
  assert.equal(maxRetriesFromConfig(cfg, "five"), 5);
  assert.equal(maxRetriesFromConfig(null, "zero"), 8, "cfg 为 null → 默认 8");
});

// ---------- AC-3：非法值明确拒绝，路径写清 ----------

test("AC-3：parseMaxRetries 拒绝负数/小数/非数字/NaN/Infinity/>100，错误消息带完整路径", () => {
  const bad = [
    [-1, "负数"],
    [-0.5, "负小数"],
    [1.5, "小数"],
    ["abc", "非数字字符串"],
    [NaN, "NaN"],
    [Infinity, "Infinity"],
    ["", "空串"],
    [null, "null"],
    [true, "布尔"],
    [{}, "对象"],
    [101, ">100"],
    ["101", "字符串 >100"],
  ];
  for (const [value, label] of bad) {
    assert.throws(
      () => parseMaxRetries(value, "faux"),
      (err) => {
        assert.ok(
          err.message.includes("providers.faux.retry.maxRetries"),
          `${label}：错误消息应含完整配置路径，实际「${err.message}」`,
        );
        return true;
      },
      `${label} 应被拒绝`,
    );
  }

  // 合法值：0、100、正整数、数字字符串（界面输入框）。
  assert.equal(parseMaxRetries(0, "faux"), 0);
  assert.equal(parseMaxRetries(100, "faux"), 100);
  assert.equal(parseMaxRetries(5, "faux"), 5);
  assert.equal(parseMaxRetries("5", "faux"), 5, "数字字符串按数字解析");
  assert.equal(MAX_MAX_RETRIES, 100);
});

test("AC-3：非法 maxRetries 写进 config.json 再读回时被丢弃（回落默认 8），不阻断加载", async () => {
  await saveConfig({
    version: 4,
    defaultModel: null,
    providers: { faux: { retry: { maxRetries: -1 } }, odd: { retry: { maxRetries: 1.5 } } },
    modelLimits: {},
  });
  const cfg = await loadConfig(); // 不应抛错：非法 retry 字段被丢弃
  assert.equal(cfg.providers.faux.retry, undefined, "负数 retry 被丢弃");
  assert.equal(cfg.providers.odd.retry, undefined, "小数 retry 被丢弃");
  assert.equal(maxRetriesFromConfig(cfg, "faux"), 8, "丢弃后回落默认 8");
});

// ---------- AC-4 / AC-5：退避纯函数、常量与时间表 ----------

test("AC-5：常量固定 —— base=1000、factor=2、cap=60000、jitter=30%、默认 8", () => {
  assert.equal(RETRY_BACKOFF_BASE_MS, 1000);
  assert.equal(RETRY_BACKOFF_FACTOR, 2);
  assert.equal(RETRY_BACKOFF_CAP_MS, 60000);
  assert.equal(RETRY_JITTER_RATIO, 0.3);
  assert.equal(DEFAULT_MAX_RETRIES, 8);
});

test("AC-4/AC-5：baseRetryDelayMs 时间表固定 —— 1→1s … 6→32s，7 及以后封顶 60s", () => {
  const schedule = { 1: 1000, 2: 2000, 3: 4000, 4: 8000, 5: 16000, 6: 32000, 7: 60000, 8: 60000, 20: 60000 };
  for (const [attempt, expected] of Object.entries(schedule)) {
    assert.equal(baseRetryDelayMs(Number(attempt)), expected, `attempt=${attempt} 应为 ${expected}ms`);
  }
  assert.equal(baseRetryDelayMs(0), 1000, "attempt<1 按 1 处理");
  assert.equal(baseRetryDelayMs(-3), 1000, "负数按 1 处理");
});

test("AC-4：retryDelayMs 抖动在 [0.7d, 1.3d]，随机源注入可固定到端点", async () => {
  for (const attempt of [1, 2, 3, 7, 10]) {
    const base = baseRetryDelayMs(attempt);
    assert.equal(retryDelayMs(attempt, () => 0), Math.round(base * 0.7), `attempt=${attempt} 下界`);
    assert.equal(retryDelayMs(attempt, () => 1), Math.round(base * 1.3), `attempt=${attempt} 上界`);
    // 区间内任取随机源都落在 [0.7d, 1.3d]。
    for (const r of [0, 0.13, 0.5, 0.87, 1]) {
      const d = retryDelayMs(attempt, () => r);
      assert.ok(d >= base * 0.7 - 0.5 && d <= base * 1.3 + 0.5, `attempt=${attempt}, r=${r} 越界：${d}`);
    }
  }
  // model-retry.mjs（#204 重试循环）复用同一实现：导出一致。
  const mr = await import("../src/model-retry.mjs");
  assert.equal(mr.retryDelayMs(3, () => 0.5), retryDelayMs(3, () => 0.5));
  assert.equal(mr.DEFAULT_MAX_RETRIES, DEFAULT_MAX_RETRIES);
});

// ---------- AC-6：为什么默认是 8（累计等待判据） ----------

test("AC-6：8 次重试最好抖动累计 > 120s（128.1s）；7 次最坏 159.9s、最好 86.1s", () => {
  const sum = (n, random) => {
    let total = 0;
    for (let attempt = 1; attempt <= n; attempt += 1) total += retryDelayMs(attempt, random);
    return total;
  };
  // 抖动前的基准和：1+2+4+8+16+32+60+60 = 183s；7 次：1+2+4+8+16+32+60 = 123s。
  const best8 = sum(8, () => 0);   // 0.7 × 183s
  const worst7 = sum(7, () => 1);  // 1.3 × 123s
  const best7 = sum(7, () => 0);   // 0.7 × 123s

  assert.equal(best8, 128100, "8 次最好抖动累计应为 128.1s");
  assert.ok(best8 > 120000, "判据：8 次即使在最好抖动下累计也 > 120s —— 这是默认 8 的理由");
  assert.equal(worst7, 159900, "7 次最坏抖动累计应为 159.9s");
  assert.equal(best7, 86100, "7 次最好抖动累计只有 86.1s（< 120s，不够）—— 7 不够、8 够");
});