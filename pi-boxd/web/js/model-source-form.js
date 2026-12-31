import { MASKED_API_KEY, cfgSettings, formRow } from "../app.js";
import { cooldownMark } from "./model-cooldown.js";
import { helpTip } from "./help-tip.js";
import { refresh } from "./render-pipeline.js";
import { selectField, setSelectOptions } from "./select-field.js";
import { reloadModelSettings } from "./settings.js";
import { uiAlert } from "./ui-dialog.js";
import { el } from "./snapshot.js";
import { t } from "./i18n.js";

// 票 #482：app.js / settings.js 拆分后的职责模块。

// ─── 设置弹窗（模型）──────────────────────────────────────────────────────────
// 概念只有两层：来源（provider）与模型（model）。
// 左侧是来源树（来源 → 模型），右侧是详情；「默认模型」是全局唯一入口。
export let cfgSources = [];

export let cfgCatalog = [];

export let cfgApis = [];

export let cfgCurrentSource = "";

export let cfgSourceModels = [];

export let cfgEnabledModels = [];

export let cfgModelsCatalog = [];

// 票 #806 AC-8：已勾选但目录中已无此项的模型 id（后端 missingEnabled 原样落地，
// 只展示与标记，不改动勾选状态）。
let cfgCatalogMissing = [];

let cfgEditingModel = "";

export let cfgNewSource = null;

let cfgModelLimits = {};

export let cfgModelThinkingLevels = {};

// ─── 思考等级（票 #308）────────────────────────────────────────────
// 基础集与后端 pi-ai getSupportedThinkingLevels({reasoning:true}) 同形；
// 模型专属的扩展等级（xhigh / max 等）由 GET /api/settings 的 models[] 条目
// supportedThinkingLevels 给出（后端按运行时模型算好），前端只按这个集合派生。
const THINKING_LEVEL_BASE = ["off", "minimal", "low", "medium", "high"];

