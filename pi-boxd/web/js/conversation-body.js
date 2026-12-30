// #327 拆分：会话正文渲染——详情缓存（尾部/翻页/增量合并）、Markdown、耗时、分片前插与增量 patch。

import { selected } from "../app.js";
import { formatBytes } from "./format-bytes.js";
import { formatMessageTime } from "./views.js";
import { el, isActiveConversationStatus } from "./snapshot.js";
import { t } from "./i18n.js";

// conversation id -> 会话详情（ADR 0006 尾部优先分页协议）：
// { entries, hasOlder, olderCursor, afterCursor, latestId }
// entries 只含已加载的那一段（尾部一批 + 已向前翻的批次），不是全量历史。
// 服务端响应字段口径（票 #68）：hasOlder 只表示「还有更早内容」；增量（after=）响应
// 另有 hasMore 表示「还有新增没取完」（截断后拿新 afterCursor 续取，运行中轮询会自然续上）。
export const conversationDetailCache = new Map();

// 会话详情请求的合并键：普通加载 / 增量 / 向更早翻页各用各的 key，互不吞并。
const conversationDetailRequests = new Map();

// 会话详情已加载状态的初始标记：老版本缓存（带全量 entries）在页面加载时会被丢弃，
// 强制刷新一次即可切到新协议（旧全量语义已下线）。
const DETAIL_PROTOCOL_VERSION = 2;

// 每个会话独立的输入框节点与草稿：SSE 全局刷新时复用节点，避免清空输入、打断输入法。
// 一条消息最多几个附件。后端也有一份（attachments.mjs），这里是提前拦住，别等服务器报错。
export const ATTACH_MAX_COUNT = 10;

// 会话区渲染缓存：conversation id -> { body, turns: [{ key, count, sig, nodes }], pending, backfillScheduled }
// turns 是已渲染的轮次（旧→新）；key 是该 turn 的首个 entry id，count 是条目数，
// sig 是内容指纹。内容未变的 turn 直接复用已有 DOM 节点。
// pending 是还没插的更早轮次（票 #55：首帧只画最后一个轮次，其余在空闲时段分片前插）。
export const conversationRenderCache = new Map();

// 乐观发送层（票 #474，票 #790 收缩）：convKey -> [{ text, attachments, baselineMaxId, nodes }]。
// 独立于 conversationDetailCache（#474 AC-4 要求不混进详情缓存）。只覆盖
// 「点发送 → 服务器回显」瞬时窗口：发送时同步插入「用户气泡 + 正在等待响应」占位；
// 真实消息回显后整条作废，等待指示由轮次渲染接管（见 shouldRenderTurnWaiting）。
export const optimisticSends = new Map();

// Markdown 渲染缓存：原始文本 -> DOM 模板（用 cloneNode 复用，避免重复解析）。
const markdownCache = new Map();

// Markdown 缓存上限（条目数 / 单条文本长度），避免长会话把内存吃满。
const MARKDOWN_CACHE_MAX_ENTRIES = 120;

const MARKDOWN_CACHE_MAX_CHARS = 200 * 1024;

/** 调一次会话详情接口（新协议：尾部优先分页 + 游标）。 */
async function fetchConversationDetailPage(key, query = "") {
  const response = await fetch(`/api/conversation?id=${encodeURIComponent(key)}${query}`);
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || t("body.failedToLoadConversations"));
  return result;
}

/** 把一页响应（尾部 / 更早 / 新增）合进已加载的详情缓存。 */
function mergeConversationDetail(key, current, page, { direction = "tail" } = {}) {
  const incoming = Array.isArray(page?.entries) ? page.entries : [];
  const known = current?.entries ?? [];
  if (direction === "older") {
    // 向更早翻页：把更早的一批插到前面（都在已加载条目之前）。
    const ids = new Set(incoming.map((entry) => String(entry.id)));
    const merged = [...incoming, ...known.filter((entry) => !ids.has(String(entry.id)))];
    return {
      entries: merged,
      hasOlder: Boolean(page?.hasOlder),
      olderCursor: page?.olderCursor ?? null,
      afterCursor: current?.afterCursor ?? page?.afterCursor ?? null,
      latestId: current?.latestId ?? page?.latestId ?? null,
    };
  }
  // 尾部 / 增量：按 id 合并（append-only，id 升序），保留已加载的更早部分。
  const byId = new Map(known.map((entry) => [String(entry.id), entry]));
  for (const entry of incoming) byId.set(String(entry.id), entry);
  const merged = [...byId.values()].sort((a, b) => Number(a.id) - Number(b.id));
  const base = current ?? {};
  return {
    entries: merged,
    // 增量响应里 page.hasOlder 恒为 false（服务端口径：hasOlder 只表示「还有更早内容」），
    // 「还有没有更早」由已加载基线 base.hasOlder 决定，不能被增量页覆盖。
    hasOlder: direction === "tail" ? Boolean(page?.hasOlder) : Boolean(base.hasOlder ?? page?.hasOlder),
    olderCursor: direction === "tail" ? (page?.olderCursor ?? null) : (base.olderCursor ?? page?.olderCursor ?? null),
    afterCursor: page?.afterCursor ?? base.afterCursor ?? null,
    latestId: page?.latestId ?? base.latestId ?? null,
  };
}

/**
 * 加载会话详情（ADR 0006 新协议）。
 * - 首次 / 无缓存：取尾部一批（≤200 条且 ≤512KB，必含最后一个完整对话轮次），带 hasOlder + olderCursor；
 * - 已有缓存且 force：按增量锚点（afterCursor，空会话时用 0）只取已知之后的新增；
 * - 向更早翻页：用 olderCursor 调 loadOlderConversationDetail。
 */
export async function loadConversationDetail(id, { force = false } = {}) {
  const key = String(id);
  if (!force && conversationDetailCache.has(key)) return conversationDetailCache.get(key);
  const requestKey = `detail:${key}`;
  if (conversationDetailRequests.has(requestKey)) return conversationDetailRequests.get(requestKey);
  const cached = conversationDetailCache.get(key);
  // 有缓存时一律走增量：带上增量锚点，只取它之后的新增条目。
  // 锚点缺失（首载时会话还是空的：尾部页 0 条 → afterCursor 为 null）用 0 兜底：
  // 语义是「取全部已知条目之后的新增」，不会重发已加载内容；没有这个兜底，
  // 「打开新会话 → 发消息 → 运行中」的每次轮询都会退化成无游标全量请求（票 #56 AC-1/AC-2）。
  const anchor = cached?.entries?.length ? (cached.afterCursor ?? "0") : "0";
  const query = cached ? `&after=${encodeURIComponent(anchor)}` : "";
  const request = (async () => {
    const page = await fetchConversationDetailPage(key, query);
    // 合并基线取「合并时刻的当前缓存」而不是请求发起前的快照：请求在途期间用户可能已
    // 通过「加载更早」把更早的批次前插进缓存，用陈旧快照合并会把它们静默丢弃。
    // 与 loadOlderConversationDetail 同一基线口径。
    const latest = conversationDetailCache.get(key) ?? cached;
    const merged = mergeConversationDetail(key, latest, page, { direction: latest ? "newer" : "tail" });
    merged.protocolVersion = DETAIL_PROTOCOL_VERSION;
    conversationDetailCache.set(key, merged);
    return merged;
  })().finally(() => conversationDetailRequests.delete(requestKey));
  conversationDetailRequests.set(requestKey, request);
  return request;
}

/** 向更早翻页：用当前详情的 olderCursor 取更早的一批，前插进已加载条目。 */
async function loadOlderConversationDetail(id) {
  const key = String(id);
  const cached = conversationDetailCache.get(key);
  if (!cached?.hasOlder || !cached.olderCursor) return cached;
  const requestKey = `older:${key}`;
  if (conversationDetailRequests.has(requestKey)) return conversationDetailRequests.get(requestKey);
  const request = (async () => {
    const page = await fetchConversationDetailPage(key, `&before=${encodeURIComponent(cached.olderCursor)}`);
    const merged = mergeConversationDetail(key, conversationDetailCache.get(key) ?? cached, page, { direction: "older" });
    merged.protocolVersion = DETAIL_PROTOCOL_VERSION;
    conversationDetailCache.set(key, merged);
    return merged;
  })().finally(() => conversationDetailRequests.delete(requestKey));
  conversationDetailRequests.set(requestKey, request);
  return request;
}

/** 附件 chip 上的扩展名标签（没有扩展名就给个通用图标）。 */
export function fileExtLabel(name) {
  const match = /\.([A-Za-z0-9]{1,6})$/.exec(String(name ?? ""));
  return match ? match[1].toUpperCase() : "FILE";
}

