import { selected } from "../app.js";
import { el } from "./snapshot.js";
import { claimModal, releaseModal } from "./modal-guard.js";
import { refreshConversationDetail } from "./sse.js";
import { renderView } from "./views.js";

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
 *  已用量 / 图片 / 消息条数不再平铺，移入上下文详情弹窗（AC-4）。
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
 *  票 #710（AC-3/AC-4）：点占比文本弹上下文详情弹窗；已用/图片/消息条数不再平铺。 */
export function renderContextBar(conv) {
  const key = String(conv.id);
  const wrap = el("div", "view-context");
  const summary = contextSummaryCache.get(key);
  if (summary === undefined) {
    loadContextSummary(key, { force: true }).then(() => {
      if (selected?.type === "conversation" && String(selected.id) === key) renderView();
    });
    wrap.appendChild(el("span", "view-context-text muted", "上下文：正在计算…"));
    return wrap;
  }

  const window = summary.contextWindow;
  const state = contextUsageState(summary);
  const ratio = state.ratio;
  const busy = (summary.compactions ?? []).length > 0;
  const parts = [contextBarPercentText(ratio, window)];
  if (busy) parts.push("压缩中…");
  const text = el("span", `view-context-text clickable${busy ? " busy" : ""}`, parts.join(" · "));
  // 票 #710（AC-4）：点占比文本弹上下文详情弹窗（复用同一份 summary，不新拉接口）。
  text.onclick = () => openContextDetailModal(summary);
  if (summary.failure?.error) {
    text.classList.add("failed");
    text.textContent = `${parts.join(" · ")} · 上次压缩失败：${summary.failure.error}`;
  }
  // 只是提醒，不自动做任何事：颜色阈值来自该会话的压缩配置（票 #114）。
  if (state.level === "danger") wrap.classList.add("danger");
  else if (state.level === "warn") wrap.classList.add("warn");
  wrap.appendChild(text);

  const nearLimit = state.suggest;
  const compactBtn = el(
    "button",
    `btn view-context-compact${nearLimit && !busy ? " suggest" : ""}`,
    busy ? "压缩中…" : nearLimit ? "压缩（建议）" : "压缩",
  );
  compactBtn.type = "button";
  compactBtn.disabled = busy;
  // 提示文案：自动压缩开着时把「何时该手动压」说清（失败 / 已达后台起点）；未开时沿用旧说法。
  const compactHint = summary.failure?.error
    ? `上次压缩失败（${summary.failure.error}），建议手动压一次`
    : state.compactionOn
      ? `自动压缩起点 ${Math.round(state.warnAt * 100)}%、阻塞阈值 ${Math.round(state.dangerAt * 100)}%；达到起点后按钮会变「建议」`
      : "把早期历史摘要成一段文字（原始记录仍保留在页面历史里，但不再发给模型）";
  compactBtn.title = busy
    ? "压缩任务正在跑，完成后这里会自动刷新"
    : compactHint;
  compactBtn.onclick = async () => {
    const ok = confirm(
      "把早期历史压缩成一段摘要？\n\n" +
        "· 压缩后早期消息不再发给模型，原始记录仍能在页面里翻看\n" +
        "· 需要保留的细节，先让助理写进文件或笔记再压",
    );
    if (!ok) return;
    compactBtn.disabled = true;
    compactBtn.textContent = "已提交…";
    try {
      const res = await fetch("/api/compact", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId: key }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "压缩失败");
      if (data.skipped) {
        alert(data.skipped);
        compactBtn.disabled = false;
        compactBtn.textContent = "压缩";
        return;
      }
      pollContextUntilIdle(key);
    } catch (error) {
      alert(error.message);
      compactBtn.disabled = false;
      compactBtn.textContent = "压缩";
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

/** 票 #710（AC-4）：上下文详情弹窗 —— 上限 / 当前大小 / 占比 / 图片数量 / 消息条数。
 *  数据复用 renderContextBar 传入的同一份 summary（不新拉接口，全程无 fetch）；
 *  关闭方式对齐 prompt-modal.js：关闭按钮 / 点遮罩 / Esc；claim/release 幂等防重入。 */
function openContextDetailModal(summary) {
  const key = "context-detail-modal";
  if (!claimModal(key)) return;
  const overlay = el("div", "drawer-submodal-backdrop");
  const modal = el("div", "drawer-submodal context-detail-modal");
  modal.setAttribute("role", "dialog");
  modal.setAttribute("aria-modal", "true");
  modal.tabIndex = -1;
  modal.appendChild(el("h3", "", "上下文详情"));

  // 已用 token 口径同 contextUsageState：measured 优先，回落 estimated。
  const tokens = summary.tokens ?? {};
  const used = Number.isFinite(tokens.measured) ? tokens.measured : tokens.estimated;
  const state = contextUsageState(summary);
  const ratio = state.ratio;
  const rows = [
    ["上下文最大大小", formatTokens(summary.contextWindow)],
    ["当前大小", `${formatTokens(used)} token`],
    ["上下文占比", ratio === null ? "?" : `${(ratio * 100).toFixed(ratio < 0.1 ? 1 : 0)}%`],
    ["图片数量", String(summary.images.count)],
    ["消息条数", String(summary.messages)],
  ];
  for (const [label, value] of rows) {
    const row = el("div", "form-row");
    row.appendChild(el("label", "", label));
    row.appendChild(el("span", "", value));
    modal.appendChild(row);
  }

  // 票 #722（AC-2）：token 口径说明从上下文条帮助提示移入弹窗，底部 muted 一行。
  modal.appendChild(
    el(
      "p",
      "muted context-detail-note",
      "token 取模型最近一次请求上报的实测值；图片按 base64 体积单列（token 估算看不见字节）",
    ),
  );

  const actions = el("div", "form-actions");
  const closeBtn = el("button", "btn-primary", "关闭");
  closeBtn.type = "button";
  actions.appendChild(closeBtn);
  modal.appendChild(actions);

  const onKeydown = (event) => {
    if (event.key !== "Escape") return;
    close();
  };
  const close = () => {
    releaseModal(key);
    overlay.remove();
    document.removeEventListener("keydown", onKeydown);
  };
  closeBtn.onclick = close;
  overlay.onclick = (event) => { if (event.target === overlay) close(); };
  overlay.appendChild(modal);
  document.body.appendChild(overlay);
  document.addEventListener("keydown", onKeydown);
}

export async function loadContextSummary(id, { force = false } = {}) {
  const key = String(id);
  if (!force && contextSummaryCache.has(key)) return contextSummaryCache.get(key);
  if (contextSummaryRequests.has(key)) return contextSummaryRequests.get(key);
  const request = fetch(`/api/context?id=${encodeURIComponent(key)}`)
    .then(async (response) => {
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "加载上下文占用失败");
      contextSummaryCache.set(key, result);
      return result;
    })
    .catch(() => null)
    .finally(() => contextSummaryRequests.delete(key));
  contextSummaryRequests.set(key, request);
  return request;
}