// 完整枚举（与后端 io.mjs THINKING_LEVELS 同口径）：判断已存值是否原样保留展示。
export const THINKING_LEVEL_ALL = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/** 等级选项的展示文本：off 带「不思考」说明，其它用原名。 */
function thinkingLevelOptionText(level) {
  return level === "off" ? t("models.offNoThinking") : level;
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

/** 思考等级选项集的唯一构造实现（票 #566 AC-4：modelThinkingLevelRow 与
 *  modelCapabilityEditor / appendThinkingLevelSection 共用，不再各自写循环）。 */
function thinkingLevelOptions(levels) {
  return levels.map((level) => ({ value: level, text: thinkingLevelOptionText(level) }));
}

/** 票 #308 AC-4/AC-5：Agent / 助理配置页的「思考等级」覆盖下拉。
 *  选项 = 跟随模型默认（当前：X）+ off + 该模型支持的其它等级；
 *  所选模型未设置时按 settings.currentModel 推断当前模型；
 *  「跟随模型默认」= 值 ""（保存时提交 null = 清除，即未设置）；
 *  已保存的覆盖等级不在当前模型支持集内时保留为独立选项
 *  （与模型下拉「保留当前值」同法：保存其它字段不静默抹掉已存值）。
 *  切换模型后回到跟随（覆盖等级对新模型不再成立）。 */
export function appendThinkingLevelSection(container, { modelSelect, settings, saved }) {
  const select = selectField({ options: [] });
  let current = THINKING_LEVEL_ALL.includes(saved) ? saved : "";
  const rebuild = () => {
    const ref = modelSelect.value || settings?.currentModel || null;
    const { levels, defaultLevel } = thinkingLevelSupport(settings, ref);
    if (current && !levels.includes(current)) levels.push(current);
    setSelectOptions(select, [
      { value: "", text: t("models.followTheModelDefaultCurrentLevel", { level: defaultLevel ?? "off" }) },
      ...thinkingLevelOptions(levels),
    ]);
    select.value = current;
  };
  modelSelect.onchange = () => { current = ""; rebuild(); };
  select.onchange = () => { current = select.value; };
  rebuild();
  const thinkingRow = formRow(t("models.thinkingLevel"), select);
  thinkingRow.firstChild.appendChild(helpTip(t("models.followTheModelDefaultMeansUnset")));
  container.appendChild(thinkingRow);
  return { value: () => current || null };
}

export function sourceById(id) {
  return cfgSources.find((s) => s.id === id) ?? null;
}

/** 当前来源是否内置（已保存来源看 source.builtin，新建草稿看草稿）。 */
export function currentSourceBuiltin() {
  const source = sourceById(cfgCurrentSource);
  return source ? !!source.builtin : !!(cfgNewSource?.builtin);
}

export function sourceDisplayName(source) {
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
  if (!limit) return t("models.unlimited");
  const stats = cfgSettings?.gateStats?.[key] ?? { holders: 0, queued: 0 };
  return t("models.heldHoldersLimitLimitQueuedQueued", { holders: stats.holders, limit: limit, queued: stats.queued });
}

/** 某模型的并发上限输入行（AC-1：只接受正整数，留空 = 不限）。 */
function modelLimitRow(sourceId, modelId) {
  const row = el("div", "cfg-model-limit-row");
  row.appendChild(el("label", "muted", t("models.concurrencyLimit")));
  const input = el("input", "cfg-model-limit-input");
  input.type = "text";
  input.inputMode = "numeric";
  input.placeholder = t("models.unlimited");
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
export function collectModelLimits(modelIds) {
  const limits = {};
  for (const id of modelIds ?? []) {
    const raw = String(cfgModelLimits[id] ?? "").trim();
    if (raw === "") continue;
    if (!/^[1-9][0-9]*$/.test(raw)) {
      return { error: t("models.theConcurrencyLimitOfModelId", { id: id }) };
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
  row.appendChild(el("label", "muted", t("models.thinkingLevel")));
  const saved = cfgModelThinkingLevels[modelId];
  const levels = THINKING_LEVEL_ALL.includes(saved) && !THINKING_LEVEL_BASE.includes(saved)
    ? [...THINKING_LEVEL_BASE, saved]
    : [...THINKING_LEVEL_BASE];
  const sel = selectField({
    options: [{ value: "", text: t("models.notSet") }, ...thinkingLevelOptions(levels)],
    value: THINKING_LEVEL_ALL.includes(saved) ? saved : "",
    onChange: () => { cfgModelThinkingLevels[modelId] = sel.value; },
  });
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
    if (!source.builtin) btn.appendChild(el("span", "provider-tab-badge", t("models.custom")));
    btn.onclick = () => selectSource(source.id);
    row.appendChild(btn);
    nav.appendChild(row);
  }
  if (cfgSources.length === 0) {
    nav.appendChild(el("div", "muted", t("models.noProviderConfiguredYet")));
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
  box.title = box.checked ? t("models.currentDefaultModelCannotBeUnchecked") : t("models.setAsDefaultModel");
  box.setAttribute("aria-label", t("models.setAsDefaultModelSourceModel", { source: sourceId, model: modelId }));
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
      // 票 #751 AC-3：设默认失败属一次性操作结果（勾选行无就地状态位），走 uiAlert。
      await uiAlert({ message: data.error || t("models.failedToSetTheDefaultModel") });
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
export function parseSourceRetryInput(raw) {
  const text = String(raw ?? "").trim();
  if (!text) return { error: t("models.retryCountCannotBeEmptyDefault") };
  const n = Number(text);
  if (!Number.isInteger(n) || n < 0 || n > 100) {
    return { error: t("models.retryCountMustBeAnInteger") };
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
    ? t("models.addProvider")
    : (source.name || sourceDisplayName(source));
  document.getElementById("source-form-kind").textContent = builtin
    ? t("models.builtInProvidersTheModelCatalog")
    : t("models.customProvidersModelsAndCapabilitiesAre");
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
  key.placeholder = hasKey ? t("models.savedTypeANewValueTo") : (builtin ? t("models.enterYourApiKey") : t("models.optionalLocalServicesUsuallyDonT"));
  const keyHint = document.getElementById("source-key-hint");
  const envName = draft ? null : source.keyFromEnv;
  if (envName) {
    keyHint.classList.remove("hidden");
    keyHint.textContent = t("models.currentlyUsingTheEnvironmentVariableName", { name: envName });
  } else {
    keyHint.classList.add("hidden");
  }

  // 内置来源：模型来自目录，只能勾选；自建来源：手填模型定义（手填行仍保留）。
  document.getElementById("source-model-add-row").classList.toggle("hidden", builtin);
  // 票 #806 AC-1：「获取模型」是统一入口——目录结果区不再按来源隐藏，
  // 内置与自建渲染同一按钮与结果区；协议分档说明只对自建来源展示。
  const protocolHint = document.getElementById("cfg-catalog-protocol-hint");
  protocolHint.classList.toggle("hidden", builtin);
  protocolHint.textContent = t("models.customProtocolHint");
  // 票 #806 AC-9：目录区标题与按钮文案走字典（index.html 不硬编码文案）。
  document.getElementById("cfg-model-catalog-title").textContent = t("models.catalogTitle");
  document.getElementById("fetch-models").textContent = t("models.fetchModels");
  document.getElementById("refresh-models").textContent = t("models.refreshCatalog");
  // 票 #806 AC-4：三种来源含义的统一说明——目录区只挂一处 helpTip；
  // 文本传函数（打开气泡时才求值），切换界面语言后按当前字典生效。
  const helpSlot = document.getElementById("cfg-catalog-help");
  if (helpSlot.childNodes.length === 0) {
    helpSlot.appendChild(helpTip(() => t("models.catalogSourceHelp")));
  }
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
      box.appendChild(el("div", "muted", t("models.noModelCheckedYetAddOne")));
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
      if (def.reasoning) tags.appendChild(el("span", "provider-tab-badge", t("models.reasoning")));
      if ((def.input ?? []).includes("image")) tags.appendChild(el("span", "provider-tab-badge", t("common.images")));
      // 票 #668 AC-3③：不可用模型标红（不论在不在组里）；红标点开看
      // 最后可用时间与最后报错（AC-4，只读运行时快照）。
      const mark = cooldownMark(`${limitSourceId}/${id}`);
      if (mark) tags.appendChild(mark);
      // 票 #269 AC-5：内置来源的已启用模型也能通过条目勾选设为默认
      //（仅对已保存的来源；未保存的新建草稿没有服务端模型，不提供勾选）。
      const actions = el("div", "cfg-model-actions");
      const defaultSlot = el("span", "cfg-model-default-slot");
      if (source) defaultSlot.appendChild(defaultModelCheck(source.id, id));
      actions.appendChild(defaultSlot);
      const rm = el("button", "cfg-chip-remove", "×");
      rm.type = "button";
      rm.title = t("common.remove");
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
    box.appendChild(el("div", "muted", t("models.noModelYetAddAModel")));
  }
  for (const m of cfgSourceModels) {
    const item = el("div", "cfg-model-item");
    const tags = el("span", "cfg-model-tags");
    if (m.reasoning) tags.appendChild(el("span", "provider-tab-badge", t("models.reasoning")));
    if ((m.input ?? []).includes("image")) tags.appendChild(el("span", "provider-tab-badge", t("common.images")));
    tags.appendChild(el("span", "muted", `${m.contextWindow ?? 128000} / ${m.maxTokens ?? 16384}`));
    // 票 #668 AC-3③：不可用模型标红（自建来源同样，不论在不在组里）。
    const mark = cooldownMark(`${source.id}/${m.id}`);
    if (mark) tags.appendChild(mark);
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
    rm.title = t("common.remove");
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
  rLabel.appendChild(document.createTextNode(t("models.reasoningModelThinkingBlocks")));
  wrap.appendChild(rLabel);

  const vision = el("input");
  vision.type = "checkbox";
  vision.checked = (model.input ?? ["text"]).includes("image");
  const vLabel = el("label", "cfg-inline");
  vLabel.appendChild(vision);
  vLabel.appendChild(document.createTextNode(t("models.imageInputSupported")));
  wrap.appendChild(vLabel);

  // 票 #308 AC-1：勾选推理模型时才渲染「思考等级」下拉（选项为空 = 不渲染）。
  let thinkingSel = null;
  const thinkingOptions = thinkingLevelEditorOptions(model);
  if (thinkingOptions.length > 0) {
    thinkingSel = selectField({
      options: thinkingLevelOptions(thinkingOptions),
      // 已存等级回填；未设置 / 集合外的值选中 off（写回时总有显式取值，AC-2）。
      value: THINKING_LEVEL_ALL.includes(model.thinkingLevel) ? model.thinkingLevel : "off",
    });
    const tRow = el("label", "cfg-inline");
    tRow.appendChild(el("span", "muted", t("models.thinkingLevel2")));
    tRow.appendChild(thinkingSel);
    wrap.appendChild(tRow);
  }

  const ctx = el("input");
  ctx.type = "number";
  ctx.min = "1024";
  ctx.step = "1024";
  ctx.placeholder = t("models.contextWindow");
  ctx.value = model.contextWindow ?? "";
  ctx.className = "cfg-num";
  const max = el("input");
  max.type = "number";
  max.min = "256";
  max.step = "256";
  max.placeholder = t("models.maxOutput");
  max.value = model.maxTokens ?? "";
  max.className = "cfg-num";
  const nums = el("div", "cfg-inline");
  nums.style.gap = "8px";
  nums.style.flexWrap = "wrap";
  nums.appendChild(el("span", "muted", t("models.contextOutput")));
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

/** 票 #806 AC-4：目录条目的来源徽标（在线目录 / SDK 内建目录 / 模型定义）。
 *  无来源标识的条目（理论上不出现于后端响应）不渲染徽标。 */
function catalogSourceBadge(entry) {
  const labels = {
    online: t("models.catalogSourceOnline"),
    builtin: t("models.catalogSourceBuiltin"),
    saved: t("models.catalogSourceManual"),
  };
  const text = labels[entry.source];
  return text ? el("span", "provider-tab-badge cfg-catalog-source", text) : null;
}

/** 票 #806 AC-2/AC-8：内置目录条目的勾选行（勾选 = 加入已启用模型）。
 *  mark 非空时追加「目录中已无此项」标记（markHelp 为其悬停说明，均走字典）。 */
function catalogCheckRow(entry, checked, mark, markHelp) {
  const row = el("div", "cfg-model-catalog-item");
  const label = el("label", "cfg-inline");
  const box = el("input");
  box.type = "checkbox";
  box.className = "cfg-model-catalog-check";
  box.checked = checked;
  box.setAttribute("aria-label", entry.id);
  box.onchange = () => {
    if (box.checked) {
      if (!cfgEnabledModels.includes(entry.id)) cfgEnabledModels.push(entry.id);
    } else {
      cfgEnabledModels = cfgEnabledModels.filter((m) => m !== entry.id);
      cfgCatalogMissing = cfgCatalogMissing.filter((m) => m !== entry.id);
    }
    renderSourceModels();
  };
  label.appendChild(box);
  label.appendChild(el("span", "cfg-model-catalog-id", entry.id));
  row.appendChild(label);
  // AC-4：每个目录条目标注来源。
  const badge = catalogSourceBadge(entry);
  if (badge) row.appendChild(badge);
  if (mark) {
    const tag = el("span", "provider-tab-badge cfg-catalog-missing", mark);
    if (markHelp) tag.title = markHelp;
    row.appendChild(tag);
  }
  return row;
}

/** 模型目录（票 #806）：统一入口、内置与自建共用同一结果区。
 *  - 内置（AC-2/AC-8）：全部条目可勾选（勾选 = 加入已启用模型），
 *    已勾选但目录中已无此项的模型保留列出、保留勾选并被标记；
 *  - 自建（AC-3）：候选条目带 ➕，添加即进入手填式编辑（填能力位后保存），
 *    候选本身不自动成为已定义模型；已定义条目列出但不再提供 ➕。 */
export function fillModelCatalog() {
  const box = document.getElementById("cfg-model-catalog-list");
  if (!box) return;
  box.innerHTML = "";
  const builtin = currentSourceBuiltin();

  if (builtin) {
    if (cfgModelsCatalog.length === 0 && cfgCatalogMissing.length === 0) {
      box.appendChild(el("div", "muted", t("models.noModelCanBeAdded")));
      return;
    }
    const enabled = new Set(cfgEnabledModels);
    for (const entry of cfgModelsCatalog) {
      box.appendChild(catalogCheckRow(entry, enabled.has(entry.id), null, null));
    }
    // AC-8：已勾选但目录中已无此项——保留列出与勾选态，标记 + 说明（文案走字典）。
    for (const id of cfgCatalogMissing) {
      box.appendChild(catalogCheckRow({ id }, true, t("models.noLongerInCatalog"), t("models.noLongerInCatalogHelp")));
    }
    return;
  }

  if (cfgModelsCatalog.length === 0) {
    box.appendChild(el("div", "muted", t("models.noModelCanBeAdded")));
    return;
  }
  const defined = new Set(cfgSourceModels.map((m) => m.id));
  for (const entry of cfgModelsCatalog) {
    const row = el("div", "cfg-model-catalog-item");
    row.appendChild(el("span", "cfg-model-catalog-id", entry.id));
    const badge = catalogSourceBadge(entry);
    if (badge) row.appendChild(badge);
    if (!defined.has(entry.id)) {
      const add = el("button", "cfg-model-catalog-add", "➕");
      add.type = "button";
      add.title = t("models.addModelId", { id: entry.id });
      add.onclick = () => addModel(entry.id);
      row.appendChild(add);
    }
    box.appendChild(row);
  }
}

/** 添加一个模型：内置来源 → 加入白名单；自建来源 → 加入模型定义。 */
export function addModel(modelId) {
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
    // 票 #806 AC-3：添加候选 / 手填后直接进入手填式编辑（展开能力编辑，
    // 用户填能力位后保存）；保存前候选不会成为服务端已定义模型。
    cfgEditingModel = id;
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
  cfgCatalogMissing = [];
  renderSourceTree();
  renderSourceForm();
  fillModelCatalog();
}

// ── 模型来源表单的模块级按钮接线（原 settings.js 文件尾部）──

/** reloadModelSettings（settings.js）落库后的来源侧状态落地：
 *  从 cfgSettings 同步来源列表并重绘来源树/表单。 */
export function applyModelSettings(selectId) {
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

/** 模型目录缓存的写入口（add-source-panel 拉取目录后落库；ESM 导入绑定不可重赋值）。
 *  missing = 已勾选但目录中已无此项的模型 id（票 #806 AC-8），缺省为空。 */
export function setCfgModelsCatalog(next, missing = []) {
  cfgModelsCatalog = next;
  cfgCatalogMissing = missing;
}
