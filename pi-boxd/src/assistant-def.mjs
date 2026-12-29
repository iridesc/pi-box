// 助理定义的读取、改名与主会话提示词拼装。从 agents.mjs 拆出（票 #484），
// 职责一句话：助理定义的读取 / 改名 / 保存与主会话提示词拼装。
import { META_PROJECT } from "./paths.mjs";
import { buildHeredityChain, renderAgentHeredityPrompt } from "./heredity.mjs";
import {
  agentDefKey,
  isAgentDefStoreBound,
  getAgentDef,
  createAgentDef,
  updateAgentDef,
} from "./agent-def-store.mjs";
import { sessionModeSummary } from "./agent-session-mode.mjs";
import { listAgentTree } from "./agent-tree.mjs";

/** 助理默认名（票 #179）：未写入名字时的回落值。 */
export function assistantDefaultName(projectName) {
  return projectName === META_PROJECT ? "元项目助理" : "助理";
}

/** 助理当前生效的显示名（票 #179）：定义里写了用写的，否则回落默认名。 */
export function assistantDisplayName(projectName, assistant) {
  const name = typeof assistant?.name === "string" ? assistant.name.trim() : "";
  return name || assistantDefaultName(projectName);
}

/** 助理名字长度上限（票 #179 AC-4）。 */
export const ASSISTANT_NAME_MAX_LENGTH = 32;

/**
 * 校验并规范化助理名字（票 #179 AC-4/AC-5）：
 * - null / undefined / 空字符串 → null（清空，回落默认名）；
 * - 纯空白、含控制字符、超过 32 字符 → 报错（可读错误）；
 * - 合法（中日韩文字、数字、空格与常见标点）→ 去掉首尾空白后的字符串。
 */
export function normalizeAssistantName(raw) {
  if (raw === null || raw === undefined || raw === "") return null;
  const value = String(raw);
  if (/[\u0000-\u001F\u007F]/.test(value)) {
    throw new Error("Assistant name must not contain control characters");
  }
  const trimmed = value.trim();
  if (!trimmed) throw new Error("Assistant name must not be blank");
  if (Array.from(trimmed).length > ASSISTANT_NAME_MAX_LENGTH) {
    throw new Error(`Assistant name must not exceed ${ASSISTANT_NAME_MAX_LENGTH} characters`);
  }
  return trimmed;
}

/**
 * 助理名字唯一性（票 #179 AC-6）：与项目内 Agent 重名报错并说明与谁冲突。
 * 覆盖根层 Agent（name 即路径）与嵌套 Agent（路径末段同名也算冲突）。
 */
export async function assertAssistantNameUnique(projectName, name) {
  if (!name) return;
  const tree = await listAgentTree(projectName);
  const clash = tree.find((node) => node.name === name || node.path.split("/").pop() === name);
  if (clash) {
    throw new Error(`Assistant name clashes with project agent "${clash.path}"; choose another name`);
  }
}

/**
 * 只改助理名字的独立写入入口（票 #179 AC-3）：不经过整份助理保存链路，
 * 只改 name 字段，模型/工具/Skills/直属 Agent/报告组/提示词等其它字段不动。
 * 改名后新建/下次派发的会话生效，运行中的会话不热更新（AC-9：会话配置在创建时快照）。
 */
export async function renameAssistant(projectName, rawName) {
  const name = normalizeAssistantName(rawName);
  await assertAssistantNameUnique(projectName, name);
  const existing = await getAgentDef(projectName, null);
  if (existing === null) {
    // 从未配置过的助理：名字本来就是默认值。清空 = 无事发生；
    // 要起名先保存一次助理配置（避免创建出只有名字、工具为 null 的半定义）。
    if (name === null) return assistantDefaultName(projectName);
    throw new Error("Assistant definition does not exist yet; save the assistant settings once before renaming");
  }
  await updateAgentDef(projectName, null, { name });
  return name ?? assistantDefaultName(projectName);
}

/** 元项目助理的强制工具：平台管理员要读项目源码、写项目配置、跑脚本、调后端 API。
 *  这四个**不可关闭**：
 *   - 文件 chmod 444 只防误改，宿主机仍可改写；
 *   - UI 与 API 都不允许改写元项目助理；
 *   - 所以运行时再强制合并一次，文件被清空 / 改坏也补得回来。
 *  放这里而不是只写在 seed 里，是为了保证「不可关闭」是运行时语义，不是文件约定。 */
export const META_ASSISTANT_REQUIRED_TOOLS = ["read", "write", "edit", "bash"];

/** 助理在「配置文件根本不存在」时的默认工具集。
 *  注意与「字段缺失」区分：字段缺失是显式行为（人删掉了，就是没有），
 *  文件不存在是从未配置过 —— 新建项目不该一上来就是个哑巴助理。 */
const DEFAULT_ASSISTANT_TOOLS = ["read", "write", "edit", "bash"];

