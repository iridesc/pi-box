// 定时任务管理（列表、增删改、日志与手动触发）（票 #481：从 routes.mjs 的 buildExtraRoutes 按职责搬出，条目代码原样保留）。

import { listProjects } from "./agents.mjs";
import { readBody } from "./io.mjs";
import { readLogTail, scheduleLogDir, scheduleLogRoot } from "./schedule-log.mjs";
import { deleteSchedule, listSchedules, loadScheduleStore, setScheduleEnabled, triggerSchedule, upsertSchedule } from "./schedules.mjs";
import { invalidateStaticCache } from "./snapshot-cache.mjs";
import { randomUUID } from "node:crypto";
import { join, resolve, sep } from "node:path";

export function schedulesRoutes({harness, context}) {
  return {
    // 项目级定时任务：定义保存在项目 .pi/schedules.json，到点后提交给项目助理。
    "/api/schedules": {
      methods: ["GET", "POST"],
      async handler(req, res) {
        const url = new URL(req.url, `http://${req.headers.host}`);
        const input = req.method === "GET" ? { project: url.searchParams.get("project") } : await readBody(req);
        if (!input.project || !(await listProjects()).includes(input.project)) {
          res.writeHead(404, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: "Project not found" }));
        }
        try {
          const result = req.method === "GET"
            ? await listSchedules(input.project)
            : { schedule: await upsertSchedule(input.project, input) };
          if (req.method !== "GET") invalidateStaticCache();
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
        } catch (error) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: error.message }));
        }
      },
    },
    "/api/schedules/delete": {
      method: "POST",
      async handler(req, res) {
        const { project, id } = await readBody(req);
        try {
          await deleteSchedule(project, id);
          invalidateStaticCache();
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
        } catch (error) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: error.message }));
        }
      },
    },
    // 票 #454 AC-2：只改 enabled 的端点（启用/停用开关）。
    // 与 POST /api/schedules 分开：后者走 upsertSchedule，要求全量字段。
    "/api/schedules/enabled": {
      method: "POST",
      async handler(req, res) {
        const { project, id, enabled } = await readBody(req);
        if (!project || !(await listProjects()).includes(project)) {
          res.writeHead(404, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: "Project not found" }));
        }
        if (typeof enabled !== "boolean") {
          res.writeHead(400, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: "enabled must be a boolean" }));
        }
        try {
          const schedule = await setScheduleEnabled(project, id, enabled);
          invalidateStaticCache();
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, schedule }));
        } catch (error) {
          // 任务不存在 → 404；落盘等其它失败 → 500（不假装成“不存在”）。
          const notFound = error?.message === "Schedule not found";
          res.writeHead(notFound ? 404 : 500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: error.message }));
        }
      },
    },
    // 定时任务运行日志：按 runId（历史日志）或 latest（最近一次）读尾部。
    "/api/schedules/logs": {
      method: "GET",
      async handler(req, res) {
        const url = new URL(req.url, `http://${req.headers.host}`);
        const project = url.searchParams.get("project");
        const scheduleId = url.searchParams.get("scheduleId");
        const runId = url.searchParams.get("runId");
        const lines = Math.min(2000, Math.max(20, Number(url.searchParams.get("tail") ?? 300)));
        if (!project || !scheduleId) {
          res.writeHead(400, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: "Missing project or scheduleId" }));
        }
        if (!(await listProjects()).includes(project)) {
          res.writeHead(404, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: "Project not found" }));
        }
        try {
          // 只允许读该项目 schedule-logs 目录下的文件（runId → runs.logPath 也要做归属校验）。
          const root = resolve(scheduleLogRoot(project));
          const inside = (candidate) => {
            const full = resolve(candidate);
            return full === root || full.startsWith(`${root}${sep}`);
          };
          let target = null;
          if (runId) {
            const store = await loadScheduleStore(project);
            const run = store.runs.find((item) => item.id === runId);
            const candidate = run?.logPath ? String(run.logPath) : null;
            if (candidate && inside(candidate) && !candidate.includes("..")) target = candidate;
          }
          if (!target) {
            const dir = scheduleLogDir(project, scheduleId);
            if (!inside(dir)) {
              res.writeHead(400, { "Content-Type": "application/json" });
              return res.end(JSON.stringify({ error: "Invalid scheduleId" }));
            }
            target = join(dir, "latest.log");
          }
          const result = await readLogTail(target, lines);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ project, scheduleId, runId: runId ?? null, path: target, ...result }));
        } catch (error) {
          const missing = error?.code === "ENOENT";
          res.writeHead(missing ? 404 : 500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: missing ? "No run logs yet" : error.message }));
        }
      },
    },
    "/api/schedules/run": {
      method: "POST",
      async handler(req, res) {
        const { project, id } = await readBody(req);
        const schedule = (await loadScheduleStore(project)).schedules.find((item) => item.id === id);
        if (!schedule) {
          res.writeHead(404, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: "Schedule not found" }));
        }
        try {
          const run = await triggerSchedule(harness, context, project, schedule, {
            manual: true,
            occurrenceId: `manual:${randomUUID()}`,
          });
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, run }));
        } catch (error) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: error.message }));
        }
      },
    },
  };
}
