// MCP 配置读缓存（票 #129）：GET /api/mcp 走 TTL 缓存 + 变更失效。
//
// 沿用 snapshot-cache.mjs 的 TTL + 主动失效模式（同一套语义，不另起一套）：
//   - TTL 内命中缓存（默认 2s，PI_BOX_MCP_CACHE_TTL_MS 可覆盖），最多每 TTL 读一次盘；
//   - 写入路径（POST /api/mcp 保存 / 删除 / 启停）成功后立即 invalidateMcpConfigCache()；
//   - 命中 / 未命中 / 主动失效 / 读盘次数经 mcpConfigCacheStats() 暴露（可观测性，AC-1）。
//
// 只缓存读到的「配置对象」，不缓存运行期连接状态：/api/mcp/status 仍然直接问
// mcpBridge.statusCatalog()（AC-4 语义不变）。
// 注意：本模块只被 io.mjs 的 loadMcpConfigCached 使用，不依赖 mcp-bridge.mjs（避免环）。

const DEFAULT_TTL_MS = 2000;

function ttlMs() {
  // 注意：Number(" ")/Number("") 都是 0 而非 NaN，必须先看原始值是否存在。
  const raw = process.env.PI_BOX_MCP_CACHE_TTL_MS;
  const value = raw === undefined || raw === "" ? Number.NaN : Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : DEFAULT_TTL_MS;
}

/** 命中 / 未命中 / 主动失效 / 实际读盘次数（可观测性，票 #129 AC-1）。 */
const stats = { hits: 0, misses: 0, invalidations: 0, reads: 0 };

/** 缓存：{ config, builtAt }；null 表示未建或已失效。 */
let cache = null;

/** 取 MCP 配置：TTL 内命中缓存（不读盘），过期或失效后调用 loader 重建。 */
export async function getMcpConfigCached(loader, { fresh = false, now = Date.now() } = {}) {
  if (!fresh && cache !== null && now - cache.builtAt < ttlMs()) {
    stats.hits += 1;
    return cache.config;
  }
  const config = await loader();
  stats.reads += 1;
  stats.misses += 1;
  cache = { config, builtAt: now };
  return config;
}

/** 配置写入（保存 / 删除 / 启停）后主动失效，下一次读取重新读盘。 */
export function invalidateMcpConfigCache() {
  cache = null;
  stats.invalidations += 1;
}

/** 缓存观测：命中统计 + 当前 TTL 与构建时间。 */
export function mcpConfigCacheStats() {
  return {
    hits: stats.hits,
    misses: stats.misses,
    invalidations: stats.invalidations,
    reads: stats.reads,
    ttlMs: ttlMs(),
    cached: cache !== null,
    builtAt: cache?.builtAt ?? null,
  };
}
