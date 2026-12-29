// 票 #387 回归：heredity 经由 /api/agents、/api/assistant 落库 + /api/heredity 系统级读写。
// 隔离规程同 agent-tree-routes.test.mjs：临时 DATA_DIR + 动态 import（pi-box-runtime-guard）。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-heredity-api-"));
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
const { saveAgentFile } = await import("../src/agents.mjs");
// 票 #528：系统级遗传提示词存 durable 文档 HeredityDoc（原 DATA_DIR/heredity.json）。
const { HeredityDoc, snapshotConfigDoc } = await import("../src/config-docs.mjs");

await initProvider();
const { harness, context, mcpBridge } = await createHarness();

// 种子定义：带 heredity 的 Agent，供「未传字段保留旧值」用例消费。
await saveAgentFile("demo", "seeded", "project", {
  tools: ["read"], instructions: "带遗传的种子", heredity: ["种子约定"],
});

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

async function call(route, req) {
  const res = mockRes();
  if (req.body !== undefined) {
    const payload = typeof req.body === "string" ? req.body : JSON.stringify(req.body);
    req[Symbol.asyncIterator] = async function* () { yield payload; };
  }
  await route.handler(req, res);
  return res;
}

const routes = () => buildExtraRoutes(harness, {}, null);

async function treeByPath() {
  const res = await call(routes()["/api/agents"], {
    method: "GET", url: "/api/agents?project=demo", headers: { host: "x" },
  });
  assert.equal(res.status, 200);
  const payload = JSON.parse(res.body);
  return new Map(payload.agents.map((node) => [node.path, node]));
}

// ── AC-1：/api/agents POST 落库 heredity，GET 树节点带回 ──

test("AC-1 POST /api/agents 接受 heredity 并落库，GET 树节点带该值", async () => {
  const res = await call(routes()["/api/agents"], {
    method: "POST", headers: { host: "x" },
    body: { project: "demo", name: "with-h", scope: "project", model: null,
      tools: ["read"], instructions: "带遗传", heredity: ["约定A", " 约定B "] },
  });
  assert.equal(res.status, 200);
  const byPath = await treeByPath();
  assert.deepEqual(byPath.get("with-h").heredity, ["约定A", "约定B"], "条目应逐项 trim 后落库");
  assert.deepEqual(byPath.get("seeded").heredity, ["种子约定"]);
});

// ── AC-3：未传保留、显式 null / 空数组清空 ──

test("AC-3 POST /api/agents 未传 heredity 时保留现有值", async () => {
  const res = await call(routes()["/api/agents"], {
    method: "POST", headers: { host: "x" },
    body: { project: "demo", name: "with-h", scope: "project", model: null,
      tools: ["read"], instructions: "改提示词但不动遗传" },
  });
  assert.equal(res.status, 200);
  const byPath = await treeByPath();
  assert.equal(byPath.get("with-h").instructions, "改提示词但不动遗传");
  assert.deepEqual(byPath.get("with-h").heredity, ["约定A", "约定B"], "未传 heredity 不应被清空");
});

test("AC-3 POST /api/agents 显式 null 清空 heredity", async () => {
  const res = await call(routes()["/api/agents"], {
    method: "POST", headers: { host: "x" },
    body: { project: "demo", name: "with-h", scope: "project", model: null,
      tools: ["read"], instructions: "带遗传", heredity: null },
  });
  assert.equal(res.status, 200);
  const byPath = await treeByPath();
  assert.equal(byPath.get("with-h").heredity, null);
});

test("AC-3 POST /api/agents 空数组清空 heredity", async () => {
  await call(routes()["/api/agents"], {
    method: "POST", headers: { host: "x" },
    body: { project: "demo", name: "cleared", scope: "project", model: null,
      tools: ["read"], instructions: "先写入", heredity: ["待清空"] },
  });
  const res = await call(routes()["/api/agents"], {
    method: "POST", headers: { host: "x" },
    body: { project: "demo", name: "cleared", scope: "project", model: null,
      tools: ["read"], instructions: "先写入", heredity: [] },
  });
  assert.equal(res.status, 200);
  const byPath = await treeByPath();
  assert.equal(byPath.get("cleared").heredity, null, "空数组应读回 null");
});

// ── AC-4：非法输入 400 + 可读消息，且不落盘 ──

test("AC-4 POST /api/agents 非法 heredity 被拒绝且不落盘", async () => {
  const cases = [
    [{ heredity: "不是数组" }, "heredity must be an array of short strings"],
    [{ heredity: [123] }, "heredity entries must be short strings"],
    [{ heredity: ["   "] }, "heredity entry must not be empty"],
  ];
  for (const [body, expected] of cases) {
    const res = await call(routes()["/api/agents"], {
      method: "POST", headers: { host: "x" },
      body: { project: "demo", name: "bad-h", scope: "project", model: null,
        tools: ["read"], instructions: "非法遗传", ...body },
    });
    assert.equal(res.status, 400);
    assert.match(JSON.parse(res.body).error, new RegExp(expected));
  }
  const byPath = await treeByPath();
  assert.equal(byPath.get("bad-h"), undefined, "校验失败不应落盘");
});

