// 会话详情分页读取层的直接调用测试（票 #322 AC-5）：不经过 HTTP，
// 断言与抽取前（routes.mjs 内联实现）相同的输出与边界语义（ADR 0006）。
import test from "node:test";
import assert from "node:assert/strict";

// 本模块只依赖纯函数层 conversation-detail.mjs（无 env / IO 副作用），可直接 import。
const { loadConversationDetail, pageOfEntries } = await import("../src/conversation-detail-read.mjs");

/** 造一个按 durable 口径可分页的假 conversation，并记录实际扫过的条目数与读取次数。 */
function fakeConversation(turns) {
  const all = [];
  for (let turn = 0; turn < turns; turn += 1) {
    const base = turn * 2 + 1;
    all.push({ id: base, kind: "pi.user", data: null, model: [{ role: "user", content: [{ type: "text", text: `问题 ${turn}` }] }] });
    all.push({ id: base + 1, kind: "pi.assistant", data: null, model: [{ role: "assistant", content: [{ type: "text", text: `回答 ${turn}` }], stopReason: "endTurn" }] });
  }
  const stats = { scanned: 0, calls: 0 };
  const conversation = {
    async entries(query, limit, cursor) {
      stats.calls += 1;
      let items = query.order === "descending" ? [...all].reverse() : [...all];
      if (query.maxEntryId !== undefined) items = items.filter((entry) => entry.id <= query.maxEntryId);
      if (query.minEntryId !== undefined) items = items.filter((entry) => entry.id >= query.minEntryId);
      const items_ = items.slice(0, limit);
      stats.scanned += items_.length;
      const rest = items.slice(limit);
      return { items: items_, next: rest.length > 0 ? { after: items_.at(-1).id } : undefined };
    },
  };
  return { conversation, stats };
}

/** 包一层 harness 替身：conversation(id) 恒返回给定对象。 */
function stubHarness(conversation) {
  return { conversation: async () => conversation };
}

test("会话不存在：返回 undefined（路由层据此回 404）", async () => {
  const missing = { conversation: async () => undefined };
  assert.equal(await loadConversationDetail(missing, "42", {}, {}), undefined);
});

test("默认尾部：时间正序、含最后完整轮次，字段与游标形状不变", async () => {
  const { conversation } = fakeConversation(3); // 6 条，未触闸门
  const page = await loadConversationDetail(stubHarness(conversation), "42", {}, {});
  assert.equal(page.id, "42");
  assert.deepEqual(page.entries.map((entry) => Number(entry.id)), [1, 2, 3, 4, 5, 6], "时间正序");
  assert.equal(page.entries[0].conversationId, "42", "响应条目带 conversationId");
  assert.equal(page.hasOlder, false);
  assert.equal(page.olderCursor, null, "没有更早内容时 olderCursor 为 null");
  assert.equal(page.afterCursor, "after:6");
  assert.equal(page.latestId, "6");
});

test("默认尾部超条数闸门：只给最后一页 200 条，hasOlder=true，游标指向窗口边界", async () => {
  const { conversation } = fakeConversation(260); // 520 条 > 200
  const page = await loadConversationDetail(stubHarness(conversation), "42", {}, {});
  assert.equal(page.entries.length, 200, "条数闸门先到");
  assert.equal(page.hasOlder, true);
  assert.match(page.olderCursor, /^before:\d+$/, "带向更早翻页的游标");
  assert.equal(page.latestId, "520", "最新一条在页尾");
  const ids = page.entries.map((entry) => Number(entry.id));
  assert.deepEqual(ids, [...ids].sort((a, b) => a - b), "时间正序");
});

test("向更早翻页：只读有界窗口（不从最早一条扫起），hasOlder 由窗口外探针决定", async () => {
  const { conversation, stats } = fakeConversation(500); // 1000 条
  const page = await loadConversationDetail(stubHarness(conversation), "42", {}, { before: 1000 });
  assert.ok(stats.scanned <= 501, `扫描量 ${stats.scanned} 应在一页（500）+ 探针（1）以内`);
  assert.ok(stats.calls <= 2, `读取次数 ${stats.calls} 应不超过窗口读 + 探针两次`);
  assert.equal(page.entries.length, 200);
  assert.equal(page.entries.at(-1).id, "999", "最靠近锚点的一条在页尾");
  assert.equal(page.hasOlder, true, "窗口外还有更早内容");
  assert.match(page.olderCursor, /^before:800$/, "继续翻页的锚点指向窗口最早一条");
});

test("向更早翻页到底：窗口外没有更早条目时 hasOlder=false", async () => {
  const { conversation } = fakeConversation(2); // 4 条
  const page = await loadConversationDetail(stubHarness(conversation), "42", {}, { before: 3 });
  assert.deepEqual(page.entries.map((entry) => Number(entry.id)), [1, 2]);
  assert.equal(page.hasOlder, false);
  assert.equal(page.olderCursor, null);
});

test("向更新增量：锚点之后的新增，时间正序，hasMore 表达「还有新增没取完」", async () => {
  const { conversation } = fakeConversation(260); // 520 条，锚点后 420 条 > 200 闸门
  const page = await loadConversationDetail(stubHarness(conversation), "42", {}, { after: 100 });
  assert.equal(page.entries[0].id, "101", "锚点之后的第一条");
  assert.equal(page.hasOlder, false, "增量方向 hasOlder 严格为 false");
  assert.equal(page.hasMore, true, "新增多于闸门容量：hasMore=true");
  assert.equal(page.entries.length, 200);
});

test("pageOfEntries：增量分支带 hasMore，尾部/翻页分支不带该字段", () => {
  const entries = [1, 2, 3].map((id) => ({ id, kind: "pi.user", data: null, model: null }));
  const newer = pageOfEntries("42", entries, { after: 1 });
  assert.equal(newer.hasMore, false, "新增 2 条未超闸门：hasMore=false");
  assert.equal("hasMore" in pageOfEntries("42", entries, {}), false, "尾部分支无 hasMore 字段");
  assert.equal("hasMore" in pageOfEntries("42", entries, { before: 3 }), false, "翻页分支无 hasMore 字段");
});