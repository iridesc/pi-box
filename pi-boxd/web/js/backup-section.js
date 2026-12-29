import { formRow } from "../app.js";
import { formatBytes } from "./format-bytes.js";
import { helpTip } from "./help-tip.js";
import { el } from "./snapshot.js";
import { formatDateTime } from "./views.js";
import { t } from "./i18n.js";

// 票 #482：app.js / settings.js 拆分后的职责模块。

/**
 * 「💾 备份」section（票 #450，AC-1/AC-2/AC-3/AC-4/AC-5）。
 * - 列表来自 GET /api/backups（name / size / at，新的在前）；空态明确。
 * - 手动备份 POST /api/backups（在线备份，不打断服务，不触发维护窗口）。
 * - 校验 GET /api/backups/open?name=…，成功/失败都在 form-status 里显形。
 * - 配置走 POST /api/backups/config（enabled + retentionDays；时间点只读展示，不单独配置）。
 * 返回 section 节点，供测试静态/求值断言。
 */
export function appendBackupSection(panel, maintenanceConfig) {
  const sec = el("div", "drawer-section backup-section");
  const title = el("h3", "", t("backup.backups"));
  title.appendChild(
    helpTip(t("backup.onlineBackupOfTheConversationDatabase")),
  );
  sec.appendChild(title);

  // 概览：备份目录 + 只读的维护时间（AC-3：时间点统一由维护配置决定，这里不再配第二个时间）。
  const overview = el("table", "kv-table");
  const addRow = (k, v) => {
    const tr = el("tr");
    tr.appendChild(el("td", "k", k));
    tr.appendChild(el("td", "v", v));
    overview.appendChild(tr);
    return tr;
  };
  const dirRow = addRow(t("backup.backupDirectory"), "…");
  addRow(
    t("backup.backupTime"),
    t("backup.withSystemMaintenanceTimeReadOnly", { time: maintenanceConfig.database.autoMaintenanceAt }),
  );
  sec.appendChild(overview);

  // 配置：enabled + retentionDays（与「日志清理」同一形态：勾选 + 数字输入，onchange 即时保存）。
  const enabled = document.createElement("input");
  enabled.type = "checkbox";
  enabled.checked = true;
  const enabledWrap = el("label", "checkbox-item");
  enabledWrap.append(enabled, el("span", "", t("backup.enableAutomaticBackupsBackUpBefore")));
  sec.appendChild(enabledWrap);

  const days = document.createElement("input");
  days.type = "number";
  days.min = "0";
  days.max = "3650";
  days.value = "7";
  const daysRow = formRow(t("common.retentionDays"), days);
  daysRow.firstChild.appendChild(helpTip(t("backup.0NeverDeleteAutomaticallyAfterEach")));
  sec.appendChild(daysRow);

  const configStatus = el("div", "form-status");
  // 每次保存都提交完整配置：POST /api/backups/config 会先 normalizeBackupConfig(input)
  // 再深合并，缺字段会被填成默认值 —— 只发单字段会静默重置另一个字段（票 #450 F-1）。
  const saveConfig = async () => {
    const payload = { enabled: enabled.checked, retentionDays: Number(days.value) };
    try {
      const response = await fetch("/api/backups/config", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || t("common.unknownError"));
      configStatus.className = "form-status ok";
      configStatus.textContent = t("backup.backupSettingsSaved");
    } catch (error) {
      configStatus.className = "form-status err";
      configStatus.textContent = t("backup.saveFailedMessage", { message: error.message });
    }
  };
  enabled.onchange = () => saveConfig();
  days.onchange = () => saveConfig();
  sec.appendChild(configStatus);

  // 手动备份按钮 + 状态反馈。
  const backupBtn = el("button", "btn-secondary", t("backup.backUpNow"));
  const backupStatus = el("div", "form-status");
  sec.appendChild(backupBtn);

  // 备份列表（每项：name / 大小 / 时间 + 一个「校验」按钮）+ 校验结果。
  const list = el("div", "backup-list");
  list.appendChild(el("div", "muted", t("common.loading2")));
  const verifyStatus = el("div", "form-status");
  sec.append(list, backupStatus, verifyStatus);

  const renderBackups = (backups) => {
    if (backups.length === 0) {
      list.replaceChildren(el("div", "muted", t("backup.noBackupsYet")));
      return;
    }
    list.replaceChildren();
    for (const item of backups) {
      const row = el("div", "backup-item");
      row.append(
        el("span", "backup-name", item.name),
        el("span", "backup-meta", `${formatBytes(item.size)} · ${formatDateTime(item.at)}`),
      );
      const verifyBtn = el("button", "btn-secondary", t("backup.verify"));
      verifyBtn.type = "button";
      verifyBtn.onclick = async () => {
        verifyBtn.disabled = true;
        verifyStatus.className = "form-status";
        verifyStatus.textContent = t("backup.verifyingName", { name: item.name });
        try {
          const response = await fetch(`/api/backups/open?name=${encodeURIComponent(item.name)}`);
          const detail = await response.json();
          if (!response.ok) throw new Error(detail.error || t("common.unknownError"));
          verifyStatus.className = "form-status ok";
          verifyStatus.textContent = t("backup.openableNameSizeConversationsConversationsEn", { name: item.name, size: formatBytes(detail.size), conversations: detail.conversations, entries: detail.entries });
        } catch (error) {
          verifyStatus.className = "form-status err";
          verifyStatus.textContent = t("backup.verificationFailedMessage", { message: error.message });
        } finally {
          verifyBtn.disabled = false;
        }
      };
      row.append(verifyBtn);
      list.appendChild(row);
    }
  };

  const loadBackups = async () => {
    try {
      const response = await fetch("/api/backups");
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || t("common.loadFailed"));
      if (!sec.isConnected) return;
      enabled.checked = data.config.enabled !== false;
      days.value = String(data.config.retentionDays);
      dirRow.lastChild.textContent = data.backupDir ?? "—";
      renderBackups(data.backups);
    } catch (error) {
      if (!sec.isConnected) return;
      list.replaceChildren(el("div", "form-status err", t("backup.failedToReadBackupMessage", { message: error.message })));
    }
  };

  backupBtn.onclick = async () => {
    backupBtn.disabled = true;
    backupStatus.className = "form-status";
    backupStatus.textContent = t("backup.backingUp");
    try {
      const response = await fetch("/api/backups", { method: "POST" });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || t("common.unknownError"));
      backupStatus.className = "form-status ok";
      backupStatus.textContent = t("backup.backupCompleteNameSize", { name: result.backup.name, size: formatBytes(result.backup.bytes) });
      renderBackups(result.backups);
    } catch (error) {
      backupStatus.className = "form-status err";
      backupStatus.textContent = t("backup.backupFailedMessage", { message: error.message });
    } finally {
      backupBtn.disabled = false;
    }
  };

  loadBackups();
  panel.appendChild(sec);
  return sec;
}
