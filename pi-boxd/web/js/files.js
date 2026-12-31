// #327 拆分：文件浏览与预览——第二栏文件树 / 第四栏预览、上传（含拖拽）。
// 从 web/app.js 原样搬出（票 #327 纯搬家），逻辑不变。

import { render, selected, setMobilePanel, setSelected } from "../app.js";
import { markdownBlock } from "./conversation-body.js";
import { formatBytes } from "./format-bytes.js";
import { formatDateTime } from "./views.js";
import { el } from "./snapshot.js";
import { uiConfirm } from "./ui-dialog.js";
import { t } from "./i18n.js";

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
//   currentDir, selected, preview, previewError, previewLoading, markdownSource, notice,
//   refreshing }
export let fileBrowser = null;

// 文件面板当前是否「已经占着」第二/第四栏。退出文件模式时会被其它渲染函数覆盖，
// 再次进入必须强制重画一次，否则 dirty 标记为 false 会导致面板空白。
let filesModeMounted = false;

// 展开左栏内联树时的互斥回调（票 #444 返工 F-5）：tree.js 是唯一同时 import files.js 与
// reports.js 的模块，互斥由它注册，files.js 不 import reports.js（避免循环依赖）。
let onTreeExpand = null;
export function setTreeExpandHook(hook) {
  onTreeExpand = hook;
}

// 左栏内联文件树当前是否处于展开态（票 #444：跨刷新记住，同 expandedProjects）。
const FILE_TREE_STORAGE_KEY = "pi-box.file-tree-expanded.v1";
function loadFileTreeCollapsed() {
  try {
    return localStorage.getItem(FILE_TREE_STORAGE_KEY) !== "open";
  } catch {
    return true;
  }
}
export let fileTreeCollapsed = loadFileTreeCollapsed();
export function setFileTreeCollapsed(collapsed) {
  fileTreeCollapsed = collapsed;
  try {
    localStorage.setItem(FILE_TREE_STORAGE_KEY, collapsed ? "closed" : "open");
  } catch {
    // localStorage 可能被浏览器策略禁用；仅保留页面内状态。
  }
}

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

/** 文件 / 目录的创建时间。Linux 上部分文件系统 birthtime 为 0 / 无效 → null，
 *  由调用方回退显示「—」（别显示 1970）。 */
function fileBirthtimeOf(entry) {
  const value = entry?.birthtime;
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime()) || date.getTime() <= 0) return null;
  return value;
}

/** 选中文件元信息面板的一行：[标签, 值]。 */
function fileMetaRows(fb, path) {
  const info = fileEntryInfo(fb, path);
  if (!info) return null;
  const rows = [
    [t("common.name"), info.name ?? (path.split("/").pop() ?? path)],
    [t("files.path"), path],
    [t("files.size"), info.size === null || info.size === undefined ? "—" : formatBytes(info.size)],
    [t("files.modified"), formatDateTime(info.mtime)],
    [t("files.created"), formatDateTime(fileBirthtimeOf(info))],
  ];
  const preview = fb.preview && fb.preview.path === path ? fb.preview : null;
  if (preview?.kind === "text") {
    const language = preview.language ?? null;
    rows.push([t("files.language"), language ?? "—"]);
    rows.push([t("files.truncated"), preview.truncated ? t("files.yesOnlyTheFirstSizeWas", { size: formatBytes(preview.previewBytes ?? 0) }) : t("files.no")]);
  } else if (preview) {
    rows.push([t("files.type"), preview.kind === "media" ? preview.mime : (preview.mime || t("files.binary"))]);
  }
  return rows;
}

/** 在已加载的目录树里找选中项的 stat 信息（listDirectory 的条目 / 重命名后的细节）。 */
function fileEntryInfo(fb, path) {
  if (!fb || !path) return null;
  if (fb.entryInfo?.path === path) return fb.entryInfo;
  const parent = parentDirOf(path);
  const node = fb.dirs?.get(parent);
  const item = node?.items?.find((entry) => entry.path === path);
  if (item) return item;
  // 预览响应里也有 size / mtime / birthtime（旧目录缓存的条目缺字段时兜底）。
  if (fb.preview?.path === path) {
    return {
      name: fb.preview.name ?? path.split("/").pop() ?? path,
      size: fb.preview.size ?? null,
      mtime: fb.preview.mtime ?? null,
      birthtime: fb.preview.birthtime ?? null,
    };
  }
  return null;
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
    metaDirty: true,
    // 重命名后选中项的细节（新路径对应的文件，不再存在于旧目录缓存里）
    entryInfo: null,
    // 行内编辑：{ type: "mkdir", dir } | { type: "rename", path, dir, value }
    edit: null,
    // 上传进度：{ dir, index, total, name, percent }，只影响目标目录那一行
    uploading: null,
    // 统一刷新进行中（票 #675）：刷新入口按钮置 disabled + 原因 title
    refreshing: false,
  };
  loadFileDir("");
  return fileBrowser;
}

