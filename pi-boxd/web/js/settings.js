// #327 拆分：系统设置弹窗（各 Tab）与两栏弹窗骨架、助理/Agent 编辑弹窗（含自动压缩表单）。

import { APP_ICON_MODES, DEFAULT_APP_TITLE, MASKED_API_KEY, appIconHref, appPrefs, applyBranding, cfgSettings, setCfgSettings, closeActiveSessionsModal, formRow, formatDateTime, refresh, render, requestNotifyPermission, savePrefsPatch, selected, setAppPrefs, updateTitleBadge } from "../app.js";
import { agentsCache, el, state } from "./snapshot.js";
import { DEFAULT_ICONS, openIconPicker, saveEntityIcon } from "./tree.js";
import { helpTip } from "./help-tip.js";
import { claimModal, releaseModal } from "./modal-guard.js";

// ── 会话模式声明（票 #284 / AC-8）：Agent 编辑弹窗的五选一下拉 ────────────────
// 值是 Agent 定义 frontmatter 的 sessionMode；未指定 = 空串，保存时落 null。
// 与后端 SESSION_MODES（pi-boxd/src/agents.mjs）同一口径；强制声明带 `!` 后缀。
const SESSION_MODE_OPTIONS = [
  { value: "", label: "未指定" },
  { value: "new", label: "倾向新会话" },
  { value: "new!", label: "强制新会话" },
  { value: "reuse", label: "倾向复用" },
  { value: "reuse!", label: "强制复用" },
];

// ── 自动压缩配置表单（票 #114）───────────────────────────────────────────────
// Agent 配置弹窗与项目助理配置弹窗共用同一套字段：开关 + 三个百分比（默认 90/80/30）。
// 百分比区间的唯一口径：后端 COMPACTION_PERCENT_RANGE（1~99 的整数），保存端也再校验一次。
const COMPACTION_PERCENT_RANGE = { min: 1, max: 99 };

const COMPACTION_DEFAULTS = Object.freeze({ enabled: false, threshold: 90, backgroundStart: 80, keepRatio: 30 });

/** 把定义上的 compaction（可能只声明了一部分）补成表单值；未声明 = 默认 90/80/30（AC-1）。 */
function deriveCompactionForm(compaction) {
  const source = compaction && typeof compaction === "object" ? compaction : {};
  const pick = (key) => (Number.isInteger(source[key]) ? source[key] : COMPACTION_DEFAULTS[key]);
  return {
    enabled: typeof source.enabled === "boolean" ? source.enabled : COMPACTION_DEFAULTS.enabled,
    threshold: pick("threshold"),
    backgroundStart: pick("backgroundStart"),
    keepRatio: pick("keepRatio"),
  };
}

/** 读表单里的百分比：空/非整数/越界（1~99）→ 返回错误提示，不默默回落。 */
function readCompactionPercent(raw, label) {
  const text = String(raw ?? "").trim();
  if (!/^[+-]?\d+$/.test(text)) return { error: `${label}必须是 ${COMPACTION_PERCENT_RANGE.min}~${COMPACTION_PERCENT_RANGE.max} 的整数（百分比）` };
  const value = Number.parseInt(text, 10);
  if (!Number.isSafeInteger(value) || value < COMPACTION_PERCENT_RANGE.min || value > COMPACTION_PERCENT_RANGE.max) {
    return { error: `${label}必须是 ${COMPACTION_PERCENT_RANGE.min}~${COMPACTION_PERCENT_RANGE.max} 的整数（百分比）` };
  }
  return { value };
}

/** 自动压缩配置模块：返回容器与读值函数。表单里三个输入框允许留空（→ 用默认值）。 */
function appendCompactionSection(container, { compaction, readOnly = false } = {}) {
  const initial = deriveCompactionForm(compaction);
  const section = el("section", "agent-editor-section compaction-section");
  const title = el("div", "agent-editor-section-title", "🗜 自动压缩");
  title.appendChild(helpTip("上下文占到窗口的百分比时由后台/请求边界自动压缩（durable 的阈值压缩）。未开启时只能用会话页顶部的手动「压缩上下文」。"));
  section.appendChild(title);

  const enabledWrap = el("label", "checkbox-item");
  const enabledInput = document.createElement("input");
  enabledInput.type = "checkbox";
  enabledInput.checked = initial.enabled;
  enabledInput.disabled = readOnly;
  enabledWrap.append(enabledInput, el("span", "", "开启自动压缩"));
  container.appendChild(section);
  section.appendChild(enabledWrap);

  const field = (label, value, placeholder, helpText) => {
    const input = document.createElement("input");
    input.type = "number";
    input.min = String(COMPACTION_PERCENT_RANGE.min);
    input.max = String(COMPACTION_PERCENT_RANGE.max);
    input.step = "1";
    input.value = String(value);
    input.placeholder = placeholder;
    input.disabled = readOnly;
    input.className = "compaction-percent-input";
    const row = formRow(label, input);
    // 帮助气泡（#433）：❓ 挂在被说明字段的标签文字后。
    if (helpText) row.firstChild.appendChild(helpTip(helpText));
    section.appendChild(row);
    return input;
  };
  const thresholdInput = field("压缩阈值（%）", initial.threshold, "默认 90");
  const backgroundInput = field("后台压缩起点（%）", initial.backgroundStart, "默认 80");
  const keepInput = field("压缩保留比例（%）", initial.keepRatio, "默认 30",
    "保留比例 = 摘要后原样保留的最近上下文占窗口的百分比；起点 ≥ 阈值时不启用后台压缩（只在请求边界阻塞压缩）。");

  /** 读出 { compaction } 或 { error }。留空的百分比按默认值提交（不写空值让后端报错）。 */
  function collect() {
    const read = (input, label, fallback) => {
      if (String(input.value ?? "").trim() === "") return { value: fallback };
      return readCompactionPercent(input.value, label);
    };
    const t = read(thresholdInput, "压缩阈值", COMPACTION_DEFAULTS.threshold);
    if (t.error) return { error: t.error };
    const b = read(backgroundInput, "后台压缩起点", COMPACTION_DEFAULTS.backgroundStart);
    if (b.error) return { error: b.error };
    const k = read(keepInput, "压缩保留比例", COMPACTION_DEFAULTS.keepRatio);
    if (k.error) return { error: k.error };
    return { compaction: { enabled: enabledInput.checked, threshold: t.value, backgroundStart: b.value, keepRatio: k.value } };
  }
  return { section, collect, initial };
}

/**
 * 票 #473（AC-2）：async 弹窗的 loading 占位 —— 点击后立刻挂一个带「加载中…」
 * 的模态骨架（复用 .modal-content / .drawer-loading 既有样式），数据回来再替换。
 * onCancel 在用户点 × / 点遮罩取消等待时触发（调用方借它释放防重入口）；
 * close() 只做程序化移除，不触发 onCancel。
 */
function createModalSkeleton(title, onCancel) {
  const overlay = el("div", "drawer-submodal-backdrop");
  const modal = el("div", "modal-content");
  modal.setAttribute("role", "dialog");
  modal.setAttribute("aria-modal", "true");
  const head = el("div", "modal-head");
  head.appendChild(el("h2", "", title));
  const closeBtn = el("button", "close-btn", "×");
  closeBtn.type = "button";
  closeBtn.setAttribute("aria-label", "关闭");
  head.appendChild(closeBtn);
  modal.appendChild(head);
  modal.appendChild(el("div", "modal-body drawer-loading", "加载中…"));
  overlay.appendChild(modal);
  document.body.appendChild(overlay);
  // close 只移除；cancel 额外通知调用方（用户主动取消等待）。
  // 骨架移除后按钮不再可点，cancel 不会重复触发。
  const close = () => overlay.remove();
  const cancel = () => { close(); onCancel(); };
  closeBtn.onclick = cancel;
  overlay.onclick = (event) => { if (event.target === overlay) cancel(); };
  return { close };
}

/**
 * 票 #473（AC-1/AC-2）：带防重入 + 即时 loading 的 async 编辑器打开流程。
 * claim 入口 key → 立刻挂骨架 → load(host) 取数并打开真实弹窗 → 移除骨架。
 * 同一 key 被占用（在途或已打开）时第二次点击直接返回 null；
 * 用户取消骨架（key 立即释放，可再点）或 load 抛错时同样释放入口，
 * 迟到的数据靠 host.isAbandoned() 短路，不会再蹦出弹窗。
 */
async function openEditorWithSkeleton({ key, title, load }) {
  if (!claimModal(key)) return null;
  let abandoned = false;
  const skeleton = createModalSkeleton(title, () => { abandoned = true; releaseModal(key); });
  try {
    const result = await load({ isAbandoned: () => abandoned });
    // 用户已取消时骨架早被 cancel 移除，这里重复 close 是空操作。
    skeleton.close();
    return result;
  } catch (error) {
    skeleton.close();
    releaseModal(key);
    throw error;
  }
}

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
    title: `编辑项目助理 · ${proj}`,
    load: (host) => buildAssistantEditor(proj, host),
  });
}

async function buildAssistantEditor(proj, host) {
  const key = `assistant-editor:${proj}`;
  const asst = state.assistantByProject?.[proj] ?? { agents: [], instructions: "", model: null };
  // 票 #158：元项目助理与业务项目同一套编辑流程（工具强制项由后端按 project=meta 锁定）。
  // 票 #130 AC-2：MCP 配置只在本流程顶部取一次，启用判定与 MCP 模块共用同一份结果。
  const mcpServers = await fetchMcpConfig();

  const modelSelect = document.createElement("select");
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
    value: asst.instructions || `你是项目「${proj}」的助理。理解用户意图，必要时将任务派发给合适的直属 Agent，并汇总结果。`,
  });
  const instructions = promptEditor.textarea;

  // 票 #389（AC-1）：遗传提示词一行一条；asst.heredity 为 null/空 → 空文本框。
  const heredityInput = document.createElement("textarea");
  heredityInput.className = "cfg-textarea agent-heredity-input";
  heredityInput.rows = 10;
  heredityInput.placeholder = "一行一条遗传提示词，例如：回复用简体中文";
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
      label: "⚙ 基本信息",
      render(container) {
        // 票 #180 AC-4/AC-9：名称从只读固定字段改为可编辑输入；留空 = 回落默认名
        //（业务「助理」/元项目「元项目助理」）。元项目助理同样可编辑（禁写特例已解禁）。
        nameInput = document.createElement("input");
        nameInput.type = "text";
        nameInput.className = "cfg-agent-name-input";
        nameInput.value = asst.name ?? "";
        nameInput.maxLength = 32;
        nameInput.placeholder = "留空 = 默认名";
        container.appendChild(formRow("名称", nameInput));
        container.appendChild(formRow("存放位置", el("div", "fixed-field", `项目专属（${proj}，不可移动或删除）`)));
        const modelRow = formRow("模型", modelSelect);
        modelRow.firstChild.appendChild(helpTip("只支持 provider/modelId 精确指定；不指定则跟随全局默认模型。"));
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
      label: "🧰 工具",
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
          description: "从全局技能库启用；勾选后自动附带 read（Skill 正文由模型读取）。未勾选则不注入任何 skill。",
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
      label: "👥 直属 Agent",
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
      label: "📄 报告组",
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
      label: "💬 提示词",
      async render(container) {
        container.classList.add("agent-prompt-tab");
        await appendUpstreamHeredityBox(container, { project: proj, path: null, excludeSelf: true });
        container.appendChild(helpTip("下级传播提示词（heredity）是项目根层（助理层）约定，被该助理与全部直属 Agent 继承；一行一条，全部清空后保存会清除该助理的遗传提示词。"));
        container.appendChild(heredityInput);
        container.appendChild(helpTip("角色提示词（instructions）会写进助理定义文件，作为该角色的系统提示。"));
        container.appendChild(promptEditor.wrapper);
        container.appendChild(promptEditor.count);
      },
    },
  ];

  // 用户已取消等待（关掉骨架）：不再弹窗，入口已释放，可重新点击。
  if (host.isAbandoned()) return null;
  const shell = openSectionedModal({
    title: `编辑项目助理 · ${proj}`,
    sections,
    releaseKey: key,
  });
  const { foot, close } = shell;

  const status = el("div", "form-status", "");
  const cancel = el("button", "btn-secondary", "取消");
  cancel.type = "button";
  cancel.onclick = close;
  const save = el("button", "btn-primary", "保存");
  save.type = "button";
  // 票 #473（AC-3）：请求期间 disable + 文案变化。
  const setSaving = (busy) => { save.disabled = busy; save.textContent = busy ? "保存中…" : "保存"; };
  foot.appendChild(status);
  foot.appendChild(cancel);
  foot.appendChild(save);
  save.onclick = async () => {
    const prompt = instructions.value.trim();
    if (!prompt) {
      status.className = "form-status err";
      status.textContent = "❌ 提示词不能为空";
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
      status.textContent = `❌ ${(await res.json()).error || "保存失败"}`;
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
        status.textContent = `❌ ${(await renameRes.json()).error || "改名失败"}`;
        return;
      }
    }
    close();
    await refresh();
  };
}

async function populateAgentModelSelect(select, selectedValue) {
  select.innerHTML = "";
  const loading = document.createElement("option");
  loading.textContent = "正在加载模型…";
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
      : "（未配置）";
    inherit.textContent = `跟随全局模型（${fallbackLabel}）`;
    select.appendChild(inherit);
    if (sources.length === 0) {
      const empty = document.createElement("option");
      empty.value = "";
      empty.textContent = "（尚未配置任何提供商，请先在 ⚙ 设置 → 模型中配置）";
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
        select.appendChild(option);
      }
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
    loading.textContent = selectedValue || "模型列表加载失败";
    return null;
  } finally {
    select.disabled = false;
  }
}

// ─── 设置弹窗（模型）──────────────────────────────────────────────────────────
// 概念只有两层：来源（provider）与模型（model）。
// 左侧是来源树（来源 → 模型），右侧是详情；「默认模型」是全局唯一入口。
let cfgSources = [];         // 已配置的来源

let cfgCatalog = [];         // 全部内置来源（用于「添加来源」）

let cfgApis = [];            // 自建来源支持的协议

let cfgCurrentSource = "";   // 当前选中的来源 id

let cfgSourceModels = [];    // 当前来源的模型定义 [{id,name,reasoning,input,contextWindow,maxTokens}]

let cfgEnabledModels = [];   // 当前来源启用的模型 id

let cfgModelsCatalog = [];   // 目录缓存（与来源相关，切换时清空）

let cfgEditingModel = "";    // 正在编辑能力的模型 id

let cfgNewSource = null;     // 新建中的来源草稿 {id,name,baseUrl,api,builtin}

let cfgModelLimits = {};     // 票 #210：当前来源的并发上限输入（模型 id → 输入框原值；空 = 不限）

let cfgModelThinkingLevels = {}; // 票 #308：当前来源内置模型的思考等级输入（模型 id → 等级；空 = 未设置）

// ─── 思考等级（票 #308）────────────────────────────────────────────
// 基础集与后端 pi-ai getSupportedThinkingLevels({reasoning:true}) 同形；
// 模型专属的扩展等级（xhigh / max 等）由 GET /api/settings 的 models[] 条目
// supportedThinkingLevels 给出（后端按运行时模型算好），前端只按这个集合派生。
const THINKING_LEVEL_BASE = ["off", "minimal", "low", "medium", "high"];
// 完整枚举（与后端 io.mjs THINKING_LEVELS 同口径）：判断已存值是否原样保留展示。
const THINKING_LEVEL_ALL = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/** 等级选项的展示文本：off 带「不思考」说明，其它用原名。 */
function thinkingLevelOptionText(level) {
  return level === "off" ? "off（不思考）" : level;
}

/** 票 #308 AC-1：模型能力编辑里「思考等级」下拉的选项。
 *  非推理模型返回空数组 = 不渲染该下拉；
 *  推理模型优先用 GET /api/settings 的 supportedThinkingLevels（含扩展等级），
 *  未保存草稿没有该字段时按基础集推导。 */
function thinkingLevelEditorOptions(model) {
  if (!model?.reasoning) return [];
  if (Array.isArray(model.supportedThinkingLevels) && model.supportedThinkingLevels.length > 0) {
    return [...model.supportedThinkingLevels];
  }
  return [...THINKING_LEVEL_BASE];
}

/** 票 #308：由模型引用推导「该模型支持的等级」与「模型级默认」（客户端派生）：
 *  - 自建来源模型：以 models[] 条目的 supportedThinkingLevels 为准（后端按运行时模型算）；
 *  - 内置来源模型：前端看不到能力位，用基础集（解析层会钳位兜底）；
 *  - 无法确定模型（未选 / 未配置 / settings 缺失）：只保证已知 off（AC-4 最低要求）。 */
