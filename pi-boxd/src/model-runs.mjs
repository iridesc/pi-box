// 「模型运行」视图的数据装配（票 #211 / 父 spec #208 / ADR 0015）。
//
// 把当前正在吃模型的各类运行按模型（provider/modelId）分组列出：
//   - session      会话运行：会话有活跃 generation 运行（LiveDoc.run）；
//   - compaction   压缩：取 durable 的压缩状态（LiveDoc.compactions，压缩从不写 run）；
//   - schedule-llm 定时任务 LLM 段：定时任务派生的会话（meta.source === "schedule"）的活跃运行，
//                 运行记录（schedule runs）按 occurrenceId / scheduleId 联进来补任务名与触发时间；
//   - queued       排队等待：闸门账本里的等待者（票 #209 的 queuedSnapshot：位置 + 入队时刻），
//                 已等待时长由前端用 enqueuedAt 现算（服务端不算，避免每秒快照都变化把 SSE 打满）。
//
// 纯逻辑：输入是快照装配好的会话摘要 + 闸门排队快照 + 定时任务运行记录，
// 输出一个可直接进 SSE 快照 dynamic 块的 JSON 形状。不碰文件系统 / durable / 定时器。

/** 运行类型常量（前端按同一组值显示中文标签）。 */
export const MODEL_RUN_TYPES = {
  SESSION: "session",
  COMPACTION: "compaction",
  SCHEDULE_LLM: "schedule-llm",
  QUEUED: "queued",
};

/** 定时任务运行记录的终态状态集合：不在其中的状态视为在跑（submitted → 终态回写）。 */
const TERMINAL_RUN_STATUSES = new Set(["completed", "failed", "aborted", "skipped-running"]);

/** 运行记录是否仍处于活跃（非终态）阶段。 */
export function scheduleRunActive(run) {
  if (!run || typeof run.status !== "string") return false;
  return !TERMINAL_RUN_STATUSES.has(run.status);
}

/** 空形状（维护态快照 / 无数据时用；前端按同一形状渲染空态）。 */
export function emptyModelRuns() {
  return { groups: [], totals: { groups: 0, runs: 0, queued: 0 } };
}

function groupFor(groups, key) {
  let group = groups.get(key);
  if (!group) {
    const slash = key.indexOf("/");
    group = {
      key,
      provider: slash >= 0 ? key.slice(0, slash) : null,
      modelId: slash >= 0 ? key.slice(slash + 1) : key,
      limit: null,
      runs: [],
      queued: [],
    };
    groups.set(key, group);
  }
  return group;
}

/**
 * 分组当前生效的并发上限（票 #219 AC-1/AC-2/AC-5）：
 * 只从 config.json 的 modelLimits 取（与闸门执行同一个数据源），与当前有没有人在排队无关。
 * 分组 key 的 provider 段是运行时实例 id；用 `candidatesOf` 展开成配置来源 id 候选
 * （minimax → [minimax, minimax-cn]）后逐个查，命中第一个合法上限；查不到 → null（不限）。
 * **不得从排队条目推导上限**（排队快照里的 limit 字段不再使用，AC-2）。
 */
function configuredLimitOf(limits, candidatesOf, key) {
  if (!limits || typeof limits !== "object") return null;
  const slash = key.indexOf("/");
  const provider = slash >= 0 ? key.slice(0, slash) : key;
  const modelId = slash >= 0 ? key.slice(slash + 1) : key;
  const expanded = typeof candidatesOf === "function" ? candidatesOf(provider) : null;
  const providers = Array.isArray(expanded) && expanded.length > 0 ? expanded : [provider];
  for (const candidate of providers) {
    const value = Number(limits[`${candidate ?? ""}/${modelId}`]?.maxConcurrency);
    if (Number.isInteger(value) && value > 0) return value;
  }
  return null;
}

/** 压缩状态条目（durable CompactionStatus）→ 视图条目里保留的字段。 */
function compactionFields(entry) {
  return {
    taskId: entry?.taskId ?? null,
    trigger: entry?.trigger ?? null,
    blocking: entry?.blocking === true,
    attempt: Number.isInteger(entry?.attempt) ? entry.attempt : null,
  };
}

/**
 * 装配「模型运行」快照。
 *
 * @param conversations 会话摘要列表（快照里的活跃会话），每条：
 *   { id, project, title, status, source, scheduleId, scheduleRunId,
 *     model: "provider/modelId" | null, hasRun: boolean,
 *     compactions: [{ taskId, trigger, blocking, attempt }] }
 * @param options {
 *   queued?: [{ key, limit, owner, position, enqueuedAt }],  // 闸门排队快照（#209；limit 字段不再使用，AC-2）
 *   scheduleRuns?: [{ id, scheduleId, scheduleName, status, kind, triggeredAt, occurrenceId }],
 *   limits?: object,        // config.json 的 modelLimits（票 #219：分组上限的唯一数据源）
 *   candidatesOf?: (provider: string) => string[],  // 实例 id → 配置来源 id 候选（默认只查自身）
 * }
 * @returns {{ groups: Array, totals: { groups, runs, queued } }}
 */
