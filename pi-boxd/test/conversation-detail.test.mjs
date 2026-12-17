// 会话详情：尾部优先分页 + 向更早翻页 + 向更新增量（票 #54 / spec #52 / ADR 0006）。
//
// 活体 HTTP 验证（真实 durable harness + buildExtraRoutes 起真 HTTP 服务，不打桩）：
// - AC-1 尾部件数 ≤200 且体量 ≤512KB（先到者为准），响应带 hasOlder 与翻页游标；
// - AC-2 必含最后一个完整对话轮次；单轮超 512KB 允许超限但不切半；
// - AC-3 字节按剔除图片 base64 后计量；响应不携带图片 base64；
// - AC-4 附件元数据仍在（缩略图仍可加载），正文渲染口径不变；
// - AC-5 向更早翻页（游标，时间正序）、AC-6 向更新增量；
// - AC-7 旧全量语义不可用（默认响应只给尾部，不带全部历史）。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AgentDoc } from "@earendil-works/pi-durable";

const root = await mkdtemp(join(tmpdir(), "pibox-conv-detail-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
process.env.PI_BOX_USER_SKILLS_DIR = join(root, "skills-user");
process.env.PI_BOX_BUILTIN_SKILLS_DIR = join(root, "skills-builtin");
process.env.PI_BOX_MCP_CONFIG = join(root, "mcp.json");
await mkdir(join(root, "workspace"), { recursive: true });
await mkdir(join(root, "meta"), { recursive: true });
await writeFile(join(root, "mcp.json"), JSON.stringify({ mcpServers: {} }));

const { initProvider } = await import("../src/model.mjs");
const { createHarness } = await import("../src/harness.mjs");
const { buildExtraRoutes } = await import("../src/routes.mjs");
const { DETAIL_MAX_BYTES, DETAIL_MAX_ENTRIES, entryBytes, stripImageData } = await import("../src/conversation-detail.mjs");

await initProvider();
const { harness, context, mcpBridge } = await createHarness();
harness.resume();

// 起一个只挂真实 extraRoutes 的 HTTP 服务（与线上同一 handler）。
const routes = buildExtraRoutes(harness, context, mcpBridge);
const server = createServer((req, res) => {
  const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
  const route = routes[pathname];
  if (!route) {
    res.writeHead(404);
    return res.end("not found");
  }
  return route.handler(req, res);
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}`;

test.after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  await harness.close(context);
  await mcpBridge.close();
  await rm(root, { recursive: true, force: true });
});

let conversationSeq = 0;

/** 新建一个独立会话（带 cwd 的 AgentDoc），每个测试互不干扰。 */
async function newConversation() {
  conversationSeq += 1;
  const cwd = join(root, "workspace", `conv-${conversationSeq}`);
  await mkdir(cwd, { recursive: true });
  const created = await harness.createConversation({
    ownership: { kind: "ownerless" },
    agent: { model: async () => "x", cwd },
  }, context);
  return { id: created.id, cwd };
}

/** 往指定会话追加一条 entry。 */
async function append(conv, entry) {
  await conv.commit((tx) => tx.appendEntry(conv.id, entry), context);
}

/** 造一个「用户消息 + 助手回复」的完整对话轮次（1 个轮次 = 2 条 entry）。 */
async function appendTurn(conv, index, { userBytes = 0, assistantBytes = 0 } = {}) {
  const pad = (n) => (n > 0 ? ` ${"x".repeat(n)}` : "");
  await append(conv, {
    kind: "pi.user",
    model: [{ role: "user", content: [{ type: "text", text: `问题 ${index}${pad(userBytes)}` }], timestamp: 1000 + index * 2 }],
  });
  await append(conv, {
    kind: "pi.assistant",
    model: [{
      role: "assistant",
      content: [{ type: "text", text: `回答 ${index}${pad(assistantBytes)}` }],
      stopReason: "endTurn",
      timestamp: 1001 + index * 2,
    }],
  });
}

/** 读会话全量历史（只为对照用，经 durable 直接读）。 */
async function readAll(id) {
  const conversation = await harness.conversation(id, context);
  const out = [];
  let cursor;
  do {
    const page = await conversation.entries({ order: "ascending" }, 5000, cursor, context);
    out.push(...page.items);
    cursor = page.next;
  } while (cursor);
  return out;
}

async function getDetail(id, query = "") {
  const res = await fetch(`${base}/api/conversation?id=${id}${query}`);
  assert.equal(res.status, 200);
  const body = await res.text();
  return { json: JSON.parse(body), rawBytes: Buffer.byteLength(body, "utf8") };
}

test("AC-1：尾部件数 ≤200，响应带 hasOlder 与翻页游标", async () => {
  const { id } = await newConversation();
  const conv = await harness.conversation(id, context);
  // 造 260 个轮次（520 条 entry）——超过条数上限。
  for (let i = 0; i < 260; i += 1) await appendTurn(conv, i);
  const { json } = await getDetail(id);
  assert.ok(json.entries.length <= DETAIL_MAX_ENTRIES, `条数 ${json.entries.length} 应 ≤200`);
  assert.equal(json.entries.length, DETAIL_MAX_ENTRIES, "体量没超时条数闸门先到：正好 200 条");
  assert.equal(json.hasOlder, true, "还有更早内容");
  assert.match(json.olderCursor, /^before:\d+$/, "带继续翻页的游标");
  assert.match(json.afterCursor, /^after:\d+$/, "带向更新增量的锚点");
  // 时间正序：id 严格递增。
  const ids = json.entries.map((e) => Number(e.id));
  assert.deepEqual(ids, [...ids].sort((a, b) => a - b));
  // 尾部：最后一条就是全量历史的最新一条。
  const all = await readAll(id);
  assert.equal(ids.at(-1), Number(all.at(-1).id), "最后一条应是会话的最新一条");
});

test("AC-1/AC-3：体量闸门先到（≤512KB，按剔除图片 base64 之后计）", async () => {
  const { id } = await newConversation();
  const conv = await harness.conversation(id, context);
  // 每条 entry 约 8KB 文本 → 200 条约 1.6MB；造 100 轮（200 条）后体量会先于条数触闸。
  for (let i = 0; i < 100; i += 1) await appendTurn(conv, i, { userBytes: 4000, assistantBytes: 4000 });
  const { json } = await getDetail(id);
  assert.ok(json.entries.length < DETAIL_MAX_ENTRIES, `体量闸门先到，条数 ${json.entries.length} 不到 200`);
  const bytes = json.entries.reduce((sum, entry) => sum + entryBytes(entry), 0);
  assert.ok(bytes <= DETAIL_MAX_BYTES, `剔除图片后的体量 ${bytes} 应 ≤512KB`);
  assert.equal(json.hasOlder, true);
  // 再多带一条就会超限：闸门是紧的（不是保守地少给）。
  const all = await readAll(id);
  const oldest = Number(json.entries[0].id);
  const nextOlder = all.find((entry) => Number(entry.id) === oldest - 1);
  assert.ok(nextOlder, "应存在更早的下一条");
  assert.ok(bytes + entryBytes(nextOlder, id) > DETAIL_MAX_BYTES, "下一条会跨过上限：闸门贴着上限");
});

test("AC-2：尾部一定包含最后一个完整对话轮次（单轮超 512KB 允许超限但不切半）", async () => {
  const { id } = await newConversation();
  const conv = await harness.conversation(id, context);
  for (let i = 0; i < 5; i += 1) await appendTurn(conv, i);
  // 造一个超大的最后一轮：用户消息 600KB（单条就超 512KB）。
  const big = "y".repeat(600 * 1024);
  await append(conv, { kind: "pi.user", model: [{ role: "user", content: [{ type: "text", text: big }], timestamp: 9_000_001 }] });
  await append(conv, {
    kind: "pi.assistant",
    model: [{ role: "assistant", content: [{ type: "text", text: "大轮次的回答" }], stopReason: "endTurn", timestamp: 9_000_002 }],
  });
  const { json } = await getDetail(id);
  const raw = json.entries.map((entry) => JSON.stringify(entry.model ?? ""));
  assert.ok(raw.some((text) => text.includes("y".repeat(100))), "超大的用户消息在尾部里");
  assert.ok(raw.some((text) => text.includes("大轮次的回答")), "该轮的助手输出也在尾部里");
  const bytes = json.entries.reduce((sum, entry) => sum + entryBytes(entry), 0);
  assert.ok(bytes > DETAIL_MAX_BYTES, "单轮超限：允许超出字节上限");
  // 不得把一轮切成两半：最后一轮的两条都在，且顺序是用户消息 → 助手输出。
  assert.deepEqual(json.entries.slice(-2).map((entry) => entry.kind), ["pi.user", "pi.assistant"], "最后一轮完整");
});

test("AC-2：轮次起点在前、助手输出在后时，尾部仍把整轮纳入（不是只给助手输出）", async () => {
  const { id } = await newConversation();
  const conv = await harness.conversation(id, context);
  // 先造一个超长的一轮：用户消息 + 20 条工具结果 + 助手输出（中间条目多，尾部按条数会切进这轮中间）。
  await append(conv, { kind: "pi.user", model: [{ role: "user", content: [{ type: "text", text: "这一轮的起点" }], timestamp: 1 }] });
  for (let i = 0; i < 20; i += 1) {
    await append(conv, {
      kind: "pi.tool-result",
      model: [{ role: "toolResult", toolCallId: `c${i}`, content: [{ type: "text", text: `工具结果 ${i}` }], timestamp: 2 + i }],
    });
  }
  await append(conv, {
    kind: "pi.assistant",
    model: [{ role: "assistant", content: [{ type: "text", text: "这一轮的最终回答" }], stopReason: "endTurn", timestamp: 30 }],
  });
  const { json } = await getDetail(id);
  const texts = json.entries.map((entry) => JSON.stringify(entry.model ?? ""));
  assert.ok(texts.some((text) => text.includes("这一轮的起点")), "轮次起点（用户消息）必须纳入尾部");
  assert.equal(texts.at(-1).includes("这一轮的最终回答"), true, "轮次结尾也在尾部");
  // 窗口内的条目顺序：用户消息是该轮的第一条。
  const idx = json.entries.findIndex((entry) => JSON.stringify(entry.model ?? "").includes("这一轮的起点"));
  assert.equal(idx, 0, "该轮从用户消息起：尾部第一条就是它");
});

test("AC-3：图片 base64 不在响应里，字节按剔除之后计，附件元数据与占位口径不变", async () => {
  const { id } = await newConversation();
  const conv = await harness.conversation(id, context);
  // 造一条带图片 base64 的 entry（image block 的 data 是 base64）。
  const base64 = Buffer.from("z".repeat(300 * 1024)).toString("base64");
  await append(conv, {
    kind: "app.user-attachments",
    data: {
      attachments: [{ path: ".pi-box/uploads/shot.png", name: "shot.png", size: 300 * 1024, inline: true, mimeType: "image/png" }],
    },
    model: [{
      role: "user",
      content: [
        { type: "text", text: "看这张图" },
        { type: "image", data: base64, mimeType: "image/png" },
      ],
      timestamp: 9_100_001,
    }],
  });
  await append(conv, {
    kind: "pi.assistant",
    model: [{ role: "assistant", content: [{ type: "text", text: "看到了" }], stopReason: "endTurn", timestamp: 9_100_002 }],
  });
  const { json, rawBytes } = await getDetail(id);
  const raw = JSON.stringify(json);
  assert.equal(raw.includes(base64.slice(0, 200)), false, "响应里不得带图片 base64 数据");
  assert.equal(/[a-z0-9+/]{500,}={0,2}/i.test(raw), false, "响应里不含任何长 base64 串");
  // image block 仍在响应里（只是剥离了 data），data 换成占位。
  const imageEntry = json.entries.find((entry) => JSON.stringify(entry.model ?? "").includes('"type":"image"'));
  assert.ok(imageEntry, "条目仍在响应里（只是剥离了 base64）");
  assert.equal(JSON.stringify(imageEntry).includes('"data":"[image omitted]"'), true, "image block 的 data 换成占位");
  // 体量按剔除之后计：远小于图片原体积。
  assert.ok(rawBytes < 512 * 1024, `响应体量 ${rawBytes} 应远小于图片原体积`);
  // 附件元数据（缩略图用）仍完整。
  assert.deepEqual(imageEntry.data.attachments[0].path, ".pi-box/uploads/shot.png");
  assert.equal(imageEntry.data.attachments[0].inline, true);
  assert.equal(imageEntry.data.attachments[0].mimeType, "image/png");
  // 正文渲染口径不变：剥离后的纯图片消息文字为空（不出现「[image]」占位字样）。
  const stripped = stripImageData([{ role: "user", content: [{ type: "image", data: base64, mimeType: "image/png" }] }]);
  const messageText = (msg) => (Array.isArray(msg.content)
    ? msg.content.map((part) => (part?.type === "text" ? part.text ?? "" : part?.type === "image" ? "" : `[${part?.type}]`)).join("\n").trim()
    : String(msg.content ?? ""));
  assert.equal(messageText(stripped[0]), "", "纯图片消息不出现占位字样");
});

test("AC-4：附件缩略图仍可加载（附件预览端点读到文件），元数据仍完整", async () => {
  const { id, cwd } = await newConversation();
  const conv = await harness.conversation(id, context);
  const dir = join(cwd, ".pi-box", "uploads");
  await mkdir(dir, { recursive: true });
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  );
  const fileName = "shot.png";
  await writeFile(join(dir, fileName), png);
  await append(conv, {
    kind: "app.user-attachments",
    data: { attachments: [{ path: `.pi-box/uploads/${fileName}`, name: fileName, size: png.length, inline: true, mimeType: "image/png" }] },
    model: [{ role: "user", content: [{ type: "text", text: "看图" }], timestamp: 9_200_001 }],
  });
  const { json } = await getDetail(id);
  const entry = json.entries.find((item) => item.kind === "app.user-attachments"
    && item.data?.attachments?.some((att) => att.path === `.pi-box/uploads/${fileName}`));
  assert.ok(entry, "带附件的 entry 在尾部里");
  const attachment = entry.data.attachments[0];
  assert.equal(attachment.name, fileName);
  assert.equal(attachment.size, png.length);
  assert.equal(entry.conversationId, String(id), "缩略图链接靠 conversationId 定位 cwd");
  // 预览端点：按响应里的 conversationId + path 请求，拿到图片本体。
  const preview = await fetch(
    `${base}/api/attachments/preview?conversationId=${encodeURIComponent(entry.conversationId)}&path=${encodeURIComponent(attachment.path)}`,
  );
  assert.equal(preview.status, 200);
  assert.match(preview.headers.get("content-type") ?? "", /image\/png/);
  assert.deepEqual(Buffer.from(await preview.arrayBuffer()), png);
});

test("AC-5：向更早翻页——按游标取更早一批，按时间正序，能一路翻到最早且不重不漏", async () => {
  const { id } = await newConversation();
  const conv = await harness.conversation(id, context);
  // 造 300 个短轮次（600 条 entry）：条数闸门会先到，能翻多页。
  for (let i = 0; i < 300; i += 1) await appendTurn(conv, i);
  const seen = [];
  let page = (await getDetail(id)).json;
  seen.push(...page.entries.map((e) => Number(e.id)));
  let guard = 0;
  while (page.hasOlder) {
    assert.ok(page.olderCursor, "hasOlder 必须带游标");
    page = (await getDetail(id, `&before=${encodeURIComponent(page.olderCursor)}`)).json;
    const ids = page.entries.map((e) => Number(e.id));
    assert.ok(ids.length > 0, "每一页都要有条目");
    assert.deepEqual(ids, [...ids].sort((a, b) => a - b), "每页按时间正序");
    assert.ok(ids.at(-1) < seen[0], "更早一批全部严格早于已加载的最早一条");
    seen.unshift(...ids);
    guard += 1;
    assert.ok(guard < 100, "翻页次数有上限，不无限循环");
  }
  assert.ok(guard >= 2, "超过一个 200 条页，确实翻了多页");
  // 翻到底：拼起来应等于完整历史（不重不漏）。
  const all = await readAll(id);
  assert.deepEqual(seen, all.map((entry) => Number(entry.id)), "向更早翻页拼起来应等于完整历史（不重不漏）");
});

test("AC-6：向更新增量——按 afterCursor 只取新增，按时间正序", async () => {
  const { id } = await newConversation();
  const conv = await harness.conversation(id, context);
  for (let i = 0; i < 3; i += 1) await appendTurn(conv, i);
  const before = (await getDetail(id)).json;
  const latestBefore = Number(before.latestId);
  // 尚无新增：增量返回空，且不重发已加载的条目。
  const empty = (await getDetail(id, `&after=${encodeURIComponent(before.afterCursor)}`)).json;
  assert.equal(empty.entries.length, 0, "没有新增时返回空");
  // 追加两条新 entry。
  await appendTurn(conv, 5000);
  const after = (await getDetail(id, `&after=${encodeURIComponent(before.afterCursor)}`)).json;
  assert.equal(after.entries.length, 2, "只返回锚点之后的新增");
  assert.ok(after.entries.every((entry) => Number(entry.id) > latestBefore), "全部晚于锚点");
  const ids = after.entries.map((e) => Number(e.id));
  assert.deepEqual(ids, [...ids].sort((a, b) => a - b), "按时间正序");
  assert.match(after.afterCursor, /^after:\d+$/, "增量响应带新的锚点");
  assert.equal(Number(after.latestId), ids.at(-1));
});

test("AC-7：旧全量语义下线——无游标时只给尾部，不把全部历史一次性返回", async () => {
  const { id } = await newConversation();
  const conv = await harness.conversation(id, context);
  for (let i = 0; i < 260; i += 1) await appendTurn(conv, i);
  const all = await readAll(id);
  assert.ok(all.length > DETAIL_MAX_ENTRIES, "全量历史远超 200 条（前提成立）");
  const { json } = await getDetail(id);
  assert.ok(json.entries.length < all.length, "默认响应不是全量历史");
  assert.equal(json.hasOlder, true);
  // 旧的全量读取函数已不在导出里（不保留兼容层）。
  const routesModule = await import("../src/routes.mjs");
  assert.equal("loadConversationEntries" in routesModule, false, "旧的全量读取函数已下线");
  // 会话不存在 → 404（旧语义下的边界仍正常）。
  const missing = await fetch(`${base}/api/conversation?id=99999999`);
  assert.equal(missing.status, 404);
  // AgentDoc 在（证明 cwd 与缩略图定位的前提）：这里只确认测试没有依赖未初始化状态。
  const doc = await harness.snapshot(AgentDoc, id, context);
  assert.ok(doc?.cwd, "会话有 cwd");
});
