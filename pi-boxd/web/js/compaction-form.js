// 票 #482：app.js / settings.js 拆分后的职责模块。
// ── 自动压缩配置表单（票 #114）───────────────────────────────────────────────
// Agent 配置弹窗与项目助理配置弹窗共用同一套字段：开关 + 三个百分比（默认 90/80/30）。
// 百分比区间的唯一口径：后端 COMPACTION_PERCENT_RANGE（1~99 的整数），保存端也再校验一次。
export const COMPACTION_PERCENT_RANGE = { min: 1, max: 99 };

// 默认值与后端 DEFAULT_COMPACTION 一致：默认开启（票 #530 起后端默认开，#545 前端同步，
// 否则编辑未声明压缩的 Agent 会显示「关」，直接保存就把 autoCompaction: false 写进去）。
export const COMPACTION_DEFAULTS = Object.freeze({ enabled: true, threshold: 90, backgroundStart: 80, keepRatio: 30 });

/** 把定义上的 compaction（可能只声明了一部分）补成表单值；未声明 = 默认开 / 90/80/30。 */
export function deriveCompactionForm(compaction) {
  const source = compaction && typeof compaction === "object" ? compaction : {};
  const pick = (key) => (Number.isInteger(source[key]) ? source[key] : COMPACTION_DEFAULTS[key]);
  return {
    enabled: typeof source.enabled === "boolean" ? source.enabled : COMPACTION_DEFAULTS.enabled,
    threshold: pick("threshold"),
    backgroundStart: pick("backgroundStart"),
    keepRatio: pick("keepRatio"),
  };
}

/** 读表单里的百分比：空/非整数/越界（1~99）→ 返回错误提示，不默默回落。 */
export function readCompactionPercent(raw, label) {
  const text = String(raw ?? "").trim();
  if (!/^[+-]?\d+$/.test(text)) return { error: t("compaction.labelMustBeAnIntegerBetween", { label: label, min: COMPACTION_PERCENT_RANGE.min, max: COMPACTION_PERCENT_RANGE.max }) };
  const value = Number.parseInt(text, 10);
  if (!Number.isSafeInteger(value) || value < COMPACTION_PERCENT_RANGE.min || value > COMPACTION_PERCENT_RANGE.max) {
    return { error: t("compaction.labelMustBeAnIntegerBetween", { label: label, min: COMPACTION_PERCENT_RANGE.min, max: COMPACTION_PERCENT_RANGE.max }) };
  }
  return { value };
}
