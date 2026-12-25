// 票 #566（父 spec #563）：下拉单选薄封装——前端 <select> 的唯一生成入口。
// 只负责 option 循环与 selected 赋值；不实现自绘下拉 / typeahead / 自定义弹层。
// 产出的 <select> 一律挂 .ui-select class，样式统一来自 style.css 的 .ui-select。

/** 选项描述 → <option> 节点：{ value, text, disabled?, dataset? }。 */
function optionNode(item) {
  const opt = document.createElement("option");
  opt.value = item.value;
  opt.textContent = item.text;
  if (item.disabled) opt.disabled = true;
  for (const [key, val] of Object.entries(item.dataset ?? {})) opt.dataset[key] = val;
  return opt;
}

/** 整体替换既有 select 的选项集（选项列表会动态重建的场景复用同一份 option 循环）。 */
export function setSelectOptions(select, options) {
  select.replaceChildren(...options.map(optionNode));
}

/** 下拉单选：options = [{ value, text, disabled?, dataset? }]；
 *  value = 初始选中值（不传则保持浏览器默认的第一项选中）；
 *  onChange = onchange 回调；className = 附加 class（尺寸修饰，如 ui-select-narrow）。
 *  返回挂有 .ui-select class 的 <select>。 */
export function selectField({ options, value, onChange = null, className = "" }) {
  const select = document.createElement("select");
  select.className = className ? `ui-select ${className}` : "ui-select";
  setSelectOptions(select, options);
  if (value !== undefined) select.value = value;
  if (onChange) select.onchange = onChange;
  return select;
}