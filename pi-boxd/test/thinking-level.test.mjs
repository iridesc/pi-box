// 思考等级（票 #307，父 spec #306）的回归保护：
//  - normalizeThinkingLevel 的合法 / 非法 / 未传 / null 语义（AC-2 / AC-7）；
//  - config.json 归一化保留 models[].thinkingLevel 与顶层 modelThinkingLevels，
//    未配置不落值，读取路径非法值丢弃（AC-1 / AC-7）；
//  - resolveThinkingLevel 的解析顺序（agent 定义 → 模型默认 → off）与钳位
//    （含模型不支持 reasoning 时回落 off）（AC-3 / AC-7）；
//  - 路由层：/api/agents 与 /api/assistant 的接收 / 校验 / 读回（AC-2），
//    /api/settings 的非法值 400 与保存回读（AC-1），GET /api/settings 带出
//    thinkingLevel 与 supportedThinkingLevels（AC-6）；
//  - 同步层：configure 调用参数带出解析后的 thinkingLevel，回滚快照包含该字段
//    （AC-4 / AC-5 / AC-7；沿用 config-sync-rollback.test.mjs 的 fakeHarness seam）。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-thinking-level-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
process.env.PI_BOX_USER_SKILLS_DIR = join(root, "skills-user");
process.env.PI_BOX_BUILTIN_SKILLS_DIR = join(root, "skills-builtin");
process.env.PI_BOX_MCP_CONFIG = join(root, "mcp.json");
await mkdir(join(root, "workspace"), { recursive: true });
await mkdir(join(root, "meta"), { recursive: true });

// 隔离断言：数据目录必须指向临时目录（pi-box-runtime-guard）。
if (!process.env.PI_BOXD_DATA_DIR.startsWith(tmpdir())
    || process.env.PI_BOXD_DATA_DIR.includes("/home/agent/.pi-boxd")) {
  console.error("DATA_DIR 未隔离，拒绝执行");
  process.exit(1);
}

// 初始 config.json：一个自建来源（三个模型）+ 顶层 modelThinkingLevels 表。
//  - thinker：reasoning 模型，默认等级走顶层表（local-test/thinker = low）；
//  - entrylevel：reasoning 模型，默认等级写在 models[] 条目上（medium）；
//  - plain：不支持 reasoning，可用等级只有 off。
// 表里的 bogus / 非法条目模拟「读取路径必须丢弃非法值」。
const initialConfig = {
  version: 4,
  defaultModel: { provider: "local-test", modelId: "thinker" },
  providers: {
    "local-test": {
      name: "本地测试",
      baseUrl: "http://127.0.0.1:9/v1",
      api: "openai-completions",
      models: [
        { id: "thinker", reasoning: true },
        { id: "entrylevel", reasoning: true, thinkingLevel: "medium" },
        { id: "plain", reasoning: false },
      ],
    },
  },
  modelLimits: { "openai/gpt-5": { maxConcurrency: 2 } },
  modelThinkingLevels: {
    "openai/gpt-5": "low",
    "local-test/thinker": "low",
    "local-test/ghost": "bogus",
  },
};
await mkdir(process.env.PI_BOXD_DATA_DIR, { recursive: true });
await writeFile(join(process.env.PI_BOXD_DATA_DIR, "config.json"), JSON.stringify(initialConfig, null, 2));

const { loadConfig, saveConfig, THINKING_LEVELS } = await import("../src/io.mjs");
const { normalizeThinkingLevel, resolveThinkingLevel } = await import("../src/agents.mjs");
const { initProvider } = await import("../src/model.mjs");
const { createHarness } = await import("../src/harness.mjs");
const { buildExtraRoutes } = await import("../src/routes.mjs");
const { saveAgentFile, saveAssistantFile, listAgentTree } = await import("../src/agents.mjs");
const { syncAfterConfigChange, syncSubagentInstances } = await import("../src/harness.mjs");
const { AgentDoc } = await import("@earendil-works/pi-durable");
const { ConversationMeta } = await import("../src/conversation-meta.mjs");
const { Subagents } = await import("../src/subagent-extension.mjs");

