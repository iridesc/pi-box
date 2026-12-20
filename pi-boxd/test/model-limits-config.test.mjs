// 票 #209 AC-1：配置形状 modelLimits 的读写与归一化。
//
// 覆盖：
// - 顶层 modelLimits 键为 provider/modelId，值为 { maxConcurrency: 正整数 }；
// - loadConfig/saveConfig 往返保留该字段（当前 v4 归一化只挑已知顶层字段，必须显式保留）；
// - 非法值（0 / 负数 / 非数字 / 缺字段）按不限处理（归一化时丢弃），不报错；
// - 未配置的模型 = 不限并发。
//
// 隔离：数据目录/MCP 配置全部指向 mkdtemp 临时目录（pi-box-runtime-guard 2.2/2.3）。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-model-limits-"));
process.env.PI_BOXD_DATA_DIR = join(root, "data");
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOX_MCP_CONFIG = join(root, "mcp.json");
await mkdir(process.env.PI_BOXD_DATA_DIR, { recursive: true });
await writeFile(process.env.PI_BOX_MCP_CONFIG, JSON.stringify({ mcpServers: {} }));

if (process.env.PI_BOXD_DATA_DIR.includes("/home/agent/.pi-boxd")) {
  throw new Error("测试拒绝使用生产数据目录 /home/agent/.pi-boxd");
}

const { loadConfig, saveConfig, modelLimitOf } = await import("../src/io.mjs");

test.after(async () => {
  await rm(root, { recursive: true, force: true });
});

test("AC-1：saveConfig → loadConfig 往返保留 modelLimits", async () => {
  await saveConfig({
    version: 4,
    defaultModel: { provider: "local-qwen", modelId: "qwen3-35b-a3b" },
    providers: { "local-qwen": { baseUrl: "http://x/v1", models: [{ id: "qwen3-35b-a3b" }] } },
    modelLimits: { "local-qwen/qwen3-35b-a3b": { maxConcurrency: 2 } },
  });
  const cfg = await loadConfig();
  assert.deepEqual(cfg.modelLimits, { "local-qwen/qwen3-35b-a3b": { maxConcurrency: 2 } }, "归一化必须保留 modelLimits");
});

test("AC-1：非法值（0 / 负数 / 非数字 / 缺字段）按不限处理而不是报错", async () => {
  await saveConfig({
    version: 4,
    defaultModel: null,
    providers: { p: { models: [{ id: "m" }] } },
    modelLimits: {
      "p/m": { maxConcurrency: 0 },
      "p/neg": { maxConcurrency: -5 },
      "p/text": { maxConcurrency: "abc" },
      "p/empty": {},
      "p/null": null,
      "p/float": { maxConcurrency: 1.5 },
      "p/good": { maxConcurrency: 3 },
    },
  });
  // 读取不抛错，且只剩合法项。
  const cfg = await loadConfig();
  assert.deepEqual(cfg.modelLimits, { "p/good": { maxConcurrency: 3 } }, "非法值被丢弃（= 不限）");
  assert.equal(modelLimitOf(cfg, "p", "m"), null, "0 按不限");
  assert.equal(modelLimitOf(cfg, "p", "neg"), null, "负数按不限");
  assert.equal(modelLimitOf(cfg, "p", "text"), null, "非数字按不限");
  assert.equal(modelLimitOf(cfg, "p", "empty"), null, "缺字段按不限");
  assert.equal(modelLimitOf(cfg, "p", "null"), null, "null 条目按不限");
  assert.equal(modelLimitOf(cfg, "p", "float"), null, "非整数按不限");
  assert.equal(modelLimitOf(cfg, "p", "good"), 3, "合法值按配置");
});

test("AC-1：未配置的模型不限并发（modelLimits 缺失 / 空）", async () => {
  await saveConfig({ version: 4, defaultModel: null, providers: {} });
  const cfg = await loadConfig();
  assert.deepEqual(cfg.modelLimits, {}, "没写 modelLimits → 归一化成空表");
  assert.equal(modelLimitOf(cfg, "any", "model"), null, "未配置 → 不限");
});

test("#219 AC-2/AC-3：modelLimitOf 支持候选来源 id（配置键与运行时实例 id 不同时仍命中）", async () => {
  await saveConfig({
    version: 4,
    defaultModel: null,
    providers: {},
    modelLimits: { "minimax-cn/MiniMax-M2.7": { maxConcurrency: 4 } },
  });
  const cfg = await loadConfig();
  assert.equal(modelLimitOf(cfg, "minimax", "MiniMax-M2.7"), null, "不传候选 → 只查实例自身键（历史行为）");
  assert.equal(modelLimitOf(cfg, "minimax", "MiniMax-M2.7", ["minimax", "minimax-cn"]), 4, "候选展开后命中配置键");
  assert.equal(modelLimitOf(cfg, "minimax", "other", ["minimax", "minimax-cn"]), null, "候选都不命中 → 不限");
});

test("AC-1：老配置（无 modelLimits）迁移后仍可读写，磁盘上写出的 JSON 保留该字段", async () => {
  // 直接写磁盘（模拟手写 config.json，没有 modelLimits 字段）。
  const configPath = join(process.env.PI_BOXD_DATA_DIR, "config.json");
  await writeFile(configPath, JSON.stringify({
    version: 4,
    defaultModel: { provider: "p", modelId: "m" },
    providers: { p: { models: [{ id: "m" }] } },
    modelLimits: { "p/m": { maxConcurrency: 4 } },
  }, null, 2));
  const cfg = await loadConfig();
  assert.deepEqual(cfg.modelLimits, { "p/m": { maxConcurrency: 4 } }, "磁盘上的 modelLimits 被归一化保留");
  // 再存一次（模拟 UI 保存）：字段不丢。
  await saveConfig(cfg);
  const raw = JSON.parse(await readFile(configPath, "utf-8"));
  assert.deepEqual(raw.modelLimits, { "p/m": { maxConcurrency: 4 } }, "保存后磁盘上的 modelLimits 不能丢");
});