export function toggleFileBrowserDir(fb, path) {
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
  // 票 #444：点文件要能进文件面板（如从刷新按钮 / 重试进来时 selected 还没指向 files）。
  if (selected?.type !== "files" || selected.project !== fb.project) setSelected({ type: "files", project: fb.project });
  fb.selected = path;
  fb.currentDir = parentDirOf(path);
  fb.preview = null;
  fb.previewError = null;
  fb.previewLoading = true;
  fb.markdownSource = false;
  fb.treeDirty = true;
  fb.previewDirty = true;
  fb.metaDirty = true;
  renderFilePanels();
  try {
    const response = await fetch(filesApi("read", { project: fb.project, path }));
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || t("files.failedToReadFile"));
    if (fileBrowser !== fb) return;
    fb.preview = data;
  } catch (error) {
    if (fileBrowser !== fb) return;
    fb.previewError = error.message;
  } finally {
    if (fileBrowser === fb) {
      fb.previewLoading = false;
      fb.previewDirty = true;
      fb.metaDirty = true;
      renderFilePanels();
    }
  }
}

/** 目录 list 请求的加载态超时（票 #674 AC-4）：请求挂死超过该阈值即判失败，
 *  目录进入错误态（「读取超时」+ 点击重试），不再永远钉在「加载中…」。可调。 */
export const fileDirLoadConfig = { timeoutMs: 30_000 };

// 每个目录请求的代次号：force 重试会顶掉在途请求，迟到的旧响应不得写回缓存。
let dirLoadSeq = 0;

export async function loadFileDir(rel, { force = false } = {}) {
  const fb = fileBrowser;
  if (!fb) return;
  const known = fb.dirs.get(rel);
  // 票 #674 AC-5：手动刷新（force）无视「正在 loading」守卫 —— 挂死时用户唯一的
  // 自救路径不能也被守卫吞掉。
  if (known?.loading && !force) return;
  if (known?.loaded && !force) return;
  const seq = (dirLoadSeq += 1);
  fb.dirs.set(rel, { ...(known ?? {}), loading: true, error: null, seq });
  fb.treeDirty = true;
  renderFilePanels();
  let timer;
  try {
    const response = await Promise.race([
      fetch(filesApi("list", { project: fb.project, path: rel })),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(t("files.readTimedOut"))), fileDirLoadConfig.timeoutMs);
      }),
    ]);
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || t("files.failedToReadDirectory"));
    if (fileBrowser !== fb) return;
    // 已被 force 重试顶掉的旧请求：迟到响应直接丢弃。
    if (fb.dirs.get(rel)?.seq !== seq) return;
    fb.dirs.set(rel, {
      items: data.entries ?? [],
      truncated: Boolean(data.truncated),
      loaded: true,
      loading: false,
      error: null,
      seq,
    });
  } catch (error) {
    if (fileBrowser !== fb) return;
    if (fb.dirs.get(rel)?.seq !== seq) return;
    // 票 #674 AC-6：失败 / 超时保留已加载条目（不把整棵树清空），
    // 错误态沿用既有 .file-error + 「点击重试」（重试走 force）。
    const prev = fb.dirs.get(rel);
    fb.dirs.set(rel, { ...(prev ?? {}), loading: false, error: error.message, seq });
  } finally {
    clearTimeout(timer);
  }
  fb.treeDirty = true;
  fb.metaDirty = true;
  renderFilePanels();
}


// ─── 统一刷新入口（票 #675） ─────────────────────────────────────────────

/** 刷新入口统一文案（AC-2）：面板头 ↻ 与根行刷新按钮共用同一语义。 */
// 票 #733：只存 key，渲染时 t()（AC-7）。
const FILE_REFRESH_TITLE_KEY = "files.refreshTheFileTreeExpandedDirectories";
/** 刷新进行中（AC-3，#567 口径）：disabled 必须带解释原因。 */
const FILE_REFRESH_BUSY_TITLE_KEY = "files.refreshingTheFileTreeItRestores";

/** 重读选中文件的预览（票 #675）：只写 preview / previewError ——
 *  失败时旧 fb.preview 原样保留（不清空已加载内容），不触碰
 *  selected / expanded / currentDir（AC-5）。 */
async function reloadFilePreview(fb, path) {
  try {
    const response = await fetch(filesApi("read", { project: fb.project, path }));
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || t("files.failedToReadFile"));
    if (fileBrowser !== fb) return;
    fb.preview = data;
    fb.previewError = null;
  } catch (error) {
    if (fileBrowser !== fb) return;
    fb.previewError = error.message;
  } finally {
    if (fileBrowser === fb) {
      fb.previewDirty = true;
      fb.metaDirty = true;
    }
  }
}

/** 统一刷新入口（票 #675 AC-1/AC-4）：强制重拉所有当前展开的目录（含根）
 *  + 选中文件的预览。请求集合精确 = 展开目录的 list + 选中文件的 read；
 *  目录失败沿用 loadFileDir 错误态（保留条目 + 「点击重试」）。
 *  AC-6：刷新前记下面板滚动位置，完成后恢复。 */
export async function refreshFilePanel() {
  const fb = fileBrowser;
  if (!fb || fb.refreshing) return;
  fb.refreshing = true;
  fb.treeDirty = true;
  renderFilePanels();
  const previewBox = document.getElementById("task-graph");
  const savedScrollTop = previewBox?.scrollTop ?? 0;
  const jobs = [...fb.expanded].map((rel) => loadFileDir(rel, { force: true }));
  if (fb.selected) jobs.push(reloadFilePreview(fb, fb.selected));
  try {
    await Promise.all(jobs);
  } finally {
    if (fileBrowser === fb) {
      fb.refreshing = false;
      fb.treeDirty = true;
      fb.metaDirty = true;
      renderFilePanels();
      if (previewBox) previewBox.scrollTop = savedScrollTop;
    }
  }
}

