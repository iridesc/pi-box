// 票 #690：blob（工件）用户审计入口 —— GET /api/blobs 列表 + GET /api/blobs/<id> 下载/Range。
//
// 覆盖（逐条对应 issue 的 AC）：
// - AC-1：列表返回全部 / 按 conversationId 过滤，条目含元信息与归属字段；
// - AC-2：text/image 内联、binary 下载（Content-Disposition）、单段 Range（206/416）、HEAD；
// - AC-2：不存在的 id → 404 JSON（非空体、非 HTML）；
// - AC-3：响应不泄漏 DATA_DIR 绝对路径（认证本身由 installSessionAuth 内侧接线保证，见 index.mjs）；
// - AC-4：路由接线（blobRoutes / installBlobRoutes）经真实 HTTP 验证。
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

// ── AC-1：列表与按会话过滤 ──────────────────────────────────────────────

test("AC-1：GET /api/blobs 返回全部 blob，条目含元信息与归属字段", async () => {
  const res = await fetch(`${base}/api/blobs`);
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.truncated, false);
  const ids = data.entries.map((entry) => entry.id);
  assert.deepEqual([...ids].sort(), [textMeta.id, pngMeta.id, binMeta.id].sort());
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

test("AC-1：?conversationId= 过滤只返回该会话的 blob", async () => {
  const res = await fetch(`${base}/api/blobs?conversationId=conv-a`);
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.deepEqual(data.entries.map((entry) => entry.id).sort(), [textMeta.id, binMeta.id].sort());
  const onlyB = await (await fetch(`${base}/api/blobs?conversationId=conv-b`)).json();
  assert.deepEqual(onlyB.entries.map((entry) => entry.id), [pngMeta.id]);
  const none = await (await fetch(`${base}/api/blobs?conversationId=conv-none`)).json();
  assert.deepEqual(none.entries, []);
  assert.equal(none.truncated, false);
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
