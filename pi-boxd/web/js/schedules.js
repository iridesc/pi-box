// 票 #482：app.js / settings.js 拆分后的职责模块。
import { formRow, refresh, render, scheduleAssistantRoleLabel, selected, setMobilePanel, setSelected } from "../app.js";
import { claimModal, releaseModal } from "./modal-guard.js";
import { el, schedulesCache, state } from "./snapshot.js";
import { selectField, setSelectOptions } from "./select-field.js";
import { helpTip } from "./help-tip.js";
import { toggleSwitch, setToggleSwitchChecked, setToggleSwitchLabel, toggleSwitchChecked } from "./toggle-switch.js";
import { formatDateTime } from "./views.js";

function timezoneLabel(value) {
  return ({ "Asia/Shanghai": "北京时间", "Asia/Tokyo": "东京时间", "Europe/London": "伦敦时间", "America/New_York": "纽约时间", UTC: "协调世界时" })[value] || value;
}

export async function reloadSchedules(project) {
  const response = await fetch(`/api/schedules?project=${encodeURIComponent(project)}`);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || "读取定时任务失败");
  schedulesCache[project] = data.schedules ?? [];
  scheduleRunsCache[project] = data.runs ?? [];
  if (state) state.schedulesByProject = schedulesCache;
  return data;
}

let scheduleRunsCache = {};

const SCHEDULE_KIND_LABEL = {
  command: "命令",
  llm: "LLM",
  "command+llm": "命令 + LLM",
};

function scheduleKindLabel(schedule) {
  const kind = schedule.kind ?? (schedule.command ? (schedule.llm ? "command+llm" : "command") : "llm");
  return SCHEDULE_KIND_LABEL[kind] ?? kind;
}

function runStatusLabel(run) {
  if (!run) return null;
  if (run.status === "skipped-running") return "跳过（上一轮仍在运行）";
  // 空跳（票 #48）：命令退出码 3，跳过 LLM 段；与 skipped-running 区分。
  if (run.status === "skipped") return "跳过（空跳）";
  if (run.status === "submitted") return "已提交";
  const parts = [run.status === "completed" ? "完成" : run.status === "aborted" ? "中断" : "失败"];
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
  if (!response.ok) throw new Error(result.error || "切换启用状态失败");
  return result;
}

function scheduleToggleLabel(enabled) {
  return enabled ? "点击停用" : "点击启用";
}

