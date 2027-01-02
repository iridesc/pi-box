// 票 #785（父 spec #783）：顶栏「工件库」弹窗 —— 筛选 / 搜索 / 分页 / 内联预览。
// 票 #793（父 spec #783）：预览改为浮层——覆盖在列表之上的居中面板，
// 修「预览渲染在列表下方不可见」。
// 票 #813：text 工件里 Markdown（.md/.markdown/.mdx）改走既有 markdownBlock
// 管线默认渲染，提供「渲染 / 源码」切换（文案复用文件面板 files.*）。
//
// 口径：
// - 入口在顶栏 ⚙ 设置 右侧（index.html #open-blobs）；弹窗照既有 modal 模式接线
//   （× / 点遮罩外 / Esc 关闭，同 active-sessions-modal / 系统设置的既有口径）；
// - 数据来自 GET /api/blobs（票 #784 契约：conversationId / kind / project 精确筛选
//   + page / pageSize 分页 + createdAt 倒序 + projects 全量列表），本票不改后端；
// - 弹窗内容全部由本模块构建、文案全部走 i18n t()，样式复用既有
//   modal / form-row / ui-select / btn-secondary / kv-table / muted 类（AC-7）。
//
// 本模块无导出：对外只有「入口按钮 + 弹窗」这一组 DOM 接线（文件末尾），
// app.js 以副作用导入把它接进模块图；其余函数都是内部步骤，
// 单测按仓库既有 seam 从源码切片进 vm 沙箱跑（同 blobs-drawer 时期的口径）。

import { markdownBlock } from "./conversation-body.js";
import { formatBytes } from "./format-bytes.js";
import { t } from "./i18n.js";
import { el } from "./snapshot.js";
import { selectField, setSelectOptions } from "./select-field.js";

/** 每页条数（AC-4）。与后端 pageSize 默认值相同，但仍显式传参——
 *  页大小是本页的展示口径，不该跟着后端默认值漂移。 */
const BLOB_PAGE_SIZE = 50;

/** kind 筛选下拉的枚举值（AC-3）；与后端 blobKindOf 的产出一致。 */
const BLOB_KINDS = ["image", "audio", "video", "pdf", "text", "binary"];

/** 可内联预览的 kind（AC-5）；binary 不在其中，点名称直接新标签页下载。 */
const BLOB_PREVIEWABLE_KINDS = new Set(["image", "audio", "video", "pdf", "text"]);

/** text 内联预览上限：超过就不取正文，只给下载入口（AC-5）。 */
const BLOB_TEXT_INLINE_MAX_BYTES = 1024 * 1024;

/** 工件名是否 Markdown（票 #813）：扩展名口径与文件面板 files.js 的
 *  MARKDOWN_RE 相同（.md / .markdown / .mdx，不区分大小写）。 */
const BLOB_MARKDOWN_RE = /\.(md|markdown|mdx)$/i;

/** 预览浮层的 id（票 #793）：同一时刻至多一个，存在即代表浮层打开。 */
const BLOB_PREVIEW_OVERLAY_ID = "blobs-preview-overlay";

/** 列表五列的表头 key（AC-2）。 */
const BLOB_TABLE_COLUMNS = [
  "blobs.colName", "blobs.colKind", "blobs.colSize", "blobs.colOwner", "blobs.colCreated",
];

/** 弹窗视图状态（纯前端，无服务端真相）：筛选条件 + 当前页。 */
let blobsView = { kind: "", project: "", conversationId: "", page: 1 };

// ─── 取值与派生（无 DOM 副作用） ───────────────────────────────────────────

/** entry.kind 的读取：字段缺失按空串，不当 "undefined" 参与判断。 */
function blobKind(entry) {
  return String(entry?.kind ?? "");
}

/** 归属列文本（AC-2）：project + agentPath，缺的分量省略，全缺显示占位。 */
function blobOwnerText(entry) {
  const project = String(entry?.project ?? "").trim();
  const agentPath = String(entry?.agentPath ?? "").trim();
  if (!project && !agentPath) return t("blobs.unattributed");
  return [project, agentPath].filter(Boolean).join(" / ");
}

/** 创建时间列文本（AC-2）：ISO 串 → 本地时间；解析不了原样显示
 *  （原样至少是把服务端存的东西照实给出，占位会谎称「没有信息」）。 */
function blobCreatedText(entry) {
  const raw = entry?.createdAt;
  if (typeof raw !== "string" || !raw.trim()) return t("blobs.unattributed");
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return raw;
  return date.toLocaleString();
}

