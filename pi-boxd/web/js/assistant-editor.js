import { formRow, selected } from "../app.js";
import { appendDirectAgentsSection, appendReportBindingGroup, createPromptEditor, fetchSkillLibrary, fetchToolCatalog, parseHeredityLines, skillChoicesFor, skillReadLinkage } from "./agent-editor.js";
import { openEditorWithSkeleton } from "./editor-skeleton.js";
import { helpTip } from "./help-tip.js";
import { fetchMcpConfig } from "./mcp-drawer.js";
import { appendMcpPicker } from "./mcp-picker.js";
import { appendModelUnavailableSlot, isModelUnavailable } from "./model-cooldown.js";
import { appendThinkingLevelSection } from "./model-source-form.js";
import { refresh, render } from "./render-pipeline.js";
import { selectField } from "./select-field.js";
import { openSectionedModal } from "./sectioned-modal.js";
import { appendAgentCheckboxGroup, appendCompactionSection, appendToolGroups, appendUpstreamHeredityBox, assistantModelScopeTip } from "./settings.js";
import { el, state } from "./snapshot.js";
import { iconOf, openIconPicker, saveEntityIcon } from "./tree.js";
import { t } from "./i18n.js";

/**
 * 项目助理编辑器：与Agent 编辑器同一套两栏弹窗（左侧模块导航 + 右侧内容）。
 * 模块：基本信息 / 工具 / Skills / MCP / Agent / 报告组 / 提示词（票 #431：
 * 提示词模块含上级遗传只读框 / 下级传播 / 角色提示词三个文本框）。
 * 票 #473：入口走 openEditorWithSkeleton —— 点击立刻有 loading 骨架，
 * 同一项目重复点击被忽略，弹窗关闭后可再开。
 */
export async function openAssistantEditor(proj) {
  await openEditorWithSkeleton({
    key: `assistant-editor:${proj}`,
    title: t("asst.editProjectAssistantProject", { project: proj }),
    load: (host) => buildAssistantEditor(proj, host),
  });
}

