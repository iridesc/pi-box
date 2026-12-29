import { releaseModal } from "./modal-guard.js";
import { el } from "./snapshot.js";
import { t } from "./i18n.js";

// 票 #482：app.js / settings.js 拆分后的职责模块。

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
  closeBtn.setAttribute("aria-label", t("common.close"));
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
