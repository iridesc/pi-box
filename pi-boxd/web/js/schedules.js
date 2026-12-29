// 票 #482：app.js / settings.js 拆分后的职责模块。
import { formRow, refresh, render, scheduleAssistantRoleLabel, selected, setMobilePanel, setSelected } from "../app.js";
import { claimModal, releaseModal } from "./modal-guard.js";
import { el, schedulesCache, state } from "./snapshot.js";
import { selectField, setSelectOptions } from "./select-field.js";
import { helpTip } from "./help-tip.js";
import { toggleSwitch, setToggleSwitchChecked, setToggleSwitchLabel, toggleSwitchChecked } from "./toggle-switch.js";
import { uiConfirm } from "./ui-dialog.js";
import { formatDateTime } from "./views.js";
import { t } from "./i18n.js";

function timezoneLabel(value) {
  return ({ "Asia/Shanghai": t("sched.beijingTime"), "Asia/Tokyo": t("sched.tokyoTime"), "Europe/London": t("sched.londonTime"), "America/New_York": t("sched.newYorkTime"), UTC: t("sched.coordinatedUniversalTime") })[value] || value;
}

export async function reloadSchedules(project) {
  const response = await fetch(`/api/schedules?project=${encodeURIComponent(project)}`);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || t("sched.failedToLoadSchedules"));
  schedulesCache[project] = data.schedules ?? [];
  scheduleRunsCache[project] = data.runs ?? [];
  if (state) state.schedulesByProject = schedulesCache;
  return data;
}

let scheduleRunsCache = {};

// 票 #733：只存 key，渲染时 t()（AC-7）；"LLM" 一词不翻译。
const SCHEDULE_KIND_LABEL = {
  command: "sched.command",
  llm: null,
  "command+llm": "sched.commandLlm",
};

function scheduleKindLabel(schedule) {
  const kind = schedule.kind ?? (schedule.command ? (schedule.llm ? "command+llm" : "command") : "llm");
  const labelKey = SCHEDULE_KIND_LABEL[kind];
  if (labelKey === undefined) return kind;
  return labelKey ? t(labelKey) : "LLM";
}

function runStatusLabel(run) {
  if (!run) return null;
  if (run.status === "skipped-running") return t("sched.skippedThePreviousRunIsStill");
  // 空跳（票 #48）：命令退出码 3，跳过 LLM 段；与 skipped-running 区分。
  if (run.status === "skipped") return t("sched.skippedEmptyRun");
  if (run.status === "submitted") return t("sched.submitted");
  const parts = [run.status === "completed" ? t("sched.done") : run.status === "aborted" ? t("sched.aborted") : t("sched.failed")];
  if (run.exitCode !== undefined && run.exitCode !== null) parts.push(`exit ${run.exitCode}`);
  if (typeof run.durationMs === "number") parts.push(`${(run.durationMs / 1000).toFixed(1)}s`);
  if (run.llmStatus && run.llmStatus !== "none") parts.push(`LLM ${run.llmStatus}`);
  return parts.join(" · ");
}

/** 票 #454 AC-1/AC-2：只改 enabled 的后端调用（不进编辑弹窗）。
 * 失败时抛中文错误，由调用方展示。 */
async function setScheduleEnabled(project, id, enabled) {
  const response = await fetch("/api/schedules/enabled", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ project, id, enabled }),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || t("sched.failedToToggleTheEnabledState"));
  return result;
}

function scheduleToggleLabel(enabled) {
  return enabled ? t("common.clickToDisable") : t("common.clickToEnable");
}

