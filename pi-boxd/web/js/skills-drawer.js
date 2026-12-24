import { skillSourceTag } from "./settings.js";
import { formRow } from "../app.js";
import { fetchSkillLibrary } from "./agent-editor.js";
import { helpTip } from "./help-tip.js";
import { claimModal, releaseModal } from "./modal-guard.js";
import { el } from "./snapshot.js";

// 票 #482：app.js / settings.js 拆分后的职责模块。

// ── Skills Tab ──
// 技能库全局共享（文件只有一份）；角色在各自的配置页里勾选启用哪几个。
const SKILL_SOURCE_LABEL = { builtin: "内置", user: "用户", project: "项目" };

export async function renderDrawerSkills(panel) {
  panel.innerHTML = `<div class="drawer-loading">加载中…</div>`;
  const render = async () => {
    const data = await fetchSkillLibrary();
    const skills = data.skills ?? [];
    panel.innerHTML = "";
    const head = el("div", "drawer-section-head");
    head.appendChild(el("h3", "", "📚 Skills"));
    head.appendChild(el("div", "muted", `${skills.length} 个（启停是全局开关）`));
    panel.appendChild(head);
    const bar = el("div", "drawer-row-actions");
    const upload = el("button", "btn-primary", "＋ 上传 Skill");
    upload.type = "button";
    upload.onclick = () => openSkillUpload(() => render());
    bar.appendChild(upload);
    panel.appendChild(bar);
    panel.appendChild(helpTip("启用哪个 Skill 由各 Agent / 助理在自己的配置页里决定；这里的开关是整个库的全局闸门，关掉后任何角色都无法使用。"));
    if (data.dirs) {
      panel.appendChild(el("div", "muted drawer-hint", `用户库：${data.dirs.user}`));
    }
    if (skills.length === 0) {
      panel.appendChild(el("div", "drawer-empty muted", "技能库为空，点上方按钮上传 SKILL.md"));
      return;
    }
    for (const s of skills) {
      const row = el("div", "drawer-row");
      const left = el("div", "drawer-row-main");
      const title = el("div", "drawer-row-title");
      title.appendChild(el("span", "", s.name));
      const tag = skillSourceTag(s.source);
      tag.textContent = SKILL_SOURCE_LABEL[s.source] ?? s.source;
      title.appendChild(tag);
      if (!s.enabled) title.appendChild(el("span", "tree-tag drawer-danger", "已停用"));
      left.appendChild(title);
      const desc = el("div", "muted drawer-row-desc");
      desc.textContent = s.error ? `⚠ ${s.error}` : (s.description || "（无描述）");
      if (s.error) desc.classList.add("drawer-danger");
      left.appendChild(desc);
      const meta = el("div", "muted drawer-row-desc");
      const parts = [];
      if (s.bytes) parts.push(`${(s.bytes / 1024).toFixed(1)}KB`);
      if (s.updatedAt) parts.push(`更新于 ${s.updatedAt.slice(0, 10)}`);
      if (s.usedBy?.length) parts.push(`被 ${s.usedBy.map((item) => item.name).join("、")} 使用`);
      else parts.push("暂无角色使用");
      meta.textContent = parts.join(" · ");
      left.appendChild(meta);
      row.appendChild(left);

      const actions = el("div", "drawer-row-actions");
      const toggle = document.createElement("input");
      toggle.type = "checkbox";
      toggle.title = "全局启用/停用";
      toggle.checked = s.enabled;
      toggle.onchange = async () => {
        const response = await fetch("/api/skills/toggle", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: s.name, enabled: toggle.checked }),
        });
        if (!response.ok) alert((await response.json()).error || "操作失败");
        await render();
      };
      actions.appendChild(toggle);
      if (s.source === "user") {
        const remove = el("button", "btn-danger mcp-test-button", "删除");
        remove.type = "button";
        remove.onclick = async () => {
          const used = s.usedBy?.length ? `\n\n以下角色还在引用它：\n${s.usedBy.map((item) => `· ${item.name}`).join("\n")}` : "";
          if (!confirm(`确认从技能库删除 “${s.name}”？${used}`)) return;
          const response = await fetch("/api/skills/delete", {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name: s.name }),
          });
          if (!response.ok) alert((await response.json()).error || "删除失败");
          await render();
        };
        actions.appendChild(remove);
      }
      row.appendChild(actions);
      panel.appendChild(row);
    }
  };
  await render();
}