/** 下载 / 预览的 blob URL（/api/blobs/<id>；同源，认证沿用既有会话 Cookie）。 */
function blobUrl(entry) {
  return `/api/blobs/${encodeURIComponent(String(entry?.id ?? ""))}`;
}

/** 总页数（AC-4）：至少 1 页——空结果显示「第 1/1 页」而不是「第 1/0 页」。 */
function blobPageCount(total) {
  return Math.max(1, Math.ceil(total / BLOB_PAGE_SIZE));
}

/** 列表请求的查询串（AC-2/AC-3/AC-4）：空筛选不带参数，page / pageSize 恒带。 */
function buildBlobsQuery(view) {
  const params = new URLSearchParams();
  if (view.kind) params.set("kind", view.kind);
  if (view.project) params.set("project", view.project);
  if (view.conversationId) params.set("conversationId", view.conversationId);
  params.set("page", String(view.page));
  params.set("pageSize", String(BLOB_PAGE_SIZE));
  return params.toString();
}

// ─── DOM 构建 ──────────────────────────────────────────────────────────────

/** 一行（AC-2）：名称（可内联预览 / binary 新标签页下载）/ kind / 大小 / 归属 / 创建时间。 */
function blobRow(entry) {
  const tr = el("tr");
  const name = el("a", "", String(entry?.name ?? ""));
  name.href = blobUrl(entry);
  name.target = "_blank";
  name.rel = "noopener noreferrer";
  if (BLOB_PREVIEWABLE_KINDS.has(blobKind(entry))) {
    // preventDefault：预览在弹窗内完成，不开新标签页也不改地址栏（AC-5）。
    name.onclick = (event) => {
      event.preventDefault();
      showBlobPreview(entry);
    };
  }
  const nameCell = el("td", "v");
  nameCell.appendChild(name);
  tr.appendChild(nameCell);
  tr.appendChild(el("td", "k", blobKind(entry)));
  tr.appendChild(el("td", "v", formatBytes(entry?.size)));
  tr.appendChild(el("td", "k", blobOwnerText(entry)));
  tr.appendChild(el("td", "v", blobCreatedText(entry)));
  return tr;
}

/** 列表区（AC-2/AC-3）：无结果显示空态文案，不渲染空表格。 */
function renderBlobList(entries) {
  const container = document.getElementById("blobs-list");
  container.innerHTML = "";
  if (entries.length === 0) {
    container.appendChild(el("div", "muted", t("blobs.empty")));
    return;
  }
  const table = el("table", "kv-table");
  const head = el("tr");
  for (const key of BLOB_TABLE_COLUMNS) head.appendChild(el("td", "k", t(key)));
  table.appendChild(head);
  for (const entry of entries) table.appendChild(blobRow(entry));
  container.appendChild(table);
}

/** 分页条（AC-4）：‹ 上一页 / 第 x/N 页 / 下一页 ›；首末页对应按钮禁用。 */
function renderBlobPager(total) {
  const container = document.getElementById("blobs-pager");
  const pageCount = blobPageCount(total);
  const prev = el("button", "btn-secondary", t("blobs.prevPage"));
  prev.type = "button";
  prev.disabled = blobsView.page <= 1;
  const next = el("button", "btn-secondary", t("blobs.nextPage"));
  next.type = "button";
  next.disabled = blobsView.page >= pageCount;
  prev.onclick = () => applyBlobsView({ page: blobsView.page - 1 });
  next.onclick = () => applyBlobsView({ page: blobsView.page + 1 });
  container.innerHTML = "";
  container.appendChild(prev);
  container.appendChild(el("span", "muted",
    t("blobs.pageInfo", { page: blobsView.page, total: pageCount })));
  container.appendChild(next);
}

/** project 下拉（AC-3）：全部 + 接口返回的 projects。
 *  replaceChildren 会把选中项丢掉，所以每次都要显式写回当前筛选值。 */
function renderBlobProjectOptions(projects) {
  const select = document.getElementById("blobs-filter-project");
  setSelectOptions(select, [
    { value: "", text: t("blobs.filterAll") },
    ...projects.map((name) => ({ value: name, text: name })),
  ]);
  select.value = blobsView.project;
}

/** 内联预览节点（AC-5）：image → <img>；audio/video → 原生播放器；
 *  到这里剩下的可达 kind 只有 pdf（text 与 binary 在调用方已分流）→ iframe。 */
