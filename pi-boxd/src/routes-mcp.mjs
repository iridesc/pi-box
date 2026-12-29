// MCP 配置读写与连接状态（票 #481：从 routes.mjs 的 buildExtraRoutes 按职责搬出，条目代码原样保留）。

import { syncAllConfig } from "./harness.mjs";
import { loadMcpConfig, loadMcpConfigCached, readBody, saveMcpConfig } from "./io.mjs";
import { validatePublicMcpConfig } from "./mcp-bridge.mjs";
import { withSelfRemovalMark } from "./mcp-self-default.mjs";

export function mcpRoutes({harness, mcpBridge}) {
  return {
    // ── MCP server 配置（读取 / 增改 / 删除 / 启停） ────────────────────────
    "/api/mcp": {
      methods: ["GET", "POST"],
      async handler(req, res) {
        if (req.method === "GET") {
          // 票 #129 AC-1/AC-2：GET /api/mcp 走 TTL 缓存，TTL 内不重复读盘；
          // POST 写入成功后 saveMcpConfig 会立即失效（AC-3）。
          res.writeHead(200, { "Content-Type": "application/json" });
          return res.end(JSON.stringify(await loadMcpConfigCached()));
        }
        const { name, config, delete: del } = await readBody(req);
        const all = await loadMcpConfig();
        if (del) {
          if (!name) {
            res.writeHead(400); return res.end(JSON.stringify({ error: "Missing name" }));
          }
          if (!all.mcpServers[name]) {
            res.writeHead(404); return res.end(JSON.stringify({ error: `MCP server "${name}" not found` }));
          }
          // 票 #703 AC-2：删除的是 pi-box 自身的同义记录（同名或同 url，
          // 可能用了别的名字）时落显式移除标记，下次启动不再强行加回。
          const removed = all.mcpServers[name];
          delete all.mcpServers[name];
          await saveMcpConfig(withSelfRemovalMark(all, name, removed));
          await mcpBridge.reload();
          await syncAllConfig(harness);
          return res.end(JSON.stringify({ ok: true, deleted: name }));
        }
        if (!name || !config) {
          res.writeHead(400); return res.end(JSON.stringify({ error: "Missing name or config" }));
        }
        let validated;
        try {
          validated = validatePublicMcpConfig(name, config);
        } catch (error) {
          res.writeHead(400); return res.end(JSON.stringify({ error: error.message }));
        }
        all.mcpServers[name] = validated;
        await saveMcpConfig(all);
        await mcpBridge.reload();
        await syncAllConfig(harness);
        return res.end(JSON.stringify({ ok: true, name, config: validated }));
      },
    },
    // MCP 连接状态：全部配置过的 server + 是否连上 + 失败原因（前端用来显示“配了却连不上”）。
    "/api/mcp/status": {
      method: "GET",
      async handler(req, res) {
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        res.end(JSON.stringify({ servers: await mcpBridge.statusCatalog() }));
      },
    },
    // 手动重连：只重连失败的 server（后台也有定时重连，这里给用户一个即时入口）。
    "/api/mcp/retry": {
      method: "POST",
      async handler(req, res) {
        try {
          const result = await mcpBridge.retryFailed();
          if (result.recovered.length > 0) {
            // 已存在的会话里，agent 的工具集是创建时的快照：刷新一下才能用上恢复的 MCP。
            await syncAllConfig(harness);
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, ...result }));
        } catch (error) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }));
        }
      },
    },
    // MCP 连接测试：使用正式 transport 完成握手并列出工具。
    "/api/mcp/test": {
      method: "POST",
      async handler(req, res) {
        const { name } = await readBody(req);
        if (!name) {
          res.writeHead(404, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ ok: false, error: "Missing MCP name" }));
        }
        try {
          const tools = await mcpBridge.test(name);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, name, tools }));
        } catch (error) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }));
        }
      },
    },
  };
}
