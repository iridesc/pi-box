// 会话树共享模块（票 #556，spec #555）：会话状态数据的正规来源。
//
// 种子 = status != idle（deriveAgentStatus 口径，快照已算好）∪ lastActivityAt 在
// 时间窗口内（窗口走 UI 偏好 conversationWindowMinutes，默认 60 分钟，读取侧归一化）。
// 向上沿 parentConversationId 收父链到根；向下用 box-snapshot 的全量摘要
// fullConversations 做内存反查收子孙（不新建父子索引文档）。
// 构建结果走 10s TTL 缓存；{ fresh: true } 不读也不写缓存（abort 类实时语义，spec #555）。
//
// 依赖单向下行：本模块属领域层（conversation-tree → box-snapshot → resilience/io），
// 不 import harness.mjs / runtime.mjs；harness 由调用方注入。
import { loadPrefs } from "./io.mjs";
import { conversationActivityMs, fullConversationSummaries } from "./box-snapshot.mjs";
import { listDegraded } from "./resilience.mjs";

/** 树缓存 TTL（AC-5）：同参 10s 内复用；fresh 强制重建。 */
export const CONVERSATION_TREE_CACHE_TTL_MS = 10_000;

const MINUTE_MS = 60_000;

/** 10s 缓存：{ at, payload }，payload = { trees, byId, rootOf, activityMs }。 */
let cache = null;

/** 全量摘要 → 树节点（AC-1 字段集；children 在装配时填）。 */
function nodeOf(c) {
  return {
    id: String(c.id),
    title: c.title ?? null,
    actorName: c.actorName ?? null,
    agentPath: c.agentPath ?? null,
    project: c.project ?? null,
    owner: c.owner ?? null,
    parentConversationId: c.parentConversationId != null ? String(c.parentConversationId) : null,
    // 票 #558：前端状态点要按 actor（助理 / Agent 行）从树上聚合状态，
    // 需要节点携带归属类型（摘要里已由快照装配回填，取值原样透传）。
    actorType: c.actorType ?? null,
    status: c.status ?? "idle",
    statusDetail: c.statusDetail ?? null,
    lastActivityAt: c.lastActivityAt ?? null,
    children: [],
  };
}

/** 降级会话节点（AC-4）：保留节点但状态「未知」（status=null）——它的文档读不了，
 *  只有降级登记表里的字段可用；父链不可知，按根处理。 */
function degradedNodeOf(record) {
  return {
    id: String(record.id),
    title: null,
    actorName: null,
    agentPath: null,
    project: record.project ?? null,
    owner: null,
    parentConversationId: null,
    actorType: null, // 降级会话的归属不可知（登记表里没有该字段）。
    status: null,
    statusDetail: null,
    lastActivityAt: null,
    children: [],
  };
}

/** 兄弟/森林排序：最后活跃降序、同刻按 id 降序（与快照「最近 N 条」口径一致）。
 *  activityMs 对每个节点必有项（装配时逐一写入），不做 ?? 兜底。 */
function byActivityDesc(activityMs) {
  return (a, b) => activityMs.get(b.id) - activityMs.get(a.id)
    || String(b.id ?? "").localeCompare(String(a.id ?? ""));
}

/**
 * 单轮装配（纯函数，便于单测）：全量摘要 + 降级登记 → 森林 + 根归属索引。
 *
 * 根归属（rootOf）：沿父链上行；父缺失或成环时当前节点即为根。
 * 成环保护是确定性的必要项：parentConversationId 理论上由系统写入不成环，
 * 但一旦脏数据成环，无保护的逐节点上行会死循环。
 *
 * 返回 { trees, byId, rootOf, activityMs }：trees 是种子驱动的森林（树根集合），
 * byId/rootOf/activityMs 供按根查完整子树（show_conversation_tree 语义，AC-4）。
 */