// ─── 自动刷新（票 #676） ─────────────────────────────────────────────────

/** 自动刷新间隔：常量 5s（AC-1）。需要调整时只改这里，
 *  刻意不做成用户配置项（票 #676 Out of scope 明确排除）。 */
export const FILE_AUTO_REFRESH_INTERVAL_MS = 5000;

let autoRefreshTimer = null;
let autoRefreshVisibilityBound = false;
// 在途的自动刷新目录（AC-5：同一目录已有请求在途时不重复发）。
const autoRefreshDirInFlight = new Set();
// 选中文件的预览是否在途（同上一理由，避免 tick 重叠时重复 read）。
let autoRefreshPreviewInFlight = false;

/** AC-4 目录条目比对：name/path/type/size/mtime 逐字段比；
 *  条数不同或任一字段不同即视为有变化。 */
function dirEntriesEqual(prevItems, nextItems) {
  if (!Array.isArray(prevItems) || prevItems.length !== nextItems.length) return false;
  return prevItems.every((item, index) => {
    const next = nextItems[index];
    return next.name === item.name && next.path === item.path
      && next.type === item.type && next.size === item.size && next.mtime === item.mtime;
  });
}

/** 自动刷一个新目录（AC-2/AC-4/AC-5/AC-6）：不置 loading（不弹加载态、
 *  不触发重绘），但先占代次号——手动 force 重试顶掉后，迟到的响应被丢弃。
 *  返回本轮是否置了 dirty（调用方据此决定是否 renderFilePanels）。 */
async function autoRefreshDir(fb, rel) {
  const seq = (dirLoadSeq += 1);
  const prevNode = fb.dirs.get(rel);
  fb.dirs.set(rel, { ...(prevNode ?? {}), seq });
  autoRefreshDirInFlight.add(rel);
  try {
    const response = await fetch(filesApi("list", { project: fb.project, path: rel }));
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || t("files.failedToReadDirectory"));
    if (fileBrowser !== fb || fb.dirs.get(rel)?.seq !== seq) return false;
    const items = data.entries ?? [];
    const hadError = Boolean(prevNode?.error);
    // AC-4：内容没变（且不在错误态）→ 不置 dirty、不重绘。
    if (!hadError && dirEntriesEqual(prevNode?.items, items)) return false;
    fb.dirs.set(rel, { items, truncated: Boolean(data.truncated), loaded: true, loading: false, error: null, seq });
    fb.treeDirty = true;
    fb.metaDirty = true; // 元信息面板的条目可能来自目录条目（fileEntryInfo）。
    return true;
  } catch (error) {
    if (fileBrowser !== fb || fb.dirs.get(rel)?.seq !== seq) return false;
    const prev = fb.dirs.get(rel);
    if (prev?.error === error.message) return false; // 已是同一错误态，不反复重绘。
    // AC-6：已加载条目保留在内存（不清空），目录转错误态
    // （.file-error + 「点击重试」可见提示），不静默吞错。
    fb.dirs.set(rel, { ...(prev ?? {}), loading: false, error: error.message, seq });
    fb.treeDirty = true;
    return true;
  } finally {
    autoRefreshDirInFlight.delete(rel);
  }
}

/** 自动刷新选中文件的预览（AC-4/AC-5）：不触碰 selected / expanded /
 *  currentDir；失败时第四栏转错误态（带重试按钮），旧预览保留在内存。 */
async function autoRefreshPreview(fb, path) {
  autoRefreshPreviewInFlight = true;
  try {
    const response = await fetch(filesApi("read", { project: fb.project, path }));
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || t("files.failedToReadFile"));
    if (fileBrowser !== fb || fb.selected !== path) return false;
    const prev = fb.preview;
    const hadError = Boolean(fb.previewError);
    // AC-4：content/size/mtime 逐字段比对，无变化不重绘。
    const unchanged = prev && prev.path === path
      && prev.content === data.content && prev.size === data.size && prev.mtime === data.mtime;
    if (!hadError && unchanged) return false;
    fb.preview = data;
    fb.previewError = null;
    fb.previewDirty = true;
    fb.metaDirty = true;
    return true;
  } catch (error) {
    if (fileBrowser !== fb || fb.selected !== path) return false;
    if (fb.previewError === error.message) return false;
    fb.previewError = error.message;
    fb.previewDirty = true;
    return true;
  } finally {
    autoRefreshPreviewInFlight = false;
  }
}

/** 自动刷新的一轮 tick（AC-1/AC-2/AC-3/AC-5）：独立定时器调用，
 *  不复用 SSE 看门狗 tick，也不依赖 SSE 连接状态。
 *  请求集合精确 = 当前展开目录的 list + 选中文件的 read。 */
