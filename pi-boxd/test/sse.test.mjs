// SSE 加固单测：心跳 / 变化才推 / 快照报错降级为注释 / 连续失败自断 / 其它请求原样转交
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { defaultSseTiming, installSseHeartbeat, heartbeatFrame, HEARTBEAT_EVENT } from "../src/sse.mjs";

function listen(server) {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
}

/** 读若干毫秒的原始响应体，然后主动断开。 */
async function readFor(port, ms, path = "/api/events") {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  let body = "";
  try {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, { signal: controller.signal });
    assert.equal(response.status, 200);
    assert.match(String(response.headers.get("content-type")), /text\/event-stream/);
    assert.equal(response.headers.get("x-accel-buffering"), "no");
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      body += decoder.decode(value, { stream: true });
    }
  } catch (error) {
    if (error.name !== "AbortError") throw error;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
  return body;
}

async function withServer(options, fn) {
  const server = createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end(`fallthrough:${req.url}`);
  });
  installSseHeartbeat(server, options);
  const port = await listen(server);
  try {
    await fn(port);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
}

test("非 /api/events 请求原样转交给原处理器", async () => {
  await withServer({ getSnapshot: async () => ({ ok: 1 }) }, async (port) => {
    const response = await fetch(`http://127.0.0.1:${port}/api/state`);
    assert.equal(await response.text(), "fallthrough:/api/state");
  });
});

test("建立即写 : connected 并带上抗缓冲响应头", async () => {
  await withServer({ getSnapshot: async () => ({ n: 1 }), tickMs: 5000, heartbeatMs: 5000 }, async (port) => {
    const body = await readFor(port, 250);
    assert.match(body, /^: connected\n\n/);
  });
});

test("快照变化推 data，不变不重复推", async () => {
  let n = 0;
  await withServer(
    { getSnapshot: async () => ({ n: ++n > 2 ? 2 : n }), tickMs: 30, heartbeatMs: 60_000 },
    async (port) => {
      const body = await readFor(port, 400);
      const events = body.split("\n\n").filter((part) => part.startsWith("data: "));
      // n 依次是 1 / 2 / 2 / 2 …，只该推两条
      assert.equal(events.length, 2);
      assert.deepEqual(events.map((e) => JSON.parse(e.slice(6))), [{ n: 1 }, { n: 2 }]);
    },
  );
});

test("心跳按间隔写入具名事件帧（票 #163：不再是注释行）", async () => {
  await withServer({ getSnapshot: async () => ({ n: 1 }), tickMs: 5000, heartbeatMs: 40 }, async (port) => {
    const body = await readFor(port, 300);
    const beats = body.match(/event: heartbeat\ndata: \{"t":\d+\}\n\n/g) ?? [];
    assert.ok(beats.length >= 3, `应至少 3 次心跳帧，实际 ${beats.length}（body: ${JSON.stringify(body)}）`);
    assert.doesNotMatch(body, /: ping/, "旧注释行心跳应已移除");
  });
});

test("心跳帧格式与兼容性（票 #163 AC-1/AC-5）：事件名与数据帧不同，旧客户端不触发 message", () => {
  const frame = heartbeatFrame(1_700_000_000_000);
  assert.equal(frame, `event: ${HEARTBEAT_EVENT}\ndata: {"t":1700000000000}\n\n`);
  assert.equal(HEARTBEAT_EVENT, "heartbeat");
  // SSE 语义：事件名不是 message → EventSource 不会派发给 onmessage，
  // 旧客户端的通用消息处理（JSON.parse 快照）永远不会拿到这帧；也不产生解析失败。
  const [head] = frame.split("\n\n");
  const [eventLine, dataLine] = head.split("\n");
  assert.equal(eventLine, "event: heartbeat");
  assert.notEqual("heartbeat", "message", "事件名必须与数据帧（message）不同");
  const data = JSON.parse(dataLine.slice("data: ".length));
  assert.equal(data.t, 1_700_000_000_000);
});

test("快照报错写成注释，绝不发 event: error（那会让前端误判断线）", async () => {
  await withServer(
    {
      getSnapshot: async () => {
        throw new Error("db locked");
      },
      tickMs: 20,
      heartbeatMs: 60_000,
      errorNoticeGapMs: 10_000,
      maxFailStreak: 100,
    },
    async (port) => {
      const body = await readFor(port, 300);
      assert.doesNotMatch(body, /event: ?error/);
      assert.match(body, /: snapshot-error db locked/);
      // 限频：300ms 内最多一条
      assert.equal((body.match(/snapshot-error/g) ?? []).length, 1);
    },
  );
});

test("连续取快照失败达到阈值就断开连接，让客户端重连", async () => {
  await withServer(
    {
      getSnapshot: async () => {
        throw new Error("always");
      },
      tickMs: 20,
      heartbeatMs: 60_000,
      errorNoticeGapMs: 10_000,
      maxFailStreak: 3,
    },
    async (port) => {
      // 服务端主动 end 之后 readFor 会自然结束（不会等到超时）
      const started = Date.now();
      await readFor(port, 2000);
      assert.ok(Date.now() - started < 1800, "应在连续失败后主动关闭，而不是一直挂着");
    },
  );
});

