// 票 #803：内置 MiniMax 两个来源的区域归属，以及「配置来源 id ≠ 运行时实例 id」
// 时配置键（并发上限 / 思考等级 / 模型组）的解析口径。
//
// 隔离：本文件自带临时 DATA_DIR / WORKSPACE / MCP 配置，绝不碰生产数据目录。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pi-boxd-provider-region-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
process.env.PI_BOX_MCP_CONFIG = join(root, "mcp.json");
for (const key of ["PI_BOXD_DATA_DIR", "PI_BOX_WORKSPACE", "PI_BOX_MCP_CONFIG"]) {
  assert.ok(!process.env[key].includes(".pi-boxd"), `测试环境不得指向生产数据目录：${key}`);
}

const { loadConfig, saveConfig, modelLimitOf } = await import("../src/io.mjs");
const { makeAuthContext, PROVIDERS, PROVIDER_LIST } = await import("../src/providers.mjs");
const { initProvider, resolveModelRef, configSourceIdsFor, models } = await import("../src/model.mjs");

test.after(async () => {
  await rm(root, { recursive: true, force: true });
});

const CN_BASE = "https://api.minimaxi.com/anthropic";
const INTL_BASE = "https://api.minimax.io/anthropic";

test("#803 AC-3：MiniMax (中国) 加载中国区工厂——实例 id 与中国区 baseUrl", async () => {
  await saveConfig({
    version: 4,
    defaultModel: { provider: "minimax-cn", modelId: "MiniMax-M2.7" },
    providers: {
      // 故意不保存 baseUrl：区域必须由工厂本身决定，而不是用户恰好填对了地址。
      "minimax-cn": { name: "MiniMax (中国)", baseUrl: "", apiKey: "cn-key", enabledModels: ["MiniMax-M2.7"] },
      minimax: { name: "MiniMax (国际)", baseUrl: "", apiKey: "intl-key", enabledModels: ["MiniMax-M2.7"] },
    },
  });

  assert.equal(await initProvider(), true);

  const cn = models.getProviders().find((p) => p.id === "minimax-cn");
  assert.ok(cn, "中国区来源必须注册成独立实例，不能复用国际实例");
  assert.equal(cn.id, "minimax-cn");
  assert.equal(cn.baseUrl, CN_BASE);

  const cnModels = await PROVIDERS["minimax-cn"].load().then((p) => p.getModels());
  assert.ok(cnModels.length > 0);
  for (const m of cnModels) {
    assert.equal(m.baseUrl, CN_BASE, `中国区模型 ${m.id} 的 baseUrl 必须指向中国区`);
  }

  // 未在表单里显式保存 baseUrl 时，解析出来的模型定义同样是中国区。
  assert.deepEqual(resolveModelRef("minimax-cn", "MiniMax-M2.7"), { provider: "minimax-cn", modelId: "MiniMax-M2.7" });
  assert.equal(models.getModel("minimax-cn", "MiniMax-M2.7").baseUrl, CN_BASE);
});

test("#803 AC-3：中国区来源的凭证按 SDK 的 MINIMAX_CN_API_KEY 取，且不与来源串台", async () => {
  const auth = makeAuthContext();
  assert.equal(await auth.env("MINIMAX_CN_API_KEY"), "cn-key");
  assert.equal(await auth.env("MINIMAX_API_KEY"), "intl-key", "国际来源仍走 MINIMAX_API_KEY");
});

