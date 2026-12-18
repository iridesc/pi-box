// API 响应压缩层（票 #128）：按 Accept-Encoding 对 JSON / 文本响应做 gzip。
//
// 为什么是「统一的一层」而不是各 handler 自己压：
//   - API 的 JSON 响应动辄几十 KB（/api/state、会话详情、MCP 配置……），慢网下传输时间全耗在
//     未压缩的文本上；而 handler 有 70+ 个，逐个手写必然漏，改口径也要改几十处；
//   - 静态资源已经有自己的 gzip 层（static.mjs 在更外层，直接命中就结束请求），这里只负责
//     「穿过静态层之后的 API / 报告文本响应」，两层不打架；
//   - SSE（/api/events）必须排除：事件流一被缓冲就失去实时性，而且它有自己的
//     Cache-Control: no-transform 契约（见 sse.mjs）。
//
// 实现方式是包一层 res，不改任何 handler：handler 照常 writeHead / write / end，
// 我们在 writeHead 那一刻看「状态码 + Content-Type + Accept-Encoding」决定要不要接管，
// 接管后把 body 攒到 end 再一次性 gzip 写出（API 的 JSON 本来就是一次性拼好的，
// 不需要流式压缩；只有接管之后才会缓冲，不接管的响应零延迟）。
//
// 几个刻意的保守选择：
//   - 响应已经带 Content-Encoding（别处压过了）就不再压；
//   - 204/205/206/304 不碰（无 body 或 Range 分片，Content-Length 语义特殊）；
//   - 文件下载 / 流式响应不碰：带 Content-Disposition 或 Accept-Ranges 的响应（典型是
//     /api/files/raw 的 sendProjectFile，靠 createReadStream().pipe(res) 边读边发，且 Range
//     seek 依赖字节偏移）一律不接管——接管就得把整份文件攒进内存再 gzip，大文件直接把内存
//     打爆，还会改掉下载的流式语义；
//   - Content-Length 重算（压完体积变了），Vary 合并上 Accept-Encoding（handler 自己写的
//     Vary 原样保留，不覆盖）；
//   - 阈值（默认 1024 字节，可配置）以下不压，与 static.mjs 口径一致。
import { gzipSync } from "node:zlib";

/** 默认压缩阈值（字节）：小于它的响应不压（gzip 头 + CPU 不划算），与 static.mjs 口径一致。 */
export const DEFAULT_MIN_COMPRESS_BYTES = 1024;

/** 可压缩的媒体类型（按媒体类型匹配，忽略 charset 等参数）。 */
const COMPRESSIBLE_TYPES = new Set([
  "application/json",
  "text/plain",
  "text/html",
  "text/markdown",
  "text/csv",
  "text/javascript",
  "application/javascript",
  "application/xml",
  "image/svg+xml",
]);

/** 这些状态码不会也不该带压缩 body（无 body 或 Range 分片）。 */
const NO_BODY_STATUS = new Set([204, 205, 206, 304]);

/**
 * 带这两个响应头之一就说明是「文件下载 / 支持 Range 的资源」，不压缩。
 * 见文件头注释：这类响应是流式下发（createReadStream().pipe(res)），接管会整份缓冲。
 */
const STREAMING_HEADERS = ["content-disposition", "accept-ranges"];

/** 响应是否可压：媒体类型白名单 + 明确排除 SSE（事件流绝不能缓冲）。 */
export function isCompressibleType(contentType) {
  const raw = String(contentType ?? "").split(";")[0].trim().toLowerCase();
  if (!raw) return false;
  if (raw === "text/event-stream") return false;
  return COMPRESSIBLE_TYPES.has(raw);
}

/**
 * 客户端是否接受 gzip。
 * 按 RFC 9110 的 q 值规则判断：`gzip;q=0` 视为拒绝，`*` 兜底，`br;q=1, gzip;q=0.1` 仍接受。
 */