export async function autoRefreshFilePanel() {
  const fb = fileBrowser;
  // AC-2：文件面板未打开时整轮跳过。
  if (!fb || !filePanelOpen()) return;
  // AC-3：页面不可见时跳过 tick。
  if (document.hidden === true) return;
  // AC-5：手动统一刷新 / 预览加载在途时不与用户操作抢状态。
  if (fb.refreshing || fb.previewLoading) return;
  const jobs = [];
  // AC-5：行内编辑 / 上传中时本轮跳过目录刷新 —— 树重绘是整树重画
  // （scheduleTreeRepaint → render），编辑中刷新任何目录都可能因内容变化
  // 触发重画而毁掉输入行 / 上传进度行，故整组目录本轮统一跳过。
  if (!fb.edit && !fb.uploading) {
    for (const rel of [...fb.expanded]) {
      if (fb.dirs.get(rel)?.loading) continue; // loadFileDir（手动刷新/重试）在途不重复发。
      if (autoRefreshDirInFlight.has(rel)) continue;
      jobs.push(autoRefreshDir(fb, rel));
    }
  }
  if (fb.selected && !autoRefreshPreviewInFlight) jobs.push(autoRefreshPreview(fb, fb.selected));
  const changed = (await Promise.all(jobs)).some(Boolean);
  if (changed && fileBrowser === fb) renderFilePanels();
}

/** 启动自动刷新定时器并接线 visibilitychange（AC-1/AC-3）。幂等：
 *  重复调用只保留一个定时器；visibilitychange 监听只挂一次。 */
export function startFileAutoRefresh() {
  if (autoRefreshTimer) clearInterval(autoRefreshTimer);
  autoRefreshTimer = setInterval(autoRefreshFilePanel, FILE_AUTO_REFRESH_INTERVAL_MS);
  if (autoRefreshVisibilityBound) return;
  autoRefreshVisibilityBound = true;
  document.addEventListener("visibilitychange", () => {
    // AC-3：回到前台可见时立即补一次刷新（仍不可见时 tick 内部会跳过）。
    void autoRefreshFilePanel();
  });
}

/** 文件模式下的面板头（标题 / 下载 / 刷新）。幂等，可反复调用。
 *  票 #444：文件树内联到左栏，第二栏改为选中项元信息 → 不再把第二栏标题改成「文件」。 */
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
      fileBrowser.metaDirty = true;
    }
  }
  if (on) {
    const hasFile = Boolean(fileBrowser?.selected);
    download.hidden = !hasFile;
    // 预览刷新跟文件无关，始终可用（以前跟「选中文件」绑定，没选文件就刷不了目录）
    refresh.hidden = false;
    // 票 #675 AC-1/AC-3：语义统一为「刷新当前看得见的东西」；进行中禁用 + 原因。
    const busy = Boolean(fileBrowser?.refreshing);
    refresh.disabled = busy;
    refresh.title = busy ? t(FILE_REFRESH_BUSY_TITLE_KEY) : t(FILE_REFRESH_TITLE_KEY);
  } else {
    download.hidden = true;
    refresh.hidden = true;
  }
  if (download.hidden && refresh.hidden) return;
  download.href = fileBrowser?.selected ? rawFileUrl(fileBrowser.project, fileBrowser.selected, true) : "#";
}

/** 文件面板（左栏内联文件树 + 第二栏元信息 + 第四栏预览）当前是否在展示。
 *  票 #444 返工（verifier F-4/F-5）：门禁以 selected.type 为准（回到 base 语义）——
 *  只有选中项是当前项目的 files 时才占第二/第四栏；点助理 / Agent / 会话行（selected 换成
 *  actor / conversation）立刻退出文件面板，不再把用户卡在 mode-files 里；
 *  两棵内联树同时展开时也由 selected.type 决定第二栏画哪份元信息（不再互相压制）。
 *  树展开态只控制左栏内联子行，不决定渲染哪个面板。 */
export function filePanelOpen() {
  const fb = fileBrowser;
  if (!fb || selected?.type !== "files") return false;
  return selected.project === fb.project;
}

export function renderFilePanels() {
  const fb = fileBrowser;
  if (!fb) return;
  // 左栏文件树由 renderTree（tree.js）内联重画；这里只管第四栏预览 + 第二栏元信息。
  // treeDirty 时不能直接调 render()（render → renderFilePanels 会重入），用一次微任务调度。
  // 票 #674 AC-2：树重绘不看面板门禁 —— 面板关闭时（selected 切到 actor / 会话行）
  // 收起目录行也必须立刻重绘左栏，否则子行残留成「收不起来」的残影。
  if (fb.treeDirty) {
    fb.treeDirty = false;
    scheduleTreeRepaint();
  }
  if (!filePanelOpen()) return;
  if (fb.previewDirty) {
    renderFilePreview(fb);
    fb.previewDirty = false;
  }
  if (fb.metaDirty) {
    renderFileMetaPanel(fb);
    fb.metaDirty = false;
  }
  setFilesChrome(true);
}

let treeRepaintQueued = false;
function scheduleTreeRepaint() {
  if (treeRepaintQueued) return;
  treeRepaintQueued = true;
  queueMicrotask(() => {
    treeRepaintQueued = false;
    render();
  });
}

// ─── 左栏内联文件树（票 #444） ───────────────────────────────────────────────

const FILE_TREE_INDENT = 16;
const FILE_TREE_ROOT_PAD = 28;

/** 树行缩进（票 #491 AC-1：三棵树共用的唯一列位公式）：depth=1（根层）28px，
 *  逐级 +16px。depth=0 是项目分支列（28-16=12px）：tree-files / tree-assistant /
 *  弹窗根会话行经该列的竖段+横段连回项目行（AC-3/AC-5）。 */
export function treeRowPadding(depth) {
  return FILE_TREE_ROOT_PAD + (depth - 1) * FILE_TREE_INDENT;
}

