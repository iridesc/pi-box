// #327 拆分：项目树与实体图标——第一栏项目树渲染 + emoji 实体图标的读取 / 保存 / 选择器。

import { agentStatusLabel, assistantDisplayNameFor, expandedProjects, openProjectSettings, render, saveExpandedProjects, selected, setMobilePanel, setSelected, unreadConversations } from "../app.js";
import { openProjectFiles } from "./files.js";
import { openProjectReports } from "./reports.js";
import { openAgentEditor, openAssistantEditor } from "./settings.js";
import { agentsCache, el, isActiveConversationStatus, state } from "./snapshot.js";

// ─── 左：项目树 ─────────────────────────────────────────────────────────────
export function renderTree() {
  const root = document.getElementById("tree");
  root.innerHTML = "";
  const projects = state?.projects ?? [];
  if (projects.length === 0) {
    root.appendChild(el("div", "tree-empty", "（还没有项目，点右上角 +新建项目）"));
    return;
  }
  for (const proj of projects) {
    const open = expandedProjects.has(proj);
    const isMeta = proj === state.metaProject;
    // 项目行
    const row = el("div", isMeta ? "tree-project tree-project-meta" : "tree-project");
    const arrow = el("span", "tree-arrow", open ? "▼" : "▶");
    arrow.onclick = (ev) => {
      ev.stopPropagation();
      if (open) expandedProjects.delete(proj);
      else expandedProjects.add(proj);
      saveExpandedProjects();
      render();
    };
    row.appendChild(arrow);
    const projIcon = iconButton(iconOf("project", proj), isMeta ? "元项目图标固定" : "点击修改图标", () => {
      if (isMeta) return;
      openIconPicker({
        title: `项目图标 · ${proj}`,
        current: state?.projectIcons?.[proj] ?? null,
        onPick: (icon) => saveEntityIcon({ kind: "project", project: proj, icon }),
      });
    }, isMeta ? "entity-icon-fixed" : "entity-icon-project");
    row.appendChild(projIcon);
    row.appendChild(el("span", "tree-label", isMeta ? `${proj}（元项目）` : proj));
    if (!isMeta) {
      const projectSettings = el("button", "tree-settings", "⚙");
      projectSettings.type = "button";
      projectSettings.title = "项目设置（名称 / 定时任务）";
      projectSettings.setAttribute("aria-label", `设置项目 ${proj}`);
      projectSettings.onclick = (ev) => {
        ev.stopPropagation();
        openProjectSettings(proj);
      };
      row.appendChild(projectSettings);
    }
    if (selected?.type === "project" && selected.project === proj) row.classList.add("selected");
    root.appendChild(row);
    if (!open) continue;

    // 助理
    const aNode = el("div", "tree-item tree-assistant");
    aNode.classList.add("tree-level-1");
    const selectedConversation = selected?.type === "conversation" ? (state?.conversations ?? []).find((item) => item.id === selected.id) : null;
    const aSel = (selected?.type === "actor" && selected.project === proj && selected.actorType === "assistant")
      || (selectedConversation?.project === proj && selectedConversation.actorType === "assistant");
    if (aSel) aNode.classList.add("selected");
    aNode.appendChild(el("span", "tree-arrow", ""));
    const asstIcon = iconButton(iconOf("assistant", proj), "点击修改图标", () => {
      openIconPicker({
        title: `助理图标 · ${proj}`,
        current: state?.assistantByProject?.[proj]?.icon ?? null,
        onPick: (icon) => saveEntityIcon({ kind: "assistant", project: proj, icon }),
      });
    }, "entity-icon-assistant");
    aNode.appendChild(asstIcon);
    aNode.appendChild(el("span", "tree-label", assistantDisplayNameFor(proj)));
    const assistantSettings = el("button", "tree-settings", "⚙");
    assistantSettings.type = "button";
    assistantSettings.title = "助理设置";
    assistantSettings.setAttribute("aria-label", `设置 ${proj} 的助理`);
    assistantSettings.onclick = (ev) => {
      ev.stopPropagation();
      openAssistantEditor(proj);
    };
    // 和 Agent 同一套表达：在跑 → ⚙ 转起来；跑完且有未读结果 → ⚙ 蓝色闪烁。
    // 助理会话不止主会话一个（手动新建、定时任务派生），所以看全量 conversationIds。
    const assistantState = state?.assistantStatus?.[proj];
    if (assistantState) {
      const convIds = (assistantState.conversationIds ?? (assistantState.conversationId ? [assistantState.conversationId] : [])).map(String);
      if (isActiveConversationStatus(assistantState.status)) {
        assistantSettings.classList.add("tree-settings-busy");
        assistantSettings.title = `${agentStatusLabel(assistantState.status)}（${convIds.length} 个会话）`;
      } else if (convIds.some((id) => unreadConversations.has(id))) {
        assistantSettings.classList.add("tree-settings-unread");
        assistantSettings.title = "有新结果未查看，点开对应会话后消失";
      }
    }
    aNode.appendChild(assistantSettings);
    aNode.onclick = () => {
      setSelected({ type: "actor", project: proj, actorType: "assistant", actorName: "助理" });
      setMobilePanel("sessions");
      render();
    };
    root.appendChild(aNode);

    // 项目文件浏览入口（第二栏变文件树，第四栏变预览）
    const filesNode = el("div", "tree-item tree-files");
    filesNode.classList.add("tree-level-1");
    filesNode.appendChild(el("span", "tree-arrow", ""));
    // 不用 📄（那是一个文档，而这里是浏览整个项目的文件集合），
    // 也不用 🗂️/📂（黄色文件夹系，和项目行的 📁 撞色，看着像又一个子文件夹）。
    // 🗄️ 是灰色文件柜：语义是“存放文件的地方”，且视觉重量弱于父项，层级更清楚。
    filesNode.appendChild(el("span", "tree-label", "🗄️ 文件"));
    if (selected?.type === "files" && selected.project === proj) filesNode.classList.add("selected");
    filesNode.onclick = () => openProjectFiles(proj);
    root.appendChild(filesNode);

    // 报告入口：和「助理 / 文件」同构 —— 左栏一行，点开在第二栏展示报告组
    const reportsNode = el("div", "tree-item tree-reports");
    reportsNode.classList.add("tree-level-1");
    reportsNode.appendChild(el("span", "tree-arrow", ""));
    reportsNode.appendChild(el("span", "tree-label", "📊 报告"));
    if (selected?.type === "reports" && selected.project === proj) reportsNode.classList.add("selected");
    reportsNode.onclick = () => openProjectReports(proj);
    root.appendChild(reportsNode);


    // Agent（助理的直属 + 更深层级）：按父子树缩进展示。
    // 身份用 path（相对助理根的路径）：根层 path === name，所以存量行为不变；
    // 嵌套的同名 Agent 靠 path 区分，不会互相覆盖。
    const agents = agentsCache[proj] ?? [];
    root.appendChild(el("div", "tree-divider"));
    if (agents.length === 0) {
      // 票 #158：元项目与业务项目同一套管理入口，都在助理配置弹窗里新建直属 Agent。
      const hint = el("div", "tree-agent-empty tree-level-1", "在助理的配置弹窗里新建直属 Agent");
      hint.style.cursor = "pointer";
      hint.onclick = (event) => {
        event.stopPropagation();
        openAssistantEditor(proj);
      };
      root.appendChild(hint);
    }
    const agentsByPath = new Map(agents.map((a) => [a.path, a]));
    const renderAgentNode = (a, depth) => {
      const n = el("div", "tree-item tree-level-1");
      if (depth > 1) n.style.paddingLeft = `${28 + (depth - 1) * 16}px`;
      const isSel = (selected?.type === "actor" && selected.project === proj && selected.actorType === "agent"
        && (selected.actorName === a.path || selected.agentPath === a.path))
        || (selectedConversation?.project === proj && selectedConversation.actorType === "agent"
          && (selectedConversation.agentPath ?? selectedConversation.actorName) === a.path);
      if (isSel) n.classList.add("selected");
      n.appendChild(el("span", "tree-arrow", ""));
      const avatarText = a.icon || DEFAULT_ICONS.agent;
      // 票 #158：全局 Agent 库已废除，只剩「元项目 / 项目」两种 scope；图标都可改。
      const scopeLabel = a.scope === "meta" ? "元项目 Agent" : "项目 Agent";
      const pathHint = a.parentPath
        ? (a.parentMissing ? `上级：${a.parentPath}（已失效）` : `上级：${a.parentPath}`)
        : "直属项目助理";
      const avatar = iconButton(avatarText, `${scopeLabel} · 点击修改图标`, () => {
        openIconPicker({
          title: `Agent 图标 · ${a.path}`,
          current: a.icon ?? null,
          onPick: (icon) => saveEntityIcon({ kind: "agent", project: proj, name: a.path, scope: a.scope, icon }),
        });
      }, `agent-avatar agent-avatar-${a.scope} entity-icon-avatar`);
      n.appendChild(avatar);
      const label = el("span", "tree-label", a.name);
      label.title = `${a.path}（${pathHint}）`;
      n.appendChild(label);
      if (a.parentMissing) {
        // 上级定义不在了 —— 明确提示，不静默当作项目根。
        const orphan = el("span", "tree-tag tree-tag-warn", "上级失效");
        orphan.title = `上级 Agent “${a.parentPath}” 的定义已不存在；请先恢复上级定义或删除它`;
        n.appendChild(orphan);
      }

      // 配置入口：name 后的 ⚙ 小按钮
      const agentSettings = el("button", "tree-settings", a.locked ? "🔒" : "⚙");
      agentSettings.type = "button";
      agentSettings.title = a.locked
        ? "Agent 已锁定（locked=true），不可删除，可通过 tools:[] 软停用"
        : "Agent 配置";
      agentSettings.setAttribute("aria-label", `配置 Agent ${a.path}`);
      // 状态用这个 ⚙ 表达，不再额外插入元素：
      //   在跑 → 转起来；跑完且结果会回到助理/用户 → 蓝色闪烁；纯后台任务跑完 → 静止。
      const agentState = state?.agentsStatus?.[proj]?.[a.path] ?? state?.agentsStatus?.[proj]?.[a.name];
      if (agentState) {
        const convIds = (agentState.conversationIds ?? (agentState.conversationId ? [agentState.conversationId] : [])).map(String);
        if (isActiveConversationStatus(agentState.status)) {
          agentSettings.classList.add("tree-settings-busy");
          agentSettings.title = `${agentStatusLabel(agentState.status)}（${convIds.length} 个会话）`;
        } else if (convIds.some((id) => unreadConversations.has(id))) {
          agentSettings.classList.add("tree-settings-unread");
          agentSettings.title = "有新结果未查看，点开对应会话后消失";
        }
      }
      if (!a.locked) {
        agentSettings.onclick = (ev) => {
          ev.stopPropagation();
          openAgentEditor({ scope: a.scope, project: proj, existing: a });
        };
      } else {
        agentSettings.disabled = true;
        agentSettings.style.opacity = "0.4";
        agentSettings.style.cursor = "not-allowed";
      }
      n.appendChild(agentSettings);
      const tag = a.scope === "meta" ? "元" : "项目";
      n.appendChild(el("span", "tree-tag", tag));

      // 单击角色：第二栏展示该 Agent 的全部会话。
      n.onclick = () => {
        setSelected({ type: "actor", project: proj, actorType: "agent", actorName: a.path, agentPath: a.path, agentDepth: a.depth });
        setMobilePanel("sessions");
        render();
      };
      root.appendChild(n);
      for (const childPath of a.children ?? []) {
        const child = agentsByPath.get(childPath);
        if (child) renderAgentNode(child, depth + 1);
      }
    };
    for (const a of agents.filter((agent) => agent.parentPath === null)) {
      renderAgentNode(a, 1);
    }

  }
}

