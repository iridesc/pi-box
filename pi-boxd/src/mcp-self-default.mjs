// 票 #703：pi-box 自身 MCP 的默认集成（spec #503 / #506 / #588 的收尾）。
//
// 背景：内部直连（#506）早就支持 `url: "internal://pi-box"` 的保留标记，但没人
// 默认写这条记录——用户按 UI 找不到「pi-box 自己」。本模块把默认集成做成
// 启动时的确定性补齐：
//   1. mcp.json 里没有 pi-box 自身的同义记录时补上（默认启用）；
//   2. 元项目助理定义从未配过 mcps 时默认勾上它。
// 「尊重人的决定」是硬约束：用户显式停用（enabled:false）或删除过这条记录，
// 启动补齐不得强行加回——删除动作由 POST /api/mcp 的删除路径落一个显式
// 移除标记（mcp.json 顶层 piBoxSelfMcp.removed），停用则天然留痕（记录还在，
// 只是 enabled:false），补齐路径看到记录存在就不动。
import { loadMcpConfig, saveMcpConfig } from "./io.mjs";
import { INTERNAL_PI_BOX_URL, isInternalPiBoxServer } from "./mcp-bridge.mjs";
import { META_PROJECT } from "./paths.mjs";
import { isAgentDefStoreBound, getAgentDef, updateAgentDef } from "./agent-def-store.mjs";

/** pi-box 自身 MCP server 的默认名（票 #760：从 `pi-box` 改名为 `pibox-manage`，
 *  NAME_RE 合法；前端「整组」分组即以此命名）。工具名前缀经 normalizePart
 *  归一后为 `mcp__pibox_manage__<tool>`（连字符→下划线）。 */
export const PI_BOX_SELF_MCP_NAME = "pibox-manage";

/** 旧默认名（票 #703 时代的 `pi-box`）：同义判定仍认它（AC-2），
 *  已有实例配过旧名记录时不重复添加，也不做自动迁移。 */
const LEGACY_PI_BOX_SELF_MCP_NAME = "pi-box";

/** mcp.json 顶层的显式移除标记 key：删除 pi-box 自身的同义记录时落
 *  `{ removed: true }`，启动补齐看到它就不再添加。只放顶层，不碰 mcpServers
 *  里的任何条目（GET /api/mcp 的前端只消费 mcpServers，顶层多余 key 原样保留）。 */
const SELF_REMOVED_KEY = "piBoxSelfMcp";

/** 同义记录判定（AC-2，票 #760）：名字是新默认名 `pibox-manage` 或旧默认名
 *  `pi-box`，或 url 是内部保留标记——用户手工配过任一种，都视为
 *  「已经配过 pi-box 自己」，不重复添加（url 判定为准，名字不单独作唯一判据）。 */
export function isPiBoxSelfRecord(name, record) {
  return name === PI_BOX_SELF_MCP_NAME || name === LEGACY_PI_BOX_SELF_MCP_NAME
    || isInternalPiBoxServer(record);
}

/** 默认记录：内部直连 + 显式启用（不写 enabled:false）。不带 token、不走 HTTP
 *  （内部直连语义见 #506，本模块不创建任何授权面）。 */
export function piBoxSelfDefaultRecord() {
  return { url: INTERNAL_PI_BOX_URL, enabled: true };
}

/**
 * 启动补齐（AC-1 / AC-2）：mcp.json 缺 pi-box 自身的同义记录时补上，
 *  其它条目一个不动。返回 true = 本次真的补了。
 *  跳过条件（任一即跳过）：
 *   - 顶层有显式移除标记（用户删除过，尊重决定）；
 *   - 已有同义记录（含 enabled:false 的停用记录——停用也是「配过」）。
 */
export async function ensurePiBoxSelfMcpRecord() {
  const cfg = await loadMcpConfig();
  if (cfg[SELF_REMOVED_KEY]?.removed === true) return false;
  const servers = cfg.mcpServers ?? {};
  const hasSelf = Object.entries(servers).some(([name, record]) => isPiBoxSelfRecord(name, record));
  if (hasSelf) return false;
  await saveMcpConfig({ ...cfg, mcpServers: { ...servers, [PI_BOX_SELF_MCP_NAME]: piBoxSelfDefaultRecord() } });
  return true;
}

/**
 * 删除路径的移除标记（AC-2）：被删除的记录若是 pi-box 自身的同义记录
 *  （同名或同 url，可能用了别的名字），返回带显式移除标记的新配置；
 *  否则原样返回（删普通 server 不落标记）。调用方在 saveMcpConfig 前套一层。
 */
export function withSelfRemovalMark(cfg, deletedName, deletedRecord) {
  if (!isPiBoxSelfRecord(deletedName, deletedRecord)) return cfg;
  return { ...cfg, [SELF_REMOVED_KEY]: { removed: true } };
}

/**
 * 元项目助理默认接线（AC-3）：助理定义存在且 mcps 从未配置过（null）时，
 *  默认勾上 pi-box 自身 MCP。跳过条件：
 *   - 定义不存在（从未配置过助理——不凭空创建定义，loadAssistant 的默认路径兜着）；
 *   - mcps 已是数组（用户在 UI 上配过——含取消勾选后的空数组，尊重不再改回）。
 *  返回 true = 本次真的补了。
 */
export async function ensureMetaAssistantSelfMcp() {
  if (!isAgentDefStoreBound()) return false;
  const def = await getAgentDef(META_PROJECT, null);
  if (def === null) return false;
  if (Array.isArray(def.mcps)) return false;
  await updateAgentDef(META_PROJECT, null, { mcps: [PI_BOX_SELF_MCP_NAME] });
  return true;
}