export function messageText(msg) {
  if (!msg) return "";
  if (msg.errorMessage) return `❌ ${msg.errorMessage}`;
  const c = msg.content;
  if (typeof c === "string") return c;
  if (c === undefined || c === null || (Array.isArray(c) && c.length === 0)) {
    if (msg.stopReason && !["endTurn", "stop", "toolUse"].includes(msg.stopReason)) return `[${msg.stopReason}]`;
    return "";
  }
  if (Array.isArray(c)) {
    return c
      .map((p) => {
        if (p == null) return "";
        if (p.type === "text") return p.text ?? "";
        if (p.type === "thinking") return `[thinking] ${p.thinking ?? ""}`.slice(0, 500);
        if (p.type === "toolCall") return `🛠 ${p.name}(${JSON.stringify(p.arguments ?? {})})`;
        if (p.type === "toolResult") return `[result] ${JSON.stringify(p.content ?? p).slice(0, 500)}`;
        // 图片不在正文里出占位字样：附件缩略图由 renderAttachmentList 单独画，
        // 否则只贴一张图的消息会显示成「[image]」。
        if (p.type === "image") return "";
        return `[${p.type}]`;
      })
      .join("\n")
      .trim();
  }
  return String(c);
}

function appendInlineMarkdown(parent, source) {
  const pattern = /(`[^`]+`|\*\*[^*]+\*\*|__[^_]+__|\*[^*]+\*|_([^_]+)_|\[[^\]]+\]\([^)]+\))/g;
  let cursor = 0;
  for (const match of source.matchAll(pattern)) {
    parent.appendChild(document.createTextNode(source.slice(cursor, match.index)));
    const token = match[0];
    if (token.startsWith("`")) parent.appendChild(el("code", "", token.slice(1, -1)));
    else if (token.startsWith("**") || token.startsWith("__")) parent.appendChild(el("strong", "", token.slice(2, -2)));
    else if (token.startsWith("[") && token.includes("](")) {
      const parts = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(token);
      const link = el("a", "", parts?.[1] ?? token);
      const href = parts?.[2] ?? "";
      // 票 #764：`/` 开头的相对 URL（如 /api/blobs/<uuid>）也设 href；
      // 其余非 http(s) scheme（javascript: / data: 等）仍不设 href，口径不放松。
      if (/^https?:\/\//i.test(href) || href.startsWith("/")) {
        link.href = href;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
      }
      parent.appendChild(link);
    } else parent.appendChild(el("em", "", token.slice(1, -1)));
    cursor = (match.index ?? 0) + token.length;
  }
  parent.appendChild(document.createTextNode(source.slice(cursor)));
}

