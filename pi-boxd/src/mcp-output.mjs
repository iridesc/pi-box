// MCP 输出超限兜底（票 #467）。
//
// 背景：pi-durable 的 truncated()（dist/harness/tool.js，DEFAULT_MAX_BYTES = 50KB / DEFAULT_MAX_LINES = 2000）
// 会把超过上限的工具输出截成前缀并**丢掉全文**——模型只拿到半截 JSON，`JSON.parse` 必失败。
// 那是外部库改不了，所以在 pi-box 层自己先兜：MCP 工具的结果在返回（durableTool.execute 的 output）之前
// 先判字节长度，超过「全局 MCP 输出最大长度」就把**完整输出**写到文件，返回给模型的是一句
// 「已截断 + 完整结果在 <路径>」的提示（附一行开头摘要），而不是半截 JSON。
//
// 关键约束：
// - 阈值默认 32KB（`DEFAULT_MCP_MAX_OUTPUT_BYTES`），必须 < pi-durable 的 50KB 上限，
//   否则先被 pi-durable 截掉，兜底就白做了（AC-1）；配置值再大也夹到这个上限以内。
// - 输出文件落 `MCP_OUTPUT_DIR`（= WORKSPACE 下，不在 DATA_DIR）——Agent 的 read 工具在业务项目
//   会话里读 DATA_DIR 会被路径守卫拒绝（tool-path-guard.mjs），工作区内的文件则直接可读（AC-2）。
// - 不超限时原样返回 `toLlmContent(result)`，不写文件、不改文案（AC-3）。
// - 与 #466（outputLimits）的关系（AC-5）：outputLimits 是「可以配大」的常规上限，本模块的
//   全局 maxOutputBytes 是兜底，两者取更严格者——这里的阈值永远夹在 pi-durable 上限以内，
//   所以即使 outputLimits 配得更大，结果也先被本模块判超限并落盘。
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { MCP_OUTPUT_DIR } from "./paths.mjs";

/** pi-durable 的输出上限默认值（dist/harness/tool.js 的 DEFAULT_MAX_BYTES / DEFAULT_MAX_LINES）。 */
export const PI_DURABLE_MAX_BYTES = 50 * 1024;
export const PI_DURABLE_MAX_LINES = 2000;

/** 全局「MCP 输出最大长度」默认值：保守、且 < pi-durable 的 50KB 上限（AC-1）。 */
export const DEFAULT_MCP_MAX_OUTPUT_BYTES = 32 * 1024;

/** 兜底阈值允许的最大值 = pi-durable 上限减一：等于 50KB 时 pi-durable 会不会截不确定，保守留 1 字节。 */
export const MAX_MCP_OUTPUT_BYTES_CAP = PI_DURABLE_MAX_BYTES - 1;

/** 超限提示里附带的开头摘要长度（字节）。足够判断「要不要读全文」，又不至于让提示本身过大。 */
const SUMMARY_BYTES = 400;

/** 提示文案的前缀：测试与调用方按它识别「这是一条超限兜底提示」。 */
export const TRUNCATION_NOTICE_PREFIX = "[MCP 输出超限]";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** UTF-8 字节长度（与 pi-durable 的 utf8ByteLength 同一口径）。 */
export function utf8Bytes(text) {
  return encoder.encode(text).length;
}

/**
 * 归一化全局阈值（AC-1）：非法值（非数字 / <=0 / 非有限）回落默认（不让坏配置把兜底关掉或变成 0 字节全截）；
 * 再夹到 (0, MAX_MCP_OUTPUT_BYTES_CAP]：配置写得再大也不能超过 pi-durable 的上限（AC-5）。
 */
export function normalizeMcpMaxOutputBytes(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return DEFAULT_MCP_MAX_OUTPUT_BYTES;
  return Math.min(Math.round(number), MAX_MCP_OUTPUT_BYTES_CAP);
}

