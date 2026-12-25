// 滑动开关组件（票 #565）：胶囊轨道 + 圆形滑块（视觉在 style.css 的
// .toggle-switch），控件不带任何文字。纯 DOM、零依赖。
// 语义：role="switch" + aria-checked —— aria-checked 是状态的唯一事实来源
// （状态读写都走它，不另存布尔）。
// aria-label 与 title 必填：行尾裸开关必须可解释（票 #565 AC-3）。

/** 读开关状态（aria-checked 是唯一事实来源）。 */
export function toggleSwitchChecked(node) {
  return node.getAttribute("aria-checked") === "true";
}

/** 写开关状态。不触发 onChange —— 供外部同步与失败回滚使用。 */
export function setToggleSwitchChecked(node, checked) {
  node.setAttribute("aria-checked", String(Boolean(checked)));
}

/** 写无障碍名（aria-label + title 同源更新）。供失败回滚等
 *  动作文案需要跟随状态变化的场景使用；不触发 onChange。 */
export function setToggleSwitchLabel(node, label) {
  node.setAttribute("aria-label", label);
  node.title = label;
}

/**
 * 生成一个滑动开关。
 * @param {object} options
 * @param {boolean} options.checked 初始状态（默认关）。
 * @param {string} options.label 无障碍名，同时写入 aria-label 与 title（必填）。
 * @param {(checked: boolean) => void} [options.onChange] 点击翻转后的回调，
 *        参数为新状态；失败回滚由调用方调 setToggleSwitchChecked 完成。
 * @returns {HTMLButtonElement} <button class="toggle-switch" role="switch">
 */
export function toggleSwitch({ checked = false, label, onChange = null }) {
  if (!label) throw new Error("toggleSwitch 需要 label（行尾开关必须带 aria-label 与 title）");
  const node = document.createElement("button");
  node.type = "button";
  node.className = "toggle-switch";
  node.setAttribute("role", "switch");
  node.setAttribute("aria-label", label);
  node.title = label;
  setToggleSwitchChecked(node, checked);
  node.addEventListener("click", () => {
    const next = !toggleSwitchChecked(node);
    setToggleSwitchChecked(node, next);
    if (onChange) onChange(next);
  });
  return node;
}