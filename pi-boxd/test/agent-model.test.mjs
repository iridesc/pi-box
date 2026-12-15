// 子 Agent 独立模型配置单测：只接受精确 provider/modelId，不支持简写。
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
const { resolveAgentModel, validateModelRef } = await import("../src/agents.mjs");

test.after(async () => {
  await rm(root, { recursive: true, force: true });
});

test("validateModelRef 只接受精确的 provider/modelId", () => {
  assert.equal(validateModelRef(null), null);
  assert.equal(validateModelRef(""), null);
  assert.equal(validateModelRef("openai/gpt-4o"), "openai/gpt-4o");
  // modelId 自身可以带 /（如 OpenRouter）
  assert.equal(validateModelRef("openrouter/anthropic/claude-sonnet-4-5"), "openrouter/anthropic/claude-sonnet-4-5");
  assert.throws(() => validateModelRef("gpt-4o"), /不支持简写/);
  assert.throws(() => validateModelRef("openai/"), /不支持简写/);
  assert.throws(() => validateModelRef("/gpt-4o"), /不支持简写/);
});

test("resolveAgentModel 只解析精确引用，简写回退全局模型", async () => {
  await initProvider(); // 测试环境无来源，回退 faux
  const fallback = resolveAgentModel(null);
  assert.deepEqual(resolveAgentModel("faux/faux-1"), { provider: "faux", modelId: "faux-1" });
  // 简写不再参与匹配，直接回退到全局模型（同一引用）
  assert.equal(resolveAgentModel("faux-1"), fallback);
  assert.equal(resolveAgentModel("missing/model"), fallback);
  assert.equal(resolveAgentModel("faux/"), fallback);
});
