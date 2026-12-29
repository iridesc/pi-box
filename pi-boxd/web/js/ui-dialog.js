// 票 #748：统一 UI 反馈弹窗薄封装（uiAlert / uiConfirm / uiPrompt）。
// 复用 .drawer-submodal-backdrop + .drawer-submodal 遮罩/卡片骨架，作为后续
// 替换浏览器原生 prompt/confirm/alert 的基础（替换动作在后续票，本模块不接调用点）。
//
// 防重入：每种弹窗一个稳定 key 走 modal-guard；弹窗已开时重复调用被忽略
// （uiAlert 立即 resolve、uiConfirm resolve false、uiPrompt resolve null，
// 调用方无需等待）。所有关闭路径（按钮 / 点遮罩 / Esc）都 releaseModal(key)，
// 关闭后可再次打开。
import { claimModal, releaseModal } from "./modal-guard.js";
import { el } from "./snapshot.js";
import { t } from "./i18n.js";

/** 每种弹窗的稳定 key（同一时刻同种弹窗最多一个）。 */
const UI_ALERT_KEY = "ui-dialog:alert";
const UI_CONFIRM_KEY = "ui-dialog:confirm";
const UI_PROMPT_KEY = "ui-dialog:prompt";

/** 搭弹窗骨架：claim 稳定 key，返回 { overlay, modal }；已被占用返回 null。 */
function openDialogShell(key, title) {
  if (!claimModal(key)) return null;
  const overlay = el("div", "drawer-submodal-backdrop");
  const modal = el("div", "drawer-submodal ui-dialog-modal");
  modal.setAttribute("role", "dialog");
  modal.setAttribute("aria-modal", "true");
  modal.tabIndex = -1;
  if (title) modal.appendChild(el("h3", "", String(title)));
  return { overlay, modal };
}

/** 卸载弹窗并释放稳定 key（所有关闭路径共用的收尾）。 */
function closeDialogShell(overlay, key, onKeydown) {
  document.removeEventListener("keydown", onKeydown, true);
  overlay.remove();
  releaseModal(key);
}

/**
 * 只读提示弹窗：「知道了」确认（okText 可覆盖文案），关闭即 resolve(undefined)。
 * message 按原文渲染（.ui-dialog-message white-space: pre-line 保留 \n 换行与
 * 项目符号层次，AC-7）。弹窗已开时重复调用直接 resolve。
 */
export function uiAlert({ message, title, okText } = {}) {
  const built = openDialogShell(UI_ALERT_KEY, title);
  if (!built) return Promise.resolve();
  const { overlay, modal } = built;

  modal.appendChild(el("div", "ui-dialog-message", String(message ?? "")));
  const actions = el("div", "form-actions");
  const ok = el("button", "btn-primary", okText || t("common.understood"));
  ok.type = "button";
  actions.appendChild(ok);
  modal.appendChild(actions);

  return new Promise((resolve) => {
    // AC-6：监听必须注册在捕获阶段。底层系统设置抽屉的 Esc 监听
    // （settings-tabs.js）在 document 冒泡阶段且更早注册；冒泡阶段监听
    // 全部会被执行，stopPropagation 拦不住先注册的同类监听。捕获阶段
    // stopPropagation 才能阻止冒泡阶段的抽屉监听，不连带关闭抽屉。
    const onKeydown = (event) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      close();
    };
    const close = () => {
      closeDialogShell(overlay, UI_ALERT_KEY, onKeydown);
      resolve();
    };
    ok.onclick = close;
    overlay.onclick = (event) => { if (event.target === overlay) close(); };
    overlay.appendChild(modal);
    document.body.appendChild(overlay);
    document.addEventListener("keydown", onKeydown, true);
    ok.focus();
  });
}

/**
 * 确认弹窗：确认 resolve(true)，取消 / Esc / 点遮罩 resolve(false)。
 * danger:true 时确认按钮用 .btn-danger，默认焦点落在取消键（AC-4）。
 * 弹窗已开时重复调用直接 resolve(false)。
 */
export function uiConfirm({ title, message, danger = false, confirmText, cancelText } = {}) {
  const built = openDialogShell(UI_CONFIRM_KEY, title);
  if (!built) return Promise.resolve(false);
  const { overlay, modal } = built;

  modal.appendChild(el("div", "ui-dialog-message", String(message ?? "")));
  const actions = el("div", "form-actions");
  const cancel = el("button", "btn-secondary", cancelText || t("common.cancel"));
  const confirm = el("button", danger ? "btn-danger" : "btn-primary", confirmText || t("common.confirm"));
  cancel.type = "button";
  confirm.type = "button";
  actions.append(cancel, confirm);
  modal.appendChild(actions);

  return new Promise((resolve) => {
    const onKeydown = (event) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      close(false);
    };
    const close = (result) => {
      closeDialogShell(overlay, UI_CONFIRM_KEY, onKeydown);
      resolve(result);
    };
    confirm.onclick = () => close(true);
    cancel.onclick = () => close(false);
    overlay.onclick = (event) => { if (event.target === overlay) close(false); };
    overlay.appendChild(modal);
    document.body.appendChild(overlay);
    document.addEventListener("keydown", onKeydown, true);
    cancel.focus(); // AC-4：默认焦点在取消键，danger 时也不落在危险按钮上。
  });
}

/**
 * 输入弹窗：确认 resolve(trim 后的值)，取消 / Esc / 点遮罩 resolve(null)。
 * validate(value) 返回非空错误串时留在弹窗内、用 .form-status.err 显示错误，
 * 不关闭、不发任何请求（本模块无任何 fetch）。弹窗已开时重复调用直接 resolve(null)。
 */
export function uiPrompt({ title, label, initialValue = "", placeholder, validate } = {}) {
  const built = openDialogShell(UI_PROMPT_KEY, title);
  if (!built) return Promise.resolve(null);
  const { overlay, modal } = built;

  const row = el("div", "form-row");
  if (label) row.appendChild(el("label", "", String(label)));
  const input = document.createElement("input");
  input.value = String(initialValue ?? "");
  if (placeholder) input.placeholder = String(placeholder);
  row.appendChild(input);
  modal.appendChild(row);

  const status = el("div", "form-status", "");
  const actions = el("div", "form-actions");
  const cancel = el("button", "btn-secondary", t("common.cancel"));
  const ok = el("button", "btn-primary", t("common.ok"));
  cancel.type = "button";
  ok.type = "button";
  actions.append(cancel, ok);
  modal.append(status, actions);

  return new Promise((resolve) => {
    const onKeydown = (event) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      close(null);
    };
    const close = (result) => {
      closeDialogShell(overlay, UI_PROMPT_KEY, onKeydown);
      resolve(result);
    };
    const submit = () => {
      const value = input.value.trim();
      const error = typeof validate === "function" ? validate(value) : "";
      if (error) {
        status.className = "form-status err"; // AC-5：留在弹窗内显示错误，不关闭。
        status.textContent = String(error);
        return;
      }
      close(value);
    };
    input.addEventListener("keydown", (event) => {
      if (event.key !== "Enter") return;
      event.preventDefault();
      submit();
    });
    ok.onclick = submit;
    cancel.onclick = () => close(null);
    overlay.onclick = (event) => { if (event.target === overlay) close(null); };
    overlay.appendChild(modal);
    document.body.appendChild(overlay);
    document.addEventListener("keydown", onKeydown, true);
    input.focus();
  });
}
