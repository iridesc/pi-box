import { composerCache, selected } from "../app.js";
import { loadConversationDetail } from "./conversation-body.js";
import { el } from "./snapshot.js";
import { renderView } from "./views.js";
import { t } from "./i18n.js";

// 票 #482：app.js / settings.js 拆分后的职责模块。

/** 队列刷新节流：renderView 每个 SSE tick 都会跑，不节流会高频打只读接口。 */
const STEER_QUEUE_STALE_MS = 2500;

/** 插入动画时长（毫秒）：必须与 style.css 的 steer-insert keyframes 时长一致。 */
const STEER_PLACING_MS = 420;

/** convKey → { fetchedAt, queue }：最近一次成功拉到的服务端队列快照。 */
export const steerQueueCache = new Map();

/** convKey → Map(submissionId → 悬浮条目节点)：当前渲染中的悬浮条目。 */
export const steerRendered = new Map();

/** submissionId → 首次观察到排队的毫秒时刻：排队时长的现算起点（票 #775 AC-8）。
 *  服务端不提供入队时间戳（#774 范围外），客户端以首次见到该条目排队为准。 */
const steerFirstSeenAt = new Map();

/** 正在播放插入动画的 submissionId（防重复播放 / 防被 diff 误摘）。 */
const steerAnimating = new Set();

/** 悬浮容器是单例：跟随选中会话移动，插在 composer 表单之前。 */
let steerBoxEl = null;

/** 悬浮容器当前展示的会话（切会话时据此清空旧队列，AC-6）。 */
let steerBoxConvKey = null;

function steerQueueBox() {
  if (!steerBoxEl) {
    steerBoxEl = el("div", "steer-queue");
    steerBoxEl.hidden = true;
  }
  return steerBoxEl;
}

/** AC-1/AC-4：队列行 → 视图模型。服务端只返回 queued / placed 两种状态。 */
function steerQueueRowView(row) {
  const status = row?.status === "placed" ? "placed" : "queued";
  return {
    submissionId: String(row?.submissionId ?? ""),
    text: String(row?.text ?? ""),
    status,
    /** 票 #626 AC-5：kind ∈ steer / followUp（服务端 #624 归一口径）；缺行按 steer 兜底。 */
    kind: row?.kind === "followUp" ? "followUp" : "steer",
    /** 票 #775 AC-4：来源透传（human / schedule / agent；来源未知时缺省）。 */
    source: row?.source,
    /** 票 #775 AC-5：只有 queued 且来源为人的条目能撤回；
     *  placed 与非人类/未知来源一律不给撤回按钮。 */
    canAbort: status === "queued" && row?.source === "human",
  };
}

/** 票 #775 AC-4：来源 → 徽标文案。未知来源按「未知来源」展示，绝不显示成「人」。 */
function steerSourceLabel(source) {
  if (source === "human") return t("steer.sourceHuman");
  if (source === "schedule") return t("steer.sourceSchedule");
  if (source === "agent") return t("steer.sourceAgent");
  return t("steer.sourceUnknown");
}

