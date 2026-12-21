// #327 拆分：文件浏览与预览——第二栏文件树 / 第四栏预览、上传（含拖拽）。
// 从 web/app.js 原样搬出（票 #327 纯搬家），逻辑不变。

import { formatDateTime, render, selected, setMobilePanel, setSelected } from "../app.js";
import { markdownBlock } from "./conversation-body.js";
import { formatBytes } from "./settings.js";
import { el } from "./snapshot.js";

// ─── 项目文件浏览（第二栏：文件树 / 第四栏：预览） ─────────────────────────
// 方案 B：文件模式下第三栏（对话）让位，预览占据最右侧整块。
const FILE_ICONS = {
  md: "📝", markdown: "📝", mdx: "📝", txt: "📄", log: "📜", csv: "🧮", tsv: "🧮",
  json: "🧾", jsonc: "🧾", yaml: "🧾", yml: "🧾", toml: "🧾", ini: "🧾", conf: "🧾", cfg: "🧾",
  js: "🟨", mjs: "🟨", cjs: "🟨", jsx: "🟨", ts: "🟦", tsx: "🟦", vue: "🟩",
  py: "🐍", go: "🐹", rs: "🦀", java: "☕", kt: "🟣", rb: "💎", php: "🐘",
  c: "🔵", h: "🔵", cc: "🔵", cpp: "🔵", hpp: "🔵", cs: "🟪",
  sh: "🐚", bash: "🐚", zsh: "🐚", fish: "🐚", ps1: "🐚", sql: "🗄",
  html: "🌐", htm: "🌐", xml: "🌐", svg: "🖼", css: "🎨", scss: "🎨", less: "🎨",
  png: "🖼", jpg: "🖼", jpeg: "🖼", gif: "🖼", webp: "🖼", bmp: "🖼", ico: "🖼", avif: "🖼",
  pdf: "📕", zip: "🗜", gz: "🗜", tgz: "🗜", tar: "🗜", "7z": "🗜", rar: "🗜",
  mp3: "🎵", wav: "🎵", ogg: "🎵", m4a: "🎵", flac: "🎵",
  mp4: "🎬", webm: "🎬", mov: "🎬", mkv: "🎬",
  lock: "🔒", env: "🔑", wasm: "⚙", proto: "🧩", diff: "🧩", patch: "🧩",
};

const MARKDOWN_RE = /\.(md|markdown|mdx)$/i;

const HIGHLIGHT_MAX_CHARS = 400 * 1024;

// { project, dirs: Map<rel, {items, loaded, loading, error, truncated}>, expanded: Set,
//   currentDir, selected, preview, previewError, previewLoading, markdownSource, notice }
export let fileBrowser = null;

// 文件面板当前是否「已经占着」第二/第四栏。退出文件模式时会被其它渲染函数覆盖，
// 再次进入必须强制重画一次，否则 dirty 标记为 false 会导致面板空白。
let filesModeMounted = false;

function fileIcon(item) {
  if (item.type === "dir") return item.link ? "🔗" : "📁";
  const name = item.name.toLowerCase();
  if (name === "dockerfile") return "🐳";
  if (name === "makefile") return "🔨";
  if (name === ".env" || name.startsWith(".env.")) return "🔑";
  const ext = name.includes(".") ? name.slice(name.lastIndexOf(".") + 1) : "";
  return FILE_ICONS[ext] ?? "📄";
}

function filesApi(name, params) {
  return `/api/files/${name}?${new URLSearchParams(params).toString()}`;
}

function rawFileUrl(project, path, download = false) {
  const params = { project, path };
  if (download) params.download = "1";
  return `/api/files/raw?${new URLSearchParams(params).toString()}`;
}

function parentDirOf(path) {
  const index = path.lastIndexOf("/");
  return index < 0 ? "" : path.slice(0, index);
}

export /** 进入某个项目的文件浏览：第二栏展示文件树，第四栏展示预览。 */
function openProjectFiles(project) {
  setSelected({ type: "files", project });
  ensureFileBrowser(project);
  setMobilePanel("sessions");
  render();
}

