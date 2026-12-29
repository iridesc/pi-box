// 项目导出组装（票 #604，spec #602）：把项目的助理 / Agent 定义、报告组定义
// 与勾选的额外文件组装成项目包 ZIP（pi-box-project/v1，字节层见 project-package.mjs）。
//
// 口径（spec #602 冻结）：
//   - agents.json 每条只含 AC-5 的定义字段 + path（Agent 身份 = 路径，name 不外带）；
//   - report-groups.json 只含组定义字段，reports 恒为空数组——报告正文与索引永不导出；
//   - 会话 / 消息 / 附件 / 工具输出永不进入包（本模块根本不去读会话存储）；
//   - 额外文件按项目内相对路径读取（resolveProjectPath 已挡符号链接逃逸），
//     包内保留层级：files/<相对路径>。
import { readFile } from "node:fs/promises";

import { listProjectAgentDefs } from "./agent-def-store.mjs";
import { loadAssistant } from "./assistant-def.mjs";
import { fileError, resolveProjectPath } from "./files.mjs";
import { loadProjectIcon, loadProjectReportsEnabled } from "./project-meta.mjs";
import { listGroups, loadGroupMeta } from "./reports.mjs";
import {
  buildProjectZip,
  encodeManifest,
  PACKAGE_FORMAT,
  PACKAGE_VERSION,
  MANIFEST_PATH,
} from "./project-package.mjs";

/** agents.json 每条定义的字段（AC-5 冻结清单）；层级由 path 表达。 */
const AGENT_DEF_FIELDS = Object.freeze([
  "model", "tools", "mcps", "mcpTools", "skills", "agents", "reports",
  "sessionMode", "thinkingLevel", "heredity", "compaction", "instructions",
  "locked", "icon",
]);

/** report-groups.json 每条的组定义字段（AC-6：不含报告索引与正文）。 */
const REPORT_GROUP_FIELDS = Object.freeze([
  "slug", "name", "visibility", "publicSlug", "retentionDays", "createdAt", "createdBy",
]);

function pickFields(source, fields) {
  const out = {};
  for (const key of fields) out[key] = source[key] ?? null;
  return out;
}

/** 助理 + Agent 定义（AC-5：按 path 排序，字段完整）。 */
async function collectAgentSection(project) {
  const assistant = await loadAssistant(project);
  const agents = [];
  for (const { agentPath, def } of await listProjectAgentDefs(project)) {
    if (agentPath === null) continue; // 助理保留 key 已进 project.json 的 assistant 节
    agents.push({ path: agentPath, ...pickFields(def, AGENT_DEF_FIELDS) });
  }
  agents.sort((a, b) => a.path.localeCompare(b.path));
  return { assistant, agents };
}

/** 报告组定义（AC-6：只带定义字段，reports 恒为 []）。按 slug 排序保证包可复现。 */
async function collectReportGroups(project) {
  const groups = [];
  const listing = await listGroups(project);
  for (const { slug } of [...listing].sort((a, b) => a.slug.localeCompare(b.slug))) {
    const meta = await loadGroupMeta(project, slug);
    if (!meta) continue; // 目录在但 meta 读不出：跳过而不是让整次导出失败
    groups.push({ ...pickFields(meta, REPORT_GROUP_FIELDS), reports: [] });
  }
  return groups;
}

/** 额外文件原文（AC-4：包内路径 = files/<项目内相对路径>，层级保留）。 */
async function collectExtraFiles(project, extraFileRels) {
  const unique = [...new Set(extraFileRels)];
  const files = [];
  for (const rel of unique) {
    const target = await resolveProjectPath(project, rel);
    if (!target.info.isFile()) {
      throw fileError(400, `Extra entries must be files, not directories: ${target.rel}`);
    }
    files.push({ rel: target.rel, data: await readFile(target.abs) });
  }
  files.sort((a, b) => a.rel.localeCompare(b.rel));
  return files;
}

/**
 * 组装项目包：返回 { zip: Buffer, manifest }。manifest 先经 encodeManifest
 * 严格校验再写入包内——形状错误在写第一个字节之前就抛出。
 */
export async function buildProjectExport(project, extraFileRels) {
  const { assistant, agents } = await collectAgentSection(project);
  const groups = await collectReportGroups(project);
  const files = await collectExtraFiles(project, extraFileRels);

  const manifest = {
    format: PACKAGE_FORMAT,
    version: PACKAGE_VERSION,
    exportedAt: new Date().toISOString(),
    project,
    counts: { assistant: 1, agents: agents.length, reportGroups: groups.length },
    files: files.map(({ rel, data }) => ({ path: rel, bytes: data.length })),
  };
  const manifestText = encodeManifest(manifest);

  const projectDoc = {
    project: {
      name: project,
      icon: await loadProjectIcon(project),
      reportsEnabled: await loadProjectReportsEnabled(project),
    },
    assistant,
  };

  const entries = [
    { name: MANIFEST_PATH, data: Buffer.from(manifestText, "utf8") },
    { name: "project.json", data: Buffer.from(JSON.stringify(projectDoc, null, 2), "utf8") },
    { name: "agents.json", data: Buffer.from(JSON.stringify(agents, null, 2), "utf8") },
    { name: "report-groups.json", data: Buffer.from(JSON.stringify(groups, null, 2), "utf8") },
    ...files.map(({ rel, data }) => ({ name: `files/${rel}`, data })),
  ];
  return { zip: buildProjectZip(entries), manifest };
}