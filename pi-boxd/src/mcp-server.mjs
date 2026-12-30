// /mcp Streamable HTTP MCP server 端点（票 #504）。
//
// 服务端 JSON-RPC 2.0 分发：initialize / tools/list / tools/call（+ ping 与通知）。
// @earendil-works/pi-mcp 只有客户端没有 server 端实现，这里自建（issue #504 备注）。
//
// Streamable HTTP 语义取舍：
// - 不提供 SSE 流（GET /mcp → 405，规范允许 server 不支持流时这样回）；
//   响应一律 application/json；
// - session：initialize 响应下发 Mcp-Session-Id，后续请求必须携带且有效，
//   DELETE 清理 session（AC-8 的「至少 DELETE 能正确清理」口径）。
//
// 认证：独立 MCP token（Authorization: Bearer），与 cookie 会话无关（AC-4）。
// 路由经 routes.mjs 装配后位于 installSessionAuth 内侧，但 /mcp 路径被
// isMcpEndpointRequest 豁免（AC-2），由本模块自己校验 token。
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { authenticateMcpToken } from "./mcp-tokens.mjs";
import { logMcpCall } from "./mcp-audit.mjs";
import { listProjects } from "./project-list.mjs";
import { queryConversationSummaries } from "./box-snapshot.mjs";
import { loadConversationDetail } from "./conversation-detail-read.mjs";
import { setConversationMeta } from "./conversation-meta.mjs";
import { trackIfQueued } from "./steering-queue.mjs";
import { listSchedules, setScheduleEnabled, upsertSchedule } from "./schedules.mjs";
import { listGroups, listReports, readReport } from "./reports.mjs";
import { invalidateStaticCache } from "./snapshot-cache.mjs";
import { buildConversationSubtree, buildConversationTrees } from "./conversation-tree.mjs";
import { createProjectDir, listDirectory, readFilePreview, renameProjectPath } from "./files.mjs";
import {
  DEFAULT_COMPACTION,
  ensureSkillReadTool,
  listAgentTree,
  loadAgentDef,
  loadAssistant,
  normalizeCompactionInput,
  normalizeHeredity,
  normalizeIcon,
  normalizeThinkingLevel,
  resolveAssistantTools,
  saveAgentWithRollback,
  saveAssistantFile,
  validateAgentCandidate,
  validateAgentConfig,
  validateModelRef,
} from "./agents.mjs";
import { AGENT_SEGMENT_RE, canonicalAgentPath } from "./agent-paths.mjs";
import { buildHeredityChain, loadSystemHeredity, saveSystemHeredity } from "./heredity.mjs";
import { renameAgentReferences, syncAfterConfigChange } from "./harness.mjs";
import { META_PROJECT } from "./paths.mjs";
import { getSettingsSummary, getSystemInfo, saveSettingsSource } from "./settings-system-tools.mjs";
import { resolveSkills } from "./skills.mjs";
import { createProject, renameConversationTitle, renameProject } from "./project-mutations.mjs";

// 协议版本协商：客户端版本在支持列表内就原样回显，否则回最新支持版本。
const SUPPORTED_PROTOCOL_VERSIONS = ["2024-11-05", "2025-03-26", "2025-06-18"];
const LATEST_PROTOCOL_VERSION = "2025-06-18";

const SESSION_HEADER = "mcp-session-id";
// session 闲置过期：MCP 客户端断线后未必发 DELETE，没有过期就会一直泄漏 Map 条目。
const SESSION_IDLE_TTL_MS = 24 * 60 * 60 * 1000;
// 请求体上限：send_message 的正文允许较大，4MB 足够；超过直接 413，不浪费内存。
const MAX_BODY_BYTES = 4 * 1024 * 1024;

const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));

// ---------- 工具定义（单一事实来源；各批次的权限面见下方票注） ----------
//
// 票 #557：新增 3 个会话树工具（spec #555）。权限面：它们只挂在本 /mcp 服务端，
// 不额外接入模型可见工具列表（不改 tool-catalog / subagent）。
//
// 票 #589：新增 4 个文件领域工具（list_files / read_file / mkdir / rename_file）。
// 全部复用 files.mjs 的既有校验（路径越界 / 受保护目录 / 项目存在性），不自造路径规则；
// 仍不含写文件内容（write_file 未做）、删除、上传、下载。
//
// 票 #590：新增 7 个 Agent / 助理 / heredity 领域工具（list_agents / get_agent /
// save_agent / rename_agent / get_heredity / save_heredity / save_assistant）。
// 写路径全部复用界面保存链的同一套校验与回滚（validateAgentCandidate +
// saveAgentWithRollback；助理保存链 validateModelRef / resolveAssistantTools /
// ensureSkillReadTool / 报告组绑定），不自造校验；不含 Agent 删除（out of scope）。
//
// 票 #591：新增 3 个系统配置/信息工具（get_settings / save_settings / get_system）。
// 与 /api/settings、/api/system 同一条校验链（settings-system-tools.mjs 复用底层模块）；
// get_settings 脱敏（只回 hasKey/keyFromEnv），任何工具不输出 MCP token。
// 不做 MCP token 管理、/api/settings/test|default|delete（票 #591 范围外）。
//
// 票 #593：新增 create_project / rename_project / rename_conversation 三个写操作工具
// （链路上提到 project-mutations.mjs，与 /api/projects*、/api/conversation/rename 同一条实现）；
// list_conversations 增加 actorType / agentPath 过滤参数（直通 queryConversationSummaries）。
// 仍不含任何删除 / 物理销毁入口（AC-6）。
//
// 票 #592：新增 2 个定时任务写工具（save_schedule / set_schedule_enabled）。
// 全部复用 schedules.mjs 的既有校验与落盘（upsertSchedule / setScheduleEnabled），
// 副作用（invalidateStaticCache）与 POST /api/schedules / /api/schedules/enabled 同口径；
// 仍不含删除（delete_schedule）与手动触发（run_schedule）。
//
// 单一事实来源：外部 /mcp 端点与内部进程内直连（票 #506）共用这份定义，
// 内外不会出现「两套工具」的漂移（#506 AC-6）。

