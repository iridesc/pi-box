// 票 #131：保存助理 / Agent 后的配置同步不再对全库会话做文档快照。
//
// 覆盖（逐条对应 issue 的 AC）：
// - AC-1：AgentDoc 的 snapshot 读取次数不随「其它项目的会话总数」线性增长（假 harness 计数）；
// - AC-2：助理同步语义不变——同项目主会话的 instructions / model / tools / compaction 照常刷新；
// - AC-4：其它项目的会话不被触碰（不被 configure、不被读 AgentDoc）；
// - AC-5：POST /api/assistant 仍返回 { ok: true, file }，保存后重新读取拿到新配置。
// AC-3（同步失败回滚）由入口自带隔离 env 的 config-sync-rollback.test.mjs 覆盖并保持绿。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-config-sync-scope-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
process.env.PI_BOX_USER_SKILLS_DIR = join(root, "skills-user");
process.env.PI_BOX_BUILTIN_SKILLS_DIR = join(root, "skills-builtin");
process.env.PI_BOX_MCP_CONFIG = join(root, "mcp.json");
await mkdir(process.env.PI_BOX_WORKSPACE, { recursive: true });
await mkdir(process.env.PI_BOX_META_DIR, { recursive: true });
await writeFile(process.env.PI_BOX_MCP_CONFIG, JSON.stringify({ mcpServers: {} }));

// 强制隔离断言：任何路径落在生产数据目录内都拒绝执行（pi-box-runtime-guard）。
if (process.env.PI_BOXD_DATA_DIR.includes("/home/agent/.pi-boxd")) {
  throw new Error("测试拒绝使用生产数据目录 /home/agent/.pi-boxd");
}

const { initProvider } = await import("../src/model.mjs");
const { saveAssistantFile, loadAssistant } = await import("../src/agents.mjs");
const { syncAfterConfigChange } = await import("../src/harness.mjs");
const { AgentDoc } = await import("@earendil-works/pi-durable");
const { ConversationMeta } = await import("../src/conversation-meta.mjs");
const { Subagents } = await import("../src/subagent-extension.mjs");
const { projectCwd } = await import("../src/paths.mjs");
const { buildExtraRoutes } = await import("../src/routes.mjs");

await initProvider();
// 票 #156：定义存储在数据库；绑定真实 harness（临时 DATA_DIR）。
const { createHarness } = await import("../src/harness.mjs");
const { harness, context, mcpBridge } = await createHarness();

test.after(async () => {
  await harness.close(context).catch(() => {});
  await mcpBridge.close().catch(() => {});
  await rm(root, { recursive: true, force: true });
});

const PROJECT = "scope-demo";
const OTHER = "scope-other";
await saveAssistantFile(PROJECT, { model: "faux/faux-1", tools: ["read"], mcps: [], agents: [], instructions: "新版助理提示词" });
await saveAssistantFile(OTHER, { model: "faux/faux-1", tools: ["read"], mcps: [], agents: [], instructions: "别的项目助理" });
await mkdir(projectCwd(PROJECT), { recursive: true });
await mkdir(projectCwd(OTHER), { recursive: true });
await mkdir(projectCwd("scope-e2e"), { recursive: true });

/**
 * 假 harness（沿用 config-sync-rollback / snapshot-static 的 seam）：
 *  - 记录 AgentDoc / ConversationMeta 的 snapshot 次数；
 *  - 记录 configure（commit → doc）写过的会话 id；
 *  - configure 可注入失败（用于回滚路径）。
 */
function fakeHarness({ states = {}, metas = {}, subDocs = {}, failOnConfigureFor = [] } = {}) {
  const failing = new Set(failOnConfigureFor.map(String));
  const counts = { agentDoc: 0, meta: 0, subagents: 0, configure: [] };
  let observed = null;
  const tx = () => ({
    scanConversations: () => ({ items: Object.keys(states).map((id) => ({ id: Number(id), owner: null })) }),
    doc: async (def, id) => {
      const key = String(id);
      if (def === AgentDoc) {
        if (failing.has(key)) {
          if (observed === null) observed = structuredClone(states);
          failing.clear();
          throw new Error(`模拟配置同步失败 ${key}`);
        }
        return states[key];
      }
      if (def === ConversationMeta) return metas[key] ?? {};
      if (def === Subagents || def?.kind === "pibox.subagents") return subDocs[key] ?? { agents: {}, reporters: {} };
      return {};
    },
  });
  return {
    counts,
    async commit(fn) { return fn(tx()); },
    async snapshot(def, id) {
      const key = String(id);
      if (def === AgentDoc) {
        counts.agentDoc++;
        return states[key] ?? null;
      }
      if (def === ConversationMeta) {
        counts.meta++;
        return metas[key] ?? null;
      }
      if (def === Subagents || def?.kind === "pibox.subagents") {
        counts.subagents++;
        return subDocs[key] ?? null;
      }
      return null;
    },
    getObserved() { return observed; },
    states,
    metas,
  };
}