function thinkingLevelSupport(settings, modelRef) {
  const ref = modelRef?.provider && modelRef?.modelId
    ? `${modelRef.provider}/${modelRef.modelId}`
    : (typeof modelRef === "string" && modelRef.includes("/") ? modelRef.trim() : "");
  if (!settings || !ref) return { levels: ["off"], defaultLevel: null };
  const slash = ref.indexOf("/");
  const sourceId = ref.slice(0, slash);
  const modelId = ref.slice(slash + 1);
  const source = (settings.sources ?? []).find((s) => s.id === sourceId);
  const def = source && !source.builtin
    ? (source.models ?? []).find((m) => m.id === modelId)
    : null;
  const tableLevel = THINKING_LEVEL_ALL.includes(settings.modelThinkingLevels?.[ref])
    ? settings.modelThinkingLevels[ref]
    : null;
  if (def) {
    const levels = def.reasoning ? thinkingLevelEditorOptions(def) : ["off"];
    // 「当前：X」= 模型级默认（与后端 modelDefaultThinkingLevel 同序：顶层表 → models[] 条目）。
    const defaultLevel = tableLevel
      ?? (THINKING_LEVEL_ALL.includes(def.thinkingLevel) ? def.thinkingLevel : null);
    return { levels, defaultLevel };
  }
  // 内置来源 / 列表外的模型：基础集；表里存了集合外的值（如 xhigh）则保留展示。
  const levels = [...THINKING_LEVEL_BASE];
  if (tableLevel && !levels.includes(tableLevel)) levels.push(tableLevel);
  return { levels, defaultLevel: tableLevel };
}

/** 票 #308 AC-4/AC-5：Agent / 助理配置页的「思考等级」覆盖下拉。
 *  选项 = 跟随模型默认（当前：X）+ off + 该模型支持的其它等级；
 *  所选模型未设置时按 settings.currentModel 推断当前模型；
 *  「跟随模型默认」= 值 ""（保存时提交 null = 清除，即未设置）；
 *  已保存的覆盖等级不在当前模型支持集内时保留为独立选项
 *  （与模型下拉「保留当前值」同法：保存其它字段不静默抹掉已存值）。
 *  切换模型后回到跟随（覆盖等级对新模型不再成立）。 */
function appendThinkingLevelSection(container, { modelSelect, settings, saved }) {
  const select = document.createElement("select");
  select.className = "cfg-thinking-select";
  let current = THINKING_LEVEL_ALL.includes(saved) ? saved : "";
  const rebuild = () => {
    const ref = modelSelect.value || settings?.currentModel || null;
    const { levels, defaultLevel } = thinkingLevelSupport(settings, ref);
    select.innerHTML = "";
    const inherit = document.createElement("option");
    inherit.value = "";
    inherit.textContent = `跟随模型默认（当前：${defaultLevel ?? "off"}）`;
    select.appendChild(inherit);
    if (current && !levels.includes(current)) levels.push(current);
    for (const level of levels) {
      const opt = document.createElement("option");
      opt.value = level;
      opt.textContent = thinkingLevelOptionText(level);
      select.appendChild(opt);
    }
    select.value = current;
  };
  modelSelect.onchange = () => { current = ""; rebuild(); };
  select.onchange = () => { current = select.value; };
  rebuild();
  const thinkingRow = formRow("思考等级", select);
  thinkingRow.firstChild.appendChild(helpTip("「跟随模型默认」即不设置；实际等级在解析时钳到该模型支持的范围。"));
  container.appendChild(thinkingRow);
  return { value: () => current || null };
}

function sourceById(id) {
  return cfgSources.find((s) => s.id === id) ?? null;
}

function sourceDisplayName(source) {
  if (!source) return "";
  if (source.name) return source.name;
  return cfgCatalog.find((p) => p.id === source.id)?.name ?? source.id;
}

/** 该来源可见的模型 id：内置来源看白名单，自建来源看模型定义。 */
function sourceModelIds(source) {
  if (!source) return [];
  if (source.builtin) return source.enabledModels ?? [];
  return (source.models ?? []).map((m) => m.id);
}

function sourceModelDefs(source) {
  if (!source) return [];
  if (source.builtin) {
    // 票 #441 AC-2：内置来源也按模型折叠展示，收起时显示能力徽标；
    // 能力位来自配置里的 models[] 条目（内置来源通常为空 → 不显示徽标）。
    const defs = new Map((source.models ?? []).map((m) => [m.id, m]));
    return (source.enabledModels ?? []).map((id) => ({ ...(defs.get(id) ?? {}), id, builtin: true }));
  }
  return (source.models ?? []).map((m) => ({ ...m, builtin: false }));
}

function isDefaultSource(id) {
  return cfgSettings?.defaultModel?.provider === id;
}

/**
 * 票 #210：某模型的「占用 / 上限 / 排队」展示文本。
 * 未配上限 → 「不限」（AC-4：与显式设大数字的差别只在数字，未配就是不限口径）。
 */
function modelLimitStatsText(sourceId, modelId) {
  const key = `${sourceId}/${modelId}`;
  const limit = cfgSettings?.modelLimits?.[key]?.maxConcurrency;
  if (!limit) return "不限";
  const stats = cfgSettings?.gateStats?.[key] ?? { holders: 0, queued: 0 };
  return `占用 ${stats.holders} / 上限 ${limit} / 排队 ${stats.queued}`;
}

/** 某模型的并发上限输入行（AC-1：只接受正整数，留空 = 不限）。 */
function modelLimitRow(sourceId, modelId) {
  const row = el("div", "cfg-model-limit-row");
  row.appendChild(el("label", "muted", "并发上限"));
  const input = el("input", "cfg-model-limit-input");
  input.type = "text";
  input.inputMode = "numeric";
  input.placeholder = "不限";
  input.value = cfgModelLimits[modelId] ?? "";
  input.oninput = () => { cfgModelLimits[modelId] = input.value; };
  row.appendChild(input);
  row.appendChild(el("span", "cfg-model-limit-stats muted", modelLimitStatsText(sourceId, modelId)));
  return row;
}

/**
 * 票 #210 F-1：从已存配置（GET /api/settings 响应的 modelLimits）回填上限输入。
 * 没有这一步：已配上限的输入框显示空，且保存无关字段时会把已存上限静默抹掉。
 * 返回 `{ 模型ID: 字符串值 }`；未配置的模型为空（= 不限）。
 */
function initModelLimits(source) {
  const out = {};
  if (!source) return out;
  for (const id of sourceModelIds(source)) {
    const limit = cfgSettings?.modelLimits?.[`${source.id}/${id}`]?.maxConcurrency;
    if (limit) out[id] = String(limit);
  }
  return out;
}

/**
 * 收集当前来源各模型的并发上限输入：
 * - 留空 → 不写（不限）；正整数字符串 → 写入；其它非法输入 → 返回错误文本
 *   （AC-1：界面上拒绝，不允许把坏值存进配置）。
 */
function collectModelLimits(modelIds) {
  const limits = {};
  for (const id of modelIds ?? []) {
    const raw = String(cfgModelLimits[id] ?? "").trim();
    if (raw === "") continue;
    if (!/^[1-9][0-9]*$/.test(raw)) {
      return { error: `模型 ${id} 的并发上限只能是正整数，或留空（不限）` };
    }
    limits[id] = raw;
  }
  return { limits };
}

/**
 * 票 #308 AC-3：从已存配置（GET /api/settings 的 modelThinkingLevels）回填思考等级
 * 输入（与 initModelLimits 同形）；键是 provider/modelId。返回 `{ 模型ID: 等级 }`；
 * 未配置 / 非法值的模型为空（= 未设置）。
 */
function initModelThinkingLevels(source) {
  const out = {};
  if (!source) return out;
  for (const id of sourceModelIds(source)) {
    const level = cfgSettings?.modelThinkingLevels?.[`${source.id}/${id}`];
    if (THINKING_LEVEL_ALL.includes(level)) out[id] = level;
  }
  return out;
}

/** 票 #308 AC-3：内置来源已启用模型的「思考等级」行——经顶层 modelThinkingLevels 表
 * 提交（与 modelLimitRow 同形）；空 = 未设置 = 跟随模型自身默认；
 * 选项 = 基础集 + 已存的集合外值（如 xhigh）原样保留。 */
function modelThinkingLevelRow(modelId) {
  const row = el("div", "cfg-model-thinking-row");
  row.appendChild(el("label", "muted", "思考等级"));
  const sel = el("select", "cfg-thinking-select");
  const unset = document.createElement("option");
  unset.value = "";
  unset.textContent = "未设置";
  sel.appendChild(unset);
  const saved = cfgModelThinkingLevels[modelId];
  const levels = THINKING_LEVEL_ALL.includes(saved) && !THINKING_LEVEL_BASE.includes(saved)
    ? [...THINKING_LEVEL_BASE, saved]
    : [...THINKING_LEVEL_BASE];
  for (const level of levels) {
    const opt = document.createElement("option");
    opt.value = level;
    opt.textContent = thinkingLevelOptionText(level);
    sel.appendChild(opt);
  }
  sel.value = THINKING_LEVEL_ALL.includes(saved) ? saved : "";
  sel.onchange = () => { cfgModelThinkingLevels[modelId] = sel.value; };
  row.appendChild(sel);
  return row;
}

/** 左侧来源列表（票 #441 AC-1）：纯提供商列表——不渲染模型子行、不展开子模型。
 *  点击提供商只切到它的配置页；模型一律在右侧配置页里配置。 */
function renderSourceTree() {
  const nav = document.getElementById("provider-tabs");
  nav.innerHTML = "";
  for (const source of cfgSources) {
    const row = el("div", "source-row");
    const btn = el("button", "provider-tab" + (source.id === cfgCurrentSource ? " active" : ""));
    btn.type = "button";
    btn.appendChild(el("span", "provider-tab-name", sourceDisplayName(source)));
    if (source.hasKey) btn.appendChild(el("span", "provider-tab-badge", "✓"));
    if (isDefaultSource(source.id)) btn.appendChild(el("span", "provider-tab-badge default", "★"));
    if (!source.builtin) btn.appendChild(el("span", "provider-tab-badge", "自建"));
    btn.onclick = () => selectSource(source.id);
    row.appendChild(btn);
    nav.appendChild(row);
  }
  if (cfgSources.length === 0) {
    nav.appendChild(el("div", "muted", "还没有配置任何提供商"));
  }
}

/** 票 #269：某模型是否为当前全局默认模型（条目勾选态判定，AC-2）。
 * 纯函数：settings 由调用方传入，便于静态断言测试逐字切出验证。 */
function isDefaultModel(settings, sourceId, modelId) {
  const cur = settings?.defaultModel ?? null;
  return !!cur && cur.provider === sourceId && cur.modelId === modelId;
}

/** 票 #269 AC-2/AC-3/AC-4：模型条目上的「设为默认」勾选控件。
 * - 勾选态 = 该模型是全局默认模型（以 GET /api/settings 的 defaultModel 为准）；
 * - 点击已勾选条目不取消（默认模型必须唯一存在，AC-3）；
 * - 勾选其它模型 → POST /api/settings/default 成功后按服务端状态整体重绘，
 *   其他提供商的勾选自动取消（全局唯一，AC-2/AC-4）。 */
function defaultModelCheck(sourceId, modelId) {
  const box = el("input");
  box.type = "checkbox";
  box.className = "cfg-model-default-check";
  box.checked = isDefaultModel(cfgSettings, sourceId, modelId);
  box.dataset.provider = sourceId;
  box.dataset.modelId = modelId;
  box.title = box.checked ? "当前默认模型（不可取消；勾选其它模型可切换）" : "设为默认模型";
  box.setAttribute("aria-label", `设为默认模型：${sourceId}/${modelId}`);
  box.onclick = async (ev) => {
    // AC-3：已勾选时点击不取消；未勾选时也不让浏览器先翻转状态，
    // 成功后统一由服务端状态重绘（失败则保持原勾选态）。
    ev.preventDefault();
    if (isDefaultModel(cfgSettings, sourceId, modelId)) return;
    const r = await fetch("/api/settings/default", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ provider: sourceId, modelId }),
    });
    const data = await r.json();
    if (!r.ok) {
      alert(data.error || "设置默认模型失败");
      return;
    }
    await reloadModelSettings(cfgCurrentSource);
    refresh();
  };
  return box;
}

/** 未配置 retry 时的默认额外重试次数（与 src/retry-backoff.mjs 的
 *  DEFAULT_MAX_RETRIES 同值；界面只读展示用，后端是唯一事实源）。 */
const SOURCE_MAX_RETRIES_DEFAULT = 8;

/** 解析来源表单的重试次数输入（票 #206 AC-4）：
 *  合法（0~100 的整数，0 = 不重试）返回 { value }；
 *  非法（负数/非整数/超上限/空）返回 { error }，由界面展示，不静默吞掉。 */
function parseSourceRetryInput(raw) {
  const text = String(raw ?? "").trim();
  if (!text) return { error: "重试次数不能为空（默认 8；0 = 不重试）" };
  const n = Number(text);
  if (!Number.isInteger(n) || n < 0 || n > 100) {
    return { error: "重试次数需为 0~100 的整数（0 = 不重试）" };
  }
  return { value: n };
}

/** 右侧：来源详情表单。 */
function renderSourceForm() {
  const form = document.getElementById("source-form");
  const empty = document.getElementById("provider-empty");
  const source = sourceById(cfgCurrentSource);
  const draft = cfgNewSource;
  if (!source && !draft) {
    form.classList.add("hidden");
    empty.classList.remove("hidden");
    return;
  }
  form.classList.remove("hidden");
  empty.classList.add("hidden");

  const builtin = draft ? !!draft.builtin : !!source.builtin;
  const idInput = document.getElementById("source-id");
  idInput.value = draft ? (draft.id ?? "") : source.id;
  idInput.readOnly = !!source; // 已存在的来源：ID 不允许改
  document.getElementById("source-form-title").textContent = draft
    ? "添加提供商"
    : (source.name || sourceDisplayName(source));
  document.getElementById("source-form-kind").textContent = builtin
    ? "内置提供商 · 模型目录来自官方，勾选后可用"
    : "自建提供商 · 模型与能力由你定义";
  document.getElementById("source-name").value = draft ? (draft.name ?? "") : (source.name ?? "");
  document.getElementById("source-baseurl").value = draft
    ? (draft.baseUrl ?? "")
    : (source.baseUrl || cfgCatalog.find((p) => p.id === source?.id)?.defaultBaseUrl || "");
  document.getElementById("source-api-row").classList.toggle("hidden", builtin);
  document.getElementById("source-api").value = draft ? (draft.api ?? "openai-completions") : (source.api ?? "openai-completions");

  // 票 #206 AC-1：重试次数回填当前值（未配置时显示默认 8）。
  const currentRetry = draft ? draft.retry?.maxRetries : source.retry?.maxRetries;
  document.getElementById("source-retry").value = String(currentRetry ?? SOURCE_MAX_RETRIES_DEFAULT);

  const key = document.getElementById("source-key");
  const hasKey = !!(draft ? draft.hasKey : source.hasKey);
  key.dataset.hasStoredKey = hasKey ? "true" : "false";
  key.dataset.masked = hasKey ? "true" : "false";
  key.value = hasKey ? MASKED_API_KEY : "";
  key.placeholder = hasKey ? "已保存；输入新值可替换" : (builtin ? "填入你的 API Key" : "可选：本地服务通常不需要");
  const keyHint = document.getElementById("source-key-hint");
  const envName = draft ? null : source.keyFromEnv;
  if (envName) {
    keyHint.classList.remove("hidden");
    keyHint.textContent = `当前使用环境变量 ${envName}`;
  } else {
    keyHint.classList.add("hidden");
  }

  // 内置来源：模型来自官方目录，只能勾选；自建来源：手填模型定义。
  document.getElementById("source-model-add-row").classList.toggle("hidden", builtin);
  document.getElementById("source-catalog-row").classList.toggle("hidden", !builtin);
  document.getElementById("source-delete").classList.toggle("hidden", !source);
  document.getElementById("source-status").textContent = "";
  renderSourceModels();
}

/** 票 #441 AC-2：模型条目的展开/收起（内置与自建来源同一套语义；
 *  同一时刻只展开一个（沿用 cfgEditingModel 单值语义），收起即清空。 */
function toggleModelExpanded(modelId) {
  cfgEditingModel = cfgEditingModel === modelId ? "" : modelId;
  renderSourceModels();
}

/** 票 #441 AC-2：模型条目头部（可点 → 展开/收起配置区）。
 *  头部里的按钮/输入不触发展开（点勾选、点移除只做它们自己的事）。 */
function modelItemHead(modelId, { tags, actions }) {
  const head = el("div", "cfg-model-head");
  head.appendChild(el("span", "cfg-model-id", modelId));
  if (tags) head.appendChild(tags);
  if (actions) head.appendChild(actions);
  head.onclick = (ev) => {
    if (ev.target.closest("button, input, select, label")) return;
    toggleModelExpanded(modelId);
  };
  return head;
}

