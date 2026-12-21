// HTTP 路由（6 个 extraRoutes）
import { mkdir, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join, resolve, sep } from "node:path";
import { AgentDoc, configure } from "@earendil-works/pi-durable";
// 票 #176：提示词只读接口用平台自己的回放口径（pi-ai transcript replay），不另造拼接规则。
import { getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import { readBody, loadConfig, saveConfig, enabledModelIds, loadMcpConfig, loadMcpConfigCached, saveMcpConfig, loadPrefs, savePrefs, APP_ICON_EXTS, APP_ICON_MIME, mergeSourceModelLimits, dropSourceModelLimits } from "./io.mjs";
import { limitGainedKeys } from "./model-gate.mjs";
import { scanSkills, setSkillEnabled, installSkill, removeSkill, skillUsage, resolveSkills, projectSkillsDir, USER_SKILLS_DIR, BUILTIN_SKILLS_DIR } from "./skills.mjs";
import { PROJECTS_DIR, DATA_DIR, META_PROJECT, WEB_DIR, projectCwd } from "./paths.mjs";
import { refreshProvider, currentModel, testProviderConnection, testCustomProviderConnection } from "./model.mjs";
import { PROVIDER_LIST, getAllProviderModels, validateSourceEntry, isBuiltinProvider, apiKeyEnvName, CUSTOM_API_LIST } from "./providers.mjs";
// 票 #205：/api/settings 的 retry 读写校验复用票 #203 的单一事实源。
import { parseMaxRetries, maxRetriesFromConfig } from "./retry-backoff.mjs";
import { canonicalAgentPath, normalizeAgentPath } from "./agent-paths.mjs";
import { listProjects, listAgents, listAgentTree, listAgentCatalog, loadAssistant, saveAgentWithRollback, planAgentDeletion, deleteAgentSubtree, saveAssistantFile, renameAssistant, assistantInstructions, resolveAgentModel, resolveAgentTools, resolveAssistantTools, validateAgentConfig, validateModelRef, toolCatalog, mcpCatalog, ensureSkillReadTool, loadProjectIcon, saveProjectIcon, setAssistantIcon, setAgentIcon, normalizeIcon, normalizeSessionMode, normalizeCompactionInput, DEFAULT_COMPACTION, compactionForModel, META_ASSISTANT_REQUIRED_TOOLS } from "./agents.mjs";
import { conversationContextSummary, queryConversationSummaries, createRoleConversation, renameAgentReferences, syncAfterConfigChange, syncAllConfig, modelGateOf } from "./harness.mjs";
import { ConversationMeta, setConversationMeta } from "./extension.mjs";
import { invalidateStaticCache, staticCacheStats } from "./snapshot-cache.mjs";
import { mcpConfigCacheStats } from "./mcp-config-cache.mjs";
import { validatePublicMcpConfig } from "./mcp-bridge.mjs";
import { deleteSchedule, listSchedules, loadScheduleStore, triggerSchedule, upsertSchedule, findSchedulesPointingToConversation, disableSchedules } from "./schedules.mjs";
import { readLogTail, scheduleLogDir, scheduleLogRoot } from "./schedule-log.mjs";
import { harness as runtimeHarness, context as runtimeContext, mcpBridge as runtimeMcpBridge, clearRecoveryFailure, getMaintenance, getRecoveryState, isMaintenance, restartRuntime } from "./runtime.mjs";
import { clearDegraded, getDegraded, isDegraded, listDegraded, markDegraded, repairGuidance, requestRecovery } from "./resilience.mjs";
import { backupDatabase, listBackups, loadBackupConfig, normalizeBackupConfig, openBackup, saveBackupConfig } from "./backup.mjs";
import { cleanupStatus, pruneAllLogs, saveCleanupConfig } from "./cleanup.mjs";
import { collectOrphanConversations, collectProjectConversationIds, dirFootprintBytes, findBusyConversationIds, isConversationPendingDestroy, markConversationDestroyed, markProjectDestroyed, statOrphanConversations } from "./project-destroy.mjs";
import { scanAllConversations } from "./conversation-scan.mjs";
import { createProjectDir, deleteProjectPath, listDirectory, readFilePreview, renameProjectPath, resolveProjectPath, sendProjectFile, uploadProjectFile } from "./files.mjs";
import { buildAttachmentContent, deleteAttachment, readAttachment, saveAttachment } from "./attachments.mjs";
import { forgetSteer, steeringQueueOf, trackSteer } from "./steering-queue.mjs";
import { DEFAULT_IMAGE_LIMITS, detectImageMime, prepareImageBlocks } from "./image-slices.mjs";
import {
  createGroup as createReportGroup,
  deleteGroup as deleteReportGroup,
  deleteReport as deleteReportItem,
  listGroups as listReportGroups,
  listReports as listReportItems,
  loadGroupMeta as loadReportGroup,
  readReport as readReportItem,
  scanSensitive as scanReportSensitive,
  setGroupVisibility as setReportVisibility,
  updateGroup as updateReportGroup,
} from "./reports.mjs";
import { sendReportContent } from "./report-pages.mjs";
import { guardCompression } from "./compress.mjs";
import {
  DETAIL_MAX_BYTES,
  DETAIL_MAX_ENTRIES,
  detailPage,
  entryBytes,
  isTurnStart,
  parseDetailCursor,
  selectNewer,
  selectOlder,
  selectTail,
} from "./conversation-detail.mjs";

const NAME_RE = /^[a-zA-Z0-9_-]+$/;
const AGENT_NAME_RE = /^[\p{L}\p{N}_-]+$/u;

// ── 自定义品牌图标（浏览器标签页 icon）存储 ───────────────────────────────
const BRANDING_DIR = join(DATA_DIR, "branding");
const ICON_MAX_BYTES = 512 * 1024;
// dataURL 的 MIME → 落盘扩展名（只允许位图与 SVG）
const ICON_MIME_EXT = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/webp": "webp",
  "image/svg+xml": "svg",
  "image/x-icon": "ico",
  "image/vnd.microsoft.icon": "ico",
};

const sleep = (ms) => new Promise((resolve) => { const t = setTimeout(resolve, ms); t.unref?.(); });

function sendJson(res, status, payload) {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(payload));
}

