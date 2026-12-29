// 报告分组与条目管理（票 #481：从 routes.mjs 的 buildExtraRoutes 按职责搬出，条目代码原样保留）。

import { queryOf, requireReportsEnabled, sendJson } from "./routes-shared.mjs";

import { readBody } from "./io.mjs";
import { sendReportContent } from "./report-pages.mjs";
import { createGroup as createReportGroup, deleteGroup as deleteReportGroup, deleteReport as deleteReportItem, listGroups as listReportGroups, listReports as listReportItems, loadGroupMeta as loadReportGroup, readReport as readReportItem, scanSensitive as scanReportSensitive, setGroupVisibility as setReportVisibility, updateGroup as updateReportGroup } from "./reports.mjs";

export function reportsRoutes() {
  return {
    // ── 报告组 / 报告 ──────────────────────────────────────────────────
    // 路径固定 + query 传参（extraRoutes 是精确匹配）。所有写操作都只改文件，
    // 可见性切换额外要求先调 /api/reports/sensitive 让人确认（前端负责）。
    // 票 #452：项目未启用报告功能时全部 403（数据不删，只拒请求）。
    "/api/reports/groups": {
      methods: ["GET", "POST"],
      async handler(req, res) {
        try {
          if (req.method === "GET") {
            const project = queryOf(req).get("project");
            await requireReportsEnabled(project);
            return sendJson(res, 200, { groups: await listReportGroups(project) });
          }
          const body = await readBody(req);
          await requireReportsEnabled(body.project);
          const group = await createReportGroup(body.project, {
            name: body.name,
            slug: body.slug,
            retentionDays: body.retentionDays,
          });
          return sendJson(res, 200, { group });
        } catch (error) {
          return sendJson(res, error?.status ?? 500, { error: String(error?.message ?? error) });
        }
      },
    },
    "/api/reports/group": {
      methods: ["GET", "PATCH", "DELETE"],
      async handler(req, res) {
        try {
          const query = queryOf(req);
          const project = query.get("project");
          const group = query.get("group");
          await requireReportsEnabled(project);
          if (req.method === "GET") {
            const meta = await loadReportGroup(project, group);
            if (!meta) return sendJson(res, 404, { error: `Report group not found: ${group}` });
            return sendJson(res, 200, { group: meta });
          }
          if (req.method === "PATCH") {
            const body = await readBody(req);
            const updated = await updateReportGroup(project, group, {
              name: body.name,
              retentionDays: body.retentionDays,
            });
            return sendJson(res, 200, { group: updated });
          }
          const result = await deleteReportGroup(project, group);
          return sendJson(res, 200, { ok: true, ...result });
        } catch (error) {
          return sendJson(res, error?.status ?? 500, { error: String(error?.message ?? error) });
        }
      },
    },
    "/api/reports/visibility": {
      method: "POST",
      async handler(req, res) {
        try {
          const body = await readBody(req);
          await requireReportsEnabled(body.project);
          const group = await setReportVisibility(body.project, body.group, body.visibility);
          return sendJson(res, 200, { group });
        } catch (error) {
          return sendJson(res, error?.status ?? 500, { error: String(error?.message ?? error) });
        }
      },
    },
    "/api/reports/sensitive": {
      method: "GET",
      async handler(req, res) {
        try {
          const query = queryOf(req);
          await requireReportsEnabled(query.get("project"));
          const report = await scanReportSensitive(query.get("project"), query.get("group"));
          return sendJson(res, 200, report);
        } catch (error) {
          return sendJson(res, error?.status ?? 500, { error: String(error?.message ?? error) });
        }
      },
    },
    "/api/reports/items": {
      method: "GET",
      async handler(req, res) {
        try {
          const query = queryOf(req);
          await requireReportsEnabled(query.get("project"));
          const payload = await listReportItems(query.get("project"), query.get("group"));
          return sendJson(res, 200, payload);
        } catch (error) {
          return sendJson(res, error?.status ?? 500, { error: String(error?.message ?? error) });
        }
      },
    },
    "/api/reports/item": {
      methods: ["GET", "DELETE"],
      async handler(req, res) {
        try {
          const query = queryOf(req);
          const project = query.get("project");
          const group = query.get("group");
          const stamp = query.get("stamp");
          await requireReportsEnabled(project);
          if (req.method === "GET") {
            // 不传 stamp 时取最新一份，阅读页只需要一次请求。
            let target = stamp;
            if (!target) {
              const listed = await listReportItems(project, group);
              target = listed.reports[0]?.stamp ?? null;
              if (!target) throw Object.assign(new Error("This report group has no reports yet"), { status: 404 });
            }
            return sendJson(res, 200, await readReportItem(project, group, target));
          }
          return sendJson(res, 200, await deleteReportItem(project, group, stamp));
        } catch (error) {
          return sendJson(res, error?.status ?? 500, { error: String(error?.message ?? error) });
        }
      },
    },
    "/api/reports/content": {
      method: "GET",
      async handler(req, res) {
        try {
          const query = queryOf(req);
          await requireReportsEnabled(query.get("project"));
          await sendReportContent(res, {
            project: query.get("project"),
            group: query.get("group"),
            stamp: query.get("stamp"),
            method: req.method,
          });
        } catch (error) {
          return sendJson(res, error?.status ?? 500, { error: String(error?.message ?? error) });
        }
      },
    },
  };
}
