import { claimModal, releaseModal } from "./modal-guard.js";
import { el } from "./snapshot.js";
import { uiConfirm } from "./ui-dialog.js";
import { t } from "./i18n.js";

// 票 #505：系统设置「MCP Token」管理区（独立 tab，与 pi-box 作为 MCP 客户端的
// tab-mcp 共存互不干扰）。列表 / 创建 / 重命名 / 启停 / 删除，全部走 /api/mcp-tokens。
//
// 口径（ADR 0031）：token 明文只在创建成功的那一次响应里出现，前端只在展示弹窗的
// 内存里持有它 —— 不写 localStorage、不进列表数据，关闭弹窗即不可再见。

// 时间显示格式集中一处：列表里的创建时间与最近使用时间共用。
const DATE_FORMAT = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", hour12: false,
});

/** 时间字段的展示值：lastUsedAt 为 null（从未用过）时显示「未使用」（AC-2）。 */
function formatTime(value) {
  return value ? DATE_FORMAT.format(new Date(value)) : t("mcptokens.unused");
}

// ── MCP Token Tab ──
export async function renderDrawerMcpTokens(panel) {
  panel.innerHTML = t("common.divClassDrawerLoadingLoadingDiv");
  const render = async () => {
    const data = await fetch("/api/mcp-tokens").then((response) => response.json());
    panel.innerHTML = "";
    const head = el("div", "drawer-section-head");
    head.appendChild(el("h3", "", "🔑 MCP Tokens"));
    const addBtn = el("button", "btn-secondary", t("mcptokens.new"));
    addBtn.title = t("mcptokens.createAnMcpTokenExternalMcp");
    addBtn.onclick = () => openCreateTokenDialog(render);
    head.appendChild(addBtn);
    panel.appendChild(head);
    const tokens = data.tokens ?? [];
    if (tokens.length === 0) {
      panel.appendChild(el("div", "muted drawer-empty", t("mcptokens.noMcpTokenYet")));
      return;
    }
    for (const token of tokens) {
      const row = el("div", "drawer-row");
      const main = el("div", "drawer-row-main");
      const title = el("div", "drawer-row-title");
      title.textContent = token.name;
      title.appendChild(el("span", token.enabled ? "tag tag-ok" : "tag tag-warn", token.enabled ? t("mcptokens.enabled") : t("common.disabled")));
      main.appendChild(title);
      const desc = el("div", "muted drawer-row-desc");
      desc.textContent = t("mcptokens.createdCreatedatLastUsedLastusedat", { createdAt: formatTime(token.createdAt), lastUsedAt: formatTime(token.lastUsedAt) });
      main.appendChild(desc);
      row.appendChild(main);
      const acts = el("div", "drawer-row-actions");
      const toggle = el("button", "btn-secondary", token.enabled ? t("mcptokens.disable") : t("mcptokens.enable"));
      toggle.title = token.enabled ? t("mcptokens.onceDisabledThisTokenGetsAn") : t("mcptokens.reEnableThisToken");
      toggle.onclick = async () => {
        await fetch("/api/mcp-tokens", {
          method: "PATCH", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id: token.id, enabled: !token.enabled }),
        });
        await render();
      };
      acts.appendChild(toggle);
      const rename = el("button", "tree-settings", "✎");
      rename.title = t("mcptokens.renameNameOnlyTheTokenItself");
      rename.onclick = async () => {
        const name = prompt(t("mcptokens.newName"), token.name);
        if (name === null) return;
        await fetch("/api/mcp-tokens", {
          method: "PATCH", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id: token.id, name }),
        });
        await render();
      };
      acts.appendChild(rename);
      const del = el("button", "tree-settings drawer-danger", "🗑");
      del.title = t("mcptokens.onceDeletedThisTokenGetsAn");
      del.onclick = async () => {
        if (!(await uiConfirm({ message: t("mcptokens.deleteTokenNameClientsHoldingIt", { name: token.name }), danger: true }))) return;
        await fetch(`/api/mcp-tokens?id=${encodeURIComponent(token.id)}`, { method: "DELETE" });
        await render();
      };
      acts.appendChild(del);
      row.appendChild(acts);
      panel.appendChild(row);
    }
  };
  await render();
}

/** 创建弹窗（AC-3）：输入名称 → POST → 明文只展示一次（带复制按钮），关闭即不可再见。 */
function openCreateTokenDialog(onSaved) {
  // 票 #473（AC-1）：已打开时忽略重复点击。
  const key = "mcp-token-create";
  if (!claimModal(key)) return;
  const overlay = el("div", "drawer-submodal-backdrop");
  const form = el("div", "drawer-submodal");
  form.innerHTML = `
    <h3>${t("mcptokens.formHeading")}</h3>
    <div class="form-row"><label>${t("common.name")}</label><input id="mctf-name" type="text" placeholder="${t("mcptokens.placeholderEgClaudeDesktop")}"></div>
    <div id="mctf-status" class="form-status"></div>
    <div class="form-actions">
      <button id="mctf-cancel" class="btn-secondary" type="button">${t("common.cancel")}</button>
      <button id="mctf-save" class="btn-primary" type="button">${t("reports.create")}</button>
    </div>
  `;
  overlay.appendChild(form);
  document.body.appendChild(overlay);
  const close = () => { releaseModal(key); overlay.remove(); };
  form.querySelector("#mctf-cancel").onclick = close;
  overlay.onclick = (ev) => { if (ev.target === overlay) close(); };
  const saveBtn = form.querySelector("#mctf-save");
  saveBtn.onclick = async () => {
    const status = form.querySelector("#mctf-status");
    const name = form.querySelector("#mctf-name").value.trim();
    if (!name) { status.className = "form-status err"; status.textContent = t("mcptokens.nameCannotBeEmpty"); return; }
    // 票 #473（AC-3）：请求期间 disable，避免重复创建（明文只会各出现一次）。
    saveBtn.disabled = true;
    const response = await fetch("/api/mcp-tokens", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
    });
    const data = await response.json();
    if (!response.ok) {
      status.className = "form-status err"; status.textContent = `❌ ${data.error || t("common.createFailed")}`;
      saveBtn.disabled = false;
      return;
    }
    showTokenOnce(overlay, data.token, onSaved);
  };
}

/** 明文一次性展示：复制按钮 + 「关闭后不可再见」提示。token 只存在于这个 DOM 里。 */
function showTokenOnce(overlay, token, onSaved) {
  overlay.innerHTML = "";
  const form = el("div", "drawer-submodal");
  form.innerHTML = `
    <h3>${t("mcptokens.createdHeading")}</h3>
    <div class="muted">${t("mcptokens.secretOnceNote")}</div>
    <div class="form-row form-row-stack">
      <input id="mctf-secret" type="text" readonly>
      <button id="mctf-copy" class="btn-secondary" type="button">${t("common.copy")}</button>
    </div>
    <div class="form-actions">
      <button id="mctf-done" class="btn-primary" type="button">${t("mcptokens.savedAndClose")}</button>
    </div>
  `;
  overlay.appendChild(form);
  form.querySelector("#mctf-secret").value = token;
  const copyBtn = form.querySelector("#mctf-copy");
  copyBtn.onclick = async () => {
    await navigator.clipboard.writeText(token);
    copyBtn.textContent = t("common.copied");
  };
  form.querySelector("#mctf-done").onclick = async () => {
    releaseModal("mcp-token-create");
    overlay.remove();
    await onSaved();
  };
}