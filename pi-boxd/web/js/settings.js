import { formRow, setCfgSettings } from "../app.js";

import { HEREDITY_UPSTREAM_EMPTY_KEY, excludeSelfHeredityLayers, formatUpstreamHeredityText, openAgentEditor } from "./agent-editor.js";
import { appendBackupSection } from "./backup-section.js";
import { savePrefsPatch } from "./branding.js";
import { COMPACTION_DEFAULTS, COMPACTION_PERCENT_RANGE, deriveCompactionForm, readCompactionPercent } from "./compaction-form.js";
import { formatBytes } from "./format-bytes.js";
import { helpTip } from "./help-tip.js";
import { THINKING_LEVEL_ALL, applyModelSettings, cfgCurrentSource, cfgEnabledModels, cfgModelThinkingLevels, cfgNewSource, cfgSourceModels, collectModelLimits, parseSourceRetryInput, sourceById } from "./model-source-form.js";
import { appPrefs, requestNotifyPermission, setAppPrefs, updateTitleBadge } from "./notifications.js";

import { el } from "./snapshot.js";
import { formatDateTime } from "./views.js";
import { uiConfirm } from "./ui-dialog.js";
import { t } from "./i18n.js";

// #327 拆分：系统设置弹窗（各 Tab）与两栏弹窗骨架、助理/Agent 编辑弹窗（含自动压缩表单）。

/** 自动压缩配置模块：返回容器与读值函数。表单里三个输入框允许留空（→ 用默认值）。 */
export function appendCompactionSection(container, { compaction, readOnly = false } = {}) {
  const initial = deriveCompactionForm(compaction);
  const section = el("section", "agent-editor-section compaction-section");
  const title = el("div", "agent-editor-section-title", t("settings.autoCompaction"));
  title.appendChild(helpTip(t("settings.whenContextReachesThisShareOf")));
  section.appendChild(title);

  const enabledWrap = el("label", "checkbox-item");
  const enabledInput = document.createElement("input");
  enabledInput.type = "checkbox";
  enabledInput.checked = initial.enabled;
  enabledInput.disabled = readOnly;
  enabledWrap.append(enabledInput, el("span", "", t("settings.enableAutoCompaction")));
  container.appendChild(section);
  section.appendChild(enabledWrap);

  const field = (label, value, placeholder, helpText) => {
    const input = document.createElement("input");
    input.type = "number";
    input.min = String(COMPACTION_PERCENT_RANGE.min);
    input.max = String(COMPACTION_PERCENT_RANGE.max);
    input.step = "1";
    input.value = String(value);
    input.placeholder = placeholder;
    input.disabled = readOnly;
    input.className = "compaction-percent-input";
    const row = formRow(label, input);
    // 帮助气泡（#433）：❓ 挂在被说明字段的标签文字后。
    if (helpText) row.firstChild.appendChild(helpTip(helpText));
    section.appendChild(row);
    return input;
  };
  const thresholdInput = field(t("settings.compactionThreshold"), initial.threshold, t("settings.default90"));
  const backgroundInput = field(t("settings.backgroundCompactionStart"), initial.backgroundStart, t("settings.default80"));
  const keepInput = field(t("settings.compactionKeepRatio"), initial.keepRatio, t("settings.default30"),
    t("settings.keepRatioTheShareOfThe"));

  /** 读出 { compaction } 或 { error }。留空的百分比按默认值提交（不写空值让后端报错）。 */
  function collect() {
    const read = (input, label, fallback) => {
      if (String(input.value ?? "").trim() === "") return { value: fallback };
      return readCompactionPercent(input.value, label);
    };
    const th = read(thresholdInput, t("settings.compactionThreshold2"), COMPACTION_DEFAULTS.threshold);
    if (th.error) return { error: th.error };
    const b = read(backgroundInput, t("settings.backgroundCompactionStart2"), COMPACTION_DEFAULTS.backgroundStart);
    if (b.error) return { error: b.error };
    const k = read(keepInput, t("settings.compactionKeepRatio2"), COMPACTION_DEFAULTS.keepRatio);
    if (k.error) return { error: k.error };
    return { compaction: { enabled: enabledInput.checked, threshold: th.value, backgroundStart: b.value, keepRatio: k.value } };
  }
  return { section, collect, initial };
}

         // 已配置的来源

         // 全部内置来源（用于「添加来源」）

            // 自建来源支持的协议

   // 当前选中的来源 id

    // 当前来源的模型定义 [{id,name,reasoning,input,contextWindow,maxTokens}]

   // 当前来源启用的模型 id

   // 目录缓存（与来源相关，切换时清空）

    // 正在编辑能力的模型 id

     // 新建中的来源草稿 {id,name,baseUrl,api,builtin}

     // 票 #210：当前来源的并发上限输入（模型 id → 输入框原值；空 = 不限）

 // 票 #308：当前来源内置模型的思考等级输入（模型 id → 等级；空 = 未设置）

