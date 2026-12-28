// 票 #481 回归测试：buildExtraRoutes 按职责拆分后，路由键的数量与注册顺序必须与拆分前完全一致，
// 且 guardErrors/guardMaintenance/guardCompression 的包装层保持原位（handler 仍被兜底守卫包住）。
// 期望顺序清单冻结自拆分前（base_sha 0219e78）的 src/routes.mjs。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

// 运行时隔离（pi-box-runtime-guard）：动态 import 之前先把数据目录指到临时目录。
const root = await mkdtemp(join(tmpdir(), "pibox-routes-order-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
process.env.PI_BOX_USER_SKILLS_DIR = join(root, "skills-user");
process.env.PI_BOX_BUILTIN_SKILLS_DIR = join(root, "skills-builtin");
process.env.PI_BOX_MCP_CONFIG = join(root, "mcp.json");
assert.ok(process.env.PI_BOXD_DATA_DIR.startsWith(tmpdir()));
assert.ok(!process.env.PI_BOXD_DATA_DIR.includes("/home/agent/.pi-boxd"));

const { buildExtraRoutes } = await import("../src/routes.mjs");

// 拆分前冻结的 82 个路由键（顺序即注册顺序）+ 票 #504 新增的 /mcp + 票 #505 新增的 /api/mcp-tokens
// + 票 #558 新增的 /api/conversation-tree（紧跟 /api/conversations/query 之后，同属会话查询域）
// + 票 #604 新增的 /api/projects/export（项目导出，紧跟 /api/projects/reports-enabled 之后）
// + 票 #605 新增的 /api/projects/import/preview 与 /api/projects/import
//   （项目导入，紧跟 /api/projects/export 之后，同属项目包域）。
// + 票 #611 新增的 /api/proxy-routes（代理路由只读，/api/system 之后、/mcp 之前）。
// + 票 #650 新增的 /api/awaiting/answer（回答路由，紧跟 /api/send，同属人工动作路径）。
// + 票 #690 新增的 /api/blobs（blob 审计列表，紧跟 /api/files/rename，同属文件域）。
const EXPECTED_ORDER = [
  "/favicon.svg", "/api/conversation", "/api/snapshot-stats", "/api/mcp-stats",
  "/api/context", "/api/prompt", "/api/compact", "/api/send", "/api/awaiting/answer",
  "/api/attachments/upload", "/api/attachments/preview", "/api/attachments/delete",
  "/api/steering-queue", "/api/steering-queue/abort", "/api/abort",
  "/api/conversations/query", "/api/conversation-tree", "/api/conversation/rename", "/api/role-conversations",
  "/api/schedules", "/api/schedules/delete", "/api/schedules/enabled",
  "/api/schedules/logs", "/api/schedules/run",
  "/api/projects", "/api/entities/icon", "/api/projects/icon",
  "/api/projects/reports-enabled", "/api/projects/export",
  "/api/projects/import/preview", "/api/projects/import",
  "/api/projects/rename", "/api/projects/delete",
  "/api/projects/delete-impact",
  "/api/files/list", "/api/files/read", "/api/files/raw", "/api/files/upload",
  "/api/files/delete", "/api/files/mkdir", "/api/files/rename",
  "/api/blobs",
  "/vendor/hljs.js", "/vendor/hljs.css",
  "/api/providers", "/api/models", "/api/settings/test", "/api/settings",
  "/api/settings/default", "/api/settings/delete",
  "/api/agents", "/api/agents/heredity-preview", "/api/agents/catalog",
  "/api/tool-catalog", "/api/agents/delete", "/api/heredity",
  "/api/assistant", "/api/assistant/rename",
  "/api/mcp", "/api/mcp/status", "/api/mcp/retry", "/api/mcp/test",
  "/api/mcp-tokens",
  "/api/skills", "/api/skills/upload", "/api/skills/delete", "/api/skills/toggle",
  "/api/prefs", "/api/branding/icon",
  "/api/reports/groups", "/api/reports/group", "/api/reports/visibility",
  "/api/reports/sensitive", "/api/reports/items", "/api/reports/item",
  "/api/reports/content",
  "/api/degraded", "/api/degraded/isolate", "/api/degraded/recheck",
  "/api/backups", "/api/backups/config", "/api/backups/open",
  "/api/maintenance/status", "/api/maintenance/config", "/api/maintenance/logs",
  "/api/maintenance/database", "/api/maintenance/orphans",
  "/api/conversation/delete", "/api/system", "/api/proxy-routes",
  "/mcp",
];

test("路由键数量与注册顺序与拆分前完全一致（82 个 + #504 的 /mcp + #505 的 /api/mcp-tokens + #558 的 /api/conversation-tree + #604 的 /api/projects/export + #605 的导入两路由 + #611 的 /api/proxy-routes + #650 的 /api/awaiting/answer + #690 的 /api/blobs）", () => {
  const routes = buildExtraRoutes(
    { conversation: async () => undefined, snapshot: async () => undefined },
    {},
    {},
  );
  const keys = Object.keys(routes);
  assert.equal(keys.length, 91);
  assert.deepEqual(keys, EXPECTED_ORDER);
  for (const [path, route] of Object.entries(routes)) {
    assert.equal(typeof route.handler, "function", `${path} 缺少 handler`);
    assert.ok(route.method || route.methods, `${path} 缺少 method/methods`);
  }
});

test("guardErrors 兜底仍在最外层：handler 抛错被兜成 500 JSON", async () => {
  const throwingHarness = {
    async conversation() { throw new Error("boom"); },
  };
  const routes = buildExtraRoutes(throwingHarness, {}, {});
  const res = {
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    statusCode: null,
    body: null,
    writeHead(status) { this.statusCode = status; this.headersSent = true; },
    end(chunk) { this.writableEnded = true; this.body = chunk; },
  };
  // /api/context 带 id 时会调用 harness.conversation → 抛出 → guardErrors 兜住写 500。
  await routes["/api/context"].handler({ url: "/api/context?id=1", headers: { host: "localhost" } }, res);
  assert.equal(res.statusCode, 500);
  assert.equal(res.writableEnded, true);
  assert.deepEqual(JSON.parse(res.body), { error: "boom" });
});

test.after(() => rm(root, { recursive: true, force: true }));