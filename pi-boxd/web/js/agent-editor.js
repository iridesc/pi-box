import { formRow, selected } from "../app.js";
import { populateAgentModelSelect } from "./assistant-editor.js";
import { openEditorWithSkeleton } from "./editor-skeleton.js";
import { helpTip } from "./help-tip.js";
import { fetchMcpConfig } from "./mcp-drawer.js";
import { appendMcpPicker } from "./mcp-picker.js";
import { appendModelUnavailableSlot } from "./model-cooldown.js";
import { appendThinkingLevelSection } from "./model-source-form.js";
import { toggleSwitch } from "./toggle-switch.js";
import { uiAlert, uiConfirm } from "./ui-dialog.js";
import { refresh, render } from "./render-pipeline.js";
import { selectField } from "./select-field.js";
import { openSectionedModal } from "./sectioned-modal.js";
import { agentModelScopeTip, agentParentInvalidHint, appendAgentCheckboxGroup, appendCompactionSection, appendToolGroups, appendUpstreamHeredityBox, createNewDirectAgentButton } from "./settings.js";
import { agentsCache, el, state } from "./snapshot.js";
import { DEFAULT_ICONS, expandAssistantTree, openIconPicker, saveEntityIcon } from "./tree.js";
import { t } from "./i18n.js";

// 票 #482：app.js / settings.js 拆分后的职责模块。

// ── 会话模式声明（票 #284 / AC-8）：Agent 编辑弹窗的五选一下拉 ────────────────
// 值是 Agent 定义 frontmatter 的 sessionMode；未指定 = 空串，保存时落 null。
// 与后端 SESSION_MODES（pi-boxd/src/agents.mjs）同一口径；强制声明带 `!` 后缀。
// 票 #733：顶层常量只存 key，t() 延迟到渲染时求值（切语言无需刷新，AC-7）。
const SESSION_MODE_OPTIONS = [
  { value: "", labelKey: "agent.unspecified" },
  { value: "new", labelKey: "agent.preferNewSession" },
  { value: "new!", labelKey: "agent.forceNewSession" },
  { value: "reuse", labelKey: "agent.preferReuse" },
  { value: "reuse!", labelKey: "agent.forceReuse" },
];

/**
 * 提示词编辑区：透明 textarea 叠在 hljs 高亮层上，做 Markdown 源码的「边写边着色」。
 *
 * 为什么不引新依赖：项目里已经内置 highlight.js 11.12（自带 markdown 语言），
 * vendor/hljs 的 github-dark 主题也已经带了 hljs-section / hljs-strong / hljs-bullet
 * 这些 Markdown token 的配色。缺的只是 overlay 这层胶水。
 *
 * 三个必须对齐的点（否则中文换行处高亮会整体错位）：
 *   1. textarea 与底层 pre 用同一条 font 简写 + 同 padding + 同样的换行规则；
 *   2. 两边都 scrollbar-gutter: stable，滚动条占位一致；
 *   3. 高亮时给文本补一个尾部 \n —— 否则 textarea 最后一行不换行，底层少一行高度。
 */
export function createPromptEditor({ value }) {
  const textarea = document.createElement("textarea");
  textarea.className = "agent-prompt-textarea";
  textarea.spellcheck = false;   // 透明文字上不画波浪线
  textarea.value = value ?? "";

  const count = el("div", "muted agent-prompt-count");
  const updateCount = () => { count.textContent = t("agent.countCharacters", { count: textarea.value.length }); };

  const wrapper = el("div", "prompt-editor");
  const hljs = window.hljs;
  if (!hljs) {
    // hljs 没加载出来时退回普通 textarea：文字必须看得见，不能留个透明的黑洞。
    wrapper.classList.add("prompt-editor-plain");
    textarea.addEventListener("input", updateCount);
    updateCount();
    wrapper.appendChild(textarea);
    return { wrapper, count, textarea };
  }

  const pre = el("pre", "prompt-highlight");
  pre.setAttribute("aria-hidden", "true");
  const code = el("code", "");
  pre.appendChild(code);
  wrapper.append(pre, textarea);

  const paint = () => {
    try {
      code.innerHTML = hljs.highlight(`${textarea.value}\n`, { language: "markdown", ignoreIllegals: true }).value;
    } catch {
      // 未闭合的语法等极端输入不该让编辑区变白板：退回纯文本。
      code.textContent = textarea.value;
    }
    pre.scrollTop = textarea.scrollTop;
  };
  textarea.addEventListener("input", () => { paint(); updateCount(); });
  textarea.addEventListener("scroll", () => { pre.scrollTop = textarea.scrollTop; });
  paint();
  updateCount();
  return { wrapper, count, textarea };
}

