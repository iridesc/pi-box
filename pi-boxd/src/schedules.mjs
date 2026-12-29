import { randomUUID } from "node:crypto";
import { Cron } from "croner";

import { loadRoleAgentDef } from "./agents.mjs";
import { loadMaintenanceConfig } from "./maintenance.mjs";
import { ScheduleCommandTask } from "./extension.mjs";
import { ConversationMeta } from "./conversation-meta.mjs";
import { findProjectConversation, ensureProjectConversation } from "./project-conversation.mjs";
import { projectCwd, projectFromCwd } from "./paths.mjs";
import {
  ScheduleStores,
  snapshotConfigDoc,
  updateFamilyDoc,
} from "./config-docs.mjs";

const DEFAULT_MAX_RUNS = 300;
const DEFAULT_TIMEZONE = process.env.TZ || "Asia/Shanghai";
// finalizeRun 找不到记录时的兜底重试（票 #46）：记录可能晚于任务终态才出现，
// 短暂等待让它落盘后补写，而不是静默丢失终态。总预算有限，不阻塞服务。
const FINALIZE_RETRY_INTERVAL_MS = 100;
const FINALIZE_RETRY_BUDGET_MS = 3000;
const RULE_TYPES = new Set(["interval", "daily", "weekdays", "weekly", "monthly", "once"]);
const SESSION_MODES = new Set(["assistant", "isolated"]);
const DEFAULT_LOG_RETENTION_DAYS = 7;
const MAX_LOG_RETENTION_DAYS = 365;
const MAX_COMMAND_TIMEOUT_SEC = 86_400;

// 票 #528：schedules.json 已迁到 durable 文档 ScheduleStores（key = 项目名）。
// 读-改-写放进同一个 commit（Session 提交线串行），原来的进程内串行锁
// （withScheduleStoreLock / storeWriteChains，票 #46）随之删除。
// 票 #529：运行锁也住在同一文档的 locks 字段（见 schedule-lock.mjs），
// 本模块的 normalizeStore 透传该字段，各写回路径只改 schedules/runs 不碰它。

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function normalizeStore(raw) {
  return {
    version: 1,
    schedules: Array.isArray(raw?.schedules) ? raw.schedules : [],
    runs: Array.isArray(raw?.runs) ? raw.runs : [],
    locks: raw?.locks && typeof raw.locks === "object" ? raw.locks : {},
  };
}

/** 把 draft（commit 内的可变视图）转成普通 JSON 值，供纯函数式改写。 */
function plainStore(draft) {
  return JSON.parse(JSON.stringify(draft));
}

export async function loadScheduleStore(project) {
  return normalizeStore(await snapshotConfigDoc(ScheduleStores, project));
}

export function nextScheduleRun(schedule, after = new Date()) {
  if (!schedule.enabled) return null;
  if (schedule.rule?.type === "once") {
    const runAt = new Date(schedule.rule.runAt);
    return Number.isNaN(runAt.getTime()) || runAt <= after ? null : runAt.toISOString();
  }
  if (schedule.rule?.type === "interval") {
    const milliseconds = schedule.rule.every * (schedule.rule.unit === "minute" ? 60_000 : schedule.rule.unit === "hour" ? 3_600_000 : 86_400_000);
    const anchor = new Date(schedule.createdAt ?? schedule.updatedAt);
    if (!milliseconds || Number.isNaN(anchor.getTime())) return null;
    const steps = Math.max(1, Math.floor((after.getTime() - anchor.getTime()) / milliseconds) + 1);
    return new Date(anchor.getTime() + steps * milliseconds).toISOString();
  }
  const cron = new Cron(schedule.cron, { timezone: schedule.timezone, paused: true });
  return cron.nextRun(after)?.toISOString() ?? null;
}

