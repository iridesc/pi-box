import { claimModal, releaseModal } from "./modal-guard.js";
import { el } from "./snapshot.js";
import { t } from "./i18n.js";

// 票 #482：app.js / settings.js 拆分后的职责模块。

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
  closeBtn.setAttribute("aria-label", t("common.close"));
  head.appendChild(closeBtn);
  modal.appendChild(head);
  modal.appendChild(el("div", "modal-body drawer-loading", t("common.loading")));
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
export async function openEditorWithSkeleton({ key, title, load }) {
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
