import { composerCache, conversationDisplayTitle, detailRefreshState, getComposer, selected } from "../app.js";
import { contextDetailRows, getContextSummary, loadContextSummary, renderContextBar } from "./context-usage.js";
import { conversationBusy, flashHint, submitConversationRename } from "./conversation-actions.js";
import { conversationDetailCache, conversationRenderCache, loadConversationDetail, renderConversationBody, stickProcessLists, updateStreamingTokenRate } from "./conversation-body.js";
import { focusInlineRenameInput, makeInlineRenameInput } from "./inline-rename.js";
import { createPromptViewButton } from "./prompt-modal.js";
import { claimModal, releaseModal } from "./modal-guard.js";
import { findConversationById, sessionSourceLabel } from "./session-list.js";
import { el, state } from "./snapshot.js";
import { t } from "./i18n.js";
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
  // 票 #782（AC-3）：第三栏不再渲染项目设置面板 —— 选中项目
  // （含文件树 / 报告树 / 定时任务回落）与 actor 一样展示空态；
  // 项目设置唯一入口是左栏行尾 ⚙ 弹窗（project-form.js openProjectSettings）。
  if (selected.type === "project" || selected.type === "actor") {
    view.className = "view-empty";
    view.textContent = t("views.selectAConversation");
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
    view.textContent = t("views.theConversationNoLongerExists");
    return;
  }
  const displayTitle = conversationDisplayTitle(conv);
  const convIcon = actorIcon(conv.project, conv.actorType, conv.actorName);
  // 票 #710（AC-1）：头部只留「图标 + 会话名称」，不再拼「Agent · 」前缀与「（#id）」；
  // 项目 / 创建方式收进会话信息弹窗（点标题打开）。
  // 票 #725（AC-3/AC-5）：✎ 重命名也已移入弹窗，头部不再挂重命名按钮。
  const title = `${convIcon} ${displayTitle}`;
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
  titleSpan.title = t("views.viewConversationInfo");
  titleSpan.onclick = () => openConversationInfoModal(conv);
  head.appendChild(titleSpan);
  head.appendChild(renderContextBar(conv));
  head.appendChild(createPromptViewButton(conv));
  // 票 #726（AC-2/AC-3）：终止按钮统一用 .view-context-compact 基样式 + 红框（CSS .view-stop）。
  const stopBtn = el("button", "view-context-compact view-stop", t("view.stop"));
  stopBtn.type = "button";
  stopBtn.title = t("views.stopTheTaskInProgressIn");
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
        // 票 #751 AC-2：终止失败走就地状态位（flashHint），不弹窗。
        flashHint(stopBtn, data.error || t("views.stopFailed"));
        stopBtn.disabled = false;
      }
      // 成功后保持禁用，SSE 会按新状态重渲染并刷新按钮。
    } catch (error) {
      flashHint(stopBtn, error.message);
      stopBtn.disabled = false;
    }
  };
  head.appendChild(stopBtn);
  mount(head);

  const detail = conversationDetailCache.get(String(conv.id));
  if (!detail) {
    mount(el("div", "conversation-loading", t("views.loadingConversationRecords")));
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
        if (loading) loading.textContent = t("views.loadFailedMessage", { message: error.message });
      }
    });
    return;
  }

  // busy 接线（票 #790）：轮次渲染据会话状态决定末轮等待区亮/灭（复用 conversationBusy 口径）。
  const { body, rebuilt } = renderConversationBody(String(conv.id), detail, { busy: conversationBusy(conv) });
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

/** 票 #710/#725：会话信息弹窗 —— 全站唯一的会话级弹窗（AC-1 合并）。
 *  信息块：名称 / 会话 ID（点击复制）/ 所属项目 / 创建方式（复用 sessionSourceLabel 词表）；
 *  上下文块：最大 / 当前大小 / 占比 / 图片 / 消息条数（contextDetailRows，measured 优先回落 estimated）。
 *  上下文数据（AC-2）：缓存已有直接用（不新拉）；未缓存显示加载态并触发 loadContextSummary，
 *  到达后重绘弹窗内容（不阻塞打开）。
 *  重命名（AC-3）：票 #749 就地行内编辑 —— 弹窗「重命名」把名称行的值原地换成
 *  输入框（Enter 提交 / Esc・blur 取消），成功后 refresh() 刷新快照，再从快照重取会话重绘。
 *  关闭（AC-4）：关闭按钮 / 点遮罩 / Esc；claim/release 幂等（原两个弹窗 key 合成这一个）。 */