// ─── 实体图标（emoji，可自定义） ───────────────────────────────────────────
// 项目 / 助理 / Agent 的图标都是 emoji，默认值分别为 📁 / 🤖 / 🤖。
// 自定义不落库、不写全局配置：项目存 <project>/.pi/project.json，助理与 Agent
// 存各自 .md 的 frontmatter，所以换机器、git 备份都能带走。
export const DEFAULT_ICONS = { project: "📁", meta: "🔧", assistant: "🤖", agent: "🤖" };

const ICON_EMOJI_GROUPS = [
  ["常用", ["📁", "📂", "🗂️", "📦", "🗃️", "🎯", "🚀", "🔧", "⚙️", "💡", "🔥", "⭐", "✨", "🧩", "🛠️", "📌", "🔖", "🏷️"]],
  ["角色", ["🤖", "🧑‍💻", "🧑‍🔬", "🕵️", "🎓", "👷", "🧙", "🧑‍🍳", "👨‍💼", "🐱", "🦊", "🐧", "🐳", "🦀", "🐍", "🐹"]],
  ["物件", ["📄", "📝", "📊", "📈", "📜", "🗒️", "🔒", "🔑", "🧪", "🧰", "📡", "🖥️", "⌨️", "🗄️", "🧭", "🔬"]],
  ["符号", ["✅", "❌", "⚠️", "❓", "💠", "🔷", "🔶", "🟢", "🟡", "🔴", "🟣", "⚡", "♻️", "🔁", "⏱️", "🎨"]],
];

