// 票 #690 / #784：blob（工件）用户审计入口 —— GET /api/blobs 列表 + GET /api/blobs/<id> 下载/Range。
//
// 覆盖（逐条对应 issue 的 AC）：
// - #784 AC-1：kind/project 筛选（非法 kind → 400 JSON）、page/pageSize 收敛与越界分页；
// - #784 AC-2：响应形状 { entries, total, page, pageSize, projects }、createdAt 倒序、无 truncated；
// - #784 AC-3：conversationId 精确匹配保留、可与 kind/project 叠加；
// - #690：text/image 内联、binary 下载（Content-Disposition）、单段 Range（206/416）、HEAD、
//   404/400 JSON 错误、不泄漏 DATA_DIR（认证由 installSessionAuth 内侧接线保证，见 index.mjs）。
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createHash, randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { createIsolatedTestEnv } from "./helpers/isolated-env.mjs";

// 运行时隔离（pi-box-runtime-guard）：动态 import 之前先隔离 env，并断言不在生产路径。
const root = createIsolatedTestEnv("pi-boxd-blob-routes-test-");
assert.ok(!root.includes("/home/agent/.pi-boxd"));

const paths = await import("../src/paths.mjs");
assert.ok(paths.DATA_DIR.startsWith(root), "DATA_DIR 必须落在临时根下");

const { initProvider } = await import("../src/model.mjs");
await initProvider();
const { createHarness } = await import("../src/harness.mjs");
const { harness, context, mcpBridge } = await createHarness();
const { putBlob } = await import("../src/blob.mjs");
const { blobRoutes, installBlobRoutes, isBlobDownloadRequest } = await import("../src/routes-blobs.mjs");

const TEXT = Buffer.from("blob 审计文本 0123456789");
const PNG_1PX = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);
const BIN = Buffer.from([0x00, 0x01, 0x02, 0xff, 0x7f, 0x10]);

const textMeta = await putBlob({ conversationId: "conv-a", project: "demo", agentPath: "dev", name: "报告.txt", buffer: TEXT });
const pngMeta = await putBlob({ conversationId: "conv-b", project: "demo", name: "pic.png", buffer: PNG_1PX });
const binMeta = await putBlob({ conversationId: "conv-a", project: "demo", name: "data.bin", buffer: BIN });
// #784：projects 去重排序用数据（alpha 出现两次 → 去重；无 project 的不计入）。
const alphaMeta = await putBlob({ conversationId: "conv-c", project: "alpha", name: "a.txt", buffer: TEXT });
const alpha2Meta = await putBlob({ conversationId: "conv-d", project: "alpha", name: "b.txt", buffer: TEXT });
await putBlob({ conversationId: "conv-c", name: "no-project.txt", buffer: TEXT });
// #784：分页切片用数据 —— conv-page 下 5 个 text blob，配 page/pageSize 验证切页。
const pageMetas = [];
for (let i = 0; i < 5; i++) {
  pageMetas.push(await putBlob({ conversationId: "conv-page", project: "demo", name: `p${i}.txt`, buffer: TEXT }));
}