/** 报告组多选（助理编辑器与 agent 编辑器共用）。拉不到组列表时给出引导文案，不阻塞编辑。 */
export async function appendReportBindingGroup(container, { project, selectedValues }) {
  let groups = [];
  try {
    const res = await fetch(`/api/reports/groups?${new URLSearchParams({ project })}`);
    if (res.ok) groups = (await res.json()).groups ?? [];
  } catch {
    /* 报告接口故障不该挡住角色编辑 */
  }
  appendAgentCheckboxGroup(container, {
    title: t("common.reportGroups"),
    description: groups.length
      ? t("agent.checkTheReportGroupsItMay")
      : t("agent.thisProjectHasNoReportGroups"),
    choices: groups.map((group) => ({ value: group.slug, label: group.name, note: group.slug })),
    selectedValues,
  });
}

export async function fetchToolCatalog(role = "agent", project = null, agentPath = null) {
  try {
    const params = new URLSearchParams({ role });
    // 项目维度决定哪些工具是平台强制项（元项目助理的 read/write/edit/bash）。
    if (project) params.set("project", project);
    // 派发工具按「有无直属 Agent」判定：带 path 时后端会查它的直属 Agent。
    if (agentPath) params.set("path", agentPath);
    const res = await fetch(`/api/tool-catalog?${params.toString()}`);
    if (!res.ok) return { role, groups: [], mcp: [], mcpStatus: [] };
    return await res.json();
  } catch {
    return { role, groups: [], mcp: [], mcpStatus: [] };
  }
}

/** 票 #388（AC-3/AC-5）/#389（AC-1/AC-2）：遗传提示词文本框内容 → 提交条目数组。一行一条，
 *  去首尾空白、忽略空行；全部为空 → 空数组（后端 normalizeHeredity 会把
 *  空数组归为 null = 清空，不会提交 [""]）。 */
export function parseHeredityLines(text) {
  return String(text ?? "").split("\n").map((line) => line.trim()).filter(Boolean);
}

/** 启用了 skill 就必须有 read：返回联动函数，供 tools / skills 两个分组共用。 */
export function skillReadLinkage(selectedSkills, selectedTools) {
  const forced = () => selectedSkills.size > 0;
  return {
    toolDisabled: (choice) => choice.required === true || (choice.value === "read" && forced()),
    toolChecked: (choice) => choice.required === true || (choice.value === "read" && forced()) || selectedTools.has(choice.value),
    sync: () => { if (forced()) selectedTools.add("read"); },
  };
}

/**
 * Agent 编辑器：两栏弹窗（左侧模块导航 + 右侧内容），骨架复用系统设置。
 * 模块：基本信息 / 工具 / Skills / MCP / 报告组 / 提示词（票 #431：
 * 提示词模块含上级遗传只读框 / 下级传播 / 角色提示词三个文本框）。
 * 提示词单独占一个模块并铺满右侧，编辑长提示词时不用在小弹窗里挤。
 * 票 #158：scope=meta（元项目 Agent）与业务项目走同一编辑器，后端固定落元项目。
 */
// ── 提示词模块的「上级遗传提示词」只读框（票 #431，替代票 #390 的链预览）──
// 数据来自 GET /api/agents/heredity-preview，后端就是运行时注入同源的
// buildHeredityChain，外→内有序。每次打开弹窗都重新拉取。
// 上级 = 链里不含自己（self:true）的层（#431 AC-6）：自己的 heredity 由
// 「下级传播提示词」文本框承接，不重复展示。助理编辑器不传 path
//（#431 AC-5：后端允许缺省，等价 agentPath:null），其「项目助理」层 self=true
// 同样被排除，故上级框只含系统层。
// 票 #733：导出 key 而非译文，消费方渲染时 t()（切语言无需刷新，AC-7）。
export const HEREDITY_UPSTREAM_EMPTY_KEY = "agent.noHeredityPromptsYet";

/** 排除 self:true 的层（#431 AC-6：上级不含自己）。 */
export function excludeSelfHeredityLayers(chain) {
  return (Array.isArray(chain) ? chain : []).filter((layer) => !layer.self);
}

/** 链 → 只读文本框内容：每条条目前缀 [来源] 单独一行，外→内（保留来源，不只列条目）。 */
export function formatUpstreamHeredityText(chain) {
  return chain
    .map((layer) => layer.entries.map((entry) => `[${layer.source}] ${entry}`).join("\n"))
    .join("\n");
}

