// 来源（provider）与模型（model）的配置规范：v4 schema、v3 迁移、校验、构建与解析。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pi-boxd-source-test-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
process.env.PI_BOX_MCP_CONFIG = join(root, "mcp.json");

const { loadConfig, saveConfig, customProviders, configuredProviders, enabledModelIds, ensureConfigMigrated } = await import("../src/io.mjs");
const { validateSourceEntry, buildCustomProvider, resolveApiKey, isBuiltinProvider } = await import("../src/providers.mjs");
const { initProvider, resolveModelRef, models } = await import("../src/model.mjs");

test.after(async () => {
  await rm(root, { recursive: true, force: true });
});

test("v3 → v4 迁移：两段合并成一个 map，同 id 冲突以自建定义为主", async () => {
  await saveConfig({
    version: 3,
    activeProvider: "strata-qwen-35b-a3b",
    providers: {
      deepseek: { apiKey: "sk-ds", baseUrl: "", models: ["deepseek-flash"] },
      // 历史遗留：同一个 id 同时出现在 providers 与 custom 两段
      "strata-qwen-35b-a3b": { apiKey: "legacy-key", baseUrl: "http://legacy/v1", models: ["qwen3-35b-a3b"] },
    },
    custom: {
      "strata-qwen-35b-a3b": {
        name: "本地 Qwen3 35B", baseUrl: "http://192.168.1.10:8000/v1", apiKey: "",
        api: "openai-completions", models: ["qwen3-35b-a3b"],
        reasoning: true, vision: false, contextWindow: 32768, maxTokens: 8192,
      },
    },
  });
  const cfg = await loadConfig();
  assert.equal(cfg.version, 4);
  assert.deepEqual(Object.keys(cfg.providers), ["deepseek", "strata-qwen-35b-a3b"]);

  // 内置来源：models 白名单变成 enabledModels。
  assert.deepEqual(cfg.providers.deepseek.enabledModels, ["deepseek-flash"]);
  assert.equal(cfg.providers.deepseek.models.length, 0);

  // 自建来源：端点级能力迁移为模型级。
  const local = cfg.providers["strata-qwen-35b-a3b"];
  assert.equal(local.baseUrl, "http://192.168.1.10:8000/v1", "自建定义的 baseUrl 优先于 legacy");
  assert.equal(local.models.length, 1);
  assert.equal(local.models[0].id, "qwen3-35b-a3b");
  assert.equal(local.models[0].reasoning, true);
  assert.deepEqual(local.models[0].input, ["text"]);
  assert.equal(local.models[0].contextWindow, 32768);
  assert.equal(local.models[0].maxTokens, 8192);
  assert.deepEqual(local.enabledModels, ["qwen3-35b-a3b"]);

  // activeProvider → defaultModel。
  assert.deepEqual(cfg.defaultModel, { provider: "strata-qwen-35b-a3b", modelId: "qwen3-35b-a3b" });
});

test("v3 迁移：只有 providers 段时也能迁到 v4（不丢 key）", async () => {
  await saveConfig({ version: 3, activeProvider: "openai", providers: { openai: { apiKey: "sk-o", models: ["gpt-4o"] } } });
  const cfg = await loadConfig();
  assert.equal(cfg.providers.openai.apiKey, "sk-o");
  assert.deepEqual(cfg.providers.openai.enabledModels, ["gpt-4o"]);
  assert.deepEqual(cfg.defaultModel, { provider: "openai", modelId: "gpt-4o" });
  assert.deepEqual(configuredProviders(cfg), ["openai"]);
});

test("v4 归一化：模型级字段补默认值，未识别字段透传保留", async () => {
  await saveConfig({
    version: 4,
    defaultModel: null,
    providers: {
      local: {
        name: " 本地 ", baseUrl: " http://x/v1 ", api: "openai-completions", apiKey: "k",
        models: [{ id: "m1", compat: { supportsStore: false } }],
        enabledModels: ["m1"],
        samplingParams: { temperature: 0.2 },
      },
    },
  });
  const cfg = await loadConfig();
  const entry = cfg.providers.local;
  assert.equal(entry.name, "本地");
  assert.equal(entry.baseUrl, "http://x/v1");
  assert.equal(entry.models[0].reasoning, false);
  assert.deepEqual(entry.models[0].input, ["text"]);
  assert.equal(entry.models[0].contextWindow, 128000);
  assert.equal(entry.models[0].maxTokens, 16384);
  assert.deepEqual(entry.models[0].compat, { supportsStore: false }, "模型级未知字段要保留");
  assert.deepEqual(entry.samplingParams, { temperature: 0.2 }, "来源级未知字段要保留");
});