/** 保存当前来源。 */
export function sourceFormPayload() {
  const source = sourceById(cfgCurrentSource);
  const draft = cfgNewSource;
  const keyInput = document.getElementById("source-key");
  const builtin = draft ? !!draft.builtin : !!source.builtin;
  const payload = {
    id: (draft ? draft.id : source.id) ?? "",
    name: document.getElementById("source-name").value,
    baseUrl: document.getElementById("source-baseurl").value,
    apiKey: keyInput.dataset.masked === "true" ? undefined : (keyInput.value || undefined),
  };
  if (!builtin) {
    payload.api = document.getElementById("source-api").value;
    payload.models = cfgSourceModels.map((m) => ({
      id: m.id,
      name: m.name ?? "",
      reasoning: !!m.reasoning,
      input: m.input ?? ["text"],
      contextWindow: m.contextWindow || undefined,
      maxTokens: m.maxTokens || undefined,
      // 票 #308 AC-2：自建模型的默认思考等级写在 models[] 条目上；
      // 非推理模型不提交（= 未设置）。
      thinkingLevel: m.reasoning && THINKING_LEVEL_ALL.includes(m.thinkingLevel) ? m.thinkingLevel : undefined,
    }));
    payload.enabledModels = cfgEnabledModels;
  } else {
    payload.enabledModels = cfgEnabledModels;
  }
  // 默认模型只由模型条目上的「设为默认」勾选设置（票 #269），
  // 保存表单不隐式改变默认模型（AC-6）。
  payload.setDefault = false;
  payload.defaultModelId = undefined;
  // 票 #210：并发上限按「该来源可见的模型」收集；非法输入在保存时被拒绝（AC-1）。
  const visibleIds = builtin ? cfgEnabledModels : cfgSourceModels.map((m) => m.id);
  const collected = collectModelLimits(visibleIds);
  payload.modelLimits = collected.limits ?? {};
  payload.modelLimitsError = collected.error ?? null;
  // 票 #308 AC-3：内置来源已启用模型的思考等级经顶层 modelThinkingLevels 表提交
  //（与 modelLimits 同形；空 = 未设置 = 不写）。自建来源没有该行 → 空表，
  // 自建模型的默认在 models[] 条目的 thinkingLevel 上（后端合并按来源隔离）。
  const thinkingLevels = {};
  if (builtin) {
    for (const id of cfgEnabledModels) {
      const level = cfgModelThinkingLevels[id];
      if (THINKING_LEVEL_ALL.includes(level)) thinkingLevels[id] = level;
    }
  }
  payload.modelThinkingLevels = thinkingLevels;
  // 票 #206：重试次数——0 是合法值（不重试），必须原样提交；
  // 非法输入不发起保存，由界面展示错误（AC-4）。
  const retry = parseSourceRetryInput(document.getElementById("source-retry").value);
  payload.retryError = retry.error ?? null;
  if (retry.value !== undefined) payload.retry = { maxRetries: retry.value };
  return payload;
}

export function agentParentInvalidHint() {
  return el("div", "muted agent-parent-hint", t("settings.theParentDefinitionIsMissingThe"));
}

export function mcpEmptyTip() {
  return el("div", "muted", t("settings.noMcpServerConfiguredYet"));
}

/** 模型作用域说明气泡（助理编辑器 / Agent 编辑器各一处）。
 *  票 #668 AC-2：二选一——具体模型或模型组。
 *  文案与出现次数被 help-tip 回归测试钉在 settings.js（设置入口），
 *  因此两个编辑器各引用一个本模块工厂，而不是各自内联同样的 helpTip 文案。 */
export function assistantModelScopeTip() {
  return helpTip(t("settings.eitherWayWorksAnExactProvider"));
}

export function agentModelScopeTip() {
  return helpTip(t("settings.eitherWayWorksAnExactProvider"));
}

/** 重新拉取模型设置数据（保存/删除后调用）。全局设置经 setCfgSettings 落库，
 *  来源侧状态落地委派给 model-source-form（cfg* 状态的属主模块）。 */
export async function reloadModelSettings(selectId) {
  setCfgSettings(await (await fetch("/api/settings")).json());
  applyModelSettings(selectId);
}

// 退出登录（票 #377 AC-5）：POST /api/auth/logout 由服务端删会话 + 清 cookie；
// 成功后跳 /login（登录页在认证外侧）；失败不跳，后续请求会被认证层自然分流到登录页。
async function logout() {
  const res = await fetch("/api/auth/logout", { method: "POST" });
  if (res.ok) location.href = "/login";
}
document.getElementById("logout-btn").onclick = logout;

