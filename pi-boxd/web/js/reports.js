// #327 拆分：报告组——左栏内联报告树（票 #444）+ 第二栏选中项元信息 + 报告阅读页（/reports）+ 报告组数据与编辑弹窗。

import { REPORT_CACHE_TTL, expandedReportGroups, render, reportGroupsCache, reportItemsCache, selected, setMobilePanel, setSelected, syncNewConversationButton } from "../app.js";
import { markdownBlock } from "./conversation-body.js";
import { appendTreeGuides, treeRowPadding } from "./files.js";
import { el, state } from "./snapshot.js";
import { claimModal, releaseModal } from "./modal-guard.js";
import { uiAlert, uiConfirm } from "./ui-dialog.js";
import { t } from "./i18n.js";

// 展开左栏内联树时的互斥回调（票 #444 返工 F-5）：与 files.js 同形，注册方在 tree.js。
let onTreeExpand = null;
export function setTreeExpandHook(hook) {
  onTreeExpand = hook;
}

// 左栏内联报告树当前是否处于展开态（票 #444：跨刷新记住，同 expandedProjects）。
const REPORT_TREE_STORAGE_KEY = "pi-box.report-tree-expanded.v1";
function loadReportTreeCollapsed() {
  try {
    return localStorage.getItem(REPORT_TREE_STORAGE_KEY) !== "open";
  } catch {
    return true;
  }
}
export let reportTreeCollapsed = loadReportTreeCollapsed();
export function setReportTreeCollapsed(collapsed) {
  reportTreeCollapsed = collapsed;
  try {
    localStorage.setItem(REPORT_TREE_STORAGE_KEY, collapsed ? "closed" : "open");
  } catch {
    // localStorage 可能被浏览器策略禁用；仅保留页面内状态。
  }
}

/** 报告树当前展开的项目（null = 从未展开过；树内联渲染读它，数据不存快照）。 */
export const reportBrowser = { project: null };

/** 第二栏报告元信息面板要用的选中项（选中某份报告时写这里）。 */
export let selectedReport = null;

// 报告数据不在快照里，SSE 每帧重绘会把滚动位置和展开状态冲掉；
// 和文件模式一样用 dirty 标记，只有数据/交互变化时才整块重画。
let reportPanelsDirty = true;

/** 点 `📊 报告` 根行：展开 / 收起左栏内联报告树（票 #444 AC-3）。
 *  展开即进报告面板（= 票前 openProjectReports 的语义：selected 写成 {type:"reports", project}），
 *  收起则把 selected 交回项目行。
 *  票 #444 返工（F-5）：两棵内联树互斥 —— 展开报告树即收起文件树（树展开态只控制
 *  左栏子行；第二栏画哪份元信息由 selected.type 决定）。 */
export function toggleInlineReportTree(project) {
  reportBrowser.project = project;
  setReportTreeCollapsed(!reportTreeCollapsed);
  if (reportTreeCollapsed) {
    // 收起：选中项没了落脚点，清掉；若报告面板正开着就退出回项目行。
    selectedReport = null;
    if (selected?.type === "reports" && selected.project === project) setSelected({ type: "project", project });
  } else {
    // 两棵内联树互斥：展开报告树即收起文件树（onTreeExpand 由 tree.js 注册）。
    onTreeExpand?.();
    if (selected?.type !== "reports" || selected.project !== project) setSelected({ type: "reports", project });
    setMobilePanel("sessions");
    reportPanelsDirty = true;
  }
  if (!reportGroupsCache[project]) loadReportGroups(project);
  for (const key of expandedReportGroups) {
    if (key.startsWith(`${project}/`) && !reportItemsCache[key]) {
      const [proj, slug] = key.split("/");
      loadReportItems(proj, slug);
    }
  }
  render();
}

let reportsModeMounted = false;

/** 报告模式的栏样式（票 #444）：树已内联到左栏，不再改第二栏标题；只切 body 类与新建会话按钮。 */
export function setReportsChrome(on) {
  const sessionsTitle = document.getElementById("sessions-title");
  if (!sessionsTitle) return;
  document.body.classList.toggle("mode-reports", on);
  if (on !== reportsModeMounted) {
    reportsModeMounted = on;
    // 重新进入时第二/三栏 DOM 已不属于报告面板，强制整块重画。
    if (on) reportPanelsDirty = true;
  }
  if (on) {
    // 报告模式下这个按钮没有意义；disable + 隐藏，避免误点，退出后 renderSessions 会恢复。
    // 票 #567 返工 F-1/AC-4：禁用时同步补原因 title（隐藏前悬停也能看到）。
    const createButton = document.getElementById("new-conversation");
    if (createButton) {
      createButton.disabled = true;
      createButton.title = t("reports.cannotCreateConversationsInReportMode");
      createButton.hidden = true;
    }
  } else {
    const createButton = document.getElementById("new-conversation");
    if (createButton) {
      createButton.hidden = false;
      syncNewConversationButton(); // 票 #567 返工 F-1：退出报告模式立刻按同一入口恢复 disabled + title
    }
  }
}

