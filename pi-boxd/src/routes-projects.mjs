// 项目管理（创建、列表、实体图标、重命名、删除与影响面统计）（票 #481：从 routes.mjs 的 buildExtraRoutes 按职责搬出，条目代码原样保留）。

import { CONVERSATION_ENTRY_MAX, CONVERSATION_ENTRY_PAGE, NAME_RE, queryOf, sendFileError, sendJson, sleep } from "./routes-shared.mjs";

import { listProjects, loadProjectIcon, loadProjectReportsEnabled, saveProjectIcon, saveProjectReportsEnabled, setAgentIcon, setAssistantIcon } from "./agents.mjs";
import { readBody } from "./io.mjs";
import { META_PROJECT, projectCwd } from "./paths.mjs";
import { collectProjectConversationIds, dirFootprintBytes, markProjectDestroyed } from "./project-destroy.mjs";
import { buildProjectExport } from "./project-export.mjs";
import { importProjectPackage, readUploadBuffer, validateProjectPackage } from "./project-import.mjs";
import { createProject, ProjectMutationError, renameProject } from "./project-mutations.mjs";
import { isDegraded } from "./resilience.mjs";
import { restartRuntime } from "./runtime.mjs";
import { invalidateStaticCache } from "./snapshot-cache.mjs";
import { rm } from "node:fs/promises";

