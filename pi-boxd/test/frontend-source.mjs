// 票 #327：前端逻辑拆分为 web/app.js（入口）+ web/js/ 下多个职责文件。
// 既有「从源码按函数名/常量名切片」的测试需要从**全部前端文件**取拼接源码才能切到实现。
// 这里只提供源码拼接，不改任何断言口径。
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
export const WEB_DIR = join(dirname(TEST_DIR), "web");

/** 拆分后的前端脚本清单（与 index.html / app.js 的引用一致）。 */
export const FRONTEND_SCRIPT_FILES = [
  "app.js",
  "js/snapshot.js",
  "js/tree.js",
  "js/files.js",
  "js/reports.js",
  "js/conversation-body.js",
  "js/settings.js",
  "js/sse.js",
];

/** 全部前端脚本的拼接源码（文件之间以空行分隔）。 */
export async function loadFrontendSource() {
  const parts = [];
  for (const rel of FRONTEND_SCRIPT_FILES) {
    parts.push(await readFile(join(WEB_DIR, rel), "utf8"));
  }
  return parts.join("\n");
}