test("validateSourceEntry：内置 id 与自建 id 的要求不同；id 不可改", () => {
  // 内置 id：只存差异，不要求 baseUrl / 模型定义。
  const builtin = validateSourceEntry("deepseek", { apiKey: "sk-x", enabledModels: ["deepseek-flash"] });
  assert.equal(builtin.apiKey, "sk-x");
  assert.deepEqual(builtin.enabledModels, ["deepseek-flash"]);
  assert.equal(builtin.models, undefined);

  // 自建 id：必须 baseUrl + 协议；模型允许为空（票 #440）。
  assert.throws(() => validateSourceEntry("mylocal", { models: [{ id: "m" }] }), /Base URL/);
  assert.throws(() => validateSourceEntry("mylocal", { baseUrl: "http://x/v1", api: "grpc", models: [{ id: "m" }] }), /Unknown protocol/);
  assert.throws(() => validateSourceEntry("Bad Id", { baseUrl: "http://x/v1", models: [{ id: "m" }] }), /lowercase letter/);

  // 票 #440：空模型列表合法，enabledModels 过滤后也是空。
  const empty = validateSourceEntry("mylocal", { baseUrl: "http://x/v1", api: "openai-completions", models: [], enabledModels: ["m"] });
  assert.deepEqual(empty.models, []);
  assert.deepEqual(empty.enabledModels, [], "空 models → enabledModels 过滤后为空");

  const custom = validateSourceEntry("mylocal", {
    baseUrl: "http://x/v1", api: "openai-completions", models: [{ id: "a" }, { id: "a" }],
  });
  assert.equal(custom.models.length, 1, "同 id 模型去重");

  // id 不允许改（被会话与 agent 引用）。
  assert.throws(
    () => validateSourceEntry("other", { baseUrl: "http://x/v1", models: [{ id: "m" }] }, { existing: { id: "mylocal" } }),
    /cannot be changed/,
  );
});

test("validateSourceEntry：thinkingLevel 统一 trim 口径（follow-up #413）：合法 trim、非法丢弃，与读取路径一致", async () => {
  const entry = validateSourceEntry("mylocal", {
    baseUrl: "http://x/v1",
    api: "openai-completions",
    models: [
      { id: "a", reasoning: true, thinkingLevel: " high " },
      { id: "b", reasoning: true, thinkingLevel: "bogus" },
    ],
  });
  assert.equal(entry.models[0].thinkingLevel, "high", "保存路径必须 trim，不能带空格落盘");
  assert.equal("thinkingLevel" in entry.models[1], false, "非法值丢弃（= 未设置）");

  // 往返一致：保存路径产出经读取路径读回后逐字相同。
  await saveConfig({
    version: 4,
    defaultModel: null,
    providers: { mylocal: entry },
  });
  const cfg = await loadConfig();
  assert.equal(cfg.providers.mylocal.models[0].thinkingLevel, "high");
  assert.equal("thinkingLevel" in cfg.providers.mylocal.models[1], false);
});

test("resolveApiKey：$ENV 插值，字面量原样返回", () => {
  process.env.PI_BOX_TEST_KEY = "secret-from-env";
  assert.equal(resolveApiKey("$PI_BOX_TEST_KEY"), "secret-from-env");
  assert.equal(resolveApiKey("${PI_BOX_TEST_KEY}"), "secret-from-env");
  assert.equal(resolveApiKey("sk-literal"), "sk-literal");
  assert.equal(resolveApiKey("$PI_BOX_MISSING_KEY"), "");
});

test("自建来源：模型级能力透传，可按 provider/modelId 引用", async () => {
  await saveConfig({
    version: 4,
    defaultModel: { provider: "mylocal", modelId: "m-big" },
    providers: {
      mylocal: {
        name: "本地", baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions", apiKey: "",
        models: [
          { id: "m-big", reasoning: true, input: ["text", "image"], contextWindow: 32768, maxTokens: 4096 },
          { id: "m-small", reasoning: false, input: ["text"], contextWindow: 8192, maxTokens: 1024 },
        ],
      },
    },
  });
  assert.deepEqual(customProviders(await loadConfig()), ["mylocal"]);
  assert.deepEqual(enabledModelIds(await loadConfig(), "mylocal"), ["m-big", "m-small"]);

  const hasReal = await initProvider();
  assert.equal(hasReal, true, "配置了自建来源就算有真实模型，不该回退 faux");
  assert.deepEqual(resolveModelRef("mylocal", "m-big"), { provider: "mylocal", modelId: "m-big" });
  assert.equal(resolveModelRef("mylocal", "nope"), null);

  const big = models.getModel("mylocal", "m-big");
  assert.ok(big);
  assert.equal(big.reasoning, true);
  assert.deepEqual(big.input, ["text", "image"]);
  assert.equal(big.contextWindow, 32768);
  assert.equal(big.maxTokens, 4096);
  assert.equal(big.cost.input, 0, "自建来源按零成本计");

  // 同一来源下不同模型的能力互不影响（v4 的核心改进）。
  const small = models.getModel("mylocal", "m-small");
  assert.ok(small);
  assert.equal(small.reasoning, false);
  assert.deepEqual(small.input, ["text"]);
  assert.equal(small.contextWindow, 8192);

  // 默认模型按 config.defaultModel 解析。
  assert.deepEqual(resolveModelRef("mylocal", "m-big"), { provider: "mylocal", modelId: "m-big" });
});

