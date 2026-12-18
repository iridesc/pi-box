// 票 #113（父 spec #109）：/api/agents 与 /api/assistant 读写并校验自动压缩配置。
//
// 覆盖：
// - AC-1：POST /api/agents 与 /api/assistant 接受开关 + 三个百分比，校验为 1~99 的整数
//         （非整数 / 越界 / 端点 0 与 100 / 非数字 → 400 并说明原因）；合法值写进对应 .md frontmatter。
//         区间口径（票 #113 返工 F-1）：保存层 / 解析层 / 换算层统一为 1~99 ——
//         端点 0 / 100 没有合法的 token 换算语义（见 agents.mjs COMPACTION_PERCENT_RANGE），
//         路由层拒绝它们，而不是「存得进、parseAgentDef 读不回」。
// - AC-2：GET /api/agents（agent 树）与 GET /api/assistant 读回 compaction 字段，
//         未配置时为 {}，并附 compactionDefaults（禁用 / 90 / 80 / 30）供界面展示默认。
// - AC-3：保存时未传 compaction（旧客户端）不抹掉已有配置；只改一个压缩字段不影响其它压缩字段。
// - AC-4：带压缩配置保存后 parseAgentDef 读回等价配置（与 #111 的往返一致）。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

// 注意：环境变量必须在静态 import 之前设置（静态 import 会被提升到模块求值之前，
// 提前把 paths.mjs 里的 PI_BOX_PROJECTS_DIR 固化成默认值）。因此沿用
// agent-tree-routes.test.mjs 的做法，全部用动态 import。
const root = await mkdtemp(join(tmpdir(), "pibox-compaction-routes-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
await mkdir(join(root, "workspace", "demo", ".pi", "agents"), { recursive: true });
await mkdir(join(root, "meta"), { recursive: true });

const { buildExtraRoutes } = await import("../src/routes.mjs");
const {
  parseAgentDef,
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
setToolCatalog([{ extension: { name: "pi-box-reports" }, tool: { name: "report_publish", parameters: {}, execute: async () => ({}) } }]);

function fakeHarness() {
  return {
    async commit(fn) { return fn({ scanConversations: () => ({ items: [] }) }); },
    async snapshot() { return null; },
  };
}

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

const agentFile = (project, p) => join(root, "workspace", project, ".pi", "agents", `${p}.md`);
const assistantFile = (project) => join(root, "workspace", project, ".pi", "assistant.md");

/** 读文件的 frontmatter 原文（验证字段确实落盘）。 */
const frontmatter = (text) => text.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] ?? "";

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

test.after(async () => { await rm(root, { recursive: true, force: true }); });

// ── AC-1：POST /api/agents 保存压缩配置 ──────────────────────────────────────

test("AC-1：POST /api/agents 合法压缩配置写进 frontmatter，parseAgentDef 读回等价", async () => {
  const routes = buildExtraRoutes(fakeHarness(), {}, null);
  const res = await call(routes["/api/agents"], {
    method: "POST", headers: { host: "x" },
    body: agentPayload({
      name: "writer1",
      compaction: { enabled: true, threshold: 85, backgroundStart: 70, keepRatio: 25 },
    }),
  });
  assert.equal(res.status, 200, res.body);
  const text = await readFile(agentFile("demo", "writer1"), "utf-8");
  const fm = frontmatter(text);
  assert.match(fm, /^autoCompaction: true$/m);
  assert.match(fm, /^compactionThreshold: 85$/m);
  assert.match(fm, /^backgroundCompactionStart: 70$/m);
  assert.match(fm, /^compactionKeepRatio: 25$/m);
  // AC-4：parseAgentDef 读回等价配置
  assert.deepEqual(parseAgentDef(text).compaction, { enabled: true, threshold: 85, backgroundStart: 70, keepRatio: 25 });
  assert.deepEqual((await loadAgentDef("demo", "writer1")).compaction, { enabled: true, threshold: 85, backgroundStart: 70, keepRatio: 25 });
});

test("AC-1：百分比端点 0 / 100 被拒绝（400 + 说明合法区间 1~99），不落盘；开关 false 合法", async () => {
  const routes = buildExtraRoutes(fakeHarness(), {}, null);
  // 端点 0 / 100 没有合法的 token 换算语义：路由层与解析层/换算层同一口径 → 明确拒绝（返工 F-1）。
  for (const [compaction, pattern] of [
    [{ enabled: false, threshold: 100 }, /compaction\.threshold.*1~99 的整数/],
    [{ enabled: false, backgroundStart: 0 }, /compaction\.backgroundStart.*1~99 的整数/],
    [{ enabled: false, keepRatio: 100 }, /compaction\.keepRatio.*1~99 的整数/],
    [{ enabled: true, threshold: 0, backgroundStart: 100, keepRatio: 0 }, /compaction\.threshold.*1~99 的整数/],
  ]) {
    const res = await call(routes["/api/agents"], {
      method: "POST", headers: { host: "x" },
      body: agentPayload({ name: "writer-endpoint", compaction }),
    });
    assert.equal(res.status, 400, JSON.stringify(compaction));
    assert.match(JSON.parse(res.body).error, pattern, JSON.stringify(compaction));
  }
  // 拒绝之后没有文件落盘
  await assert.rejects(() => readFile(agentFile("demo", "writer-endpoint"), "utf-8"));

  // 开关 false + 合法百分比（含边界 1 / 99）可以保存，且 parseAgentDef 读回一致
  const res = await call(routes["/api/agents"], {
    method: "POST", headers: { host: "x" },
    body: agentPayload({
      name: "writer2",
      compaction: { enabled: false, threshold: 99, backgroundStart: 1, keepRatio: 99 },
    }),
  });
  assert.equal(res.status, 200, res.body);
  const text = await readFile(agentFile("demo", "writer2"), "utf-8");
  const fm = frontmatter(text);
  assert.match(fm, /^autoCompaction: false$/m);
  assert.match(fm, /^compactionThreshold: 99$/m);
  assert.match(fm, /^backgroundCompactionStart: 1$/m);
  assert.match(fm, /^compactionKeepRatio: 99$/m);
  assert.deepEqual(parseAgentDef(text).compaction, { enabled: false, threshold: 99, backgroundStart: 1, keepRatio: 99 });
});

test("AC-1：POST /api/agents 非法压缩值 → 400 并说明原因，不落盘", async () => {
  const routes = buildExtraRoutes(fakeHarness(), {}, null);
  const bad = [
    [{ enabled: true, threshold: 0 }, /compaction\.threshold.*1~99 的整数/],
    [{ enabled: true, threshold: -1 }, /compaction\.threshold.*1~99 的整数/],
    [{ enabled: true, threshold: 100 }, /compaction\.threshold.*1~99 的整数/],
    [{ enabled: true, threshold: 101 }, /compaction\.threshold.*1~99 的整数/],
    [{ enabled: true, backgroundStart: 80.5 }, /compaction\.backgroundStart.*1~99 的整数/],
    [{ enabled: true, backgroundStart: 0 }, /compaction\.backgroundStart.*1~99 的整数/],
    [{ enabled: true, keepRatio: "abc" }, /compaction\.keepRatio.*1~99 的整数/],
    [{ enabled: true, keepRatio: "" }, /compaction\.keepRatio.*1~99 的整数/],
    [{ enabled: true, keepRatio: " " }, /compaction\.keepRatio.*1~99 的整数/],
    [{ enabled: true, keepRatio: "0x10" }, /compaction\.keepRatio.*1~99 的整数/],
    [{ enabled: true, keepRatio: "1e2" }, /compaction\.keepRatio.*1~99 的整数/],
    [{ enabled: "yes" }, /compaction\.enabled 必须是布尔值/],
    [{ enabled: true, unknownKey: 1 }, /compaction 不认识的字段/],
    ["nope", /compaction 必须是对象/],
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
  // 400 之后没有新文件落盘
  await assert.rejects(() => readFile(agentFile("demo", "writer-bad"), "utf-8"));
});

// ── AC-1：POST /api/assistant 保存压缩配置 ───────────────────────────────────

test("AC-1：POST /api/assistant 合法压缩配置写进 .pi/assistant.md，parseAgentDef 读回等价", async () => {
  const project = "p113-assistant";
  await mkdir(join(root, "workspace", project, ".pi", "agents"), { recursive: true });
  const routes = buildExtraRoutes(fakeHarness(), {}, null);
  const res = await call(routes["/api/assistant"], {
    method: "POST", headers: { host: "x" },
    body: assistantPayload(project, {
      compaction: { enabled: true, threshold: 92, backgroundStart: 75, keepRatio: 20 },
    }),
  });
  assert.equal(res.status, 200, res.body);
  const text = await readFile(assistantFile(project), "utf-8");
  const fm = frontmatter(text);
  assert.match(fm, /^autoCompaction: true$/m);
  assert.match(fm, /^compactionThreshold: 92$/m);
  assert.match(fm, /^backgroundCompactionStart: 75$/m);
  assert.match(fm, /^compactionKeepRatio: 20$/m);
  assert.deepEqual(parseAgentDef(text).compaction, { enabled: true, threshold: 92, backgroundStart: 75, keepRatio: 20 });
  assert.deepEqual((await loadAssistant(project)).compaction, { enabled: true, threshold: 92, backgroundStart: 75, keepRatio: 20 });
});

test("AC-1：POST /api/assistant 非法压缩值 → 400 并说明原因，不写文件", async () => {
  const project = "p113-assistant-bad";
  await mkdir(join(root, "workspace", project, ".pi", "agents"), { recursive: true });
  const routes = buildExtraRoutes(fakeHarness(), {}, null);
  for (const [compaction, pattern] of [
    [{ enabled: true, threshold: 0 }, /compaction\.threshold.*1~99 的整数/],
    [{ enabled: true, threshold: 101 }, /compaction\.threshold.*1~99 的整数/],
    [{ enabled: true, keepRatio: -3 }, /compaction\.keepRatio.*1~99 的整数/],
    [{ enabled: true, keepRatio: 100 }, /compaction\.keepRatio.*1~99 的整数/],
    [{ enabled: true, backgroundStart: 1.5 }, /compaction\.backgroundStart.*1~99 的整数/],
    [{ enabled: true, backgroundStart: 0 }, /compaction\.backgroundStart.*1~99 的整数/],
    [{ enabled: 1 }, /compaction\.enabled 必须是布尔值/],
  ]) {
    const res = await call(routes["/api/assistant"], {
      method: "POST", headers: { host: "x" },
      body: assistantPayload(project, { compaction }),
    });
    assert.equal(res.status, 400, JSON.stringify(compaction));
    assert.match(JSON.parse(res.body).error, pattern);
  }
  await assert.rejects(() => readFile(assistantFile(project), "utf-8"));
});

// ── AC-2：GET 读回压缩配置字段 ────────────────────────────────────────────────

test("AC-2：GET /api/agents 读回压缩字段；未配置时为 {}，并给出默认 90/80/30", async () => {
  const routes = buildExtraRoutes(fakeHarness(), {}, null);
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
  // 默认值供界面展示「默认 90/80/30」
  assert.deepEqual(payload.compactionDefaults, { enabled: false, threshold: 90, backgroundStart: 80, keepRatio: 30 });
  assert.deepEqual(payload.compactionDefaults, DEFAULT_COMPACTION);
});

test("AC-2：GET /api/assistant 读回压缩字段；未配置时为 {}，并给出默认 90/80/30", async () => {
  const project = "p113-get";
  await mkdir(join(root, "workspace", project, ".pi", "agents"), { recursive: true });
  const routes = buildExtraRoutes(fakeHarness(), {}, null);

  // 未配置（文件不存在）→ {}
  const empty = await call(routes["/api/assistant"], {
    method: "GET", url: `/api/assistant?project=${project}`, headers: { host: "x" },
  });
  assert.equal(empty.status, 200);
  const emptyPayload = JSON.parse(empty.body);
  assert.deepEqual(emptyPayload.assistant.compaction, {});
  assert.deepEqual(emptyPayload.compactionDefaults, { enabled: false, threshold: 90, backgroundStart: 80, keepRatio: 30 });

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
  const routes = buildExtraRoutes(fakeHarness(), {}, null);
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
  await mkdir(join(root, "workspace", project, ".pi", "agents"), { recursive: true });
  const routes = buildExtraRoutes(fakeHarness(), {}, null);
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
  const routes = buildExtraRoutes(fakeHarness(), {}, null);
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
  await mkdir(join(root, "workspace", project, ".pi", "agents"), { recursive: true });
  const routes = buildExtraRoutes(fakeHarness(), {}, null);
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
  const routes = buildExtraRoutes(fakeHarness(), {}, null);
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
  const fm = frontmatter(await readFile(agentFile("demo", "clear-me"), "utf-8"));
  assert.equal(fm.includes("autoCompaction"), false);
  assert.equal(fm.includes("compactionThreshold"), false);
});

// ── AC-4：与 #111 的往返一致 ──────────────────────────────────────────────────

test("AC-4：路由保存的压缩配置经 parseAgentDef 读回等价，且再次保存/解析仍然等价（往返）", async () => {
  const routes = buildExtraRoutes(fakeHarness(), {}, null);
  const compaction = { enabled: true, threshold: 50, backgroundStart: 20, keepRatio: 10 };
  const res = await call(routes["/api/agents"], {
    method: "POST", headers: { host: "x" },
    body: agentPayload({ name: "roundtrip", compaction }),
  });
  assert.equal(res.status, 200, res.body);
  const text = await readFile(agentFile("demo", "roundtrip"), "utf-8");
  const parsed = parseAgentDef(text);
  assert.deepEqual(parsed.compaction, compaction);
  // 再次通过 HTTP 保存同值（只改提示词）→ 仍等价
  const res2 = await call(routes["/api/agents"], {
    method: "POST", headers: { host: "x" },
    body: agentPayload({ name: "roundtrip", instructions: "改正文" }),
  });
  assert.equal(res2.status, 200, res2.body);
  assert.deepEqual(parseAgentDef(await readFile(agentFile("demo", "roundtrip"), "utf-8")).compaction, compaction);
});

test("AC-1 / AC-4 / #111 的口径一致：路由层、保存层、解析层、换算层都以 1~99 为合法区间，端点 0 / 100 一律拒绝", async () => {
  const routes = buildExtraRoutes(fakeHarness(), {}, null);
  // 保存层与路由层：端点 0 / 100 不在区间 → 拒绝，错误正文写明合法区间 1~99
  for (const key of ["threshold", "backgroundStart", "keepRatio"]) {
    for (const bad of [0, 100]) {
      assert.throws(() => normalizeCompactionInput({ enabled: true, [key]: bad }), /1~99 的整数/, `${key}=${bad}`);
      assert.throws(() => normalizeCompaction({ enabled: true, [key]: bad }), /1~99 的整数/, `${key}=${bad}`);
      // 换算层：端点没有合法换算语义 → 明确抛 RangeError（不是静默改写）
      assert.throws(() => resolveCompactionSettings({ compaction: { enabled: true, [key]: bad } }, 131072), RangeError, `${key}=${bad}`);
      // 路由（HTTP）：400，不落盘
      const res = await call(routes["/api/agents"], {
        method: "POST", headers: { host: "x" },
        body: agentPayload({ name: "endpoint-parity", compaction: { enabled: true, [key]: bad } }),
      });
      assert.equal(res.status, 400, `${key}=${bad}`);
      assert.match(JSON.parse(res.body).error, /1~99 的整数/, `${key}=${bad}`);
    }
  }
  await assert.rejects(() => readFile(agentFile("demo", "endpoint-parity"), "utf-8"));

  // 合法区间两端 1 / 99 与中间值：路由保存 → parseAgentDef 读回等价 → 换算层接受
  const edge = { enabled: true, threshold: 99, backgroundStart: 1, keepRatio: 99 };
  const res = await call(routes["/api/agents"], {
    method: "POST", headers: { host: "x" },
    body: agentPayload({ name: "edge-ok", compaction: edge }),
  });
  assert.equal(res.status, 200, res.body);
  assert.deepEqual(parseAgentDef(await readFile(agentFile("demo", "edge-ok"), "utf-8")).compaction, edge);
  const settings = resolveCompactionSettings({ compaction: edge }, 131072);
  assert.equal(settings.enabled, true);
  assert.equal(settings.reserveTokens, 1311);        // round(131072 × 0.01)
  assert.equal(settings.keepRecentTokens, 129761);   // round(131072 × 0.99)

  // 非整数 / 越界两边都拒绝
  for (const bad of [-1, 101, 1.5, "abc"]) {
    assert.throws(() => normalizeCompactionInput({ enabled: true, threshold: bad }), /1~99 的整数/);
    assert.throws(() => normalizeCompaction({ enabled: true, threshold: bad }), /1~99 的整数/);
  }
});

// ── 返工 F-1 回归：保存后 parseAgentDef 必须读回等价（不得存得进读不回）────────────

test("F-1 回归：用当前接口接受的任意配置保存后，parseAgentDef / GET 读回都等价；再保存（旧客户端 / 部分更新）不会丢字段", async () => {
  const routes = buildExtraRoutes(fakeHarness(), {}, null);
  // 旧报告里的复现 payload（端点 100 / 0 / 100）现在必须在路由层就被拒绝，不能落盘
  const endpointPayload = { enabled: true, threshold: 100, backgroundStart: 0, keepRatio: 100 };
  const rejected = await call(routes["/api/agents"], {
    method: "POST", headers: { host: "x" },
    body: agentPayload({ name: "f1-endpoint", compaction: endpointPayload }),
  });
  assert.equal(rejected.status, 400);
  await assert.rejects(() => readFile(agentFile("demo", "f1-endpoint"), "utf-8"));

  // 合法配置：保存 → 解析读回等价（逐个字段都比，不只比 frontmatter 文本）
  const compaction = { enabled: true, threshold: 85, backgroundStart: 70, keepRatio: 25 };
  const saved = await call(routes["/api/agents"], {
    method: "POST", headers: { host: "x" },
    body: agentPayload({ name: "f1-roundtrip", compaction }),
  });
  assert.equal(saved.status, 200, saved.body);
  const savedText = await readFile(agentFile("demo", "f1-roundtrip"), "utf-8");
  assert.deepEqual(parseAgentDef(savedText).compaction, compaction);
  assert.deepEqual((await loadAgentDef("demo", "f1-roundtrip")).compaction, compaction);

  // 旧客户端式保存（只改 instructions，不带 compaction）→ 压缩字段一行不丢
  const legacy = await call(routes["/api/agents"], {
    method: "POST", headers: { host: "x" },
    body: agentPayload({ name: "f1-roundtrip", instructions: "只改正文" }),
  });
  assert.equal(legacy.status, 200, legacy.body);
  assert.deepEqual(parseAgentDef(await readFile(agentFile("demo", "f1-roundtrip"), "utf-8")).compaction, compaction);

  // 部分更新只给一个字段 → 其余压缩字段保留（AC-3）
  const partial = await call(routes["/api/agents"], {
    method: "POST", headers: { host: "x" },
    body: agentPayload({ name: "f1-roundtrip", compaction: { threshold: 50 } }),
  });
  assert.equal(partial.status, 200, partial.body);
  const afterPartial = { enabled: true, threshold: 50, backgroundStart: 70, keepRatio: 25 };
  assert.deepEqual(parseAgentDef(await readFile(agentFile("demo", "f1-roundtrip"), "utf-8")).compaction, afterPartial);

  // GET /api/agents 读回的与 parseAgentDef 一致
  const tree = await call(routes["/api/agents"], {
    method: "GET", url: "/api/agents?project=demo", headers: { host: "x" },
  });
  assert.equal(tree.status, 200);
  const node = JSON.parse(tree.body).agents.find((a) => a.path === "f1-roundtrip");
  assert.deepEqual(node.compaction, afterPartial);

  // 部分更新里给出端点值 → 400，且文件保持原状（不会被部分写入）
  const badPartial = await call(routes["/api/agents"], {
    method: "POST", headers: { host: "x" },
    body: agentPayload({ name: "f1-roundtrip", compaction: { keepRatio: 100 } }),
  });
  assert.equal(badPartial.status, 400);
  assert.match(JSON.parse(badPartial.body).error, /compaction\.keepRatio.*1~99 的整数/);
  assert.deepEqual(parseAgentDef(await readFile(agentFile("demo", "f1-roundtrip"), "utf-8")).compaction, afterPartial);
});

test("F-1 回归：/api/assistant 端点值 400 且不落盘；合法值保存后 loadAssistant 读回等价", async () => {
  const project = "p113-f1-assistant";
  await mkdir(join(root, "workspace", project, ".pi", "agents"), { recursive: true });
  const routes = buildExtraRoutes(fakeHarness(), {}, null);

  const bad = await call(routes["/api/assistant"], {
    method: "POST", headers: { host: "x" },
    body: assistantPayload(project, { compaction: { enabled: true, threshold: 100, backgroundStart: 0, keepRatio: 100 } }),
  });
  assert.equal(bad.status, 400);
  assert.match(JSON.parse(bad.body).error, /compaction\.threshold.*1~99 的整数/);
  await assert.rejects(() => readFile(assistantFile(project), "utf-8"));

  const compaction = { enabled: true, threshold: 92, backgroundStart: 75, keepRatio: 20 };
  const ok = await call(routes["/api/assistant"], {
    method: "POST", headers: { host: "x" },
    body: assistantPayload(project, { compaction }),
  });
  assert.equal(ok.status, 200, ok.body);
  assert.deepEqual(parseAgentDef(await readFile(assistantFile(project), "utf-8")).compaction, compaction);
  assert.deepEqual((await loadAssistant(project)).compaction, compaction);

  // GET /api/assistant 读回等价
  const got = await call(routes["/api/assistant"], {
    method: "GET", url: `/api/assistant?project=${project}`, headers: { host: "x" },
  });
  assert.deepEqual(JSON.parse(got.body).assistant.compaction, compaction);
});
