import { el } from "./snapshot.js";

// 票 #749（父 spec #747）：就地行内重命名输入，会话重命名（列表 ✎ / 会话信息弹窗）
// 与 MCP token 重命名共用。交互与文件树重命名一致：Enter 提交 / Esc 取消 / blur 取消，
// settle 后不再响应（防重入）。与 files.js 的 inlineFileInput 唯一差异：
// 空名（trim 后为空）不算提交 —— 输入框保持可编辑，由 onEmpty 就地提示错误（AC-4）。

/** 创建行内重命名输入框（外观复用 .file-inline-input，变体类只补尺寸覆盖）。
 *  - onCommit(value)：Enter 且 trim 后非空；value 已 trim()；
 *  - onCancel()：Esc 或 blur；
 *  - onEmpty()：Enter 但 trim 后为空（未 settle，输入框保持可编辑）。 */
export function makeInlineRenameInput({ value, placeholder, onCommit, onCancel, onEmpty }) {
  const input = el("input", "file-inline-input inline-rename-input");
  input.type = "text";
  input.value = value ?? "";
  input.placeholder = placeholder ?? "";
  input.spellcheck = false;
  let settled = false;
  const finish = (commit) => {
    if (settled) return;
    const next = input.value.trim();
    if (commit && !next) { onEmpty?.(); return; }
    settled = true;
    if (commit) onCommit(next);
    else onCancel?.();
  };
  input.onkeydown = (event) => {
    // 不冒泡：行条目的点击选中、弹窗级 Esc 关闭都不得 hijack 输入框按键。
    event.stopPropagation();
    if (event.key === "Enter") finish(true);
    else if (event.key === "Escape") finish(false);
  };
  input.onblur = () => finish(false);
  input.onclick = (event) => event.stopPropagation();
  return input;
}

/** 输入框挂入 DOM 后调用：自动聚焦并全选（票 #749 AC-1）。 */
export function focusInlineRenameInput(input) {
  queueMicrotask(() => {
    input.focus();
    input.select();
  });
}