export const PI_BOX_MCP_TOOL_DEFINITIONS = [
  {
    name: "list_projects",
    description: "列出 pi-box 中的全部项目（业务项目 + 元项目 meta）。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "list_conversations",
    description: "列出会话摘要（可按项目 / 角色过滤，游标分页）。返回 { conversations, nextCursor, total }。",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", description: "项目名；缺省列出全部项目的会话" },
        actorType: { type: "string", enum: ["assistant", "agent"], description: "会话角色类型过滤；缺省不过滤" },
        agentPath: { type: "string", description: "只返回该 Agent 的会话（Agent 路径）；缺省不过滤" },
        cursor: { type: "string", description: "上一页返回的 nextCursor" },
        limit: { type: "integer", minimum: 1, maximum: 500 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "get_conversation",
    description: "读取一个会话的详情（尾部窗口 / before 向更早翻页 / after 向更新增量）。",
    inputSchema: {
      type: "object",
      properties: {
        conversationId: { type: ["integer", "string"], description: "会话 id" },
        before: { type: "integer", minimum: 0, description: "读取该条目 id 之前的一批" },
        after: { type: "integer", minimum: 0, description: "读取该条目 id 之后的新增" },
      },
      required: ["conversationId"],
      additionalProperties: false,
    },
  },
  {
    name: "send_message",
    description: "向会话提交一条消息（异步：返回 submissionId，不等待生成完成）。whenBusy=steer 为插话引导。",
    inputSchema: {
      type: "object",
      properties: {
        conversationId: { type: ["integer", "string"] },
        content: { type: "string", description: "消息正文（不能为空）" },
        whenBusy: { type: "string", enum: ["followUp", "steer"], description: "会话忙碌时的处理方式，缺省 followUp" },
      },
      required: ["conversationId", "content"],
      additionalProperties: false,
    },
  },
  {
    name: "list_schedules",
    description: "列出某项目的定时任务与运行记录。返回 { schedules, runs }。",
    inputSchema: {
      type: "object",
      properties: { project: { type: "string" } },
      required: ["project"],
      additionalProperties: false,
    },
  },
  {
    name: "list_reports",
    description: "列出报告：带 slug 返回该组内报告（{ group, reports }），不带返回全部报告组（{ groups }）。",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string" },
        slug: { type: "string", description: "报告组 slug；缺省列出全部组" },
      },
      required: ["project"],
      additionalProperties: false,
    },
  },
  {
    name: "read_report",
    description: "读取一份报告（含正文与前后导航）。",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string" },
        slug: { type: "string", description: "报告组 slug" },
        stamp: { type: "string", description: "报告时间戳（列表条目里的 stamp）" },
      },
      required: ["project", "slug", "stamp"],
      additionalProperties: false,
    },
  },
  {
    name: "list_alive_conversation_trees",
    description: "列出全局活跃会话树森林（种子驱动：非 idle ∪ 最近窗口内有更新；含父链与子孙补全）。查询类结果可能滞后至多 10 秒（缓存）；abort_conversation 为实时计算。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "show_conversation_tree",
    description: "以一个会话为根返回其下完整子树（所有会话，含 idle/已结束的）。查询类结果可能滞后至多 10 秒（缓存）；abort_conversation 为实时计算。",
    inputSchema: {
      type: "object",
      properties: {
        conversationId: { type: ["integer", "string"], description: "根会话 id" },
      },
      required: ["conversationId"],
      additionalProperties: false,
    },
  },
  {
    name: "abort_conversation",
    description: "递归终止一个会话的整棵子树：实时构建子树（不吃 10 秒缓存），后序（叶→根）逐个中止，已 idle 会话幂等 no-op。返回 { aborted, failed }。查询类结果可能滞后至多 10 秒（缓存）；abort_conversation 为实时计算。",
    inputSchema: {
      type: "object",
      properties: {
        conversationId: { type: ["integer", "string"], description: "根会话 id" },
      },
      required: ["conversationId"],
      additionalProperties: false,
    },
  },
  {
    name: "list_files",
    description: "列出项目内某目录下的条目（name/path/type/link/size/mtime/birthtime），条目超过 LIST_MAX_ENTRIES 时带 truncated 标记。路径为项目内相对路径，缺省列项目根目录。",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", description: "项目名" },
        path: { type: "string", description: "项目内相对路径；缺省为项目根目录" },
      },
      required: ["project"],
      additionalProperties: false,
    },
  },
  {
    name: "read_file",
    description: "读取项目内文件的文本预览（前 1MB，kind=text 时含 content/previewBytes/truncated/language）。二进制/媒体文件返回对应 kind 与 mime，不返回文本内容。",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", description: "项目名" },
        path: { type: "string", description: "项目内相对文件路径" },
      },
      required: ["project", "path"],
      additionalProperties: false,
    },
  },
  {
    name: "mkdir",
    description: "在项目内新建目录（不支持递归创建，上级目录必须已存在）。受保护目录（.git/.pi/.pi-box 开头）不允许创建。",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", description: "项目名" },
        path: { type: "string", description: "要创建的目录的项目内相对路径" },
      },
      required: ["project", "path"],
      additionalProperties: false,
    },
  },
  {
    name: "rename_file",
    description: "同目录内重命名项目内的文件/目录（不跨目录移动）。受保护目录（.git/.pi/.pi-box 开头）不允许改名；同名已存在时报错。",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", description: "项目名" },
        path: { type: "string", description: "现有文件/目录的项目内相对路径" },
        name: { type: "string", description: "新文件名（仅 basename，不含路径）" },
      },
      required: ["project", "path", "name"],
      additionalProperties: false,
    },
  },
  {
    name: "list_agents",
    description: "列出项目的 Agent 层级树，含项目助理节点（path=null、depth=0、children=直属 Agent 路径）；其余节点与 GET /api/agents 同口径（path/parentPath/depth/children）。返回 { project, agents, compactionDefaults }。",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", description: "项目名" },
      },
      required: ["project"],
      additionalProperties: false,
    },
  },
  {
    name: "get_agent",
    description: "读取一个 Agent 的完整定义（tools/mcps/mcpTools/skills/reports/instructions/heredity/compaction/thinkingLevel/sessionMode/icon）。path 缺省时返回项目助理（助理即项目根 Agent，定义 key 为 null，path 也为 null）。",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", description: "项目名" },
        path: { type: "string", description: "Agent 路径（相对路径）；缺省返回项目助理" },
      },
      required: ["project"],
      additionalProperties: false,
    },
  },
  {
    name: "save_agent",
    description: "保存 Agent 定义：复用 POST /api/agents 的校验与回滚链（validateAgentCandidate + saveAgentWithRollback），非法输入被拒且不留半提交。fields 内必填 name 与 instructions，另可带 model/tools/mcps/mcpTools/skills/reports/icon/sessionMode/heredity/thinkingLevel/compaction；改名迁移用 fields.oldName/oldPath。",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", description: "项目名" },
        path: { type: "string", description: "目标 Agent 路径（相对路径，如 research/web）；新建嵌套 Agent 时上级必须已存在" },
        fields: { type: "object", description: "Agent 定义字段（name 与 instructions 必填）" },
      },
      required: ["project", "fields"],
      additionalProperties: false,
    },
  },
  {
    name: "rename_agent",
    description: "重命名 Agent：path 为现有 Agent 路径，name 为新名（仅最后一段）。子树定义与会话引用随路径一起迁移；改名后层级树可见新路径。",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", description: "项目名" },
        path: { type: "string", description: "现有 Agent 路径" },
        name: { type: "string", description: "新名字（单段）" },
      },
      required: ["project", "path", "name"],
      additionalProperties: false,
    },
  },
  {
    name: "get_heredity",
    description: "读取遗传提示词。不带 project：返回系统级 { level:\"system\", entries }；带 project：返回生效链 { project, path, chain }（外→内有序，每层含 source/entries/self）。",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", description: "项目名；缺省读系统级 heredity" },
        path: { type: "string", description: "Agent 路径；缺省读项目助理层（外→内链）" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "save_heredity",
    description: "写入遗传提示词：不带 project 写系统级；带 project 写该项目助理（项目根）层。null / 空数组 = 清空；写入后可用 get_heredity 读回一致。",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", description: "项目名；缺省写系统级 heredity" },
        entries: { type: ["array", "null"], items: { type: "string" }, description: "遗传提示词条目；null / 空数组清空" },
      },
      required: ["entries"],
      additionalProperties: false,
    },
  },
  {
    name: "save_assistant",
    description: "保存项目助理定义与提示词：复用 POST /api/assistant 的校验链（validateModelRef / resolveAssistantTools / ensureSkillReadTool / 报告组绑定校验等）。fields 内可带 model/tools/mcps/mcpTools/skills/agents/reports/instructions/icon/heredity/thinkingLevel/compaction。",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", description: "项目名" },
        fields: { type: "object", description: "助理定义字段" },
      },
      required: ["project", "fields"],
      additionalProperties: false,
    },
  },
  {
    name: "get_settings",
    description: "读取系统设置（模型来源 / 模型 / 并发上限 / 思考等级 / 默认模型等，与 GET /api/settings 同口径）。脱敏：来源只回 hasKey/keyFromEnv，不含 apiKey。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "save_settings",
    description: "保存一个模型来源（id + fields，与 POST /api/settings 同一条校验链：validateSourceEntry / 思考等级校验 / retry 校验）。apiKey 传 *** 或空 = 保留原值。",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "来源 id（内置来源 id 或自建来源 id）" },
        fields: {
          type: "object",
          description: "保存字段：name/baseUrl/api/apiKey/models/enabledModels/modelLimits/modelThinkingLevels/retry/setDefault/defaultModelId",
        },
      },
      required: ["id", "fields"],
      additionalProperties: false,
    },
  },
  {
    name: "get_system",
    description: "读取系统运行时信息（container/paths/providers 的 configured 布尔，与 GET /api/system 同口径），不含任何凭据。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "create_project",
    description: "新建项目：建目录 + 主会话 + 元数据（与页面 POST /api/projects 同一条链路）。非法名 / 保留字 meta / 已存在 → 报错。",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "项目名（只能含字母、数字、-、_）" },
      },
      required: ["name"],
      additionalProperties: false,
    },
  },
  {
    name: "rename_project",
    description: "项目改名：目录与相关会话的 cwd / project 归属跟随更新（与页面 POST /api/projects/rename 同口径）。非法名 / 已存在 / 不存在 → 报错。",
    inputSchema: {
      type: "object",
      properties: {
        oldName: { type: "string", description: "现有项目名" },
        newName: { type: "string", description: "新项目名（只能含字母、数字、-、_）" },
      },
      required: ["oldName", "newName"],
      additionalProperties: false,
    },
  },
  {
    name: "rename_conversation",
    description: "给会话改标题（最多 120 字符，与页面同口径）。非法 id / 空标题 / Conversation not found → 报错。",
    inputSchema: {
      type: "object",
      properties: {
        conversationId: { type: ["integer", "string"], description: "会话 id" },
        title: { type: "string", description: "新标题（非空，≤120 字符）" },
      },
      required: ["conversationId", "title"],
      additionalProperties: false,
    },
  },
  {
    name: "save_schedule",
    description: "新建或更新定时任务：id 缺省为新建，id 存在为更新该任务。fields 为任务字段（name、rule 或 cron、timezone、command / llm 等，与 POST /api/schedules 请求体同口径）；非法输入（执行规则、时区、llm.agent 不存在等）被拒。",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", description: "项目名" },
        id: { type: "string", description: "要更新的定时任务 id；缺省为新建" },
        fields: { type: "object", description: "任务字段对象（与 POST /api/schedules 请求体同口径）" },
      },
      required: ["project", "fields"],
      additionalProperties: false,
    },
  },
  {
    name: "set_schedule_enabled",
    description: "启用/停用定时任务（与 POST /api/schedules/enabled 同口径）。任务不存在或 enabled 非布尔 → isError。",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", description: "项目名" },
        id: { type: "string", description: "定时任务 id" },
        enabled: { type: "boolean", description: "true 启用 / false 停用" },
      },
      required: ["project", "id", "enabled"],
      additionalProperties: false,
    },
  },
];

