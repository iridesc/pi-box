import { formRow, setCfgSettings } from "../app.js";

import { HEREDITY_UPSTREAM_EMPTY, excludeSelfHeredityLayers, formatUpstreamHeredityText, openAgentEditor } from "./agent-editor.js";
import { appendBackupSection } from "./backup-section.js";
import { savePrefsPatch } from "./branding.js";
import { COMPACTION_DEFAULTS, COMPACTION_PERCENT_RANGE, deriveCompactionForm, readCompactionPercent } from "./compaction-form.js";
import { formatBytes } from "./format-bytes.js";
import { helpTip } from "./help-tip.js";
import { THINKING_LEVEL_ALL, applyModelSettings, cfgCurrentSource, cfgEnabledModels, cfgModelThinkingLevels, cfgNewSource, cfgSourceModels, collectModelLimits, parseSourceRetryInput, sourceById } from "./model-source-form.js";
import { appPrefs, requestNotifyPermission, setAppPrefs, updateTitleBadge } from "./notifications.js";

import { el } from "./snapshot.js";
import { formatDateTime } from "./views.js";

// #327 拆分：系统设置弹窗（各 Tab）与两栏弹窗骨架、助理/Agent 编辑弹窗（含自动压缩表单）。

/** 自动压缩配置模块：返回容器与读值函数。表单里三个输入框允许留空（→ 用默认值）。 */
export function appendCompactionSection(container, { compaction, readOnly = false } = {}) {
  const initial = deriveCompactionForm(compaction);
  const section = el("section", "agent-editor-section compaction-section");
  const title = el("div", "agent-editor-section-title", "🗜 自动压缩");
  title.appendChild(helpTip("上下文占到窗口的百分比时由后台/请求边界自动压缩（durable 的阈值压缩）。未开启时只能用会话页顶部的手动「压缩上下文」。"));
  section.appendChild(title);

  const enabledWrap = el("label", "checkbox-item");
  const enabledInput = document.createElement("input");
  enabledInput.type = "checkbox";
  enabledInput.checked = initial.enabled;
  enabledInput.disabled = readOnly;
  enabledWrap.append(enabledInput, el("span", "", "开启自动压缩"));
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
  const thresholdInput = field("压缩阈值（%）", initial.threshold, "默认 90");
  const backgroundInput = field("后台压缩起点（%）", initial.backgroundStart, "默认 80");
  const keepInput = field("压缩保留比例（%）", initial.keepRatio, "默认 30",
    "保留比例 = 摘要后原样保留的最近上下文占窗口的百分比；起点 ≥ 阈值时不启用后台压缩（只在请求边界阻塞压缩）。");

  /** 读出 { compaction } 或 { error }。留空的百分比按默认值提交（不写空值让后端报错）。 */
  function collect() {
    const read = (input, label, fallback) => {
      if (String(input.value ?? "").trim() === "") return { value: fallback };
      return readCompactionPercent(input.value, label);
    };
    const t = read(thresholdInput, "压缩阈值", COMPACTION_DEFAULTS.threshold);
    if (t.error) return { error: t.error };
    const b = read(backgroundInput, "后台压缩起点", COMPACTION_DEFAULTS.backgroundStart);
    if (b.error) return { error: b.error };
    const k = read(keepInput, "压缩保留比例", COMPACTION_DEFAULTS.keepRatio);
    if (k.error) return { error: k.error };
    return { compaction: { enabled: enabledInput.checked, threshold: t.value, backgroundStart: b.value, keepRatio: k.value } };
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
  return el("div", "muted agent-parent-hint", "⚠ 上级定义已失效（上级定义不在了）。请先恢复上级定义后再保存。");
}

export function mcpEmptyTip() {
  return el("div", "muted", "（还没有配置任何 MCP 服务）");
}

/** 模型作用域说明气泡（助理编辑器 / Agent 编辑器各一处）。
 *  票 #668 AC-2：二选一——具体模型或模型组。
 *  文案与出现次数被 help-tip 回归测试钉在 settings.js（设置入口），
 *  因此两个编辑器各引用一个本模块工厂，而不是各自内联同样的 helpTip 文案。 */
export function assistantModelScopeTip() {
  return helpTip("二选一：provider/modelId 精确指定，或整组引用模型组（保存为 group:<组 id>）；不指定则跟随全局默认模型。");
}

export function agentModelScopeTip() {
  return helpTip("二选一：provider/modelId 精确指定，或整组引用模型组（保存为 group:<组 id>）；不指定则跟随全局默认模型。");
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
      "stopping-scheduler": "停止定时任务调度",
      "aborting-tasks": "中断运行中的任务",
      "closing-harness": "关闭后台 Harness",
      "cleaning-database": "清理并压缩数据库",
      "cleaning-destroyed-projects": "清理已删项目数据",
      "cleaning-orphan-conversations": "清理孤儿会话",
      "starting-harness": "重新启动 Harness",
    }[step] ?? step
  );
}

