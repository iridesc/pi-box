// 品牌图标存储模块的直接调用测试（票 #322 AC-5）：不经过 HTTP，
// 断言与抽取前（routes.mjs 内联实现）相同的输出与抛错。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

// io.mjs / paths.mjs 在 import 时固化路径：先设好隔离 env 再动态 import。
const root = await mkdtemp(join(tmpdir(), "pibox-branding-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
process.env.PI_BOX_USER_SKILLS_DIR = join(root, "skills-user");
process.env.PI_BOX_BUILTIN_SKILLS_DIR = join(root, "skills-builtin");
process.env.PI_BOX_MCP_CONFIG = join(root, "mcp.json");

if (process.env.PI_BOXD_DATA_DIR.includes("/home/agent/.pi-boxd")) {
  console.error("DATA_DIR 未隔离，拒绝执行");
  process.exit(1);
}

const { ICON_MAX_BYTES, clearBrandingIcons, saveBrandingIcon } = await import("../src/branding-icons.mjs");

// 票 #528：配置文档存储绑定（本文件不起完整 harness，用独立内存 Session）。
const { bindTestConfigDocs } = await import("./helpers/config-store.mjs");
bindTestConfigDocs();

const { BRANDING_DIR } = await import("../src/paths.mjs");
const { loadPrefs } = await import("../src/io.mjs");

test.after(async () => {
  await rm(root, { recursive: true, force: true });
});

/** dataURL 编码的合法 PNG 图标（1x1 透明像素）。 */
const PNG_DATA_URL = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

/** 断言抛错带指定 status 与消息。 */
async function assertThrows(fn, status, message) {
  await assert.rejects(fn, (error) => {
    assert.equal(error.status, status, `status 应为 ${status}，实际 ${error.status}`);
    assert.equal(error.message, message);
    return true;
  });
}

test("保存合法 dataURL：落盘 + 清理旧图标 + 写入偏好，返回 appIcon", async () => {
  // 先造一个「旧图标」，验证保存新图标时它被清掉。
  await mkdir(BRANDING_DIR, { recursive: true });
  await writeFile(join(BRANDING_DIR, "icon.jpg"), "stale");

  const appIcon = await saveBrandingIcon(PNG_DATA_URL);
  assert.equal(appIcon.type, "upload");
  assert.equal(appIcon.ext, "png");
  assert.ok(Number.isFinite(appIcon.version), "version 是时间戳数字");

  const expected = Buffer.from(PNG_DATA_URL.split(";base64,")[1], "base64");
  const onDisk = await readFile(join(BRANDING_DIR, "icon.png"));
  assert.deepEqual(onDisk, expected, "落盘字节与 base64 解码一致");

  await assert.rejects(() => readFile(join(BRANDING_DIR, "icon.jpg")), "旧扩展名的图标被清理");

  const prefs = await loadPrefs();
  assert.deepEqual(prefs.appIcon, appIcon, "偏好里的 appIcon 与返回值一致");
});

test("格式非法（非 dataURL）：抛 400", async () => {
  await assertThrows(
    () => saveBrandingIcon("not-a-data-url"),
    400,
    "Invalid icon format: a base64-encoded dataURL is required",
  );
});

test("类型不支持（image/gif）：抛 400", async () => {
  await assertThrows(
    () => saveBrandingIcon("data:image/gif;base64,R0lGODdh"),
    400,
    "Unsupported icon type: image/gif (supported: png / jpeg / webp / svg / ico)",
  );
});

test("内容为空（base64 解码为 0 字节）：抛 400", async () => {
  await assertThrows(
    () => saveBrandingIcon("data:image/png;base64,===="),
    400,
    "Icon content is empty",
  );
});

test("超过 512KB 上限：抛 413", async () => {
  const oversized = Buffer.alloc(ICON_MAX_BYTES + 1, 7);
  await assertThrows(
    () => saveBrandingIcon(`data:image/png;base64,${oversized.toString("base64")}`),
    413,
    "Icon must not exceed 512KB",
  );
});

test("clearBrandingIcons(null)：清空所有扩展名的图标文件", async () => {
  await saveBrandingIcon(PNG_DATA_URL);
  await clearBrandingIcons(null);
  await assert.rejects(() => readFile(join(BRANDING_DIR, "icon.png")), "png 图标被清空");
});