export function ensureFileBrowser(project) {
  if (fileBrowser?.project === project) return fileBrowser;
  fileBrowser = {
    project,
    dirs: new Map(),
    expanded: new Set([""]),
    currentDir: "",
    selected: null,
    preview: null,
    previewError: null,
    previewLoading: false,
    markdownSource: false,
    notice: null,
    noticeError: false,
    treeDirty: true,
    previewDirty: true,
    // 行内编辑：{ type: "mkdir", dir } | { type: "rename", path, dir, value }
    edit: null,
    // 上传进度：{ dir, index, total, name, percent }，只影响目标目录那一行
    uploading: null,
  };
  loadFileDir("");
  return fileBrowser;
}

export async function loadFileDir(rel, { force = false } = {}) {
  const fb = fileBrowser;
  if (!fb) return;
  const known = fb.dirs.get(rel);
  if (known?.loading) return;
  if (known?.loaded && !force) return;
  fb.dirs.set(rel, { ...(known ?? {}), loading: true, error: null });
  fb.treeDirty = true;
  renderFilePanels();
  try {
    const response = await fetch(filesApi("list", { project: fb.project, path: rel }));
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || "读取目录失败");
    if (fileBrowser !== fb) return;
    fb.dirs.set(rel, {
      items: data.entries ?? [],
      truncated: Boolean(data.truncated),
      loaded: true,
      loading: false,
      error: null,
    });
  } catch (error) {
    if (fileBrowser !== fb) return;
    fb.dirs.set(rel, { items: [], loaded: false, loading: false, error: error.message, truncated: false });
  }
  fb.treeDirty = true;
  renderFilePanels();
}

function toggleFileDir(fb, path) {
  fb.currentDir = path;
  if (fb.expanded.has(path)) {
    fb.expanded.delete(path);
  } else {
    fb.expanded.add(path);
    loadFileDir(path);
  }
  fb.treeDirty = true;
  renderFilePanels();
}

export async function openFilePreview(fb, path) {
  setMobilePanel("tasks");
  fb.selected = path;
  fb.currentDir = parentDirOf(path);
  fb.preview = null;
  fb.previewError = null;
  fb.previewLoading = true;
  fb.markdownSource = false;
  fb.treeDirty = true;
  fb.previewDirty = true;
  renderFilePanels();
  try {
    const response = await fetch(filesApi("read", { project: fb.project, path }));
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || "读取文件失败");
    if (fileBrowser !== fb) return;
    fb.preview = data;
  } catch (error) {
    if (fileBrowser !== fb) return;
    fb.previewError = error.message;
  } finally {
    if (fileBrowser === fb) {
      fb.previewLoading = false;
      fb.previewDirty = true;
      renderFilePanels();
    }
  }
}

/** 文件模式下的面板头（标题 / 上传 / 下载 / 刷新）。幂等，可反复调用。 */
export function setFilesChrome(on) {
  const sessionsTitle = document.getElementById("sessions-title");
  const download = document.getElementById("file-download-btn");
  const refresh = document.getElementById("file-refresh-btn");
  if (!sessionsTitle) return;
  document.body.classList.toggle("mode-files", on);
  // 模式切换：重新进入时面板 DOM 已不属于文件浏览器，强制整块重画。
  if (on !== filesModeMounted) {
    filesModeMounted = on;
    if (on && fileBrowser) {
      fileBrowser.treeDirty = true;
      fileBrowser.previewDirty = true;
    }
  }
  if (on) {
    if (sessionsTitle.textContent !== "文件") sessionsTitle.textContent = "文件";
    const hasFile = Boolean(fileBrowser?.selected);
    download.hidden = !hasFile;
    // 预览刷新跟文件无关，始终可用（以前跟「选中文件」绑定，没选文件就刷不了目录）
    refresh.hidden = false;
  } else {
    if (sessionsTitle.textContent !== "会话") sessionsTitle.textContent = "会话";
    download.hidden = true;
    refresh.hidden = true;
  }
  if (download.hidden && refresh.hidden) return;
  download.href = fileBrowser?.selected ? rawFileUrl(fileBrowser.project, fileBrowser.selected, true) : "#";
}

export function renderFilePanels() {
  const fb = fileBrowser;
  if (!fb || selected?.type !== "files" || selected.project !== fb.project) return;
  if (fb.treeDirty) {
    renderFileTree(fb);
    fb.treeDirty = false;
  }
  if (fb.previewDirty) {
    renderFilePreview(fb);
    fb.previewDirty = false;
  }
  setFilesChrome(true);
}

