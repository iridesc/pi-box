// 项目管理（创建、列表、实体图标、重命名、删除与影响面统计）（票 #481：从 routes.mjs 的 buildExtraRoutes 按职责搬出，条目代码原样保留）。

import { CONVERSATION_ENTRY_MAX, CONVERSATION_ENTRY_PAGE, NAME_RE, queryOf, sendFileError, sendJson, sleep } from "./routes-shared.mjs";

import { assistantInstructions, compactionForModel, listAgents, listProjects, loadAssistant, loadProjectIcon, loadProjectReportsEnabled, resolveAgentModel, resolveAssistantTools, resolveThinkingLevel, saveProjectIcon, saveProjectReportsEnabled, setAgentIcon, setAssistantIcon } from "./agents.mjs";
import { scanAllConversations } from "./conversation-scan.mjs";
import { ConversationMeta, setConversationMeta } from "./extension.mjs";
import { syncAfterConfigChange } from "./harness.mjs";
import { readBody } from "./io.mjs";
import { META_PROJECT, PROJECTS_DIR, projectCwd } from "./paths.mjs";
import { collectProjectConversationIds, dirFootprintBytes, markProjectDestroyed } from "./project-destroy.mjs";
import { buildProjectExport } from "./project-export.mjs";
import { importProjectPackage, readUploadBuffer, validateProjectPackage } from "./project-import.mjs";
import { isDegraded } from "./resilience.mjs";
import { restartRuntime } from "./runtime.mjs";
import { invalidateStaticCache } from "./snapshot-cache.mjs";
import { AgentDoc, configure } from "@earendil-works/pi-durable";
import { mkdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";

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
        let { name } = await readBody(req);
        if (!name || !NAME_RE.test(name)) {
          res.writeHead(400);
          res.end(JSON.stringify({ error: "项目名只能含字母、数字、-、_" }));
          return;
        }
        if (name === META_PROJECT) {
          res.writeHead(400, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: `项目名 "${META_PROJECT}" 是保留字（系统元项目）` }));
        }
        if ((await listProjects()).includes(name)) {
          res.writeHead(409);
          res.end(JSON.stringify({ error: `项目 "${name}" 已存在` }));
          return;
        }
        const cwd = join(PROJECTS_DIR, name);
        await mkdir(cwd, { recursive: true });
        const assistant = await loadAssistant(name);
        const agents = await listAgents(name);
        const mainModel = resolveAgentModel(assistant.model);
        // 票 #112 AC-1：新建项目的主会话同样按助理定义 + 目标模型窗口换算压缩配置
        // （未声明 = 默认开启照常换算；仅模型窗口未知时不写，票 #530/#545）。
        const mainCompaction = compactionForModel(assistant, mainModel);
        // 票 #307：主会话创建时写入解析后的思考等级（定义 → 模型默认 → off，并钳位）。
        const mainThinkingLevel = await resolveThinkingLevel(assistant, mainModel);
        const conv = await harness.createConversation(
          {
            ownership: { kind: "ownerless" },
            agent: {
              model: mainModel,
              instructions: await assistantInstructions(name, assistant, agents),
              tools: resolveAssistantTools(assistant.tools, assistant.mcps),
              cwd,
              thinkingLevel: mainThinkingLevel,
              ...(mainCompaction ? { compaction: mainCompaction } : {}),
            },
            init: (tx, conversationId) => setConversationMeta(tx, conversationId, {
              project: name, actorType: "assistant", actorName: "助理", source: "main",
              title: "项目主会话", createdAt: new Date().toISOString(),
            }),
          },
          context,
        );
        console.log(`[project] 新建项目 ${name} → 会话 #${conv.id}`);
        invalidateStaticCache();
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, project: name, conversationId: conv.id }));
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
              return res.end(JSON.stringify({ error: `项目 "${project}" 不存在` }));
            }
            saved = await saveProjectIcon(project, icon ?? null);
          } else if (kind === "assistant") {
            if (!project) {
              res.writeHead(400, { "Content-Type": "application/json" });
              return res.end(JSON.stringify({ error: "缺少 project 参数" }));
            }
            saved = await setAssistantIcon(project, icon ?? null);
          } else if (kind === "agent") {
            if (!name) {
              res.writeHead(400, { "Content-Type": "application/json" });
              return res.end(JSON.stringify({ error: "缺少 name 参数" }));
            }
            saved = await setAgentIcon(project, name, scope, icon ?? null);
          } else {
            res.writeHead(400, { "Content-Type": "application/json" });
            return res.end(JSON.stringify({ error: "kind 只能是 project / assistant / agent" }));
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
            return res.end(JSON.stringify({ error: "缺少 project 参数" }));
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ project, icon: await loadProjectIcon(project) }));
          return;
        }
        const { project, icon } = await readBody(req);
        if (!project) {
          res.writeHead(400, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: "缺少 project 参数" }));
        }
        if (!(await listProjects()).includes(project)) {
          res.writeHead(404, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: `项目 "${project}" 不存在` }));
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
            return res.end(JSON.stringify({ error: "缺少 project 参数" }));
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ project, reportsEnabled: await loadProjectReportsEnabled(project) }));
          return;
        }
        const { project, reportsEnabled } = await readBody(req);
        if (!project) {
          res.writeHead(400, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: "缺少 project 参数" }));
        }
        if (typeof reportsEnabled !== "boolean") {
          res.writeHead(400, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: "reportsEnabled 必须是布尔值" }));
        }
        if (!(await listProjects()).includes(project)) {
          res.writeHead(404, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: `项目 "${project}" 不存在` }));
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
          return res.end(JSON.stringify({ error: "项目名只能含字母、数字、-、_" }));
        }
        if (project === META_PROJECT) {
          res.writeHead(400, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: `项目 "${META_PROJECT}" 是系统元项目，不支持导出` }));
        }
        if (!(await listProjects()).includes(project)) {
          res.writeHead(404, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: `项目 "${project}" 不存在` }));
        }
        if (!Array.isArray(files) || files.some((item) => typeof item !== "string")) {
          res.writeHead(400, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: "files 必须是项目内相对路径数组" }));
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
          return res.end(JSON.stringify({ error: "项目名只能含字母、数字、-、_" }));
        }
        if (name === META_PROJECT) {
          res.writeHead(400, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: `项目名 "${META_PROJECT}" 是保留字（系统元项目）` }));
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
        const { oldName, newName } = await readBody(req);
        if (!oldName || !newName || !NAME_RE.test(newName)) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "项目名只能含字母、数字、-、_" }));
          return;
        }
        const projects = await listProjects();
        if (!projects.includes(oldName)) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: `项目 \"${oldName}\" 不存在` }));
          return;
        }
        if (oldName !== newName && projects.includes(newName)) {
          res.writeHead(409, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: `项目 \"${newName}\" 已存在` }));
          return;
        }
        if (oldName === newName) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, project: newName, updatedConversations: 0 }));
          return;
        }
        const oldCwd = join(PROJECTS_DIR, oldName);
        const newCwd = join(PROJECTS_DIR, newName);
        await rename(oldCwd, newCwd);
        try {
          const records = await scanAllConversations(harness, context);
          const affected = [];
          for (const record of records) {
            if (isDegraded(record.id)) continue; // 降级会话不读它的文档（会把 durable 会话再打 failed）
            const agent = await harness.snapshot(AgentDoc, record.id, context);
            const meta = await harness.snapshot(ConversationMeta, record.id, context);
            // 票 #201：归属数据两处都要跟随改名——AgentDoc.cwd 与 ConversationMeta.project。
            // 只改 cwd 不改 meta.project 时，exclusionReason 会把 meta.project 命中旧名的
            // 会话判为孤儿（从快照与主会话查找里消失）；无 AgentDoc 的历史会话只靠 meta 归属。
            const cwdStale = agent?.cwd === oldCwd;
            const metaStale = meta?.project === oldName;
            if (!cwdStale && !metaStale) continue;
            affected.push({ id: record.id, cwd: cwdStale, meta: metaStale });
          }
          await harness.commit(async (tx) => {
            for (const item of affected) {
              if (item.cwd) await configure(tx, item.id, { cwd: newCwd });
              if (item.meta) await setConversationMeta(tx, item.id, { project: newName });
            }
          }, context);
          await syncAfterConfigChange(harness, { scope: "project", projectName: newName, agentName: null });
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, project: newName, updatedConversations: affected.length }));
        } catch (error) {
          await rename(newCwd, oldCwd).catch(() => {
            // 判据：回滚失败不掩盖真实 error（error 照常上抛）；
            // 目录状态偏差由下次改名/维护窗口收敛。
          });
          throw error;
        }
      },
    },
    // 项目删除＝物理销毁（ADR 0004）：先中止并等空闲 → 待销毁记账 → 物理删目录；
    // 库侧清理由维护窗口的离线清理执行（runtime.restartRuntime → cleanDestroyedProjects）。
    "/api/projects/delete": {
      method: "POST",
      async handler(req, res) {
        const { name, confirmation } = await readBody(req);
        if (!name || confirmation !== name || !(await listProjects()).includes(name)) {
          res.writeHead(400, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: "项目不存在或确认名称不匹配" }));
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
          return res.end(JSON.stringify({ error: "项目内仍有未结束的任务，已拒绝删除；请稍后重试或先停止任务" }));
        }
        // 不变式：先记账、后删目录。记账写失败时目录保持完整，项目可用。
        try {
          await markProjectDestroyed({ project: name, conversationIds });
        } catch (error) {
          res.writeHead(500, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: `待销毁记录写入失败，项目未删除：${error instanceof Error ? error.message : String(error)}` }));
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
          return res.end(JSON.stringify({ error: "项目不存在" }));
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
