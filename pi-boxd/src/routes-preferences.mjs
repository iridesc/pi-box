// 用户偏好与平台品牌图标（票 #481：从 routes.mjs 的 buildExtraRoutes 按职责搬出，条目代码原样保留）。

import { sendJson } from "./routes-shared.mjs";

import { ICON_MAX_BYTES, clearBrandingIcons, saveBrandingIcon } from "./branding-icons.mjs";
import { APP_ICON_MIME, loadPrefs, readBody, savePrefs } from "./io.mjs";
import { BRANDING_DIR, WEB_DIR } from "./paths.mjs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

export function preferencesRoutes() {
  return {
    // ── UI 偏好 ─────────────────────────────────────────────────────────
    "/api/prefs": {
      methods: ["GET", "POST"],
      async handler(req, res) {
        if (req.method === "GET") {
          res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
          return res.end(JSON.stringify(await loadPrefs()));
        }
        const incoming = await readBody(req);
        const current = await loadPrefs();
        const saved = await savePrefs({ ...current, ...incoming });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(saved));
      },
    },
    // ── 自定义品牌图标（浏览器标签页 icon） ─────────────────────────────────
    "/api/branding/icon": {
      methods: ["GET", "POST", "DELETE"],
      async handler(req, res) {
        try {
          if (req.method === "GET") {
            const prefs = await loadPrefs();
            const icon = prefs.appIcon;
            if (icon.type === "upload") {
              try {
                const body = await readFile(join(BRANDING_DIR, `icon.${icon.ext}`));
                res.writeHead(200, {
                  "Content-Type": APP_ICON_MIME[icon.ext] ?? "application/octet-stream",
                  "Cache-Control": "public, max-age=31536000, immutable",
                  // 用户上传的 SVG 可能带脚本；以 sandbox CSP 限制，避免被直接打开时执行
                  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
                  "X-Content-Type-Options": "nosniff",
                });
                return res.end(body);
              } catch {
                // 判据：prefs 记为 upload 但图标文件被清理（ENOENT）等 →
                // 回退到内置图标是预期分支，不影响响应契约。
              }
            }
            try {
              const body = await readFile(join(WEB_DIR, "favicon.svg"));
              res.writeHead(200, { "Content-Type": "image/svg+xml", "Cache-Control": "no-store" });
              return res.end(body);
            } catch {
              res.writeHead(404);
              return res.end("not found");
            }
          }
          if (req.method === "DELETE") {
            await clearBrandingIcons(null);
            const prefs = await loadPrefs();
            const saved = await savePrefs({ ...prefs, appIcon: { type: "default" } });
            return sendJson(res, 200, { appIcon: saved.appIcon });
          }
          // POST：上传图标（dataURL），容量按 base64 膨胀预留余量
          const body = await readBody(req, Math.ceil(ICON_MAX_BYTES * 1.4) + 4096);
          const appIcon = await saveBrandingIcon(body.dataUrl);
          return sendJson(res, 200, { appIcon });
        } catch (error) {
          if (error?.code === "PAYLOAD_TOO_LARGE") return sendJson(res, 413, { error: "Icon must not exceed 512KB" });
          return sendJson(res, error?.status ?? 400, { error: String(error?.message ?? error) });
        }
      },
    },
  };
}