/** 拉取技能库（项目参数决定是否包含项目私有 skill）。 */
export async function fetchSkillLibrary(project) {
  const url = project ? `/api/skills?project=${encodeURIComponent(project)}` : "/api/skills";
  try {
    const response = await fetch(url);
    if (!response.ok) return { skills: [] };
    return await response.json();
  } catch {
    return { skills: [] };
  }
}

/** 把技能库 + 当前角色已有引用整理成勾选项（失效引用也要列出来，否则用户无法取消）。 */
export function skillChoicesFor(library, referenced) {
  const known = new Set(library.map((skill) => skill.name));
  const missing = (referenced ?? []).filter((name) => !known.has(name));
  return [
    ...missing.map((name) => ({ value: name, label: t("agent.nameNoLongerExists", { name: name }), note: t("agent.uncheckItOrReUploadA") })),
    ...library.map((skill) => ({
      value: skill.name,
      label: skill.enabled ? skill.name : t("agent.nameDisabledGlobally", { name: skill.name }),
      note: skill.error ? `⚠ ${skill.error}` : (skill.description || t("common.noDescription")),
      config: skill,
    })),
  ];
}

/** 拉取工具目录：分组 + 可用性 + 锁定原因。role=assistant|agent 决定 subagent 是否可勾。
 *  同时带回 MCP 的连接状态（mcpStatus），供弹窗显示“配了却没连上”的服务。 */
/** 删除 Agent（带子树确认）。
 *  第一次请求不带 recursive：无后代时与改造前一致直接删除；
 *  有后代时后端只返回影响面清单（不改文件），界面展示完整子树并要求确认，
 *  确认后再带 recursive:true 递归删除。 */
export async function deleteAgentWithSubtreeConfirm({ project, name, path = null, scope }) {
  const post = async (recursive) => {
    const response = await fetch("/api/agents/delete", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        project,
        name,
        path: path ?? null,
        scope,
        ...(recursive ? { recursive: true } : {}),
      }),
    });
    const data = await response.json().catch(() => ({}));
    return { response, data };
  };
  const first = await post(false);
  if (!first.response.ok) return { error: first.data.error || t("common.deleteFailed") };
  if (first.data.needsConfirm) {
    const affected = first.data.affected ?? [];
    // 票 #750 AC-5：受影响 Agent 清单逐行展示（pre-line 保留 \n 换行）。
    const lines = affected.map((item) => `- ${item.path}`).join("\n");
    if (!(await uiConfirm({ message: t("agent.deletingNameAlsoDeletesTheseCount", { name: path ?? name, count: affected.length, lines: lines }), danger: true }))) {
      return { cancelled: true };
    }
    const second = await post(true);
    if (!second.response.ok) return { error: second.data.error || t("common.deleteFailed") };
  }
  return { ok: true };
}

/** 直属 Agent 列表的一行：图标 + 名称 + 来源标签 + 摘要 + 操作。 */
export function directAgentRow({ agent, tag, meta, readOnly, onEdit, onDelete, checkbox = null }) {
  const row = el("div", "direct-agent-row");
  row.appendChild(el("span", "direct-agent-icon", agent.icon || DEFAULT_ICONS.agent));
  const info = el("div", "direct-agent-info");
  info.appendChild(el("div", "direct-agent-name", agent.name));
  const parts = Array.isArray(meta) ? meta.filter(Boolean) : (meta ? [meta] : []);
  if (parts.length) info.appendChild(el("div", "direct-agent-meta", parts.join(" · ")));
  row.appendChild(info);
  row.appendChild(el("span", "direct-agent-tag", tag));
  if (onEdit) {
    const edit = el("button", "btn-secondary direct-agent-btn", t("common.edit"));
    edit.type = "button";
    edit.onclick = onEdit;
    row.appendChild(edit);
  }
  if (onDelete) {
    const remove = el("button", "btn-secondary direct-agent-btn drawer-danger", t("common.delete"));
    remove.type = "button";
    const lockedDelete = Boolean(agent.locked);
    remove.disabled = lockedDelete;
    remove.title = lockedDelete ? t("agent.lockedLockedTrueCannotBeDeleted") : t("agent.deleteThisDirectSubAgentIts");
    // 票 #473（AC-3）：删除请求在途期间 disable + 文案变化，避免重复触发删除。
    remove.onclick = async () => {
      remove.disabled = true;
      remove.textContent = t("common.deleting");
      try {
        await onDelete();
      } finally {
        remove.disabled = lockedDelete;
        remove.textContent = t("common.delete");
      }
    };
    row.appendChild(remove);
  }
  if (readOnly && !checkbox && !onEdit && !onDelete) {
    row.appendChild(el("span", "direct-agent-meta", t("agent.readOnly")));
  }
  // 票 #565：启用开关改用滑动组件并落位行最右端；控件无文字，
  // 语义靠 aria-label/title；回调契约不变（onChange(新状态)）。
  if (checkbox) {
    const toggle = toggleSwitch({
      checked: checkbox.checked,
      label: checkbox.checked ? t("common.clickToDisable") : t("common.clickToEnable"),
      onChange: (checked) => checkbox.onChange(checked),
    });
    row.appendChild(toggle);
  }
  return row;
}

