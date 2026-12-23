// 票 #390：只读「当前生效链」预览端点 GET /api/agents/heredity-preview。
// 验证：链与运行时注入同源（buildHeredityChain 直调结果一致）、外→内有序、
// 空链返回 []（前端据此显示空态）、缺参/非法路径 400、保存后预览随之更新。
// 隔离写法沿用仓库既有约定：mkdtemp + env 在动态 import 之前赋值，绝不触生产数据目录。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-heredity-preview-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
process.env.PI_BOX_USER_SKILLS_DIR = join(root, "skills-user");
process.env.PI_BOX_BUILTIN_SKILLS_DIR = join(root, "skills-builtin");
process.env.PI_BOX_MCP_CONFIG = join(root, "mcp.json");
await mkdir(join(root, "workspace", "demo"), { recursive: true });
await mkdir(join(root, "meta"), { recursive: true });

// 隔离断言：数据目录必须指向临时目录（pi-box-runtime-guard）。
if (!process.env.PI_BOXD_DATA_DIR.startsWith(tmpdir())
    || process.env.PI_BOXD_DATA_DIR.includes("/home/agent/.pi-boxd")) {
  console.error("DATA_DIR 未隔离，拒绝执行");
  process.exit(1);
}

const { initProvider } = await import("../src/model.mjs");
const { createHarness } = await import("../src/harness.mjs");
const { buildExtraRoutes } = await import("../src/routes.mjs");
const { saveAgentFile, saveAssistantFile } = await import("../src/agents.mjs");
const { saveSystemHeredity, buildHeredityChain } = await import("../src/heredity.mjs");

await initProvider();
const { harness, context, mcpBridge } = await createHarness();

test.after(async () => {
  await harness.close(context).catch(() => {});
  await mcpBridge.close().catch(() => {});
  await rm(root, { recursive: true, force: true });
});

function mockRes() {
  return {
    status: null, headers: null, body: "", ended: false,
    writeHead(code, headers) { this.status = code; this.headers = headers; return this; },
    end(chunk) { if (chunk !== undefined) this.body += chunk; this.ended = true; return this; },
  };
}

async function getPreview(query) {
  const routes = buildExtraRoutes(harness, {}, null);
  const res = mockRes();
  await routes["/api/agents/heredity-preview"].handler(
    { method: "GET", url: `/api/agents/heredity-preview${query}`, headers: { host: "x" } },
    res,
  );
  return res;
}

// ── AC-3：预览数据与运行时注入一致 ─────────────────────────────────────────

test("AC-3：预览链与 buildHeredityChain 直调结果完全一致（外→内，含来源层）", async () => {
  await saveSystemHeredity(["系统约定-外"]);
  await saveAssistantFile("demo", {
    tools: ["read"], mcps: [], agents: [],
    instructions: "助理PROMPT", heredity: ["助理约定"],
  });
  await saveAgentFile("demo", "lead", "project",
    { tools: ["read"], instructions: "LEAD", heredity: ["Lead约定"] });
  await saveAgentFile("demo", "worker", "project",
    { tools: ["read"], instructions: "WORKER", heredity: ["Worker约定"] }, "lead/worker");
  await saveAgentFile("demo", "sibling", "project",
    { tools: ["read"], instructions: "SIBLING", heredity: ["兄弟约定"] });

  const res = await getPreview("?project=demo&path=lead/worker");
  assert.equal(res.status, 200);
  const payload = JSON.parse(res.body);
  const expected = await buildHeredityChain({ projectName: "demo", agentPath: "lead/worker" });
  assert.deepEqual(payload.chain, expected, "端点返回的链必须与直调 buildHeredityChain 相同");

  // 外→内有序且逐层标注来源（AC-1 的层语义在数据里可直接判定）。
  assert.deepEqual(
    payload.chain.map((layer) => layer.source),
    ["系统", "项目助理", "lead", "lead/worker"],
  );
  assert.deepEqual(payload.chain.map((layer) => layer.self), [false, false, false, true]);
  // 兄弟分支不可见（既有语义不泄漏到预览里）。
  assert.ok(!payload.chain.some((layer) => layer.entries.includes("兄弟约定")));
});

// ── AC-2：空链数据形态 ─────────────────────────────────────────────────────

test("AC-2：所有层都没有条目时返回空数组（前端据此显示空态文案）", async () => {
  await saveSystemHeredity(null); // 清空系统级
  // 助理层也清空，否则链里还有助理条目。
  await saveAssistantFile("demo", {
    tools: ["read"], mcps: [], agents: [], instructions: "助理PROMPT", heredity: null,
  });
  await saveAgentFile("demo", "bare", "project", { tools: ["read"], instructions: "裸Agent" });
  const res = await getPreview("?project=demo&path=bare");
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.body).chain, []);
});

// ── 入参边界：缺参 / 非法路径 ───────────────────────────────────────────────

test("缺 project 参数 → 400（path 已允许缺省，票 #431 AC-5）", async () => {
  assert.equal((await getPreview("?path=x")).status, 400);
  assert.equal((await getPreview("")).status, 400);
});

test("非法 Agent 路径 → 400（与读写同一处校验口径）", async () => {
  const res = await getPreview("?project=demo&path=..%2F..");
  assert.equal(res.status, 400);
});

// ── 票 #431（AC-5/AC-6）：助理路径 —— path 允许缺省，助理层标 self ────────────

test("#431 AC-5：缺 path → 200，链与 buildHeredityChain({ agentPath: null }) 一致（助理路径）", async () => {
  await saveSystemHeredity(["系统约定-外"]);
  await saveAssistantFile("demo", {
    tools: ["read"], mcps: [], agents: [], instructions: "助理PROMPT", heredity: ["助理约定"],
  });
  const res = await getPreview("?project=demo");
  assert.equal(res.status, 200);
  const payload = JSON.parse(res.body);
  assert.equal(payload.path, null);
  const expected = await buildHeredityChain({ projectName: "demo", agentPath: null });
  assert.deepEqual(payload.chain, expected, "缺 path 必须等价于 agentPath:null 的直调结果");
});

test("#431 AC-6：助理路径下「项目助理」层标 self:true（前端上级框据此排除）", async () => {
  const payload = JSON.parse((await getPreview("?project=demo")).body);
  const assistantLayer = payload.chain.find((l) => l.source === "项目助理");
  assert.ok(assistantLayer, "链里有项目助理层");
  assert.equal(assistantLayer.self, true, "助理路径下助理层就是自己");
  // 上级 = 排除 self 后只剩系统层（与前端 excludeSelfHeredityLayers 同口径）。
  assert.deepEqual(payload.chain.filter((l) => !l.self).map((l) => l.source), ["系统"]);
});

// ── AC-4（后端侧）：保存后重新查询，预览反映最新内容 ────────────────────────

test("AC-4：更新 heredity 后再查预览，返回更新后的条目", async () => {
  await saveAgentFile("demo", "lead", "project",
    { tools: ["read"], instructions: "LEAD", heredity: ["Lead约定v1"] });
  let payload = JSON.parse((await getPreview("?project=demo&path=lead")).body);
  assert.deepEqual(payload.chain.find((l) => l.source === "lead").entries, ["Lead约定v1"]);

  await saveAgentFile("demo", "lead", "project",
    { tools: ["read"], instructions: "LEAD", heredity: ["Lead约定v2", "第二条"] });
  payload = JSON.parse((await getPreview("?project=demo&path=lead")).body);
  assert.deepEqual(payload.chain.find((l) => l.source === "lead").entries, ["Lead约定v2", "第二条"]);
});