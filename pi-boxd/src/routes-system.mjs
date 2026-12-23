// 系统运行时信息（票 #481：从 routes.mjs 的 buildExtraRoutes 按职责搬出，条目代码原样保留）。

import { loadConfig } from "./io.mjs";
import { DATA_DIR, PROJECTS_DIR } from "./paths.mjs";
import { PROVIDER_LIST } from "./providers.mjs";
import { USER_SKILLS_DIR } from "./skills.mjs";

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
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          container: {
            image: process.env.PI_BOX_IMAGE ?? "localhost/pi-box_pi:latest",
            hostname: process.env.HOSTNAME ?? "—",
            node: process.version,
            platform: `${process.platform}/${process.arch}`,
            uptimeSec: Math.floor(process.uptime()),
            tz: process.env.TZ ?? "UTC",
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