const TOOL_BY_NAME = new Map(PI_BOX_MCP_TOOL_DEFINITIONS.map((tool) => [tool.name, tool]));

function requireString(args, key) {
  const value = args?.[key];
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`Missing required parameter ${key} (string)`);
  }
  return value.trim();
}

function requireId(args) {
  const id = Number(args?.conversationId);
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error("Invalid conversationId");
  return id;
}

/** 可选 Agent 路径参数：缺省 / null / 空串 → null；否则走 canonicalAgentPath
 *  （与读 / 写 / 派发同一处路径规则，非法路径抛可读的 AgentPathError）。 */
function optionalAgentPath(args) {
  const value = args?.path;
  if (value === undefined || value === null || value === "") return null;
  return canonicalAgentPath(String(value));
}

/** fields 入参形状校验：必须是普通对象（save_agent / save_assistant 共用）。 */
function requireFieldsObject(args) {
  const fields = args?.fields;
  if (fields === null || typeof fields !== "object" || Array.isArray(fields)) {
    throw new Error("fields must be an object (definition fields)");
  }
  return fields;
}

function optionalCursor(value) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

/** tools/call 分发：每个工具都复用既有实现模块，不重复造轮子（AC-7）。
 *  导出给内部进程内直连（票 #506）：直连与 HTTP 端点走同一份实现。 */
