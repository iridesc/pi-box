import { skillSourceTag } from "./settings.js";
import { formRow } from "../app.js";
import { fetchSkillLibrary } from "./agent-editor.js";
import { helpTip } from "./help-tip.js";
import { claimModal, releaseModal } from "./modal-guard.js";
import { toggleSwitch } from "./toggle-switch.js";
import { uiAlert, uiConfirm } from "./ui-dialog.js";
import { el } from "./snapshot.js";
import { t } from "./i18n.js";

// 票 #482：app.js / settings.js 拆分后的职责模块。

// ── Skills Tab ──
// 技能库全局共享（文件只有一份）；角色在各自的配置页里勾选启用哪几个。
// 票 #733：只存 key，渲染时 t()（AC-7）。
const SKILL_SOURCE_LABEL = { builtin: "skills.builtIn", user: "skills.user", project: "common.project" };

export async function renderDrawerSkills(panel) {
  panel.innerHTML = t("common.divClassDrawerLoadingLoadingDiv");
  const render = async () => {
    const data = await fetchSkillLibrary();
    const skills = data.skills ?? [];
    panel.innerHTML = "";
    const head = el("div", "drawer-section-head");
    head.appendChild(el("h3", "", "📚 Skills"));
    head.appendChild(el("div", "muted", t("skills.countSkillsEnableDisableIsA", { count: skills.length })));
    panel.appendChild(head);
    const bar = el("div", "drawer-row-actions");
    const upload = el("button", "btn-primary", t("skills.uploadSkill"));
    upload.type = "button";
    upload.onclick = () => openSkillUpload(() => render());
    bar.appendChild(upload);
    panel.appendChild(bar);
    panel.appendChild(helpTip(t("skills.whichSkillAnAgentAssistantEnables")));
    if (data.dirs) {
      panel.appendChild(el("div", "muted drawer-hint", t("skills.userLibraryDir", { dir: data.dirs.user })));
    }
    if (skills.length === 0) {
      panel.appendChild(el("div", "drawer-empty muted", t("skills.theSkillLibraryIsEmptyUpload")));
      return;
    }
    for (const s of skills) {
      const row = el("div", "drawer-row");
      const left = el("div", "drawer-row-main");
      const title = el("div", "drawer-row-title");
      title.appendChild(el("span", "", s.name));
      const tag = skillSourceTag(s.source);
      tag.textContent = SKILL_SOURCE_LABEL[s.source] ? t(SKILL_SOURCE_LABEL[s.source]) : s.source;
      title.appendChild(tag);
      if (!s.enabled) title.appendChild(el("span", "tree-tag drawer-danger", t("common.disabled")));
      left.appendChild(title);
      const desc = el("div", "muted drawer-row-desc");
      desc.textContent = s.error ? `⚠ ${s.error}` : (s.description || t("common.noDescription"));
      if (s.error) desc.classList.add("drawer-danger");
      left.appendChild(desc);
      const meta = el("div", "muted drawer-row-desc");
      const parts = [];
      if (s.bytes) parts.push(`${(s.bytes / 1024).toFixed(1)}KB`);
      if (s.updatedAt) parts.push(t("skills.updatedDate", { date: s.updatedAt.slice(0, 10) }));
      if (s.usedBy?.length) parts.push(t("skills.usedByNames", { names: s.usedBy.map((item) => item.name).join("、") }));
      else parts.push(t("skills.noRoleUsesItYet"));
      meta.textContent = parts.join(" · ");
      left.appendChild(meta);
      row.appendChild(left);

      const actions = el("div", "drawer-row-actions");
      // 票 #565：启停改用滑动开关并落位行最右端（删除按钮在前）；端点与 payload 不变。
      if (s.source === "user") {
        const remove = el("button", "btn-danger mcp-test-button", t("common.delete"));
        remove.type = "button";
        remove.onclick = async () => {
          const used = s.usedBy?.length ? t("skills.theseRolesStillReferenceItLines", { lines: s.usedBy.map((item) => `· ${item.name}`).join("\n") }) : "";
          if (!(await uiConfirm({ message: t("skills.deleteNameFromTheSkillLibrary", { name: s.name, used: used }), danger: true }))) return;
          const response = await fetch("/api/skills/delete", {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name: s.name }),
          });
          // 票 #751 AC-3：技能行无就地状态位，启停 / 删除失败走 uiAlert。
          if (!response.ok) await uiAlert({ message: (await response.json()).error || t("common.deleteFailed") });
          await render();
        };
        actions.appendChild(remove);
      }
      const toggle = toggleSwitch({
        checked: Boolean(s.enabled),
        label: t("skills.enableDisableGlobally"),
        onChange: async (checked) => {
          const response = await fetch("/api/skills/toggle", {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name: s.name, enabled: checked }),
          });
          if (!response.ok) await uiAlert({ message: (await response.json()).error || t("common.operationFailed") });
          await render();
        },
      });
      actions.appendChild(toggle);
      row.appendChild(actions);
      panel.appendChild(row);
    }
  };
  await render();
}

