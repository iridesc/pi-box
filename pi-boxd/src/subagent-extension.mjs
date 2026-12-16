// 派发能力（subagent 工具 + Anchor + Reporter）独立扩展。
//
// 为什么必须是独立扩展（而不是挂在 pi-box 主扩展上）：
//   Agent 会话创建时会 `extensions: { remove: [PiBoxExtension] }`（隔离定时任务等主会话能力），
//   派发能力若跟着主扩展一起被摘掉，Agent 就永远无法再派发给自己的直属 Agent（票 #6）。
//
// 层级纪律：每个会话通过 ConversationMeta.agentPath 知道自己是谁；
//   只能派发到自己的直属 Agent（assertDirectChild），答案经 Reporter 逐级回流。
import { bool, lit, obj, opt, str, union } from "@earendil-works/pi-schema";
import { AssistantEntry, LiveDoc, configure, defineDoc, defineExtension, defineTask, defineTool, section } from "@earendil-works/pi-durable";
import {
  answerText,
  listAgentTree,
  listProjects,
  loadDirectChildDef,
  resolveAgentModel,
  resolveSessionToolsForAgent,
} from "./agents.mjs";
import { AgentPathError, assertDirectChild } from "./agent-paths.mjs";
import { ConversationMeta, setConversationMeta } from "./conversation-meta.mjs";
import { pendingDestroyState } from "./project-destroy.mjs";
import { projectFromCwd } from "./paths.mjs";

// 每个会话用 document 记录"直属 Agent 名 → 会话 id"（同一会话的直属名互不重复）。
export const Subagents = defineDoc({
  kind: "pibox.subagents",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  // 小状态文档，永远走 delta（1.4.0 起 checkpointWhen 必填；true 表示整值落盘）。
  checkpointWhen: () => false,
  initial: () => ({ agents: {}, reporters: {} }),
});

// Anchor：背景 task，立即 terminal；Agent 会话归它所有，从而不阻塞主会话的 idle/Esc
export const AnchorTask = defineTask({
  name: "pibox.anchor",
  version: 1,
  initial: () => ({ phase: "done" }),
  phases: {
    done: (_t, runtime, ctx) =>
      runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), ctx),
  },
  abort: (_t, runtime, ctx) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
});

// Reporter：投递一条消息给Agent，等答案，把答案回流给主会话
export const ReporterTask = defineTask({
  name: "pibox.reporter",
  version: 1,
  initial: () => ({ phase: "deliver" }),
  phases: {
    deliver: async (reporter, runtime, ctx) => {
      const { name, conversationId, message, followUp } = reporter.input;
      const subagent = await runtime.conversation(conversationId, ctx);
      const request = { type: "input", content: message, whenBusy: followUp ? "followUp" : "steer" };
      const submission = await subagent.submit({ ...request, requestId: `pibox-reporter:${reporter.id}` }, ctx);
      const settled = await submission.wait(ctx);
      await runtime.commit(async (tx) => {
        const next = (report) => ({ status: "running", checkpoint: { phase: "report", report } });
        if (settled.status === "unanswered") {
          return next(settled.reason === "aborted" ? undefined : `[Agent ${name} 失败: ${settled.reason}]`);
        }
        if (settled.type !== "input") return next();
        const st = await tx.doc(Subagents, runtime.conversationId);
        const agent = st.agents[name];
        if (!agent || agent.reported.includes(settled.answer)) return next();
        agent.reported.push(settled.answer);
        const answer = (await tx.entry(AssistantEntry, settled.answer))?.model?.[0];
        return next(`[Agent ${name} 回复] ${answerText(answer)}`);
      }, ctx);
    },
    report: async (reporter, runtime, ctx) => {
      const report = reporter.state.checkpoint.report;
      if (report !== undefined) {
        const main = await runtime.conversation(runtime.conversationId, ctx);
        await main.submit({ type: "input", content: report, whenBusy: "followUp", requestId: `pibox-report:${reporter.id}` }, ctx);
      }
      await runtime.commit(async (tx) => {
        const state = await tx.doc(Subagents, runtime.conversationId);
        delete state.reporters?.[String(reporter.id)];
        return { status: "terminal", outcome: { status: "completed", result: null } };
      }, ctx);
    },
  },
  abort: (reporter, runtime, ctx) =>
    runtime.commit(async (tx) => {
      const state = await tx.doc(Subagents, runtime.conversationId);
      delete state.reporters?.[String(reporter.id)];
      return { status: "terminal", outcome: { status: "aborted" } };
    }, ctx),
});