export function maintenanceStepLabel(step) {
  return (
    {
      "stopping-scheduler": t("settings.stopTheScheduleScheduler"),
      "aborting-tasks": t("settings.abortRunningTasks"),
      "closing-harness": t("settings.closeTheBackgroundHarness"),
      "cleaning-database": t("settings.cleanUpAndCompactTheDatabase"),
      "cleaning-destroyed-projects": t("settings.cleanUpDeletedProjectData"),
      "cleaning-orphan-conversations": t("settings.cleanUpOrphanedConversations"),
      "starting-harness": t("settings.restartTheHarness"),
    }[step] ?? step
  );
}

export async function renderDrawerMaintenance(panel, flash) {
  panel.innerHTML = t("common.divClassDrawerLoadingLoadingDiv");
  let status;
  try {
    status = await (await fetch("/api/maintenance/status")).json();
  } catch (error) {
    panel.innerHTML = t("settings.divClassDrawerSectionReadFailed", { message: error.message });
    return;
  }
  const { config, database, logs, maintenance } = status;
  panel.innerHTML = "";
  if (flash) panel.appendChild(el("div", "maintenance-flash", flash));

  // ① 占用概览
  const sec1 = el("div", "drawer-section");
  const overviewTitle = el("h3", "", t("settings.usageOverview"));
  overviewTitle.appendChild(helpTip(t("settings.liveDataMostlySitsInThe")));
  sec1.appendChild(overviewTitle);
  const table = el("table", "kv-table");
  const rows = [
    [t("settings.databaseFile"), formatBytes(database.sqlite)],
    ["WAL / SHM", formatBytes(database.wal + database.shm)],
    [t("settings.databaseTotal"), formatBytes(database.total)],
    [t("settings.runLogs"), t("settings.totalCountFiles", { total: formatBytes(logs.total), count: logs.files })],
  ];
  for (const [k, v] of rows) {
    const tr = el("tr");
    tr.appendChild(el("td", "k", k));
    tr.appendChild(el("td", "v", v));
    table.appendChild(tr);
  }
  sec1.appendChild(table);
  const refresh = el("button", "btn-secondary", t("common.refresh"));
  refresh.onclick = () => renderDrawerMaintenance(panel);
  sec1.appendChild(refresh);
  if (maintenance) {
    sec1.appendChild(el("div", "maintenance-busy", t("settings.maintenanceInProgressStep", { step: maintenanceStepLabel(maintenance.step) })));
  }
  panel.appendChild(sec1);

  // 票 #751 AC-2：维护项保存失败的 .form-status.err 就地状态位（原 alert 收口）。
  const saveStatus = el("div", "form-status");
  panel.appendChild(saveStatus);

  const save = async (patch, hint) => {
    saveStatus.textContent = "";
    saveStatus.className = "form-status";
    const response = await fetch("/api/maintenance/config", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    });
    const result = await response.json();
    if (!response.ok) {
      saveStatus.className = "form-status err";
      saveStatus.textContent = t("settings.saveFailedError", { error: result.error || t("common.unknownError") });
      return;
    }
    if (hint) hint(result.config);
  };

  // ② 日志文件清理
  const sec2 = el("div", "drawer-section");
  sec2.appendChild(el("h3", "", t("settings.logFileCleanup")));
  const logDays = document.createElement("input");
  logDays.type = "number";
  logDays.min = "0";
  logDays.max = "365";
  logDays.value = String(config.logs.retentionDays);
  logDays.onchange = () => save({ logs: { retentionDays: Number(logDays.value) } });
  const logRow = formRow(t("settings.defaultRetentionDays"), logDays);
  logRow.firstChild.appendChild(helpTip(t("settings.0NeverDeleteAutomaticallyASingle")));
  sec2.appendChild(logRow);

  const maxMb = document.createElement("input");
  maxMb.type = "number";
  maxMb.min = "1";
  maxMb.max = "1024";
  maxMb.value = String(Math.round(config.logs.maxRunBytes / 1024 / 1024));
  maxMb.onchange = () => save({ logs: { maxRunBytes: Number(maxMb.value) * 1024 * 1024 } });
  const maxMbRow = formRow(t("settings.perRunOutputCap"), maxMb);
  maxMbRow.firstChild.appendChild(helpTip(t("settings.inMbCommandOutputBeyondThis")));
  sec2.appendChild(maxMbRow);

  const autoPrune = document.createElement("input");
  autoPrune.type = "checkbox";
  autoPrune.checked = config.logs.autoPrune !== false;
  autoPrune.onchange = () => save({ logs: { autoPrune: autoPrune.checked } });
  const autoPruneWrap = el("label", "checkbox-item");
  autoPruneWrap.append(autoPrune, el("span", "", t("settings.cleanUpLogsAutomaticallyByRule")));
  sec2.appendChild(autoPruneWrap);

  const pruneBtn = el("button", "btn-secondary", t("settings.cleanUpLogsNow"));
  const logResult = el("div", "form-status");
  pruneBtn.onclick = async () => {
    pruneBtn.disabled = true;
    logResult.className = "form-status";
    logResult.textContent = t("settings.cleaningUp");
    const response = await fetch("/api/maintenance/logs", { method: "POST" });
    const result = await response.json();
    pruneBtn.disabled = false;
    if (!response.ok) {
      logResult.className = "form-status err";
      logResult.textContent = `❌ ${result.error || t("settings.cleanupFailed")}`;
      return;
    }
    await renderDrawerMaintenance(
      panel,
      t("settings.logCleanupCompleteRemovedCountFiles", { count: result.result.removedFiles, size: formatBytes(result.result.freedBytes) }),
    );
  };
  sec2.append(pruneBtn, logResult);
  panel.appendChild(sec2);

  // ③ 数据库清理
  const sec3 = el("div", "drawer-section");
  sec3.appendChild(el("h3", "", t("settings.databaseCleanup")));
  const dbDays = document.createElement("input");
  dbDays.type = "number";
  dbDays.min = "0";
  dbDays.max = "3650";
  dbDays.value = String(config.database.retentionDays);
  dbDays.onchange = () => save({ database: { retentionDays: Number(dbDays.value) } });
  const dbDaysRow = formRow(t("common.retentionDays"), dbDays);
  dbDaysRow.firstChild.appendChild(helpTip(t("settings.deletesFinishedTasksOlderThanThis")));
  sec3.appendChild(dbDaysRow);

  const vacuum = document.createElement("input");
  vacuum.type = "checkbox";
  vacuum.checked = config.database.vacuum !== false;
  vacuum.onchange = () => save({ database: { vacuum: vacuum.checked } });
  const vacuumWrap = el("label", "checkbox-item");
  vacuumWrap.append(vacuum, el("span", "", t("settings.compactTheDatabaseAfterCleanupVacuum")));
  sec3.appendChild(vacuumWrap);

  const autoMaintenance = document.createElement("input");
  autoMaintenance.type = "checkbox";
  autoMaintenance.checked = config.database.autoMaintenance !== false;
  autoMaintenance.onchange = () => save({ database: { autoMaintenance: autoMaintenance.checked } });
  const autoMaintenanceWrap = el("label", "checkbox-item");
  autoMaintenanceWrap.append(autoMaintenance, el("span", "", t("settings.automaticDailyMaintenanceBackupAndAll")));
  sec3.appendChild(autoMaintenanceWrap);

  const autoAt = document.createElement("input");
  autoAt.type = "time";
  autoAt.value = config.database.autoMaintenanceAt;
  autoAt.onchange = () => save({ database: { autoMaintenanceAt: autoAt.value } });
  const autoAtRow = formRow(t("settings.automaticMaintenanceTime"), autoAt);
  autoAtRow.firstChild.appendChild(helpTip(t("settings.theSingleMomentOfSystemMaintenance")));
  sec3.appendChild(autoAtRow);

  const compactBtn = el("button", "btn-primary", t("settings.cleanUpCompactNow"));
  const dbResult = el("div", "form-status");
  compactBtn.onclick = async () => {
    // 压缩非删除类操作（原始记录保留），不用 danger。
    if (!(await uiConfirm({ message: t("settings.backgroundTasksAreBrieflyStoppedDuring") }))) return;
    compactBtn.disabled = true;
    dbResult.className = "form-status";
    dbResult.textContent = t("settings.cleaningUpStopSchedulingAbortTasks");
    try {
      const response = await fetch("/api/maintenance/database", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ retentionDays: Number(dbDays.value), vacuum: vacuum.checked }),
      });
      const result = await response.json();
      if (!response.ok) {
        dbResult.className = "form-status err";
        dbResult.textContent = `❌ ${result.error || t("settings.cleanupFailed")}`;
        return;
      }
      const r = result.result ?? {};
      // 票 #733 AC-4：句子主体是单个字典条目；末尾的体积/错误片段是尾部数据，不参与语序。
      await renderDrawerMaintenance(
        panel,
        t("settings.databaseCleanupDone", { duration: result.durationMs, tasks: r.tasks ?? 0, conversations: r.conversations ?? 0, entries: r.entries ?? 0, submissions: r.submissions ?? 0, documents: r.documents ?? 0 }) +
          `${formatBytes(r.sizeBefore)} → ${formatBytes(r.sizeAfter)}` +
          (r.error ? `（${r.error}）` : ""),
      );
    } catch (error) {
      dbResult.className = "form-status err";
      dbResult.textContent = `❌ ${error.message}`;
    } finally {
      compactBtn.disabled = false;
    }
  };
  sec3.append(compactBtn, dbResult);
  panel.appendChild(sec3);

  // ④ 孤儿会话清理（票 #42）：人工确认触发，删除走维护窗口；系统不做启动自动对账删库。
  const secOrphan = el("div", "drawer-section");
  const orphanTitle = el("h3", "", t("settings.orphanedConversationCleanup"));
  orphanTitle.appendChild(helpTip(t("settings.orphanedConversationsConversationsWhoseMetad")));
  secOrphan.appendChild(orphanTitle);
  const orphanList = el("div", "orphan-list");
  orphanList.appendChild(el("div", "muted", t("common.loading2")));
  secOrphan.appendChild(orphanList);
  const orphanBtn = el("button", "btn-danger", t("settings.cleanUpTheCheckedOrphanedConversations"));
  orphanBtn.disabled = true;
  const orphanResult = el("div", "form-status");
  secOrphan.append(orphanBtn, orphanResult);
  panel.appendChild(secOrphan);

  const loadOrphans = async () => {
    let data;
    try {
      const response = await fetch("/api/maintenance/orphans");
      data = await response.json();
      if (!response.ok) throw new Error(data.error || t("common.loadFailed"));
    } catch (error) {
      if (!orphanList.isConnected) return;
      orphanList.replaceChildren(el("div", "form-status err", `❌ ${error.message}`));
      return;
    }
    if (!orphanList.isConnected) return;
    const groups = data.orphans ?? [];
    if (groups.length === 0) {
      orphanList.replaceChildren(el("div", "muted", t("settings.noOrphanedConversations")));
      orphanBtn.disabled = true;
      return;
    }
    orphanBtn.disabled = false;
    orphanList.replaceChildren();
    const boxes = [];
    for (const group of groups) {
      const box = document.createElement("input");
      box.type = "checkbox";
      box.value = group.conversationIds.join(",");
      boxes.push(box);
      const row = el("label", "checkbox-item");
      row.append(box, el("span", "", t("settings.projectConversationsConversationsEntriesHist", { project: group.project, conversations: group.conversations, entries: group.entries, size: formatBytes(group.bytes) })));
      orphanList.appendChild(row);
    }
    orphanBtn.onclick = async () => {
      const selected = boxes.filter((box) => box.checked).flatMap((box) => box.value.split(",").map(Number));
      orphanResult.className = "form-status";
      if (selected.length === 0) {
        orphanResult.textContent = t("settings.checkAtLeastOneOrphanedConversation");
        return;
      }
      // 二次确认（AC-2）：未确认不删除任何数据。票 #750：物理删除属危险操作（danger）。
      if (!(await uiConfirm({ message: t("settings.physicallyDeleteCountOrphanedConversationsIr", { count: selected.length }), danger: true }))) return;
      orphanBtn.disabled = true;
      orphanResult.textContent = t("settings.cleaningUpStopSchedulingAbortTasks2");
      try {
        const response = await fetch("/api/maintenance/orphans", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ conversationIds: selected }),
        });
        const result = await response.json();
        if (!response.ok) {
          orphanResult.className = "form-status err";
          const rejected = (result.rejected ?? []).map((item) => t("settings.conversationIdReason", { id: item.conversationId, reason: item.reason })).join("、");
          orphanResult.textContent = `❌ ${result.error || t("settings.cleanupFailed")}${rejected ? t("settings.rejectedCount", { count: rejected }) : ""}`;
          orphanBtn.disabled = false;
          return;
        }
        const r = result.result ?? {};
        // 票 #733 AC-4：句子主体是单个字典条目；尾部「已拒绝」从句是独立完整条目追加。
        await renderDrawerMaintenance(
          panel,
          t("settings.orphanedConversationCleanupCompleteDurationM", { duration: result.durationMs, conversations: r.conversations ?? 0, entries: r.entries ?? 0, documents: r.documents ?? 0, tasks: r.tasks ?? 0 }) +
            ((result.rejected ?? []).length ? t("settings.rejectedCountStillHaveUnfinishedTasks", { count: (result.rejected).length }) : ""),
        );
      } catch (error) {
        orphanResult.className = "form-status err";
        orphanResult.textContent = `❌ ${error.message}`;
        orphanBtn.disabled = false;
      }
    };
  };
  loadOrphans().catch((error) => {
    orphanList.replaceChildren(el("div", "form-status err", `❌ ${error.message}`));
  });

  // ④.5 备份（票 #450）：列表 / 手动备份 / 校验 / 配置；时间点只读展示维护时间（AC-3）。
  appendBackupSection(panel, config);

  // ⑤ 运行记录保留
  const sec4 = el("div", "drawer-section");
  sec4.appendChild(el("h3", "", t("settings.runHistory")));
  const maxRuns = document.createElement("input");
  maxRuns.type = "number";
  maxRuns.min = "20";
  maxRuns.max = "5000";
  maxRuns.value = String(config.runs.maxEntries);
  maxRuns.onchange = () => save({ runs: { maxEntries: Number(maxRuns.value) } });
  const maxRunsRow = formRow(t("settings.runHistoryEntries"), maxRuns);
  maxRunsRow.firstChild.appendChild(helpTip(t("settings.howManyRecentRunRecordsEach")));
  sec4.appendChild(maxRunsRow);
  panel.appendChild(sec4);

  // ⑥ 上次执行
  const sec5 = el("div", "drawer-section");
  sec5.appendChild(el("h3", "", t("settings.lastRun")));
  const lastLogs = config.lastRuns?.logs;
  const lastDb = config.lastRuns?.database;
  sec5.appendChild(
    el(
      "div",
      "muted",
      lastLogs
        ? t("settings.logsAtRemovedCountFilesFreed", { at: formatDateTime(lastLogs.at), count: lastLogs.removedFiles, size: formatBytes(lastLogs.freedBytes) })
        : t("settings.logsNeverRun"),
    ),
  );
  sec5.appendChild(
    el(
      "div",
      "muted",
      lastDb
        ? t("settings.databaseAtRemovedTasksTasksConversations", { at: formatDateTime(lastDb.at), tasks: lastDb.tasks ?? 0, conversations: lastDb.conversations ?? 0, before: formatBytes(lastDb.sizeBefore), after: formatBytes(lastDb.sizeAfter), error: lastDb.error ? `（${lastDb.error}）` : "" })
        : t("settings.databaseNeverRun"),
    ),
  );
  panel.appendChild(sec5);
}

