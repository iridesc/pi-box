// 票 #113（父 spec #109）：/api/agents 与 /api/assistant 读写并校验自动压缩配置。
//
// 覆盖：
// - AC-1：POST /api/agents 与 /api/assistant 接受开关 + 三个百分比，校验为 0~100 的整数
//         （非整数 / 越界 / 非数字 → 400 并说明原因）；合法值写进对应 .md frontmatter。
//         注：路由层按本票 AC-1 的字面区间 0~100（端点 0 / 100 可保存），
//         与 #111 换算层 normalizeCompaction 的 1~99 刻意分开（见 test 末尾的取舍说明）。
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

test("AC-1：百分比端点 0 / 100 与开关 false 均被接受（路由层区间 0~100）", async () => {
  const routes = buildExtraRoutes(fakeHarness(), {}, null);
  // 开关 false：不启用。三个百分比在路由层允许端点 0 / 100（AC-1 字面区间）。
  // 注意：0 / 100 在换算层（#111 resolveCompactionSettings）没有合法换算语义，
  // 见文件末尾「区间取舍」测试；此处只验证保存/读回不被拒。
  const res = await call(routes["/api/agents"], {
    method: "POST", headers: { host: "x" },
    body: agentPayload({
      name: "writer2",
      compaction: { enabled: false, threshold: 100, backgroundStart: 0, keepRatio: 100 },
    }),
  });
  assert.equal(res.status, 200, res.body);
  const text = await readFile(agentFile("demo", "writer2"), "utf-8");
  const fm = frontmatter(text);
  assert.match(fm, /^autoCompaction: false$/m);
  assert.match(fm, /^compactionThreshold: 100$/m);
  assert.match(fm, /^backgroundCompactionStart: 0$/m);
  assert.match(fm, /^compactionKeepRatio: 100$/m);
});

test("AC-1：POST /api/agents 非法压缩值 → 400 并说明原因，不落盘", async () => {
  const routes = buildExtraRoutes(fakeHarness(), {}, null);
  const bad = [
    [{ enabled: true, threshold: -1 }, /compaction\.threshold.*0~100 的整数/],
    [{ enabled: true, threshold: 101 }, /compaction\.threshold.*0~100 的整数/],
    [{ enabled: true, backgroundStart: 80.5 }, /compaction\.backgroundStart.*0~100 的整数/],
    [{ enabled: true, keepRatio: "abc" }, /compaction\.keepRatio.*0~100 的整数/],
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
    [{ enabled: true, threshold: 101 }, /compaction\.threshold.*0~100 的整数/],
    [{ enabled: true, keepRatio: -3 }, /compaction\.keepRatio.*0~100 的整数/],
    [{ enabled: true, backgroundStart: 1.5 }, /compaction\.backgroundStart.*0~100 的整数/],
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

test("AC-1 与 #111 的区间取舍：路由/保存层接受 0~100，换算层 resolveCompactionSettings 对端点仍抛 RangeError", async () => {
  // 路由层与保存层（本票 AC-1 字面区间）：0 / 100 合法可保存
  assert.deepEqual(normalizeCompactionInput({ enabled: true, threshold: 0, backgroundStart: 100, keepRatio: 0 }),
    { enabled: true, threshold: 0, backgroundStart: 100, keepRatio: 0 });
  assert.deepEqual(normalizeCompaction({ enabled: true, threshold: 0, backgroundStart: 100, keepRatio: 0 }),
    { enabled: true, threshold: 0, backgroundStart: 100, keepRatio: 0 });
  // 换算层（#111）：端点 0 / 100 没有合法换算语义 → 明确拒绝
  for (const key of ["threshold", "backgroundStart", "keepRatio"]) {
    assert.throws(() => resolveCompactionSettings({ compaction: { enabled: true, [key]: 0 } }, 131072), RangeError, `${key}=0`);
    assert.throws(() => resolveCompactionSettings({ compaction: { enabled: true, [key]: 100 } }, 131072), RangeError, `${key}=100`);
  }
  // 非整数 / 越界两边都拒绝
  for (const bad of [-1, 101, 1.5, "abc"]) {
    assert.throws(() => normalizeCompactionInput({ enabled: true, threshold: bad }), /0~100 的整数/);
    assert.throws(() => normalizeCompaction({ enabled: true, threshold: bad }), /0~100 的整数/);
  }
});
