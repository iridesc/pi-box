import { MASKED_API_KEY } from "../app.js";
import { addModel, cfgApis, cfgCatalog, cfgCurrentSource, cfgModelsCatalog, cfgSources, fillModelCatalog, setCfgModelsCatalog, sourceById, sourceDisplayName } from "./model-source-form.js";
import { refresh } from "./render-pipeline.js";
import { reloadModelSettings, sourceFormPayload } from "./settings.js";
import { el } from "./snapshot.js";

// 票 #482：app.js / settings.js 拆分后的职责模块。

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

const sourceKeyInput = document.getElementById("source-key");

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
  setCfgModelsCatalog(data.models ?? []);
  fillModelCatalog();
  status.className = "form-status ok";
  status.textContent = `✅ 目录包含 ${cfgModelsCatalog.length} 个模型`;
  return true;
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
