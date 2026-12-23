// 数据库备份管理（票 #481：从 routes.mjs 的 buildExtraRoutes 按职责搬出，条目代码原样保留）。

import { backupDatabase, listBackups, loadBackupConfig, normalizeBackupConfig, openBackup, saveBackupConfig } from "./backup.mjs";
import { readBody } from "./io.mjs";
import { repairGuidance } from "./resilience.mjs";

export function backupsRoutes() {
  return {
    // ── 会话库备份（票 #75 AC-4）──────────────────────────────────────
    // GET：配置 + 备份列表 + 上次执行；POST：立即备份一份（在线备份语义）。
    "/api/backups": {
      methods: ["GET", "POST"],
      async handler(req, res) {
        if (req.method === "GET") {
          const config = await loadBackupConfig();
          res.writeHead(200, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ config, backups: await listBackups(), backupDir: repairGuidance().backupDir }));
        }
        try {
          const record = await backupDatabase();
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, backup: record, backups: await listBackups() }));
        } catch (error) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: error?.message ?? String(error) }));
        }
      },
    },
    // 备份配置：保留期（retentionDays）与开关（enabled）；备份时间点用系统维护的时间点。
    "/api/backups/config": {
      methods: ["GET", "POST"],
      async handler(req, res) {
        if (req.method === "GET") {
          res.writeHead(200, { "Content-Type": "application/json" });
          return res.end(JSON.stringify(await loadBackupConfig()));
        }
        const input = await readBody(req);
        const config = await saveBackupConfig(normalizeBackupConfig(input));
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, config }));
      },
    },
    // 打开一份备份校验它可用（可列出且可打开）：GET /api/backups/open?name=...
    "/api/backups/open": {
      method: "GET",
      async handler(req, res) {
        const url = new URL(req.url, `http://${req.headers.host}`);
        const name = url.searchParams.get("name") ?? "";
        try {
          const detail = await openBackup(name);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(detail));
        } catch (error) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: error?.message ?? String(error) }));
        }
      },
    },
  };
}