export function latestDueRun(schedule, cursor, now) {
  if (schedule.rule?.type === "once") {
    const runAt = new Date(schedule.rule.runAt);
    return !Number.isNaN(runAt.getTime()) && runAt > cursor && runAt <= now ? runAt.toISOString() : null;
  }
  if (schedule.rule?.type === "interval") {
    const milliseconds = schedule.rule.every * (schedule.rule.unit === "minute" ? 60_000 : schedule.rule.unit === "hour" ? 3_600_000 : 86_400_000);
    const anchor = new Date(schedule.createdAt ?? schedule.updatedAt);
    if (!milliseconds || Number.isNaN(anchor.getTime()) || now < anchor) return null;
    const steps = Math.floor((now.getTime() - anchor.getTime()) / milliseconds);
    const latest = new Date(anchor.getTime() + steps * milliseconds);
    return latest > cursor && latest <= now ? latest.toISOString() : null;
  }
  const cron = new Cron(schedule.cron, { timezone: schedule.timezone, paused: true });
  // 注意：croner 9.x 的 previousRun() 在本环境恒返回 null（实测 */15、daily、hour-range 都是），
  // 这里用 nextRun() 从 cursor 逐次推进，自己取「最后一个 <= now 的触发点」。
  // 等价于 previousRun，满足漏跑策略 latest（只补最近一次）；上限 500 次防止停机过久时空转。
  let latest = null;
  let probe = new Date(cursor.getTime() + 1);
  for (let i = 0; i < 500; i += 1) {
    const next = cron.nextRun(probe);
    if (!next || next.getTime() > now.getTime()) break;
    latest = next;
    probe = new Date(next.getTime() + 1);
  }
  if (!latest) return null;
  return latest > cursor && latest <= now ? latest.toISOString() : null;
}

function integer(value, min, max, label) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < min || number > max) {
    throw new Error(`${label}must be an integer between ${min} and ${max}`);
  }
  return number;
}

function timeParts(value) {
  const match = /^(\d{2}):(\d{2})$/.exec(String(value ?? ""));
  if (!match) throw new Error("Invalid execution time format");
  return { hour: integer(match[1], 0, 23, "hour "), minute: integer(match[2], 0, 59, "minute ") };
}

function zonedLocalDate(localDateTime, timezone) {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(String(localDateTime ?? ""));
  if (!match) throw new Error("Invalid one-shot run time format");
  const desired = Date.UTC(...match.slice(1).map(Number).map((value, index) => index === 1 ? value - 1 : value));
  let instant = desired;
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  });
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const parts = Object.fromEntries(formatter.formatToParts(new Date(instant)).map((part) => [part.type, part.value]));
    const represented = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute));
    instant += desired - represented;
  }
  return new Date(instant);
}

export function compileScheduleRule(input, timezone = DEFAULT_TIMEZONE) {
  const rule = input && typeof input === "object" ? input : {};
  if (!RULE_TYPES.has(rule.type)) throw new Error("Choose an execution frequency");
  if (rule.type === "once") {
    const runAt = rule.localDateTime ? zonedLocalDate(rule.localDateTime, timezone) : new Date(rule.runAt);
    if (Number.isNaN(runAt.getTime())) throw new Error("Invalid one-shot run time");
    if (runAt <= new Date()) throw new Error("One-shot run time must be later than the current time");
    return { rule: { type: "once", runAt: runAt.toISOString() }, cron: null };
  }
  if (rule.type === "interval") {
    const unit = ["minute", "hour", "day"].includes(rule.unit) ? rule.unit : null;
    if (!unit) throw new Error("Choose an interval unit");
    const limits = unit === "minute" ? [5, 59] : unit === "hour" ? [1, 23] : [1, 28];
    const every = integer(rule.every, limits[0], limits[1], "Execution interval ");
    return { rule: { type: "interval", every, unit }, cron: null };
  }
  const { hour, minute } = timeParts(rule.time);
  if (rule.type === "daily") return { rule: { type: "daily", time: rule.time }, cron: `${minute} ${hour} * * *` };
  if (rule.type === "weekdays") return { rule: { type: "weekdays", time: rule.time }, cron: `${minute} ${hour} * * 1-5` };
  if (rule.type === "weekly") {
    const weekdays = [...new Set((Array.isArray(rule.weekdays) ? rule.weekdays : []).map(Number))]
      .filter((day) => Number.isInteger(day) && day >= 0 && day <= 6).sort((a, b) => a - b);
    if (weekdays.length === 0) throw new Error("Weekly schedules must select at least one day");
    return { rule: { type: "weekly", weekdays, time: rule.time }, cron: `${minute} ${hour} * * ${weekdays.join(",")}` };
  }
  const day = integer(rule.day, 1, 28, "Day of month ");
  return { rule: { type: "monthly", day, time: rule.time }, cron: `${minute} ${hour} ${day} * *` };
}