/** 模型区（票 #441 AC-2）：已启用模型一行一个，点击条目展开/收起该模型的配置区；
 *  内置来源与自建来源共用同一套折叠结构。 */
function renderSourceModels() {
  const box = document.getElementById("source-models-list");
  box.innerHTML = "";
  const source = sourceById(cfgCurrentSource);
  const builtin = source ? !!source.builtin : !!(cfgNewSource?.builtin);

  if (builtin) {
    if (cfgEnabledModels.length === 0) {
      box.appendChild(el("div", "muted", "（还没有勾选模型；从下方目录添加）"));
    }
    // 票 #210：内置来源的每个已勾选模型也有一行并发上限（AC-3：内置来源同样可配）。
    // 票 #308 AC-3：内置来源的每个已勾选模型也有一行思考等级（经顶层表提交）。
    // 票 #441 AC-2：这两行收进「展开后的配置区」，收起时只留模型 id 与能力徽标。
    const limitSourceId = source?.id ?? cfgNewSource?.id ?? "";
    const defs = new Map((source ? sourceModelDefs(source) : cfgEnabledModels.map((id) => ({ id })))
      .map((d) => [d.id, d]));
    for (const id of cfgEnabledModels) {
      const def = defs.get(id) ?? { id };
      const item = el("div", "cfg-model-item");
      const tags = el("span", "cfg-model-tags");
      if (def.reasoning) tags.appendChild(el("span", "provider-tab-badge", "推理"));
      if ((def.input ?? []).includes("image")) tags.appendChild(el("span", "provider-tab-badge", "图片"));
      // 票 #269 AC-5：内置来源的已启用模型也能通过条目勾选设为默认
      //（仅对已保存的来源；未保存的新建草稿没有服务端模型，不提供勾选）。
      const actions = el("div", "cfg-model-actions");
      const defaultSlot = el("span", "cfg-model-default-slot");
      if (source) defaultSlot.appendChild(defaultModelCheck(source.id, id));
      actions.appendChild(defaultSlot);
      const rm = el("button", "cfg-chip-remove", "×");
      rm.type = "button";
      rm.title = "移除";
      rm.onclick = () => {
        cfgEnabledModels = cfgEnabledModels.filter((m) => m !== id);
        if (cfgEditingModel === id) cfgEditingModel = "";
        renderSourceModels();
        fillModelCatalog();
      };
      actions.appendChild(rm);
      item.appendChild(modelItemHead(id, { tags, actions }));
      if (cfgEditingModel === id) {
        item.appendChild(modelLimitRow(limitSourceId, id));
        item.appendChild(modelThinkingLevelRow(id));
      }
      box.appendChild(item);
    }
    return;
  }

  if (cfgSourceModels.length === 0) {
    box.appendChild(el("div", "muted", "（还没有模型；在下方添加模型 ID）"));
  }
  for (const m of cfgSourceModels) {
    const item = el("div", "cfg-model-item");
    const tags = el("span", "cfg-model-tags");
    if (m.reasoning) tags.appendChild(el("span", "provider-tab-badge", "推理"));
    if ((m.input ?? []).includes("image")) tags.appendChild(el("span", "provider-tab-badge", "图片"));
    tags.appendChild(el("span", "muted", `${m.contextWindow ?? 128000} / ${m.maxTokens ?? 16384}`));
    // 票 #267 AC-4：操作入口收进独立容器，与 ID/徽标不挤在一层；
    // 默认勾选控件的预留槽位（控件本体由默认模型票提供，这里只占位）。
    const actions = el("div", "cfg-model-actions");
    // 票 #269：#267 预留的槽位里放入默认勾选控件本体（AC-2/AC-5）；
    // 未保存的新建草稿没有服务端模型，只留空槽位。
    const defaultSlot = el("span", "cfg-model-default-slot");
    if (source) defaultSlot.appendChild(defaultModelCheck(source.id, m.id));
    actions.appendChild(defaultSlot);
    const rm = el("button", "cfg-chip-remove", "×");
    rm.type = "button";
    rm.title = "移除";
    rm.onclick = () => {
      cfgSourceModels = cfgSourceModels.filter((x) => x.id !== m.id);
      if (cfgEditingModel === m.id) cfgEditingModel = "";
      renderSourceModels();
    };
    actions.appendChild(rm);
    item.appendChild(modelItemHead(m.id, { tags, actions }));
    // 票 #210：每个模型一行并发上限（AC-1）+ 占用/上限/排队展示（AC-2）。
    item.appendChild(modelLimitRow(source.id, m.id));
    // 票 #441 AC-2：能力编辑由「点条目本身」展开（入口不再是 ⚙ 按钮）。
    if (cfgEditingModel === m.id) item.appendChild(modelCapabilityEditor(m));
    box.appendChild(item);
  }
}

/** 模型能力编辑（推理 / 图片 / 上下文 / 输出上限）——能力是模型级的。 */
function modelCapabilityEditor(model) {
  const wrap = el("div", "cfg-model-detail");
  const reasoning = el("input");
  reasoning.type = "checkbox";
  reasoning.checked = !!model.reasoning;
  const rLabel = el("label", "cfg-inline");
  rLabel.appendChild(reasoning);
  rLabel.appendChild(document.createTextNode(" 推理模型（思考块）"));
  wrap.appendChild(rLabel);

  const vision = el("input");
  vision.type = "checkbox";
  vision.checked = (model.input ?? ["text"]).includes("image");
  const vLabel = el("label", "cfg-inline");
  vLabel.appendChild(vision);
  vLabel.appendChild(document.createTextNode(" 支持图片输入"));
  wrap.appendChild(vLabel);

  // 票 #308 AC-1：勾选推理模型时才渲染「思考等级」下拉（选项为空 = 不渲染）。
  let thinkingSel = null;
  const thinkingOptions = thinkingLevelEditorOptions(model);
  if (thinkingOptions.length > 0) {
    thinkingSel = el("select", "cfg-thinking-select");
    for (const level of thinkingOptions) {
      const opt = document.createElement("option");
      opt.value = level;
      opt.textContent = thinkingLevelOptionText(level);
      thinkingSel.appendChild(opt);
    }
    // 已存等级回填；未设置 / 集合外的值选中 off（写回时总有显式取值，AC-2）。
    thinkingSel.value = THINKING_LEVEL_ALL.includes(model.thinkingLevel) ? model.thinkingLevel : "off";
    const tRow = el("label", "cfg-inline");
    tRow.appendChild(el("span", "muted", " 思考等级"));
    tRow.appendChild(thinkingSel);
    wrap.appendChild(tRow);
  }

  const ctx = el("input");
  ctx.type = "number";
  ctx.min = "1024";
  ctx.step = "1024";
  ctx.placeholder = "上下文窗口";
  ctx.value = model.contextWindow ?? "";
  ctx.className = "cfg-num";
  const max = el("input");
  max.type = "number";
  max.min = "256";
  max.step = "256";
  max.placeholder = "最大输出";
  max.value = model.maxTokens ?? "";
  max.className = "cfg-num";
  const nums = el("div", "cfg-inline");
  nums.style.gap = "8px";
  nums.style.flexWrap = "wrap";
  nums.appendChild(el("span", "muted", "上下文 / 输出"));
  nums.appendChild(ctx);
  nums.appendChild(max);
  wrap.appendChild(nums);

  const apply = () => {
    const input = vision.checked ? ["text", "image"] : ["text"];
    const patch = {
      id: model.id,
      name: model.name ?? "",
      reasoning: reasoning.checked,
      input,
      contextWindow: ctx.value || undefined,
      maxTokens: max.value || undefined,
      // 票 #308 AC-2：思考等级写回模型定义；非推理模型不保留等级（清空）。
      thinkingLevel: thinkingSel ? thinkingSel.value : null,
    };
    cfgSourceModels = cfgSourceModels.map((m) => (m.id === model.id ? { ...m, ...patch } : m));
    renderSourceModels();
  };
  reasoning.onchange = apply;
  vision.onchange = apply;
  ctx.onchange = apply;
  max.onchange = apply;
  return wrap;
}

/** 模型目录（票 #441 AC-3）：逐项列表，每项后面一个 ➕ 按钮；已添加的项不再列出。 */
function fillModelCatalog() {
  const box = document.getElementById("cfg-model-catalog-list");
  if (!box) return;
  box.innerHTML = "";
  const chosen = new Set(cfgEnabledModels.concat(cfgSourceModels.map((m) => m.id)));
  const list = cfgModelsCatalog.filter((m) => !chosen.has(m));
  if (list.length === 0) {
    box.appendChild(el("div", "muted", "（没有可添加的模型）"));
    return;
  }
  for (const id of list) {
    const row = el("div", "cfg-model-catalog-item");
    row.appendChild(el("span", "cfg-model-catalog-id", id));
    const add = el("button", "cfg-model-catalog-add", "➕");
    add.type = "button";
    add.title = `添加模型 ${id}`;
    add.onclick = () => addModel(id);
    row.appendChild(add);
    box.appendChild(row);
  }
}

/** 添加一个模型：内置来源 → 加入白名单；自建来源 → 加入模型定义。 */
function addModel(modelId) {
  const id = (modelId || "").trim();
  if (!id) return;
  const source = sourceById(cfgCurrentSource);
  const builtin = source ? !!source.builtin : !!(cfgNewSource?.builtin);
  if (builtin) {
    if (!cfgEnabledModels.includes(id)) cfgEnabledModels.push(id);
  } else if (!cfgSourceModels.some((m) => m.id === id)) {
    cfgSourceModels.push({
      id,
      name: "",
      reasoning: false,
      input: ["text"],
      contextWindow: 128000,
      maxTokens: 16384,
    });
  }
  renderSourceModels();
  fillModelCatalog();
}

/** 选中一个来源：填表单（模型配置全在右侧配置页里，左栏不再展开子模型）。 */
function selectSource(id) {
  cfgCurrentSource = id;
  cfgNewSource = null;
  cfgEditingModel = "";
  const source = sourceById(id);
  cfgEnabledModels = source ? [...sourceModelIds(source)] : [];
  cfgSourceModels = source && !source.builtin ? (source.models ?? []).map((m) => ({ ...m })) : [];
  // 票 #210 F-1：上限输入从已存配置回填（不回填会把已存上限在下次保存时抹掉）。
  cfgModelLimits = initModelLimits(source);
  // 票 #308 AC-3：思考等级同样从已存配置回填（不回填会在下次保存时抹掉已存值）。
  cfgModelThinkingLevels = initModelThinkingLevels(source);
  cfgModelsCatalog = [];
  renderSourceTree();
  renderSourceForm();
  fillModelCatalog();
}

/** 保存当前来源。 */
function sourceFormPayload() {
  const source = sourceById(cfgCurrentSource);
  const draft = cfgNewSource;
  const keyInput = document.getElementById("source-key");
  const builtin = draft ? !!draft.builtin : !!source.builtin;
  const payload = {
    id: (draft ? draft.id : source.id) ?? "",
    name: document.getElementById("source-name").value,
    baseUrl: document.getElementById("source-baseurl").value,
    apiKey: keyInput.dataset.masked === "true" ? undefined : (keyInput.value || undefined),
  };
  if (!builtin) {
    payload.api = document.getElementById("source-api").value;
    payload.models = cfgSourceModels.map((m) => ({
      id: m.id,
      name: m.name ?? "",
      reasoning: !!m.reasoning,
      input: m.input ?? ["text"],
      contextWindow: m.contextWindow || undefined,
      maxTokens: m.maxTokens || undefined,
      // 票 #308 AC-2：自建模型的默认思考等级写在 models[] 条目上；
      // 非推理模型不提交（= 未设置）。
      thinkingLevel: m.reasoning && THINKING_LEVEL_ALL.includes(m.thinkingLevel) ? m.thinkingLevel : undefined,
    }));
    payload.enabledModels = cfgEnabledModels;
  } else {
    payload.enabledModels = cfgEnabledModels;
  }
  // 默认模型只由模型条目上的「设为默认」勾选设置（票 #269），
  // 保存表单不隐式改变默认模型（AC-6）。
  payload.setDefault = false;
  payload.defaultModelId = undefined;
  // 票 #210：并发上限按「该来源可见的模型」收集；非法输入在保存时被拒绝（AC-1）。
  const visibleIds = builtin ? cfgEnabledModels : cfgSourceModels.map((m) => m.id);
  const collected = collectModelLimits(visibleIds);
  payload.modelLimits = collected.limits ?? {};
  payload.modelLimitsError = collected.error ?? null;
  // 票 #308 AC-3：内置来源已启用模型的思考等级经顶层 modelThinkingLevels 表提交
  //（与 modelLimits 同形；空 = 未设置 = 不写）。自建来源没有该行 → 空表，
  // 自建模型的默认在 models[] 条目的 thinkingLevel 上（后端合并按来源隔离）。
  const thinkingLevels = {};
  if (builtin) {
    for (const id of cfgEnabledModels) {
      const level = cfgModelThinkingLevels[id];
      if (THINKING_LEVEL_ALL.includes(level)) thinkingLevels[id] = level;
    }
  }
  payload.modelThinkingLevels = thinkingLevels;
  // 票 #206：重试次数——0 是合法值（不重试），必须原样提交；
  // 非法输入不发起保存，由界面展示错误（AC-4）。
  const retry = parseSourceRetryInput(document.getElementById("source-retry").value);
  payload.retryError = retry.error ?? null;
  if (retry.value !== undefined) payload.retry = { maxRetries: retry.value };
  return payload;
}

/** 「＋ 添加」面板：内置来源（从目录选）+ 自建来源（手填）。 */
function renderAddSourcePanel() {
  const panel = document.getElementById("add-provider-panel");
  panel.innerHTML = "";
  const configured = new Set(cfgSources.map((s) => s.id));
  const candidates = cfgCatalog.filter((p) => !configured.has(p.id));
  panel.appendChild(el("div", "provider-add-title", "内置提供商"));
  if (candidates.length === 0) {
    panel.appendChild(el("div", "muted", "全部内置提供商都已添加"));
  }
  for (const p of candidates) {
    const b = el("button", "provider-add-item", p.name);
    b.type = "button";
    b.onclick = async () => {
      const r = await fetch("/api/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: p.id, enabledModels: [] }),
      });
      const data = await r.json();
      if (!r.ok) {
        alert(data.error || "添加失败");
        return;
      }
      panel.classList.add("hidden");
      await reloadModelSettings(p.id);
    };
    panel.appendChild(b);
  }

  panel.appendChild(el("div", "provider-add-title", "自建提供商"));
  const idInput = el("input");
  idInput.type = "text";
  idInput.placeholder = "提供商 ID，如 local-qwen";
  idInput.className = "provider-add-input";
  const nameInput = el("input");
  nameInput.type = "text";
  nameInput.placeholder = "显示名称（可选）";
  nameInput.className = "provider-add-input";
  const urlInput = el("input");
  urlInput.type = "text";
  urlInput.placeholder = "Base URL，如 http://192.168.1.10:8000/v1";
  urlInput.className = "provider-add-input";
  const modelInput = el("input");
  modelInput.type = "text";
  modelInput.placeholder = "模型 ID（逗号分隔，如 qwen3-35b-a3b）";
  modelInput.className = "provider-add-input";
  const apiSel = document.createElement("select");
  apiSel.className = "provider-add-input";
  for (const api of cfgApis) {
    const o = document.createElement("option");
    o.value = api;
    o.textContent = api === "openai-completions" ? "OpenAI 兼容" : "Anthropic 兼容";
    apiSel.appendChild(o);
  }
  panel.appendChild(idInput);
  panel.appendChild(nameInput);
  panel.appendChild(urlInput);
  panel.appendChild(apiSel);
  panel.appendChild(modelInput);
  const create = el("button", "provider-add-item", "创建自建提供商");
  create.type = "button";
  create.onclick = async () => {
    const id = idInput.value.trim();
    if (!id) {
      alert("请填写提供商 ID（小写字母开头）");
      return;
    }
    // 票 #440：允许先建空壳提供商（模型可空），之后再往里面加模型。
    const modelIds = modelInput.value.split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean);
    const r = await fetch("/api/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id,
        name: nameInput.value.trim(),
        baseUrl: urlInput.value.trim(),
        api: apiSel.value,
        models: modelIds.map((mid) => ({ id: mid })),
      }),
    });
    const data = await r.json();
    if (!r.ok) {
      alert(data.error || "创建失败");
      return;
    }
    panel.classList.add("hidden");
    await reloadModelSettings(id);
  };
  panel.appendChild(create);
}