export function createPiBoxToolCallers({ harness, context }) {
  return {
    async list_projects() {
      return { projects: await listProjects() };
    },
    async list_conversations(args) {
      const project = typeof args.project === "string" && args.project !== "" ? args.project : null;
      // 票 #593：actorType / agentPath 直通领域层既有过滤（queryConversationSummaries）；
      // actorType 只认既定枚举，其它值入口拒绝（不隐式当「不过滤」）。
      const actorType = typeof args.actorType === "string" && args.actorType !== "" ? args.actorType : null;
      if (actorType !== null && actorType !== "assistant" && actorType !== "agent") {
        throw new Error(`actorType only supports assistant / agent: ${actorType}`);
      }
      const agentPath = typeof args.agentPath === "string" && args.agentPath !== "" ? args.agentPath : null;
      const limit = args.limit !== undefined ? Number(args.limit) : undefined;
      const cursor = typeof args.cursor === "string" && args.cursor !== "" ? args.cursor : null;
      return queryConversationSummaries(harness, {
        project, actorType, agentPath, cursor,
        ...(limit === undefined ? {} : { limit }),
      });
    },
    async get_conversation(args) {
      const id = requireId(args);
      const detail = await loadConversationDetail(harness, id, context, {
        before: optionalCursor(args.before),
        after: optionalCursor(args.after),
      });
      if (detail === undefined) throw new Error("Conversation not found");
      return detail;
    },
    async send_message(args) {
      const id = requireId(args);
      const text = String(args.content ?? "");
      if (!text.trim()) throw new Error("Content is empty");
      const conversation = await harness.conversation(String(id), context);
      if (!conversation) throw new Error("Conversation not found");
      // 与 /api/send 同口径：提交 + 引导队列等待失败不改变提交结果。
      const kind = args.whenBusy === "steer" ? "steer" : "followUp";
      const submission = await conversation.submit(
        {
          type: "input",
          content: text,
          whenBusy: kind,
        },
        context,
      );
      submission.wait(context).catch(() => {});
      // 票 #774 AC-1/AC-2：与 /api/send 同口径登记来源（经 token 提交视同人类）。
      await trackIfQueued(harness, context, id, submission.id, {
        kind,
        source: "human",
        text,
      });
      // 与 /api/send 同口径：外部经 token 提交视同人类介入；写元数据失败只记日志。
      await harness
        .commit((tx) => setConversationMeta(tx, id, {
          lastActivityAt: new Date().toISOString(),
          humanIntervened: true,
        }), context)
        .catch((error) => console.error(`[mcp] 写会话元数据失败：${error?.message ?? error}`));
      return { ok: true, submissionId: String(submission.id) };
    },
    async list_schedules(args) {
      return listSchedules(requireString(args, "project"));
    },
    // ── 定时任务写工具（票 #592）：校验与落盘全走 schedules.mjs 既有实现；
    // 项目存在性与 invalidateStaticCache 与 routes-schedules.mjs 的两个端点同口径。
    async save_schedule(args) {
      const project = requireString(args, "project");
      const fields = args.fields;
      if (fields === null || typeof fields !== "object" || Array.isArray(fields)) {
        throw new Error("fields must be an object (task fields)");
      }
      if (!(await listProjects()).includes(project)) throw new Error(`Project not found: ${project}`);
      const input = { ...fields };
      if (typeof args.id === "string" && args.id !== "") input.id = args.id;
      const schedule = await upsertSchedule(project, input);
      invalidateStaticCache();
      return { ok: true, schedule };
    },
    async set_schedule_enabled(args) {
      const project = requireString(args, "project");
      const id = requireString(args, "id");
      // enabled 非布尔由 setScheduleEnabled 既有校验拒绝（「enabled 必须是布尔值」）；
      // 任务不存在同样由其抛出可读消息，不假装成功。
      if (!(await listProjects()).includes(project)) throw new Error(`Project not found: ${project}`);
      const schedule = await setScheduleEnabled(project, id, args.enabled);
      invalidateStaticCache();
      return { ok: true, schedule };
    },
    async list_reports(args) {
      const project = requireString(args, "project");
      if (typeof args.slug === "string" && args.slug !== "") {
        return listReports(project, args.slug.trim());
      }
      return { groups: await listGroups(project) };
    },
    async read_report(args) {
      return readReport(
        requireString(args, "project"),
        requireString(args, "slug"),
        requireString(args, "stamp"),
      );
    },
    async list_alive_conversation_trees() {
      return { trees: await buildConversationTrees(harness) };
    },
    async show_conversation_tree(args) {
      const id = requireId(args);
      const tree = await buildConversationSubtree(harness, id);
      if (tree === null) throw new Error(`Conversation not found: ${id}`);
      return { tree };
    },
    // ── 文件领域（票 #589）：全部走 files.mjs 既有实现，越界 / 受保护目录 /
    // 项目存在性校验由其内部完成；fileError 的可读文案经 executePiBoxTool 变 isError。
    async list_files(args) {
      const path = typeof args.path === "string" ? args.path : "";
      return listDirectory(requireString(args, "project"), path);
    },
    async read_file(args) {
      return readFilePreview(requireString(args, "project"), requireString(args, "path"));
    },
    async mkdir(args) {
      return createProjectDir(requireString(args, "project"), requireString(args, "path"));
    },
    async rename_file(args) {
      return renameProjectPath(
        requireString(args, "project"),
        requireString(args, "path"),
        requireString(args, "name"),
      );
    },
    // ── Agent / 助理 / heredity 领域（票 #590）：全部复用 agents.mjs /
    // heredity.mjs 的既有实现与校验链；失败经 executePiBoxTool 变 isError。
    async list_agents(args) {
      const project = requireString(args, "project");
      const [tree, assistant] = [await listAgentTree(project), await loadAssistant(project)];
      // 助理节点排在最前：助理是项目根（path=null），children = 直属 Agent 路径；
      // Agent 节点保持与 GET /api/agents 完全同构（根层 parentPath 仍为 null）。
      const assistantNode = {
        name: assistant.name ?? null,
        path: null,
        parentPath: null,
        depth: 0,
        parentMissing: false,
        children: tree.filter((node) => node.parentPath === null).map((node) => node.path),
        isAssistant: true,
        scope: project === META_PROJECT ? "meta" : "project",
        model: assistant.model ?? null,
        tools: assistant.tools ?? null,
        mcps: assistant.mcps ?? null,
        mcpTools: assistant.mcpTools ?? null,
        skills: assistant.skills ?? null,
        reports: assistant.reports ?? null,
        thinkingLevel: assistant.thinkingLevel ?? null,
        heredity: assistant.heredity ?? null,
        compaction: assistant.compaction ?? {},
        icon: assistant.icon ?? null,
        instructions: assistant.instructions ?? "",
      };
      return { project, agents: [assistantNode, ...tree], compactionDefaults: DEFAULT_COMPACTION };
    },
    async get_agent(args) {
      const project = requireString(args, "project");
      const path = optionalAgentPath(args);
      if (path === null) {
        // 助理就是项目根 Agent（定义 key 为 null），与 Agent 同一种 AgentDef。
        const assistant = await loadAssistant(project);
        return { project, path: null, agent: { ...assistant, path: null, scope: project === META_PROJECT ? "meta" : "project" } };
      }
      const def = await loadAgentDef(project, path);
      if (def === null) throw new Error(`Agent not found: ${path}`);
      return { project, path: def.path, agent: def };
    },
    async save_agent(args) {
      const project = requireString(args, "project");
      const fields = requireFieldsObject(args);
      const path = optionalAgentPath(args);
      // 与 POST /api/agents 同一条校验 + 回滚链：候选校验只读不落盘，
      // 保存/子树迁移/引用迁移失败时整体回滚，不留半提交。
      const candidate = await validateAgentCandidate({
        ...fields,
        project,
        path: path ?? fields.path ?? null,
      });
      const saved = await saveAgentWithRollback(candidate.project, {
        name: candidate.name,
        scope: candidate.scope,
        agentPath: candidate.agentPath,
        oldName: candidate.oldName,
        oldPath: candidate.oldPath,
        fields: candidate.fields,
        migrateReferences: (from, to) => renameAgentReferences(harness, { scope: candidate.scope, projectName: candidate.project, oldPath: from, newPath: to }),
        sync: ({ agentName }) => syncAfterConfigChange(harness, { scope: candidate.scope, projectName: candidate.project, agentName }),
      });
      return { ok: true, project: candidate.project, name: candidate.name, scope: candidate.scope, path: saved };
    },
    async rename_agent(args) {
      const project = requireString(args, "project");
      const oldPath = canonicalAgentPath(requireString(args, "path"));
      const name = requireString(args, "name");
      if (!AGENT_SEGMENT_RE.test(name)) {
        throw new Error("Agent name may only contain letters (any language), digits, '-', '_'");
      }
      // 新路径 = 原上级 + 新名；迁移与引用同步复用 saveAgentWithRollback。
      const parent = oldPath.includes("/") ? oldPath.slice(0, oldPath.lastIndexOf("/")) : null;
      const newPath = parent !== null ? `${parent}/${name}` : name;
      const saved = await saveAgentWithRollback(project, {
        name,
        scope: "project",
        agentPath: newPath,
        oldName: oldPath.split("/").pop(),
        oldPath,
        // 改名不动配置：空 patch 经存储层合并语义保留全部现有字段。
        fields: {},
        migrateReferences: (from, to) => renameAgentReferences(harness, { scope: "project", projectName: project, oldPath: from, newPath: to }),
        sync: ({ agentName }) => syncAfterConfigChange(harness, { scope: "project", projectName: project, agentName }),
      });
      return { ok: true, project, oldPath, path: saved, name };
    },
    async get_heredity(args) {
      const project = typeof args.project === "string" && args.project !== "" ? args.project : null;
      if (project === null) {
        // 不带 project：系统级 heredity（未设置 = 空数组）。
        return { level: "system", entries: (await loadSystemHeredity()) ?? [] };
      }
      const path = optionalAgentPath(args);
      // 与 /api/agents/heredity-preview 同源：外→内生效链（只含有条目的层）。
      const chain = await buildHeredityChain({ projectName: project, agentPath: path });
      return { project, path, chain };
    },
    async save_heredity(args) {
      const entries = args.entries;
      if (entries !== null && !Array.isArray(entries)) {
        throw new Error("entries must be an array of strings, or null to clear");
      }
      const project = typeof args.project === "string" && args.project !== "" ? args.project : null;
      if (project === null) {
        // 系统级：saveSystemHeredity 内部同规则校验（null/空数组 = 清空）。
        const saved = await saveSystemHeredity(entries);
        return { level: "system", entries: saved ?? [] };
      }
      // 项目级：heredity 的项目根层就是项目助理定义（key null）。
      const heredity = normalizeHeredity(entries);
      await saveAssistantFile(project, { heredity });
      await syncAfterConfigChange(harness, { scope: "project", projectName: project, agentName: null });
      const back = await loadAssistant(project);
      return { project, path: null, entries: back.heredity ?? [] };
    },
    async save_assistant(args) {
      const project = requireString(args, "project");
      const fields = requireFieldsObject(args);
      // 与 POST /api/assistant 同一条校验链，顺序一致：
      // 模型引用 → 工具/MCP 可用性 → 配置一致性 → 压缩 → heredity → 思考等级
      // → Skill 解析 → skill read 工具 → 报告组绑定 → 落盘 + 配置同步。
      validateModelRef(fields.model);
      resolveAssistantTools(fields.tools, fields.mcps, fields.mcpTools);
      validateAgentConfig({ tools: fields.tools, mcps: fields.mcps, mcpTools: fields.mcpTools, reports: fields.reports, skills: fields.skills, role: "assistant" });
      const compaction = normalizeCompactionInput(fields.compaction);
      const heredity = normalizeHeredity(fields.heredity);
      const thinkingLevel = normalizeThinkingLevel(fields.thinkingLevel);
      const { skills: resolvedSkills, missing, invalid } = await resolveSkills(fields.skills, project);
      if (missing.length > 0) {
        throw new Error(`Unknown skill: ${missing.join(", ")} (upload it in Settings → Skills first)`);
      }
      if (invalid.length > 0) {
        throw new Error(`Invalid skill definition: ${invalid.map((item) => `${item.name} (${item.error})`).join("; ")}`);
      }
      ensureSkillReadTool(resolveAssistantTools(fields.tools, fields.mcps, fields.mcpTools), resolvedSkills.length);
      let resolvedReports = null;
      if (Array.isArray(fields.reports)) {
        const known = new Set((await listGroups(project)).map((group) => group.slug));
        const unknown = fields.reports.filter((slug) => !known.has(slug));
        if (unknown.length > 0) {
          throw new Error(`Report group not found: ${unknown.join(", ")} (create it under "Reports" in the sidebar first)`);
        }
        resolvedReports = fields.reports;
      }
      const file = await saveAssistantFile(project, {
        model: fields.model,
        tools: Array.isArray(fields.tools) ? fields.tools : [],
        mcps: Array.isArray(fields.mcps) ? fields.mcps : [],
        mcpTools: Array.isArray(fields.mcpTools) && fields.mcpTools.length > 0 ? fields.mcpTools : null,
        skills: Array.isArray(fields.skills) ? fields.skills : null,
        agents: Array.isArray(fields.agents) ? fields.agents : [],
        reports: resolvedReports,
        icon: fields.icon === undefined ? undefined : normalizeIcon(fields.icon),
        heredity,
        compaction,
        thinkingLevel,
        instructions: fields.instructions,
      });
      await syncAfterConfigChange(harness, { scope: "project", projectName: project, agentName: null });
      return { ok: true, project, file };
    },
    // ── 系统配置/信息（票 #591）：settings-system-tools.mjs 复用端点同款
    // 底层模块与校验链；get_settings 脱敏，校验失败经 executePiBoxTool 变 isError。
    async get_settings() {
      return getSettingsSummary({ harness });
    },
    async save_settings(args) {
      const id = requireString(args, "id");
      return saveSettingsSource(harness, context, { id, fields: args?.fields });
    },
    async get_system() {
      return getSystemInfo();
    },
    // ── 项目 / 会话领域（票 #593）：全部走 project-mutations.mjs 既有链路，
    // 校验失败抛 ProjectMutationError，经 executePiBoxTool 统一变 isError。
    async create_project(args) {
      return createProject(harness, context, requireString(args, "name"));
    },
    async rename_project(args) {
      return renameProject(harness, context, requireString(args, "oldName"), requireString(args, "newName"));
    },
    async rename_conversation(args) {
      return renameConversationTitle(harness, context, requireId(args), requireString(args, "title"));
    },
    async abort_conversation(args) {
      const id = requireId(args);
      // 实时语义（spec #555）：fresh 强制重建子树、不读不写缓存，
      // 免得漏掉刚 spawn、还没进缓存的子会话。
      const tree = await buildConversationSubtree(harness, id, { fresh: true });
      if (tree === null) throw new Error(`Conversation not found: ${id}`);
      const aborted = [];
      const failed = [];
      /** 后序递归（叶→根）：先终止全部子孙，再终止自己；无子节点时即中止自己。 */
      async function abortSubtree(node) {
        for (const child of node.children) await abortSubtree(child);
        // 已 idle：幂等 no-op（与「中止成功」等价，不调 abort）。
        if (node.status === "idle") {
          aborted.push(node.id);
          return;
        }
        try {
          const conversation = await harness.conversation(node.id, context);
          if (!conversation) throw new Error("Conversation not found");
          await conversation.abort(context, { background: true });
          aborted.push(node.id);
        } catch (error) {
          failed.push({ id: node.id, error: String(error?.message ?? error) });
        }
      }
      await abortSubtree(tree);
      return { aborted, failed };
    },
  };
}

