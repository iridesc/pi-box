// Agent 定义的数据库存储层（票 #155，父 spec #153，ADR 0014 的 expand 第一片）。
//
// 存储形态：pi-durable 的 defineDocFamily，kind `pibox.agent-defs`，version 1，
// scope "session"，family: true。
//   key  = `<项目名>/<agentPath>`；元项目为 `meta/<agentPath>`；
//          助理为保留 key `<项目>/@assistant` 与 `meta/@assistant`
//          （`@` 在 Agent 名字符集中非法——AGENT_SEGMENT_RE 只允许
//          Unicode 字母数字、-、_——保留 key 与用户 key 天然无冲突）。
//   值   = { revisions: [{ at, def }] }：def 是全量定义（icon/model/tools/mcps/
//          mcpTools/skills/agents/reports/locked/sessionMode/heredity/compaction/
//          instructions），revisions 是按时间升序的修订历史，最新一条即当前值。
//
// revision 历史为什么内嵌在文档值里（而不是依赖 pi-durable 的 history 标志）：
// pi-durable 1.10（当前最新版）的存储层对 session scope 文档只保留最新状态
// （history 语义仅 conversation scope 可选 "rewindable"；session scope 的
// DocumentRecord 类型上 history 为 never，sqlite 存储对非 conversation 文档
// 一律按 current-only 清理旧 revision）。因此「每次编辑留 revision、可按
// 时间点回读」在模块 API 层实现：每次编辑向 revisions 追加一条完整修订
// （checkpointWhen 恒为 true，每次编辑落完整 base，文档很小、编辑频率低），
// snapshotAgentDefAsOf() 按时间戳回读任意历史修订。对调用方而言外部行为与
// 「rewindable family」一致：编辑留痕、可回读、可回滚（回滚 = 把历史修订
// 写回为新修订）。
//
// 本模块只做存储层与迁移；HTTP 路由切换（#156）、前端（#158）、文件层旧
// 代码删除（#157）不在本票范围。迁移函数 migrateAgentDefinitionsFromFileLayer
// 由 #156 在路由切换到数据库后于首次启动接线调用（现在接线会删掉仍在被
// 文件层读取的旧文件，破坏运行中的实例）。
import { readFile, readdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { defineDocFamily } from "@earendil-works/pi-durable";
import { PROJECTS_DIR, META_PROJECT, META_DIR, META_AGENTS_DIR } from "./paths.mjs";
import { canonicalAgentPath } from "./agent-paths.mjs";
import {
  parseAgentDef,
  normalizeSessionMode,
  normalizeThinkingLevel,
  normalizeHeredity,
  normalizeCompaction,
} from "./agents.mjs";

/** 文档族 kind（AC-1）。 */
export const AGENT_DEFS_KIND = "pibox.agent-defs";

/** 助理保留 key 的末段（AC-1）；`@` 不是合法 Agent 名字符，用户无法创建同名 key。 */
export const ASSISTANT_RESERVED_NAME = "@assistant";

/** Agent 定义文档族（AC-1：kind pibox.agent-defs，version 1，session scope，family）。 */
export const AgentDefs = defineDocFamily({
  kind: AGENT_DEFS_KIND,
  version: 1,
  scope: "session",
  family: true,
  // seed 形态 { revisions: [{ at, def }] }；仅在成员不存在时生效。
  initial: (seed) => ({
    revisions: Array.isArray(seed?.revisions) ? seed.revisions : [],
  }),
  // 每次编辑都落完整 base：文档很小、编辑是低频人工操作；这让每个修订都是
  // 独立完整值，snapshotAgentDefAsOf 回读不依赖增量链。
  checkpointWhen: () => true,
});

/** 存储绑定：initAgentDefStore({ harness, context }) 之后模块 API 才可用。
 *  不在 import 时自动绑定，避免纯逻辑导入（如 #157 之后只剩类型引用）意外要求运行环境。 */
let bound = null;

export function initAgentDefStore({ harness, context }) {
  bound = { harness, context };
}

/** 存储层是否已绑定（createHarness 会绑定；纯逻辑测试场景可能未绑定，
 *  agents.mjs 的读路径据此把「未绑定」视作「没有定义」，与文件时代
 *  「文件不存在」等价；写路径不豁免——未绑定就是误用，照旧报错）。 */
export function isAgentDefStoreBound() {
  return bound !== null;
}

function requireStore() {
  if (!bound) {
    throw new Error("agent-def-store not initialized: call initAgentDefStore({ harness, context }) first");
  }
  return bound;
}

// ── key 设计（AC-1） ────────────────────────────────────────────────────

/** 定义 key：`<项目>/<agentPath>`；agentPath 为 null/undefined 时是助理保留 key
 *  `<项目>/@assistant`。agentPath 走与文件时代完全一致的路径规范化
 * （canonicalAgentPath：拒 ..、绝对路径、空段、非法字符，`@` 也因此被拒）。 */
export function agentDefKey(projectName, agentPath = null) {
  if (!projectName || typeof projectName !== "string") {
    throw new Error("Missing project name");
  }
  if (agentPath === null || agentPath === undefined || agentPath === "") {
    return `${projectName}/${ASSISTANT_RESERVED_NAME}`;
  }
  return `${projectName}/${canonicalAgentPath(agentPath)}`;
}

/** key → { projectName, agentPath }（agentPath 为 null 表示助理保留 key）。 */
export function splitAgentDefKey(key) {
  const slash = key.indexOf("/");
  if (slash <= 0) throw new Error(`Invalid agent-def key: ${key}`);
  const projectName = key.slice(0, slash);
  const rest = key.slice(slash + 1);
  if (rest === ASSISTANT_RESERVED_NAME) return { projectName, agentPath: null };
  return { projectName, agentPath: canonicalAgentPath(rest) };
}

// ── 读取（AC-2） ────────────────────────────────────────────────────────

/** 当前修订（revisions 的最后一条）；文档不存在返回 null。 */
function currentDefOf(record) {
  const revisions = record?.revisions;
  if (!Array.isArray(revisions) || revisions.length === 0) return null;
  return revisions[revisions.length - 1]?.def ?? null;
}

/** 读整个文档记录 { key, revisions }；不存在返回 null。 */
export async function getAgentDefRecord(projectName, agentPath = null) {
  const { harness, context } = requireStore();
  const key = agentDefKey(projectName, agentPath);
  const record = await harness.snapshot(AgentDefs, key, context);
  return record === undefined ? null : { key, ...record };
}

/** 读当前定义；不存在返回 null。 */
export async function getAgentDef(projectName, agentPath = null) {
  const record = await getAgentDefRecord(projectName, agentPath);
  return currentDefOf(record);
}

/** 按时间点回读旧值（AC-2 的 snapshotAsOf）：返回 at 时刻（毫秒时间戳）生效的
 *  定义 —— revisions 中 at <= 传入值的最后一条；早于第一条修订时返回 null。 */
export async function snapshotAgentDefAsOf(projectName, agentPath, at) {
  if (!Number.isSafeInteger(at)) {
    throw new Error(`snapshotAsOf must be an integer millisecond timestamp: ${JSON.stringify(at)}`);
  }
  const record = await getAgentDefRecord(projectName, agentPath);
  if (!record) return null;
  let value = null;
  for (const revision of record.revisions) {
    if (revision.at > at) break;
    value = revision.def ?? null;
  }
  return value;
}

/** 当前存活的全部定义 key（升序，按存储 ID = 创建序）。projectName 给出时只列该项目。 */
export async function listAgentDefKeys(projectName = null) {
  const { harness, context } = requireStore();
  const storage = harness.storage;
  const keys = [];
  let cursor;
  do {
    const page = await storage.scanDocuments(
      { scope: { kind: "session" }, at: "current", kind: AGENT_DEFS_KIND },
      500,
      cursor,
      context,
    );
    for (const record of page.items) {
      if (record.key === undefined) continue;
      if (projectName !== null) {
        const { projectName: owner } = splitAgentDefKey(record.key);
        if (owner !== projectName) continue;
      }
      keys.push(record.key);
    }
    cursor = page.next;
  } while (cursor !== undefined);
  return keys.sort();
}

/** 列出某项目的全部定义：[{ key, agentPath, def }]，按 key 升序。 */
export async function listProjectAgentDefs(projectName) {
  const keys = await listAgentDefKeys(projectName);
  const out = [];
  for (const key of keys) {
    const { agentPath } = splitAgentDefKey(key);
    const record = await getAgentDefRecord(projectName, agentPath);
    out.push({ key, agentPath, def: currentDefOf(record) });
  }
  return out;
}

// ── 写入（AC-2）：创建 / 更新，每次编辑留 revision ─────────────────────

/** 定义字段的规范化（创建/更新共用）：数组去重前的原样保存（与文件时代
 *  frontmatter 语义一致），sessionMode / heredity / compaction 走与
 *  saveAgentFile / saveAssistantFile 相同的规范化与合并语义。
 *  旧配置残留的 spawnSession 键（票 #284 已删除）不在输出字段里，静默忽略。 */
function normalizeDefInput(existing, input) {
  const pick = (name) => (input[name] === undefined ? existing?.[name] ?? null : input[name]);
  const sessionMode = input.sessionMode === undefined
    ? existing?.sessionMode ?? null
    : normalizeSessionMode(input.sessionMode);
  // 思考等级（票 #307）：undefined = 保留现有；null / 空串 = 清除（未设置）；合法枚举 = 显式值。
  const thinkingLevel = input.thinkingLevel === undefined
    ? existing?.thinkingLevel ?? null
    : normalizeThinkingLevel(input.thinkingLevel);
  const heredity = input.heredity === undefined
    ? existing?.heredity ?? null
    : normalizeHeredity(input.heredity);
  // compaction：undefined = 保留现有；null = 清空；对象 = 与现有字段合并
  //（与 saveAgentFile 的部分更新合并语义一致）。
  const incomingCompaction = normalizeCompaction(input.compaction);
  let compaction;
  if (incomingCompaction === undefined) compaction = existing?.compaction ?? {};
  else if (incomingCompaction === null) compaction = {};
  else compaction = { ...(existing?.compaction ?? {}), ...incomingCompaction };
  return {
    // 名字（票 #179）：助理定义用它存唯一名字；Agent 定义不用该字段
    //（Agent 的名字由路径末段派生，loadAgentDef 会覆盖）。
    name: pick("name"),
    icon: pick("icon"),
    model: pick("model"),
    tools: pick("tools"),
    mcps: pick("mcps"),
    mcpTools: pick("mcpTools"),
    skills: pick("skills"),
    agents: pick("agents"),
    reports: pick("reports"),
    locked: !!pick("locked"),
    sessionMode,
    thinkingLevel,
    heredity,
    compaction,
    instructions: pick("instructions") ?? "",
  };
}

/** 创建定义；key 已存在时报错（不覆盖——AC-4 的幂等语义同样适用手工创建）。 */
export async function createAgentDef(projectName, agentPath, def, { at = Date.now() } = {}) {
  const { harness, context } = requireStore();
  const key = agentDefKey(projectName, agentPath);
  const existing = await getAgentDefRecord(projectName, agentPath);
  if (existing !== null) {
    throw new Error(`Agent definition already exists: ${key}; use updateAgentDef to update`);
  }
  const value = normalizeDefInput(null, def ?? {});
  await harness.commit(async (tx) => {
    await tx.doc(AgentDefs, key, { revisions: [{ at, def: value }] });
  }, context);
  return value;
}

/** 更新定义：patch 中 undefined 字段保留现有值（与 saveAgentFile 的部分更新
 * 语义一致），显式 null 按字段语义清空。每次更新追加一条 revision（AC-2）。
 *  定义不存在时报错。 */
export async function updateAgentDef(projectName, agentPath, patch, { at = Date.now() } = {}) {
  const { harness, context } = requireStore();
  const key = agentDefKey(projectName, agentPath);
  const record = await getAgentDefRecord(projectName, agentPath);
  const existing = currentDefOf(record);
  if (existing === null) {
    throw new Error(`Agent definition not found: ${key}; use createAgentDef to create`);
  }
  const merged = normalizeDefInput(existing, patch ?? {});
  const revisions = [...record.revisions, { at, def: merged }];
  await harness.commit(async (tx) => {
    const draft = await tx.doc(AgentDefs, key, { revisions });
    // 文档已存在：tx.doc 返回的是加载的当前值，这里整体覆写 revisions。
    draft.revisions = revisions;
  }, context);
  return merged;
}

/** 把某个历史修订回滚为新修订（ADR 0014「可回读、可回滚」）：at 时刻的定义
 *  写回为当前值并留痕。定义或该时间点不存在时报错。 */
export async function rollbackAgentDef(projectName, agentPath, at, { now = Date.now() } = {}) {
  const value = await snapshotAgentDefAsOf(projectName, agentPath, at);
  if (value === null) {
    throw new Error(`Snapshot time ${at} is earlier than the first revision of the definition, or the definition does not exist`);
  }
  return await updateAgentDef(projectName, agentPath, value, { at: now });
}

/** 把一个 def **原样**追加为新修订（不做 normalizeDefInput 的字段合并）：
 *  供 #156 的保存失败回滚使用 —— 备份 def 必须逐字段恢复，不能与当前值
 *  发生合并（尤其 compaction 的对象合并语义会污染精确恢复）。定义不存在时报错。 */
export async function restoreAgentDef(projectName, agentPath, def, { at = Date.now() } = {}) {
  const { harness, context } = requireStore();
  const key = agentDefKey(projectName, agentPath);
  const record = await getAgentDefRecord(projectName, agentPath);
  if (record === null) {
    throw new Error(`Agent definition not found: ${key}`);
  }
  const revisions = [...record.revisions, { at, def }];
  await harness.commit(async (tx) => {
    const draft = await tx.doc(AgentDefs, key, { revisions });
    draft.revisions = revisions;
  }, context);
  return def;
}

/** 只删除给定路径**自身**的定义文档（不动后代、不检查 locked）：供 #156
 *  保存失败回滚单点撤销刚创建的定义（等价文件时代 unlink 单个文件）。
 *  目标不存在时返回 false（不报错）。 */
export async function retireAgentDefSelf(projectName, agentPath) {
  const { harness, context } = requireStore();
  const key = agentDefKey(projectName, agentPath);
  const record = await getAgentDefRecord(projectName, agentPath);
  if (record === null) return false;
  await harness.commit(async (tx) => {
    await tx.retireDoc(AgentDefs, key);
  }, context);
  return true;
}

// ── 删除 / 改名（AC-2 / AC-5） ─────────────────────────────────────────
//
// 会话引用迁移与失败回滚语义与文件时代等价：
//   - 删除：子树内存在 locked 定义 → 拒绝整次删除（同 deleteAgentSubtree）；
//     目标不存在 → 视为成功（同文件时代「不存在也算成功」）。
//   - 改名：不能移到自己/后代之下；目标已存在 → 拒绝；整个子树（含各成员
//     的完整 revision 历史）一起搬家；会话引用迁移回调 migrateReferences(tx,
//     { projectName, from, to }) 在同一个 commit 事务里执行 —— pi-durable 的
//     commit 是原子的，任一步失败整个事务丢弃，等价于文件时代的「失败全部
//     回滚、不留半提交」。

/** 子树成员 key：本体 + 全部后代（`<project>/<path>` 与 `<project>/<path>/...`）。 */
function subtreePrefix(projectName, agentPath) {
  return `${agentDefKey(projectName, agentPath)}/`;
}

async function collectSubtree(projectName, agentPath) {
  const selfKey = agentDefKey(projectName, agentPath);
  const prefix = subtreePrefix(projectName, agentPath);
  const allKeys = await listAgentDefKeys(projectName);
  const affected = allKeys.filter((key) => key === selfKey || key.startsWith(prefix));
  const members = [];
  for (const key of affected) {
    const { agentPath: path } = splitAgentDefKey(key);
    const record = await getAgentDefRecord(projectName, path);
    members.push({ key, agentPath: path, record, def: currentDefOf(record) });
  }
  return members;
}

/** 删除定义及其整棵子树；子树内有 locked 定义则拒绝（与文件时代
 *  deleteAgentSubtree 的拒绝语义一致）。目标不存在 → 返回空数组（成功）。 */
export async function deleteAgentDef(projectName, agentPath) {
  const { harness, context } = requireStore();
  if (agentPath === null || agentPath === undefined) {
    throw new Error(`Assistant reserved key ${ASSISTANT_RESERVED_NAME} cannot be deleted (assistant identity is always kept)`);
  }
  const canonical = canonicalAgentPath(agentPath);
  const members = await collectSubtree(projectName, canonical);
  const locked = members.filter((m) => m.def?.locked).map((m) => m.agentPath);
  if (locked.length > 0) {
    throw new Error(`Deletion refused: subtree contains locked agents (locked=true): ${locked.join(", ")}. Use tools:[] to soft-disable instead.`);
  }
  if (members.length === 0) return [];
  await harness.commit(async (tx) => {
    for (const member of members) {
      await tx.retireDoc(AgentDefs, member.key);
    }
  }, context);
  return members.map((m) => m.agentPath);
}

/** 重命名 / 移动一个 Agent：本体与整棵子树一起搬家，各成员的 revision 历史
 *  原样保留；migrateReferences(tx, { projectName, from, to }) 在同一事务内
 *  迁移会话引用（等价文件时代 saveAgentWithRollback 的 migrateReferences，
 *  区别是这里靠事务原子性实现回滚，不依赖补偿步骤）。
 *  任一步失败 → 整个事务丢弃，存储与会话引用都保持原状（AC-5）。 */
export async function renameAgentSubtree(projectName, oldPath, newPath, { migrateReferences = null } = {}) {
  const { harness, context } = requireStore();
  const from = canonicalAgentPath(oldPath);
  const to = canonicalAgentPath(newPath);
  if (from === to) return to;
  if (to.startsWith(`${from}/`)) {
    throw new Error(`Cannot move an agent under itself or its own descendant: ${from} → ${to}`);
  }
  const members = await collectSubtree(projectName, from);
  if (members.length === 0) {
    throw new Error(`Agent not found: ${projectName}/${from}`);
  }
  const targetKey = agentDefKey(projectName, to);
  const collision = (await listAgentDefKeys(projectName))
    .some((key) => key === targetKey || key.startsWith(`${targetKey}/`));
  if (collision) {
    throw new Error(`Agent "${to}" already exists at the target location`);
  }
  const fromPrefix = subtreePrefix(projectName, from);
  const selfKey = agentDefKey(projectName, from);
  await harness.commit(async (tx) => {
    for (const member of members) {
      const newKey = member.key === selfKey
        ? targetKey
        : `${targetKey}/${member.key.slice(fromPrefix.length)}`;
      await tx.retireDoc(AgentDefs, member.key);
      await tx.doc(AgentDefs, newKey, { revisions: member.record.revisions });
    }
    if (migrateReferences) {
      await migrateReferences(tx, { projectName, from, to });
    }
  }, context);
  return to;
}

// ── 首次启动导入迁移（AC-3 / AC-4） ────────────────────────────────────

/** 把一个 .md 定义文件解析成数据库 def 形态（与 parseAgentDef 的 frontmatter
 *  语义一致：缺字段为 null，locked 归一为布尔，compaction 为对象）。 */
function defFromFileText(text) {
  const def = parseAgentDef(text);
  return {
    icon: def.icon ?? null,
    model: def.model ?? null,
    tools: def.tools ?? null,
    mcps: def.mcps ?? null,
    mcpTools: def.mcpTools ?? null,
    skills: def.skills ?? null,
    agents: def.agents ?? null,
    reports: def.reports ?? null,
    locked: !!def.locked,
    sessionMode: def.sessionMode ?? null,
    thinkingLevel: def.thinkingLevel ?? null,
    heredity: def.heredity ?? null,
    compaction: def.compaction ?? {},
    instructions: def.instructions ?? "",
  };
}

/** 递归扫描 Agent 目录下的全部 .md 定义（跳过 . 开头条目，与文件时代的
 *  readAgentTree 扫描规则一致）。返回 [{ relPath（无 .md 后缀）, file }]。 */
async function scanAgentDefsDir(dir) {
  const out = [];
  async function walk(currentDir, prefix) {
    let entries;
    try {
      entries = await readdir(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      if (entry.isFile() && entry.name.endsWith(".md")) {
        const rel = prefix ? `${prefix}/${entry.name.replace(/\.md$/, "")}` : entry.name.replace(/\.md$/, "");
        out.push({ relPath: rel, file: join(currentDir, entry.name) });
      } else if (entry.isDirectory()) {
        await walk(join(currentDir, entry.name), prefix ? `${prefix}/${entry.name}` : entry.name);
      }
    }
  }
  await walk(dir, "");
  return out;
}

/** 扫描全部旧定义文件：项目 assistant.md、项目 .pi/agents/ 全树、元项目目录
 *  （全局 Agent 库不在迁移范围——其废除由 #156/#157 处理）。
 *  返回 [{ key, file, def }]。 */
async function collectLegacyAgentDefs() {
  const sources = [];
  const projects = new Set();
  try {
    for (const entry of await readdir(PROJECTS_DIR, { withFileTypes: true })) {
      if (entry.isDirectory() && !entry.name.startsWith(".")) projects.add(entry.name);
    }
  } catch (error) {
    // 判据：ENOENT = PROJECTS_DIR 尚未创建（全新部署）→ 没有项目可迁移，预期分支；
    // 其它读取失败（权限/IO）会让迁移静默漏项目，必须记录供排查，但不阻断启动。
    if (error?.code !== "ENOENT") {
      console.warn("[agent-def-store] 读取项目目录失败，按无项目迁移：", error?.message ?? error);
    }
  }
  for (const project of [...projects].sort()) {
    const assistantFile = join(PROJECTS_DIR, project, ".pi", "assistant.md");
    sources.push({ key: `${project}/${ASSISTANT_RESERVED_NAME}`, file: assistantFile });
    for (const { relPath, file } of await scanAgentDefsDir(join(PROJECTS_DIR, project, ".pi", "agents"))) {
      sources.push({ key: `${project}/${relPath}`, file });
    }
  }
  // 元项目（key 前缀 meta/）
  sources.push({ key: `${META_PROJECT}/${ASSISTANT_RESERVED_NAME}`, file: join(META_DIR, "assistant.md") });
  for (const { relPath, file } of await scanAgentDefsDir(META_AGENTS_DIR)) {
    sources.push({ key: `${META_PROJECT}/${relPath}`, file });
  }
  // 只保留真实存在的文件，并解析内容。
  const out = [];
  for (const source of sources) {
    let text;
    try {
      text = await readFile(source.file, "utf-8");
    } catch (error) {
      if (error?.code === "ENOENT") continue;
      throw error;
    }
    out.push({ ...source, def: defFromFileText(text) });
  }
  return out;
}

/** 首次启动导入迁移（AC-3 / AC-4）：
 *  1. 扫描旧文件（项目 assistant.md、项目 .pi/agents/ 全树、元项目目录）；
 *  2. 数据库中已存在的 key 跳过（不重复导入、不覆盖——AC-4）；
 *  3. 其余在**单个 commit 事务**里全部导入：任何一条失败整个事务丢弃，
 *     旧文件一个都不删（「全部导入成功后删除旧文件」的原子语义）；
 *  4. 导入成功后删除旧文件（容忍并发下已被删除的 ENOENT）。
 *
 * 幂等：重复调用时已导入的 key 全部跳过，只清理残留旧文件。
 *
 * 接线时机：本函数由 #156（路由切到数据库）在首次启动调用。本票（expand
 * 第一片）不自动接线 —— 现在接线会在文件层仍是读取真相的窗口期删掉旧文件。
 *
 * 返回 { imported: [key...], skipped: [key...], deletedFiles: number }。 */
export async function migrateAgentDefinitionsFromFileLayer({ at = Date.now() } = {}) {
  const { harness, context } = requireStore();
  const sources = await collectLegacyAgentDefs();
  const existingKeys = new Set(await listAgentDefKeys());
  const toImport = sources.filter((source) => !existingKeys.has(source.key));
  const skipped = sources.filter((source) => existingKeys.has(source.key));
  if (toImport.length > 0) {
    // 单事务原子导入：任一条失败 → 全部不生效 → 不删任何旧文件。
    await harness.commit(async (tx) => {
      for (const source of toImport) {
        await tx.doc(AgentDefs, source.key, { revisions: [{ at, def: source.def }] });
      }
    }, context);
  }
  // 全部导入成功（或本来就全部已存在）→ 删除旧文件。
  let deletedFiles = 0;
  for (const source of sources) {
    try {
      await unlink(source.file);
      deletedFiles += 1;
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }
  return {
    imported: toImport.map((source) => source.key),
    skipped: skipped.map((source) => source.key),
    deletedFiles,
  };
}