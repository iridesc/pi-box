// 项目物理删除（ADR 0004 / spec #39）：待销毁记账、影响面预检、离线物理清理、归属判定收口。
//
// 领域语义（GLOSSARY「项目删除（硬删除）」「孤儿会话」）：
// - 删除项目 = 项目目录与其下全部会话历史一并物理销毁，不可恢复、不提供恢复入口；
// - 执行通道 = 在线记账（先写待销毁记录，再删目录）+ 离线窗口 SQL 清理（维护窗口内清库并摘账）；
// - 不变式 = 目录被删 ⇒ 库里一定有一条可追溯且最终会被执行的待清理记录。
//   记账写入失败时调用方不得删目录；清理必须幂等，成功后摘除对应记录。
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { AgentDoc } from "@earendil-works/pi-durable";
import { DATA_DIR, projectCwd } from "./paths.mjs";
import { PendingDestroyDoc, snapshotConfigDoc, writeSingletonDoc } from "./config-docs.mjs";
import { releaseConversationSandboxes } from "./runtime-guard.mjs";
import { releaseProxyRoutesForConversations } from "./proxy-tools.mjs";
import { isDegraded } from "./resilience.mjs";
import { listProjects } from "./agents.mjs";
import { ConversationMeta } from "./conversation-meta.mjs";
import { scanAllConversations } from "./conversation-scan.mjs";

// 待销毁清单：durable 文档 PendingDestroyDoc（原 DATA_DIR/pending-destroy.json，票 #528）。

/** 读取待销毁记录；文档无值时按空处理。 */
export async function loadPendingDestroy() {
  const raw = await snapshotConfigDoc(PendingDestroyDoc);
  return Array.isArray(raw?.records) ? raw.records : [];
}

/** 写待销毁记录（票 #528 导出：restartRuntime 在 Harness 重建后回写摘账结果）。 */
export async function savePendingDestroy(records) {
  await writeSingletonDoc(PendingDestroyDoc, { version: 1, records });
}

/**
 * 记账：把单条会话标记为待销毁（ADR 0016 / 票 #184：先记账后隐藏，写失败必须抛出，
 * 由调用方中止删除、会话保持可见）。幂等：同一会话重复记账替换旧记录，不产生重复条目。
 * 记录形状 { kind: "conversation", conversationId, recordedAt }——与项目记录（{ project, cwd,
 * conversationIds, recordedAt }）共用同一账本文件，靠 kind 区分清理路径。
 */
export async function markConversationDestroyed({ conversationId }) {
  const id = Number(conversationId);
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new Error(`Invalid conversationId: must be a positive integer (got ${String(conversationId)})`);
  }
  const records = (await loadPendingDestroy()).filter(
    (record) => !(record?.kind === "conversation" && Number(record.conversationId) === id),
  );
  const record = { kind: "conversation", conversationId: id, recordedAt: new Date().toISOString() };
  records.push(record);
  await savePendingDestroy(records);
  // 票 #610 AC-10 保底回收：会话被删即回收其申请的全部代理路由
  //（记账成功 = 对用户侧已删除；内存路由表同步清理，不依赖后续维护窗口）。
  releaseProxyRoutesForConversations([id]);
  return { conversationId: id, recordedAt: record.recordedAt };
}

/** 测试 seam（AC-5）：判断某会话是否已被记入待销毁账本（含项目记录里的会话 id）。 */
export async function isConversationPendingDestroy(conversationId) {
  const state = await pendingDestroyState();
  return state.conversationIds.has(Number(conversationId));
}

/** 记账：把项目标记为待销毁（先记账、后删目录；写失败必须抛出，由调用方中止删除）。 */
export async function markProjectDestroyed({ project, conversationIds }) {
  const records = (await loadPendingDestroy()).filter((record) => record.project !== project);
  records.push({
    project,
    cwd: projectCwd(project),
    conversationIds: [...new Set(conversationIds.map(Number))],
    recordedAt: new Date().toISOString(),
  });
  await savePendingDestroy(records);
  return records;
}

