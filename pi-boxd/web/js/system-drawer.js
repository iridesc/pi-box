import { parseHeredityLines } from "./agent-editor.js";
import { APP_ICON_MODES, DEFAULT_APP_TITLE_KEY, appIconHref, applyBranding, savePrefsPatch } from "./branding.js";
import { ensureConversationTree } from "./conversation-tree.js";
import { helpTip } from "./help-tip.js";
import { setLocale, t } from "./i18n.js";
import { appendCompletionReminderSwitches } from "./settings.js";
import { el } from "./snapshot.js";
import { renderTree } from "./tree.js";
import { selectField } from "./select-field.js";

// 票 #482：app.js / settings.js 拆分后的职责模块。

export async function renderDrawerSystem(panel) {
  const sys = await (await fetch("/api/system")).json();
  const prefs = await (await fetch("/api/prefs")).json();
  panel.innerHTML = "";
  // 容器信息
  const sec1 = el("div", "drawer-section");
  sec1.appendChild(el("h3", "", t("system.container")));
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
  sec2.appendChild(el("h3", "", t("system.paths")));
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
  sec3.appendChild(el("h3", "", t("system.credentialsOverview")));
  for (const p of sys.providers) {
    const row = el("div", "kv-row");
    row.appendChild(el("span", "", `${p.label} (${p.id})`));
    const tag = el("span", p.configured ? "tag tag-ok" : "tag tag-warn");
    tag.textContent = p.configured ? t("system.configured") : t("system.notConfigured");
    row.appendChild(tag);
    sec3.appendChild(row);
  }
  panel.appendChild(sec3);
  // 偏好
  const sec4 = el("div", "drawer-section");
  sec4.appendChild(el("h3", "", t("system.preferences")));
  const densityRow = el("div", "form-row");
  densityRow.appendChild(el("label", "", t("system.density")));
  const densitySel = selectField({
    options: [
      { value: "comfortable", text: t("system.comfortable") },
      { value: "compact", text: t("system.compact") },
    ],
    value: prefs.density,
    onChange: async () => {
      await fetch("/api/prefs", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ density: densitySel.value }) });
      document.body.classList.toggle("density-compact", densitySel.value === "compact");
    },
  });
  densityRow.appendChild(densitySel);
  sec4.appendChild(densityRow);
  const themeRow = el("div", "form-row");
  themeRow.appendChild(el("label", "", t("system.theme")));
  const themeSel = selectField({
    options: [
      { value: "dark", text: t("system.dark") },
      { value: "light", text: t("system.light") },
    ],
    value: prefs.theme,
    onChange: async () => {
      await fetch("/api/prefs", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ theme: themeSel.value }) });
      document.body.classList.toggle("theme-light", themeSel.value === "light");
    },
  });
  themeRow.appendChild(themeSel);
  sec4.appendChild(themeRow);

  // 票 #732（AC-4）：界面语言下拉。保存经 savePrefsPatch（/api/prefs，跨端同步），
  // setLocale 后由 app.js 订阅者统一 applyLocale + 重绘当前视图；
  // 不读浏览器语言，无偏好时服务端默认 "en"。
  const langRow = el("div", "form-row");
  langRow.appendChild(el("label", "", t("settings.language")));
  const langSel = selectField({
    options: [
      { value: "en", text: t("settings.language.en") },
      { value: "zh", text: t("settings.language.zh") },
    ],
    value: prefs.uiLanguage,
    onChange: async () => {
      await savePrefsPatch({ uiLanguage: langSel.value });
      setLocale(langSel.value);
    },
  });
  langRow.appendChild(langSel);
  sec4.appendChild(langRow);

  // 票 #558 AC-3：会话活跃窗口（分钟）——会话树种子窗口
  // conversationWindowMinutes（#556，默认 60）。保存经 /api/prefs，
  // 服务端读取侧归一化（非法值回落 60，字段恒存在）；保存后以
  // 服务端归一化结果回填输入框，并强制刷新一次树缓存（fresh，跳过 10s TTL）立即生效。
  const convWindowRow = el("div", "form-row");
  convWindowRow.appendChild(el("label", "", t("system.conversationWindowMinutes")));
  const convWindowInput = document.createElement("input");
  convWindowInput.type = "number";
  convWindowInput.min = "1";
  convWindowInput.step = "1";
  convWindowInput.value = String(prefs.conversationWindowMinutes);
  convWindowInput.title = t("system.theActiveTimeWindowMinutesFor");
  convWindowRow.appendChild(convWindowInput);
  convWindowInput.onchange = async () => {
    const saved = await savePrefsPatch({ conversationWindowMinutes: Number(convWindowInput.value) });
    convWindowInput.value = String(saved.conversationWindowMinutes);
    void ensureConversationTree({ fresh: true }).then((refreshed) => { if (refreshed) renderTree(); });
  };
  sec4.appendChild(convWindowRow);

  appendCompletionReminderSwitches(sec4, prefs);

  // 大图处理：边长阈值 + 重叠率。比例正常（宽高比 ≤ 1.85）的图直接缩放到边长阈值；
  // 长条图（> 1.85）先切成正方形块再缩放。
  const tileEdgeRow = el("div", "form-row");
  tileEdgeRow.appendChild(el("label", "", t("system.imageEdgeLength")));
  const tileEdgeInput = document.createElement("input");
  tileEdgeInput.type = "number";
  tileEdgeInput.min = "128";
  tileEdgeInput.max = "8192";
  tileEdgeInput.step = "1";
  tileEdgeInput.value = String(prefs.imageTiles?.tileEdge ?? 1568);
  tileEdgeInput.title =
    t("system.theLongEdgePixelsAfterImages");
  tileEdgeRow.appendChild(tileEdgeInput);
  sec4.appendChild(tileEdgeRow);

  const overlapRow = el("div", "form-row");
  overlapRow.appendChild(el("label", "", t("system.tileOverlap")));
  const overlapInput = document.createElement("input");
  overlapInput.type = "number";
  overlapInput.min = "0";
  overlapInput.max = "50";
  overlapInput.step = "1";
  overlapInput.value = String(Math.round((prefs.imageTiles?.overlapRatio ?? 0.15) * 100));
  overlapInput.title = t("system.theOverlapRatioBetweenAdjacentTiles");
  overlapRow.appendChild(overlapInput);
  sec4.appendChild(overlapRow);

  const tileHint = el("div", "muted", "");
  const renderTileHint = () => {
    const tiles = prefs.imageTiles ?? {};
    tileHint.textContent = t("system.scaledToALongEdgeOf", { edge: tiles.tileEdge ?? 1568, overlap: Math.round((tiles.overlapRatio ?? 0.15) * 100) });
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
  const brandTitle = el("h3", "", t("system.branding"));
  brandTitle.appendChild(helpTip(t("system.affectsOnlyTheBrowserTabTitle")));
  sec5.appendChild(brandTitle);

  const titleRow = el("div", "form-row");
  titleRow.appendChild(el("label", "", t("system.pageTitle")));
  const titleInput = document.createElement("input");
  titleInput.type = "text";
  titleInput.maxLength = 120;
  titleInput.placeholder = t(DEFAULT_APP_TITLE_KEY);
  titleInput.value = prefs.appTitle ?? "";
  titleRow.appendChild(titleInput);
  sec5.appendChild(titleRow);

  const iconRow = el("div", "form-row");
  iconRow.appendChild(el("label", "", t("common.icon")));
  const iconBox = el("div", "brand-icon");
  const preview = document.createElement("img");
  preview.className = "brand-icon-preview";
  preview.alt = t("system.iconPreview");
  iconBox.appendChild(preview);

  // ui-select-nogrow：在 .form-row 里不被 select 的 flex:1 拉伸（品牌图标行内固定宽度）。
  const iconSel = selectField({
    options: APP_ICON_MODES.map(([value, labelKey]) => ({ value, text: labelKey ? t(labelKey) : "Emoji" })),
    className: "ui-select-nogrow",
  });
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
      status.textContent = t("system.theIconCannotExceed512Kb");
      fileInput.value = "";
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      iconDraft = { kind: "upload", dataUrl: String(reader.result), href: String(reader.result) };
      renderIconPreview();
      status.className = "form-status";
      status.textContent = t("system.selectedNameItTakesEffectAfter", { name: file.name });
    };
    reader.readAsDataURL(file);
  };

  const brandActions = el("div", "form-actions");
  const status = el("div", "form-status");
  brandActions.appendChild(status);
  const resetIcon = el("button", "btn-secondary", t("system.restoreTheDefaultIcon"));
  resetIcon.type = "button";
  resetIcon.onclick = async () => {
    try {
      const r = await fetch("/api/branding/icon", { method: "DELETE" });
      const data = await r.json();
      if (!r.ok) throw new Error(data.error || t("system.restoreFailed"));
      prefs.appIcon = data.appIcon;
      iconDraft = null;
      fileInput.value = "";
      iconSel.value = "default";
      syncIconMode();
      applyBranding(prefs);
      status.className = "form-status ok";
      status.textContent = t("system.defaultIconRestored");
    } catch (error) {
      status.className = "form-status err";
      status.textContent = `❌ ${error.message}`;
    }
  };
  brandActions.appendChild(resetIcon);
  const saveBrand = el("button", "", t("common.save"));
  saveBrand.type = "button";
  saveBrand.onclick = async () => {
    status.className = "form-status";
    status.textContent = t("common.saving2");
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
          if (!r.ok) throw new Error(data.error || t("system.iconUploadFailed"));
          appIcon = data.appIcon;
        } else if (appIcon.type !== "upload") {
          throw new Error(t("system.pleasePickAnIconFileFirst"));
        }
      } else if (mode === "emoji") {
        const emoji = emojiInput.value.trim();
        if (!emoji) throw new Error(t("system.pleaseEnterAnEmoji"));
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
      status.textContent = t("common.saved");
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
  const sysHeredityTitle = el("h3", "", t("system.systemLevelHeredityPrompts"));
  sysHeredityTitle.appendChild(helpTip(t("system.platformLevelConventionsOutermostInThe")));
  secHeredity.appendChild(sysHeredityTitle);
  const heredityTextarea = document.createElement("textarea");
  heredityTextarea.className = "cfg-textarea agent-heredity-input";
  heredityTextarea.rows = 6;
  heredityTextarea.placeholder = t("system.oneConventionPerLineEG");
  const heredityStatus = el("div", "form-status");
  const hereditySave = el("button", "", t("common.save"));
  hereditySave.type = "button";
  hereditySave.onclick = async () => {
    hereditySave.disabled = true;
    heredityStatus.className = "form-status";
    heredityStatus.textContent = t("common.saving2");
    try {
      const r = await fetch("/api/heredity", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ heredity: parseHeredityLines(heredityTextarea.value) }),
      });
      const data = await r.json();
      if (!r.ok) throw new Error(data.error || t("common.saveFailed"));
      heredityStatus.className = "form-status ok";
      heredityStatus.textContent = (data.heredity ?? []).length > 0
        ? t("common.saved")
        : t("system.clearedNoLongerPartOfThe");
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
    if (!r.ok) throw new Error(data.error || t("common.readFailed"));
    heredityTextarea.value = (data.heredity ?? []).join("\n");
  }).catch((error) => {
    heredityStatus.className = "form-status err";
    heredityStatus.textContent = t("system.failedToReadHeredityPromptsMessage", { message: error.message });
  });

  syncIconMode();
  // 应用偏好（标题 / 图标 / 主题 / 密度）
  applyBranding(prefs);
}