test("#803 AC-4：既有行为不回退——MiniMax (国际) 仍指国际区，能力位读回值不变", async () => {
  const intl = models.getProviders().find((p) => p.id === "minimax");
  assert.ok(intl);
  assert.equal(intl.baseUrl, INTL_BASE);

  const intlModels = await PROVIDERS.minimax.load().then((p) => p.getModels());
  for (const m of intlModels) assert.equal(m.baseUrl, INTL_BASE);

  // 能力位（推理标记 / 上下文窗口 / 输出上限 / 思考等级映射）读回值。
  const cnM4 = models.getModel("minimax-cn", "MiniMax-M4");
  assert.ok(cnM4);
  assert.equal(cnM4.reasoning, true);
  assert.equal(cnM4.contextWindow, 1000000);
  assert.equal(cnM4.maxTokens, 262144);
  assert.deepEqual(cnM4.input, ["text", "image"]);
  assert.equal(cnM4.thinkingLevelMap.high, "high");
  assert.equal(cnM4.thinkingLevelMap.off, null);

  const intlM27 = models.getModel("minimax", "MiniMax-M2.7");
  assert.ok(intlM27);
  assert.equal(intlM27.reasoning, true);
  assert.equal(intlM27.contextWindow, 204800);
  assert.equal(intlM27.maxTokens, 131072);

  // 目录展示名与默认地址不因为工厂修正而错位。
  const listed = Object.fromEntries(PROVIDER_LIST.map((p) => [p.id, p]));
  assert.equal(listed["minimax-cn"].name, "MiniMax (中国)");
  assert.equal(listed["minimax-cn"].defaultBaseUrl, CN_BASE);
  assert.equal(listed.minimax.defaultBaseUrl, INTL_BASE);
});

test("#803 AC-5：以配置来源 id 为键的上限 / 思考等级 / 模型组都命中正确条目", async () => {
  await saveConfig({
    version: 4,
    defaultModel: { provider: "minimax-cn", modelId: "MiniMax-M2.7" },
    providers: {
      "minimax-cn": { name: "MiniMax (中国)", baseUrl: "", apiKey: "cn-key", enabledModels: ["MiniMax-M2.7", "MiniMax-M4"] },
      minimax: { name: "MiniMax (国际)", baseUrl: "", apiKey: "intl-key", enabledModels: ["MiniMax-M2.7"] },
    },
    modelLimits: {
      "minimax-cn/MiniMax-M2.7": { maxConcurrency: 3 },
      "minimax/MiniMax-M2.7": { maxConcurrency: 5 },
    },
    modelThinkingLevels: { "minimax-cn/MiniMax-M4": "high" },
    modelGroups: [{ id: "main", name: "主力", models: ["minimax-cn/MiniMax-M2.7", "minimax-cn/MiniMax-M4"] }],
  });
  assert.equal(await initProvider(), true);

  const cfg = await loadConfig();

  // 实例 id 口径：中国区实例 id 与配置来源 id 相同，候选表首项即自身。
  assert.deepEqual(configSourceIdsFor("minimax-cn"), ["minimax-cn"]);
  assert.deepEqual(configSourceIdsFor("minimax"), ["minimax"]);

  // 并发上限：两个来源共用同一个模型 id，必须各自命中自己的键，不能串台。
  assert.equal(modelLimitOf(cfg, "minimax-cn", "MiniMax-M2.7", configSourceIdsFor("minimax-cn")), 3);
  assert.equal(modelLimitOf(cfg, "minimax", "MiniMax-M2.7", configSourceIdsFor("minimax")), 5);

  // 思考等级表：键是配置来源 id，读回合法等级。
  assert.equal(cfg.modelThinkingLevels["minimax-cn/MiniMax-M4"], "high");

  // 模型组：成员按配置来源 id 解析，保留原样与顺序。
  assert.deepEqual(cfg.modelGroups, [{ id: "main", name: "主力", models: ["minimax-cn/MiniMax-M2.7", "minimax-cn/MiniMax-M4"] }]);

  // 共享同一实例的旧口径仍然成立：若实例 id 与配置来源 id 不同，
  // 展开候选后仍要能命中以配置来源 id 为键的上限。
  const shared = ["shared-instance", "minimax-cn"];
  assert.equal(modelLimitOf({ modelLimits: { "minimax-cn/X": { maxConcurrency: 2 } } }, "shared-instance", "X", shared), 2);
});