/** 执行一次工具调用 → MCP ToolResult。HTTP 端点与内部直连共用（票 #506）：
 *  工具执行失败是协议内的正常结果（isError），不是协议错误，内外语义一致。 */
export async function executePiBoxTool(callers, name, args) {
  try {
    const payload = await callers[name](args ?? {});
    return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] };
  } catch (error) {
    return { content: [{ type: "text", text: String(error?.message ?? error) }], isError: true };
  }
}

// ---------- JSON-RPC 与 HTTP 处理 ----------

function rpcError(id, code, message) {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message } };
}

function rpcResult(id, result) {
  return { jsonrpc: "2.0", id, result };
}

/** 请求合法性（入口层严格校验）：必须是带 jsonrpc:"2.0" 与 string method 的对象。 */
function isValidRequest(message) {
  return (
    message !== null &&
    typeof message === "object" &&
    !Array.isArray(message) &&
    message.jsonrpc === "2.0" &&
    typeof message.method === "string"
  );
}

function sendJson(res, status, payload, headers = {}) {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers });
  res.end(JSON.stringify(payload));
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      throw Object.assign(new Error("Request body exceeds the limit"), { status: 413 });
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** /mcp 路径判定：installSessionAuth 的 exempt 回调与测试共用这一个口径。
 * 用固定 base 解析（不信任 Host），与 auth.mjs 同一纪律。 */
