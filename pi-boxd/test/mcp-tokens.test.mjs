// 票 #504 AC-5：MCP token 存储与校验层（<DATA_DIR>/mcp-tokens.json）。
// 隔离纪律：helpers/isolated-env.mjs 在任何动态 import ../src/* 之前隔离 env。
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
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
  mcpTokensFile,
} = await import("../src/mcp-tokens.mjs");

test.after(async () => {
  await rm(root, { recursive: true, force: true });
});

const file = () => mcpTokensFile(join(root, "data"));

test("AC-5: createMcpToken 落盘 0600，只存哈希不存 token 明文", async () => {
  const tokensFile = file();
  const { token, record } = await createMcpToken(tokensFile, { name: "cli", now: 1000 });
  assert.ok(token.startsWith(MCP_TOKEN_PREFIX), "token 应带统一前缀");

  const mode = (await stat(tokensFile)).mode & 0o777;
  assert.equal(mode, 0o600, "token 文件权限应为 0600");

  const raw = await readFile(tokensFile, "utf8");
  assert.ok(!raw.includes(token), "token 明文不得落盘");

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
  const tokensFile = file();
  const { token } = await createMcpToken(tokensFile, { name: "a" });
  const record = await authenticateMcpToken(`Bearer ${token}`, tokensFile, { now: 5000 });
  assert.ok(record, "有效 token 应通过校验");
  assert.equal(record.lastUsedAt, new Date(5000).toISOString());
});

test("AC-3 前置：缺失/无效/已停用/已删除的 token 一律校验失败", async () => {
  const tokensFile = file();
  const { token, record } = await createMcpToken(tokensFile, { name: "b" });

  assert.equal(await authenticateMcpToken(undefined, tokensFile), null, "缺失 Authorization → null");
  assert.equal(await authenticateMcpToken("Bearer ", tokensFile), null, "空 Bearer → null");
  assert.equal(await authenticateMcpToken("Basic abc", tokensFile), null, "非 Bearer 形态 → null");
  assert.equal(await authenticateMcpToken(`Bearer ${MCP_TOKEN_PREFIX}nope`, tokensFile), null, "无效 token → null");

  await setMcpTokenEnabled(tokensFile, record.id, false);
  assert.equal(await authenticateMcpToken(`Bearer ${token}`, tokensFile), null, "已停用 → null");

  await setMcpTokenEnabled(tokensFile, record.id, true);
  assert.equal(await deleteMcpToken(tokensFile, record.id), true);
  assert.equal(await authenticateMcpToken(`Bearer ${token}`, tokensFile), null, "已删除 → null");
});