const ICON_MAX_POINTS = 8;

/** 读取实体图标：自定义值优先，否则回落到默认 emoji。 */
export function iconOf(kind, key) {
  if (kind === "project") {
    if (key === state?.metaProject) return DEFAULT_ICONS.meta;
    return state?.projectIcons?.[key] || DEFAULT_ICONS.project;
  }
  if (kind === "assistant") return state?.assistantByProject?.[key]?.icon || DEFAULT_ICONS.assistant;
  return DEFAULT_ICONS.agent;
}

/** 保存实体图标（icon=null → 恢复默认）。成功后静默刷新快照。 */
export async function saveEntityIcon({ kind, project, name, scope, icon }) {
  const body = { kind, icon };
  if (project !== undefined) body.project = project;
  if (name !== undefined) body.name = name;
  if (scope !== undefined) body.scope = scope;
  const res = await fetch("/api/entities/icon", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "保存图标失败");
  // 本地立即生效，不必等下一帧 SSE（后端快照会随后确认）。
  if (kind === "project") {
    state.projectIcons = state.projectIcons ?? {};
    if (data.icon) state.projectIcons[project] = data.icon;
    else delete state.projectIcons[project];
  } else if (kind === "assistant" && state.assistantByProject?.[project]) {
    state.assistantByProject[project].icon = data.icon ?? null;
  } else if (kind === "agent") {
    const list = agentsCache?.[project];
    // 身份是路径；根层 path === name，所以两种都匹配（存量会话用 name）。
    const target = list?.find((agent) => (agent.path ?? agent.name) === name && agent.scope === (scope ?? "project"))
      ?? list?.find((agent) => agent.name === name && agent.scope === (scope ?? "project"));
    if (target) target.icon = data.icon ?? null;
  }
}

