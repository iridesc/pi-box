import { actorFromSelection, setMobilePanel, setSelected, syncNewConversationButton } from "../app.js";
import { fileBrowser, isFileDrag, refreshFilePanel, pendingUploadDir, setPendingUploadDir, uploadFiles } from "./files.js";
import { openNewProjectModal } from "./new-project-modal.js";
import { refresh, render } from "./render-pipeline.js";
import { trackPendingConversation } from "./session-list.js";
import { uiAlert } from "./ui-dialog.js";
import { t } from "./i18n.js";

// 票 #482：主界面的模块级交互接线（新建项目 / 移动端面板 / 文件上传入口）。
// 从 app.js 拆出；均为独立 DOM 事件接线，求值顺序不影响行为。

// ─── 交互 ───────────────────────────────────────────────────────────────────
// 票 #605（AC-1）：「+ 新建项目」改为模态框（替换浏览器 prompt()），
// 模态框内可普通新建或「从 zip 文件导入」（new-project-modal.js）。
document.getElementById("new-project").onclick = () => {
  openNewProjectModal();
};

for (const button of document.querySelectorAll("[data-mobile-panel]")) {
  button.onclick = () => setMobilePanel(button.dataset.mobilePanel);
}

// 文件浏览：行内 ⬆ 选文件 → 传到那一层；选择器只有一个，靠 pendingUploadDir 记目标
const fileUploadInput = document.getElementById("file-upload-input");
if (fileUploadInput) {
  fileUploadInput.onchange = async () => {
    const target = pendingUploadDir;
    const files = [...fileUploadInput.files];
    fileUploadInput.value = "";
    setPendingUploadDir(null);
    if (!target || files.length === 0) return;
    if (fileBrowser !== target.fb) return;
    await uploadFiles(files, target.dir);
  };
}

// 文件模式的兜底：拖到空白处不要让浏览器直接打开文件
const sessionListEl = document.getElementById("session-list");
if (sessionListEl) {
  const swallow = (event) => {
    if (!document.body.classList.contains("mode-files")) return;
    if (isFileDrag(event)) event.preventDefault();
  };
  sessionListEl.addEventListener("dragover", swallow);
  sessionListEl.addEventListener("drop", swallow);
}
const fileRefreshBtn = document.getElementById("file-refresh-btn");
if (fileRefreshBtn) {
  // 票 #675 AC-1：统一刷新语义 —— 展开目录（含根）+ 选中文件预览。
  fileRefreshBtn.onclick = () => refreshFilePanel();
}

document.getElementById("new-conversation").onclick = async () => {
  const actor = actorFromSelection();
  if (!actor) return;
  const button = document.getElementById("new-conversation");
  const oldText = button.textContent;
  button.disabled = true;
  button.textContent = t("common.creating");
  button.title = t("wiring.creatingConversation"); // 票 #567 返工 F-1/AC-4：禁用态带原因 title
  try {
    const response = await fetch("/api/role-conversations", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(actor),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || t("wiring.failedToCreateConversation"));
    setSelected({ type: "conversation", project: actor.project, id: String(result.conversationId) });
    setMobilePanel("view");
    // 票 #384 AC-1/AC-2：乐观并入新会话 + 失效历史缓存后立即本地渲染——
    // 第二栏马上出现新条目、第三栏马上显示空对话区，不等待 /api/state（staticFresh 重建 1-2 秒）。
    trackPendingConversation(actor, result.conversationId);
    render();
    await refresh();
  } catch (error) {
    // 票 #751 AC-3：创建失败属无就地位置的一次性操作结果，走 uiAlert。
    await uiAlert({ message: error.message });
  } finally {
    button.textContent = oldText;
    syncNewConversationButton(); // 票 #567 返工 F-1：恢复时按同一入口补回 disabled + 原因 title
  }
};