test("恢复后继续推送：一次失败不会毒化连接", async () => {
  let calls = 0;
  await withServer(
    {
      getSnapshot: async () => {
        calls += 1;
        if (calls === 2) throw new Error("transient");
        return { calls };
      },
      tickMs: 20,
      heartbeatMs: 60_000,
      errorNoticeGapMs: 10_000,
      maxFailStreak: 100,
    },
    async (port) => {
      const body = await readFor(port, 350);
      assert.match(body, /: snapshot-error transient/);
      assert.ok((body.match(/^data: /gm) ?? []).length >= 2, "报错之后应继续推快照");
    },
  );
});

const dataEvents = (body) =>
  body
    .split("\n\n")
    .filter((part) => part.startsWith("data: "))
    .map((e) => JSON.parse(e.slice(6)));

// ---- 票 #132：快照推送节奏 300ms → 1s ----

test("AC-1/AC-2：快照 tick 默认 1s，心跳与错误提示间隔不受影响", () => {
  const timing = defaultSseTiming();
  assert.equal(timing.tickMs, 1000, "默认快照节奏应为 1000ms");
  assert.equal(timing.heartbeatMs, 15000);
  assert.equal(timing.errorNoticeGapMs, 5000);
  assert.equal(timing.maxFailStreak, 5);
});

test("AC-2：默认 1s 节奏不跑快照；注入更快的 tickMs 仍生效", async () => {
  // 未注入：走默认 1s 节奏 → 220ms 内不该有任何快照轮询。
  let defaultCalls = 0;
  await withServer(
    { getSnapshot: async () => ({ n: ++defaultCalls }), heartbeatMs: 60_000 },
    async (port) => {
      await readFor(port, 220);
    },
  );
  assert.equal(defaultCalls, 0, "默认 1s 节奏下 220ms 内不应跑快照");

  // 注入更快节奏：同一时间窗口内应跑多次。
  let injectedCalls = 0;
  await withServer(
    { getSnapshot: async () => ({ n: ++injectedCalls }), tickMs: 20, heartbeatMs: 60_000 },
    async (port) => {
      await readFor(port, 220);
    },
  );
  assert.ok(injectedCalls >= 2, `注入 tickMs=20 应生效，实际轮询 ${injectedCalls} 次`);
});

test("AC-3/AC-4：降频后仍只在变化时推数据；静态块按 sv= 裁剪；未变化不写任何 data", async () => {
  let dynamic = { conversations: [{ id: "1", status: "idle" }] };
  let partsCalls = 0;
  const blocks = { agents: { agentsByProject: { demo: [] } }, icons: { demo: "📦" } };
  const versions = { agents: "v-agents-1", icons: "v-icons-1" };
  const sv = encodeURIComponent(JSON.stringify(versions));
  await withServer(
    {
      tickMs: 20,
      heartbeatMs: 60_000,
      getSnapshotParts: async () => {
        partsCalls += 1;
        return { dynamic, static: { blocks, versions } };
      },
    },
    async (port) => {
      // 客户端已持有全部静态块版本：首推 dynamic 一次；之后 dynamic 不变则不再写数据，也不重传静态块。
      const idleBody = await readFor(port, 200, `/api/events?sv=${sv}`);
      assert.ok(partsCalls >= 3, "tick 仍在跑（注入 20ms）");
      const idleEvents = dataEvents(idleBody);
      assert.equal(idleEvents.length, 1, "dynamic 不变时只应该有首推一次");
      assert.deepEqual(idleEvents[0].dynamic, dynamic);
      assert.equal(idleEvents[0].static, undefined, `已持有版本的静态块不重传，实际: ${idleBody}`);
    },
  );

  // 同一连接内：dynamic 变化才推，且不重传静态块。
  let second = 0;
  await withServer(
    {
      tickMs: 20,
      heartbeatMs: 60_000,
      getSnapshotParts: async () => {
        second += 1;
        return { dynamic, static: { blocks, versions } };
      },
    },
    async (port) => {
      const collecting = readFor(port, 400, `/api/events?sv=${sv}`);
      await new Promise((resolve) => setTimeout(resolve, 150));
      dynamic = { conversations: [{ id: "1", status: "running" }] };
      const body = await collecting;
      const events = dataEvents(body);
      assert.equal(events.length, 2, "首推一次 + dynamic 变化后一次");
      for (const event of events) {
        assert.equal(event.static, undefined, "静态块未变不应重传");
        assert.ok(event.dynamic);
      }
      assert.deepEqual(events.at(-1).dynamic, dynamic);
      assert.ok(second >= 2);
    },
  );
});

test("AC-4：降频后心跳仍按原间隔发出（客户端不假死）", async () => {
  await withServer(
    { getSnapshot: async () => ({ n: 1 }), heartbeatMs: 40 },
    async (port) => {
      const body = await readFor(port, 300);
      const beats = body.match(/event: heartbeat\n/g) ?? [];
      assert.ok(beats.length >= 3, `默认 1s 快照节奏下心跳帧仍应 >= 3 次，实际 ${beats.length}`);
    },
  );
});