/** 重新拉取模型设置数据（保存/删除后调用）。 */
async function reloadModelSettings(selectId) {
  setCfgSettings(await (await fetch("/api/settings")).json());
  cfgSources = cfgSettings.sources ?? [];
  cfgCatalog = cfgSettings.catalog ?? [];
  cfgApis = cfgSettings.apis ?? [];
  if (selectId) cfgCurrentSource = selectId;
  if (!cfgSources.some((s) => s.id === cfgCurrentSource)) {
    cfgCurrentSource = cfgSettings.defaultModel?.provider ?? cfgSources[0]?.id ?? "";
  }
  renderSourceTree();
  if (cfgCurrentSource) selectSource(cfgCurrentSource);
  else {
    document.getElementById("source-form").classList.add("hidden");
    document.getElementById("provider-empty").classList.remove("hidden");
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

// 退出登录（票 #377 AC-5）：POST /api/auth/logout 由服务端删会话 + 清 cookie；
// 成功后跳 /login（登录页在认证外侧）；失败不跳，后续请求会被认证层自然分流到登录页。
async function logout() {
  const res = await fetch("/api/auth/logout", { method: "POST" });
  if (res.ok) location.href = "/login";
}
document.getElementById("logout-btn").onclick = logout;

document.getElementById("settings-modal").onclick = (ev) => {
  if (ev.target.id === "settings-modal") closeSettings();
};

// ─── 系统设置弹窗（两栏：左侧导航 + 右侧内容） ────────────────────────────────────────
let settingsLoadedTabs = new Set();

async function openSettingsModal(tab) {
  const modal = document.getElementById("settings-modal");
  // 票 #473（AC-1）：弹窗已打开时忽略重复点击（不重走 open 流程）。
  if (!modal.classList.contains("hidden")) return;
  modal.classList.remove("hidden");
  await switchSettingsTab(tab);
  // 模型 Tab：拉取来源树数据（来源 + 模型 + 默认模型）
  await reloadModelSettings();
}

document.addEventListener("keydown", (ev) => {
  if (ev.key === "Escape" && !document.getElementById("settings-modal").classList.contains("hidden")) closeSettings();
  if (ev.key === "Escape") closeActiveSessionsModal();
});

async function switchSettingsTab(tab) {
  for (const btn of document.querySelectorAll(".drawer-nav-item")) {
    btn.classList.toggle("active", btn.dataset.tab === tab);
  }
  for (const id of ["tab-models", "tab-skills", "tab-mcp", "tab-maintenance", "tab-system"]) {
    document.getElementById(id).classList.toggle("hidden", id !== `tab-${tab}`);
  }
  if (tab === "models") return;
  const panel = document.getElementById(`tab-${tab}`);
  if (!settingsLoadedTabs.has(tab)) {
    settingsLoadedTabs.add(tab);
    if (tab === "skills") await renderDrawerSkills(panel);
    if (tab === "mcp") await renderDrawerMcp(panel);
    if (tab === "maintenance") await renderDrawerMaintenance(panel);
    if (tab === "system") await renderDrawerSystem(panel);
  }
}

for (const btn of document.querySelectorAll(".drawer-nav-item")) {
  btn.addEventListener("click", () => switchSettingsTab(btn.dataset.tab));
}

// ─── 两栏弹窗（复用系统设置的骨架：左侧模块导航 + 右侧内容） ─────────────────
/**
 * 打开一个「左侧模块导航 + 右侧内容」的弹窗，DOM 结构与系统设置完全一致
 * （modal-content modal-settings → modal-head + modal-settings-body → drawer-nav + drawer-content）。
 * sections: [{ id, label, render(container) }]，render 可以是异步的（内容稍后补进容器）。
 * releaseKey（票 #473）：传入时，任何关闭路径（× / 遮罩 / Esc / 调用方 close）
 * 都会释放该防重入口 key，保证关掉后可再次打开。
 * onClose（票 #475 AC-4）：任何关闭路径在 remove + release 之后回调（可缺省），
 * 调用方用它做关闭后的副作用（如项目设置关闭后 refresh）。
 * 返回 { overlay, modal, foot, show, close }：foot 用来放取消 / 保存等常驻操作按钮。
 */
export function openSectionedModal({ title, sections, releaseKey = null, onClose = null }) {
  const overlay = el("div", "drawer-submodal-backdrop");
  const modal = el("div", "modal-content modal-settings sectioned-modal");
  modal.setAttribute("role", "dialog");
  modal.setAttribute("aria-modal", "true");
  modal.tabIndex = -1;

  const head = el("div", "modal-head");
  head.appendChild(el("h2", "", title));
  const closeBtn = el("button", "close-btn", "×");
  closeBtn.type = "button";
  closeBtn.setAttribute("aria-label", "关闭");
  head.appendChild(closeBtn);
  modal.appendChild(head);

  const body = el("div", "modal-body modal-settings-body");
  const nav = el("nav", "drawer-nav");
  const content = el("section", "drawer-content");
  const tabs = new Map();
  for (const section of sections) {
    const item = el("button", "drawer-nav-item", section.label);
    item.type = "button";
    item.dataset.section = section.id;
    nav.appendChild(item);
    const tab = el("div", "drawer-tab");
    tabs.set(section.id, tab);
    content.appendChild(tab);
  }
  body.append(nav, content);
  modal.appendChild(body);

  const foot = el("div", "sectioned-modal-foot");
  modal.appendChild(foot);

  const close = () => {
    overlay.remove();
    if (releaseKey) releaseModal(releaseKey);
    if (onClose) onClose();
  };
  closeBtn.onclick = close;
  overlay.onclick = (event) => { if (event.target === overlay) close(); };
  // Esc 关闭当前弹窗：监听放在 modal 上并阻止冒泡，避免连带关掉底层的系统设置。
  modal.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    event.stopPropagation();
    close();
  });
  overlay.appendChild(modal);
  document.body.appendChild(overlay);

  function show(id) {
    for (const [key, tab] of tabs) tab.classList.toggle("hidden", key !== id);
    for (const item of nav.querySelectorAll(".drawer-nav-item")) {
      item.classList.toggle("active", item.dataset.section === id);
    }
  }
  for (const item of nav.querySelectorAll(".drawer-nav-item")) {
    item.onclick = () => show(item.dataset.section);
  }
  for (const section of sections) {
    const tab = tabs.get(section.id);
    const fail = (error) => tab.appendChild(el("div", "form-status err", `❌ ${error.message}`));
    try {
      const result = section.render(tab);
      // render 允许是异步的（如报告组要拉接口）：失败原因显示在模块里，不静默吞掉。
      if (result && typeof result.then === "function") result.catch(fail);
    } catch (error) {
      fail(error);
    }
  }
  show(sections[0]?.id);
  modal.focus();
  return { overlay, modal, foot, show, close };
}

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
function createPromptEditor({ value }) {
  const textarea = document.createElement("textarea");
  textarea.className = "agent-prompt-textarea";
  textarea.spellcheck = false;   // 透明文字上不画波浪线
  textarea.value = value ?? "";

  const count = el("div", "muted agent-prompt-count");
  const updateCount = () => { count.textContent = `${textarea.value.length} 字`; };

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
async function appendReportBindingGroup(container, { project, selectedValues }) {
  let groups = [];
  try {
    const res = await fetch(`/api/reports/groups?${new URLSearchParams({ project })}`);
    if (res.ok) groups = (await res.json()).groups ?? [];
  } catch {
    /* 报告接口故障不该挡住角色编辑 */
  }
  appendAgentCheckboxGroup(container, {
    title: "报告组",
    description: groups.length
      ? "勾选它可以写入的报告组。绑定后才有 report_publish / report_list / report_read / report_delete 工具；不勾选则不能写报告。可见性只能由人在左栏「报告」里调整。"
      : "当前项目还没有报告组。先在左栏「报告」分组右侧 ＋ 新建一个，再回来勾选。",
    choices: groups.map((group) => ({ value: group.slug, label: group.name, note: group.slug })),
    selectedValues,
  });
}

function appendAgentCheckboxGroup(container, {
  title,
  description,
  choices,
  selectedValues,
  disabledWhen = () => false,
  checkedWhen = (choice) => selectedValues.has(choice.value),
  onChange = () => {},
}) {
  const section = el("section", "agent-editor-section");
  const titleEl = el("div", "agent-editor-section-title", title);
  titleEl.appendChild(helpTip(description));
  section.appendChild(titleEl);
  const grid = el("div", "agent-option-grid");
  if (choices.length === 0) grid.appendChild(el("div", "muted", "（暂无可选项）"));
  const items = [];
  for (const choice of choices) {
    const label = el("label", "agent-option");
    if (choice.note) label.title = choice.note;
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.value = choice.value;
    checkbox.onchange = () => {
      if (checkbox.checked) selectedValues.add(choice.value);
      else selectedValues.delete(choice.value);
      onChange(choice);
      refresh();
    };
    label.appendChild(checkbox);
    const text = el("span", "agent-option-text", choice.label);
    label.appendChild(text);
    if (choice.note) label.appendChild(el("span", "agent-option-note", choice.note));
    grid.appendChild(label);
    items.push({ choice, label, checkbox });
  }
  // disabledWhen / checkedWhen 都是纯函数，统一在这里应用，便于联动（如启用 skill 后锁住 read）。
  function refresh() {
    for (const { choice, label, checkbox } of items) {
      const disabled = disabledWhen(choice);
      checkbox.disabled = disabled;
      checkbox.checked = checkedWhen(choice);
      label.classList.toggle("agent-option-disabled", disabled);
    }
  }
  refresh();
  section.appendChild(grid);
  container.appendChild(section);
  return { refresh };
}

/** 拉取工具目录：分组 + 可用性 + 锁定原因。role=assistant|agent 决定 subagent 是否可勾。
 *  同时带回 MCP 的连接状态（mcpStatus），供弹窗显示“配了却没连上”的服务。 */
/** 删除 Agent（带子树确认）。
 *  第一次请求不带 recursive：无后代时与改造前一致直接删除；
 *  有后代时后端只返回影响面清单（不改文件），界面展示完整子树并要求确认，
 *  确认后再带 recursive:true 递归删除。 */
async function deleteAgentWithSubtreeConfirm({ project, name, path = null, scope }) {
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
  if (!first.response.ok) return { error: first.data.error || "删除失败" };
  if (first.data.needsConfirm) {
    const affected = first.data.affected ?? [];
    const lines = affected.map((item) => `- ${item.path}`).join("\n");
    if (!confirm(`删除「${path ?? name}」会一并删除以下 ${affected.length} 个 Agent：\n${lines}\n\n确认继续？`)) {
      return { cancelled: true };
    }
    const second = await post(true);
    if (!second.response.ok) return { error: second.data.error || "删除失败" };
  }
  return { ok: true };
}

async function fetchToolCatalog(role = "agent", project = null, agentPath = null) {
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

/** 工具分组面板：内置 / 系统 / 报告 / 高级各成一组。
 *  不可用项置灰并显示原因，锁定项显示 🔒（例如助理的 subagent）。 */
function appendToolGroups(container, { catalog, selected, onChange = () => {} }) {
  const section = el("section", "agent-editor-section");
  const toolsTitle = el("div", "agent-editor-section-title", "工具");
  toolsTitle.appendChild(helpTip("勾选即启用，没勾就是没有（不会自动继承）。灰掉的是当前角色不可用项。"));
  section.appendChild(toolsTitle);
  const items = [];
  for (const group of catalog.groups ?? []) {
    const block = el("div", "tool-group");
    block.appendChild(el("div", "tool-group-title", group.name));
    const grid = el("div", "agent-option-grid");
    for (const tool of group.tools ?? []) {
      const label = el("label", "agent-option");
      if (tool.reason) label.title = tool.reason;
      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.value = tool.name;
      // locked = 平台强制项（后端每次都会补回），不可取消勾选。
      checkbox.disabled = tool.available === false || tool.locked === true;
      checkbox.checked = selected.has(tool.name) || tool.locked === true;
      // 强制项也计入提交集：它必然生效，提交与否不影响后端结果。
      if (tool.locked === true) selected.add(tool.name);
      checkbox.onchange = () => {
        if (checkbox.checked) selected.add(tool.name);
        else selected.delete(tool.name);
        onChange();
      };
      label.appendChild(checkbox);
      label.appendChild(el("span", "agent-option-text", tool.label ?? tool.name));
      if (tool.locked) label.appendChild(el("span", "agent-option-note", "🔒 必需"));
      else if (tool.available === false) label.appendChild(el("span", "agent-option-note", tool.reason ?? "不可用"));
      if (tool.available === false) label.classList.add("agent-option-disabled");
      grid.appendChild(label);
      items.push({ tool, checkbox, label });
    }
    block.appendChild(grid);
    section.appendChild(block);
  }
  if (!(catalog.groups ?? []).length) section.appendChild(el("div", "muted", "（工具目录为空）"));
  container.appendChild(section);
  return {
    refresh() {
      for (const { tool, checkbox } of items) {
        checkbox.checked = selected.has(tool.name) || tool.locked === true;
        checkbox.disabled = tool.available === false || tool.locked === true;
      }
    },
  };
}

/** MCP 面板：每个 server 一行「整组」开关 + 子工具。
 *  整组勾 → 落盘 mcps，不收窄；只勾部分 → 落盘 mcps + mcpTools（该 server 收窄）。
 *  收集规则与服务端一致：mcpTools 里出现的 server 按勾选收窄，没出现的给全部。
 *
 *  catalog = 已连接的 server 及其工具；status = 全部配置过的 server 及其连接状态。
 *  两者的差集（配了但没连上）也会列出来，但置灰不可选 —— 让人看得见「为什么没工具」，
 *  而不是只看到 productdb 一个，怀疑自己是不是配错了。 */
function appendMcpPicker(container, { catalog, status = [], selectedServers, selectedTools, isEnabled }) {
  const section = el("section", "agent-editor-section");
  const mcpTitle = el("div", "agent-editor-section-title", "MCP 工具");
  mcpTitle.appendChild(helpTip("勾「整组」= 该服务全部工具；只勾部分工具则按勾选收窄。未连接或已停用的服务不可选。"));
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
      ? (info?.error || (enabled ? "未连接" : "已停用"))
      : null;
    head.appendChild(el("span", "agent-option-text", connected ? `${server}（整组）` : `${server}（不可选）`));
    head.appendChild(el("span", "agent-option-note", connected ? `${allNames.length} 个工具` : reason));
    if (!connected) {
      head.title = `连接失败：${reason}`;
      row.classList.add("tool-group-offline");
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
      for (const child of row.childBoxes) {
        child.box.disabled = disabled;
        child.box.checked = st.picked.has(child.name);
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
  if (!rows.length) section.appendChild(el("div", "muted", "（还没有配置任何 MCP 服务）"));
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

/** 拉取技能库（项目参数决定是否包含项目私有 skill）。 */
async function fetchSkillLibrary(project) {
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
function skillChoicesFor(library, referenced) {
  const known = new Set(library.map((skill) => skill.name));
  const missing = (referenced ?? []).filter((name) => !known.has(name));
  return [
    ...missing.map((name) => ({ value: name, label: `${name}（已不存在）`, note: "请取消勾选，或重新上传同名 skill" })),
    ...library.map((skill) => ({
      value: skill.name,
      label: skill.enabled ? skill.name : `${skill.name}（已全局停用）`,
      note: skill.error ? `⚠ ${skill.error}` : (skill.description || "（无描述）"),
      config: skill,
    })),
  ];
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
async function appendDirectAgentsSection(container, {
  project,
  level,
  parentPath = null,
  selectedGlobals = null,
  readOnly = false,
}) {
  const section = el("section", "agent-editor-section direct-agents-section");
  const directTitle = el("div", "agent-editor-section-title", "直属 Agent");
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
    tag: agent.scope === "meta" ? "元项目" : "项目",
    meta: [
      agent.model,
      (agent.reports ?? []).length ? `报告组 ${agent.reports.join("、")}` : null,
      agent.locked ? "已锁定" : null,
      agent.parentMissing ? "上级失效" : null,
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
      if (result.error) { alert(result.error); return; }
      if (result.cancelled) return;
      await refresh();
      await reload();
    },
  });

  const addButton = (label, title, onOpen) => {
    const add = el("button", "btn-secondary direct-agents-add", label);
    add.type = "button";
    add.title = title;
    add.onclick = onOpen;
    return add;
  };

  const reload = async () => {
    list.replaceChildren();
    // 票 #158：元项目与业务项目同一套管理入口；后端按 scope 落库，元项目固定 scope=meta。
    const rowScope = project === state?.metaProject ? "meta" : "project";
    if (level === "assistant") {
      tipHost.replaceChildren(helpTip("直属 Agent 恒定启用，保存即生效。"));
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
        list.appendChild(addButton("＋ 新建直属 Agent", "在项目根层新建直属 Agent", () => openAgentEditor({
          scope: rowScope,
          project,
          parentPath: null,
          onSaved: async () => { await reload(); },
        })));
      }

      for (const agent of projectRoots) list.appendChild(projectAgentRow(agent, reload));

      if (orphans.length > 0) {
        list.appendChild(el("div", "muted direct-agents-orphan-title", "上级失效的 Agent（上级定义不在，可在这里删除）"));
        for (const agent of orphans) list.appendChild(projectAgentRow(agent, reload));
      }

      if (projectRoots.length === 0 && orphans.length === 0) {
        list.appendChild(el("div", "muted", "（还没有直属 Agent）"));
      }
      return;
    }

    // level === "agent"：只列它的直属 Agent 一层。
    tipHost.replaceChildren(helpTip("这里只列这个 Agent 的直属 Agent；更深一层在各自的配置弹窗里管理。"));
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
      list.appendChild(addButton("＋ 新建直属 Agent", "在这个 Agent 下面新建直属 Agent", () => openAgentEditor({
        scope: rowScope,
        project,
        parentPath,
        onSaved: async () => { await reload(); },
      })));
    }

    for (const agent of children) list.appendChild(projectAgentRow(agent, reload));

    if (children.length === 0) {
      list.appendChild(helpTip("这个 Agent 现在没有直属 Agent，因此不会装配 subagent 派发工具。"));
    }
  };

  await reload();
  return { reload };
}

/** 直属 Agent 列表的一行：图标 + 名称 + 来源标签 + 摘要 + 操作。 */
function directAgentRow({ agent, tag, meta, readOnly, onEdit, onDelete, checkbox = null }) {
  const row = el("div", "direct-agent-row");
  if (checkbox) {
    const label = el("label", "direct-agent-enable");
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = checkbox.checked;
    box.onchange = () => checkbox.onChange(box.checked);
    label.appendChild(box);
    label.appendChild(el("span", "", "启用"));
    row.appendChild(label);
  }
  row.appendChild(el("span", "direct-agent-icon", agent.icon || DEFAULT_ICONS.agent));
  const info = el("div", "direct-agent-info");
  info.appendChild(el("div", "direct-agent-name", agent.name));
  const parts = Array.isArray(meta) ? meta.filter(Boolean) : (meta ? [meta] : []);
  if (parts.length) info.appendChild(el("div", "direct-agent-meta", parts.join(" · ")));
  row.appendChild(info);
  row.appendChild(el("span", "direct-agent-tag", tag));
  if (onEdit) {
    const edit = el("button", "btn-secondary direct-agent-btn", "编辑");
    edit.type = "button";
    edit.onclick = onEdit;
    row.appendChild(edit);
  }
  if (onDelete) {
    const remove = el("button", "btn-secondary direct-agent-btn drawer-danger", "删除");
    remove.type = "button";
    const lockedDelete = Boolean(agent.locked);
    remove.disabled = lockedDelete;
    remove.title = lockedDelete ? "已锁定（locked=true），不可删除" : "删除这个直属 Agent（会连带它的后代）";
    // 票 #473（AC-3）：删除请求在途期间 disable + 文案变化，避免重复触发删除。
    remove.onclick = async () => {
      remove.disabled = true;
      remove.textContent = "删除中…";
      try {
        await onDelete();
      } finally {
        remove.disabled = lockedDelete;
        remove.textContent = "删除";
      }
    };
    row.appendChild(remove);
  }
  if (readOnly && !checkbox && !onEdit && !onDelete) {
    row.appendChild(el("span", "direct-agent-meta", "只读"));
  }
  return row;
}

/** 票 #388（AC-3/AC-5）/#389（AC-1/AC-2）：遗传提示词文本框内容 → 提交条目数组。一行一条，
 *  去首尾空白、忽略空行；全部为空 → 空数组（后端 normalizeHeredity 会把
 *  空数组归为 null = 清空，不会提交 [""]）。 */
function parseHeredityLines(text) {
  return String(text ?? "").split("\n").map((line) => line.trim()).filter(Boolean);
}

/** 启用了 skill 就必须有 read：返回联动函数，供 tools / skills 两个分组共用。 */
function skillReadLinkage(selectedSkills, selectedTools) {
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
const HEREDITY_UPSTREAM_EMPTY = "暂无遗传提示词";

/** 排除 self:true 的层（#431 AC-6：上级不含自己）。 */
function excludeSelfHeredityLayers(chain) {
  return (Array.isArray(chain) ? chain : []).filter((layer) => !layer.self);
}

/** 链 → 只读文本框内容：每条条目前缀 [来源] 单独一行，外→内（保留来源，不只列条目）。 */
function formatUpstreamHeredityText(chain) {
  return chain
    .map((layer) => layer.entries.map((entry) => `[${layer.source}] ${entry}`).join("\n"))
    .join("\n");
}

/**
 * 渲染「上级遗传提示词」只读文本框（#431 AC-2：只读 + 复用 .cfg-textarea）。
 * 无任何上级条目时显示「暂无遗传提示词」空态（不给空白框）。
 *
 * @param {object} options
 * @param {string} options.project   项目名
 * @param {string|null} options.path Agent 路径；助理/无确定路径时传 null（AC-5）
 * @param {boolean} [options.excludeSelf=true] 是否排除 self 层。编辑已落盘 Agent /
 *        助理时排除；新建 Agent 尚未落盘，取其上级路径的链时整条都是上级，不排除。
 */
async function appendUpstreamHeredityBox(container, { project, path, excludeSelf = true }) {
  container.appendChild(helpTip("上级遗传提示词（只读）：上级层按「系统 → 项目助理 → 祖先」从外到内继承，不含本层；一行一条，前缀 [来源]。"));
  let chain;
  try {
    const query = path ? `&path=${encodeURIComponent(path)}` : "";
    const response = await fetch(`/api/agents/heredity-preview?project=${encodeURIComponent(project)}${query}`);
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "加载失败");
    chain = data.chain ?? [];
  } catch (error) {
    container.appendChild(el("div", "muted agent-editor-section-desc", `⚠ 上级遗传提示词加载失败：${error.message}`));
    return;
  }
  const upstream = excludeSelf ? excludeSelfHeredityLayers(chain) : chain;
  // 无任何上级条目：沿用「暂无遗传提示词」语义的空态，不给空白框（AC-2）。
  if (upstream.length === 0) {
    container.appendChild(el("div", "muted heredity-upstream-empty", HEREDITY_UPSTREAM_EMPTY));
    return;
  }
  const box = document.createElement("textarea");
  box.className = "cfg-textarea agent-upstream-heredity-input";
  box.rows = 6;
  box.readOnly = true;
  box.value = formatUpstreamHeredityText(upstream);
  container.appendChild(box);
}

export async function openAgentEditor({ scope, project = null, existing = null, parentPath = null, onSaved = null }) {
  if (existing?.locked) {
    alert("该 Agent 已锁定（locked=true），不可编辑。可通过 tools:[] 软停用。");
    return;
  }
  // 元项目 Agent 的定义不依赖调用方传项目名：统一落到当前元项目。
  const resolvedProject = scope === "meta" && !project ? state?.metaProject ?? null : project;
  const isMeta = scope === "meta";
  const kind = isMeta ? "元项目 Agent" : "项目 Agent";
  const title = existing ? `编辑${kind} · ${existing.name}` : `新建${kind}`;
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
  const kind = isMeta ? "元项目 Agent" : "项目 Agent";
  // 票 #130 AC-2：MCP 配置只在本流程顶部取一次，启用判定与 MCP 模块共用同一份结果。
  const mcpServers = await fetchMcpConfig();

  const nameInput = document.createElement("input");
  nameInput.type = "text";
  nameInput.placeholder = "Agent 名（支持中文、字母、数字、-、_）";
  nameInput.value = existing?.name ?? "";
  const modelSelect = document.createElement("select");
  // 票 #308：settings 快照同时供思考等级下拉推导模型支持等级（复用同一次拉取）。
  const modelSettings = await populateAgentModelSelect(modelSelect, existing?.model ?? "");

  // 会话模式声明（票 #284 AC-8）：五选一下拉；未指定 = 空串 → 保存时落 null。
  const sessionModeSelect = document.createElement("select");
  for (const option of SESSION_MODE_OPTIONS) {
    const opt = document.createElement("option");
    opt.value = option.value;
    opt.textContent = option.label;
    sessionModeSelect.appendChild(opt);
  }
  sessionModeSelect.value = existing?.sessionMode ?? "";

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
    value: existing?.instructions || `你是一个专注、可靠的${kind}。请根据收到的任务完成工作，并返回简洁、准确的结果。`,
  });
  const instructions = promptEditor.textarea;

  // 票 #388（AC-2）：遗传提示词一行一条；existing.heredity 为 null/空 → 空文本框。
  const heredityInput = document.createElement("textarea");
  heredityInput.className = "cfg-textarea agent-heredity-input";
  heredityInput.rows = 10;
  heredityInput.placeholder = "一行一条遗传提示词，例如：回复用简体中文";
  heredityInput.value = (existing?.heredity ?? []).join("\n");

  // 票 #330：改图标入口从左栏头像搬进本弹窗，仅已落盘的 Agent 有图标可改
  //（新建 Agent 尚未落盘，没有图标可改）。保存走既有 /api/entities/icon，
  // 不碰其它字段；保存其它字段时后端未传 icon 保留现有值，两边互不覆盖。
  // 票 #451：系统设置里的「🌐 Agents」tab 已删除，元项目 Agent 的图标改入口
  // 统一放在本弹窗（与项目 Agent 同一条路径），避免能力随 tab 一起消失。
  let iconRowControl = null;
  if (!isNew) {
    const iconTarget = existing.path ?? existing.name;
    const iconPreview = el("span", `agent-avatar agent-avatar-${scope}`, existing.icon || DEFAULT_ICONS.agent);
    iconRowControl = el("div", "agent-icon-row", "");
    iconRowControl.appendChild(iconPreview);
    const changeIcon = el("button", "btn-secondary", "修改图标…");
    changeIcon.type = "button";
    changeIcon.onclick = () => {
      openIconPicker({
        title: `Agent 图标 · ${iconTarget}`,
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
      label: "⚙ 基本信息",
      render(container) {
        container.appendChild(formRow("名称", nameInput));
        if (iconRowControl) {
          container.appendChild(formRow("图标", iconRowControl));
        }
        if (isProject) {
          // 上级只读：新建时由入口决定，编辑时沿用现有上级；本期界面不提供移动。
          const parentWrap = el("div", "agent-parent-wrap");
          parentWrap.appendChild(el("div", "fixed-field", currentParent || "项目助理（根层）"));
          if (parentMissing) {
            // 失效告警是状态型文案（随上级定义是否存在变化），保持平铺（#433 AC-6）。
            parentWrap.appendChild(el("div", "muted agent-parent-hint", "⚠ 上级定义已失效（上级定义不在了）。请先恢复上级定义后再保存。"));
          }
          const parentRow = formRow("上级", parentWrap);
          if (!parentMissing) parentRow.firstChild.appendChild(helpTip("上级由创建入口决定；本期不支持在界面里移动 Agent。"));
          container.appendChild(parentRow);
        }
        container.appendChild(formRow("存放位置", el(
          "div",
          "fixed-field",
          `${isMeta ? "元项目" : "项目"}专属（${project}${currentParent ? `，上级 ${currentParent}` : "，直属助理"}）`,
        )));
        const modelRow = formRow("模型", modelSelect);
        modelRow.firstChild.appendChild(helpTip("只支持 provider/modelId 精确指定；不指定则跟随全局默认模型。"));
        container.appendChild(modelRow);
        // 票 #308 AC-4/AC-5：「模型」行下方的思考等级覆盖（未设置 = 跟随模型默认）。
        thinkingLevelForm = appendThinkingLevelSection(container, {
          modelSelect,
          settings: modelSettings,
          saved: existing?.thinkingLevel,
        });
        // 票 #284（AC-8）：会话模式声明——派发给这个 Agent 时该用新会话还是旧会话。
        const sessionModeRow = formRow("会话模式", sessionModeSelect);
        sessionModeRow.firstChild.appendChild(helpTip("派发时必须显式声明 session；强制声明（带 !）与调用冲突会报错，倾向声明冲突放行。"));
        container.appendChild(sessionModeRow);
        // 票 #114 AC-1：自动压缩开关 + 三个百分比（默认 90/80/30）。
        compactionForm = appendCompactionSection(container, { compaction: existing?.compaction });
      },
    },
    {
      id: "tools",
      label: "🧰 工具",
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
          description: "从全局技能库启用；勾选后自动附带 read（Skill 正文由模型读取）。未勾选则不注入任何 skill。",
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
        label: "👥 直属 Agent",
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
      label: "📄 报告组",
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
    label: "💬 提示词",
    async render(container) {
      container.classList.add("agent-prompt-tab");
      await appendUpstreamHeredityBox(container, { project, ...upstreamChain });
      container.appendChild(helpTip("下级传播提示词（heredity）：一行一条，按层级被这个 Agent 与它的后代继承；全部清空后保存会清除该 Agent 的遗传提示词。"));
      container.appendChild(heredityInput);
      container.appendChild(helpTip("角色提示词（instructions）会写进 Agent 定义文件，作为该角色的系统提示。"));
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
  const cancel = el("button", "btn-secondary", "取消");
  cancel.type = "button";
  cancel.onclick = close;
  const save = el("button", "btn-primary", "保存");
  save.type = "button";
  // 票 #473（AC-3）：请求期间 disable + 文案变化。
  const setSaving = (busy) => { save.disabled = busy; save.textContent = busy ? "保存中…" : "保存"; };
  if (parentMissing) {
    // 上级定义失效：保存会把异常状态固化，界面直接禁用并说明原因。
    save.disabled = true;
    save.title = "上级定义已失效：请先恢复上级定义";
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
      status.textContent = "❌ 需要名称";
      return;
    }
    if (!prompt) {
      status.className = "form-status err";
      status.textContent = "❌ 提示词不能为空";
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
      status.textContent = `❌ ${(await response.json()).error || "保存失败"}`;
      return;
    }
    close();
    await refresh();
    if (onSaved) await onSaved();
  };
}

// ── Skills Tab ──
// 技能库全局共享（文件只有一份）；角色在各自的配置页里勾选启用哪几个。
const SKILL_SOURCE_LABEL = { builtin: "内置", user: "用户", project: "项目" };

async function renderDrawerSkills(panel) {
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
      const tag = el("span", `tree-tag drawer-tag-${s.source}`);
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

/** 取 MCP 配置（服务器名 → 配置）：GET /api/mcp，失败按「没有配置」兜底。
 *  票 #130 AC-2：编辑器流程里只调用一次，别处复用它的返回值，不再各自 fetch。 */
async function fetchMcpConfig() {
  try {
    const response = await fetch("/api/mcp");
    if (!response.ok) return {};
    const data = await response.json();
    return data.mcpServers ?? {};
  } catch {
    return {};
  }
}

/** 面板要的两份数据：MCP 配置 + 连接状态。
 *  票 #130 AC-1：两个请求不互相依赖，用 Promise.all 一次并行发出，拿到结果再去渲染
 *  （原来先 await /api/mcp 再发 /api/mcp/status，白白串行等两次往返）。 */
async function fetchMcpPanelData() {
  const [cfg, status] = await Promise.all([
    fetch("/api/mcp").then((response) => response.json()),
    fetch("/api/mcp/status").then((response) => response.json()),
  ]);
  return { servers: Object.entries(cfg.mcpServers ?? {}), statusCatalog: status.servers ?? [] };
}

// ── MCP Tab ──
async function renderDrawerMcp(panel) {
  panel.innerHTML = `<div class="drawer-loading">加载中…</div>`;
  const render = async () => {
    const { servers, statusCatalog } = await fetchMcpPanelData();
    // 连接状态：没连上的 server 在列表里直接标出来（之前只写日志，界面上看不到）。
    const statusByServer = new Map(statusCatalog.map((entry) => [entry.server, entry]));
    panel.innerHTML = "";
    const head = el("div", "drawer-section-head");
    head.appendChild(el("h3", "", "🔌 MCP Servers"));
    const addBtn = el("button", "btn-secondary", "＋ 新增");
    addBtn.onclick = () => openMcpForm(null, render);
    head.appendChild(addBtn);
    const retryBtn = el("button", "btn-secondary", "↻ 重连失败项");
    retryBtn.title = "重新连接未连上的 MCP 服务（后台每分钟也会自动重试一次）";
    retryBtn.onclick = async () => {
      retryBtn.disabled = true;
      retryBtn.textContent = "重连中…";
      try {
        const res = await fetch("/api/mcp/retry", { method: "POST" });
        const data = await res.json();
        if (!data.ok) {
          alert(`重连失败：${data.error || "未知错误"}`);
        } else if (data.recovered?.length) {
          alert(`已重连：${data.recovered.join("、")}`);
        } else {
          alert("没有可重连的服务（失败的服务仍未恢复，请看下方错误原因）");
        }
      } catch (error) {
        alert(`重连失败：${error.message}`);
      }
      retryBtn.disabled = false;
      retryBtn.textContent = "↻ 重连失败项";
      await render();
    };
    head.appendChild(retryBtn);
    panel.appendChild(head);
    if (servers.length === 0) {
      panel.appendChild(el("div", "muted drawer-empty", "（还没有配置 MCP server）"));
      return;
    }
    for (const [name, config] of servers) {
      const row = el("div", "drawer-row");
      const left = el("div", "drawer-row-main");
      const title = el("div", "drawer-row-title");
      const type = config.url ? "http" : (config.command ? "stdio" : "?");
      title.textContent = `${name}  ·  ${type}${config.enabled === false ? " · 已禁用" : ""}`;
      left.appendChild(title);
      const desc = el("div", "muted drawer-row-desc");
      desc.textContent = config.description || (type === "stdio" ? config.command : config.url) || "（无描述）";
      left.appendChild(desc);
      // 连接状态：已连接 / 未连接（带原因）/ 已停用
      const stateLine = el("div", "mcp-state-line");
      if (config.enabled === false) {
        stateLine.className = "mcp-state-line muted";
        stateLine.textContent = "⏸ 已停用";
      } else if (statusByServer.get(name)?.connected) {
        const info = statusByServer.get(name);
        stateLine.className = "mcp-state-line ok";
        stateLine.textContent = `✅ 已连接 · ${info.tools?.length ?? 0} 个工具`;
      } else {
        const info = statusByServer.get(name);
        stateLine.className = "mcp-state-line err";
        stateLine.textContent = `❌ 未连接：${info?.error || "原因未知"}`;
        stateLine.title = info?.error || "";
      }
      left.appendChild(stateLine);
      row.appendChild(left);
      const acts = el("div", "drawer-row-actions");
      const toggle = document.createElement("input");
      toggle.type = "checkbox";
      toggle.checked = config.enabled !== false;
      toggle.title = "启停";
      toggle.onchange = async () => {
        await fetch("/api/mcp", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name, config: { ...config, enabled: toggle.checked } }),
        });
        settingsLoadedTabs.delete("mcp"); render();
      };
      acts.appendChild(toggle);
      const edit = el("button", "tree-settings", "✎");
      edit.title = "编辑";
      edit.onclick = () => openMcpForm({ name, config }, render);
      acts.appendChild(edit);
      const test = el("button", "btn-secondary mcp-test-button", "测试连接");
      test.type = "button";
      test.title = `测试 ${name} 并列出工具`;
      acts.appendChild(test);
      const del = el("button", "tree-settings drawer-danger", "🗑");
      del.title = "删除";
      del.onclick = async () => {
        if (!confirm(`确认删除 MCP server "${name}"？`)) return;
        await fetch("/api/mcp", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name, delete: true }),
        });
        settingsLoadedTabs.delete("mcp"); render();
      };
      acts.appendChild(del);
      row.appendChild(acts);
      panel.appendChild(row);
      const testResult = el("div", "mcp-test-result hidden");
      panel.appendChild(testResult);
      test.onclick = async () => {
        test.disabled = true;
        test.textContent = "测试中…";
        testResult.className = "mcp-test-result testing";
        testResult.textContent = "正在连接 MCP 并获取工具列表…";
        try {
          const response = await fetch("/api/mcp/test", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name }),
          });
          const data = await response.json();
          testResult.innerHTML = "";
          if (!response.ok || !data.ok) {
            testResult.className = "mcp-test-result error";
            testResult.appendChild(el("div", "mcp-test-title", `❌ MCP 不可用：${data.error || "连接失败"}`));
            return;
          }
          testResult.className = "mcp-test-result success";
          testResult.appendChild(el("div", "mcp-test-title", `✅ MCP 可用 · ${data.tools.length} 个工具`));
          if (data.tools.length === 0) {
            testResult.appendChild(el("div", "muted", "该 MCP 没有声明可调用工具。"));
          } else {
            const list = el("div", "mcp-tool-list");
            for (const tool of data.tools) {
              const item = el("div", "mcp-tool-item");
              item.appendChild(el("code", "mcp-tool-name", tool.name));
              if (tool.description) item.appendChild(el("span", "mcp-tool-description", tool.description));
              list.appendChild(item);
            }
            testResult.appendChild(list);
          }
        } catch (error) {
          testResult.className = "mcp-test-result error";
          testResult.textContent = `❌ 测试失败：${error.message}`;
        } finally {
          test.disabled = false;
          test.textContent = "测试连接";
        }
      };
    }
  };
  await render();
}