/** 待销毁账本快照：供五处归属判定（快照 / 主会话确保 / 角色会话 / 配置同步 / 定时任务找主会话）过滤。 */
export async function pendingDestroyState() {
  const records = await loadPendingDestroy();
  return {
    records,
    projects: new Set(records.map((record) => record.project)),
    // 会话级待销毁记录（kind: "conversation"）与项目记录里的会话 id 都进入隐藏集合：
    // 快照 / 详情 / 列表按此过滤（ADR 0016：记账成功即对用户侧不可见）。
    conversationIds: new Set(records.flatMap((record) => (
      record?.kind === "conversation" && record.conversationId != null
        ? [Number(record.conversationId)]
        : (record?.conversationIds ?? []).map(Number)
    ))),
  };
}

/**
 * 归属判定过滤（AC-10）：返回排除原因，null 表示不排除。
 * - 账里的会话 id → "pending-destroy"（已标记待销毁，等离线清理）；
 * - 会话元数据的项目名指向已不存在的项目 → "orphan"（孤儿会话，GLOSSARY 术语）。
 * 判定不依赖工作目录路径：meta 缺失（历史数据）时返回 null，由调用方回退 cwd 判定。
 */
export function exclusionReason(conversationId, meta, existingProjects, state) {
  if (state?.conversationIds?.has(Number(conversationId))) return "pending-destroy";
  const project = meta?.project;
  if (typeof project === "string" && project !== "" && !existingProjects.has(project)) return "orphan";
  return null;
}

/** 某项目当前有效的会话 id 清单（meta.project 命中；无 meta 的历史主会话回退 cwd 命中）。 */
export async function collectProjectConversationIds(harness, context, projectName) {
  const cwd = projectCwd(projectName);
  const [state, projects] = [await pendingDestroyState(), await listProjects()];
  const existing = new Set(projects);
  const items = await scanAllConversations(harness, context);
  const ids = [];
  for (const record of items) {
    if (exclusionReason(record.id, null, existing, state)) continue;
    if (isDegraded(record.id)) continue; // 降级会话不读它的文档（会把 durable 会话再打 failed）
    const meta = await harness.snapshot(ConversationMeta, record.id, context);
    if (exclusionReason(record.id, meta, existing, state)) continue;
    const agent = await harness.snapshot(AgentDoc, record.id, context);
    const byMeta = meta?.project === projectName;
    const byLegacyCwd = !meta?.project && agent?.cwd === cwd;
    if (byMeta || byLegacyCwd) ids.push(Number(record.id));
  }
  return ids;
}

/** 目录递归体积（字节）；目录不存在返回 0。 */
export async function dirFootprintBytes(cwd) {
  let entries;
  try {
    entries = await readdir(cwd, { withFileTypes: true });
  } catch {
    return 0;
  }
  let total = 0;
  for (const entry of entries) {
    const path = join(cwd, entry.name);
    try {
      if (entry.isDirectory()) total += await dirFootprintBytes(path);
      else if (entry.isFile()) total += (await stat(path)).size;
    } catch {
      // 判据：枚举与 stat 之间条目被并发删除（竞态）→ 该项不计入体积。
    }
  }
  return total;
}

function placeholders(count) {
  return new Array(count).fill("?").join(",");
}

/**
 * 离线物理清理：按待销毁记录删除会话及其 tasks / documents / entries / submissions。
 * 只应在 Harness 关闭后调用（维护窗口，runtime.restartRuntime 编排）；清理幂等——
 * 记录里的会话已不在库中时照常摘账，重复执行不报错、不重复删除。
 *
 * 票 #528：账本在 durable 文档里，Harness 关闭期间不可用——records 由调用方
 * 在关库**前**读出传入；本函数只做 SQL 清理，不碰账本。摘账（savePendingDestroy
 * 失败记录）由调用方在重建后依据 result.ledgerUpdated / result.failedRecords 完成。
 */
