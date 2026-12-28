// 票 #667 动态验证 F-1 回归：prepare/beforeRequest 时序缺口。
//
// durable 在 prepare 阶段就把本轮请求的模型定死（beforeRequest 里写回的选模
// 只对下一个请求生效）；会话创建时不做可用性预选，组首选在冷却时新会话第一轮
// 会撞冷却成员（违反 AC-1「首个可用即使用」与 AC-7「还有可等成员就不直接失败」）。
//
// 本文件覆盖创建路径的可用性感知预选 resolveAgentModelForCreate 与闸门预选口
// preselectMember；preselectConversation（提交输入前预选）与轮内锁定守卫在
// model-group-gate.test.mjs。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-preselect-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
process.env.PI_BOX_USER_SKILLS_DIR = join(root, "skills-user");
process.env.PI_BOX_BUILTIN_SKILLS_DIR = join(root, "skills-builtin");
await mkdir(process.env.PI_BOX_WORKSPACE, { recursive: true });

assert.ok(!process.env.PI_BOXD_DATA_DIR.includes("/home/agent/.pi-boxd"), "绝不使用生产数据目录");

const { initProvider } = await import("../src/model.mjs");
const { saveConfig } = await import("../src/io.mjs");
const { resolveAgentModelForCreate } = await import("../src/agent-model-ref.mjs");
const { createModelGateExtension } = await import("../src/model-gate-hook.mjs");
const { createModelCooldown } = await import("../src/model-cooldown.mjs");
const { MODEL_GATE } = await import("../src/model-gate-handle.mjs");

const A = { provider: "local-test", modelId: "m-a" };
const B = { provider: "local-test", modelId: "m-b" };
const KEY_A = "local-test/m-a";
const KEY_B = "local-test/m-b";

/** 假 harness：把闸门挂在 MODEL_GATE symbol 上（与生产 modelGateOf 同一取法）。 */
function harnessWith(gate) {
  const harness = {};
  Object.defineProperty(harness, MODEL_GATE, { value: gate });
  return harness;
}

/** 建一套带冷却账本的闸门（config 注入，可带 modelLimits）。 */
function gateWith({ limits = {} } = {}) {
  let clock = 1_000;
  const cooldown = createModelCooldown({ now: () => clock });
  const cfg = { modelLimits: Object.fromEntries(Object.entries(limits).map(([k, v]) => [k, { maxConcurrency: v }])) };
  const gate = createModelGateExtension({ now: () => clock, readConfig: async () => cfg, cooldown });
  return { gate, cooldown };
}

test.before(async () => {
  await saveConfig({
    version: 4,
    defaultModel: null,
    providers: {
      "local-test": { baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions", models: [{ id: "m-a" }, { id: "m-b" }] },
    },
    modelGroups: [{ id: "g1", name: "预选组", models: ["local-test/m-a", "local-test/m-b"] }],
  });
  await initProvider(); // 注册 local-test 的 m-a / m-b（resolveModelRef 可解析）
});

test.after(async () => {
  await rm(root, { recursive: true, force: true });
});

test("F-1 核心场景：首选冷却中 → 创建路径预选第一个可用成员（不顺退到冷却成员）", async () => {
  const { gate, cooldown } = gateWith();
  cooldown.markUnavailable(KEY_A, "insufficient_quota");
  assert.deepEqual(await resolveAgentModelForCreate("group:g1", harnessWith(gate)), B,
    "首选 A 冷却 → 新会话初始模型直接落 B（第一轮就打到健康成员）");
  gate.close();
});

test("F-1：首选并发满 → 创建路径也顺延（并发满只跳过，不记不可用）", async () => {
  const { gate, cooldown } = gateWith({ limits: { [KEY_A]: 1 } });
  gate.gate.acquire(KEY_A, "other-session", 1); // A 额度被占满
  assert.deepEqual(await resolveAgentModelForCreate("group:g1", harnessWith(gate)), B,
    "A 满 → 用 B");
  assert.equal(cooldown.isCooling(KEY_A), false, "并发满不进冷却记账（AC-2 口径不变）");
  gate.close();
});

test("F-1：全组冷却 → 回落组内第一个可解析成员（本轮 hook 兜底等待）", async () => {
  const { gate, cooldown } = gateWith();
  cooldown.markUnavailable(KEY_A, "insufficient_quota");
  cooldown.markUnavailable(KEY_B, "invalid_api_key");
  assert.deepEqual(await resolveAgentModelForCreate("group:g1", harnessWith(gate)), A,
    "无人可用 → 组首选（不阻塞创建；本轮 beforeRequest 会等）");
  gate.close();
});

test("F-1：harness / 闸门缺失 → 等价旧行为（组内第一个可解析成员）", async () => {
  const { gate } = gateWith();
  assert.deepEqual(await resolveAgentModelForCreate("group:g1", undefined), A, "无 harness → 组首选");
  assert.deepEqual(await resolveAgentModelForCreate("group:g1", {}), A, "harness 没挂闸门 → 组首选");
  gate.close();
});

test("F-1：非组引用不受影响（精确引用原样解析）", async () => {
  const { gate } = gateWith();
  assert.deepEqual(await resolveAgentModelForCreate("local-test/m-b", harnessWith(gate)), B,
    "精确引用 → 原样解析，不走预选");
  gate.close();
});

test("闸门预选口 preselectMember：第一个可用成员；全不可用 → null", async () => {
  const { gate, cooldown } = gateWith();
  assert.deepEqual(await gate.preselectMember([A, B]), A, "全部可用 → 组首选");
  cooldown.markUnavailable(KEY_A, "insufficient_quota");
  assert.deepEqual(await gate.preselectMember([A, B]), B, "A 冷却 → 跳过");
  cooldown.markUnavailable(KEY_B, "invalid_api_key");
  assert.equal(await gate.preselectMember([A, B]), null, "全组冷却 → 无立即可用成员");
  gate.close();
});