function openMcpForm(existing, onSaved) {
  // 票 #473（AC-1）：同一入口（同名 server / 新建）已打开时忽略重复点击。
  const key = `mcp-form:${existing?.name ?? "new"}`;
  if (!claimModal(key)) return;
  const isNew = !existing;
  const initName = existing?.name ?? "";
  const initCfg = existing?.config ?? { command: "", args: [], env: {}, enabled: true, exposure: "codemode" };
  const overlay = el("div", "drawer-submodal-backdrop");
  const form = el("div", "drawer-submodal");
  form.innerHTML = `
    <h3>${isNew ? "新增" : "编辑"} MCP server</h3>
    <div class="form-row"><label>name</label><input id="mcf-name" type="text" value="${initName}" ${isNew ? "" : "disabled"} placeholder="字母 / 数字 / _ / -"></div>
    <div class="form-row"><label>type</label>
      <select id="mcf-type">
        <option value="stdio" ${!initCfg.url ? "selected" : ""}>stdio</option>
        <option value="http" ${initCfg.url ? "selected" : ""}>http</option>
      </select>
    </div>
    <div id="mcf-stdio">
      <div class="form-row"><label>command</label><input id="mcf-cmd" type="text" value="${initCfg.command ?? ""}" placeholder="例如 npx -y @modelcontextprotocol/server-filesystem"></div>
      <div class="form-row form-row-stack"><label>args</label><textarea id="mcf-args" rows="2" placeholder="每行一个参数">${(initCfg.args ?? []).join("\n")}</textarea></div>
      <div class="form-row form-row-stack"><label>env (K=V 每行一组)</label><textarea id="mcf-env" rows="3" placeholder="API_KEY=xxx\nLOG_LEVEL=info">${Object.entries(initCfg.env ?? {}).map(([k,v]) => `${k}=${v}`).join("\n")}</textarea></div>
    </div>
    <div id="mcf-http" class="hidden">
      <div class="form-row"><label>url</label><input id="mcf-url" type="text" value="${initCfg.url ?? ""}" placeholder="https://..."></div>
      <div class="form-row form-row-stack"><label>headers (K=V 每行一组)</label><textarea id="mcf-headers" rows="3" placeholder="Authorization=Bearer xxx\nX-Custom=value">${Object.entries(initCfg.headers ?? {}).map(([k,v]) => `${k}=${v}`).join("\n")}</textarea></div>
    </div>
    <div class="form-row form-row-stack"><label>description</label><textarea id="mcf-desc" rows="2" placeholder="一句话说明这个 server 的作用">${initCfg.description ?? ""}</textarea></div>
    <div class="form-row"><label>exposure</label>
      <select id="mcf-exposure">
        <option value="codemode" ${initCfg.exposure === "codemode" || !initCfg.exposure ? "selected" : ""}>codemode</option>
        <option value="deferred" ${initCfg.exposure === "deferred" ? "selected" : ""}>deferred</option>
        <option value="direct" ${initCfg.exposure === "direct" ? "selected" : ""}>direct</option>
        <option value="hidden" ${initCfg.exposure === "hidden" ? "selected" : ""}>hidden</option>
      </select>
    </div>
    <div class="form-row"><label>timeout (秒)</label><input id="mcf-timeout" type="number" value="${initCfg.timeout ?? ""}" placeholder="默认 60"></div>
    <div class="form-row"><label>enabled</label><input id="mcf-enabled" type="checkbox" ${initCfg.enabled !== false ? "checked" : ""}></div>
    <div id="mcf-status" class="form-status"></div>
    <div class="form-actions">
      <button id="mcf-cancel" class="btn-secondary" type="button">取消</button>
      <button id="mcf-save" class="btn-primary" type="button">保存</button>
    </div>
  `;
  overlay.appendChild(form);
  document.body.appendChild(overlay);
  const close = () => { releaseModal(key); overlay.remove(); };
  form.querySelector("#mcf-cancel").onclick = close;
  overlay.onclick = (ev) => { if (ev.target === overlay) close(); };
  const typeSel = form.querySelector("#mcf-type");
  const sync = () => {
    form.querySelector("#mcf-stdio").classList.toggle("hidden", typeSel.value !== "stdio");
    form.querySelector("#mcf-http").classList.toggle("hidden", typeSel.value !== "http");
  };
  typeSel.onchange = sync; sync();
  const parseKV = (s) => {
    const out = {};
    for (const line of (s ?? "").split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const i = trimmed.indexOf("=");
      if (i > 0) out[trimmed.slice(0, i).trim()] = trimmed.slice(i + 1);
    }
    return out;
  };
  const saveBtn = form.querySelector("#mcf-save");
  saveBtn.onclick = async () => {
    const status = form.querySelector("#mcf-status");
    status.className = "form-status"; status.textContent = "保存中…";
    // 票 #473（AC-3）：请求期间 disable，避免重复提交。
    saveBtn.disabled = true;
    const name = form.querySelector("#mcf-name").value.trim();
    const type = typeSel.value;
    const cfg = {
      enabled: form.querySelector("#mcf-enabled").checked,
      description: form.querySelector("#mcf-desc").value || undefined,
      exposure: form.querySelector("#mcf-exposure").value,
      timeout: Number(form.querySelector("#mcf-timeout").value) || undefined,
    };
    if (type === "stdio") {
      cfg.command = form.querySelector("#mcf-cmd").value.trim();
      const args = form.querySelector("#mcf-args").value
        .split("\n").map((s) => s.trim()).filter(Boolean);
      if (args.length) cfg.args = args;
      const env = parseKV(form.querySelector("#mcf-env").value);
      if (Object.keys(env).length) cfg.env = env;
    } else {
      cfg.url = form.querySelector("#mcf-url").value.trim();
      const headers = parseKV(form.querySelector("#mcf-headers").value);
      if (Object.keys(headers).length) cfg.headers = headers;
    }
    const r = await fetch("/api/mcp", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, config: cfg }),
    });
    const data = await r.json();
    if (!r.ok) { status.className = "form-status err"; status.textContent = `❌ ${data.error || "保存失败"}`; saveBtn.disabled = false; return; }
    close();
    settingsLoadedTabs.delete("mcp"); await onSaved();
  };
}