function inferLegacyRule(cron) {
  const parts = String(cron ?? "").trim().split(/\s+/);
  if (parts.length !== 5) return null;
  const [minute, hour, day, month, weekday] = parts;
  if (month !== "*") return null;
  const time = /^\d+$/.test(hour) && /^\d+$/.test(minute)
    ? `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}` : null;
  if (time && day === "*" && weekday === "*") return { type: "daily", time };
  if (time && day === "*" && weekday === "1-5") return { type: "weekdays", time };
  if (time && day === "*" && /^(?:[0-6],?)+$/.test(weekday)) return { type: "weekly", weekdays: weekday.split(",").map(Number), time };
  if (time && /^\d+$/.test(day) && weekday === "*") return { type: "monthly", day: Number(day), time };
  const minuteInterval = /^\*\/(\d+)$/.exec(minute);
  if (minuteInterval && hour === "*" && day === "*" && weekday === "*") return { type: "interval", every: Number(minuteInterval[1]), unit: "minute" };
  const hourInterval = /^\*\/(\d+)$/.exec(hour);
  if (minute === "0" && hourInterval && day === "*" && weekday === "*") return { type: "interval", every: Number(hourInterval[1]), unit: "hour" };
  return null;
}

export function scheduleDescription(schedule) {
  const rule = schedule.rule ?? inferLegacyRule(schedule.cron);
  if (!rule) return "自定义时间规则";
  if (rule.type === "once") return `${new Date(rule.runAt).toLocaleString("zh-CN", { hour12: false })}，仅执行一次`;
  if (rule.type === "interval") return `每隔 ${rule.every} ${rule.unit === "minute" ? "分钟" : rule.unit === "hour" ? "小时" : "天"}`;
  if (rule.type === "daily") return `每天 ${rule.time}`;
  if (rule.type === "weekdays") return `工作日 ${rule.time}`;
  if (rule.type === "monthly") return `每月 ${rule.day} 日 ${rule.time}`;
  const names = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
  return `每${rule.weekdays.map((day) => names[day]).join("、")} ${rule.time}`;
}

function clampInt(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.round(number)));
}

/**
 * 归一化执行配置：命令段与 LLM 段都可选，但至少一个。
 * 旧数据（只有 prompt / sessionMode）自动视为“仅 LLM 段”，保持升级兼容。
 */
export function normalizeExecution(input) {
  let command = null;
  const rawCommand = input.command;
  if (rawCommand && typeof rawCommand === "object") {
    const run = String(rawCommand.run ?? "").trim();
    if (!run) throw new Error("Execution command must not be empty");
    command = {
      run,
      cwd: rawCommand.cwd ? String(rawCommand.cwd).trim() : null,
      timeoutSec: clampInt(rawCommand.timeoutSec, 1, MAX_COMMAND_TIMEOUT_SEC, 900),
      concurrency: rawCommand.concurrency === "queue" ? "queue" : "skip",
    };
  } else if (typeof rawCommand === "string" && rawCommand.trim()) {
    command = { run: rawCommand.trim(), cwd: null, timeoutSec: 900, concurrency: "skip" };
  }

  const rawLlm = input.llm && typeof input.llm === "object" ? input.llm : null;
  const legacyPrompt = String(input.prompt ?? "").trim();
  const promptText = String(rawLlm?.prompt ?? legacyPrompt).trim();
  // 旧数据没有 llm 字段：有 prompt 就当纯 LLM 任务。
  const wantsLlm = rawLlm ? rawLlm.enabled !== false : !command && Boolean(promptText);
  let llm = null;
  if (wantsLlm) {
    if (!promptText) throw new Error("The LLM segment prompt must not be empty");
    const agent = String(rawLlm?.agent ?? "assistant").trim() || "assistant";
    const session =
      rawLlm?.session === "persistent"
        ? "persistent"
        : rawLlm?.session === "ephemeral"
          ? "ephemeral"
          : input.sessionMode === "assistant"
            ? "persistent"
            : "ephemeral";
    const rawReportTo = String(rawLlm?.reportTo ?? "none");
    const reportTo =
      rawReportTo === "main" || rawReportTo === "none" || rawReportTo.startsWith("channel:") ? rawReportTo : "none";
    if (session === "persistent" && agent !== "assistant") {
      throw new Error("An LLM segment with a specific agent only supports ephemeral conversations (fresh each run) to avoid mixing with other conversations");
    }
    llm = {
      agent,
      session,
      prompt: promptText,
      reportTo,
      onCommandFailure: rawLlm?.onCommandFailure === "skip" ? "skip" : "run",
    };
  }

  if (!command && !llm) throw new Error("Configure at least one execution command or one prompt segment");
  return {
    command,
    llm,
    log: { retentionDays: clampInt(input.log?.retentionDays, 0, MAX_LOG_RETENTION_DAYS, DEFAULT_LOG_RETENTION_DAYS) },
  };
}