/** 构建 Markdown DOM（不包含缓存逻辑）。 */
function buildMarkdownBlock(text) {
  const root = el("div", "markdown-body");
  const lines = String(text ?? "").replace(/\r\n/g, "\n").split("\n");
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    if (!line.trim()) { index += 1; continue; }
    if (line.startsWith("```")) {
      const language = line.slice(3).trim();
      const code = [];
      index += 1;
      while (index < lines.length && !lines[index].startsWith("```")) code.push(lines[index++]);
      if (index < lines.length) index += 1;
      const pre = el("pre", "");
      const codeNode = el("code", language ? `language-${language}` : "", code.join("\n"));
      pre.appendChild(codeNode); root.appendChild(pre); continue;
    }
    const heading = /^(#{1,6})\s+(.+)$/.exec(line);
    if (heading) {
      const node = document.createElement(`h${heading[1].length}`);
      appendInlineMarkdown(node, heading[2]); root.appendChild(node); index += 1; continue;
    }
    if (/^\s*([-*_])(?:\s*\1){2,}\s*$/.test(line)) { root.appendChild(document.createElement("hr")); index += 1; continue; }
    if (line.includes("|") && index + 1 < lines.length && /^\s*\|?\s*:?-{3,}/.test(lines[index + 1])) {
      const rows = [];
      const splitRow = (value) => value.trim().replace(/^\||\|$/g, "").split("|").map((cell) => cell.trim());
      rows.push(splitRow(line)); index += 2;
      while (index < lines.length && lines[index].includes("|") && lines[index].trim()) rows.push(splitRow(lines[index++]));
      const table = document.createElement("table");
      rows.forEach((cells, rowIndex) => {
        const tr = document.createElement("tr");
        cells.forEach((cell) => { const node = document.createElement(rowIndex === 0 ? "th" : "td"); appendInlineMarkdown(node, cell); tr.appendChild(node); });
        (rowIndex === 0 ? table.createTHead() : table.tBodies[0] ?? table.createTBody()).appendChild(tr);
      });
      root.appendChild(table); continue;
    }
    const listMatch = /^\s*([-*+] |\d+\. )(.+)$/.exec(line);
    if (listMatch) {
      const ordered = /\d/.test(listMatch[1][0]);
      const list = document.createElement(ordered ? "ol" : "ul");
      while (index < lines.length) {
        const item = /^\s*([-*+] |\d+\. )(.+)$/.exec(lines[index]);
        if (!item || /\d/.test(item[1][0]) !== ordered) break;
        const li = document.createElement("li"); appendInlineMarkdown(li, item[2]); list.appendChild(li); index += 1;
      }
      root.appendChild(list); continue;
    }
    if (line.startsWith(">")) {
      const quote = [];
      while (index < lines.length && lines[index].startsWith(">")) quote.push(lines[index++].replace(/^>\s?/, ""));
      const node = document.createElement("blockquote"); appendInlineMarkdown(node, quote.join("\n")); root.appendChild(node); continue;
    }
    const paragraph = [line]; index += 1;
    while (index < lines.length && lines[index].trim() && !/^(#{1,6})\s|^```|^\s*([-*+] |\d+\. )|^>/.test(lines[index])) paragraph.push(lines[index++]);
    const node = document.createElement("p"); appendInlineMarkdown(node, paragraph.join("\n")); root.appendChild(node);
  }
  return root;
}

/**
 * Markdown 渲染带缓存（P1-2）。
 * 相同文本的段落反复出现（Agent 重述、模板回复），重复解析纯浪费 CPU。
 * 缓存存的是 DOM 模板，每次用 cloneNode 复制，避免调用方改动影响缓存。
 */
export function markdownBlock(text) {
  const key = String(text ?? "");
  const cached = markdownCache.get(key);
  if (cached !== undefined) {
    // LRU：命中后移到队尾。
    markdownCache.delete(key);
    markdownCache.set(key, cached);
    return cached.cloneNode(true);
  }
  const root = buildMarkdownBlock(key);
  // 超长文本不入缓存，避免单条消息把内存吃满。
  if (key.length <= MARKDOWN_CACHE_MAX_CHARS) {
    markdownCache.set(key, root);
    while (markdownCache.size > MARKDOWN_CACHE_MAX_ENTRIES) {
      const oldest = markdownCache.keys().next().value;
      if (oldest === undefined) break;
      markdownCache.delete(oldest);
    }
  }
  return root.cloneNode(true);
}

function messageRoleLabel(msg, entry) {
  if (msg.role === "toolResult") return t("body.toolResultSuffix", { suffix: msg.toolName ? ` · ${msg.toolName}` : "" });
  if (msg.role === "assistant") {
    const call = Array.isArray(msg.content) && msg.content.find((part) => part?.type === "toolCall");
    if (call) return t("body.toolCallName", { name: call.name });
    const thinking = Array.isArray(msg.content) && msg.content.some((part) => part?.type === "thinking");
    return thinking ? t("body.thinkingAndStagedReplies") : t("body.stagedReply");
  }
  if (msg.role === "user" && String(entry.kind).startsWith("pibox.")) return t("body.agentReply");
  // 带附件的用户消息用自定义 kind，界面上别把内部标识露出来
  if (msg.role === "user" && String(entry.kind).startsWith("app.")) return t("body.you");
  return entry.kind;
}

function isFinalAssistant(msg) {
  return msg.role === "assistant" && ["stop", "endTurn"].includes(msg.stopReason) && assistantText(msg).trim();
}

function assistantText(msg) {
  if (typeof msg?.content === "string") return msg.content;
  if (!Array.isArray(msg?.content)) return messageText(msg);
  return msg.content.filter((part) => part?.type === "text").map((part) => part.text ?? "").join("\n");
}

/** 消息时间戳 → 毫秒数；缺失或不可解析返回 null（调用方据此不显示耗时）。 */
function timestampMs(value) {
  if (value === undefined || value === null) return null;
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms : null;
}

/**
 * 本轮耗时（毫秒）：本轮起点（第一条有时间戳的消息）到最后一个步骤结束
 * （最后一条有时间戳的消息）的时间差。无时间戳或无法推导 → null（不显示）。
 */
function turnElapsedMs(turn) {
  const msgs = [...(turn?.users ?? []), ...(turn?.items ?? []).map((item) => item?.msg)];
  let start = null;
  let end = null;
  for (const msg of msgs) {
    const stamp = timestampMs(msg?.timestamp);
    if (stamp === null) continue;
    if (start === null) start = stamp;
    end = stamp;
  }
  if (start === null || end === null || end < start) return null;
  return end - start;
}

/** 本轮耗时格式化（同 pi-web formatTurnDuration）：14s / 3m 5s / 1h 2m 5s；无法推导返回 ""。 */
function formatTurnDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "";
  const total = Math.floor(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}h ${m}m ${s}s`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

/** 步骤耗时显示下限（同 pi-web TOOL_DURATION_MIN_MS）：低于它不显示。 */
const TOOL_DURATION_MIN_MS = 100;

/** 步骤耗时格式化（同 pi-web formatToolDuration 口径）：1.3s / 2m 5s；无数据或低于下限返回 ""。 */
function formatToolDuration(ms) {
  if (!Number.isFinite(ms) || ms < TOOL_DURATION_MIN_MS) return "";
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const total = Math.floor(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}h ${m}m ${s}s`;
  if (m > 0) return s > 0 ? `${m}m ${s}s` : `${m}m`;
  return `${s}s`; // 理论不可达（<100ms 已被下限拦掉），保底格式。
}

/**
 * 本轮工具调用数（票 #273 AC-1）：从步骤类型统计。一次工具调用通常产生
 * 两个步骤——带 toolCall part 的 assistant 步骤与对应的 toolResult 步骤——
 * 这里按「调用」口径去重：toolCall part 数与 toolResult 数取较大值，
 * 未回结果的调用与没有对应调用的结果都各算一次。
 */
function countProcessToolCalls(items) {
  let callParts = 0;
  let results = 0;
  for (const item of items ?? []) {
    const msg = item?.msg ?? item;
    if (msg?.role === "toolResult") {
      results += 1;
      continue;
    }
    if (msg?.role === "assistant" && Array.isArray(msg.content)) {
      callParts += msg.content.filter((part) => part?.type === "toolCall").length;
    }
  }
  return Math.max(callParts, results);
}

/** 估算 token 速率两次快照的最小时间差（毫秒）：低于它数值抖动太大，不显示。 */
const TOKEN_RATE_MIN_INTERVAL_MS = 300;

/**
 * 估算文本 token 数（票 #273 AC-4 的估算口径）：
 * CJK（含假名 / 兼容表意文字 / 全角）~1 token/字，其余 ~4 chars/token。
 */
function estimateTokenCount(text) {
  if (!text) return 0;
  const str = String(text);
  let cjk = 0;
  for (const ch of str) {
    if (/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/.test(ch)) cjk += 1;
  }
  return cjk + Math.ceil((str.length - cjk) / 4);
}

/** 本轮流式文本：本轮所有 assistant 消息的文本 part 拼接（随轮询逐帧增长）。 */
function currentTurnStreamText(turn) {
  const parts = [];
  for (const item of turn?.items ?? []) {
    if (item?.msg?.role === "assistant") {
      const text = assistantText(item.msg);
      if (text) parts.push(text);
    }
  }
  return parts.join("\n");
}

/**
 * 采样一次估算 token 速率（票 #273 AC-4/AC-5）。每个会话保留上一帧快照
 * { tokens, ts }；速率 = 估算 token 增量 / 两次快照时间差（t/s）。
 * 返回 null（→ 不显示）的情形：会话不在运行、首帧还没有基线、两次快照
 * 间隔过短（< TOKEN_RATE_MIN_INTERVAL_MS）、文本没有增长。
 * 会话不再运行时清掉上一帧，避免新一轮拿陈旧基线算出假速率。
 */
const tokenRateSamples = new Map();

function sampleTokenRate(convKey, active, text, now = Date.now()) {
  const key = String(convKey);
  if (!active) {
    tokenRateSamples.delete(key);
    return null;
  }
  const tokens = estimateTokenCount(text);
  const prev = tokenRateSamples.get(key);
  tokenRateSamples.set(key, { tokens, ts: now });
  if (!prev) return null; // 首帧还没有基线。
  const dt = now - prev.ts;
  if (dt < TOKEN_RATE_MIN_INTERVAL_MS) return null;
  const dTokens = tokens - prev.tokens;
  if (dTokens <= 0) return null; // 文本没有增长。
  return dTokens / (dt / 1000);
}

/**
 * 运行中回复区的估算 token 速率徽章（票 #273 AC-4/AC-5）：每次渲染会话
 * 正文时采样一次；算不出速率（首帧 / 间隔过短 / 无增长 / 会话已结束）就把
 * 徽章摘掉。title 里注明这是估算值及其口径。
 */
export function updateStreamingTokenRate(convKey, conv, body, detail) {
  const active = isActiveConversationStatus(conv?.status);
  let rate = null;
  if (active) {
    const turns = conversationTurns(detail?.entries ?? []);
    rate = sampleTokenRate(convKey, true, currentTurnStreamText(turns.at(-1)));
  } else {
    sampleTokenRate(convKey, false, "");
  }
  // 旧徽章先摘掉：速率变化 / 不再显示时以本次采样为准。
  for (const node of body.querySelectorAll?.(".agent-token-rate") ?? []) node.remove();
  if (rate === null) return;
  const title = body.querySelector?.(".agent-response-running .agent-response-title");
  if (!title) return;
  const badge = el("span", "agent-token-rate", `${rate.toFixed(1)} t/s`);
  badge.title = t("body.estimatedTokenRateStreamingTokenDelta");
  title.appendChild(badge);
}

function conversationTurns(entries) {
  const turns = [];
  let current = null;
  for (const entry of entries) {
    const messages = entry.model ?? [];
    const userMessages = messages.filter((msg) => msg.role === "user");
    const synthetic = userMessages.length > 0 && userMessages.every((msg) => /^\[Agent .+ 回复\]/.test(messageText(msg).trim()));
    if (userMessages.length > 0 && !synthetic) {
      // 附件元信息只存在 entry.data 里（库里不存 base64），渲染缩略图靠它。
      current = {
        users: userMessages,
        items: [],
        entryId: String(entry.id),
        conversationId: String(entry.conversationId ?? ""),
        attachments: Array.isArray(entry.data?.attachments) ? entry.data.attachments : [],
      };
      turns.push(current);
    }
    if (!current) {
      current = { users: [], items: [], entryId: String(entry.id) };
      turns.push(current);
    }
    for (const msg of messages) {
      if (userMessages.includes(msg) && !synthetic) continue;
      if (msg.role === "system" || !messageText(msg).trim()) continue;
      current.items.push({ entry, msg });
    }
  }
  return turns;
}

/**
 * 计算 turn 的身份与内容指纹，用于增量渲染时判断是否可以复用已有 DOM。
 * key  : 该 turn 首个 entry 的 id（entry 是 append-only，id 不变即前缀不变）。
 * count: 条目数（条目被增删时立刻失配）。
 * sig : 内容指纹（消息条数 + 每条消息长度 + stopReason）。
 */
function turnIdentity(turn) {
  let sig = `${turn.users.length}/${turn.items.length}/${turn.attachments?.length ?? 0}`;
  for (const msg of turn.users) sig += `|u${messageText(msg).length}`;
  for (const { entry, msg } of turn.items) {
    sig += `|${entry.id}:${msg.role}:${messageText(msg).length}:${msg.stopReason ?? ""}`;
  }
  return { key: turn.entryId ?? "", count: turn.items.length, sig };
}

/** 会话记录里的附件：图片显示缩略图（点击放大），其他显示文件名 + 大小。 */
function renderAttachmentList(attachments, conversationId) {
  const box = el("div", "msg-attach-list");
  for (const item of attachments) {
    if (!item?.path) continue;
    const href = `/api/attachments/preview?conversationId=${encodeURIComponent(conversationId)}&path=${encodeURIComponent(item.path)}`;
    if (item.inline && item.mimeType) {
      const link = el("a", "msg-attach-image");
      link.href = href;
      link.target = "_blank";
      link.rel = "noopener";
      link.title = `${item.name}（${formatBytes(item.size)}）`;
      const img = document.createElement("img");
      img.src = href;
      img.alt = item.name ?? t("common.images");
      img.loading = "lazy";
      link.appendChild(img);
      box.appendChild(link);
      continue;
    }
    const link = el("a", "msg-attach-file");
    link.href = href;
    link.target = "_blank";
    link.rel = "noopener";
    link.title = item.path;
    link.append(el("span", "msg-attach-ext", fileExtLabel(item.name)), el("span", "msg-attach-name", item.name ?? ""), el("span", "msg-attach-size", formatBytes(item.size)));
    box.appendChild(link);
  }
  return box;
}

/**
 * 处理过程框的贴底滚动。
 * 步骤多时步骤列表自己带高度上限与内滚（见 style.css 的 .agent-process-list），
 * 默认跟随最新步骤贴底；用户一旦手动上翻（dataset.stick = "0"）就不再打扰，
 * 翻回底部后自动恢复跟随。
 */
const PROCESS_STICK_SLACK = 24;

function processListStuck(list) {
  return list.scrollHeight - list.scrollTop - list.clientHeight <= PROCESS_STICK_SLACK;
}

function stickProcessList(list) {
  if (list.dataset.stick === "0") return;
  list.scrollTop = list.scrollHeight;
}

/**
 * 展开某个步骤时把它滚进列表可视区（#171 / 父 spec #170）。
 * 高度上限与内滚都自持在步骤列表自己身上，所以这里只调 list.scrollTop，
 * 不用 scrollIntoView（那会连带滚外层会话正文）。
 * 程序滚动期间用 dataset.stickScroll 标记，scroll 处理器不会因此关掉跟随模式
 * （跟随只在用户手动上翻时关）。
 */
function revealStepInList(list, step) {
  if (!list || !step || typeof list.getBoundingClientRect !== "function") return;
  const listRect = list.getBoundingClientRect();
  const stepRect = step.getBoundingClientRect();
  let delta = 0;
  if (stepRect.top < listRect.top) delta = stepRect.top - listRect.top;
  else if (stepRect.bottom > listRect.bottom) delta = stepRect.bottom - listRect.bottom;
  if (delta === 0) return;
  const before = list.scrollTop;
  list.dataset.stickScroll = "1";
  list.scrollTop = before + delta;
  // 滚程不够、实际没动：不会有 scroll 事件，标记就地清掉避免吞掉下一次用户滚动。
  if (list.scrollTop === before) delete list.dataset.stickScroll;
}

/** 在指定子树里把所有该贴底的处理过程列表拉到底（节点需已挂进 DOM）。 */
export function stickProcessLists(root) {
  if (!root) return;
  for (const list of root.querySelectorAll(".agent-process-list")) stickProcessList(list);
}

function firstProcessList(nodes) {
  for (const node of nodes ?? []) {
    const list = node.querySelector?.(".agent-process-list");
    if (list) return list;
  }
  return null;
}

/**
 * 处理过程框与步骤的展开状态记忆（issue #272 / 老问题 #173）。
 * 运行中会话每 500ms 轮询一次，最后一个 turn 的内容指纹变化时节点会被整段重建，
 * DOM 引用带不走「用户点开了哪些框/步骤」——用稳定键记在模块级 Map 里：
 * - 框：会话 id + 该轮首个 entry id；
 * - 步骤：会话 id + 该轮首个 entry id + 步骤所属 entry id + 步骤序号
 *   （entry 是 append-only、id 不变，序号由同一轮的内容确定性地推出）。
 * 只记录用户的 toggle 动作（默认展开不入库），因此该轮结束后默认展开的过程框
 * 仍按原行为折叠，用户手动开合过的框/步骤则在重建（含切走再切回）后保持。
 */
const PROCESS_OPEN_MEMORY_MAX = 400;

const processOpenMemory = new Map();

function rememberProcessOpen(key, open) {
  // LRU：先删再设，把键挪到插入序末尾——否则反复命中的键会停留在
  // 首次插入的位置，封顶淘汰时反而最先被挤掉（评审 finding F-3）。
  processOpenMemory.delete(key);
  processOpenMemory.set(key, Boolean(open));
  // 简单封顶防无限增长：淘汰插入序最前（最近最少使用）的键。
  while (processOpenMemory.size > PROCESS_OPEN_MEMORY_MAX) {
    const oldest = processOpenMemory.keys().next().value;
    if (oldest === undefined) break;
    processOpenMemory.delete(oldest);
  }
}

/** 读展开记忆（渲染恢复用）；命中的键同样做 LRU 刷新，避免常被用的键被先淘汰。 */
function readProcessOpen(key) {
  const value = processOpenMemory.get(key);
  if (value !== undefined) {
    processOpenMemory.delete(key);
    processOpenMemory.set(key, value);
  }
  return value;
}

/**
 * 浏览器里对 details.open 的脚本赋值会派发 toggle 事件（异步任务排队，
 * 事件触发时节点上的监听已挂好）。渲染期程序恢复出的 open 先打
 * `restoring` 标记，由 toggle 处理器消费一次并跳过——否则程序恢复会被
 * 误记为用户意图（默认展开的框在轮次结束后不再折叠，finding F-1），
 * 步骤还会被程序性滚定位从底部拽回旧步骤（finding F-2）。
 */
function markRestoringToggle(node, open) {
  if (open) node.dataset.restoring = "1";
}

/** 消费 restoring 标记：本次 toggle 是程序恢复触发的（跳过记忆与滚动处理）。 */
function consumeRestoringToggle(node) {
  if (node.dataset.restoring === "1") { delete node.dataset.restoring; return true; }
  return false;
}

function processFrameKey(convKey, turn) {
  return `frame|${convKey}|${turn?.entryId ?? ""}`;
}

function processStepKey(convKey, turn, entry, index) {
  return `step|${convKey}|${turn?.entryId ?? ""}|${entry?.id ?? ""}|${index}`;
}

/**
 * 「跟随最新步骤」按钮的显隐同步（#272）：仅当用户上翻离开底部
 * （dataset.stick = "0"）时显示；点击回到底部并恢复跟随后隐藏，
 * 用户手动滚回底部时由 scroll 监听同步隐藏。
 */
function syncProcessFollowButton(list) {
  const btn = list?.parentNode?.querySelectorAll?.(".agent-process-follow")?.[0];
  if (btn) btn.hidden = list.dataset.stick !== "0";
}

/**
 * 「正在等待响应…」块：轮次等待区（票 #790 AC-1）与乐观占位（票 #474 AC-1）
 * 共用同一视觉（agent-response-wrap > section.agent-response-running）。
 */
function buildWaitingResponseBlock() {
  const responseWrap = el("div", "agent-response-wrap");
  const group = el("section", "agent-response agent-response-running");
  group.appendChild(el("div", "agent-response-title", t("body.waitingForAResponse")));
  responseWrap.appendChild(group);
  return responseWrap;
}

/**
 * 该轮是否渲染等待区（票 #790 AC-1/AC-2）：三条件同时成立——
 * 轮次含真实用户消息、无任何 assistant entry（items 为空）、会话 busy
 * （复用既有 busy 口径 running / waiting-tool / queued / stuck）。
 * 非 busy（含运行失败 / 中止、无 answer 的终局，#562）一律不亮（宁可不亮，不误亮）。
 * 「是否最后一个已渲染轮次」由调用方判定：只有最后一个已渲染轮次才可能是等待区。
 */
function shouldRenderTurnWaiting(turn, busy) {
  return Boolean(busy) && turn.users.length > 0 && turn.items.length === 0;
}

function renderConversationTurn(turn, convKey = "", { waiting = false } = {}) {
  const fragment = document.createDocumentFragment();
  let attachmentsDrawn = false;
  for (const msg of turn.users) {
    const wrap = el("div", "conversation-user-wrap");
    const bubble = el("div", "conversation-user");
    bubble.appendChild(markdownBlock(messageText(msg)));
    // 附件挂在第一条用户消息下面（一个 entry 只有一份 data）
    if (!attachmentsDrawn && turn.attachments?.length > 0) {
      bubble.appendChild(renderAttachmentList(turn.attachments, turn.conversationId));
      attachmentsDrawn = true;
    }
    wrap.appendChild(bubble);
    const timestamp = formatMessageTime(msg.timestamp);
    if (timestamp) wrap.appendChild(el("div", "conversation-message-time conversation-message-time-user", timestamp));
    fragment.appendChild(wrap);
  }
  // 等待区归轮次渲染（票 #790）：紧跟该轮用户气泡之后，不再由乐观层悬浮挂载。
  // waiting 由调用方经 shouldRenderTurnWaiting 判定（含 busy 与末轮条件）。
  if (waiting) fragment.appendChild(buildWaitingResponseBlock());
  if (turn.items.length === 0) return fragment;
  let finalIndex = -1;
  turn.items.forEach(({ msg }, index) => { if (isFinalAssistant(msg)) finalIndex = index; });
  const processItems = turn.items.flatMap((item, index) => {
    if (index !== finalIndex) return [item];
    const thinking = Array.isArray(item.msg.content) ? item.msg.content.filter((part) => part?.type === "thinking") : [];
    return thinking.length > 0 ? [{ entry: item.entry, msg: { ...item.msg, content: thinking, stopReason: "toolUse" } }] : [];
  });
  const responseWrap = el("div", "agent-response-wrap");
  const group = el("section", `agent-response${finalIndex < 0 ? " agent-response-running" : ""}`);
  const groupTitle = el("div", "agent-response-title", finalIndex < 0 ? t("body.theAgentIsProcessing") : t("body.agentReply2"));
  group.appendChild(groupTitle);
  if (processItems.length > 0) {
    const process = el("details", "agent-process");
    // 展开状态记忆（#272）：用户手动开合过的框在节点重建后保持；
    // 未记录过（默认展开）时仍按「运行中展开、结束后折叠」的原行为。
    const frameKey = processFrameKey(convKey, turn);
    const rememberedFrame = readProcessOpen(frameKey);
    process.open = rememberedFrame === undefined ? finalIndex < 0 : rememberedFrame;
    // 脚本赋值 open 会异步触发 toggle：打 restoring 标记，处理器跳过这一次（F-1）。
    markRestoringToggle(process, process.open);
    // 摘要行统计（#273 AC-1/AC-2）：步骤数 · 工具调用数 · 本轮耗时；
    // 耗时无法从消息时间戳推导时不显示（不显示 0 / NaN）。
    const summaryParts = [
      t("body.processingCountSteps", { count: processItems.length }),
      t("body.countToolCalls", { count: countProcessToolCalls(processItems) }),
    ];
    const turnDuration = formatTurnDuration(turnElapsedMs(turn));
    if (turnDuration) summaryParts.push(turnDuration);
    const summary = el("summary", "agent-process-summary", summaryParts.join(" · "));
    process.appendChild(summary);
    const list = el("div", "agent-process-list");
    // 默认贴底；用户手动上翻后本轮刷新不再把他拽回底部。
    // 程序滚动（展开步骤定位）不算用户上翻，不关跟随模式（#171）。
    list.dataset.stick = "1";
    list.addEventListener("scroll", () => {
      if (list.dataset.stickScroll === "1") { delete list.dataset.stickScroll; return; }
      list.dataset.stick = processListStuck(list) ? "1" : "0";
      syncProcessFollowButton(list);
    }, { passive: true });
    // 步骤耗时（#273 AC-3）：每步耗时 = 本步时间戳 - 上一步时间戳
    // （首步以本轮起点为基线）；无时间戳或低于 100ms 下限的不显示。
    let prevStepTs = timestampMs(turn.users[0]?.timestamp)
      ?? timestampMs(processItems[0]?.msg?.timestamp);
    processItems.forEach(({ entry, msg }, index) => {
      const step = el("details", `agent-step agent-step-${msg.role}`);
      // 步骤展开状态记忆（#272）：重建后用户点开过的步骤不再自己合上。
      const stepKey = processStepKey(convKey, turn, entry, index);
      step.open = readProcessOpen(stepKey) === true;
      // 脚本赋值 open 会异步触发 toggle：打 restoring 标记，处理器跳过这一次（F-2）。
      markRestoringToggle(step, step.open);
      const stepTs = timestampMs(msg.timestamp);
      const stepMs = stepTs !== null && prevStepTs !== null ? stepTs - prevStepTs : null;
      if (stepTs !== null) prevStepTs = stepTs;
      const stepDuration = formatToolDuration(stepMs);
      const stepLabel = messageRoleLabel(msg, entry);
      step.appendChild(el("summary", "agent-step-summary", stepDuration ? `${stepLabel} · ${stepDuration}` : stepLabel));
      const content = el("div", "agent-step-content");
      content.appendChild(markdownBlock(messageText(msg)));
      step.appendChild(content); list.appendChild(step);
      // 展开时把该步骤滚进列表可视区；只滚列表自身，不带动外层页面（#171）。
      // 同时把开合状态记进稳定键（#272），供重建后的节点恢复。
      step.addEventListener("toggle", () => {
        if (consumeRestoringToggle(step)) return; // 程序恢复：不记忆、不滚定位（F-2）。
        rememberProcessOpen(stepKey, step.open);
        if (step.open) revealStepInList(list, step);
      });
    });
    process.appendChild(list);
    // 「跟随最新步骤」按钮（#272）：默认隐藏，仅当用户上翻离开底部时出现；
    // 点击回到底部并恢复自动跟随。
    const follow = el("button", "agent-process-follow", t("body.followTheLatestStep"));
    follow.type = "button";
    follow.hidden = true;
    follow.addEventListener("click", () => {
      list.dataset.stick = "1";
      delete list.dataset.stickScroll;
      list.scrollTop = list.scrollHeight;
      syncProcessFollowButton(list);
    });
    process.appendChild(follow);
    // 折叠着的时候量不到高度；展开时补一次贴底；开合状态记进稳定键（#272）。
    process.addEventListener("toggle", () => {
      if (consumeRestoringToggle(process)) return; // 程序恢复：不记为用户意图（F-1）。
      rememberProcessOpen(frameKey, process.open);
      if (process.open) stickProcessList(list);
    });
    group.appendChild(process);
  }
  if (finalIndex >= 0) {
    const final = el("div", "agent-final");
    final.appendChild(markdownBlock(assistantText(turn.items[finalIndex].msg)));
    group.appendChild(final);
  }
  responseWrap.appendChild(group);
  const latestMessage = finalIndex >= 0 ? turn.items[finalIndex].msg : turn.items.at(-1)?.msg;
  const timestamp = formatMessageTime(latestMessage?.timestamp);
  if (timestamp) responseWrap.appendChild(el("div", "conversation-message-time conversation-message-time-agent", timestamp));
  fragment.appendChild(responseWrap);
  return fragment;
}

/** 正文顶部的「加载更早一批」入口（ADR 0006：向更早翻页的前端调用点）。 */
function renderOlderEntryButton(convKey, hasOlder) {
  const wrap = el("div", "conversation-older");
  if (!hasOlder) {
    wrap.appendChild(el("span", "conversation-older-done", t("body.thisIsTheEarliestRecord")));
    return wrap;
  }
  const btn = el("button", "conversation-older-btn", t("body.loadEarlierConversationRecords"));
  btn.type = "button";
  btn.onclick = async () => {
    btn.disabled = true;
    btn.textContent = t("body.loadingEarlierRecords");
    try {
      await loadOlderIntoView(convKey);
    } catch (error) {
      btn.disabled = false;
      btn.textContent = t("body.loadFailedMessageClickToRetry", { message: error.message });
    }
  };
  wrap.appendChild(btn);
  return wrap;
}

/**
 * 加载更早一批并保持滚动位置（票 #55）。
 * - 滚动到正文顶部（AC-4）与点「加载更早」按钮共用这一个入口；
 * - 同一会话同时只发一次请求（重复滚动 / 连点不会重复加载）；
 * - 加载完只做「前插」增量渲染（不整段重建），滚动位置由前插时的补偿维持；
 * - 前插后滚到顶部的锚点会变，所以同时记住上次加载时间做冷却，避免一直触发。
 */
const CONVERSATION_TOP_SLACK = 48; // 离顶多少像素内算「滚到顶」

const CONVERSATION_OLDER_COOLDOWN_MS = 400;

const conversationOlderLoading = new Set();

const conversationOlderLoadedAt = new Map();

async function loadOlderIntoView(convKey) {
  const detail = conversationDetailCache.get(convKey);
  if (!detail?.hasOlder || !detail.olderCursor) return false;
  if (conversationOlderLoading.has(convKey)) return false;
  conversationOlderLoading.add(convKey);
  try {
    await loadOlderConversationDetail(convKey);
  } finally {
    conversationOlderLoading.delete(convKey);
    conversationOlderLoadedAt.set(convKey, Date.now());
  }
  if (selected?.type !== "conversation" || String(selected.id) !== convKey) return true;
  const next = conversationDetailCache.get(convKey);
  if (!next) return true;
  // 只做增量前插（renderConversationBody 的对齐路径），不调 renderView 整段重建：
  // 重建会把滚动位置打回原位。新到的更早轮次进 pending，空闲时段分片前插。
  // busy 取渲染缓存里最近一次已知的会话状态：运行中前插更早页时等待区不被误撤（#790 AC-4）。
  renderConversationBody(convKey, next, { busy: Boolean(conversationRenderCache.get(convKey)?.busy) });
  return true;
}

/** 正文滚动到顶部时自动加载更早一批（AC-4）。每次新建正文节点时挂一次。 */
function attachOlderScrollLoader(body, convKey) {
  body.addEventListener("scroll", () => {
    if (body.scrollTop > CONVERSATION_TOP_SLACK) return;
    if (selected?.type !== "conversation" || String(selected.id) !== convKey) return;
    const detail = conversationDetailCache.get(convKey);
    if (!detail?.hasOlder || !detail.olderCursor) return;
    if (conversationOlderLoading.has(convKey)) return;
    // 刚加载过（刚前插完）时滚到顶部是补偿后的正常状态，不再连着触发。
    if (Date.now() - (conversationOlderLoadedAt.get(convKey) ?? 0) < CONVERSATION_OLDER_COOLDOWN_MS) return;
    loadOlderIntoView(convKey).catch(() => {});
  }, { passive: true });
}

/** 把「加载更早」入口同步到正文顶部（每次渲染都对齐，加载完自动消失）。 */
function mountOlderEntryButton(body, convKey, hasOlder) {
  const existing = body.querySelector(":scope > .conversation-older");
  const next = renderOlderEntryButton(convKey, hasOlder);
  if (existing) existing.replaceWith(next);
  else body.insertBefore(next, body.firstChild);
}

/** 空闲分片的时间预算（毫秒）：一片里最多干这么久就停下来等下一片。 */
const BACKFILL_SLICE_BUDGET_MS = 6;

/** requestIdleCallback 的兜底超时：一直没空闲也必须在这之前插一片。 */
const BACKFILL_IDLE_TIMEOUT_MS = 200;

/** 让路静默期（毫秒）：用户滚动 / 输入 / 点击后这么久没有新操作才继续回填（票 #165 AC-1）。 */
const BACKFILL_YIELD_QUIET_MS = 120;

/** 按需回填下限（轮次数）：用户不向上滚动时，最多回填到这么多轮就停，等向上滚动再继续（票 #165 AC-3）。 */
const BACKFILL_ONDEMAND_MIN_TURNS = 24;

/**
 * 回填让路的运行时状态（每个页面运行时一份）：
 * at=最近一次用户操作时间（初始 -∞，等价于「从未交互，不用让路」）；
 * autoScroll=回填补偿滚动即将触发的 scroll 事件标记（不算用户操作）；
 * lastScrollTop=最近一次用户滚动的正文 scrollTop（判断是否向上滚）；
 * watched=文档级让路监听是否已挂载。
 */
const BACKFILL_INTERACTION = { at: Number.NEGATIVE_INFINITY, autoScroll: false, lastScrollTop: null, watched: false };

/** 浏览器 performance 标记（不存在就静默跳过：老浏览器 / 单测环境）。 */
function conversationPerfMark(name) {
  if (typeof performance === "undefined" || typeof performance.mark !== "function") return;
  try {
    performance.mark(name);
  } catch {
    /* 标记失败不影响渲染 */
  }
}

function conversationPerfMeasure(name, startMark, endMark) {
  if (typeof performance === "undefined" || typeof performance.measure !== "function") return;
  try {
    performance.measure(name, startMark, endMark);
  } catch {
    /* 起点/终点标记缺失时忽略 */
  }
}

/** 当前时间（毫秒）：优先 performance.now，没有就 Date.now。 */
function conversationNow() {
  if (typeof performance !== "undefined" && typeof performance.now === "function") return performance.now();
  return Date.now();
}

/** 正文里「已渲染内容」的起点（跳过顶部的「加载更早」入口）。 */
function conversationTurnAnchor(body) {
  const older = body.querySelector(":scope > .conversation-older");
  const anchor = older ? older.nextSibling : body.firstChild;
  return anchor ?? null;
}

/** 把一个 turn 渲染成节点，前插到已渲染内容之前（或追加到末尾），并登记进缓存。
 * waiting=true 时该轮带等待区（票 #790）；waiting 记进 record，参与后续增量比对。 */
function insertConversationTurn(entry, turn, { prepend = false, waiting = false } = {}) {
  const id = turnIdentity(turn);
  const node = renderConversationTurn(turn, entry.body?.dataset?.convId ?? "", { waiting });
  // 必须在 appendChild 之前取 childNodes：fragment 被追加后就被清空了。
  const nodes = [...node.childNodes];
  const anchor = prepend ? conversationTurnAnchor(entry.body) : null;
  const record = { key: id.key, count: id.count, sig: id.sig, waiting, nodes };
  if (anchor) {
    for (const one of nodes) entry.body.insertBefore(one, anchor);
    entry.turns.unshift(record);
  } else {
    entry.body.appendChild(node);
    entry.turns.push(record);
  }
  return record;
}

/**
 * 定位已渲染轮次在最新 turns 里的位置（对齐），返回 { lastIdx, matched }：
 * - lastIdx：已渲染的最后一个轮次在 turns 里的下标（靠它的 entry id 唯一匹配）；
 * - matched：从末尾数、key 也对得上的已渲染轮次个数（其余前缀视为陈旧，要重画）；
 * 找不到（结构变了 / 入口被替换，或还没渲染过任何轮次）返回 null → 调用方整段重建。
 *
 * 已渲染的轮次始终是 turns 的一个连续片段：它前面是还没插的更早轮次（pending），
 * 后面是追加的新轮次；翻到更早一页后首个轮次还可能被并入更早的一轮（matched 变小）。
 */
function locateRenderedTurns(turns, cached) {
  if (cached.length === 0) return null;
  const lastKey = String(cached[cached.length - 1].key);
  let lastIdx = -1;
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    if (String(turns[i].entryId) === lastKey) { lastIdx = i; break; }
  }
  if (lastIdx < 0) return null;
  let matched = 1;
  while (matched < cached.length && lastIdx - matched >= 0) {
    const cachedIdx = cached.length - 1 - matched;
    const turnIdx = lastIdx - matched;
    if (String(cached[cachedIdx].key) !== String(turns[turnIdx].entryId)) break;
    // 条目数变化只允许出现在最后一个 turn（entry 是 append-only，已完成的历史 turn 不会变）。
    if (cached[cachedIdx].count !== turns[turnIdx].items.length) break;
    matched += 1;
  }
  return { lastIdx, matched };
}

