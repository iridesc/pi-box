// 票 #668（父 spec #664）：模型不可用状态的只读观察口 + 红色标指示。
//
// 数据唯一来源是运行时状态快照（/api/state / SSE 合并进来的 state.modelCooldown，
// 与 #667 组内顺延同一份账本，AC-5）：UI 只读，不另造本地状态。
// 键口径与闸门账本一致：`provider/modelId`（后端 gateKey 同形）。
// 三处标红（模型组页成员 / Agent·助理模型下拉 / 模型设置模型列表）都经本模块，
// 全局共享一份可见性，任一处标红另两处一致。
import { el, state } from "./snapshot.js";
import { helpTip } from "./help-tip.js";
import { formatDateTime } from "./views.js";
import { t } from "./i18n.js";

/** 冷却账本的全部条目（只读；快照还没到 → 空列表）。 */
export function cooldownEntries() {
  return Array.isArray(state?.modelCooldown) ? state.modelCooldown : [];
}

/** 某模型当前是否不可用（冷却中 / 已判不可用）。并发满排队不算（AC-6）。 */
export function isModelUnavailable(key) {
  return cooldownEntries().some((entry) => entry?.key === key && entry?.unavailable === true);
}

/**
 * 不可用信息的提示文本（AC-4）：最后可用时间（无记录显示「—」）
 * + 最后一次不可用的报错文本（无记录显示「（无报错文本）」）。
 * 首行按打开时的当前状态给口径（冷却可能已在阅读期间到期）；
 * 账本里没有该模型的条目 → 空串。
 */
export function cooldownInfoText(key) {
  const entry = cooldownEntries().find((e) => e?.key === key);
  if (!entry) return "";
  const status = entry.unavailable === true ? t("cooldown.modelUnavailableCoolingDown") : t("cooldown.modelCooldownExpiredYouCanTry");
  const lastAvailable = entry.lastAvailableAt ? formatDateTime(entry.lastAvailableAt) : "—";
  const lastError = entry.lastError || t("cooldown.noErrorText");
  return t("cooldown.statusLastAvailableLastavailableLastError", { status: status, lastAvailable: lastAvailable, lastError: lastError });
}

/**
 * 红色标指示（AC-3/AC-4）：模型不可用 → 红色「?」帮助提示（复用全站唯一的
 * 帮助提示载体 help-tip，不新造控件），点开显示 cooldownInfoText；
 * 可用 → null（不渲染任何东西）。
 */
export function cooldownMark(key) {
  if (!isModelUnavailable(key)) return null;
  return helpTip(() => cooldownInfoText(key), { className: "help-tip-unavailable" });
}

/** 当前模型选中项里不可用的成员键列表（AC-3②/AC-4）：
 *  具体模型 → 自身不可用则 [自身]；`group:<id>` → 组内不可用成员（组内顺序）；
 *  跟随全局 / 未知值 → 空。 */
export function unavailableMembersOf(value, settings) {
  const raw = String(value ?? "");
  if (raw.startsWith("group:")) {
    const groupId = raw.slice("group:".length).trim();
    const group = (settings?.modelGroups ?? []).find((g) => g?.id === groupId);
    return (group?.models ?? []).filter((key) => isModelUnavailable(key));
  }
  return raw && isModelUnavailable(raw) ? [raw] : [];
}

/** Agent / 助理编辑器的模型不可用指示位（AC-3②/AC-4）：挂在模型行上，
 *  列出当前选中项（具体模型或组）里不可用的成员，每个带红色标（点开看
 *  最后可用时间与最后报错）；选中项变化时重建。无不可用成员 → 空位不渲染。 */
export function appendModelUnavailableSlot(row, modelSelect, settings) {
  const slot = el("span", "model-unavailable-slot");
  const rebuild = () => {
    slot.replaceChildren();
    for (const key of unavailableMembersOf(modelSelect.value, settings)) {
      slot.appendChild(el("span", "model-unavailable-member muted", key));
      const mark = cooldownMark(key);
      if (mark) slot.appendChild(mark);
    }
  };
  modelSelect.addEventListener("change", rebuild);
  rebuild();
  row.appendChild(slot);
  return slot;
}