// 先加载 provider（resolveThinkingLevel 需要真实模型对象做钳位）。
await initProvider();
const { harness, context, mcpBridge } = await createHarness();

test.after(async () => {
  await harness.close(context).catch(() => {});
  await mcpBridge.close().catch(() => {});
  await rm(root, { recursive: true, force: true });
});

// ── AC-7：normalizeThinkingLevel 语义 ────────────────────────────────────

test("normalizeThinkingLevel：合法 / 非法 / 未传 / null / 空串", () => {
  assert.equal(normalizeThinkingLevel("high"), "high");
  assert.equal(normalizeThinkingLevel(" off "), "off");
  assert.equal(normalizeThinkingLevel(undefined), undefined); // 未传 = 保留原值
  assert.equal(normalizeThinkingLevel(null), null);           // null = 清除
  assert.equal(normalizeThinkingLevel(""), null);             // 空串 = 清除
  assert.equal(normalizeThinkingLevel("   "), null);
  assert.throws(() => normalizeThinkingLevel("bogus"), /Valid values/);
  assert.throws(() => normalizeThinkingLevel(42), /Valid values/);
  // 报错正文列出全部合法取值。
  assert.throws(() => normalizeThinkingLevel("bogus"), (error) => {
    for (const level of THINKING_LEVELS) assert.match(error.message, new RegExp(level));
    return true;
  });
});

// ── AC-1：配置归一化保留 thinkingLevel 与 modelThinkingLevels ───────────

test("配置归一化：models[].thinkingLevel 与顶层 modelThinkingLevels 保留，未配置不落值，非法值丢弃", async () => {
  const cfg = await loadConfig();
  const models = cfg.providers["local-test"].models;
  // 未配置的模型不落值。
  assert.equal("thinkingLevel" in models[0], false); // thinker
  assert.equal(models[1].thinkingLevel, "medium");   // entrylevel
  assert.equal("thinkingLevel" in models[2], false); // plain
  // 顶层表：合法条目保留，非法条目丢弃。
  assert.deepEqual(cfg.modelThinkingLevels, {
    "openai/gpt-5": "low",
    "local-test/thinker": "low",
  });
  // 既有字段不受影响。
  assert.deepEqual(cfg.modelLimits, { "openai/gpt-5": { maxConcurrency: 2 } });

  // 保存往返：下一次保存不抹掉这两个字段。
  await saveConfig(cfg);
  const raw = JSON.parse(await readFile(join(process.env.PI_BOXD_DATA_DIR, "config.json"), "utf-8"));
  assert.equal(raw.providers["local-test"].models[1].thinkingLevel, "medium");
  assert.equal(raw.modelThinkingLevels["local-test/thinker"], "low");
});

// ── AC-3：解析顺序与钳位 ─────────────────────────────────────────────────

const ref = (modelId) => ({ provider: "local-test", modelId });

test("resolveThinkingLevel：agent 定义 → 模型默认（表 / models[] 条目）→ off，并钳位", async () => {
  // agent 定义覆盖模型默认。
  assert.equal(await resolveThinkingLevel({ thinkingLevel: "high" }, ref("thinker")), "high");
  // 未设置 → 顶层表默认（local-test/thinker = low）。
  assert.equal(await resolveThinkingLevel({}, ref("thinker")), "low");
  assert.equal(await resolveThinkingLevel({ thinkingLevel: null }, ref("thinker")), "low");
  // 无表条目 → models[] 条目默认（entrylevel = medium）。
  assert.equal(await resolveThinkingLevel({}, ref("entrylevel")), "medium");
  // 钳位：thinker 不支持 xhigh（无 thinkingLevelMap）→ 向下钳到 high。
  assert.equal(await resolveThinkingLevel({ thinkingLevel: "xhigh" }, ref("thinker")), "high");
  // 模型不支持 reasoning → 只有 off。
  assert.equal(await resolveThinkingLevel({ thinkingLevel: "high" }, ref("plain")), "off");
  // 取不到模型 → 回落 off。
  assert.equal(await resolveThinkingLevel({ thinkingLevel: "high" }, { provider: "local-test", modelId: "nope" }), "off");
  // 模型引用缺失 → 回落 off。
  assert.equal(await resolveThinkingLevel({ thinkingLevel: "high" }, null), "off");
});