/** 新建正文节点（首帧）：dataset、顶部「加载更早」入口、滚动加载监听。 */
function prepareConversationBody(convKey, detail) {
  const body = el("div", "view-body");
  body.dataset.convId = convKey;
  mountOlderEntryButton(body, convKey, Boolean(detail.hasOlder));
  attachOlderScrollLoader(body, convKey);
  return body;
}

/** 首帧：只渲染最后一个对话轮次；更早的轮次进 pending，等空闲分片前插（AC-1）。
 * busy 时最后一轮满足等待条件则带等待区（票 #790 AC-1）。 */
function startConversationBody(entry, turns, busy = false) {
  entry.turns = [];
  entry.busy = Boolean(busy);
  if (turns.length > 0) {
    const last = turns[turns.length - 1];
    insertConversationTurn(entry, last, { waiting: shouldRenderTurnWaiting(last, busy) });
  }
  entry.pending = turns.slice(0, Math.max(0, turns.length - 1));
  entry.backfillScheduled = false;
  entry.backfillHalted = false;
  entry.backfillStopAt = BACKFILL_ONDEMAND_MIN_TURNS;
}

/** 把 pending 里最靠近已渲染内容的那一轮前插进来（不含布局读取）。
 * 高度测量与 scrollTop 补偿由分片调度合并做（每片一次，票 #165 AC-2）。 */
