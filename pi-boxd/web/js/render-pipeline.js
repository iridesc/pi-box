import { expandedProjects, renderSessions, saveExpandedProjects, selected, setExpandedProjects } from "../app.js";
import { renderActiveAgentStrip, renderActiveSessionsModal, renderProxyRoutesStrip } from "./active-sessions.js";
import { renderAwaitingInbox } from "./awaiting-inbox.js";
import { ensureFileBrowser, fileBrowser, filePanelOpen, renderFilePanels, setFilesChrome } from "./files.js";
import { updateTitleBadge } from "./notifications.js";
import { renderReportsPanels, reportPanelOpen, setReportsChrome } from "./reports.js";
import { maintenanceStepLabel } from "./settings.js";
import { adoptSnapshot, preserveSnapshotUnderMaintenance, rememberStaticVersions, state } from "./snapshot.js";
import { renderTree } from "./tree.js";
import { saveUnread, unreadConversations } from "./unread.js";
import { renderView } from "./views.js";
import { t } from "./i18n.js";

// 票 #482：主界面渲染管线（render/refresh/renderStatus/维护横幅）。
// 从 app.js 拆出；app.js 以 re-export 保持既有 import 路径不变。

export async function refresh() {
  const res = await fetch("/api/state");
  // 票 #188 AC-4：先判 HTTP 状态码。非 2xx 的响应体（错误文案 / 503 维护提示）
  // 不是状态，不得覆盖本地已有状态；保持现状等下一次推送。
  if (!res.ok) return;
  const incoming = preserveSnapshotUnderMaintenance(state, await res.json());
  if (!incoming) return;
  adoptSnapshot(rememberStaticVersions(incoming));
  // 清掉已经删除或重命名的旧项目记录，避免本地状态无限累积。
  const existingProjects = new Set(state?.projects ?? []);
  const restoredProjects = new Set([...expandedProjects].filter((name) => existingProjects.has(name)));
  if (restoredProjects.size !== expandedProjects.size) {
    setExpandedProjects(restoredProjects);
    saveExpandedProjects();
  }
  render();
}

export function render() {
  // 正在看的会话算已读；清除后本轮 renderTree 就会把未读点去掉。
  if (selected?.type === "conversation" && selected.id
    && unreadConversations.delete(String(selected.id))) {
    saveUnread();
    updateTitleBadge();
  }
  // 票 #444：文件 / 报告面板不再靠 selected.type 门禁（内联展开的树根本身就是入口），
  // 看“面板是否开着”的状态函数（树未收起 + 选中项在当前项目）。
  const filesMode = filePanelOpen();
  const reportsMode = !filesMode && reportPanelOpen();
  setFilesChrome(filesMode);
  setReportsChrome(reportsMode);
  renderStatus();
  renderActiveAgentStrip();
  renderProxyRoutesStrip(); // 票 #611：顶栏代理路由区随全量重绘同步更新
  renderActiveSessionsModal(); // 票 #96/#277：弹窗开着时随全量重绘同步更新
  renderAwaitingInbox(); // 票 #651：待人工信箱（入口角标 + 开着时的弹窗）随全量重绘同步更新
  renderTree();
  // 三视图互斥（票 #495 AC-2）：真 else 链，一支渲染完不再往第二栏写别的内容。
  // 门禁都以 selected.type 为准（filePanelOpen / reportPanelOpen）。
  if (filesMode) {
    // 文件模式（票 #444）：文件树已内联到左栏（renderTree 内画）；这里只由
    // renderFilePanels 管第二栏元信息 + 第四栏预览。SSE 周期刷新不重绘整树，
    // 避免丢滚动位置和图片重载。ensureFileBrowser 幂等（fileBrowser 已为该项目的实例）。
    ensureFileBrowser(fileBrowser.project);
    renderFilePanels();
  } else if (reportsMode) {
    // 报告模式（票 #444）：报告树在左栏内联（renderTree 内画）；第二栏是选中项元信息、第三栏是引导/统计。
    renderReportsPanels();
  } else {
    renderSessions();
    renderView();
  }
}

// 票 #567 返工 F-2/AC-4：新建项目按钮的用途文案与禁用原因文案统一在这里维护。
// 票 #733：只存 key，渲染时 t()（AC-7）。
const NEW_PROJECT_TITLE_KEY = "render.newProjectCreatesTheDirectoryProject";
const NEW_PROJECT_DISABLED_TITLE_KEY = "render.noModelKeyConfiguredYetCannot";

export function renderStatus() {
  // 票 #188 AC-2：只有明确拿到 hasKey === false 才禁用新建项目按钮。
  // 维护态兜底快照 / 加载中 hasKey 可能是 undefined，不能把「不知道」当成「没配」。
  const noKey = state?.hasKey === false;
  const newProjectButton = document.getElementById("new-project");
  newProjectButton.disabled = noKey;
  // 禁用时 title 解释原因，启用时恢复用途文案（与 index.html 初始 title 一致）。
  newProjectButton.title = noKey ? t(NEW_PROJECT_DISABLED_TITLE_KEY) : t(NEW_PROJECT_TITLE_KEY);
  renderMaintenanceBanner();
}

/** 维护横幅（票 #188 AC-1/AC-3）：按快照里的 maintenance 标记显隐，步骤文案与清理抽屉共用
 *  maintenanceStepLabel。标记消失（维护结束）后下一次快照渲染时横幅自动移除。 */
function renderMaintenanceBanner() {
  const banner = document.getElementById("maintenance-banner");
  if (!banner) return;
  const m = state?.maintenance;
  if (!m || typeof m !== "object") {
    if (!banner.classList.contains("hidden")) {
      banner.classList.add("hidden");
      banner.textContent = "";
    }
    return;
  }
  const step = m.step ? maintenanceStepLabel(m.step) : t("render.preparing");
  const recovering = m.recovering ? t("render.recoveringFromAFailure") : "";
  banner.textContent = t("render.underMaintenanceStepTheUiShows", { step: step, recovering: recovering });
  banner.classList.remove("hidden");
}
