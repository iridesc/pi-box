import { selected } from "../app.js";
import { t } from "./i18n.js";
import { el } from "./snapshot.js";
import { refreshConversationDetail } from "./sse.js";
import { openConversationInfoModal, renderView } from "./views.js";
import { uiAlert, uiConfirm } from "./ui-dialog.js";

// 票 #482：app.js / settings.js 拆分后的职责模块。

// ─── 上下文占用 ─────────────────────────────────────────────────────────────
// 会话顶部显示：估算/实测 token、上限、内联图片体积、压缩任务状态。
// 压缩只有手动一条路（harness 里关了 durable 的自动压缩），所以按钮就在这里。
const contextSummaryCache = new Map();

const contextSummaryRequests = new Map();

const contextPolling = new Set();

/** 83_000 → 83k，1_000_000 → 1M。 */
function formatTokens(value) {
  if (!Number.isFinite(value)) return "?";
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(value >= 10_000_000 ? 0 : 1).replace(/\.0$/, "")}M`;
  if (value >= 1000) return `${(value / 1000).toFixed(value >= 10_000 ? 0 : 1).replace(/\.0$/, "")}k`;
  return String(Math.round(value));
}

/** 票 #710（AC-3）：上下文条静态文本 —— 占比%[上限]，如 `5.7%[1M]`。
 *  已用量 / 图片 / 消息条数不再平铺，移入会话信息弹窗（AC-4；票 #725 合并）。
 *  占比/上限缺失时对应位置给 `?` 占位，不渲染出空文本。 */
function contextBarPercentText(ratio, contextWindow) {
  const pct = ratio === null ? "?" : `${(ratio * 100).toFixed(ratio < 0.1 ? 1 : 0)}%`;
  return `${pct}[${formatTokens(contextWindow)}]`;
}

// 票 #114：上下文占用的颜色/按钮判定（纯函数，便于单测）。
// 阈值口径 = 该会话实际生效的压缩配置（/api/context 的 summary.compaction，与后端 #111/#112 换算同一份 token 数）：
//   - 自动压缩开着：黄 = 后台压缩起点（blocking − backgroundTokens），红 = 过阻塞阈值（contextWindow − reserveTokens）
//     或压缩失败（summary.failure）。
//   - 自动压缩没开（或旧会话没有该字段）：沿用原有提醒语义 —— 80% 黄、95% 红。
//   红始终也包含「压缩失败」这一条（failure 非空），提醒用户手动压。
const CONTEXT_LEGACY_WARN_RATIO = 0.8;

const CONTEXT_LEGACY_DANGER_RATIO = 0.95;

/** 从 /api/context 响应算出占用条颜色与压缩按钮建议状态。
 *  返回 { ratio, level: "none" | "warn" | "danger", suggest, warnAt, dangerAt, compactionOn }。
 *  - ratio: used / contextWindow（没有窗口/用量时 null）；
 *  - level 对应 CSS class（warn / danger）；
 *  - suggest：手动「压缩上下文」按钮用「建议」样式，与颜色联动（level !== "none"，且压缩失败也算）——
 *    自动压缩开着时达到后台起点（warn）就给建议（不再等硬编码的 95%）；
 *    未开自动压缩时沿用原有 80% / 95% 提醒语义，所以 warn 就已经建议了。
 *  - warnAt / dangerAt 是算出的 ratio 阈值（供提示文案/测试使用，不参与其它逻辑）。 */
function contextUsageState(summary) {
  const tokens = summary?.tokens ?? {};
  const used = Number.isFinite(tokens.measured) ? tokens.measured : tokens.estimated;
  const window = summary?.contextWindow;
  const ratio = Number.isFinite(used) && window ? used / window : null;
  const compaction = summary?.compaction ?? null;
  const compactionOn = compaction?.enabled === true;
  const failed = Boolean(summary?.failure?.error);
  let warnAt = null;
  let dangerAt = null;
  if (compactionOn && window) {
    const reserve = Number.isFinite(compaction.reserveTokens) ? compaction.reserveTokens : null;
    const background = Number.isFinite(compaction.backgroundTokens) ? compaction.backgroundTokens : null;
    // 与 durable thresholdCompaction 同一口径：blocking = window − reserveTokens，background = blocking − backgroundTokens。
    if (reserve !== null) dangerAt = (window - reserve) / window;
    if (reserve !== null && background !== null) warnAt = (window - reserve - background) / window;
  }
  if (warnAt === null) warnAt = CONTEXT_LEGACY_WARN_RATIO;
  if (dangerAt === null) dangerAt = CONTEXT_LEGACY_DANGER_RATIO;
  let level = "none";
  if (failed) level = "danger";
  else if (ratio !== null && ratio >= dangerAt) level = "danger";
  else if (ratio !== null && ratio >= warnAt) level = "warn";
  // 压缩失败或占用过阈值时，手动压缩按钮给「建议」样式（自动压缩开着时也不再硬编码 95%）。
  const suggest = level !== "none";
  return { ratio, level, suggest, warnAt, dangerAt, compactionOn };
}

/** 占用条：一行 占比%[上限] 文本 + 压缩按钮。数据没到就显示「正在计算」。
 *  票 #725（AC-2）：点占比文本与点会话标题打开同一个会话信息弹窗。 */
export function renderContextBar(conv) {
  const key = String(conv.id);
  const wrap = el("div", "view-context");
  const summary = contextSummaryCache.get(key);
  if (summary === undefined) {
    loadContextSummary(key, { force: true }).then(() => {
      if (selected?.type === "conversation" && String(selected.id) === key) renderView();
    });
    wrap.appendChild(el("span", "view-context-text muted", t("context.contextCalculating")));
    return wrap;
  }

  const window = summary.contextWindow;
  const state = contextUsageState(summary);
  const ratio = state.ratio;
  const busy = (summary.compactions ?? []).length > 0;
  const parts = [contextBarPercentText(ratio, window)];
  if (busy) parts.push(t("context.compacting"));
  const text = el("span", `view-context-text clickable${busy ? " busy" : ""}`, parts.join(" · "));
  // 票 #725（AC-2）：点占比文本与点会话标题打开同一个会话信息弹窗。
  text.onclick = () => openConversationInfoModal(conv);
  if (summary.failure?.error) {
    text.classList.add("failed");
    text.textContent = t("context.partsLastCompactionFailedError", { parts: parts.join(" · "), error: summary.failure.error });
  }
  // 只是提醒，不自动做任何事：颜色阈值来自该会话的压缩配置（票 #114）。
  if (state.level === "danger") wrap.classList.add("danger");
  else if (state.level === "warn") wrap.classList.add("warn");
  wrap.appendChild(text);

  const nearLimit = state.suggest;
  const compactBtn = el(
    "button",
    `btn view-context-compact${nearLimit && !busy ? " suggest" : ""}`,
    busy ? t("view.compactBusy") : nearLimit ? t("view.compactSuggest") : t("view.compact"),
  );
  compactBtn.type = "button";
  compactBtn.disabled = busy;
  // 提示文案：自动压缩开着时把「何时该手动压」说清（失败 / 已达后台起点）；未开时沿用旧说法。
  const compactHint = summary.failure?.error
    ? t("context.lastCompactionFailedErrorAManual", { error: summary.failure.error })
    : state.compactionOn
      ? t("context.autoCompactionStartsAtWarnatBlocks", { warnAt: Math.round(state.warnAt * 100), dangerAt: Math.round(state.dangerAt * 100) })
      : t("context.summarizeEarlyHistoryIntoOnePassage");
  compactBtn.title = busy
    ? t("context.aCompactionTaskIsRunningThis")
    : compactHint;
  compactBtn.onclick = async () => {
    // 票 #733 AC-4：整段确认文案是单个字典条目（插值），不用拼接拼句子。
    // 票 #750：压缩非删除类操作（原始记录保留），不用 danger。
    const ok = await uiConfirm({ message: t("context.compactConfirm") });
    if (!ok) return;
    compactBtn.disabled = true;
    compactBtn.textContent = t("context.submitted");
    try {
      const res = await fetch("/api/compact", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId: key }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || t("context.compactionFailed"));
      if (data.skipped) {
        // 票 #751 AC-3：压缩跳过 / 失败属一次性操作结果，手动压缩按钮行无就地状态位，走 uiAlert。
        await uiAlert({ message: data.skipped });
        compactBtn.disabled = false;
        compactBtn.textContent = t("view.compact");
        return;
      }
      pollContextUntilIdle(key);
    } catch (error) {
      await uiAlert({ message: error.message });
      compactBtn.disabled = false;
      compactBtn.textContent = t("view.compact");
    }
  };
  wrap.appendChild(compactBtn);
  return wrap;
}

/** 压缩任务落地前后轮询占用信息，完成后再刷新一次会话详情。 */
function pollContextUntilIdle(id, attempt = 0) {
  const key = String(id);
  if (contextPolling.has(key)) return;
  contextPolling.add(key);
  const tick = async () => {
    const summary = await loadContextSummary(key, { force: true });
    const busy = (summary?.compactions ?? []).length > 0;
    if (selected?.type === "conversation" && String(selected.id) === key) renderView();
    if (busy && attempt < 150) {
      attempt += 1;
      setTimeout(tick, 1200);
      return;
    }
    contextPolling.delete(key);
    if (!busy) {
      refreshConversationDetail({ id: key, status: "running" }, Date.now());
      if (selected?.type === "conversation" && String(selected.id) === key) renderView();
    }
  };
  setTimeout(tick, 800);
}

/** 票 #725（AC-2）：同步读缓存里的上下文 summary（未加载过为 undefined），
 *  供会话信息弹窗判断「直接用缓存还是先显示加载态」。 */
export function getContextSummary(id) {
  return contextSummaryCache.get(String(id));
}

/** 票 #725（AC-1）：会话信息弹窗的上下文块 —— 上限 / 当前大小 / 占比 / 图片数量 / 消息条数 五行。
 *  已用 token 口径同 contextUsageState：measured 优先，回落 estimated。summary 须为缓存中的值。 */
export function contextDetailRows(summary) {
  const tokens = summary.tokens ?? {};
  const used = Number.isFinite(tokens.measured) ? tokens.measured : tokens.estimated;
  const ratio = contextUsageState(summary).ratio;
  const rows = [
    [t("context.maxContextSize"), formatTokens(summary.contextWindow)],
    [t("context.currentSize"), `${formatTokens(used)} token`],
    [t("context.contextUsage"), ratio === null ? "?" : `${(ratio * 100).toFixed(ratio < 0.1 ? 1 : 0)}%`],
    [t("context.imageCount"), String(summary.images.count)],
    [t("context.messageCount"), String(summary.messages)],
  ];
  return rows.map(([label, value]) => {
    const row = el("div", "form-row");
    row.appendChild(el("label", "", label));
    row.appendChild(el("span", "", value));
    return row;
  });
}

export async function loadContextSummary(id, { force = false } = {}) {
  const key = String(id);
  if (!force && contextSummaryCache.has(key)) return contextSummaryCache.get(key);
  if (contextSummaryRequests.has(key)) return contextSummaryRequests.get(key);
  const request = fetch(`/api/context?id=${encodeURIComponent(key)}`)
    .then(async (response) => {
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || t("context.failedToLoadContextUsage"));
      contextSummaryCache.set(key, result);
      return result;
    })
    .catch(() => null)
    .finally(() => contextSummaryRequests.delete(key));
  contextSummaryRequests.set(key, request);
  return request;
}