/** 构造 subagent 工具。getPiBoxExtension 用于 spawn 时继续移除主扩展（隔离定时任务能力）。 */
export function makeSubagentTool(getPiBoxExtension = () => null) {
  return defineTool({
    name: "subagent",
    description:
      "管理持久后台直属 Agent。action：spawn（创建并派首条消息）/ send（发消息，followUp=true 排在当前回答后）/ stop（中止当前工作）/ status（查状态）。直属 Agent 干完的答案会自动回到你这里。",
    parameters: obj({
      action: union([lit("spawn"), lit("send"), lit("stop"), lit("status")]),
      name: opt(str({ description: "直属 Agent 名（对应 .pi/agents/ 下你这一层的直属定义）" })),
      message: opt(str({ description: "消息内容" })),
      followUp: opt(bool({ description: "true=排在当前回答后；false=插话" })),
    }),
    replay: "unsafe",
    execute: async (args, api, ctx) => {
      const { action, name, message, followUp } = args;
      const reply = (text, conversationId) => ({
        output: [{ type: "text", text }],
        ...(conversationId === undefined || name === undefined ? {} : { details: { name, conversationId } }),
      });
      const state = (await api.snapshot(Subagents, api.conversationId, ctx)) ?? { agents: {} };
      const cwd = api.env?.cwd;
      const projectName = projectFromCwd(cwd);
      // AC-8：派发不再命中已删除项目的会话。项目不存在或已记账待销毁（含删除后同名重建）时拒绝。
      if (projectName) {
        const destroyState = await pendingDestroyState();
        if (destroyState.projects.has(projectName) || !(await listProjects()).includes(projectName)) {
          return reply(`项目“${projectName}”已删除或不存在，派发不可用`);
        }
      }
      // 当前会话在 Agent 树里的身份：助理为 null；历史 Agent 会话退回到 actorName（根层）。
      const meta = await api.snapshot(ConversationMeta, api.conversationId, ctx);
      const ownPath = meta?.agentPath
        ?? (meta?.actorType === "agent" ? meta.actorName : null)
        ?? null;

      const liveStatus = async (conversationId) => {
        const live = await api.snapshot(LiveDoc, conversationId, ctx);
        return live?.run !== undefined ? "工作中" : "空闲";
      };

      if (action === "status") {
        // 递归展示目标及其所有后代的忙闲状态；标签用路径以区分不同层级的同名 Agent。
        const lines = [];
        const visit = async (key, record, depth) => {
          const prefix = "  ".repeat(depth);
          const label = record.path ?? key;
          lines.push(`${prefix}${label}: ${await liveStatus(record.conversationId)}（会话 #${record.conversationId}）`);
          const childState = await api.snapshot(Subagents, record.conversationId, ctx);
          const children = Object.entries(childState?.agents ?? {}).sort(([a], [b]) => a.localeCompare(b));
          for (const [childName, childRecord] of children) {
            await visit(childName, childRecord, depth + 1);
          }
        };
        const names = name === undefined ? Object.keys(state.agents).sort() : [name];
        for (const each of names) {
          const found = state.agents[each];
          if (!found) continue;
          await visit(each, found, 0);
        }
        return reply(lines.length === 0 ? "（没有直属 Agent）" : lines.join("\n"));
      }
      if (!name) return reply(`${action} 需要 name`);
      // 层级纪律：只能派给自己的直属 Agent。跨层路径在这里就被拒，
      // 不给模型"拼一个 a/b 试试"的机会。
      let directName;
      let childPath;
      try {
        // 模型传的是直属 Agent 名（单段）；按当前会话的层级拼出完整路径再校验。
        const candidate = ownPath ? `${ownPath}/${String(name).trim()}` : name;
        directName = assertDirectChild(ownPath, candidate);
        childPath = ownPath ? `${ownPath}/${directName}` : directName;
      } catch (error) {
        return reply(error instanceof AgentPathError ? error.message : `Agent 路径非法：${name}`);
      }
      const enabledDef = action === "spawn" || action === "send"
        ? await loadDirectChildDef(projectName, ownPath, directName)
        : null;
      if ((action === "spawn" || action === "send") && !enabledDef) {
        return reply(`Agent "${directName}" 未在当前项目启用`);
      }
      const agent = Object.hasOwn(state.agents, directName) ? state.agents[directName] : undefined;
      if (action !== "spawn" && agent === undefined) return reply(`没有名为 ${directName} 的直属 Agent`);

      if (action === "stop") {
        // 级联停止：目标自身 + 后代中正在运行的会话（已结束的后代不受影响）。
        const targetId = agent.conversationId;
        const abortTree = async (conversationId, isTarget) => {
          const running = (await api.snapshot(LiveDoc, conversationId, ctx))?.run !== undefined;
          if (isTarget || running) {
            const handle = await api.conversation(conversationId, ctx);
            if (handle) await handle.abort(ctx);
          }
          const childState = await api.snapshot(Subagents, conversationId, ctx);
          for (const childRecord of Object.values(childState?.agents ?? {})) {
            await abortTree(childRecord.conversationId, false);
          }
        };
        await abortTree(targetId, true);
        return reply(`已停止 ${directName}`, targetId);
      }
      if (!message) return reply(`${action} 需要 message`);

      const result = await api.commit(async (tx) => {
        const s = await tx.doc(Subagents, api.conversationId);
        const background = { ownership: { kind: "conversation" }, background: true };
        let reused = false;
        if (action === "spawn") {
          if (Object.hasOwn(s.agents, directName)) {
            // Agent 是持久会话；重复 spawn（包括改名后的第一次派发）应复用并排队，而不是静默丢弃任务。
            reused = true;
          } else {
            const def = enabledDef;
            const anchor = await tx.createTask(AnchorTask, null, background);
            const child = await tx.createConversation({ ownership: { kind: "task", taskId: anchor } });
            // Agent 从上级会话复制，再 configure 成该 agent 的角色。
            // 只移除 pi-box 主扩展（隔离定时任务等主会话能力）；派发扩展本身不是 pi-box，
            // 所以直属 Agent 自己的派发能力不会被摘掉。
            const piBoxExtension = getPiBoxExtension?.();
            const extensions = piBoxExtension ? { remove: [piBoxExtension] } : undefined;
            await configure(tx, child.id, {
              model: resolveAgentModel(def.model),
              instructions: def.instructions,
              tools: await resolveSessionToolsForAgent(projectName, childPath),
              ...(extensions ? { extensions } : {}),
              cwd,
            });
            const depth = ownPath ? ownPath.split("/").length + 1 : 1;
            await setConversationMeta(tx, child.id, {
              project: projectName,
              actorType: "agent",
              actorName: directName,
              agentPath: childPath,
              agentDepth: depth,
              source: "subagent",
              title: childPath,
              parentConversationId: String(api.conversationId),
              parentAgentPath: ownPath,
              createdAt: new Date().toISOString(),
            });
            s.agents[directName] = { conversationId: child.id, reported: [], path: childPath };
          }
        }
        const conversationId = s.agents[directName].conversationId;
        const input = { name: directName, conversationId, message, followUp: reused || (action === "send" && followUp === true) };
        s.reporters = s.reporters ?? {};
        const reporterId = await tx.createTask(ReporterTask, input, background);
        s.reporters[String(reporterId)] = reporterId;
        return action === "send" ? `已发送给 ${name}` : reused ? `已复用 ${name} 的会话并发送任务` : `已启动 ${name}`;
      }, ctx);
      const current = (await api.snapshot(Subagents, api.conversationId, ctx))?.agents[name];
      return reply(result, current?.conversationId);
    },
  });
}

