// 路径常量归位测试（票 #326 AC-4）：清理配置 / 报告公开索引 / 品牌图标目录 / blob 内容目录
// 四条常量由 paths 模块导出，默认值跟随 DATA_DIR 缺省、PI_BOXD_DATA_DIR 覆盖行为不变。
import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";

// paths.mjs 在 import 时固化路径：先设好隔离 env 再动态 import。
const root = await mkdtemp(join(tmpdir(), "pibox-paths-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
// 第一段断言测缺省值：不设置 PI_BOXD_DATA_DIR，DATA_DIR 应落在 WORKSPACE/.pi-boxd。
delete process.env.PI_BOXD_DATA_DIR;

if (process.env.PI_BOXD_DATA_DIR?.includes("/home/agent/.pi-boxd")) {
  console.error("DATA_DIR 未隔离，拒绝执行");
  process.exit(1);
}

const paths = await import("../src/paths.mjs");

test.after(async () => {
  await rm(root, { recursive: true, force: true });
});

test("四条路径常量由 paths 模块导出", () => {
  assert.equal(typeof paths.MAINTENANCE_CONFIG_FILE, "string");
  assert.equal(typeof paths.REPORTS_PUBLIC_INDEX_FILE, "string");
  assert.equal(typeof paths.BRANDING_DIR, "string");
  assert.equal(typeof paths.BLOBS_DIR, "string");
});

test("缺省时落在默认数据目录（WORKSPACE/.pi-boxd）下", () => {
  const expectedDataDir = join(root, "workspace", ".pi-boxd");
  assert.equal(paths.DATA_DIR, expectedDataDir);
  assert.equal(paths.MAINTENANCE_CONFIG_FILE, join(expectedDataDir, "maintenance.json"));
  assert.equal(paths.REPORTS_PUBLIC_INDEX_FILE, join(expectedDataDir, "reports-public.json"));
  assert.equal(paths.BRANDING_DIR, join(expectedDataDir, "branding"));
  assert.equal(paths.BLOBS_DIR, join(expectedDataDir, "blobs"));
});

test("PI_BOXD_DATA_DIR 覆盖行为不变：四条常量跟随覆盖后的数据目录", async () => {
  const overrideDir = join(root, "custom-data");
  process.env.PI_BOXD_DATA_DIR = overrideDir;
  // 加 query 让 ESM 重新求值 paths.mjs，读到覆盖后的 env。
  const overridden = await import("../src/paths.mjs?override=1");
  assert.equal(overridden.DATA_DIR, overrideDir);
  assert.equal(overridden.MAINTENANCE_CONFIG_FILE, join(overrideDir, "maintenance.json"));
  assert.equal(overridden.LEGACY_MAINTENANCE_CONFIG_FILE, join(overrideDir, "cleanup.json"));
  assert.equal(overridden.REPORTS_PUBLIC_INDEX_FILE, join(overrideDir, "reports-public.json"));
  assert.equal(overridden.BRANDING_DIR, join(overrideDir, "branding"));
  assert.equal(overridden.BLOBS_DIR, join(overrideDir, "blobs"));
});