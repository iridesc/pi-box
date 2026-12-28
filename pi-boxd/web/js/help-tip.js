// 帮助气泡组件（票 #433，#568 换图标）：小号「?」字符按钮 + 点击弹出气泡显示说明文本。
// 图标不用 emoji（旧问号 emoji 跨平台渲染大小不一且太显眼）：改用 ASCII「?」，
// 小号低对比度、hover 才变亮（样式在 style.css 的 .help-tip-btn）。
// 纯 DOM、零依赖；交互（AC-2）：点击打开，点击气泡外部 / 按 ESC 关闭，
// hover 不弹出（不挂任何 mouse 悬停监听，保证触屏可用）。
// 全站同一时刻只开一个气泡：模块级单例 active，开新气泡前先关旧的。

// 当前打开的气泡（null = 没有气泡打开）；null 是唯一事实来源，不另存布尔。
let active = null;
let popSeq = 0;

function closeActiveTip() {
  if (!active) return;
  const { btn, pop, onDocClick, onDocKeydown } = active;
  active = null;
  pop.hidden = true;
  btn.setAttribute("aria-expanded", "false");
  document.removeEventListener("click", onDocClick, true);
  document.removeEventListener("keydown", onDocKeydown, true);
}

/**
 * 生成一个「? 字符图标 + 点击气泡」帮助提示节点。
 * @param {string|function():string} text 说明文本；也可以传函数（票 #668：
 *        打开气泡时才求值，用于内容随运行时状态变化的场景，如模型不可用信息）。
 *        以纯文本展示（textContent，换行由 CSS white-space: pre-line 保留，
 *        不做 markdown 渲染）。
 * @param {{ className?: string }} [options] className 追加到外层 span 的样式类
 *        （票 #668：不可用模型的红色标变体 help-tip-unavailable，仍是同一个载体）。
 * @returns {HTMLSpanElement} <span class="help-tip">：? 按钮 + 隐藏气泡。
 */
export function helpTip(text, { className = "" } = {}) {
  popSeq += 1;
  const popId = `help-tip-pop-${popSeq}`;
  const wrap = document.createElement("span");
  wrap.className = className ? `help-tip ${className}` : "help-tip";
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "help-tip-btn";
  btn.textContent = "?";
  btn.setAttribute("aria-expanded", "false");
  btn.setAttribute("aria-controls", popId);
  const pop = document.createElement("span");
  pop.className = "help-tip-pop";
  pop.id = popId;
  pop.hidden = true;
  // 文本为函数时打开气泡才求值（状态型内容每次打开都是新的）。
  const renderText = () => { pop.textContent = typeof text === "function" ? text() : text; };
  renderText();
  wrap.append(btn, pop);

  const state = { wrap, btn, pop };
  // 文档级监听只在气泡打开期间挂载（捕获阶段）。
  const onDocClick = (event) => {
    if (active !== state) return;
    if (event.target === wrap || wrap.contains(event.target)) return;
    closeActiveTip();
  };
  const onDocKeydown = (event) => {
    if (event.key === "Escape") closeActiveTip();
  };
  state.onDocClick = onDocClick;
  state.onDocKeydown = onDocKeydown;

  btn.addEventListener("click", () => {
    const wasOpen = active === state;
    closeActiveTip(); // 先关旧的（可能是自己 = 收起，也可能是别的气泡）。
    if (wasOpen) return;
    active = state;
    renderText();
    pop.hidden = false;
    btn.setAttribute("aria-expanded", "true");
    document.addEventListener("click", onDocClick, true);
    document.addEventListener("keydown", onDocKeydown, true);
  });
  return wrap;
}