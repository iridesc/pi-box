import { expandedProjects, saveExpandedProjects, setSelected, setMobilePanel } from "../app.js";
import { claimModal, releaseModal } from "./modal-guard.js";
import { refresh } from "./render-pipeline.js";
import { el } from "./snapshot.js";
import { t } from "./i18n.js";

// 票 #605（AC-1/AC-2）：「+ 新建项目」模态框，替换浏览器 prompt()。
// 上方项目名输入框、下方「从 zip 文件导入」按钮；× / 取消 / 遮罩 / Esc 均可关闭。
// 骨架与既有弹窗一致（drawer-submodal-backdrop + modal-content + modal-head/body/foot）。

export function openNewProjectModal() {
  // 票 #473 口径：同一入口在途时忽略重复点击。
  const key = "new-project-modal";
  if (!claimModal(key)) return;

  const overlay = el("div", "drawer-submodal-backdrop");
  const modal = el("div", "modal-content new-project-modal");
  modal.setAttribute("role", "dialog");
  modal.setAttribute("aria-modal", "true");
  modal.tabIndex = -1;

  const head = el("div", "modal-head");
  head.appendChild(el("h2", "", t("newproject.newProject")));
  const closeBtn = el("button", "close-btn", "×");
  closeBtn.type = "button";
  closeBtn.setAttribute("aria-label", t("common.close"));
  head.appendChild(closeBtn);
  modal.appendChild(head);

  const body = el("div", "modal-body");
  const nameRow = el("div", "form-row");
  nameRow.appendChild(el("label", "", t("newproject.projectName")));
  const nameInput = document.createElement("input");
  nameInput.type = "text";
  nameInput.placeholder = t("newproject.lettersDigits");
  nameRow.appendChild(nameInput);
  body.appendChild(nameRow);

  const importRow = el("div", "form-row");
  const zipBtn = el("button", "btn-secondary", t("newproject.importFromAZipFile"));
  zipBtn.type = "button";
  const zipInput = document.createElement("input");
  zipInput.type = "file";
  zipInput.accept = ".zip,application/zip";
  zipInput.className = "hidden";
  importRow.append(zipBtn, zipInput);
  body.appendChild(importRow);

  const status = el("div", "form-status", "");
  body.appendChild(status);
  modal.appendChild(body);

  const foot = el("div", "modal-foot");
  const cancelBtn = el("button", "btn-secondary", t("common.cancel"));
  cancelBtn.type = "button";
  const createBtn = el("button", "btn-primary", t("newproject.createProject"));
  createBtn.type = "button";
  foot.append(cancelBtn, createBtn);
  modal.appendChild(foot);

  const onKeydown = (event) => {
    if (event.key !== "Escape") return;
    close();
  };
  const close = () => {
    overlay.remove();
    releaseModal(key);
    document.removeEventListener("keydown", onKeydown);
  };
  closeBtn.onclick = close;
  cancelBtn.onclick = close;
  overlay.onclick = (event) => { if (event.target === overlay) close(); };
  overlay.appendChild(modal);
  document.body.appendChild(overlay);
  document.addEventListener("keydown", onKeydown);
  nameInput.focus();

  let selectedFile = null; // 已校验通过的项目包；null = 普通新建（不导入）

  zipBtn.onclick = () => zipInput.click();
  zipInput.onchange = async () => {
    const file = zipInput.files?.[0] ?? null;
    zipInput.value = "";
    if (!file) return;
    status.className = "form-status";
    status.textContent = t("newproject.verifyingTheProjectPackage");
    try {
      // 预检只读不写盘；AC-2：预填包内 manifest.project，用户可改名后提交。
      const res = await fetch("/api/projects/import/preview", { method: "POST", body: file });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || t("newproject.verificationFailedHttpStatus", { status: res.status }));
      selectedFile = file;
      nameInput.value = data.project;
      status.textContent = t("newproject.loadedNameAgentsAgentsReportgroupsReport", { name: file.name, agents: data.counts.agents, reportGroups: data.counts.reportGroups, files: data.files });
    } catch (error) {
      selectedFile = null;
      status.className = "form-status err";
      status.textContent = `❌ ${error.message}`;
    }
  };

  createBtn.onclick = async () => {
    const name = nameInput.value.trim();
    if (!name) {
      status.className = "form-status err";
      status.textContent = t("newproject.enterAProjectName");
      return;
    }
    createBtn.disabled = true;
    status.className = "form-status";
    status.textContent = selectedFile ? t("newproject.importing") : t("common.creating");
    try {
      // 选了包 → 导入接口（项目名走 query，包体是 zip 原始字节）；
      // 没选包 → 既有新建接口（建目录 + 主会话）。
      const res = selectedFile
        ? await fetch(`/api/projects/import?name=${encodeURIComponent(name)}`, { method: "POST", body: selectedFile })
        : await fetch("/api/projects", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name }),
          });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || t("newproject.operationFailedHttpStatus", { status: res.status }));
      expandedProjects.add(name);
      saveExpandedProjects();
      if (data.conversationId) {
        setSelected({ type: "conversation", project: name, id: String(data.conversationId) });
        setMobilePanel("view");
      }
      close();
      refresh();
    } catch (error) {
      status.className = "form-status err";
      status.textContent = `❌ ${error.message}`;
      createBtn.disabled = false;
    }
  };
}