/** 任务形态：command / llm / command+llm（用于运行记录与 UI 展示）。 */
export function scheduleKind(schedule) {
  const hasCommand = Boolean(schedule?.command?.run);
  const hasLlm = Boolean(schedule?.llm?.prompt);
  if (hasCommand && hasLlm) return "command+llm";
  if (hasCommand) return "command";
  return "llm";
}

export function validateScheduleInput(input) {
  const name = String(input.name ?? "").trim();
  const timezone = String(input.timezone ?? DEFAULT_TIMEZONE).trim();
  if (!name) throw new Error("Schedule name must not be empty");
  const execution = normalizeExecution(input);
  const compiled = input.rule ? compileScheduleRule(input.rule, timezone) : { rule: inferLegacyRule(input.cron), cron: String(input.cron ?? "").trim() };
  if (!compiled.cron && !["once", "interval"].includes(compiled.rule?.type)) throw new Error("Execution rules must not be empty");
  try {
    if (compiled.cron) new Cron(compiled.cron, { timezone, paused: true }).nextRun();
    else new Intl.DateTimeFormat("zh-CN", { timeZone: timezone }).format(new Date());
  } catch (error) {
    throw new Error(`Invalid execution rules or timezone: ${error.message}`);
  }
  const sessionMode = execution.llm
    ? execution.llm.session === "persistent"
      ? "assistant"
      : "isolated"
    : "isolated";
  if (!SESSION_MODES.has(sessionMode)) throw new Error("Choose a valid conversation mode");
  return {
    name,
    // prompt / sessionMode 保留给旧前端与旧数据读取；执行以 command / llm 为准。
    prompt: execution.llm?.prompt ?? "",
    ...compiled,
    timezone,
    enabled: input.enabled !== false,
    sessionMode,
    command: execution.command,
    llm: execution.llm,
    log: execution.log,
  };
}

export async function listSchedules(project) {
  const store = await loadScheduleStore(project);
  return {
    schedules: store.schedules.map((schedule) => ({
      ...schedule,
      // 旧任务没有该字段；保持上线前的主会话行为。
      sessionMode: schedule.sessionMode ?? "assistant",
      rule: schedule.rule ?? inferLegacyRule(schedule.cron),
      description: scheduleDescription(schedule),
      kind: scheduleKind(schedule),
      nextRunAt: nextScheduleRun(schedule),
    })),
    runs: store.runs,
  };
}

export async function upsertSchedule(project, input) {
  const clean = validateScheduleInput(input);
  // LLM 段指定的角色必须在项目里可用（创建时就拒绝，别等执行时才失败）。
  // 票 #708：嵌套 Agent 也能当定时任务角色，同一套 loadRoleAgentDef 口径。
  if (clean.llm?.agent && clean.llm.agent !== "assistant") {
    const agentName = String(clean.llm.agent).replace(/^agent:/, "");
    const def = await loadRoleAgentDef(project, agentName);
    if (!def) throw new Error(`Schedule agent "${agentName}" does not exist or is not enabled in the current project`);
  }
  let schedule = null;
  await updateFamilyDoc(ScheduleStores, project, normalizeStore(), (draft) => {
    const store = normalizeStore(plainStore(draft));
    const index = input.id ? store.schedules.findIndex((item) => item.id === input.id) : -1;
    const now = new Date().toISOString();
    schedule = index >= 0
      ? { ...store.schedules[index], ...clean, updatedAt: now, cursorAt: now }
      : { id: randomUUID(), ...clean, createdAt: now, updatedAt: now, cursorAt: now };
    if (index >= 0) store.schedules[index] = schedule;
    else store.schedules.push(schedule);
    draft.schedules = store.schedules;
    draft.runs = store.runs;
  });
  return { ...schedule, kind: scheduleKind(schedule), description: scheduleDescription(schedule), nextRunAt: nextScheduleRun(schedule) };
}

