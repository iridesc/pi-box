// SSE 动静分离协议单测（票 #57 AC-2/AC-5）：
//   - 客户端用 sv= 回报已持有的静态块版本；服务端只补发缺失/变化的块；
//   - 静态块未变时不重传；dynamic 变化照推（状态跃迁不因静态裁剪而延迟）；
//   - sv 缺失或非法时按「什么都没持有」处理（首发全量静态块）。
// 沿用 sse.test.mjs 的 seam：假 getSnapshotParts + 真 HTTP 服务。
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { installSseHeartbeat, readClientStaticVersions } from "../src/sse.mjs";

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

/** 可变的 parts 源：dynamic / blocks / versions 都由测试改。 */
function partsFixture() {
  const source = {
    dynamic: { conversations: [{ id: "1", status: "idle" }] },
    blocks: { agents: { agentsByProject: { demo: [] } }, icons: { demo: "📦" } },
    versions: { agents: "v-agents-1", icons: "v-icons-1" },
  };
  return {
    source,
    getSnapshotParts: async () => ({
      dynamic: source.dynamic,
      static: { blocks: source.blocks, versions: source.versions },
    }),
  };
}

const baseTiming = { tickMs: 30, heartbeatMs: 60_000 };

function dataEvents(body) {
  return body.split("\n\n").filter((part) => part.startsWith("data: ")).map((e) => JSON.parse(e.slice(6)));
}

test("readClientStaticVersions：合法 sv 只收字符串值；缺失/非法/超长一律空对象", () => {
  assert.deepEqual(
    readClientStaticVersions("http://h/api/events?sv=" + encodeURIComponent(JSON.stringify({ agents: "v1", bad: 3 }))),
    { agents: "v1" },
  );
  assert.deepEqual(readClientStaticVersions("http://h/api/events"), {});
  assert.deepEqual(readClientStaticVersions("http://h/api/events?sv=not-json"), {});
  assert.deepEqual(readClientStaticVersions("http://h/api/events?sv=" + encodeURIComponent("[1,2]")), {});
  assert.deepEqual(readClientStaticVersions("http://h/api/events?sv=" + "x".repeat(3000)), {});
});

test("未回报版本（无 sv）：首发推送 dynamic + 全部静态块（带版本号）", async () => {
  const fixture = partsFixture();
  await withServer({ ...fixture, ...baseTiming }, async (port) => {
    const events = dataEvents(await readFor(port, 200));
    assert.ok(events.length >= 1);
    const first = events[0];
    assert.deepEqual(first.dynamic, fixture.source.dynamic);
    assert.deepEqual(Object.keys(first.static).sort(), ["agents", "icons"]);
    assert.equal(first.static.agents.version, "v-agents-1");
    assert.deepEqual(first.static.agents.data, fixture.source.blocks.agents);
  });
});

test("已持有全部版本：静态块不重传；只有 dynamic 变化才推送（AC-2 + AC-5）", async () => {
  const fixture = partsFixture();
  const sv = encodeURIComponent(JSON.stringify({ agents: "v-agents-1", icons: "v-icons-1" }));
  await withServer({ ...fixture, ...baseTiming }, async (port) => {
    // 单连接内持续收：首推一次 dynamic；随后改 dynamic → 再推一次；始终不带 static。
    const collecting = readFor(port, 400, `/api/events?sv=${sv}`);
    await new Promise((resolve) => setTimeout(resolve, 150));
    fixture.source.dynamic = { conversations: [{ id: "1", status: "running" }] };
    const events = dataEvents(await collecting);
    assert.ok(events.length >= 2, `dynamic 变化应再推一次，实际 ${events.length} 条`);
    for (const event of events) {
      assert.equal(event.static, undefined, "静态块未变，不应重传");
      assert.ok(event.dynamic);
    }
    assert.deepEqual(events.at(-1).dynamic, fixture.source.dynamic);
  });
});

test("静态块版本变化：只重传变化的那一块，不带 dynamic（AC-2）", async () => {
  const fixture = partsFixture();
  const sv = encodeURIComponent(JSON.stringify({ agents: "v-agents-1", icons: "v-icons-1" }));
  await withServer({ ...fixture, ...baseTiming }, async (port) => {
    const collecting = readFor(port, 400, `/api/events?sv=${sv}`);
    await new Promise((resolve) => setTimeout(resolve, 150));
    fixture.source.versions = { agents: "v-agents-2", icons: "v-icons-1" };
    fixture.source.blocks = { ...fixture.source.blocks, agents: { agentsByProject: { demo: ["new"] } } };
    const events = dataEvents(await collecting);
    const staticOnly = events.find((event) => event.static && !event.dynamic);
    assert.ok(staticOnly, `应有一条只带 static 的推送（dynamic 未变不携带），实际：${JSON.stringify(events)}`);
    assert.deepEqual(Object.keys(staticOnly.static), ["agents"]);
    assert.equal(staticOnly.static.agents.version, "v-agents-2");
    assert.deepEqual(staticOnly.static.agents.data, fixture.source.blocks.agents);
  });
});

test("sv 非法：按未持有任何静态块处理，首发全量", async () => {
  const fixture = partsFixture();
  await withServer({ ...fixture, ...baseTiming }, async (port) => {
    const events = dataEvents(await readFor(port, 200, "/api/events?sv=broken{{{"));
    assert.ok(events.length >= 1);
    assert.deepEqual(Object.keys(events[0].static).sort(), ["agents", "icons"]);
  });
});

test("parts 模式报错同样降级为注释，不中断连接", async () => {
  let calls = 0;
  await withServer(
    {
      ...baseTiming,
      errorNoticeGapMs: 10_000,
      maxFailStreak: 100,
      getSnapshotParts: async () => {
        calls += 1;
        if (calls <= 2) throw new Error("parts down");
        return { dynamic: { ok: true }, static: { blocks: {}, versions: {} } };
      },
    },
    async (port) => {
      const body = await readFor(port, 300);
      assert.match(body, /: snapshot-error parts down/);
      assert.doesNotMatch(body, /event: ?error/);
    },
  );
});