// 会话树同源数据源（票 #558，spec #555）：三处状态展示（会话列表行状态点 /
// 项目树助理・Agent 行状态点 / 活跃会话弹窗）统一从 /api/conversation-tree
// 返回的森林派生，同一会话在任何入口的 status / statusDetail 一致。
//
// 本模块刻意零 import（纯数据 + fetch），避免与 snapshot.js / tree.js 形成
// 循环依赖；渲染方各自 import 本模块取索引。
// 缓存 TTL 对齐服务端 conversation-tree 模块的 10s 缓存（#556 AC-5）：
// 前端拉得更勤也不会拿到更新的数据。拉取失败保留旧缓存不清屏
// （与 convHistoryCache 同策略，#167 AC-9）。

/** 客户端缓存 TTL（毫秒）：与服务端 CONVERSATION_TREE_CACHE_TTL_MS 同值。 */
export const CONVERSATION_TREE_TTL_MS = 10_000;

/** actor 状态活跃度排序（与后端 box-snapshot aggregateActorStatus 的
 *  ACTOR_STATUS_RANK 同一张表；#558 只把数据源从 agentsStatus/assistantStatus
 *  换成会话树，聚合口径不变——票面 out of scope：不改 deriveAgentStatus 口径）。
 *  票 #741 AC-4：删 pending（会话状态已无该档；槽状态的 pending 不在本表）；
 *  queued 不再压过 running/waiting-tool，error 只在无活跃会话时才露红。
 *  票 #742：左栏 actor 行改多点并列（收集状态集合）后前端不再消费本表；
 *  表保留作与后端聚合口径的同表参照（表值归 #741 管，本票不动）。 */
const ACTOR_STATUS_RANK = { stuck: 6, running: 5, "waiting-tool": 4, queued: 3, error: 2, idle: 1 };

/** 把森林摊平成 id → { node, ancestors, depth } 索引（纯函数）。
 *  ancestors 为根→直接父的平铺数组，depth 从 1 起。
 *  森林由服务端装配保证无环（成环折成根，#556），这里直接下行不防环。 */
export function flattenConversationTrees(trees) {
  const index = new Map();
  const walk = (node, ancestors, depth) => {
    index.set(node.id, { node, ancestors, depth });
    // children 恒为数组（服务端 nodeOf 契约，JSON 往返保形），不做 ?? 兑底。
    for (const child of node.children) walk(child, [...ancestors, node], depth + 1);
  };
  for (const root of trees ?? []) walk(root, [], 1);
  return index;
}

/** 从树索引聚合 actor（助理 / Agent）行的状态集合（纯函数；票 #742 集合版）。
 *  匹配口径与后端 aggregateActorStatus 一致：agent 按 (agentPath ?? actorName)
 *  对 actor 路径，助理按 actorType==="assistant"；多会话收集全部状态成集合
 *  （去重），不再「取最活跃」——左栏由消费方按红→绿→黄→蓝多点并列渲染；
 *  降级节点（status=null 未知）不参与状态收集、但保留 id 供未读判定。
 *  无任何匹配节点（或全部降级）→ null（不渲染状态点，与旧 agentsStatus
 *  缺条目同形态）。 */
export function actorStatusFromTree(index, project, actorType, agentPath = null) {
  if (!index) return null;
  const statuses = new Set();
  const conversationIds = [];
  for (const { node } of index.values()) {
    if (node.project !== project) continue;
    if (actorType === "assistant") {
      if (node.actorType !== "assistant") continue;
    } else {
      if (node.actorType !== "agent") continue;
      if ((node.agentPath ?? node.actorName) !== agentPath) continue;
    }
    conversationIds.push(node.id);
    if (node.status == null) continue; // 降级 / 未知：不参与状态集合。
    statuses.add(node.status);
  }
  if (statuses.size === 0) return null;
  return { statuses: [...statuses], conversationIds };
}

/** 单个会话的状态（会话列表行状态点用，纯函数）：
 *  树上有节点 → 用节点的 status / statusDetail（与树上任何入口同源）；
 *  树上没有 = 非种子——种子判据是「非 idle ∪ 窗口内有更新」（#556 AC-2），
 *  非种子蕴含 status === idle 且近窗口无更新，所以按 idle 读是确定性推导，
 *  不是猜的兜底。 */
export function treeConversationStatus(index, conversationId) {
  const entry = index?.get(String(conversationId));
  if (!entry) return { status: "idle", statusDetail: null };
  return { status: entry.node.status ?? "idle", statusDetail: entry.node.statusDetail ?? null };
}

// ─── 客户端缓存（模块级单例：三处展示共享同一份索引） ─────────────────

let treeForest = []; // 上一次成功拉取的森林（数组本体，弹窗直接消费）
let treeIndex = null; // flattenConversationTrees(treeForest) 的结果
let treeSignature = null; // 上一次森林的 JSON 签名（判「数据是否真的变了」）
let treeLastAttemptAt = 0; // 上一次发起拉取的时刻（失败也记，用于节流重试）
let treeInflight = null; // 在途请求（并发调用共享同一个 Promise）

/** 同步读取当前树森林（首次成功拉取前为空数组；失败保留旧值）。 */
export function conversationTreeForest() {
  return treeForest;
}

/** 同步读取当前树索引（首次成功拉取前为 null；失败保留旧值）。 */
export function conversationTreeIndex() {
  return treeIndex;
}

/** 拉取 / 刷新会话树（TTL 门 + 在途去重）。
 *  返回 true 仅当本次拉到了与本地签名不同的新数据（调用方据此重绘）；
 *  TTL 内、数据未变、拉取失败均为 false。
 *  fresh=true 跳过 TTL 门并让服务端强制重建（窗口偏好保存后调用）。 */
export function ensureConversationTree({ fresh = false } = {}) {
  if (treeInflight) return treeInflight;
  if (!fresh && treeIndex !== null && Date.now() - treeLastAttemptAt < CONVERSATION_TREE_TTL_MS) {
    return Promise.resolve(false);
  }
  treeInflight = (async () => {
    try {
      const res = await fetch(`/api/conversation-tree${fresh ? "?fresh=1" : ""}`);
      if (!res.ok) return false;
      const data = await res.json();
      if (!Array.isArray(data?.trees)) return false; // 响应形状不符：当失败，保留旧缓存
      const signature = JSON.stringify(data.trees);
      if (signature === treeSignature) return false;
      treeSignature = signature;
      treeForest = data.trees;
      treeIndex = flattenConversationTrees(data.trees);
      return true;
    } catch {
      return false; // 网络 / 解析失败：保留旧缓存，等下次触发重拉
    } finally {
      treeLastAttemptAt = Date.now();
      treeInflight = null;
    }
  })();
  return treeInflight;
}