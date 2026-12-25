// 系统运行时信息（票 #481：从 routes.mjs 的 buildExtraRoutes 按职责搬出，条目代码原样保留）。

import { readFile } from "node:fs/promises";
import { loadConfig } from "./io.mjs";
import { DATA_DIR, PROJECTS_DIR } from "./paths.mjs";
import { PROVIDER_LIST } from "./providers.mjs";
import { USER_SKILLS_DIR } from "./skills.mjs";

// 版本信息（票 #541）：构建期注入的 commit/构建时间，运行期不跑 git、不 COPY .git。
const PACKAGE_JSON_URL = new URL("../package.json", import.meta.url);

async function readPackageVersion() {
  try {
    const pkg = JSON.parse(await readFile(PACKAGE_JSON_URL, "utf8"));
    return pkg.version || "unknown";
  } catch {
    // 契约要求：package.json 读不到时回 "unknown"，不抛错。
    return "unknown";
  }
}

export function systemRoute() {
  return {
    "/api/system": {
      method: "GET",
      async handler(req, res) {
        const cfg = await loadConfig();
        const providers = PROVIDER_LIST.map((p) => ({
          id: p.id,
          label: p.name,
          configured: !!cfg.providers?.[p.id]?.apiKey,
        }));
        const sha = process.env.PI_BOX_GIT_SHA ?? "";
        const buildTime = process.env.PI_BOX_BUILD_TIME ?? "";
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          container: {
            image: process.env.PI_BOX_IMAGE ?? "localhost/pi-box_pi:latest",
            hostname: process.env.HOSTNAME ?? "—",
            node: process.version,
            platform: `${process.platform}/${process.arch}`,
            uptimeSec: Math.floor(process.uptime()),
            tz: process.env.TZ ?? "UTC",
            commit: sha ? sha.slice(0, 7) : "unknown",
            buildTime: buildTime || "unknown",
            version: await readPackageVersion(),
          },
          paths: {
            workspace: PROJECTS_DIR,
            dataDir: DATA_DIR,
            userSkills: USER_SKILLS_DIR,
            mcp: "/home/agent/.pi/agent/mcp.json",
          },
          providers,
        }));
      },
    },
  };
}
