// MCP token 存储与校验层（票 #504 / 票 #528）：存 durable 文档 McpTokensDoc
// （原 <DATA_DIR>/mcp-tokens.json）。token 明文只在创建时返回一次，落库只有
// sha256 哈希 —— 拖库拿不到可用 token（安全口径与文件时代一致，AC-6）。
// 记录形状：{ id, name, hash, createdAt, lastUsedAt, enabled }。
// 时间仍显式注入，便于测试。
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { McpTokensDoc, snapshotConfigDoc, writeSingletonDoc } from "./config-docs.mjs";

// token 前缀：让持有者一眼识别是 pi-box 的 MCP token，也方便扫描工具排除误报。
export const MCP_TOKEN_PREFIX = "pibx_";

/** sha256(token) 十六进制小写。与 auth-sessions.mjs 的 hashToken 同一算法、独立命名。 */
export function hashMcpToken(token) {
  return createHash("sha256").update(token).digest("hex");
}

function iso(ms) {
  return new Date(ms).toISOString();
}

/** 读 token 记录。文档无值 = 还没有任何 token，是正常初始态。 */
export async function loadMcpTokens() {
  const tokens = (await snapshotConfigDoc(McpTokensDoc))?.tokens;
  return Array.isArray(tokens) ? tokens : [];
}

async function saveMcpTokens(tokens) {
  await writeSingletonDoc(McpTokensDoc, { tokens });
}

/** 新建 token：返回 { token（明文，只在此处出现一次）, record（落库记录） }。 */
export async function createMcpToken({ name, now = Date.now() } = {}) {
  const token = `${MCP_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
  const record = {
    id: randomUUID(),
    name: String(name ?? ""),
    hash: hashMcpToken(token),
    createdAt: iso(now),
    lastUsedAt: null,
    enabled: true,
  };
  const tokens = await loadMcpTokens();
  tokens.push(record);
  await saveMcpTokens(tokens);
  return { token, record };
}

/** 删除 token（物理删记录）；返回是否真的删掉了。 */
export async function deleteMcpToken(id) {
  const tokens = await loadMcpTokens();
  const next = tokens.filter((record) => record.id !== id);
  if (next.length === tokens.length) return false;
  await saveMcpTokens(next);
  return true;
}

/** 重命名 token（票 #505 AC-4）：只改 name，不动 hash/lastUsedAt/enabled。
 *  返回更新后的记录，找不到返回 null。 */
export async function renameMcpToken(id, name) {
  const tokens = await loadMcpTokens();
  const record = tokens.find((item) => item.id === id);
  if (!record) return null;
  record.name = String(name ?? "");
  await saveMcpTokens(tokens);
  return record;
}

/** 启用/停用 token；返回更新后的记录，找不到返回 null。
 * 不动 lastUsedAt —— 它是「最后使用时间」，不是管理操作痕迹。 */
export async function setMcpTokenEnabled(id, enabled) {
  const tokens = await loadMcpTokens();
  const record = tokens.find((item) => item.id === id);
  if (!record) return null;
  record.enabled = Boolean(enabled);
  await saveMcpTokens(tokens);
  return record;
}

/** 从 Authorization 头解析 Bearer token；不是 Bearer 形态返回 null。 */
function bearerTokenOf(header) {
  if (typeof header !== "string" || !header.startsWith("Bearer ")) return null;
  const token = header.slice(7).trim();
  return token === "" ? null : token;
}

/** 校验 Authorization 头：哈希查表 + 恒时比较，命中且 enabled 时刷新 lastUsedAt。
 * 成功返回记录；缺失/无效/已停用/已删除返回 null（调用方统一 401，不区分原因）。 */
export async function authenticateMcpToken(header, { now = Date.now() } = {}) {
  const token = bearerTokenOf(header);
  if (!token) return null;
  const candidate = hashMcpToken(token);
  const tokens = await loadMcpTokens();
  // 逐条恒时比较（token 数量是个位数的管理凭据，O(n) 无碍）；
  // 停用的条目不参与匹配 —— 与「不存在」走同一个 401 出口。
  const match = tokens.find(
    (record) => record.enabled !== false && timingSafeEqual(Buffer.from(record.hash), Buffer.from(candidate)),
  );
  if (!match) return null;
  match.lastUsedAt = iso(now);
  await saveMcpTokens(tokens);
  return match;
}