// ── 路由层 seam（沿用 agent-tree-routes.test.mjs 的 buildExtraRoutes + mock 请求） ──

function mockRes() {
  return {
    status: null, headers: null, body: "", ended: false,
    writeHead(code, headers) { this.status = code; this.headers = headers; return this; },
    end(chunk) { if (chunk !== undefined) this.body += chunk; this.ended = true; return this; },
  };
}

async function call(routes, path, req) {
  const res = mockRes();
  if (req.body !== undefined) {
    const payload = typeof req.body === "string" ? req.body : JSON.stringify(req.body);
    req[Symbol.asyncIterator] = async function* () { yield payload; };
  }
  await routes[path].handler(req, res);
  return res;
}

function callRoutes(path, req) {
  return call(buildExtraRoutes(harness, context, mcpBridge), path, req);
}

// ── AC-2：/api/agents 与 /api/assistant 的接收 / 校验 / 读回 ─────────────

test("POST /api/agents 接收 thinkingLevel：合法落值、非法 400、未传保留、null 清除", async () => {
  const post = (body) => callRoutes("/api/agents", {
    method: "POST", headers: { host: "x" }, body,
  });
  const treeLevel = async (name) => (await listAgentTree("demo")).find((a) => a.name === name)?.thinkingLevel;

  // 保存路径直接落值（未传 → 未设置）。
  const created = await post({ project: "demo", name: "writer", tools: ["read"], instructions: "写手", thinkingLevel: "medium" });
  assert.equal(created.status, 200);
  assert.equal(await treeLevel("writer"), "medium");

  // 非法值 400 + 列出合法取值。
  const bad = await post({ project: "demo", name: "writer", tools: ["read"], instructions: "写手", thinkingLevel: "bogus" });
  assert.equal(bad.status, 400);
  assert.match(bad.body, /Valid values/);

  // 未传（undefined）= 保留原值。
  assert.equal((await post({ project: "demo", name: "writer", tools: ["read"], instructions: "写手" })).status, 200);
  assert.equal(await treeLevel("writer"), "medium");

  // 显式 null = 清除（未设置）。
  assert.equal((await post({ project: "demo", name: "writer", tools: ["read"], instructions: "写手", thinkingLevel: null })).status, 200);
  assert.equal(await treeLevel("writer"), null);
});

test("POST /api/assistant 接收 thinkingLevel：合法落值、非法 400、GET 读回", async () => {
  const post = (body) => callRoutes("/api/assistant", {
    method: "POST", headers: { host: "x" }, body,
  });
  const get = async () => {
    const res = await callRoutes("/api/assistant", { method: "GET", url: "/api/assistant?project=demo", headers: { host: "x" } });
    return JSON.parse(res.body).assistant;
  };

  const saved = await post({ project: "demo", tools: ["read"], instructions: "你好", thinkingLevel: "high" });
  assert.equal(saved.status, 200);
  assert.equal((await get()).thinkingLevel, "high");

  const bad = await post({ project: "demo", tools: ["read"], instructions: "你好", thinkingLevel: "bogus" });
  assert.equal(bad.status, 400);
  assert.match(bad.body, /Valid values/);

  // 未传保留原值；null 清除。
  assert.equal((await post({ project: "demo", tools: ["read"], instructions: "你好" })).status, 200);
  assert.equal((await get()).thinkingLevel, "high");
  assert.equal((await post({ project: "demo", tools: ["read"], instructions: "你好", thinkingLevel: null })).status, 200);
  assert.equal((await get()).thinkingLevel, null);
});

// ── AC-1 / AC-6：/api/settings 的读写 ────────────────────────────────────

