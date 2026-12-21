// 会话详情的分页读取层（票 #322，从 routes.mjs 搬入）：尾部窗口、向更早翻页、向更新增量。
//
// 与 conversation-detail.mjs（纯函数层：选窗、游标、编码）在文件上分离：
// 本模块的函数需要会话对象（harness.conversation(id, context)）才能读取条目，
// 纯函数层只接收已读出的条目数组。行为与搬家前完全一致（ADR 0006）。
import {
  DETAIL_MAX_BYTES,
  DETAIL_MAX_ENTRIES,
  detailPage,
  entryBytes,
  isTurnStart,
  selectNewer,
  selectOlder,
  selectTail,
} from "./conversation-detail.mjs";

// pi-durable 1.10 移除了 Conversation.viewState()，历史改由 Conversation.entries() 分页读取。
const CONVERSATION_SCAN_PAGE = 500;

/** 读一页 durable 原始条目，映射成只含窗口定位需要的字段（id 为数字，供游标/字节比较）。 */
function rawEntry(entry) {
  return { id: Number(entry.id), kind: entry.kind, data: entry.data, model: entry.model };
}

/**
 * 会话详情的一页（ADR 0006）：
 * - 默认：从最新往回读，按尾部闸门（条数 ≤200 且体量 ≤512KB，必含最后一个完整对话轮次）切一批；
 * - before=<游标>：读游标之前的一批，时间正序；
 * - after=<游标>：读游标之后的新增，时间正序。
 *
 * 只读「一次请求」所需的那一段：尾部用 descending 读，够闸门就停，不把整段历史拉出来。
 */
export async function loadConversationDetail(harness, id, context, query = {}) {
  const conversation = await harness.conversation(id, context);
  if (!conversation) return undefined;
  const { before = null, after = null } = query;
  if (after !== null) {
    // 向更新增量：锚点之后（minEntryId 含），时间正序。只读到「锚点 + 条数闸门
    // 再多一条」为止（+2：锚点条目本身占一条；多读的一条用来判定 hasMore 是否
    // 准确 —— 读到的新增多于闸门容量时 selectNewer 才能报「还有新增没取完」），
    // 不把锚点之后的历史全拉出来。
    const items = await readAscending(conversation, { minEntryId: after }, context, DETAIL_MAX_ENTRIES + 2);
    return pageOfEntries(id, items.filter((entry) => entry.id > after), { after });
  }
  if (before !== null) {
    // 向更早翻页：从锚点往回倒序读「一页」的有界窗口（票 #68 F-2：不再从会话
    // 最早一条扫起），反转成正序后交给 selectOlder 切批；再用一条探针确认窗口之外
    // 还有没有更早的条目（hasOlder 由事实决定，不靠窗口猜）。
    const newestFirst = await readOlderWindow(conversation, context, before);
    const windowOldest = newestFirst.length > 0 ? newestFirst[newestFirst.length - 1].id : null;
    const hasOlderOutside = windowOldest !== null
      ? await hasEntryBefore(conversation, windowOldest, context)
      : false;
    return pageOfEntries(id, newestFirst.reverse(), { before }, { hasOlderOutside });
  }
  // 默认尾部：从最新往回读，直到够闸门（也把最后一个完整轮次的起点纳入）。
  // 窗口按降序读；再确认「窗口之外还有没有更早的条目」——hasOlder 由全量事实决定，不靠窗口猜。
  const newestFirst = await readTailWindow(conversation, context, id);
  const windowOldest = newestFirst.length > 0 ? newestFirst[newestFirst.length - 1].id : null;
  const hasOlderOutside = windowOldest !== null
    ? await hasEntryBefore(conversation, windowOldest, context)
    : false;
  return pageOfEntries(id, newestFirst.reverse(), {}, { hasOlderOutside });
}

/**
 * 升序读窗口内的条目（after 方向用）。limit 限制最多读多少条（读够就停，
 * 不把窗口之外的历史拉出来）；不传 limit 则读到尽头。
 */
