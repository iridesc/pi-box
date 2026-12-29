// 票 #732（父 spec #731）：前端 i18n 骨架。
//
// 设计约束（对应 AC）：
// - 字典是**一个大扁平对象**（点分 key 命名空间），zh/en 各一份，不分模块拆文件（AC-2）；
// - t(key, vars?)：{name} 插值；缺变量保留占位并 console.warn；未知 key 返回 key 本身并 console.warn（AC-1）；
// - 模块顶层不碰 DOM，node 测试可直接 import（applyLocale 只在调用时写 <html lang>）；
// - setLocale 是入口层：只认 UI_LANGUAGES 里的值，非法值直接抛（服务端 normalizePrefs 已兜底，
//   这里再抛是防前端内部传错，不静默回落）；变更后通知 subscribe 的订阅方（AC-1）。

import { STRINGS_EN } from "./strings.en.js";
import { STRINGS_ZH } from "./strings.zh.js";

/** 支持的语言（与服务端 io.mjs DEFAULT_PREFS.uiLanguage 的取值一致）。 */
export const UI_LANGUAGES = ["en", "zh"];

const DICTIONARIES = { en: STRINGS_EN, zh: STRINGS_ZH };

// 默认 English（AC-4：不读浏览器语言；无偏好时服务端也下发 "en"）。
let locale = "en";

const subscribers = new Set();

/** 当前 locale（"en" | "zh"）。 */
export function getLocale() {
  return locale;
}

/** 切换 locale 并通知订阅方；非法值直接抛（入口层严格校验，不隐式回落）。 */
export function setLocale(next) {
  if (!UI_LANGUAGES.includes(next)) throw new Error(`未知的界面语言：${next}`);
  locale = next;
  for (const fn of subscribers) fn(locale);
}

/** 取文案并做 {name} 插值。
 *  - 未知 key：返回 key 本身并 console.warn（骨架期漏迁移的文案不至于渲染空白）；
 *  - 缺插值变量：保留 {name} 占位并 console.warn（不渲染出 undefined）。 */
export function t(key, vars) {
  const template = DICTIONARIES[locale][key];
  if (typeof template !== "string") {
    console.warn(`[i18n] 缺少文案 key：${key}`);
    return key;
  }
  return template.replace(/\{(\w+)\}/g, (placeholder, name) => {
    if (vars && vars[name] !== undefined && vars[name] !== null) return String(vars[name]);
    console.warn(`[i18n] 文案 ${key} 缺少插值变量：{${name}}`);
    return placeholder;
  });
}

/** 把当前 locale 写到 <html lang>（AC-7）。 */
export function applyLocale() {
  document.documentElement.lang = locale === "zh" ? "zh-CN" : "en";
}

/** 订阅 locale 变更（setLocale 后触发）；返回退订函数。 */
export function subscribe(fn) {
  subscribers.add(fn);
  return () => subscribers.delete(fn);
}