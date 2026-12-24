import { composerCache, conversationDisplayTitle, detailRefreshState, getComposer, selected } from "../app.js";
import { renderContextBar } from "./context-usage.js";
import { conversationBusy, renameConversation } from "./conversation-actions.js";
import { conversationDetailCache, conversationRenderCache, loadConversationDetail, renderConversationBody, stickProcessLists, updateStreamingTokenRate } from "./conversation-body.js";
import { renderProjectForm } from "./project-form.js";
import { createPromptViewButton } from "./prompt-modal.js";
import { findConversationById, sessionSourceLabel } from "./session-list.js";
import { el, state } from "./snapshot.js";
import { noteConversationDetailLoaded } from "./sse.js";
import { syncSteerQueue } from "./steer-queue.js";
import { actorIcon } from "./tree.js";

// 票 #482：app.js / settings.js 拆分后的职责模块。

// ─── 第三栏：对话 / 配置视图 ────────────────────────────────────────────────
export function renderView() {
  const view = document.getElementById("view");
  // 切换到不同视图时重置滚动状态；同一视图内刷新则保留原滚动位置。
  const key = selected ? `${selected.type}:${selected.id ?? selected.project ?? ""}` : "";
  const sameView = key !== "" && key === lastViewKey;
  lastViewKey = key;
  const oldBody = view.querySelector(".view-body");
  if (sameView && oldBody) {
    const atBottom = oldBody.scrollHeight - oldBody.scrollTop - oldBody.clientHeight < 40;
    viewScrollState = { top: oldBody.scrollTop, atBottom };
  } else {
    viewScrollState = { top: 0, atBottom: true };
  }
  // 同一会话内刷新时保留输入框节点：直接 innerHTML="" 会把聚焦的输入框从 DOM 摘掉，
  // 导致焦点、光标位置和输入法组合状态丢失。
  const convKey = selected?.type === "conversation" ? String(selected.id) : "";
  const keep = convKey ? composerCache.get(convKey)?.form : undefined;
  // 增量渲染：属于当前会话的正文节点保留在 DOM 里，不摘除再挂回——
  // 摘除/挂回会丢失滚动位置，并且额外触发一次布局。
  const preserve = convKey && oldBody && oldBody.dataset.convId === convKey ? oldBody : null;
  // 必须遍历 childNodes 而不是 children：children 只含 Element，
  // 会漏掉 view.textContent = ... 写入的文本节点（#430 残留「选择一个会话」等）。
  for (const child of [...view.childNodes]) {
    if (child !== keep && child !== preserve) child.remove();
  }
  if (!selected) {
    view.className = "view-empty";
    view.textContent = "pi-box";
    return;
  }
  view.className = "";
  if (selected.type === "project") return renderProjectForm(view);
  if (selected.type === "actor") {
    view.className = "view-empty";
    view.textContent = "选择一个会话";
    return;
  }
  if (selected.type === "conversation") return renderConversation(view);
}

let viewScrollState = { top: 0, atBottom: true };

let lastViewKey = "";

export function formatDateTime(value) {
  if (!value) return "—";
  try { return new Date(value).toLocaleString("zh-CN", { hour12: false }); } catch { return value; }
}

export function formatMessageTime(value) {
  if (value === undefined || value === null) return "";
  try {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return "";
    const today = new Date();
    const sameDay = date.getFullYear() === today.getFullYear()
      && date.getMonth() === today.getMonth()
      && date.getDate() === today.getDate();
    return date.toLocaleString("zh-CN", sameDay
      ? { hour: "2-digit", minute: "2-digit", hour12: false }
      : { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });
  } catch {
    return "";
  }
}

