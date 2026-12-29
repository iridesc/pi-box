// Agent 与助理配置（增删改、目录、heredity 与工具目录）（票 #481：从 routes.mjs 的 buildExtraRoutes 按职责搬出，条目代码原样保留）。

import { canonicalAgentPath, normalizeAgentPath } from "./agent-paths.mjs";
import { DEFAULT_COMPACTION, META_ASSISTANT_REQUIRED_TOOLS, deleteAgentSubtree, ensureSkillReadTool, listAgentCatalog, listAgentTree, loadAssistant, mcpCatalog, normalizeCompactionInput, normalizeHeredity, normalizeIcon, normalizeThinkingLevel, planAgentDeletion, renameAssistant, resolveAssistantTools, saveAgentWithRollback, saveAssistantFile, toolCatalog, validateAgentCandidate, validateAgentConfig, validateModelRef } from "./agents.mjs";
import { renameAgentReferences, syncAfterConfigChange } from "./harness.mjs";
import { buildHeredityChain, loadSystemHeredity, saveSystemHeredity } from "./heredity.mjs";
import { readBody } from "./io.mjs";
import { META_PROJECT } from "./paths.mjs";
import { listGroups as listReportGroups } from "./reports.mjs";
import { resolveSkills } from "./skills.mjs";
import { rename } from "node:fs/promises";
import { join } from "node:path";