function renderFileTree(fb) {
  const root = document.getElementById("session-list");
  root.innerHTML = "";
  if (fb.notice) root.appendChild(el("div", fb.noticeError ? "file-notice err" : "file-notice", fb.notice));
  root.appendChild(fileOpsRow(fb, "", "（项目根目录）", 0, { isRoot: true }));
  const tree = el("div", "file-tree");
  root.appendChild(tree);
  appendFileRows(tree, fb, "", 0);
}

/** 受保护目录：后端也会拒，这里不给按钮，少一次误点。 */
const PROTECTED_FILE_HEADS = new Set([".git", ".pi", ".pi-box"]);

function isProtectedPath(rel) {
  return PROTECTED_FILE_HEADS.has(String(rel ?? "").split("/")[0]);
}

/** 拖拽的是外部文件（不是页面内元素拖动）。 */
export function isFileDrag(event) {
  const types = event.dataTransfer?.types;
  return Boolean(types) && [...types].includes("Files");
}

/** 一行的操作区：目录 ⬆ ＋ ✕，文件 ⬇ ✕。 */
function fileRowOps(fb, item) {
  const isDir = item.type === "dir";
  const ops = el("span", "file-row-ops");
  const mkBtn = (text, title, handler) => {
    const btn = el("button", "file-op", text);
    btn.type = "button";
    btn.title = title;
    btn.onclick = (event) => {
      event.stopPropagation();
      handler();
    };
    return btn;
  };
  if (isDir) {
    // 上传进度占位：上传到这一层时把 ⬆ 就地换成百分比
    if (fb.uploading && fb.uploading.dir === item.path) {
      const pct = el("span", "file-op-upload", `${fb.uploading.index}/${fb.uploading.total} ${fb.uploading.percent}%`);
      pct.title = `正在上传 ${fb.uploading.name}`;
      ops.appendChild(pct);
    } else {
      ops.appendChild(mkBtn("⬆", `上传文件到 ${item.name}`, () => pickFilesFor(fb, item.path)));
    }
    ops.appendChild(mkBtn("＋", `在 ${item.name} 里新建文件夹`, () => startMkdir(fb, item.path)));
  } else {
    const download = el("a", "file-op", "⬇");
    download.href = rawFileUrl(fb.project, item.path, true);
    download.title = `下载 ${item.name}`;
    download.download = item.name;
    download.onclick = (event) => event.stopPropagation();
    ops.appendChild(download);
  }
  if (!isProtectedPath(item.path)) {
    ops.appendChild(mkBtn("✕", `删除 ${item.name}`, () => deleteFileEntry(fb, item)));
  }
  return ops;
}

/** 顶部「项目根目录」那行：作为根层级的落点与入口。 */
function fileOpsRow(fb, rel, label, depth, { isRoot = false } = {}) {
  const row = el("div", isRoot ? "file-row file-row-root" : "file-row file-row-dir");
  row.style.paddingLeft = `${4 + depth * 12}px`;
  row.dataset.path = rel;
  row.appendChild(el("span", "file-arrow", isRoot ? "⌂" : ""));
  row.appendChild(el("span", "file-name", label));
  const ops = el("span", "file-row-ops");
  const mkBtn = (text, title, handler) => {
    const btn = el("button", "file-op", text);
    btn.type = "button";
    btn.title = title;
    btn.onclick = (event) => {
      event.stopPropagation();
      handler();
    };
    return btn;
  };
  if (fb.uploading && fb.uploading.dir === rel) {
    const pct = el("span", "file-op-upload", `${fb.uploading.index}/${fb.uploading.total} ${fb.uploading.percent}%`);
    pct.title = `正在上传 ${fb.uploading.name}`;
    ops.appendChild(pct);
  } else {
    ops.appendChild(mkBtn("⬆", `上传文件到${isRoot ? "项目根目录" : label}`, () => pickFilesFor(fb, rel)));
  }
  ops.appendChild(mkBtn("＋", `在${isRoot ? "项目根目录" : label}里新建文件夹`, () => startMkdir(fb, rel)));
  row.appendChild(ops);
  attachDirDropTarget(row, fb, rel);
  return row;
}

