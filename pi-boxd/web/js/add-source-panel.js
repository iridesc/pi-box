import { MASKED_API_KEY } from "../app.js";
import { addModel, cfgApis, cfgCatalog, cfgCurrentSource, cfgSources, currentSourceBuiltin, fillModelCatalog, setCfgModelsCatalog, sourceById, sourceDisplayName } from "./model-source-form.js";
import { refresh } from "./render-pipeline.js";
import { reloadModelSettings, sourceFormPayload } from "./settings.js";
import { selectField } from "./select-field.js";
import { el } from "./snapshot.js";
import { uiAlert, uiConfirm } from "./ui-dialog.js";
import { t } from "./i18n.js";

// 票 #482：app.js / settings.js 拆分后的职责模块。

/** 「＋ 添加」面板：内置来源（从目录选）+ 自建来源（手填）。 */
function renderAddSourcePanel() {
  const panel = document.getElementById("add-provider-panel");
  panel.innerHTML = "";
  const configured = new Set(cfgSources.map((s) => s.id));
  const candidates = cfgCatalog.filter((p) => !configured.has(p.id));
  panel.appendChild(el("div", "provider-add-title", t("addsource.builtInProviders")));
  if (candidates.length === 0) {
    panel.appendChild(el("div", "muted", t("addsource.allBuiltInProvidersHaveBeen")));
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
        // 票 #751 AC-3：添加面板无就地状态位，内置来源添加失败走 uiAlert。
        await uiAlert({ message: data.error || t("addsource.addFailed") });
        return;
      }
      panel.classList.add("hidden");
      await reloadModelSettings(p.id);
    };
    panel.appendChild(b);
  }

  panel.appendChild(el("div", "provider-add-title", t("addsource.customProviders")));
  const idInput = el("input");
  idInput.type = "text";
  idInput.placeholder = t("addsource.providerIdEGLocalQwen");
  idInput.className = "provider-add-input";
  const nameInput = el("input");
  nameInput.type = "text";
  nameInput.placeholder = t("addsource.displayNameOptional");
  nameInput.className = "provider-add-input";
  const urlInput = el("input");
  urlInput.type = "text";
  urlInput.placeholder = t("addsource.baseUrlEGHttp192");
  urlInput.className = "provider-add-input";
  const modelInput = el("input");
  modelInput.type = "text";
  modelInput.placeholder = t("addsource.modelIdsCommaSeparatedEG");
  modelInput.className = "provider-add-input";
  const apiSel = selectField({
    options: cfgApis.map((api) => ({ value: api, text: api === "openai-completions" ? t("addsource.openaiCompatible") : t("addsource.anthropicCompatible") })),
    className: "provider-add-input",
  });
  panel.appendChild(idInput);
  panel.appendChild(nameInput);
  panel.appendChild(urlInput);
  panel.appendChild(apiSel);
  panel.appendChild(modelInput);
  const create = el("button", "provider-add-item", t("addsource.createCustomProvider"));
  create.type = "button";
  create.onclick = async () => {
    const id = idInput.value.trim();
    if (!id) {
      await uiAlert({ message: t("addsource.enterAProviderIdMustStart") });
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
      await uiAlert({ message: data.error || t("common.createFailed") });
      return;
    }
    panel.classList.add("hidden");
    await reloadModelSettings(id);
  };
  panel.appendChild(create);
}

const sourceKeyInput = document.getElementById("source-key");

/** 票 #806：构造 /api/models 请求体（同步纯函数，便于按函数切片测试）。
 *  - 内置：force=true 强制刷新（AC-7，跳过服务端窗口期）；
 *  - 自建：online:true 携带表单当前值（baseUrl/apiKey/api，不必先保存）；
 *    apiKey 为空时不携带，后端回落已保存的 key（掩码值永远不会发出去）。 */
function fetchModelsRequestBody({ builtin, provider, force, baseUrl, api, apiKey }) {
  if (builtin) return force ? { provider, force: true } : { provider };
  const body = { provider, online: true, baseUrl, api };
  if (apiKey) body.apiKey = apiKey;
  return body;
}

/** 票 #806 AC-6：anthropic-messages 协议没有标准列模型端点（ADR 0038 决策 2），
 *  点击获取只提示手填、不发起请求。 */
function customProtocolUnsupported(builtin, api) {
  return !builtin && api === "anthropic-messages";
}

/** 票 #806 AC-5：获取成功后的状态文案——内置在线不可达时明确说明已回退内建目录。 */
function catalogStatusText({ builtin, online, count }) {
  if (builtin && online?.status === "unreachable") {
    return t("models.usingBuiltinCatalogOnlineUnreachable");
  }
  return t("addsource.catalogContainsCountModels", { count });
}