export function buildModelRuns(conversations, { queued = [], scheduleRuns = [], limits = null, candidatesOf = null } = {}) {
  const groups = new Map();

  // 定时任务运行记录索引：occurrenceId 优先，scheduleId 兜底取最近一条活跃记录。
  const runByOccurrence = new Map();
  const activeRunBySchedule = new Map();
  for (const run of scheduleRuns) {
    if (!run || typeof run !== "object") continue;
    if (run.occurrenceId != null) runByOccurrence.set(String(run.occurrenceId), run);
    if (run.scheduleId != null && scheduleRunActive(run) && !activeRunBySchedule.has(String(run.scheduleId))) {
      activeRunBySchedule.set(String(run.scheduleId), run);
    }
  }
  const runRecordFor = (conv) =>
    (conv.scheduleRunId != null ? runByOccurrence.get(String(conv.scheduleRunId)) : undefined)
    ?? (conv.scheduleId != null ? activeRunBySchedule.get(String(conv.scheduleId)) : undefined)
    ?? null;

  const baseOf = (conv) => ({
    conversationId: String(conv.id),
    project: conv.project ?? null,
    title: conv.title ?? null,
  });

  for (const conv of conversations ?? []) {
    if (!conv || conv.id == null) continue;
    const model = typeof conv.model === "string" && conv.model ? conv.model : "unknown";
    // AC-3：排队中的会话单列一类（排队条目），不再重复出现在「会话运行」里；
    // 排队中的会话仍有活跃 generation 运行（在 beforeRequest 里等额度），
    // 但它的可见身份就是排队等待者。
    const isQueuedConv = conv.status === "queued";
    if (conv.hasRun === true && !isQueuedConv) {
      const isSchedule = conv.source === "schedule";
      const run = {
        type: isSchedule ? MODEL_RUN_TYPES.SCHEDULE_LLM : MODEL_RUN_TYPES.SESSION,
        status: conv.status ?? "running",
        ...baseOf(conv),
      };
      if (isSchedule) {
        // 定时任务 LLM 段的运行记录（AC-2：取运行记录）：补任务名与触发时间。
        const record = runRecordFor(conv);
        run.scheduleId = conv.scheduleId ?? record?.scheduleId ?? null;
        run.scheduleName = record?.scheduleName ?? conv.title ?? null;
        run.runId = record?.id ?? null;
        run.triggeredAt = record?.triggeredAt ?? null;
      }
      groupFor(groups, model).runs.push(run); // 上限在收尾统一从 modelLimits 解析（票 #219）
    }
    for (const entry of conv.compactions ?? []) {
      groupFor(groups, model).runs.push({ // 同上：上限不在此处带入
        type: MODEL_RUN_TYPES.COMPACTION,
        status: "compacting",
        ...baseOf(conv),
        ...compactionFields(entry),
      });
    }
  }

  // 排队等待者（AC-3：单列一类，位置 + 入队时刻；已等待时长由前端现算）。
  const convById = new Map((conversations ?? []).map((conv) => [String(conv?.id), conv]));
  for (const item of queued ?? []) {
    if (!item || item.owner == null) continue;
    const conv = convById.get(String(item.owner));
    const group = groupFor(groups, item.key ?? "unknown");
    group.queued.push({
      type: MODEL_RUN_TYPES.QUEUED,
      status: "queued",
      conversationId: String(item.owner),
      project: conv?.project ?? null,
      title: conv?.title ?? null,
      position: Number.isInteger(item.position) ? item.position : null,
      enqueuedAt: Number.isFinite(item.enqueuedAt) ? item.enqueuedAt : null,
    });
  }
  for (const group of groups.values()) {
    // AC-1/AC-5：上限只从配置的 modelLimits 解析，与有没有人排队无关；
    // 未配置 → null（前端显示「不限并发」，AC-4）。
    group.limit = configuredLimitOf(limits, candidatesOf, group.key);
    group.queued.sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
  }

  const ordered = [...groups.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const runs = ordered.reduce((sum, group) => sum + group.runs.length, 0);
  const queuedCount = ordered.reduce((sum, group) => sum + group.queued.length, 0);
  return {
    groups: ordered,
    totals: { groups: ordered.length, runs, queued: queuedCount },
  };
}