export async function deleteSchedule(project, id) {
  const store = await loadScheduleStore(project);
  if (!store.schedules.some((item) => item.id === id)) throw new Error("Schedule not found");
  await updateFamilyDoc(ScheduleStores, project, normalizeStore(), (draft) => {
    const current = normalizeStore(plainStore(draft));
    draft.schedules = current.schedules.filter((item) => item.id !== id);
    draft.runs = current.runs;
  });
}

/**
 * 票 #187 AC-1：找出「指向」某会话 id 的启用中定时任务。
 *
 * 口径：定时任务的运行 home 是项目主会话——持久会话 LLM 段与 durable task
 * 归属都落在 mainConversationId 上；主会话被删后，该项目的全部定时任务
 * 都会对着已不存在的会话 id 反复失败（「找不到定时任务的 LLM 会话」）。
 * 因此：被删会话是某项目的主会话 → 返回该项目全部启用中的定时任务；
 * 不是主会话 → 返回空（不波及其它定时任务）。只读，不改状态。
 */
export async function findSchedulesPointingToConversation(harness, context, conversationId) {
  const id = Number(conversationId);
  if (!Number.isSafeInteger(id) || id <= 0) return [];
  const { AgentDoc } = await import("@earendil-works/pi-durable");
  const meta = await harness.snapshot(ConversationMeta, id, context).catch(() => null);
  // 主会话可能没有 meta（历史会话）：回退 AgentDoc.cwd → 项目名。
  let project = meta?.project ?? null;
  if (!project) {
    const agent = await harness.snapshot(AgentDoc, id, context).catch(() => null);
    project = projectFromCwd(agent?.cwd);
  }
  if (!project) return [];
  // 注意：必须在记账（markConversationDestroyed）之前调用——记账后
  // findProjectConversation 会把待销毁会话排除，找不到归属项目。
  const main = await findProjectConversation(harness, project, context);
  if (!main || Number(main.id) !== id) return [];
  const { schedules } = await listSchedules(project);
  return schedules
    .filter((schedule) => schedule.enabled !== false)
    .map((schedule) => ({ id: schedule.id, name: schedule.name, project }));
}

/**
 * 票 #187 AC-1/AC-4：停用指定 id 的定时任务（置 enabled=false，不再被调度执行）。
 * 只动名单内的任务，其它定时任务不受影响；写入失败时删除主路径（记账/隐藏）
 * 已完成，不回滚，失败项如实回传给调用方展示（AC-4）。
 * 返回 { disabled: [{id, name}], failed: [{id, name, error}] }。
 */
export async function disableSchedules(project, ids) {
  const result = { disabled: [], failed: [] };
  const wanted = new Set((ids ?? []).map(String));
  if (!project || wanted.size === 0) return result;
  try {
    await updateFamilyDoc(ScheduleStores, project, normalizeStore(), (draft) => {
      const store = normalizeStore(plainStore(draft));
      for (const schedule of store.schedules) {
        if (!wanted.has(String(schedule.id)) || schedule.enabled === false) continue;
        schedule.enabled = false;
        schedule.updatedAt = new Date().toISOString();
        result.disabled.push({ id: schedule.id, name: schedule.name });
      }
      if (result.disabled.length === 0) return;
      draft.schedules = store.schedules;
      draft.runs = store.runs;
    });
  } catch (error) {
    // 整份 store 一次写入：写失败时全部停用项都算失败，如实回传。
    result.failed = result.disabled.map((item) => ({ ...item, error: error?.message ?? String(error) }));
    result.disabled = [];
  }
  return result;
}

/**
 * 票 #454 AC-2：只改某条定时任务的 enabled（启用/停用）。
 *
 * 与 upsertSchedule 的区别：upsert 要全量字段（name / rule / command / llm…），
 * 卡片上的「一键启用/停用」只需要改开关，故单独一个入口。
 * 存在性检查在写同一个 commit 里做：检查与写入之间没有并发删除窗口
 *（任务不存在时抛错，由路由层转成 404；commit 失败不落盘）。
 */