function blobPreviewMedia(entry) {
  const kind = blobKind(entry);
  if (kind === "image") {
    const img = el("img", "blobs-preview-image");
    img.src = blobUrl(entry);
    img.alt = String(entry?.name ?? "");
    return img;
  }
  if (kind === "audio" || kind === "video") {
    const media = el(kind);
    media.className = "blobs-preview-media";
    media.src = blobUrl(entry);
    media.controls = true;
    return media;
  }
  const frame = el("iframe", "blobs-preview-frame");
  frame.src = blobUrl(entry);
  return frame;
}

function closeBlobPreview() {
  document.getElementById(BLOB_PREVIEW_OVERLAY_ID)?.remove();
}

/** 预览浮层（票 #793 AC-1/AC-3）：名称 + 「在新标签页打开」+ 内容；
 *  text 超限只给下载提示。浮层挂在 #blobs-body 内、盖在列表之上（居中面板，
 *  照 drawer-submodal-backdrop 既有口径），主弹窗关闭 / 重开时随弹窗 DOM
 *  一起清掉，不会残留。浮层内 fetch 未回时被关闭：写入的是已摘除节点，无副作用。 */
async function showBlobPreview(entry) {
  closeBlobPreview();
  const backdrop = el("div", "blobs-preview-backdrop");
  backdrop.id = BLOB_PREVIEW_OVERLAY_ID;
  const panel = el("div", "blobs-preview-panel");
  const head = el("div", "blobs-preview-head");
  head.appendChild(el("h3", "", String(entry?.name ?? "")));
  const closeBtn = el("button", "close-btn", "×");
  closeBtn.type = "button";
  closeBtn.setAttribute("aria-label", t("common.close"));
  closeBtn.onclick = closeBlobPreview;
  head.appendChild(closeBtn);
  panel.appendChild(head);
  const openLink = el("a", "", t("blobs.openInNewTab"));
  openLink.href = blobUrl(entry);
  openLink.target = "_blank";
  openLink.rel = "noopener noreferrer";
  panel.appendChild(openLink);
  backdrop.appendChild(panel);
  backdrop.onclick = (event) => {
    if (event.target === backdrop) closeBlobPreview();
  };
  document.getElementById("blobs-body").appendChild(backdrop);
  if (blobKind(entry) === "text" && Number(entry?.size) > BLOB_TEXT_INLINE_MAX_BYTES) {
    panel.appendChild(el("div", "muted",
      t("blobs.textTooLargeNotice", { size: formatBytes(entry?.size) })));
    return;
  }
  if (blobKind(entry) !== "text") {
    panel.appendChild(blobPreviewMedia(entry));
    return;
  }
  // 票 #813：Markdown 工件默认渲染 + 「渲染 / 源码」切换（源码态标签显示
  // 「渲染」，与文件面板 files.js 的按钮口径一致）；非 Markdown 仍是纯文本 <pre>。
  const isMarkdown = BLOB_MARKDOWN_RE.test(String(entry?.name ?? ""));
  let markdownSource = false;
  let text = null; // null = 正文未取回；加载 / 失败提示直写容器，不进渲染函数。
  const content = el("div", "blobs-preview-text");
  content.textContent = t("common.loading");
  panel.appendChild(content);
  const renderTextContent = () => {
    content.innerHTML = "";
    if (isMarkdown && !markdownSource) {
      content.appendChild(markdownBlock(text));
      return;
    }
    const pre = el("pre", "file-code");
    pre.textContent = text;
    content.appendChild(pre);
  };
  const response = await fetch(blobUrl(entry));
  if (!response.ok) {
    content.textContent = t("blobs.previewFailedMessage", { status: response.status });
    return;
  }
  text = await response.text();
  if (isMarkdown) {
    const toggle = el("button", "btn-secondary", t("files.source"));
    toggle.type = "button";
    toggle.onclick = () => {
      markdownSource = !markdownSource;
      toggle.textContent = markdownSource ? t("files.rendered") : t("files.source");
      renderTextContent();
    };
    // 标题栏内、× 之前：[名称, 渲染/源码, ×]（加载完成才给切换入口）。
    head.insertBefore(toggle, closeBtn);
  }
  renderTextContent();
}

/** 筛选栏 + 各内容容器（AC-3）：只在打开弹窗时建一次——
 *  列表 / 分页刷新不重建筛选栏，否则打字中的搜索框会被换掉。 */
