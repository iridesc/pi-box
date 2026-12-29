// 路由层共享的请求/响应 helper（票 #481：从 routes.mjs 搬出，代码原样保留，供各 routes-*.mjs 复用）。
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { WEB_DIR } from "./paths.mjs";
import { loadProjectReportsEnabled } from "./agents.mjs";
import { reportError } from "./reports.mjs";


export const NAME_RE = /^[a-zA-Z0-9_-]+$/;

/** 报告功能的总开关（票 #452）：未启用时 /api/reports/* 一律 403。
 *  数据不动，只拒请求；重新开启后立即恢复。 */
export async function requireReportsEnabled(project) {
  if (!project) throw reportError(400, "Missing project parameter");
  if (!(await loadProjectReportsEnabled(project))) {
    throw reportError(403, `Project "${project}" does not have reports enabled; enable it in project settings`);
  }
}

export const sleep = (ms) => new Promise((resolve) => { const t = setTimeout(resolve, ms); t.unref?.(); });

export function sendJson(res, status, payload) {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(payload));
}

/** 解析 query string（extraRoutes 是精确路径匹配，参数只能走 query）。 */
export function queryOf(req) {
  return new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`).searchParams;
}

/** 文件接口统一错误出口：fileError 带 status，其余按 500 处理。 */
export function sendFileError(res, error) {
  if (res.headersSent || res.writableEnded || res.destroyed) {
    res.destroy();
    return;
  }
  const byCode = { EACCES: 403, EPERM: 403, ENOENT: 404, ENOTDIR: 404, EISDIR: 400, ENOSPC: 507 };
  const status = Number(error?.status) || byCode[error?.code] || 500;
  sendJson(res, status, { error: error?.message ?? String(error) });
}

/** 静态资源（vendor 目录）直出，带长缓存。 */
export async function sendVendor(res, file, contentType) {
  try {
    const body = await readFile(join(WEB_DIR, "vendor", file));
    res.writeHead(200, { "Content-Type": contentType, "Cache-Control": "public, max-age=604800" });
    res.end(body);
  } catch {
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("not found");
  }
}

// 删除影响面统计（/api/projects/delete-impact）用它翻到末尾数条目数：这是内部统计，不下发历史。
export const CONVERSATION_ENTRY_PAGE = 5000;
export const CONVERSATION_ENTRY_MAX = 50000;