export async function setScheduleEnabled(project, id, enabled) {
  if (typeof enabled !== "boolean") throw new Error("enabled must be a boolean");
  let updated = null;
  await updateFamilyDoc(ScheduleStores, project, normalizeStore(), (draft) => {
    const current = normalizeStore(plainStore(draft));
    const schedule = current.schedules.find((item) => item.id === id);
    if (!schedule) throw new Error("Schedule not found");
    schedule.enabled = enabled;
    schedule.updatedAt = new Date().toISOString();
    updated = schedule;
    draft.schedules = current.schedules;
    draft.runs = current.runs;
  });
  return { ...updated, kind: scheduleKind(updated), description: scheduleDescription(updated), nextRunAt: nextScheduleRun(updated) };
}

/** 落库 run 记录（票 #46：必须在 createTask 之前，任务可能在记录落库前就到终态出口）。 */
async function recordRun(project, run) {
  const config = await loadMaintenanceConfig();
  const maxEntries = config.runs?.maxEntries ?? DEFAULT_MAX_RUNS;
  await updateFamilyDoc(ScheduleStores, project, normalizeStore(), (draft) => {
    const store = normalizeStore(plainStore(draft));
    store.runs.unshift(run);
    store.runs = store.runs.slice(0, maxEntries);
    draft.schedules = store.schedules;
    draft.runs = store.runs;
  });
}

/** run 落库后回写调度器元信息（lastRunAt / cursorAt / once 停用）；任务不存在时静默跳过。 */
async function applyRunScheduleUpdate(project, run, update) {
  if (!update) return;
  await updateFamilyDoc(ScheduleStores, project, normalizeStore(), (draft) => {
    const store = normalizeStore(plainStore(draft));
    const schedule = store.schedules.find((item) => item.id === run.scheduleId);
    if (!schedule) return;
    Object.assign(schedule, update);
    draft.schedules = store.schedules;
    draft.runs = store.runs;
  });
}


export async function triggerSchedule(harness, context, project, schedule, options = {}) {
  const scheduledAt = options.scheduledAt ?? new Date().toISOString();
  const occurrenceId = options.occurrenceId ?? `${schedule.id}:${scheduledAt}`;
  const requestId = `pibox-schedule:${project}:${occurrenceId}`;
  const execution = normalizeExecution(schedule);
  const kind = scheduleKind(execution);
  const run = {
    id: randomUUID(), scheduleId: schedule.id, scheduleName: schedule.name,
    scheduledAt, triggeredAt: new Date().toISOString(), status: "submitted", requestId,
    manual: options.manual === true, kind, occurrenceId,
    sessionMode: execution.llm?.session === "persistent" ? "assistant" : "isolated",
  };
  let recorded = false;
  try {
    // 主会话被人工删掉时不再报错：按需新建一个同 cwd 的项目主会话（空上下文，旧历史已随删除销毁）。
    const main = await ensureProjectConversation(harness, project, context);
    // 票 #46：先把 run 记录落盘（submitted），再创建 durable task。
    // 原顺序下任务可能在 appendRun 落盘前就到达早期终态出口（skipped-running /
    // 命令快速失败），finalizeRun 找不到记录静默返回，状态永远停在 submitted。
    await recordRun(project, run);
    recorded = true;
    try {
      // 整条任务（命令段 + LLM 段）交给一个 durable task：
      // - background: true     不阻塞会话空闲等待，也不受人工 Esc/abort 影响
      // - abandonOnRestart    进程重启时中断而非重跑，保护有副作用的命令
      const taskId = await harness.commit(async (tx) =>
        tx.createTask(
          ScheduleCommandTask,
          {
            project,
            scheduleId: schedule.id,
            scheduleName: schedule.name,
            occurrenceId,
            runId: run.id,
            scheduledAt,
            manual: options.manual === true,
            kind,
            command: execution.command,
            llm: execution.llm,
            prompt: execution.llm?.prompt ?? "",
            projectCwd: projectCwd(project),
            // durable 的 ConversationId 必须是 number（文档/提交地址都要求整数）
            mainConversationId: main.id,
            logRetentionDays: execution.log.retentionDays,
          },
          {
            ownership: { kind: "conversation" },
            conversationId: main.id,
            background: true,
            abandonOnRestart: true,
          },
        ), context);
      run.taskId = String(taskId);
      const update = options.advanceCursor ? { cursorAt: options.advanceCursor, lastRunAt: run.triggeredAt } : { lastRunAt: run.triggeredAt };
      if (schedule.rule?.type === "once") update.enabled = false;
      await applyRunScheduleUpdate(project, run, update);
      return run;
    } catch (error) {
      // 任务创建失败：记录已落盘，走与终态出口同一通道回写 failed；
      // 游标语义与原实现一致（失败时只推 cursorAt，不记 lastRunAt、不停用 once）。
      const message = error instanceof Error ? error.message : String(error);
      run.status = "failed";
      run.error = message;
      await finalizeRun(project, run.id, { status: "failed", error: message });
      await applyRunScheduleUpdate(project, run, options.advanceCursor ? { cursorAt: options.advanceCursor } : undefined);
      throw error;
    }
  } catch (error) {
    // 记录落盘之后的失败已由内层处理；这里只兜底 recordRun 之前/本身就失败的兼容路径：
    // 尽量补一条 failed 记录后抛出（保持原 appendRun-on-error 行为）。
    if (recorded) throw error;
    run.status = "failed";
    run.error = error instanceof Error ? error.message : String(error);
    try {
      await recordRun(project, run);
    } catch (recordError) {
      console.error(`[schedule] 失败记录落盘失败 ${project}/${run.id}:`, recordError?.message ?? recordError);
    }
    throw error;
  }
}

