// 报告工具：agent 把报告写进「报告组」。
//
// 为什么是独立扩展（而不是挂到 PiBoxExtension）：
//   extension.mjs 在 创建 Agent 会话时执行 `extensions: { remove: [PiBoxExtension] }` 隔离主会话能力，
//   而写报告的主力恰恰是 Agent（audit-agent 之类）。挂在那里会让它们失去报告能力。
//
// 「绑定即授权」：agent 定义里的 `reports: [slug, ...]` 是白名单。
//   没绑定时工具仍然存在（工具列表是全局的），但调用会返回明确的拒绝提示；
//   绑定后 group 可以从绑定推导，agent 不需要（也不应该）在提示词里记组名。
import { lit, obj, opt, str, union } from "@earendil-works/pi-schema";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { projectFromCwd, publicUrl } from "./paths.mjs";
import { loadActorAgentDef, loadAssistant, assistantDisplayName, loadProjectReportsEnabled } from "./agents.mjs";
import { ConversationMeta } from "./extension.mjs";
import { projectRoot } from "./files.mjs";
import {
  MAX_REPORT_BYTES,
  deleteReport,
  listGroups,
  listReports,
  normalizeGroupSlug,
  publishReport,
  readReport,
} from "./reports.mjs";

/** 工具返回给模型的正文上限，避免一份大报告把上下文挤爆。 */
const READ_CLAMP = 20_000;

/** 当前会话的「项目 + 角色 + 绑定的报告组白名单」。
 * 导出说明：仅导出给 assistant-name.test.mjs 直接断言报告 actor 取助理名
 *（票 #179 AC-8）；生产调用都在本模块内部。 */
export async function actorOf(api, ctx) {
  const meta = await api.snapshot(ConversationMeta, api.conversationId, ctx);
  const project = meta?.project ?? projectFromCwd(api.env?.cwd);
  if (!project) throw new Error("Cannot determine the current project; reports are unavailable");
  // 票 #452：工具仍照常注册，调用时在这里统一检查项目开关（未启用则拒绝）。
  if (!(await loadProjectReportsEnabled(project))) {
    throw new Error(`Project "${project}" does not have reports enabled; enable it in project settings`);
  }
  const actorType = meta?.actorType ?? null;
  const actorName = meta?.actorName ?? null;
  if (actorType === "agent" && (meta?.agentPath ?? actorName)) {
    // 按会话的层级身份解析（嵌套 Agent 的 actorName 会重名）。
    const def = await loadActorAgentDef(project, meta);
    const reports = (def?.reports ?? []).filter(Boolean);
    return { project, actor: meta?.agentPath ?? actorName, reports };
  }
  // 助理（含 actorType 为空的历史主会话）
  const assistant = await loadAssistant(project);
  const reports = (assistant.reports ?? []).filter(Boolean);
  // 票 #179 AC-8：报告的 actor 取助理当前名字（不再是字面量「助理」）。
  return { project, actor: assistantDisplayName(project, assistant), reports };
}

/** 决定这次操作落到哪个报告组：显式传的必须在白名单内；只绑一个就自动用它。 */
function pickGroup(actor, requested) {
  const allowed = actor.reports ?? [];
  if (allowed.length === 0) {
    throw new Error(
      `Role "${actor.actor}" is not bound to a report group and cannot publish reports.` +
        "Ask a human to enable a report group for this agent in the pi-box UI (the reports field of the agent file).",
    );
  }
  const trimmed = typeof requested === "string" ? requested.trim() : "";
  if (trimmed) {
    const slug = normalizeGroupSlug(trimmed);
    if (!allowed.includes(slug)) {
      throw new Error(`Report group "${slug}" is not in the allowlist of the current role. Allowed: ${allowed.join(", ")}`);
    }
    return slug;
  }
  if (allowed.length === 1) return allowed[0];
  throw new Error(`The current role is bound to multiple report groups (${allowed.join(", ")}); specify the group parameter when calling`);
}

const text = (value) => ({ output: [{ type: "text", text: value }] });

/**
 * 同时给模型（output 文本）和程序/UI（details 结构化字段）两种形式。
 *
 * 为什么两处都要给：pi 发给模型的只有 output 里的文本，details 只留在本地记录与 UI；
 * 反过来，程序/codemode 脚本读的是 details，光有文本就没法程序化取字段。
 */
