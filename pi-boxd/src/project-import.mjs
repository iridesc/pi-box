// 项目导入（票 #605，spec #602）：项目导出的逆操作。
// 校验项目包 ZIP → 建项目目录 → 写助理与 Agent 定义 → 建报告组定义 → 落额外文件；
// 任一步失败回滚已写入的部分（AC-5）。
//
// 口径（spec #602 冻结）：
//   - 先全量校验、后写入：validateProjectPackage 不写任何字节，不通过时
//     项目目录不出现（AC-4）；
//   - 项目名冲突直接拒绝（409），不覆盖、不合并、不静默改名（AC-3）；
//   - 助理 / Agent 定义走既有保存链路（saveAssistantFile / saveAgentWithRollback，
//     底层是 agent-def-store 的同一套规范化与回滚），不另造写定义逻辑。
//     这里刻意不复用 validateAgentCandidate：它要求 MCP / Skill / 报告组在**本部署**
//     已存在、且上级与报告组必须先于定义写入，与「跨部署导入 + AC-5 写入顺序
//     （先定义后报告组）」矛盾；定义字段的合法性由存储层规范化保证。
//   - 报告组的 visibility / publicSlug 原样还原并重建公开索引条目（AC-7）：
//     导入是「还原既有定义」而不是新发布，因此不查 publicAllowed()。

import { mkdir, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { saveAgentWithRollback } from "./agent-def-io.mjs";
import { canonicalAgentPath } from "./agent-paths.mjs";
import { retireAgentDefSelf } from "./agent-def-store.mjs";
import { saveAssistantFile } from "./assistant-def.mjs";
import { ProjectMetas, writeFamilyDoc } from "./config-docs.mjs";
import { PROJECTS_DIR } from "./paths.mjs";
import { saveProjectIcon, saveProjectReportsEnabled } from "./project-meta.mjs";
import { readProjectPackage } from "./project-package.mjs";
import { importGroupMeta, normalizeGroupSlug, removePublicEntry } from "./reports.mjs";

/** 上传的项目包上限（与额外文件上传 UPLOAD_MAX_BYTES 同量级）。 */
export const MAX_IMPORT_ZIP_BYTES = 200 * 1024 * 1024;

/** 包内三个固定定义文件（project-export.mjs 写入的同名文件）。 */
const SECTION_FILES = new Set(["project.json", "agents.json", "report-groups.json"]);
const FILES_PREFIX = "files/";

/** 带 HTTP 状态码的错误，路由层经 sendFileError 直接映射成响应。 */
export function importError(status, message) {
  return Object.assign(new Error(message), { status });
}

/** 读上传的项目包原始字节流；超限当场拒绝（413），不把无界字节收进内存。 */
export async function readUploadBuffer(req, maxBytes = MAX_IMPORT_ZIP_BYTES) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) {
      throw importError(413, `Upload exceeds the ${Math.round(maxBytes / 1024 / 1024)}MB limit`);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function requireJsonObject(value, what) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw importError(400, `${what} must be a JSON object`);
  }
  return value;
}

function parseJsonEntry(entries, name) {
  const data = entries.get(name);
  if (data === undefined) throw importError(400, `Project package is missing ${name}`);
  try {
    return JSON.parse(data.toString("utf8"));
  } catch {
    throw importError(400, `${name} is not valid JSON`);
  }
}

/** project.json：项目元信息（图标、报告开关）+ 助理定义。 */
function parseProjectSection(doc) {
  const project = requireJsonObject(doc.project, "project.json 的 project");
  if (typeof project.name !== "string" || project.name === "") {
    throw importError(400, "project.name in project.json must be a non-empty string");
  }
  if (project.icon !== null && typeof project.icon !== "string") {
    throw importError(400, "project.icon in project.json must be a string or null");
  }
  if (typeof project.reportsEnabled !== "boolean") {
    throw importError(400, "project.reportsEnabled in project.json must be a boolean");
  }
  return {
    icon: project.icon,
    reportsEnabled: project.reportsEnabled,
    assistant: requireJsonObject(doc.assistant, "project.json 的 assistant"),
  };
}

/** agents.json：数组；每条的 path 必须合法（canonicalAgentPath 口径）且不重复。 */
function parseAgentsSection(list) {
  if (!Array.isArray(list)) throw importError(400, "agents.json must be an array");
  const seen = new Set();
  for (const [index, agent] of list.entries()) {
    requireJsonObject(agent, `agents.json[${index}]`);
    if (typeof agent.path !== "string" || agent.path === "") {
      throw importError(400, `agents.json[${index}] is missing path`);
    }
    let canonical;
    try {
      canonical = canonicalAgentPath(agent.path);
    } catch (error) {
      throw importError(400, `Invalid agent path: ${agent.path} (${error.message})`);
    }
    if (seen.has(canonical)) {
      throw importError(400, `Duplicate agent path: ${canonical}`);
    }
    seen.add(canonical);
  }
  return [...list];
}

