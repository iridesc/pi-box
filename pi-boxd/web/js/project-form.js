import { buildProjectNameForm, buildProjectSettings, buildReportsToggle, selected, setSelected } from "../app.js";

import { claimModal } from "./modal-guard.js";
import { buildExportSection } from "./project-export.js";
import { refresh, render } from "./render-pipeline.js";
import { fillScheduleList, openScheduleEditor, reloadSchedules } from "./schedules.js";
import { openSectionedModal } from "./sectioned-modal.js";
import { el, schedulesCache, state } from "./snapshot.js";
import { helpTip } from "./help-tip.js";
import { iconOf } from "./tree.js";
import { t } from "./i18n.js";

// 票 #482：app.js / settings.js 拆分后的职责模块。

export function renderProjectForm(view) {
  const oldName = selected.project;
  if (!state.projects.includes(oldName)) {
    view.textContent = t("common.projectNoLongerExists");
    return;
  }
  const head = el("div", "view-head");
  head.appendChild(el("span", "view-title", t("projform.iconProjectSettingsName", { icon: iconOf("project", oldName), name: oldName })));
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
        { id: "project", label: t("projform.project"), render: (container) => buildProjectNameForm(container, project, { onRenamed }) },
        { id: "reports", label: t("projform.reports"), render: (container) => buildReportsToggle(container, project) },
        // 票 #604：分享 / 导出项目入口（勾选面板在 project-export.js）。
        { id: "export", label: t("projform.shareExportProject"), render: (container) => buildExportSection(container, project) },
        { id: "schedules", label: t("projform.schedules"), render: (container) => buildScheduleSection(container, project) },
      ]
    : [
        { id: "project", label: t("projform.project"), render: (container) => container.appendChild(el("div", "muted", t("common.projectNoLongerExists"))) },
      ];
  shell = openSectionedModal({
    title: t("projform.iconProjectSettingsName2", { icon: iconOf("project", project), name: project }),
    sections,
    releaseKey: key,
    onClose: () => { if (!renamed) refresh(); },
  });
  const closeBtn = el("button", "btn-secondary", t("common.close"));
  closeBtn.type = "button";
  closeBtn.onclick = shell.close;
  shell.foot.appendChild(closeBtn);
}

/** 定时任务区块：标题行 + 列表 + 新建入口 + 异步刷新（票 #475 从 buildProjectSettings 拆出）。
 * 票 #490：去掉 details/summary 折叠交互，区块常驻展开，expandedProjectSchedules 一并删除。 */
export function buildScheduleSection(parent, oldName) {
  const scheduleSection = el("div", "project-schedules");
  const header = el("div", "project-schedules-header");
  const headerTitle = el("span", "project-schedules-title", t("common.schedules"));
  // #568：任务分类说明是静态长解释——收进标题旁的帮助提示，不再平铺 intro 段。
  headerTitle.appendChild(helpTip(t("projform.tasksComeInThreeKindsRun")));
  const count = el("span", "project-schedules-count", String((schedulesCache[oldName] ?? []).length));
  const addSchedule = el("button", "btn-primary project-schedules-add", t("projform.newSchedule"));
  addSchedule.type = "button";
  addSchedule.onclick = () => openScheduleEditor(oldName);
  header.append(headerTitle, count, addSchedule);
  scheduleSection.appendChild(header);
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

