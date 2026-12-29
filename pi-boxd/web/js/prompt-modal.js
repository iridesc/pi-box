import { claimModal, releaseModal } from "./modal-guard.js";
import { t } from "./i18n.js";
import { el } from "./snapshot.js";

// 票 #482：app.js / settings.js 拆分后的职责模块。

/** 票 #176：标题栏提示词小按钮——所有会话（助理主会话 / 定时任务 / 派生子 Agent / 手动）
 *  都显示，点击打开只读提示词弹窗（全程只读，不触发生成）。
 *  票 #710（AC-5）：按钮文案缩短为「提示词」，title 说明保留。 */
export function createPromptViewButton(conv) {
  const btn = el("button", "view-context-compact view-prompt-btn", t("view.prompt"));
  btn.type = "button";
  btn.title = t("prompt.viewThePromptsCurrentlyInEffect");
  btn.onclick = () => openPromptModal(conv);
  return btn;
}

/** 票 #176：提示词弹窗文本区域内容——提示词全文（按模型实际收到的顺序拼接），
 *  后接分隔行与当前生效工具清单（每工具一行：名称 + 描述首行）；
 *  尚无请求时展示降级文案并附会话创建时快照的角色提示词（AC-7）。 */
function derivePromptAreaText(data) {
  const blocks = [];
  const prompt = String(data?.prompt ?? "");
  if (prompt.length > 0) {
    blocks.push(prompt);
  } else {
    blocks.push(t("prompt.thisConversationHasNotMadeAny"));
    const instructions = String(data?.instructions ?? "").trim();
    if (instructions) blocks.push(instructions);
  }
  const tools = Array.isArray(data?.tools) ? data.tools : [];
  if (tools.length > 0) {
    const lines = [t("prompt.toolsCurrentlyInEffect")];
    for (const tool of tools) {
      const name = String(tool?.name ?? "");
      const firstLine = String(tool?.description ?? "").split("\n")[0].trim();
      lines.push(firstLine ? `${name} — ${firstLine}` : name);
    }
    blocks.push(lines.join("\n"));
  }
  return blocks.join("\n\n");
}

/** 票 #176：提示词查看弹窗——只读文本区域 + 复制按钮；关闭按钮 / 点遮罩 / Esc 均可关闭。
 *  接口失败或会话不存在都只在弹窗内提示，不打断会话页其它部分（AC-8/AC-9）。 */
async function openPromptModal(conv) {
  // 票 #473（AC-1）：同一会话的提示词弹窗已打开时忽略重复点击。
  const key = `prompt-modal:${conv.id}`;
  if (!claimModal(key)) return;
  const overlay = el("div", "drawer-submodal-backdrop");
  const modal = el("div", "drawer-submodal prompt-modal");
  modal.setAttribute("role", "dialog");
  modal.setAttribute("aria-modal", "true");
  modal.tabIndex = -1;
  modal.appendChild(el("h3", "", t("prompt.viewPromptsConversationId", { id: conv.id })));

  const source = el("div", "muted prompt-source", t("common.loading"));
  const area = document.createElement("textarea");
  area.className = "prompt-area";
  area.readOnly = true;
  area.rows = 16;
  area.value = t("common.loading");
  const status = el("div", "muted prompt-status", "");
  modal.append(source, area, status);

  const actions = el("div", "form-actions");
  const copyBtn = el("button", "btn-secondary", t("common.copy"));
  copyBtn.type = "button";
  const closeBtn = el("button", "btn-primary", t("common.close"));
  closeBtn.type = "button";
  actions.append(copyBtn, closeBtn);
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
  copyBtn.onclick = async () => {
    try {
      await navigator.clipboard.writeText(area.value);
      status.textContent = t("common.copied2");
    } catch (error) {
      status.textContent = t("common.copyFailedMessage", { message: error.message });
    }
  };
  closeBtn.onclick = close;
  overlay.onclick = (event) => { if (event.target === overlay) close(); };
  overlay.appendChild(modal);
  document.body.appendChild(overlay);
  document.addEventListener("keydown", onKeydown);

  try {
    const res = await fetch(`/api/prompt?id=${encodeURIComponent(conv.id)}`);
    const data = await res.json().catch(() => ({}));
    if (res.status === 404) {
      source.textContent = t("prompt.sourceConversationId", { id: conv.id });
      area.value = t("prompt.conversationDoesNotExist");
    } else if (!res.ok) {
      source.textContent = t("prompt.sourceConversationId", { id: conv.id });
      area.value = t("prompt.failedToReadPromptsError", { error: data.error || res.status });
    } else {
      source.textContent = t("prompt.sourceConversationIdActuallySentMost", { id: conv.id, model: data.model ?? t("prompt.unknown") });
      area.value = derivePromptAreaText(data);
    }
  } catch (error) {
    source.textContent = t("prompt.sourceConversationId", { id: conv.id });
    area.value = t("prompt.failedToReadPromptsMessage", { message: error.message });
  }
}
