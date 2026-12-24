// 票 #482：app.js / settings.js 拆分后的职责模块。
import { formRow, refresh, render, scheduleAssistantRoleLabel, selected, setMobilePanel, setSelected } from "../app.js";
import { claimModal, releaseModal } from "./modal-guard.js";
import { el, schedulesCache, state } from "./snapshot.js";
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
    // 票 #454 AC-1：徽标本身即可点的启用/停用开关——不进编辑弹窗就能切换。
    const enabledNow = Boolean(schedule.enabled);
    const badge = el("button", enabledNow ? "schedule-badge enabled" : "schedule-badge", enabledNow ? "已启用" : "已停用");
    badge.type = "button";
    badge.title = enabledNow ? "点击停用" : "点击启用";
    badge.onclick = async () => {
      badge.disabled = true;
      try {
        await setScheduleEnabled(project, schedule.id, !enabledNow);
        await reloadSchedules(project);
        fillScheduleList(body, project, schedulesCache[project] ?? []);
      } catch (error) {
        badge.disabled = false;
        card.appendChild(el("div", "form-status err", `❌ ${error.message}`));
      }
    };
    title.appendChild(badge);
    title.appendChild(el("span", "schedule-kind", scheduleKindLabel(schedule)));
    title.appendChild(el("strong", "", schedule.name));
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
  const picker = document.createElement("select");
  const latestOption = document.createElement("option");
  latestOption.value = "";
  latestOption.textContent = "最近一次运行（latest.log）";
  picker.appendChild(latestOption);
  for (const item of runs) {
    const option = document.createElement("option");
    option.value = item.id;
    option.textContent = `${formatDateTime(item.triggeredAt)} · ${runStatusLabel(item) ?? item.status}`;
    picker.appendChild(option);
  }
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
  const frequency = document.createElement("select");
  for (const [value, label] of [["interval", "每隔一段时间"], ["daily", "每天"], ["weekdays", "工作日"], ["weekly", "每周"], ["monthly", "每月"], ["once", "仅执行一次"]]) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = label;
    frequency.appendChild(option);
  }
  frequency.value = initialRule.type || "daily";
  modal.appendChild(formRow("执行频率", frequency));

  const ruleFields = el("div", "schedule-rule-fields");
  modal.appendChild(ruleFields);

  const timezone = document.createElement("select");
  const browserTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Shanghai";
  const timezoneValues = [...new Set([existing?.timezone, browserTimezone, "Asia/Shanghai", "Asia/Tokyo", "Europe/London", "America/New_York", "UTC"].filter(Boolean))];
  for (const value of timezoneValues) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = `${timezoneLabel(value)}（${value}${value === browserTimezone ? "，本地" : ""}）`;
    timezone.appendChild(option);
  }
  timezone.value = existing?.timezone ?? browserTimezone;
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
      const unit = document.createElement("select");
      for (const [value, label] of [["minute", "分钟"], ["hour", "小时"], ["day", "天"]]) {
        const option = document.createElement("option"); option.value = value; option.textContent = label; unit.appendChild(option);
      }
      unit.value = initialRule.type === type ? initialRule.unit ?? "minute" : "minute";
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
      const day = document.createElement("select");
      for (let value = 1; value <= 28; value += 1) {
        const option = document.createElement("option"); option.value = String(value); option.textContent = `${value} 日`; day.appendChild(option);
      }
      day.value = String(initialRule.type === type ? initialRule.day ?? 1 : 1);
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

  const kindSelect = document.createElement("select");
  for (const [value, label, help] of [
    ["command", "只执行命令（不调用模型）", "定时直接跑命令，不创建会话，不消耗 token。"],
    ["llm", "只调用模型（LLM 任务）", "把提示词交给模型执行，会产生会话。"],
    ["command+llm", "执行命令，再交给模型处理", "先跑命令，再把输出作为上下文交给模型出结论/报告。"],
  ]) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = label;
    option.dataset.help = help;
    kindSelect.appendChild(option);
  }
  kindSelect.className = "schedule-kind-select";
  kindSelect.value = initialKind;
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
  commandWrap.appendChild(el("div", "form-label", "执行命令（由 bash -c 执行，工作目录默认是项目目录）"));
  commandWrap.appendChild(commandText);

  const commandOptions = el("div", "schedule-inline-rule");
  const timeout = document.createElement("input");
  timeout.type = "number";
  timeout.min = "1";
  timeout.max = "86400";
  timeout.value = String(existing?.command?.timeoutSec ?? 900);
  const concurrency = document.createElement("select");
  for (const [value, label] of [["skip", "跳过本次"], ["queue", "允许并行"]]) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = label;
    concurrency.appendChild(option);
  }
  concurrency.value = existing?.command?.concurrency ?? "skip";
  commandOptions.append(el("span", "", "超时"), timeout, el("span", "", "秒；同一任务重叠时"), concurrency);
  commandWrap.appendChild(commandOptions);
  commandWrap.appendChild(el("div", "muted", "输出写入项目 .pi/schedule-logs/，单次上限 20MB。环境变量沿用容器全局配置。"));
  modal.appendChild(commandWrap);

  // LLM 段
  const llmWrap = el("div", "schedule-section");
  llmWrap.appendChild(el("div", "form-label", "交给哪个角色执行"));

  const agentSelect = document.createElement("select");
  agentSelect.className = "schedule-agent-select";
  const assistantOption = document.createElement("option");
  assistantOption.value = "assistant";
  // 票 #180 AC-5：助理项显示自定义名，同时保留「项目助理」身份提示（避免与同名 Agent 混淆）。
  assistantOption.textContent = scheduleAssistantRoleLabel(project);
  agentSelect.appendChild(assistantOption);
  agentSelect.value = existing?.llm?.agent && existing.llm.agent !== "assistant" ? String(existing.llm.agent) : "assistant";
  llmWrap.appendChild(agentSelect);
  fetch(`/api/agents?project=${encodeURIComponent(project)}`)
    .then((response) => (response.ok ? response.json() : { agents: [] }))
    .then((data) => {
      // 定时任务只认助理的直属 Agent：嵌套 Agent 由它自己的上级去派（见 ADR-0001）。
      for (const agent of (data.agents ?? []).filter((a) => a.parentPath === null)) {
        const option = document.createElement("option");
        option.value = `agent:${agent.name}`;
        option.textContent = `${agent.name}（项目直属 Agent）`;
        agentSelect.appendChild(option);
      }
      agentSelect.value = existing?.llm?.agent && existing.llm.agent !== "assistant" ? String(existing.llm.agent) : "assistant";
    })
    .catch(() => {});

  const sessionMode = document.createElement("select");
  for (const [value, label] of [["ephemeral", "每次新建会话（推荐）"], ["persistent", "沿用该角色的持久会话"]]) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = label;
    sessionMode.appendChild(option);
  }
  sessionMode.value = existing?.llm?.session ?? (existing?.sessionMode === "assistant" ? "persistent" : "ephemeral");
  llmWrap.appendChild(formRow("会话方式", sessionMode));

  const onCommandFailure = document.createElement("select");
  for (const [value, label] of [["run", "继续交给模型处理"], ["skip", "跳过 LLM 段"]]) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = label;
    onCommandFailure.appendChild(option);
  }
  onCommandFailure.value = existing?.llm?.onCommandFailure ?? "run";
  llmWrap.appendChild(formRow("命令失败时", onCommandFailure));

  llmWrap.appendChild(el("div", "form-label", "提示词（可用 {{stdout}} / {{exitCode}} / {{logPath}} / {{durationMs}} 引用命令结果）"));
  const prompt = document.createElement("textarea");
  prompt.className = "cfg-textarea schedule-prompt-input";
  prompt.rows = 7;
  prompt.value = existing?.llm?.prompt ?? existing?.prompt ?? "请检查当前项目的状态，完成需要处理的工作，并汇报结果。";
  llmWrap.appendChild(prompt);
  llmWrap.appendChild(el("div", "muted", "模型可以派发当前项目中已启用的直属 Agent；结果写入运行日志，需要回流主会话时可在任务里配置 reportTo。"));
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
  const enabledWrap = el("label", "checkbox-item schedule-enabled");
  const enabled = document.createElement("input");
  enabled.type = "checkbox";
  enabled.checked = existing?.enabled !== false;
  enabledWrap.append(enabled, el("span", "", "启用这个定时任务"));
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
        enabled: enabled.checked,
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