// ── 系统维护 Tab ──
export function formatBytes(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let size = value;
  let index = 0;
  while (size >= 1024 && index < units.length - 1) {
    size /= 1024;
    index += 1;
  }
  return `${size >= 100 || index === 0 ? Math.round(size) : size.toFixed(1)} ${units[index]}`;
}

export function maintenanceStepLabel(step) {
  return (
    {
      "stopping-scheduler": "停止定时任务调度",
      "aborting-tasks": "中断运行中的任务",
      "closing-harness": "关闭后台 Harness",
      "cleaning-database": "清理并压缩数据库",
      "cleaning-destroyed-projects": "清理已删项目数据",
      "cleaning-orphan-conversations": "清理孤儿会话",
      "starting-harness": "重新启动 Harness",
    }[step] ?? step
  );
}

async function renderDrawerMaintenance(panel, flash) {
  panel.innerHTML = `<div class="drawer-loading">加载中…</div>`;
  let status;
  try {
    status = await (await fetch("/api/maintenance/status")).json();
  } catch (error) {
    panel.innerHTML = `<div class="drawer-section">读取失败：${error.message}</div>`;
    return;
  }
  const { config, database, logs, maintenance } = status;
  panel.innerHTML = "";
  if (flash) panel.appendChild(el("div", "maintenance-flash", flash));

  // ① 占用概览
  const sec1 = el("div", "drawer-section");
  const overviewTitle = el("h3", "", "📊 占用概览");
  overviewTitle.appendChild(helpTip("运行中的数据主要在 WAL 里，服务正常关闭时会合并进主库；「清理并压缩」后才会真正缩小文件。"));
  sec1.appendChild(overviewTitle);
  const table = el("table", "kv-table");
  const rows = [
    ["数据库文件", formatBytes(database.sqlite)],
    ["WAL / SHM", formatBytes(database.wal + database.shm)],
    ["数据库合计", formatBytes(database.total)],
    ["运行日志", `${formatBytes(logs.total)}（${logs.files} 个文件）`],
  ];
  for (const [k, v] of rows) {
    const tr = el("tr");
    tr.appendChild(el("td", "k", k));
    tr.appendChild(el("td", "v", v));
    table.appendChild(tr);
  }
  sec1.appendChild(table);
  const refresh = el("button", "btn-secondary", "刷新");
  refresh.onclick = () => renderDrawerMaintenance(panel);
  sec1.appendChild(refresh);
  if (maintenance) {
    sec1.appendChild(el("div", "maintenance-busy", `维护进行中：${maintenanceStepLabel(maintenance.step)}…`));
  }
  panel.appendChild(sec1);

  const save = async (patch, hint) => {
    const response = await fetch("/api/maintenance/config", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    });
    const result = await response.json();
    if (!response.ok) {
      alert(`保存失败：${result.error || "未知错误"}`);
      return;
    }
    if (hint) hint(result.config);
  };

  // ② 日志文件清理
  const sec2 = el("div", "drawer-section");
  sec2.appendChild(el("h3", "", "🗂 日志文件清理"));
  const logDays = document.createElement("input");
  logDays.type = "number";
  logDays.min = "0";
  logDays.max = "365";
  logDays.value = String(config.logs.retentionDays);
  logDays.onchange = () => save({ logs: { retentionDays: Number(logDays.value) } });
  const logRow = formRow("默认保留天数", logDays);
  logRow.firstChild.appendChild(helpTip("0 = 不自动删除。单个定时任务可在任务里单独设置保留天数，优先生效。"));
  sec2.appendChild(logRow);

  const maxMb = document.createElement("input");
  maxMb.type = "number";
  maxMb.min = "1";
  maxMb.max = "1024";
  maxMb.value = String(Math.round(config.logs.maxRunBytes / 1024 / 1024));
  maxMb.onchange = () => save({ logs: { maxRunBytes: Number(maxMb.value) * 1024 * 1024 } });
  const maxMbRow = formRow("单次输出上限", maxMb);
  maxMbRow.firstChild.appendChild(helpTip("单位 MB。命令输出超过该值后截断，避免单个任务撑爆磁盘。"));
  sec2.appendChild(maxMbRow);

  const autoPrune = document.createElement("input");
  autoPrune.type = "checkbox";
  autoPrune.checked = config.logs.autoPrune !== false;
  autoPrune.onchange = () => save({ logs: { autoPrune: autoPrune.checked } });
  const autoPruneWrap = el("label", "checkbox-item");
  autoPruneWrap.append(autoPrune, el("span", "", "按规则自动清理日志（每天到点一次，与系统维护同一时间点，不中断服务）"));
  sec2.appendChild(autoPruneWrap);

  const pruneBtn = el("button", "btn-secondary", "立即清理日志");
  const logResult = el("div", "form-status");
  pruneBtn.onclick = async () => {
    pruneBtn.disabled = true;
    logResult.className = "form-status";
    logResult.textContent = "正在清理…";
    const response = await fetch("/api/maintenance/logs", { method: "POST" });
    const result = await response.json();
    pruneBtn.disabled = false;
    if (!response.ok) {
      logResult.className = "form-status err";
      logResult.textContent = `❌ ${result.error || "清理失败"}`;
      return;
    }
    await renderDrawerMaintenance(
      panel,
      `✅ 日志清理完成：删除 ${result.result.removedFiles} 个文件，释放 ${formatBytes(result.result.freedBytes)}`,
    );
  };
  sec2.append(pruneBtn, logResult);
  panel.appendChild(sec2);

  // ③ 数据库清理
  const sec3 = el("div", "drawer-section");
  sec3.appendChild(el("h3", "", "🗄 数据库清理"));
  const dbDays = document.createElement("input");
  dbDays.type = "number";
  dbDays.min = "0";
  dbDays.max = "3650";
  dbDays.value = String(config.database.retentionDays);
  dbDays.onchange = () => save({ database: { retentionDays: Number(dbDays.value) } });
  const dbDaysRow = formRow("保留天数", dbDays);
  dbDaysRow.firstChild.appendChild(helpTip("删除早于该天数的已结束任务，以及它们拥有的独立会话（日志里的一次运行一个会话）。0 = 不删除。"));
  sec3.appendChild(dbDaysRow);

  const vacuum = document.createElement("input");
  vacuum.type = "checkbox";
  vacuum.checked = config.database.vacuum !== false;
  vacuum.onchange = () => save({ database: { vacuum: vacuum.checked } });
  const vacuumWrap = el("label", "checkbox-item");
  vacuumWrap.append(vacuum, el("span", "", "清理后压缩数据库（VACUUM，需要约等于库大小的临时磁盘空间）"));
  sec3.appendChild(vacuumWrap);

  const autoMaintenance = document.createElement("input");
  autoMaintenance.type = "checkbox";
  autoMaintenance.checked = config.database.autoMaintenance !== false;
  autoMaintenance.onchange = () => save({ database: { autoMaintenance: autoMaintenance.checked } });
  const autoMaintenanceWrap = el("label", "checkbox-item");
  autoMaintenanceWrap.append(autoMaintenance, el("span", "", "每天自动维护（备份与所有清理都在同一时间点执行，仅在确认没有任务运行时执行）"));
  sec3.appendChild(autoMaintenanceWrap);

  const autoAt = document.createElement("input");
  autoAt.type = "time";
  autoAt.value = config.database.autoMaintenanceAt;
  autoAt.onchange = () => save({ database: { autoMaintenanceAt: autoAt.value } });
  const autoAtRow = formRow("自动维护时间", autoAt);
  autoAtRow.firstChild.appendChild(helpTip("系统维护的唯一时间点：到点后先做备份（清理前的快照），再做日志清理、待销毁与数据库清理。"));
  sec3.appendChild(autoAtRow);

  const compactBtn = el("button", "btn-primary", "立即清理并压缩");
  const dbResult = el("div", "form-status");
  compactBtn.onclick = async () => {
    if (!confirm("执行期间会短暂停止后台任务（运行中的命令与模型生成会被中断），并在清理后自动恢复。继续？")) return;
    compactBtn.disabled = true;
    dbResult.className = "form-status";
    dbResult.textContent = "正在清理：停止调度 → 中断任务 → 关闭 Harness → 清理压缩 → 重启…";
    try {
      const response = await fetch("/api/maintenance/database", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ retentionDays: Number(dbDays.value), vacuum: vacuum.checked }),
      });
      const result = await response.json();
      if (!response.ok) {
        dbResult.className = "form-status err";
        dbResult.textContent = `❌ ${result.error || "清理失败"}`;
        return;
      }
      const r = result.result ?? {};
      await renderDrawerMaintenance(
        panel,
        `✅ 数据库清理完成（${result.durationMs} ms）：删除任务 ${r.tasks ?? 0}、会话 ${r.conversations ?? 0}、` +
          `消息 ${r.entries ?? 0}、提交 ${r.submissions ?? 0}、文档 ${r.documents ?? 0}；` +
          `${formatBytes(r.sizeBefore)} → ${formatBytes(r.sizeAfter)}` +
          (r.error ? `（${r.error}）` : ""),
      );
    } catch (error) {
      dbResult.className = "form-status err";
      dbResult.textContent = `❌ ${error.message}`;
    } finally {
      compactBtn.disabled = false;
    }
  };
  sec3.append(compactBtn, dbResult);
  panel.appendChild(sec3);

  // ④ 孤儿会话清理（票 #42）：人工确认触发，删除走维护窗口；系统不做启动自动对账删库。
  const secOrphan = el("div", "drawer-section");
  const orphanTitle = el("h3", "", "🧹 孤儿会话清理");
  orphanTitle.appendChild(helpTip("孤儿会话：会话元数据中的项目名指向已不存在项目的会话。勾选并二次确认后才会物理删除（不可恢复），删除期间服务短暂不可用、结束后自动恢复。系统不会在启动时自动对账删库。"));
  secOrphan.appendChild(orphanTitle);
  const orphanList = el("div", "orphan-list");
  orphanList.appendChild(el("div", "muted", "正在加载…"));
  secOrphan.appendChild(orphanList);
  const orphanBtn = el("button", "btn-danger", "清理选中的孤儿会话");
  orphanBtn.disabled = true;
  const orphanResult = el("div", "form-status");
  secOrphan.append(orphanBtn, orphanResult);
  panel.appendChild(secOrphan);

  const loadOrphans = async () => {
    let data;
    try {
      const response = await fetch("/api/maintenance/orphans");
      data = await response.json();
      if (!response.ok) throw new Error(data.error || "加载失败");
    } catch (error) {
      if (!orphanList.isConnected) return;
      orphanList.replaceChildren(el("div", "form-status err", `❌ ${error.message}`));
      return;
    }
    if (!orphanList.isConnected) return;
    const groups = data.orphans ?? [];
    if (groups.length === 0) {
      orphanList.replaceChildren(el("div", "muted", "没有孤儿会话。"));
      orphanBtn.disabled = true;
      return;
    }
    orphanBtn.disabled = false;
    orphanList.replaceChildren();
    const boxes = [];
    for (const group of groups) {
      const box = document.createElement("input");
      box.type = "checkbox";
      box.value = group.conversationIds.join(",");
      boxes.push(box);
      const row = el("label", "checkbox-item");
      row.append(box, el("span", "", `${group.project}：${group.conversations} 个会话 · ${group.entries} 条历史 · ${formatBytes(group.bytes)}`));
      orphanList.appendChild(row);
    }
    orphanBtn.onclick = async () => {
      const selected = boxes.filter((box) => box.checked).flatMap((box) => box.value.split(",").map(Number));
      orphanResult.className = "form-status";
      if (selected.length === 0) {
        orphanResult.textContent = "请先勾选至少一个孤儿会话。";
        return;
      }
      // 二次确认（AC-2）：未确认不删除任何数据。
      if (!confirm(`将物理删除 ${selected.length} 个孤儿会话（不可恢复、无回收站）。删除走维护窗口，期间服务短暂不可用。继续？`)) return;
      orphanBtn.disabled = true;
      orphanResult.textContent = "正在清理：停调度 → 中止任务 → 离线删除 → 重启…";
      try {
        const response = await fetch("/api/maintenance/orphans", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ conversationIds: selected }),
        });
        const result = await response.json();
        if (!response.ok) {
          orphanResult.className = "form-status err";
          const rejected = (result.rejected ?? []).map((item) => `会话 #${item.conversationId}（${item.reason}）`).join("、");
          orphanResult.textContent = `❌ ${result.error || "清理失败"}${rejected ? `；已拒绝：${rejected}` : ""}`;
          orphanBtn.disabled = false;
          return;
        }
        const r = result.result ?? {};
        await renderDrawerMaintenance(
          panel,
          `✅ 孤儿会话清理完成（${result.durationMs} ms）：删除会话 ${r.conversations ?? 0}、历史条目 ${r.entries ?? 0}、文档 ${r.documents ?? 0}、任务 ${r.tasks ?? 0}` +
            ((result.rejected ?? []).length ? `；已拒绝 ${(result.rejected).length} 个（仍有未结束任务）` : ""),
        );
      } catch (error) {
        orphanResult.className = "form-status err";
        orphanResult.textContent = `❌ ${error.message}`;
        orphanBtn.disabled = false;
      }
    };
  };
  loadOrphans().catch((error) => {
    orphanList.replaceChildren(el("div", "form-status err", `❌ ${error.message}`));
  });

  // ④.5 备份（票 #450）：列表 / 手动备份 / 校验 / 配置；时间点只读展示维护时间（AC-3）。
  appendBackupSection(panel, config);

  // ⑤ 运行记录保留
  const sec4 = el("div", "drawer-section");
  sec4.appendChild(el("h3", "", "📜 运行记录"));
  const maxRuns = document.createElement("input");
  maxRuns.type = "number";
  maxRuns.min = "20";
  maxRuns.max = "5000";
  maxRuns.value = String(config.runs.maxEntries);
  maxRuns.onchange = () => save({ runs: { maxEntries: Number(maxRuns.value) } });
  const maxRunsRow = formRow("运行记录条数", maxRuns);
  maxRunsRow.firstChild.appendChild(helpTip("每个定时任务在 schedules.json 里保留的最近运行记录数量。"));
  sec4.appendChild(maxRunsRow);
  panel.appendChild(sec4);

  // ⑥ 上次执行
  const sec5 = el("div", "drawer-section");
  sec5.appendChild(el("h3", "", "🕒 上次执行"));
  const lastLogs = config.lastRuns?.logs;
  const lastDb = config.lastRuns?.database;
  sec5.appendChild(
    el(
      "div",
      "muted",
      lastLogs
        ? `日志：${formatDateTime(lastLogs.at)} 删除 ${lastLogs.removedFiles} 个文件，释放 ${formatBytes(lastLogs.freedBytes)}`
        : "日志：尚未执行",
    ),
  );
  sec5.appendChild(
    el(
      "div",
      "muted",
      lastDb
        ? `数据库：${formatDateTime(lastDb.at)} 删除任务 ${lastDb.tasks ?? 0} / 会话 ${lastDb.conversations ?? 0}，${formatBytes(lastDb.sizeBefore)} → ${formatBytes(lastDb.sizeAfter)}${lastDb.error ? `（${lastDb.error}）` : ""}`
        : "数据库：尚未执行",
    ),
  );
  panel.appendChild(sec5);
}

