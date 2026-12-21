// SSE 加固单测：心跳 / 变化才推 / 快照报错降级为注释 / 连续失败自断 / 其它请求原样转交
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import {
  defaultSseTiming,
  installSseHeartbeat,
  heartbeatFrame,
  HEARTBEAT_EVENT,
  DELTA_VERSION,
  MAX_DELTA_BASELINE_BYTES,
  readDeltaCapability,
  computeConversationsDelta,
  computeDynamicDelta,
} from "../src/sse.mjs";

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

// ---- 票 #164：会话集合增量推送 ----

test("#164：delta= 能力协商；缺省/非法值一律不启用（AC-6 兼容分支）", () => {
  assert.equal(readDeltaCapability("/api/events?delta=2"), true);
  assert.equal(readDeltaCapability("/api/events?sv=%7B%7D&delta=2"), true);
  assert.equal(readDeltaCapability("/api/events?sv=%7B%7D"), false, "旧客户端不带 delta= → 永远全量");
  assert.equal(readDeltaCapability("/api/events?delta=abc"), false);
  assert.equal(readDeltaCapability("/api/events?delta=1"), false);
  assert.equal(DELTA_VERSION, 2);
});

test("#164：computeConversationsDelta 按 id 求差量（新增/变化/删除）", () => {
  const prev = [{ id: "1", status: "idle" }, { id: "2", status: "idle" }];
  const next = [{ id: "2", status: "running" }, { id: "3", status: "idle" }];
  const delta = computeConversationsDelta(prev, next);
  assert.deepEqual(delta.added, [{ id: "3", status: "idle" }]);
  assert.deepEqual(delta.changed, [{ id: "2", status: "running" }]);
  assert.deepEqual(delta.removed, ["1"]);
});

test("#164：computeDynamicDelta 无变化返 null；缺 id 返 null（安全护栏）", () => {
  const dyn = { conversations: [{ id: "1" }], model: "m" };
  assert.equal(computeDynamicDelta(dyn, { conversations: [{ id: "1" }], model: "m" }), null);
  assert.equal(computeDynamicDelta({ conversations: [{ id: "1" }] }, { conversations: [{ noId: 1 }] }), null);
});

test("#226：computeDynamicDelta 只查自有属性，原型链同名键不算「已存在」（Object.hasOwn 加固）", () => {
  // prev.model 只存在于原型链上（值与 next 相同）：
  // 若用 `in` 会判为「未变」→ 返 null；Object.hasOwn 语义下它是新字段 → 进 fields。
  const prev = Object.create({ model: "proto" });
  prev.conversations = [];
  const next = { conversations: [], model: "proto" };
  const delta = computeDynamicDelta(prev, next);
  assert.ok(delta, "仅存在于原型链的键应被当作新增字段而非静默忽略");
  assert.equal(delta.fields.model, "proto");
  assert.ok(!(delta.removedFields ?? []).includes("model"), "不应被误报为删除");
  // 反向：next 上只在原型链存在的键（自有属性里没有）应进 removedFields。
  const prev2 = { conversations: [], model: "m" };
  const next2 = Object.create({ model: "proto" });
  next2.conversations = [];
  const delta2 = computeDynamicDelta(prev2, next2);
  assert.ok(delta2 && delta2.removedFields.includes("model"), "next 自有属性缺失的键应进 removedFields");
});

test("#164：服务端差量通道 —— 首推全量，小变化只推变更集；未变化会话不整包出现（AC-1/AC-5）", async () => {
  const conv = (id, status = "idle") => ({ id, title: `t${id}`, status });
  let conversations = [conv("1"), conv("2"), conv("3")];
  await withServer(
    {
      tickMs: 20,
      heartbeatMs: 60_000,
      getSnapshotParts: async () => ({ dynamic: { conversations }, static: { blocks: {}, versions: {} } }),
    },
    async (port) => {
      const collecting = readFor(port, 400, `/api/events?delta=${DELTA_VERSION}`);
      await new Promise((resolve) => setTimeout(resolve, 120));
      // 只有会话 2 的 status 变 → 下一帧应只带 changed 里那一条。
      conversations = conversations.map((c) => (c.id === "2" ? { ...c, status: "running" } : c));
      const body = await collecting;
      const events = dataEvents(body);
      assert.ok(events.length >= 2, `首推 + 变化帧，实际 ${events.length}`);
      const first = events[0];
      assert.ok(first.dynamic && !("delta" in first), "首推必须是全量帧（建立基线）");
      const deltaFrame = events.find((e) => typeof e.delta === "number");
      assert.ok(deltaFrame, "小变化应推差量帧");
      assert.deepEqual(deltaFrame.conv.changed, [{ id: "2", title: "t2", status: "running" }]);
      assert.deepEqual(deltaFrame.conv.added, []);
      assert.deepEqual(deltaFrame.conv.removed, []);
      // 未变化的会话不得整包出现在差量帧里（AC-1）。
      const frameText = JSON.stringify(deltaFrame);
      assert.ok(!frameText.includes('"t1"'), "未变化的会话 1 不应出现");
      assert.ok(!frameText.includes('"t3"'), "未变化的会话 3 不应出现");
    },
  );
});

