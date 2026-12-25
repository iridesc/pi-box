// 票 #504 AC-5：MCP token 存储与校验层（票 #528 起存 durable 文档 McpTokensDoc，
// 只存 sha256 哈希——原「落盘 0600」断言等义改写为「文档只含哈希、无明文」）。
// 隔离纪律：helpers/isolated-env.mjs 在任何动态 import ../src/* 之前隔离 env。
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { rm } from "node:fs/promises";
import { createIsolatedTestEnv } from "./helpers/isolated-env.mjs";

const root = createIsolatedTestEnv("pibox-mcp-tokens-");
assert.ok(!process.env.PI_BOXD_DATA_DIR.includes("/home/agent/.pi-boxd"));

const {
  MCP_TOKEN_PREFIX,
  hashMcpToken,
  createMcpToken,
  deleteMcpToken,
  setMcpTokenEnabled,
  authenticateMcpToken,
  loadMcpTokens,
} = await import("../src/mcp-tokens.mjs");
const { bindTestConfigDocs } = await import("./helpers/config-store.mjs");
bindTestConfigDocs();

test.after(async () => {
  await rm(root, { recursive: true, force: true });
});

test("AC-5: createMcpToken 入库只存哈希，不存 token 明文", async () => {
  const { token, record } = await createMcpToken({ name: "cli", now: 1000 });
  assert.ok(token.startsWith(MCP_TOKEN_PREFIX), "token 应带统一前缀");

  const raw = JSON.stringify(await loadMcpTokens());
  assert.ok(!raw.includes(token), "token 明文不得入库");

  // hash = sha256(token)，记录字段齐全。
  assert.equal(record.hash, createHash("sha256").update(token).digest("hex"));
  assert.equal(record.hash, hashMcpToken(token));
  assert.deepEqual(Object.keys(record).sort(), ["createdAt", "enabled", "hash", "id", "lastUsedAt", "name"]);
  assert.equal(record.name, "cli");
  assert.equal(record.createdAt, new Date(1000).toISOString());
  assert.equal(record.enabled, true);
  assert.equal(record.lastUsedAt, null);
});

test("AC-5: authenticate 命中时刷新 lastUsedAt", async () => {
  const { token } = await createMcpToken({ name: "a" });
  const record = await authenticateMcpToken(`Bearer ${token}`, { now: 5000 });
  assert.ok(record, "有效 token 应通过校验");
  assert.equal(record.lastUsedAt, new Date(5000).toISOString());
});

test("AC-3 前置：缺失/无效/已停用/已删除的 token 一律校验失败", async () => {
  const { token, record } = await createMcpToken({ name: "b" });

  assert.equal(await authenticateMcpToken(undefined), null, "缺失 Authorization → null");
  assert.equal(await authenticateMcpToken("Bearer "), null, "空 Bearer → null");
  assert.equal(await authenticateMcpToken("Basic abc"), null, "非 Bearer 形态 → null");
  assert.equal(await authenticateMcpToken(`Bearer ${MCP_TOKEN_PREFIX}nope`), null, "无效 token → null");

  await setMcpTokenEnabled(record.id, false);
  assert.equal(await authenticateMcpToken(`Bearer ${token}`), null, "已停用 → null");

  await setMcpTokenEnabled(record.id, true);
  assert.equal(await deleteMcpToken(record.id), true);
  assert.equal(await authenticateMcpToken(`Bearer ${token}`), null, "已删除 → null");
});