/** 上传 SKILL.md（可选附带整目录的 scripts / references）。 */
function openSkillUpload(onDone) {
  // 票 #473（AC-1）：同一入口已打开时忽略重复点击；关闭后释放。
  const key = "skill-upload";
  if (!claimModal(key)) return;
  const overlay = el("div", "drawer-submodal-backdrop");
  const modal = el("div", "drawer-submodal agent-editor-modal");
  modal.setAttribute("role", "dialog");
  modal.setAttribute("aria-modal", "true");
  modal.appendChild(el("h3", "", "上传 Skill"));

  const nameInput = document.createElement("input");
  nameInput.type = "text";
  nameInput.placeholder = "pdf-tools（小写字母、数字、连字符）";
  modal.appendChild(formRow("名称", nameInput));

  const picker = document.createElement("input");
  picker.type = "file";
  picker.accept = ".md";
  modal.appendChild(formRow("选择文件", picker));

  modal.appendChild(el("div", "form-label", "SKILL.md 内容（含 frontmatter）"));
  const content = document.createElement("textarea");
  content.className = "cfg-textarea";
  content.rows = 12;
  content.placeholder = "---\nname: pdf-tools\ndescription: 从 PDF 提取文本与表格。读取、转换或检查 PDF 时使用。\n---\n\n# PDF tools\n……";
  modal.appendChild(content);

  const dirPicker = document.createElement("input");
  dirPicker.type = "file";
  dirPicker.multiple = true;
  dirPicker.setAttribute("webkitdirectory", "");
  modal.appendChild(formRow("附带目录", dirPicker));
  const dirHint = el("div", "muted drawer-row-desc", "可选：选中 skill 目录整个上传 scripts/、references/ 等附属文件（仅支持文本文件；SKILL.md 以左侧内容为准）。");
  modal.appendChild(dirHint);

  const overwriteRow = el("label", "agent-option");
  const overwrite = document.createElement("input");
  overwrite.type = "checkbox";
  overwriteRow.appendChild(overwrite);
  overwriteRow.appendChild(el("span", "agent-option-text", "同名用户 Skill 已存在时覆盖"));
  modal.appendChild(overwriteRow);

  const status = el("div", "form-status", "");
  modal.appendChild(status);
  const actions = el("div", "form-actions");
  const cancel = el("button", "btn-secondary", "取消");
  cancel.type = "button";
  const submit = el("button", "btn-primary", "上传");
  submit.type = "button";
  actions.appendChild(cancel);
  actions.appendChild(submit);
  modal.appendChild(actions);
  overlay.appendChild(modal);
  document.body.appendChild(overlay);
  const close = () => { releaseModal(key); overlay.remove(); };
  cancel.onclick = close;
  overlay.onclick = (event) => { if (event.target === overlay) close(); };

  // 选了 SKILL.md 就填进 textarea；frontmatter 的 name 自动回填到名称框。
  picker.onchange = async () => {
    const file = picker.files?.[0];
    if (!file) return;
    content.value = await file.text();
    autoFillName();
  };
  const autoFillName = () => {
    if (nameInput.value.trim()) return;
    const declared = content.value.match(/^---\r?\n[\s\S]*?^name:\s*([^\n]+)/m);
    if (declared) nameInput.value = declared[1].trim();
  };
  content.onblur = autoFillName;

  let attached = [];
  dirPicker.onchange = async () => {
    const files = [...(dirPicker.files ?? [])];
    attached = [];
    let skippedSkillMd = 0;
    for (const file of files) {
      // webkitRelativePath 形如 pdf-tools/scripts/a.sh → 去掉顶层目录名
      const relative = (file.webkitRelativePath || file.name).split("/").slice(1).join("/") || file.name;
      const base = relative.split("/").pop();
      if (base === "SKILL.md") {
        // 目录里可能包含多个 skill；第一个充当正文，其余忽略（避免把别人的 SKILL.md 当附属文件上传）。
        if (!content.value.trim()) content.value = await file.text();
        else skippedSkillMd += 1;
        autoFillName();
        continue;
      }
      attached.push({ path: relative, content: await file.text() });
    }
    const notes = [];
    if (attached.length) notes.push(`将一并上传 ${attached.length} 个附属文件：${attached.map((file) => file.path).join("、")}`);
    if (skippedSkillMd) notes.push(`忽略 ${skippedSkillMd} 个额外的 SKILL.md`);
    dirHint.textContent = notes.length ? notes.join("；") : "未选择附属文件。";
  };

  submit.onclick = async () => {
    status.className = "form-status";
    status.textContent = "上传中…";
    submit.disabled = true;
    const response = await fetch("/api/skills/upload", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: nameInput.value.trim() || undefined,
        content: content.value,
        files: attached,
        overwrite: overwrite.checked,
      }),
    });
    submit.disabled = false;
    if (!response.ok) {
      status.className = "form-status err";
      status.textContent = `❌ ${(await response.json()).error || "上传失败"}`;
      return;
    }
    close();
    if (onDone) await onDone();
  };
}
