// 票 #167：客户端历史会话按需合并（seam：从 web/app.js 按函数名切真实实现）。
// 覆盖：actorConversationList 合并（缓存 ∪ 快照，同 id 快照优先）、
// convMatchesActor 与服务端过滤同口径、dropConversationFromHistoryCaches、
// ensureConvHistory 游标翻页拉全 + TTL 复用（AC-2：任意会话数下不静默少显示）。
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { loadFrontendSource } from "./frontend-source.mjs";

const _srcDir = dirname(fileURLToPath(import.meta.url));
const APP_JS = join(dirname(_srcDir), "web", "app.js");

/** 从 app.js 源文件里按 `function <name>(` 切出一个顶层函数的完整源码（含 async 前缀，花括号配平）。 */
function sliceFunction(source, name) {
  const anchor = source.indexOf(`function ${name}(`);
  assert.ok(anchor >= 0, `web/app.js 里找不到函数 ${name}`);
  const start = source.lastIndexOf("async ", anchor) === anchor - 6 ? anchor - 6 : anchor;
  let i = anchor + `function ${name}`.length;
  let parens = 0;
  for (; i < source.length; i += 1) {
    if (source[i] === "(") parens += 1;
    else if (source[i] === ")") {
      parens -= 1;
      if (parens === 0) break;
    }
  }
  const bodyStart = source.indexOf("{", i);
  assert.ok(bodyStart > 0, `函数 ${name} 没有函数体`);
  let depth = 0;
  for (let j = bodyStart; j < source.length; j += 1) {
    if (source[j] === "{") depth += 1;
    else if (source[j] === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(start, j + 1);
    }
  }
  throw new Error(`函数 ${name} 的源码没切完（花括号不配平）`);
}

/** 从源文件里切一个顶层 `const NAME = ...;` 声明。 */
function sliceConst(name) {
  const re = new RegExp(`^(?:export )?const ${name} = [^\\n]*?;`, "m");
  const match = re.exec(source);
  assert.ok(match, `web/app.js 里找不到常量 ${name}`);
  return match[0].replace(/^export /, "");
}

const source = await loadFrontendSource();

/** ensureConvHistory 是 async 函数，seam 容器必须用 AsyncFunction 构造。 */
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

/** 组装运行时：真实切片实现 + 注入 state / convHistoryCache / fetch。 */
async function makeRuntime(initialState, cache, fakeFetch) {
  // eslint-disable-next-line no-new-func
  const factory = new AsyncFunction(
    "state", "convHistoryCache", "pendingConversations", "fetch",
    `
    let convHistoryInflight = null;
    ${sliceConst("CONV_HISTORY_TTL_MS")}
    ${sliceConst("CONV_HISTORY_PAGE_SIZE")}
    ${["actorConvCacheKey", "convMatchesActor", "actorConversationList",
      "dropConversationFromHistoryCaches", "ensureConvHistory"].map((n) => sliceFunction(source, n)).join("\n")}
    return { actorConversationList, dropConversationFromHistoryCaches, actorConvCacheKey, convMatchesActor, ensureConvHistory };
    `,
  );
  return factory(initialState, cache ?? new Map(), new Map(), fakeFetch ?? (async () => ({ ok: false })));
}

const conv = (id, extra = {}) => ({
  id: String(id),
  project: "demo",
  actorType: "assistant",
  actorName: "助理",
  agentPath: null,
  title: `t${id}`,
  status: "idle",
  ...extra,
});

const ASSISTANT_ACTOR = { project: "demo", actorType: "assistant", actorName: "助理" };

test("#167：合并完整性（AC-2）——快照只带瘦身子集，历史缓存补全后列表不漏会话", async () => {
  const cache = new Map();
  cache.set("demo\u0000assistant\u0000助理", {
    items: new Map([["3", conv("3")], ["4", conv("4")], ["5", conv("5")]]),
    done: true,
    fetchedAt: Date.now(),
  });
  const rt = await makeRuntime({ conversations: [conv("1"), conv("2")] }, cache);
  const list = rt.actorConversationList(ASSISTANT_ACTOR);
  assert.deepEqual(list.map((c) => c.id).sort(), ["1", "2", "3", "4", "5"], "任意会话数下完整呈现");
});