export function fillScheduleList(body, project, schedules) {
  body.replaceChildren();
  if (schedules.length === 0) {
    body.appendChild(el("div", "schedule-empty", "还没有定时任务。点击“新建定时任务”开始配置。"));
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
    card.appendChild(el("div", "schedule-cron", schedule.description || "自定义时间规则"));
    card.appendChild(el("div", "muted schedule-timezone", `时区：${timezoneLabel(schedule.timezone)}（${schedule.timezone}）`));

    if (schedule.command?.run) {
      card.appendChild(el("div", "schedule-prompt schedule-command", `命令：${schedule.command.run}`));
    }
    if (schedule.llm?.prompt) {
      const agentLabel = schedule.llm.agent && schedule.llm.agent !== "assistant"
        ? String(schedule.llm.agent).replace(/^agent:/, "")
        : "项目助理";
      const sessionLabel = schedule.llm.session === "persistent" ? "沿用助理会话" : "每次新建会话";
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
      card.appendChild(el("div", "muted", `日志保留：${schedule.log.retentionDays} 天`));
    }
    card.appendChild(el("div", "muted", `上次触发：${formatDateTime(schedule.lastRunAt)}　下次执行：${formatDateTime(schedule.nextRunAt)}`));

    const runs = (scheduleRunsCache[project] ?? []).filter((item) => item.scheduleId === schedule.id);
    const latestRun = runs[0];
    if (latestRun) {
      const line = el("div", "muted schedule-last-run", `最近运行：${runStatusLabel(latestRun) ?? latestRun.status}`);
      if (latestRun.finishedAt) line.textContent += `　${formatDateTime(latestRun.finishedAt)}`;
      // 票 #187 AC-5：重新启用后若目标会话已不存在，失败原因要看得见。
      if (latestRun.status === "failed" && latestRun.error) line.textContent += `（${latestRun.error}）`;
      card.appendChild(line);
    }
    if (latestRun?.llmConversationId) {
      card.appendChild(el("div", "muted schedule-last-run", `最近运行会话：#${latestRun.llmConversationId}`));
    }

    const actions = el("div", "schedule-actions");
    const run = el("button", "btn-secondary", "立即运行");
    run.onclick = async () => {
      run.disabled = true;
      run.textContent = "提交中…";
      const response = await fetch("/api/schedules/run", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ project, id: schedule.id }) });
      const result = await response.json();
      run.disabled = false;
      run.textContent = response.ok ? "已提交" : `失败：${result.error || "未知错误"}`;
      if (response.ok) {
        await Promise.all([refresh(), reloadSchedules(project)]);
        render();
      }
    };
    const edit = el("button", "btn-secondary", "编辑");
    edit.onclick = () => openScheduleEditor(project, schedule);
    const logs = el("button", "btn-secondary", "日志");
    logs.onclick = () => openScheduleLog(project, schedule);
    actions.append(run, edit, logs);
    if (latestRun?.llmConversationId) {
      const viewRun = el("button", "btn-secondary", "查看最近会话");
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
  modal.appendChild(el("h3", "", `运行日志 · ${schedule.name}`));

  const runs = (scheduleRunsCache[project] ?? []).filter((item) => item.scheduleId === schedule.id).slice(0, 20);
  const picker = selectField({
    options: [
      { value: "", text: "最近一次运行（latest.log）" },
      ...runs.map((item) => ({
        value: item.id,
        text: `${formatDateTime(item.triggeredAt)} · ${runStatusLabel(item) ?? item.status}`,
      })),
    ],
  });
  modal.appendChild(formRow("运行记录", picker));

  const meta = el("div", "muted schedule-log-meta", "加载中…");
  const pre = el("pre", "schedule-log-body", "");
  modal.append(meta, pre);

  const load = async (runId) => {
    meta.textContent = "加载中…";
    pre.textContent = "";
    const query = new URLSearchParams({ project, scheduleId: schedule.id, tail: "500" });
    if (runId) query.set("runId", runId);
    const response = await fetch(`/api/schedules/logs?${query}`);
    const result = await response.json();
    if (!response.ok) {
      meta.textContent = `❌ ${result.error || "读取日志失败"}`;
      return;
    }
    // 去掉 ANSI 控制序列，避免终端颜色码污染页面
    const text = (result.lines ?? []).join("\n").replace(/\u001b\[[0-9;]*[a-zA-Z]/g, "").replace(/\r/g, "");
    pre.textContent = text || "（日志为空）";
    meta.textContent = `${(result.bytes / 1024).toFixed(1)} KB${result.truncatedFromStart ? "（只显示末尾 512 KB）" : ""}　${result.path}`;
    pre.scrollTop = pre.scrollHeight;
  };
  picker.onchange = () => load(picker.value);

  const actions = el("div", "form-actions");
  const reload = el("button", "btn-secondary", "刷新");
  reload.onclick = () => load(picker.value);
  const close = el("button", "btn-primary", "关闭");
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
  modal.appendChild(el("h3", "", existing ? `编辑定时任务 · ${existing.name}` : "新建定时任务"));

  const name = document.createElement("input");
  name.value = existing?.name ?? "";
  name.placeholder = "例如：每日项目巡检";
  modal.appendChild(formRow("名称", name));

  const initialRule = existing?.rule ?? { type: "daily", time: "09:00" };
  const frequency = selectField({
    options: [
      ["interval", "每隔一段时间"], ["daily", "每天"], ["weekdays", "工作日"],
      ["weekly", "每周"], ["monthly", "每月"], ["once", "仅执行一次"],
    ].map(([value, label]) => ({ value, text: label })),
    value: initialRule.type || "daily",
  });
  modal.appendChild(formRow("执行频率", frequency));

  const ruleFields = el("div", "schedule-rule-fields");
  modal.appendChild(ruleFields);

  const browserTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Shanghai";
  const timezoneValues = [...new Set([existing?.timezone, browserTimezone, "Asia/Shanghai", "Asia/Tokyo", "Europe/London", "America/New_York", "UTC"].filter(Boolean))];
  const timezone = selectField({
    options: timezoneValues.map((value) => ({
      value,
      text: `${timezoneLabel(value)}（${value}${value === browserTimezone ? "，本地" : ""}）`,
    })),
    value: existing?.timezone ?? browserTimezone,
  });
  modal.appendChild(formRow("时区", timezone));

  let readRule = () => initialRule;
  const renderRuleFields = () => {
    ruleFields.replaceChildren();
    const type = frequency.value;
    if (type === "interval") {
      const line = el("div", "schedule-inline-rule");
      line.appendChild(el("span", "", "每隔"));
      const every = document.createElement("input");
      every.type = "number";
      every.min = "1";
      every.value = initialRule.type === type ? String(initialRule.every ?? 30) : "30";
      const unit = selectField({
        options: [["minute", "分钟"], ["hour", "小时"], ["day", "天"]].map(([value, label]) => ({ value, text: label })),
        value: initialRule.type === type ? initialRule.unit ?? "minute" : "minute",
        className: "ui-select-narrow",
      });
      line.append(every, unit, el("span", "", "执行一次"));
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
      ruleFields.appendChild(formRow("执行时间", runAt));
      readRule = () => ({ type, localDateTime: runAt.value });
      return;
    }
    const time = document.createElement("input");
    time.type = "time";
    time.value = initialRule.type === type ? initialRule.time ?? "09:00" : "09:00";
    if (type === "weekly") {
      const weekdayWrap = el("div", "schedule-weekdays");
      const selectedDays = new Set(initialRule.type === type ? initialRule.weekdays ?? [1] : [1]);
      for (const [day, label] of [[1, "一"], [2, "二"], [3, "三"], [4, "四"], [5, "五"], [6, "六"], [0, "日"]]) {
        const item = el("label", "schedule-weekday");
        const checkbox = document.createElement("input"); checkbox.type = "checkbox"; checkbox.value = String(day); checkbox.checked = selectedDays.has(day);
        item.append(checkbox, el("span", "", label)); weekdayWrap.appendChild(item);
      }
      ruleFields.appendChild(formRow("星期", weekdayWrap));
      ruleFields.appendChild(formRow("执行时间", time));
      readRule = () => ({ type, weekdays: [...weekdayWrap.querySelectorAll("input:checked")].map((item) => Number(item.value)), time: time.value });
      return;
    }
    if (type === "monthly") {
      const day = selectField({
        options: Array.from({ length: 28 }, (_, i) => String(i + 1)).map((value) => ({ value, text: `${value} 日` })),
        value: String(initialRule.type === type ? initialRule.day ?? 1 : 1),
      });
      ruleFields.appendChild(formRow("每月", day));
      ruleFields.appendChild(formRow("执行时间", time));
      readRule = () => ({ type, day: Number(day.value), time: time.value });
      return;
    }
    ruleFields.appendChild(formRow("执行时间", time));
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
      ["command", "只执行命令（不调用模型）", "定时直接跑命令，不创建会话，不消耗 token。"],
      ["llm", "只调用模型（LLM 任务）", "把提示词交给模型执行，会产生会话。"],
      ["command+llm", "执行命令，再交给模型处理", "先跑命令，再把输出作为上下文交给模型出结论/报告。"],
    ].map(([value, label, help]) => ({ value, text: label, dataset: { help } })),
    value: initialKind,
    className: "schedule-kind-select",
  });
  modal.appendChild(formRow("执行方式", kindSelect));
  const kindHelp = el("div", "muted schedule-session-help", "");
  modal.appendChild(kindHelp);

  // 命令段
  const commandWrap = el("div", "schedule-section");
  const commandText = document.createElement("textarea");
  commandText.className = "cfg-textarea code-textarea schedule-command-input";
  commandText.rows = 4;
  commandText.placeholder = "例如：/workspace/demo/run.sh /workspace/.venv/bin/python script.py";
  commandText.value = existing?.command?.run ?? "";
  // #568：日志落盘说明是静态长解释——收进标签旁的帮助提示，不再平铺。
  const commandLabel = el("div", "form-label", "执行命令（由 bash -c 执行，工作目录默认是项目目录）");
  commandLabel.appendChild(helpTip("输出写入项目 .pi/schedule-logs/，单次上限 20MB。环境变量沿用容器全局配置。"));
  commandWrap.appendChild(commandLabel);
  commandWrap.appendChild(commandText);

  const commandOptions = el("div", "schedule-inline-rule");
  const timeout = document.createElement("input");
  timeout.type = "number";
  timeout.min = "1";
  timeout.max = "86400";
  timeout.value = String(existing?.command?.timeoutSec ?? 900);
  const concurrency = selectField({
    options: [["skip", "跳过本次"], ["queue", "允许并行"]].map(([value, label]) => ({ value, text: label })),
    value: existing?.command?.concurrency ?? "skip",
    className: "ui-select-narrow",
  });
  commandOptions.append(el("span", "", "超时"), timeout, el("span", "", "秒；同一任务重叠时"), concurrency);
  commandWrap.appendChild(commandOptions);
  modal.appendChild(commandWrap);

  // LLM 段
  const llmWrap = el("div", "schedule-section");
  // #568：派发说明是静态长解释——收进角色标签旁的帮助提示，不再平铺。
  const roleLabel = el("div", "form-label", "交给哪个角色执行");
  roleLabel.appendChild(helpTip("模型可以派发当前项目中已启用的直属 Agent；结果写入运行日志，需要回流主会话时可在任务里配置 reportTo。"));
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
          text: agent.depth > 1 ? `${agent.path}（嵌套 Agent）` : `${agent.name}（项目直属 Agent）`,
        })),
      ));
      agentSelect.value = agentValue();
    })
    .catch(() => {});

  const sessionMode = selectField({
    options: [["ephemeral", "每次新建会话（推荐）"], ["persistent", "沿用该角色的持久会话"]].map(([value, label]) => ({ value, text: label })),
    value: existing?.llm?.session ?? (existing?.sessionMode === "assistant" ? "persistent" : "ephemeral"),
  });
  llmWrap.appendChild(formRow("会话方式", sessionMode));

  const onCommandFailure = selectField({
    options: [["run", "继续交给模型处理"], ["skip", "跳过 LLM 段"]].map(([value, label]) => ({ value, text: label })),
    value: existing?.llm?.onCommandFailure ?? "run",
  });
  llmWrap.appendChild(formRow("命令失败时", onCommandFailure));

  llmWrap.appendChild(el("div", "form-label", "提示词（可用 {{stdout}} / {{exitCode}} / {{logPath}} / {{durationMs}} 引用命令结果）"));
  const prompt = document.createElement("textarea");
  prompt.className = "cfg-textarea schedule-prompt-input";
  prompt.rows = 7;
  prompt.value = existing?.llm?.prompt ?? existing?.prompt ?? "请检查当前项目的状态，完成需要处理的工作，并汇报结果。";
  llmWrap.appendChild(prompt);
  modal.appendChild(llmWrap);

  const logRetention = document.createElement("input");
  logRetention.type = "number";
  logRetention.min = "0";
  logRetention.max = "365";
  logRetention.value = String(existing?.log?.retentionDays ?? 7);
  modal.appendChild(formRow("日志保留（天）", logRetention));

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
  enabledWrap.appendChild(el("label", "", "启用这个定时任务"));
  const enabled = toggleSwitch({
    checked: existing?.enabled !== false,
    label: "启用这个定时任务",
  });
  enabledWrap.appendChild(enabled);
  modal.appendChild(enabledWrap);

  const status = el("div", "form-status");
  modal.appendChild(status);

  const actions = el("div", "form-actions");
  // 所有关闭路径（取消 / 遮罩 / 删除或保存成功）统一走 dismiss，确保释放防重入口。
  const dismiss = () => { releaseModal(key); overlay.remove(); };
  if (existing) {
    const remove = el("button", "btn-danger", "删除");
    remove.onclick = async () => {
      if (!confirm(`确认删除定时任务“${existing.name}”？`)) return;
      const response = await fetch("/api/schedules/delete", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ project, id: existing.id }) });
      if (!response.ok) return status.textContent = `❌ ${(await response.json()).error}`;
      dismiss();
      setSelected({ type: "project", project });
      await reloadSchedules(project);
      render();
    };
    actions.appendChild(remove);
  }
  const cancel = el("button", "btn-secondary", "取消");
  cancel.onclick = dismiss;
  const save = el("button", "btn-primary", "保存");
  save.onclick = async () => {
    save.disabled = true;
    status.className = "form-status";
    status.textContent = "正在保存…";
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
      status.textContent = `❌ ${result.error || "保存失败"}`;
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
