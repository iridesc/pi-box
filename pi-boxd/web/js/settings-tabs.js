import { renderDrawerMcpTokens } from "./mcp-tokens-drawer.js";
import { closeActiveSessionsModal } from "./active-sessions.js";
import { renderDrawerMcp } from "./mcp-drawer.js";
import { renderDrawerModelGroups } from "./model-groups-drawer.js";
import { renderDrawerBlobs } from "./blobs-drawer.js";
import { reloadModelSettings, renderDrawerMaintenance } from "./settings.js";
import { renderDrawerSkills } from "./skills-drawer.js";
import { renderDrawerSystem } from "./system-drawer.js";

// 票 #482：app.js / settings.js 拆分后的职责模块。

// ─── 系统设置弹窗（两栏：左侧导航 + 右侧内容） ────────────────────────────────────────
export let settingsLoadedTabs = new Set();

export async function openSettingsModal(tab) {
  const modal = document.getElementById("settings-modal");
  // 票 #473（AC-1）：弹窗已打开时忽略重复点击（不重走 open 流程）。
  if (!modal.classList.contains("hidden")) return;
  modal.classList.remove("hidden");
  await switchSettingsTab(tab);
  // 模型 Tab：拉取来源树数据（来源 + 模型 + 默认模型）
  await reloadModelSettings();
}

export async function switchSettingsTab(tab) {
  for (const btn of document.querySelectorAll(".drawer-nav-item")) {
    btn.classList.toggle("active", btn.dataset.tab === tab);
  }
  for (const id of ["tab-models", "tab-model-groups", "tab-skills", "tab-mcp", "tab-mcp-tokens", "tab-maintenance", "tab-system", "tab-blobs"]) {
    document.getElementById(id).classList.toggle("hidden", id !== `tab-${tab}`);
  }
  if (tab === "models") return;
  const panel = document.getElementById(`tab-${tab}`);
  // 票 #668 AC-1/AC-5：模型组 Tab 每次切入都重拉（组列表与不可用红标
  // 都跟着服务端最新状态走），不进 settingsLoadedTabs 的一次性缓存。
  if (tab === "model-groups") {
    await renderDrawerModelGroups(panel);
    return;
  }
  // 票 #765 AC-2：Blob 审计 Tab 每次切入都重拉 GET /api/blobs
  // （与模型组同口径），不进 settingsLoadedTabs 的一次性缓存。
  if (tab === "blobs") {
    await renderDrawerBlobs(panel);
    return;
  }
  if (!settingsLoadedTabs.has(tab)) {
    settingsLoadedTabs.add(tab);
    if (tab === "skills") await renderDrawerSkills(panel);
    if (tab === "mcp") await renderDrawerMcp(panel);
    if (tab === "mcp-tokens") await renderDrawerMcpTokens(panel);
    if (tab === "maintenance") await renderDrawerMaintenance(panel);
    if (tab === "system") await renderDrawerSystem(panel);
  }
}

async function openSettings() {
  await openSettingsModal("models");
}

function closeSettings() {
  document.getElementById("settings-modal").classList.add("hidden");
}

document.getElementById("open-settings").onclick = openSettings;

document.getElementById("close-settings").onclick = closeSettings;

document.getElementById("settings-modal").onclick = (ev) => {
  if (ev.target.id === "settings-modal") closeSettings();
};

document.addEventListener("keydown", (ev) => {
  if (ev.key === "Escape" && !document.getElementById("settings-modal").classList.contains("hidden")) closeSettings();
  if (ev.key === "Escape") closeActiveSessionsModal();
});

for (const btn of document.querySelectorAll(".drawer-nav-item")) {
  btn.addEventListener("click", () => switchSettingsTab(btn.dataset.tab));
}