/** 直属 Agent 名单（名字 + 一句话说明），与服务端授权同一事实来源。 */
function describeChildren(children) {
  if (children.length === 0) return "（当前没有直属 Agent）";
  const lines = children.map((child) => {
    const desc = (child.instructions || "（无描述）").replace(/\n/g, " ").slice(0, 80);
    return `- ${child.name}：${desc}`;
  });
  return lines.join("\n");
}

/** 层级提示词：只给「自己 + 直接上级一层 + 直属 Agent 名单」。
 *  兄弟、祖先链、整棵树都不进模型视野（票 #7）。 */
export function renderAgentHierarchyPrompt({ ownPath, parentName, children }) {
  const lines = [`你的身份：${ownPath}`];
  // 无上级（项目助理）不出现上级字段。
  if (parentName) lines.push(`直接上级：${parentName}`);
  lines.push(`你的直属 Agent：\n${describeChildren(children)}`);
  return `<agent_hierarchy>\n${lines.join("\n")}\n</agent_hierarchy>`;
}
/** 创建派发扩展（工具 + 派发相关任务 + 层级提示词），供 harness 安装。 */
export function createSubagentExtension(getPiBoxExtension = () => null) {
  const tool = makeSubagentTool(getPiBoxExtension);
  const extension = defineExtension({
    name: "pi-box-subagent",
    tools: [tool],
    tasks: [AnchorTask, ReporterTask],
    sections: [section("agent-hierarchy", async (input, context) => {
      const meta = await input.read.snapshot(ConversationMeta, input.conversationId, context);
      // 助理的提示词已由 assistantInstructions 注入直属 Agent 名单；
      // 这里只负责 Agent 会话自己的层级视野。
      if (meta?.actorType !== "agent") return undefined;
      const project = meta.project ?? projectFromCwd(input.agent?.cwd);
      if (!project) return undefined;
      const ownPath = meta.agentPath ?? meta.actorName;
      if (!ownPath) return undefined;
      const tree = await listAgentTree(project);
      const selfNode = tree.find((node) => node.path === ownPath);
      const parentPath = selfNode?.parentPath
        ?? (ownPath.includes("/") ? ownPath.split("/").slice(0, -1).join("/") : null);
      const children = tree
        .filter((node) => node.parentPath === ownPath)
        .sort((a, b) => a.name.localeCompare(b.name));
      // 根层 Agent 的直接上级就是项目助理；更上层祖先不注入。
      const parentName = parentPath ?? "项目助理";
      return renderAgentHierarchyPrompt({ ownPath, parentName, children });
    }, { tag: false })],
  });
  return { tool, extension };
}