export function fillScheduleList(body, project, schedules) {
  body.replaceChildren();
  if (schedules.length === 0) {
    body.appendChild(el("div", "schedule-empty", t("sched.noSchedulesYetClickNewSchedule")));
    return;
  }
  for (const schedule of schedules) {
    const card = el("div", "schedule-card");
    if (selected?.scheduleId === schedule.id) card.classList.add("selected");
    const title = el("div", "schedule-card-title");
    // 票 #454 AC-1 / #565：启用/停用改用滑动开关（无控件文字，语义靠 title），
    // 落位标题行最右端；端点与 payload 不变。
    const enabledNow = Boolean(schedule.enabled);
    const enabledToggle = toggleSwitch({
      checked: enabledNow,
      label: scheduleToggleLabel(enabledNow),
      onChange: async (checked) => {
        enabledToggle.disabled = true;
        try {
          await setScheduleEnabled(project, schedule.id, checked);
          await reloadSchedules(project);
          fillScheduleList(body, project, schedulesCache[project] ?? []);
        } catch (error) {
          // 失败回滚：状态与动作文案同步回滚后的状态，避免 aria-label/title 与实际不符。
          setToggleSwitchChecked(enabledToggle, enabledNow);
          setToggleSwitchLabel(enabledToggle, scheduleToggleLabel(enabledNow));
          enabledToggle.disabled = false;
          card.appendChild(el("div", "form-status err", `❌ ${error.message}`));
        }
      },
    });
    title.appendChild(el("span", "schedule-kind", scheduleKindLabel(schedule)));
    title.appendChild(el("strong", "", schedule.name));
    // 开关必须在 kind/名称之后追加（margin-left:auto 只推右缘、不改顺序，#565 F-1）。
    title.appendChild(enabledToggle);
    card.appendChild(title);
    card.appendChild(el("div", "schedule-cron", schedule.description || t("sched.customTimeRule")));
    card.appendChild(el("div", "muted schedule-timezone", t("sched.timeZoneLabelZone", { label: timezoneLabel(schedule.timezone), zone: schedule.timezone })));

    if (schedule.command?.run) {
      card.appendChild(el("div", "schedule-prompt schedule-command", t("sched.commandCommand", { command: schedule.command.run })));
    }
    if (schedule.llm?.prompt) {
      const agentLabel = schedule.llm.agent && schedule.llm.agent !== "assistant"
        ? String(schedule.llm.agent).replace(/^agent:/, "")
        : t("sched.projectAssistant");
      const sessionLabel = schedule.llm.session === "persistent" ? t("sched.reuseTheAssistantConversation") : t("sched.newConversationEachRun");
      card.appendChild(el("div", "muted schedule-session-mode", `LLM：${agentLabel} · ${sessionLabel}`));
      // 票 #490 AC-4/AC-5：LLM 段提示词默认只展示前 120 字符，超长以 … 结尾；
      // 全文仅在定时任务编辑弹窗中查看，卡片上不提供展开入口。
      const displayPrompt = schedule.llm.prompt.length > 120
        ? `${schedule.llm.prompt.slice(0, 120)}…`
        : schedule.llm.prompt;
      card.appendChild(el("div", "schedule-prompt", displayPrompt));
    } else if (!schedule.command?.run) {
      card.appendChild(el("div", "schedule-prompt", schedule.prompt || ""));
    }
    if (schedule.log?.retentionDays !== undefined) {
      card.appendChild(el("div", "muted", t("sched.logRetentionDaysDays", { days: schedule.log.retentionDays })));
    }
    card.appendChild(el("div", "muted", t("sched.lastTriggeredLastNextRunNext", { last: formatDateTime(schedule.lastRunAt), next: formatDateTime(schedule.nextRunAt) })));

    const runs = (scheduleRunsCache[project] ?? []).filter((item) => item.scheduleId === schedule.id);
    const latestRun = runs[0];
    if (latestRun) {
      const line = el("div", "muted schedule-last-run", t("sched.latestRunStatus", { status: runStatusLabel(latestRun) ?? latestRun.status }));
      if (latestRun.finishedAt) line.textContent += `　${formatDateTime(latestRun.finishedAt)}`;
      // 票 #187 AC-5：重新启用后若目标会话已不存在，失败原因要看得见。
      if (latestRun.status === "failed" && latestRun.error) line.textContent += `（${latestRun.error}）`;
      card.appendChild(line);
    }
    if (latestRun?.llmConversationId) {
      card.appendChild(el("div", "muted schedule-last-run", t("sched.latestRunConversationId", { id: latestRun.llmConversationId })));
    }

    const actions = el("div", "schedule-actions");
    const run = el("button", "btn-secondary", t("sched.runNow"));
    run.onclick = async () => {
      run.disabled = true;
      run.textContent = t("sched.submitting");
      const response = await fetch("/api/schedules/run", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ project, id: schedule.id }) });
      const result = await response.json();
      run.disabled = false;
      run.textContent = response.ok ? t("sched.submitted") : t("sched.failedError", { error: result.error || t("common.unknownError") });
      if (response.ok) {
        await Promise.all([refresh(), reloadSchedules(project)]);
        render();
      }
    };
    const edit = el("button", "btn-secondary", t("common.edit"));
    edit.onclick = () => openScheduleEditor(project, schedule);
    const logs = el("button", "btn-secondary", t("sched.logs"));
    logs.onclick = () => openScheduleLog(project, schedule);
    actions.append(run, edit, logs);
    if (latestRun?.llmConversationId) {
      const viewRun = el("button", "btn-secondary", t("sched.viewTheLatestConversation"));
      viewRun.onclick = async () => {
        if (!state.conversations.some((item) => item.id === String(latestRun.llmConversationId))) await refresh();
        setSelected({ type: "conversation", project, id: String(latestRun.llmConversationId) });
        setMobilePanel("view");
        render();
      };
      actions.appendChild(viewRun);
    }
    card.appendChild(actions);
    body.appendChild(card);
  }
}