/** 树行层级引导线（票 #491：项目 Agent 树 / 内联文件树 / 活跃会话弹窗共用这一套）：
 *  - depth≥2：每个祖先一段 1px 竖线（.active-agent-guide，复用 #371 线参数），
 *    列位 = treeRowPadding(祖先层级)，与该行内容缩进对齐；
 *  - 每个子行在最后一根竖线列画一段 10px 横线（.tree-guide-elbow，├─ 的横，
 *    接在竖线上指向行内容，AC-2）；depth=1 时横线起点 = 项目分支列；
 *  - depth=1（tree-files / tree-assistant / 弹窗根会话行）额外在项目分支列
 *    treeRowPadding(0)=12px 画一段竖段（.tree-guide-root），
 *    使项目行 → 子树根不断线（AC-3）；票 #500 起按 nextDepth 决定
 *    通高（├）还是在横线处收口（└）；
 *  - guideStates（仅活跃会话弹窗）：长度 depth-1 的 "live"/"skeleton" 数组，
 *    骨架祖先的竖段与横线淡化（AC-5）；
 *  - nextDepth（票 #500）：扁平树序里本行之后一行的深度，null = 无后续行
 *    （不传 = 调用方不提供该信息，竖段保持 #491 的通高行为）。
 *    竖线覆盖「该祖先的子项区间」：层级 L 祖先的子项线延续 ⟺ 下一行深度
 *    ≥ L+1（DFS 序里离开子树后不再回来，只看下一行即可判定）。不延续时
 *    竖段在横线处收口（bottom:50%，└ / L 形），不再通高穿过横线成「卜」形；
 *    延续时通高（├），与下一行共享同一竖线列。 */
