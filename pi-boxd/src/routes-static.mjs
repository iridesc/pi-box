// 前端静态资源直出（favicon 与 vendor 高亮库）（票 #481：从 routes.mjs 的 buildExtraRoutes 按职责搬出，条目代码原样保留）。

import { sendVendor } from "./routes-shared.mjs";

import { WEB_DIR } from "./paths.mjs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

export function faviconRoute() {
  return {
    // 浏览器标签页图标（index.html 里的 <link rel="icon"> 指向这里）。
    "/favicon.svg": {
      method: "GET",
      async handler(req, res) {
        try {
          const body = await readFile(join(WEB_DIR, "favicon.svg"));
          res.writeHead(200, { "Content-Type": "image/svg+xml", "Cache-Control": "public, max-age=86400" });
          res.end(body);
        } catch {
          res.writeHead(404);
          res.end("not found");
        }
      },
    },
  };
}

export function vendorRoutes() {
  return {
    // 代码高亮（vendor）：highlight.js common 构建 + github-dark 主题。
    "/vendor/hljs.js": {
      method: "GET",
      async handler(_req, res) {
        await sendVendor(res, "hljs/highlight.min.js", "text/javascript; charset=utf-8");
      },
    },
    "/vendor/hljs.css": {
      method: "GET",
      async handler(_req, res) {
        await sendVendor(res, "hljs/github-dark.min.css", "text/css; charset=utf-8");
      },
    },
  };
}