export function acceptsGzip(header) {
  const raw = String(header ?? "").toLowerCase();
  if (!raw.trim()) return false;
  let gzipQ = null;
  let starQ = null;
  for (const part of raw.split(",")) {
    const [name, ...params] = part.split(";").map((s) => s.trim());
    if (!name) continue;
    let q = 1;
    for (const param of params) {
      const match = /^q\s*=\s*([0-9.]+)$/.exec(param);
      if (match) {
        const parsed = Number(match[1]);
        q = Number.isFinite(parsed) ? parsed : 0;
      }
    }
    if (name === "gzip" || name === "x-gzip") gzipQ = q;
    else if (name === "*") starQ = q;
  }
  if (gzipQ !== null) return gzipQ > 0;
  return starQ !== null ? starQ > 0 : false;
}

/** 去掉 writeHead 头参数里的某个头（不改原对象，返回新副本）。 */
function stripHeader(headers, wanted) {
  if (!headers || typeof headers !== "object") return headers;
  const lower = wanted.toLowerCase();
  if (Array.isArray(headers)) {
    const out = [];
    for (let i = 0; i + 1 < headers.length; i += 2) {
      if (String(headers[i]).toLowerCase() !== lower) out.push(headers[i], headers[i + 1]);
    }
    return out;
  }
  return Object.fromEntries(Object.entries(headers).filter(([key]) => key.toLowerCase() !== lower));
}

/**
 * 把已有的 Vary 值合并成最终的 Vary 列表（去重、补上 Accept-Encoding）。
 *
 * 为什么不能直接 setHeader('Vary', …)：writeHead 的头参数会覆盖 setHeader（Node 文档
 * 「headers passed to writeHead take precedence」），handler 若在 writeHead 里写了
 * Vary: Origin，压完再 setHeader 会被旧值盖回去，Accept-Encoding 就丢了（AC-1）。所以
 * writeHead 里的 Vary 必须先摘出来，与 Accept-Encoding 去重合并后一起写回。
 */
function mergeVary(...sources) {
  const tokens = [];
  for (const source of sources) {
    const values = Array.isArray(source) ? source : [source];
    for (const value of values) {
      for (const token of String(value ?? "").split(",")) {
        const trimmed = token.trim();
        if (trimmed && !tokens.some((seen) => seen.toLowerCase() === trimmed.toLowerCase())) tokens.push(trimmed);
      }
    }
  }
  if (!tokens.some((seen) => seen.toLowerCase() === "accept-encoding")) tokens.push("Accept-Encoding");
  return tokens.join(", ");
}

/** 从 writeHead 的头参数里取一个头（兼容对象 / 扁平数组 / 大小写）。 */
function headerOf(headers, wanted) {
  if (!headers) return undefined;
  const lower = wanted.toLowerCase();
  if (Array.isArray(headers)) {
    for (let i = 0; i + 1 < headers.length; i += 2) {
      if (String(headers[i]).toLowerCase() === lower) return headers[i + 1];
    }
    return undefined;
  }
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) return value;
  }
  return undefined;
}

/**
 * 解析压缩阈值：优先级 参数 → 环境变量 → 默认值。
 * 0 = 不限（≥1 字节就压）；非法/负数一律回落到默认值。
 */
export function resolveCompressThreshold(value) {
  if (value === null || value === undefined || value === "") return DEFAULT_MIN_COMPRESS_BYTES;
  const rounded = Math.round(Number(value));
  if (!Number.isFinite(rounded) || rounded < 0) return DEFAULT_MIN_COMPRESS_BYTES;
  return rounded;
}

/** 压一坨字节：失败（极端异常的输入）返回 null，调用方原样回退为不压缩。 */
function gzipBody(buffer) {
  try {
    return gzipSync(buffer, { level: 6 });
  } catch {
    return null;
  }
}

/** 把 write / end 收到的 chunk 归一成 Buffer（字符串按 encoding 编码，Buffer 原样）。 */
function toBuffer(chunk, encoding) {
  if (chunk === undefined || chunk === null) return null;
  if (Buffer.isBuffer(chunk)) return chunk;
  if (chunk instanceof Uint8Array) return Buffer.from(chunk);
  return Buffer.from(String(chunk), typeof encoding === "string" ? encoding : "utf8");
}