export async function cleanDestroyedProjects(records) {
  const result = {
    at: new Date().toISOString(),
    projects: 0,
    conversations: 0,
    entries: 0,
    submissions: 0,
    documents: 0,
    tasks: 0,
    details: [],
    error: null,
    /** 库是否打开成功（true 才允许摘账回写；false 时账本保持原样，下次重试）。 */
    ledgerUpdated: false,
    /** 清理失败的记录（库打开成功时应以它整份回写账本）。 */
    failedRecords: [],
  };
  if (records.length === 0) return result;

  const dbPath = join(DATA_DIR, "session.sqlite");
  const failed = [];
  let db;
  let dbOpened = false;
  try {
    db = new DatabaseSync(dbPath);
    db.exec("PRAGMA busy_timeout = 8000");
    dbOpened = true;
    for (const record of records) {
      try {
        const outcome = cleanOneRecord(db, record);
        result.projects += 1;
        result.conversations += outcome.conversations;
        result.entries += outcome.entries;
        result.submissions += outcome.submissions;
        result.documents += outcome.documents;
        result.tasks += outcome.tasks;
        result.details.push({ project: record.project, ...outcome });
      } catch (error) {
        // 单条失败不拖垮整批：保留该记录，下次维护窗口重试（幂等）。
        failed.push(record);
        result.error = `Failed to clean up project ${record.project}: ${error instanceof Error ? error.message : String(error)}`;
      }
    }
  } catch (error) {
    result.error = error instanceof Error ? error.message : String(error);
  } finally {
    try {
      db?.close();
    } catch {
      // 判据：db 可能从未打开成功；关闭失败不改变已记录的 result。
    }
  }

  if (dbOpened) {
    // 库打开成功 → 调用方以 failedRecords 回写账本（只保留失败记录）；
    // 打开失败保持账本原样，下次重试。
    result.ledgerUpdated = true;
    result.failedRecords = failed;
  }
  return result;
}

function cleanOneRecord(db, record) {
  // 会话级待销毁记录（ADR 0016）：零连带清理——只删该会话自身与它自己的数据。
  if (record?.kind === "conversation") {
    return deleteConversationRowsFromDb(db, record.conversationId);
  }
  return deleteConversationsFromDb(db, record.conversationIds ?? []);
}

/**
 * 单条会话的零连带物理销毁（ADR 0016 / 票 #184 AC-6）：只删该会话自己的
 * tasks（tasks.conversation_id 指向它）/ documents（conversation scope，含 revisions）/
 * entries / submissions。不触碰属主任务（owner_task）与同属主任务下的兄弟会话——
 * 删 A 不得连带丢 B；主会话（owner_task_id 为 NULL）与角色会话一视同仁。
 * 幂等：会话已不在库中时照常返回 0。只应在 Harness 关闭后调用（维护窗口）。
 */