// ─── 左栏内联报告树（票 #444 AC-3） ──────────────────────────────────────────
// 展开：`📊 报告` 行是树根；子项 = 报告组（depth 2），组内报告（depth 3）。
// 左栏只做「报告组 → 报告列表」的精简呈现：⚙ 设置 / 公开徽标保留（悬停显现，见 style.css）。
// 缩进 / 引导线与文件树、Agent 树共用同一套（appendTreeGuides + treeRowPadding），不各做一套。

/** 报告面板（左栏内联报告树 + 第二栏元信息 + 第三栏引导）当前是否在展示。
 *  票 #444 返工（F-4/F-5）：门禁以 selected.type 为准（回到 base 语义）——
 *  只有选中项是当前项目的 reports 时才占第二/第三栏；点助理 / Agent / 会话行立刻退出报告面板。 */
export function reportPanelOpen() {
  if (selected?.type !== "reports" || !reportBrowser.project) return false;
  return selected.project === reportBrowser.project;
}

/** 选中某份报告（第二栏元信息面板据此显示）。 */
function selectReport(project, group, item) {
  selectedReport = { project, group, item };
  // 票 #444：点报告即进入报告面板（不等于双击看报告），否则第二栏元信息不绘制。
  if (selected?.type !== "reports" || selected.project !== project) setSelected({ type: "reports", project });
  setMobilePanel("sessions");
  reportPanelsDirty = true;
  render();
}

/** 在 `📊 报告` 行之后内联渲染报告树（由 tree.js 在 renderTree 时调用）。 */
export function renderReportTreeInline(host, project) {
  const entry = reportGroupsCache[project];
  if (!entry) {
    const row = el("div", "report-empty-child");
    row.style.paddingLeft = `${treeRowPadding(2)}px`;
    row.textContent = t("common.loading");
    host.appendChild(row);
    return;
  }
  if (entry.groups.length === 0) {
    const add = el("button", "report-add-row", t("reports.newReportGroup"));
    add.type = "button";
    add.onclick = (event) => {
      event.stopPropagation();
      openReportGroupEditor({ project });
    };
    host.appendChild(add);
    return;
  }
  for (const group of entry.groups) {
    const key = `${project}/${group.slug}`;
    const isOpen = expandedReportGroups.has(key);
    const row = el("div", "report-group-row");
    row.style.paddingLeft = `${treeRowPadding(2)}px`;
    appendTreeGuides(row, 2);
    if (isOpen) row.classList.add("open");
    row.appendChild(el("span", "report-arrow", isOpen ? "▼" : "▶"));
    row.appendChild(el("span", "report-icon", "📊"));
    const main = el("div", "report-main");
    main.appendChild(el("div", "report-name", group.name));
    const sub = el("div", "report-sub");
    const when = group.lastReportAt ? reportTime(group.lastReportAt, true) : t("reports.noReportsYet");
    sub.textContent = t("reports.countReportsWhen", { count: group.reportCount, when: when });
    main.appendChild(sub);
    row.appendChild(main);
    if (group.visibility === "public") {
      const badge = el("span", "report-badge public", t("reports.public"));
      badge.title = t("reports.anyoneWithTheLinkCanView");
      row.appendChild(badge);
    }
    const settings = el("button", "report-settings-btn", "⚙");
    settings.type = "button";
    settings.title = t("reports.reportGroupSettingsNameVisibilityRetention");
    settings.onclick = (event) => {
      event.stopPropagation();
      openReportGroupEditor({ project, group });
    };
    row.appendChild(settings);
    row.onclick = (event) => {
      if (event?.target?.closest?.("button, a, input")) return;
      if (isOpen) expandedReportGroups.delete(key);
      else expandedReportGroups.add(key);
      if (!reportItemsCache[key]) loadReportItems(project, group.slug);
      reportPanelsDirty = true;
      render();
    };
    host.appendChild(row);

    if (!isOpen) continue;
    const itemEntry = reportItemsCache[key];
    if (!itemEntry) {
      const loading = el("div", "report-empty-child", t("common.loading"));
      loading.style.paddingLeft = `${treeRowPadding(3)}px`;
      host.appendChild(loading);
      loadReportItems(project, group.slug);
      continue;
    }
    if (itemEntry.reports.length === 0) {
      const empty = el("div", "report-empty-child", t("reports.thisGroupHasNoReportsYet"));
      empty.style.paddingLeft = `${treeRowPadding(3)}px`;
      host.appendChild(empty);
      continue;
    }
    for (const item of itemEntry.reports.slice(0, 20)) {
      const line = el("div", "report-item-row");
      line.style.paddingLeft = `${treeRowPadding(3)}px`;
      appendTreeGuides(line, 3);
      line.appendChild(el("span", "report-item-time", reportTime(item.createdAt, true)));
      line.appendChild(el("span", "report-item-format", item.format === "html" ? "HTML" : "MD"));
      line.appendChild(el("span", "report-item-open", "↗"));
      line.title = t("reports.titleAgentClickToViewMetadata", { title: item.title, agent: item.agent || t("reports.unknownSource") });
      const isSel = selectedReport?.project === project && selectedReport?.group?.slug === group.slug
        && selectedReport?.item?.stamp === item.stamp;
      if (isSel) line.classList.add("selected");
      line.onclick = (event) => {
        event.stopPropagation();
        selectReport(project, group, item);
      };
      line.ondblclick = (event) => {
        event.stopPropagation();
        window.open(reportViewUrl(project, group.slug, item.stamp), "_blank", "noopener");
      };
      host.appendChild(line);
    }
    if (itemEntry.reports.length > 20) {
      const more = el("div", "report-more", t("reports.countMoreSeeThemAllIn", { count: itemEntry.reports.length - 20 }));
      more.style.paddingLeft = `${treeRowPadding(3)}px`;
      host.appendChild(more);
    }
  }
  const addRow = el("button", "report-add-row", t("reports.newReportGroup"));
  addRow.type = "button";
  addRow.onclick = (event) => {
    event.stopPropagation();
    openReportGroupEditor({ project });
  };
  host.appendChild(addRow);
}

