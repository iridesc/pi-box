// 前端会话详情缓存合并基线（票 #54 / 评审 finding F-1）：
//
// `web/app.js` 里 `loadConversationDetail`（尾部 + 增量）与 `loadOlderConversationDetail`
// （向更早翻页）都往同一个缓存 `conversationDetailCache` 里合页。两条路径必须用**同一合并基线**
// ——都以「合并时刻的当前缓存」为基线。用请求发起前的陈旧快照做基线，会把请求在途期间
// 用户刚翻到的更早条目静默丢弃（丢更新）。
//
// 这里不打桩合并逻辑：直接从 web/app.js 源文件里按函数签名切出真实实现（逐字），只配一个
// 假的 fetch（按游标返回预设页），跑「翻页取到更早条目 → 随后增量刷新 → 更早条目不丢」这一顺序。
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { loadFrontendSource } from "./frontend-source.mjs";

const _srcDir = dirname(fileURLToPath(import.meta.url));
const APP_JS = join(dirname(_srcDir), "web", "app.js");

/** 从 app.js 源文件里按 `function <name>(` 切出一个顶层函数的完整源码（花括号配平，跳过
 *  参数表里的解构默认值花括号；声明前有 `async` 时一并带上，否则 await 会报语法错）。 */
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

const source = await loadFrontendSource();
const mergeSrc = sliceFunction(source, "mergeConversationDetail");
const fetchSrc = sliceFunction(source, "fetchConversationDetailPage");
const loadSrc = sliceFunction(source, "loadConversationDetail");
const loadOlderSrc = sliceFunction(source, "loadOlderConversationDetail");

// 用真实的合并路径函数搭一个最小运行环境：缓存由这里的 Map 承载，fetch 由各用例注入。
const runtimeSource = `
  const DETAIL_PROTOCOL_VERSION = 2;
  const conversationDetailCache = new Map();
  const conversationDetailRequests = new Map();
  ${mergeSrc}
  ${fetchSrc}
  ${loadSrc}
  ${loadOlderSrc}
  return { conversationDetailCache, loadConversationDetail, loadOlderConversationDetail, mergeConversationDetail };
`;
/** 造一个隔离的函数求值环境（只注入假 fetch）。 */
function makeRuntime(fetchImpl) {
  // eslint-disable-next-line no-new-func
  return new Function("fetch", runtimeSource)(fetchImpl);
}

/** 一条最小 entry（合并只按 id 排序 + 去重，用不到别的字段）。 */
const entry = (id) => ({ id: String(id), kind: "pi.user", model: [{ role: "user", content: [{ type: "text", text: `m${id}` }], timestamp: id }] });
const idsOf = (detail) => detail.entries.map((e) => Number(e.id));

/** 一页响应（形状与服务端一致：entries + hasOlder + 两个游标 + latestId）。
 *  游标按服务端口径：olderCursor 指向当前最早一条，afterCursor 指向当前最新一条。 */
function makePage(entries, { hasOlder = true } = {}) {
  const ids = entries.map((e) => Number(e.id));
  return {
    entries,
    hasOlder,
    olderCursor: hasOlder ? `before:${Math.min(...ids)}` : null,
    afterCursor: `after:${Math.max(...ids)}`,
    latestId: String(Math.max(...ids)),
  };
}

/** 默认页表：尾部 101,102（还有更早）→ 翻一页取到 50,51（翻到底）→ 增量新增 201,202。
 *  增量页按服务端口径（票 #68 F-4）：hasOlder 恒为 false（「还有更早」由已加载基线决定）。 */
function defaultPages() {
  return {
    tail: makePage([entry(101), entry(102)], { hasOlder: true }),
    older: { "before:101": makePage([entry(50), entry(51)], { hasOlder: false }) },
    newer: { "after:102": makePage([entry(201), entry(202)], { hasOlder: false }) },
  };
}

/**
 * 假接口：按请求里的游标返回预设页。`onRequest` 可在 fetch 被调用的瞬间插入
 * 「这期间用户做了什么」——模拟真实在途窗口（请求已发出、响应还没回来）。
 */
function makeApi({ tail, older = {}, newer = {}, onRequest = null }) {
  const seen = [];
  const fetchImpl = async (url) => {
    const parsed = new URL(url, "http://localhost");
    const after = parsed.searchParams.get("after");
    const before = parsed.searchParams.get("before");
    seen.push({ after, before });
    if (onRequest) await onRequest({ after, before }, seen.length);
    let page;
    if (before !== null) page = older[before];
    else if (after !== null) page = newer[after];
    else page = tail;
    assert.ok(page, `假接口没有为游标 before=${before} after=${after} 准备响应`);
    return { ok: true, status: 200, json: async () => page };
  };
  return { fetchImpl, seen };
}

