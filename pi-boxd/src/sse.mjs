// SSE 长连接加固：心跳 / 错误降级 / 失败自断 / 按协商压缩。
import { createGzip, constants as zlibConstants } from "node:zlib";
import { acceptsGzip } from "./compress.mjs";
//
// 背景：pi-durable-web 内建的 /api/events 只在快照变化时写数据，没有心跳，
// 快照抛错时写 `event: error`。这三种情况都会让连接「看起来还活着、其实已经死了」：
//   1) TCP 半开（NAT / 反向代理静默丢弃）—— 永远不再有字节，前端 readyState 仍是 OPEN；
//   2) getSnapshot 持续抛错 —— 只剩 event: error，再没有 data；
//   3) 解析失败 —— 浏览器 fail the connection，但前端不知道要重建。
// 用户看到的就是「页面不动了，刷新才有结果」。
//
// 这里用项目已有的「接管 request 处理器」模式（同 static.mjs / auth.mjs），
// 不改 node_modules：先摘掉原 handler，命中 /api/events 自己处理，其余原样转交。
// 快照 tick 节奏（票 #132）：1s。旧值 300ms 让每个 tick 的一次全量快照（scanAllConversations +
// 每会话 3 次 snapshot）与保存路径抢同一个事件循环，把保存请求拖慢；降到 1s 仍保持「变化才推」的语义。
// 心跳 / 错误提示间隔与节奏无关，保持不变。
const SNAPSHOT_TICK_MS = 1000;
const HEARTBEAT_MS = 15000;
const ERROR_NOTICE_GAP_MS = 5000;
const MAX_FAIL_STREAK = 5;
/** 客户端回报的静态块版本（sv= 查询参数）长度上限，超过视为无效。 */
const MAX_SV_CHARS = 2048;

// 心跳帧（票 #163，spec #162 心跳语义）：从 SSE 注释行改为**具名事件帧**。
// 帧格式（后续增量推送 / 压缩 / 瘦身票的接口约定，命名与语义冻结）：
//   event: heartbeat\n
//   data: {"t":<服务端写帧时刻，Unix ms>}\n
// 事件名 `heartbeat` 与数据帧（未指定事件名，走 message）不同：
//   - 客户端显式 addEventListener("heartbeat") 即可刷新「最后一次收到事件流数据的时间」；
//   - 不认识的旧客户端：EventSource 只为未指定事件名的帧派发 message，具名帧既不进
//     onmessage 也不进 onerror —— 不触发通用消息处理、不解析失败、不重连（AC-5）。
// 注释行（`: connected` / `: snapshot-error`）继续保留，但只承担连接建立痕迹与中间
// 代理保活，不再承载任何客户端语义（AC-1）。
export const HEARTBEAT_EVENT = "heartbeat";

/** 构造一帧心跳（具名事件帧）。now 仅供测试注入，生产用 Date.now()。 */
export function heartbeatFrame(now = Date.now()) {
  return `event: ${HEARTBEAT_EVENT}\ndata: {"t":${Number(now)}}\n\n`;
}

/** 解析客户端回报的已持有静态块版本（{ [块名]: 版本号 }）；缺失/非法一律当“什么都没持有”。 */
export function readClientStaticVersions(url) {
  try {
    const parsed = new URL(url ?? "/", "http://localhost");
    const sv = parsed.searchParams.get("sv");
    if (!sv || sv.length > MAX_SV_CHARS) return {};
    const obj = JSON.parse(sv);
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return {};
    const out = {};
    for (const [name, version] of Object.entries(obj)) {
      if (typeof version === "string") out[name] = version;
    }
    return out;
  } catch {
    return {};
  }
}
// ── 会话集合增量推送（票 #164，spec #162 增量推送）──
// 客户端在 SSE URL 上带 delta=2 回报「我会合并增量帧」；服务端才走差量通道。
// 不带 delta= 的旧客户端（#164 之前的 web/app.js）永远只收到旧格式全量帧，
// 不会收到任何新格式字节（AC-6 兼容分支：靠能力协商，而不是靠客户端容错）。
export const DELTA_VERSION = 2;

/** 解析客户端回报的增量能力（delta= 查询参数）；>= DELTA_VERSION 才启用差量推送。 */
export function readDeltaCapability(url) {
  try {
    const parsed = new URL(url ?? "/", "http://localhost");
    const v = Number(parsed.searchParams.get("delta"));
    return Number.isInteger(v) && v >= DELTA_VERSION;
  } catch {
    return false;
  }
}

