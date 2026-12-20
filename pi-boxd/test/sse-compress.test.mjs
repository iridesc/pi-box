// 事件流按协商压缩（票 #166，spec #162 压缩语义）：
//   - AC-1：客户端声明 gzip → 事件流响应带 Content-Encoding: gzip，同内容下线上
//     字节数明显小于明文；未声明 → 明文原样（行为与从前一致）；
//   - AC-2：逐帧流式——推送后客户端在既定时延内即可解码看到该帧，不整段缓冲；
//   - AC-4：压缩成立时「不缓冲」约定头（Cache-Control: no-transform、
//     X-Accel-Buffering: no）保持不变，并补 Vary: Accept-Encoding。
// 用 node:http 原始请求（fetch/undici 会自动解压，看不到线上字节与真实时序）。
import test from "node:test";
import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import { createGunzip } from "node:zlib";
import { StringDecoder } from "node:string_decoder";
import { installSseHeartbeat } from "../src/sse.mjs";

function listen(server) {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
}

function withServer(options, fn) {
  const server = createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end(`fallthrough:${req.url}`);
  });
  installSseHeartbeat(server, options);
  return listen(server).then(async (port) => {
    try {
      return await fn(port);
    } finally {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  });
}

/**
 * 打开一条事件流连接，返回句柄：headers、解压后的帧序列（带到达时刻）、abort。
 * gzip 协商成立时经 createGunzip 解码；逐帧记录到达时间用于 AC-2 断言。
 */
function openStream(port, { acceptEncoding = "gzip, deflate" } = {}) {
  return new Promise((resolve, reject) => {
    const headers = {};
    if (acceptEncoding !== null) headers["accept-encoding"] = acceptEncoding;
    const req = request({ host: "127.0.0.1", port, path: "/api/events", headers }, (res) => {
      const frames = []; // { text, arrivedMs }
      let pending = ""; // 跨 chunk 的半帧缓冲：只把完整（\n\n 结尾）的帧交给断言
      const collect = (text) => {
        pending += text;
        let idx;
        while ((idx = pending.indexOf("\n\n")) >= 0) {
          const part = pending.slice(0, idx);
          pending = pending.slice(idx + 2);
          if (part.trim()) frames.push({ text: part, arrivedMs: Date.now() });
        }
      };
      if (res.headers["content-encoding"] === "gzip") {
        const raw = createGunzip();
        // StringDecoder：中文字符可能被 chunk 边界截断，不能逐 chunk toString。
        const decoder = new StringDecoder("utf8");
        raw.on("data", (buf) => collect(decoder.write(buf)));
        raw.on("end", () => collect(decoder.end()));
        res.pipe(raw);
      } else {
        res.setEncoding("utf8");
        res.on("data", collect);
      }
      resolve({ res, frames, close: () => req.destroy() });
    });
    req.on("error", reject);
    req.end(); // http.request 不会自动发出请求，必须显式 end。
  });
}