export function appendTreeGuides(row, depth, guideStates = null, nextDepth) {
  // 层级 L 的竖段是否延续到下一行（票 #500 AC-1/AC-2）。
  const continues = (level) => nextDepth === undefined
    || (nextDepth != null && nextDepth >= level + 1);
  for (let i = 0; i < depth - 1; i += 1) {
    const skeleton = guideStates?.[i] === "skeleton";
    const line = el("span", `active-agent-guide${skeleton ? " active-agent-guide-skeleton" : ""}`);
    line.style.left = `${treeRowPadding(i + 1)}px`;
    // 无后续行：竖段在横线（top:50%）处收口，呈 └ 形。
    if (!continues(i + 1)) line.style.bottom = "50%";
    row.appendChild(line);
  }
  if (depth === 1) {
    const stub = el("span", "tree-guide-root");
    stub.style.left = `${treeRowPadding(0)}px`;
    if (!continues(0)) stub.style.bottom = "50%";
    row.appendChild(stub);
  }
  const elbowSkeleton = guideStates?.[depth - 2] === "skeleton";
  const elbow = el("span", `tree-guide-elbow${elbowSkeleton ? " tree-guide-elbow-skeleton" : ""}`);
  elbow.style.left = `${treeRowPadding(depth - 1)}px`;
  row.appendChild(elbow);
  return row;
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

function makeFileOp(text, title, handler) {
  const btn = el("button", "file-op", text);
  btn.type = "button";
  btn.title = title;
  btn.onclick = (event) => {
    event.stopPropagation();
    handler();
  };
  return btn;
}

/** `🗄️ 文件` 行上的 ⬆ 上传 / ＋ 新建文件夹入口（票 #444：原「项目根目录」行去掉后挂到这里）。 */
export function fileTreeRootOps(fb, project) {
  const ops = el("span", "file-row-ops file-tree-root-ops");
  // 树没展开时也要能点：先确保文件浏览器存在并展开（否则操作结果看不出来）。
  const ensureOpenBrowser = () => {
    const browser = fb ?? ensureFileBrowser(project);
    if (fileTreeCollapsed) setFileTreeCollapsed(false);
    return browser;
  };
  const startUpload = () => pickFilesFor(ensureOpenBrowser(), "");
  const startNewDir = () => startMkdir(ensureOpenBrowser(), "");
  // 票 #675 AC-2：根行常显刷新按钮 —— 与面板头 ↻ 完全相同的统一刷新语义。
  const startRefresh = () => {
    ensureOpenBrowser();
    refreshFilePanel();
  };
  if (fb && fb.uploading && fb.uploading.dir === "") {
    const pct = el("span", "file-op-upload", `${fb.uploading.index}/${fb.uploading.total} ${fb.uploading.percent}%`);
    pct.title = t("files.uploadingName", { name: fb.uploading.name });
    ops.appendChild(pct);
  } else {
    ops.appendChild(makeFileOp("⬆", t("files.uploadAFileToTheProject"), startUpload));
  }
  ops.appendChild(makeFileOp("＋", t("files.createAFolderInTheProject"), startNewDir));
  const busy = Boolean(fb?.refreshing);
  const refreshBtn = makeFileOp("↻", busy ? t(FILE_REFRESH_BUSY_TITLE_KEY) : t(FILE_REFRESH_TITLE_KEY), startRefresh);
  refreshBtn.setAttribute("aria-label", t(FILE_REFRESH_TITLE_KEY));
  if (busy) refreshBtn.disabled = true;
  ops.appendChild(refreshBtn);
  return ops;
}

/** 点 `🗄️ 文件` 行：展开 / 收起左栏内联文件树（票 #444 AC-1）。
 *  展开即进文件面板（= 票前 openProjectFiles 的语义：selected 写成 {type:"files", project}），
 *  否则 render()/renderFilePanels 的 files 分支进不去，第二栏元信息与第四栏预览不会绘制；
 *  收起则把 selected 交回项目行（View 回空态，不再画文件预览）。 */
export function toggleInlineFileTree(project) {
  const fb = fileBrowser?.project === project ? fileBrowser : ensureFileBrowser(project);
  setFileTreeCollapsed(!fileTreeCollapsed);
  if (fileTreeCollapsed) {
    if (selected?.type === "files" && selected.project === project) setSelected({ type: "project", project });
  } else {
    // 票 #444 返工（F-5）：两棵内联树互斥 —— 展开文件树即收起报告树（onTreeExpand 由 tree.js 注册）。
    onTreeExpand?.();
    if (selected?.type !== "files" || selected.project !== project) setSelected({ type: "files", project });
    setMobilePanel("sessions");
    fb.treeDirty = true;
    fb.metaDirty = true;
  }
  render();
}

/** 在 `🗄️ 文件` 行之后内联渲染文件树（由 tree.js 在 renderTree 时调用）。 */
export function renderFileTreeInline(host, fb, project) {
  if (!fb || fb.project !== project) return;
  if (fb.notice) host.appendChild(el("div", fb.noticeError ? "file-notice err" : "file-notice", fb.notice));
  // 票 #491 AC-4：`🗄️ 文件` 根行（tree.js 渲染）占层级 1（28px），
  // 根目录直接子项从层级 2（44px）起——不再与根行同列。
  if (fb.edit?.type === "mkdir" && fb.edit.dir === "") {
    host.appendChild(mkdirInputRow(fb, "", 2));
  }
  appendFileRows(host, fb, "", 2);
}

/** 选中文件 / 目录的元信息面板（第二栏 #session-list）。 */
export function renderFileMetaPanel(fb) {
  const root = document.getElementById("session-list");
  if (!root) return;
  root.innerHTML = "";
  const panel = el("div", "item-meta-panel file-meta-panel");
  root.appendChild(panel);
  if (!fb.selected) {
    panel.appendChild(el("div", "item-meta-empty", t("files.clickAFileInTheFiles")));
    return;
  }
  const info = fileEntryInfo(fb, fb.selected);
  panel.appendChild(el("h3", "item-meta-title", info?.name ?? (fb.selected.split("/").pop() ?? fb.selected)));
  const rows = fileMetaRows(fb, fb.selected);
  if (!rows) {
    panel.appendChild(el("div", "item-meta-empty", t("files.readingMetadata")));
    return;
  }
  const dl = el("dl", "item-meta-list");
  for (const [label, value] of rows) {
    dl.appendChild(el("div", "item-meta-row"));
    dl.lastChild.append(el("dt", "item-meta-key", label), el("dd", "item-meta-val", String(value ?? "—")));
  }
  panel.appendChild(dl);
}

/** 一行的操作区：目录 ⬆ ＋ ✕，文件 ⬇ ✕（票 #444：全部常显，不藏在 hover 里）。 */
function fileRowOps(fb, item) {
  const isDir = item.type === "dir";
  const ops = el("span", "file-row-ops");
  if (isDir) {
    // 上传进度占位：上传到这一层时把 ⬆ 就地换成百分比
    if (fb.uploading && fb.uploading.dir === item.path) {
      const pct = el("span", "file-op-upload", `${fb.uploading.index}/${fb.uploading.total} ${fb.uploading.percent}%`);
      pct.title = t("files.uploadingName", { name: fb.uploading.name });
      ops.appendChild(pct);
    } else {
      ops.appendChild(makeFileOp("⬆", t("files.uploadAFileToName", { name: item.name }), () => pickFilesFor(fb, item.path)));
    }
    ops.appendChild(makeFileOp("＋", t("files.createAFolderInName", { name: item.name }), () => startMkdir(fb, item.path)));
  } else {
    const download = el("a", "file-op", "⬇");
    download.href = rawFileUrl(fb.project, item.path, true);
    download.title = t("files.downloadName", { name: item.name });
    download.download = item.name;
    download.onclick = (event) => event.stopPropagation();
    ops.appendChild(download);
  }
  if (!isProtectedPath(item.path)) {
    ops.appendChild(makeFileOp("✕", t("files.deleteName", { name: item.name }), () => deleteFileEntry(fb, item)));
  }
  return ops;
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
    fb.notice = t("files.createdFolderName", { name: target });
    fb.noticeError = false;
    if (dir) fb.expanded.add(dir);
    await loadFileDir(dir, { force: true });
  } catch (error) {
    if (fileBrowser !== fb) return;
    fb.notice = t("files.failedToCreateFolderMessage", { message: error.message });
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
      fb.metaDirty = true;
    }
    // 新路径对应的 stat 细节：旧目录缓存里的条目还是旧名字
    fb.entryInfo = data?.path ? { path: data.path, name: data.name, size: data.size ?? null, mtime: data.mtime ?? null, birthtime: data.birthtime ?? null } : null;
    if (fb.expanded.has(item.path)) {
      const nextExpanded = new Set();
      for (const dir of fb.expanded) nextExpanded.add(dir.replace(item.path, data.path));
      fb.expanded = nextExpanded;
    }
    fb.notice = t("files.renamedToName", { name: name });
    fb.noticeError = false;
    await loadFileDir(parentDirOf(item.path), { force: true });
    if (fb.selected) await openFilePreview(fb, fb.selected);
  } catch (error) {
    if (fileBrowser !== fb) return;
    fb.notice = t("files.renameFailedMessage", { message: error.message });
    fb.noticeError = true;
    fb.treeDirty = true;
    renderFilePanels();
  }
}

