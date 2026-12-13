// 自定义端点（本地推理服务 / OpenAI・Anthropic 兼容网关）：
// 配置归一化、输入校验、provider 构建与模型引用解析。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pi-boxd-custom-test-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
// 隔离真实 MCP 配置，避免测试连线上 server。
process.env.PI_BOX_MCP_CONFIG = join(root, "mcp.json");

const { loadConfig, saveConfig, customProviders } = await import("../src/io.mjs");
const { validateCustomEntry, buildCustomProvider } = await import("../src/providers.mjs");
const { initProvider, resolveModelRef, models } = await import("../src/model.mjs");

test.after(async () => {
  await rm(root, { recursive: true, force: true });
});

test("自定义配置归一化：旧配置无 custom 段 → 空对象；缺省字段补默认值", async () => {
  await saveConfig({ version: 3, activeProvider: "openai", providers: {} });
  assert.deepEqual((await loadConfig()).custom, {});

  await saveConfig({
    version: 3,
    activeProvider: "mylocal",
    providers: {},
    custom: { mylocal: { baseUrl: "http://127.0.0.1:9/v1", models: ["qwen4-35b"] } },
  });
  const cfg = await loadConfig();
  assert.equal(cfg.custom.mylocal.api, "openai-completions", "缺省协议是 OpenAI 兼容");
  assert.equal(cfg.custom.mylocal.contextWindow, 131072);
  assert.equal(cfg.custom.mylocal.maxTokens, 8192);
  assert.deepEqual(customProviders(cfg), ["mylocal"]);

  // baseUrl 或模型列表为空 → 不算有效端点（不加载）。
  await saveConfig({
    version: 3, activeProvider: "openai", providers: {},
    custom: { broken: { baseUrl: "", models: [] } },
  });
  assert.deepEqual(customProviders(await loadConfig()), []);
});

test("validateCustomEntry：撞名/非法 ID/非法 baseUrl/非法协议/空模型列表都要拒绝", () => {
  assert.throws(() => validateCustomEntry("openai", { baseUrl: "http://x/v1", models: ["a"] }), /冲突/);
  assert.throws(() => validateCustomEntry("Bad Id", { baseUrl: "http://x/v1", models: ["a"] }), /小写字母/);
  assert.throws(() => validateCustomEntry("mylocal", { baseUrl: "ftp://x", models: ["a"] }), /http/);
  assert.throws(() => validateCustomEntry("mylocal", { baseUrl: "http://x/v1", models: [] }), /模型 ID/);
  assert.throws(() => validateCustomEntry("mylocal", { baseUrl: "http://x/v1", models: ["a"], api: "grpc" }), /协议/);
  // 字符串模型列表按逗号/空白拆分并去重。
  const entry = validateCustomEntry("mylocal", {
    baseUrl: "http://x/v1", models: "a, b, a", api: "anthropic-messages",
  });
  assert.deepEqual(entry.models, ["a", "b"]);
  assert.equal(entry.api, "anthropic-messages");
});

test("buildCustomProvider：无 key 也能加载，模型可按 provider/modelId 引用", async () => {
  await saveConfig({
    version: 3,
    activeProvider: "mylocal",
    providers: {},
    custom: {
      mylocal: {
        name: "本地", baseUrl: "http://127.0.0.1:9/v1", apiKey: "",
        api: "openai-completions", models: ["qwen4-35b"],
        reasoning: true, vision: true,
        contextWindow: 32768, maxTokens: 4096,
      },
    },
  });
  const hasReal = await initProvider();
  assert.equal(hasReal, true, "配置了自定义端点就算有真实模型，不该回退 faux");

  assert.deepEqual(resolveModelRef("mylocal", "qwen4-35b"), { provider: "mylocal", modelId: "qwen4-35b" });
  assert.equal(resolveModelRef("mylocal", "nope"), null);

  const model = models.getModel("mylocal", "qwen4-35b");
  assert.ok(model, "模型应注册进 Models");
  assert.equal(model.contextWindow, 32768);
  assert.equal(model.maxTokens, 4096);
  assert.equal(model.cost.input, 0, "自定义端点按零成本计");
  assert.equal(model.baseUrl, "http://127.0.0.1:9/v1");
  assert.equal(model.reasoning, true, "reasoning 能力应透传");
  assert.deepEqual(model.input, ["text", "image"], "vision 能力应透传");

  // 未声明 reasoning/vision 时保持保守默认（纯文本、非推理）。
  const plain = models.getModel("mylocal", "qwen4-35b");
  assert.ok(plain);
  const textOnly = await buildCustomProvider("plain-local", {
    name: "", baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions",
    models: ["m"], contextWindow: 8192, maxTokens: 1024, apiKey: "",
  });
  const plainModel = (await textOnly.getModels())[0];
  assert.equal(plainModel.reasoning, false);
  assert.deepEqual(plainModel.input, ["text"]);

  // anthropic-messages 协议同样能构建。
  const anthropic = await buildCustomProvider("anthropic-local", {
    name: "", baseUrl: "http://127.0.0.1:9", api: "anthropic-messages",
    models: ["claude-ish"], contextWindow: 65536, maxTokens: 2048, apiKey: "k",
  });
  assert.equal(anthropic.id, "anthropic-local");
  assert.equal((await anthropic.getModels())[0].api, "anthropic-messages");
});

test("保存内置厂商配置不会丢掉 custom 段（routes 的 next 构造带 custom）", async () => {
  await saveConfig({
    version: 3, activeProvider: "mylocal", providers: {},
    custom: { mylocal: { baseUrl: "http://127.0.0.1:9/v1", models: ["qwen4-35b"] } },
  });
  // 模拟 /api/settings POST 的 next 构造：providers 合并 + custom 原样保留。
  const old = await loadConfig();
  const next = {
    version: 3,
    activeProvider: "openai",
    providers: { ...old.providers, openai: { apiKey: "sk-test", baseUrl: "", models: ["gpt-4o"] } },
    custom: old.custom ?? {},
  };
  await saveConfig(next);
  const cfg = await loadConfig();
  assert.deepEqual(customProviders(cfg), ["mylocal"]);
});