export function isMcpEndpointRequest(req) {
  return new URL(req.url, "http://auth.local").pathname === "/mcp";
}

/**
 * 构造 /mcp 路由表（交给 routes.mjs 装配）。
 * harness / context 可注入（测试隔离）。票 #528：token 存 durable 文档，无文件路径。
 */
export function mcpEndpointRoutes({ harness, context } = {}) {
  const callers = createPiBoxToolCallers({ harness, context });
  // sessionId → { lastSeenAt }。仅进程内存：重启后客户端重新 initialize 即可。
  const sessions = new Map();

  function sweepIdleSessions(now) {
    for (const [id, session] of sessions) {
      if (now - session.lastSeenAt > SESSION_IDLE_TTL_MS) sessions.delete(id);
    }
  }

  /** 外部路径审计埋点（票 #507）：每次 tools/call 结束（成功/失败/未知工具）追加一行审计。
   *  caller 由认证结果构造（只带 tokenId，AC-6）；logMcpCall 自身保证写入失败不打断（AC-5）。 */
  async function handleToolCall(message, caller) {
    const params = message.params;
    const name = params?.name;
    const startedAt = Date.now();
    if (!TOOL_BY_NAME.has(name)) {
      const response = rpcError(message.id, -32602, `Unknown tool: ${String(name)}`);
      await logMcpCall({ caller, tool: String(name), ok: false, durationMs: Date.now() - startedAt, error: response.error.message });
      return response;
    }
    const result = await executePiBoxTool(callers, name, params.arguments ?? {});
    const ok = result.isError !== true;
    await logMcpCall({
      caller,
      tool: name,
      ok,
      durationMs: Date.now() - startedAt,
      ...(ok ? {} : { error: result.content?.[0]?.text }),
    });
    return rpcResult(message.id, result);
  }

  function handleInitialize(params) {
    const requested = params?.protocolVersion;
    return {
      protocolVersion: SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : LATEST_PROTOCOL_VERSION,
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: "pi-box", version: pkg.version },
    };
  }

  /** 处理一条 JSON-RPC 请求（有 id）；通知在调用方分流。caller 只被 tools/call 消费。 */
  async function dispatch(message, caller) {
    switch (message.method) {
      case "initialize":
        return rpcResult(message.id, handleInitialize(message.params));
      case "ping":
        return rpcResult(message.id, {});
      case "tools/list":
        return rpcResult(message.id, { tools: PI_BOX_MCP_TOOL_DEFINITIONS });
      case "tools/call":
        return handleToolCall(message, caller);
      default:
        return rpcError(message.id, -32601, `Method not found: ${message.method}`);
    }
  }

  async function handlePost(req, res, caller) {
    let raw;
    try {
      raw = await readBody(req);
    } catch (error) {
      return sendJson(res, error.status ?? 500, { error: error.message });
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      // JSON-RPC 解析错误：200 + id:null 的 error（响应可被客户端正常解析）。
      return sendJson(res, 200, rpcError(null, -32700, "Parse error"));
    }
    const batch = Array.isArray(parsed);
    const messages = batch ? parsed : [parsed];

    const now = Date.now();
    sweepIdleSessions(now);
    const hasInitialize = messages.some((message) => isValidRequest(message) && message.method === "initialize");
    // initialize 不需要已有 session（每次下发新的）；其余请求必须带有效 session。
    let newSessionId = null;
    if (hasInitialize) {
      newSessionId = randomUUID();
    } else {
      const sessionId = req.headers[SESSION_HEADER];
      if (typeof sessionId !== "string" || sessionId === "") {
        return sendJson(res, 400, { error: "missing_session_id" });
      }
      if (!sessions.has(sessionId)) {
        return sendJson(res, 404, { error: "unknown_session" });
      }
      sessions.get(sessionId).lastSeenAt = now;
    }

    const responses = [];
    for (const message of messages) {
      if (!isValidRequest(message)) {
        responses.push(rpcError(message?.id ?? null, -32600, "Invalid Request"));
        continue;
      }
      if (message.id === undefined) {
        // 通知（notifications/initialized、notifications/cancelled 等）：不回响应。
        // 未知通知也按规范忽略。
        continue;
      }
      responses.push(await dispatch(message, caller));
    }

    if (responses.length === 0) {
      res.writeHead(202, { "Cache-Control": "no-store" });
      return res.end();
    }
    const headers = {};
    if (newSessionId !== null) {
      sessions.set(newSessionId, { lastSeenAt: now });
      headers[SESSION_HEADER] = newSessionId;
    }
    return sendJson(res, 200, batch ? responses : responses[0], headers);
  }

  async function handler(req, res) {
    // 认证在一切分流之前：401 响应不带 WWW-Authenticate（AC-3）。
    const record = await authenticateMcpToken(req.headers.authorization);
    if (!record) return sendJson(res, 401, { error: "unauthorized" });
    // 审计 caller（票 #507 AC-2）：外部来源只记 tokenId，不记 token 明文（AC-6）。
    const caller = { kind: "token", tokenId: record.id };

    if (req.method === "GET") {
      // 不提供 SSE 流：按 Streamable HTTP 语义回 405。
      return sendJson(res, 405, { error: "sse_not_supported" }, { Allow: "POST, DELETE" });
    }
    if (req.method === "DELETE") {
      const sessionId = req.headers[SESSION_HEADER];
      if (typeof sessionId !== "string" || sessionId === "") {
        return sendJson(res, 400, { error: "missing_session_id" });
      }
      if (!sessions.delete(sessionId)) return sendJson(res, 404, { error: "unknown_session" });
      res.writeHead(200, { "Cache-Control": "no-store" });
      return res.end();
    }
    if (req.method === "POST") return handlePost(req, res, caller);
    return sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "POST, DELETE" });
  }

  return { "/mcp": { methods: ["POST", "GET", "DELETE"], handler } };
}