test("#164：安静期无变化不产生 data 帧，只有心跳（AC-5）", async () => {
  await withServer(
    {
      tickMs: 20,
      heartbeatMs: 100,
      getSnapshotParts: async () => ({
        dynamic: { conversations: [{ id: "1", status: "idle" }] },
        static: { blocks: {}, versions: {} },
      }),
    },
    async (port) => {
      const body = await readFor(port, 350, `/api/events?delta=${DELTA_VERSION}`);
      const events = dataEvents(body);
      assert.equal(events.length, 1, "安静期只应有首推一次全量");
      assert.ok((body.match(/event: heartbeat/g) ?? []).length >= 2, "心跳照发");
    },
  );
});

test("#164：旧客户端（不带 delta=）永远只收到全量帧（AC-6）", async () => {
  const conv = (id) => ({ id, title: `t${id}`, status: "idle" });
  let conversations = [conv("1"), conv("2")];
  await withServer(
    {
      tickMs: 20,
      heartbeatMs: 60_000,
      getSnapshotParts: async () => ({ dynamic: { conversations }, static: { blocks: {}, versions: {} } }),
    },
    async (port) => {
      const collecting = readFor(port, 300, "/api/events?sv=%7B%7D");
      await new Promise((resolve) => setTimeout(resolve, 100));
      conversations = [{ id: "1", title: "t1", status: "running" }];
      const body = await collecting;
      const events = dataEvents(body);
      for (const e of events) {
        assert.equal(typeof e.delta, "undefined", "旧格式客户端不得收到差量帧");
        assert.ok(e.dynamic, "应收到全量帧");
      }
      assert.deepEqual(events.at(-1).dynamic.conversations, conversations);
    },
  );
});

test("#164 AC-1：同场景下全量包 vs 增量包字节对比（单字段小变化）", async () => {
  // 模拟 spec #162 的真实规模：~440 会话的 dynamic 快照（437KB 量级）。
  const buildConversations = (n, changedId = null, newTitle = null) =>
    Array.from({ length: n }, (_, i) => {
      const id = String(i + 1);
      return {
        id,
        owner: null,
        project: i % 3 === 0 ? null : `proj-${i % 7}`,
        actorType: "assistant",
        actorName: "助理",
        agentPath: null,
        agentDepth: null,
        source: "main",
        title: id === changedId ? newTitle : `会话标题-${"长".repeat(20)}-${i}`,
        parentConversationId: null,
        parentAgentPath: null,
        scheduleId: null,
        createdAt: 1_700_000_000_000 + i,
        status: "idle",
      };
    });
  const fullConvs = buildConversations(440);
  const changedConvs = buildConversations(440, "7", "改了个标题");
  const fullDynamic = { conversations: fullConvs, taskGraph: { nodes: [], edges: [] }, model: "faux/x", hasKey: false, projects: [], agentsStatus: {}, assistantStatus: {}, modelRuns: {}, degradedConversations: [], repair: null };

  // 全量包：旧通道（不带 delta=）下同一变化推的帧。
  let current = fullDynamic;
  await withServer(
    { tickMs: 20, heartbeatMs: 60_000, getSnapshotParts: async () => ({ dynamic: current, static: { blocks: {}, versions: {} } }) },
    async (port) => {
      const collecting = readFor(port, 400);
      await new Promise((resolve) => setTimeout(resolve, 120));
      current = { ...fullDynamic, conversations: changedConvs };
      const body = await collecting;
      const events = dataEvents(body);
      const fullFrame = events.at(-1);
      const fullBytes = JSON.stringify(fullFrame).length;

      // 增量包：同一场景走差量通道。
      current = fullDynamic;
      const collecting2 = readFor(port, 400, `/api/events?delta=${DELTA_VERSION}`);
      await new Promise((resolve) => setTimeout(resolve, 60));
      current = { ...fullDynamic, conversations: changedConvs };
      const body2 = await collecting2;
      const deltaFrame = dataEvents(body2).find((e) => typeof e.delta === "number");
      assert.ok(deltaFrame, "应产生差量帧（差量远小于全量一半）");
      const deltaBytes = JSON.stringify(deltaFrame).length;

      console.log(`#164 AC-1 字节对比：全量帧 ${fullBytes} B vs 增量帧 ${deltaBytes} B（约 ${(fullBytes / Math.max(deltaBytes, 1)).toFixed(0)}×）`);
      assert.ok(fullBytes > 100_000, `全量包应为 100KB 量级，实际 ${fullBytes}`);
      assert.ok(deltaBytes < 4096, `增量包应进入 KB 量级（<4KB），实际 ${deltaBytes}`);
      // 等价性：差量帧叠加基线会话列表 == 全量会话列表。
      const base = new Map(events[0].dynamic.conversations.map((c) => [c.id, c]));
      for (const c of deltaFrame.conv.changed) base.set(c.id, c);
      for (const id of deltaFrame.conv.removed) base.delete(id);
      for (const c of deltaFrame.conv.added) base.set(c.id, c);
      assert.deepEqual([...base.values()], changedConvs);
    },
  );
});

test("#164 AC-4：差量基线内存上限常量存在且口径合理（8MB ≥ 现网整包 ~18×）", () => {
  assert.equal(MAX_DELTA_BASELINE_BYTES, 8 * 1024 * 1024);
  // 口径（票 #226 修正后）：度量基准 = 序列化字节数（dynamicJson.length），
  // 驻留形态 = 对象；每连接最多 1 份基线，超限丢基线退回全量
  //（见 sse.mjs MAX_DELTA_BASELINE_BYTES 注释）。
});