/** 目录行既是展开按钮，也是拖拽上传的落点。 */
function attachDirDropTarget(row, fb, rel) {
  row.addEventListener("dragover", (event) => {
    if (!isFileDrag(event)) return;
    event.preventDefault();
    event.stopPropagation();
    row.classList.add("file-row-drop");
  });
  row.addEventListener("dragleave", () => row.classList.remove("file-row-drop"));
  row.addEventListener("drop", async (event) => {
    if (!isFileDrag(event)) return;
    event.preventDefault();
    event.stopPropagation();
    row.classList.remove("file-row-drop");
    const files = [...(event.dataTransfer?.files ?? [])];
    if (files.length > 0) await uploadFiles(files, rel);
  });
}

/** 行内输入框（新建文件夹 / 重命名共用一个外观）。 */
function inlineFileInput(fb, { value, placeholder, onCommit }) {
  const input = el("input", "file-inline-input");
  input.type = "text";
  input.value = value ?? "";
  input.placeholder = placeholder ?? "";
  input.spellcheck = false;
  let settled = false;
  const finish = (commit) => {
    if (settled) return;
    settled = true;
    const next = input.value.trim();
    fb.edit = null;
    if (commit && next) onCommit(next);
    else {
      fb.treeDirty = true;
      renderFilePanels();
    }
  };
  input.onkeydown = (event) => {
    event.stopPropagation();
    if (event.key === "Enter") finish(true);
    else if (event.key === "Escape") finish(false);
  };
  input.onblur = () => finish(false);
  input.onclick = (event) => event.stopPropagation();
  return input;
}

function startMkdir(fb, dir) {
  fb.edit = { type: "mkdir", dir };
  fb.treeDirty = true;
  if (dir) {
    fb.expanded.add(dir);
    loadFileDir(dir);
  }
  renderFilePanels();
}

async function submitMkdir(fb, dir, name) {
  const target = dir ? `${dir}/${name}` : name;
  try {
    const response = await fetch("/api/files/mkdir", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ project: fb.project, path: target }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
    if (fileBrowser !== fb) return;
    fb.notice = `已创建文件夹 ${target}`;
    fb.noticeError = false;
    if (dir) fb.expanded.add(dir);
    await loadFileDir(dir, { force: true });
  } catch (error) {
    if (fileBrowser !== fb) return;
    fb.notice = `新建文件夹失败：${error.message}`;
    fb.noticeError = true;
    fb.treeDirty = true;
    renderFilePanels();
  }
}

function startRename(fb, item) {
  fb.edit = { type: "rename", path: item.path, dir: parentDirOf(item.path), value: item.name };
  fb.treeDirty = true;
  renderFilePanels();
}

async function submitRename(fb, item, name) {
  if (name === item.name) {
    fb.treeDirty = true;
    renderFilePanels();
    return;
  }
  try {
    const response = await fetch("/api/files/rename", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ project: fb.project, path: item.path, name }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
    if (fileBrowser !== fb) return;
    // 改名后原来的选中路径就没了，跟着换过去（目录则连同其下的选中项一起换）
    if (fb.selected === item.path || (item.type === "dir" && fb.selected?.startsWith(`${item.path}/`))) {
      fb.selected = fb.selected.replace(item.path, data.path);
    }
    if (fb.expanded.has(item.path)) {
      const nextExpanded = new Set();
      for (const dir of fb.expanded) nextExpanded.add(dir.replace(item.path, data.path));
      fb.expanded = nextExpanded;
    }
    fb.notice = `已重命名为 ${name}`;
    fb.noticeError = false;
    await loadFileDir(parentDirOf(item.path), { force: true });
    if (fb.selected) await openFilePreview(fb, fb.selected);
  } catch (error) {
    if (fileBrowser !== fb) return;
    fb.notice = `重命名失败：${error.message}`;
    fb.noticeError = true;
    fb.treeDirty = true;
    renderFilePanels();
  }
}