/** 定时任务结束时回写运行记录（由 durable task 的 phase 调用，失败不影响任务本身）。
 *  票 #46：找不到记录时限时重试（记录可能晚于终态出现）；票 #528：回写本身是
 *  单个 commit 的原子读-改-写，不再需要与 appendRun 串行。 */
export async function finalizeRun(project, runId, patch) {
  if (!runId) return;
  try {
    const deadline = Date.now() + FINALIZE_RETRY_BUDGET_MS;
    for (;;) {
      const store = await loadScheduleStore(project);
      if (!store.runs.some((item) => item.id === runId)) {
        if (Date.now() >= deadline) {
          console.error(`[schedule] 运行记录未出现，放弃回写 ${project}/${runId}`);
          return;
        }
        await sleep(FINALIZE_RETRY_INTERVAL_MS);
        continue;
      }
      await updateFamilyDoc(ScheduleStores, project, normalizeStore(), (draft) => {
        const current = normalizeStore(plainStore(draft));
        const run = current.runs.find((item) => item.id === runId);
        if (!run) return; // 存在性检查后恰好被摘除：no-op，语义与旧实现一致
        Object.assign(run, patch, { finishedAt: new Date().toISOString() });
        draft.schedules = current.schedules;
        draft.runs = current.runs;
      });
      return;
    }
  } catch (error) {
    console.error(`[schedule] 回写运行记录失败 ${project}/${runId}:`, error?.message ?? error);
  }
}

export function startProjectScheduler({ harness, context, listProjects, intervalMs = 15_000 }) {
  let running = false;
  let closed = false;
  const tick = async () => {
    if (running || closed) return;
    running = true;
    try {
      const now = new Date();
      for (const project of await listProjects()) {
        const store = await loadScheduleStore(project);
        for (const schedule of store.schedules) {
          if (!schedule.enabled) continue;
          const cursor = new Date(schedule.cursorAt || schedule.createdAt || now);
          const due = latestDueRun(schedule, cursor, now);
          if (!due) continue;
          // 默认漏跑策略为 latest：停机期间只补最近需要处理的一次，然后推进游标。
          await triggerSchedule(harness, context, project, schedule, {
            scheduledAt: due,
            occurrenceId: `${schedule.id}:${due}`,
            advanceCursor: now.toISOString(),
          }).catch((error) => console.error(`[schedule] 触发失败 ${project}/${schedule.name}: ${error.message}`));
        }
      }
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => tick().catch(console.error), intervalMs);
  timer.unref?.();
  tick().catch(console.error);
  return { close: () => { closed = true; clearInterval(timer); }, tick };
}