/**
 * 每连接差量基线的内存上限（票 #164 AC-4，计算口径；票 #226 措辞修正）：
 *   - 基线内容 = 该连接「最后一次推给客户端的完整 dynamic 快照对象」一份；
 *   - 度量基准 = dynamic 快照的序列化字节数（JSON.stringify 结果长度）——上限判定
 *     比较的是 dynamicJson.length，不是对象图实测内存；
 *   - 驻留形态 = 对象（deltaBaseline 直接持有该快照对象，非字符串）。对象图的
 *     实际内存通常为数倍于 JSON 字符串长度（对象头/属性槽/字符串副本），因此本
 *     上限是按序列化口径的预算而非精确的堆内存度量；按经验系数 2~4× 折算，
 *     单连接实际驻留预算 ≈ min(dynamic 快照序列化字节数, 本上限) × (2~4)；
 *   - 总驻留预算 ≈ 连接数 × min(dynamic 快照序列化字节数, 本上限)（序列化口径）；
 *   - 快照超过本上限时丢弃基线（=null），该连接退回旧的全量推送模式，
 *     内存回落到改造前已有的 lastJson 字符串一份，不随会话数增长而无限增长。
 * 8MB 口径：现网整包约 437KB（spec #162 实测），留 ~18× 余量；超限说明快照
 * 已经异常膨胀，此时全量推送本身也不可持续，应优先排查快照体积而非撑大基线。
 */
export const MAX_DELTA_BASELINE_BYTES = 8 * 1024 * 1024;

/** 会话数组按 id（字符串化）配对求差量：added=新增（整对象）、changed=字段变化（整对象）、removed=被删 id 列表。
 *  会话摘要本身不做字段级 diff（字段瘦身是另一票 #165 的范围）：一个会话任一字段变化就整条进 changed。 */
export function computeConversationsDelta(prevList, nextList) {
  const prevById = new Map();
  for (const c of Array.isArray(prevList) ? prevList : []) {
    if (c && typeof c === "object" && c.id !== undefined) prevById.set(String(c.id), c);
  }
  const nextById = new Map();
  for (const c of Array.isArray(nextList) ? nextList : []) {
    if (c && typeof c === "object" && c.id !== undefined) nextById.set(String(c.id), c);
  }
  const added = [];
  const changed = [];
  for (const [id, c] of nextById) {
    const p = prevById.get(id);
    if (!p) added.push(c);
    else if (JSON.stringify(p) !== JSON.stringify(c)) changed.push(c);
  }
  const removed = [];
  for (const id of prevById.keys()) {
    if (!nextById.has(id)) removed.push(id);
  }
  return { added, changed, removed };
}

/**
 * 计算两个 dynamic 快照之间的差量帧（票 #164）：
 *   { delta: 2, conv?: { added, changed, removed }, fields?: { 键: 新值 }, removedFields?: [键] }
 *   - conversations 走会话集合差量（computeConversationsDelta）；
 *   - 其它 dynamic 顶层键按「整键值变化才推」：变了进 fields，消失进 removedFields；
 *   - 空段落省略，帧尽量小。
 * 返回 null 表示无法安全差量（任一侧会话缺 id、或本轮根本没有变化），调用方退回全量帧。
 */
export function computeDynamicDelta(prev, next) {
  const prevList = Array.isArray(prev?.conversations) ? prev.conversations : [];
  const nextList = Array.isArray(next?.conversations) ? next.conversations : [];
  // 安全护栏：任何一侧存在无 id 的会话条目就无法按 key 配对，宁走全量。
  const hasId = (list) => list.every((c) => c && typeof c === "object" && c.id !== undefined);
  if (!hasId(prevList) || !hasId(nextList)) return null;
  const conv = computeConversationsDelta(prevList, nextList);
  const fields = {};
  const removedFields = [];
  for (const [k, v] of Object.entries(next ?? {})) {
    if (k === "conversations") continue;
    // 票 #226：Object.hasOwn 只查自有属性，避免 `in` 命中原型链上的同名属性。
    if (!Object.hasOwn(prev ?? {}, k)) fields[k] = v;
    else if (JSON.stringify(prev[k]) !== JSON.stringify(v)) fields[k] = v;
  }
  for (const k of Object.keys(prev ?? {})) {
    if (k === "conversations") continue;
    if (!Object.hasOwn(next ?? {}, k)) removedFields.push(k);
  }
  const convChanged = conv.added.length > 0 || conv.changed.length > 0 || conv.removed.length > 0;
  if (!convChanged && Object.keys(fields).length === 0 && removedFields.length === 0) return null;
  const delta = { delta: DELTA_VERSION };
  if (convChanged) delta.conv = conv;
  if (Object.keys(fields).length > 0) delta.fields = fields;
  if (removedFields.length > 0) delta.removedFields = removedFields;
  return delta;
}

