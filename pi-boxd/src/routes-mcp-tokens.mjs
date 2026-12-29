// /api/mcp-tokens CRUD（票 #505）：MCP Token 管理端点，与 #504 的 /mcp 共用存储层。
//
// 位置：经 routes.mjs 装配后位于 installSessionAuth 内侧 —— 已登录才能管理（AC-7）；
// 写请求的 CSRF 同源校验由认证层统一做（AC-8）。
// 口径（spec #503 / ADR 0031）：落盘只有 sha256；token 明文只在创建（POST）那一次
// 响应里出现，此后任何响应都不带明文、也不带 hash。
//
// 路径固定 + query/body 传参（extraRoutes 是精确匹配，同 reports 路由的纪律）：
// GET    → 列表（无明文无 hash）
// POST   → 创建 { name } → { token（明文仅此一次）, record }
// PATCH  → 重命名 { id, name }（只改 name，不动 hash）
//          启停 { id, enabled }（立即生效：/mcp 校验每次读盘，停用后 401）
// DELETE → 删除 ?id=<id>（立即生效：删除后 401）
import { readBody } from "./io.mjs";
import { sendJson } from "./routes-shared.mjs";
import {
  createMcpToken,
  deleteMcpToken,
  loadMcpTokens,
  renameMcpToken,
  setMcpTokenEnabled,
} from "./mcp-tokens.mjs";

// 创建/重命名的名字上限：管理凭据的显示名，超过 100 字符的按非法输入拒绝。
const NAME_MAX_LENGTH = 100;
// 请求体上限：只收 id/name/enabled 短字段，16KB 足够，防止无界读体。
const MAX_BODY_BYTES = 16 * 1024;

/** 下发给前端的记录形状：显式剔除 hash —— 存储字段一个都不外传（AC-7）。 */
function publicRecord(record) {
  return {
    id: record.id,
    name: record.name,
    createdAt: record.createdAt,
    lastUsedAt: record.lastUsedAt,
    enabled: record.enabled,
  };
}

/** 创建/重命名的名字：必须是非空、不超长的字符串；非法返回 null（入口层严格校验）。 */
function validName(value) {
  if (typeof value !== "string") return null;
  const name = value.trim();
  if (name === "" || name.length > NAME_MAX_LENGTH) return null;
  return name;
}

export function mcpTokensRoutes() {
  return {
    "/api/mcp-tokens": {
      methods: ["GET", "POST", "PATCH", "DELETE"],
      async handler(req, res) {
        if (req.method === "GET") {
          const tokens = await loadMcpTokens();
          return sendJson(res, 200, { tokens: tokens.map(publicRecord) });
        }

        if (req.method === "POST") {
          const body = await readBody(req, MAX_BODY_BYTES);
          const name = validName(body.name);
          if (name === null) {
            return sendJson(res, 400, { error: `name is required and must not exceed ${NAME_MAX_LENGTH} characters` });
          }
          const { token, record } = await createMcpToken({ name });
          // token 明文的唯一出口（AC-3）：只在这个响应里出现，落盘只有 hash。
          return sendJson(res, 200, { token, record: publicRecord(record) });
        }

        // DELETE：id 走 query（同 /api/reports/group 的 DELETE 口径）。
        if (req.method === "DELETE") {
          const queryId = new URL(req.url, "http://local").searchParams.get("id");
          if (!queryId) return sendJson(res, 400, { error: "Missing id" });
          const deleted = await deleteMcpToken(queryId);
          if (!deleted) return sendJson(res, 404, { error: `Token not found: ${queryId}` });
          return sendJson(res, 200, { ok: true, deleted: queryId });
        }

        // PATCH：重命名 / 启停，id 走 body。
        const body = await readBody(req, MAX_BODY_BYTES);
        const id = typeof body.id === "string" && body.id !== "" ? body.id : null;
        if (id === null) return sendJson(res, 400, { error: "Missing id" });

        // 重命名与启停按携带字段分流，二者都缺按 400 —— 不做「部分生效」的模糊语义。
        if (body.name !== undefined) {
          const name = validName(body.name);
          if (name === null) {
            return sendJson(res, 400, { error: `name must be a non-empty string of at most ${NAME_MAX_LENGTH} characters` });
          }
          const updated = await renameMcpToken(id, name);
          if (!updated) return sendJson(res, 404, { error: `Token not found: ${id}` });
          return sendJson(res, 200, { token: publicRecord(updated) });
        }
        if (typeof body.enabled === "boolean") {
          const updated = await setMcpTokenEnabled(id, body.enabled);
          if (!updated) return sendJson(res, 404, { error: `Token not found: ${id}` });
          return sendJson(res, 200, { token: publicRecord(updated) });
        }
        return sendJson(res, 400, { error: "The name or enabled field is required" });
      },
    },
  };
}