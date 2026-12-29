// blob（工件）用户审计入口（票 #690）：
// - GET /api/blobs：列表，可按 conversationId 过滤（精确路径，进 extraRoutes 路由表）；
// - GET /api/blobs/<id>：下载/Range（extraRoutes 只支持精确路径匹配，
//   带 id 的路径按 report-pages 的同款监听器层安装，见 installBlobRoutes）。
// 本文件只做接线：列表上限/元信息查找/Range 响应等业务逻辑都在 blob.mjs。

import { listBlobsForAudit, sendBlob } from "./blob.mjs";
import { fileError } from "./files.mjs";
import { queryOf, sendFileError, sendJson } from "./routes-shared.mjs";

const BLOB_DOWNLOAD_PREFIX = "/api/blobs/";

export function blobRoutes() {
  return {
    // 列表：conversationId 省略 = 全部，给了 = 只列该会话（口径见 blob.mjs）。
    "/api/blobs": {
      method: "GET",
      async handler(req, res) {
        const params = queryOf(req);
        try {
          sendJson(res, 200, await listBlobsForAudit(params.get("conversationId")));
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
