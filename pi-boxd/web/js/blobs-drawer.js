// 票 #765（父 spec #763）：系统设置「Blob 审计」页签（只读审计面板）。
//
// 口径：
// - 数据来自既有 GET /api/blobs（票 #690，返回 { entries, truncated }）：
//   本票不改后端、不加参数、不动该接口既有语义（AC-8）；
// - 每次切入页签重新拉取（对齐模型组页签口径：不进 settingsLoadedTabs
//   一次性缓存，列表跟随服务端最新状态，AC-2）；
// - 点名称在新标签页打开 /api/blobs/<id>（AC-4；同源请求，认证沿用
//   既有会话 Cookie，无需特殊处理）；
// - 复用既有样式类 drawer-section / kv-table / muted / drawer-loading，
//   不新造设计系统、不加新 CSS（AC-6）。

import { formatBytes } from "./format-bytes.js";
import { el } from "./snapshot.js";
import { t } from "./i18n.js";

/** 归属列文本：project + agentPath，缺失的分量省略；两者都缺显示占位（AC-3）。 */
export function blobOwnerText(entry) {
  const project = String(entry?.project ?? "").trim();
  const agentPath = String(entry?.agentPath ?? "").trim();
  if (!project && !agentPath) return t("blobs.unattributed");
  return [project, agentPath].filter(Boolean).join(" / ");
}

/** 创建时间列文本：ISO 时间戳 → 本地时间字符串；解析不了原样兜底（AC-3）。 */
export function blobCreatedText(entry) {
  const raw = entry?.createdAt;
  const date = new Date(raw);
  if (typeof raw !== "string" || !raw.trim() || Number.isNaN(date.getTime())) {
    return typeof raw === "string" && raw.trim() ? raw : t("blobs.unattributed");
  }
  return date.toLocaleString();
}

/** 展示排序：AC-3 要求按 createdAt 倒序（新在上）。后端 listBlobsForAudit
 *  返回的是升序（票 #690 的 byCreatedAt 口径），而 AC-8 禁止改后端——
 *  所以这里在渲染层做一次纯拷贝反转（不写回、不改接口返回值）。
 *  AC-3 括注「前端不再重排」与后端实际升序返回矛盾，取舍理由见 PR 说明。 */
export function blobsNewestFirst(entries) {
  return [...entries].reverse();
}

/** 名称单元格：<a target="_blank" rel="noopener noreferrer"> 新标签页打开（AC-4）。 */
function blobNameCell(entry) {
  const td = el("td", "v");
  const link = el("a", "", String(entry?.name ?? ""));
  link.href = `/api/blobs/${encodeURIComponent(String(entry?.id ?? ""))}`;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  td.appendChild(link);
  return td;
}

/** 表格一行：名称（链接）/ kind / 大小 / 归属 / 创建时间（AC-3）。 */
export function blobRow(entry) {
  const tr = el("tr");
  tr.appendChild(blobNameCell(entry));
  tr.appendChild(el("td", "k", String(entry?.kind ?? "")));
  tr.appendChild(el("td", "v", formatBytes(entry?.size)));
  tr.appendChild(el("td", "k", blobOwnerText(entry)));
  tr.appendChild(el("td", "v", blobCreatedText(entry)));
  return tr;
}

/** 表头行：五列标题（复用 kv-table 的灰色单元格调）。 */
function blobTableHead() {
  const tr = el("tr");
  for (const key of ["blobs.colName", "blobs.colKind", "blobs.colSize", "blobs.colOwner", "blobs.colCreated"]) {
    tr.appendChild(el("td", "k", t(key)));
  }
  return tr;
}

/** 「Blob 审计」页签渲染入口（settings-tabs.js 每次切入都会调，AC-2）。 */
export async function renderDrawerBlobs(panel) {
  panel.innerHTML = t("common.divClassDrawerLoadingLoadingDiv");
  let data;
  try {
    const response = await fetch("/api/blobs");
    data = await response.json();
    if (!response.ok) throw new Error(data.error || t("common.readFailed"));
  } catch (error) {
    panel.innerHTML = "";
    panel.appendChild(el("div", "drawer-section", t("blobs.readFailedMessage", { message: error.message })));
    return;
  }
  panel.innerHTML = "";
  const section = el("div", "drawer-section");
  section.appendChild(el("h3", "", t("blobs.title")));
  const entries = Array.isArray(data.entries) ? data.entries : [];
  if (data.truncated) {
    // AC-5：截断时提示只显示前 N 条（后端超出 LIST_MAX_ENTRIES 才会截断）。
    section.appendChild(el("div", "muted", t("blobs.truncatedNotice", { count: entries.length })));
  }
  if (entries.length === 0) {
    // AC-5：空态显示占位文案，不显示空表格。
    section.appendChild(el("div", "muted", t("blobs.empty")));
    panel.appendChild(section);
    return;
  }
  const table = el("table", "kv-table");
  table.appendChild(blobTableHead());
  for (const entry of blobsNewestFirst(entries)) {
    table.appendChild(blobRow(entry));
  }
  section.appendChild(table);
  panel.appendChild(section);
}