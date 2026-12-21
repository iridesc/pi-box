// #327 拆分：报告组——报告面板（主界面第四栏）+ 报告阅读页（/reports）+ 报告组数据与编辑弹窗。

import { REPORT_CACHE_TTL, expandedReportGroups, render, reportGroupsCache, reportItemsCache, selected, setMobilePanel, setSelected } from "../app.js";
import { markdownBlock } from "./conversation-body.js";
import { el, state } from "./snapshot.js";

/** 打开项目的报告面板：和第二栏/第三栏联动，和文件模式同构。 */
export function openProjectReports(project) {
  setSelected({ type: "reports", project });
  setMobilePanel("sessions");
  reportPanelsDirty = true;
  if (!reportGroupsCache[project]) loadReportGroups(project);
  render();
}

let reportsModeMounted = false;

// 报告数据不在快照里，SSE 每帧重绘会把滚动位置和展开状态冲掉；
// 和文件模式一样用 dirty 标记，只有数据/交互变化时才整块重画。
let reportPanelsDirty = true;

/** 报告模式的栏样式：第二栏加宽放列表；文件预览容器（第四栏）正常态本就隐藏。 */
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
    if (sessionsTitle.textContent !== "报告") sessionsTitle.textContent = "报告";
    // 报告模式下这个按钮没有意义；disable + 隐藏，避免误点，退出后 renderSessions 会恢复。
    const createButton = document.getElementById("new-conversation");
    if (createButton) {
      createButton.disabled = true;
      createButton.hidden = true;
    }
  } else {
    const createButton = document.getElementById("new-conversation");
    if (createButton) createButton.hidden = false;
  }
}