async function deleteFileEntry(fb, item) {
  const isDir = item.type === "dir";
  const hint = isDir ? `删除目录「${item.name}」及其全部内容？此操作不可恢复。` : `删除文件「${item.name}」？`;
  if (!confirm(hint)) return;
  try {
    const response = await fetch("/api/files/delete", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ project: fb.project, path: item.path }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
    if (fileBrowser !== fb) return;
    fb.dirs.delete(item.path);
    fb.expanded.delete(item.path);
    if (fb.selected === item.path || (isDir && fb.selected?.startsWith(`${item.path}/`))) {
      fb.selected = null;
      fb.preview = null;
      fb.previewError = null;
      fb.previewDirty = true;
    }
    fb.notice = `已删除 ${item.path}`;
    fb.noticeError = false;
    await loadFileDir(parentDirOf(item.path), { force: true });
  } catch (error) {
    if (fileBrowser !== fb) return;
    fb.notice = `删除失败：${error.message}`;
    fb.noticeError = true;
    fb.treeDirty = true;
    renderFilePanels();
  }
}

function appendFileRows(container, fb, rel, depth) {
  const node = fb.dirs.get(rel);
  const indent = 4 + depth * 12;
  if (node?.error) {
    const row = el("div", "file-error", node.error);
    row.style.paddingLeft = `${indent}px`;
    container.appendChild(row);
    const retry = el("div", "file-loading", "点击重试");
    retry.style.paddingLeft = `${indent}px`;
    retry.onclick = () => loadFileDir(rel, { force: true });
    container.appendChild(retry);
    return;
  }
  if (!node?.loaded) {
    const row = el("div", "file-loading", node?.loading === false ? "（空目录）" : "加载中…");
    row.style.paddingLeft = `${indent}px`;
    container.appendChild(row);
    return;
  }
  if (node.items.length === 0 && !(fb.edit?.type === "mkdir" && fb.edit.dir === rel)) {
    const row = el("div", "file-empty", "（空目录）");
    row.style.paddingLeft = `${indent}px`;
    container.appendChild(row);
    return;
  }
  for (const item of node.items) {
    const isDir = item.type === "dir";
    const open = isDir && fb.expanded.has(item.path);
    const row = el("div", isDir ? "file-row file-row-dir" : "file-row file-row-file");
    row.style.paddingLeft = `${indent}px`;
    row.dataset.path = item.path;
    if (!isDir && fb.selected === item.path) row.classList.add("selected");
    if (isDir && fb.currentDir === item.path) row.classList.add("file-row-current");
    row.appendChild(el("span", "file-arrow", isDir ? (open ? "▼" : "▶") : ""));
    row.appendChild(el("span", "file-icon", fileIcon(item)));

    const renaming = fb.edit?.type === "rename" && fb.edit.path === item.path;
    if (renaming) {
      const input = inlineFileInput(fb, {
        value: fb.edit.value,
        placeholder: "新名字",
        onCommit: (name) => submitRename(fb, item, name),
      });
      row.appendChild(input);
      queueMicrotask(() => {
        input.focus();
        // 只选中主文件名，扩展名留给用户手动改
        const dot = input.value.lastIndexOf(".");
        if (!isDir && dot > 0) input.setSelectionRange(0, dot);
        else input.select();
      });
    } else {
      const name = el("span", "file-name", item.name);
      name.title = `${item.path}（双击重命名）`;
      if (!isProtectedPath(item.path)) {
        name.ondblclick = (event) => {
          event.stopPropagation();
          startRename(fb, item);
        };
      }
      row.appendChild(name);
      if (!isDir && item.size !== null && item.size !== undefined) row.appendChild(el("span", "file-size", formatBytes(item.size)));
    }
    row.appendChild(fileRowOps(fb, item));
    row.onclick = (event) => {
      if (event.target.closest("button, a, input")) return;
      if (isDir) toggleFileDir(fb, item.path);
      else openFilePreview(fb, item.path);
    };
    container.appendChild(row);
    if (isDir) attachDirDropTarget(row, fb, item.path);
    if (isDir && open) {
      appendFileRows(container, fb, item.path, depth + 1);
      if (fb.edit?.type === "mkdir" && fb.edit.dir === item.path) {
        container.appendChild(mkdirInputRow(fb, item.path, depth + 1));
      }
    }
  }
  if (fb.edit?.type === "mkdir" && fb.edit.dir === rel) {
    container.appendChild(mkdirInputRow(fb, rel, depth));
  }
  if (node.truncated) {
    const row = el("div", "file-loading", "目录条目过多，仅显示前一部分");
    row.style.paddingLeft = `${indent + 12}px`;
    container.appendChild(row);
  }
}

