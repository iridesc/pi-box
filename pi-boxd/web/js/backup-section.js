import { formRow } from "../app.js";
import { formatBytes } from "./format-bytes.js";
import { helpTip } from "./help-tip.js";
import { el } from "./snapshot.js";
import { formatDateTime } from "./views.js";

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
  const title = el("h3", "", "💾 备份");
  title.appendChild(
    helpTip("在线备份会话库（SQLite online backup，不打断服务）。备份时间点跟系统维护同一时间点，不单独配置。"),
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
  const dirRow = addRow("备份目录", "…");
  addRow(
    "备份时间",
    `随系统维护（${maintenanceConfig.database.autoMaintenanceAt}，只读）`,
  );
  sec.appendChild(overview);

  // 配置：enabled + retentionDays（与「日志清理」同一形态：勾选 + 数字输入，onchange 即时保存）。
  const enabled = document.createElement("input");
  enabled.type = "checkbox";
  enabled.checked = true;
  const enabledWrap = el("label", "checkbox-item");
  enabledWrap.append(enabled, el("span", "", "启用自动备份（每次系统维护先备份再清理）"));
  sec.appendChild(enabledWrap);

  const days = document.createElement("input");
  days.type = "number";
  days.min = "0";
  days.max = "3650";
  days.value = "7";
  const daysRow = formRow("保留天数", days);
  daysRow.firstChild.appendChild(helpTip("0 = 不自动删除。每次备份后按该天数裁掉旧备份。"));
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
      if (!response.ok) throw new Error(result.error || "未知错误");
      configStatus.className = "form-status ok";
      configStatus.textContent = "✅ 备份配置已保存";
    } catch (error) {
      configStatus.className = "form-status err";
      configStatus.textContent = `❌ 保存失败：${error.message}`;
    }
  };
  enabled.onchange = () => saveConfig();
  days.onchange = () => saveConfig();
  sec.appendChild(configStatus);

  // 手动备份按钮 + 状态反馈。
  const backupBtn = el("button", "btn-secondary", "立即备份");
  const backupStatus = el("div", "form-status");
  sec.appendChild(backupBtn);

  // 备份列表（每项：name / 大小 / 时间 + 一个「校验」按钮）+ 校验结果。
  const list = el("div", "backup-list");
  list.appendChild(el("div", "muted", "正在加载…"));
  const verifyStatus = el("div", "form-status");
  sec.append(list, backupStatus, verifyStatus);

  const renderBackups = (backups) => {
    if (backups.length === 0) {
      list.replaceChildren(el("div", "muted", "还没有备份。"));
      return;
    }
    list.replaceChildren();
    for (const item of backups) {
      const row = el("div", "backup-item");
      row.append(
        el("span", "backup-name", item.name),
        el("span", "backup-meta", `${formatBytes(item.size)} · ${formatDateTime(item.at)}`),
      );
      const verifyBtn = el("button", "btn-secondary", "校验");
      verifyBtn.type = "button";
      verifyBtn.onclick = async () => {
        verifyBtn.disabled = true;
        verifyStatus.className = "form-status";
        verifyStatus.textContent = `正在校验 ${item.name}…`;
        try {
          const response = await fetch(`/api/backups/open?name=${encodeURIComponent(item.name)}`);
          const detail = await response.json();
          if (!response.ok) throw new Error(detail.error || "未知错误");
          verifyStatus.className = "form-status ok";
          verifyStatus.textContent = `✅ 可打开：${item.name}（${formatBytes(detail.size)}，会话 ${detail.conversations}，条目 ${detail.entries}）`;
        } catch (error) {
          verifyStatus.className = "form-status err";
          verifyStatus.textContent = `❌ 校验失败：${error.message}`;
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
      if (!response.ok) throw new Error(data.error || "加载失败");
      if (!sec.isConnected) return;
      enabled.checked = data.config.enabled !== false;
      days.value = String(data.config.retentionDays);
      dirRow.lastChild.textContent = data.backupDir ?? "—";
      renderBackups(data.backups);
    } catch (error) {
      if (!sec.isConnected) return;
      list.replaceChildren(el("div", "form-status err", `❌ 读取备份失败：${error.message}`));
    }
  };

  backupBtn.onclick = async () => {
    backupBtn.disabled = true;
    backupStatus.className = "form-status";
    backupStatus.textContent = "正在备份…";
    try {
      const response = await fetch("/api/backups", { method: "POST" });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "未知错误");
      backupStatus.className = "form-status ok";
      backupStatus.textContent = `✅ 备份完成：${result.backup.name}（${formatBytes(result.backup.bytes)}）`;
      renderBackups(result.backups);
    } catch (error) {
      backupStatus.className = "form-status err";
      backupStatus.textContent = `❌ 备份失败：${error.message}`;
    } finally {
      backupBtn.disabled = false;
    }
  };

  loadBackups();
  panel.appendChild(sec);
  return sec;
}
