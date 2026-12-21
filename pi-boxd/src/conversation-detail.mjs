// 会话详情（打开会话时前端向服务端请求的消息序列）：尾部优先分页 + 向更早翻页 + 向更新增量。
//
// ADR 0006「会话详情改为尾部优先分页加增量拉取，旧全量语义直接下线」：
// - 尾部默认结果：条数上限 200 与体量上限 512KB 双闸，先到者为准；响应带「是否还有更早内容」与翻页游标；
// - 不变式：一轮不被切成两半。尾部默认结果必须包含最后一个完整对话轮次（自最后一条用户消息起算）；
//   若该轮次本身超过体量上限，允许超出字节上限，但不得把一轮劈开；
// - 体量计量按剔除消息正文里的图片 base64（image block 的 data 与 data:image/...;base64,... 串）之后算；
//   响应不再携带图片 base64（附件元数据仍在 entry.data 里，缩略图走附件预览）；
// - 旧的一次性全量语义直接下线，不保留兼容层。
import { Buffer } from "node:buffer";

/** 条数上限：一次会话详情响应最多带多少条 entry。 */
export const DETAIL_MAX_ENTRIES = 200;
/** 体量上限：按剔除图片 base64 之后的 JSON 字节计量。 */
export const DETAIL_MAX_BYTES = 512 * 1024;

const IMAGE_BLOCK = { type: "image", data: "[image omitted]" };

/** data:image/...;base64,... 形式的图片串（img src 之类的内联 base64）。 */
const DATA_URL_RE = /data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=\s]*/gi;

/** 剔除消息正文里的图片 base64：image block 只留占位，内联 data URL 直接去掉。 */
export function stripImageData(value) {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return value.includes(";base64,") ? value.replace(DATA_URL_RE, "[image omitted]") : value;
  if (Array.isArray(value)) return value.map(stripImageData);
  if (typeof value !== "object") return value;
  if (value.type === "image" && "data" in value) return { ...value, ...IMAGE_BLOCK };
  const out = {};
  for (const [key, item] of Object.entries(value)) out[key] = stripImageData(item);
  return out;
}

/**
 * 一条 entry 的体量：按「响应里那条 entry 的形状」（剔除图片 base64 之后）序列化一次的长度。
 * 响应条目带 conversationId（缩略图链接要用），计量必须按响应口径，否则下发的 JSON 会比量出的大。
 * 传入 conversationId 时按该会话的响应形状计量（内部窗口里的原始条目没有 conversationId 字段）。
 */
export function entryBytes(entry, conversationId) {
  if ("conversationId" in entry) return Buffer.byteLength(JSON.stringify(stripImageData(entry)), "utf8");
  return Buffer.byteLength(JSON.stringify(toDetailEntry(entry, conversationId ?? "0")), "utf8");
}

function messageText(msg) {
  const content = msg?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (part?.type === "text" ? (part.text ?? "") : ""))
    .join("\n")
    .trim();
}

/**
 * entry 是否是对话轮次的起点：非合成（不含「[Agent X 回复]」标记）的用户消息。
 * 与前端 conversationTurns 的轮次切分口径一致：一个对话轮次从一条用户消息开始，
 * 到该轮助手输出结束（之后到下一个用户消息之前的条目都归这一轮）。
 */
export function isTurnStart(entry) {
  const messages = Array.isArray(entry?.model) ? entry.model : [];
  const users = messages.filter((message) => message?.role === "user");
  if (users.length === 0) return false;
  return !users.every((message) => /^\[Agent .+ 回复\]/.test(messageText(message).trim()));
}

/**
 * 尾部一批：从最新的往回累加，条数 ≤ min(200, maxEntries) 且体量 ≤ maxBytes，先到者为准；
 * 但必须包含最后一个完整对话轮次 —— 单轮本身超限时允许超出字节上限，绝不把一轮劈开。
 *
 * 返回 { selected, hasOlder, olderBefore }：selected 按时间正序（与 entries 的 ID 升序一致），
 * olderBefore 是继续向更早翻页的锚点（最早那条 entry 的 id）。
 */
export function selectTail(entries, { conversationId = "0", maxEntries = DETAIL_MAX_ENTRIES, maxBytes = DETAIL_MAX_BYTES } = {}) {
  if (entries.length === 0) return { selected: [], hasOlder: false, olderBefore: null };
  const entryLimit = Math.min(maxEntries, DETAIL_MAX_ENTRIES);
  const bytes = entries.map((entry) => entryBytes(entry, conversationId));
  // 最后一条用户消息（轮次起点）的位置：尾部结果必须包含它及它之后的所有条目。
  let lastTurnStart = -1;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    if (isTurnStart(entries[i])) {
      lastTurnStart = i;
      break;
    }
  }
  // 从最新往回数：条数用尽或下一条会跨过字节上限就停（最新一条自己永远带上）。
  let start = entries.length - 1;
  let total = bytes[start];
  while (start > 0 && entries.length - start < entryLimit) {
    const next = total + bytes[start - 1];
    if (next > maxBytes) break;
    start -= 1;
    total = next;
  }
  // 一轮不被切成两半：尾部必须扩到轮次起点（单轮超限时允许超出字节上限）。
  if (lastTurnStart >= 0) start = Math.min(start, lastTurnStart);
  const selected = entries.slice(start);
  return {
    selected,
    hasOlder: start > 0,
    olderBefore: start > 0 ? entries[start].id : null,
  };
}