/**
 * 「💾 备份」section（票 #450，AC-1/AC-2/AC-3/AC-4/AC-5）。
 * - 列表来自 GET /api/backups（name / size / at，新的在前）；空态明确。
 * - 手动备份 POST /api/backups（在线备份，不打断服务，不触发维护窗口）。
 * - 校验 GET /api/backups/open?name=…，成功/失败都在 form-status 里显形。
 * - 配置走 POST /api/backups/config（enabled + retentionDays；时间点只读展示，不单独配置）。
 * 返回 section 节点，供测试静态/求值断言。
 */
function appendBackupSection(panel, maintenanceConfig) {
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

// ── 系统 Tab ──
/** 票 #314 AC-5：开关选中态 ↔ steerBatchMode 值（开=合并 "all"，关=逐条 "one-at-a-time"）。 */
function steerBatchModeFor(checked) {
  return checked ? "all" : "one-at-a-time";
}

async function renderDrawerSystem(panel) {
  const sys = await (await fetch("/api/system")).json();
  const prefs = await (await fetch("/api/prefs")).json();
  panel.innerHTML = "";
  // 容器信息
  const sec1 = el("div", "drawer-section");
  sec1.appendChild(el("h3", "", "📦 容器"));
  const info = el("table", "kv-table");
  for (const [k, v] of Object.entries(sys.container)) {
    const tr = el("tr");
    tr.appendChild(el("td", "k", k));
    tr.appendChild(el("td", "v", String(v)));
    info.appendChild(tr);
  }
  sec1.appendChild(info);
  panel.appendChild(sec1);
  // 路径
  const sec2 = el("div", "drawer-section");
  sec2.appendChild(el("h3", "", "📁 路径"));
  const paths = el("table", "kv-table");
  for (const [k, v] of Object.entries(sys.paths)) {
    const tr = el("tr");
    tr.appendChild(el("td", "k", k));
    tr.appendChild(el("td", "v", v));
    paths.appendChild(tr);
  }
  sec2.appendChild(paths);
  panel.appendChild(sec2);
  // 凭据总览
  const sec3 = el("div", "drawer-section");
  sec3.appendChild(el("h3", "", "🔐 凭据总览"));
  for (const p of sys.providers) {
    const row = el("div", "kv-row");
    row.appendChild(el("span", "", `${p.label} (${p.id})`));
    const tag = el("span", p.configured ? "tag tag-ok" : "tag tag-warn");
    tag.textContent = p.configured ? "已配置" : "未配置";
    row.appendChild(tag);
    sec3.appendChild(row);
  }
  panel.appendChild(sec3);
  // 偏好
  const sec4 = el("div", "drawer-section");
  sec4.appendChild(el("h3", "", "🎨 偏好"));
  const densityRow = el("div", "form-row");
  densityRow.appendChild(el("label", "", "密度"));
  const densitySel = document.createElement("select");
  for (const v of ["comfortable", "compact"]) {
    const o = document.createElement("option");
    o.value = v; o.textContent = v === "comfortable" ? "舒适" : "紧凑";
    if (v === prefs.density) o.selected = true;
    densitySel.appendChild(o);
  }
  densitySel.onchange = async () => {
    await fetch("/api/prefs", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ density: densitySel.value }) });
    document.body.classList.toggle("density-compact", densitySel.value === "compact");
  };
  densityRow.appendChild(densitySel);
  sec4.appendChild(densityRow);
  const themeRow = el("div", "form-row");
  themeRow.appendChild(el("label", "", "主题"));
  const themeSel = document.createElement("select");
  for (const v of ["dark", "light"]) {
    const o = document.createElement("option");
    o.value = v; o.textContent = v === "dark" ? "深色" : "浅色";
    if (v === prefs.theme) o.selected = true;
    themeSel.appendChild(o);
  }
  themeSel.onchange = async () => {
    await fetch("/api/prefs", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ theme: themeSel.value }) });
    document.body.classList.toggle("theme-light", themeSel.value === "light");
  };
  themeRow.appendChild(themeSel);
  sec4.appendChild(themeRow);

  // 完成提醒三项独立开关（票 #424）：声音 / 标签页数字 / 系统弹窗，
  // 各自保存即时生效（不刷新页面），互不干扰。
  const soundRow = el("div", "form-row");
  soundRow.appendChild(el("label", "", "完成时声音"));
  const soundChk = document.createElement("input");
  soundChk.type = "checkbox";
  soundChk.checked = prefs.completionSound !== false;
  soundChk.title = "会话跑完进入未读时播一声提示音。";
  soundChk.onchange = async () => {
    setAppPrefs({ ...appPrefs, completionSound: soundChk.checked });
    await savePrefsPatch({ completionSound: soundChk.checked });
  };
  soundRow.appendChild(soundChk);
  sec4.appendChild(soundRow);

  const badgeRow = el("div", "form-row");
  badgeRow.appendChild(el("label", "", "标签页未读数字"));
  const badgeChk = document.createElement("input");
  badgeChk.type = "checkbox";
  badgeChk.checked = prefs.unreadTitleBadge !== false;
  badgeChk.title = "开启时标签页标题前缀显示 (N) 未读数；关闭时标题文本保留，只是不加数字。";
  badgeChk.onchange = async () => {
    setAppPrefs({ ...appPrefs, unreadTitleBadge: badgeChk.checked });
    updateTitleBadge(); // 立即重刷标题，不等下一次状态跃迁。
    await savePrefsPatch({ unreadTitleBadge: badgeChk.checked });
  };
  badgeRow.appendChild(badgeChk);
  sec4.appendChild(badgeRow);

  // 系统弹窗二态（票 #424 AC-3）：启用需用户手势申请权限，申请失败不影响另两项。
  const notifyRow = el("div", "form-row");
  notifyRow.appendChild(el("label", "", "启用系统通知"));
  const notifyChk = document.createElement("input");
  notifyChk.type = "checkbox";
  notifyChk.checked = (prefs.browserNotify ?? "always") !== "off";
  notifyChk.title = "会话跑完进入未读时弹系统通知（需 HTTPS 或 localhost）。";
  notifyChk.onchange = async () => {
    if (!notifyChk.checked) {
      setAppPrefs({ ...appPrefs, browserNotify: "off" });
      await savePrefsPatch({ browserNotify: "off" });
      notifyHint.textContent = "已关闭系统通知；完成提醒由声音与标签页数字承担。";
      notifyHint.className = "muted";
      return;
    }
    // 打开开关就是用户手势，正好用来申请权限
    const result = await requestNotifyPermission();
    if (!result.ok) {
      notifyChk.checked = false;
      setAppPrefs({ ...appPrefs, browserNotify: "off" });
      await savePrefsPatch({ browserNotify: "off" });
      notifyHint.textContent = `⚠️ 无法开启：${result.reason}`;
      notifyHint.className = "muted warn";
      return;
    }
    setAppPrefs({ ...appPrefs, browserNotify: "always" });
    await savePrefsPatch({ browserNotify: "always" });
    notifyHint.textContent = "每次跑完都提醒；系统通知不可用的环境靠声音与标签页数字。";
    notifyHint.className = "muted";
  };
  notifyRow.appendChild(notifyChk);
  sec4.appendChild(notifyRow);

  const notifyHint = el("div", "muted",
    typeof Notification === "undefined" || !window.isSecureContext
      ? "当前环境不支持系统通知（需要 HTTPS 或 localhost），完成提醒靠声音与标签页未读数字。"
      : "Agent 回复完成后弹系统通知；系统通知不可用时靠声音与标签页未读数字。");
  if (typeof Notification !== "undefined" && Notification.permission === "denied") {
    notifyHint.textContent = "浏览器已拒绝本站通知权限，需要到站点设置里手动允许后才能开启。";
  }
  sec4.appendChild(notifyHint);

  // 票 #314 AC-5：多条引导合并发出（steerBatchMode，默认开）。
  // 开启时多条排队的引导在同一阶段边界一并落进会话流；关闭时一次只落一条。
  // 服务端每次使用时现读 prefs（#312），保存即生效，无需刷新页面。
  const steerBatchRow = el("div", "form-row");
  steerBatchRow.appendChild(el("label", "", "多条引导合并发出"));
  const steerBatchChk = document.createElement("input");
  steerBatchChk.type = "checkbox";
  steerBatchChk.checked = (prefs.steerBatchMode ?? "all") === "all";
  steerBatchChk.title = "开启：多条排队的引导在同一阶段边界一并插入会话；关闭：一次只插入一条。";
  steerBatchChk.onchange = async () => {
    await savePrefsPatch({ steerBatchMode: steerBatchModeFor(steerBatchChk.checked) });
  };
  steerBatchRow.appendChild(steerBatchChk);
  sec4.appendChild(steerBatchRow);

  // 大图处理：边长阈值 + 重叠率。比例正常（宽高比 ≤ 1.85）的图直接缩放到边长阈值；
  // 长条图（> 1.85）先切成正方形块再缩放。
  const tileEdgeRow = el("div", "form-row");
  tileEdgeRow.appendChild(el("label", "", "图片边长"));
  const tileEdgeInput = document.createElement("input");
  tileEdgeInput.type = "number";
  tileEdgeInput.min = "128";
  tileEdgeInput.max = "8192";
  tileEdgeInput.step = "1";
  tileEdgeInput.value = String(prefs.imageTiles?.tileEdge ?? 1568);
  tileEdgeInput.title =
    "图片进上下文时缩放后的长边（像素）。1568 是 Anthropic 协议的服务端长边上限，交付后再也不会被缩。";
  tileEdgeRow.appendChild(tileEdgeInput);
  sec4.appendChild(tileEdgeRow);

  const overlapRow = el("div", "form-row");
  overlapRow.appendChild(el("label", "", "切块重叠"));
  const overlapInput = document.createElement("input");
  overlapInput.type = "number";
  overlapInput.min = "0";
  overlapInput.max = "50";
  overlapInput.step = "1";
  overlapInput.value = String(Math.round((prefs.imageTiles?.overlapRatio ?? 0.15) * 100));
  overlapInput.title = "长条图切成方块时，相邻块之间的重叠比例（%）。";
  overlapRow.appendChild(overlapInput);
  sec4.appendChild(overlapRow);

  const tileHint = el("div", "muted", "");
  const renderTileHint = () => {
    const tiles = prefs.imageTiles ?? {};
    tileHint.textContent = `缩放到长边 ${tiles.tileEdge ?? 1568}px；宽高比 > 1.85 的长条图会切成正方形块，相邻块重叠 ${Math.round((tiles.overlapRatio ?? 0.15) * 100)}%。下次读图生效。`;
  };
  renderTileHint();
  const saveTilePrefs = async () => {
    const edge = Number(tileEdgeInput.value);
    const overlap = Number(overlapInput.value) / 100;
    if (!Number.isFinite(edge) || !Number.isFinite(overlap)) return;
    const saved = await savePrefsPatch({
      imageTiles: { tileEdge: Math.round(edge), overlapRatio: Math.round(overlap * 1000) / 1000 },
    });
    prefs.imageTiles = saved.imageTiles;
    tileEdgeInput.value = String(saved.imageTiles.tileEdge);
    overlapInput.value = String(Math.round(saved.imageTiles.overlapRatio * 100));
    renderTileHint();
  };
  tileEdgeInput.onchange = saveTilePrefs;
  overlapInput.onchange = saveTilePrefs;
  sec4.appendChild(tileHint);
  panel.appendChild(sec4);

  // 品牌：浏览器标签页标题 + 图标（品牌名 h1 不可修改）
  const sec5 = el("div", "drawer-section");
  const brandTitle = el("h3", "", "🏷 品牌");
  brandTitle.appendChild(helpTip("只影响浏览器标签页的标题与图标；页面左上角品牌名固定为 pi-box。"));
  sec5.appendChild(brandTitle);

  const titleRow = el("div", "form-row");
  titleRow.appendChild(el("label", "", "页面标题"));
  const titleInput = document.createElement("input");
  titleInput.type = "text";
  titleInput.maxLength = 120;
  titleInput.placeholder = DEFAULT_APP_TITLE;
  titleInput.value = prefs.appTitle ?? "";
  titleRow.appendChild(titleInput);
  sec5.appendChild(titleRow);

  const iconRow = el("div", "form-row");
  iconRow.appendChild(el("label", "", "图标"));
  const iconBox = el("div", "brand-icon");
  const preview = document.createElement("img");
  preview.className = "brand-icon-preview";
  preview.alt = "图标预览";
  iconBox.appendChild(preview);

  const iconSel = document.createElement("select");
  for (const [value, label] of APP_ICON_MODES) {
    const o = document.createElement("option");
    o.value = value;
    o.textContent = label;
    iconSel.appendChild(o);
  }
  iconBox.appendChild(iconSel);

  const emojiInput = document.createElement("input");
  emojiInput.type = "text";
  emojiInput.className = "brand-emoji";
  emojiInput.maxLength = 8;
  emojiInput.placeholder = "🚀";
  iconBox.appendChild(emojiInput);

  const fileInput = document.createElement("input");
  fileInput.type = "file";
  fileInput.className = "brand-file";
  fileInput.accept = ".png,.jpg,.jpeg,.webp,.svg,.ico,image/png,image/jpeg,image/webp,image/svg+xml,image/x-icon";
  iconBox.appendChild(fileInput);
  iconRow.appendChild(iconBox);
  sec5.appendChild(iconRow);

  // 待保存的图标草稿：{ kind: "emoji", emoji } | { kind: "upload", dataUrl, href } | null
  let iconDraft = null;
  const currentIcon = () => prefs.appIcon ?? { type: "default" };

  function renderIconPreview() {
    let icon = currentIcon();
    if (iconSel.value === "emoji") icon = { type: "emoji", emoji: emojiInput.value.trim() };
    else if (iconSel.value === "upload") icon = iconDraft?.kind === "upload" ? { type: "upload", version: 0 } : currentIcon();
    preview.src = iconDraft?.kind === "upload" && iconSel.value === "upload" ? iconDraft.href : appIconHref(icon);
  }
  function syncIconMode() {
    const mode = iconSel.value;
    emojiInput.classList.toggle("hidden", mode !== "emoji");
    fileInput.classList.toggle("hidden", mode !== "upload");
    if (mode === "emoji" && !emojiInput.value) {
      emojiInput.value = currentIcon().type === "emoji" ? currentIcon().emoji : "";
    }
    if (mode === "upload" && currentIcon().type === "upload") iconDraft = null;
    renderIconPreview();
  }

  iconSel.value = ["default", "emoji", "upload"].includes(currentIcon().type) ? currentIcon().type : "default";
  iconSel.onchange = syncIconMode;
  emojiInput.oninput = renderIconPreview;
  fileInput.onchange = () => {
    const file = fileInput.files?.[0];
    if (!file) return;
    if (file.size > 512 * 1024) {
      status.className = "form-status err";
      status.textContent = "❌ 图标不能超过 512KB";
      fileInput.value = "";
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      iconDraft = { kind: "upload", dataUrl: String(reader.result), href: String(reader.result) };
      renderIconPreview();
      status.className = "form-status";
      status.textContent = `已选择 ${file.name}，点「保存」后生效`;
    };
    reader.readAsDataURL(file);
  };

  const brandActions = el("div", "form-actions");
  const status = el("div", "form-status");
  brandActions.appendChild(status);
  const resetIcon = el("button", "btn-secondary", "恢复默认图标");
  resetIcon.type = "button";
  resetIcon.onclick = async () => {
    try {
      const r = await fetch("/api/branding/icon", { method: "DELETE" });
      const data = await r.json();
      if (!r.ok) throw new Error(data.error || "恢复失败");
      prefs.appIcon = data.appIcon;
      iconDraft = null;
      fileInput.value = "";
      iconSel.value = "default";
      syncIconMode();
      applyBranding(prefs);
      status.className = "form-status ok";
      status.textContent = "✅ 已恢复默认图标";
    } catch (error) {
      status.className = "form-status err";
      status.textContent = `❌ ${error.message}`;
    }
  };
  brandActions.appendChild(resetIcon);
  const saveBrand = el("button", "", "保存");
  saveBrand.type = "button";
  saveBrand.onclick = async () => {
    status.className = "form-status";
    status.textContent = "保存中…";
    try {
      let appIcon = currentIcon();
      const mode = iconSel.value;
      if (mode === "upload") {
        if (iconDraft?.kind === "upload") {
          const r = await fetch("/api/branding/icon", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ dataUrl: iconDraft.dataUrl }),
          });
          const data = await r.json();
          if (!r.ok) throw new Error(data.error || "图标上传失败");
          appIcon = data.appIcon;
        } else if (appIcon.type !== "upload") {
          throw new Error("请先选择图标文件");
        }
      } else if (mode === "emoji") {
        const emoji = emojiInput.value.trim();
        if (!emoji) throw new Error("请填写 Emoji");
        appIcon = { type: "emoji", emoji };
      } else {
        if (appIcon.type === "upload") await fetch("/api/branding/icon", { method: "DELETE" });
        appIcon = { type: "default" };
      }
      const saved = await savePrefsPatch({ appTitle: titleInput.value.trim(), appIcon });
      prefs.appTitle = saved.appTitle;
      prefs.appIcon = saved.appIcon;
      iconDraft = null;
      syncIconMode();
      applyBranding(prefs);
      status.className = "form-status ok";
      status.textContent = "✅ 已保存";
    } catch (error) {
      status.className = "form-status err";
      status.textContent = `❌ ${error.message}`;
    }
  };
  brandActions.appendChild(saveBrand);
  sec5.appendChild(brandActions);
  panel.appendChild(sec5);

  // 票 #389（AC-3/AC-4/AC-5）：系统级遗传提示词（DATA_DIR/heredity.json，
  // 平台配置）——链拼接的最外层，对所有项目的 Agent 生效。一行一条；
  // 全部清空后保存 = 不再参与拼接（后端删除 heredity.json）。
  // 放在「⚙ 系统」tab 内作小节：低频平台配置，与偏好/品牌同类，
  // 复用本 tab 既有加载链路与 form-status 状态位，不新增顶级导航项。
  const secHeredity = el("div", "drawer-section");
  const sysHeredityTitle = el("h3", "", "🔗 系统级遗传提示词");
  sysHeredityTitle.appendChild(helpTip("平台级约定：位于遗传链最外层，对所有项目的所有 Agent 生效。一行一条；全部清空后保存将不再参与拼接。"));
  secHeredity.appendChild(sysHeredityTitle);
  const heredityTextarea = document.createElement("textarea");
  heredityTextarea.className = "cfg-textarea agent-heredity-input";
  heredityTextarea.rows = 6;
  heredityTextarea.placeholder = "一行一条约定，例如：所有回复使用简体中文";
  const heredityStatus = el("div", "form-status");
  const hereditySave = el("button", "", "保存");
  hereditySave.type = "button";
  hereditySave.onclick = async () => {
    hereditySave.disabled = true;
    heredityStatus.className = "form-status";
    heredityStatus.textContent = "保存中…";
    try {
      const r = await fetch("/api/heredity", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ heredity: parseHeredityLines(heredityTextarea.value) }),
      });
      const data = await r.json();
      if (!r.ok) throw new Error(data.error || "保存失败");
      heredityStatus.className = "form-status ok";
      heredityStatus.textContent = (data.heredity ?? []).length > 0
        ? "✅ 已保存"
        : "✅ 已清空，不再参与链拼接";
    } catch (error) {
      // 票 #389（AC-5）：后端 400 + error 回显，不静默失败。
      heredityStatus.className = "form-status err";
      heredityStatus.textContent = `❌ ${error.message}`;
    } finally {
      hereditySave.disabled = false;
    }
  };
  const heredityActions = el("div", "form-actions");
  heredityActions.append(heredityStatus, hereditySave);
  secHeredity.append(heredityTextarea, heredityActions);
  panel.appendChild(secHeredity);
  // 读回当前条目；读失败只在本小节内报错，不阻断系统 tab 其它小节（AC-6）。
  fetch("/api/heredity").then(async (r) => {
    const data = await r.json();
    if (!r.ok) throw new Error(data.error || "读取失败");
    heredityTextarea.value = (data.heredity ?? []).join("\n");
  }).catch((error) => {
    heredityStatus.className = "form-status err";
    heredityStatus.textContent = `❌ 遗传提示词读取失败：${error.message}`;
  });

  syncIconMode();
  // 应用偏好（标题 / 图标 / 主题 / 密度）
  applyBranding(prefs);
}

