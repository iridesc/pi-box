// 票 #113（父 spec #109）：/api/agents 与 /api/assistant 读写并校验自动压缩配置。
// 票 #156 起定义为数据库形态：「落盘/frontmatter」断言改为「定义字段」断言。
//
// 覆盖：
// - AC-1：POST /api/agents 与 /api/assistant 接受开关 + 三个百分比，校验为 an integer between 1 and 99
//         （非整数 / 越界 / 端点 0 与 100 / 非数字 → 400 并说明原因）；合法值写进定义。
//         区间口径（票 #113 返工 F-1）：保存层 / 解析层 / 换算层统一为 1~99。
// - AC-2：GET /api/agents（agent 树）与 GET /api/assistant 读回 compaction 字段，
//         未配置时为 {}，并附 compactionDefaults（开启 / 90 / 80 / 30，票 #530）供界面展示默认。
// - AC-3：保存时未传 compaction（旧客户端）不抹掉已有配置；只改一个压缩字段不影响其它压缩字段。
// - AC-4：带压缩配置保存后读回等价配置（与 #111 的往返一致）。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

// 注意：环境变量必须在动态 import 之前设置（paths.mjs 在 import 时固化 env）。
const root = await mkdtemp(join(tmpdir(), "pibox-compaction-routes-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
process.env.PI_BOX_USER_SKILLS_DIR = join(root, "skills-user");
process.env.PI_BOX_BUILTIN_SKILLS_DIR = join(root, "skills-builtin");
process.env.PI_BOX_MCP_CONFIG = join(root, "mcp.json");
await mkdir(join(root, "workspace", "demo"), { recursive: true });
await mkdir(join(root, "meta"), { recursive: true });

if (!process.env.PI_BOXD_DATA_DIR.startsWith(tmpdir())
    || process.env.PI_BOXD_DATA_DIR.includes("/home/agent/.pi-boxd")) {
  console.error("DATA_DIR 未隔离，拒绝执行");
  process.exit(1);
}

const { initProvider } = await import("../src/model.mjs");
const { createHarness } = await import("../src/harness.mjs");
await initProvider();
const { harness, context, mcpBridge } = await createHarness();

const { buildExtraRoutes } = await import("../src/routes.mjs");
const {
  loadAgentDef,
  loadAssistant,
  saveAgentFile,
  saveAssistantFile,
  normalizeCompaction,
  normalizeCompactionInput,
  resolveCompactionSettings,
  setToolCatalog,
  DEFAULT_COMPACTION,
} = await import("../src/agents.mjs");
const { getAgentDef } = await import("../src/agent-def-store.mjs");
setToolCatalog([{ extension: { name: "pi-box-reports" }, tool: { name: "report_publish", parameters: {}, execute: async () => ({}) } }]);

function mockRes() {
  return {
    status: null, headers: null, body: "", ended: false,
    writeHead(code, headers) { this.status = code; this.headers = headers; return this; },
    end(chunk) { if (chunk !== undefined) this.body += chunk; this.ended = true; return this; },
  };
}

async function call(route, req) {
  const res = mockRes();
  if (req.body !== undefined) {
    const payload = typeof req.body === "string" ? req.body : JSON.stringify(req.body);
    req[Symbol.asyncIterator] = async function* () { yield payload; };
  }
  await route.handler(req, res);
  return res;
}

/** 页面上常见的 agent 保存 payload（可覆盖字段）。path 默认跟随 name（与界面一致）。 */
const agentPayload = (over = {}) => {
  const name = over.name ?? "writer";
  return {
    project: "demo", name, path: name, scope: "project",
    model: null, tools: ["read"], mcps: [], mcpTools: [], skills: [], reports: [],
    instructions: "写手", ...over,
  };
};

const assistantPayload = (project, over = {}) => ({
  project, model: null, tools: ["read"], mcps: [], mcpTools: [], skills: [], agents: [], reports: [],
  instructions: "助理", ...over,
});

test.after(async () => {
  await harness.close(context).catch(() => {});
  await mcpBridge.close().catch(() => {});
  await rm(root, { recursive: true, force: true });
});

// ── AC-1：POST /api/agents 保存压缩配置 ──────────────────────────────────────

test("AC-1：POST /api/agents 合法压缩配置写进定义，读回等价", async () => {
  const routes = buildExtraRoutes(harness, context, null);
  const res = await call(routes["/api/agents"], {
    method: "POST", headers: { host: "x" },
    body: agentPayload({
      name: "writer1",
      compaction: { enabled: true, threshold: 85, backgroundStart: 70, keepRatio: 25 },
    }),
  });
  assert.equal(res.status, 200, res.body);
  assert.deepEqual((await loadAgentDef("demo", "writer1")).compaction, { enabled: true, threshold: 85, backgroundStart: 70, keepRatio: 25 });
  assert.deepEqual((await getAgentDef("demo", "writer1")).compaction, { enabled: true, threshold: 85, backgroundStart: 70, keepRatio: 25 });
});

test("AC-1：百分比端点 0 / 100 被拒绝（400 + 说明合法区间 1~99），不写入；开关 false 合法", async () => {
  const routes = buildExtraRoutes(harness, context, null);
  // 端点 0 / 100 没有合法的 token 换算语义：路由层与解析层/换算层同一口径 → 明确拒绝（返工 F-1）。
  for (const [compaction, pattern] of [
    [{ enabled: false, threshold: 100 }, /compaction\.threshold.*an integer between 1 and 99/],
    [{ enabled: false, backgroundStart: 0 }, /compaction\.backgroundStart.*an integer between 1 and 99/],
    [{ enabled: false, keepRatio: 100 }, /compaction\.keepRatio.*an integer between 1 and 99/],
    [{ enabled: true, threshold: 0, backgroundStart: 100, keepRatio: 0 }, /compaction\.threshold.*an integer between 1 and 99/],
  ]) {
    const res = await call(routes["/api/agents"], {
      method: "POST", headers: { host: "x" },
      body: agentPayload({ name: "writer-endpoint", compaction }),
    });
    assert.equal(res.status, 400, JSON.stringify(compaction));
    assert.match(JSON.parse(res.body).error, pattern, JSON.stringify(compaction));
  }
  // 拒绝之后没有定义写入
  assert.equal(await getAgentDef("demo", "writer-endpoint"), null);

  // 开关 false + 合法百分比（含边界 1 / 99）可以保存，且读回一致
  const res = await call(routes["/api/agents"], {
    method: "POST", headers: { host: "x" },
    body: agentPayload({
      name: "writer2",
      compaction: { enabled: false, threshold: 99, backgroundStart: 1, keepRatio: 99 },
    }),
  });
  assert.equal(res.status, 200, res.body);
  assert.deepEqual((await loadAgentDef("demo", "writer2")).compaction, { enabled: false, threshold: 99, backgroundStart: 1, keepRatio: 99 });
});

test("AC-1：POST /api/agents 非法压缩值 → 400 并说明原因，不写入", async () => {
  const routes = buildExtraRoutes(harness, context, null);
  const bad = [
    [{ enabled: true, threshold: 0 }, /compaction\.threshold.*an integer between 1 and 99/],
    [{ enabled: true, threshold: -1 }, /compaction\.threshold.*an integer between 1 and 99/],
    [{ enabled: true, threshold: 100 }, /compaction\.threshold.*an integer between 1 and 99/],
    [{ enabled: true, threshold: 101 }, /compaction\.threshold.*an integer between 1 and 99/],
    [{ enabled: true, backgroundStart: 80.5 }, /compaction\.backgroundStart.*an integer between 1 and 99/],
    [{ enabled: true, backgroundStart: 0 }, /compaction\.backgroundStart.*an integer between 1 and 99/],
    [{ enabled: true, keepRatio: "abc" }, /compaction\.keepRatio.*an integer between 1 and 99/],
    [{ enabled: true, keepRatio: "" }, /compaction\.keepRatio.*an integer between 1 and 99/],
    [{ enabled: true, keepRatio: " " }, /compaction\.keepRatio.*an integer between 1 and 99/],
    [{ enabled: true, keepRatio: "0x10" }, /compaction\.keepRatio.*an integer between 1 and 99/],
    [{ enabled: true, keepRatio: "1e2" }, /compaction\.keepRatio.*an integer between 1 and 99/],
    [{ enabled: "yes" }, /compaction\.enabled must be a boolean/],
    [{ enabled: true, unknownKey: 1 }, /compaction has unknown field/],
    ["nope", /compaction must be an object/],
  ];
  for (const [compaction, pattern] of bad) {
    const res = await call(routes["/api/agents"], {
      method: "POST", headers: { host: "x" },
      body: agentPayload({ name: "writer-bad", compaction }),
    });
    assert.equal(res.status, 400, JSON.stringify(compaction));
    const body = JSON.parse(res.body);
    assert.match(body.error, pattern, JSON.stringify(compaction));
    assert.equal(body.error.includes("compaction"), true, "错误正文要指出是压缩配置哪个字段");
  }
  // 400 之后没有新定义写入
  assert.equal(await getAgentDef("demo", "writer-bad"), null);
});

// ── AC-1：POST /api/assistant 保存压缩配置 ───────────────────────────────────

test("AC-1：POST /api/assistant 合法压缩配置写进助理定义，读回等价", async () => {
  const project = "p113-assistant";
  await mkdir(join(root, "workspace", project), { recursive: true });
  const routes = buildExtraRoutes(harness, context, null);
  const res = await call(routes["/api/assistant"], {
    method: "POST", headers: { host: "x" },
    body: assistantPayload(project, {
      compaction: { enabled: true, threshold: 92, backgroundStart: 75, keepRatio: 20 },
    }),
  });
  assert.equal(res.status, 200, res.body);
  assert.deepEqual((await loadAssistant(project)).compaction, { enabled: true, threshold: 92, backgroundStart: 75, keepRatio: 20 });
  assert.deepEqual((await getAgentDef(project, null)).compaction, { enabled: true, threshold: 92, backgroundStart: 75, keepRatio: 20 });
});

test("AC-1：POST /api/assistant 非法压缩值 → 400 并说明原因，不写入", async () => {
  const project = "p113-assistant-bad";
  await mkdir(join(root, "workspace", project), { recursive: true });
  const routes = buildExtraRoutes(harness, context, null);
  for (const [compaction, pattern] of [
    [{ enabled: true, threshold: 0 }, /compaction\.threshold.*an integer between 1 and 99/],
    [{ enabled: true, threshold: 101 }, /compaction\.threshold.*an integer between 1 and 99/],
    [{ enabled: true, keepRatio: -3 }, /compaction\.keepRatio.*an integer between 1 and 99/],
    [{ enabled: true, keepRatio: 100 }, /compaction\.keepRatio.*an integer between 1 and 99/],
    [{ enabled: true, backgroundStart: 1.5 }, /compaction\.backgroundStart.*an integer between 1 and 99/],
    [{ enabled: true, backgroundStart: 0 }, /compaction\.backgroundStart.*an integer between 1 and 99/],
    [{ enabled: 1 }, /compaction\.enabled must be a boolean/],
  ]) {
    const res = await call(routes["/api/assistant"], {
      method: "POST", headers: { host: "x" },
      body: assistantPayload(project, { compaction }),
    });
    assert.equal(res.status, 400, JSON.stringify(compaction));
    assert.match(JSON.parse(res.body).error, pattern);
  }
  assert.equal(await getAgentDef(project, null), null);
});

// ── AC-2：GET 读回压缩配置字段 ────────────────────────────────────────────────

test("AC-2：GET /api/agents 读回压缩字段；未配置时为 {}，并给出默认 90/80/30", async () => {
  const routes = buildExtraRoutes(harness, context, null);
  await saveAgentFile("demo", "plain", "project", { model: null, tools: ["read"], instructions: "未配置" });
  await saveAgentFile("demo", "tuned", "project", {
    model: null, tools: ["read"],
    compaction: { enabled: true, threshold: 88, backgroundStart: 66, keepRatio: 12 },
    instructions: "已配置",
  });
  const res = await call(routes["/api/agents"], {
    method: "GET", url: "/api/agents?project=demo", headers: { host: "x" },
  });
  assert.equal(res.status, 200);
  const payload = JSON.parse(res.body);
  const byPath = new Map(payload.agents.map((a) => [a.path, a]));
  assert.deepEqual(byPath.get("plain").compaction, {});
  assert.deepEqual(byPath.get("tuned").compaction, { enabled: true, threshold: 88, backgroundStart: 66, keepRatio: 12 });
  // 默认值供界面展示「默认 90/80/30，默认开」（票 #530）
  assert.deepEqual(payload.compactionDefaults, { enabled: true, threshold: 90, backgroundStart: 80, keepRatio: 30 });
  assert.deepEqual(payload.compactionDefaults, DEFAULT_COMPACTION);
});

test("AC-2：GET /api/assistant 读回压缩字段；未配置时为 {}，并给出默认 90/80/30", async () => {
  const project = "p113-get";
  await mkdir(join(root, "workspace", project), { recursive: true });
  const routes = buildExtraRoutes(harness, context, null);

  // 未配置（定义不存在）→ {}
  const empty = await call(routes["/api/assistant"], {
    method: "GET", url: `/api/assistant?project=${project}`, headers: { host: "x" },
  });
  assert.equal(empty.status, 200);
  const emptyPayload = JSON.parse(empty.body);
  assert.deepEqual(emptyPayload.assistant.compaction, {});
  assert.deepEqual(emptyPayload.compactionDefaults, { enabled: true, threshold: 90, backgroundStart: 80, keepRatio: 30 });

  await saveAssistantFile(project, {
    model: null, tools: ["read"],
    compaction: { enabled: true, threshold: 70, backgroundStart: 55, keepRatio: 15 },
    instructions: "助理",
  });
  const filled = await call(routes["/api/assistant"], {
    method: "GET", url: `/api/assistant?project=${project}`, headers: { host: "x" },
  });
  assert.deepEqual(JSON.parse(filled.body).assistant.compaction, { enabled: true, threshold: 70, backgroundStart: 55, keepRatio: 15 });
});

// ── AC-3：旧客户端不抹掉已有配置；改一个字段不影响其它 ────────────────────────

test("AC-3：POST /api/agents 不带 compaction（旧客户端）→ 保留已有压缩配置", async () => {
  const routes = buildExtraRoutes(harness, context, null);
  const first = await call(routes["/api/agents"], {
    method: "POST", headers: { host: "x" },
    body: agentPayload({
      name: "legacy-client",
      compaction: { enabled: true, threshold: 85, backgroundStart: 70, keepRatio: 25 },
    }),
  });
  assert.equal(first.status, 200, first.body);

  // 旧客户端 payload：完全不含 compaction 字段（改提示词/工具）
  const res = await call(routes["/api/agents"], {
    method: "POST", headers: { host: "x" },
    body: agentPayload({ name: "legacy-client", tools: ["read", "bash"], instructions: "改了提示词" }),
  });
  assert.equal(res.status, 200, res.body);
  const def = await loadAgentDef("demo", "legacy-client");
  assert.equal(def.instructions, "改了提示词");
  assert.deepEqual(def.compaction, { enabled: true, threshold: 85, backgroundStart: 70, keepRatio: 25 });
});

test("AC-3：POST /api/assistant 不带 compaction → 保留已有压缩配置", async () => {
  const project = "p113-legacy";
  await mkdir(join(root, "workspace", project), { recursive: true });
  const routes = buildExtraRoutes(harness, context, null);
  const first = await call(routes["/api/assistant"], {
    method: "POST", headers: { host: "x" },
    body: assistantPayload(project, {
      compaction: { enabled: true, threshold: 95, backgroundStart: 80, keepRatio: 30 },
    }),
  });
  assert.equal(first.status, 200, first.body);
  const res = await call(routes["/api/assistant"], {
    method: "POST", headers: { host: "x" },
    body: assistantPayload(project, { instructions: "改了提示词" }),
  });
  assert.equal(res.status, 200, res.body);
  const after = await loadAssistant(project);
  assert.equal(after.instructions, "改了提示词");
  assert.deepEqual(after.compaction, { enabled: true, threshold: 95, backgroundStart: 80, keepRatio: 30 });
});

test("AC-3：POST /api/agents 只传一个压缩字段 → 其它压缩字段保持原值", async () => {
  const routes = buildExtraRoutes(harness, context, null);
  await call(routes["/api/agents"], {
    method: "POST", headers: { host: "x" },
    body: agentPayload({
      name: "partial-agent",
      compaction: { enabled: true, threshold: 85, backgroundStart: 70, keepRatio: 25 },
    }),
  });
  // 只改阈值
  const res = await call(routes["/api/agents"], {
    method: "POST", headers: { host: "x" },
    body: agentPayload({ name: "partial-agent", compaction: { threshold: 60 } }),
  });
  assert.equal(res.status, 200, res.body);
  assert.deepEqual((await loadAgentDef("demo", "partial-agent")).compaction, {
    enabled: true, threshold: 60, backgroundStart: 70, keepRatio: 25,
  });
  // 只改开关
  const res2 = await call(routes["/api/agents"], {
    method: "POST", headers: { host: "x" },
    body: agentPayload({ name: "partial-agent", compaction: { enabled: false } }),
  });
  assert.equal(res2.status, 200, res2.body);
  assert.deepEqual((await loadAgentDef("demo", "partial-agent")).compaction, {
    enabled: false, threshold: 60, backgroundStart: 70, keepRatio: 25,
  });
});

test("AC-3：POST /api/assistant 只传一个压缩字段 → 其它压缩字段保持原值", async () => {
  const project = "p113-partial";
  await mkdir(join(root, "workspace", project), { recursive: true });
  const routes = buildExtraRoutes(harness, context, null);
  await call(routes["/api/assistant"], {
    method: "POST", headers: { host: "x" },
    body: assistantPayload(project, { compaction: { enabled: true, threshold: 85, backgroundStart: 70, keepRatio: 25 } }),
  });
  const res = await call(routes["/api/assistant"], {
    method: "POST", headers: { host: "x" },
    body: assistantPayload(project, { compaction: { keepRatio: 45 } }),
  });
  assert.equal(res.status, 200, res.body);
  assert.deepEqual((await loadAssistant(project)).compaction, {
    enabled: true, threshold: 85, backgroundStart: 70, keepRatio: 45,
  });
});

test("AC-3：显式 compaction: null 清空压缩配置（回到默认值）", async () => {
  const routes = buildExtraRoutes(harness, context, null);
  await call(routes["/api/agents"], {
    method: "POST", headers: { host: "x" },
    body: agentPayload({ name: "clear-me", compaction: { enabled: true, threshold: 90, backgroundStart: 80, keepRatio: 30 } }),
  });
  const res = await call(routes["/api/agents"], {
    method: "POST", headers: { host: "x" },
    body: agentPayload({ name: "clear-me", compaction: null }),
  });
  assert.equal(res.status, 200, res.body);
  assert.deepEqual((await loadAgentDef("demo", "clear-me")).compaction, {});
});

// ── AC-4：与 #111 的往返一致 ──────────────────────────────────────────────────

test("AC-4：路由保存的压缩配置读回等价，且再次保存仍然等价（往返）", async () => {
  const routes = buildExtraRoutes(harness, context, null);
  const compaction = { enabled: true, threshold: 50, backgroundStart: 20, keepRatio: 10 };
  const res = await call(routes["/api/agents"], {
    method: "POST", headers: { host: "x" },
    body: agentPayload({ name: "roundtrip", compaction }),
  });
  assert.equal(res.status, 200, res.body);
  assert.deepEqual((await loadAgentDef("demo", "roundtrip")).compaction, compaction);
  // 再次通过 HTTP 保存同值（只改提示词）→ 仍等价
  const res2 = await call(routes["/api/agents"], {
    method: "POST", headers: { host: "x" },
    body: agentPayload({ name: "roundtrip", instructions: "改正文" }),
  });
  assert.equal(res2.status, 200, res2.body);
  assert.deepEqual((await loadAgentDef("demo", "roundtrip")).compaction, compaction);
});

test("AC-1 / AC-4 / #111 的口径一致：路由层、保存层、解析层、换算层都以 1~99 为合法区间，端点 0 / 100 一律拒绝", async () => {
  const routes = buildExtraRoutes(harness, context, null);
  // 保存层与路由层：端点 0 / 100 不在区间 → 拒绝，错误正文写明合法区间 1~99
  for (const key of ["threshold", "backgroundStart", "keepRatio"]) {
    for (const bad of [0, 100]) {
      assert.throws(() => normalizeCompactionInput({ enabled: true, [key]: bad }), /an integer between 1 and 99/, `${key}=${bad}`);
      assert.throws(() => normalizeCompaction({ enabled: true, [key]: bad }), /an integer between 1 and 99/, `${key}=${bad}`);
      // 换算层：端点没有合法换算语义 → 明确抛 RangeError（不是静默改写）
      assert.throws(() => resolveCompactionSettings({ compaction: { enabled: true, [key]: bad } }, 131072), RangeError, `${key}=${bad}`);
      // 路由（HTTP）：400，不写入
      const res = await call(routes["/api/agents"], {
        method: "POST", headers: { host: "x" },
        body: agentPayload({ name: "endpoint-parity", compaction: { enabled: true, [key]: bad } }),
      });
      assert.equal(res.status, 400, `${key}=${bad}`);
      assert.match(JSON.parse(res.body).error, /an integer between 1 and 99/, `${key}=${bad}`);
    }
  }
  assert.equal(await getAgentDef("demo", "endpoint-parity"), null);

  // 合法区间两端 1 / 99 与中间值：路由保存 → 读回等价 → 换算层接受
  const edge = { enabled: true, threshold: 99, backgroundStart: 1, keepRatio: 99 };
  const res = await call(routes["/api/agents"], {
    method: "POST", headers: { host: "x" },
    body: agentPayload({ name: "edge-ok", compaction: edge }),
  });
  assert.equal(res.status, 200, res.body);
  assert.deepEqual((await loadAgentDef("demo", "edge-ok")).compaction, edge);
  const settings = resolveCompactionSettings({ compaction: edge }, 131072);
  assert.equal(settings.enabled, true);
  assert.equal(settings.reserveTokens, 1311);        // round(131072 × 0.01)
  assert.equal(settings.keepRecentTokens, 129761);   // round(131072 × 0.99)

  // 非整数 / 越界两边都拒绝
  for (const bad of [-1, 101, 1.5, "abc"]) {
    assert.throws(() => normalizeCompactionInput({ enabled: true, threshold: bad }), /an integer between 1 and 99/);
    assert.throws(() => normalizeCompaction({ enabled: true, threshold: bad }), /an integer between 1 and 99/);
  }
});

// ── 返工 F-1 回归：保存后必须读回等价（不得存得进读不回）────────────────────

test("F-1 回归：用当前接口接受的任意配置保存后，读回等价；再保存（旧客户端 / 部分更新）不会丢字段", async () => {
  const routes = buildExtraRoutes(harness, context, null);
  // 旧报告里的复现 payload（端点 100 / 0 / 100）现在必须在路由层就被拒绝，不能写入
  const endpointPayload = { enabled: true, threshold: 100, backgroundStart: 0, keepRatio: 100 };
  const rejected = await call(routes["/api/agents"], {
    method: "POST", headers: { host: "x" },
    body: agentPayload({ name: "f1-endpoint", compaction: endpointPayload }),
  });
  assert.equal(rejected.status, 400);
  assert.equal(await getAgentDef("demo", "f1-endpoint"), null);

  // 合法配置：保存 → 读回等价（逐个字段都比，不只比文本）
  const compaction = { enabled: true, threshold: 85, backgroundStart: 70, keepRatio: 25 };
  const saved = await call(routes["/api/agents"], {
    method: "POST", headers: { host: "x" },
    body: agentPayload({ name: "f1-roundtrip", compaction }),
  });
  assert.equal(saved.status, 200, saved.body);
  assert.deepEqual((await loadAgentDef("demo", "f1-roundtrip")).compaction, compaction);

  // 旧客户端式保存（只改 instructions，不带 compaction）→ 压缩字段一个不丢
  const legacy = await call(routes["/api/agents"], {
    method: "POST", headers: { host: "x" },
    body: agentPayload({ name: "f1-roundtrip", instructions: "只改正文" }),
  });
  assert.equal(legacy.status, 200, legacy.body);
  assert.deepEqual((await loadAgentDef("demo", "f1-roundtrip")).compaction, compaction);

  // 部分更新只给一个字段 → 其余压缩字段保留（AC-3）
  const partial = await call(routes["/api/agents"], {
    method: "POST", headers: { host: "x" },
    body: agentPayload({ name: "f1-roundtrip", compaction: { threshold: 50 } }),
  });
  assert.equal(partial.status, 200, partial.body);
  const afterPartial = { enabled: true, threshold: 50, backgroundStart: 70, keepRatio: 25 };
  assert.deepEqual((await loadAgentDef("demo", "f1-roundtrip")).compaction, afterPartial);

  // GET /api/agents 读回的与定义一致
  const tree = await call(routes["/api/agents"], {
    method: "GET", url: "/api/agents?project=demo", headers: { host: "x" },
  });
  assert.equal(tree.status, 200);
  const node = JSON.parse(tree.body).agents.find((a) => a.path === "f1-roundtrip");
  assert.deepEqual(node.compaction, afterPartial);

  // 部分更新里给出端点值 → 400，且定义保持原状（不会被部分写入）
  const badPartial = await call(routes["/api/agents"], {
    method: "POST", headers: { host: "x" },
    body: agentPayload({ name: "f1-roundtrip", compaction: { keepRatio: 100 } }),
  });
  assert.equal(badPartial.status, 400);
  assert.match(JSON.parse(badPartial.body).error, /compaction\.keepRatio.*an integer between 1 and 99/);
  assert.deepEqual((await loadAgentDef("demo", "f1-roundtrip")).compaction, afterPartial);
});

test("F-1 回归：/api/assistant 端点值 400 且不写入；合法值保存后 loadAssistant 读回等价", async () => {
  const project = "p113-f1-assistant";
  await mkdir(join(root, "workspace", project), { recursive: true });
  const routes = buildExtraRoutes(harness, context, null);

  const bad = await call(routes["/api/assistant"], {
    method: "POST", headers: { host: "x" },
    body: assistantPayload(project, { compaction: { enabled: true, threshold: 100, backgroundStart: 0, keepRatio: 100 } }),
  });
  assert.equal(bad.status, 400);
  assert.match(JSON.parse(bad.body).error, /compaction\.threshold.*an integer between 1 and 99/);
  assert.equal(await getAgentDef(project, null), null);

  const compaction = { enabled: true, threshold: 92, backgroundStart: 75, keepRatio: 20 };
  const ok = await call(routes["/api/assistant"], {
    method: "POST", headers: { host: "x" },
    body: assistantPayload(project, { compaction }),
  });
  assert.equal(ok.status, 200, ok.body);
  assert.deepEqual((await loadAssistant(project)).compaction, compaction);

  // GET /api/assistant 读回等价
  const got = await call(routes["/api/assistant"], {
    method: "GET", url: `/api/assistant?project=${project}`, headers: { host: "x" },
  });
  assert.deepEqual(JSON.parse(got.body).assistant.compaction, compaction);
});