const textWithDetails = (value, details) => ({
  output: [{ type: "text", text: value }],
  details,
});

/**
 * 报告的两个链接。
 *
 * - `report_url`：管理页链接（需登录）。始终是这一份报告在报告组里的位置。
 * - `report_public_url`：免认证公开链接。**只有公开组才有**（私有组不给，
 *   否则等于把内网 IP/HASH 的明细泄露出去）。
 *
 * 没配置 PI_BOX_PUBLIC_URL → 两个都返回空字符串：宁可不给链接，也不给一个猜出来的
 * （localhost 链接在别人浏览器里打不开，比空更误导）。
 */
function reportLinks(project, group, stamp, published) {
  const base = publicUrl();
  if (!base) return { report_url: "", report_public_url: "" };
  const query = `project=${encodeURIComponent(project)}&group=${encodeURIComponent(group)}&stamp=${encodeURIComponent(stamp)}`;
  const isPublic = published.visibility === "public" && Boolean(published.publicSlug);
  return {
    report_url: `${base}/reports?${query}`,
    report_public_url: isPublic ? `${base}/r/${published.publicSlug}/${encodeURIComponent(stamp)}` : "",
  };
}

/**
 * 「像不像一个文件路径」：单行、绝对路径、无空白、带扩展名。
 * 正文几乎不可能长这样（多行、含空白），所以这个判据足够把两者分开。
 */
const PATH_LIKE = /^\/[^\s]*\.[A-Za-z0-9]{1,8}$/;

/**
 * content 的两种形态：正文，或者项目内某个文件的绝对路径。
 *
 * 为什么需要路径形态：
 *   完整明细报告动辄几百 KB。让模型逐字复述不但慢（实测 26 万字符要 4~6 分钟、
 *   4 万 output tokens），而且极不可靠 —— 实测 33 次发布只有 5 次内容完整，
 *   其余要么流式连接被掐断（terminated），要么少抄了几百台设备的 <tr> 行却不报错。
 *   服务端直接读文件，是唯一能保证「逐字节一致」的办法。
 *
 * 判定策略（宁可报错，也不要把路径当正文存进去）：
 *   1. 不像路径 → 当正文，行为与从前完全一致
 *   2. 像路径   → 必须解析到项目内的真实普通文件，否则明确报错
 *
 * 路径白名单：realpath 之后必须仍在项目目录之下，
 *   这样 `../` 穿越和「软链指向项目外」都挡得住。
 */
async function resolveContent(project, raw, explicitFormat) {
  const inline = String(raw ?? "");
  const candidate = inline.trim();
  if (!PATH_LIKE.test(candidate)) {
    return { content: inline, format: explicitFormat ?? "md", source: null, formatConflict: false };
  }

  const root = await realpath(await projectRoot(project)).catch(() => projectRoot(project));
  const real = await realpath(resolve(candidate)).catch(() => null);
  if (!real) {
    throw new Error(
      `content looks like a file path, but the file does not exist or is not readable: ${candidate}\n` +
        "To publish raw content, pass the content directly.",
    );
  }
  const info = await stat(real);
  if (!info.isFile()) throw new Error(`Not a regular file: ${candidate}`);
  const rel = relative(root, real);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`Only files inside project "${project}" (under ${root}) can be published; rejected: ${candidate}`);
  }
  if (info.size > MAX_REPORT_BYTES) {
    throw new Error(
      `File ${(info.size / 1024 / 1024).toFixed(1)}MB exceeds the report limit ` +
        `${Math.round(MAX_REPORT_BYTES / 1024 / 1024)}MB`,
    );
  }
  const content = await readFile(real, "utf-8");
  if (!content.trim()) throw new Error(`File content is empty: ${candidate}`);

  // 扩展名是事实：路径模式下一律按扩展名定格式（调用方给的 format 若与之不符，只提示不改判）。
  const ext = real.slice(real.lastIndexOf(".")).toLowerCase();
  const format = ext === ".html" || ext === ".htm" ? "html" : "md";
  return {
    content,
    format,
    source: real,
    formatConflict: Boolean(explicitFormat) && explicitFormat !== format,
  };
}