const PUBLIC_SLUG_HEX_RE = /^[0-9a-f]{16,64}$/;

/** report-groups.json：数组；slug / visibility / publicSlug 合法且自洽，
 *  不携带任何报告条目（包内 reports 只允许是空数组或缺省）。 */
function parseGroupsSection(list) {
  if (!Array.isArray(list)) throw importError(400, "report-groups.json must be an array");
  const seen = new Set();
  for (const [index, group] of list.entries()) {
    requireJsonObject(group, `report-groups.json[${index}]`);
    let slug;
    try {
      slug = normalizeGroupSlug(group.slug);
    } catch (error) {
      throw importError(400, `report-groups.json[${index}] has an invalid slug: ${error.message}`);
    }
    if (seen.has(slug)) {
      throw importError(400, `Duplicate report group slug: ${slug}`);
    }
    seen.add(slug);
    if (typeof group.name !== "string" || group.name === "") {
      throw importError(400, `Report group ${slug} is missing name`);
    }
    if (group.visibility !== "public" && group.visibility !== "private") {
      throw importError(400, `visibility of report group ${slug} must be public / private`);
    }
    if (group.publicSlug !== null
      && !(typeof group.publicSlug === "string" && PUBLIC_SLUG_HEX_RE.test(group.publicSlug))) {
      throw importError(400, `publicSlug of report group ${slug} is invalid`);
    }
    if (group.visibility === "public" && group.publicSlug === null) {
      throw importError(400, `Report group ${slug} is public but has no publicSlug`);
    }
    if (!Number.isSafeInteger(group.retentionDays) || group.retentionDays < 1) {
      throw importError(400, `retentionDays of report group ${slug} must be a positive integer`);
    }
    if (typeof group.createdAt !== "string" || group.createdAt === "") {
      throw importError(400, `Report group ${slug} is missing createdAt`);
    }
    if (group.reports !== undefined && (!Array.isArray(group.reports) || group.reports.length > 0)) {
      throw importError(400, `Project packages must not carry report entries: ${slug}`);
    }
  }
  return [...list];
}

/** 额外文件：files/ 前缀条目还原为项目内相对路径；路径不得重复；
 *  与 manifest.files 清单一一对应（路径集合 + 字节数）。 */
function parseExtraFiles(entries, manifest) {
  const seen = new Set();
  const files = [];
  for (const entry of entries) {
    if (!entry.path.startsWith(FILES_PREFIX)) continue;
    const rel = entry.path.slice(FILES_PREFIX.length);
    if (!rel) throw importError(400, "Extra file entry has an empty path");
    if (seen.has(rel)) throw importError(400, `Extra file path conflict: ${rel}`);
    seen.add(rel);
    files.push({ rel, data: entry.data });
  }
  const bytesByRel = new Map(files.map(({ rel, data }) => [rel, data.length]));
  if (manifest.files.length !== files.length) {
    throw importError(400, "Number of extra files does not match manifest.files");
  }
  for (const item of manifest.files) {
    const bytes = bytesByRel.get(item.path);
    if (bytes === undefined) {
      throw importError(400, `Extra file declared in manifest is not in the package: ${item.path}`);
    }
    if (bytes !== item.bytes) {
      throw importError(400, `Byte size of extra file ${item.path} does not match the manifest`);
    }
  }
  return files;
}

/**
 * 全量校验项目包（AC-4 / AC-9）：zip 可读性、manifest 结构与计数、各节形状、
 * Agent 路径与报告组自洽性。纯读：不通过时不写任何字节。
 * 返回 { manifest, icon, reportsEnabled, assistant, agents, groups, extraFiles }。
 */
export function validateProjectPackage(buffer) {
  // zip 损坏 / 缺 manifest / 版本不识别：project-package 层抛可读中文错误，
  // 这里统一挂上 400，路由层映射成响应。
  let parsed;
  try {
    parsed = readProjectPackage(buffer);
  } catch (error) {
    throw importError(400, error.message);
  }
  const { manifest, entries } = parsed;
  const entryMap = new Map(entries.map((entry) => [entry.path, entry.data]));
  for (const path of entryMap.keys()) {
    if (!SECTION_FILES.has(path) && !path.startsWith(FILES_PREFIX)) {
      throw importError(400, `Project package contains unrecognized entries: ${path}`);
    }
  }
  const { icon, reportsEnabled, assistant } = parseProjectSection(parseJsonEntry(entryMap, "project.json"));
  const agents = parseAgentsSection(parseJsonEntry(entryMap, "agents.json"));
  const groups = parseGroupsSection(parseJsonEntry(entryMap, "report-groups.json"));
  const extraFiles = parseExtraFiles(entries, manifest);
  // manifest 计数与各节实际条数一致（结构自洽）。
  if (manifest.counts.assistant !== 1) {
    throw importError(400, `manifest.counts.assistant should be 1, got ${manifest.counts.assistant}`);
  }
  if (manifest.counts.agents !== agents.length) {
    throw importError(400, `manifest.counts.agents (${manifest.counts.agents}) does not match the number of entries in agents.json (${agents.length})`);
  }
  if (manifest.counts.reportGroups !== groups.length) {
    throw importError(400, `manifest.counts.reportGroups (${manifest.counts.reportGroups}) does not match the number of entries in report-groups.json (${groups.length})`);
  }
  return { manifest, icon, reportsEnabled, assistant, agents, groups, extraFiles };
}

