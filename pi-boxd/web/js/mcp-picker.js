import { helpTip } from "./help-tip.js";
import { mcpEmptyTip } from "./settings.js";
import { el } from "./snapshot.js";
import { t } from "./i18n.js";

// 票 #482：app.js / settings.js 拆分后的职责模块。

/** MCP 面板：每个 server 一行「整组」开关 + 子工具。
 *  整组勾 → 落盘 mcps，不收窄；只勾部分 → 落盘 mcps + mcpTools（该 server 收窄）。
 *  收集规则与服务端一致：mcpTools 里出现的 server 按勾选收窄，没出现的给全部。
 *
 *  catalog = 已连接的 server 及其工具；status = 全部配置过的 server 及其连接状态。
 *  两者的差集（配了但没连上）也会列出来，但置灰不可选 —— 让人看得见「为什么没工具」，
 *  而不是只看到 productdb 一个，怀疑自己是不是配错了。 */
export function appendMcpPicker(container, { catalog, status = [], selectedServers, selectedTools, isEnabled }) {
  const section = el("section", "agent-editor-section");
  const mcpTitle = el("div", "agent-editor-section-title", t("mcptools.mcpTools"));
  mcpTitle.appendChild(helpTip(t("mcptools.checkingAllSelectsEveryToolOf")));
  section.appendChild(mcpTitle);
  const state = new Map();
  const rows = [];

  const catalogByServer = new Map((catalog ?? []).map((entry) => [entry.server, entry]));
  const statusByServer = new Map((status ?? []).map((entry) => [entry.server, entry]));
  const servers = [...new Set([...(status ?? []).map((entry) => entry.server), ...(catalog ?? []).map((entry) => entry.server)])];

  for (const server of servers) {
    const entry = catalogByServer.get(server);
    const tools = entry?.tools ?? [];
    const allNames = tools.map((t) => t.name);
    const info = statusByServer.get(server);
    // 没有 status（后端版本旧）时按目录判断：列出来就当它连上了。
    const connected = info ? info.connected === true : !!entry;
    const enabled = isEnabled(server);
    const selected = selectedServers.has(server);
    const picked = new Set(allNames.filter((name) => selectedTools?.has(name)));
    // 从文件推导：启用了、连上了且没收窄 → 整组
    const all = connected && selected && picked.size === 0;
    state.set(server, {
      all,
      connected,
      picked: all ? new Set(allNames) : picked,
    });

    const row = el("div", "tool-group");
    const head = el("label", "agent-option tool-group-head");
    const groupBox = document.createElement("input");
    groupBox.type = "checkbox";
    groupBox.disabled = !connected || !enabled;
    head.appendChild(groupBox);
    const reason = !connected
      ? (info?.error || (enabled ? t("mcptools.notConnected") : t("common.disabled")))
      : null;
    head.appendChild(el("span", "agent-option-text", connected ? t("mcptools.serverAll", { server: server }) : t("mcptools.serverUnavailable", { server: server })));
    head.appendChild(el("span", "agent-option-note", connected ? t("mcptools.countTools", { count: allNames.length }) : reason));
    if (!connected) {
      head.title = t("mcptools.connectionFailedReason", { reason: reason });
      row.classList.add("tool-group-offline");
    } else if (!enabled) {
      // #567 AC-4：MCP 选项被禁用时必须带 title 说明原因。
      head.title = t("mcptools.thisServerIsDisabledAndCannot");
    }
    row.appendChild(head);

    const grid = el("div", "agent-option-grid tool-group-children");
    const childBoxes = [];
    for (const tool of tools) {
      const label = el("label", "agent-option");
      label.title = tool.name;
      const box = document.createElement("input");
      box.type = "checkbox";
      box.disabled = !connected || !enabled;
      label.appendChild(box);
      label.appendChild(el("span", "agent-option-text", tool.label ?? tool.name));
      grid.appendChild(label);
      childBoxes.push({ name: tool.name, box, label });
    }
    row.appendChild(grid);
    section.appendChild(row);
    rows.push({ server, groupBox, childBoxes, allNames, connected });
  }

  function sync() {
    for (const row of rows) {
      const st = state.get(row.server);
      // 未连接的 server 不可选：配了也没工具，给了只会让模型去调一个不存在的东西。
      const disabled = !st.connected || !isEnabled(row.server);
      row.groupBox.disabled = disabled;
      row.groupBox.checked = st.all;
      // 部分勾选显示半选态
      row.groupBox.indeterminate = !st.all && st.picked.size > 0;
      // #567 AC-4：子项禁用时 title 附带 server 级原因（只写名字解释不了为什么不可勾）。
      const offTitle = !st.connected ? t("mcptools.serviceNotConnected") : t("mcptools.serviceDisabled");
      for (const child of row.childBoxes) {
        child.box.disabled = disabled;
        child.box.checked = st.picked.has(child.name);
        child.label.title = disabled ? `${child.name}（${offTitle}）` : child.name;
      }
    }
  }

  for (const row of rows) {
    const st = state.get(row.server);
    row.groupBox.onchange = () => {
      if (row.groupBox.checked) {
        st.all = true;
        st.picked = new Set(row.allNames);
      } else {
        st.all = false;
        st.picked = new Set();
      }
      sync();
    };
    for (const child of row.childBoxes) {
      child.box.onchange = () => {
        st.all = false;
        if (child.box.checked) st.picked.add(child.name);
        else st.picked.delete(child.name);
        // 全部勾上时回到「整组」，避免落盘出多余的 mcpTools 列表
        if (st.picked.size === row.allNames.length) st.all = true;
        sync();
      };
    }
  }

  sync();
  if (!rows.length) section.appendChild(mcpEmptyTip());
  container.appendChild(section);

  return {
    collect() {
      const mcps = [];
      const mcpTools = [];
      for (const [server, st] of state) {
        // 未连接 / 已停用：只保留原有引用，不新增、不收窄。
        // 外部服务晚起或临时掉线时，不该因为打开一次编辑器就把配置丢了。
        if (!st.connected) {
          if (selectedServers.has(server)) mcps.push(server);
          continue;
        }
        if (st.all) {
          mcps.push(server);
          continue;
        }
        if (st.picked.size === 0) continue;
        mcps.push(server);
        mcpTools.push(...st.picked);
      }
      // 目录里完全没有的 server（例如配置被删）：原样保留，避免打开编辑器点保存就丢掉配置。
      for (const name of selectedServers) {
        if (!state.has(name)) mcps.push(name);
      }
      return { mcps, mcpTools };
    },
  };
}
