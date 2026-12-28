// agent 定义 / 助理 / 项目扫描 —— 对外兼容入口（桶文件）。
// 配置形态（票 #156 起：数据库即真相）：
//   所有 Agent 定义（项目助理、元项目助理、项目/元项目 Agent）都存在
//   agent-def-store 的数据库文档族 pibox.agent-defs 里（key <项目>/<agentPath>）。
//   元项目（meta）与业务项目同一套规则，不再有「API 禁写」特例；
//   全局 Agent 库已废除（spec #153）。
//   层级语义不变：路径层级决定父子关系（ADR-0001，介质从目录变为 family key）。
//
// 票 #484：本文件从 1294 行的单文件按职责拆分为下列模块，这里只做 re-export，
// 保证既有 `import ... from "./agents.mjs"` 全部继续可用（AC-2）。
// 各模块职责（一句话）：
//   agent-session-mode.mjs        Agent 会话模式声明的取值与规范化
//   agent-thinking-level.mjs      Agent / 助理会话的思考等级解析
//   agent-heredity-fields.mjs     Agent 定义 heredity 字段的解析与校验
//   agent-compaction.mjs          Agent 自动压缩配置的解析、校验与 token 换算
//   agent-def-markdown.mjs        Agent 定义 frontmatter 的解析与序列化
//   agent-model-ref.mjs           Agent 模型引用（provider/modelId）的校验与解析
//   answer-text.mjs               AssistantMessage 正文纯文本提取
//   agent-tree.mjs                Agent 定义层级树的读取与派发授权查询
//   assistant-def.mjs             助理定义的读取 / 改名 / 保存与主会话提示词拼装
//   agent-def-io.mjs              Agent 定义（数据库形态）的读 / 写 / 带回滚保存 / 删除
//   agent-session-tools.mjs       装配某个 Agent 会话应该拿到的工具集
//   agent-candidate-validation.mjs 保存前对配置一致性与候选字段的 fail-fast 校验
//   entity-icons.mjs              实体（助理 / Agent）emoji 图标的校验与单字段更新
//   project-meta.mjs              项目 .pi/project.json 的读与单字段更新
//   project-list.mjs              扫描可得的项目列表

// ── 工具目录的运行时状态与 setter/查询已收敛到 tool-catalog.mjs（票 #325）；
// 这里转发原有导出，保持对外契约可用。
export {
  setToolCatalog,
  setMcpToolsByServer,
  setAssistantRequiredTools,
  availableToolNames,
  resolveAgentTools,
  resolveAssistantTools,
  toolCatalog,
  mcpToolEntry,
  mcpCatalog,
  ensureSkillReadTool,
} from "./tool-catalog.mjs";

// ── 会话模式声明（票 #284）
export {
  SESSION_MODES,
  normalizeSessionMode,
  isForcedSessionMode,
  forcedSessionModeBase,
  sessionModeSummary,
} from "./agent-session-mode.mjs";

// ── 思考等级（票 #307）
export {
  normalizeThinkingLevel,
  modelDefaultThinkingLevel,
  resolveThinkingLevel,
} from "./agent-thinking-level.mjs";

// ── heredity 字段（票 #89）
export {
  parseHeredityField,
  normalizeHeredity,
} from "./agent-heredity-fields.mjs";

// ── 自动压缩配置（票 #111 / #113）
export {
  DEFAULT_COMPACTION,
  COMPACTION_PERCENT_RANGE,
  normalizeCompactionInput,
  normalizeCompaction,
  resolveCompactionSettings,
  contextWindowOfModel,
  compactionForModel,
} from "./agent-compaction.mjs";

// ── 定义 frontmatter 解析 / 序列化（票 #156 前的 .md 形态兼容）
export {
  parseAgentDef,
  serializeAgentDef,
} from "./agent-def-markdown.mjs";

// ── 模型引用与回复文本
export {
  validateModelRef,
  resolveAgentModel,
  resolveAgentModelForCreate,
  resolveGroupModels,
} from "./agent-model-ref.mjs";

export { answerText } from "./answer-text.mjs";

// ── 层级树（ADR-0001）与派发授权查询
export {
  listAgentTree,
  listDirectAgents,
  listAgents,
  listAgentCatalog,
  loadEnabledAgentDef,
  loadActorAgentDef,
  loadDirectChildDef,
} from "./agent-tree.mjs";

// ── 助理定义（票 #179）
export {
  assistantDefaultName,
  assistantDisplayName,
  ASSISTANT_NAME_MAX_LENGTH,
  normalizeAssistantName,
  assertAssistantNameUnique,
  renameAssistant,
  loadAssistant,
  assistantInstructions,
  META_ASSISTANT_REQUIRED_TOOLS,
  saveAssistantFile,
} from "./assistant-def.mjs";

// ── Agent 定义读写与删除（票 #156 / #10）
export {
  loadAgentDef,
  saveAgentFile,
  saveAgentWithRollback,
  planAgentDeletion,
  deleteAgentSubtree,
  deleteAgentFile,
} from "./agent-def-io.mjs";

// ── 会话工具装配（票 #8）
export { resolveSessionToolsForAgent } from "./agent-session-tools.mjs";

// ── 保存前校验（票 #323 / #113）
export {
  validateAgentConfig,
  validateAgentCandidate,
} from "./agent-candidate-validation.mjs";

// ── 实体图标与项目元数据（票 #156 / #452）
export {
  normalizeIcon,
  setAssistantIcon,
  setAgentIcon,
} from "./entity-icons.mjs";

export {
  loadProjectIcon,
  saveProjectIcon,
  loadProjectReportsEnabled,
  saveProjectReportsEnabled,
} from "./project-meta.mjs";

export { listProjects } from "./project-list.mjs";