test("票 #440：0 模型自建来源——保存往返与 initProvider 不抛错", async () => {
  await saveConfig({
    version: 4,
    defaultModel: null,
    providers: {
      emptylocal: { name: "空壳", baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions", apiKey: "", models: [], enabledModels: [] },
      hasmodels: { name: "有模型", baseUrl: "http://127.0.0.1:9/v2", api: "openai-completions", apiKey: "", models: [{ id: "m1" }], enabledModels: ["m1"] },
    },
  });
  // GET /api/settings 的数据源：loadConfig 原样返回空模型来源。
  const cfg = await loadConfig();
  assert.deepEqual(cfg.providers.emptylocal.models, []);
  // 空壳可保存但不可加载：customProviders 只返回 models 非空的来源。
  assert.deepEqual(customProviders(cfg), ["hasmodels"]);

  // initProvider 不抛错；0 模型来源不进入可选来源，默认模型落在有模型的来源上。
  const hasReal = await initProvider();
  assert.equal(hasReal, true);
  assert.equal(models.getModel("emptylocal", "m1") ?? null, null, "0 模型来源没有可解析的模型");
  assert.deepEqual(resolveModelRef("emptylocal", "m1"), null);
  assert.deepEqual(resolveModelRef("hasmodels", "m1"), { provider: "hasmodels", modelId: "m1" });
});

test("票 #440：只有 0 模型来源时 initProvider 不抛错，回退 faux", async () => {
  await saveConfig({
    version: 4,
    defaultModel: null,
    providers: {
      emptyonly: { name: "只有空壳", baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions", apiKey: "", models: [], enabledModels: [] },
    },
  });
  // 关键锚点：不能解析出 modelId 为 undefined 的损坏默认模型。
  const hasReal = await initProvider();
  assert.equal(hasReal, false, "没有可选模型 → 回退 faux，不抛错");
});

test("buildCustomProvider：anthropic-messages 协议同样能构建", async () => {
  const p = await buildCustomProvider("anthropic-local", {
    name: "", baseUrl: "http://127.0.0.1:9", api: "anthropic-messages", apiKey: "k",
    models: [{ id: "claude-ish", reasoning: false, input: ["text"], contextWindow: 65536, maxTokens: 2048 }],
  });
  assert.equal(p.id, "anthropic-local");
  assert.equal((await p.getModels())[0].api, "anthropic-messages");
});

test("ensureConfigMigrated：旧配置启动时一次性落盘成 v4，之后不再改写", async () => {
  const { writeFile, readFile } = await import("node:fs/promises");
  const path = join(process.env.PI_BOXD_DATA_DIR, "config.json");
  await writeFile(path, JSON.stringify({
    version: 3,
    activeProvider: "openai",
    providers: { openai: { apiKey: "sk-x", models: ["gpt-4o"] } },
    custom: { mylocal: { baseUrl: "http://x/v1", models: ["m"] } },
  }));
  const first = await ensureConfigMigrated();
  assert.equal(first.migrated, true);
  assert.equal(first.version, 4);
  const onDisk = JSON.parse(await readFile(path, "utf-8"));
  assert.equal(onDisk.version, 4);
  assert.ok(onDisk.providers.openai);
  assert.ok(onDisk.providers.mylocal, "自定义来源也在迁移后的同一 map 里");
  assert.deepEqual(onDisk.defaultModel, { provider: "openai", modelId: "gpt-4o" });

  // 已经是 v4 → 不再改写（幂等）。
  const second = await ensureConfigMigrated();
  assert.equal(second.migrated, false);
});

test("isBuiltinProvider：内置目录决定 id 的语义", () => {
  assert.equal(isBuiltinProvider("deepseek"), true);
  assert.equal(isBuiltinProvider("minimax-cn"), true);
  assert.equal(isBuiltinProvider("mylocal"), false);
});
