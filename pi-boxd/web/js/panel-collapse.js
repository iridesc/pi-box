import { syncCollapseStripLabels } from "../app.js";
import { el } from "./snapshot.js";
import { t } from "./i18n.js";

// 票 #482：app.js / settings.js 拆分后的职责模块。

// ─── 项目/会话栏收起为竖窄条（#144 / spec #142） ─────────────────────────
// 收起宽度在 style.css 里通过覆盖第 1/2 槽变量（--col-tree/--col-sessions）实现，
// 省下的宽度自动被第 3 槽（--col-view，对话栏，1fr）吃掉（AC-3）。
// 收起状态带版本号 key 写入 localStorage，刷新后保持（AC-5）。
// 移动端（≤760px 断点）不渲染折叠按钮与竖窄条，单栏 tab 行为不变（AC-6）。
const COLLAPSED_PANELS_STORAGE_KEY = "pi-box.collapsed-panels.v1";

// 票 #733：只存 key，渲染时 t()（AC-7）。
export const COLLAPSE_PANELS = [
  { id: "tree", nameKey: "layout.projectsColumn" },
  { id: "sessions", nameKey: "layout.conversationsColumn" },
];

const COLLAPSE_MOBILE_MEDIA = "(max-width: 760px)";

function loadCollapsedPanels() {
  const defaults = Object.fromEntries(COLLAPSE_PANELS.map(({ id }) => [id, false]));
  try {
    const saved = JSON.parse(localStorage.getItem(COLLAPSED_PANELS_STORAGE_KEY) || "{}");
    for (const { id } of COLLAPSE_PANELS) defaults[id] = Boolean(saved?.[id]);
    return defaults;
  } catch {
    return defaults;
  }
}

let collapsedPanels = loadCollapsedPanels();

function saveCollapsedPanels() {
  try {
    localStorage.setItem(COLLAPSED_PANELS_STORAGE_KEY, JSON.stringify(collapsedPanels));
  } catch {
    /* 隐私模式下 localStorage 可能不可写，忽略 */
  }
}

function isCollapseMobile() {
  return typeof window.matchMedia === "function"
    && window.matchMedia(COLLAPSE_MOBILE_MEDIA).matches;
}

function collapseButtonFor(id) {
  return document.querySelector(`.panel-collapse-btn[data-collapse-target="${id}"]`);
}

export function collapseStripFor(id) {
  return document.querySelector(`.panel-collapse-strip[data-collapse-target="${id}"]`);
}

/** 把收起状态映射到 body class；移动端强制不带 class，避免影响单栏 tab。 */
function applyCollapsedPanels() {
  const mobile = isCollapseMobile();
  for (const { id } of COLLAPSE_PANELS) {
    document.body.classList.toggle(`${id}-collapsed`, !mobile && collapsedPanels[id]);
  }
}

function setPanelCollapsed(id, collapsed) {
  if (!COLLAPSE_PANELS.some(({ id: known }) => known === id)) return;
  collapsedPanels[id] = collapsed;
  saveCollapsedPanels();
  applyCollapsedPanels();
}

/** 按视口创建（或移除）折叠按钮与竖窄条：移动端不渲染（AC-6）。 */
function renderCollapseControls() {
  const mobile = isCollapseMobile();
  for (const { id, nameKey } of COLLAPSE_PANELS) {
    const actions = document.querySelector(`#panel-${id} .panel-head-actions`);
    if (!actions) continue;
    let button = collapseButtonFor(id);
    let strip = collapseStripFor(id);
    if (mobile) {
      button?.remove();
      strip?.remove();
      continue;
    }
    if (!button) {
      button = el("button", "panel-collapse-btn", "‹");
      button.type = "button";
      button.dataset.collapseTarget = id;
      button.title = t("layout.collapseName", { name: t(nameKey) });
      button.setAttribute("aria-label", button.title);
      button.addEventListener("click", () => setPanelCollapsed(id, true));
      actions.appendChild(button);
    }
    if (!strip) {
      const section = document.getElementById(`panel-${id}`);
      if (!section) continue;
      strip = el("button", "panel-collapse-strip");
      strip.type = "button";
      strip.dataset.collapseTarget = id;
      strip.title = t("layout.expandName", { name: t(nameKey) });
      strip.setAttribute("aria-label", strip.title);
      strip.appendChild(el("span", "panel-collapse-strip-label", ""));
      strip.appendChild(el("span", "panel-collapse-strip-arrow", "›"));
      // 点竖窄条任意处即展开还原（AC-2）。
      strip.addEventListener("click", () => setPanelCollapsed(id, false));
      section.appendChild(strip);
    }
  }
  syncCollapseStripLabels();
}

export function initPanelCollapse() {
  renderCollapseControls();
  applyCollapsedPanels();
  // h2 标题在模式切换时被改写，同步竖窄条文字。
  if (typeof MutationObserver === "function") {
    const observer = new MutationObserver(syncCollapseStripLabels);
    for (const { id } of COLLAPSE_PANELS) {
      const heading = document.querySelector(`#panel-${id} .panel-head h2`);
      if (heading) observer.observe(heading, { childList: true, characterData: true, subtree: true });
    }
  }
  // 跨越 760px 断点时重新渲染控件并同步 class（AC-6）。
  if (typeof window.matchMedia === "function") {
    const mq = window.matchMedia(COLLAPSE_MOBILE_MEDIA);
    const onChange = () => { renderCollapseControls(); applyCollapsedPanels(); };
    if (typeof mq.addEventListener === "function") mq.addEventListener("change", onChange);
    else if (typeof mq.addListener === "function") mq.addListener(onChange);
  }
}
