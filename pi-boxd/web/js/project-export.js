// 项目导出勾选面板（票 #604，spec #602）：项目设置弹窗里的「分享 / 导出项目」段。
// 前三段必带不可取消；额外文件默认全不选，文件树懒加载（/api/files/list），
// 点导出后同步下载 project-<name>.zip（/api/projects/export，无后台任务）。
import { el } from "./snapshot.js";
import { t } from "./i18n.js";

/** 固定三段勾选（AC-2）：默认带、不可取消；只有「额外文件」是可选分组。 */
// 票 #733：只存 key，渲染时 t()（AC-7）。
const REQUIRED_EXPORT_SECTIONS = [
  { labelKey: "pexport.projectsAndAssistants", hintKey: "pexport.projectMetadataAndTheAssistantDefinition" },
  { labelKey: "pexport.agentHierarchyAndConfiguration", hintKey: "pexport.allAgentDefinitionsTheHierarchyIs" },
  { labelKey: "pexport.reportGroupDefinitions", hintKey: "pexport.groupDefinitionsOnlyNoReportBodies" },
];

/** 必带段一行：勾选框恒为 checked + disabled（不可取消，AC-2）。 */
function buildRequiredExportRow(section) {
  const row = el("label", "project-export-required");
  const box = document.createElement("input");
  box.type = "checkbox";
  box.checked = true;
  box.disabled = true;
  box.className = "project-export-required-check";
  row.appendChild(box);
  row.appendChild(document.createTextNode(` ${t(section.labelKey)}`));
  row.appendChild(el("span", "muted", `（${t(section.hintKey)}）`));
  return row;
}

/** 额外文件一行：勾选记入 selection（相对路径，AC-4 层级由路径本身保留）。 */
function buildExportFileRow(selection, entry) {
  const row = el("label", "project-export-file");
  const box = document.createElement("input");
  box.type = "checkbox";
  box.className = "project-export-file-check";
  box.dataset.path = entry.path;
  box.onchange = () => {
    if (box.checked) selection.add(entry.path);
    else selection.delete(entry.path);
  };
  row.appendChild(box);
  row.appendChild(document.createTextNode(` ${entry.name}`));
  return row;
}

/** 目录一行：首次展开时懒加载子目录，之后折叠 / 展开不再重复请求。 */
function buildExportDirRow(container, project, selection, entry) {
  const wrap = el("div", "project-export-dir");
  const toggle = el("button", "btn-secondary project-export-dir-toggle", `▸ ${entry.name}`);
  toggle.type = "button";
  const children = el("div", "project-export-dir-children hidden");
  let loaded = false;
  toggle.onclick = async () => {
    if (!loaded) {
      loaded = true;
      try {
        await renderExportFileTree(children, project, selection, entry.path);
      } catch (error) {
        children.appendChild(el("div", "form-status err", `❌ ${error.message}`));
        loaded = false; // 加载失败允许再点重试
      }
    }
    const collapsed = children.classList.contains("hidden");
    children.classList.toggle("hidden", !collapsed);
    toggle.textContent = collapsed ? `▾ ${entry.name}` : `▸ ${entry.name}`;
  };
  wrap.append(toggle, children);
  return wrap;
}

/** 渲染 dir（相对路径，根为 ""）下的文件树节点；子目录懒加载走同一函数。 */
export async function renderExportFileTree(container, project, selection, dir) {
  const response = await fetch(`/api/files/list?project=${encodeURIComponent(project)}&path=${encodeURIComponent(dir)}`);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || t("pexport.failedToReadTheFileTree"));
  for (const entry of data.entries) {
    container.appendChild(entry.type === "dir"
      ? buildExportDirRow(container, project, selection, entry)
      : buildExportFileRow(selection, entry));
  }
}

/** 导出：同步请求-响应（AC-8）——POST 勾选清单，拿 zip 附件直接触发下载。 */
export async function downloadProjectExport(project, selection, status, button) {
  button.disabled = true;
  status.className = "form-status";
  status.textContent = t("pexport.packaging");
  try {
    const response = await fetch("/api/projects/export", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ project, files: [...selection].sort() }),
    });
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      throw new Error(data.error || t("pexport.exportFailed"));
    }
    const url = URL.createObjectURL(await response.blob());
    const link = document.createElement("a");
    link.href = url;
    link.download = `project-${project}.zip`;
    link.click();
    URL.revokeObjectURL(url);
    status.textContent = t("pexport.exported");
  } catch (error) {
    status.className = "form-status err";
    status.textContent = `❌ ${error.message}`;
  } finally {
    button.disabled = false;
  }
}

/** 导出勾选面板整段：必带三段 + 额外文件树 + 导出按钮（票 #604 AC-1 / AC-2）。 */
export async function buildExportSection(container, project) {
  for (const section of REQUIRED_EXPORT_SECTIONS) {
    container.appendChild(buildRequiredExportRow(section));
  }
  container.appendChild(el("div", "project-export-files-title", t("pexport.extraFiles")));
  container.appendChild(el("div", "muted", t("pexport.nothingIsSelectedByDefaultPick")));
  const selection = new Set();
  const tree = el("div", "project-export-file-tree");
  container.appendChild(tree);
  const status = el("div", "form-status", "");
  container.appendChild(status);
  const exportBtn = el("button", "btn-primary project-export-run", t("pexport.exportZip"));
  exportBtn.type = "button";
  exportBtn.onclick = () => downloadProjectExport(project, selection, status, exportBtn);
  container.appendChild(exportBtn);
  await renderExportFileTree(tree, project, selection, "");
}