function renderBlobsFilters() {
  const row = el("div", "form-row blobs-filter-row");

  row.appendChild(el("label", "", t("blobs.colKind")));
  const kind = selectField({
    options: [
      { value: "", text: t("blobs.filterAll") },
      ...BLOB_KINDS.map((value) => ({ value, text: value })),
    ],
    value: blobsView.kind,
    className: "ui-select-nogrow",
    onChange: () => applyBlobsView({ kind: kind.value }),
  });
  kind.id = "blobs-filter-kind";
  row.appendChild(kind);

  row.appendChild(el("label", "", t("blobs.filterProject")));
  const project = selectField({
    options: [{ value: "", text: t("blobs.filterAll") }],
    value: "",
    className: "ui-select-nogrow",
    onChange: () => applyBlobsView({ project: project.value }),
  });
  project.id = "blobs-filter-project";
  row.appendChild(project);

  row.appendChild(el("label", "", t("blobs.filterConversationId")));
  const search = el("input");
  search.id = "blobs-search-conversation";
  search.type = "text";
  search.placeholder = t("blobs.searchConversationPlaceholder");
  search.value = blobsView.conversationId;
  const submitSearch = () => applyBlobsView({ conversationId: search.value.trim() });
  search.onkeydown = (event) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    submitSearch();
  };
  row.appendChild(search);

  const apply = el("button", "btn-secondary", t("blobs.search"));
  apply.id = "blobs-search-apply";
  apply.type = "button";
  apply.onclick = submitSearch;
  row.appendChild(apply);

  const status = el("div", "form-status");
  status.id = "blobs-status";
  const list = el("div");
  list.id = "blobs-list";
  const pager = el("div", "form-actions blobs-pager");
  pager.id = "blobs-pager";

  const body = document.getElementById("blobs-body");
  body.innerHTML = "";
  body.appendChild(row);
  body.appendChild(status);
  body.appendChild(list);
  body.appendChild(pager);
}

// ─── 数据加载与视图切换 ────────────────────────────────────────────────────

function setBlobsStatus(message) {
  const status = document.getElementById("blobs-status");
  status.textContent = message;
  status.className = message ? "form-status err" : "form-status";
}

/** 拉一次列表并重绘（AC-2/AC-3/AC-4）。失败原因显示在弹窗里，
 *  不静默成「空列表」——那会让接口故障看起来像没有工件。 */
async function loadBlobs() {
  let data;
  try {
    const response = await fetch(`/api/blobs?${buildBlobsQuery(blobsView)}`);
    data = await response.json();
    if (!response.ok) throw new Error(data.error || t("common.readFailed"));
    // 入口层契约校验：响应形状不符按错误显示，不当空列表吞掉。
    if (!Array.isArray(data.entries) || typeof data.total !== "number"
      || !Array.isArray(data.projects)) {
      throw new Error("unexpected /api/blobs payload");
    }
  } catch (error) {
    setBlobsStatus(t("blobs.readFailedMessage", { message: error.message }));
    return;
  }
  setBlobsStatus("");
  renderBlobProjectOptions(data.projects);
  renderBlobList(data.entries);
  renderBlobPager(data.total);
}

/** 改视图状态并重新拉取（AC-3/AC-4）：除翻页外一律回到第 1 页。 */
function applyBlobsView(patch) {
  blobsView = { ...blobsView, ...patch, page: patch.page ?? 1 };
  loadBlobs();
}

function openBlobsModal() {
  // AC-2：每次打开都从「无筛选 + 第 1 页」重新拉取，不沿用上次结果。
  blobsView = { kind: "", project: "", conversationId: "", page: 1 };
  document.getElementById("blobs-modal-title").textContent = t("blobs.modalTitle");
  document.getElementById("blobs-modal").classList.remove("hidden");
  renderBlobsFilters();
  loadBlobs();
}

function closeBlobsModal() {
  document.getElementById("blobs-modal").classList.add("hidden");
}

// ─── 接线（入口按钮 / × / 点弹窗外 / Esc） ─────────────────────────────────

// 入口按钮文案按 locale 覆写；index.html 里的中文只是 JS 跑起来前的兜底。
document.getElementById("open-blobs").textContent = t("blobs.entryLabel");
document.getElementById("open-blobs").onclick = openBlobsModal;
document.getElementById("close-blobs").onclick = closeBlobsModal;
document.getElementById("blobs-modal").onclick = (event) => {
  if (event.target.id === "blobs-modal") closeBlobsModal();
};
document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return;
  // 票 #793 AC-2：浮层打开时（id 节点存在即打开）Esc 只关浮层，不连带关主弹窗。
  if (document.getElementById(BLOB_PREVIEW_OVERLAY_ID) !== null) {
    closeBlobPreview();
    return;
  }
  if (!document.getElementById("blobs-modal").classList.contains("hidden")) closeBlobsModal();
});