/** 解析 query string（extraRoutes 是精确路径匹配，参数只能走 query）。 */
function queryOf(req) {
  return new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`).searchParams;
}

/** 文件接口统一错误出口：fileError 带 status，其余按 500 处理。 */
function sendFileError(res, error) {
  if (res.headersSent || res.writableEnded || res.destroyed) {
    res.destroy();
    return;
  }
  const byCode = { EACCES: 403, EPERM: 403, ENOENT: 404, ENOTDIR: 404, EISDIR: 400, ENOSPC: 507 };
  const status = Number(error?.status) || byCode[error?.code] || 500;
  sendJson(res, status, { error: error?.message ?? String(error) });
}

/** 静态资源（vendor 目录）直出，带长缓存。 */
async function sendVendor(res, file, contentType) {
  try {
    const body = await readFile(join(WEB_DIR, "vendor", file));
    res.writeHead(200, { "Content-Type": contentType, "Cache-Control": "public, max-age=604800" });
    res.end(body);
  } catch {
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("not found");
  }
}

/** 删除 branding 目录下除 keep 之外的所有图标文件 */
async function clearBrandingIcons(keep) {
  for (const ext of APP_ICON_EXTS) {
    if (ext === keep) continue;
    await unlink(join(BRANDING_DIR, `icon.${ext}`)).catch(() => {});
  }
}

/** 基于 dataURL 保存自定义图标，返回新的 appIcon 偏好。 */
async function saveBrandingIcon(dataUrl) {
  const match = /^data:([^;,]+);base64,([A-Za-z0-9+/=\s]+)$/.exec(String(dataUrl ?? "").trim());
  if (!match) throw Object.assign(new Error("图标格式不正确，需要 base64 编码的 dataURL"), { status: 400 });
  const ext = ICON_MIME_EXT[match[1].toLowerCase()];
  if (!ext) throw Object.assign(new Error(`不支持的图标类型：${match[1]}（支持 png / jpeg / webp / svg / ico）`), { status: 400 });
  const data = Buffer.from(match[2], "base64");
  if (data.length === 0) throw Object.assign(new Error("图标内容为空"), { status: 400 });
  if (data.length > ICON_MAX_BYTES) throw Object.assign(new Error("图标不能超过 512KB"), { status: 413 });
  await mkdir(BRANDING_DIR, { recursive: true });
  await clearBrandingIcons(ext);
  await writeFile(join(BRANDING_DIR, `icon.${ext}`), data);
  const prefs = await loadPrefs();
  const saved = await savePrefs({ ...prefs, appIcon: { type: "upload", ext, version: Date.now() } });
  return saved.appIcon;
}

// pi-durable 1.10 移除了 Conversation.viewState()，历史改由 Conversation.entries() 分页读取。
// 会话详情改为尾部优先分页 + 向更早翻页 + 向更新增量（ADR 0006），旧的一次性全量语义直接下线。
const CONVERSATION_SCAN_PAGE = 500;
// 删除影响面统计（/api/projects/delete-impact）用它翻到末尾数条目数：这是内部统计，不下发历史。
const CONVERSATION_ENTRY_PAGE = 5000;
const CONVERSATION_ENTRY_MAX = 50000;

/** 读一页 durable 原始条目，映射成只含窗口定位需要的字段（id 为数字，供游标/字节比较）。 */
function rawEntry(entry) {
  return { id: Number(entry.id), kind: entry.kind, data: entry.data, model: entry.model };
}

/**
 * 会话详情的一页（ADR 0006）：
 * - 默认：从最新往回读，按尾部闸门（条数 ≤200 且体量 ≤512KB，必含最后一个完整对话轮次）切一批；
 * - before=<游标>：读游标之前的一批，时间正序；
 * - after=<游标>：读游标之后的新增，时间正序。
 *
 * 只读「一次请求」所需的那一段：尾部用 descending 读，够闸门就停，不把整段历史拉出来。
 */
export async function loadConversationDetail(harness, id, context, query = {}) {
  const conversation = await harness.conversation(id, context);
  if (!conversation) return undefined;
  const { before = null, after = null } = query;
  if (after !== null) {
    // 向更新增量：锚点之后（minEntryId 含），时间正序。只读到「锚点 + 条数闸门
    // 再多一条」为止（+2：锚点条目本身占一条；多读的一条用来判定 hasMore 是否
    // 准确 —— 读到的新增多于闸门容量时 selectNewer 才能报「还有新增没取完」），
    // 不把锚点之后的历史全拉出来。
    const items = await readAscending(conversation, { minEntryId: after }, context, DETAIL_MAX_ENTRIES + 2);
    return pageOfEntries(id, items.filter((entry) => entry.id > after), { after });
  }
  if (before !== null) {
    // 向更早翻页：从锚点往回倒序读「一页」的有界窗口（票 #68 F-2：不再从会话
    // 最早一条扫起），反转成正序后交给 selectOlder 切批；再用一条探针确认窗口之外
    // 还有没有更早的条目（hasOlder 由事实决定，不靠窗口猜）。
    const newestFirst = await readOlderWindow(conversation, context, before);
    const windowOldest = newestFirst.length > 0 ? newestFirst[newestFirst.length - 1].id : null;
    const hasOlderOutside = windowOldest !== null
      ? await hasEntryBefore(conversation, windowOldest, context)
      : false;
    return pageOfEntries(id, newestFirst.reverse(), { before }, { hasOlderOutside });
  }
  // 默认尾部：从最新往回读，直到够闸门（也把最后一个完整轮次的起点纳入）。
  // 窗口按降序读；再确认「窗口之外还有没有更早的条目」——hasOlder 由全量事实决定，不靠窗口猜。
  const newestFirst = await readTailWindow(conversation, context, id);
  const windowOldest = newestFirst.length > 0 ? newestFirst[newestFirst.length - 1].id : null;
  const hasOlderOutside = windowOldest !== null
    ? await hasEntryBefore(conversation, windowOldest, context)
    : false;
  return pageOfEntries(id, newestFirst.reverse(), {}, { hasOlderOutside });
}

/**
 * 升序读窗口内的条目（after 方向用）。limit 限制最多读多少条（读够就停，
 * 不把窗口之外的历史拉出来）；不传 limit 则读到尽头。
 */
async function readAscending(conversation, query, context, limit = Infinity) {
  const out = [];
  let cursor;
  do {
    const page = await conversation.entries({ order: "ascending", ...query }, CONVERSATION_SCAN_PAGE, cursor, context);
    for (const entry of page.items) out.push(rawEntry(entry));
    cursor = page.next;
    if (out.length >= limit) break;
  } while (cursor);
  return out.slice(0, limit);
}

/**
 * 向更早翻页的有界窗口（票 #68 F-2）：从锚点（maxEntryId = before - 1，严格更早）
 * 往回倒序读，读到条数够一页（selectOlder 最多用 DETAIL_MAX_ENTRIES 条）就停，
 * 不把锚点之前的整段历史扫一遍。返回按 ID 降序（调用方反转成正序）。
 */
async function readOlderWindow(conversation, context, before) {
  const out = [];
  let cursor;
  do {
    const page = await conversation.entries({ order: "descending", maxEntryId: before - 1 }, CONVERSATION_SCAN_PAGE, cursor, context);
    for (const entry of page.items) out.push(rawEntry(entry));
    cursor = page.next;
  } while (cursor && out.length < DETAIL_MAX_ENTRIES);
  return out.slice(0, DETAIL_MAX_ENTRIES);
}

/**
 * 从最新往回读：读到「条数够了、体量跨过上限、且最后一个完整轮次的起点已纳入」就停。
 * 返回按 ID 降序的一条窗口（调用方再反转成升序），不把整段历史拉出来。
 */
async function readTailWindow(conversation, context, conversationId) {
  const out = [];
  let cursor;
  let total = 0;
  let sawTurnStart = false;
  do {
    const page = await conversation.entries({ order: "descending" }, CONVERSATION_SCAN_PAGE, cursor, context);
    for (const raw of page.items) {
      const entry = rawEntry(raw);
      out.push(entry);
      total += entryBytes(entry, conversationId);
      if (isTurnStart(entry)) sawTurnStart = true;
      // 闸门：条数够了或体量已跨过上限，且轮次起点已在窗口内 —— 再往前的条目由 selectTail 丢弃。
      if ((out.length >= DETAIL_MAX_ENTRIES || total > DETAIL_MAX_BYTES) && sawTurnStart) return out;
    }
    cursor = page.next;
  } while (cursor);
  return out;
}

/** 窗口之外还有没有更早的条目（只读一条探针，不把历史全拉出来）。 */
async function hasEntryBefore(conversation, entryId, context) {
  const page = await conversation.entries({ order: "ascending", maxEntryId: entryId - 1 }, 1, undefined, context);
  return page.items.some((entry) => Number(entry.id) < entryId);
}

/**
 * 纯函数：把条目集合按游标/默认尾部切成响应页。
 * entries 必须按 ID 升序；hasOlderOutside 表示「entries 之外（更早处）还有条目」。
 */
export function pageOfEntries(conversationId, entries, query = {}, { hasOlderOutside = false } = {}) {
  const { before = null, after = null } = query;
  if (after !== null) {
    const { selected, hasMore } = selectNewer(entries, after, { conversationId: String(conversationId) });
    // 向更新增量：「还有新增没取完」用独立字段 hasMore 表达（票 #68 F-4）；
    // hasOlder 严格只表示「还有更早内容」，增量响应里为 false。
    return { id: String(conversationId), ...detailPage(conversationId, selected), hasMore };
  }
  if (before !== null) {
    const { selected, hasOlder, olderBefore } = selectOlder(entries, before, { conversationId });
    // 窗口只读到一页上限：hasOlder 合并窗口内事实与窗口外探针，不靠窗口猜。
    const more = hasOlder || hasOlderOutside;
    return {
      id: String(conversationId),
      ...detailPage(conversationId, selected, {
        hasOlder: more,
        olderBefore: more ? (olderBefore ?? selected[0]?.id ?? null) : null,
      }),
    };
  }
  const { selected, hasOlder, olderBefore } = selectTail(entries, { conversationId });
  const more = hasOlder || hasOlderOutside;
  return {
    id: String(conversationId),
    ...detailPage(conversationId, selected, {
      hasOlder: more,
      olderBefore: more ? (olderBefore ?? selected[0]?.id ?? null) : null,
    }),
  };
}

export function buildExtraRoutes(harnessArg, contextArg, mcpBridgeArg) {
  // 生产环境由 index.mjs 传入运行时代理（数据清理会在同进程内重建 Harness，代理始终指向新实例）；
  // 未传入时回退到代理，测试可注入替身。
  const harness = harnessArg ?? runtimeHarness;
  const context = contextArg ?? runtimeContext;
  const mcpBridge = mcpBridgeArg ?? runtimeMcpBridge;
  // 响应压缩装在 guardErrors 内侧、guardMaintenance 外侧：先判维护窗口（503 也是 JSON，
  // 一样可以压），再给 handler 的响应装上 gzip；抛错的 500 由 guardErrors 自己写，不经压缩层。
  return guardErrors(guardMaintenance(guardCompression({
    // 浏览器标签页图标（index.html 里的 <link rel="icon"> 指向这里）。
    "/favicon.svg": {
      method: "GET",
      async handler(req, res) {
        try {
          const body = await readFile(join(WEB_DIR, "favicon.svg"));
          res.writeHead(200, { "Content-Type": "image/svg+xml", "Cache-Control": "public, max-age=86400" });
          res.end(body);
        } catch {
          res.writeHead(404);
          res.end("not found");
        }
      },
    },
    // 会话详情：尾部优先分页 + 向更早翻页 + 向更新增量（ADR 0006）。旧的一次性全量语义下线。
    "/api/conversation": {
      method: "GET",
      async handler(req, res) {
        const url = new URL(req.url, `http://${req.headers.host}`);
        const id = url.searchParams.get("id");
        const conversation = id ? await harness.conversation(id, context) : undefined;
        // ADR 0016（票 #184 AC-3）：已记账待销毁的会话对用户侧即「不存在」（无恢复入口）；
        // 物理销毁延后到下一个空闲维护窗口，但详情接口立即拒绝。
        const pendingDestroy = id != null && (await isConversationPendingDestroy(Number(id)));
        if (!conversation || pendingDestroy) {
          res.writeHead(404, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: "会话不存在" }));
        }
        const { before, after } = parseDetailCursor(url.searchParams);
        const detail = await loadConversationDetail(harness, id, context, { before, after });
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        res.end(JSON.stringify(detail));
      },
    },
    // 快照静态块缓存观测（票 #57 AC-1）：命中/未命中/失效次数与 TTL。
    "/api/snapshot-stats": {
      method: "GET",
      async handler(req, res) {
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        res.end(JSON.stringify(staticCacheStats()));
      },
    },
    // MCP 配置读缓存观测（票 #129 AC-1）：命中/未命中/失效/读盘次数与 TTL。
    "/api/mcp-stats": {
      method: "GET",
      async handler(req, res) {
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        res.end(JSON.stringify(mcpConfigCacheStats()));
      },
    },
    // 上下文占用：会话顶部的「上下文 xx%」和压缩按钮靠它。
    "/api/context": {
      method: "GET",
      async handler(req, res) {
        const url = new URL(req.url, `http://${req.headers.host}`);
        const id = url.searchParams.get("id");
        const conversation = id ? await harness.conversation(id, context) : undefined;
        if (!conversation) {
          res.writeHead(404, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: "会话不存在" }));
        }
        const summary = await conversationContextSummary(harness, conversation);
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        res.end(JSON.stringify(summary));
      },
    },
    // 会话提示词查看（票 #176）：按会话 id 回放当前上下文的系统消息，返回当前生效的
    // 提示词全文与工具清单。全程只读：不写任何会话数据、不触发生成。
    // 回放口径直接用 pi-ai 的 transcript replay（首个全量基线 + 增量补丁，含 null 删除），
    // 与平台发送路径同一套函数，保证接口返回与平台回放结果逐字相同。
    "/api/prompt": {
      method: "GET",
      async handler(req, res) {
        const url = new URL(req.url, `http://${req.headers.host}`);
        const id = url.searchParams.get("id");
        const conversation = id ? await harness.conversation(id, context) : undefined;
        if (!conversation) {
          res.writeHead(404, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: "会话不存在" }));
        }
        const view = await conversation.context(context);
        const messages = view.messages ?? [];
        const prompt = getCurrentSystemPrompt(messages);
        const tools = getCurrentTools(messages).map((tool) => ({
          name: tool.name,
          description: String(tool.description ?? ""),
        }));
        // 会话创建时快照的角色提示词（AgentDoc.instructions）：尚无请求时前端拿它做降级展示（AC-7）。
        const agent = await harness.snapshot(AgentDoc, Number(conversation.id), context).catch(() => undefined);
        const ref = agent?.model;
        sendJson(res, 200, {
          conversationId: String(conversation.id),
          model: ref ? `${ref.provider}/${ref.modelId}` : null,
          prompt,
          tools,
          instructions: agent?.instructions ?? null,
        });
      },
    },
    // 手动压缩：唯一的压缩入口（自动压缩已关）。忙碌时 durable 会排到下一个边界落摘要。
    "/api/compact": {
      method: "POST",
      async handler(req, res) {
        const { conversationId, instructions } = await readBody(req);
        const conversation = conversationId ? await harness.conversation(String(conversationId), context) : undefined;
        if (!conversation) {
          res.writeHead(404, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: "会话不存在" }));
        }
        const focus = typeof instructions === "string" && instructions.trim() ? instructions.trim() : undefined;
        // 上下文本来就比「保留的最近上下文」还短时，压缩不会产出摘要——先说清楚，别让用户点了没反应。
        const summary = await conversationContextSummary(harness, conversation);
        const used = Number.isFinite(summary.tokens?.measured) ? summary.tokens.measured : summary.tokens?.estimated ?? 0;
        const keep = Number(process.env.PI_BOX_COMPACT_KEEP_TOKENS ?? "") > 0 ? Number(process.env.PI_BOX_COMPACT_KEEP_TOKENS) : 8000;
        if (used <= keep) {
          res.writeHead(200, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ ok: true, skipped: `上下文只有 ${Math.round(used)} tokens，比保留窗口（${keep}）还短，没有可压缩的内容` }));
        }
        try {
          const taskId = await conversation.compact(focus, context);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, taskId: String(taskId) }));
        } catch (error) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
        }
      },
    },
    // 发送消息：whenBusy 决定会话忙碌时是排队（followUp）还是插话引导（steer）。
    "/api/send": {
      method: "POST",
      async handler(req, res) {
        // 附件走单独的上传端点先落盘，这里只带路径：请求体不用塞 base64，图片那份
        // 从磁盘读，行为与 read 工具完全一致（同一个 prepareImageBlocks）。
        const { conversationId, content, whenBusy, attachments } = await readBody(req);
        const conversation = conversationId ? await harness.conversation(String(conversationId), context) : undefined;
        if (!conversation) {
          res.writeHead(404, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: "会话不存在" }));
        }
        const text = String(content ?? "");
        let payload = text;
        let entry;
        if (Array.isArray(attachments) && attachments.length > 0) {
          const conversationDoc = await harness.snapshot(AgentDoc, conversation.id, context).catch(() => undefined);
          const cwd = conversationDoc?.cwd;
          if (!cwd) {
            res.writeHead(400, { "Content-Type": "application/json" });
            return res.end(JSON.stringify({ error: "这个会话没有工作目录，无法接收附件" }));
          }
          try {
            const built = await buildAttachmentContent({
              root: cwd,
              text,
              attachments,
              // 用户消息里的图不会像 read 工具那样被自动缩放，所以在这里按保守上限先缩一遍。
              prepare: (input) => prepareImageBlocks({ ...input, limits: DEFAULT_IMAGE_LIMITS }),
            });
            payload = built.content;
            // entry.data 只记路径与尺寸，前端靠它渲染缩略图；base64 不落库。
            entry = { kind: "app.user-attachments", data: { attachments: built.attachments } };
          } catch (error) {
            res.writeHead(error.status ?? 500, { "Content-Type": "application/json" });
            return res.end(JSON.stringify({ error: error.message }));
          }
        }
        if (!text.trim() && !entry) {
          res.writeHead(400, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: "内容为空" }));
        }
        const submission = await conversation.submit(
          {
            type: "input",
            content: payload,
            whenBusy: whenBusy === "steer" ? "steer" : "followUp",
            ...(entry === undefined ? {} : { entry }),
          },
          context,
        );
        submission.wait(context).catch(() => {});
        // 票 #312：steer 提交登记进引导队列视图，供 /api/steering-queue 展示 placed 态
        // （durable inbox 落库后丢掉 mode 标记，内存登记补齐）。
        if (whenBusy === "steer") {
          trackSteer(submission.id, {
            conversationId: Number(conversation.id),
            text: payload,
            ...(entry === undefined ? {} : { attachments: entry.data.attachments }),
          });
        }
        // 票 #149 AC-2/AC-3：人类经「发送消息」入口提交成功 → 打上「人类介入过」标记。
        // 只此一条路径打标；先读后写，已打标则跳过（重复发消息不改首次标记）。
        // 打标失败不影响消息投递，只记日志。
        const numericId = Number(conversation.id);
        const existingMeta = await harness.snapshot(ConversationMeta, numericId, context).catch(() => null);
        if (!existingMeta?.humanIntervened) {
          // 存储层 ownerId 要求 number（同 /api/conversation/rename 的口径）。
          await harness.commit((tx) => setConversationMeta(tx, numericId, { humanIntervened: true }), context)
            .catch((error) => console.error(`[send] 写人类介入标记失败：${error}`));
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, submissionId: String(submission.id) }));
      },
    },
    // 附件上传：请求体就是文件裸流（同 /api/files/upload 的口径）。
    // 落盘到 <项目>/.pi-box/uploads/，文件名由后端生成，前端不能指定路径。
    "/api/attachments/upload": {
      method: "POST",
      async handler(req, res) {
        const params = queryOf(req);
        try {
          // 调用方给 conversationId 而不是项目名：工作目录由会话自己决定，
          // 元项目（没有项目名）也能收附件。
          const conversationId = params.get("conversationId");
          const conversation = conversationId ? await harness.conversation(conversationId, context) : undefined;
          if (!conversation) {
            res.writeHead(404, { "Content-Type": "application/json" });
            return res.end(JSON.stringify({ error: "会话不存在" }));
          }
          const doc = await harness.snapshot(AgentDoc, conversation.id, context).catch(() => undefined);
          if (!doc?.cwd) {
            res.writeHead(400, { "Content-Type": "application/json" });
            return res.end(JSON.stringify({ error: "这个会话没有工作目录" }));
          }
          const saved = await saveAttachment(req, { root: doc.cwd, name: params.get("name") });
          sendJson(res, 200, { ok: true, ...saved });
        } catch (error) {
          res.writeHead(error.status ?? 500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: error.message }));
        }
      },
    },
    // 附件预览：会话记录里的缩略图走这里。按 conversationId 找 cwd，
    // 而不是项目名 —— 元项目没有项目名，但它照样能贴图。
    "/api/attachments/preview": {
      method: "GET",
      async handler(req, res) {
        const params = queryOf(req);
        try {
          const conversation = params.get("conversationId")
            ? await harness.conversation(params.get("conversationId"), context)
            : undefined;
          const doc = conversation ? await harness.snapshot(AgentDoc, conversation.id, context).catch(() => undefined) : undefined;
          if (!doc?.cwd) {
            res.writeHead(404, { "Content-Type": "application/json" });
            return res.end(JSON.stringify({ error: "会话不存在" }));
          }
          const { bytes } = await readAttachment(doc.cwd, params.get("path"));
          const mime = detectImageMime(bytes) ?? "application/octet-stream";
          res.writeHead(200, { "Content-Type": mime, "Cache-Control": "private, max-age=3600" });
          res.end(bytes);
        } catch (error) {
          res.writeHead(error.status ?? 500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: error.message }));
        }
      },
    },
    // 删除附件（发送失败或用户移除 chip 时调用）。
    "/api/attachments/delete": {
      method: "POST",
      async handler(req, res) {
        const { conversationId, path } = await readBody(req);
        try {
          const conversation = conversationId ? await harness.conversation(String(conversationId), context) : undefined;
          const doc = conversation ? await harness.snapshot(AgentDoc, conversation.id, context).catch(() => undefined) : undefined;
          if (!doc?.cwd) {
            res.writeHead(404, { "Content-Type": "application/json" });
            return res.end(JSON.stringify({ error: "会话不存在" }));
          }
          await deleteAttachment(doc.cwd, path);
          sendJson(res, 200, { ok: true });
        } catch (error) {
          res.writeHead(error.status ?? 500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: error.message }));
        }
      },
    },
    // 引导队列只读接口（票 #312 AC-1/AC-2）：按会话返回引导（steer）队列，
    // 按 submissionId 升序（即发送顺序）；会话不存在 → 404。
    "/api/steering-queue": {
      method: "GET",
      async handler(req, res) {
        const params = queryOf(req);
        const conversationId = params.get("conversationId");
        const conversation = conversationId ? await harness.conversation(String(conversationId), context) : undefined;
        if (!conversation) {
          res.writeHead(404, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: "会话不存在" }));
        }
        const queue = await steeringQueueOf(harness, context, Number(conversation.id));
        sendJson(res, 200, { ok: true, queue });
      },
    },
    // 引导撤回接口（票 #312 AC-3）：对 queued 的引导调 durable 撤回；
    // placed → already_placed，不存在 → not_found，已结算 → settled，都不抛 500。
    "/api/steering-queue/abort": {
      method: "POST",
      async handler(req, res) {
        const { conversationId, submissionId } = await readBody(req);
        const id = Number(submissionId);
        if (!Number.isSafeInteger(id) || id <= 0) {
          res.writeHead(400, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: "缺少或非法的 submissionId" }));
        }
        const numericConversationId =
          conversationId == null || conversationId === "" ? undefined : Number(conversationId);
        if (numericConversationId !== undefined && (!Number.isSafeInteger(numericConversationId) || numericConversationId <= 0)) {
          res.writeHead(400, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: "conversationId 无效" }));
        }
        const result = await harness.abortSubmission(id, context, numericConversationId);
        if (result === "aborted") forgetSteer(id);
        sendJson(res, 200, { ok: true, result });
      },
    },
    // 终止会话：中止当前运行（跨后台边界，撤回排队中的输入）。
    "/api/abort": {
      method: "POST",
      async handler(req, res) {
        const { conversationId } = await readBody(req);
        const conversation = conversationId ? await harness.conversation(String(conversationId), context) : undefined;
        if (!conversation) {
          res.writeHead(404, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: "会话不存在" }));
        }
        await conversation.abort(context, { background: true }).catch(() => {});
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      },
    },
    // 重命名会话（只改显示名，不动角色/项目归属）。
    // 历史会话按需查询（票 #167 AC-3 接口契约）：快照/SSE 只带「活跃 + 最近 N 条」，
    // 其余会话由客户端按当前选中 actor 用游标分页拉取。只读，不写任何会话数据。
    "/api/conversations/query": {
      method: "GET",
      async handler(req, res) {
        const url = new URL(req.url, `http://${req.headers.host}`);
        const project = url.searchParams.get("project") || null;
        const actorType = url.searchParams.get("actorType") || null;
        const agentPath = url.searchParams.get("agentPath") || null;
        const cursor = url.searchParams.get("cursor");
        const limit = url.searchParams.get("limit");
        try {
          const result = await queryConversationSummaries(harness, { project, actorType, agentPath, cursor, limit });
          sendJson(res, 200, result);
        } catch (error) {
          sendJson(res, 500, { error: error?.message ?? String(error) });
        }
      },
    },
    "/api/conversation/rename": {
      method: "POST",
      async handler(req, res) {
        const { conversationId, title } = await readBody(req);
        const id = conversationId ? String(conversationId) : undefined;
        const value = String(title ?? "").trim();
        if (!id || !value) {
          res.writeHead(400, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: "缺少 conversationId 或名称" }));
        }
        if (value.length > 120) {
          res.writeHead(400, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: "名称过长（最多 120 字符）" }));
        }
        // 前端拿到的会话 id 是字符串（/api/conversations 返回 String(conv.id)），
        // 但存储层 document 的 owner 必须是 number —— 传字符串会被 pi-durable
        // 的 ownerId() 判为非法直接抛 TypeError。
        const numericId = Number(id);
        if (!Number.isSafeInteger(numericId) || numericId <= 0) {
          res.writeHead(400, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: "conversationId 无效" }));
        }
        const conversation = await harness.conversation(numericId, context);
        // ADR 0016（票 #184 AC-3）：待销毁会话不提供任何写入口（无恢复/复活路径）。
        if (!conversation || (await isConversationPendingDestroy(numericId))) {
          res.writeHead(404, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: "会话不存在" }));
        }
        await harness.commit((tx) => setConversationMeta(tx, numericId, { title: value }), context);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, title: value }));
      },
    },
    // 页面为当前助理或 Agent 新建独立持久会话。
    "/api/role-conversations": {
      method: "POST",
      async handler(req, res) {
        const { project, actorType, actorName } = await readBody(req);
        if (!project || !(await listProjects()).includes(project)) {
          res.writeHead(404, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: "项目不存在" }));
        }
        try {
          const conversationId = await createRoleConversation(harness, project, actorType, actorName);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, conversationId }));
        } catch (error) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: error.message }));
        }
      },
    },
    // 项目级定时任务：定义保存在项目 .pi/schedules.json，到点后提交给项目助理。
    "/api/schedules": {
      methods: ["GET", "POST"],
      async handler(req, res) {
        const url = new URL(req.url, `http://${req.headers.host}`);
        const input = req.method === "GET" ? { project: url.searchParams.get("project") } : await readBody(req);
        if (!input.project || !(await listProjects()).includes(input.project)) {
          res.writeHead(404, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: "项目不存在" }));
        }
        try {
          const result = req.method === "GET"
            ? await listSchedules(input.project)
            : { schedule: await upsertSchedule(input.project, input) };
          if (req.method !== "GET") invalidateStaticCache();
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
        } catch (error) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: error.message }));
        }
      },
    },
    "/api/schedules/delete": {
      method: "POST",
      async handler(req, res) {
        const { project, id } = await readBody(req);
        try {
          await deleteSchedule(project, id);
          invalidateStaticCache();
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
        } catch (error) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: error.message }));
        }
      },
    },
    // 定时任务运行日志：按 runId（历史日志）或 latest（最近一次）读尾部。
    "/api/schedules/logs": {
      method: "GET",
      async handler(req, res) {
        const url = new URL(req.url, `http://${req.headers.host}`);
        const project = url.searchParams.get("project");
        const scheduleId = url.searchParams.get("scheduleId");
        const runId = url.searchParams.get("runId");
        const lines = Math.min(2000, Math.max(20, Number(url.searchParams.get("tail") ?? 300)));
        if (!project || !scheduleId) {
          res.writeHead(400, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: "缺少 project 或 scheduleId" }));
        }
        if (!(await listProjects()).includes(project)) {
          res.writeHead(404, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: "项目不存在" }));
        }
        try {
          // 只允许读该项目 schedule-logs 目录下的文件（runId → runs.logPath 也要做归属校验）。
          const root = resolve(scheduleLogRoot(project));
          const inside = (candidate) => {
            const full = resolve(candidate);
            return full === root || full.startsWith(`${root}${sep}`);
          };
          let target = null;
          if (runId) {
            const store = await loadScheduleStore(project);
            const run = store.runs.find((item) => item.id === runId);
            const candidate = run?.logPath ? String(run.logPath) : null;
            if (candidate && inside(candidate) && !candidate.includes("..")) target = candidate;
          }
          if (!target) {
            const dir = scheduleLogDir(project, scheduleId);
            if (!inside(dir)) {
              res.writeHead(400, { "Content-Type": "application/json" });
              return res.end(JSON.stringify({ error: "scheduleId 不合法" }));
            }
            target = join(dir, "latest.log");
          }
          const result = await readLogTail(target, lines);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ project, scheduleId, runId: runId ?? null, path: target, ...result }));
        } catch (error) {
          const missing = error?.code === "ENOENT";
          res.writeHead(missing ? 404 : 500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: missing ? "还没有运行日志" : error.message }));
        }
      },
    },
    "/api/schedules/run": {
      method: "POST",
      async handler(req, res) {
        const { project, id } = await readBody(req);
        const schedule = (await loadScheduleStore(project)).schedules.find((item) => item.id === id);
        if (!schedule) {
          res.writeHead(404, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: "定时任务不存在" }));
        }
        try {
          const run = await triggerSchedule(harness, context, project, schedule, {
            manual: true,
            occurrenceId: `manual:${randomUUID()}`,
          });
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, run }));
        } catch (error) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: error.message }));
        }
      },
    },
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
        // 票 #112 AC-1：新建项目的主会话同样按助理定义 + 目标模型窗口换算压缩配置（未启用 → 不写）。
        const mainCompaction = compactionForModel(assistant, mainModel);
        const conv = await harness.createConversation(
          {
            ownership: { kind: "ownerless" },
            agent: {
              model: mainModel,
              instructions: await assistantInstructions(name, assistant, agents),
              tools: resolveAssistantTools(assistant.tools, assistant.mcps),
              cwd,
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
          await rename(newCwd, oldCwd).catch(() => {});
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
            await conversation?.abort(context, { background: true }).catch(() => {});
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
    // ── 项目文件：浏览 / 预览 / 下载 / 上传 ────────────────────────────────
    // 全部走 query string（路径参数无法用精确匹配路由）；路径解析与越界校验在 files.mjs。
    "/api/files/list": {
      method: "GET",
      async handler(req, res) {
        const params = queryOf(req);
        try {
          const data = await listDirectory(params.get("project"), params.get("path") ?? "");
          sendJson(res, 200, data);
        } catch (error) {
          sendFileError(res, error);
        }
      },
    },
    "/api/files/read": {
      method: "GET",
      async handler(req, res) {
        const params = queryOf(req);
        try {
          const data = await readFilePreview(params.get("project"), params.get("path") ?? "");
          sendJson(res, 200, data);
        } catch (error) {
          sendFileError(res, error);
        }
      },
    },
    "/api/files/raw": {
      methods: ["GET", "HEAD"],
      async handler(req, res) {
        const params = queryOf(req);
        try {
          const target = await resolveProjectPath(params.get("project"), params.get("path") ?? "");
          await sendProjectFile(req, res, target, { download: params.get("download") === "1" });
        } catch (error) {
          sendFileError(res, error);
        }
      },
    },
    // 上传：请求体就是文件裸流（不用 base64 / multipart），先写隐藏临时文件再 rename。
    "/api/files/upload": {
      method: "POST",
      async handler(req, res) {
        const params = queryOf(req);
        try {
          const data = await uploadProjectFile(req, {
            project: params.get("project"),
            dir: params.get("dir") ?? "",
            name: params.get("name"),
            overwrite: params.get("overwrite") === "1",
          });
          sendJson(res, 200, { ok: true, ...data });
        } catch (error) {
          sendFileError(res, error);
        }
      },
    },
    // 文件删除（文件 / 目录递归）
    "/api/files/delete": {
      method: "POST",
      async handler(req, res) {
        try {
          const { project, path } = await readBody(req);
          sendJson(res, 200, { ok: true, ...(await deleteProjectPath(project, path)) });
        } catch (error) {
          sendFileError(res, error);
        }
      },
    },
    // 新建目录（不支持递归创建，上级必须已存在）
    "/api/files/mkdir": {
      method: "POST",
      async handler(req, res) {
        try {
          const { project, path } = await readBody(req);
          sendJson(res, 200, { ok: true, ...(await createProjectDir(project, path)) });
        } catch (error) {
          sendFileError(res, error);
        }
      },
    },
    // 重命名（同目录内改名，不跨目录移动）
    "/api/files/rename": {
      method: "POST",
      async handler(req, res) {
        try {
          const { project, path, name } = await readBody(req);
          sendJson(res, 200, { ok: true, ...(await renameProjectPath(project, path, name)) });
        } catch (error) {
          sendFileError(res, error);
        }
      },
    },
    // 代码高亮（vendor）：highlight.js common 构建 + github-dark 主题。
    "/vendor/hljs.js": {
      method: "GET",
      async handler(_req, res) {
        await sendVendor(res, "hljs/highlight.min.js", "text/javascript; charset=utf-8");
      },
    },
    "/vendor/hljs.css": {
      method: "GET",
      async handler(_req, res) {
        await sendVendor(res, "hljs/github-dark.min.css", "text/css; charset=utf-8");
      },
    },
    // 来源目录（内置来源全部 + 已保存的自建来源）
    "/api/providers": {
      method: "GET",
      async handler(_req, res) {
        const cfg = await loadConfig();
        const custom = Object.keys(cfg.providers ?? {})
          .filter((id) => !isBuiltinProvider(id))
          .map((id) => {
            const entry = cfg.providers[id];
            return {
              id,
              name: entry.name || id,
              defaultModel: entry.models?.[0]?.id ?? "",
              defaultBaseUrl: entry.baseUrl,
              custom: true,
              api: entry.api,
            };
          });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ providers: [...PROVIDER_LIST, ...custom] }));
      },
    },
    // 某个来源的模型目录：内置来源取 SDK 目录，自建来源返回已定义的模型 id。
    "/api/models": {
      method: "POST",
      async handler(req, res) {
        const { provider } = await readBody(req);
        if (!isBuiltinProvider(provider)) {
          const cfg = await loadConfig();
          const entry = cfg.providers?.[provider];
          if (!entry) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: `未知来源：${provider}` }));
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ provider, models: (entry.models ?? []).map((m) => m.id), source: "source" }));
          return;
        }
        const all = await getAllProviderModels();
        const modelIds = all[provider] ?? [];
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ provider, models: modelIds, source: "provider-catalog" }));
      },
    },
    // 用当前表单或已保存凭证发一个最小真实请求（内置来源与自建来源分流）。
    "/api/settings/test": {
      method: "POST",
      async handler(req, res) {
        const input = await readBody(req);
        const cfg = await loadConfig();
        try {
          let result;
          if (!isBuiltinProvider(input.provider)) {
            // 自建来源：API Key 可空，直接用表单值测（未保存也能测）。
            result = await testCustomProviderConnection({ ...input, id: input.provider });
          } else {
            const saved = cfg.providers?.[input.provider] ?? {};
            result = await testProviderConnection({ ...saved, ...input, apiKey: input.apiKey || saved.apiKey });
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
        } catch (error) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: error.message }));
        }
      },
    },
    // 模型设置：GET 读全部来源；POST 保存一个来源（新建或更新）。
    "/api/settings": {
      methods: ["GET", "POST"],
      async handler(req, res) {
        const cfg = await loadConfig();
        if (req.method === "GET") {
          const sources = Object.entries(cfg.providers ?? {}).map(([id, value]) => ({
            id,
            name: value.name || "",
            builtin: isBuiltinProvider(id),
            baseUrl: value.baseUrl ?? "",
            api: value.api ?? "",
            hasKey: !!value.apiKey,
            keyFromEnv: apiKeyEnvName(value.apiKey),
            models: (value.models ?? []).map((m) => ({
              id: m.id, name: m.name ?? "", reasoning: !!m.reasoning,
              input: m.input ?? ["text"], contextWindow: m.contextWindow, maxTokens: m.maxTokens,
            })),
            enabledModels: enabledModelIds(cfg, id),
            // retry（票 #205 AC-2/AC-4）：读回当前生效的额外重试次数；
            // 未配置/非法值按缺省 8（maxRetriesFromConfig 口径，0 按 0）。
            retry: { maxRetries: maxRetriesFromConfig(cfg, id) },
          }));
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            version: cfg.version ?? 4,
            defaultModel: cfg.defaultModel ?? null,
            currentModel,
            sources,
            catalog: PROVIDER_LIST,
            apis: CUSTOM_API_LIST,
            // 票 #210：并发上限配置 + 每个已配上限模型的实时占用/排队数（闸门账本）。
            modelLimits: cfg.modelLimits ?? {},
            gateStats: Object.fromEntries(Object.keys(cfg.modelLimits ?? {}).map((key) => {
              const snap = modelGateOf(harness)?.gate?.snapshot?.(key);
              return [key, { holders: snap?.holders?.length ?? 0, queued: snap?.queued?.length ?? 0 }];
            })),
          }));
          return;
        }
        const input = await readBody(req);
        const id = String(input.id ?? input.provider ?? "").trim();
        const old = await loadConfig();
        const existing = old.providers?.[id] ?? null;
        // retry（票 #205 AC-1/AC-3）：严格校验——非法（负数/小数/非数字/>100）
        // 返回 400 并说明原因；未传 retry（旧客户端）保留已有配置不抹掉。
        let retryInput;
        if (input.retry !== undefined && input.retry !== null) {
          if (typeof input.retry !== "object" || Array.isArray(input.retry)) {
            res.writeHead(400, { "Content-Type": "application/json" });
            return res.end(JSON.stringify({ error: `providers.${id}.retry 非法：期望对象，收到 ${typeof input.retry}` }));
          }
          retryInput = { ...input.retry };
          if (retryInput.maxRetries !== undefined) {
            try {
              retryInput.maxRetries = parseMaxRetries(retryInput.maxRetries, id);
            } catch (error) {
              res.writeHead(400, { "Content-Type": "application/json" });
              return res.end(JSON.stringify({ error: error.message }));
            }
          }
        }
        let entry;
        try {
          entry = validateSourceEntry(id, input, { existing: existing ? { ...existing, id } : null });
        } catch (error) {
          res.writeHead(400, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: error.message }));
        }
        // 掩码星号 / 空值 = 保留已存 key（前端不回显明文）。
        if (input.apiKey === undefined || input.apiKey === null || input.apiKey === "" || /^\*+$/.test(input.apiKey)) {
          entry.apiKey = existing?.apiKey ?? "";
        }
        // retry（票 #205）：传了就合并写入（合法值已校验），没传保留已有配置。
        if (retryInput !== undefined) {
          entry.retry = { ...(existing?.retry ?? {}), ...retryInput };
          if (Object.keys(entry.retry).length === 0) delete entry.retry;
        }
        const next = {
          version: 4,
          defaultModel: old.defaultModel ?? null,
          providers: { ...(old.providers ?? {}), [id]: entry },
          // 并发上限（票 #210）：按该来源最终可见的模型合并——合法新值写入，
          // 非法/空值不写（=不限），被移除模型的旧条目自动消失。
          modelLimits: mergeSourceModelLimits(
            old.modelLimits,
            id,
            entry.models?.map((m) => m.id) ?? entry.enabledModels ?? [],
            input.modelLimits,
          ),
        };
        // 设为全局默认：模型优先取表单指定，其次该来源第一个可用模型。
        if (input.setDefault) {
          const modelId = String(input.defaultModelId ?? entry.enabledModels?.[0] ?? entry.models?.[0]?.id ?? "");
          if (modelId) next.defaultModel = { provider: id, modelId };
        }
        await saveConfig(next);
        // 票 #218：运行期把并发上限从「未配置」新增为 N 时，已开跑的会话在旧口径下
        // acquire(limit=null) 没有建组记账（AC-9）—— 不补记的话 gateStats 占用不含它们，
        // 新会话会被放行到超过新上限。这里把它们的活跃运行补记入账本（不抢占，只记账）。
        const gained = limitGainedKeys(old.modelLimits, next.modelLimits);
        if (gained.length > 0) {
          const gate = modelGateOf(harness);
          try {
            await gate?.adoptActiveRuns?.(harness, context, gained);
          } catch (error) {
            console.error("[model-gate] 活跃运行补记入账本失败:", error?.message ?? error);
          }
        }
        const newHasKey = await refreshProvider();
        // 按各项目/agent 定义重新解析，而不是把所有会话粗暴覆盖成全局模型。
        await syncAllConfig(harness);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          ok: true, hasKey: newHasKey, id,
          models: entry.models?.map((m) => m.id) ?? entry.enabledModels ?? [],
          baseUrl: entry.baseUrl,
          defaultModel: next.defaultModel, effectiveProvider: currentModel.provider,
        }));
      },
    },
    // 设置全局默认模型（唯一入口）。
    "/api/settings/default": {
      method: "POST",
      async handler(req, res) {
        const { provider, modelId } = await readBody(req);
        const old = await loadConfig();
        if (!old.providers?.[provider]) {
          res.writeHead(400, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: `未配置该来源：${provider}` }));
        }
        const next = { ...old, defaultModel: modelId ? { provider, modelId: String(modelId) } : null };
        await saveConfig(next);
        await refreshProvider();
        await syncAllConfig(harness);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, defaultModel: next.defaultModel, effectiveProvider: currentModel.provider }));
      },
    },
    // 删除某个来源的已保存配置（API Key、模型定义等），不影响其他来源。
    "/api/settings/delete": {
      method: "POST",
      async handler(req, res) {
        const { provider } = await readBody(req);
        const old = await loadConfig();
        if (!old.providers?.[provider]) {
          res.writeHead(404, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: `未配置过来源：${provider}` }));
        }
        const next = { ...old, providers: { ...(old.providers ?? {}) } };
        delete next.providers[provider];
        if (next.defaultModel?.provider === provider) next.defaultModel = null;
        // 票 #210 AC-5：删除来源后，它的并发上限配置不残留。
        next.modelLimits = dropSourceModelLimits(old.modelLimits, provider);
        await saveConfig(next);
        await refreshProvider();
        await syncAllConfig(harness);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, provider, defaultModel: next.defaultModel }));
      },
    },
    // agent 列表 / 保存
    "/api/agents": {
      methods: ["GET", "POST"],
      async handler(req, res) {
        if (req.method === "GET") {
          const url = new URL(req.url, `http://${req.headers.host}`);
          const project = url.searchParams.get("project");
          if (!project) {
            res.writeHead(400);
            res.end(JSON.stringify({ error: "缺少 project 参数" }));
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          // 返回整棵树：每个条目带 path / parentPath / depth / children。
          // 票 #113 AC-2：每个节点带 compaction（文件里声明的压缩字段；未配置时为 {}）。
          // defaults 给出默认值（禁用 / 90 / 80 / 30），供界面展示默认。
          res.end(JSON.stringify({ project, agents: await listAgentTree(project), compactionDefaults: DEFAULT_COMPACTION }));
          return;
        }
        const { project: rawProject, name, oldName, oldPath, path: agentPath, scope = "project", model: m, tools: rawTools, mcps, mcpTools, skills, reports, instructions, icon, sessionMode: rawSessionMode, compaction: rawCompaction } = await readBody(req);
        // 票 #284：旧配置里的 spawnSession 键不再是入参，传了也静默忽略（不报错）。
        // 票 #156：scope=meta 与业务项目走同一套 API，项目固定为元项目。
        const project = scope === "meta" ? META_PROJECT : rawProject;
        // 派发工具由系统按“有无直属 Agent”自动装配（票 #8），不写进角色配置；
        // 旧文件/前端锁定项里带 subagent 时落盘前统一剔除。
        const tools = Array.isArray(rawTools) ? rawTools.filter((toolName) => toolName !== "subagent") : rawTools;
        if (!name || !AGENT_NAME_RE.test(name)) {
          res.writeHead(400);
          res.end(JSON.stringify({ error: "Agent 名只能含中文或其他语言的字母、数字、-、_" }));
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
        if (scope === "project" && !project) {
          res.writeHead(400);
          res.end(JSON.stringify({ error: "项目级 agent 需要 project 参数" }));
          return;
        }
        // 上级必须真实存在：定义 key 的路径是层级的唯一事实来源，写进一个不存在的上级
        // 只会造出孤儿定义（树会标 parentMissing）。新建嵌套 Agent 时当场拒绝。
        // 票 #156：元项目与业务项目同一规则（不再有 scope=meta 禁写特例）。
        if (scope !== "global" && agentPath?.includes("/")) {
          const parentPath = agentPath.slice(0, agentPath.lastIndexOf("/"));
          const tree = await listAgentTree(project);
          const parent = tree.find((node) => node.path === parentPath);
          if (!parent || parent.parentMissing) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: `上级 Agent “${parentPath}”不存在；请先创建它，或选择其它上级` }));
            return;
          }
        }
        if (!instructions?.trim()) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "提示词不能为空" }));
          return;
        }
        try {
          validateModelRef(m);
          resolveAgentTools(tools, [], null, { role: "agent" });
          validateAgentConfig({ tools, mcps, mcpTools, reports, skills, role: "agent" });
          // 会话模式声明（票 #284）：非法取值当场报错并说明合法取值。
          normalizeSessionMode(rawSessionMode);
          // 自动压缩配置（票 #113 AC-1）：开关 + 三个百分比，百分比必须是 1~99 的整数（端点 0/100 拒绝，与解析层同口径）。
          normalizeCompactionInput(rawCompaction);
        } catch (error) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: error.message }));
          return;
        }
        const mcpConfig = await loadMcpConfig();
        const availableMcps = new Set(
          Object.entries(mcpConfig.mcpServers ?? {})
            .filter(([, config]) => config.enabled !== false)
            .map(([mcpName]) => mcpName),
        );
        const invalidMcps = Array.isArray(mcps) ? mcps.filter((mcp) => !availableMcps.has(mcp)) : [];
        if (invalidMcps.length > 0) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: `MCP 不存在或已停用：${invalidMcps.join(", ")}` }));
          return;
        }
        try {
          // skill 必须先解析成功；引用了不存在的定义直接拒绝，避免角色静默失效。
          const { skills: resolvedSkills, missing, invalid } = await resolveSkills(skills, project);
          if (missing.length > 0) {
            throw new Error(`未知 Skill：${missing.join(", ")}（请先在系统设置 → Skills 中上传）`);
          }
          if (invalid.length > 0) {
            throw new Error(`Skill 定义非法：${invalid.map((item) => `${item.name}（${item.error}）`).join("; ")}`);
          }
          ensureSkillReadTool(
            resolveAgentTools(tools, Array.isArray(mcps) ? mcps : [], mcpTools, { role: "agent" }),
            resolvedSkills.length,
          );
          // 报告组绑定：必须是已存在的组，避免 agent 写了拼错的 slug 才发现。
          // 所有校验必须在任何迁移/落盘之前完成，避免失败时留下半提交状态。
          let resolvedReports = null;
          if (Array.isArray(reports)) {
            const known = new Set((await listReportGroups(project)).map((group) => group.slug));
            const unknown = reports.filter((slug) => !known.has(slug));
            if (unknown.length > 0) {
              throw new Error(`报告组不存在：${unknown.join(", ")}（请先在左栏「报告」里创建）`);
            }
            resolvedReports = reports;
          } else if (reports === null) {
            resolvedReports = null;
          }
          // 改名 / 改上级统一走子树迁移：定义文件 + 整个下级目录一起搬家，层级关系不变。
          // 目标已存在时 renameAgentSubtree 直接拒绝，不覆盖既有定义。
          const normalizedIcon = icon === undefined ? undefined : normalizeIcon(icon);
          const sessionMode = normalizeSessionMode(rawSessionMode);
          // 未传 compaction（undefined）= 保留文件里已有的配置（票 #113 AC-3）；显式 null = 清空。
          const compaction = normalizeCompactionInput(rawCompaction);
          // 改名 / 改上级、落盘、会话引用迁移、配置同步与失败回滚统一由 agents 模块负责。
          const file = await saveAgentWithRollback(project, {
            name,
            scope,
            agentPath: agentPath ?? null,
            oldName,
            oldPath,
            fields: {
              model: m,
              // tools 缺失 → 空数组落盘（显式模型：没有就是没有）
              tools: Array.isArray(tools) ? tools : [],
              mcps: Array.isArray(mcps) ? mcps : [],
              mcpTools: Array.isArray(mcpTools) && mcpTools.length > 0 ? mcpTools : null,
              skills: Array.isArray(skills) ? skills : null,
              reports: resolvedReports,
              icon: normalizedIcon,
              sessionMode,
              compaction,
              instructions,
            },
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
    // 助理授权页目录（全局 Agent 库已废除，票 #156：global 恒为空数组）。
    "/api/agents/catalog": {
      method: "GET",
      async handler(req, res) {
        const url = new URL(req.url, `http://${req.headers.host}`);
        const project = url.searchParams.get("project");
        if (!project) {
          res.writeHead(400, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: "缺少 project 参数" }));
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
          res.end(JSON.stringify({ error: "缺少 name" }));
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
              error: `删除被拒绝：子树中存在被锁定的 Agent（locked=true）：${plan.locked.join("、")}。可通过 tools:[] 软停用。`,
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
    // 助理：GET 读 / POST 保存
    "/api/assistant": {
      methods: ["GET", "POST"],
      async handler(req, res) {
        if (req.method === "GET") {
          const url = new URL(req.url, `http://${req.headers.host}`);
          const project = url.searchParams.get("project");
          if (!project) {
            res.writeHead(400);
            res.end(JSON.stringify({ error: "缺少 project 参数" }));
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
        const { project, model: m, tools, mcps, mcpTools, skills, agents, reports, instructions, icon, compaction: rawCompaction } = await readBody(req);
        // 票 #284：spawnSession 已从助理定义删除；残留的 spawnSession / sessionMode 入参静默忽略。
        if (!project) {
          res.writeHead(400);
          res.end(JSON.stringify({ error: "缺少 project" }));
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
          const { skills: resolvedSkills, missing, invalid } = await resolveSkills(skills, project);
          if (missing.length > 0) {
            throw new Error(`未知 Skill：${missing.join(", ")}（请先在系统设置 → Skills 中上传）`);
          }
          if (invalid.length > 0) {
            throw new Error(`Skill 定义非法：${invalid.map((item) => `${item.name}（${item.error}）`).join("; ")}`);
          }
          ensureSkillReadTool(resolveAssistantTools(tools, mcps, mcpTools), resolvedSkills.length);
          // 报告组绑定：助理也能写报告；必须是已存在的组。
          let resolvedReports = null;
          if (Array.isArray(reports)) {
            const known = new Set((await listReportGroups(project)).map((group) => group.slug));
            const unknown = reports.filter((slug) => !known.has(slug));
            if (unknown.length > 0) {
              throw new Error(`报告组不存在：${unknown.join(", ")}（请先在左栏「报告」里创建）`);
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
            // 未传 compaction（undefined）= 保留现有配置（票 #113 AC-3）；显式 null = 清空。
            compaction: normalizeCompactionInput(rawCompaction),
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
            res.end(JSON.stringify({ error: "缺少 project" }));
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
    // ── MCP server 配置（读取 / 增改 / 删除 / 启停） ────────────────────────
    "/api/mcp": {
      methods: ["GET", "POST"],
      async handler(req, res) {
        if (req.method === "GET") {
          // 票 #129 AC-1/AC-2：GET /api/mcp 走 TTL 缓存，TTL 内不重复读盘；
          // POST 写入成功后 saveMcpConfig 会立即失效（AC-3）。
          res.writeHead(200, { "Content-Type": "application/json" });
          return res.end(JSON.stringify(await loadMcpConfigCached()));
        }
        const { name, config, delete: del } = await readBody(req);
        const all = await loadMcpConfig();
        if (del) {
          if (!name) {
            res.writeHead(400); return res.end(JSON.stringify({ error: "缺少 name" }));
          }
          if (!all.mcpServers[name]) {
            res.writeHead(404); return res.end(JSON.stringify({ error: `不存在 MCP server "${name}"` }));
          }
          delete all.mcpServers[name];
          await saveMcpConfig(all);
          await mcpBridge.reload();
          await syncAllConfig(harness);
          return res.end(JSON.stringify({ ok: true, deleted: name }));
        }
        if (!name || !config) {
          res.writeHead(400); return res.end(JSON.stringify({ error: "缺少 name 或 config" }));
        }
        let validated;
        try {
          validated = validatePublicMcpConfig(name, config);
        } catch (error) {
          res.writeHead(400); return res.end(JSON.stringify({ error: error.message }));
        }
        all.mcpServers[name] = validated;
        await saveMcpConfig(all);
        await mcpBridge.reload();
        await syncAllConfig(harness);
        return res.end(JSON.stringify({ ok: true, name, config: validated }));
      },
    },
    // MCP 连接状态：全部配置过的 server + 是否连上 + 失败原因（前端用来显示“配了却连不上”）。
    "/api/mcp/status": {
      method: "GET",
      async handler(req, res) {
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        res.end(JSON.stringify({ servers: await mcpBridge.statusCatalog() }));
      },
    },
    // 手动重连：只重连失败的 server（后台也有定时重连，这里给用户一个即时入口）。
    "/api/mcp/retry": {
      method: "POST",
      async handler(req, res) {
        try {
          const result = await mcpBridge.retryFailed();
          if (result.recovered.length > 0) {
            // 已存在的会话里，agent 的工具集是创建时的快照：刷新一下才能用上恢复的 MCP。
            await syncAllConfig(harness);
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, ...result }));
        } catch (error) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }));
        }
      },
    },
    // MCP 连接测试：使用正式 transport 完成握手并列出工具。
    "/api/mcp/test": {
      method: "POST",
      async handler(req, res) {
        const { name } = await readBody(req);
        if (!name) {
          res.writeHead(404, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ ok: false, error: "缺少 MCP 名称" }));
        }
        try {
          const tools = await mcpBridge.test(name);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, name, tools }));
        } catch (error) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }));
        }
      },
    },
    // ── Skill 库：列表 / 上传 / 删除 / 全局启停 ─────────────────────────────
    "/api/skills": {
      method: "GET",
      async handler(req, res) {
        const url = new URL(req.url, `http://${req.headers.host}`);
        const project = url.searchParams.get("project");
        const skills = await scanSkills({ project, fresh: true });
        const usage = project ? await skillUsage(project) : {};
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          skills: skills.map((skill) => ({ ...skill, usedBy: usage[skill.name] ?? [] })),
          dirs: {
            builtin: BUILTIN_SKILLS_DIR,
            user: USER_SKILLS_DIR,
            project: projectSkillsDir(project),
          },
        }));
      },
    },
    // 上传：{ name?, content, files?: [{path, content}], overwrite? } → 落到用户库
    "/api/skills/upload": {
      method: "POST",
      async handler(req, res) {
        try {
          const skill = await installSkill(await readBody(req));
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, skill }));
        } catch (error) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: error.message }));
        }
      },
    },
    "/api/skills/delete": {
      method: "POST",
      async handler(req, res) {
        const { name } = await readBody(req);
        try {
          await removeSkill(name);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, name }));
        } catch (error) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: error.message }));
        }
      },
    },
    "/api/skills/toggle": {
      method: "POST",
      async handler(req, res) {
        const { name, enabled } = await readBody(req);
        if (!name) {
          res.writeHead(400, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: "缺少 name" }));
        }
        try {
          await setSkillEnabled(name, !!enabled);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, name, enabled: !!enabled }));
        } catch (error) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: error.message }));
        }
      },
    },
    // ── UI 偏好 ─────────────────────────────────────────────────────────
    "/api/prefs": {
      methods: ["GET", "POST"],
      async handler(req, res) {
        if (req.method === "GET") {
          res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
          return res.end(JSON.stringify(await loadPrefs()));
        }
        const incoming = await readBody(req);
        const current = await loadPrefs();
        const saved = await savePrefs({ ...current, ...incoming });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(saved));
      },
    },
    // ── 自定义品牌图标（浏览器标签页 icon） ─────────────────────────────────
    "/api/branding/icon": {
      methods: ["GET", "POST", "DELETE"],
      async handler(req, res) {
        try {
          if (req.method === "GET") {
            const prefs = await loadPrefs();
            const icon = prefs.appIcon;
            if (icon.type === "upload") {
              try {
                const body = await readFile(join(BRANDING_DIR, `icon.${icon.ext}`));
                res.writeHead(200, {
                  "Content-Type": APP_ICON_MIME[icon.ext] ?? "application/octet-stream",
                  "Cache-Control": "public, max-age=31536000, immutable",
                  // 用户上传的 SVG 可能带脚本；以 sandbox CSP 限制，避免被直接打开时执行
                  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
                  "X-Content-Type-Options": "nosniff",
                });
                return res.end(body);
              } catch {
                // 文件缺失时回退到内置图标
              }
            }
            try {
              const body = await readFile(join(WEB_DIR, "favicon.svg"));
              res.writeHead(200, { "Content-Type": "image/svg+xml", "Cache-Control": "no-store" });
              return res.end(body);
            } catch {
              res.writeHead(404);
              return res.end("not found");
            }
          }
          if (req.method === "DELETE") {
            await clearBrandingIcons(null);
            const prefs = await loadPrefs();
            const saved = await savePrefs({ ...prefs, appIcon: { type: "default" } });
            return sendJson(res, 200, { appIcon: saved.appIcon });
          }
          // POST：上传图标（dataURL），容量按 base64 膨胀预留余量
          const body = await readBody(req, Math.ceil(ICON_MAX_BYTES * 1.4) + 4096);
          const appIcon = await saveBrandingIcon(body.dataUrl);
          return sendJson(res, 200, { appIcon });
        } catch (error) {
          if (error?.code === "PAYLOAD_TOO_LARGE") return sendJson(res, 413, { error: "图标不能超过 512KB" });
          return sendJson(res, error?.status ?? 400, { error: String(error?.message ?? error) });
        }
      },
    },
    // ── 报告组 / 报告 ──────────────────────────────────────────────────
    // 路径固定 + query 传参（extraRoutes 是精确匹配）。所有写操作都只改文件，
    // 可见性切换额外要求先调 /api/reports/sensitive 让人确认（前端负责）。
    "/api/reports/groups": {
      methods: ["GET", "POST"],
      async handler(req, res) {
        try {
          if (req.method === "GET") {
            const project = queryOf(req).get("project");
            return sendJson(res, 200, { groups: await listReportGroups(project) });
          }
          const body = await readBody(req);
          const group = await createReportGroup(body.project, {
            name: body.name,
            slug: body.slug,
            retentionDays: body.retentionDays,
          });
          return sendJson(res, 200, { group });
        } catch (error) {
          return sendJson(res, error?.status ?? 500, { error: String(error?.message ?? error) });
        }
      },
    },
    "/api/reports/group": {
      methods: ["GET", "PATCH", "DELETE"],
      async handler(req, res) {
        try {
          const query = queryOf(req);
          const project = query.get("project");
          const group = query.get("group");
          if (req.method === "GET") {
            const meta = await loadReportGroup(project, group);
            if (!meta) return sendJson(res, 404, { error: `报告组不存在：${group}` });
            return sendJson(res, 200, { group: meta });
          }
          if (req.method === "PATCH") {
            const body = await readBody(req);
            const updated = await updateReportGroup(project, group, {
              name: body.name,
              retentionDays: body.retentionDays,
            });
            return sendJson(res, 200, { group: updated });
          }
          const result = await deleteReportGroup(project, group);
          return sendJson(res, 200, { ok: true, ...result });
        } catch (error) {
          return sendJson(res, error?.status ?? 500, { error: String(error?.message ?? error) });
        }
      },
    },
    "/api/reports/visibility": {
      method: "POST",
      async handler(req, res) {
        try {
          const body = await readBody(req);
          const group = await setReportVisibility(body.project, body.group, body.visibility);
          return sendJson(res, 200, { group });
        } catch (error) {
          return sendJson(res, error?.status ?? 500, { error: String(error?.message ?? error) });
        }
      },
    },
    "/api/reports/sensitive": {
      method: "GET",
      async handler(req, res) {
        try {
          const query = queryOf(req);
          const report = await scanReportSensitive(query.get("project"), query.get("group"));
          return sendJson(res, 200, report);
        } catch (error) {
          return sendJson(res, error?.status ?? 500, { error: String(error?.message ?? error) });
        }
      },
    },
    "/api/reports/items": {
      method: "GET",
      async handler(req, res) {
        try {
          const query = queryOf(req);
          const payload = await listReportItems(query.get("project"), query.get("group"));
          return sendJson(res, 200, payload);
        } catch (error) {
          return sendJson(res, error?.status ?? 500, { error: String(error?.message ?? error) });
        }
      },
    },
    "/api/reports/item": {
      methods: ["GET", "DELETE"],
      async handler(req, res) {
        try {
          const query = queryOf(req);
          const project = query.get("project");
          const group = query.get("group");
          const stamp = query.get("stamp");
          if (req.method === "GET") {
            // 不传 stamp 时取最新一份，阅读页只需要一次请求。
            let target = stamp;
            if (!target) {
              const listed = await listReportItems(project, group);
              target = listed.reports[0]?.stamp ?? null;
              if (!target) throw Object.assign(new Error("这个报告组还没有任何报告"), { status: 404 });
            }
            return sendJson(res, 200, await readReportItem(project, group, target));
          }
          return sendJson(res, 200, await deleteReportItem(project, group, stamp));
        } catch (error) {
          return sendJson(res, error?.status ?? 500, { error: String(error?.message ?? error) });
        }
      },
    },
    "/api/reports/content": {
      method: "GET",
      async handler(req, res) {
        try {
          const query = queryOf(req);
          await sendReportContent(res, {
            project: query.get("project"),
            group: query.get("group"),
            stamp: query.get("stamp"),
            method: req.method,
          });
        } catch (error) {
          return sendJson(res, error?.status ?? 500, { error: String(error?.message ?? error) });
        }
      },
    },
    // ── 会话级故障隔离（票 #75 / ADR 0010）─────────────────────────────
    // 降级会话列表；带 ?id= 时单独查询一个降级会话（降级会话可被单独查询）。
    // 附可执行的修复指引（备份位置 + 会话隔离入口）。
    "/api/degraded": {
      method: "GET",
      async handler(req, res) {
        const url = new URL(req.url, `http://${req.headers.host}`);
        const id = url.searchParams.get("id");
        if (id !== null && id !== "") {
          const record = getDegraded(id);
          if (!record) {
            res.writeHead(404, { "Content-Type": "application/json" });
            return res.end(JSON.stringify({ error: `会话 #${id} 不是降级会话` }));
          }
          res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
          return res.end(JSON.stringify({ degraded: record, repair: repairGuidance({ conversationId: id }) }));
        }
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        res.end(JSON.stringify({
          degradedConversations: listDegraded(),
          repair: repairGuidance(),
          recovery: getRecoveryState(),
        }));
      },
    },
    // 人工隔离入口（会话隔离入口）：把一个会话标成降级（isolated），确认后由运维修数据。
    "/api/degraded/isolate": {
      method: "POST",
      async handler(req, res) {
        const input = await readBody(req);
        const id = input?.id;
        if (id === undefined || id === null || String(id).trim() === "") {
          res.writeHead(400, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: "缺少要隔离的会话 id" }));
        }
        const record = await markDegraded(String(id), input?.reason ?? "人工隔离", { isolated: true });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, degraded: record, repair: repairGuidance({ conversationId: record.id }) }));
      },
    },
    // 重新检查降级会话：现在能读（数据已修复 / 隔离已解除）→ 自动回到正常会话列表。
    "/api/degraded/recheck": {
      method: "POST",
      async handler(req, res) {
        const input = await readBody(req);
        const wanted = input?.id === undefined || input?.id === null ? null : String(input.id);
        const ids = wanted === null ? listDegraded().map((item) => item.id) : [wanted];
        const results = [];
        for (const id of ids) {
          const record = getDegraded(id);
          if (!record) {
            results.push({ id, ok: true, degraded: false });
            continue;
          }
          try {
            await harness.snapshot(AgentDoc, Number(id), context);
            await clearDegraded(id);
            results.push({ id, ok: true, degraded: false });
          } catch (error) {
            // 仍读不出来：维持降级，并把 durable 会话（已被这一下打 failed）重建一次。
            await markDegraded(id, error, { project: record.project, isolated: record.isolated });
            results.push({ id, ok: false, degraded: true, error: error?.message ?? String(error) });
            await requestRecovery({ reason: "degraded-recheck", conversationId: id });
            break;
          }
        }
        // 全部通过（修复成功）：把之前的恢复失败记录也清掉。
        if (results.length > 0 && results.every((item) => item.ok !== false)) clearRecoveryFailure();
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          ok: results.every((item) => item.ok !== false),
          results,
          degradedConversations: listDegraded(),
          recovery: getRecoveryState(),
        }));
      },
    },
    // ── 会话库备份（票 #75 AC-4）──────────────────────────────────────
    // GET：配置 + 备份列表 + 上次执行；POST：立即备份一份（在线备份语义）。
    "/api/backups": {
      methods: ["GET", "POST"],
      async handler(req, res) {
        if (req.method === "GET") {
          const config = await loadBackupConfig();
          res.writeHead(200, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ config, backups: await listBackups(), backupDir: repairGuidance().backupDir }));
        }
        try {
          const record = await backupDatabase();
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, backup: record, backups: await listBackups() }));
        } catch (error) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: error?.message ?? String(error) }));
        }
      },
    },
    // 备份配置：可配时间（autoBackupAt）与保留期（retentionDays）。
    "/api/backups/config": {
      methods: ["GET", "POST"],
      async handler(req, res) {
        if (req.method === "GET") {
          res.writeHead(200, { "Content-Type": "application/json" });
          return res.end(JSON.stringify(await loadBackupConfig()));
        }
        const input = await readBody(req);
        const config = await saveBackupConfig(normalizeBackupConfig(input));
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, config }));
      },
    },
    // 打开一份备份校验它可用（可列出且可打开）：GET /api/backups/open?name=...
    "/api/backups/open": {
      method: "GET",
      async handler(req, res) {
        const url = new URL(req.url, `http://${req.headers.host}`);
        const name = url.searchParams.get("name") ?? "";
        try {
          const detail = await openBackup(name);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(detail));
        } catch (error) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: error?.message ?? String(error) }));
        }
      },
    },
    // ── 系统信息（容器 / workspace / 凭据总览） ───────────────────────────────
    // ── 数据清理 ────────────────────────────────────────────────────────
    // 体积 / 配置 / 上次执行结果；维护进行中也能查（前端据此显示进度）。
    "/api/cleanup/status": {
      method: "GET",
      async handler(req, res) {
        try {
          const status = await cleanupStatus();
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ...status, maintenance: getMaintenance() }));
        } catch (error) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: error.message }));
        }
      },
    },
    "/api/cleanup/config": {
      method: "POST",
      async handler(req, res) {
        const input = await readBody(req);
        try {
          const config = await saveCleanupConfig(input);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, config }));
        } catch (error) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: error.message }));
        }
      },
    },
    // 在线清理定时任务日志文件（不中断服务）。
    "/api/cleanup/logs": {
      method: "POST",
      async handler(req, res) {
        try {
          const result = await pruneAllLogs();
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, result }));
        } catch (error) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: error.message }));
        }
      },
    },
    // 清理数据库并压缩：会短暂停止后台任务（清理 + VACUUM 需要独占 Storage）。
    "/api/cleanup/database": {
      method: "POST",
      async handler(req, res) {
        const input = await readBody(req);
        try {
          const outcome = await restartRuntime({
            reason: "manual",
            retentionDays: input.retentionDays,
            vacuum: input.vacuum,
          });
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, ...outcome }));
        } catch (error) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: error.message }));
        }
      },
    },
    // 孤儿会话列表（票 #42）：会话元数据中的项目名指向不存在项目的会话，按项目分组。
    // 只展示不删除（AC-5：系统不做启动自动对账删库；删除只由人工确认触发）。
    "/api/cleanup/orphans": {
      methods: ["GET", "POST"],
      async handler(req, res) {
        if (req.method === "GET") {
          try {
            const orphans = await collectOrphanConversations(harness, context);
            const stats = await statOrphanConversations(orphans.map((item) => item.conversationId));
            const byProject = new Map();
            for (const item of orphans) {
              const group = byProject.get(item.project) ?? { project: item.project, conversations: 0, entries: 0, bytes: 0, conversationIds: [] };
              const stat = stats.get(item.conversationId) ?? { entries: 0, bytes: 0 };
              group.conversations += 1;
              group.entries += stat.entries;
              group.bytes += stat.bytes;
              group.conversationIds.push(item.conversationId);
              byProject.set(item.project, group);
            }
            sendJson(res, 200, {
              ok: true,
              orphans: [...byProject.values()],
              total: { projects: byProject.size, conversations: orphans.length },
            });
          } catch (error) {
            sendJson(res, error?.status ?? 500, { error: error?.message ?? String(error) });
          }
          return;
        }
        // POST：人工确认后的清理。AC-2：必须携带被选中的具体会话标识，
        // 不接受“清空全部”这类无条件入参；AC-6：仍有未结束任务的目标拒绝删除。
        const input = await readBody(req);
        const rawIds = Array.isArray(input?.conversationIds) ? input.conversationIds : [];
        const ids = [...new Set(rawIds.map((id) => Number(id)))];
        if (ids.length === 0 || ids.some((id) => !Number.isInteger(id) || id <= 0)) {
          return sendJson(res, 400, { error: "必须携带要清理的具体会话标识（至少勾选一个孤儿会话），不支持无条件清空" });
        }
        try {
          const orphans = await collectOrphanConversations(harness, context);
          const orphanSet = new Set(orphans.map((item) => item.conversationId));
          const unknown = ids.filter((id) => !orphanSet.has(id));
          if (unknown.length > 0) {
            return sendJson(res, 400, { error: `以下会话不是孤儿会话，拒绝清理：${unknown.join(", ")}` });
          }
          // 票 #186 AC-4：清理类动作不再连带中止——平台有未结束任务时不执行清理
          //（旧路径 restartRuntime 会 abort 所有运行中任务），改为拒绝并提示空闲后重试。
          const inspection = await harness.inspect(context);
          const liveTasks = inspection?.tasks ?? [];
          const busySubmissions = (inspection?.submissions ?? []).filter(
            (item) => item.status === "queued" || item.status === "placed",
          );
          if (liveTasks.length > 0 || busySubmissions.length > 0) {
            return sendJson(res, 409, {
              error: "平台仍有未结束的任务，孤儿清理不执行；请等空闲后稍后再试",
              rejected: ids.map((conversationId) => ({ conversationId, reason: "平台有任务正在运行，等空闲后重试" })),
            });
          }
          const busy = await findBusyConversationIds(harness, context, ids);
          const deletable = ids.filter((id) => !busy.includes(id));
          const rejected = busy.map((conversationId) => ({ conversationId, reason: "仍有未结束的任务" }));
          if (deletable.length === 0) {
            return sendJson(res, 409, { error: "目标会话仍有未结束的任务，已拒绝清理", rejected });
          }
          // AC-3：走既有维护通道（停调度 → 中止任务 → 关 Harness → 离线 SQL 删除 → 重建）；
          // 清理失败时 restartRuntime 的 finally 仍会重新拉起服务。
          const outcome = await restartRuntime({ reason: "orphan-cleanup", orphanConversationIds: deletable });
          sendJson(res, 200, {
            ok: true,
            deleted: deletable.length,
            rejected,
            result: outcome.orphanConversations,
            durationMs: outcome.durationMs,
          });
        } catch (error) {
          sendJson(res, error?.status ?? 500, { error: error?.message ?? String(error) });
        }
      },
    },
    // 单会话删除（ADR 0016 / 票 #184，修订票 #122 的执行通道）：
    // 「在线记账 + 立刻隐藏」——只写一条持久化、幂等、可追溯的待销毁记录，成功后该会话
    // 立刻从状态快照 / 会话详情 / 会话列表消失（无恢复入口）。不进入维护窗口、不中止任何
    // 任务、不触发全局保留期清理与 VACUUM；物理销毁由下一个空闲维护窗口的离线清理器
    // 执行（零连带：不删同属主任务的兄弟会话）。
    // 主会话不做特殊处理（ownerless 主会话同样可删）；忙碌拒绝只看目标会话自身（不自动 abort）。
    "/api/conversation/delete": {
      method: "POST",
      async handler(req, res) {
        const input = await readBody(req);
        // 只接受正整数的会话标识（JSON 里可能出现字符串/负数/NaN/缺参）。
        const rawId = input?.conversationId;
        const numericId = typeof rawId === "string" && rawId.trim() !== "" ? Number(rawId) : rawId;
        if (typeof numericId !== "number" || !Number.isSafeInteger(numericId) || numericId <= 0) {
          return sendJson(res, 400, { error: "conversationId 无效：必须为正整数" });
        }
        try {
          // 已记账待销毁的会话对用户侧即「不存在」（AC-3：不提供恢复入口；重复删除也不报错）。
          if (await isConversationPendingDestroy(numericId)) {
            return sendJson(res, 404, { error: `会话不存在：${numericId}` });
          }
          // 库里不存在该会话 → 404（沿用 harness.conversation 存在性口径；主会话/角色会话一视同仁）。
          const conversation = await harness.conversation(numericId, context);
          if (!conversation) {
            return sendJson(res, 404, { error: `会话不存在：${numericId}` });
          }
          // AC-7：忙碌拒绝只看目标会话自身（沿用 findBusyConversationIds 口径）——
          // 不自动 abort，不检查也不影响其它会话的运行状态。
          const busy = await findBusyConversationIds(harness, context, [numericId]);
          if (busy.includes(numericId)) {
            return sendJson(res, 409, {
              error: "目标会话仍有未结束的任务，已拒绝删除",
              rejected: [{ conversationId: numericId, reason: "仍有未结束的任务" }],
            });
          }
          // AC-4：先记账后隐藏——记账写入失败时抛出（→ 500），会话保持可见，
          // 不产生「界面已删、库里无账」的中间态。记账成功后会话即被快照/详情/列表过滤。
          // 票 #187 AC-1：记账前算出「指向该会话 id」的定时任务（运行 home 是被删会话），
          // 记账成功后一并停用；其它定时任务不受影响。
          const pointing = await findSchedulesPointingToConversation(harness, context, numericId);
          const record = await markConversationDestroyed({ conversationId: numericId });
          // 票 #187 AC-4：停用失败不影响删除成功（记账与隐藏是主路径），失败项如实回传。
          const { disabled, failed } = await disableSchedules(pointing[0]?.project, pointing.map((item) => item.id));
          if (disabled.length > 0) invalidateStaticCache(); // 停用清单进快照静态块，立即生效
          // AC-9：回传被记入账本的会话 id 与记账时间，便于界面提示与人工核对；
          // 票 #187 AC-2：同时回传受影响的定时任务清单（id / 名称）。
          sendJson(res, 200, {
            ok: true,
            deleted: 1,
            conversationId: record.conversationId,
            recordedAt: record.recordedAt,
            disabledSchedules: disabled,
            scheduleDisableFailures: failed,
          });
        } catch (error) {
          sendJson(res, error?.status ?? 500, { error: error?.message ?? String(error) });
        }
      },
    },
    "/api/system": {
      method: "GET",
      async handler(req, res) {
        const cfg = await loadConfig();
        const providers = PROVIDER_LIST.map((p) => ({
          id: p.id,
          label: p.name,
          configured: !!cfg.providers?.[p.id]?.apiKey,
        }));
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          container: {
            image: process.env.PI_BOX_IMAGE ?? "localhost/pi-box_pi:latest",
            hostname: process.env.HOSTNAME ?? "—",
            node: process.version,
            platform: `${process.platform}/${process.arch}`,
            uptimeSec: Math.floor(process.uptime()),
            tz: process.env.TZ ?? "UTC",
          },
          paths: {
            workspace: PROJECTS_DIR,
            dataDir: DATA_DIR,
            globalAgents: join(PROJECTS_DIR, ".pi-box", "agents"),
            userSkills: USER_SKILLS_DIR,
            mcp: "/home/agent/.pi/agent/mcp.json",
          },
          providers,
        }));
      },
    },
  })));
}