export async function renderDrawerMaintenance(panel, flash) {
  panel.innerHTML = `<div class="drawer-loading">加载中…</div>`;
  let status;
  try {
    status = await (await fetch("/api/maintenance/status")).json();
  } catch (error) {
    panel.innerHTML = `<div class="drawer-section">读取失败：${error.message}</div>`;
    return;
  }
  const { config, database, logs, maintenance } = status;
  panel.innerHTML = "";
  if (flash) panel.appendChild(el("div", "maintenance-flash", flash));

  // ① 占用概览
  const sec1 = el("div", "drawer-section");
  const overviewTitle = el("h3", "", "📊 占用概览");
  overviewTitle.appendChild(helpTip("运行中的数据主要在 WAL 里，服务正常关闭时会合并进主库；「清理并压缩」后才会真正缩小文件。"));
  sec1.appendChild(overviewTitle);
  const table = el("table", "kv-table");
  const rows = [
    ["数据库文件", formatBytes(database.sqlite)],
    ["WAL / SHM", formatBytes(database.wal + database.shm)],
    ["数据库合计", formatBytes(database.total)],
    ["运行日志", `${formatBytes(logs.total)}（${logs.files} 个文件）`],
  ];
  for (const [k, v] of rows) {
    const tr = el("tr");
    tr.appendChild(el("td", "k", k));
    tr.appendChild(el("td", "v", v));
    table.appendChild(tr);
  }
  sec1.appendChild(table);
  const refresh = el("button", "btn-secondary", "刷新");
  refresh.onclick = () => renderDrawerMaintenance(panel);
  sec1.appendChild(refresh);
  if (maintenance) {
    sec1.appendChild(el("div", "maintenance-busy", `维护进行中：${maintenanceStepLabel(maintenance.step)}…`));
  }
  panel.appendChild(sec1);

  const save = async (patch, hint) => {
    const response = await fetch("/api/maintenance/config", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    });
    const result = await response.json();
    if (!response.ok) {
      alert(`保存失败：${result.error || "未知错误"}`);
      return;
    }
    if (hint) hint(result.config);
  };

  // ② 日志文件清理
  const sec2 = el("div", "drawer-section");
  sec2.appendChild(el("h3", "", "🗂 日志文件清理"));
  const logDays = document.createElement("input");
  logDays.type = "number";
  logDays.min = "0";
  logDays.max = "365";
  logDays.value = String(config.logs.retentionDays);
  logDays.onchange = () => save({ logs: { retentionDays: Number(logDays.value) } });
  const logRow = formRow("默认保留天数", logDays);
  logRow.firstChild.appendChild(helpTip("0 = 不自动删除。单个定时任务可在任务里单独设置保留天数，优先生效。"));
  sec2.appendChild(logRow);

  const maxMb = document.createElement("input");
  maxMb.type = "number";
  maxMb.min = "1";
  maxMb.max = "1024";
  maxMb.value = String(Math.round(config.logs.maxRunBytes / 1024 / 1024));
  maxMb.onchange = () => save({ logs: { maxRunBytes: Number(maxMb.value) * 1024 * 1024 } });
  const maxMbRow = formRow("单次输出上限", maxMb);
  maxMbRow.firstChild.appendChild(helpTip("单位 MB。命令输出超过该值后截断，避免单个任务撑爆磁盘。"));
  sec2.appendChild(maxMbRow);

  const autoPrune = document.createElement("input");
  autoPrune.type = "checkbox";
  autoPrune.checked = config.logs.autoPrune !== false;
  autoPrune.onchange = () => save({ logs: { autoPrune: autoPrune.checked } });
  const autoPruneWrap = el("label", "checkbox-item");
  autoPruneWrap.append(autoPrune, el("span", "", "按规则自动清理日志（每天到点一次，与系统维护同一时间点，不中断服务）"));
  sec2.appendChild(autoPruneWrap);

  const pruneBtn = el("button", "btn-secondary", "立即清理日志");
  const logResult = el("div", "form-status");
  pruneBtn.onclick = async () => {
    pruneBtn.disabled = true;
    logResult.className = "form-status";
    logResult.textContent = "正在清理…";
    const response = await fetch("/api/maintenance/logs", { method: "POST" });
    const result = await response.json();
    pruneBtn.disabled = false;
    if (!response.ok) {
      logResult.className = "form-status err";
      logResult.textContent = `❌ ${result.error || "清理失败"}`;
      return;
    }
    await renderDrawerMaintenance(
      panel,
      `✅ 日志清理完成：删除 ${result.result.removedFiles} 个文件，释放 ${formatBytes(result.result.freedBytes)}`,
    );
  };
  sec2.append(pruneBtn, logResult);
  panel.appendChild(sec2);

  // ③ 数据库清理
  const sec3 = el("div", "drawer-section");
  sec3.appendChild(el("h3", "", "🗄 数据库清理"));
  const dbDays = document.createElement("input");
  dbDays.type = "number";
  dbDays.min = "0";
  dbDays.max = "3650";
  dbDays.value = String(config.database.retentionDays);
  dbDays.onchange = () => save({ database: { retentionDays: Number(dbDays.value) } });
  const dbDaysRow = formRow("保留天数", dbDays);
  dbDaysRow.firstChild.appendChild(helpTip("删除早于该天数的已结束任务，以及它们拥有的独立会话（日志里的一次运行一个会话）。0 = 不删除。"));
  sec3.appendChild(dbDaysRow);

  const vacuum = document.createElement("input");
  vacuum.type = "checkbox";
  vacuum.checked = config.database.vacuum !== false;
  vacuum.onchange = () => save({ database: { vacuum: vacuum.checked } });
  const vacuumWrap = el("label", "checkbox-item");
  vacuumWrap.append(vacuum, el("span", "", "清理后压缩数据库（VACUUM，需要约等于库大小的临时磁盘空间）"));
  sec3.appendChild(vacuumWrap);

  const autoMaintenance = document.createElement("input");
  autoMaintenance.type = "checkbox";
  autoMaintenance.checked = config.database.autoMaintenance !== false;
  autoMaintenance.onchange = () => save({ database: { autoMaintenance: autoMaintenance.checked } });
  const autoMaintenanceWrap = el("label", "checkbox-item");
  autoMaintenanceWrap.append(autoMaintenance, el("span", "", "每天自动维护（备份与所有清理都在同一时间点执行，仅在确认没有任务运行时执行）"));
  sec3.appendChild(autoMaintenanceWrap);

  const autoAt = document.createElement("input");
  autoAt.type = "time";
  autoAt.value = config.database.autoMaintenanceAt;
  autoAt.onchange = () => save({ database: { autoMaintenanceAt: autoAt.value } });
  const autoAtRow = formRow("自动维护时间", autoAt);
  autoAtRow.firstChild.appendChild(helpTip("系统维护的唯一时间点：到点后先做备份（清理前的快照），再做日志清理、待销毁与数据库清理。"));
  sec3.appendChild(autoAtRow);

  const compactBtn = el("button", "btn-primary", "立即清理并压缩");
  const dbResult = el("div", "form-status");
  compactBtn.onclick = async () => {
    if (!confirm("执行期间会短暂停止后台任务（运行中的命令与模型生成会被中断），并在清理后自动恢复。继续？")) return;
    compactBtn.disabled = true;
    dbResult.className = "form-status";
    dbResult.textContent = "正在清理：停止调度 → 中断任务 → 关闭 Harness → 清理压缩 → 重启…";
    try {
      const response = await fetch("/api/maintenance/database", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ retentionDays: Number(dbDays.value), vacuum: vacuum.checked }),
      });
      const result = await response.json();
      if (!response.ok) {
        dbResult.className = "form-status err";
        dbResult.textContent = `❌ ${result.error || "清理失败"}`;
        return;
      }
      const r = result.result ?? {};
      await renderDrawerMaintenance(
        panel,
        `✅ 数据库清理完成（${result.durationMs} ms）：删除任务 ${r.tasks ?? 0}、会话 ${r.conversations ?? 0}、` +
          `消息 ${r.entries ?? 0}、提交 ${r.submissions ?? 0}、文档 ${r.documents ?? 0}；` +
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
  const orphanTitle = el("h3", "", "🧹 孤儿会话清理");
  orphanTitle.appendChild(helpTip("孤儿会话：会话元数据中的项目名指向已不存在项目的会话。勾选并二次确认后才会物理删除（不可恢复），删除期间服务短暂不可用、结束后自动恢复。系统不会在启动时自动对账删库。"));
  secOrphan.appendChild(orphanTitle);
  const orphanList = el("div", "orphan-list");
  orphanList.appendChild(el("div", "muted", "正在加载…"));
  secOrphan.appendChild(orphanList);
  const orphanBtn = el("button", "btn-danger", "清理选中的孤儿会话");
  orphanBtn.disabled = true;
  const orphanResult = el("div", "form-status");
  secOrphan.append(orphanBtn, orphanResult);
  panel.appendChild(secOrphan);

  const loadOrphans = async () => {
    let data;
    try {
      const response = await fetch("/api/maintenance/orphans");
      data = await response.json();
      if (!response.ok) throw new Error(data.error || "加载失败");
    } catch (error) {
      if (!orphanList.isConnected) return;
      orphanList.replaceChildren(el("div", "form-status err", `❌ ${error.message}`));
      return;
    }
    if (!orphanList.isConnected) return;
    const groups = data.orphans ?? [];
    if (groups.length === 0) {
      orphanList.replaceChildren(el("div", "muted", "没有孤儿会话。"));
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
      row.append(box, el("span", "", `${group.project}：${group.conversations} 个会话 · ${group.entries} 条历史 · ${formatBytes(group.bytes)}`));
      orphanList.appendChild(row);
    }
    orphanBtn.onclick = async () => {
      const selected = boxes.filter((box) => box.checked).flatMap((box) => box.value.split(",").map(Number));
      orphanResult.className = "form-status";
      if (selected.length === 0) {
        orphanResult.textContent = "请先勾选至少一个孤儿会话。";
        return;
      }
      // 二次确认（AC-2）：未确认不删除任何数据。
      if (!confirm(`将物理删除 ${selected.length} 个孤儿会话（不可恢复、无回收站）。删除走维护窗口，期间服务短暂不可用。继续？`)) return;
      orphanBtn.disabled = true;
      orphanResult.textContent = "正在清理：停调度 → 中止任务 → 离线删除 → 重启…";
      try {
        const response = await fetch("/api/maintenance/orphans", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ conversationIds: selected }),
        });
        const result = await response.json();
        if (!response.ok) {
          orphanResult.className = "form-status err";
          const rejected = (result.rejected ?? []).map((item) => `会话 #${item.conversationId}（${item.reason}）`).join("、");
          orphanResult.textContent = `❌ ${result.error || "清理失败"}${rejected ? `；已拒绝：${rejected}` : ""}`;
          orphanBtn.disabled = false;
          return;
        }
        const r = result.result ?? {};
        await renderDrawerMaintenance(
          panel,
          `✅ 孤儿会话清理完成（${result.durationMs} ms）：删除会话 ${r.conversations ?? 0}、历史条目 ${r.entries ?? 0}、文档 ${r.documents ?? 0}、任务 ${r.tasks ?? 0}` +
            ((result.rejected ?? []).length ? `；已拒绝 ${(result.rejected).length} 个（仍有未结束任务）` : ""),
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
  sec4.appendChild(el("h3", "", "📜 运行记录"));
  const maxRuns = document.createElement("input");
  maxRuns.type = "number";
  maxRuns.min = "20";
  maxRuns.max = "5000";
  maxRuns.value = String(config.runs.maxEntries);
  maxRuns.onchange = () => save({ runs: { maxEntries: Number(maxRuns.value) } });
  const maxRunsRow = formRow("运行记录条数", maxRuns);
  maxRunsRow.firstChild.appendChild(helpTip("每个定时任务在 schedules.json 里保留的最近运行记录数量。"));
  sec4.appendChild(maxRunsRow);
  panel.appendChild(sec4);

  // ⑥ 上次执行
  const sec5 = el("div", "drawer-section");
  sec5.appendChild(el("h3", "", "🕒 上次执行"));
  const lastLogs = config.lastRuns?.logs;
  const lastDb = config.lastRuns?.database;
  sec5.appendChild(
    el(
      "div",
      "muted",
      lastLogs
        ? `日志：${formatDateTime(lastLogs.at)} 删除 ${lastLogs.removedFiles} 个文件，释放 ${formatBytes(lastLogs.freedBytes)}`
        : "日志：尚未执行",
    ),
  );
  sec5.appendChild(
    el(
      "div",
      "muted",
      lastDb
        ? `数据库：${formatDateTime(lastDb.at)} 删除任务 ${lastDb.tasks ?? 0} / 会话 ${lastDb.conversations ?? 0}，${formatBytes(lastDb.sizeBefore)} → ${formatBytes(lastDb.sizeAfter)}${lastDb.error ? `（${lastDb.error}）` : ""}`
        : "数据库：尚未执行",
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
    soundRow.appendChild(el("label", "", "完成时声音"));
    const soundChk = document.createElement("input");
    soundChk.type = "checkbox";
    soundChk.checked = prefs.completionSound !== false;
    soundChk.title = "会话跑完进入未读时播一声提示音。";
    soundChk.onchange = async () => {
      setAppPrefs({ ...appPrefs, completionSound: soundChk.checked });
      await savePrefsPatch({ completionSound: soundChk.checked });
    };
    soundRow.appendChild(soundChk);
    sec4.appendChild(soundRow);

    const badgeRow = el("div", "form-row");
    badgeRow.appendChild(el("label", "", "标签页未读数字"));
    const badgeChk = document.createElement("input");
    badgeChk.type = "checkbox";
    badgeChk.checked = prefs.unreadTitleBadge !== false;
    badgeChk.title = "开启时标签页标题前缀显示 (N) 未读数；关闭时标题文本保留，只是不加数字。";
    badgeChk.onchange = async () => {
      setAppPrefs({ ...appPrefs, unreadTitleBadge: badgeChk.checked });
      updateTitleBadge(); // 立即重刷标题，不等下一次状态跃迁。
      await savePrefsPatch({ unreadTitleBadge: badgeChk.checked });
    };
    badgeRow.appendChild(badgeChk);
    sec4.appendChild(badgeRow);

    // 系统弹窗二态（票 #424 AC-3）：启用需用户手势申请权限，申请失败不影响另两项。
    const notifyRow = el("div", "form-row");
    notifyRow.appendChild(el("label", "", "启用系统通知"));
    const notifyChk = document.createElement("input");
    notifyChk.type = "checkbox";
    notifyChk.checked = (prefs.browserNotify ?? "always") !== "off";
    notifyChk.title = "会话跑完进入未读时弹系统通知（需 HTTPS 或 localhost）。";
    notifyChk.onchange = async () => {
      if (!notifyChk.checked) {
        setAppPrefs({ ...appPrefs, browserNotify: "off" });
        await savePrefsPatch({ browserNotify: "off" });
        notifyHint.textContent = "已关闭系统通知；完成提醒由声音与标签页数字承担。";
        notifyHint.className = "muted";
        return;
      }
      // 打开开关就是用户手势，正好用来申请权限
      const result = await requestNotifyPermission();
      if (!result.ok) {
        notifyChk.checked = false;
        setAppPrefs({ ...appPrefs, browserNotify: "off" });
        await savePrefsPatch({ browserNotify: "off" });
        notifyHint.textContent = `⚠️ 无法开启：${result.reason}`;
        notifyHint.className = "muted warn";
        return;
      }
      setAppPrefs({ ...appPrefs, browserNotify: "always" });
      await savePrefsPatch({ browserNotify: "always" });
      notifyHint.textContent = "每次跑完都提醒；系统通知不可用的环境靠声音与标签页数字。";
      notifyHint.className = "muted";
    };
    notifyRow.appendChild(notifyChk);
    sec4.appendChild(notifyRow);

    const notifyHint = el("div", "muted",
      typeof Notification === "undefined" || !window.isSecureContext
        ? "当前环境不支持系统通知（需要 HTTPS 或 localhost），完成提醒靠声音与标签页未读数字。"
        : "Agent 回复完成后弹系统通知；系统通知不可用时靠声音与标签页未读数字。");
    if (typeof Notification !== "undefined" && Notification.permission === "denied") {
      notifyHint.textContent = "浏览器已拒绝本站通知权限，需要到站点设置里手动允许后才能开启。";
    }
    sec4.appendChild(notifyHint);

    // 票 #314 AC-5：多条引导合并发出（steerBatchMode，默认开）。
    // 开启时多条排队的引导在同一阶段边界一并落进会话流；关闭时一次只落一条。
    // 服务端每次使用时现读 prefs（#312），保存即生效，无需刷新页面。
    const steerBatchRow = el("div", "form-row");
    steerBatchRow.appendChild(el("label", "", "多条引导合并发出"));
    const steerBatchChk = document.createElement("input");
    steerBatchChk.type = "checkbox";
    steerBatchChk.checked = (prefs.steerBatchMode ?? "all") === "all";
    steerBatchChk.title = "开启：多条排队的引导在同一阶段边界一并插入会话；关闭：一次只插入一条。";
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
  const add = el("button", "btn-secondary direct-agents-add", "＋ 新建直属 Agent");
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
  if (choices.length === 0) grid.appendChild(el("div", "muted", "（暂无可选项）"));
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
      if (disabled && !label.title) label.title = "当前配置下不可选";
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
  const toolsTitle = el("div", "agent-editor-section-title", "工具");
  toolsTitle.appendChild(helpTip("勾选即启用，没勾就是没有（不会自动继承）。灰掉的是当前角色不可用项。"));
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
      else if (tool.locked === true) label.title = "平台必需项，不可取消勾选";
      else if (tool.available === false) label.title = "当前角色不可用";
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
      if (tool.locked) label.appendChild(el("span", "agent-option-note", "🔒 必需"));
      else if (tool.available === false) label.appendChild(el("span", "agent-option-note", tool.reason ?? "不可用"));
      grid.appendChild(label);
      items.push({ tool, checkbox, label });
    }
    block.appendChild(grid);
    section.appendChild(block);
  }
  if (!(catalog.groups ?? []).length) section.appendChild(el("div", "muted", "（工具目录为空）"));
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
  container.appendChild(helpTip("上级遗传提示词（只读）：上级层按「系统 → 项目助理 → 祖先」从外到内继承，不含本层；一行一条，前缀 [来源]。"));
  let chain;
  try {
    const query = path ? `&path=${encodeURIComponent(path)}` : "";
    const response = await fetch(`/api/agents/heredity-preview?project=${encodeURIComponent(project)}${query}`);
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "加载失败");
    chain = data.chain ?? [];
  } catch (error) {
    container.appendChild(el("div", "muted agent-editor-section-desc", `⚠ 上级遗传提示词加载失败：${error.message}`));
    return;
  }
  const upstream = excludeSelf ? excludeSelfHeredityLayers(chain) : chain;
  // 无任何上级条目：沿用「暂无遗传提示词」语义的空态，不给空白框（AC-2）。
  if (upstream.length === 0) {
    container.appendChild(el("div", "muted heredity-upstream-empty", HEREDITY_UPSTREAM_EMPTY));
    return;
  }
  const box = document.createElement("textarea");
  box.className = "cfg-textarea agent-upstream-heredity-input";
  box.rows = 6;
  box.readOnly = true;
  box.value = formatUpstreamHeredityText(upstream);
  container.appendChild(box);
}