async function buildAssistantEditor(proj, host) {
  const key = `assistant-editor:${proj}`;
  const asst = state.assistantByProject?.[proj] ?? { agents: [], instructions: "", model: null };
  // 票 #158：元项目助理与业务项目同一套编辑流程（工具强制项由后端按 project=meta 锁定）。
  // 票 #130 AC-2：MCP 配置只在本流程顶部取一次，启用判定与 MCP 模块共用同一份结果。
  const mcpServers = await fetchMcpConfig();

  const modelSelect = selectField({ options: [] });
  // 票 #308：settings 快照同时供思考等级下拉推导模型支持等级（复用同一次拉取）。
  const modelSettings = await populateAgentModelSelect(modelSelect, asst.model ?? "");

  // 显式模型：文件里没有 tools 就是零工具（不再默认全选），迁移脚本会把老配置补全。
  const toolCatalogData = await fetchToolCatalog("assistant", proj);
  const selectedTools = new Set(asst.tools ?? []);
  // fetchMcpConfig() 返回「服务器名 → 配置」对象（票 #130），这里按对象枚举而不是当数组 filter。
  const enabledMcpNames = new Set(Object.entries(mcpServers).filter(([, config]) => config.enabled !== false).map(([name]) => name));
  const selectedMcps = new Set((asst.mcps ?? []).filter((name) => enabledMcpNames.has(name)));
  const skillLibrary = (await fetchSkillLibrary(proj)).skills ?? [];
  const selectedSkills = new Set(asst.skills ?? []);
  const linkage = skillReadLinkage(selectedSkills, selectedTools);
  linkage.sync(); // 已有 skill 引用时，把 read 补进将要提交的工具集，与界面展示保持一致
  const selectedGlobals = new Set(asst.agents ?? []);
  // 报告组绑定：助理也能写报告（对应 assistant.md 的 reports 字段）。
  const selectedReports = new Set(asst.reports ?? []);

  const promptEditor = createPromptEditor({
    // 票 #733：模型提示词默认值不在界面翻译范围（GLOSSARY i18n 词条），保留中文。
    value: asst.instructions || `你是项目「${proj}」的助理。理解用户意图，必要时将任务派发给合适的直属 Agent，并汇总结果。`,
  });
  const instructions = promptEditor.textarea;

  // 票 #389（AC-1）：遗传提示词一行一条；asst.heredity 为 null/空 → 空文本框。
  const heredityInput = document.createElement("textarea");
  heredityInput.className = "cfg-textarea agent-heredity-input";
  heredityInput.rows = 10;
  heredityInput.placeholder = t("common.oneHeredityPromptPerLineE");
  heredityInput.value = (asst.heredity ?? []).join("\n");
  // toolsGroup / mcpPicker 由各模块的 render 回调填充；Skills 模块依赖 toolsGroup.refresh()，
  // 因此模块顺序必须保持 工具 → Skills。
  let toolsGroup = null;
  let mcpPicker = null;
  let compactionForm = null;
  let nameInput = null; // 票 #180：助理名字输入（save 时走只改名入口）
  let thinkingLevelForm = null; // 票 #308：思考等级覆盖下拉（render 时创建）
  const sections = [
    {
      id: "basic",
      label: t("common.basics"),
      render(container) {
        // 票 #180 AC-4/AC-9：名称从只读固定字段改为可编辑输入；留空 = 回落默认名
        //（业务「助理」/元项目「元项目助理」）。元项目助理同样可编辑（禁写特例已解禁）。
        nameInput = document.createElement("input");
        nameInput.type = "text";
        nameInput.className = "cfg-agent-name-input";
        nameInput.value = asst.name ?? "";
        nameInput.maxLength = 32;
        nameInput.placeholder = t("asst.emptyDefaultName");
        container.appendChild(formRow(t("common.name"), nameInput));
        container.appendChild(formRow(t("common.location"), el("div", "fixed-field", t("asst.projectScopedProjectCannotBeMoved", { project: proj }))));
        // 票 #737 AC-3：改助理图标入口从左栏助理行搬进本弹窗（与 Agent 编辑器同款交互）；
        // 保存走 /api/entities/icon，不碰其它助理字段（/api/assistant 未传 icon 即保留现有值）。
        const iconPreview = el("span", "entity-icon", iconOf("assistant", proj));
        const iconRowControl = el("div", "agent-icon-row", "");
        iconRowControl.appendChild(iconPreview);
        const changeIcon = el("button", "btn-secondary", t("common.changeIcon"));
        changeIcon.type = "button";
        changeIcon.onclick = () => {
          openIconPicker({
            title: t("asst.assistantIconProject", { project: proj }),
            current: state?.assistantByProject?.[proj]?.icon ?? null,
            onPick: async (icon) => {
              await saveEntityIcon({ kind: "assistant", project: proj, icon });
              iconPreview.textContent = iconOf("assistant", proj);
            },
          });
        };
        iconRowControl.appendChild(changeIcon);
        container.appendChild(formRow(t("common.icon"), iconRowControl));
        const modelRow = formRow(t("common.model"), modelSelect);
        modelRow.firstChild.appendChild(assistantModelScopeTip());
        // 票 #668 AC-3②/AC-4：选中项（具体模型或组）里不可用成员的红色标指示位。
        appendModelUnavailableSlot(modelRow, modelSelect, modelSettings);
        container.appendChild(modelRow);
        // 票 #308 AC-4/AC-5：「模型」行下方的思考等级覆盖（未设置 = 跟随模型默认）。
        thinkingLevelForm = appendThinkingLevelSection(container, {
          modelSelect,
          settings: modelSettings,
          saved: asst.thinkingLevel,
        });
        // 票 #114 AC-1：自动压缩开关 + 三个百分比（默认 90/80/30）。
        compactionForm = appendCompactionSection(container, { compaction: asst.compaction });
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
          choices: skillChoicesFor(skillLibrary, asst.skills ?? []),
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
          selectedTools: new Set(asst.mcpTools ?? []),
          isEnabled: (name) => enabledMcpNames.has(name),
        });
      },
    },
    {
      id: "direct",
      label: t("common.directSubAgents"),
      async render(container) {
        // 直属 Agent 的入口在角色自己的配置页里（票 #35）：项目根层 Agent 恒定启用。
        await appendDirectAgentsSection(container, {
          project: proj,
          level: "assistant",
          selectedGlobals,
        });
      },
    },
    {
      id: "reports",
      label: t("common.reportGroups2"),
      render(container) {
        // 报告组列表要拉接口，render 不阻塞：内容稍后自己补进容器。
        appendReportBindingGroup(container, { project: proj, selectedValues: selectedReports });
      },
    },
    // 票 #431（AC-1/AC-2）：原「🔗 遗传提示词」「💬 提示词」合并为一个
    // 「💬 提示词」模块：上级遗传提示词（只读）→ 下级传播提示词 → 角色提示词。
    // 助理没有祖先，上级框不传 path（AC-5）；「项目助理」层 self=true
    // 被排除（AC-6），故上级框只含系统层。
    {
      id: "prompt",
      label: t("common.prompts"),
      async render(container) {
        container.classList.add("agent-prompt-tab");
        await appendUpstreamHeredityBox(container, { project: proj, path: null, excludeSelf: true });
        container.appendChild(helpTip(t("asst.downstreamHeredityPromptsAreProjectRoot")));
        container.appendChild(heredityInput);
        container.appendChild(helpTip(t("asst.theRolePromptInstructionsIsWritten")));
        container.appendChild(promptEditor.wrapper);
        container.appendChild(promptEditor.count);
      },
    },
  ];

  // 用户已取消等待（关掉骨架）：不再弹窗，入口已释放，可重新点击。
  if (host.isAbandoned()) return null;
  const shell = openSectionedModal({
    title: t("asst.editProjectAssistantProject", { project: proj }),
    sections,
    releaseKey: key,
  });
  const { foot, close } = shell;

  const status = el("div", "form-status", "");
  const cancel = el("button", "btn-secondary", t("common.cancel"));
  cancel.type = "button";
  cancel.onclick = close;
  const save = el("button", "btn-primary", t("common.save"));
  save.type = "button";
  // 票 #473（AC-3）：请求期间 disable + 文案变化。
  const setSaving = (busy) => { save.disabled = busy; save.textContent = busy ? t("common.saving2") : t("common.save"); };
  foot.appendChild(status);
  foot.appendChild(cancel);
  foot.appendChild(save);
  save.onclick = async () => {
    const prompt = instructions.value.trim();
    if (!prompt) {
      status.className = "form-status err";
      status.textContent = t("common.promptCannotBeEmpty");
      return;
    }
    setSaving(true);
    // 票 #114 AC-1：自动压缩开关 + 三个百分比随表单一起提交（走 /api/assistant）。
    const compactionPicked = compactionForm ? compactionForm.collect() : { compaction: undefined };
    if (compactionPicked.error) {
      setSaving(false);
      status.className = "form-status err";
      status.textContent = `❌ ${compactionPicked.error}`;
      return;
    }
    const res = await fetch("/api/assistant", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        project: proj,
        model: modelSelect.value || null,
        tools: [...selectedTools],
        ...(() => { const picked = mcpPicker.collect(); return { mcps: picked.mcps, mcpTools: picked.mcpTools }; })(),
        skills: [...selectedSkills],
        agents: [...selectedGlobals],
        reports: [...selectedReports],
        // 票 #389（AC-2）/#431（AC-7）：下级传播提示词（heredity）一行一条随保存提交；
        // 文本框由 asst.heredity 初始化，未编辑时提交的就是原值。全部清空 → 空数组 = 清空语义。
        heredity: parseHeredityLines(heredityInput.value),
        compaction: compactionPicked.compaction,
        // 票 #308 AC-5：思考等级随保存提交；「跟随模型默认」= null（清除 / 不设置）。
        thinkingLevel: thinkingLevelForm ? thinkingLevelForm.value() : null,
        instructions: prompt,
      }),
    });
    // 票 #389（AC-5）：后端 400 + error 时回显在状态位，弹窗不关、输入不丢。
    if (!res.ok) {
      setSaving(false);
      status.className = "form-status err";
      status.textContent = `❌ ${(await res.json()).error || t("common.saveFailed")}`;
      return;
    }
    // 票 #180 AC-6：改名走「只改名字」的独立入口，不随整份保存链路写回
    //（不把旧快照里的模型/工具/提示词重复写一遍）。
    const nextName = nameInput.value.trim();
    if (nextName !== (asst.name ?? "").trim()) {
      const renameRes = await fetch("/api/assistant/rename", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ project: proj, name: nextName }),
      });
      if (!renameRes.ok) {
        setSaving(false);
        status.className = "form-status err";
        status.textContent = `❌ ${(await renameRes.json()).error || t("asst.renameFailed")}`;
        return;
      }
    }
    close();
    await refresh();
  };
}