/** 票 #775 AC-8：排队毫秒数 → 时长小字（<1m 秒 / <1h 分 / 以上时+分）。 */
function steerElapsedText(sinceMs) {
  const total = Math.max(0, Math.floor(sinceMs / 1000));
  if (total < 60) return `${total}s`;
  const minutes = Math.floor(total / 60);
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h${minutes % 60}m`;
}

/** 票 #775 AC-8：条目 → 「排队 Xs」文案。每次渲染（SSE tick 驱动）现算，不新起定时器。 */
function steerElapsedLabel(submissionId) {
  return t("steer.queuedFor", { time: steerElapsedText(Date.now() - steerFirstSeenAt.get(submissionId)) });
}

/** AC-4：撤回响应 → UI 动作（refill=回填输入框 / placed=播插入动画 / error=可见错误且条目保留）。 */
function steerAbortOutcome(response) {
  if (!response || response.ok !== true) {
    return { kind: "error", message: response?.error || t("steer.withdrawFailedTheServerDidNot") };
  }
  if (response.result === "aborted") return { kind: "refill" };
  if (response.result === "already_placed") return { kind: "placed" };
  if (response.result === "settled") return { kind: "error", message: t("steer.withdrawFailedThisSteerWasAlready") };
  if (response.result === "not_found") return { kind: "error", message: t("steer.withdrawFailedThisSteerNoLonger") };
  return { kind: "error", message: t("steer.withdrawFailedUnknownStatusStatus", { status: String(response.result) }) };
}

/** AC-4：撤回文本回填到输入框已有草稿之前；两者以换行分隔（绝不自动重发）。 */
function steerRefillText(current, text) {
  const cur = String(current ?? "");
  const value = String(text ?? "");
  return cur.trim() ? `${value}\n${cur}` : value;
}

/** AC-6：没有任何可见条目时整体隐藏（不占位；播动画中的条目仍算可见）。 */
function updateSteerBoxVisibility(box) {
  box.hidden = box.childNodes.length === 0;
}

/** 票 #775 AC-1/AC-2：两张独立卡片（带小标题）；引导卡恒在后续卡之上，
 *  与条目到达顺序无关（后建的引导卡插到后续卡之前），上下位置固定不互相挤动。 */
function steerCardEl(box, kind) {
  const cls = kind === "followUp" ? "steer-card-followup" : "steer-card-steer";
  const existing = box.querySelector(`.${cls}`);
  if (existing) return existing;
  const card = el("div", `steer-card ${cls}`);
  card.appendChild(el("div", "steer-card-title", kind === "followUp" ? t("common.later") : t("common.steer")));
  const followup = box.querySelector(".steer-card-followup");
  if (kind === "steer" && followup) box.insertBefore(card, followup);
  else box.appendChild(card);
  return card;
}

/** 票 #775 AC-9：空卡片（除小标题外无任何条目）整张移除，不渲染不占位。 */
function pruneSteerCards(box) {
  for (const cls of ["steer-card-steer", "steer-card-followup"]) {
    const card = box.querySelector(`.${cls}`);
    if (card && !card.querySelector(".steer-item")) card.remove();
  }
}

/** 单个悬浮条目：来源徽标 + 单行截断文本（hover title 看全文）+ 排队时长小字
 *  + 撤回按钮（仅 queued 且 human 来源）+ 错误提示（默认隐藏）。
 *  行内不再显示「引导」/「后续」标签——语义由所在卡片表达（票 #775 AC-3）。 */
function createSteerItemEl(convKey, view) {
  const item = el("div", "steer-item");
  item.dataset.steerId = view.submissionId;
  item.appendChild(el("span", "steer-item-source", steerSourceLabel(view.source)));
  const textEl = el("span", "steer-item-text", view.text);
  // 票 #775 AC-7：单行截断（CSS ellipsis），全文经 hover title 查看，
  // title 保留原始内容（含 `[定时任务 …]` 前缀）。
  textEl.title = view.text;
  item.appendChild(textEl);
  item.appendChild(el("span", "steer-item-elapsed"));
  if (view.canAbort) {
    const abortBtn = el("button", "steer-item-abort", t("steer.withdraw"));
    abortBtn.type = "button";
    abortBtn.title = view.kind === "followUp"
      ? t("steer.withdrawThisFollowUpTheText")
      : t("steer.withdrawThisSteerTheTextReturns");
    abortBtn.onclick = () => abortSteerItem(convKey, item, view.text);
    item.appendChild(abortBtn);
  }
  const errorEl = el("div", "steer-item-error");
  errorEl.hidden = true;
  item.appendChild(errorEl);
  return item;
}

/** AC-4：失败提示显示在悬浮条目内部（可见，且悬浮项不丢）。 */
function showSteerItemError(item, message) {
  const errorEl = item.querySelector?.(".steer-item-error");
  if (!errorEl) return;
  errorEl.textContent = message;
  errorEl.hidden = false;
}

/** AC-4：撤回一条悬浮引导。成功 → 条目消失、文本回填输入框；
 *  already_placed → 按 AC-3 播插入动画；失败 → 可见错误且悬浮项保留。 */
async function abortSteerItem(convKey, item, text) {
  const abortBtn = item.querySelector?.(".steer-item-abort");
  if (abortBtn) abortBtn.disabled = true;
  try {
    const res = await fetch("/api/steering-queue/abort", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ conversationId: convKey, submissionId: item.dataset.steerId }),
    });
    const data = await res.json().catch(() => ({}));
    const outcome = steerAbortOutcome(
      res.ok ? data : { ...data, ok: false, error: data.error || t("steer.withdrawFailedHttpStatus", { status: res.status }) },
    );
    if (outcome.kind === "refill") {
      item.remove();
      steerFirstSeenAt.delete(item.dataset.steerId);
      // 服务端队列已变化：作废缓存，下次渲染强制重拉，避免悬浮项残留。
      steerQueueCache.delete(convKey);
      pruneSteerCards(steerQueueBox());
      updateSteerBoxVisibility(steerQueueBox());
      const composer = composerCache.get(convKey);
      if (composer) {
        composer.input.value = steerRefillText(composer.input.value, text);
        // 走输入框自身的 input 监听：草稿缓存、自增长高、按钮门控一并跟上。
        composer.input.dispatchEvent?.(new Event("input"));
        composer.input.focus?.();
      }
    } else if (outcome.kind === "placed") {
      // 服务端队列已变化：作废缓存，防新鲜期内旧快照把已摘除条目
      // 重建回悬浮框并重播插入动画（与 refill 分支同一动机）。
      steerQueueCache.delete(convKey);
      startSteerPlacing(convKey, item);
    } else {
      if (abortBtn) abortBtn.disabled = false;
      showSteerItemError(item, outcome.message);
    }
  } catch (error) {
    if (abortBtn) abortBtn.disabled = false;
    showSteerItemError(item, error?.message ?? String(error));
  }
}

/** AC-3：播「插入会话流」过渡动画，结束后从悬浮队列摘除节点；
 *  同时强刷会话详情，让该条用户消息出现在会话流里。 */
function startSteerPlacing(convKey, item) {
  const id = item.dataset?.steerId;
  if (id && steerAnimating.has(id)) return;
  if (id) steerAnimating.add(id);
  item.classList.add("steer-item-placing");
  const abortBtn = item.querySelector?.(".steer-item-abort");
  if (abortBtn) abortBtn.disabled = true;
  const finish = () => {
    item.remove();
    if (id) {
      steerAnimating.delete(id);
      steerFirstSeenAt.delete(id);
    }
    steerRendered.get(convKey)?.delete(id);
    // 条目摘除后可能已无可见项：立即收起空卡与空框，不等下次同步（避免占位）。
    pruneSteerCards(steerQueueBox());
    updateSteerBoxVisibility(steerQueueBox());
  };
  item.addEventListener?.("animationend", finish, { once: true });
  // 兜底：animationend 不触发（减少动态效果偏好 / 节点先被摘走）时也不残留浮层节点。
  setTimeout(finish, STEER_PLACING_MS + 150);
  refreshDetailAfterSteerPlaced(convKey);
}

/** AC-3：placed 后强刷会话详情（与 SSE 路径同一函数），用户消息进会话流。 */
function refreshDetailAfterSteerPlaced(convKey) {
  loadConversationDetail(convKey, { force: true }).then(() => {
    if (selected?.type === "conversation" && String(selected.id) === convKey) renderView();
  }).catch(() => {});
}

/** AC-2/AC-3/AC-6（票 #775 起为双卡片）：按服务端队列 diff 渲染悬浮队列。
 *  - 条目按 kind 归入引导 / 后续两张卡片，卡内按发送顺序自上而下叠放；
 *  - 每次渲染为所有在列条目现算排队时长（SSE tick 驱动，AC-8）；
 *  - 已渲染的 queued 条目变为 placed → 播插入动画并从卡片消失；
 *  - 不再出现在队列里（且未播动画）的悬浮条目直接摘除；
 *  - 空卡移除、没有任何可见条目时整体隐藏（AC-9，不占位）。 */
function renderSteerQueueBox(box, convKey, queue) {
  let items = steerRendered.get(convKey);
  if (!items) {
    items = new Map();
    steerRendered.set(convKey, items);
  }
  const seen = new Set();
  for (const row of Array.isArray(queue) ? queue : []) {
    const view = steerQueueRowView(row);
    if (!view.submissionId) continue;
    const existing = items.get(view.submissionId);
    if (!existing) {
      // 刷新页面后服务端仍列着的 placed 历史条目不再悬浮展示，只播实时 placed 的动画。
      if (view.status !== "queued") continue;
      seen.add(view.submissionId);
      if (!steerFirstSeenAt.has(view.submissionId)) steerFirstSeenAt.set(view.submissionId, Date.now());
      const item = createSteerItemEl(convKey, view);
      items.set(view.submissionId, item);
      steerCardEl(box, view.kind).appendChild(item);
      continue;
    }
    if (view.status === "placed") {
      items.delete(view.submissionId);
      startSteerPlacing(convKey, existing);
      continue;
    }
    seen.add(view.submissionId);
    steerCardEl(box, view.kind).appendChild(existing); // appendChild 会移动已有节点：保持卡内按发送顺序叠放
  }
  for (const [id, item] of [...items]) {
    if (!seen.has(id)) {
      item.remove();
      steerFirstSeenAt.delete(id);
      items.delete(id);
    }
  }
  // AC-8：排队时长按当前时刻现算；渲染由 SSE tick 驱动，不新起定时器。
  for (const [id, item] of items) {
    const elapsedEl = item.querySelector(".steer-item-elapsed");
    if (elapsedEl) elapsedEl.textContent = steerElapsedLabel(id);
  }
  pruneSteerCards(box); // 票 #775 AC-9：空卡不渲染不占位。
  // AC-9：空队列不占位（播动画中的条目仍在 childNodes 里，动画期间保持可见）。
  updateSteerBoxVisibility(box);
}

/** 拉取服务端队列并 diff 渲染。缓存新鲜（≤ STEER_QUEUE_STALE_MS）时不重复请求。 */
export async function syncSteerQueue(convKey, view, anchor) {
  const box = steerQueueBox();
  if (steerBoxConvKey !== convKey) {
    steerBoxConvKey = convKey;
    box.innerHTML = ""; // AC-6：会话切换时悬浮队列跟随所选会话，清掉旧会话条目
  }
  if (anchor && anchor.parentElement === view) view.insertBefore(box, anchor);
  else if (box.parentElement !== view) view.appendChild(box);
  let record = steerQueueCache.get(convKey);
  if (!record || Date.now() - record.fetchedAt > STEER_QUEUE_STALE_MS) {
    try {
      const res = await fetch(`/api/steering-queue?conversationId=${encodeURIComponent(convKey)}`);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || t("steer.failedToLoadTheSteerQueue", { status: res.status }));
      record = { fetchedAt: Date.now(), queue: Array.isArray(data.queue) ? data.queue : [] };
      steerQueueCache.set(convKey, record);
    } catch {
      // 拉取失败：保留已渲染的队列（旧比没有强）；从未渲染过则不显示。
    }
  }
  // fetch 期间可能已切换会话：旧会话的结果直接丢弃。
  if (steerBoxConvKey !== convKey) return;
  renderSteerQueueBox(box, convKey, record?.queue ?? []);
}