function insertPendingTurn(entry) {
  const turn = entry.pending.pop();
  if (!turn) return false;
  insertConversationTurn(entry, turn, { prepend: true });
  return true;
}

/**
 * 挂载文档级「用户操作」监听（票 #165 AC-1）：滚动 / 点击 / 输入都算操作，
 * 回填分片在操作后的静默期内暂停。向上滚动还会恢复「按需暂停」的回填（AC-3）。
 * 测试垫片 / 老浏览器没有 addEventListener 时静默跳过（不让路，也不影响功能）。
 */
function installBackfillYieldMonitor() {
  if (BACKFILL_INTERACTION.watched) return;
  if (typeof document?.addEventListener !== "function") return;
  BACKFILL_INTERACTION.watched = true;
  const mark = () => { BACKFILL_INTERACTION.at = conversationNow(); };
  for (const type of ["pointerdown", "keydown", "input"]) {
    document.addEventListener(type, mark, { capture: true, passive: true });
  }
  document.addEventListener("scroll", (event) => {
    // 回填前插的 scrollTop 补偿也会触发 scroll 事件：消费掉这个标记，不算用户操作。
    if (BACKFILL_INTERACTION.autoScroll) { BACKFILL_INTERACTION.autoScroll = false; return; }
    mark();
    const top = event?.target?.scrollTop;
    // 向上滚动（scrollTop 变小；第一次事件方向未知，按「有意看更早内容」处理）→ 恢复按需回填。
    const upward = typeof top === "number"
      && (BACKFILL_INTERACTION.lastScrollTop === null || top < BACKFILL_INTERACTION.lastScrollTop);
    if (typeof top === "number") BACKFILL_INTERACTION.lastScrollTop = top;
    if (upward) resumeHaltedBackfill();
  }, { capture: true, passive: true });
}