export async function populateAgentModelSelect(select, selectedValue) {
  select.innerHTML = "";
  const loading = document.createElement("option");
  loading.textContent = t("asst.loadingModels");
  loading.value = selectedValue || "";
  select.appendChild(loading);
  select.disabled = true;
  try {
    const settings = await (await fetch("/api/settings")).json();
    const sources = settings.sources ?? [];
    const catalogById = Object.fromEntries((settings.catalog ?? []).map((p) => [p.id, p]));
    select.innerHTML = "";
    const inherit = document.createElement("option");
    inherit.value = "";
    const fallbackLabel = settings.currentModel
      ? `${settings.currentModel.provider}/${settings.currentModel.modelId}`
      : t("asst.notConfigured");
    inherit.textContent = t("asst.followTheGlobalModelLabel", { label: fallbackLabel });
    select.appendChild(inherit);
    if (sources.length === 0) {
      const empty = document.createElement("option");
      empty.value = "";
      empty.textContent = t("asst.noProviderConfiguredYetSetOne");
      empty.disabled = true;
      select.appendChild(empty);
    }
    for (const source of sources) {
      // 展示成「来源 › 模型」；同名来源额外带 id，避免分不清。
      const label = source.name || catalogById[source.id]?.name || source.id;
      const ids = source.builtin
        ? (source.enabledModels ?? [])
        : (source.models ?? []).map((m) => m.id);
      const shown = source.builtin ? label : `${label} (${source.id})`;
      for (const modelId of ids) {
        const option = document.createElement("option");
        option.value = `${source.id}/${modelId}`;
        option.textContent = `${shown} › ${modelId}`;
        // 票 #668 AC-3②：不可用模型在下拉内标红（仅冷却中/已判不可用；
        // 并发满排队不算，AC-6）。红字样式在 style.css 的
        // option.model-option-unavailable。
        if (isModelUnavailable(option.value)) option.className = "model-option-unavailable";
        select.appendChild(option);
      }
    }
    // 票 #668 AC-2：二选一的另一支——模型组选项；值就是定义里的
    // `group:<组 id>`，再次打开时按同值回显（下方保留当前值逻辑对失效组同样生效）。
    for (const group of settings.modelGroups ?? []) {
      const option = document.createElement("option");
      option.value = `group:${group.id}`;
      option.textContent = t("asst.modelGroupName", { name: group.name || group.id });
      select.appendChild(option);
    }
    // 保留当前已保存但可能不再在列表里的值（例如厂商被删或模型被移出）
    if (selectedValue && ![...select.options].some((o) => o.value === selectedValue)) {
      const keep = document.createElement("option");
      keep.value = selectedValue;
      keep.textContent = selectedValue;
      select.appendChild(keep);
    }
    select.value = selectedValue || "";
    // 票 #308：把这份 settings 快照返回给调用方（思考等级下拉复用，不再重复拉取）。
    return settings;
  } catch {
    loading.textContent = selectedValue || t("asst.failedToLoadTheModelList");
    return null;
  } finally {
    select.disabled = false;
  }
}
