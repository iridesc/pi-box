import { buildProjectNameForm, buildProjectSettings, buildReportsToggle, selected, setSelected } from "../app.js";

import { claimModal } from "./modal-guard.js";
import { refresh, render } from "./render-pipeline.js";
import { fillScheduleList, openScheduleEditor, reloadSchedules } from "./schedules.js";
import { openSectionedModal } from "./sectioned-modal.js";
import { el, schedulesCache, state } from "./snapshot.js";
import { iconOf } from "./tree.js";

// 票 #482：app.js / settings.js 拆分后的职责模块。

export let expandedProjectSchedules = new Set();

export function renderProjectForm(view) {
  const oldName = selected.project;
  if (!state.projects.includes(oldName)) {
    view.textContent = "（项目已不存在）";
    return;
  }
  const head = el("div", "view-head");
  head.appendChild(el("span", "view-title", `${iconOf("project", oldName)} 项目设置 · ${oldName}`));
  view.appendChild(head);
  buildProjectSettings(view, oldName, {
    onRenamed: (newName) => {
      setSelected({ type: "project", project: newName });
    },
  });
}

/** 项目设置弹窗：票 #475 改用 openSectionedModal 骨架，
 * 与助理 / Agent 设置弹窗同一套（modal-head + 左侧导航 + Esc/遮罩关闭）。 */
export function openProjectSettings(project) {
  // 票 #473（AC-1）：同一项目设置弹窗已打开时忽略重复点击。
  const key = `project-settings:${project}`;
  if (!claimModal(key)) return;
  let shell;
  let renamed = false;
  // 改名后整块重画，标题跟着更新：关掉当前弹窗再按新名字重开。
  // onClose 在改名路径不再 refresh，统一由保存流程（buildProjectNameForm）触发，
  // 与改造前行为一致。
  const onRenamed = async (newName) => {
    renamed = true;
    shell.close();
    openProjectSettings(newName);
  };
  // 项目已不存在时（与改造前 buildProjectSettings 的行为对齐）只展提示。
  const sections = state.projects.includes(project)
    ? [
        { id: "project", label: "⚙ 项目", render: (container) => buildProjectNameForm(container, project, { onRenamed }) },
        { id: "reports", label: "📄 报告功能", render: (container) => buildReportsToggle(container, project) },
        { id: "schedules", label: "⏰ 定时任务", render: (container) => buildScheduleSection(container, project) },
      ]
    : [
        { id: "project", label: "⚙ 项目", render: (container) => container.appendChild(el("div", "muted", "（项目已不存在）")) },
      ];
  shell = openSectionedModal({
    title: `${iconOf("project", project)} 项目设置 · ${project}`,
    sections,
    releaseKey: key,
    onClose: () => { if (!renamed) refresh(); },
  });
  const closeBtn = el("button", "btn-secondary", "关闭");
  closeBtn.type = "button";
  closeBtn.onclick = shell.close;
  shell.foot.appendChild(closeBtn);
}

/** 定时任务 details 块：列表 + 新建入口 + 异步刷新（票 #475 从 buildProjectSettings 拆出）。 */
export function buildScheduleSection(parent, oldName) {
  const scheduleSection = el("details", "project-schedules");
  scheduleSection.open = expandedProjectSchedules.has(oldName);
  scheduleSection.ontoggle = () => {
    if (scheduleSection.open) expandedProjectSchedules.add(oldName);
    else expandedProjectSchedules.delete(oldName);
  };
  const summary = el("summary", "project-schedules-summary");
  const summaryTitle = el("span", "project-schedules-title", "定时任务");
  const count = el("span", "project-schedules-count", String((schedulesCache[oldName] ?? []).length));
  const addSchedule = el("button", "btn-primary project-schedules-add", "＋ 新建定时任务");
  addSchedule.type = "button";
  addSchedule.onclick = (event) => {
    event.preventDefault();
    event.stopPropagation();
    expandedProjectSchedules.add(oldName);
    scheduleSection.open = true;
    openScheduleEditor(oldName);
  };
  summary.append(summaryTitle, count, addSchedule);
  scheduleSection.appendChild(summary);
  scheduleSection.appendChild(el("div", "muted schedule-intro", "任务分三类：只执行命令（不调用模型）、只调用模型、先执行命令再把输出交给模型。运行日志与退出码可在卡片上的「日志」里查看。"));
  const scheduleList = el("div", "schedule-list project-schedule-list");
  fillScheduleList(scheduleList, oldName, schedulesCache[oldName] ?? []);
  scheduleSection.appendChild(scheduleList);
  parent.appendChild(scheduleSection);

  reloadSchedules(oldName).then((data) => {
    // 弹窗场景下 selected 不是 project，只判断节点是否还在 DOM 里。
    if (!scheduleList.isConnected) return;
    count.textContent = String(data.schedules.length);
    fillScheduleList(scheduleList, oldName, data.schedules);
  }).catch((error) => {
    if (!scheduleList.isConnected) return;
    scheduleList.replaceChildren(el("div", "form-status err", `❌ ${error.message}`));
  });
}