export function assembleConversationForest(summaries, degradedRecords, { windowMinutes, now }) {
  const byId = new Map();
  const activityMs = new Map();
  for (const c of summaries) {
    const node = nodeOf(c);
    byId.set(node.id, node);
    // 种子窗口与排序共用 #364 口径（lastActivityAt ?? createdAt）；节点不携带
    // createdAt，所以活跃值在摘要还完整时算好、单独存表。
    activityMs.set(node.id, conversationActivityMs(c));
  }
  for (const record of degradedRecords) {
    const id = String(record.id);
    if (byId.has(id)) continue; // 同一会话不会既正常又降级；防御性跳过，保持确定性。
    byId.set(id, degradedNodeOf(record));
    activityMs.set(id, 0);
  }

  // 根归属：每个节点算一次并 memo；成环时环上节点被折成根（链终止处）。
  const rootOf = new Map();
  for (const id of byId.keys()) {
    if (rootOf.has(id)) continue;
    const chain = [];
    const seen = new Set();
    let cursor = id;
    let root = id;
    for (;;) {
      if (rootOf.has(cursor)) { root = rootOf.get(cursor); break; }
      if (seen.has(cursor)) { root = cursor; break; }
      seen.add(cursor);
      chain.push(cursor);
      const parent = byId.get(byId.get(cursor).parentConversationId ?? "") ?? null;
      if (!parent) { root = cursor; break; }
      cursor = parent.id;
    }
    for (const chainId of chain) rootOf.set(chainId, root);
  }

  // 挂树：非根节点挂到直接父节点；直接父被成环折成根时挂到自己的根（森林无环）。
  const trees = [];
  for (const [id, node] of byId) {
    if (rootOf.get(id) === id) { trees.push(node); continue; }
    const parent = byId.get(node.parentConversationId ?? "");
    const anchor = parent && rootOf.get(parent.id) === rootOf.get(id) ? parent : byId.get(rootOf.get(id));
    anchor.children.push(node);
  }
  for (const node of byId.values()) node.children.sort(byActivityDesc(activityMs));
  trees.sort(byActivityDesc(activityMs));

  // 种子（AC-2/AC-3）：非 idle ∪ 窗口内有更新；每棵树只要子树里含种子就整棵进森林。
  const since = now - windowMinutes * MINUTE_MS;
  const hasSeed = new Map();
  const seedIn = (node) => {
    if (hasSeed.has(node.id)) return hasSeed.get(node.id);
    let found = node.status !== "idle" || activityMs.get(node.id) >= since;
    if (!found) for (const child of node.children) found = seedIn(child) || found;
    hasSeed.set(node.id, found);
    return found;
  };
  return { trees: trees.filter(seedIn), byId, rootOf, activityMs };
}

/** 单轮构建（读偏好窗口 + 全量摘要 + 装配）；不进缓存。 */
async function buildPayload(harness, { now }) {
  const prefs = await loadPrefs();
  const summaries = await fullConversationSummaries(harness);
  // loadPrefs 已经 normalizePrefs：窗口字段恒为正整数，不做 ?? 兜底。
  return assembleConversationForest(summaries, [...listDegraded().values()], {
    windowMinutes: prefs.conversationWindowMinutes,
    now,
  });
}

/** 缓存读路径：TTL 内同参复用；fresh 不读不写（spec #555：abort 实时语义）。 */
async function cachedPayload(harness, { fresh, now }) {
  if (!fresh && cache && now - cache.at < CONVERSATION_TREE_CACHE_TTL_MS) return cache.payload;
  const payload = await buildPayload(harness, { now });
  if (!fresh) cache = { at: now, payload };
  return payload;
}

/**
 * 活跃会话树森林（AC-1/AC-5）：种子驱动，含向上父链与向下子孙补全。
 * 返回值是缓存引用，调用方只读；要可变的副本走 buildConversationSubtree。
 */
export async function buildConversationTrees(harness, { fresh = false, now = Date.now() } = {}) {
  const payload = await cachedPayload(harness, { fresh, now });
  return payload.trees;
}

/**
 * 以某会话为根的完整子树（AC-4，show_conversation_tree 的模块能力）：
 * 子树下所有会话「死的活的都列」——idle 子孙照样在，已删/待销毁不在
 * （fullConversations 已按 destroyState 过滤）；降级会话以 status=null 节点保留。
 * 与森林共用同一份 10s 缓存；返回深拷贝（调用方可安全改动）。
 * 树以传入 id 为根（不向上折到森林根）；children 链即完整子孙。
 * 会话不存在（或已删/待销毁）→ null。
 */
export async function buildConversationSubtree(harness, conversationId, { fresh = false, now = Date.now() } = {}) {
  const payload = await cachedPayload(harness, { fresh, now });
  const node = payload.byId.get(String(conversationId));
  if (!node) return null;
  return structuredClone(node);
}