/** 「在这里新建文件夹」的输入行。 */
function mkdirInputRow(fb, dir, depth) {
  const row = el("div", "file-row file-row-mkdir");
  row.style.paddingLeft = `${4 + depth * 12}px`;
  row.appendChild(el("span", "file-arrow", ""));
  row.appendChild(el("span", "file-icon", "📁"));
  const input = inlineFileInput(fb, {
    value: "",
    placeholder: "新文件夹名，回车创建",
    onCommit: (name) => submitMkdir(fb, dir, name),
  });
  row.appendChild(input);
  queueMicrotask(() => input.focus());
  row.onclick = (event) => event.stopPropagation();
  return row;
}

function renderFilePreview(fb) {
  const box = document.getElementById("task-graph");
  box.innerHTML = "";
  box.className = "scroll file-preview";
  if (!fb.selected) {
    box.appendChild(el("div", "file-preview-hint", "← 在左侧文件树里点文件预览，点文件夹展开/收起。"));
    return;
  }
  if (fb.previewLoading) {
    box.appendChild(el("div", "file-preview-hint", `读取 ${fb.selected} …`));
    return;
  }
  if (fb.previewError) {
    const wrap = el("div", "file-preview-body");
    wrap.appendChild(el("div", "file-preview-error", fb.previewError));
    const retry = el("button", "btn-secondary", "重试");
    retry.onclick = () => openFilePreview(fb, fb.selected);
    wrap.appendChild(retry);
    box.appendChild(wrap);
    return;
  }
  const preview = fb.preview;
  if (!preview) {
    box.appendChild(el("div", "file-preview-hint", "读取中…"));
    return;
  }

  const bar = el("div", "file-preview-bar");
  const title = el("strong", "", preview.path);
  bar.appendChild(title);
  bar.appendChild(el("span", "", `${formatBytes(preview.size)} · ${formatDateTime(preview.mtime)}`));
  if (preview.truncated) {
    bar.appendChild(el("span", "file-size", `已截断，仅显示前 ${formatBytes(preview.previewBytes ?? 0)}`));
  }
  if (preview.kind === "text" && MARKDOWN_RE.test(preview.path)) {
    const toggle = el("button", "btn-secondary", fb.markdownSource ? "渲染" : "源码");
    toggle.onclick = () => {
      fb.markdownSource = !fb.markdownSource;
      fb.previewDirty = true;
      renderFilePanels();
    };
    bar.appendChild(toggle);
  }
  // 只有媒体类型允许 inline，其它类型走 raw 会触发下载，所以不给「新标签打开」。
  if (preview.kind === "media") {
    const openRaw = el("a", "panel-link", "↗ 新标签打开");
    openRaw.href = rawFileUrl(fb.project, preview.path);
    openRaw.target = "_blank";
    openRaw.rel = "noopener noreferrer";
    bar.appendChild(openRaw);
  }
  box.appendChild(bar);

  const body = el("div", "file-preview-body");
  box.appendChild(body);
  if (preview.kind === "media") renderMediaPreview(body, fb, preview);
  else if (preview.kind === "binary") renderBinaryPreview(body, fb, preview);
  else if (fb.markdownSource === false && MARKDOWN_RE.test(preview.path)) {
    body.appendChild(markdownBlock(preview.content));
    body.firstChild?.classList.add("file-md");
  } else renderTextPreview(body, preview);
}

