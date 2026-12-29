import { claimModal, releaseModal } from "./modal-guard.js";
import { t } from "./i18n.js";

// 票 #542：页头「pi-box」标题点击弹出「关于」弹窗——产品名称、构建版本 id
// （/api/system 的 commit 短 sha + buildTime）、git 仓库地址、开源协议。
// 打开 / 关闭全程不碰 h1 的文本 / class / title：SSE 连接状态表达仍归
// sse.js 独占维护（#435，AC-3）。
//
// 只 import modal-guard（叶子模块），不用 snapshot.js 的 el：snapshot 的依赖图
// 庞大且带循环（tree.js ↔ files.js 等），在这里引入会改变 ESM 求值顺序、
// 触发既有循环依赖的 TDZ（view-exclusivity / inline-panel-real-chain 会红）。

const ABOUT_REPO_URL = "https://github.com/iridesc/pi-box";
const ABOUT_LICENSE_LINE = "MIT · Copyright (c) 2026 iridesc";

function node(tag, className, text) {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text !== undefined) e.textContent = text;
  return e;
}

/** 「关于」弹窗。构建版本行异步取 /api/system；请求失败或字段缺失时只在
 *  版本行内降级显示，不向弹窗外抛未捕获异常（AC-4）。 */
export async function openAboutModal() {
  // 票 #473 同款防重入：弹窗已打开时忽略重复点击。
  if (!claimModal("about-modal")) return;
  const overlay = node("div", "drawer-submodal-backdrop");
  const modal = node("div", "drawer-submodal about-modal");
  modal.setAttribute("role", "dialog");
  modal.setAttribute("aria-modal", "true");

  const head = node("div", "modal-head");
  head.appendChild(node("h2", "", t("about.about")));
  const closeBtn = node("button", "close-btn", "×");
  closeBtn.type = "button";
  closeBtn.setAttribute("aria-label", t("common.close"));
  head.appendChild(closeBtn);
  modal.appendChild(head);

  const body = node("div", "modal-body about-body");
  const versionValue = node("span", "about-version", t("common.loading"));
  const repoLink = document.createElement("a");
  repoLink.href = ABOUT_REPO_URL;
  repoLink.textContent = ABOUT_REPO_URL;
  repoLink.target = "_blank";
  repoLink.rel = "noopener";
  for (const [label, value] of [
    [t("about.product"), node("span", "", "pi-box")],
    [t("about.build"), versionValue],
    [t("about.repository"), repoLink],
    [t("about.license"), node("span", "", ABOUT_LICENSE_LINE)],
  ]) {
    const row = node("div", "form-row");
    row.appendChild(node("label", "", label));
    row.appendChild(value);
    body.appendChild(row);
  }
  modal.appendChild(body);

  const onKeydown = (event) => {
    if (event.key !== "Escape") return;
    close();
  };
  const close = () => {
    releaseModal("about-modal");
    overlay.remove();
    document.removeEventListener("keydown", onKeydown);
  };
  closeBtn.onclick = close;
  overlay.onclick = (event) => { if (event.target === overlay) close(); };
  overlay.appendChild(modal);
  document.body.appendChild(overlay);
  document.addEventListener("keydown", onKeydown);

  try {
    const res = await fetch("/api/system");
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    // 旧服务端可能没有 container 或其字段，缺省按 unknown 显示而不崩（AC-4）。
    const c = data.container ?? {};
    versionValue.textContent = `${c.commit ?? "unknown"} · ${c.buildTime ?? "unknown"}`;
  } catch (error) {
    versionValue.textContent = t("about.failedToLoadBuildInfoMessage", { message: error.message });
  }
}

/** 把 h1 点击 / 聚焦后 Enter 接到「关于」弹窗。刻意用 addEventListener 而非
 *  覆盖 onclick：reconnecting 态下 sse.js 仍以 onclick 做手动重连，两者共存；
 *  不读写 h1 的文本 / class / title（AC-3）。h1 的 tabindex 在 index.html 静态给出。 */
export function wireAboutModal() {
  const h1 = document.querySelector("header h1");
  if (!h1) return;
  h1.addEventListener("click", () => { openAboutModal(); });
  h1.addEventListener("keydown", (event) => {
    if (event.key === "Enter") openAboutModal();
  });
}