// ── 系统 Tab ──
/** 票 #314 AC-5：开关选中态 ↔ steerBatchMode 值（开=合并 "all"，关=逐条 "one-at-a-time"）。 */
function steerBatchModeFor(checked) {
  return checked ? "all" : "one-at-a-time";
}

/** 完成提醒三项开关 + 多条引导合并发出（票 #424 / #314）：接线文本被回归测试
 * 钉在 settings.js（设置入口），构建逻辑独立成函数供 system-drawer 调用。 */
export function appendCompletionReminderSwitches(sec4, prefs) {
    // 完成提醒三项独立开关（票 #424）：声音 / 标签页数字 / 系统弹窗，
    // 各自保存即时生效（不刷新页面），互不干扰。
    const soundRow = el("div", "form-row");
    soundRow.appendChild(el("label", "", t("settings.soundOnCompletion")));
    const soundChk = document.createElement("input");
    soundChk.type = "checkbox";
    soundChk.checked = prefs.completionSound !== false;
    soundChk.title = t("settings.playsASoundWhenAConversation");
    soundChk.onchange = async () => {
      setAppPrefs({ ...appPrefs, completionSound: soundChk.checked });
      await savePrefsPatch({ completionSound: soundChk.checked });
    };
    soundRow.appendChild(soundChk);
    sec4.appendChild(soundRow);

    const badgeRow = el("div", "form-row");
    badgeRow.appendChild(el("label", "", t("settings.tabUnreadCount")));
    const badgeChk = document.createElement("input");
    badgeChk.type = "checkbox";
    badgeChk.checked = prefs.unreadTitleBadge !== false;
    badgeChk.title = t("settings.whenOnTheTabTitleIs");
    badgeChk.onchange = async () => {
      setAppPrefs({ ...appPrefs, unreadTitleBadge: badgeChk.checked });
      updateTitleBadge(); // 立即重刷标题，不等下一次状态跃迁。
      await savePrefsPatch({ unreadTitleBadge: badgeChk.checked });
    };
    badgeRow.appendChild(badgeChk);
    sec4.appendChild(badgeRow);

    // 系统弹窗二态（票 #424 AC-3）：启用需用户手势申请权限，申请失败不影响另两项。
    const notifyRow = el("div", "form-row");
    notifyRow.appendChild(el("label", "", t("settings.enableSystemNotifications")));
    const notifyChk = document.createElement("input");
    notifyChk.type = "checkbox";
    notifyChk.checked = (prefs.browserNotify ?? "always") !== "off";
    notifyChk.title = t("settings.showsASystemNotificationWhenA");
    notifyChk.onchange = async () => {
      if (!notifyChk.checked) {
        setAppPrefs({ ...appPrefs, browserNotify: "off" });
        await savePrefsPatch({ browserNotify: "off" });
        notifyHint.textContent = t("settings.systemNotificationsAreOffCompletionReminders");
        notifyHint.className = "muted";
        return;
      }
      // 打开开关就是用户手势，正好用来申请权限
      const result = await requestNotifyPermission();
      if (!result.ok) {
        notifyChk.checked = false;
        setAppPrefs({ ...appPrefs, browserNotify: "off" });
        await savePrefsPatch({ browserNotify: "off" });
        notifyHint.textContent = t("settings.cannotEnableReason", { reason: result.reason });
        notifyHint.className = "muted warn";
        return;
      }
      setAppPrefs({ ...appPrefs, browserNotify: "always" });
      await savePrefsPatch({ browserNotify: "always" });
      notifyHint.textContent = t("settings.remindOnEveryCompletionWhereSystem");
      notifyHint.className = "muted";
    };
    notifyRow.appendChild(notifyChk);
    sec4.appendChild(notifyRow);

    const notifyHint = el("div", "muted",
      typeof Notification === "undefined" || !window.isSecureContext
        ? t("settings.thisEnvironmentDoesNotSupportSystem")
        : t("settings.showsASystemNotificationWhenAn"));
    if (typeof Notification !== "undefined" && Notification.permission === "denied") {
      notifyHint.textContent = t("settings.theBrowserHasDeniedNotificationPermission");
    }
    sec4.appendChild(notifyHint);

    // 票 #314 AC-5：多条引导合并发出（steerBatchMode，默认开）。
    // 开启时多条排队的引导在同一阶段边界一并落进会话流；关闭时一次只落一条。
    // 服务端每次使用时现读 prefs（#312），保存即生效，无需刷新页面。
    const steerBatchRow = el("div", "form-row");
    steerBatchRow.appendChild(el("label", "", t("settings.batchQueuedSteers")));
    const steerBatchChk = document.createElement("input");
    steerBatchChk.type = "checkbox";
    steerBatchChk.checked = (prefs.steerBatchMode ?? "all") === "all";
    steerBatchChk.title = t("settings.onMultipleQueuedSteersAreInserted");
    steerBatchChk.onchange = async () => {
      await savePrefsPatch({ steerBatchMode: steerBatchModeFor(steerBatchChk.checked) });
    };
    steerBatchRow.appendChild(steerBatchChk);
    sec4.appendChild(steerBatchRow);
}

