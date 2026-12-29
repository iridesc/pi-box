import { appPrefs, setAppPrefs, updateTitleBadge } from "./notifications.js";
import { t } from "./i18n.js";

// 票 #482：app.js / settings.js 拆分后的职责模块。

// ─── 品牌（浏览器标签页标题 / 图标） ────────────────────────────────────────
// 票 #733：导出 key 而非译文，消费方渲染时 t()（切语言无需刷新，AC-7）。
export const DEFAULT_APP_TITLE_KEY = "brand.piBoxMultiAgentPlatform";

export const APP_ICON_MODES = [
  ["default", "brand.defaultIcon"],
  ["emoji", null], // "Emoji" 一词不翻译
  ["upload", "brand.uploadImage"],
];

function escapeXml(value) {
  return String(value).replace(/[<>&"']/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" })[c]);
}

/** 由图标偏好算出 <link rel="icon"> 的 href。 */
export function appIconHref(icon) {
  if (icon?.type === "emoji" && icon.emoji) {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><text x="32" y="52" font-size="52" text-anchor="middle">${escapeXml(icon.emoji)}</text></svg>`;
    return `data:image/svg+xml,${encodeURIComponent(svg)}`;
  }
  if (icon?.type === "upload") return `/api/branding/icon?v=${icon.version ?? Date.now()}`;
  return "/favicon.svg";
}

/** 应用标题 / 图标 / 主题 / 密度（页面初次加载与保存后都走这里）。 */
export function applyBranding(prefs) {
  if (prefs && typeof prefs === "object") setAppPrefs({ ...appPrefs, ...prefs });
  updateTitleBadge();
  const link = document.getElementById("app-favicon");
  if (link) link.href = appIconHref(prefs?.appIcon);
  if (prefs?.density) document.body.classList.toggle("density-compact", prefs.density === "compact");
  if (prefs?.theme) document.body.classList.toggle("theme-light", prefs.theme === "light");
}

export async function savePrefsPatch(patch) {
  const r = await fetch("/api/prefs", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  });
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || t("common.saveFailed"));
  return r.json();
}