export function renderReportsPanels() {
  if (!reportPanelsDirty) return;
  reportPanelsDirty = false;
  const project = selected?.project;
  const listBody = document.getElementById("session-list");
  const view = document.getElementById("view");
  if (!project) return;

  // ── 第二栏：报告组 + 展开后的历次报告 ──
  const entry = reportGroupsCache[project];
  const scrollTop = listBody.scrollTop;
  listBody.replaceChildren();
  if (!entry) {
    listBody.appendChild(el("div", "session-empty", "加载中…"));
  } else if (entry.groups.length === 0) {
    const empty = el("div", "report-empty");
    empty.appendChild(el("div", "report-empty-text", "还没有报告组"));
    const createFirst = el("button", "btn-secondary", "＋ 新建报告组");
    createFirst.type = "button";
    createFirst.onclick = () => openReportGroupEditor({ project });
    empty.appendChild(createFirst);
    listBody.appendChild(empty);
  } else {
    for (const group of entry.groups) {
      const key = `${project}/${group.slug}`;
      const isOpen = expandedReportGroups.has(key);
      const row = el("div", "report-group-row");
      if (isOpen) row.classList.add("open");
      const arrow = el("span", "report-arrow", isOpen ? "▼" : "▶");
      row.appendChild(arrow);
      row.appendChild(el("span", "report-icon", "📊"));
      const main = el("div", "report-main");
      main.appendChild(el("div", "report-name", group.name));
      const sub = el("div", "report-sub");
      const when = group.lastReportAt ? reportTime(group.lastReportAt, true) : "还没有报告";
      sub.textContent = `${group.reportCount} 份 · ${when}`;
      main.appendChild(sub);
      row.appendChild(main);
      if (group.visibility === "public") {
        const badge = el("span", "report-badge public", "公开");
        badge.title = "任何拿到链接的人都能看";
        row.appendChild(badge);
      }
      const settings = el("button", "report-settings-btn", "⚙");
      settings.type = "button";
      settings.title = "报告组设置（名称 / 可见性 / 保留期 / 删除）";
      settings.onclick = (event) => {
        event.stopPropagation();
        openReportGroupEditor({ project, group });
      };
      row.appendChild(settings);
      row.onclick = () => {
        if (isOpen) expandedReportGroups.delete(key);
        else expandedReportGroups.add(key);
        if (!reportItemsCache[key]) loadReportItems(project, group.slug);
        reportPanelsDirty = true;
        render();
      };
      listBody.appendChild(row);

      if (!isOpen) continue;
      const itemEntry = reportItemsCache[key];
      if (!itemEntry) {
        listBody.appendChild(el("div", "report-empty-child", "加载中…"));
        loadReportItems(project, group.slug);
        continue;
      }
      if (itemEntry.reports.length === 0) {
        listBody.appendChild(el("div", "report-empty-child", "这个组还没有报告"));
        continue;
      }
      for (const item of itemEntry.reports.slice(0, 20)) {
        const line = el("div", "report-item-row");
        line.appendChild(el("span", "report-item-time", reportTime(item.createdAt, true)));
        line.appendChild(el("span", "report-item-format", item.format === "html" ? "HTML" : "MD"));
        line.appendChild(el("span", "report-item-open", "↗"));
        line.title = `${item.title} · ${item.agent || "未知来源"}\n在新标签页打开`;
        line.onclick = () => window.open(reportViewUrl(project, group.slug, item.stamp), "_blank", "noopener");
        listBody.appendChild(line);
      }
      if (itemEntry.reports.length > 20) {
        const more = el("div", "report-more", `还有 ${itemEntry.reports.length - 20} 份，在阅读页右侧面板里看全部`);
        listBody.appendChild(more);
      }
    }
  }
  if (entry?.groups?.length) {
    const addRow = el("button", "report-add-row", "＋ 新建报告组");
    addRow.type = "button";
    addRow.onclick = () => openReportGroupEditor({ project });
    listBody.appendChild(addRow);
  }
  listBody.scrollTop = scrollTop;

  // ── 第三栏：引导 / 统计 ──
  // 必须清 class：之前 renderView 可能留下 view-empty（它有 letter-spacing:8px，会继承给正文）。
  view.className = "view-report";
  view.replaceChildren();
  const panel = el("div", "report-guide");
  panel.appendChild(el("h2", "", "报告"));
  panel.appendChild(
    el(
      "p",
      "",
      "点第二栏的报告组可以展开历次报告；点具体报告会在新标签页打开全屏阅读（右下角 ⇅ 可在组内前后翻）。",
    ),
  );
  panel.appendChild(
    el(
      "p",
      "",
      "报告由 agent 通过 report_publish 工具写入。先在 agent 编辑器的「报告组」里勾选，agent 才有写权限。",
    ),
  );
  if (entry?.groups?.length) {
    const totalReports = entry.groups.reduce((sum, group) => sum + group.reportCount, 0);
    const publicCount = entry.groups.filter((group) => group.visibility === "public").length;
    const stats = el("div", "report-guide-stats");
    stats.append(
      el("span", "", `报告组 ${entry.groups.length} 个`),
      el("span", "", `报告 ${totalReports} 份`),
      el("span", "", publicCount ? `其中 ${publicCount} 个组已公开` : "全部私有"),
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
    if (!res.ok) throw new Error(res.status === 404 ? "报告不存在，或这份报告的公开链接已被撤销" : `加载失败（HTTP ${res.status}）`);
    return res.json();
  }
  const query = new URLSearchParams({ project: route.project ?? "", group: route.group ?? "" });
  if (stamp) query.set("stamp", stamp);
  const res = await fetch(`/api/reports/item?${query}`, { headers: { Accept: "application/json" } });
  if (!res.ok) {
    const detail = await res.json().catch(() => ({}));
    throw new Error(detail.error ?? `加载失败（HTTP ${res.status}）`);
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
  fab.title = "切换报告（← →）";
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
    box.append(el("div", "rp-error-title", "打不开这份报告"), el("div", "rp-error-body", message));
    doc.appendChild(box);
    top.innerHTML = "";
    const back = el("a", "rp-back", "← 返回");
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
      const back = el("a", "rp-back", "← 返回");
      back.href = "/";
      back.title = "回到 pi-box";
      top.appendChild(back);
    }
    const crumb = el("span", "rp-crumb");
    crumb.appendChild(el("b", "", group.name));
    crumb.appendChild(document.createTextNode(` · ${reportTime(report.createdAt, true)}`));
    top.appendChild(crumb);
    const metaBits = [report.agent || "未知来源", report.title].filter(Boolean);
    top.appendChild(el("span", "rp-meta", metaBits.join(" · ")));

    const right = el("div", "rp-right");
    if (group.visibility === "public") {
      right.appendChild(el("span", "rp-tag rp-tag-public", "🌐 公开"));
    } else {
      right.appendChild(el("span", "rp-tag", "🔒 私有"));
    }
    if (route.mode !== "public") {
      const act = el("button", "rp-btn", group.visibility === "public" ? "取消公开" : "设为公开");
      act.type = "button";
      act.onclick = () => toggleVisibility(group);
      right.appendChild(act);
    }
    const raw = el("a", "rp-btn", "⬇ 原始");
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
      el("div", "rp-pop-sub", `共 ${total} 份 · 当前第 ${nav.index} 份`),
    );
    pop.appendChild(head);

    const row = el("div", "rp-navrow");
    const navButton = (item, label, arrow) => {
      const button = el("button", "");
      button.type = "button";
      button.disabled = !item;
      button.append(
        el("span", "", `${arrow} ${label}`),
        el("small", "", item ? reportTime(item.createdAt, true) : "没有了"),
      );
      if (item) button.onclick = () => show(item.stamp);
      return button;
    };
    row.append(navButton(nav.newer, "更新", "↑"), navButton(nav.older, "更早", "↓"));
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
        if (!res.ok) throw new Error("列表加载失败");
        items = (await res.json()).reports;
      } else {
        const query = new URLSearchParams({ project: route.project ?? "", group: group.slug });
        const res = await fetch(`/api/reports/items?${query}`, { headers: { Accept: "application/json" } });
        if (!res.ok) throw new Error("列表加载失败");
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
      container.appendChild(el("div", "rp-li", "列表加载失败"));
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
        if (!res.ok) throw new Error(report.error ?? "扫描失败");
      } catch (error) {
        alert(`无法完成敏感信息扫描：${error.message}`);
        return;
      }
      const lines = report.items.length
        ? report.items.map((item) => `· ${item.kind} × ${item.count}（例如 ${item.sample}）`).join("\n")
        : "没有扫描到内网 IP、凭据或私钥。";
      const ok = confirm(
        `把报告组「${group.name}」设为公开？\n\n` +
          `任何拿到链接的人都能查看（无需登录），并且后续新发布的报告会自动公开。\n\n` +
          `敏感信息扫描：\n${lines}\n\n确认这些内容可以对外公开？`,
      );
      if (!ok) return;
    }
    try {
      const res = await fetch("/api/reports/visibility", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ project: route.project, group: group.slug, visibility: target }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? "操作失败");
      payload.group = { ...payload.group, visibility: data.group.visibility, publicSlug: data.group.publicSlug };
      renderReport();
      if (target === "public" && data.group.publicSlug) {
        alert(`已公开。链接：\n${location.origin}/r/${data.group.publicSlug}`);
      }
    } catch (error) {
      alert(`操作失败：${error.message}`);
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
  doc.appendChild(el("div", "rp-loading-text", "加载中…"));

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
    if (!res.ok) throw new Error(data.error ?? "加载失败");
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
    if (!res.ok) throw new Error(data.error ?? "加载失败");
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
  const isCreate = !group;
  const overlay = el("div", "drawer-submodal-backdrop");
  const modal = el("div", "drawer-submodal report-group-modal");
  modal.setAttribute("role", "dialog");
  modal.setAttribute("aria-modal", "true");
  modal.appendChild(el("h3", "", isCreate ? `新建报告组 · ${project}` : `报告组设置 · ${group.name}`));

  const status = el("div", "form-status");

  // 名称
  const nameRow = el("div", "form-row");
  nameRow.appendChild(el("label", "", "名称"));
  const nameInput = document.createElement("input");
  nameInput.type = "text";
  nameInput.maxLength = 120;
  nameInput.value = group?.name ?? "";
  nameInput.placeholder = "例如：每日资产审计";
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
    slugInput.placeholder = "daily-audit（小写字母/数字/短横线，留空则从名称推导）";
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
  retentionRow.appendChild(el("label", "", "保留期（天）"));
  const retentionInput = document.createElement("input");
  retentionInput.type = "number";
  retentionInput.min = "1";
  retentionInput.max = "365";
  retentionInput.value = String(group?.retentionDays ?? 30);
  retentionRow.appendChild(retentionInput);
  modal.appendChild(retentionRow);
  modal.appendChild(el("div", "form-hint", "超过保留期的历史报告会被自动清理；每组最新一份永不删。"));

  // 可见性（仅编辑时）
  if (!isCreate) {
    const visRow = el("div", "report-visibility-row");
    const visLabel = el("div", "report-visibility-state");
    visLabel.textContent = group.visibility === "public" ? "🌐 公开（任何拿到链接的人都能看）" : "🔒 私有（需要登录 pi-box）";
    visRow.appendChild(visLabel);
    const toggle = el("button", "btn-secondary", group.visibility === "public" ? "取消公开" : "设为公开");
    toggle.type = "button";
    toggle.onclick = async () => {
      const target = group.visibility === "public" ? "private" : "public";
      if (target === "public") {
        status.textContent = "正在扫描敏感信息…";
        status.className = "form-status";
        let scan;
        try {
          const res = await fetch(`/api/reports/sensitive?${new URLSearchParams({ project, group: group.slug })}`);
          scan = await res.json();
          if (!res.ok) throw new Error(scan.error ?? "扫描失败");
        } catch (error) {
          status.textContent = `扫描失败：${error.message}`;
          status.className = "form-status error";
          return;
        }
        const lines = scan.items.length
          ? scan.items.map((item) => `· ${item.kind} × ${item.count}（例如 ${item.sample}）`).join("\n")
          : "没有扫描到内网 IP、凭据或私钥。";
        const ok = confirm(
          `把「${group.name}」设为公开？\n\n` +
            "任何拿到链接的人都能查看，无需登录；后续新发布的报告会自动公开。\n\n" +
            `敏感信息扫描：\n${lines}\n\n确认这些内容可以对外公开？`,
        );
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
        if (!res.ok) throw new Error(data.error ?? "操作失败");
        invalidateReportCaches(project);
        overlay.remove();
        render();
        if (target === "public" && data.group.publicSlug) {
          alert(`已公开。链接：\n${location.origin}/r/${data.group.publicSlug}`);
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
      const copy = el("button", "btn-secondary", "复制");
      copy.type = "button";
      copy.onclick = async () => {
        try {
          await navigator.clipboard.writeText(`${location.origin}/r/${group.publicSlug}`);
          copy.textContent = "已复制";
          setTimeout(() => (copy.textContent = "复制"), 1200);
        } catch {
          copy.textContent = "复制失败";
        }
      };
      linkRow.append(link, copy);
      modal.appendChild(linkRow);
    }
  }

  modal.appendChild(status);

  const actions = el("div", "form-actions");
  const cancel = el("button", "btn-secondary", "取消");
  cancel.type = "button";
  cancel.onclick = () => overlay.remove();

  const submit = el("button", "", isCreate ? "创建" : "保存");
  submit.type = "button";
  submit.onclick = async () => {
    const name = nameInput.value.trim();
    if (!name) {
      status.textContent = "名称不能为空";
      status.className = "form-status error";
      return;
    }
    submit.disabled = true;
    status.textContent = "保存中…";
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
        if (!res.ok) throw new Error(data.error ?? "创建失败");
        expandedReportGroups.add(`${project}/${data.group.slug}`);
      } else {
        const res = await fetch(`/api/reports/group?${new URLSearchParams({ project, group: group.slug })}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name, retentionDays: Number(retentionInput.value) }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error ?? "保存失败");
      }
      invalidateReportCaches(project);
      overlay.remove();
      render();
    } catch (error) {
      status.textContent = error.message;
      status.className = "form-status error";
      submit.disabled = false;
    }
  };
  actions.append(cancel, submit);

  if (!isCreate) {
    const remove = el("button", "btn-secondary report-danger", "删除报告组");
    remove.type = "button";
    remove.onclick = async () => {
      const ok = confirm(`删除报告组「${group.name}」及其全部 ${group.reportCount} 份报告？此操作不可恢复。`);
      if (!ok) return;
      try {
        const res = await fetch(`/api/reports/group?${new URLSearchParams({ project, group: group.slug })}`, { method: "DELETE" });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error ?? "删除失败");
        invalidateReportCaches(project);
        expandedReportGroups.delete(`${project}/${group.slug}`);
        overlay.remove();
        render();
      } catch (error) {
        status.textContent = error.message;
        status.className = "form-status error";
      }
    };
    // 危险操作放最左，和「保存」隔开，避免误点
    actions.insertBefore(remove, actions.firstChild);
  }

  modal.appendChild(actions);
  overlay.appendChild(modal);
  overlay.onclick = (event) => {
    if (event.target === overlay) overlay.remove();
  };
  document.body.appendChild(overlay);
  nameInput.focus();
}