async function readAscending(conversation, query, context, limit = Infinity) {
  const out = [];
  let cursor;
  do {
    const page = await conversation.entries({ order: "ascending", ...query }, CONVERSATION_SCAN_PAGE, cursor, context);
    for (const entry of page.items) out.push(rawEntry(entry));
    cursor = page.next;
    if (out.length >= limit) break;
  } while (cursor);
  return out.slice(0, limit);
}

/**
 * 向更早翻页的有界窗口（票 #68 F-2）：从锚点（maxEntryId = before - 1，严格更早）
 * 往回倒序读，读到条数够一页（selectOlder 最多用 DETAIL_MAX_ENTRIES 条）就停，
 * 不把锚点之前的整段历史扫一遍。返回按 ID 降序（调用方反转成正序）。
 */
async function readOlderWindow(conversation, context, before) {
  const out = [];
  let cursor;
  do {
    const page = await conversation.entries({ order: "descending", maxEntryId: before - 1 }, CONVERSATION_SCAN_PAGE, cursor, context);
    for (const entry of page.items) out.push(rawEntry(entry));
    cursor = page.next;
  } while (cursor && out.length < DETAIL_MAX_ENTRIES);
  return out.slice(0, DETAIL_MAX_ENTRIES);
}

/**
 * 从最新往回读：读到「条数够了、体量跨过上限、且最后一个完整轮次的起点已纳入」就停。
 * 返回按 ID 降序的一条窗口（调用方再反转成升序），不把整段历史拉出来。
 */
async function readTailWindow(conversation, context, conversationId) {
  const out = [];
  let cursor;
  let total = 0;
  let sawTurnStart = false;
  do {
    const page = await conversation.entries({ order: "descending" }, CONVERSATION_SCAN_PAGE, cursor, context);
    for (const raw of page.items) {
      const entry = rawEntry(raw);
      out.push(entry);
      total += entryBytes(entry, conversationId);
      if (isTurnStart(entry)) sawTurnStart = true;
      // 闸门：条数够了或体量已跨过上限，且轮次起点已在窗口内 —— 再往前的条目由 selectTail 丢弃。
      if ((out.length >= DETAIL_MAX_ENTRIES || total > DETAIL_MAX_BYTES) && sawTurnStart) return out;
    }
    cursor = page.next;
  } while (cursor);
  return out;
}

/** 窗口之外还有没有更早的条目（只读一条探针，不把历史全拉出来）。 */
async function hasEntryBefore(conversation, entryId, context) {
  const page = await conversation.entries({ order: "ascending", maxEntryId: entryId - 1 }, 1, undefined, context);
  return page.items.some((entry) => Number(entry.id) < entryId);
}

/**
 * 纯函数：把条目集合按游标/默认尾部切成响应页。
 * entries 必须按 ID 升序；hasOlderOutside 表示「entries 之外（更早处）还有条目」。
 */
export function pageOfEntries(conversationId, entries, query = {}, { hasOlderOutside = false } = {}) {
  const { before = null, after = null } = query;
  if (after !== null) {
    const { selected, hasMore } = selectNewer(entries, after, { conversationId: String(conversationId) });
    // 向更新增量：「还有新增没取完」用独立字段 hasMore 表达（票 #68 F-4）；
    // hasOlder 严格只表示「还有更早内容」，增量响应里为 false。
    return { id: String(conversationId), ...detailPage(conversationId, selected), hasMore };
  }
  if (before !== null) {
    const { selected, hasOlder, olderBefore } = selectOlder(entries, before, { conversationId });
    // 窗口只读到一页上限：hasOlder 合并窗口内事实与窗口外探针，不靠窗口猜。
    const more = hasOlder || hasOlderOutside;
    return {
      id: String(conversationId),
      ...detailPage(conversationId, selected, {
        hasOlder: more,
        olderBefore: more ? (olderBefore ?? selected[0]?.id ?? null) : null,
      }),
    };
  }
  const { selected, hasOlder, olderBefore } = selectTail(entries, { conversationId });
  const more = hasOlder || hasOlderOutside;
  return {
    id: String(conversationId),
    ...detailPage(conversationId, selected, {
      hasOlder: more,
      olderBefore: more ? (olderBefore ?? selected[0]?.id ?? null) : null,
    }),
  };
}