/** 构造一个项目的会话集合：主会话（assistant, main）+ 角色会话若干。 */
function projectConversations({ cwd, project, actorType = "assistant", count, startId }) {
  const states = {};
  const metas = {};
  for (let i = 0; i < count; i++) {
    const id = startId + i;
    states[id] = {
      cwd,
      instructions: `旧提示词 ${project} #${id}`,
      model: { provider: "openai", modelId: "old" },
      tools: ["read"],
    };
    metas[id] = {
      project,
      actorType,
      actorName: actorType === "assistant" ? "助理" : "other-agent",
      agentPath: actorType === "assistant" ? null : "other-agent",
      source: i === 0 ? "main" : "manual",
    };
  }
  return { states, metas };
}

/** 其它项目的会话状态副本：用来断言它们「没被 configure」。 */
function shallowCloneStates(states) {
  const out = {};
  for (const [id, state] of Object.entries(states)) {
    out[id] = { ...state, tools: [...state.tools] };
  }
  return out;
}

// ── AC-1：snapshot 次数不随其它项目会话总数线性增长 ──────────────────────────────────────
test("AC-1：其它项目会话再多，AgentDoc 快照次数也只和本项目会话数相关", async () => {
  const own = projectConversations({ cwd: projectCwd(PROJECT), project: PROJECT, count: 3, startId: 1000 });
  // 每个会话都有自己的 AgentDoc（cwd + 配置）、ConversationMeta（project + actorType）与空 Subagents。
  const build = (others) => {
    const states = {};
    const metas = {};
    const subDocs = {};
    for (let i = 0; i < others; i++) {
      const id = 200000 + i * 100000; // 分开 id 段，避免与其它用例撞号
      states[id] = {
        cwd: projectCwd(OTHER),
        instructions: "别的项目",
        model: { provider: "openai", modelId: "old" },
        tools: ["read"],
      };
      metas[id] = { project: OTHER, actorType: "assistant", actorName: "助理", agentPath: null, source: "main" };
      subDocs[id] = { agents: {}, reporters: {} };
    }
    return { states, metas, subDocs };
  };

  const five = build(5);
  const small = fakeHarness({ states: { ...own.states, ...five.states }, metas: { ...own.metas, ...five.metas }, subDocs: five.subDocs });
  await syncAfterConfigChange(small, { scope: "project", projectName: PROJECT, agentName: null });

  const forty = build(40);
  const large = fakeHarness({ states: { ...own.states, ...forty.states }, metas: { ...own.metas, ...forty.metas }, subDocs: forty.subDocs });
  await syncAfterConfigChange(large, { scope: "project", projectName: PROJECT, agentName: null });

  // 旧实现：每个会话都读一次 AgentDoc 快照 → 5 + 3 = 8 vs 40 + 3 = 43（随会话总数线性增长）。
  // 现在：本项目 3 个会话各读 1 次（回滚快照 + 助理刷新共用同一份索引）= 3，与其它项目会话数无关。
  assert.equal(small.counts.agentDoc, 3, "只为本项目 3 个会话读 AgentDoc");
  assert.equal(large.counts.agentDoc, 3, "其它项目会话再多也不多读一次 AgentDoc");
  assert.ok(large.counts.agentDoc < 3 + 40, "不应全库扫描每个会话的文档");
});

// ── AC-2：同项目主会话配置照常刷新（语义不变） ──────────────────────────────────────────
test("AC-2：本项目助理会话的 instructions / model / tools 仍被刷新", async () => {
  const own = projectConversations({ cwd: projectCwd(PROJECT), project: PROJECT, count: 2, startId: 1200 });
  const other = projectConversations({ cwd: projectCwd(OTHER), project: OTHER, count: 4, startId: 1300 });
  const harness = fakeHarness({ states: { ...own.states, ...other.states }, metas: { ...own.metas, ...other.metas } });

  await syncAfterConfigChange(harness, { scope: "project", projectName: PROJECT, agentName: null });

  for (const id of [1200, 1201]) {
    // 票 #179 AC-9：助理提示词前置「你是助理「名字」。」；后面还会拼直属 Agent 清单，
    // 所以用前缀 / 旧值断言。
    assert.match(harness.states[id].instructions, /^你是助理「.+」。新版助理提示词/, `会话 #${id} 应刷新提示词`);
    assert.ok(harness.states[id].instructions !== `旧提示词 ${PROJECT} #${id}`,
      `会话 #${id} 提示词应已被刷新`);
    assert.ok(Array.isArray(harness.states[id].tools), `会话 #${id} 应写入工具数组`);
    assert.ok(harness.states[id].model, `会话 #${id} 应写入模型`);
  }
});