/**
 * 从 toLlmContent 的结果里取出「文本部分」并判字节数。
 * 图片块不参与阈值判断（它不是 JSON 文本，pi-durable 的 boundContent 也只截文本块）。
 * 返回 { text, bytes }：多个文本块按 "\n" 连接后的完整文本 + 它的 UTF-8 字节数。
 */
export function mcpContentText(content) {
  const parts = (content ?? []).filter((block) => block?.type === "text").map((block) => block.text ?? "");
  const text = parts.join("\n");
  return { text, bytes: utf8Bytes(text) };
}

/** 取开头一小段摘要（按 UTF-8 字节截断到字符边界），供超限提示里给模型判断要不要读全文。 */
export function headSummary(text, maxBytes = SUMMARY_BYTES) {
  const bytes = encoder.encode(text);
  if (bytes.length <= maxBytes) return text;
  return decoder.decode(bytes.subarray(0, maxBytes));
}

/**
 * 把一次超限的完整输出写到 MCP_OUTPUT_DIR 下，返回文件绝对路径。
 * 文件名带 <server>/<tool> 与内容哈希：同名工具多次调用不会互相覆盖（内容相同则复用同一文件）。
 * 写失败不抛：调用方仍要给模型一个可读的提示（降级为「未能写入文件」的说明）。
 */
function safeNamePart(part) {
  return String(part).replace(/[^A-Za-z0-9_-]/g, "_");
}

export async function writeMcpOutputFile({ server, tool, text, dir = MCP_OUTPUT_DIR }) {
  await mkdir(dir, { recursive: true });
  const hash = createHash("sha256").update(text).digest("hex").slice(0, 12);
  const file = join(dir, `${safeNamePart(server)}__${safeNamePart(tool)}__${hash}.txt`);
  await writeFile(file, text, "utf-8");
  return file;
}

/**
 * 超限兜底主流程（AC-2）：
 * - content 的文本字节数 <= maxBytes → 原样返回 content（AC-3：不写文件、不改文案）；
 * - 超过 → 完整文本写文件，返回一条「已截断 + 完整结果在 <路径>」的文本提示（附开头摘要）。
 *
 * 返回值：{ content, truncated, path, bytes, maxBytes }
 * - truncated=false 时 content 就是传入的 content（同一个数组，不做任何改写）；
 * - truncated=true 时 content 是单条 text 块，path 为完整输出文件（写入失败时为 null）。
 */
export async function applyMcpOutputLimit({ content, server, tool, maxBytes, dir = MCP_OUTPUT_DIR }) {
  const limit = normalizeMcpMaxOutputBytes(maxBytes);
  const { text, bytes } = mcpContentText(content);
  if (bytes <= limit) return { content, truncated: false, bytes, maxBytes: limit };
  let path;
  try {
    path = await writeMcpOutputFile({ server, tool, text, dir });
  } catch (error) {
    // 写文件失败（磁盘满/权限）：仍然不能把半截 JSON 给模型，改成说明「未能落盘」。
    return {
      content: [
        {
          type: "text",
          text:
            `${TRUNCATION_NOTICE_PREFIX} 输出 ${bytes} 字节，超过上限 ${limit} 字节，但完整内容写入文件失败` +
            `（${error?.message ?? error}）。请改用更小的参数重试。\n--- 开头摘要 ---\n${headSummary(text)}`,
        },
      ],
      truncated: true,
      path: null,
      bytes,
      maxBytes: limit,
    };
  }
  return {
    content: [
      {
        type: "text",
        text:
          `${TRUNCATION_NOTICE_PREFIX} 内容过长已截断（${bytes} 字节 > 上限 ${limit} 字节），` +
          `完整结果已写入 ${path}，请直接查看该文件（read 工具即可读）。\n` +
          `--- 开头摘要（前 ${SUMMARY_BYTES} 字节，完整内容见上述文件）---\n${headSummary(text)}`,
      },
    ],
    truncated: true,
    path,
    bytes,
    maxBytes: limit,
  };
}