// 真实 HTTP 服务：extraRoutes 风格的精确匹配 + installBlobRoutes 监听器层（与 index.mjs 同一接线方式）。
const routes = blobRoutes();
const server = createServer((req, res) => {
  const pathname = (req.url ?? "/").split("?")[0];
  const route = routes[pathname];
  if (route !== undefined) return route.handler(req, res);
  res.writeHead(404);
  res.end("not found");
});
installBlobRoutes(server);
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}`;

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await harness.close(context).catch(() => {});
  await mcpBridge.close().catch(() => {});
  await rm(root, { recursive: true, force: true });
});

// ── #784 AC-2：响应形状与倒序 ────────────────────────────────────────────

test("#784 AC-2：GET /api/blobs 返回 { entries, total, page, pageSize, projects }，无 truncated", async () => {
  const res = await fetch(`${base}/api/blobs`);
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.truncated, undefined, "不再返回 truncated 字段");
  assert.deepEqual(Object.keys(data).sort(), ["entries", "page", "pageSize", "projects", "total"]);
  assert.equal(data.page, 1);
  assert.equal(data.pageSize, 50);
  // total = 筛选后（未筛选 = 全库）总条数；缺省 pageSize=50 容纳下全部测试数据。
  const ids = data.entries.map((entry) => entry.id);
  assert.equal(data.total, ids.length);
  assert.ok(ids.includes(textMeta.id) && ids.includes(pngMeta.id) && ids.includes(binMeta.id));
  for (const entry of data.entries) {
    for (const field of ["id", "name", "size", "sha256", "mime", "kind", "project", "agentPath", "createdAt"]) {
      assert.ok(field in entry, `条目缺少字段 ${field}`);
    }
  }
  const [text] = data.entries.filter((entry) => entry.id === textMeta.id);
  assert.equal(text.name, "报告.txt");
  assert.equal(text.size, TEXT.length);
  assert.equal(text.sha256, createHash("sha256").update(TEXT).digest("hex"));
  assert.equal(text.mime, "text/plain");
  assert.equal(text.kind, "text");
  assert.equal(text.project, "demo");
  assert.equal(text.agentPath, "dev");
});

test("#784 AC-2：entries 按 createdAt 倒序（同刻按 id 保证确定性）", async () => {
  const data = await (await fetch(`${base}/api/blobs`)).json();
  const entries = data.entries;
  assert.ok(entries.length > 1);
  for (let i = 1; i < entries.length; i++) {
    const prev = entries[i - 1];
    const cur = entries[i];
    assert.ok(prev.createdAt >= cur.createdAt, `createdAt 不是倒序：${prev.createdAt} 在 ${cur.createdAt} 之前`);
    if (prev.createdAt === cur.createdAt) {
      assert.ok(prev.id > cur.id, `同刻未按 id 倒序保确定性：${prev.id} / ${cur.id}`);
    }
  }
});

test("#784 AC-2：projects = 全库非空 project 去重排序（不受筛选影响）", async () => {
  const data = await (await fetch(`${base}/api/blobs`)).json();
  assert.deepEqual(data.projects, ["alpha", "demo"]);
  // 叠加筛选后 projects 仍是全库口径。
  const filtered = await (await fetch(`${base}/api/blobs?kind=image`)).json();
  assert.deepEqual(filtered.projects, ["alpha", "demo"]);
});

// ── #784 AC-1：kind / project 筛选与分页参数收敛 ─────────────────────────

test("#784 AC-1：kind 单条件精确筛选", async () => {
  const data = await (await fetch(`${base}/api/blobs?kind=image`)).json();
  assert.deepEqual(data.entries.map((entry) => entry.id), [pngMeta.id]);
  assert.equal(data.total, 1);
  const textOnly = await (await fetch(`${base}/api/blobs?kind=text`)).json();
  for (const entry of textOnly.entries) assert.equal(entry.kind, "text");
  const binOnly = await (await fetch(`${base}/api/blobs?kind=binary`)).json();
  assert.deepEqual(binOnly.entries.map((entry) => entry.id), [binMeta.id]);
});

test("#784 AC-1：非法 kind 枚举值返回 400 JSON 错误", async () => {
  const res = await fetch(`${base}/api/blobs?kind=zip`);
  assert.equal(res.status, 400);
  assert.match(res.headers.get("content-type") ?? "", /application\/json/);
  const data = await res.json();
  assert.match(data.error, /Invalid kind/);
});

test("#784 AC-1：project 单条件精确匹配", async () => {
  const data = await (await fetch(`${base}/api/blobs?project=alpha`)).json();
  assert.deepEqual(data.entries.map((entry) => entry.id).sort(), [alphaMeta.id, alpha2Meta.id].sort());
  assert.equal(data.total, 2);
  const none = await (await fetch(`${base}/api/blobs?project=no-such-project`)).json();
  assert.deepEqual(none.entries, []);
  assert.equal(none.total, 0);
});

test("#784 AC-1：kind + project 组合筛选可叠加", async () => {
  const data = await (await fetch(`${base}/api/blobs?kind=text&project=alpha`)).json();
  assert.deepEqual(data.entries.map((entry) => entry.id).sort(), [alphaMeta.id, alpha2Meta.id].sort());
  // 无交集条件 → 空集。
  const empty = await (await fetch(`${base}/api/blobs?kind=binary&project=alpha`)).json();
  assert.deepEqual(empty.entries, []);
  assert.equal(empty.total, 0);
});

test("#784 AC-1：分页边界——缺省值 / pageSize>200 收敛 / pageSize<1 取 50 / 非法值", async () => {
  const dflt = await (await fetch(`${base}/api/blobs`)).json();
  assert.equal(dflt.page, 1);
  assert.equal(dflt.pageSize, 50);

  const big = await (await fetch(`${base}/api/blobs?pageSize=300`)).json();
  assert.equal(big.pageSize, 200);

  const zero = await (await fetch(`${base}/api/blobs?pageSize=0`)).json();
  assert.equal(zero.pageSize, 50);
  const negative = await (await fetch(`${base}/api/blobs?pageSize=-3`)).json();
  assert.equal(negative.pageSize, 50);

  const badPage = await (await fetch(`${base}/api/blobs?page=abc`)).json();
  assert.equal(badPage.page, 1);
  const badSize = await (await fetch(`${base}/api/blobs?pageSize=xyz`)).json();
  assert.equal(badSize.pageSize, 50);
});

test("#784 AC-1：分页切页与越界 page（空 entries、total 不变）", async () => {
  const page1 = await (await fetch(`${base}/api/blobs?conversationId=conv-page&page=1&pageSize=2`)).json();
  assert.equal(page1.total, 5);
  assert.equal(page1.entries.length, 2);
  const page2 = await (await fetch(`${base}/api/blobs?conversationId=conv-page&page=2&pageSize=2`)).json();
  assert.equal(page2.total, 5);
  assert.equal(page2.entries.length, 2);
  // 期望 = 5 条按 createdAt 倒序（同刻按 id）后的前 4 条，而非插入序前 4 条。
  const expected = [...pageMetas]
    .sort((a, b) => (a.createdAt !== b.createdAt
      ? (a.createdAt < b.createdAt ? 1 : -1)
      : (a.id < b.id ? 1 : -1)))
    .slice(0, 4)
    .map((meta) => meta.id)
    .sort();
  assert.deepEqual(
    [...page1.entries, ...page2.entries].map((entry) => entry.id).sort(),
    expected,
    "两页拼接不得重叠/遗漏",
  );
  const beyond = await (await fetch(`${base}/api/blobs?conversationId=conv-page&page=999&pageSize=2`)).json();
  assert.equal(beyond.total, 5);
  assert.deepEqual(beyond.entries, []);
});

// ── #784 AC-3：conversationId 精确匹配保留、可叠加 ───────────────────────

test("#784 AC-3：?conversationId= 过滤只返回该会话的 blob", async () => {
  const res = await fetch(`${base}/api/blobs?conversationId=conv-a`);
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.deepEqual(data.entries.map((entry) => entry.id).sort(), [textMeta.id, binMeta.id].sort());
  assert.equal(data.total, 2);
  const onlyB = await (await fetch(`${base}/api/blobs?conversationId=conv-b`)).json();
  assert.deepEqual(onlyB.entries.map((entry) => entry.id), [pngMeta.id]);
  const none = await (await fetch(`${base}/api/blobs?conversationId=conv-none`)).json();
  assert.deepEqual(none.entries, []);
  assert.equal(none.total, 0);
});

test("#784 AC-3：conversationId 可与 kind/project 叠加过滤", async () => {
  const data = await (await fetch(`${base}/api/blobs?conversationId=conv-a&kind=text`)).json();
  assert.deepEqual(data.entries.map((entry) => entry.id), [textMeta.id]);
  assert.equal(data.total, 1);
  const empty = await (await fetch(`${base}/api/blobs?conversationId=conv-b&kind=text`)).json();
  assert.deepEqual(empty.entries, []);
  assert.equal(empty.total, 0);
  const withProject = await (await fetch(`${base}/api/blobs?conversationId=conv-b&project=other`)).json();
  assert.deepEqual(withProject.entries, []);
});

// ── AC-2：下载 / 内联 / Range / 404 ─────────────────────────────────────

test("AC-2：text 与 image 按 kind 内联预览，binary 走下载", async () => {
  const text = await fetch(`${base}/api/blobs/${textMeta.id}`);
  assert.equal(text.status, 200);
  assert.equal(text.headers.get("content-type"), "text/plain");
  assert.match(text.headers.get("content-disposition"), /^inline; filename\*=UTF-8''/);
  assert.equal(await text.text(), TEXT.toString("utf8"));

  const png = await fetch(`${base}/api/blobs/${pngMeta.id}`);
  assert.equal(png.status, 200);
  assert.equal(png.headers.get("content-type"), "image/png");
  assert.match(png.headers.get("content-disposition"), /^inline;/);
  assert.deepEqual(Buffer.from(await png.arrayBuffer()), PNG_1PX);

  const bin = await fetch(`${base}/api/blobs/${binMeta.id}`);
  assert.equal(bin.status, 200);
  assert.equal(bin.headers.get("content-type"), "application/octet-stream");
  assert.match(bin.headers.get("content-disposition"), /^attachment; filename\*=UTF-8''/);
  assert.deepEqual(Buffer.from(await bin.arrayBuffer()), BIN);
});

test("AC-2：单段 Range（206 / Content-Range），越界 416", async () => {
  const partial = await fetch(`${base}/api/blobs/${textMeta.id}`, { headers: { Range: "bytes=0-3" } });
  assert.equal(partial.status, 206);
  assert.equal(partial.headers.get("content-range"), `bytes 0-3/${TEXT.length}`);
  assert.equal(partial.headers.get("accept-ranges"), "bytes");
  assert.equal(await partial.text(), TEXT.toString("utf8", 0, 4));

  const suffix = await fetch(`${base}/api/blobs/${textMeta.id}`, { headers: { Range: "bytes=-4" } });
  assert.equal(suffix.status, 206);
  assert.equal(suffix.headers.get("content-range"), `bytes ${TEXT.length - 4}-${TEXT.length - 1}/${TEXT.length}`);

  const open = await fetch(`${base}/api/blobs/${textMeta.id}`, { headers: { Range: "bytes=4-" } });
  assert.equal(open.status, 206);
  assert.equal(open.headers.get("content-range"), `bytes 4-${TEXT.length - 1}/${TEXT.length}`);

  const bad = await fetch(`${base}/api/blobs/${textMeta.id}`, { headers: { Range: `bytes=${TEXT.length}-99999` } });
  assert.equal(bad.status, 416);
  assert.equal(bad.headers.get("content-range"), `bytes */${TEXT.length}`);
});

test("AC-2：HEAD 只回头部不回头体", async () => {
  const res = await fetch(`${base}/api/blobs/${textMeta.id}`, { method: "HEAD" });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-length"), String(TEXT.length));
  assert.equal(await res.text(), "");
});

test("AC-2：不存在的 id 返回 404 JSON（非空体、非 HTML）", async () => {
  const res = await fetch(`${base}/api/blobs/${randomUUID()}`);
  assert.equal(res.status, 404);
  assert.match(res.headers.get("content-type") ?? "", /application\/json/);
  const data = await res.json();
  assert.match(data.error, /Blob not found/);
});

test("AC-2：非法 id（非 uuid）返回 400 JSON，不落到文件系统", async () => {
  const res = await fetch(`${base}/api/blobs/not-a-uuid`);
  assert.equal(res.status, 400);
  assert.match(res.headers.get("content-type") ?? "", /application\/json/);
  const data = await res.json();
  assert.ok(typeof data.error === "string" && data.error.length > 0);
});

// ── AC-3：不泄漏 DATA_DIR 绝对路径 ──────────────────────────────────────

test("AC-3：列表与 404 响应都不含 DATA_DIR 绝对路径", async () => {
  const listText = await (await fetch(`${base}/api/blobs`)).text();
  assert.ok(!listText.includes(paths.DATA_DIR), "列表响应泄漏了 DATA_DIR");
  assert.ok(!listText.includes(root), "列表响应泄漏了临时根路径");
  const notFound = await (await fetch(`${base}/api/blobs/${randomUUID()}`)).text();
  assert.ok(!notFound.includes(paths.DATA_DIR), "404 响应泄漏了 DATA_DIR");
});

// ── AC-4：路径判定（/api/blobs 前缀不误伤同前缀路径）────────────────────

test("AC-4：isBlobDownloadRequest 只认 /api/blobs/<单段 id>", () => {
  assert.equal(isBlobDownloadRequest({ url: `/api/blobs/${textMeta.id}` }), true);
  assert.equal(isBlobDownloadRequest({ url: `/api/blobs/${textMeta.id}?download=1` }), true);
  assert.equal(isBlobDownloadRequest({ url: "/api/blobs" }), false);
  assert.equal(isBlobDownloadRequest({ url: "/api/blobs/" }), false);
  assert.equal(isBlobDownloadRequest({ url: "/api/blobsfoo" }), false);
  assert.equal(isBlobDownloadRequest({ url: `/api/blobs/${textMeta.id}/extra` }), false);
});