/** emoji 选择器弹层。onPick(emoji|null) 由调用方决定保存到哪个实体。 */
export function openIconPicker({ title, current, onPick }) {
  const overlay = el("div", "drawer-submodal-backdrop icon-picker-backdrop");
  const modal = el("div", "drawer-submodal icon-picker-modal");
  modal.setAttribute("role", "dialog");
  modal.setAttribute("aria-modal", "true");
  modal.appendChild(el("h3", "", title || "选择图标"));

  // 自由输入：可直接粘贴任意 emoji（不限于下方网格）。
  const input = document.createElement("input");
  input.type = "text";
  input.className = "icon-picker-input";
  input.placeholder = "直接输入或粘贴 emoji，回车确认";
  input.maxLength = ICON_MAX_POINTS;
  input.value = current ?? "";
  modal.appendChild(input);

  const gridWrap = el("div", "icon-picker-groups");
  for (const [label, list] of ICON_EMOJI_GROUPS) {
    gridWrap.appendChild(el("div", "icon-picker-group-label", label));
    const grid = el("div", "icon-picker-grid");
    for (const emoji of list) {
      const btn = el("button", "icon-picker-cell", emoji);
      btn.type = "button";
      btn.title = emoji;
      if (emoji === current) btn.classList.add("current");
      btn.onclick = () => commit(emoji);
      grid.appendChild(btn);
    }
    gridWrap.appendChild(grid);
  }
  modal.appendChild(gridWrap);

  const actions = el("div", "form-actions");
  const reset = el("button", "btn-secondary", "恢复默认");
  reset.type = "button";
  reset.onclick = () => commit(null);
  const close = el("button", "btn-secondary", "关闭");
  close.type = "button";
  close.onclick = () => overlay.remove();
  actions.append(reset, close);
  modal.appendChild(actions);

  const commit = async (emoji) => {
    const value = emoji === null ? null : Array.from(String(emoji).trim()).slice(0, ICON_MAX_POINTS).join("") || null;
    overlay.remove();
    try {
      await onPick(value);
      render();
    } catch (error) {
      alert(error.message || "保存图标失败");
    }
  };

  input.onkeydown = (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      const value = input.value.trim();
      if (value) commit(value);
    } else if (event.key === "Escape") {
      overlay.remove();
    }
  };

  overlay.onclick = (event) => {
    if (event.target === overlay) overlay.remove();
  };
  overlay.appendChild(modal);
  document.body.appendChild(overlay);
  input.focus();
  input.select();
}

/** 取 actor（助理 / Agent）的显示图标，用于会话区标题与列表头像。 */
export function actorIcon(project, actorType, actorName) {
  if (actorType === "assistant") return iconOf("assistant", project);
  const list = agentsCache?.[project] ?? [];
  // 身份是路径；存量会话用 name，根层 path === name，两者都匹配。
  const found = list.find((agent) => (agent.path ?? agent.name) === actorName)
    ?? list.find((agent) => agent.name === actorName);
  return found?.icon || DEFAULT_ICONS.agent;
}

/** 可点击的图标元素：hover 显示可编辑提示。 */
export function iconButton(text, title, onClick, className = "") {
  const btn = el("button", `entity-icon ${className}`.trim(), text);
  btn.type = "button";
  btn.title = title;
  btn.onclick = (event) => {
    event.stopPropagation();
    onClick();
  };
  return btn;
}