/** 允许测试注入更快的心跳/快照节奏，生产用默认值。 */
function timingOf(options = {}) {
  return {
    tickMs: Number(options.tickMs ?? SNAPSHOT_TICK_MS),
    heartbeatMs: Number(options.heartbeatMs ?? HEARTBEAT_MS),
    errorNoticeGapMs: Number(options.errorNoticeGapMs ?? ERROR_NOTICE_GAP_MS),
    maxFailStreak: Number(options.maxFailStreak ?? MAX_FAIL_STREAK),
  };
}

/** 未注入时的快照 tick / 心跳间隔（ms）。给测试与排查一处可见的默认值出口（票 #132）。 */
export function defaultSseTiming() {
  return timingOf();
}

/**
 * @param {import("node:http").Server} server
 * @param {{
 *   getSnapshot?: () => Promise<unknown>,
 *   // 动静分离模式（票 #57）：返回 { dynamic, static: { blocks, versions } }。
 *   // 提供时每个连接只推 dynamic 变化 + 客户端未持有的静态块（按 sv= 回报的版本）。
 *   getSnapshotParts?: () => Promise<{ dynamic: object, static: { blocks: Record<string, object>, versions: Record<string, string> } }>,
 * }} options
 */
export function installSseHeartbeat(server, { getSnapshot, getSnapshotParts, ...rest }) {
  const timing = timingOf(rest);
  const partsMode = typeof getSnapshotParts === "function";
  const handlers = server.listeners("request");
  server.removeAllListeners("request");
  server.on("request", (req, res) => {
    let pathname = "";
    try {
      pathname = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`).pathname;
    } catch {
      pathname = "";
    }
    if (req.method === "GET" && pathname === "/api/events") {
      openEventStream(req, res);
      return;
    }
    for (const handler of handlers) handler.call(server, req, res);
  });
  return server;

  function openEventStream(req, res) {
    // 事件流压缩协商（票 #166）：compress.mjs 的通用压缩层刻意排除 SSE（整响应缓冲
    // 会毁掉实时性），所以压缩在这里做：zlib 流式压缩 + 每帧 Z_SYNC_FLUSH，
    // 数据帧到达即刷出字节、客户端立即可解码（AC-2），不整段缓冲。
    // 协商不成立（客户端未声明 gzip）→ 原样明文，行为与从前完全一致。
    const gz = acceptsGzip(req.headers?.["accept-encoding"]) ? createGzip() : null;
    if (gz) {
      gz.on("data", (chunk) => {
        try {
          res.write(chunk);
        } catch {
          stop();
        }
      });
      gz.on("error", () => stop());
    }
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      // no-transform：别让中间层再改编码（源站已按协商压好，代理不该动）
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      // nginx（DSM 反向代理）见到这个头就不做响应缓冲
      "X-Accel-Buffering": "no",
      // 压缩成立时才补的两个头（AC-1/AC-4）：编码声明 + 按 Accept-Encoding 分桶。
      ...(gz ? { "Content-Encoding": "gzip", Vary: "Accept-Encoding" } : {}),
    });
    let closed = false;
    let lastJson = "";
    let failStreak = 0;
    let lastErrorNotice = 0;
    // 动静分离模式：本连接已经推出去的静态块版本基线（初值 = 客户端 sv= 回报的持有版本）。
    // 每个连接独立一份：一个客户端收过的块不影响其它客户端的基线。
    const heldStatic = partsMode ? readClientStaticVersions(req.url) : null;
    // 增量通道（票 #164）：客户端带 delta=2 才启用。基线 = 最后一次推出去的完整
    // dynamic 快照对象；null = 尚未建立（首推走全量）或因超限/异常放弃（此后一直全量）。
    // 内存上限口径见 MAX_DELTA_BASELINE_BYTES 注释（AC-4）。
    const deltaCapable = partsMode && readDeltaCapability(req.url);
    let deltaBaseline = null;

    const stop = () => {
      if (closed) return;
      closed = true;
      clearInterval(tick);
      clearInterval(beat);
      // 收尾 best-effort：把 deflate 尾部刷完再关连接；连接已在关，丢尾字节无妨——
      // 客户端（EventSource）会重连并重新走一次协商。
      try {
        gz?.end();
      } catch {
        // 判据：压缩流已终止（重复 stop/流异常）→ 连接本就在关，丢尾字节无妨。
      }
      try {
        res.end();
      } catch {
        // 判据：连接已断（客户端先关，EPIPE）→ 无法再收尾，忽略。
      }
    };
    const write = (chunk) => {
      if (closed) return false;
      try {
        if (gz) {
          gz.write(chunk);
          // Z_SYNC_FLUSH（非终止刷新）：本帧字节立刻过网，不等 deflate 窗口攒满（AC-2）。
          gz.flush(zlibConstants.Z_SYNC_FLUSH);
        } else {
          res.write(chunk);
        }
        return true;
      } catch {
        stop();
        return false;
      }
    };

    const tick = setInterval(async () => {
      if (closed) return;
      let payloadJson = null;
      try {
        if (partsMode) {
          // 动静分离：dynamic 变化照推（AC-5）；静态块只推客户端未持有的（AC-2）。
          const parts = await getSnapshotParts();
          const dynamic = parts?.dynamic ?? null;
          const dynamicJson = JSON.stringify(dynamic);
          const dynamicChanged = dynamicJson !== lastJson;
          const changed = Object.entries(parts?.static?.versions ?? {})
            .filter(([name, version]) => heldStatic[name] !== version);
          if (dynamicChanged) lastJson = dynamicJson;
          if (!dynamicChanged && changed.length === 0) {
            failStreak = 0;
            return;
          }
          const staticPart = {};
          if (changed.length > 0) {
            for (const [name, version] of changed) {
              staticPart[name] = { version, data: parts.static.blocks[name] };
              heldStatic[name] = version;
            }
          }
          // 票 #164：能力协商成立且有基线时先算差量帧；差量帧必须比全量帧小才发，
          // 否则（大重组/基线不可用/首推）退回旧格式全量帧并重建基线。
          const hasStatic = Object.keys(staticPart).length > 0;
          if (deltaCapable && dynamicChanged && deltaBaseline !== null) {
            const delta = computeDynamicDelta(deltaBaseline, dynamic);
            if (delta) {
              if (hasStatic) delta.static = staticPart;
              const deltaJson = JSON.stringify(delta);
              // lastJson 在本 tick 已更新为当前 dynamic 的序列化字节数（全量帧大小）；
              // 差量帧比全量帧小才发，避免「差量帧 ≈ 全量帧」的负优化；
              // 两者相当或更大（大重组）时退回全量帧并重建基线。
              if (deltaJson.length < lastJson.length) {
                payloadJson = deltaJson;
                deltaBaseline = dynamic;
              }
            }
          }
          // 全量帧（旧格式，首推 / 基线不可用 / 差量不划算）。
          if (payloadJson === null) {
            const payload = {};
            if (dynamicChanged) payload.dynamic = dynamic;
            if (hasStatic) payload.static = staticPart;
            payloadJson = JSON.stringify(payload);
            // 基线重建：dynamic 变化过才重建（静态块单独变化不动基线）；
            // 超过内存上限则放弃基线（AC-4），该连接退回纯全量模式。
            if (deltaCapable && dynamicChanged) {
              deltaBaseline = dynamicJson.length > MAX_DELTA_BASELINE_BYTES ? null : dynamic;
            }
          }
        } else {
          const snapshot = await getSnapshot();
          const json = JSON.stringify(snapshot);
          if (json === lastJson) {
            failStreak = 0;
            return;
          }
          lastJson = json;
          payloadJson = json;
        }
      } catch (error) {
        failStreak += 1;
        const now = Date.now();
        // 注释行不触发前端任何事件，只是留个痕迹 + 让连接不空闲
        if (now - lastErrorNotice > timing.errorNoticeGapMs) {
          lastErrorNotice = now;
          write(`: snapshot-error ${String(error?.message ?? error).slice(0, 200)}\n\n`);
        }
        // 一直拿不到快照：断开，让客户端重连一次拿干净状态；
        // 抱着一条永远推不出数据的连接对双方都是浪费。
        if (failStreak >= timing.maxFailStreak) stop();
        return;
      }
      if (closed) return;
      failStreak = 0;
      write(`data: ${payloadJson}\n\n`);
    }, timing.tickMs);

    // 心跳：具名事件帧（票 #163）。真实半开的连接会在写入时暴露出来，顺便让反代不判定空闲；
    // 前端认它为「连接健康」信号，安静期（只有心跳、没有数据变化）不再被看门狗判死。
    const beat = setInterval(() => write(heartbeatFrame()), timing.heartbeatMs);

    write(": connected\n\n");
    req.on("close", stop);
    req.on("aborted", stop);
    res.on("close", stop);
    res.on("error", stop);
  }
}
