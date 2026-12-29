// Agent 独立模型配置单测：只接受精确 provider/modelId 或模型组 group:<组 id>（票 #666）。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-agent-model-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
process.env.PI_BOX_USER_SKILLS_DIR = join(root, "skills-user");
process.env.PI_BOX_BUILTIN_SKILLS_DIR = join(root, "skills-builtin");
await mkdir(process.env.PI_BOX_WORKSPACE, { recursive: true });

const { initProvider } = await import("../src/model.mjs");
const { saveConfig } = await import("../src/io.mjs");
const { resolveAgentModel, resolveGroupModels, validateModelRef } = await import("../src/agents.mjs");

assert.ok(!process.env.PI_BOXD_DATA_DIR.includes("/home/agent/.pi-boxd"), "绝不使用生产数据目录");

test.after(async () => {
  await rm(root, { recursive: true, force: true });
});

test("validateModelRef 只接受精确的 provider/modelId 或 group:<组 id>", () => {
  assert.equal(validateModelRef(null), null);
  assert.equal(validateModelRef(""), null);
  assert.equal(validateModelRef("openai/gpt-4o"), "openai/gpt-4o");
  // modelId 自身可以带 /（如 OpenRouter）
  assert.equal(validateModelRef("openrouter/anthropic/claude-sonnet-4-5"), "openrouter/anthropic/claude-sonnet-4-5");
  assert.throws(() => validateModelRef("gpt-4o"), /shorthand not supported/);
  assert.throws(() => validateModelRef("openai/"), /shorthand not supported/);
  assert.throws(() => validateModelRef("/gpt-4o"), /shorthand not supported/);
  // 票 #666 AC-5：模型组引用 group:<组 id>
  assert.equal(validateModelRef("group:main"), "group:main");
  assert.throws(() => validateModelRef("group:"), /group:<group id>/);
  assert.throws(() => validateModelRef("group:   "), /group:<group id>/);
});

test("resolveAgentModel 只解析精确引用，简写回退全局模型", async () => {
  await initProvider(); // 测试环境无来源，回退 faux
  const fallback = await resolveAgentModel(null);
  assert.deepEqual(await resolveAgentModel("faux/faux-1"), { provider: "faux", modelId: "faux-1" });
  // 简写不再参与匹配，直接回退到全局模型（同一引用）
  assert.equal(await resolveAgentModel("faux-1"), fallback);
  assert.equal(await resolveAgentModel("missing/model"), fallback);
  assert.equal(await resolveAgentModel("faux/"), fallback);
});

test("票 #666 AC-6：group:<id> 解析为组内可解析成员；组不存在 / 解析不到回落全局默认", async () => {
  // 自建来源 local-test 会加载进运行时（m-a / m-b）；内置 openai 无 key 不加载
  // → “openai/gpt-4o” 是已配置但运行时解析不到的成员（模拟成员模型被删）。
  await saveConfig({
    version: 4,
    defaultModel: null,
    providers: {
      "local-test": { baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions", models: [{ id: "m-a" }, { id: "m-b" }] },
      openai: { enabledModels: ["gpt-4o"] },
    },
    modelGroups: [
      { id: "ordered", name: "顺序组", models: ["local-test/m-b", "local-test/m-a"] },
      { id: "mixed", name: "混合组", models: ["openai/gpt-4o", "local-test/m-a"] },
      { id: "ghost", name: "全不可解析组", models: ["openai/gpt-4o"] },
    ],
  });
  await initProvider(); // 重载运行时模型（注册 local-test 的 m-a / m-b）
  const fallback = await resolveAgentModel(null);
  assert.deepEqual(await resolveAgentModel("group:ordered"), { provider: "local-test", modelId: "m-b" },
    "组引用 → 组内第一个可解析成员（保留顺序）");
  assert.deepEqual(await resolveAgentModel("group:mixed"), { provider: "local-test", modelId: "m-a" },
    "解析不到的成员（已删除等）跳过，顺延下一个");
  assert.deepEqual(await resolveAgentModel("group:ghost"), fallback,
    "组内全解析不到 → 回落全局默认模型，不报错");
  assert.deepEqual(await resolveAgentModel("group:missing-group"), fallback,
    "组不存在 → 回落全局默认模型，不报错");
  // resolveGroupModels：组内可解析列表（保留顺序，不可解析成员跳过）
  const { loadConfig } = await import("../src/io.mjs");
  const cfg = await loadConfig();
  assert.deepEqual(resolveGroupModels(cfg, "ordered"), [
    { provider: "local-test", modelId: "m-b" },
    { provider: "local-test", modelId: "m-a" },
  ], "解析为组内模型列表（保留顺序）");
  assert.deepEqual(resolveGroupModels(cfg, "mixed"), [{ provider: "local-test", modelId: "m-a" }],
    "不可解析成员被跳过");
  assert.deepEqual(resolveGroupModels(cfg, "nope"), [], "组不存在 → 空列表");
});