function renderMediaPreview(body, fb, preview) {
  const url = rawFileUrl(fb.project, preview.path);
  if (preview.mediaKind === "image") {
    const img = el("img", "file-image");
    img.src = url;
    img.alt = preview.path;
    img.title = "点击在新标签打开";
    img.onclick = () => window.open(url, "_blank", "noopener");
    body.appendChild(img);
    return;
  }
  if (preview.mediaKind === "pdf") {
    const frame = el("iframe", "file-pdf");
    frame.src = url;
    frame.title = preview.path;
    body.appendChild(frame);
    return;
  }
  const tag = preview.mediaKind === "video" ? "video" : "audio";
  const mime = String(preview.mime ?? "").split(";")[0].trim();
  // canPlayType 只能判断「容器」，判断不了编码；返回空串就是明确不支持，别硬渲染个黑框。
  const probe = document.createElement(tag);
  if (mime && probe.canPlayType(mime) === "") {
    renderUnplayableMedia(body, fb, preview, mime, "容器格式不受支持");
    return;
  }
  const node = document.createElement(tag);
  node.className = "file-media";
  node.controls = true;
  node.preload = "metadata";
  node.src = url;
  // 容器支持但编码不支持（典型 H.265/HEVC）时，浏览器只会静默失败，这里兜住。
  node.onerror = () => {
    node.remove();
    renderUnplayableMedia(body, fb, preview, mime, "解码失败");
  };
  body.appendChild(node);
}

/** 浏览器放不出来的媒体：给原因 + 下载入口，而不是留一个点了没反应的播放器。 */
function renderUnplayableMedia(body, fb, preview, mime, detail) {
  const wrap = el("div", "file-binary");
  wrap.appendChild(el("div", "", `浏览器无法直接播放 ${preview.name ?? preview.path}。`));
  wrap.appendChild(el("div", "muted", `${formatBytes(preview.size)} · ${mime || "未知类型"}${detail ? ` · ${detail}` : ""}`));
  wrap.appendChild(el("div", "muted", "常见原因：.mov / .avi / .wmv 容器，或 H.265(HEVC) 编码。下载后用本地播放器打开即可。"));
  const link = el("a", "panel-link", "⬇ 下载文件");
  link.href = rawFileUrl(fb.project, preview.path, true);
  link.download = preview.name ?? "";
  wrap.appendChild(link);
  body.appendChild(wrap);
}

function renderBinaryPreview(body, fb, preview) {
  const wrap = el("div", "file-binary");
  wrap.appendChild(el("div", "", `${preview.name ?? preview.path} 是二进制文件，不能直接预览。`));
  wrap.appendChild(el("div", "muted", `${formatBytes(preview.size)} · ${preview.mime}`));
  const link = el("a", "panel-link", "⬇ 下载文件");
  link.href = rawFileUrl(fb.project, preview.path, true);
  link.download = preview.name ?? "";
  wrap.appendChild(link);
  body.appendChild(wrap);
}

function highlightToHtml(code, language) {
  const hljs = window.hljs;
  if (!hljs || code.length > HIGHLIGHT_MAX_CHARS) return null;
  try {
    if (language && hljs.getLanguage(language)) {
      return hljs.highlight(code, { language, ignoreIllegals: true }).value;
    }
    if (!language && code.length <= 100 * 1024) return hljs.highlightAuto(code).value;
    return null;
  } catch {
    return null;
  }
}

function renderTextPreview(body, preview) {
  const text = String(preview.content ?? "").replace(/\r\n/g, "\n").replace(/\n$/, "");
  const lineCount = text.split("\n").length;
  const wrap = el("div", "file-code-wrap");
  const gutter = el("pre", "file-gutter");
  gutter.textContent = Array.from({ length: lineCount }, (_, index) => index + 1).join("\n");
  const code = el("pre", "file-code");
  const codeEl = el("code", "hljs");
  const html = highlightToHtml(text, preview.language);
  if (html === null) codeEl.textContent = text;
  else codeEl.innerHTML = html;
  code.appendChild(codeEl);
  wrap.appendChild(gutter);
  wrap.appendChild(code);
  body.appendChild(wrap);
}

/** 文件选择器：选完直接传到指定目录。 */
export let pendingUploadDir = null;

function pickFilesFor(fb, dir) {
  const input = document.getElementById("file-upload-input");
  if (!input) return;
  pendingUploadDir = { fb, dir };
  input.value = "";
  input.click();
}