/** 「＋ 新建直属 Agent」按钮：标签与打开动作 openAgentEditor({ scope, … }) 被
 *  remove-agents-tab 回归测试钉在 settings.js（设置入口）；列表主体在
 *  js/agent-editor.js 的 appendDirectAgentsSection。 */
/** 技能来源标签：tree-tag drawer-tag-* 类名被 actor-status-dot 回归测试钉在
 *  settings.js（设置入口）；技能抽屉主体在 js/skills-drawer.js。 */
export function skillSourceTag(source) {
  return el("span", `tree-tag drawer-tag-${source}`);
}

export function createNewDirectAgentButton(title, onOpen) {
  const add = el("button", "btn-secondary direct-agents-add", t("settings.newDirectSubAgent"));
  add.type = "button";
  add.title = title;
  add.onclick = onOpen;
  return add;
}

export function appendAgentCheckboxGroup(container, {
  title,
  description,
  choices,
  selectedValues,
  disabledWhen = () => false,
  checkedWhen = (choice) => selectedValues.has(choice.value),
  onChange = () => {},
}) {
  const section = el("section", "agent-editor-section");
  const titleEl = el("div", "agent-editor-section-title", title);
  titleEl.appendChild(helpTip(description));
  section.appendChild(titleEl);
  const grid = el("div", "agent-option-grid");
  if (choices.length === 0) grid.appendChild(el("div", "muted", t("settings.nothingToChoose")));
  const items = [];
  for (const choice of choices) {
    const label = el("label", "agent-option");
    if (choice.note) label.title = choice.note;
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.value = choice.value;
    checkbox.onchange = () => {
      if (checkbox.checked) selectedValues.add(choice.value);
      else selectedValues.delete(choice.value);
      onChange(choice);
      refresh();
    };
    label.appendChild(checkbox);
    const text = el("span", "agent-option-text", choice.label);
    label.appendChild(text);
    if (choice.note) label.appendChild(el("span", "agent-option-note", choice.note));
    grid.appendChild(label);
    items.push({ choice, label, checkbox });
  }
  // disabledWhen / checkedWhen 都是纯函数，统一在这里应用，便于联动（如启用 skill 后锁住 read）。
  function refresh() {
    for (const { choice, label, checkbox } of items) {
      const disabled = disabledWhen(choice);
      checkbox.disabled = disabled;
      checkbox.checked = checkedWhen(choice);
      // #567 AC-4：被条件锁住的项必须带 title 说明原因；有 note 用 note，否则补通用文案。
      if (disabled && !label.title) label.title = t("settings.notAvailableUnderTheCurrentConfiguration");
    }
  }
  refresh();
  section.appendChild(grid);
  container.appendChild(section);
  return { refresh };
}