// 顺序守卫（两条路径都往同一缓存里合：翻了页再增量，更早条目不能丢）。
// 注：这条顺序用例在旧实现下也会通过（旧实现里 `cached` 在请求发起时已解析、且翻页是另一次
// 请求）；真正把旧实现打红的是下面「请求在途期间翻页」那条。
test("F-1 回归：翻页取到更早条目 → 随后增量刷新 → 更早条目不得丢", async () => {
  const { fetchImpl, seen } = makeApi(defaultPages());
  const { conversationDetailCache, loadConversationDetail, loadOlderConversationDetail } = makeRuntime(fetchImpl);

  // 首次加载：只带尾部（无游标）。
  const first = await loadConversationDetail("7");
  assert.deepEqual(idsOf(first), [101, 102], "首次只拿到尾部一批");
  assert.equal(first.hasOlder, true);
  assert.equal(first.afterCursor, "after:102");

  // 用户向上翻页：更早一批前插进缓存。
  const older = await loadOlderConversationDetail("7");
  assert.deepEqual(idsOf(older), [50, 51, 101, 102], "翻页后缓存含更早条目（时间正序）");

  // 随后触发增量刷新（force + 有缓存 → 带 afterCursor 只取新增）。
  const merged = await loadConversationDetail("7", { force: true });
  assert.ok(seen.some(({ after }) => after === "after:102"), "增量请求带的是原来的 afterCursor 锚点");
  assert.deepEqual(idsOf(merged), [50, 51, 101, 102, 201, 202], "增量合并后：更早条目 50,51 必须还在，新增 201,202 也进来");
  assert.deepEqual(idsOf(conversationDetailCache.get("7")), [50, 51, 101, 102, 201, 202], "缓存与返回值口径一致");
  assert.equal(merged.afterCursor, "after:202", "增量锚点推进到新增的最后一条");
});

// F-1 的真复现：增量请求已发出、响应未回时用户翻了页。旧实现以「请求发起前的陈旧快照」
// 做合并基线 → 合并后直接覆盖缓存 → 更早条目被静默丢弃。
test("F-1 回归：增量请求在途期间用户翻页，合并基线取合并时刻的当前缓存（与翻页路径一致）", async () => {
  let runtimeRef = null;
  // 增量请求发出之后、响应交付之前，插入一次用户触发的「加载更早」（真实并发时序）。
  const { fetchImpl } = makeApi({
    ...defaultPages(),
    onRequest: async ({ after }) => {
      if (after === "after:102" && runtimeRef) {
        const { loadOlderConversationDetail } = runtimeRef;
        runtimeRef = null; // 只插一次，避免递归
        const older = await loadOlderConversationDetail("7");
        assert.deepEqual(idsOf(older), [50, 51, 101, 102], "并发的翻页先把更早条目写进缓存");
      }
    },
  });
  const runtime = makeRuntime(fetchImpl);
  runtimeRef = runtime;

  await runtime.loadConversationDetail("7"); // 首次：尾部 101,102
  const merged = await runtime.loadConversationDetail("7", { force: true }); // 增量在途期间并发翻页
  assert.deepEqual(idsOf(merged), [50, 51, 101, 102, 201, 202], "增量合并基线取合并时刻的缓存：并发的更早条目不丢");
  assert.deepEqual(idsOf(runtime.conversationDetailCache.get("7")), [50, 51, 101, 102, 201, 202]);
});

test("F-1 底线：增量无新增时也不得丢掉已翻到的更早条目", async () => {
  const { fetchImpl } = makeApi({
    ...defaultPages(),
    newer: { "after:102": makePage([entry(101), entry(102)], { hasOlder: false }) },
  });
  const { conversationDetailCache, loadConversationDetail, loadOlderConversationDetail } = makeRuntime(fetchImpl);
  await loadConversationDetail("8");
  await loadOlderConversationDetail("8");
  const merged = await loadConversationDetail("8", { force: true });
  assert.deepEqual(idsOf(merged), [50, 51, 101, 102], "增量为空时也不得丢掉已翻到的更早条目");
  assert.deepEqual(idsOf(conversationDetailCache.get("8")), [50, 51, 101, 102]);
});

// 票 #68 F-4：服务端把「还有新增没取完」改到独立字段 hasMore，
// 增量响应的 hasOlder 恒为 false；「还有没有更早」由已加载基线决定，不得被增量页覆盖。
test("#68 F-4 契约：增量响应 hasOlder 恒 false，「还有更早」跟随已加载基线", async () => {
  const { fetchImpl } = makeApi({
    tail: makePage([entry(101), entry(102)], { hasOlder: true }),
    newer: { "after:102": makePage([entry(201)], { hasOlder: false }) },
  });
  const { loadConversationDetail } = makeRuntime(fetchImpl);
  const first = await loadConversationDetail("9");
  assert.equal(first.hasOlder, true, "尾部报「还有更早」");
  const merged = await loadConversationDetail("9", { force: true });
  assert.equal(merged.hasOlder, true, "增量响应的 hasOlder=false 不得抹掉基线的「还有更早」");
  assert.deepEqual(idsOf(merged), [101, 102, 201]);
});