// ── AC-4：其它项目的会话不被触碰 ────────────────────────────────────────────────────────
test("AC-4：其它项目的会话不被 configure，也不被读 AgentDoc", async () => {
  const own = projectConversations({ cwd: projectCwd(PROJECT), project: PROJECT, count: 1, startId: 1400 });
  const other = projectConversations({ cwd: projectCwd(OTHER), project: OTHER, count: 3, startId: 1500 });
  const otherBefore = shallowCloneStates(other.states);
  const harness = fakeHarness({ states: { ...own.states, ...other.states }, metas: { ...own.metas, ...other.metas } });

  await syncAfterConfigChange(harness, { scope: "project", projectName: PROJECT, agentName: null });

  for (const id of [1500, 1501, 1502]) {
    assert.deepEqual(harness.states[id], otherBefore[id],
      `其它项目会话 #${id} 不应被 configure`);
  }
  // 其它项目 3 个会话都不该出现在 AgentDoc 快照计数里：读完本项目 1 个会话后计数就停住。
  assert.equal(harness.counts.agentDoc, 1, "只为本项目会话读 AgentDoc 快照");
});

// ── AC-3：同步失败仍能回滚受影响会话（meta 归属的会话快照仍在） ─────────────────────────
test("AC-3：本项目会话的同步失败仍回滚为改动前配置", async () => {
  const own = projectConversations({ cwd: projectCwd(PROJECT), project: PROJECT, count: 2, startId: 1600 });
  const harness = fakeHarness({
    states: { ...own.states },
    metas: { ...own.metas },
    failOnConfigureFor: [1601],
  });

  await assert.rejects(
    () => syncAfterConfigChange(harness, { scope: "project", projectName: PROJECT, agentName: null }),
    /模拟配置同步失败 1601/,
  );
  assert.equal(harness.states[1600].instructions, `旧提示词 ${PROJECT} #1600`, "已刷新过的会话应回滚");
  assert.equal(harness.states[1601].instructions, `旧提示词 ${PROJECT} #1601`);
  assert.deepEqual(harness.states[1600].tools, ["read"]);
});

// ── AC-5：POST /api/assistant 端到端仍返回 { ok: true, file }，重新读取拿到新配置 ────────
test("AC-5：POST /api/assistant 返回 { ok: true, file }，GET 读回新配置", async () => {
  const E2E = "scope-e2e";
  const own = projectConversations({ cwd: projectCwd(E2E), project: E2E, count: 1, startId: 1700 });
  const other = projectConversations({ cwd: projectCwd(OTHER), project: OTHER, count: 2, startId: 1800 });
  const harness = fakeHarness({ states: { ...own.states, ...other.states }, metas: { ...own.metas, ...other.metas } });
  const routes = buildExtraRoutes(harness, {}, null);
  assert.ok(routes["/api/assistant"], "应有 /api/assistant 路由");

  const call = async (method, payload, url = "") => {
    let status = 0;
    let body = "";
    const req = {
      method,
      url,
      headers: { host: "127.0.0.1" },
      async *[Symbol.asyncIterator]() {
        if (payload !== undefined) yield Buffer.from(JSON.stringify(payload));
      },
    };
    const res = {
      writeHead(code) { status = code; },
      end(chunk) { if (chunk) body += chunk; },
      setHeader() {},
    };
    await routes["/api/assistant"].handler(req, res);
    return { status, body };
  };

  const saved = await call("POST", {
    project: E2E,
    model: "faux/faux-1",
    tools: ["read"],
    mcps: [],
    agents: [],
    instructions: "端到端新提示词",
    compaction: { enabled: true, threshold: 80, backgroundStart: 60, keepRatio: 25 },
  });
  assert.equal(saved.status, 200, `POST /api/assistant 应成功，实际 ${saved.status} ${saved.body}`);
  const savedBody = JSON.parse(saved.body);
  assert.equal(savedBody.ok, true, "响应应含 ok: true");
  assert.equal(typeof savedBody.file, "string", "响应应含 file 字段（票 #156 起为定义 key）");
  const { getAgentDef } = await import("../src/agent-def-store.mjs");
  const stored = await getAgentDef(E2E, null);
  assert.equal(stored.instructions, "端到端新提示词");

  // 保存后同步：本项目会话刷新为新提示词（票 #179：前置助理名）；其它项目会话不受影响。
  assert.match(harness.states[1700].instructions, /^你是助理「.+」。端到端新提示词/);
  assert.equal(harness.states[1800].instructions, `旧提示词 ${OTHER} #1800`);

  const loaded = await call("GET", undefined, `/api/assistant?project=${E2E}`);
  assert.equal(loaded.status, 200, `GET /api/assistant 应成功，实际 ${loaded.status} ${loaded.body}`);
  const parsed = JSON.parse(loaded.body);
  assert.equal(parsed.assistant.instructions, "端到端新提示词", "重新读取应拿到新配置");
  assert.equal(parsed.assistant.model, "faux/faux-1");
  // 同步后本项目会话的 compaction 也按窗口换算写入（语义不变，票 #112）。
  assert.deepEqual(harness.states[1700].compaction, {
    enabled: true, reserveTokens: 25600, keepRecentTokens: 32000, backgroundTokens: 25600,
  });

  assert.equal((await loadAssistant(E2E)).instructions, "端到端新提示词");
});
