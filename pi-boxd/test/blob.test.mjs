// 票 #688：blob（工件）存储层单测（ADR 0036 口径）。
//
// 覆盖（逐条对应 issue 的 AC-6）：
// - put→read 内容一致，size/sha256/mime/kind/project 正确，conversationId 经 listBlobs 索引验证；
// - 同 sha256 两次 put 得到两个不同 id（不去重）；
// - listBlobs(conversationId) 只列该会话的；
// - 不存在的 id 报「找不到该 blob」（404 语义）；
// - mime 嗅探对文本/图片/二进制各一例；
// - AC-3：resolveBlobRef 接受 blob://<uuid> 与裸 uuid，非法形式明确报错；
// - AC-2：元信息没有 round / messageId。
import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { createIsolatedTestEnv } from "./helpers/isolated-env.mjs";

// 票 #102：先隔离 env 再动态 import（paths.mjs 在 import 时固化常量）。
const root = createIsolatedTestEnv("pi-boxd-blob-test-");

const paths = await import("../src/paths.mjs");

// AC-1：BLOBS_DIR 由 paths.mjs 导出，落在 DATA_DIR/blobs（跟随 PI_BOXD_DATA_DIR 覆盖）。
test("AC-1：BLOBS_DIR = DATA_DIR/blobs，由 paths 模块导出", () => {
  assert.equal(paths.BLOBS_DIR, join(paths.DATA_DIR, "blobs"));
});

const { initProvider } = await import("../src/model.mjs");
await initProvider();
const { createHarness } = await import("../src/harness.mjs");
const { harness, context, mcpBridge } = await createHarness();
const { putBlob, readBlob, listBlobs, resolveBlobRef, sniffBlobMime, blobKindOf } = await import("../src/blob.mjs");

test.after(async () => {
  await harness.close(context).catch(() => {});
  await mcpBridge.close().catch(() => {});
  await rm(root, { recursive: true, force: true });
});

const PNG_1PX = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

test("AC-2：put→read 内容一致，元信息字段正确", async () => {
  const content = Buffer.from("blob 存储层验收文本");
  const meta = await putBlob({
    conversationId: 101, project: "demo", agentPath: "dev", name: "note.txt", buffer: content,
  });
  assert.equal(meta.name, "note.txt");
  assert.equal(meta.size, content.length);
  assert.equal(meta.sha256, createHash("sha256").update(content).digest("hex"));
  assert.equal(meta.mime, "text/plain");
  assert.equal(meta.kind, "text");
  assert.equal(meta.project, "demo");
  assert.equal(meta.agentPath, "dev");
  assert.ok(typeof meta.createdAt === "string" && meta.createdAt.length > 0);
  // 内容落 BLOBS_DIR/<uuid>（文件名即 uuid），读回一致。
  assert.equal((await stat(join(paths.BLOBS_DIR, meta.id))).size, content.length);
  assert.equal((await readBlob(`blob://${meta.id}`)).toString("utf8"), content.toString("utf8"));
  // conversationId 正确 = 只出现在该会话索引下（本用例内 102 还没写过）。
  const listed = await listBlobs(101);
  assert.deepEqual(listed.map((entry) => entry.id), [meta.id]);
});

test("AC-2：元信息没有 round / messageId", async () => {
  const meta = await putBlob({ conversationId: 101, project: "demo", name: "meta-check.txt", buffer: Buffer.from("x") });
  assert.equal("round" in meta, false);
  assert.equal("messageId" in meta, false);
  const [listed] = (await listBlobs(101)).filter((entry) => entry.id === meta.id);
  assert.equal("round" in listed, false);
  assert.equal("messageId" in listed, false);
});

test("AC-2：同 sha256 两次 put 得到两个不同 id（不去重）", async () => {
  const content = Buffer.from("同样的内容");
  const first = await putBlob({ conversationId: 102, project: "demo", name: "same.txt", buffer: content });
  const second = await putBlob({ conversationId: 102, project: "demo", name: "same.txt", buffer: content });
  assert.notEqual(first.id, second.id);
  assert.equal(first.sha256, second.sha256);
  assert.equal((await readFile(join(paths.BLOBS_DIR, first.id))).equals(content), true);
  assert.equal((await readFile(join(paths.BLOBS_DIR, second.id))).equals(content), true);
});

