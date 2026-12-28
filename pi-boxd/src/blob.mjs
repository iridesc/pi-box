// blob（工件）存储层（票 #688 / ADR 0036）：模型之间传的东西变成平台级持久文件对象。
//
// 口径（ADR 0036 冻结，本模块只落地存储层）：
// - 内容落 BLOBS_DIR/<uuid>（文件名即 uuid），无大小上限、不去重（每次 put 一个新 id）；
// - 元信息进 durable 单例文档 pibox.blobs，按 conversationId 索引；不存 round/messageId；
// - 引用是 `blob://<uuid>` 文本，resolveBlobRef 统一解析，不做引用存在性校验；
// - 不做清理、不做项目隔离（读取不按 project 过滤）——工具与路由层是另外两张票。
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { buffer as readStream } from "node:stream/consumers";
import { defineDoc } from "@earendil-works/pi-durable";
import { BLOBS_DIR } from "./paths.mjs";
import { fileError, looksBinary, mediaKindOf, sniffVideoMime } from "./files.mjs";

/** 元信息文档：单例（scope session），顶层是 conversationId → blobId → 元信息。
 *  与其他小状态文档一致走 delta（checkpointWhen 恒 false）。 */
export const BlobsDoc = defineDoc({
  kind: "pibox.blobs",
  version: 1,
  scope: "session",
  checkpointWhen: () => false,
  initial: () => ({}),
  migrate: (value) => (value && typeof value === "object" && !Array.isArray(value) ? value : {}),
});

// ── 存储绑定（与 config-docs 同模式：Harness 打开后由装配层绑定）────────

let bound = null;

/** 绑定当前运行时的 Harness + Context（createHarness 在 Harness.open 之后调用）。 */
export function bindBlobStore({ harness, context }) {
  bound = { harness, context };
}

function requireStore() {
  if (!bound) {
    throw new Error("blob 存储未初始化：先调用 bindBlobStore({ harness, context })");
  }
  return bound;
}

// ── 引用解析（AC-3）─────────────────────────────────────────────────────

const BLOB_REF_PREFIX = "blob://";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** `blob://<uuid>` 或裸 uuid → 规范化（小写）uuid；非法形式抛 400 错误。 */
export function resolveBlobRef(ref) {
  const raw = String(ref ?? "").trim();
  const candidate = raw.startsWith(BLOB_REF_PREFIX) ? raw.slice(BLOB_REF_PREFIX.length) : raw;
  if (!UUID_RE.test(candidate)) {
    throw fileError(400, `非法的 blob 引用（应为 blob://<uuid> 或裸 uuid）：${raw}`);
  }
  return candidate.toLowerCase();
}

// ── mime / kind 嗅探（AC-2：按内容嗅探，不信任调用方声明）────────────────

/** 嗅探用的文件头读取长度：与 files.mjs sendProjectFile 的嗅探口径一致（512 字节，
 *  覆盖 sniffVideoMime 需要的偏移 376）。 */
const SNIFF_HEAD_BYTES = 512;

/** 图片文件头签名（不含 RIFF 家族——WEBP 要与 AVI/WAVE 区分开，单独判）。 */
const IMAGE_SIGNATURES = Object.freeze([
  [Buffer.from([0x89, 0x50, 0x4e, 0x47]), "image/png"],
  [Buffer.from([0xff, 0xd8, 0xff]), "image/jpeg"],
  [Buffer.from("GIF8", "ascii"), "image/gif"],
  [Buffer.from("BM", "ascii"), "image/bmp"],
]);

function asciiAt(buffer, start, end) {
  return buffer.toString("ascii", start, end);
}

/** 按内容文件头嗅探 mime：媒体类型认签名，非二进制兜底 text/plain，
 *  其余（二进制且无已知签名）按 application/octet-stream。 */