const sourceKeyInput = document.getElementById("source-key");

sourceKeyInput.onfocus = () => {
  if (sourceKeyInput.dataset.masked === "true") {
    sourceKeyInput.value = "";
    sourceKeyInput.dataset.masked = "false";
  }
};

sourceKeyInput.onblur = () => {
  if (!sourceKeyInput.value && sourceKeyInput.dataset.hasStoredKey === "true") {
    sourceKeyInput.dataset.masked = "true";
    sourceKeyInput.value = MASKED_API_KEY;
  }
};

sourceKeyInput.oninput = () => {
  sourceKeyInput.dataset.masked = "false";
};

/** 拉取来源的模型目录（内置来源取 SDK 目录；自建来源返回已定义模型）。 */
async function fetchModelCatalog() {
  const status = document.getElementById("source-status");
  status.className = "form-status";
  status.textContent = "正在获取模型目录…";
  const r = await fetch("/api/models", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ provider: cfgCurrentSource }),
  });
  const data = await r.json();
  if (!r.ok) {
    status.className = "form-status err";
    status.textContent = `❌ ${data.error || "获取失败"}`;
    return false;
  }
  cfgModelsCatalog = data.models ?? [];
  fillModelCatalog();
  status.className = "form-status ok";
  status.textContent = `✅ 目录包含 ${cfgModelsCatalog.length} 个模型`;
  return true;
}

document.getElementById("source-model-add-btn").onclick = () => addModel(document.getElementById("source-model-add").value);

document.getElementById("source-model-add").onkeydown = (ev) => {
  if (ev.key === "Enter") { ev.preventDefault(); addModel(ev.target.value); }
};

document.getElementById("fetch-models").onclick = fetchModelCatalog;

// 「＋ 添加」：内置来源从目录选，自建来源手填
document.getElementById("add-source").onclick = () => {
  const panel = document.getElementById("add-provider-panel");
  renderAddSourcePanel();
  panel.classList.toggle("hidden");
};

// 测试连接
document.getElementById("source-test").onclick = async () => {
  const status = document.getElementById("source-status");
  status.className = "form-status";
  status.textContent = "正在发起真实模型请求…";
  const payload = sourceFormPayload();
  const modelId = payload.models?.[0]?.id ?? payload.enabledModels?.[0];
  const r = await fetch("/api/settings/test", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ provider: payload.id, modelId, ...payload }),
  });
  const data = await r.json();
  status.className = `form-status ${r.ok ? "ok" : "err"}`;
  status.textContent = r.ok
    ? `✅ 连接成功 · ${data.provider}/${data.modelId} · ${data.latencyMs}ms`
    : `❌ ${data.error || "连接失败"}`;
};

// 删除来源
document.getElementById("source-delete").onclick = async () => {
  const id = cfgCurrentSource;
  if (!id) return;
  const source = sourceById(id);
  if (!confirm(`删除提供商「${sourceDisplayName(source)}」？引用了它的 Agent 会回到「未配置」状态。`)) return;
  const r = await fetch("/api/settings/delete", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ provider: id }),
  });
  const data = await r.json();
  if (!r.ok) {
    alert(data.error || "删除失败");
    return;
  }
  await reloadModelSettings();
  refresh();
};

// 保存来源
document.getElementById("source-save").onclick = async () => {
  const status = document.getElementById("source-status");
  status.className = "form-status";
  status.textContent = "保存中…";
  const payload = sourceFormPayload();
  if (!payload.id) {
    status.className = "form-status err";
    status.textContent = "❌ 请填写提供商 ID";
    return;
  }
  // 票 #210 AC-1：非法并发上限在界面上拒绝，不发起保存（不允许写入坏值）。
  if (payload.modelLimitsError) {
    status.className = "form-status err";
    status.textContent = `❌ ${payload.modelLimitsError}`;
    return;
  }
  // 票 #206 AC-4：非法重试次数在界面上拒绝；后端 400 文案由下方通用分支展示。
  if (payload.retryError) {
    status.className = "form-status err";
    status.textContent = `❌ ${payload.retryError}`;
    return;
  }
  const r = await fetch("/api/settings", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const data = await r.json();
  if (!r.ok) {
    status.className = "form-status err";
    status.textContent = `❌ ${data.error || "保存失败"}`;
    return;
  }
  await reloadModelSettings(payload.id);
  // 重绘会清空状态区，所以保存结果放在重绘之后写。
  const done = document.getElementById("source-status");
  done.className = "form-status ok";
  done.textContent = "✅ 已保存";
  refresh();
};
