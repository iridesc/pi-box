// 票 #608 AC-1 / AC-7：代理路由表（纯逻辑、可注入时钟）。
// 隔离纪律：动态 import 前显式设置临时数据目录，并断言不在生产路径下。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pi-boxd-proxy-routes-"));
process.env.PI_BOXD_DATA_DIR = join(root, "data");
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOX_MCP_CONFIG = join(root, "mcp.json");

if (process.env.PI_BOXD_DATA_DIR.includes("/home/agent/.pi-boxd")) {
  console.error("DATA_DIR 未隔离，拒绝执行");
  process.exit(1);
}

const { createProxyRouteTable, isValidProxyPort } = await import("../src/proxy-routes.mjs");

test.after(async () => {
  await rm(root, { recursive: true, force: true });
});

test("AC-1: 创建后可按 token 查到完整记录，字段齐全", () => {
  const table = createProxyRouteTable({ now: () => 1000 });
  const record = table.create({
    token: "tok-1",
    port: 8123,
    ttlMs: 5000,
    user: "pi",
    passwordHash: "abc123",
    conversationId: "conv-9",
    agentName: "analyst",
  });
  assert.deepEqual(record, {
    token: "tok-1",
    port: 8123,
    createdAt: 1000,
    expiresAt: 6000,
    user: "pi",
    passwordHash: "abc123",
    conversationId: "conv-9",
    agentName: "analyst",
    project: null, // 票 #611：未传 project 时记 null（与历史会话同口径）
  });
  assert.equal(table.lookup("tok-1"), record);
  assert.equal(table.lookup("nope"), null);
});

test("AC-1: 路由表不存明文口令——password 字段直接拒绝，快照只含哈希", () => {
  const table = createProxyRouteTable({ now: () => 0 });
  assert.throws(() =>
    table.create({
      token: "t", port: 1, ttlMs: 1,
      user: "u", password: "hunter2", // 明文口令必须在入口炸掉，不是静默丢弃
      conversationId: "c", agentName: "a",
    }),
  );
  const record = table.create({
    token: "t", port: 1, ttlMs: 1,
    user: "u", passwordHash: "deadbeef",
    conversationId: "c", agentName: "a",
  });
  const snapshot = JSON.stringify(table.lookup("t"));
  assert.ok(snapshot.includes("deadbeef"));
  assert.ok(!("password" in record));
});

test("AC-1: 入口严格校验——非法端口 / 空 token / 非正 TTL / 凭据不成对都抛出", () => {
  const table = createProxyRouteTable({ now: () => 0 });
  const base = { token: "t", ttlMs: 1, conversationId: "c", agentName: "a" };
  assert.throws(() => table.create({ ...base, port: 0 }));
  assert.throws(() => table.create({ ...base, port: 65536 }));
  assert.throws(() => table.create({ ...base, port: 1.5 }));
  assert.throws(() => table.create({ ...base, port: "8080" }));
  assert.throws(() => table.create({ ...base, port: 80, token: "" }));
  assert.throws(() => table.create({ ...base, port: 80, ttlMs: 0 }));
  assert.throws(() => table.create({ ...base, port: 80, user: "u" })); // 有 user 无哈希
  assert.throws(() => table.create({ ...base, port: 80, passwordHash: "h" })); // 有哈希无 user
  // 票 #611：project 提供时必须是字符串（非法类型直接拒绝，不静默兑底）。
  assert.throws(() => table.create({ ...base, port: 80, project: 42 }));
  const withProject = table.create({ ...base, port: 80, project: "proj-a" });
  assert.equal(withProject.project, "proj-a");
  assert.equal(table.create({ ...base, port: 80, project: null }).project, null);
  assert.equal(isValidProxyPort(65535), true);
  assert.equal(isValidProxyPort(65536), false);
});

test("AC-7: 可注入时钟——到期后 lookup 返回 null，未到期正常", () => {
  let clock = 0;
  const table = createProxyRouteTable({ now: () => clock });
  table.create({ token: "t", port: 80, ttlMs: 1000, conversationId: "c", agentName: "a" });
  assert.ok(table.lookup("t"));
  clock = 999;
  assert.ok(table.lookup("t"));
  clock = 1000; // 到期判定：now >= expiresAt 即过期
  assert.equal(table.lookup("t"), null);
});