// 项目文件读写（列表、预览、原文、上传、删除、mkdir、rename）（票 #481：从 routes.mjs 的 buildExtraRoutes 按职责搬出，条目代码原样保留）。

import { queryOf, sendFileError, sendJson } from "./routes-shared.mjs";

import { createProjectDir, deleteProjectPath, listDirectory, readFilePreview, renameProjectPath, resolveProjectPath, sendProjectFile, uploadProjectFile } from "./files.mjs";
import { readBody } from "./io.mjs";
import { mkdir, rename } from "node:fs/promises";

export function filesRoutes() {
  return {
    // ── 项目文件：浏览 / 预览 / 下载 / 上传 ────────────────────────────────
    // 全部走 query string（路径参数无法用精确匹配路由）；路径解析与越界校验在 files.mjs。
    "/api/files/list": {
      method: "GET",
      async handler(req, res) {
        const params = queryOf(req);
        try {
          const data = await listDirectory(params.get("project"), params.get("path") ?? "");
          sendJson(res, 200, data);
        } catch (error) {
          sendFileError(res, error);
        }
      },
    },
    "/api/files/read": {
      method: "GET",
      async handler(req, res) {
        const params = queryOf(req);
        try {
          const data = await readFilePreview(params.get("project"), params.get("path") ?? "");
          sendJson(res, 200, data);
        } catch (error) {
          sendFileError(res, error);
        }
      },
    },
    "/api/files/raw": {
      methods: ["GET", "HEAD"],
      async handler(req, res) {
        const params = queryOf(req);
        try {
          const target = await resolveProjectPath(params.get("project"), params.get("path") ?? "");
          await sendProjectFile(req, res, target, { download: params.get("download") === "1" });
        } catch (error) {
          sendFileError(res, error);
        }
      },
    },
    // 上传：请求体就是文件裸流（不用 base64 / multipart），先写隐藏临时文件再 rename。
    "/api/files/upload": {
      method: "POST",
      async handler(req, res) {
        const params = queryOf(req);
        try {
          const data = await uploadProjectFile(req, {
            project: params.get("project"),
            dir: params.get("dir") ?? "",
            name: params.get("name"),
            overwrite: params.get("overwrite") === "1",
          });
          sendJson(res, 200, { ok: true, ...data });
        } catch (error) {
          sendFileError(res, error);
        }
      },
    },
    // 文件删除（文件 / 目录递归）
    "/api/files/delete": {
      method: "POST",
      async handler(req, res) {
        try {
          const { project, path } = await readBody(req);
          sendJson(res, 200, { ok: true, ...(await deleteProjectPath(project, path)) });
        } catch (error) {
          sendFileError(res, error);
        }
      },
    },
    // 新建目录（不支持递归创建，上级必须已存在）
    "/api/files/mkdir": {
      method: "POST",
      async handler(req, res) {
        try {
          const { project, path } = await readBody(req);
          sendJson(res, 200, { ok: true, ...(await createProjectDir(project, path)) });
        } catch (error) {
          sendFileError(res, error);
        }
      },
    },
    // 重命名（同目录内改名，不跨目录移动）
    "/api/files/rename": {
      method: "POST",
      async handler(req, res) {
        try {
          const { project, path, name } = await readBody(req);
          sendJson(res, 200, { ok: true, ...(await renameProjectPath(project, path, name)) });
        } catch (error) {
          sendFileError(res, error);
        }
      },
    },
  };
}