export function openConversationInfoModal(conv) {
  const key = `conv-info:${conv.id}`;
  if (!claimModal(key)) return;
  const overlay = el("div", "drawer-submodal-backdrop");
  const modal = el("div", "drawer-submodal conv-info-modal");
  modal.setAttribute("role", "dialog");
  modal.setAttribute("aria-modal", "true");
  modal.tabIndex = -1;
  let open = true;
  // 票 #749：名称行就地编辑中（防重入：编辑期间再点「重命名」忽略）。
  let nameEditing = false;

  const onKeydown = (event) => {
    if (event.key !== "Escape") return;
    close();
  };
  const close = () => {
    if (!open) return;
    open = false;
    releaseModal(key);
    overlay.remove();
    document.removeEventListener("keydown", onKeydown);
  };

  // 内容整体重绘：上下文 summary 到达（AC-2）或重命名刷新快照（AC-3）后再次调用。
  const render = () => {
    if (!open) return;
    // 重命名走 refresh() 已刷新快照；优先取快照里的最新会话，查不到则用原对象。
    const convNow = findConversationById(conv.id) ?? conv;
    for (const node of [...modal.childNodes]) node.remove();
    modal.appendChild(el("h3", "", t("views.conversationInfoId", { id: convNow.id })));

    const nameRow = el("div", "form-row");
    nameRow.appendChild(el("label", "", t("views.conversationName")));
    const nameValue = el("span", "conv-info-name", conversationDisplayTitle(convNow));
    nameRow.appendChild(nameValue);
    // 票 #749（AC-4/AC-5）：就地错误提示位（常驻，空文本不占视觉）。
    const nameError = el("span", "inline-rename-error", "");
    nameRow.appendChild(nameError);

    const idRow = el("div", "form-row");
    idRow.appendChild(el("label", "", t("views.conversationId")));
    const idBtn = el("button", "btn-secondary conv-info-id", `#${convNow.id}`);
    idBtn.type = "button";
    idBtn.title = t("views.clickToCopyTheConversationId");
    const copyStatus = el("span", "prompt-status conv-info-copy-status", "");
    idBtn.onclick = async () => {
      try {
        await navigator.clipboard.writeText(String(convNow.id));
        copyStatus.textContent = t("common.copied");
      } catch (error) {
        copyStatus.textContent = t("common.copyFailedMessage", { message: error.message });
      }
    };
    idRow.append(idBtn, copyStatus);

    const projectRow = el("div", "form-row");
    projectRow.appendChild(el("label", "", t("views.project")));
    projectRow.appendChild(el("span", "", String(convNow.project)));

    const sourceRow = el("div", "form-row");
    sourceRow.appendChild(el("label", "", t("views.createdVia")));
    sourceRow.appendChild(el("span", "", sessionSourceLabel(convNow)));

    modal.append(nameRow, idRow, projectRow, sourceRow);

    const summary = getContextSummary(convNow.id);
    if (summary === undefined) {
      const loadingRow = el("div", "form-row");
      loadingRow.appendChild(el("label", "", t("views.context")));
      loadingRow.appendChild(el("span", "muted", t("views.calculating")));
      modal.appendChild(loadingRow);
      // 未缓存才触发拉取（与上下文条在途请求去重）；失败保持加载文案，不循环重试。
      loadContextSummary(String(convNow.id)).then((result) => {
        if (result !== null) render();
      });
    } else {
      for (const row of contextDetailRows(summary)) modal.appendChild(row);
      // 票 #722（AC-2）：token 口径说明从上下文条帮助提示移入弹窗内。
      modal.appendChild(
        el(
          "p",
          "muted context-detail-note",
          t("views.tokensUseTheMeasuredValueReported"),
        ),
      );
    }

    const actions = el("div", "form-actions");
    // 票 #725（AC-3）：重命名入口从会话视图头移入弹窗；票 #749：改为名称行就地行内编辑。
    const renameBtn = el("button", "btn-secondary conv-info-rename", t("views.rename"));
    renameBtn.type = "button";
    renameBtn.onclick = () => {
      if (nameEditing || !open) return;
      nameEditing = true;
      const current = conversationDisplayTitle(convNow);
      const input = makeInlineRenameInput({
        value: current,
        placeholder: t("views.conversationName"),
        onEmpty: () => {
          nameError.textContent = t("common.nameCannotBeEmpty");
          input.focus();
        },
        onCancel: () => finishEdit(""),
        onCommit: (value) => {
          // 名称未变不发请求（AC-2）。
          if (value === current) { finishEdit(""); return; }
          submitConversationRename(convNow, value).then((result) => {
            if (result.ok) { nameEditing = false; render(); return; }
            finishEdit(result.error);
          });
        },
      });
      const finishEdit = (errorMessage) => {
        if (!nameEditing) return;
        nameEditing = false;
        input.replaceWith(nameValue);
        nameError.textContent = errorMessage;
      };
      nameValue.replaceWith(input);
      focusInlineRenameInput(input);
    };
    const closeBtn = el("button", "btn-primary", t("common.close"));
    closeBtn.type = "button";
    closeBtn.onclick = close;
    actions.append(renameBtn, closeBtn);
    modal.appendChild(actions);
  };

  render();
  overlay.onclick = (event) => { if (event.target === overlay) close(); };
  overlay.appendChild(modal);
  document.body.appendChild(overlay);
  document.addEventListener("keydown", onKeydown);
}