test("GET /api/settings 带出模型 thinkingLevel 与可用等级列表，POST 非法值 400", async () => {
  const res = await callRoutes("/api/settings", { method: "GET", headers: { host: "x" } });
  assert.equal(res.status, 200);
  const payload = JSON.parse(res.body);
  const source = payload.sources.find((s) => s.id === "local-test");
  const byId = new Map(source.models.map((m) => [m.id, m]));
  // AC-6：每个模型带 thinkingLevel 与 supportedThinkingLevels。
  assert.equal(byId.get("thinker").thinkingLevel, null); // 该模型的默认在顶层表，models[] 条目未配置
  assert.deepEqual(byId.get("thinker").supportedThinkingLevels, ["off", "minimal", "low", "medium", "high"]);
  assert.equal(byId.get("entrylevel").thinkingLevel, "medium");
  assert.deepEqual(byId.get("plain").supportedThinkingLevels, ["off"]); // 不支持 reasoning
  // 顶层表读回（非法条目已在归一化时丢弃）。
  assert.deepEqual(payload.modelThinkingLevels, { "openai/gpt-5": "low", "local-test/thinker": "low" });

  // AC-1：models[] 条目与顶层表的非法值都在保存路径 400。
  const badModel = await callRoutes("/api/settings", {
    method: "POST", headers: { host: "x" },
    body: { id: "local-test", baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions", models: [{ id: "thinker", reasoning: true, thinkingLevel: "bogus" }] },
  });
  assert.equal(badModel.status, 400);
  assert.match(badModel.body, /Valid values/);

  const badTable = await callRoutes("/api/settings", {
    method: "POST", headers: { host: "x" },
    body: { id: "local-test", modelThinkingLevels: { thinker: "bogus" } },
  });
  assert.equal(badTable.status, 400);
  assert.match(badTable.body, /Valid values/);
});

// ── 返工回归（#307 test-failed）：内置来源二次保存不丢值 ────────────────

test("二次保存不丢值：内置来源的 modelThinkingLevels 按新值覆盖、不被清空", async () => {
  // 回归点：内置条目归一化后 models 恒为 []（非 nullish），旧实现
  // `entry.models?.map(...) ?? entry.enabledModels` 的 ?? 不回落，
  // 第二次保存时可⻅列表被误判为空 → 该来源条目被删光且新值不写入。
  const post = (body) => callRoutes("/api/settings", {
    method: "POST", headers: { host: "x" }, body,
  });

  // 第一次保存：high。
  const first = await post({
    id: "groq", enabledModels: ["llama-3.3-70b-versatile"],
    modelThinkingLevels: { "llama-3.3-70b-versatile": "high" },
  });
  assert.equal(first.status, 200);
  assert.equal((await loadConfig()).modelThinkingLevels["groq/llama-3.3-70b-versatile"], "high");

  // 第二次保存：改成 medium——必须覆盖新值，不能丢。
  const second = await post({
    id: "groq", enabledModels: ["llama-3.3-70b-versatile"],
    modelThinkingLevels: { "llama-3.3-70b-versatile": "medium" },
  });
  assert.equal(second.status, 200);
  // 响应里的 models 列表同样是可见模型（不是空数组）。
  assert.deepEqual(JSON.parse(second.body).models, ["llama-3.3-70b-versatile"]);
  assert.equal((await loadConfig()).modelThinkingLevels["groq/llama-3.3-70b-versatile"], "medium");

  // 同一条合并表达式的 modelLimits 分支：整表保存同样不丢值。
  const limitSecond = await post({
    id: "groq", enabledModels: ["llama-3.3-70b-versatile"],
    modelLimits: { "llama-3.3-70b-versatile": 3 },
    modelThinkingLevels: { "llama-3.3-70b-versatile": "medium" },
  });
  assert.equal(limitSecond.status, 200);
  const cfg = await loadConfig();
  assert.deepEqual(cfg.modelLimits["groq/llama-3.3-70b-versatile"], { maxConcurrency: 3 });
  assert.equal(cfg.modelThinkingLevels["groq/llama-3.3-70b-versatile"], "medium");
});

// ── AC-4 / AC-5 / AC-7：同步层 configure 参数带出解析值 + 回滚快照 ───────

/** durable 替身（与 config-sync-rollback.test.mjs 同款）：
 *  configure 真实改写 states（tx.doc 返回对象本身，configure 原地改）；
 *  failOnConfigureFor 里的会话在 configure 时抛错（模拟同步中途失败）。 */
function fakeHarness({ states = {}, metas = {}, failOnConfigureFor = [] }) {
  const failing = new Set(failOnConfigureFor.map(String));
  const tx = () => ({
    scanConversations: () => ({ items: Object.keys(states).map((id) => ({ id: Number(id), owner: null })) }),
    doc: async (def, id) => {
      const key = String(id);
      if (def === AgentDoc) {
        if (failing.has(key)) throw new Error(`模拟配置同步失败 ${key}`);
        return states[key];
      }
      if (def === ConversationMeta) return metas[key] ?? {};
      if (def === Subagents || def?.kind === "pibox.subagents") return { agents: {}, reporters: {} };
      return {};
    },
  });
  return {
    async commit(fn) { return fn(tx()); },
    async snapshot(def, id) {
      const key = String(id);
      if (def === AgentDoc) return states[key] ?? null;
      if (def === ConversationMeta) return metas[key] ?? null;
      if (def === Subagents || def?.kind === "pibox.subagents") return { agents: {}, reporters: {} };
      return null;
    },
    states,
  };
}

test("助理同步：configure 带出解析后的 thinkingLevel；同步失败回滚恢复原值", async () => {
  const cwd = join(process.env.PI_BOX_WORKSPACE, "syncproj");
  await mkdir(cwd, { recursive: true });
  // 助理定义：显式 high（模型 thinker 支持）；会话既有值为 medium。
  await saveAssistantFile("syncproj", {
    model: "local-test/thinker", tools: ["read"], instructions: "助理", thinkingLevel: "high",
  });
  const oldModel = { provider: "local-test", modelId: "thinker" };
  const states = { 201: { cwd, instructions: "旧提示词", model: oldModel, tools: ["read"], thinkingLevel: "medium" } };

  await syncAfterConfigChange(fakeHarness({ states }), { scope: "project", projectName: "syncproj", agentName: null });
  assert.equal(states[201].thinkingLevel, "high"); // AC-5：已有会话立即按新解析值生效

  // 回滚快照包含 thinkingLevel：202 刷新失败 → 201 恢复原值 medium。
  const rollbackStates = {
    201: { cwd, instructions: "旧提示词", model: oldModel, tools: ["read"], thinkingLevel: "medium" },
    202: { cwd, instructions: "旧提示词", model: oldModel, tools: ["read"], thinkingLevel: "medium" },
  };
  await assert.rejects(
    () => syncAfterConfigChange(fakeHarness({ states: rollbackStates, failOnConfigureFor: [202] }), { scope: "project", projectName: "syncproj", agentName: null }),
    /模拟配置同步失败 202/,
  );
  assert.equal(rollbackStates[201].thinkingLevel, "medium");
});

test("Agent 同步：syncSubagentInstances 的 configure 带出解析后的 thinkingLevel", async () => {
  const cwd = join(process.env.PI_BOX_WORKSPACE, "agentproj");
  await mkdir(cwd, { recursive: true });
  // runner 未显式设置 → 跟随模型默认（entrylevel 的 models[] 条目 = medium）。
  await saveAgentFile("agentproj", "runner", "project", {
    model: "local-test/entrylevel", tools: ["read"], instructions: "跑手",
  });
  const states = { 301: { cwd, instructions: "旧", model: { provider: "local-test", modelId: "entrylevel" }, tools: ["read"] } };
  const metas = { 301: { project: "agentproj", actorType: "agent", actorName: "runner", agentPath: "runner" } };

  await syncSubagentInstances(fakeHarness({ states, metas }), "agentproj", "runner");
  assert.equal(states[301].thinkingLevel, "medium");
});