export function projectsRoutes({harness, context}) {
  return {
    // 项目：GET 列表 / POST 新建
    "/api/projects": {
      methods: ["GET", "POST"],
      async handler(req, res) {
        if (req.method === "GET") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ projects: await listProjects() }));
          return;
        }
        // 票 #593：链路上提到 project-mutations.mjs，与 MCP 工具 create_project 同一份实现；
        // 状态码映射保持原口径：exists → 409，其余校验失败 → 400。
        let { name } = await readBody(req);
        try {
          const result = await createProject(harness, context, name);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
        } catch (error) {
          // 与原实现同口径：非领域校验错误照常上抛（guardErrors 兜底 500）；
          // exists → 409，其余校验失败 → 400。
          if (!(error instanceof ProjectMutationError)) throw error;
          const status = error.code === "exists" ? 409 : 400;
          res.writeHead(status, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: error.message }));
        }
      },
    },
    // 项目重命名：目录与所有相关会话 cwd 一起更新
    // 统一实体图标接口：kind=project|assistant|agent，icon=null 表示恢复默认。
    // 只改图标字段，不回传其余配置，避开完整保存链路的校验与旧快照覆盖风险。
    "/api/entities/icon": {
      method: "POST",
      async handler(req, res) {
        const { kind, project, name, scope = "project", icon } = await readBody(req);
        try {
          let saved;
          if (kind === "project") {
            if (!project || !(await listProjects()).includes(project)) {
              res.writeHead(404, { "Content-Type": "application/json" });
              return res.end(JSON.stringify({ error: `Project "${project}" not found` }));
            }
            saved = await saveProjectIcon(project, icon ?? null);
          } else if (kind === "assistant") {
            if (!project) {
              res.writeHead(400, { "Content-Type": "application/json" });
              return res.end(JSON.stringify({ error: "Missing project parameter" }));
            }
            saved = await setAssistantIcon(project, icon ?? null);
          } else if (kind === "agent") {
            if (!name) {
              res.writeHead(400, { "Content-Type": "application/json" });
              return res.end(JSON.stringify({ error: "Missing name parameter" }));
            }
            saved = await setAgentIcon(project, name, scope, icon ?? null);
          } else {
            res.writeHead(400, { "Content-Type": "application/json" });
            return res.end(JSON.stringify({ error: "kind must be project / assistant / agent" }));
          }
          invalidateStaticCache();
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, kind, project: project ?? null, name: name ?? null, icon: saved }));
        } catch (error) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: error.message }));
        }
      },
    },
    // 项目自定义图标（emoji）；icon=null 表示恢复默认 📁
    "/api/projects/icon": {
      methods: ["GET", "POST"],
      async handler(req, res) {
        if (req.method === "GET") {
          const project = queryOf(req).get("project");
          if (!project) {
            res.writeHead(400, { "Content-Type": "application/json" });
            return res.end(JSON.stringify({ error: "Missing project parameter" }));
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ project, icon: await loadProjectIcon(project) }));
          return;
        }
        const { project, icon } = await readBody(req);
        if (!project) {
          res.writeHead(400, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: "Missing project parameter" }));
        }
        if (!(await listProjects()).includes(project)) {
          res.writeHead(404, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: `Project "${project}" not found` }));
        }
        try {
          const saved = await saveProjectIcon(project, icon ?? null);
          invalidateStaticCache();
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, project, icon: saved }));
        } catch (error) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: error.message }));
        }
      },
    },
    // 项目「是否启用报告功能」开关（票 #452）：默认关；保存后快照静态块同步失效。
    "/api/projects/reports-enabled": {
      methods: ["GET", "POST"],
      async handler(req, res) {
        if (req.method === "GET") {
          const project = queryOf(req).get("project");
          if (!project) {
            res.writeHead(400, { "Content-Type": "application/json" });
            return res.end(JSON.stringify({ error: "Missing project parameter" }));
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ project, reportsEnabled: await loadProjectReportsEnabled(project) }));
          return;
        }
        const { project, reportsEnabled } = await readBody(req);
        if (!project) {
          res.writeHead(400, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: "Missing project parameter" }));
        }
        if (typeof reportsEnabled !== "boolean") {
          res.writeHead(400, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: "reportsEnabled must be a boolean" }));
        }
        if (!(await listProjects()).includes(project)) {
          res.writeHead(404, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: `Project "${project}" not found` }));
        }
        try {
          const saved = await saveProjectReportsEnabled(project, reportsEnabled);
          invalidateStaticCache();
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, project, reportsEnabled: saved }));
        } catch (error) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: error.message }));
        }
      },
    },
    // 项目导出（票 #604，spec #602）：同步请求-响应，服务端组装项目包 ZIP
    // 直接以附件下载返回；不创建后台任务、不留任务状态（AC-8）。
    "/api/projects/export": {
      method: "POST",
      async handler(req, res) {
        const { project, files } = await readBody(req);
        if (!project || !NAME_RE.test(project)) {
          res.writeHead(400, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: "Project name may only contain letters, digits, '-', '_'" }));
        }
        if (project === META_PROJECT) {
          res.writeHead(400, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: `Project "${META_PROJECT}" is the system meta-project and cannot be exported` }));
        }
        if (!(await listProjects()).includes(project)) {
          res.writeHead(404, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: `Project "${project}" not found` }));
        }
        if (!Array.isArray(files) || files.some((item) => typeof item !== "string")) {
          res.writeHead(400, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: "files must be an array of project-relative paths" }));
        }
        try {
          const { zip } = await buildProjectExport(project, files);
          res.writeHead(200, {
            "Content-Type": "application/zip",
            "Content-Disposition": `attachment; filename="project-${project}.zip"`,
            "Content-Length": String(zip.length),
          });
          res.end(zip);
        } catch (error) {
          // files / reports 层的错误自带 status（fileError / reportError），统一从这里出。
          sendFileError(res, error);
        }
      },
    },
    // 项目导入预检（票 #605，spec #602）：请求体是项目包 zip 原始字节，
    // 只读校验不写盘，返回 manifest.project 供「新建项目」模态框预填项目名（AC-2）。
    "/api/projects/import/preview": {
      method: "POST",
      async handler(req, res) {
        try {
          const buffer = await readUploadBuffer(req);
          const { manifest } = validateProjectPackage(buffer);
          sendJson(res, 200, {
            ok: true,
            project: manifest.project,
            counts: manifest.counts,
            files: manifest.files.length,
          });
        } catch (error) {
          sendFileError(res, error);
        }
      },
    },
    // 项目导入（票 #605）：项目名走 query，请求体是项目包 zip 原始字节；
    // 冲突 409 拒绝、校验不通过 400、写入失败回滚（AC-3 ~ AC-9）。
    "/api/projects/import": {
      method: "POST",
      async handler(req, res) {
        const name = queryOf(req).get("name");
        if (!name || !NAME_RE.test(name)) {
          res.writeHead(400, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: "Project name may only contain letters, digits, '-', '_'" }));
        }
        if (name === META_PROJECT) {
          res.writeHead(400, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: `Project name "${META_PROJECT}" is reserved (system meta-project)` }));
        }
        try {
          const buffer = await readUploadBuffer(req);
          const result = await importProjectPackage({ name, buffer });
          invalidateStaticCache();
          sendJson(res, 200, { ok: true, ...result });
        } catch (error) {
          // 冲突 / 校验 / 回滚错误自带 status（importError / reportError）。
          sendFileError(res, error);
        }
      },
    },
    "/api/projects/rename": {
      method: "POST",
      async handler(req, res) {
        // 票 #593：链路上提到 project-mutations.mjs，与 MCP 工具 rename_project 同一份实现；
        // 状态码映射保持原口径：not_found → 404，exists → 409，其余校验失败 → 400。
        const { oldName, newName } = await readBody(req);
        // 票 #782（AC-5）：元项目防线 —— 改名涉及 "meta"（旧名或新名）一律 400，
        // 不进入改名链路（元项目目录在 META_DIR，被改名会脱离系统布局）。
        if (oldName === META_PROJECT || newName === META_PROJECT) {
          res.writeHead(400, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: `Project "${META_PROJECT}" is the system meta-project and cannot be renamed` }));
        }
        try {
          const result = await renameProject(harness, context, oldName, newName);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
        } catch (error) {
          // 与原实现同口径：非领域校验错误（如目录 rename 失败，已在上游回滚）照常上抛，
          // 由 guardErrors 兜底成 500；领域校验错误映射为原有状态码。
          if (!(error instanceof ProjectMutationError)) throw error;
          const status = error.code === "not_found" ? 404 : error.code === "exists" ? 409 : 400;
          res.writeHead(status, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: error.message }));
        }
      },
    },
    // 项目删除＝物理销毁（ADR 0004）：先中止并等空闲 → 待销毁记账 → 物理删目录；
    // 库侧清理由维护窗口的离线清理执行（runtime.restartRuntime → cleanDestroyedProjects）。
    "/api/projects/delete": {
      method: "POST",
      async handler(req, res) {
        const { name, confirmation } = await readBody(req);
        // 票 #782（AC-5）：元项目防线 —— 删除 "meta" 一律 400，先于一切校验，
        // 消除误删元项目目录（META_DIR）的风险。
        if (name === META_PROJECT) {
          res.writeHead(400, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: `Project "${META_PROJECT}" is the system meta-project and cannot be deleted` }));
        }
        if (!name || confirmation !== name || !(await listProjects()).includes(name)) {
          res.writeHead(400, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: "Project not found or confirmation name does not match" }));
        }
        const cwd = projectCwd(name);
        const conversationIds = await collectProjectConversationIds(harness, context, name);
        // 中止该项目全部会话（含后台子树：定时任务、Anchor/Reporter 都是后台任务）；
        // abort 本身会等到作用域空闲。不传 background 只会中止非后台任务，销毁场景必须全量。
        const budgetMs = Math.max(0, Number(process.env.PI_BOX_PROJECT_DELETE_IDLE_MS ?? 8000));
        const settled = await Promise.race([
          Promise.all(conversationIds.map(async (id) => {
            const conversation = await harness.conversation(id, context);
            await conversation?.abort(context, { background: true }).catch(() => {
              // 判据：单个会话 abort 失败（已终态/并发中止）不拖垮整批中止；
              // 未中止的会话由后续删除流程/维护窗口兜底。
            });
          })).then(() => true),
          sleep(budgetMs).then(() => false),
        ]);
        if (!settled) {
          res.writeHead(409, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: "Project still has running tasks; deletion refused; retry later or stop tasks first" }));
        }
        // 不变式：先记账、后删目录。记账写失败时目录保持完整，项目可用。
        try {
          await markProjectDestroyed({ project: name, conversationIds });
        } catch (error) {
          res.writeHead(500, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: `Failed to write the pending-destroy record; project not deleted: ${error instanceof Error ? error.message : String(error)}` }));
        }
        await rm(cwd, { recursive: true, force: true });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, project: name, destroyed: true, conversations: conversationIds.length }));
      },
    },
    // 删除前的影响面预检（AC-6）：会话数 / 历史条目数 / 目录体积，供前端确认框展示。
    "/api/projects/delete-impact": {
      method: "GET",
      async handler(req, res) {
        const project = queryOf(req).get("project");
        if (!project || !(await listProjects()).includes(project)) {
          res.writeHead(400, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: "Project not found" }));
        }
        const conversationIds = await collectProjectConversationIds(harness, context, project);
        let entries = 0;
        for (const id of conversationIds) {
          const conversation = await harness.conversation(id, context);
          if (!conversation) continue;
          let cursor;
          let count = 0;
          do {
            const page = await conversation.entries({ order: "ascending" }, CONVERSATION_ENTRY_PAGE, cursor, context);
            count += page.items.length;
            cursor = page.next;
          } while (cursor && count < CONVERSATION_ENTRY_MAX);
          entries += count;
        }
        sendJson(res, 200, {
          ok: true,
          project,
          conversations: conversationIds.length,
          entries,
          dirBytes: await dirFootprintBytes(projectCwd(project)),
        });
      },
    },
  };
}