/** 解除「按需暂停」（票 #165 AC-3）：用户向上滚动后继续回填，并放宽一次停止线。 */
function resumeHaltedBackfill() {
  for (const [key, entry] of conversationRenderCache) {
    if (!entry.backfillHalted) continue;
    entry.backfillHalted = false;
    entry.backfillStopAt += BACKFILL_ONDEMAND_MIN_TURNS;
    scheduleConversationBackfill(key);
  }
}

/**
 * 空闲时段分片前插（AC-1/AC-3，票 #165 让路）：
 * - 每片最多干 BACKFILL_SLICE_BUDGET_MS，剩的留给下一片；
 * - 用户刚滚动 / 输入 / 点击过：这一片不插，静默期过了再继续（AC-1）；
 * - 一片里只在插入前 / 插入后各读一次布局（合并成一次测量对），
 *   插入后的那次读取是本片唯一的强制回流（AC-2，#165）；
 * - 用户不向上滚动时，回填到 BACKFILL_ONDEMAND_MIN_TURNS 轮就按需暂停，
 *   向上滚动后继续（AC-3，#165）。
 * 每片都重新读缓存：切换会话 / 重建正文后，旧的那份 pending 就不再继续插了。
 */
function scheduleConversationBackfill(convKey) {
  const cache = conversationRenderCache.get(convKey);
  if (!cache || !cache.pending?.length || cache.backfillScheduled) return;
  cache.backfillScheduled = true;
  installBackfillYieldMonitor();
  const run = (deadline) => {
    const entry = conversationRenderCache.get(convKey);
    if (!entry || entry !== cache) return; // 已被替换 / 回收
    if (entry.backfillScheduled !== true) return; // 让路等待期间被新调度接管，本链让位
    if (entry.body.dataset.convId !== convKey) return;
    if (!entry.pending?.length || entry.backfillHalted) { entry.backfillScheduled = false; return; }
    // 用户刚操作过：让路。保持已排程标记，静默期过后从同一个回调重试，不产生第二条链。
    const waitMs = BACKFILL_YIELD_QUIET_MS - (conversationNow() - BACKFILL_INTERACTION.at);
    if (waitMs > 0) {
      if (typeof setTimeout === "function") setTimeout(() => run(undefined), waitMs);
      return;
    }
    entry.backfillScheduled = false;
    const startedAt = conversationNow();
    conversationPerfMark("conversation-backfill:chunk-start");
    const body = entry.body;
    const mounted = body.parentElement !== null;
    // 合并布局测量①：插入前读一次（此时布局是干净的，不产生强制回流）。
    const topBefore = mounted ? body.scrollTop : 0;
    const heightBefore = mounted ? body.scrollHeight : 0;
    let inserted = 0;
    while (entry.pending.length > 0) {
      if (inserted > 0) {
        const remaining = typeof deadline?.timeRemaining === "function"
          ? Math.min(deadline.timeRemaining(), BACKFILL_SLICE_BUDGET_MS - (conversationNow() - startedAt))
          : BACKFILL_SLICE_BUDGET_MS - (conversationNow() - startedAt);
        if (remaining <= 0) break;
        // 用户操作中：本片立即让路，剩下的留给下一片（AC-1，#165）。
        if (conversationNow() - BACKFILL_INTERACTION.at < BACKFILL_YIELD_QUIET_MS) break;
        // 按需（AC-3，#165）：已回填到停止线就停，等用户向上滚动再继续。
        if (entry.turns.length >= entry.backfillStopAt) break;
      }
      if (!insertPendingTurn(entry)) break;
      inserted += 1;
    }
    if (inserted > 0 && mounted) {
      // 合并布局测量②：插入后只读这一次 —— 本片由回填引起的唯一一次强制回流（AC-2，#165）。
      const grown = body.scrollHeight - heightBefore;
      if (grown > 0) {
        // 前插把内容整体往下推：把 scrollTop 补回同样多的像素，视线停在原处（AC-4）。
        BACKFILL_INTERACTION.autoScroll = true; // 这次补偿滚动触发的 scroll 事件不算用户操作
        body.scrollTop = topBefore + grown;
      }
    }
    conversationPerfMark("conversation-backfill:chunk-end");
    conversationPerfMeasure("conversation-backfill:chunk", "conversation-backfill:chunk-start", "conversation-backfill:chunk-end");
    if (entry.pending.length > 0) {
      if (entry.turns.length >= entry.backfillStopAt) {
        entry.backfillHalted = true; // 按需暂停：不再排片，等用户向上滚动恢复（AC-3）
      } else {
        scheduleConversationBackfill(convKey);
      }
    }
  };
  if (typeof requestIdleCallback === "function") requestIdleCallback(run, { timeout: BACKFILL_IDLE_TIMEOUT_MS });
  else setTimeout(() => run(undefined), 0);
}