/** 回滚一次失败的导入：撤掉刚创建的定义文档、公开索引条目、项目元信息与
 *  项目目录。单步失败不掩盖前一步错误，聚合为一个回滚错误返回给调用方。 */
async function rollbackImport({ name, metaStarted, createdDefs, createdPublicSlugs }) {
  let failure = null;
  const note = (error) => {
    if (failure === null) failure = error;
    else console.error(`[project-import] 回滚仍有失败步骤：${error.message}`);
  };
  for (const agentPath of createdDefs) {
    try {
      await retireAgentDefSelf(name, agentPath);
    } catch (error) {
      note(error);
    }
  }
  for (const publicSlug of createdPublicSlugs) {
    try {
      await removePublicEntry(publicSlug);
    } catch (error) {
      note(error);
    }
  }
  if (metaStarted) {
    try {
      // 空对象 = 「没有元信息」的既定等价形态（project-meta.mjs 同款口径）。
      await writeFamilyDoc(ProjectMetas, name, {});
    } catch (error) {
      note(error);
    }
  }
  try {
    await rm(join(PROJECTS_DIR, name), { recursive: true, force: true });
  } catch (error) {
    note(error);
  }
  return failure;
}

/**
 * 导入项目包为名为 name 的新项目（AC-3 ~ AC-8）：
 * 冲突（目录已存在）→ 409 拒绝，磁盘上不留任何新目录；
 * 校验不通过 → 抛错，一个字节都不写；
 * 写入任一步失败 → 回滚已写入的定义 / 公开索引条目 / 项目目录。
 */
export async function importProjectPackage({ name, buffer }) {
  const validated = validateProjectPackage(buffer);
  const cwd = join(PROJECTS_DIR, name);
  const existing = await stat(cwd).catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (existing !== null) {
    throw importError(409, `Project "${name}" already exists; import never overwrites, merges or renames`);
  }

  const createdDefs = []; // 已创建的助理（null）与 Agent 路径，回滚时逐个撤销
  const createdPublicSlugs = [];
  let metaStarted = false; // 项目元信息（图标 / 报告开关）是否已开始写
  try {
    // 不带 recursive：目录必须不存在；EEXIST 说明校验后发生了并发创建。
    try {
      await mkdir(cwd);
    } catch (error) {
      if (error.code === "EEXIST") {
        throw importError(409, `Project "${name}" already exists; import never overwrites, merges or renames`);
      }
      throw error;
    }
    metaStarted = true;
    await saveProjectIcon(name, validated.icon);
    await saveProjectReportsEnabled(name, validated.reportsEnabled);
    await saveAssistantFile(name, validated.assistant);
    createdDefs.push(null);
    // 按路径排序写入：父路径（字典序）先于子路径，层级 research/web 才能挂上。
    const agents = [...validated.agents].sort((a, b) => a.path.localeCompare(b.path));
    for (const agent of agents) {
      const { path, ...fields } = agent;
      await saveAgentWithRollback(name, {
        name: path.split("/").pop(),
        scope: "project",
        fields,
        agentPath: path,
      });
      createdDefs.push(path);
    }
    for (const group of validated.groups) {
      const meta = await importGroupMeta(name, group);
      if (meta.visibility === "public" && meta.publicSlug) {
        createdPublicSlugs.push(meta.publicSlug);
      }
    }
    for (const file of validated.extraFiles) {
      const target = join(cwd, file.rel);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, file.data);
    }
  } catch (error) {
    const rollbackFailure = await rollbackImport({ name, metaStarted, createdDefs, createdPublicSlugs });
    if (rollbackFailure !== null) {
      throw importError(500, `Import failed and rollback did not complete: ${error.message} (rollback error: ${rollbackFailure.message})`);
    }
    throw error;
  }
  return {
    project: name,
    agents: validated.agents.length,
    reportGroups: validated.groups.length,
    files: validated.extraFiles.length,
  };
}