function renderConversation(view) {
  // 票 #167：兜底查历史缓存（选中的历史会话不在快照瘦身窗口内）。
  const conv = findConversationById(selected.id);
  if (!conv) {
    // 会话已被删除：清掉对应的渲染/详情缓存，避免陈旧数据占内存。
    const key = String(selected.id);
    conversationRenderCache.delete(key);
    detailRefreshState.delete(key);
    view.textContent = "（会话已不存在）";
    return;
  }
  const isAgentView = conv.actorType === "agent";
  const displayTitle = conversationDisplayTitle(conv);
  const convIcon = actorIcon(conv.project, conv.actorType, conv.actorName);
  const title = isAgentView
    ? `${convIcon} Agent · ${displayTitle}（#${conv.id}）`
    : `${convIcon} ${displayTitle}（#${conv.id}）`;
  const sub = `${conv.project} · ${sessionSourceLabel(conv)}`;
  // 输入框若已挂在视图里，新内容插到它前面，避免 append 移动节点导致失焦。
  const cachedComposer = composerCache.get(String(conv.id));
  const anchor = cachedComposer && cachedComposer.form.parentElement === view ? cachedComposer.form : null;
  // 正文节点已经挂在视图里时，标题要插到正文之前，保持 head → body → composer 的顺序。
  const mountedBody = view.querySelector(".view-body");
  const mount = (node) => {
    if (mountedBody && mountedBody.parentElement === view) return view.insertBefore(node, mountedBody);
    if (anchor) return view.insertBefore(node, anchor);
    return view.appendChild(node);
  };
  const head = el("div", "view-head");
  const titleSpan = el("span", "view-title", title);
  const renameBtn = el("button", "view-rename", "✎");
  renameBtn.type = "button";
  renameBtn.title = "重命名会话";
  renameBtn.onclick = () => renameConversation(conv);
  titleSpan.appendChild(renameBtn);
  head.appendChild(titleSpan);
  head.appendChild(el("span", "view-sub", sub));
  head.appendChild(renderContextBar(conv));
  head.appendChild(createPromptViewButton(conv));
  const stopBtn = el("button", "btn-danger view-stop", "终止会话");
  stopBtn.type = "button";
  stopBtn.title = "终止当前会话正在进行的任务";
  stopBtn.disabled = !conversationBusy(conv);
  stopBtn.onclick = async () => {
    stopBtn.disabled = true;
    try {
      const res = await fetch("/api/abort", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId: conv.id }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        alert(data.error || "终止失败");
        stopBtn.disabled = false;
      }
      // 成功后保持禁用，SSE 会按新状态重渲染并刷新按钮。
    } catch (error) {
      alert(error.message);
      stopBtn.disabled = false;
    }
  };
  head.appendChild(stopBtn);
  mount(head);

  const detail = conversationDetailCache.get(String(conv.id));
  if (!detail) {
    mount(el("div", "conversation-loading", "正在加载会话记录…"));
    loadConversationDetail(conv.id).then(() => {
      // 票 #316 AC-2：首载成功后建立「已知状态」基线，状态机从此可判 stale。
      // 取基线时用**此刻** state 里的最新 status（票 #316 findings F-2）：
      // 加载在途期间快照可能已前进，渲染时刻捕获的 conv.status 会短暂记错。
      // 快照里已无此会话（加载期间被删）：不建基线，按「未知」处理（AC-2）。
      const latest = (state?.conversations ?? []).find((c) => String(c.id) === String(conv.id));
      if (latest) noteConversationDetailLoaded(String(conv.id), latest.status);
      if (selected?.type === "conversation" && selected.id === conv.id) renderView();
    }).catch((error) => {
      if (selected?.type === "conversation" && selected.id === conv.id) {
        const loading = view.querySelector?.(".conversation-loading");
        if (loading) loading.textContent = `加载失败：${error.message}`;
      }
    });
    return;
  }

  const { body, rebuilt } = renderConversationBody(String(conv.id), detail);
  // 增量路径下 body 已经在视图里，不要再挂载（摘下再挂回会丢滚动位置）。
  if (body.parentElement !== view) mount(body);
  // 运行中回复区的估算 token 速率徽章（#273）：每次渲染重新采样，
  // 会话结束（不再运行）后徽章摘除。
  updateStreamingTokenRate(String(conv.id), conv, body, detail);
  // 用户已经往上翻时不要被后台推送拉回底部。
  if (rebuilt) body.scrollTop = viewScrollState.atBottom ? body.scrollHeight : viewScrollState.top;
  else if (viewScrollState.atBottom) body.scrollTop = body.scrollHeight;
  // 处理过程框自己贴底：新步骤要等节点挂进 DOM 才量得到高度，放到下一帧统一处理。
  requestAnimationFrame(() => stickProcessLists(body));

  const composer = getComposer(String(conv.id), conv);
  // 已经在视图里就保持原位（不重新 append），否则挂到末尾。
  if (composer.form.parentElement !== view) view.appendChild(composer.form);
  // 票 #314：悬浮引导队列贴着输入区上沿（插在 composer 表单之前，不遮住输入区）。
  syncSteerQueue(String(conv.id), view, composer.form).catch(() => {});
}
