import { el } from "./snapshot.js";
import { t } from "./i18n.js";

// 票 #482：app.js / settings.js 拆分后的职责模块。

// ── #145：项目/会话栏拖宽 + 宽度记忆 ──────────────────────────────
// 拖动「项目」「会话」栏右边界调宽；结果写入 main 的内联变量
// （--col-tree / --col-sessions），优先于各模式块/断点里的栏宽；
// 移动端（≤760px）不渲染把手、也不应用记忆宽度（AC-5，CSS 侧另隐藏把手）。
const COLUMN_WIDTHS_STORAGE_KEY = "pi-box.col-widths.v1";

const COLUMN_WIDTH_MIN_PX = 180;

const COLUMN_WIDTH_MAX_RATIO = 0.4;

const COLUMN_WIDTH_SLOTS = [
  { key: "tree", panelId: "panel-tree", variable: "--col-tree" },
  { key: "sessions", panelId: "panel-sessions", variable: "--col-sessions" },
];

/** 拖宽夹取在 [180px, 视口宽度 40%] 内（AC-2）；视口小到 40% < 180 时保留 180。 */
function clampColumnWidth(width, viewportWidth) {
  const max = Math.floor(viewportWidth * COLUMN_WIDTH_MAX_RATIO);
  return Math.min(Math.max(Math.round(width), COLUMN_WIDTH_MIN_PX), Math.max(COLUMN_WIDTH_MIN_PX, max));
}

/** 读写风格对齐 expanded-projects（AC-3）：版本号 key + try/catch 容错。 */
function loadColumnWidths() {
  try {
    const saved = JSON.parse(localStorage.getItem(COLUMN_WIDTHS_STORAGE_KEY) || "{}");
    return saved !== null && typeof saved === "object" && !Array.isArray(saved) ? saved : {};
  } catch {
    return {};
  }
}

function saveColumnWidths(widths) {
  try {
    localStorage.setItem(COLUMN_WIDTHS_STORAGE_KEY, JSON.stringify(widths));
  } catch {
    // localStorage 可能被浏览器策略禁用；此时仅本次会话内保留宽度，不持久化。
  }
}

/** 刷新后恢复记忆宽度（按当前视口再夹取一次）；返回实际应用的槽位数。 */
function applyStoredColumnWidths(mainEl, viewportWidth) {
  const stored = loadColumnWidths();
  let applied = 0;
  for (const slot of COLUMN_WIDTH_SLOTS) {
    const raw = Number(stored[slot.key]);
    if (!Number.isFinite(raw) || raw <= 0) continue;
    mainEl.style.setProperty(slot.variable, `${clampColumnWidth(raw, viewportWidth)}px`);
    applied += 1;
  }
  return applied;
}

/** 断点降到移动端时清掉内联变量，回到模式样式表的栏宽（AC-5）。 */
function clearColumnWidthOverrides(mainEl) {
  for (const slot of COLUMN_WIDTH_SLOTS) mainEl.style.removeProperty(slot.variable);
}

/** 给一个栏槽位创建拖拽把手并接上 pointer 拖拽（AC-1）。 */
function setupColumnResizer(mainEl, slot) {
  const panel = document.getElementById(slot.panelId);
  if (!panel) return;
  const handle = el("div", "col-resizer");
  handle.setAttribute("role", "separator");
  handle.setAttribute("aria-orientation", "vertical");
  handle.setAttribute("aria-label", slot.key === "tree" ? t("layout.dragToResizeTheProjectsColumn") : t("layout.dragToResizeTheConversationsColumn"));
  handle.title = t("layout.dragToResizeTheColumn");
  panel.appendChild(handle);

  let drag = null; // { startX, startWidth }
  handle.addEventListener("pointerdown", (event) => {
    if (event.button !== undefined && event.button !== 0) return;
    drag = { startX: event.clientX, startWidth: panel.getBoundingClientRect().width };
    handle.classList.add("dragging");
    document.body.classList.add("col-dragging");
    handle.setPointerCapture?.(event.pointerId);
    event.preventDefault();
  });
  handle.addEventListener("pointermove", (event) => {
    if (!drag) return;
    // 拖动过程实时夹取、无 transition（AC-2）。
    const width = clampColumnWidth(drag.startWidth + (event.clientX - drag.startX), window.innerWidth);
    mainEl.style.setProperty(slot.variable, `${width}px`);
  });
  const endDrag = (event) => {
    if (!drag) return;
    const raw = drag.startWidth + (event.clientX - drag.startX);
    const width = clampColumnWidth(raw, window.innerWidth);
    drag = null;
    handle.classList.remove("dragging");
    document.body.classList.remove("col-dragging");
    mainEl.style.setProperty(slot.variable, `${width}px`);
    const widths = loadColumnWidths();
    widths[slot.key] = width;
    saveColumnWidths(widths);
    if (raw !== width) {
      // 仅拖出界、松手归位时用一次 transition（AC-2），动画结束后移除。
      mainEl.classList.add("col-settle");
      setTimeout(() => mainEl.classList.remove("col-settle"), 200);
    }
  };
  handle.addEventListener("pointerup", endDrag);
  handle.addEventListener("pointercancel", endDrag);
}

const COLUMN_DESKTOP_MEDIA = "(min-width: 761px)";

export function initColumnResizers() {
  const main = document.querySelector("main");
  if (!main) return;
  const desktop = typeof window.matchMedia === "function" ? window.matchMedia(COLUMN_DESKTOP_MEDIA) : null;
  const sync = () => {
    if (!desktop || desktop.matches) applyStoredColumnWidths(main, window.innerWidth);
    else clearColumnWidthOverrides(main); // ≤760px：不应用拖出的宽度（AC-5）
  };
  sync();
  if (desktop?.addEventListener) desktop.addEventListener("change", sync);
  else desktop?.addListener?.(sync);
  window.addEventListener("resize", () => {
    // 视口变窄时按 40% 上限重新夹取已应用的宽度（不回写存储；只有拖动才回写）。
    if (desktop && !desktop.matches) return;
    for (const slot of COLUMN_WIDTH_SLOTS) {
      const cur = parseFloat(main.style.getPropertyValue(slot.variable));
      if (Number.isFinite(cur)) main.style.setProperty(slot.variable, `${clampColumnWidth(cur, window.innerWidth)}px`);
    }
  });
  for (const slot of COLUMN_WIDTH_SLOTS) setupColumnResizer(main, slot);
}