// ── AC-2：/api/assistant POST 落库 heredity，GET 带回 ──

test("AC-2 POST /api/assistant 接受 heredity 并落库，GET 带回", async () => {
  const res = await call(routes()["/api/assistant"], {
    method: "POST", headers: { host: "x" },
    body: { project: "demo", model: null, tools: ["read", "write", "edit", "bash"],
      instructions: "助理带遗传", heredity: ["项目约定"] },
  });
  assert.equal(res.status, 200);
  const got = await call(routes()["/api/assistant"], {
    method: "GET", url: "/api/assistant?project=demo", headers: { host: "x" },
  });
  assert.equal(got.status, 200);
  assert.deepEqual(JSON.parse(got.body).assistant.heredity, ["项目约定"]);
});

test("AC-3 POST /api/assistant 未传 heredity 保留旧值，显式 null 清空", async () => {
  const keep = await call(routes()["/api/assistant"], {
    method: "POST", headers: { host: "x" },
    body: { project: "demo", model: null, tools: ["read", "write", "edit", "bash"],
      instructions: "助理v2" },
  });
  assert.equal(keep.status, 200);
  let got = await call(routes()["/api/assistant"], {
    method: "GET", url: "/api/assistant?project=demo", headers: { host: "x" },
  });
  assert.deepEqual(JSON.parse(got.body).assistant.heredity, ["项目约定"], "未传 heredity 不应被清空");

  const clear = await call(routes()["/api/assistant"], {
    method: "POST", headers: { host: "x" },
    body: { project: "demo", model: null, tools: ["read", "write", "edit", "bash"],
      instructions: "助理v3", heredity: null },
  });
  assert.equal(clear.status, 200);
  got = await call(routes()["/api/assistant"], {
    method: "GET", url: "/api/assistant?project=demo", headers: { host: "x" },
  });
  assert.equal(JSON.parse(got.body).assistant.heredity, null, "显式 null 应清空");
});

test("AC-4 POST /api/assistant 非法 heredity 返回 400 + 可读消息", async () => {
  const res = await call(routes()["/api/assistant"], {
    method: "POST", headers: { host: "x" },
    body: { project: "demo", model: null, tools: ["read", "write", "edit", "bash"],
      instructions: "非法遗传", heredity: [42] },
  });
  assert.equal(res.status, 400);
  assert.equal(JSON.parse(res.body).error, "heredity entries must be short strings");
});

// ── AC-5：/api/heredity 系统级读写 ──

test("AC-5 GET /api/heredity 未设置时返回空数组", async () => {
  assert.equal((await snapshotConfigDoc(HeredityDoc))?.entries ?? null, null, "前置条件：文档未设置");
  const res = await call(routes()["/api/heredity"], {
    method: "GET", url: "/api/heredity", headers: { host: "x" },
  });
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.body).heredity, []);
});

test("AC-5 POST /api/heredity 保存条目数组并落盘，GET 读回", async () => {
  const res = await call(routes()["/api/heredity"], {
    method: "POST", headers: { host: "x" },
    body: { heredity: ["系统约定A", "系统约定B"] },
  });
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.body).heredity, ["系统约定A", "系统约定B"]);
  const stored = (await snapshotConfigDoc(HeredityDoc))?.entries;
  assert.deepEqual(stored, ["系统约定A", "系统约定B"]);
  const got = await call(routes()["/api/heredity"], {
    method: "GET", url: "/api/heredity", headers: { host: "x" },
  });
  assert.deepEqual(JSON.parse(got.body).heredity, ["系统约定A", "系统约定B"]);
});

test("AC-5 POST /api/heredity 空数组 / null 清空（文档 entries 置空）", async () => {
  for (const body of [{ heredity: [] }, { heredity: null }]) {
    const res = await call(routes()["/api/heredity"], {
      method: "POST", headers: { host: "x" }, body,
    });
    assert.equal(res.status, 200);
    assert.deepEqual(JSON.parse(res.body).heredity, []);
    assert.equal((await snapshotConfigDoc(HeredityDoc))?.entries ?? null, null, `body=${JSON.stringify(body)} 应清空文档`);
    const got = await call(routes()["/api/heredity"], {
      method: "GET", url: "/api/heredity", headers: { host: "x" },
    });
    assert.deepEqual(JSON.parse(got.body).heredity, []);
  }
});

test("AC-5 POST /api/heredity 非法输入 400 + 与 Agent 定义同口径的错误消息", async () => {
  const cases = [
    [{ heredity: "不是数组" }, "heredity must be an array of short strings"],
    [{ heredity: [""] }, "heredity entry must not be empty"],
  ];
  for (const [body, expected] of cases) {
    const res = await call(routes()["/api/heredity"], {
      method: "POST", headers: { host: "x" }, body,
    });
    assert.equal(res.status, 400);
    assert.match(JSON.parse(res.body).error, new RegExp(expected));
  }
  assert.equal((await snapshotConfigDoc(HeredityDoc))?.entries ?? null, null, "校验失败不应写库");
});