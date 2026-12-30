// blob（工件）用户审计入口（票 #690 / #784）：
// - GET /api/blobs：列表，可按 conversationId / kind / project 过滤 + 分页（票 #784）；
// - GET /api/blobs/<id>：下载/Range（extraRoutes 只支持精确路径匹配，
//   带 id 的路径按 report-pages 的同款监听器层安装，见 installBlobRoutes）。
// 本文件只做接线：分页/元信息查找/Range 响应等业务逻辑都在 blob.mjs。

import { listBlobsForAudit, sendBlob } from "./blob.mjs";
import { fileError } from "./files.mjs";
import { queryOf, sendFileError, sendJson } from "./routes-shared.mjs";

const BLOB_DOWNLOAD_PREFIX = "/api/blobs/";

// 票 #784：kind 筛选枚举（与 blobKindOf 的产出一致）与分页收敛参数。
const BLOB_LIST_KINDS = new Set(["image", "audio", "video", "pdf", "text", "binary"]);
const BLOB_PAGE_SIZE_DEFAULT = 50;
const BLOB_PAGE_SIZE_MAX = 200;

/** page：1-based；缺省/非法取 1。 */
function parseBlobListPage(raw) {
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 1) return 1;
  return Math.floor(value);
}

/** pageSize：缺省 50；>200 收敛为 200；<1（含非法）取 50。 */
function parseBlobListPageSize(raw) {
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 1) return BLOB_PAGE_SIZE_DEFAULT;
  return Math.min(BLOB_PAGE_SIZE_MAX, Math.floor(value));
}

export function blobRoutes() {
  return {
    // 列表：conversationId / kind / project 均可选、可叠加（口径见 blob.mjs）。
    "/api/blobs": {
      method: "GET",
      async handler(req, res) {
        const params = queryOf(req);
        try {
          const kind = params.get("kind");
          // 非法枚举值 → 400 JSON 错误（与其他 4xx 同口径走 sendFileError）。
          if (kind !== null && !BLOB_LIST_KINDS.has(kind)) {
            throw fileError(400, `Invalid kind (expected one of ${[...BLOB_LIST_KINDS].join("|")}): ${kind}`);
          }
          sendJson(res, 200, await listBlobsForAudit({
            conversationId: params.get("conversationId"),
            kind,
            project: params.get("project"),
            page: parseBlobListPage(params.get("page")),
            pageSize: parseBlobListPageSize(params.get("pageSize")),
          }));
        } catch (error) {
          sendFileError(res, error);
        }
      },
    },
  };
}

/** /api/blobs/<id> 判定：前缀之后必须还有非空、不含 "/" 的单段 id
 *  （不能误伤 /api/blobsfoo；多级路径不属于本路由）。 */
export function isBlobDownloadRequest(req) {
  const url = req.url ?? "/";
  const cut = url.indexOf("?");
  const rest = (cut < 0 ? url : url.slice(0, cut)).slice(BLOB_DOWNLOAD_PREFIX.length);
  return url.startsWith(BLOB_DOWNLOAD_PREFIX) && rest.length > 0 && !rest.includes("/");
}

/**
 * 在 HTTP server 上安装 /api/blobs/<id> 下载层（GET/HEAD）。
 * 与 installReportPages 同一套监听器包装：命中就响应，其余请求原样交给内层。
 * 必须在 installSessionAuth 之前安装（认证在内侧，AC-3：不豁免、不新开认证路径）。
 */
export function installBlobRoutes(server) {
  const handlers = server.listeners("request");
  server.removeAllListeners("request");
  server.on("request", async (req, res) => {
    if (!isBlobDownloadRequest(req) || (req.method !== "GET" && req.method !== "HEAD")) {
      for (const handler of handlers) handler.call(server, req, res);
      return;
    }
    // 非法百分号序列（decodeURIComponent 抛 URIError）按非法 id 处理，与其他 4xx 同口径走 JSON 错误。
    const cut = (req.url ?? "/").indexOf("?");
    let id;
    try {
      id = decodeURIComponent(req.url.slice(BLOB_DOWNLOAD_PREFIX.length, cut < 0 ? undefined : cut));
    } catch {
      id = null;
    }
    try {
      if (id === null) throw fileError(400, "Invalid blob id");
      await sendBlob(req, res, id);
    } catch (error) {
      sendFileError(res, error);
    }
  });
}
