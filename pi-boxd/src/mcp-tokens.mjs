// MCP token 存储与校验层（票 #504）：落盘 <DATA_DIR>/mcp-tokens.json（0600）。
// token 明文只在创建时返回一次，落盘只有 sha256 哈希 —— 拖库拿不到可用 token。
// 记录形状：{ id, name, hash, createdAt, lastUsedAt, enabled }。
// 所有函数显式接收 tokensFile / 时间，不读全局状态，便于测试注入；
// 缺省文件路径由调用方（mcp-server.mjs）用 DATA_DIR 拼好传入。
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DATA_DIR } from "./paths.mjs";

// token 前缀：让持有者一眼识别是 pi-box 的 MCP token，也方便扫描工具排除误报。
export const MCP_TOKEN_PREFIX = "pibx_";

/** sha256(token) 十六进制小写。与 auth-sessions.mjs 的 hashToken 同一算法、独立命名。 */
export function hashMcpToken(token) {
  return createHash("sha256").update(token).digest("hex");
}

function iso(ms) {
  return new Date(ms).toISOString();
}

/** 读 token 文件。文件不存在 = 还没有任何 token，是正常初始态。 */
export async function loadMcpTokens(tokensFile) {
  try {
    return JSON.parse(await readFile(tokensFile, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

/** 原子写（tmp + rename，0600）。临时文件名带 pid + 随机段：
 * 同进程并发落盘时固定名会互相抽掉，rename 直接 ENOENT（同 auth-sessions 的教训）。 */
export async function saveMcpTokens(tokensFile, tokens) {
  await mkdir(dirname(tokensFile), { recursive: true });
  const temporary = `${tokensFile}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  await writeFile(temporary, `${JSON.stringify(tokens, null, 2)}\n`, { encoding: "utf-8", mode: 0o600 });
  await rename(temporary, tokensFile);
}

/** 新建 token：返回 { token（明文，只在此处出现一次）, record（落盘记录） }。 */
export async function createMcpToken(tokensFile, { name, now = Date.now() } = {}) {
  const token = `${MCP_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
  const record = {
    id: randomUUID(),
    name: String(name ?? ""),
    hash: hashMcpToken(token),
    createdAt: iso(now),
    lastUsedAt: null,
    enabled: true,
  };
  const tokens = await loadMcpTokens(tokensFile);
  tokens.push(record);
  await saveMcpTokens(tokensFile, tokens);
  return { token, record };
}

/** 删除 token（物理删记录）；返回是否真的删掉了。 */
export async function deleteMcpToken(tokensFile, id) {
  const tokens = await loadMcpTokens(tokensFile);
  const next = tokens.filter((record) => record.id !== id);
  if (next.length === tokens.length) return false;
  await saveMcpTokens(tokensFile, next);
  return true;
}

/** 重命名 token（票 #505 AC-4）：只改 name，不动 hash/lastUsedAt/enabled。
 *  返回更新后的记录，找不到返回 null。 */
export async function renameMcpToken(tokensFile, id, name) {
  const tokens = await loadMcpTokens(tokensFile);
  const record = tokens.find((item) => item.id === id);
  if (!record) return null;
  record.name = String(name ?? "");
  await saveMcpTokens(tokensFile, tokens);
  return record;
}

/** 启用/停用 token；返回更新后的记录，找不到返回 null。
 * 不动 lastUsedAt —— 它是「最后使用时间」，不是管理操作痕迹。 */
export async function setMcpTokenEnabled(tokensFile, id, enabled) {
  const tokens = await loadMcpTokens(tokensFile);
  const record = tokens.find((item) => item.id === id);
  if (!record) return null;
  record.enabled = Boolean(enabled);
  await saveMcpTokens(tokensFile, tokens);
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
export async function authenticateMcpToken(header, tokensFile, { now = Date.now() } = {}) {
  const token = bearerTokenOf(header);
  if (!token) return null;
  const candidate = hashMcpToken(token);
  const tokens = await loadMcpTokens(tokensFile);
  // 逐条恒时比较（token 数量是个位数的管理凭据，O(n) 无碍）；
  // 停用的条目不参与匹配 —— 与「不存在」走同一个 401 出口。
  const match = tokens.find(
    (record) => record.enabled !== false && timingSafeEqual(Buffer.from(record.hash), Buffer.from(candidate)),
  );
  if (!match) return null;
  match.lastUsedAt = iso(now);
  await saveMcpTokens(tokensFile, tokens);
  return match;
}

/** token 文件名与存储位置的唯一落点（同 paths.mjs 的「固定路径只定义一处」纪律）。 */
export function mcpTokensFile(dataDir = DATA_DIR) {
  return join(dataDir, "mcp-tokens.json");
}