/** 定时任务运行日志抽屉：可按最近运行记录切换。 */
async function openScheduleLog(project, schedule) {
  // 票 #473（AC-1）：同一任务日志弹窗已打开时忽略重复点击；关闭后释放。
  const key = `schedule-log:${project}:${schedule.id}`;
  if (!claimModal(key)) return;
  const overlay = el("div", "drawer-submodal-backdrop");
  const modal = el("div", "drawer-submodal schedule-log-modal");
  modal.setAttribute("role", "dialog");
  modal.setAttribute("aria-modal", "true");
  modal.appendChild(el("h3", "", t("sched.runLogsName", { name: schedule.name })));

  const runs = (scheduleRunsCache[project] ?? []).filter((item) => item.scheduleId === schedule.id).slice(0, 20);
  const picker = selectField({
    options: [
      { value: "", text: t("sched.latestRunLatestLog") },
      ...runs.map((item) => ({
        value: item.id,
        text: `${formatDateTime(item.triggeredAt)} · ${runStatusLabel(item) ?? item.status}`,
      })),
    ],
  });
  modal.appendChild(formRow(t("sched.runHistory"), picker));

  const meta = el("div", "muted schedule-log-meta", t("common.loading"));
  const pre = el("pre", "schedule-log-body", "");
  modal.append(meta, pre);

  const load = async (runId) => {
    meta.textContent = t("common.loading");
    pre.textContent = "";
    const query = new URLSearchParams({ project, scheduleId: schedule.id, tail: "500" });
    if (runId) query.set("runId", runId);
    const response = await fetch(`/api/schedules/logs?${query}`);
    const result = await response.json();
    if (!response.ok) {
      meta.textContent = `❌ ${result.error || t("sched.failedToReadLogs")}`;
      return;
    }
    // 去掉 ANSI 控制序列，避免终端颜色码污染页面
    const text = (result.lines ?? []).join("\n").replace(/\u001b\[[0-9;]*[a-zA-Z]/g, "").replace(/\r/g, "");
    pre.textContent = text || t("sched.theLogIsEmpty");
    meta.textContent = `${(result.bytes / 1024).toFixed(1)} KB${result.truncatedFromStart ? t("sched.onlyTheLast512KbIs") : ""}　${result.path}`;
    pre.scrollTop = pre.scrollHeight;
  };
  picker.onchange = () => load(picker.value);

  const actions = el("div", "form-actions");
  const reload = el("button", "btn-secondary", t("common.refresh"));
  reload.onclick = () => load(picker.value);
  const close = el("button", "btn-primary", t("common.close"));
  const dismiss = () => { releaseModal(key); overlay.remove(); };
  close.onclick = dismiss;
  actions.append(reload, close);
  modal.appendChild(actions);
  overlay.appendChild(modal);
  overlay.onclick = (event) => {
    if (event.target === overlay) dismiss();
  };
  document.body.appendChild(overlay);
  await load("");
}

export function openScheduleEditor(project, existing = null) {
  // 票 #473（AC-1）：同一入口（同任务 / 新建）已打开时忽略重复点击。
  const key = `schedule-editor:${project}:${existing?.name ?? "new"}`;
  if (!claimModal(key)) return;
  const overlay = el("div", "drawer-submodal-backdrop");
  const modal = el("div", "drawer-submodal schedule-editor-modal");
  modal.setAttribute("role", "dialog");
  modal.setAttribute("aria-modal", "true");
  modal.appendChild(el("h3", "", existing ? t("sched.editScheduleName", { name: existing.name }) : t("sched.newSchedule")));

  const name = document.createElement("input");
  name.value = existing?.name ?? "";
  name.placeholder = t("sched.eGDailyProjectCheckup");
  modal.appendChild(formRow(t("common.name"), name));

  const initialRule = existing?.rule ?? { type: "daily", time: "09:00" };
  const frequency = selectField({
    options: [
      ["interval", t("sched.everyInterval")], ["daily", t("sched.daily")], ["weekdays", t("sched.weekdays")],
      ["weekly", t("sched.weekly")], ["monthly", t("sched.monthly")], ["once", t("sched.runOnce")],
    ].map(([value, label]) => ({ value, text: label })),
    value: initialRule.type || "daily",
  });
  modal.appendChild(formRow(t("sched.frequency"), frequency));

  const ruleFields = el("div", "schedule-rule-fields");
  modal.appendChild(ruleFields);

  const browserTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Shanghai";
  const timezoneValues = [...new Set([existing?.timezone, browserTimezone, "Asia/Shanghai", "Asia/Tokyo", "Europe/London", "America/New_York", "UTC"].filter(Boolean))];
  const timezone = selectField({
    options: timezoneValues.map((value) => ({
      value,
      text: `${timezoneLabel(value)}（${value}${value === browserTimezone ? t("sched.local") : ""}）`,
    })),
    value: existing?.timezone ?? browserTimezone,
  });
  modal.appendChild(formRow(t("sched.timeZone"), timezone));

  let readRule = () => initialRule;
  const renderRuleFields = () => {
    ruleFields.replaceChildren();
    const type = frequency.value;
    if (type === "interval") {
      const line = el("div", "schedule-inline-rule");
      line.appendChild(el("span", "", t("sched.every")));
      const every = document.createElement("input");
      every.type = "number";
      every.min = "1";
      every.value = initialRule.type === type ? String(initialRule.every ?? 30) : "30";
      const unit = selectField({
        options: [["minute", t("sched.minutes")], ["hour", t("sched.hours")], ["day", t("sched.days")]].map(([value, label]) => ({ value, text: label })),
        value: initialRule.type === type ? initialRule.unit ?? "minute" : "minute",
        className: "ui-select-narrow",
      });
      line.append(every, unit, el("span", "", t("sched.runOnce2")));
      ruleFields.appendChild(line);
      readRule = () => ({ type, every: Number(every.value), unit: unit.value });
      return;
    }
    if (type === "once") {
      const runAt = document.createElement("input");
      runAt.type = "datetime-local";
      const fallback = new Date(Date.now() + 3_600_000);
      fallback.setSeconds(0, 0);
      const date = initialRule.type === type ? new Date(initialRule.runAt) : fallback;
      const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
      runAt.value = local;
      ruleFields.appendChild(formRow(t("sched.runTime"), runAt));
      readRule = () => ({ type, localDateTime: runAt.value });
      return;
    }
    const time = document.createElement("input");
    time.type = "time";
    time.value = initialRule.type === type ? initialRule.time ?? "09:00" : "09:00";
    if (type === "weekly") {
      const weekdayWrap = el("div", "schedule-weekdays");
      const selectedDays = new Set(initialRule.type === type ? initialRule.weekdays ?? [1] : [1]);
      for (const [day, label] of [[1, t("sched.mon")], [2, t("sched.tue")], [3, t("sched.wed")], [4, t("sched.thu")], [5, t("sched.fri")], [6, t("sched.sat")], [0, t("sched.sun")]]) {
        const item = el("label", "schedule-weekday");
        const checkbox = document.createElement("input"); checkbox.type = "checkbox"; checkbox.value = String(day); checkbox.checked = selectedDays.has(day);
        item.append(checkbox, el("span", "", label)); weekdayWrap.appendChild(item);
      }
      ruleFields.appendChild(formRow(t("sched.weekday"), weekdayWrap));
      ruleFields.appendChild(formRow(t("sched.runTime"), time));
      readRule = () => ({ type, weekdays: [...weekdayWrap.querySelectorAll("input:checked")].map((item) => Number(item.value)), time: time.value });
      return;
    }
    if (type === "monthly") {
      const day = selectField({
        options: Array.from({ length: 28 }, (_, i) => String(i + 1)).map((value) => ({ value, text: t("sched.dayValue", { value: value }) })),
        value: String(initialRule.type === type ? initialRule.day ?? 1 : 1),
      });
      ruleFields.appendChild(formRow(t("sched.monthly"), day));
      ruleFields.appendChild(formRow(t("sched.runTime"), time));
      readRule = () => ({ type, day: Number(day.value), time: time.value });
      return;
    }
    ruleFields.appendChild(formRow(t("sched.runTime"), time));
    readRule = () => ({ type, time: time.value });
  };
  frequency.onchange = renderRuleFields;
  renderRuleFields();

  // ── 执行方式：命令 / LLM / 命令 + LLM ──────────────────────────────
  const hasCommand = Boolean(existing?.command?.run);
  const hasLlm = Boolean(existing?.llm?.prompt);
  const initialKind = hasCommand && hasLlm ? "command+llm" : hasCommand ? "command" : "llm";

  const kindSelect = selectField({
    options: [
      ["command", t("sched.runACommandOnlyNoModel"), t("sched.runsTheCommandDirectlyOnSchedule")],
      ["llm", t("sched.callTheModelOnlyLlmTask"), t("sched.handsThePromptToTheModel")],
      ["command+llm", t("sched.runACommandThenHandIt"), t("sched.runsTheCommandFirstThenPasses")],
    ].map(([value, label, help]) => ({ value, text: label, dataset: { help } })),
    value: initialKind,
    className: "schedule-kind-select",
  });
  modal.appendChild(formRow(t("sched.executionMode"), kindSelect));
  const kindHelp = el("div", "muted schedule-session-help", "");
  modal.appendChild(kindHelp);

  // 命令段
  const commandWrap = el("div", "schedule-section");
  const commandText = document.createElement("textarea");
  commandText.className = "cfg-textarea code-textarea schedule-command-input";
  commandText.rows = 4;
  commandText.placeholder = t("sched.eGWorkspaceDemoRunSh");
  commandText.value = existing?.command?.run ?? "";
  // #568：日志落盘说明是静态长解释——收进标签旁的帮助提示，不再平铺。
  const commandLabel = el("div", "form-label", t("sched.runACommandExecutedViaBash"));
  commandLabel.appendChild(helpTip(t("sched.outputGoesToTheProjectS")));
  commandWrap.appendChild(commandLabel);
  commandWrap.appendChild(commandText);

  const commandOptions = el("div", "schedule-inline-rule");
  const timeout = document.createElement("input");
  timeout.type = "number";
  timeout.min = "1";
  timeout.max = "86400";
  timeout.value = String(existing?.command?.timeoutSec ?? 900);
  const concurrency = selectField({
    options: [["skip", t("sched.skipThisRun")], ["queue", t("sched.allowParallelRuns")]].map(([value, label]) => ({ value, text: label })),
    value: existing?.command?.concurrency ?? "skip",
    className: "ui-select-narrow",
  });
  commandOptions.append(el("span", "", t("sched.timeout")), timeout, el("span", "", t("sched.secondsWhenRunsOfTheSame")), concurrency);
  commandWrap.appendChild(commandOptions);
  modal.appendChild(commandWrap);

  // LLM 段
  const llmWrap = el("div", "schedule-section");
  // #568：派发说明是静态长解释——收进角色标签旁的帮助提示，不再平铺。
  const roleLabel = el("div", "form-label", t("sched.whichRoleExecutesIt"));
  roleLabel.appendChild(helpTip(t("sched.theModelMayDispatchEnabledDirect")));
  llmWrap.appendChild(roleLabel);

  const agentOptions = () => [{
    value: "assistant",
    // 票 #180 AC-5：助理项显示自定义名，同时保留「项目助理」身份提示（避免与同名 Agent 混淆）。
    text: scheduleAssistantRoleLabel(project),
  }];
  const agentValue = () => (existing?.llm?.agent && existing.llm.agent !== "assistant" ? String(existing.llm.agent) : "assistant");
  const agentSelect = selectField({ options: agentOptions(), value: agentValue(), className: "schedule-agent-select" });
  llmWrap.appendChild(agentSelect);
  fetch(`/api/agents?project=${encodeURIComponent(project)}`)
    .then((response) => (response.ok ? response.json() : { agents: [] }))
    .then((data) => {
      // 票 #708：定时任务角色覆盖整棵 Agent 树（含嵌套 Agent）；
      // 派发层级纪律（只能派直属）不影响角色可选。嵌套项用完整路径作值与展示。
      setSelectOptions(agentSelect, agentOptions().concat(
        (data.agents ?? []).map((agent) => ({
          value: `agent:${agent.path}`,
          text: agent.depth > 1 ? t("sched.pathNestedAgent", { path: agent.path }) : t("sched.nameProjectDirectSubAgent", { name: agent.name }),
        })),
      ));
      agentSelect.value = agentValue();
    })
    .catch(() => {});

  const sessionMode = selectField({
    options: [["ephemeral", t("sched.newConversationEachRunRecommended")], ["persistent", t("sched.reuseThisRoleSDurableConversation")]].map(([value, label]) => ({ value, text: label })),
    value: existing?.llm?.session ?? (existing?.sessionMode === "assistant" ? "persistent" : "ephemeral"),
  });
  llmWrap.appendChild(formRow(t("sched.conversationMode"), sessionMode));

  const onCommandFailure = selectField({
    options: [["run", t("sched.continueHandingItToTheModel")], ["skip", t("sched.skipTheLlmStep")]].map(([value, label]) => ({ value, text: label })),
    value: existing?.llm?.onCommandFailure ?? "run",
  });
  llmWrap.appendChild(formRow(t("sched.whenTheCommandFails"), onCommandFailure));

  llmWrap.appendChild(el("div", "form-label", t("sched.promptStdoutExitcodeLogpathDurationmsReferen")));
  const prompt = document.createElement("textarea");
  prompt.className = "cfg-textarea schedule-prompt-input";
  prompt.rows = 7;
  // 票 #733：模型提示词默认值不在界面翻译范围（GLOSSARY i18n 词条），保留中文。
  prompt.value = existing?.llm?.prompt ?? existing?.prompt ?? "请检查当前项目的状态，完成需要处理的工作，并汇报结果。";
  llmWrap.appendChild(prompt);
  modal.appendChild(llmWrap);

  const logRetention = document.createElement("input");
  logRetention.type = "number";
  logRetention.min = "0";
  logRetention.max = "365";
  logRetention.value = String(existing?.log?.retentionDays ?? 7);
  modal.appendChild(formRow(t("sched.logRetentionDays"), logRetention));

  const updateKindVisibility = () => {
    const kind = kindSelect.value;
    const help = kindSelect.selectedOptions[0]?.dataset.help ?? "";
    kindHelp.textContent = help;
    commandWrap.style.display = kind === "llm" ? "none" : "";
    llmWrap.style.display = kind === "command" ? "none" : "";
  };
  kindSelect.onchange = updateKindVisibility;
  updateKindVisibility();

  const readExecution = () => {
    const kind = kindSelect.value;
    const command = kind === "llm"
      ? null
      : {
          run: commandText.value.trim(),
          timeoutSec: Number(timeout.value) || 900,
          concurrency: concurrency.value,
        };
    let llm = null;
    if (kind !== "command") {
      llm = {
        prompt: prompt.value.trim(),
        agent: agentSelect.value,
        session: sessionMode.value,
        onCommandFailure: onCommandFailure.value,
        reportTo: existing?.llm?.reportTo ?? "none",
      };
    }
    return { command, llm };
  };
  // 票 #565：去掉控件自带文字「启用这个定时任务」，滑动开关落位行最右端；
  // 语义由行标签 + 开关 aria-label/title 承载。
  const enabledWrap = el("div", "schedule-enabled");
  enabledWrap.appendChild(el("label", "", t("sched.enableThisSchedule")));
  const enabled = toggleSwitch({
    checked: existing?.enabled !== false,
    label: t("sched.enableThisSchedule"),
  });
  enabledWrap.appendChild(enabled);
  modal.appendChild(enabledWrap);

  const status = el("div", "form-status");
  modal.appendChild(status);

  const actions = el("div", "form-actions");
  // 所有关闭路径（取消 / 遮罩 / 删除或保存成功）统一走 dismiss，确保释放防重入口。
  const dismiss = () => { releaseModal(key); overlay.remove(); };
  if (existing) {
    const remove = el("button", "btn-danger", t("common.delete"));
    remove.onclick = async () => {
      if (!(await uiConfirm({ message: t("sched.deleteScheduleName", { name: existing.name }), danger: true }))) return;
      const response = await fetch("/api/schedules/delete", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ project, id: existing.id }) });
      if (!response.ok) return status.textContent = `❌ ${(await response.json()).error}`;
      dismiss();
      setSelected({ type: "project", project });
      await reloadSchedules(project);
      render();
    };
    actions.appendChild(remove);
  }
  const cancel = el("button", "btn-secondary", t("common.cancel"));
  cancel.onclick = dismiss;
  const save = el("button", "btn-primary", t("common.save"));
  save.onclick = async () => {
    save.disabled = true;
    status.className = "form-status";
    status.textContent = t("common.saving");
    const response = await fetch("/api/schedules", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        project,
        id: existing?.id,
        name: name.value,
        rule: readRule(),
        timezone: timezone.value,
        enabled: toggleSwitchChecked(enabled),
        ...readExecution(),
        log: { retentionDays: Number(logRetention.value) || 0 },
      }),
    });
    const result = await response.json();
    save.disabled = false;
    if (!response.ok) {
      status.className = "form-status err";
      status.textContent = `❌ ${result.error || t("common.saveFailed")}`;
      return;
    }
    dismiss();
    setSelected({ type: "project", project, scheduleId: result.schedule.id });
    await reloadSchedules(project);
    render();
  };
  actions.append(cancel, save);
  modal.appendChild(actions);
  overlay.appendChild(modal);
  overlay.onclick = (event) => { if (event.target === overlay) dismiss(); };
  document.body.appendChild(overlay);
  name.focus();
}