/** 工具分组面板：内置 / 系统 / 报告 / 高级各成一组。
 *  不可用项置灰并显示原因，锁定项显示 🔒（例如助理的 subagent）。 */
export function appendToolGroups(container, { catalog, selected, onChange = () => {} }) {
  const section = el("section", "agent-editor-section");
  const toolsTitle = el("div", "agent-editor-section-title", t("settings.tools"));
  toolsTitle.appendChild(helpTip(t("settings.checkedMeansEnabledUncheckedMeansAbsent")));
  section.appendChild(toolsTitle);
  const items = [];
  for (const group of catalog.groups ?? []) {
    const block = el("div", "tool-group");
    block.appendChild(el("div", "tool-group-title", group.name));
    const grid = el("div", "agent-option-grid");
    for (const tool of group.tools ?? []) {
      const label = el("label", "agent-option");
      // #567 AC-4：禁用项（锁定 / 不可用）必须带 title 说明原因；无 reason 时补通用文案。
      if (tool.reason) label.title = tool.reason;
      else if (tool.locked === true) label.title = t("settings.requiredByThePlatformCannotBe");
      else if (tool.available === false) label.title = t("settings.notAvailableForTheCurrentRole");
      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.value = tool.name;
      // locked = 平台强制项（后端每次都会补回），不可取消勾选。
      checkbox.disabled = tool.available === false || tool.locked === true;
      checkbox.checked = selected.has(tool.name) || tool.locked === true;
      // 强制项也计入提交集：它必然生效，提交与否不影响后端结果。
      if (tool.locked === true) selected.add(tool.name);
      checkbox.onchange = () => {
        if (checkbox.checked) selected.add(tool.name);
        else selected.delete(tool.name);
        onChange();
      };
      label.appendChild(checkbox);
      label.appendChild(el("span", "agent-option-text", tool.label ?? tool.name));
      if (tool.locked) label.appendChild(el("span", "agent-option-note", t("settings.required")));
      else if (tool.available === false) label.appendChild(el("span", "agent-option-note", tool.reason ?? t("settings.unavailable")));
      grid.appendChild(label);
      items.push({ tool, checkbox, label });
    }
    block.appendChild(grid);
    section.appendChild(block);
  }
  if (!(catalog.groups ?? []).length) section.appendChild(el("div", "muted", t("settings.theToolCatalogIsEmpty")));
  container.appendChild(section);
  return {
    refresh() {
      for (const { tool, checkbox } of items) {
        checkbox.checked = selected.has(tool.name) || tool.locked === true;
        checkbox.disabled = tool.available === false || tool.locked === true;
      }
    },
  };
}

