// blob（工件）工具：blob_put / blob_cp / blob_list（票 #689 / ADR 0036 / spec #686）。
//
// 为什么是独立扩展（与 report-tools / skills-extension 同一模式）：
//   extension.mjs 在创建 Agent 会话时执行 `extensions: { remove: [PiBoxExtension] }`，
//   挂在 pi-box 主扩展上的工具 Agent 会话会全部失去——而 blob 的使用主力恰恰是各层 Agent。
//
// 口径（ADR 0036，本模块只做工具面）：
//   - blob_put 只支持路径式（不支持把内容当参数传），路径越界规则沿用 files.mjs；
//   - 不做引用存在性校验（AC-3）：消息文本里的 `blob://` 引用不扫描、不校验，
//     存在性只在 blob_cp 自己找不到时报错；
//   - 不做 blob_get（AC-4）：读取 = blob_cp 拷出来再用已有 read/bash。
import { createHash } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { bool, obj, opt, str } from "@earendil-works/pi-schema";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { ConversationMeta } from "./extension.mjs";
import { projectFromCwd } from "./paths.mjs";
import { normalizeRelPath } from "./files.mjs";
import { listBlobs, putBlob, readBlob, resolveBlobRef } from "./blob.mjs";

const USAGE_HINT =
  "使用约定（引导，不是强制）：用户会看到的、要给上游上报的、要给下游传递的东西放 blob；" +
  "否则放项目目录即可。";

const text = (value) => ({ output: [{ type: "text", text: value }] });

/** 同时给模型（output 文本）与程序/UI（details 结构化字段）——与 report-tools 同模式。 */
const textWithDetails = (value, details) => ({
  output: [{ type: "text", text: value }],
  details,
});

/**
 * 相对当前会话 cwd 的路径 → { rel, abs }。
 * 越界规则沿用 files.mjs：normalizeRelPath 拒绝绝对路径与 `..` 逃逸。
 */
function resolveFromCwd(api, raw, argName) {
  const cwd = api.env?.cwd;
  if (!cwd) throw new Error(`Cannot determine the current conversation cwd; ${argName} is unavailable`);
  const rel = normalizeRelPath(raw);
  if (!rel) throw new Error(`${argName} must point to a file path inside the project`);
  return { rel, abs: join(cwd, rel) };
}

const BlobPutTool = defineTool({
  name: "blob_put",
  description:
    "把项目内的一个文件存成 blob（工件），返回 `blob://<uuid>` 引用（附 size / sha256）。" +
    "path 相对当前工作目录，只支持路径式（内容不能直接当参数传）。" +
    USAGE_HINT,
  parameters: obj({
    path: str({ description: "要存成 blob 的文件路径（相对当前工作目录，不允许绝对路径与 ..）" }),
  }),
  replay: "unsafe",
  execute: async (args, api, ctx) => {
    const meta = await api.snapshot(ConversationMeta, api.conversationId, ctx);
    const project = meta?.project ?? projectFromCwd(api.env?.cwd);
    const { rel, abs } = resolveFromCwd(api, args.path, "path");
    let content;
    try {
      content = await readFile(abs);
    } catch (error) {
      if (error.code === "ENOENT") throw new Error(`File not found: ${rel}`);
      throw new Error(`Failed to read file: ${rel} (${error instanceof Error ? error.message : String(error)})`);
    }
    const info = await putBlob({
      conversationId: api.conversationId,
      project,
      agentPath: meta?.agentPath ?? null,
      name: basename(rel),
      buffer: content,
    });
    const ref = `blob://${info.id}`;
    return textWithDetails(
      `已存为 ${ref}（${info.size} 字节，sha256=${info.sha256}）。`,
      { ref, id: info.id, name: info.name, size: info.size, sha256: info.sha256, kind: info.kind },
    );
  },
});

const BlobCopyTool = defineTool({
  name: "blob_cp",
  description:
    "把一个 blob 拷回项目内文件。ref 接受 `blob://<uuid>` 或裸 uuid；to 相对当前工作目录。" +
    "目标已存在时默认报错，overwrite:true 才覆盖。返回 size / sha256。" +
    USAGE_HINT,
  parameters: obj({
    ref: str({ description: "blob 引用（blob://<uuid> 或裸 uuid）" }),
    to: str({ description: "目标路径（相对当前工作目录，不允许绝对路径与 ..）" }),
    overwrite: opt(bool({ description: "目标已存在时是否覆盖，默认 false（报错）" })),
  }),
  replay: "unsafe",
  execute: async (args, api) => {
    const id = resolveBlobRef(args.ref);
    const content = await readBlob(id); // 找不到时抛「找不到该 blob」
    const { rel, abs } = resolveFromCwd(api, args.to, "to");
    if (!args.overwrite) {
      const existing = await stat(abs).catch(() => null);
      if (existing) {
        throw new Error(`Target already exists: ${rel}. Pass overwrite: true to overwrite.`);
      }
    }
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, content);
    const sha256 = createHash("sha256").update(content).digest("hex");
    return textWithDetails(
      `已拷出 ${rel}（${content.length} 字节，sha256=${sha256}）。`,
      { id, path: rel, size: content.length, sha256 },
    );
  },
});

const BlobListTool = defineTool({
  name: "blob_list",
  description:
    "列出会话产出的 blob 元信息（id、name、size、kind、createdAt）。默认当前会话；" +
    "传 conversationId 可列别的会话。" + USAGE_HINT,
  parameters: obj({
    conversationId: opt(str({ description: "会话 id；省略则列当前会话" })),
  }),
  replay: "safe",
  execute: async (args, api) => {
    const conversationId = args.conversationId ?? api.conversationId;
    const blobs = await listBlobs(conversationId);
    const items = blobs.map(({ id, name, size, kind, createdAt }) => ({ id, name, size, kind, createdAt }));
    if (items.length === 0) {
      return textWithDetails(`会话 ${conversationId} 还没有任何 blob。`, { blobs: [] });
    }
    const lines = items.map(
      (item) => `- ${item.id}  ${item.name}  ${item.size} 字节  ${item.kind}  ${item.createdAt}`,
    );
    return textWithDetails(`会话 ${conversationId} 的 blob（${items.length} 个）：\n${lines.join("\n")}`, {
      blobs: items,
    });
  },
});

export const BlobExtension = defineExtension({
  name: "pi-box-blobs",
  tools: [BlobPutTool, BlobCopyTool, BlobListTool],
});

/** 工具名清单（供 configure 时按需 remove / 诊断）。 */
export const BLOB_TOOL_NAMES = ["blob_put", "blob_cp", "blob_list"];