// API 响应压缩层单测（票 #128 的 AC-5：带 gzip / 不带 gzip / 小体量 / SSE 四种情况）。
//
// 这层是「统一的一层」：路由侧由 guardCompression 包住（buildExtraRoutes 里），
// server 侧由 installApiCompression 包住（/api/state 这类由 pi-durable-web 内置的路径）。
// 这里两种安装方式都覆盖。
import test from "node:test";
import assert from "node:assert/strict";
import { createServer, request as httpRequest } from "node:http";
import { gunzipSync } from "node:zlib";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acceptsGzip,
  guardCompression,
  installApiCompression,
  isCompressibleType,
  resolveCompressThreshold,
  wrapResponseForCompression,
} from "../src/compress.mjs";

// 进程级隔离 env（在任何动态 import 之前设好）：
// routes.mjs → io.mjs 在「首次 import」那一刻读 PI_BOX_MCP_CONFIG 固化 mcpPath，
// 之后改 env 不再生效（同 mcp-config-cache.test.mjs 的写法）。所以两个端到端用例
// 共用这一份一次性临时根目录（DATA_DIR / WORKSPACE / META_DIR / MCP_CONFIG），
// 不各写一套 env——否则后跑的用例会把 mcpPath 固化到前一个用例的临时目录里。
const ROOT = await mkdtemp(join(tmpdir(), "pibox-api-compress-"));
process.env.PI_BOXD_DATA_DIR = join(ROOT, "data");
process.env.PI_BOX_WORKSPACE = join(ROOT, "workspace");
process.env.PI_BOX_PROJECTS_DIR = process.env.PI_BOX_WORKSPACE;
process.env.PI_BOX_META_DIR = join(ROOT, "meta");
process.env.PI_BOX_MCP_CONFIG = join(ROOT, "mcp.json");
await mkdir(process.env.PI_BOXD_DATA_DIR, { recursive: true });
await mkdir(process.env.PI_BOX_WORKSPACE, { recursive: true });
await mkdir(process.env.PI_BOX_META_DIR, { recursive: true });
if (!process.env.PI_BOXD_DATA_DIR.startsWith(tmpdir())) {
  throw new Error("api-compress.test 的 DATA_DIR 未隔离（不在 tmpdir 下），拒绝执行");
}

/** 惰性加载路由表（buildExtraRoutes），放在隔离 env 设好之后。 */
const buildRoutes = () => import("../src/routes.mjs").then((m) => m.buildExtraRoutes);

/** 给本文件所有端到端用例共用的一份假 harness（不需要真存储）。 */
const fakeHarness = {
  async commit(fn) { return fn({ scanConversations: () => ({ items: [] }) }); },
  async snapshot() { return null; },
};