export function sniffBlobMime(head) {
  if (asciiAt(head, 0, 5) === "%PDF-") return "application/pdf";
  for (const [signature, mime] of IMAGE_SIGNATURES) {
    if (head.subarray(0, signature.length).equals(signature)) return mime;
  }
  if (asciiAt(head, 0, 4) === "RIFF") {
    const form = asciiAt(head, 8, 12);
    if (form === "WEBP") return "image/webp";
    if (form === "WAVE") return "audio/wav";
  }
  const video = sniffVideoMime(head);
  if (video) return video;
  if (asciiAt(head, 0, 3) === "ID3") return "audio/mpeg";
  if (asciiAt(head, 0, 4) === "fLaC") return "audio/flac";
  if (!looksBinary(head)) return "text/plain";
  return "application/octet-stream";
}

/** mime → kind，枚举与 files.mjs mediaKindOf 同口径：image|audio|video|pdf|text|binary。 */
export function blobKindOf(mime) {
  return mediaKindOf(mime) ?? (mime.startsWith("text/") ? "text" : "binary");
}

// ── 会话索引键（put / list 共用同一口径，避免归一化漂移）───────────────

function conversationKey(conversationId) {
  return String(conversationId ?? "").trim();
}

// ── 读写（AC-2 / AC-4：不去重、无上限、不隔离）──────────────────────────

/** buffer / stream 二选一收成 Buffer；类型不符直接抛（入口严格校验）。 */
async function toContentBuffer(buffer, stream) {
  if (buffer !== undefined && stream !== undefined) {
    throw fileError(400, "putBlob 只接受 buffer 或 stream 之一");
  }
  if (buffer !== undefined) {
    if (!Buffer.isBuffer(buffer)) throw fileError(400, "buffer 必须是 Buffer");
    return buffer;
  }
  if (stream !== undefined) {
    if (!(stream instanceof Readable)) throw fileError(400, "stream 必须是 Readable");
    return readStream(stream);
  }
  throw fileError(400, "putBlob 缺少内容：需要提供 buffer 或 stream");
}

/**
 * 存一个 blob：内容写 BLOBS_DIR/<新 uuid>，元信息进 pibox.blobs 文档对应会话名下。
 * 每次调用都产生新 id（即使内容 sha256 相同——不去重，ADR 0036 决策 3）。
 * 返回元信息 { id, name, size, sha256, mime, kind, project, agentPath, createdAt }。
 */
export async function putBlob({ conversationId, project, agentPath, name, buffer, stream } = {}) {
  const conversation = conversationKey(conversationId);
  if (!conversation) throw fileError(400, "putBlob 缺少 conversationId");
  if (typeof name !== "string" || !name.trim()) throw fileError(400, "putBlob 缺少 name");
  const content = await toContentBuffer(buffer, stream);

  const id = randomUUID();
  const mime = sniffBlobMime(content.subarray(0, SNIFF_HEAD_BYTES));
  const meta = {
    id,
    name,
    size: content.length,
    sha256: createHash("sha256").update(content).digest("hex"),
    mime,
    kind: blobKindOf(mime),
    project: project ?? null,
    agentPath: agentPath ?? null,
    createdAt: new Date().toISOString(),
  };

  await mkdir(BLOBS_DIR, { recursive: true });
  await writeFile(join(BLOBS_DIR, id), content);
  const { harness, context } = requireStore();
  await harness.commit(async (tx) => {
    const root = await tx.doc(BlobsDoc);
    root[conversation] ??= {};
    root[conversation][id] = meta;
  }, context);
  return meta;
}

/** 按引用（blob://<uuid> 或裸 uuid）读内容；不存在的 id 抛 404「找不到该 blob」。 */
export async function readBlob(ref) {
  const id = resolveBlobRef(ref);
  try {
    return await readFile(join(BLOBS_DIR, id));
  } catch (error) {
    if (error.code === "ENOENT") throw fileError(404, `找不到该 blob：${id}`);
    throw error;
  }
}

/** 列出某会话产出的 blob 元信息，按 createdAt 升序（同刻按 id 保证确定性）。 */
export async function listBlobs(conversationId) {
  const { harness, context } = requireStore();
  const root = (await harness.snapshot(BlobsDoc, context)) ?? {};
  return Object.values(root[conversationKey(conversationId)] ?? {})
    .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : 1));
}