/** 详情里当前最大的 entry id 作乐观基线：entry id 只增不减，比它大的都是发送后新到的内容。 */
function optimisticBaseline(detail) {
  let maxId = 0;
  for (const entry of detail?.entries ?? []) maxId = Math.max(maxId, Number(entry.id) || 0);
  return maxId;
}

/** 乐观占位的节点（票 #474 AC-1）：复用真实渲染的用户气泡与等待区视觉（#790 起同源）。 */
function buildOptimisticSendNodes(convKey, record) {
  const wrap = el("div", "conversation-user-wrap");
  const bubble = el("div", "conversation-user");
  bubble.appendChild(markdownBlock(record.text));
  if (record.attachments.length > 0) {
    bubble.appendChild(renderAttachmentList(record.attachments, convKey));
  }
  wrap.appendChild(bubble);
  return [wrap, buildWaitingResponseBlock()];
}

/**
 * 乐观发送（票 #474 AC-1）：同步在当前挂载的会话正文尾部插入用户气泡 +
 * 「正在等待响应」占位，不等 SSE / 详情刷新。只作用于当前正显示的会话
 * （AC-4）：正文没挂载（切走了）时不插，返回 null。
 * 返回的 record 交给 dropOptimisticSend 精确撤销（AC-3）。
 */
export function addOptimisticSend(convKey, { text, attachments = [] }) {
  const view = document.getElementById("view");
  const mounted = view?.querySelector?.(".view-body");
  const body = conversationRenderCache.get(convKey)?.body;
  if (!body || mounted !== body) return null;
  const record = { text, attachments, baselineMaxId: optimisticBaseline(conversationDetailCache.get(convKey)), nodes: [] };
  record.nodes = buildOptimisticSendNodes(convKey, record);
  for (const node of record.nodes) body.appendChild(node);
  const records = optimisticSends.get(convKey) ?? [];
  records.push(record);
  optimisticSends.set(convKey, records);
  return record;
}

/** 撤销一条乐观条目（票 #474 AC-3 发送失败）：只摘自己的节点，不动其它未到达的条目。 */
export function dropOptimisticSend(convKey, record) {
  const records = optimisticSends.get(convKey);
  if (!records || !record) return;
  const index = records.indexOf(record);
  if (index < 0) return;
  records.splice(index, 1);
  for (const node of record.nodes) node.remove();
  if (records.length === 0) optimisticSends.delete(convKey);
}