/**
 * 渲染「上级遗传提示词」只读文本框（#431 AC-2：只读 + 复用 .cfg-textarea）。
 * 无任何上级条目时显示「暂无遗传提示词」空态（不给空白框）。
 *
 * @param {object} options
 * @param {string} options.project   项目名
 * @param {string|null} options.path Agent 路径；助理/无确定路径时传 null（AC-5）
 * @param {boolean} [options.excludeSelf=true] 是否排除 self 层。编辑已落盘 Agent /
 *        助理时排除；新建 Agent 尚未落盘，取其上级路径的链时整条都是上级，不排除。
 */
export async function appendUpstreamHeredityBox(container, { project, path, excludeSelf = true }) {
  container.appendChild(helpTip(t("settings.upstreamHeredityPromptsReadOnlyInherited")));
  let chain;
  try {
    const query = path ? `&path=${encodeURIComponent(path)}` : "";
    const response = await fetch(`/api/agents/heredity-preview?project=${encodeURIComponent(project)}${query}`);
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || t("common.loadFailed"));
    chain = data.chain ?? [];
  } catch (error) {
    container.appendChild(el("div", "muted agent-editor-section-desc", t("settings.failedToLoadUpstreamHeredityPrompts", { message: error.message })));
    return;
  }
  const upstream = excludeSelf ? excludeSelfHeredityLayers(chain) : chain;
  // 无任何上级条目：沿用「暂无遗传提示词」语义的空态，不给空白框（AC-2）。
  if (upstream.length === 0) {
    container.appendChild(el("div", "muted heredity-upstream-empty", t(HEREDITY_UPSTREAM_EMPTY_KEY)));
    return;
  }
  const box = document.createElement("textarea");
  box.className = "cfg-textarea agent-upstream-heredity-input";
  box.rows = 6;
  box.readOnly = true;
  box.value = formatUpstreamHeredityText(upstream);
  container.appendChild(box);
}