/**
 * 「直属 Agent」列表：助理与 Agent 的配置弹窗共用同一套行交互（票 #35）。
 *
 * level = "assistant"：助理的直属层 —— 项目根层 Agent（恒定启用，可编辑 / 删除）
 *                       + 上级失效的孤儿 Agent（仍可从这里删除，避免界面死角）。
 *                       票 #158：全局 Agent 库已废除，不再有勾选启用分支。
 * level = "agent"    ：某个 Agent 的直属层 —— 只列它的直属 Agent 一层。
 *
 * 删除只从这里发起（上级列表）；角色自己的配置弹窗底部不再有删除按钮。
 * 返回 { reload }：子弹窗保存或删除后，父弹窗据此重新拉数据刷新本列表。
 */
export async function appendDirectAgentsSection(container, {
  project,
  level,
  parentPath = null,
  selectedGlobals = null,
  readOnly = false,
}) {
  const section = el("section", "agent-editor-section direct-agents-section");
  const directTitle = el("div", "agent-editor-section-title", t("agent.directSubAgent"));
  // 帮助气泡挂在标题后，内容由 reload 按层级填充（#433：说明文案本身不变）。
  const tipHost = el("span");
  directTitle.appendChild(tipHost);
  section.appendChild(directTitle);
  const list = el("div", "direct-agents-list");
  section.appendChild(list);
  container.appendChild(section);

  const byName = (a, b) => a.name.localeCompare(b.name);

  /** 项目 / 元项目 Agent 行的统一组装：tag、摘要、编辑 / 删除。 */
  const projectAgentRow = (agent, reload) => directAgentRow({
    agent,
    tag: agent.scope === "meta" ? t("agent.metaProject") : t("common.project"),
    meta: [
      agent.model,
      (agent.reports ?? []).length ? t("agent.reportGroupsReports", { reports: agent.reports.join("、") }) : null,
      agent.locked ? t("agent.locked") : null,
      agent.parentMissing ? t("common.parentMissing") : null,
    ],
    readOnly,
    onEdit: readOnly ? null : () => openAgentEditor({
      scope: agent.scope === "meta" ? "meta" : "project",
      project,
      existing: agent,
      onSaved: async () => { await reload(); },
    }),
    onDelete: readOnly ? null : async () => {
      const result = await deleteAgentWithSubtreeConfirm({
        project, name: agent.name, path: agent.path, scope: agent.scope ?? "project",
      });
      if (result.error) { await uiAlert({ message: result.error }); return; }
      if (result.cancelled) return;
      await refresh();
      await reload();
    },
  });

  const reload = async () => {
    list.replaceChildren();
    // 票 #158：元项目与业务项目同一套管理入口；后端按 scope 落库，元项目固定 scope=meta。
    const rowScope = project === state?.metaProject ? "meta" : "project";
    if (level === "assistant") {
      tipHost.replaceChildren(helpTip(t("agent.directSubAgentsAreAlwaysEnabled")));
      let projectNodes = [];
      try {
        const res = await fetch(`/api/agents/catalog?project=${encodeURIComponent(project)}`);
        if (res.ok) projectNodes = (await res.json()).project ?? [];
      } catch {
        /* 目录拉不到时保持空列表 */
      }
      const projectRoots = projectNodes.filter((agent) => agent.parentPath === null).sort(byName);
      const orphans = projectNodes.filter((agent) => agent.parentMissing).sort(byName);

      if (!readOnly) {
        list.appendChild(createNewDirectAgentButton(t("agent.newDirectSubAgentAtProject"), () => openAgentEditor({
          scope: rowScope,
          project,
          parentPath: null,
          onSaved: async () => { await reload(); },
        })));
      }

      for (const agent of projectRoots) list.appendChild(projectAgentRow(agent, reload));

      if (orphans.length > 0) {
        list.appendChild(el("div", "muted direct-agents-orphan-title", t("agent.agentsWithAMissingParentThe")));
        for (const agent of orphans) list.appendChild(projectAgentRow(agent, reload));
      }

      if (projectRoots.length === 0 && orphans.length === 0) {
        list.appendChild(el("div", "muted", t("agent.noDirectSubAgentsYet")));
      }
      return;
    }

    // level === "agent"：只列它的直属 Agent 一层。
    tipHost.replaceChildren(helpTip(t("agent.onlyThisAgentSDirectSub")));
    let tree = agentsCache?.[project];
    if (!Array.isArray(tree)) {
      try {
        const res = await fetch(`/api/agents?project=${encodeURIComponent(project)}`);
        tree = res.ok ? ((await res.json()).agents ?? []) : [];
      } catch {
        tree = [];
      }
    }
    const children = tree
      .filter((agent) => agent.parentPath === parentPath)
      .sort(byName);

    if (!readOnly) {
      list.appendChild(createNewDirectAgentButton(t("agent.newDirectSubAgentUnderThis"), () => openAgentEditor({
        scope: rowScope,
        project,
        parentPath,
        onSaved: async () => { await reload(); },
      })));
    }

    for (const agent of children) list.appendChild(projectAgentRow(agent, reload));

    if (children.length === 0) {
      list.appendChild(helpTip(t("agent.thisAgentHasNoDirectSub")));
    }
  };

  await reload();
  return { reload };
}