function deleteConversationRowsFromDb(db, conversationId) {
  const id = Number(conversationId);
  const outcome = { conversations: 0, entries: 0, submissions: 0, documents: 0, tasks: 0 };
  if (!Number.isSafeInteger(id) || id <= 0) return outcome;
  const taskIds = db.prepare("SELECT id FROM tasks WHERE conversation_id = ?").all(id).map((row) => Number(row.id));
  const documentIds = db
    .prepare("SELECT id FROM documents WHERE scope_kind = 'conversation' AND owner_id = ?")
    .all(id)
    .map((row) => Number(row.id));
  db.exec("BEGIN");
  try {
    if (documentIds.length > 0) {
      const docClause = placeholders(documentIds.length);
      db.prepare(`DELETE FROM document_revisions WHERE document_id IN (${docClause})`).run(...documentIds);
      outcome.documents = Number(db.prepare(`DELETE FROM documents WHERE id IN (${docClause})`).run(...documentIds).changes ?? 0);
    }
    outcome.entries = Number(db.prepare("DELETE FROM entries WHERE conversation_id = ?").run(id).changes ?? 0);
    outcome.submissions = Number(db.prepare("DELETE FROM submissions WHERE conversation_id = ?").run(id).changes ?? 0);
    outcome.conversations = Number(db.prepare("DELETE FROM conversations WHERE id = ?").run(id).changes ?? 0);
    if (taskIds.length > 0) {
      const taskClause = placeholders(taskIds.length);
      outcome.tasks = Number(db.prepare(`DELETE FROM tasks WHERE id IN (${taskClause})`).run(...taskIds).changes ?? 0);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  // 会话被销毁了，它的一次性沙箱也一并回收（即发即忘，不阻塞清理主流程）。
  releaseConversationSandboxes([id]);
  // 票 #610 AC-10：物理销毁同步回收该会话的代理路由（覆盖项目/孤儿清理等未经记账入口的删除）。
  releaseProxyRoutesForConversations([id]);
  return outcome;
}

/**
 * 离线删除一批会话及其关联的 tasks / documents / entries / submissions（单事务）。
 * 待销毁账本清理（cleanDestroyedProjects）与人工孤儿清理（cleanOrphanConversations，票 #42）共用。
 * 只应在 Harness 关闭后调用；幂等：会话已不在库中时照常返回 0。
 */
function deleteConversationsFromDb(db, ledgerIds) {
  const seedIds = [...new Set((ledgerIds ?? []).map(Number))];
  let conversationIds = seedIds;
  let taskIds = [];
  if (conversationIds.length > 0) {
    // 这些会话的属主任务（Anchor/Reporter 等）与属主任务名下的其它会话一起删，避免悬挂。
    taskIds = db
      .prepare(`SELECT DISTINCT owner_task_id AS id FROM conversations WHERE id IN (${placeholders(conversationIds.length)}) AND owner_task_id IS NOT NULL`)
      .all(...conversationIds)
      .map((row) => Number(row.id));
    if (taskIds.length > 0) {
      const siblings = db
        .prepare(`SELECT id FROM conversations WHERE owner_task_id IN (${placeholders(taskIds.length)})`)
        .all(...taskIds)
        .map((row) => Number(row.id));
      conversationIds = [...new Set([...conversationIds, ...siblings])];
    }
  }

  const documentIds = [];
  const docFilter = [];
  const docParams = [];
  if (conversationIds.length > 0) {
    docFilter.push(`(scope_kind = 'conversation' AND owner_id IN (${placeholders(conversationIds.length)}))`);
    docParams.push(...conversationIds);
  }
  if (taskIds.length > 0) {
    docFilter.push(`(scope_kind = 'task' AND owner_id IN (${placeholders(taskIds.length)}))`);
    docParams.push(...taskIds);
  }
  if (docFilter.length > 0) {
    documentIds.push(...db.prepare(`SELECT id FROM documents WHERE ${docFilter.join(" OR ")}`).all(...docParams).map((row) => row.id));
  }

  const outcome = { conversations: 0, entries: 0, submissions: 0, documents: 0, tasks: 0 };
  db.exec("BEGIN");
  try {
    if (documentIds.length > 0) {
      db.prepare(`DELETE FROM document_revisions WHERE document_id IN (${placeholders(documentIds.length)})`).run(...documentIds);
      outcome.documents = Number(db.prepare(`DELETE FROM documents WHERE id IN (${placeholders(documentIds.length)})`).run(...documentIds).changes ?? 0);
    }
    if (conversationIds.length > 0) {
      const convClause = placeholders(conversationIds.length);
      outcome.entries = Number(db.prepare(`DELETE FROM entries WHERE conversation_id IN (${convClause})`).run(...conversationIds).changes ?? 0);
      outcome.submissions = Number(db.prepare(`DELETE FROM submissions WHERE conversation_id IN (${convClause})`).run(...conversationIds).changes ?? 0);
      outcome.conversations = Number(db.prepare(`DELETE FROM conversations WHERE id IN (${convClause})`).run(...conversationIds).changes ?? 0);
    }
    if (taskIds.length > 0) {
      outcome.tasks = Number(db.prepare(`DELETE FROM tasks WHERE id IN (${placeholders(taskIds.length)})`).run(...taskIds).changes ?? 0);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  // 会话被删了，它们的一次性沙箱也一并回收（即发即忘，不阻塞删除主流程）。
  releaseConversationSandboxes(conversationIds);
  // 票 #610 AC-10：物理销毁同步回收这批会话的代理路由。
  releaseProxyRoutesForConversations(conversationIds);
  return outcome;
}

// ── 孤儿会话的人工确认清理入口（票 #42 / spec #39）────────────────────────
// 孤儿会话（GLOSSARY）：会话元数据中的项目名指向已不存在项目的会话。
// 判定是纯在线的，不删任何数据（AC-5：不做启动自动对账删库）；
// 删除只由人工确认触发，走维护窗口的离线 SQL 清理（runtime.restartRuntime 编排）。

/** 列出全部孤儿会话（按会话元数据的项目名判定，与 listProjects 对照）。
 *  复用 #41 的 exclusionReason：已标记待销毁（账本里）的会话不算孤儿——
 *  它们属于项目删除链路，由离线清理器按账本摘除，不应出现在人工清理列表里。 */
export async function collectOrphanConversations(harness, context) {
  const existing = new Set(await listProjects());
  const state = await pendingDestroyState();
  const items = await scanAllConversations(harness, context);
  const orphans = [];
  for (const record of items) {
    const meta = await harness.snapshot(ConversationMeta, record.id, context);
    if (exclusionReason(record.id, meta, existing, state) !== "orphan") continue;
    orphans.push({
      conversationId: Number(record.id),
      project: meta.project,
      actorType: meta.actorType ?? null,
      actorName: meta.actorName ?? null,
      title: meta.title ?? null,
    });
  }
  return orphans;
}

/**
 * 统计一批会话的历史条目数与占用体积（字节）——只读 SQLite 查询，在线可用（WAL 允许并发读）。
 * 库不存在/查询失败时返回空 Map（列表接口降级为 0，不阻断展示）。
 */
export async function statOrphanConversations(conversationIds) {
  const result = new Map();
  const ids = [...new Set((conversationIds ?? []).map(Number))].filter((id) => Number.isInteger(id) && id > 0);
  if (ids.length === 0) return result;
  let db;
  try {
    db = new DatabaseSync(join(DATA_DIR, "session.sqlite"), { readOnly: true });
    const rows = db
      .prepare(`SELECT conversation_id, COUNT(*) AS entries, COALESCE(SUM(LENGTH(record)), 0) AS bytes FROM entries WHERE conversation_id IN (${placeholders(ids.length)}) GROUP BY conversation_id`)
      .all(...ids);
    for (const row of rows) {
      result.set(Number(row.conversation_id), { entries: Number(row.entries), bytes: Number(row.bytes) });
    }
  } catch {
    // 判据：库不存在（从未有过会话）/查询失败 → 降级为空 Map，
    // 列表接口展示 0，不阻断展示。
  } finally {
    try {
      db?.close();
    } catch {
      // 判据：兜底关闭——close 失败不影响已返回的统计结果。
    }
  }
  return result;
}

/**
 * AC-6：找出目标会话中仍有未结束任务的（“忙”）：
 * - 会话本身持有活任务（inspect 的活任务记录指向它）；
 * - 会话被活任务拥有（Anchor/Reporter 等属主任务仍在跑）。
 * 返回忙的目标 id 列表；调用方据此拒绝删除这些目标，不影响其他目标。
 */
export async function findBusyConversationIds(harness, context, targetIds) {
  const targets = new Set((targetIds ?? []).map(Number));
  if (targets.size === 0) return [];
  const inspection = await harness.inspect(context);
  const liveTasks = inspection?.tasks ?? [];
  const busyConversationIds = new Set();
  const liveTaskIds = new Set();
  for (const item of liveTasks) {
    const record = item?.record ?? item;
    if (record?.conversationId != null) busyConversationIds.add(Number(record.conversationId));
    if (record?.id != null) liveTaskIds.add(Number(record.id));
  }
  const busy = [];
  const items = await scanAllConversations(harness, context);
  for (const record of items) {
    const id = Number(record.id);
    if (!targets.has(id)) continue;
    if (busyConversationIds.has(id)) {
      busy.push(id);
      continue;
    }
    if (record.owner != null && liveTaskIds.has(Number(record.owner))) busy.push(id);
  }
  return busy;
}

/**
 * 人工确认后的孤儿会话离线清理（票 #42）：只应在维护窗口（Harness 已关闭）内调用；幂等。
 * 入口校验（必须携带具体会话标识、仅限孤儿会话、忙目标拒绝）在 routes 层，这里只执行删除。
 */
export async function cleanOrphanConversations(conversationIds) {
  const ids = [...new Set((conversationIds ?? []).map(Number))].filter((id) => Number.isInteger(id) && id > 0);
  const result = {
    at: new Date().toISOString(),
    requested: ids.length,
    conversations: 0,
    entries: 0,
    submissions: 0,
    documents: 0,
    tasks: 0,
    error: null,
  };
  if (ids.length === 0) return result;
  let db;
  try {
    db = new DatabaseSync(join(DATA_DIR, "session.sqlite"));
    db.exec("PRAGMA busy_timeout = 8000");
    Object.assign(result, deleteConversationsFromDb(db, ids));
  } catch (error) {
    result.error = error instanceof Error ? error.message : String(error);
  } finally {
    try {
      db?.close();
    } catch {
      // 判据：兜底关闭——close 失败不影响已记录的 result（error 字段已带真实原因）。
    }
  }
  return result;
}