test("AC-2：listBlobs 只列该会话的", async () => {
  const mine = await putBlob({ conversationId: 201, project: "demo", name: "mine.txt", buffer: Buffer.from("mine") });
  const others = await putBlob({ conversationId: 202, project: "demo", name: "others.txt", buffer: Buffer.from("others") });
  const listed = await listBlobs(201);
  assert.deepEqual(listed.map((entry) => entry.id), [mine.id]);
  assert.equal(listed.some((entry) => entry.id === others.id), false);
  assert.deepEqual((await listBlobs(202)).map((entry) => entry.id), [others.id]);
});

test("AC-2：不存在的 id 抛「找不到该 blob」（404 语义），不造空文件", async () => {
  const missing = randomUUID();
  await assert.rejects(readBlob(`blob://${missing}`), (error) => {
    assert.equal(error.status, 404);
    assert.match(error.message, /Blob not found/);
    return true;
  });
  await assert.rejects(stat(join(paths.BLOBS_DIR, missing)), { code: "ENOENT" });
});

test("AC-2：stream 入参与 buffer 等价", async () => {
  const meta = await putBlob({
    conversationId: 103, project: "demo", name: "stream.txt",
    stream: Readable.from([Buffer.from("stream"), Buffer.from("-chunk")]),
  });
  assert.equal(meta.size, "stream-chunk".length);
  assert.equal((await readBlob(meta.id)).toString("utf8"), "stream-chunk");
});

test("AC-6：mime 嗅探对文本 / 图片 / 二进制各一例（不信调用方声明）", () => {
  const text = sniffBlobMime(Buffer.from("你好，blob"));
  assert.equal(text, "text/plain");
  assert.equal(blobKindOf(text), "text");

  const image = sniffBlobMime(PNG_1PX);
  assert.equal(image, "image/png");
  assert.equal(blobKindOf(image), "image");

  const binary = sniffBlobMime(Buffer.from([0x00, 0x01, 0x02, 0xfe, 0xff]));
  assert.equal(binary, "application/octet-stream");
  assert.equal(blobKindOf(binary), "binary");
});

test("AC-6：mime 嗅探覆盖 pdf / 常见音视频签名（与 mediaKindOf 同口径）", () => {
  assert.equal(sniffBlobMime(Buffer.from("%PDF-1.4 ....")), "application/pdf");
  assert.equal(blobKindOf("application/pdf"), "pdf");
  // JPEG 签名 + RIFF/AVI（sniffVideoMime 口径）。
  assert.equal(sniffBlobMime(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(64)])), "image/jpeg");
  const avi = Buffer.alloc(400);
  avi.write("RIFF", 0); avi.write("AVI ", 8);
  assert.equal(sniffBlobMime(avi), "video/x-msvideo");
  assert.equal(blobKindOf("video/x-msvideo"), "video");
  const wav = Buffer.alloc(16);
  wav.write("RIFF", 0); wav.write("WAVE", 8);
  assert.equal(sniffBlobMime(wav), "audio/wav");
  assert.equal(blobKindOf("audio/wav"), "audio");
});

test("AC-3：resolveBlobRef 接受 blob://<uuid> 与裸 uuid，规范化为小写", () => {
  const id = "1f2e3d4c-5b6a-4988-9a7b-0c1d2e3f4a5b";
  assert.equal(resolveBlobRef(`blob://${id}`), id);
  assert.equal(resolveBlobRef(id), id);
  assert.equal(resolveBlobRef(id.toUpperCase()), id);
});

test("AC-3：非法引用形式给出明确错误", () => {
  for (const bad of ["", "not-a-uuid", "blob://", "blob://nope", `blob://${"z".repeat(36)}`]) {
    assert.throws(() => resolveBlobRef(bad), (error) => {
      assert.equal(error.status, 400);
      assert.match(error.message, /Invalid blob reference/);
      return true;
    }, `应拒绝：${JSON.stringify(bad)}`);
  }
});

test("AC-4：读取不按 project 过滤（跨项目凭 id 可取）", async () => {
  const meta = await putBlob({ conversationId: 301, project: "project-a", name: "shared.txt", buffer: Buffer.from("cross") });
  const back = await readBlob(meta.id);
  assert.equal(back.toString("utf8"), "cross");
});