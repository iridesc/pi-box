// pi-boxd 路径常量。所有路径都支持环境变量覆盖，缺省值适配容器内。
import { join, dirname, basename, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

// pi-boxd 源码位置（用于计算 web 目录默认值）
const _srcDir = dirname(fileURLToPath(import.meta.url));
const _piBoxdDir = basename(_srcDir) === "src" ? dirname(_srcDir) : _srcDir;

export const WORKSPACE = process.env.PI_BOX_WORKSPACE ?? "/workspace";
// 默认 = WORKSPACE（每个子目录 = 一个项目）；可通过 PI_BOX_PROJECTS_DIR 覆盖
export const PROJECTS_DIR = process.env.PI_BOX_PROJECTS_DIR ?? WORKSPACE;
// 元项目（pi-box-expert）：身份特殊的"管理员项目"，不存于 PROJECTS_DIR。
// 助理与Agent 都在用户 HOME 下；与业务项目物理隔离，业务项目助理看不到这里的直属 Agent。
// 可用 PI_BOX_META_DIR 覆盖。
export const META_PROJECT = "meta";
export const META_DIR = process.env.PI_BOX_META_DIR
  ? resolve(process.env.PI_BOX_META_DIR)
  : join(process.env.HOME ?? "/home/agent", ".pi", "agent", "meta");
export const META_AGENTS_DIR = join(META_DIR, "agents");
// 持久化数据目录（SQLite + config.json）
export const DATA_DIR = process.env.PI_BOXD_DATA_DIR ?? join(WORKSPACE, ".pi-boxd");
// 以下三条是数据目录下的旧 JSON 配置文件路径（票 #528 后只剩一次性迁移的读取入口，
// 唯一消费方是 config-docs.mjs 的 migrateLegacyConfigFiles；业务读写一律走 durable 文档）。
// 旧系统维护配置文件（maintenance.json）。
export const MAINTENANCE_CONFIG_FILE = join(DATA_DIR, "maintenance.json");
// 更旧的「数据清理」配置文件（票 #449 迁移用）：maintenance.json 也不存在时从这里迁旧值。
export const LEGACY_MAINTENANCE_CONFIG_FILE = join(DATA_DIR, "cleanup.json");
// 旧报告公开索引文件（真相在各项目 .meta.json 里，表丢了可扫描重建）。
export const REPORTS_PUBLIC_INDEX_FILE = join(DATA_DIR, "reports-public.json");
// 自定义品牌图标存储目录（branding-icons.mjs 写入）。
export const BRANDING_DIR = join(DATA_DIR, "branding");
// blob（工件）内容存储目录（blob.mjs 写入，ADR 0036）：内容以 DATA_DIR/blobs/<uuid> 落盘，
// 元信息在 durable 文档（pibox.blobs）。跟随 PI_BOXD_DATA_DIR 覆盖，不另设环境变量。
export const BLOBS_DIR = join(DATA_DIR, "blobs");
// MCP 输出超限兜底：完整输出落盘目录（mcp-output.mjs 写入，票 #467）。
// 放在工作区而不是 DATA_DIR：Agent 的 read 工具对 DATA_DIR（业务项目会话）有路径守卫拒绝，
// 工作区内的文件则任何会话都能直接 read。
export const MCP_OUTPUT_DIR = join(WORKSPACE, ".pi-box-mcp-output");
export const PORT = Number(process.env.PORT ?? 8787);
// 派生子进程的一次性沙箱根目录（票 #72）：平台数据目录相关环境变量在子进程里都被改写到
// 它下面。不能在平台数据目录（DATA_DIR）里，也不应该复用工作区；缺省落在系统的临时目录。
export const SANDBOX_ROOT = process.env.PI_BOX_SANDBOX_DIR
  ? resolve(process.env.PI_BOX_SANDBOX_DIR)
  : join(tmpdir(), "pi-box-sandboxes");

/**
 * 对外可访问的基地址（如 http://pi-box.example.com:30142）。
 *
 * 用途：给报告组拼「可分享的链接」。报告组里存着的报告可能是几十万字节的完整明细，
 * 链接必须能在没登录的浏览器里打开（企微群里贴的链接就是这种情况），所以要拼成
 * 免认证的 /r/<publicSlug>/<stamp> 形态，而不是需要 Basic Auth 的管理页路径。
 *
 * 没配就没有可分享的链接 —— 此时 report_url / report_public_url 都返回空字符串，
 * 不猜、不用 localhost 兜底（错的链接比没有链接更糟）。
 */
export function publicUrl() {
  return String(process.env.PI_BOX_PUBLIC_URL ?? "").trim().replace(/\/+$/, "");
}

/** 项目名 → 项目工作目录。元项目独立于 PROJECTS_DIR。 */
export function projectCwd(project) {
  return project === META_PROJECT ? META_DIR : join(PROJECTS_DIR, project);
}

/**
 * 工作目录 → 项目名（兼容没有 ConversationMeta 的历史会话）。
 *
 * 只认元项目目录本身与 PROJECTS_DIR 的直接子目录；不做字符串前缀匹配，
 * 避免元项目目录被 PI_BOX_META_DIR 覆盖成任意路径时解析错项目。
 */
export function projectFromCwd(cwd) {
  if (!cwd) return null;
  const abs = resolve(cwd);
  if (abs === META_DIR) return META_PROJECT;
  if (dirname(abs) === resolve(PROJECTS_DIR)) return basename(abs);
  return null;
}
// 静态页面目录
export const WEB_DIR = process.env.PI_BOXD_WEB_DIR
  ? resolve(process.env.PI_BOXD_WEB_DIR)
  : join(_piBoxdDir, "web");