/** 第二栏：选中报告的元信息面板（票 #444 AC-4）。 */
function renderReportMetaPanel(listBody, project) {
  listBody.replaceChildren();
  const sel = selectedReport;
  if (!sel || sel.project !== project) {
    const empty = el("div", "item-meta-panel report-meta-panel");
    empty.appendChild(el("div", "item-meta-empty", t("reports.clickAReportInTheReports")));
    listBody.appendChild(empty);
    return;
  }
  const { group, item } = sel;
  const panel = el("div", "item-meta-panel report-meta-panel");
  panel.appendChild(el("h3", "item-meta-title", item.title || item.stamp));
  const dl = el("dl", "item-meta-list");
  const rows = [
    [t("common.name"), item.title || item.stamp],
    [t("common.reportGroups"), group.name],
    [t("reports.time"), reportTime(item.createdAt, true) || "—"],
    [t("reports.format"), item.format === "html" ? "HTML" : "MD"],
    [t("reports.publisher"), item.agent || t("reports.unknownSource")],
    [t("reports.reports"), t("reports.countReports", { count: group.reportCount })],
  ];
  for (const [label, value] of rows) {
    const line = el("div", "item-meta-row");
    line.append(el("dt", "item-meta-key", label), el("dd", "item-meta-val", String(value ?? "—")));
    dl.appendChild(line);
  }
  panel.appendChild(dl);
  const actions = el("div", "item-meta-actions");
  const open = el("a", "panel-link", t("reports.openReport"));
  open.href = reportViewUrl(project, group.slug, item.stamp);
  open.target = "_blank";
  open.rel = "noopener noreferrer";
  actions.appendChild(open);
  const settings = el("button", "btn-secondary", t("reports.reportGroupSettings"));
  settings.type = "button";
  settings.onclick = () => openReportGroupEditor({ project, group });
  actions.appendChild(settings);
  panel.appendChild(actions);
  listBody.appendChild(panel);
}

export function renderReportsPanels() {
  // 报告面板已经退出：只剩脏标记（loadReportGroups / loadReportItems 完成时置位）→ 不碰其他模式的栏。
  if (!reportPanelOpen()) {
    reportPanelsDirty = false;
    return;
  }
  reportPanelsDirty = false;
  const project = reportBrowser.project;
  // 换项目（换报告树）：上一份选中报告不再属于当前项目 → 归零，否则渲染会被旧选中项挡住。
  if (selectedReport && selectedReport.project !== project) selectedReport = null;
  const listBody = document.getElementById("session-list");
  const view = document.getElementById("view");

  // ── 第二栏：选中报告元信息（票 #444 AC-4；文件树 / 报告列表已内联到左栏） ──
  renderReportMetaPanel(listBody, project);

  // ── 第三栏：引导 / 统计 ──
  // 必须清 class：之前 renderView 可能留下 view-empty（它有 letter-spacing:8px，会继承给正文）。
  view.className = "view-report";
  view.replaceChildren();
  const entry = reportGroupsCache[project];
  const panel = el("div", "report-guide");
  panel.appendChild(el("h2", "", t("reports.reports2")));
  panel.appendChild(
    el(
      "p",
      "",
      t("reports.expandTheReportsTreeInThe"),
    ),
  );
  panel.appendChild(
    el(
      "p",
      "",
      t("reports.reportsAreWrittenByAgentsThrough"),
    ),
  );
  if (entry?.groups?.length) {
    const totalReports = entry.groups.reduce((sum, group) => sum + group.reportCount, 0);
    const publicCount = entry.groups.filter((group) => group.visibility === "public").length;
    const stats = el("div", "report-guide-stats");
    stats.append(
      el("span", "", t("reports.countReportGroups", { count: entry.groups.length })),
      el("span", "", t("reports.countReports2", { count: totalReports })),
      el("span", "", publicCount ? t("reports.countOfThemArePublic", { count: publicCount }) : t("reports.allPrivate")),
    );
    panel.appendChild(stats);
  }
  view.appendChild(panel);
}