/** 正文规模摘要：给 agent 一个能自检的硬依据（不再靠「几 KB」这种模糊判断）。 */
function bodyScale(content, format) {
  const bytes = Buffer.byteLength(content, "utf-8");
  // 行数与 wc -l 对齐（只数换行符），方便 agent 用 shell 直接对照。
  const lines = (content.match(/\n/g) ?? []).length;
  const parts = [`${bytes.toLocaleString("en-US")} 字节`, `${lines} 行`];
  if (format === "html") {
    const rows = (content.match(/<tr[\s>]/g) ?? []).length;
    parts.push(`明细行 <tr> ${rows} 个`);
  }
  return parts.join(" / ");
}

/** 统一的错误出口：报告类失败以文本返回（不抛错），模型能读到原因并自我纠正。 */
function guarded(handler) {
  return async (args, api, ctx) => {
    try {
      return await handler(args, api, ctx);
    } catch (error) {
      return text(`Report operation failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
}

function formatTime(iso) {
  if (!iso) return "未知时间";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "未知时间";
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

const ReportPublishTool = defineTool({
  name: "report_publish",
  description:
    "把一份报告发布到报告组。组内每次发布都是独立的新报告（按时间戳保存），不会覆盖历史报告。" +
    "markdown 直接写正文即可；html 必须是单文件自包含（内联 js/css/图片，禁止引用 CDN 或外链图片）。" +
    "content 可以是正文，也可以是项目内某个文件的绝对路径（服务端直接读取该文件，不经过模型上下文）—— " +
    "几百 KB 的完整明细报告请优先用路径，避免逐字转述造成内容残缺。" +
    "返回里带 report_url（需登录的管理页链接）与 report_public_url（仅公开组才有的免认证链接，可直接分享）。" +
    `单份上限 ${Math.round(MAX_REPORT_BYTES / 1024 / 1024)}MB。` +
    "需要当前 agent 已绑定报告组才能使用；只绑定一个组时可以省略 group 参数。",
  parameters: obj({
    content: str({
      description:
        "报告正文（markdown 或完整 html），或项目内文件的绝对路径（服务端直接读取该文件，不经过模型上下文）",
    }),
    title: opt(str({ description: "报告标题，缺省用发布时间" })),
    format: opt(
      union([lit("md"), lit("html")], { description: "报告格式，默认 md" }),
    ),
    group: opt(str({ description: "报告组 slug；只绑定一个组时可省略" })),
  }),
  replay: "unsafe",
  execute: guarded(async (args, api, ctx) => {
    const actor = await actorOf(api, ctx);
    const group = pickGroup(actor, args.group);
    const resolved = await resolveContent(actor.project, args.content, args.format);
    const published = await publishReport(actor.project, group, {
      agent: actor.actor,
      title: args.title,
      format: resolved.format,
      content: resolved.content,
    });
    const [{ group: summary, reports }, groups] = await Promise.all([
      listReports(actor.project, group),
      listGroups(actor.project),
    ]);
    const meta = groups.find((item) => item.slug === group);
    const position = reports.findIndex((item) => item.stamp === published.stamp) + 1;
    const links = reportLinks(actor.project, group, published.stamp, published);
    const lines = [
      `已发布到报告组「${meta?.name ?? group}」：${published.title}`,
      `编号 ${published.stamp}（组内第 ${position}/${reports.length} 份，共 ${summary.reportCount} 份）`,
    ];
    if (resolved.source) lines.push(`正文来源：文件 ${resolved.source}`);
    lines.push(`正文规模：${bodyScale(resolved.content, resolved.format)}`);
    if (resolved.formatConflict) {
      lines.push(`注意：format 与文件类型不符，已按文件扩展名按 ${resolved.format} 处理`);
    }
    lines.push(
      published.visibility === "public"
        ? "可见性：公开（report_public_url 免登录可访问）"
        : "可见性：仅登录可见（无免认证公开链接）",
      `report_url: ${links.report_url}`,
      `report_public_url: ${links.report_public_url}`,
    );
    return textWithDetails(lines.join("\n"), {
      stamp: published.stamp,
      group,
      project: actor.project,
      title: published.title,
      visibility: published.visibility,
      bytes: published.bytes,
      ...links,
    });
  }),
});

const ReportListTool = defineTool({
  name: "report_list",
  description:
    "列出报告组或组内的报告。不传 group 时列出当前角色绑定的所有报告组（名称、份数、最近一次时间）；" +
    "传 group 时列出该组的报告清单（编号、标题、发布者、时间）。",
  parameters: obj({
    group: opt(str({ description: "报告组 slug；省略则列出所有绑定的组" })),
  }),
  replay: "safe",
  execute: guarded(async (args, api, ctx) => {
    const actor = await actorOf(api, ctx);
    const allowed = actor.reports ?? [];
    if (allowed.length === 0) {
      return text(`当前角色「${actor.actor}」还没有绑定任何报告组。`);
    }
    const group = pickGroup(actor, args.group);
    if (typeof args.group !== "string" || !args.group.trim()) {
      const groups = await listGroups(actor.project);
      const mine = groups.filter((item) => allowed.includes(item.slug));
      if (mine.length === 0) return text("绑定的报告组都还不存在（可能已被删除）。");
      return text(
        mine
          .map(
            (item) =>
              `- ${item.name}（${item.slug}）：${item.reportCount} 份` +
              `${item.lastReportAt ? `，最近 ${formatTime(item.lastReportAt)}` : "，还没有报告"}` +
              `，${item.visibility === "public" ? "公开" : "私有"}`,
          )
          .join("\n"),
      );
    }
    const { group: summary, reports } = await listReports(actor.project, group);
    if (reports.length === 0) return text(`报告组「${summary.name}」还没有任何报告。`);
    return text(
      [
        `报告组「${summary.name}」（${reports.length} 份，${summary.visibility === "public" ? "公开" : "私有"}）`,
        ...reports.map(
          (item) => `- ${item.stamp}  ${item.title}  · ${item.agent || "未知"} · ${formatTime(item.createdAt)}`,
        ),
      ].join("\n"),
    );
  }),
});

const ReportReadTool = defineTool({
  name: "report_read",
  description: "读取某一份报告的正文。需要 group（除非只绑定了一个组）与报告编号 stamp。",
  parameters: obj({
    stamp: str({ description: "报告编号，形如 20261112-140000" }),
    group: opt(str({ description: "报告组 slug；只绑定一个组时可省略" })),
  }),
  replay: "safe",
  execute: guarded(async (args, api, ctx) => {
    const actor = await actorOf(api, ctx);
    const group = pickGroup(actor, args.group);
    const detail = await readReport(actor.project, group, args.stamp);
    const content = detail.report.content;
    const clipped = content.length > READ_CLAMP ? `${content.slice(0, READ_CLAMP)}\n\n…（已截断，共 ${content.length} 字符）` : content;
    return text(
      [
        `# ${detail.report.title}`,
        `报告组：${detail.group.name} · 发布者：${detail.report.agent || "未知"} · ${formatTime(detail.report.createdAt)}`,
        `位置：第 ${detail.nav.index}/${detail.nav.total} 份`,
        "",
        clipped,
      ].join("\n"),
    );
  }),
});

const ReportDeleteTool = defineTool({
  name: "report_delete",
  description: "删除某一份报告。只能删自己发布的报告（别人发布的会拒绝）；删整个报告组只能在界面上操作。",
  parameters: obj({
    stamp: str({ description: "报告编号，形如 20261112-140000" }),
    group: opt(str({ description: "报告组 slug；只绑定一个组时可省略" })),
  }),
  replay: "unsafe",
  execute: guarded(async (args, api, ctx) => {
    const actor = await actorOf(api, ctx);
    const group = pickGroup(actor, args.group);
    const removed = await deleteReport(actor.project, group, args.stamp, { agent: actor.actor });
    return text(`已删除报告「${removed.title}」（${removed.stamp}）。`);
  }),
});

export const ReportExtension = defineExtension({
  name: "pi-box-reports",
  tools: [ReportPublishTool, ReportListTool, ReportReadTool, ReportDeleteTool],
});

/** 工具名清单（供 configure 时按需 remove / 诊断）。 */
export const REPORT_TOOL_NAMES = ["report_publish", "report_list", "report_read", "report_delete"];