/** 读助理定义（数据库保留 key <项目>/@assistant）。
 *  定义不存在（而非字段缺失）时给默认内置工具，保证助理至少能读写文件。 */
export async function loadAssistant(projectName) {
  const def = isAgentDefStoreBound() ? await getAgentDef(projectName, null) : null;
  if (def === null) {
    return {
      name: null,
      model: null,
      tools: projectName === META_PROJECT
        ? [...new Set([...META_ASSISTANT_REQUIRED_TOOLS, ...DEFAULT_ASSISTANT_TOOLS])]
        : [...DEFAULT_ASSISTANT_TOOLS],
      mcps: null,
      mcpTools: null,
      skills: null,
      agents: [],
      reports: null,
      thinkingLevel: null,
      heredity: null,
      compaction: {},
      icon: null,
      instructions: "",
    };
  }
  return {
    name: def.name ?? null,
    model: def.model,
    // 元项目助理：强制工具不可关闭（见 META_ASSISTANT_REQUIRED_TOOLS）。
    tools: projectName === META_PROJECT
      ? [...new Set([...META_ASSISTANT_REQUIRED_TOOLS, ...(def.tools ?? [])])]
      : def.tools,
    mcps: def.mcps,
    mcpTools: def.mcpTools ?? null,
    skills: def.skills ?? null,
    agents: def.agents ?? [],
    reports: def.reports ?? null,
    thinkingLevel: def.thinkingLevel ?? null,
    heredity: def.heredity ?? null,
    compaction: def.compaction ?? {},
    icon: def.icon ?? null,
    instructions: def.instructions,
  };
}

/** 拼出主会话（助理）的 instructions：用户 prompt + 可派发直属 Agent 清单（用真实定义，
 *  每条带该 Agent 的会话模式声明摘要，票 #284 AC-6）+ 遗传提示词链（系统 → 助理自己，票 #89 AC-5）。 */
export async function assistantInstructions(projectName, assistant, agents) {
  const isMeta = projectName === META_PROJECT;
  // 票 #179 AC-9：助理的系统提示词里带上它当前生效的名字（定义里的名字或默认名）；
  // 自定义 instructions 时前置名字行，默认文案直接嵌进首句。
  const displayName = assistantDisplayName(projectName, assistant);
  const custom = assistant.instructions?.trim();
  const parts = [
    custom
      ? `你是助理「${displayName}」。${custom}`
      : (isMeta
        ? `你是 pi-box 元项目助理「${displayName}」。管理所有业务项目、Agent、调度与配置；不允许修改业务项目会话，只能读写它们的文件。`
        : `你是项目「${projectName}」的助理「${displayName}」。理解客户意图，必要时用 subagent 工具把任务派发给合适的直属 Agent，并汇总结果。`),
  ];
  // agents 传的是直属 Agent 集合（listDirectAgents）；名字即派发时的目标名。
  // 票 #284（AC-6）：每条带该 Agent 的会话模式声明摘要——助理派发前就知道该怎么传 session。
  const available = agents.map((a) => a.name);
  if (available.length > 0) {
    const lines = available.map((n) => {
      const a = agents.find((x) => x.name === n);
      const lock = a?.locked ? " 🔒(不可删)" : "";
      return `- ${n}${lock}（会话模式：${sessionModeSummary(a?.sessionMode)}）：${(a?.instructions || "（无描述）").replace(/\n/g, " ").slice(0, 80)}`;
    });
    parts.push(`\n你可派发的直属 Agent：\n${lines.join("\n")}\n用 subagent 工具（spawn/send/stop/status）管理它们。`);
  } else if (isMeta) {
    parts.push(`\n当前还没有元项目私有 Agent。可在 /home/agent/.pi/agent/meta/agents/ 下添加定义。`);
  } else {
    parts.push(`\n当前项目还没有可派发的直属 Agent。可在 .pi/agents/ 下添加定义。`);
  }
  // 遗传提示词（票 #89）：助理会话的链 = 系统 → 助理自己；全空时不渲染该段。
  const heredityText = renderAgentHeredityPrompt(
    await buildHeredityChain({ projectName, agentPath: null, assistant }),
  );
  if (heredityText) parts.push(`\n${heredityText}`);
  return parts.join("\n");
}

/** 保存助理定义（数据库保留 key <项目>/@assistant）。
 *  元项目「API 禁写」特例已废除（票 #156 / spec #153）：元项目助理与业务项目
 *  助理一视同仁，都写数据库。未传字段保留现有值（合并语义由存储层实现）。
 *  force 是文件时代的遗留参数，为签名兼容保留，不再有受保护写入。 */
export async function saveAssistantFile(projectName, def, { force = false } = {}) {
  const existing = await getAgentDef(projectName, null);
  if (existing === null) await createAgentDef(projectName, null, def);
  else await updateAgentDef(projectName, null, def);
  return agentDefKey(projectName, null);
}