/** XHR 才能拿上传进度（fetch 的 body 流不支持 progress）。 */
function uploadOne(fb, file, dir, { overwrite = false, onProgress } = {}) {
  return new Promise((resolve) => {
    const params = new URLSearchParams({ project: fb.project, dir, name: file.name });
    if (overwrite) params.set("overwrite", "1");
    const xhr = new XMLHttpRequest();
    xhr.open("POST", `/api/files/upload?${params.toString()}`);
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) onProgress?.(Math.floor((event.loaded / event.total) * 100));
    };
    xhr.onload = () => {
      let data = {};
      try {
        data = JSON.parse(xhr.responseText || "{}");
      } catch {
        data = {};
      }
      resolve({ status: xhr.status, ok: xhr.status >= 200 && xhr.status < 300, data });
    };
    xhr.onerror = () => resolve({ status: 0, ok: false, data: { error: "网络错误" } });
    xhr.onabort = () => resolve({ status: 0, ok: false, data: { error: "已取消" } });
    xhr.send(file);
  });
}

export async function uploadFiles(files, dirOverride = null) {
  const fb = fileBrowser;
  if (!fb || files.length === 0) return;
  const dir = dirOverride ?? fb.currentDir ?? "";
  const failures = [];
  let done = 0;
  for (let index = 0; index < files.length; index += 1) {
    const file = files[index];
    const paint = (percent) => {
      fb.uploading = { dir, index: done + 1, total: files.length, name: file.name, percent };
      paintUploadProgress(fb, dir, percent);
    };
    paint(0);
    let response = await uploadOne(fb, file, dir, { onProgress: paint });
    if (response.status === 409) {
      fb.uploading = null;
      renderFilePanels();
      if (!confirm(`${file.name} 已存在，覆盖？`)) {
        failures.push(`${file.name}：已跳过`);
        continue;
      }
      fb.uploading = { dir, index: done + 1, total: files.length, name: file.name, percent: 0 };
      paintUploadProgress(fb, dir, 0);
      response = await uploadOne(fb, file, dir, { overwrite: true, onProgress: paint });
    }
    if (!response.ok) {
      failures.push(`${file.name}：${response.data.error || `HTTP ${response.status}`}`);
      continue;
    }
    done += 1;
  }
  // 上传过程中用户可能切到别的项目，旧 fb 不能再动新状态。
  if (fileBrowser !== fb) return;
  fb.uploading = null;
  fb.expanded.add(dir);
  const notice = failures.length
    ? `已上传 ${done} 个，失败 ${failures.length} 个：${failures.join("；")}`
    : `✅ 已上传 ${done} 个文件到 ${dir || "项目根目录"}`;
  fb.notice = notice;
  fb.noticeError = failures.length > 0;
  await loadFileDir(dir, { force: true });
  // 成功提示几秒后自动消失，失败信息保留给用户看清楚。
  if (failures.length === 0) {
    setTimeout(() => {
      if (fileBrowser === fb && fb.notice === notice) {
        fb.notice = null;
        fb.treeDirty = true;
        renderFilePanels();
      }
    }, 4000);
  }
}

/**
 * 只改那一行的进度，不整树重绘：上传时 onprogress 会触发得很频繁。
 * 行被重绘掉（找不到节点）就退回整树画一次。
 */
function paintUploadProgress(fb, dir, percent) {
  const rows = document.querySelectorAll("#session-list .file-row");
  let row = null;
  for (const candidate of rows) {
    if (candidate.dataset.path === dir && (candidate.classList.contains("file-row-dir") || candidate.classList.contains("file-row-root"))) {
      row = candidate;
      break;
    }
  }
  if (!row) {
    fb.treeDirty = true;
    renderFilePanels();
    return;
  }
  const state = fb.uploading;
  if (!state) return;
  let label = row.querySelector(".file-op-upload");
  if (!label) {
    label = el("span", "file-op-upload");
    const ops = row.querySelector(".file-row-ops");
    if (!ops) return;
    const upBtn = ops.querySelector(".file-op");
    if (upBtn) upBtn.replaceWith(label);
    else ops.prepend(label);
  }
  const text = `${state.index}/${state.total} ${percent}%`;
  if (label.textContent !== text) label.textContent = text;
  label.title = `正在上传 ${state.name}`;
  let bar = row.querySelector(".file-progress");
  if (!bar) {
    bar = el("i", "file-progress");
    bar.appendChild(el("i", "file-progress-fill"));
    row.appendChild(bar);
  }
  const fill = bar.firstChild;
  if (fill) fill.style.width = `${percent}%`;
  row.classList.add("file-row-uploading");
}
