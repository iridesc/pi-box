// MCP 调用审计日志（票 #507）：JSON Lines，一行一次 tools/call，落 <DATA_DIR>/mcp-audit.log。
//
// 口径（spec #503 Implementation Decisions）：
// - 只写日志文件（AC-4）：本模块不依赖 harness / sqlite / SSE，没有任何旁路副作用；
// - 写入失败不打断调用（AC-5）：所有异常就地吞掉记 console.error，调用方拿到的结果不受影响；
// - 不记录 token 明文（AC-6）：外部 caller 只带 tokenId，明文 token 在本模块的输入里就不存在。
import { appendFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DATA_DIR } from "./paths.mjs";

// error 字段截断上限（AC-3）：审计行只需定位失败原因；完整错误由调用方自己的日志/响应承载。
const ERROR_MAX_CHARS = 200;

/** 审计文件路径的唯一落点（同 mcpTokensFile 的「固定路径只定义一处」纪律）。 */
export function mcpAuditFile(dataDir = DATA_DIR) {
  return join(dataDir, "mcp-audit.log");
}

/**
 * 唯一审计埋点函数（AC-1/AC-2/AC-3/AC-5）：追加一行 JSON 到审计文件。
 *
 * @param {object} entry
 * @param {{ kind: "token", tokenId: string } | { kind: "internal", agentPath: string | null }} entry.caller
 * @param {string} entry.tool
 * @param {boolean} entry.ok
 * @param {number} entry.durationMs
 * @param {string} [entry.error] ok=false 时的失败原因（截断到 ERROR_MAX_CHARS）。
 * @param {string} [options.auditFile] 审计文件路径（测试注入用；缺省 DATA_DIR/mcp-audit.log）。
 */
export async function logMcpCall(entry, { auditFile = mcpAuditFile() } = {}) {
  const { caller, tool, ok, durationMs, error } = entry;
  const line = {
    ts: new Date().toISOString(),
    caller,
    tool: String(tool),
    ok: Boolean(ok),
    durationMs,
  };
  if (!line.ok) line.error = String(error ?? "未知错误").slice(0, ERROR_MAX_CHARS);
  try {
    await mkdir(dirname(auditFile), { recursive: true });
    await appendFile(auditFile, `${JSON.stringify(line)}\n`, "utf8");
  } catch (writeError) {
    console.error(`[mcp] 写 MCP 审计日志失败：${writeError?.message ?? writeError}`);
  }
}