export async function openAgentEditor({ scope, project = null, existing = null, parentPath = null, onSaved = null }) {
  if (existing?.locked) {
    // 票 #751 AC-3：locked 不可编辑属一次性操作结果，无就地位置，走 uiAlert。
    await uiAlert({ message: t("agent.thisAgentIsLockedLockedTrue") });
    return;
  }
  // 元项目 Agent 的定义不依赖调用方传项目名：统一落到当前元项目。
  const resolvedProject = scope === "meta" && !project ? state?.metaProject ?? null : project;
  const isMeta = scope === "meta";
  const kind = isMeta ? t("agent.metaProjectAgent") : t("agent.projectAgent");
  const title = existing ? t("agent.editKindName", { kind: kind, name: existing.name }) : t("agent.newKind", { kind: kind });
  // 票 #473（AC-1）防重入 key：编辑按 Agent（scope + 路径/名），新建按入口（scope + 项目 + 上级）。
  const key = existing
    ? `agent-editor:${existing.scope ?? scope}:${existing.path ?? existing.name}`
    : `agent-editor:new:${scope}:${resolvedProject ?? ""}:${parentPath ?? ""}`;
  await openEditorWithSkeleton({
    key,
    title,
    load: (host) => buildAgentEditor({ scope, project: resolvedProject, existing, parentPath, onSaved, title, key, host }),
  });
}