async function deleteFileEntry(fb, item) {
  const isDir = item.type === "dir";
  const hint = isDir ? t("files.deleteDirectoryNameAndEverythingInside", { name: item.name }) : t("files.deleteFileName", { name: item.name });
  if (!(await uiConfirm({ message: hint, danger: true }))) return;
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
      fb.metaDirty = true;
    }
    fb.notice = t("files.deletedPath", { path: item.path });
    fb.noticeError = false;
    await loadFileDir(parentDirOf(item.path), { force: true });
  } catch (error) {
    if (fileBrowser !== fb) return;
    fb.notice = t("files.deleteFailedMessage", { message: error.message });
    fb.noticeError = true;
    fb.treeDirty = true;
    renderFilePanels();
  }
}

/** 渲染一个目录的条目行。outerNextDepth（票 #500）：本目录条目渲染完之后，
 *  树里后续第一行的深度（无后续 = null）——用于判定末位条目的引导竖段
 *  是否收口（└）。 */
function appendFileRows(container, fb, rel, depth, outerNextDepth = null) {
  const node = fb.dirs.get(rel);
  const indent = treeRowPadding(depth);
  // 票 #674 AC-6：错误态显示 .file-error + 「点击重试」（重试走 force），
  // 已加载的条目继续画在下面（不清空整棵树）；未加载过则只显示错误行。
  if (node?.error) {
    const row = el("div", "file-error", node.error);
    row.style.paddingLeft = `${indent}px`;
    container.appendChild(row);
    const retry = el("div", "file-loading", t("files.clickToRetry"));
    retry.style.paddingLeft = `${indent}px`;
    retry.onclick = () => loadFileDir(rel, { force: true });
    container.appendChild(retry);
    if (!node.loaded) return;
  }
  if (!node?.loaded) {
    const row = el("div", "file-loading", node?.loading === false ? t("files.emptyDirectory") : t("common.loading"));
    row.style.paddingLeft = `${indent}px`;
    container.appendChild(row);
    return;
  }
  if (node.items.length === 0 && !(fb.edit?.type === "mkdir" && fb.edit.dir === rel)) {
    const row = el("div", "file-empty", t("files.emptyDirectory"));
    row.style.paddingLeft = `${indent}px`;
    container.appendChild(row);
    return;
  }
  for (let idx = 0; idx < node.items.length; idx += 1) {
    const item = node.items[idx];
    const isDir = item.type === "dir";
    const open = isDir && fb.expanded.has(item.path);
    const row = el("div", isDir ? "file-row file-row-dir" : "file-row file-row-file");
    row.style.paddingLeft = `${indent}px`;
    row.dataset.path = item.path;
    // 票 #500：本行之后一行的深度 —— 非末位条目、或展开目录后面还会画子行
    // （有条目 / 有新建输入行）时，下一行深度 ≥ 本行深度，各列竖段全部延续；
    // 末位且无子行时看调用方传入的后续行深度（无后续 = null → 竖段 └ 收口）。
    const isLast = idx === node.items.length - 1;
    const childRowsFollow = isDir && open
      && ((fb.dirs.get(item.path)?.items?.length ?? 0) > 0
        || (fb.edit?.type === "mkdir" && fb.edit.dir === item.path));
    // 竖向层级引导线（票 #444）：与 Agent 树同一套 #442 参数，数量 = 深度-1。
    appendTreeGuides(row, depth, null, isLast && !childRowsFollow ? outerNextDepth : depth);
    if (!isDir && fb.selected === item.path) row.classList.add("selected");
    if (isDir && fb.currentDir === item.path) row.classList.add("file-row-current");
    // 票 #491 AC-7：文件行不留空箭头占位，对齐由引导线承担。
    if (isDir) row.appendChild(el("span", "file-arrow", open ? "⌄" : "›"));
    row.appendChild(el("span", "file-icon", fileIcon(item)));

    const renaming = fb.edit?.type === "rename" && fb.edit.path === item.path;
    if (renaming) {
      const input = inlineFileInput(fb, {
        value: fb.edit.value,
        placeholder: t("files.newName"),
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
      name.title = t("files.pathDoubleClickToRename", { path: item.path });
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
      if (event.target?.closest?.("button, a, input")) return;
      if (isDir) toggleFileBrowserDir(fb, item.path);
      else openFilePreview(fb, item.path);
    };
    container.appendChild(row);
    if (isDir) attachDirDropTarget(row, fb, item.path);
    if (isDir && open) {
      // 嵌套目录条目渲染完后的后续第一行：非末位目录后面是其兄弟行（depth），
      // 末位目录后面是更外层的后续行（outerNextDepth）。
      appendFileRows(container, fb, item.path, depth + 1, isLast ? outerNextDepth : depth);
      if (fb.edit?.type === "mkdir" && fb.edit.dir === item.path) {
        container.appendChild(mkdirInputRow(fb, item.path, depth + 1));
      }
    }
  }
  if (fb.edit?.type === "mkdir" && fb.edit.dir === rel) {
    container.appendChild(mkdirInputRow(fb, rel, depth));
  }
  if (node.truncated) {
    const row = el("div", "file-loading", t("files.tooManyDirectoryEntriesOnlyThe"));
    row.style.paddingLeft = `${indent + FILE_TREE_INDENT}px`;
    container.appendChild(row);
  }
}

/** 「在这里新建文件夹」的输入行。 */
function mkdirInputRow(fb, dir, depth) {
  const row = el("div", "file-row file-row-mkdir");
  row.style.paddingLeft = `${treeRowPadding(depth)}px`;
  appendTreeGuides(row, depth);
  // 票 #491 AC-7：新建文件夹行不可展开，不留空箭头占位。
  row.appendChild(el("span", "file-icon", "📁"));
  const input = inlineFileInput(fb, {
    value: "",
    placeholder: t("files.newFolderNamePressEnterTo"),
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
    box.appendChild(el("div", "file-preview-hint", t("files.clickAFileInTheLeft")));
    return;
  }
  if (fb.previewLoading) {
    box.appendChild(el("div", "file-preview-hint", t("files.readingPath", { path: fb.selected })));
    return;
  }
  if (fb.previewError) {
    const wrap = el("div", "file-preview-body");
    wrap.appendChild(el("div", "file-preview-error", fb.previewError));
    const retry = el("button", "btn-secondary", t("files.retry"));
    retry.onclick = () => openFilePreview(fb, fb.selected);
    wrap.appendChild(retry);
    box.appendChild(wrap);
    return;
  }
  const preview = fb.preview;
  if (!preview) {
    box.appendChild(el("div", "file-preview-hint", t("files.reading")));
    return;
  }

  const bar = el("div", "file-preview-bar");
  const title = el("strong", "", preview.path);
  bar.appendChild(title);
  bar.appendChild(el("span", "", `${formatBytes(preview.size)} · ${formatDateTime(preview.mtime)}`));
  if (preview.truncated) {
    bar.appendChild(el("span", "file-size", t("files.truncatedOnlyTheFirstSizeIs", { size: formatBytes(preview.previewBytes ?? 0) })));
  }
  if (preview.kind === "text" && MARKDOWN_RE.test(preview.path)) {
    const toggle = el("button", "btn-secondary", fb.markdownSource ? t("files.rendered") : t("files.source"));
    toggle.onclick = () => {
      fb.markdownSource = !fb.markdownSource;
      fb.previewDirty = true;
      renderFilePanels();
    };
    bar.appendChild(toggle);
  }
  // 只有媒体类型允许 inline，其它类型走 raw 会触发下载，所以不给「新标签打开」。
  if (preview.kind === "media") {
    const openRaw = el("a", "panel-link", t("files.openInNewTab"));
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
    img.title = t("files.clickToOpenInANew");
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
    renderUnplayableMedia(body, fb, preview, mime, t("files.containerFormatNotSupported"));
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
    renderUnplayableMedia(body, fb, preview, mime, t("files.decodeFailed"));
  };
  body.appendChild(node);
}

/** 浏览器放不出来的媒体：给原因 + 下载入口，而不是留一个点了没反应的播放器。 */
function renderUnplayableMedia(body, fb, preview, mime, detail) {
  const wrap = el("div", "file-binary");
  wrap.appendChild(el("div", "", t("files.theBrowserCannotPlayNameDirectly", { name: preview.name ?? preview.path })));
  wrap.appendChild(el("div", "muted", `${formatBytes(preview.size)} · ${mime || t("files.unknownType")}${detail ? ` · ${detail}` : ""}`));
  wrap.appendChild(el("div", "muted", t("files.commonCausesMovAviWmvContainers")));
  const link = el("a", "panel-link", t("files.downloadFile"));
  link.href = rawFileUrl(fb.project, preview.path, true);
  link.download = preview.name ?? "";
  wrap.appendChild(link);
  body.appendChild(wrap);
}

function renderBinaryPreview(body, fb, preview) {
  const wrap = el("div", "file-binary");
  wrap.appendChild(el("div", "", t("files.nameIsABinaryFileAnd", { name: preview.name ?? preview.path })));
  wrap.appendChild(el("div", "muted", `${formatBytes(preview.size)} · ${preview.mime}`));
  const link = el("a", "panel-link", t("files.downloadFile"));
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

/** pendingUploadDir 的写入口（票 #482 拆分）：模块外经此更新，不直接改导入绑定。 */
export function setPendingUploadDir(next) {
  pendingUploadDir = next;
}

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
    xhr.onerror = () => resolve({ status: 0, ok: false, data: { error: t("files.networkError") } });
    xhr.onabort = () => resolve({ status: 0, ok: false, data: { error: t("files.cancelled") } });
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
      if (!(await uiConfirm({ message: t("files.nameAlreadyExistsOverwrite", { name: file.name }), danger: true }))) {
        failures.push(t("files.nameSkipped", { name: file.name }));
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
    ? t("files.uploadedDoneFailedFailedFailures", { done: done, failed: failures.length, failures: failures.join("；") })
    : t("files.uploadedCountFilesToDir", { count: done, dir: dir || t("files.projectRoot") });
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
  label.title = t("files.uploadingName2", { name: state.name });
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