export function agentsRoutes({harness, mcpBridge}) {
  return {
    // agent 列表 / 保存
    "/api/agents": {
      methods: ["GET", "POST"],
      async handler(req, res) {
        if (req.method === "GET") {
          const url = new URL(req.url, `http://${req.headers.host}`);
          const project = url.searchParams.get("project");
          if (!project) {
            res.writeHead(400);
            res.end(JSON.stringify({ error: "Missing project parameter" }));
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          // 返回整棵树：每个条目带 path / parentPath / depth / children。
          // 票 #113 AC-2：每个节点带 compaction（文件里声明的压缩字段；未配置时为 {}）。
          // defaults 给出默认值（开启 / 90 / 80 / 30，票 #530），供界面展示默认。
          res.end(JSON.stringify({ project, agents: await listAgentTree(project), compactionDefaults: DEFAULT_COMPACTION }));
          return;
        }
        // 候选校验的单一入口在 agents 模块（票 #323）：路由层不内联规则，
        // 只把抛出的错误映射成 400 + JSON 错误消息；校验全部通过后才落盘。
        // 思考等级校验（票 #307 AC-2）在 validateAgentCandidate 内统一执行。
        let candidate;
        try {
          candidate = await validateAgentCandidate(await readBody(req));
        } catch (error) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: error.message }));
          return;
        }
        const { name, scope, project, fields } = candidate;
        try {
          // 改名 / 改上级、落盘、会话引用迁移、配置同步与失败回滚统一由 agents 模块负责。
          const file = await saveAgentWithRollback(project, {
            name,
            scope,
            agentPath: candidate.agentPath,
            oldName: candidate.oldName,
            oldPath: candidate.oldPath,
            fields,
            migrateReferences: (from, to) => renameAgentReferences(harness, { scope, projectName: project, oldPath: from, newPath: to }),
            sync: ({ agentName }) => syncAfterConfigChange(harness, { scope, projectName: project, agentName }),
          });
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, name, scope, file }));
        } catch (error) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: error.message }));
        }
      },
    },
    // 票 #390：只读「当前生效链」预览。链的计算与运行时注入完全同源
    //（subagent-extension 的 agent-heredity section 同样调用
    // buildHeredityChain({ projectName, agentPath })），因此预览即所见即所注入。
    // 只读端点：不写任何字段、不改变保存行为。
    // 票 #431（AC-5）：path 允许缺省/为空 —— 助理没有 agent path，
    // 等价于 buildHeredityChain({ projectName, agentPath: null })（agents.mjs 已有同口径调用）；
    // 已有带 path 的调用行为不变。
    "/api/agents/heredity-preview": {
      method: "GET",
      async handler(req, res) {
        const url = new URL(req.url, `http://${req.headers.host}`);
        const project = url.searchParams.get("project");
        const agentPath = url.searchParams.get("path");
        if (!project) {
          res.writeHead(400, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: "Missing project parameter" }));
        }
        if (agentPath) {
          try {
            // 路径合法性与读/写同一处口径（agent-paths.mjs），非法路径在拼链前报错。
            canonicalAgentPath(agentPath);
          } catch (error) {
            res.writeHead(400, { "Content-Type": "application/json" });
            return res.end(JSON.stringify({ error: error.message }));
          }
        }
        // 只含有条目的层，外→内有序；全空返回 []（前端据此显示空态文案）。
        const chain = await buildHeredityChain({ projectName: project, agentPath: agentPath || null });
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        res.end(JSON.stringify({ project, path: agentPath || null, chain }));
      },
    },
    // 助理授权页目录（全局 Agent 库已废除，票 #156：global 恒为空数组）。
    "/api/agents/catalog": {
      method: "GET",
      async handler(req, res) {
        const url = new URL(req.url, `http://${req.headers.host}`);
        const project = url.searchParams.get("project");
        if (!project) {
          res.writeHead(400, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: "Missing project parameter" }));
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(await listAgentCatalog(project)));
      },
    },
    // 工具目录：按角色给出可勾选项（分组 + 可用性 + 锁定原因）
    "/api/tool-catalog": {
      method: "GET",
      async handler(req, res) {
        const url = new URL(req.url, `http://${req.headers.host}`);
        const role = url.searchParams.get("role") === "assistant" ? "assistant" : "agent";
        const project = url.searchParams.get("project");
        // 元项目助理：read/write/edit/bash 是平台级强制工具，界面锁定不可取消。
        const required = project === META_PROJECT ? META_ASSISTANT_REQUIRED_TOOLS : [];
        // 派发工具按「有无直属 Agent」判定：传入 path 时查它的直属下级。
        let hasChildren = false;
        const path = url.searchParams.get("path");
        if (role === "agent" && project && path) {
          try {
            const canonical = canonicalAgentPath(path);
            const tree = await listAgentTree(project);
            hasChildren = tree.some((node) => node.parentPath === canonical);
          } catch {
            hasChildren = false;
          }
        }
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        // mcp = 已连接的 server（可勾选）；mcpStatus = 全部配置过的 server 及其连接状态。
        // 两者分开给：前者是能力目录，后者是「配了却没连上」的可见性。
        res.end(JSON.stringify({
          role,
          groups: toolCatalog({ role, required, hasChildren }),
          mcp: mcpCatalog(),
          mcpStatus: await mcpBridge.statusCatalog(),
        }));
      },
    },
    // agent 删除
    "/api/agents/delete": {
      method: "POST",
      async handler(req, res) {
        const { project: rawProject, name, path: agentPath, scope = "project", recursive = false } = await readBody(req);
        // 票 #156：scope=meta 与业务项目走同一套 API，项目固定为元项目。
        const project = scope === "meta" ? META_PROJECT : rawProject;
        if (!name) {
          res.writeHead(400);
          res.end(JSON.stringify({ error: "Missing name" }));
          return;
        }
        // 路径合法性统一走 agent-paths.mjs（与读/写/派发同一处实现）。
        if (agentPath !== undefined && agentPath !== null) {
          try {
            normalizeAgentPath(agentPath);
          } catch (error) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: error.message }));
            return;
          }
        }
        try {
          // 票 #156：定义都在数据库里，元项目与业务项目一视同仁；
          // 影响面按定义 key 的子树计算（不存在的影响面为空 → 删除视为成功）。
          // 删除前先算影响面（只读）：带后代的 Agent 必须显式确认才递归删除；子子树里有 locked 后代则整次拒绝。
          const plan = await planAgentDeletion(project, agentPath ?? name, scope);
          if (plan.locked.length > 0) {
            res.writeHead(400, { "Content-Type": "application/json" });
            return res.end(JSON.stringify({
              error: `Deletion refused: subtree contains locked agents (locked=true): ${plan.locked.join(", ")}. Use tools:[] to soft-disable instead.`,
              locked: plan.locked,
            }));
          }
          const hasDescendants = plan.targets.length > 1;
          if (hasDescendants && recursive !== true) {
            // 只读查询：不改动任何文件，把完整子树清单返回给界面确认。
            res.writeHead(200, { "Content-Type": "application/json" });
            return res.end(JSON.stringify({ ok: false, needsConfirm: true, affected: plan.targets, locked: [] }));
          }
          const deleted = await deleteAgentSubtree(project, agentPath ?? name, scope);
          try {
            await syncAfterConfigChange(harness, { scope, projectName: project, agentName: null });
          } catch (error) {
            // 文件已经删除了；同步失败不能把删除结果报成失败。
            console.error(`[agents] 删除后同步配置失败 ${scope}/${agentPath ?? name}: ${error.message}`);
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, deleted }));
          return;
        } catch (error) {
          res.writeHead(400, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: error.message }));
        }
      },
    },
    // 系统级遗传提示词（票 #387 AC-5）：独立于任何项目的平台配置。
    // GET 返回条目数组（未设置时为空数组）；POST 保存，空数组/null 清空（删除文件）。
    "/api/heredity": {
      methods: ["GET", "POST"],
      async handler(req, res) {
        if (req.method === "GET") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ heredity: (await loadSystemHeredity()) ?? [] }));
          return;
        }
        const { heredity } = await readBody(req);
        try {
          // saveSystemHeredity 内部同口径：undefined/null/空数组 = 清空。
          const saved = await saveSystemHeredity(heredity);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, heredity: saved ?? [] }));
        } catch (error) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: error.message }));
        }
      },
    },
    // 助理：GET 读 / POST 保存
    "/api/assistant": {
      methods: ["GET", "POST"],
      async handler(req, res) {
        if (req.method === "GET") {
          const url = new URL(req.url, `http://${req.headers.host}`);
          const project = url.searchParams.get("project");
          if (!project) {
            res.writeHead(400);
            res.end(JSON.stringify({ error: "Missing project parameter" }));
            return;
          }
          const assistant = await loadAssistant(project);
          res.writeHead(200, { "Content-Type": "application/json" });
          // 票 #113 AC-2：压缩配置原样读回（文件只声明了一部分字段时就是那一部分，未配置时为 {}）；
          // 同时给出三层默认值（defaults）供界面展示「默认 90/80/30」。
          res.end(JSON.stringify({
            project,
            assistant: { ...assistant, compaction: assistant.compaction ?? {} },
            compactionDefaults: DEFAULT_COMPACTION,
          }));
          return;
        }
        const { project, model: m, tools, mcps, mcpTools, skills, agents, reports, instructions, icon, heredity: rawHeredity, thinkingLevel: rawThinkingLevel, compaction: rawCompaction } = await readBody(req);
        // 票 #284：spawnSession 已从助理定义删除；残留的 spawnSession / sessionMode 入参静默忽略。
        if (!project) {
          res.writeHead(400);
          res.end(JSON.stringify({ error: "Missing project" }));
          return;
        }
        // 票 #156：元项目「API 禁写」特例已废除；agents 引用不再有全局名过滤。
        try {
          validateModelRef(m);
          // 同时完成内置工具名与 MCP 可用性的校验；subagent 由后端强制附加，不落入用户配置。
          resolveAssistantTools(tools, mcps, mcpTools);
          validateAgentConfig({ tools, mcps, mcpTools, reports, skills, role: "assistant" });
          // 自动压缩配置（票 #113 AC-1）：开关 + 三个百分比，百分比必须是 1~99 的整数（端点 0/100 拒绝，与解析层同口径）。
          normalizeCompactionInput(rawCompaction);
          // 遗传提示词（票 #387 AC-4）：非法输入在落盘前拒绝；undefined 透传保留旧值。
          const heredity = normalizeHeredity(rawHeredity);
          // 思考等级（票 #307 AC-2）：非法取值当场报错并列出合法取值。
          normalizeThinkingLevel(rawThinkingLevel);
          const { skills: resolvedSkills, missing, invalid } = await resolveSkills(skills, project);
          if (missing.length > 0) {
            throw new Error(`Unknown skill: ${missing.join(", ")} (upload it in Settings → Skills first)`);
          }
          if (invalid.length > 0) {
            throw new Error(`Invalid skill definition: ${invalid.map((item) => `${item.name} (${item.error})`).join("; ")}`);
          }
          ensureSkillReadTool(resolveAssistantTools(tools, mcps, mcpTools), resolvedSkills.length);
          // 报告组绑定：助理也能写报告；必须是已存在的组。
          let resolvedReports = null;
          if (Array.isArray(reports)) {
            const known = new Set((await listReportGroups(project)).map((group) => group.slug));
            const unknown = reports.filter((slug) => !known.has(slug));
            if (unknown.length > 0) {
              throw new Error(`Report group not found: ${unknown.join(", ")} (create it under "Reports" in the sidebar first)`);
            }
            resolvedReports = reports;
          }
          const file = await saveAssistantFile(project, {
            model: m,
            // tools 缺失 → 空数组落盘（显式模型）；subagent 仍由后端强制注入，不写入文件。
            tools: Array.isArray(tools) ? tools : [],
            mcps: Array.isArray(mcps) ? mcps : [],
            mcpTools: Array.isArray(mcpTools) && mcpTools.length > 0 ? mcpTools : null,
            skills: Array.isArray(skills) ? skills : null,
            agents: Array.isArray(agents) ? agents : [],
            reports: resolvedReports,
            icon: icon === undefined ? undefined : normalizeIcon(icon),
            // 遗传提示词（票 #387）：undefined 保留旧值，null/空数组清空（合并语义由存储层实现）。
            heredity,
            // 未传 compaction（undefined）= 保留现有配置（票 #113 AC-3）；显式 null = 清空。
            compaction: normalizeCompactionInput(rawCompaction),
            // 思考等级（票 #307 AC-2）：undefined = 保留原值；null / 空串 = 清除。
            thinkingLevel: normalizeThinkingLevel(rawThinkingLevel),
            instructions,
          });
          await syncAfterConfigChange(harness, { scope: "project", projectName: project, agentName: null });
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, file }));
        } catch (error) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: error.message }));
        }
      },
    },
    // 票 #179：只改助理名字的独立写入入口——不经整份助理保存链路，
    // 只改 name 字段（模型/工具/Skills/直属 Agent/报告组/提示词不动）。
    // 名字：空字符串 = 清空（回落默认名）；非法值 400 + 可读错误。
    "/api/assistant/rename": {
      methods: ["POST"],
      async handler(req, res) {
        try {
          const { project, name } = await readBody(req);
          if (!project) {
            res.writeHead(400);
            res.end(JSON.stringify({ error: "Missing project" }));
            return;
          }
          const renamed = await renameAssistant(project, name ?? "");
          await syncAfterConfigChange(harness, { scope: "project", projectName: project, agentName: null });
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, name: renamed }));
        } catch (error) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: error.message }));
        }
      },
    },
  };
}