async function buildAgentEditor({ scope, project = null, existing = null, parentPath = null, onSaved = null, title, key, host }) {
  const isNew = !existing;
  const isMeta = scope === "meta";
  const isProject = scope === "project" || isMeta;
  const kind = isMeta ? t("agent.metaProjectAgent") : t("agent.projectAgent");
  // 票 #130 AC-2：MCP 配置只在本流程顶部取一次，启用判定与 MCP 模块共用同一份结果。
  const mcpServers = await fetchMcpConfig();

  const nameInput = document.createElement("input");
  nameInput.type = "text";
  nameInput.placeholder = t("agent.agentNameChineseCharactersLettersDigits");
  nameInput.value = existing?.name ?? "";
  const modelSelect = selectField({ options: [] });
  // 票 #308：settings 快照同时供思考等级下拉推导模型支持等级（复用同一次拉取）。
  const modelSettings = await populateAgentModelSelect(modelSelect, existing?.model ?? "");

  // 会话模式声明（票 #284 AC-8）：五选一下拉；未指定 = 空串 → 保存时落 null。
  const sessionModeSelect = selectField({
    options: SESSION_MODE_OPTIONS.map((option) => ({ value: option.value, text: t(option.labelKey) })),
    value: existing?.sessionMode ?? "",
  });

  // 上级：只读展示（票 #35）。
  // 本期不支持在界面里移动 Agent —— 上级由入口决定，保存时不改变上级。
  // 新建时上级 = 入口所在上级；编辑时上级 = 该 Agent 现有的上级。
  const currentParent = isProject ? (existing ? (existing.parentPath ?? "") : (parentPath ?? "")) : "";
  // 上级定义失效（定义文件被移走）：不允许保存，避免把异常状态静默固化。
  const parentMissing = Boolean(existing?.parentMissing);

  // 显式模型：已有 agent 按文件显示（缺 tools = 零工具）；新建默认给 4 个内置工具。
  // 派发工具由后端按「有无直属 Agent」自动装配（票 #8），所以这里角色固定传 agent。
  const editorRole = "agent";
  const toolCatalogData = await fetchToolCatalog(editorRole, project, existing?.path ?? null);
  const selectedTools = new Set(existing ? (existing.tools ?? []) : ["read", "write", "edit", "bash"]);
  // fetchMcpConfig() 返回「服务器名 → 配置」对象（票 #130），这里按对象枚举而不是当数组 filter。
  const enabledMcpNames = new Set(Object.entries(mcpServers).filter(([, config]) => config.enabled !== false).map(([name]) => name));
  const selectedMcps = new Set((existing?.mcps ?? []).filter((name) => enabledMcpNames.has(name)));
  const skillLibrary = (await fetchSkillLibrary(project)).skills ?? [];
  const selectedSkills = new Set(existing?.skills ?? []);
  const linkage = skillReadLinkage(selectedSkills, selectedTools);
  linkage.sync(); // 已有 skill 引用时，把 read 补进将要提交的工具集，与界面展示保持一致
  // 报告组绑定：勾选后 agent 才拿到 report_* 工具（对应 frontmatter 的 reports）。
  const selectedReports = new Set(existing?.reports ?? []);

  const promptEditor = createPromptEditor({
    // 票 #733：模型提示词默认值不在界面翻译范围（GLOSSARY i18n 词条），保留中文。
    value: existing?.instructions || `你是一个专注、可靠的${kind}。请根据收到的任务完成工作，并返回简洁、准确的结果。`,
  });
  const instructions = promptEditor.textarea;

  // 票 #388（AC-2）：遗传提示词一行一条；existing.heredity 为 null/空 → 空文本框。
  const heredityInput = document.createElement("textarea");
  heredityInput.className = "cfg-textarea agent-heredity-input";
  heredityInput.rows = 10;
  heredityInput.placeholder = t("common.oneHeredityPromptPerLineE");
  heredityInput.value = (existing?.heredity ?? []).join("\n");

  // 票 #330：改图标入口从左栏头像搬进本弹窗，仅已落盘的 Agent 有图标可改
  //（新建 Agent 尚未落盘，没有图标可改）。保存走既有 /api/entities/icon，
  // 不碰其它字段；保存其它字段时后端未传 icon 保留现有值，两边互不覆盖。
  // 票 #451：系统设置里的「🌐 Agents」tab 已删除，元项目 Agent 的图标改入口
  // 统一放在本弹窗（与项目 Agent 同一条路径），避免能力随 tab 一起消失。
  let iconRowControl = null;
  if (!isNew) {
    const iconTarget = existing.path ?? existing.name;
    const iconPreview = el("span", "agent-avatar", existing.icon || DEFAULT_ICONS.agent);
    iconRowControl = el("div", "agent-icon-row", "");
    iconRowControl.appendChild(iconPreview);
    const changeIcon = el("button", "btn-secondary", t("common.changeIcon"));
    changeIcon.type = "button";
    changeIcon.onclick = () => {
      openIconPicker({
        title: t("agent.agentIconName", { name: iconTarget }),
        current: existing.icon ?? null,
        onPick: async (icon) => {
          await saveEntityIcon({ kind: "agent", project, name: iconTarget, scope, icon });
          iconPreview.textContent = icon || DEFAULT_ICONS.agent;
        },
      });
    };
    iconRowControl.appendChild(changeIcon);
  }

  // toolsGroup / mcpPicker 由各模块的 render 回调填充；Skills 模块依赖 toolsGroup.refresh()，
  // 因此模块顺序必须保持 工具 → Skills。
  let toolsGroup = null;
  let mcpPicker = null;
  let compactionForm = null;
  let thinkingLevelForm = null; // 票 #308：思考等级覆盖下拉（render 时创建）
  const sections = [
    {
      id: "basic",
      label: t("common.basics"),
      render(container) {
        container.appendChild(formRow(t("common.name"), nameInput));
        if (iconRowControl) {
          container.appendChild(formRow(t("common.icon"), iconRowControl));
        }
        if (isProject) {
          // 上级只读：新建时由入口决定，编辑时沿用现有上级；本期界面不提供移动。
          const parentWrap = el("div", "agent-parent-wrap");
          parentWrap.appendChild(el("div", "fixed-field", currentParent || t("agent.assistantRootLevel")));
          if (parentMissing) {
            // 失效告警是状态型文案（随上级定义是否存在变化），保持平铺（#433 AC-6）。
            parentWrap.appendChild(agentParentInvalidHint());
          }
          const parentRow = formRow(t("agent.parent"), parentWrap);
          if (!parentMissing) parentRow.firstChild.appendChild(helpTip(t("agent.theParentIsDecidedByThe")));
          container.appendChild(parentRow);
        }
        container.appendChild(formRow(t("common.location"), el(
          "div",
          "fixed-field",
          // 票 #733 AC-4：整句走字典插值；尾部限定从句各自是完整条目。
          t("agent.scopeLine", {
            scope: isMeta ? t("agent.metaProject") : t("common.project"),
            project,
            parentSuffix: currentParent
              ? t("agent.parentSuffixPath", { parent: currentParent })
              : t("agent.parentSuffixAssistant"),
          }),
        )));
        const modelRow = formRow(t("common.model"), modelSelect);
        modelRow.firstChild.appendChild(agentModelScopeTip());
        // 票 #668 AC-3②/AC-4：选中项（具体模型或组）里不可用成员的红色标指示位。
        appendModelUnavailableSlot(modelRow, modelSelect, modelSettings);
        container.appendChild(modelRow);
        // 票 #308 AC-4/AC-5：「模型」行下方的思考等级覆盖（未设置 = 跟随模型默认）。
        thinkingLevelForm = appendThinkingLevelSection(container, {
          modelSelect,
          settings: modelSettings,
          saved: existing?.thinkingLevel,
        });
        // 票 #284（AC-8）：会话模式声明——派发给这个 Agent 时该用新会话还是旧会话。
        const sessionModeRow = formRow(t("agent.sessionMode"), sessionModeSelect);
        sessionModeRow.firstChild.appendChild(helpTip(t("agent.dispatchMustDeclareSessionExplicitlyA")));
        container.appendChild(sessionModeRow);
        // 票 #114 AC-1：自动压缩开关 + 三个百分比（默认 90/80/30）。
        compactionForm = appendCompactionSection(container, { compaction: existing?.compaction });
      },
    },
    {
      id: "tools",
      label: t("common.tools"),
      render(container) {
        toolsGroup = appendToolGroups(container, { catalog: toolCatalogData, selected: selectedTools });
      },
    },
    {
      id: "skills",
      label: "📚 Skills",
      render(container) {
        appendAgentCheckboxGroup(container, {
          title: "Skills",
          description: t("common.enabledFromTheGlobalSkillLibrary"),
          choices: skillChoicesFor(skillLibrary, existing?.skills ?? []),
          selectedValues: selectedSkills,
          onChange: () => { linkage.sync(); toolsGroup.refresh(); },
        });
      },
    },
    {
      id: "mcp",
      label: "🔌 MCP",
      render(container) {
        mcpPicker = appendMcpPicker(container, {
          catalog: toolCatalogData.mcp ?? [],
          status: toolCatalogData.mcpStatus ?? [],
          selectedServers: selectedMcps,
          selectedTools: new Set(existing?.mcpTools ?? []),
          isEnabled: (name) => enabledMcpNames.has(name),
        });
      },
    },
  ];
  if (isProject) {
    // 直属 Agent 模块：只列这个 Agent 的直属 Agent 一层（票 #35）。
    // 新建中的 Agent 还没有路径，落盘后再在这里管理下一层。
    if (existing?.path) {
      sections.push({
        id: "direct",
        label: t("common.directSubAgents"),
        async render(container) {
          await appendDirectAgentsSection(container, {
            project,
            level: "agent",
            parentPath: existing.path,
          });
        },
      });
    }
    sections.push({
      id: "reports",
      label: t("common.reportGroups2"),
      render(container) {
        // 报告组列表要拉接口，render 不阻塞：内容稍后自己补进容器。
        appendReportBindingGroup(container, { project, selectedValues: selectedReports });
      },
    });
  }
  // 票 #431（AC-1/AC-2）：原「🔗 遗传提示词」「🔗 当前生效链」「💬 提示词」三个模块
  // 合并为一个「💬 提示词」模块，自上而下三个文本框：
  // 上级遗传提示词（只读）→ 下级传播提示词 → 角色提示词。
  // 上级链：已落盘 Agent 按自身路径拉取并排除 self 层（AC-6）；
  // 新建 Agent 尚未落盘，其上级 = 上级路径（或无路径时的系统+助理层），
  // 整条都是上级，不排除 self。
  const upstreamChain = existing?.path
    ? { path: existing.path, excludeSelf: true }
    : currentParent
      ? { path: currentParent, excludeSelf: false }
      : { path: null, excludeSelf: false };
  sections.push({
    id: "prompt",
    label: t("common.prompts"),
    async render(container) {
      container.classList.add("agent-prompt-tab");
      await appendUpstreamHeredityBox(container, { project, ...upstreamChain });
      container.appendChild(helpTip(t("agent.downstreamHeredityPromptsOnePerLine")));
      container.appendChild(heredityInput);
      container.appendChild(helpTip(t("agent.theRolePromptInstructionsIsWritten")));
      container.appendChild(promptEditor.wrapper);
      container.appendChild(promptEditor.count);
    },
  });

  // 用户已取消等待（关掉骨架）：不再弹窗，入口已释放，可重新点击。
  if (host.isAbandoned()) return null;
  const shell = openSectionedModal({
    title,
    sections,
    releaseKey: key,
  });
  const { foot, close } = shell;

  const status = el("div", "form-status");
  const cancel = el("button", "btn-secondary", t("common.cancel"));
  cancel.type = "button";
  cancel.onclick = close;
  const save = el("button", "btn-primary", t("common.save"));
  save.type = "button";
  // 票 #473（AC-3）：请求期间 disable + 文案变化。
  const setSaving = (busy) => { save.disabled = busy; save.textContent = busy ? t("common.saving2") : t("common.save"); };
  if (parentMissing) {
    // 上级定义失效：保存会把异常状态固化，界面直接禁用并说明原因。
    save.disabled = true;
    save.title = t("agent.parentDefinitionIsMissingRestoreIt");
  }
  // 删除入口只保留在上级的「直属 Agent」列表里（谁管谁，删除也由上级发起）。
  foot.appendChild(status);
  foot.appendChild(cancel);
  foot.appendChild(save);
  nameInput.focus();
  save.onclick = async () => {
    const name = nameInput.value.trim();
    const prompt = instructions.value.trim();
    if (!name) {
      status.className = "form-status err";
      status.textContent = t("agent.nameIsRequired");
      return;
    }
    if (!prompt) {
      status.className = "form-status err";
      status.textContent = t("common.promptCannotBeEmpty");
      return;
    }
    setSaving(true);
    // 票 #114 AC-1：自动压缩开关 + 三个百分比随表单一起提交（走 /api/agents）。
    const compactionPicked = compactionForm ? compactionForm.collect() : { compaction: undefined };
    if (compactionPicked.error) {
      setSaving(false);
      status.className = "form-status err";
      status.textContent = `❌ ${compactionPicked.error}`;
      return;
    }
    // 身份是路径：上级为空 → 根层（助理的直属 Agent）；否则落到上级对应的子目录。
    // 上级只读（currentParent），保存不会改变上级。
    const agentPath = currentParent ? `${currentParent}/${name}` : name;
    const response = await fetch("/api/agents", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        project,
        name,
        oldName: existing?.name,
        oldPath: existing?.path ?? null,
        path: agentPath,
        scope,
        model: modelSelect.value || null,
        tools: [...selectedTools],
        ...(() => { const picked = mcpPicker.collect(); return { mcps: picked.mcps, mcpTools: picked.mcpTools }; })(),
        skills: [...selectedSkills],
        reports: [...selectedReports],
        // 票 #284（AC-8）：未指定 = null（保存路径清空该声明）。
        sessionMode: sessionModeSelect.value || null,
        // 票 #388（AC-3/AC-5）/#431（AC-7）：下级传播提示词（heredity）一行一条随保存提交；
        // 文本框由 existing.heredity 初始化，未编辑时提交的就是原值。
        heredity: parseHeredityLines(heredityInput.value),
        compaction: compactionPicked.compaction,
        // 票 #308 AC-5：思考等级随保存提交；「跟随模型默认」= null（清除 / 不设置）。
        thinkingLevel: thinkingLevelForm ? thinkingLevelForm.value() : null,
        instructions: prompt,
      }),
    });
    setSaving(false);
    // 票 #388（AC-4）：后端 400 + error 时把消息回显在状态位，弹窗不关闭、
    // 各 tab 输入（含遗传提示词）原样保留，用户可修正后重试。
    if (!response.ok) {
      status.className = "form-status err";
      status.textContent = `❌ ${(await response.json()).error || t("common.saveFailed")}`;
      return;
    }
    close();
    // 票 #796 AC-6：新建直属 Agent（根层，existing 为空）保存成功后自动展开
    // 该助理（清折叠键），使新建结果在左栏可见；编辑已有 Agent 不触发。
    // 删除 Agent（deleteAgentWithSubtreeConfirm）不调用 —— 保持当前折叠选择。
    if (!existing && !currentParent && project) expandAssistantTree(project);
    await refresh();
    if (onSaved) await onSaved();
  };
}