/**
 * 给单个响应装上压缩能力（包一层 res 的 writeHead / write / end）。
 *
 * 约定：handler 照常写。「压不压」只能到 writeHead 那一刻才能定——只有那时才知道
 * Content-Type 与 status（handler 也可能用 setHeader 提前设头，这里一并读到）。
 * 接管后真正的 writeHead 推迟到 end：因为压完 Content-Length 会变，头必须最后发。
 */
export function wrapResponseForCompression(req, res, options = {}) {
  // 阈值通常在装配期就解析好传进来（guardCompression / installApiCompression）；
  // 单独调用本函数时兜底读一次 env，保证直接调用方的语义不变。
  const threshold = resolveCompressThreshold(
    options.threshold !== undefined ? options.threshold : process.env.PI_BOX_API_COMPRESS_MIN_BYTES,
  );
  const enabled = options.enabled !== false;
  const wantGzip = enabled && acceptsGzip(req?.headers?.["accept-encoding"]);

  /** null=decided 之前；false=不压（原样放行）；true=已接管（攒 body）。 */
  let taking = null;
  let statusCode = 200;
  /** 接管时暂存的 writeHead 头参数（去掉其中的 Content-Length / Vary），end 时原样重发。 */
  let headArgs = null;
  /** 接管时从 writeHead 头参数摘下来的 Vary 旧值（end 时与 Accept-Encoding 合并）。 */
  let takeVary = null;
  const chunks = [];

  const originalWriteHead = typeof res.writeHead === "function" ? res.writeHead.bind(res) : null;
  const originalWrite = typeof res.write === "function" ? res.write.bind(res) : null;
  const originalEnd = typeof res.end === "function" ? res.end.bind(res) : null;
  // 测试里的 mock res 只实现了 writeHead + end（见 route-guard / resilience 测试）。
  // 这种替身没有 Node 的隐式头 / setHeader，压缩根本无从谈起，直接原样放行。
  if (!originalWriteHead || !originalEnd || typeof res.setHeader !== "function") return res;

  const shouldTake = (status, type, existingEncoding, streaming) => {
    if (!wantGzip) return false;
    if (NO_BODY_STATUS.has(Number(status))) return false;
    if (existingEncoding) return false;
    if (streaming) return false;
    return isCompressibleType(type);
  };

  res.writeHead = function patchedWriteHead(status, ...rest) {
    // writeHead(headers) 重载：当作 200 + 头。Node 里极少见，防一手。
    if (typeof status === "object" && status !== null) {
      rest.unshift(status);
      status = 200;
    }
    statusCode = Number(status) || 200;
    const headers = rest.find((item) => item && typeof item === "object") ?? null;
    const contentType = headerOf(headers, "content-type") ?? res.getHeader?.("content-type") ?? null;
    const existingEncoding = headerOf(headers, "content-encoding") ?? res.getHeader?.("content-encoding") ?? null;
    // 流式下发（文件下载 / 支持 Range）一律不接管，见文件头注释。
    const streaming = STREAMING_HEADERS.some(
      (name) => (headerOf(headers, name) ?? res.getHeader?.(name)) != null,
    );
    taking = shouldTake(statusCode, contentType, existingEncoding, streaming);
    if (!taking) return originalWriteHead(statusCode, ...rest);
    // 接管：先不真发头（Content-Length 压完才准），end 时再发。
    // 显式 Content-Length 必须从暂存参数里剔掉：writeHead 里的头会覆盖 setHeader
    // （见 node 文档「headers passed to writeHead take precedence」），不剔的话
    // 压完改的 Content-Length 会被旧值盖回去，浏览器直接卡死等字节。
    // Vary 同理先摘出来（旧值暂存，end 时与 Accept-Encoding 合并）：留着它就会把压完
    // 补的 Vary: Accept-Encoding 盖回去，表现为响应缺 Vary: Accept-Encoding（AC-1）。
    takeVary = headerOf(headers, "vary") ?? null;
    headArgs = rest.map((item) => stripHeader(stripHeader(item, "content-length"), "vary"));
    return res;
  };

  res.write = function patchedWrite(chunk, encoding, callback) {
    if (taking !== true || !originalWrite) return originalWrite ? originalWrite(chunk, encoding, callback) : true;
    const buffer = toBuffer(chunk, encoding);
    if (buffer) chunks.push(buffer);
    const cb = typeof encoding === "function" ? encoding : callback;
    if (typeof cb === "function") setImmediate(cb);
    return true;
  };

  res.end = function patchedEnd(chunk, encoding, callback) {
    if (taking !== true) return originalEnd(chunk, encoding, callback);
    const finalChunk = typeof chunk === "function" ? undefined : chunk;
    const cb = typeof chunk === "function"
      ? chunk
      : typeof encoding === "function" ? encoding : callback;
    const buffer = toBuffer(finalChunk, typeof encoding === "string" ? encoding : undefined);
    if (buffer) chunks.push(buffer);
    const body = chunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(chunks);
    chunks.length = 0;

    const compressed = body.length < threshold ? null : gzipBody(body);
    if (compressed === null) {
      // 没跨过阈值（或压缩失败）：按原样写出，头照发。
      originalWriteHead(statusCode, ...(headArgs ?? []));
      headArgs = null;
      return originalEnd(body, cb);
    }
    // 压：补 Vary（同一 URL 对不同客户端编码不同，缓存层必须按它分桶）+ Content-Encoding，
    // 并重算 Content-Length。Vary 是「旧值 + Accept-Encoding」的合并，不是覆盖。
    res.setHeader?.("Vary", mergeVary(res.getHeader?.("vary"), takeVary));
    takeVary = null;
    res.setHeader?.("Content-Encoding", "gzip");
    res.setHeader?.("Content-Length", String(compressed.length));
    originalWriteHead(statusCode, ...(headArgs ?? []));
    headArgs = null;
    return originalEnd(compressed, cb);
  };

  return res;
}