/** 拉取来源的模型目录（票 #806：内置取合并目录，自建在线取候选）。 */
async function fetchModelCatalog({ force = false } = {}) {
  const status = document.getElementById("source-status");
  const keyInput = document.getElementById("source-key");
  const builtin = currentSourceBuiltin();
  const body = fetchModelsRequestBody({
    builtin,
    provider: cfgCurrentSource,
    force,
    baseUrl: document.getElementById("source-baseurl").value,
    api: document.getElementById("source-api").value,
    apiKey: keyInput.dataset.masked === "true" ? "" : keyInput.value,
  });
  status.className = "form-status";
  status.textContent = t("addsource.fetchingTheModelCatalog");
  const r = await fetch("/api/models", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await r.json();
  if (!r.ok) {
    // AC-5：自建获取失败原样展示后端英文原因（i18n 约定：后端错误不翻译）。
    status.className = "form-status err";
    status.textContent = `❌ ${data.error || t("addsource.fetchFailed")}`;
    return false;
  }
  // AC-6 的后端侧兜底（前端已先本地拦截）：响应显式 supported:false 时只提示。
  if (data.supported === false) {
    status.className = "form-status";
    status.textContent = t("models.protocolNotSupportedManualEntry");
    return false;
  }
  // AC-8：missingEnabled 只落库展示，不改动已勾选状态。
  const entries = data.entries ?? [];
  setCfgModelsCatalog(entries, builtin ? (data.missingEnabled ?? []) : []);
  fillModelCatalog();
  status.className = "form-status ok";
  status.textContent = catalogStatusText({ builtin, online: data.online, count: entries.length });
  return true;
}

/** 票 #806 AC-1/AC-6：统一获取入口的协议分档门禁——anthropic-messages 只提示
 *  不发请求；其余协议照常执行。获取与强制刷新共用。 */
function withProtocolGate(run) {
  if (customProtocolUnsupported(currentSourceBuiltin(), document.getElementById("source-api").value)) {
    const status = document.getElementById("source-status");
    status.className = "form-status";
    status.textContent = t("models.protocolNotSupportedManualEntry");
    return;
  }
  return run();
}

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

document.getElementById("source-model-add-btn").onclick = () => addModel(document.getElementById("source-model-add").value);

document.getElementById("source-model-add").onkeydown = (ev) => {
  if (ev.key === "Enter") { ev.preventDefault(); addModel(ev.target.value); }
};

// 票 #806 AC-1：统一「获取模型」入口——内置与自建同一按钮；
// AC-7：强制刷新一次的途径（跳过服务端窗口期）；两者都过协议分档门禁（AC-6）。
document.getElementById("fetch-models").onclick = () => withProtocolGate(() => fetchModelCatalog({}));
document.getElementById("refresh-models").onclick = () => withProtocolGate(() => fetchModelCatalog({ force: true }));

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
  status.textContent = t("addsource.sendingARealModelRequest");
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
    ? t("addsource.connectedProviderModelLatencyMs", { provider: data.provider, model: data.modelId, latency: data.latencyMs })
    : `❌ ${data.error || t("common.connectionFailed")}`;
};

// 删除来源
document.getElementById("source-delete").onclick = async () => {
  const id = cfgCurrentSource;
  if (!id) return;
  const source = sourceById(id);
  if (!(await uiConfirm({ message: t("addsource.deleteProviderNameAgentsReferencingIt", { name: sourceDisplayName(source) }), danger: true }))) return;
  const r = await fetch("/api/settings/delete", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ provider: id }),
  });
  const data = await r.json();
  if (!r.ok) {
    await uiAlert({ message: data.error || t("common.deleteFailed") });
    return;
  }
  await reloadModelSettings();
  refresh();
};

// 保存来源
document.getElementById("source-save").onclick = async () => {
  const status = document.getElementById("source-status");
  status.className = "form-status";
  status.textContent = t("common.saving2");
  const payload = sourceFormPayload();
  if (!payload.id) {
    status.className = "form-status err";
    status.textContent = t("addsource.enterAProviderId");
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
    status.textContent = `❌ ${data.error || t("common.saveFailed")}`;
    return;
  }
  await reloadModelSettings(payload.id);
  // 重绘会清空状态区，所以保存结果放在重绘之后写。
  const done = document.getElementById("source-status");
  done.className = "form-status ok";
  done.textContent = t("common.saved");
  refresh();
};