test("#167：同 id 以快照字段为准（缓存陈旧字段不覆盖新状态）", async () => {
  const cache = new Map();
  cache.set("demo\u0000assistant\u0000助理", {
    items: new Map([["1", conv("1", { title: "旧标题", status: "idle" })]]),
    done: true,
    fetchedAt: Date.now(),
  });
  const rt = await makeRuntime({ conversations: [conv("1", { title: "运行中", status: "running" })] }, cache);
  const list = rt.actorConversationList(ASSISTANT_ACTOR);
  assert.equal(list.length, 1);
  assert.equal(list[0].title, "运行中");
  assert.equal(list[0].status, "running");
});

test("#167：convMatchesActor 与服务端 query 过滤同口径（AC-3/AC-4）", async () => {
  const rt = await makeRuntime({ conversations: [] });
  const agentActor = { project: "demo", actorType: "agent", actorName: "worker", agentPath: "lead/worker" };
  assert.equal(rt.convMatchesActor(conv("1", { actorType: "agent", actorName: "worker", agentPath: "lead/worker" }), agentActor), true);
  assert.equal(rt.convMatchesActor(conv("2", { actorType: "agent", actorName: "worker", agentPath: "other/worker" }), agentActor), false);
  assert.equal(rt.convMatchesActor(conv("3", { actorType: "assistant" }), agentActor), false);
  assert.equal(rt.convMatchesActor(conv("4", { project: "other" }), ASSISTANT_ACTOR), false);
});

test("#167：dropConversationFromHistoryCaches 从所有缓存条目摘除（删除后不留幽灵）", async () => {
  const cache = new Map();
  cache.set("k1", { items: new Map([["7", conv("7")], ["8", conv("8")]]), done: true, fetchedAt: Date.now() });
  cache.set("k2", { items: new Map([["7", conv("7")]]), done: true, fetchedAt: Date.now() });
  const rt = await makeRuntime({ conversations: [] }, cache);
  rt.dropConversationFromHistoryCaches("7");
  assert.deepEqual([...cache.get("k1").items.keys()], ["8"]);
  assert.equal(cache.get("k2").items.size, 0);
});

test("#167：ensureConvHistory 游标翻页拉全；TTL 内复用缓存不重拉（AC-2/AC-3）", async () => {
  const cache = new Map();
  const requests = [];
  // 假 fetch：模拟服务端游标接口，450 条会话按页大小（200）分 3 页。
  const all = Array.from({ length: 450 }, (_, i) => conv(String(i + 1)));
  const fakeFetch = async (url) => {
    requests.push(String(url));
    const params = new URL(String(url), "http://localhost").searchParams;
    const limit = Number(params.get("limit"));
    const cursor = Number(params.get("cursor") ?? 0);
    const page = all.slice(cursor, cursor + limit);
    const next = cursor + limit < all.length ? String(cursor + limit) : null;
    return { ok: true, json: async () => ({ conversations: page, nextCursor: next, total: all.length }) };
  };
  const rt = await makeRuntime({ conversations: [] }, cache, fakeFetch);
  const refreshed = await rt.ensureConvHistory(ASSISTANT_ACTOR);
  assert.equal(refreshed, true, "首次应真的拉取");
  assert.equal(requests.length, 3, "450 条 / 页大小 200 应翻 3 页");
  assert.ok(requests.some((u) => u.includes("cursor=200")), "第二页应带 cursor");
  assert.ok(requests.some((u) => u.includes("cursor=400")), "第三页应带 cursor");
  const cached = cache.get("demo\u0000assistant\u0000助理");
  assert.equal(cached.items.size, 450, "缓存收齐全部会话（不静默少显示）");
  assert.equal(cached.done, true);
  // TTL 内二次调用：不再发请求。
  const before = requests.length;
  const again = await rt.ensureConvHistory(ASSISTANT_ACTOR);
  assert.equal(again, false);
  assert.equal(requests.length, before, "TTL 内不重拉");
});

test("#167：ensureConvHistory 接口失败时保留旧缓存（AC-9 不打断会话页）", async () => {
  const cache = new Map();
  cache.set("demo\u0000assistant\u0000助理", {
    items: new Map([["1", conv("1")]]),
    done: true,
    fetchedAt: 0, // 过期，触发重拉
  });
  const rt = await makeRuntime({ conversations: [] }, cache, async () => ({ ok: false, json: async () => ({}) }));
  const refreshed = await rt.ensureConvHistory(ASSISTANT_ACTOR);
  assert.equal(refreshed, false);
  assert.equal(cache.get("demo\u0000assistant\u0000助理").items.size, 1, "旧缓存原样保留");
});