/**
 * 包装一组路由：给每个 handler 的响应装上压缩（同 guardErrors / guardMaintenance 的外层包装写法）。
 * 不压的响应在 writeHead 那一刻就原样放行，零改动、零延迟。
 */
export function guardCompression(routes, options = {}) {
  // 装配期解析一次阈值（env 只读一次），不给每个请求重复读环境变量。
  const resolved = {
    ...options,
    threshold: resolveCompressThreshold(options.threshold ?? process.env.PI_BOX_API_COMPRESS_MIN_BYTES),
  };
  for (const [path, route] of Object.entries(routes)) {
    if (typeof route?.handler !== "function") continue;
    const original = route.handler;
    route.handler = async (req, res) => {
      wrapResponseForCompression(req, res, resolved);
      return original(req, res);
    };
  }
  return routes;
}

/**
 * 给整个 HTTP server 装一层响应压缩（与 static.mjs / sse.mjs 同一种「接管 request 处理器」写法）。
 *
 * 用途：`/api/state`、`/api/submit`、`/api/conversations` 这几个由 pi-durable-web 的
 * createWebServer 内置处理的路径不经过 extraRoutes，靠 server 层的这层包装才能压到；
 * 已经装了静态优化 / SSE 心跳的 server 也一样能叠加（它们不压 JSON 与 SSE，两者口径一致）。
 *
 * 装在哪一层？在认证**内侧**：认证 401 是短文本，没必要压；装在更外层的静态优化会
 * 直接命中文件后返回，根本不会走到这里，两层不会重复压。
 */
export function installApiCompression(server, options = {}) {
  // 装配期解析一次阈值（env 只读一次），不给每个请求重复读环境变量。
  const resolved = {
    ...options,
    threshold: resolveCompressThreshold(options.threshold ?? process.env.PI_BOX_API_COMPRESS_MIN_BYTES),
  };
  const handlers = server.listeners("request");
  server.removeAllListeners("request");
  server.on("request", (req, res) => {
    wrapResponseForCompression(req, res, resolved);
    for (const handler of handlers) handler.call(server, req, res);
  });
  return server;
}