export function parseReportRoute() {
  const path = location.pathname;
  const params = new URLSearchParams(location.search);
  if (path === "/reports" || path.startsWith("/reports/")) {
    return {
      mode: "internal",
      project: params.get("project"),
      group: params.get("group"),
      stamp: params.get("stamp"),
    };
  }
  const matched = /^\/r\/([0-9a-f]{16,64})(?:\/(\d{8}-\d{6}(?:-\d+)?))?\/?$/.exec(path);
  if (matched) return { mode: "public", publicSlug: matched[1], stamp: matched[2] ?? null };
  return null;
}

/** 把 Date/ISO 时间格式化成 11-12 14:00 这种阅读友好的形式。 */
function reportTime(value, withYear = false) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const pad = (n) => String(n).padStart(2, "0");
  const head = withYear ? `${date.getFullYear()}-` : "";
  return `${head}${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

async function fetchReportPayload(route, stamp) {
  if (route.mode === "public") {
    const base = `/r/${route.publicSlug}${stamp ? `/${stamp}` : ""}`;
    const res = await fetch(`${base}/data`, { headers: { Accept: "application/json" } });
    if (!res.ok) throw new Error(res.status === 404 ? t("reports.theReportDoesNotExistOr") : t("reports.loadFailedHttpStatus", { status: res.status }));
    return res.json();
  }
  const query = new URLSearchParams({ project: route.project ?? "", group: route.group ?? "" });
  if (stamp) query.set("stamp", stamp);
  const res = await fetch(`/api/reports/item?${query}`, { headers: { Accept: "application/json" } });
  if (!res.ok) {
    const detail = await res.json().catch(() => ({}));
    throw new Error(detail.error ?? t("reports.loadFailedHttpStatus", { status: res.status }));
  }
  return res.json();
}

export function bootReportView(route) {
  document.body.classList.add("mode-report-view");
  document.body.innerHTML = "";

  const shell = el("div", "rp-shell");
  const top = el("div", "rp-top");
  const wrap = el("div", "rp-wrap");
  const doc = el("div", "rp-doc");
  wrap.appendChild(doc);
  const pop = el("div", "rp-pop");
  const fab = el("button", "rp-fab");
  fab.type = "button";
  fab.title = t("reports.switchReport");
  fab.textContent = "⇅";
  shell.append(top, wrap, pop, fab);
  document.body.appendChild(shell);

  let payload = null;
  let pickerOpen = false;
  const prefetch = new Map();

  const currentStamp = () => payload?.report?.stamp ?? null;

  const closePicker = () => {
    pickerOpen = false;
    pop.classList.remove("on");
  };
  const openPicker = () => {
    pickerOpen = true;
    pop.classList.add("on");
    // 32 份报告时当前项可能在列表中部：打开就滚到它，否则等于没列表。
    requestAnimationFrame(() => {
      const current = pop.querySelector(".rp-li.cur");
      if (current) current.scrollIntoView({ block: "center" });
    });
  };

  /** 切换报告：当前标签内换内容（不新开标签），URL 跟着改，滚动回顶部。 */
  async function show(stamp) {
    if (!stamp || stamp === currentStamp()) return;
    closePicker();
    doc.classList.add("rp-loading");
    try {
      const next = await fetchReportPayload(route, stamp);
      payload = next;
      renderReport();
      syncUrl(stamp);
      wrap.scrollTop = 0;
    } catch (error) {
      renderError(error.message);
    } finally {
      doc.classList.remove("rp-loading");
    }
  }

  function syncUrl(stamp) {
    if (route.mode === "public") {
      const next = `/r/${route.publicSlug}/${stamp}`;
      if (location.pathname !== next) history.replaceState(null, "", next);
      return;
    }
    const query = new URLSearchParams({ project: route.project ?? "", group: route.group ?? "", stamp });
    history.replaceState(null, "", `/reports?${query}`);
  }

  function renderError(message) {
    doc.innerHTML = "";
    const box = el("div", "rp-error");
    box.append(el("div", "rp-error-title", t("reports.cannotOpenThisReport")), el("div", "rp-error-body", message));
    doc.appendChild(box);
    top.innerHTML = "";
    const back = el("a", "rp-back", t("reports.back"));
    back.href = "/";
    top.appendChild(back);
    pop.innerHTML = "";
    fab.hidden = true;
  }

  function renderReport() {
    const { group, report, nav } = payload;
    // ── 顶部 bar ──
    top.innerHTML = "";
    if (route.mode !== "public") {
      const back = el("a", "rp-back", t("reports.back"));
      back.href = "/";
      back.title = t("reports.backToPiBox");
      top.appendChild(back);
    }
    const crumb = el("span", "rp-crumb");
    crumb.appendChild(el("b", "", group.name));
    crumb.appendChild(document.createTextNode(` · ${reportTime(report.createdAt, true)}`));
    top.appendChild(crumb);
    const metaBits = [report.agent || t("reports.unknownSource"), report.title].filter(Boolean);
    top.appendChild(el("span", "rp-meta", metaBits.join(" · ")));

    const right = el("div", "rp-right");
    if (group.visibility === "public") {
      right.appendChild(el("span", "rp-tag rp-tag-public", t("reports.public2")));
    } else {
      right.appendChild(el("span", "rp-tag", t("reports.private")));
    }
    if (route.mode !== "public") {
      const act = el("button", "rp-btn", group.visibility === "public" ? t("reports.unpublish") : t("reports.makePublic"));
      act.type = "button";
      act.onclick = () => toggleVisibility(group);
      right.appendChild(act);
    }
    const raw = el("a", "rp-btn", t("reports.raw"));
    raw.href = route.mode === "public"
      ? `/r/${route.publicSlug}/${report.stamp}/content`
      : `/api/reports/content?${new URLSearchParams({ project: route.project ?? "", group: group.slug, stamp: report.stamp })}`;
    raw.download = `${group.slug}-${report.stamp}.${report.format}`;
    right.appendChild(raw);
    top.appendChild(right);

    // ── 正文 ──
    doc.innerHTML = "";
    if (report.format === "html") {
      // sandbox 里没有 allow-same-origin：报告脚本拿不到 cookie / API。
      const frame = document.createElement("iframe");
      frame.className = "rp-html";
      frame.setAttribute("sandbox", "allow-scripts");
      frame.setAttribute("referrerpolicy", "no-referrer");
      frame.srcdoc = report.content;
      doc.appendChild(frame);
      wrap.classList.add("rp-wrap-html");
      // HTML 报告要撑满（自带布局），此时右下角 FAB 会挡住表格末列，降低存在感
      document.body.classList.add("rp-html-mode");
    } else {
      wrap.classList.remove("rp-wrap-html");
      document.body.classList.remove("rp-html-mode");
      doc.appendChild(markdownBlock(report.content));
    }

    // ── 右下角 FAB + 面板 ──
    const total = nav.total;
    fab.hidden = total <= 1;
    fab.innerHTML = "";
    fab.appendChild(document.createTextNode("⇅"));
    if (total > 1) fab.appendChild(el("span", "cnt", `${nav.index}/${total}`));
    fab.onclick = (event) => {
      event.stopPropagation();
      if (pickerOpen) closePicker();
      else openPicker();
    };

    pop.innerHTML = "";
    const head = el("div", "rp-pop-head");
    head.append(
      el("div", "rp-pop-title", group.name),
      el("div", "rp-pop-sub", t("reports.totalTotalCurrentlyIndex", { total: total, index: nav.index })),
    );
    pop.appendChild(head);

    const row = el("div", "rp-navrow");
    const navButton = (item, label, arrow) => {
      const button = el("button", "");
      button.type = "button";
      button.disabled = !item;
      // 票 #567 返工 F-3/AC-4：禁用时补 title 说明原因（按钮内“没有了”是视觉提示）。
      button.title = item ? "" : (label === t("reports.update") ? t("reports.noNewerReports") : t("reports.noEarlierRecords"));
      button.append(
        el("span", "", `${arrow} ${label}`),
        el("small", "", item ? reportTime(item.createdAt, true) : t("reports.nothingMore")),
      );
      if (item) button.onclick = () => show(item.stamp);
      return button;
    };
    row.append(navButton(nav.newer, t("reports.update"), "↑"), navButton(nav.older, t("common.earlier"), "↓"));
    pop.appendChild(row);

    // 面板里的完整列表（需要完整的报告清单，用当前 payload 的邻居不够，所以按需拉一次）
    const list = el("div", "rp-list");
    list.id = "rp-list";
    pop.appendChild(list);
    loadReportList(list, group, report.stamp);

    // 预取相邻两份：翻页时零等待
    prefetchNeighbors(nav);
  }

  function prefetchNeighbors(nav) {
    for (const item of [nav.older, nav.newer]) {
      if (!item || prefetch.has(item.stamp)) continue;
      prefetch.set(item.stamp, fetchReportPayload(route, item.stamp).catch(() => null));
    }
  }

  async function loadReportList(container, group, activeStamp) {
    container.innerHTML = "";
    try {
      let items;
      if (route.mode === "public") {
        // 公开页只有组信息+最新一份，完整列表要额外拉一次（同一组的最新 payload 自带 nav.total）
        const res = await fetch(`/r/${route.publicSlug}/list`, { headers: { Accept: "application/json" } });
        if (!res.ok) throw new Error(t("reports.failedToLoadTheList"));
        items = (await res.json()).reports;
      } else {
        const query = new URLSearchParams({ project: route.project ?? "", group: group.slug });
        const res = await fetch(`/api/reports/items?${query}`, { headers: { Accept: "application/json" } });
        if (!res.ok) throw new Error(t("reports.failedToLoadTheList"));
        items = (await res.json()).reports;
      }
      container.innerHTML = "";
      for (const item of items) {
        const line = el("div", `rp-li${item.stamp === activeStamp ? " cur" : ""}`);
        line.append(
          el("span", "dot", ""),
          el("span", "", reportTime(item.createdAt, true)),
          el("span", "d", item.format === "html" ? "HTML" : "MD"),
        );
        line.onclick = () => show(item.stamp);
        container.appendChild(line);
      }
    } catch {
      container.innerHTML = "";
      container.appendChild(el("div", "rp-li", t("reports.failedToLoadTheList")));
    }
  }

  async function toggleVisibility(group) {
    if (route.mode === "public") return;
    const target = group.visibility === "public" ? "private" : "public";
    if (target === "public") {
      // 转公开前必须先看敏感扫描结果：内网 IP / 凭据一旦公开就收不回来。
      let report;
      try {
        const res = await fetch(`/api/reports/sensitive?${new URLSearchParams({ project: route.project ?? "", group: group.slug })}`);
        report = await res.json();
        if (!res.ok) throw new Error(report.error ?? t("reports.scanFailed"));
      } catch (error) {
        // 票 #751 AC-3：扫描失败 / 已公开链接等一次性结果走 uiAlert（链接文本可选可复制）。
        await uiAlert({ message: t("reports.cannotCompleteTheSensitiveInformationScan", { message: error.message }) });
        return;
      }
      const lines = report.items.length
        ? report.items.map((item) => t("reports.kindCountEGSample", { kind: item.kind, count: item.count, sample: item.sample })).join("\n")
        : t("reports.noInternalIpsCredentialsOrPrivate");
      // 票 #733 AC-4：整段确认文案是单个字典条目（插值），不用拼接拼句子。
      // 票 #750 AC-5：扫描结果逐行展示（pre-line），转公开属危险操作（danger）。
      const ok = await uiConfirm({ message: t("reports.makeGroupPublicConfirm", { name: group.name, lines: lines }), danger: true });
      if (!ok) return;
    }
    try {
      const res = await fetch("/api/reports/visibility", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ project: route.project, group: group.slug, visibility: target }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? t("common.operationFailed"));
      payload.group = { ...payload.group, visibility: data.group.visibility, publicSlug: data.group.publicSlug };
      renderReport();
      if (target === "public" && data.group.publicSlug) {
        await uiAlert({ message: t("reports.publishedLink", { url: `${location.origin}/r/${data.group.publicSlug}` }) });
      }
    } catch (error) {
      await uiAlert({ message: t("reports.operationFailedMessage", { message: error.message }) });
    }
  }

  // 点面板外部关闭
  document.addEventListener("click", (event) => {
    if (!pickerOpen) return;
    if (pop.contains(event.target) || fab.contains(event.target)) return;
    closePicker();
  });
  // 快捷键：← → 切报告，Esc 关面板 / 返回
  document.addEventListener("keydown", (event) => {
    if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) return;
    if (event.key === "Escape") {
      if (pickerOpen) closePicker();
      else if (route.mode !== "public") location.href = "/";
      return;
    }
    if (!payload) return;
    if (event.key === "ArrowLeft" && payload.nav.older) {
      event.preventDefault();
      show(payload.nav.older.stamp);
    } else if (event.key === "ArrowRight" && payload.nav.newer) {
      event.preventDefault();
      show(payload.nav.newer.stamp);
    }
  });

  doc.innerHTML = "";
  doc.appendChild(el("div", "rp-loading-text", t("common.loading")));

  fetchReportPayload(route, route.stamp)
    .then((data) => {
      payload = data;
      renderReport();
      if (!route.stamp) syncUrl(data.report.stamp);
      document.title = `${data.group.name} · ${data.report.title} · pi-box`;
    })
    .catch((error) => renderError(error.message));
}

function reportViewUrl(project, group, stamp) {
  const query = new URLSearchParams({ project, group });
  if (stamp) query.set("stamp", stamp);
  return `/reports?${query}`;
}

const reportGroupPending = new Set();

const reportItemsPending = new Set();

/** 拉某个项目的报告组列表。失败也写缓存（空列表），避免每帧都重试。 */
async function loadReportGroups(project) {
  if (reportGroupPending.has(project)) return;
  reportGroupPending.add(project);
  try {
    const res = await fetch(`/api/reports/groups?${new URLSearchParams({ project })}`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error ?? t("common.loadFailed"));
    reportGroupsCache[project] = { at: Date.now(), groups: data.groups ?? [] };
  } catch {
    reportGroupsCache[project] = { at: Date.now(), groups: [] };
  } finally {
    reportGroupPending.delete(project);
    reportPanelsDirty = true;
    render();
  }
}

/** 拉某个报告组内的报告清单。 */
async function loadReportItems(project, group) {
  const key = `${project}/${group}`;
  if (reportItemsPending.has(key)) return;
  reportItemsPending.add(key);
  try {
    const res = await fetch(`/api/reports/items?${new URLSearchParams({ project, group })}`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error ?? t("common.loadFailed"));
    reportItemsCache[key] = { at: Date.now(), reports: data.reports ?? [] };
  } catch {
    reportItemsCache[key] = { at: Date.now(), reports: [] };
  } finally {
    reportItemsPending.delete(key);
    reportPanelsDirty = true;
    render();
  }
}

/** 报告数据不进快照，所以靠 TTL 自己刷新（agent 刚发完报告时能很快看到）。 */
export function refreshReportCachesIfStale() {
  const now = Date.now();
  for (const project of state?.projects ?? []) {
    const entry = reportGroupsCache[project];
    if (!entry) continue;
    if (now - entry.at > REPORT_CACHE_TTL) {
      reportPanelsDirty = true;
      loadReportGroups(project);
    }
  }
  for (const key of expandedReportGroups) {
    const entry = reportItemsCache[key];
    if (!entry) continue;
    if (now - entry.at > REPORT_CACHE_TTL) {
      const [project, group] = key.split("/");
      loadReportItems(project, group);
    }
  }
}

function invalidateReportCaches(project) {
  if (project) delete reportGroupsCache[project];
  for (const key of Object.keys(reportItemsCache)) {
    if (!project || key.startsWith(`${project}/`)) delete reportItemsCache[key];
  }
  reportPanelsDirty = true;
}

/**
 * 报告组设置面板（新建 / 编辑两种形态）。
 * 可见性切换是唯一需要二次确认的操作：转公开前先跑敏感扫描并逐项展示。
 */
function openReportGroupEditor({ project, group = null }) {
  // 票 #473（AC-1）：同一入口（同组 / 新建）已打开时忽略重复点击。
  const key = `report-group:${project}:${group?.name ?? "new"}`;
  if (!claimModal(key)) return;
  const isCreate = !group;
  const overlay = el("div", "drawer-submodal-backdrop");
  const modal = el("div", "drawer-submodal report-group-modal");
  modal.setAttribute("role", "dialog");
  modal.setAttribute("aria-modal", "true");
  modal.appendChild(el("h3", "", isCreate ? t("reports.newReportGroupProject", { project: project }) : t("reports.reportGroupSettingsName", { name: group.name })));

  const status = el("div", "form-status");

  // 名称
  const nameRow = el("div", "form-row");
  nameRow.appendChild(el("label", "", t("common.name")));
  const nameInput = document.createElement("input");
  nameInput.type = "text";
  nameInput.maxLength = 120;
  nameInput.value = group?.name ?? "";
  nameInput.placeholder = t("reports.eGDailyAssetAudit");
  nameRow.appendChild(nameInput);
  modal.appendChild(nameRow);

  // slug（只在创建时可填；创建后它是目录名和 URL 段，不可改）
  let slugInput = null;
  if (isCreate) {
    const slugRow = el("div", "form-row");
    slugRow.appendChild(el("label", "", "slug"));
    slugInput = document.createElement("input");
    slugInput.type = "text";
    slugInput.maxLength = 41;
    slugInput.placeholder = t("reports.dailyAuditLowercaseLettersDigitsDashes");
    slugRow.appendChild(slugInput);
    modal.appendChild(slugRow);
  } else {
    const slugRow = el("div", "form-row");
    slugRow.appendChild(el("label", "", "slug"));
    slugRow.appendChild(el("div", "report-slug-readonly", group.slug));
    modal.appendChild(slugRow);
  }

  // 保留期
  const retentionRow = el("div", "form-row");
  retentionRow.appendChild(el("label", "", t("reports.retentionDays")));
  const retentionInput = document.createElement("input");
  retentionInput.type = "number";
  retentionInput.min = "1";
  retentionInput.max = "365";
  retentionInput.value = String(group?.retentionDays ?? 30);
  retentionRow.appendChild(retentionInput);
  modal.appendChild(retentionRow);
  modal.appendChild(el("div", "form-hint", t("reports.historicalReportsPastTheRetentionPeriod")));

  // 可见性（仅编辑时）
  if (!isCreate) {
    const visRow = el("div", "report-visibility-row");
    const visLabel = el("div", "report-visibility-state");
    visLabel.textContent = group.visibility === "public" ? t("reports.publicAnyoneWithTheLinkCan") : t("reports.privatePiBoxLoginRequired");
    visRow.appendChild(visLabel);
    const toggle = el("button", "btn-secondary", group.visibility === "public" ? t("reports.unpublish") : t("reports.makePublic"));
    toggle.type = "button";
    toggle.onclick = async () => {
      const target = group.visibility === "public" ? "private" : "public";
      if (target === "public") {
        status.textContent = t("reports.scanningForSensitiveInformation");
        status.className = "form-status";
        let scan;
        try {
          const res = await fetch(`/api/reports/sensitive?${new URLSearchParams({ project, group: group.slug })}`);
          scan = await res.json();
          if (!res.ok) throw new Error(scan.error ?? t("reports.scanFailed"));
        } catch (error) {
          status.textContent = t("reports.scanFailedMessage", { message: error.message });
          status.className = "form-status error";
          return;
        }
        const lines = scan.items.length
          ? scan.items.map((item) => t("reports.kindCountEGSample", { kind: item.kind, count: item.count, sample: item.sample })).join("\n")
          : t("reports.noInternalIpsCredentialsOrPrivate");
        // 票 #733 AC-4：整段确认文案是单个字典条目（插值），不用拼接拼句子。
        // 票 #750 AC-5：扫描结果逐行展示（pre-line），转公开属危险操作（danger）。
        const ok = await uiConfirm({ message: t("reports.makePublicConfirm", { name: group.name, lines: lines }), danger: true });
        if (!ok) {
          status.textContent = "";
          return;
        }
      }
      try {
        const res = await fetch("/api/reports/visibility", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ project, group: group.slug, visibility: target }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error ?? t("common.operationFailed"));
        invalidateReportCaches(project);
        close();
        render();
        if (target === "public" && data.group.publicSlug) {
          await uiAlert({ message: t("reports.publishedLink", { url: `${location.origin}/r/${data.group.publicSlug}` }) });
        }
      } catch (error) {
        status.textContent = error.message;
        status.className = "form-status error";
      }
    };
    visRow.appendChild(toggle);
    modal.appendChild(visRow);
    if (group.visibility === "public" && group.publicSlug) {
      const linkRow = el("div", "report-public-link");
      const link = el("code", "", `${location.origin}/r/${group.publicSlug}`);
      const copy = el("button", "btn-secondary", t("common.copy"));
      copy.type = "button";
      copy.onclick = async () => {
        try {
          await navigator.clipboard.writeText(`${location.origin}/r/${group.publicSlug}`);
          copy.textContent = t("common.copied2");
          setTimeout(() => (copy.textContent = t("common.copy")), 1200);
        } catch {
          copy.textContent = t("reports.copyFailed");
        }
      };
      linkRow.append(link, copy);
      modal.appendChild(linkRow);
    }
  }

  modal.appendChild(status);

  const actions = el("div", "form-actions");
  // 所有关闭路径（取消 / 遮罩 / 保存或删除成功）统一走 close，确保释放防重入口。
  const close = () => { releaseModal(key); overlay.remove(); };
  const cancel = el("button", "btn-secondary", t("common.cancel"));
  cancel.type = "button";
  cancel.onclick = close;

  const submit = el("button", "", isCreate ? t("reports.create") : t("common.save"));
  submit.type = "button";
  submit.onclick = async () => {
    const name = nameInput.value.trim();
    if (!name) {
      status.textContent = t("common.nameCannotBeEmpty");
      status.className = "form-status error";
      return;
    }
    submit.disabled = true;
    status.textContent = t("common.saving2");
    status.className = "form-status";
    try {
      if (isCreate) {
        const payload = { project, name, retentionDays: Number(retentionInput.value) };
        const slug = slugInput?.value.trim();
        if (slug) payload.slug = slug;
        const res = await fetch("/api/reports/groups", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error ?? t("common.createFailed"));
        expandedReportGroups.add(`${project}/${data.group.slug}`);
      } else {
        const res = await fetch(`/api/reports/group?${new URLSearchParams({ project, group: group.slug })}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name, retentionDays: Number(retentionInput.value) }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error ?? t("common.saveFailed"));
      }
      invalidateReportCaches(project);
      close();
      render();
    } catch (error) {
      status.textContent = error.message;
      status.className = "form-status error";
      submit.disabled = false;
    }
  };
  actions.append(cancel, submit);

  if (!isCreate) {
    const remove = el("button", "btn-secondary report-danger", t("reports.deleteReportGroup"));
    remove.type = "button";
    remove.onclick = async () => {
      const ok = await uiConfirm({ message: t("reports.deleteReportGroupNameAndAll", { name: group.name, count: group.reportCount }), danger: true });
      if (!ok) return;
      // 票 #473（AC-3）：删除请求在途期间 disable + 文案变化。
      remove.disabled = true;
      remove.textContent = t("common.deleting");
      try {
        const res = await fetch(`/api/reports/group?${new URLSearchParams({ project, group: group.slug })}`, { method: "DELETE" });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error ?? t("common.deleteFailed"));
        invalidateReportCaches(project);
        expandedReportGroups.delete(`${project}/${group.slug}`);
        close();
        render();
      } catch (error) {
        status.textContent = error.message;
        status.className = "form-status error";
        remove.disabled = false;
        remove.textContent = t("reports.deleteReportGroup");
      }
    };
    // 危险操作放最左，和「保存」隔开，避免误点
    actions.insertBefore(remove, actions.firstChild);
  }

  modal.appendChild(actions);
  overlay.appendChild(modal);
  overlay.onclick = (event) => {
    if (event.target === overlay) close();
  };
  document.body.appendChild(overlay);
  nameInput.focus();
}