/** 上传 Skill（票 #512）：单一文件输入框（.zip/.md，支持拖放），
 *  拖入只记成待上传文件，点「上传」才把 File 裸流提交到 /api/skills/upload。 */
function openSkillUpload(onDone) {
  // 票 #473（AC-1）：同一入口已打开时忽略重复点击；关闭后释放。
  const key = "skill-upload";
  if (!claimModal(key)) return;
  const overlay = el("div", "drawer-submodal-backdrop");
  const modal = el("div", "drawer-submodal agent-editor-modal");
  modal.setAttribute("role", "dialog");
  modal.setAttribute("aria-modal", "true");
  modal.appendChild(el("h3", "", t("skills.uploadSkill2")));

  const picker = document.createElement("input");
  picker.type = "file";
  picker.accept = ".md,.zip";
  const dropZone = formRow(t("skills.skillFile"), picker);
  dropZone.classList.add("skill-upload-drop");
  modal.appendChild(dropZone);

  const overwriteRow = el("label", "agent-option");
  const overwrite = document.createElement("input");
  overwrite.type = "checkbox";
  overwriteRow.appendChild(overwrite);
  overwriteRow.appendChild(el("span", "agent-option-text", t("skills.overwriteWhenAUserSkillWith")));
  modal.appendChild(overwriteRow);

  const status = el("div", "form-status", "");
  modal.appendChild(status);
  const actions = el("div", "form-actions");
  const cancel = el("button", "btn-secondary", t("common.cancel"));
  cancel.type = "button";
  const submit = el("button", "btn-primary", t("skills.upload"));
  submit.type = "button";
  actions.appendChild(cancel);
  actions.appendChild(submit);
  modal.appendChild(actions);
  overlay.appendChild(modal);
  document.body.appendChild(overlay);
  const close = () => { releaseModal(key); overlay.remove(); };
  cancel.onclick = close;
  overlay.onclick = (event) => { if (event.target === overlay) close(); };

  // 票 #512（AC-3）：input.files 只读，拖入的文件记成闭包里的待上传 File，不自动上传。
  let pendingFile = null;
  // 点选新文件时以点选为准，清掉拖入待上传，避免两份候选打架。
  picker.onchange = () => { pendingFile = null; };
  dropZone.addEventListener("dragover", (event) => {
    event.preventDefault();
    dropZone.classList.add("dragover");
  });
  dropZone.addEventListener("dragleave", () => dropZone.classList.remove("dragover"));
  dropZone.addEventListener("drop", (event) => {
    dropZone.classList.remove("dragover");
    const file = event.dataTransfer?.files?.[0];
    if (!file) return;
    pendingFile = file;
    status.textContent = t("skills.selectedNameClickUploadToSubmit", { name: file.name });
    event.preventDefault();
  });

  submit.onclick = async () => {
    const file = pendingFile ?? picker.files?.[0];
    if (!file) {
      // 票 #512（AC-7）：没有文件不发请求。
      status.className = "form-status err";
      status.textContent = t("skills.pleasePickOrDropAZip");
      return;
    }
    status.className = "form-status";
    status.textContent = t("skills.uploading");
    submit.disabled = true;
    try {
      // 票 #512（AC-4）：body 直接是 File 裸流；不发 JSON、不设 Content-Type（交给浏览器按 File 生成）。
      const response = await fetch(`/api/skills/upload?overwrite=${overwrite.checked ? "1" : "0"}`, {
        method: "POST",
        body: file,
      });
      if (!response.ok) {
        // 票 #512（AC-6）：状态行显示后端 error 文案，弹窗不关。
        status.className = "form-status err";
        status.textContent = `❌ ${(await response.json()).error || t("skills.uploadFailed")}`;
        return;
      }
      close();
      if (onDone) await onDone();
    } finally {
      submit.disabled = false;
    }
  };
}
