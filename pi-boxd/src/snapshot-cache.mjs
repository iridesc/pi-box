// 快照静态块缓存（票 #57）：Agent 定义树 / 助理提示词 / 项目图标 / 定时任务配置 / 工具目录
// 在快照节奏（默认 1s，票 #132；旧值 300ms）里几乎不变，但旧 boxSnapshot 每个 tick 都全量重读目录与文件。
// 这里把静态块缓存起来：
//   - TTL 内命中缓存（默认 2s，PI_BOX_STATIC_CACHE_TTL_MS 可覆盖），最多每 TTL 重建一次；
//   - 配置变更路径（config 同步、图标 / 定时任务 / 项目保存）主动调 invalidateStaticCache()；
//   - 每块带内容哈希版本号（versions），SSE 只推送发生变化的块（见 sse.mjs）；
//   - 命中 / 未命中 / 失效次数经 staticCacheStats() 暴露（GET /api/snapshot-stats 可见）。
// 本模块只依赖 agents.mjs / schedules.mjs / paths.mjs，不依赖 harness.mjs（避免环）。

import { createHash } from "node:crypto";
import {
  listProjects,
  listAgentTree,
  loadProjectIcon,
  loadProjectReportsEnabled,
  loadAssistant,
  availableToolNames,
  toolCatalog,
  mcpCatalog,
} from "./agents.mjs";
import { listSchedules } from "./schedules.mjs";
import { META_PROJECT } from "./paths.mjs";

const DEFAULT_TTL_MS = 2000;

function ttlMs() {
  // 注意：Number(" ")/Number("") 都是 0 而非 NaN，必须先看原始值是否存在。
  const raw = process.env.PI_BOX_STATIC_CACHE_TTL_MS;
  const value = raw === undefined || raw === "" ? Number.NaN : Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : DEFAULT_TTL_MS;
}

/** 命中 / 未命中 / 主动失效 / 重建次数（可观测性，票 #57 AC-1）。 */
const stats = { hits: 0, misses: 0, invalidations: 0, builds: 0 };

/** 缓存：{ blocks, versions, runsByProject, builtAt }；null 表示未建或已失效。 */
let cache = null;

export function versionOf(data) {
  return createHash("sha256").update(JSON.stringify(data)).digest("hex").slice(0, 16);
}

/**
 * 全量构建静态块（旧 boxSnapshot 每 tick 做的同一批读取）。
 * blocks 按块名划分（客户端按名保留本地副本）；runsByProject 是内部数据
 * （定时任务运行记录，用于给会话补归属标注），不随快照下发。
 */
export async function buildStaticBlocks() {
  const projects = await listProjects();
  const agentsByProject = {};
  const assistantByProject = {};
  const projectIcons = {};
  // 票 #452：报告开关随静态块下发（只下发 true，缺省即关）。
  const projectReportsEnabled = {};
  const schedulesByProject = {};
  const runsByProject = {};
  for (const p of projects) {
    // 左侧树按层级展示 → 用整棵树（含嵌套）；每个条目带 path / parentPath / depth。
    agentsByProject[p] = await listAgentTree(p);
    const icon = await loadProjectIcon(p);
    if (icon) projectIcons[p] = icon;
    if (await loadProjectReportsEnabled(p)) projectReportsEnabled[p] = true;
    assistantByProject[p] = await loadAssistant(p);
    const scheduleState = await listSchedules(p);
    schedulesByProject[p] = scheduleState.schedules;
    runsByProject[p] = scheduleState.runs;
  }
  // 每块的 data 字段名与快照字段名一致（客户端 Object.assign 直接合并）。
  const blocks = {
    agents: {
      agentsByProject,
      metaAgents: await listAgentTree(META_PROJECT),
    },
    assistants: { assistantByProject },
    icons: { projectIcons, projectReportsEnabled },
    schedules: { schedulesByProject },
    tools: {
      availableTools: availableToolNames(),
      toolCatalog: toolCatalog(),
      mcpCatalog: mcpCatalog(),
    },
  };
  const versions = {};
  for (const [name, data] of Object.entries(blocks)) versions[name] = versionOf(data);
  return { blocks, versions, runsByProject };
}

/** 取静态块：TTL 内命中缓存；fresh=true 强制重建（/api/state 这类用户触发的读取用）。 */
export async function getStaticBlocks({ fresh = false, now = Date.now() } = {}) {
  if (!fresh && cache !== null && now - cache.builtAt < ttlMs()) {
    stats.hits += 1;
    return cache;
  }
  const built = await buildStaticBlocks();
  cache = { ...built, builtAt: now };
  stats.builds += 1;
  stats.misses += 1;
  return cache;
}

/** 配置 / 图标 / 定时任务等变更后主动失效（下一次读取重建）。 */
export function invalidateStaticCache() {
  cache = null;
  stats.invalidations += 1;
}

/** 缓存观测：命中统计 + 当前 TTL 与构建时间。 */
export function staticCacheStats() {
  return {
    hits: stats.hits,
    misses: stats.misses,
    invalidations: stats.invalidations,
    builds: stats.builds,
    ttlMs: ttlMs(),
    cached: cache !== null,
    builtAt: cache?.builtAt ?? null,
  };
}