/** 兜底原因：pi-durable-web 是 `return extra.handler(req, res)`，没有 try/catch。
 *  任一 handler 抛出的异常都会变成 unhandledRejection，Node 默认终止整个进程——
 *  也就是「一个接口写错，所有人被踢下线」。这里统一兜住：单个请求失败就返回 500，
 *  绝不允许单个接口的错误连累整个服务。 */
export function guardErrors(routes) {
  for (const [path, route] of Object.entries(routes)) {
    if (typeof route?.handler !== "function") continue;
    const original = route.handler;
    route.handler = async (req, res) => {
      try {
        return await original(req, res);
      } catch (error) {
        console.error(`[routes] ${path} 处理失败:`, error);
        try {
          if (!res.headersSent) {
            res.writeHead(500, { "Content-Type": "application/json" });
          }
          if (!res.writableEnded) {
            res.end(JSON.stringify({ error: error?.message ?? String(error) }));
          }
        } catch {
          // 响应已断开（客户端提前关闭），忽略
        }
      }
    };
  }
  return routes;
}

/** 维护窗口内（重建 Harness 期间）拒绝其它写/读请求，避免撞上正在关闭的存储。 */
function guardMaintenance(routes) {
  const allow = new Set(["/api/cleanup/status", "/api/cleanup/database", "/api/degraded", "/api/backups", "/api/backups/config"]);
  for (const [path, route] of Object.entries(routes)) {
    if (allow.has(path) || typeof route?.handler !== "function") continue;
    const original = route.handler;
    route.handler = async (req, res) => {
      if (isMaintenance()) {
        res.writeHead(503, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ error: "服务维护中（数据清理中），请稍后重试", maintenance: getMaintenance() }));
      }
      return original(req, res);
    };
  }
  return routes;
}
