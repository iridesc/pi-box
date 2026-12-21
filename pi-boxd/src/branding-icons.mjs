// 自定义品牌图标（浏览器标签页 icon）的文件存储（票 #322，从 routes.mjs 搬入）。
//
// dataURL 解析、MIME → 扩展名校验、512KB 上限、清理旧图标、写入偏好都在这里；
// 路由层（routes.mjs 的 /api/branding/icon）只做请求/响应适配。
import { mkdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { APP_ICON_EXTS, loadPrefs, savePrefs } from "./io.mjs";
import { DATA_DIR } from "./paths.mjs";

export const BRANDING_DIR = join(DATA_DIR, "branding");
export const ICON_MAX_BYTES = 512 * 1024;
// dataURL 的 MIME → 落盘扩展名（只允许位图与 SVG）
const ICON_MIME_EXT = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/webp": "webp",
  "image/svg+xml": "svg",
  "image/x-icon": "ico",
  "image/vnd.microsoft.icon": "ico",
};

/** 删除 branding 目录下除 keep 之外的所有图标文件 */
export async function clearBrandingIcons(keep) {
  for (const ext of APP_ICON_EXTS) {
    if (ext === keep) continue;
    await unlink(join(BRANDING_DIR, `icon.${ext}`)).catch(() => {});
  }
}

/** 基于 dataURL 保存自定义图标，返回新的 appIcon 偏好。 */
export async function saveBrandingIcon(dataUrl) {
  const match = /^data:([^;,]+);base64,([A-Za-z0-9+/=\s]+)$/.exec(String(dataUrl ?? "").trim());
  if (!match) throw Object.assign(new Error("图标格式不正确，需要 base64 编码的 dataURL"), { status: 400 });
  const ext = ICON_MIME_EXT[match[1].toLowerCase()];
  if (!ext) throw Object.assign(new Error(`不支持的图标类型：${match[1]}（支持 png / jpeg / webp / svg / ico）`), { status: 400 });
  const data = Buffer.from(match[2], "base64");
  if (data.length === 0) throw Object.assign(new Error("图标内容为空"), { status: 400 });
  if (data.length > ICON_MAX_BYTES) throw Object.assign(new Error("图标不能超过 512KB"), { status: 413 });
  await mkdir(BRANDING_DIR, { recursive: true });
  await clearBrandingIcons(ext);
  await writeFile(join(BRANDING_DIR, `icon.${ext}`), data);
  const prefs = await loadPrefs();
  const saved = await savePrefs({ ...prefs, appIcon: { type: "upload", ext, version: Date.now() } });
  return saved.appIcon;
}