/**
 * 向更早翻页：按锚点（「取比它更早的一批」）取一批，条数 ≤ 200、体量 ≤ 512KB（先到者为准），
 * 按时间正序返回。返回 { selected, hasOlder, olderBefore }。
 */
export function selectOlder(entries, beforeId, { conversationId = "0", maxEntries = DETAIL_MAX_ENTRIES, maxBytes = DETAIL_MAX_BYTES } = {}) {
  const older = entries.filter((entry) => entry.id < beforeId);
  if (older.length === 0) return { selected: [], hasOlder: false, olderBefore: null };
  const entryLimit = Math.min(maxEntries, DETAIL_MAX_ENTRIES);
  const bytes = older.map((entry) => entryBytes(entry, conversationId));
  // 从最靠近锚点的一条往回数，直到条数或体量封口；最早那条自己永远带上。
  let start = older.length - 1;
  let total = bytes[start];
  while (start > 0 && older.length - start < entryLimit) {
    const next = total + bytes[start - 1];
    if (next > maxBytes) break;
    start -= 1;
    total = next;
  }
  const selected = older.slice(start);
  return {
    selected,
    hasOlder: start > 0,
    olderBefore: start > 0 ? older[start].id : null,
  };
}

/**
 * 向更新增量：按已知最新条目 id 取其后的新增条目，按时间正序返回。
 * 条数 ≤200 且体量 ≤512KB（与尾部/更早同一口径，先到者为准；票 #68 F-3）；
 * 第一条新增永远带上（哪怕它自己就超限），绝不返回空批却报「还有更多」。
 * 返回 { selected, hasMore }：hasMore 表示增量没取完（条数或体量闸门先到），用新锚点续取。
 */
export function selectNewer(entries, afterId, { conversationId = "0", maxEntries = DETAIL_MAX_ENTRIES, maxBytes = DETAIL_MAX_BYTES } = {}) {
  const entryLimit = Math.min(maxEntries, DETAIL_MAX_ENTRIES);
  const newer = entries.filter((entry) => entry.id > afterId);
  if (newer.length === 0) return { selected: [], hasMore: false };
  const bytes = newer.map((entry) => entryBytes(entry, conversationId));
  // 从最早的新增往正序累加：条数用尽或下一条会跨过字节上限就停（第一条自己永远带上）。
  let count = 1;
  let total = bytes[0];
  while (count < newer.length && count < entryLimit) {
    const next = total + bytes[count];
    if (next > maxBytes) break;
    total = next;
    count += 1;
  }
  return { selected: newer.slice(0, count), hasMore: count < newer.length };
}

/** 把 durable 的 EntryRecord 映射成响应条目：剔除图片 base64，其余字段原样。 */
export function toDetailEntry(entry, conversationId) {
  return {
    id: String(entry.id),
    // 附件缩略图要用它去后端定位 cwd，缺了整个预览链接就是空参数。
    conversationId: String(conversationId),
    kind: entry.kind,
    data: entry.data === undefined ? null : stripImageData(entry.data),
    model: entry.model === undefined ? null : stripImageData(entry.model),
  };
}

/**
 * 游标：`before` = 取比它更早的一批（「向更早翻页」），`after` = 取它之后的新增（「向更新增量」）。
 * 都写成带方向前缀的字符串（`before:7` / `after:12`），避免把游标误用到另一个方向。
 */
export function encodeCursor(direction, id) {
  return `${direction}:${id}`;
}

/** 解析游标：返回 { direction, id }；非法或缺前缀时返回 null。 */
export function decodeCursor(raw) {
  const match = /^(before|after):(\d+)$/.exec(String(raw ?? ""));
  if (!match) return null;
  return { direction: match[1], id: Number(match[2]) };
}

/** query 里取的游标：before=<id|before:id> 向更早；after=<id|after:id> 向更新增量。 */
export function parseDetailCursor(params) {
  const read = (name) => {
    const value = params.get(name);
    if (value === null || value === "") return null;
    const decoded = decodeCursor(value);
    if (decoded && decoded.direction === name) return decoded.id;
    return /^\d+$/.test(value) ? Number(value) : null;
  };
  return { before: read("before"), after: read("after") };
}

/**
 * 把一批 entry 封装成响应的末尾字段：条目列表 + 是否还有更早内容 + 继续翻页的游标 + 最新一条的 id。
 * hasOlder 严格只表示「还有更早内容」（票 #68 F-4）：「增量还有新增没取完」由响应里的
 * 独立字段 hasMore 表达（向更新增量方向），不再借用 hasOlder。
 */
export function detailPage(conversationId, selected, { hasOlder = false, olderBefore = null } = {}) {
  const entries = selected.map((entry) => toDetailEntry(entry, conversationId));
  return {
    entries,
    hasOlder: Boolean(hasOlder),
    // 继续向更早翻页的游标：「取比它更早的一批」。没有更早内容时为 null。
    olderCursor: olderBefore === null || olderBefore === undefined ? null : encodeCursor("before", olderBefore),
    // 向更新增量的锚点：本批最新一条的 id。前端拿着它调 after= 只取新增。
    afterCursor: entries.length > 0 ? encodeCursor("after", entries[entries.length - 1].id) : null,
    // 最新一条的 id（与 afterCursor 同义，方便直接取值）。
    latestId: entries.length > 0 ? entries[entries.length - 1].id : null,
  };
}