/** 用本文件共用的隔离路由表起一个 HTTP server（压缩层已由 buildExtraRoutes 装上）。 */
async function startRoutesServer() {
  const routes = (await buildRoutes())(fakeHarness, {}, null);
  const server = createServer((req, res) => {
    const pathname = new URL(req.url ?? "/", "http://x").pathname;
    const route = routes[pathname];
    if (!route) { res.writeHead(404); return res.end("nf"); }
    return route.handler(req, res);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

/** 起一个测试用 HTTP server：handler 由各用例给，外面套 installApiCompression。 */
async function listenWithCompression(handler, options = {}) {
  const server = createServer(handler);
  installApiCompression(server, options);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { server, base };
}

/**
 * 用 node:http 读原始响应：fetch（undici）会自动加 Accept-Encoding: gzip 并透明解压，
 * 那样既测不到「不带 Accept-Encoding」的分支，也看不到 Content-Encoding 与压缩字节。
 * conn: close → 每次新连接，避免 keep-alive 复用干扰。
 */
function rawGet(url, headers = {}) {
  const target = new URL(url);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: target.hostname,
        port: target.port,
        path: target.pathname + target.search,
        method: "GET",
        headers: { ...headers, Connection: "close" },
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          res.socket?.destroy?.();
          resolve({
            status: res.statusCode,
            headers: new Headers({ ...res.headers }),
            body: Buffer.concat(chunks),
          });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

/** rawGet 的返回差一个 res.status 的别名：统一成 { res: { status, headers }, body }。 */
async function get(url, headers = {}) {
  const { status, headers: resHeaders, body } = await rawGet(url, headers);
  return { res: { status, headers: resHeaders }, body };
}

const bigJson = JSON.stringify({ items: Array.from({ length: 200 }, (_, i) => ({ id: i, name: `会话 ${i}`, note: "x".repeat(20) })) });

function jsonHandler(payload) {
  return (req, res) => {
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(payload);
  };
}

// ── 纯函数小工具 ──────────────────────────────────────────────────────────

test("acceptsGzip：带 gzip / 不带 / q=0 / 通配符", () => {
  assert.equal(acceptsGzip("gzip"), true);
  assert.equal(acceptsGzip("gzip, deflate, br"), true);
  assert.equal(acceptsGzip("deflate, gzip;q=0.5"), true);
  assert.equal(acceptsGzip("br, *;q=0.1"), true);
  assert.equal(acceptsGzip("gzip;q=0"), false);
  assert.equal(acceptsGzip("deflate, br"), false);
  assert.equal(acceptsGzip(""), false);
  assert.equal(acceptsGzip(undefined), false);
});

test("isCompressibleType：JSON/文本可压，SSE 与图片不可压", () => {
  assert.equal(isCompressibleType("application/json"), true);
  assert.equal(isCompressibleType("application/json; charset=utf-8"), true);
  assert.equal(isCompressibleType("text/plain; charset=utf-8"), true);
  assert.equal(isCompressibleType("text/event-stream; charset=utf-8"), false);
  assert.equal(isCompressibleType("image/png"), false);
  assert.equal(isCompressibleType("application/octet-stream"), false);
  assert.equal(isCompressibleType(undefined), false);
});

test("resolveCompressThreshold：默认 1KB，可配置，非法值回落", () => {
  assert.equal(resolveCompressThreshold(undefined), 1024);
  assert.equal(resolveCompressThreshold(""), 1024);
  assert.equal(resolveCompressThreshold(0), 0);
  assert.equal(resolveCompressThreshold("2048"), 2048);
  assert.equal(resolveCompressThreshold("abc"), 1024);
  assert.equal(resolveCompressThreshold(-5), 1024);
});

// ── AC-1：带 gzip + 大响应 → Content-Encoding: gzip + Vary，解压后是合法 JSON ──

test("AC-1：Accept-Encoding: gzip 时大 JSON 被压缩，解压后仍是合法 JSON", async () => {
  const { server, base } = await listenWithCompression(jsonHandler(bigJson));
  try {
    const { res, body } = await get(`${base}/api/mcp`, { "Accept-Encoding": "gzip" });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-encoding"), "gzip");
    assert.match(res.headers.get("vary") ?? "", /Accept-Encoding/i);
    assert.equal(Number(res.headers.get("content-length")), body.length, "Content-Length 应是压完后的字节数");
    assert.ok(body.length < Buffer.byteLength(bigJson), "压缩后应更小");
    assert.deepEqual(JSON.parse(gunzipSync(body).toString("utf8")), JSON.parse(bigJson));
  } finally {
    server.close();
  }
});

test("AC-1：Content-Type 带 charset 时同样压缩（application/json; charset=utf-8）", async () => {
  const { server, base } = await listenWithCompression((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(bigJson);
  });
  try {
    const { res, body } = await get(`${base}/x`, { "Accept-Encoding": "gzip" });
    assert.equal(res.headers.get("content-encoding"), "gzip");
    assert.equal(JSON.parse(gunzipSync(body).toString("utf8")).items.length, 200);
  } finally {
    server.close();
  }
});

// ── AC-2：不带 gzip / 只带不支持编码 → 原样返回、无 Content-Encoding ─────────

test("AC-2：不带 Accept-Encoding 时原样返回，无 Content-Encoding", async () => {
  const { server, base } = await listenWithCompression(jsonHandler(bigJson));
  try {
    const { res, body } = await get(`${base}/api/mcp`);
    assert.equal(res.headers.get("content-encoding"), null);
    assert.equal(body.toString("utf8"), bigJson);
    assert.equal(res.headers.get("vary"), null, "不压就不必加 Vary");
  } finally {
    server.close();
  }
});

test("AC-2：只带不支持的编码（br / deflate）时原样返回", async () => {
  const { server, base } = await listenWithCompression(jsonHandler(bigJson));
  try {
    for (const enc of ["br", "deflate", "identity"]) {
      const { res, body } = await get(`${base}/api/mcp`, { "Accept-Encoding": enc });
      assert.equal(res.headers.get("content-encoding"), null, enc);
      assert.equal(body.toString("utf8"), bigJson, enc);
    }
  } finally {
    server.close();
  }
});

// ── AC-3：小于阈值不压缩（默认 1KB，可配置） ────────────────────────────

test("AC-3：响应体小于 1KB 时不压缩", async () => {
  const small = JSON.stringify({ ok: true, items: [] });
  assert.ok(Buffer.byteLength(small) < 1024);
  const { server, base } = await listenWithCompression(jsonHandler(small));
  try {
    const { res, body } = await get(`${base}/api/mcp`, { "Accept-Encoding": "gzip" });
    assert.equal(res.headers.get("content-encoding"), null);
    assert.equal(body.toString("utf8"), small);
  } finally {
    server.close();
  }
});

test("AC-3：阈值可配置（threshold=5 时小 JSON 也压；threshold=1e9 时大 JSON 不压）", async () => {
  // 注意：默认 threshold 参数在 listenWithCompression 里显式传入，不能传 undefined（会落回 env/默认）。
  const small = JSON.stringify({ ok: true });
  const low = await listenWithCompression(jsonHandler(small), { threshold: 5 });
  try {
    const { res, body } = await get(`${low.base}/api/mcp`, { "Accept-Encoding": "gzip" });
    assert.equal(res.headers.get("content-encoding"), "gzip");
    assert.equal(gunzipSync(body).toString("utf8"), small);
  } finally {
    low.server.close();
  }
  const high = await listenWithCompression(jsonHandler(bigJson), { threshold: 1e9 });
  try {
    const { res } = await get(`${high.base}/api/mcp`, { "Accept-Encoding": "gzip" });
    assert.equal(res.headers.get("content-encoding"), null);
  } finally {
    high.server.close();
  }
});

// ── AC-4：SSE 不压缩，且不缓冲、不延迟推送 ─────────────────────────────

test("AC-4：/api/events（text/event-stream）带 gzip 也不压缩", async () => {
  const { server, base } = await listenWithCompression((req, res) => {
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.write(": connected\n\n");
    res.write(`data: ${bigJson}\n\n`);
    res.end();
  });
  try {
    const { res, body } = await get(`${base}/api/events`, { "Accept-Encoding": "gzip" });
    assert.equal(res.headers.get("content-encoding"), null, "SSE 不能压");
    assert.match(res.headers.get("content-type") ?? "", /text\/event-stream/);
    assert.match(body.toString("utf8"), /^: connected\n\ndata: /);
  } finally {
    server.close();
  }
});

test("AC-4：SSE 不被缓冲——第一块立刻到达，不等后续块", async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const { server, base } = await listenWithCompression(async (req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
    res.write(": connected\n\n");
    // 第二块要等外部放行；如果被缓冲，第一块就收不到。
    await gate;
    res.write("data: later\n\n");
    res.end();
  });
  try {
    const target = new URL(`${base}/api/events`);
    const firstChunk = await new Promise((resolve, reject) => {
      const req = httpRequest(
        { hostname: target.hostname, port: target.port, path: target.pathname, headers: { "Accept-Encoding": "gzip" } },
        (res) => {
          assert.equal(res.headers["content-encoding"], undefined, "SSE 不能压");
          res.once("data", (chunk) => {
            resolve({ chunk: String(chunk), res, req });
          });
          res.on("error", reject);
        },
      );
      req.on("error", reject);
      req.end();
    });
    assert.match(firstChunk.chunk, /^: connected\n\n$/, "第一块应立刻到达（没被缓冲）");
    firstChunk.res.destroy();
    firstChunk.req.destroy();
    release();
  } finally {
    release();
    server.close();
  }
});

// ── 统一的一层：路由级 guardCompression 与 server 级 installApiCompression 都生效 ──

test("guardCompression：路由侧统一包装（buildExtraRoutes 里就是它）", async () => {
  const routes = guardCompression({
    "/api/mcp": {
      methods: ["GET"],
      handler(req, res) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(bigJson);
      },
    },
  });
  const server = createServer((req, res) => routes[req.url]?.handler(req, res));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const { res, body } = await get(`${base}/api/mcp`, { "Accept-Encoding": "gzip" });
    assert.equal(res.headers.get("content-encoding"), "gzip");
    assert.equal(gunzipSync(body).toString("utf8"), bigJson);
  } finally {
    server.close();
  }
});

test("已带 Content-Encoding 的响应不被二次压缩", async () => {
  const { server, base } = await listenWithCompression((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json", "Content-Encoding": "br" });
    res.end("pretend-brotli");
  });
  try {
    const { res, body } = await get(`${base}/x`, { "Accept-Encoding": "gzip" });
    assert.equal(res.headers.get("content-encoding"), "br");
    assert.equal(body.toString("utf8"), "pretend-brotli");
  } finally {
    server.close();
  }
});

test("writeHead 的显式 Content-Length 被改成压缩后的长度", async () => {
  const body = Buffer.from(bigJson, "utf8");
  const { server, base } = await listenWithCompression((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json", "Content-Length": String(body.length) });
    res.end(body);
  });
  try {
    const { res, body: got } = await get(`${base}/x`, { "Accept-Encoding": "gzip" });
    assert.equal(res.headers.get("content-encoding"), "gzip");
    assert.equal(Number(res.headers.get("content-length")), got.length);
    assert.ok(got.length < body.length);
    assert.equal(gunzipSync(got).toString("utf8"), bigJson);
  } finally {
    server.close();
  }
});

// ── F-1 回归（AC-1）：handler 在 writeHead 头参数里带 Vary 时不能被盖掉 ─────────

test("F-1/AC-1：writeHead 头参数里的 Vary 与 Accept-Encoding 合并，不被覆盖", async () => {
  const { server, base } = await listenWithCompression((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json", Vary: "Origin" });
    res.end(bigJson);
  });
  try {
    const { res, body } = await get(`${base}/api/mcp`, { "Accept-Encoding": "gzip" });
    assert.equal(res.headers.get("content-encoding"), "gzip");
    const vary = res.headers.get("vary") ?? "";
    assert.match(vary, /\bOrigin\b/, "handler 自己的 Vary 要保留");
    assert.match(vary, /\bAccept-Encoding\b/i, "Vary: Accept-Encoding 不能被 writeHead 盖掉");
    assert.equal(JSON.parse(gunzipSync(body).toString("utf8")).items.length, 200);
  } finally {
    server.close();
  }
});

test("F-1/AC-1：writeHead 头参数里的 Vary 已含（小写）accept-encoding 时不重复", async () => {
  const { server, base } = await listenWithCompression((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json", vary: "accept-encoding, Origin" });
    res.end(bigJson);
  });
  try {
    const { res } = await get(`${base}/api/mcp`, { "Accept-Encoding": "gzip" });
    const vary = res.headers.get("vary") ?? "";
    assert.equal(vary.match(/accept-encoding/gi)?.length, 1, `Vary 不应重复：${vary}`);
    assert.match(vary, /\bOrigin\b/);
  } finally {
    server.close();
  }
});

test("F-1/AC-1：setHeader 里的 Vary 与 writeHead（数组头形式）里的 Vary 合并去重", async () => {
  const { server, base } = await listenWithCompression((req, res) => {
    res.setHeader("Vary", "Origin");
    res.writeHead(200, ["Content-Type", "application/json", "Vary", "Accept-Language"]);
    res.end(bigJson);
  });
  try {
    const { res } = await get(`${base}/api/mcp`, { "Accept-Encoding": "gzip" });
    const vary = res.headers.get("vary") ?? "";
    assert.match(vary, /\bOrigin\b/);
    assert.match(vary, /\bAccept-Language\b/);
    assert.match(vary, /\bAccept-Encoding\b/i);
  } finally {
    server.close();
  }
});

// ── F-2 回归：文件下载式的流式响应不被接管缓冲 ─────────────────────────────

test("F-2：带 Content-Disposition + Accept-Ranges 的流式文件下载不被压缩/不缓冲", async () => {
  // 复刻 files.mjs sendProjectFile：writeHead(带 Content-Length) + createReadStream().pipe(res)。
  const { createReadStream, writeFileSync, mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "pibox-file-stream-"));
  const file = join(dir, "big.txt");
  // 大文本：接管了会明显被压缩，也就能看出有没有被整份缓冲。
  const payload = "line of plain text file\n".repeat(80000);
  writeFileSync(file, payload, "utf8");
  const size = Buffer.byteLength(payload);
  const { server, base } = await listenWithCompression((req, res) => {
    res.writeHead(200, {
      "Content-Type": "text/plain; charset=utf-8",
      "Content-Disposition": "attachment; filename*=UTF-8''big.txt",
      "Accept-Ranges": "bytes",
      "Content-Length": String(size),
    });
    createReadStream(file).pipe(res);
  });
  try {
    const { res, body } = await get(`${base}/api/files/raw?project=p&path=big.txt`, { "Accept-Encoding": "gzip" });
    assert.equal(res.headers.get("content-encoding"), null, "文件下载不该被压缩");
    assert.equal(body.length, size, "应原样按 Content-Length 流式发出");
    assert.equal(body.toString("utf8"), payload);
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("F-2：仅带 Content-Disposition（无 Accept-Ranges）也不接管", async () => {
  const { server, base } = await listenWithCompression((req, res) => {
    res.writeHead(200, {
      "Content-Type": "application/json",
      "Content-Disposition": "attachment; filename*=UTF-8''dump.json",
    });
    res.end(bigJson);
  });
  try {
    const { res, body } = await get(`${base}/api/download`, { "Accept-Encoding": "gzip" });
    assert.equal(res.headers.get("content-encoding"), null);
    assert.equal(body.toString("utf8"), bigJson);
  } finally {
    server.close();
  }
});

test("F-2 端到端：真实 sendProjectFile（/api/files/raw）不被压缩", async () => {
  // 用本文件共用的隔离 ROOT（见文件头 env 说明）：项目目录在 PI_BOX_PROJECTS_DIR 下。
  const projDir = join(process.env.PI_BOX_WORKSPACE, "gzip-demo", "sub");
  await mkdir(projDir, { recursive: true });
  const textPayload = "plain text file line\n".repeat(6000);
  await writeFile(join(projDir, "notes.txt"), textPayload, "utf8");
  const jsonPayload = JSON.stringify({ items: Array.from({ length: 200 }, (_, i) => ({ id: i, name: `项目 ${i}` })) });
  await writeFile(join(projDir, "data.json"), jsonPayload, "utf8");

  const { server, base } = await startRoutesServer();
  try {
    for (const [name, expected] of [["notes.txt", textPayload], ["data.json", jsonPayload]]) {
      const q = `project=gzip-demo&path=${encodeURIComponent(`sub/${name}`)}`;
      const { res, body } = await get(`${base}/api/files/raw?${q}`, { "Accept-Encoding": "gzip" });
      assert.equal(res.status, 200, name);
      assert.equal(res.headers.get("content-encoding"), null, `${name} 是文件下载，不该被压缩`);
      assert.equal(body.toString("utf8"), expected, name);
      assert.match(res.headers.get("content-disposition") ?? "", /filename\*=UTF-8''/, name);
    }
  } finally {
    server.close();
  }
});

test("wrapResponseForCompression：非压缩类 Content-Type 原样返回", async () => {
  const { server, base } = await listenWithCompression((req, res) => {
    res.writeHead(200, { "Content-Type": "image/png" });
    res.end(Buffer.alloc(4096, 7));
  });
  try {
    const { res, body } = await get(`${base}/x`, { "Accept-Encoding": "gzip" });
    assert.equal(res.headers.get("content-encoding"), null);
    assert.equal(body.length, 4096);
  } finally {
    server.close();
  }
});

test("wrapResponseForCompression 可单独用于 mock res（同 guardErrors 的用法）", () => {
  const headers = {};
  const res = {
    status: null,
    ended: false,
    headersSent: false,
    writableEnded: false,
    writeHead(code, h) { this.status = code; Object.assign(headers, h ?? {}); this.headersSent = true; return this; },
    write(chunk) { this.written = (this.written ?? "") + String(chunk); return true; },
    setHeader(name, value) { headers[name.toLowerCase()] = value; return this; },
    getHeader(name) { return headers[name.toLowerCase()]; },
    end(chunk) { if (chunk !== undefined) this.body = chunk; this.ended = true; this.writableEnded = true; return this; },
  };
  wrapResponseForCompression({ headers: { "accept-encoding": "gzip" } }, res, {});
  res.writeHead(200, { "Content-Type": "application/json" });
  res.write(bigJson.slice(0, 100));
  res.end(bigJson.slice(100));
  assert.equal(res.status, 200);
  assert.equal(headers["content-encoding"], "gzip");
  assert.equal(headers["vary"], "Accept-Encoding");
  assert.equal(JSON.parse(gunzipSync(res.body).toString("utf8")).items.length, 200);
});

// ── 端到端：真实路由表（buildExtraRoutes）里的 /api/mcp 也走同一层压缩 ─────
// AC-1 点名了 `/api/mcp`：这里用隔离的临时 DATA_DIR / WORKSPACE / META_DIR 起一份
// 真实路由表（不碰生产路径），验证「统一的一层」确实覆盖到真实 handler。
test("端到端：buildExtraRoutes 的 /api/mcp 带 gzip → Content-Encoding: gzip + Vary + 可解压", async () => {
  // 本文件共用的隔离 ROOT（文件头已设 env）；写一份 40 个 server 的 MCP 配置。
  const servers = {};
  for (let i = 0; i < 40; i += 1) servers[`s${i}`] = { command: "echo", args: ["hello-world-".repeat(20)] };
  await writeFile(process.env.PI_BOX_MCP_CONFIG, JSON.stringify({ mcpServers: servers }), "utf8");

  const { invalidateMcpConfigCache } = await import("../src/mcp-config-cache.mjs");
  invalidateMcpConfigCache(); // 票 #129 的 TTL 缓存：先失效，保证读到本用例写的配置

  const { server, base } = await startRoutesServer();
  try {
    const gz = await get(`${base}/api/mcp`, { "Accept-Encoding": "gzip" });
    assert.equal(gz.res.status, 200);
    assert.equal(gz.res.headers.get("content-encoding"), "gzip");
    assert.match(gz.res.headers.get("vary") ?? "", /Accept-Encoding/i);
    assert.equal(Object.keys(JSON.parse(gunzipSync(gz.body).toString("utf8")).mcpServers).length, 40);

    const raw = await get(`${base}/api/mcp`, {});
    assert.equal(raw.res.headers.get("content-encoding"), null);
    assert.equal(Object.keys(JSON.parse(raw.body.toString("utf8")).mcpServers).length, 40);
  } finally {
    server.close();
  }
});

// 本文件共用的隔离根目录收尾（node:test 在所有用例跑完后执行 after 钩子）。
test.after(async () => {
  await rm(ROOT, { recursive: true, force: true });
});