/** 与 conversationTurns 同口径：合成用户消息（「[Agent … 回复]」）不是用户发的。 */
function isSyntheticUserMsg(msg) {
  return msg.role === "user" && /^\[Agent .+ 回复\]/.test(messageText(msg).trim());
}

/** 服务端 entry 是否就是乐观条目对应的那条用户消息：id 超过基线，且附件 path / 文本命中。 */
function optimisticEntryMatches(entry, record) {
  if (record.attachments.length > 0) {
    const serverAttachments = entry.data?.attachments;
    if (Array.isArray(serverAttachments)
      && record.attachments.some((item) => serverAttachments.some((one) => one?.path === item.path))) return true;
  }
  return (entry.model ?? []).some((msg) => msg.role === "user"
    && !isSyntheticUserMsg(msg)
    && messageText(msg).trim() === record.text.trim());
}

/**
 * 详情渲染后对齐乐观层（票 #790 AC-3，自票 #474 收缩）：
 * 服务器已回显用户消息（基线之后的 entry 命中）时，乐观气泡与乐观占位**一起**移除——
 * 等待指示由轮次渲染接管（见 shouldRenderTurnWaiting），乐观层只覆盖
 * 「点发送 → 服务器回显」窗口。发送失败撤销（dropOptimisticSend，#474 AC-3）不变。
 */
function syncOptimisticSends(convKey, detail) {
  const records = optimisticSends.get(convKey);
  if (!records || records.length === 0) return;
  const remaining = [];
  for (const record of records) {
    const echoed = (detail?.entries ?? []).some((entry) => (Number(entry.id) || 0) > record.baselineMaxId
      && optimisticEntryMatches(entry, record));
    if (echoed) {
      for (const node of record.nodes) node.remove();
    } else {
      remaining.push(record);
    }
  }
  if (remaining.length === 0) optimisticSends.delete(convKey);
  else optimisticSends.set(convKey, remaining);
}

/**
 * 构建/增量更新会话正文（P0-3）。
 * 返回 { body, rebuilt }：rebuilt=true 表示整体重建，需要恢复滚动位置；
 * rebuilt=false 表示在已有 DOM 上做了增量 patch，滚动位置天然保持。
 */
export function renderConversationBody(convKey, detail, { busy = false } = {}) {
  const turns = conversationTurns(detail.entries ?? []);
  const view = document.getElementById("view");
  const mounted = view.querySelector(".view-body");
  const cache = conversationRenderCache.get(convKey);
  conversationPerfMark("conversation-render:start");

  // 首次渲染 / 切换会话：整体重建（首帧只画最后一个轮次，其余分片前插）。
  if (!cache || mounted !== cache.body || mounted.dataset.convId !== convKey) {
    const body = prepareConversationBody(convKey, detail);
    const entry = { body, turns: [], pending: [], backfillScheduled: false, backfillHalted: false, backfillStopAt: BACKFILL_ONDEMAND_MIN_TURNS };
    startConversationBody(entry, turns, busy);
    conversationRenderCache.set(convKey, entry);
    pruneConversationRenderCache(convKey);
    conversationPerfMark("conversation-render:first-frame");
    conversationPerfMeasure("conversation-render:first-frame", "conversation-render:start", "conversation-render:first-frame");
    if (entry.pending.length > 0) scheduleConversationBackfill(convKey);
    syncOptimisticSends(convKey, detail);
    return { body, rebuilt: true };
  }

  const { body, turns: cached } = cache;
  // 最近一次已知的会话 busy 状态（loadOlderIntoView 前插时沿用，避免误撤等待区）。
  cache.busy = Boolean(busy);
  // 对齐：已渲染的轮次是 turns 的一个连续片段（前面可能还有没插完的更早轮次，后面可能追加了新轮次）。
  const anchor = locateRenderedTurns(turns, cached);
  if (!anchor) {
    // 结构变了（入口被替换 / 减少）：复用同一个 body 节点整段重建（节点还挂在视图里），
    // 首帧同样只画最后一个轮次。
    body.replaceChildren();
    startConversationBody(cache, turns, busy);
    mountOlderEntryButton(body, convKey, Boolean(detail.hasOlder));
    conversationPerfMark("conversation-render:first-frame");
    conversationPerfMeasure("conversation-render:first-frame", "conversation-render:start", "conversation-render:first-frame");
    if (cache.pending.length > 0) scheduleConversationBackfill(convKey);
    syncOptimisticSends(convKey, detail);
    return { body, rebuilt: true };
  }
  const { lastIdx, matched } = anchor;

  // 已渲染片段之前的轮次都是「更早的」→ 进 pending，由空闲分片前插。
  // 前插的锚点变了（翻到更早一页 / 首个轮次被并入更早的一轮）时，前缀会自然变长。
  cache.pending = lastIdx - matched + 1 > 0 ? turns.slice(0, lastIdx - matched + 1) : [];

  // 对齐不上的已渲染前缀（例如翻页后首个轮次并入了它的更早一轮）：把它的节点摘掉，
  // 交给 pending 用新的轮次结构重画；已对齐的那段（matched 个）保留不动。
  if (matched < cached.length) {
    const stale = cached.slice(0, cached.length - matched);
    for (const record of stale) for (const node of record.nodes) node.remove();
    cached.splice(0, cached.length - matched);
  }

  // entry 是 append-only，已完成的 turn 不会变，只有最后一个 turn 仍在写入，
  // 因此只需比对最后一个已缓存 turn 的内容指纹。
  const cachedLast = cached.length - 1;
  if (cachedLast >= 0) {
    const lastTurn = turns[lastIdx];
    // 只有 turns 的最后一轮才可能是「最后一个已渲染轮次」（#790 AC-4）：
    // 其后又追加了新轮次时，旧末轮的等待区要撤掉。
    const waiting = lastIdx === turns.length - 1 && shouldRenderTurnWaiting(lastTurn, busy);
    const id = turnIdentity(lastTurn);
    // 等待区可见性参与比对：busy 跃迁（如运行失败 / 中止、无 answer 的终局，#562）
    // 时轮次内容没变，也要重画——该亮的亮、该撤的撤，不误亮也不残留。
    if (cached[cachedLast].sig !== id.sig || Boolean(cached[cachedLast].waiting) !== waiting) {
      // 一个 turn 可能产出多个兄弟节点（用户气泡 + 回复区），
      // replaceChild 不能直接传 DocumentFragment，否则会错位。
      const oldNodes = cached[cachedLast].nodes;
      // 替换节点会丢掉「用户是否手动上翻」的状态，先记下来再迁移过去。
      const stickState = firstProcessList(oldNodes)?.dataset.stick;
      // convKey 传进渲染（#272）：展开状态按「会话 id + entry id + 步骤序号」记忆，
      // 重建后的节点从 processOpenMemory 恢复开合状态。
      const fragment = renderConversationTurn(lastTurn, convKey, { waiting });
      const newNodes = [...fragment.childNodes];
      const parent = oldNodes[0]?.parentNode;
      if (parent) {
        const anchor = oldNodes[0];
        for (const node of newNodes) parent.insertBefore(node, anchor);
        for (const node of oldNodes) node.remove();
      }
      const newList = firstProcessList(newNodes);
      if (newList && stickState === "0") newList.dataset.stick = "0";
      // 按钮显隐跟迁移后的 stick 状态对齐（#272）。
      syncProcessFollowButton(newList);
      cached[cachedLast].nodes = newNodes;
      cached[cachedLast].sig = id.sig;
      cached[cachedLast].waiting = waiting;
    }
  }
  // 追加新增的 turn（已渲染片段的末尾之后都是新的）。
  for (let i = lastIdx + 1; i < turns.length; i += 1) {
    insertConversationTurn(cache, turns[i], { waiting: i === turns.length - 1 && shouldRenderTurnWaiting(turns[i], busy) });
  }
  mountOlderEntryButton(body, convKey, Boolean(detail.hasOlder));
  if (cache.pending.length > 0) scheduleConversationBackfill(convKey);
  syncOptimisticSends(convKey, detail);
  return { body, rebuilt: false };
}

/** 会话渲染缓存只保留最近打开的若干个会话，避免长时间使用后内存无限增长。 */
function pruneConversationRenderCache(currentKey) {
  const limit = 12;
  if (conversationRenderCache.size <= limit) return;
  for (const [key, value] of [...conversationRenderCache]) {
    if (conversationRenderCache.size <= limit) break;
    if (key === currentKey) continue;
    if (value.body.parentElement) continue; // 仍在视图里，不能回收
    conversationRenderCache.delete(key);
  }
}