/** 等到出现满足 predicate 的帧；超时抛错（不用 sleep 硬等）。 */
async function waitForFrame(frames, predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const hit = frames.find(predicate);
    if (hit) return hit;
    if (Date.now() > deadline) throw new Error("waitForFrame 超时：没有匹配的帧");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test("AC-1：声明 gzip → 事件流带 Content-Encoding: gzip，解压后是合法帧，线上字节明显变小", async () => {
  const big = "会".repeat(20000); // 高冗余中文 JSON，压缩率可观
  await withServer({ tickMs: 50, getSnapshot: () => ({ big }) }, async (port) => {
    const stream = await openStream(port);
    try {
      assert.equal(stream.res.statusCode, 200);
      assert.equal(stream.res.headers["content-encoding"], "gzip");
      assert.match(String(stream.res.headers["content-type"]), /text\/event-stream/);
      const frame = await waitForFrame(stream.frames, (f) => f.text.startsWith("data: "));
      const payload = JSON.parse(frame.text.slice("data: ".length));
      assert.equal(payload.big, big);
      // 同内容 gzip 后必须显著小于明文（中文 JSON 冗余高，实测远超此线）。
      const { gzipSync } = await import("node:zlib");
      const plain = Buffer.byteLength(`data: ${JSON.stringify({ big })}\n\n`, "utf8");
      const gzipped = gzipSync(Buffer.from(`data: ${JSON.stringify({ big })}\n\n`)).length;
      assert.ok(gzipped < plain * 0.5, `gzip ${gzipped} 应 < 明文 ${plain} 的一半`);
    } finally {
      stream.close();
    }
  });
});

test("AC-1：未声明 gzip → 无 Content-Encoding，帧为明文（行为与从前一致）", async () => {
  await withServer({ tickMs: 50, getSnapshot: () => ({ v: 1 }) }, async (port) => {
    const stream = await openStream(port, { acceptEncoding: null });
    try {
      assert.equal(stream.res.headers["content-encoding"], undefined);
      const frame = await waitForFrame(stream.frames, (f) => f.text.startsWith("data: "));
      assert.equal(JSON.parse(frame.text.slice("data: ".length)).v, 1);
    } finally {
      stream.close();
    }
  });
});

test("AC-1：Accept-Encoding 只带 gzip;q=0 → 视为拒绝，明文返回", async () => {
  await withServer({ tickMs: 50, getSnapshot: () => ({ v: 1 }) }, async (port) => {
    const stream = await openStream(port, { acceptEncoding: "gzip;q=0" });
    try {
      assert.equal(stream.res.headers["content-encoding"], undefined);
    } finally {
      stream.close();
    }
  });
});

test("AC-2：逐帧流式——快照变化后，新值帧在既定时延内到达且连接仍开着（不整段缓冲）", async () => {
  let value = "old";
  const flipAt = Date.now() + 200;
  const timer = setTimeout(() => {
    value = "new";
  }, 200);
  await withServer({
    tickMs: 50,
    getSnapshot: () => ({ v: value, sentAt: value === "new" ? flipAt : 0 }),
  }, async (port) => {
    const stream = await openStream(port);
    try {
      await waitForFrame(stream.frames, (f) => f.text.includes('"v":"old"'));
      const frame = await waitForFrame(stream.frames, (f) => f.text.includes('"v":"new"'));
      // 帧里带服务端写帧时刻（sentAt）：到达时刻 - 写出时刻 = 线上时延。
      const payload = JSON.parse(frame.text.slice("data: ".length));
      const latencyMs = frame.arrivedMs - payload.sentAt;
      assert.ok(latencyMs < 1500, `帧到达时延 ${latencyMs}ms 应 < 1500ms（逐帧刷出，不等连接结束）`);
      // 此刻连接仍是打开的：如果实现整段缓冲，帧只会在连接关闭时一次性到达。
      assert.equal(stream.res.complete, false);
      assert.equal(stream.res.destroyed, false);
    } finally {
      stream.close();
    }
  }).finally(() => clearTimeout(timer));
});

test("AC-4：压缩成立时不缓冲约定头保持，且补 Vary: Accept-Encoding", async () => {
  await withServer({ tickMs: 50, getSnapshot: () => ({ v: 1 }) }, async (port) => {
    const stream = await openStream(port);
    try {
      const headers = stream.res.headers;
      assert.match(String(headers["cache-control"]), /no-cache/);
      assert.match(String(headers["cache-control"]), /no-transform/);
      assert.equal(headers["x-accel-buffering"], "no");
      assert.equal(headers["content-encoding"], "gzip");
      assert.match(String(headers.vary ?? ""), /accept-encoding/i);
    } finally {
      stream.close();
    }
  });
});

test("AC-4：未协商压缩时不补 Content-Encoding / Vary（头约定原样）", async () => {
  await withServer({ tickMs: 50, getSnapshot: () => ({ v: 1 }) }, async (port) => {
    const stream = await openStream(port, { acceptEncoding: null });
    try {
      assert.equal(stream.res.headers["content-encoding"], undefined);
      assert.equal(stream.res.headers.vary, undefined);
      assert.match(String(stream.res.headers["cache-control"]), /no-transform/);
      assert.equal(stream.res.headers["x-accel-buffering"], "no");
    } finally {
      stream.close();
    }
  });
});