// 票 #327：前端逻辑拆分为 web/app.js（入口）+ web/js/ 下多个职责文件。
// 既有「从源码按函数名/常量名切片」的测试需要从**全部前端文件**取拼接源码才能切到实现。
// 这里只提供源码拼接，不改任何断言口径。
import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
export const WEB_DIR = join(dirname(TEST_DIR), "web");

/** 拆分后的前端脚本清单（与 index.html / app.js 的引用一致）。
 *  票 #482：app.js / settings.js 再拆分后新增的职责模块一并入清单（仅扩充清单，
 *  不改任何断言口径；拼接源码仍覆盖全部前端脚本）。 */
export const FRONTEND_SCRIPT_FILES = [
  "app.js",
  "js/about-modal.js",
  "js/render-pipeline.js",
  "js/select-field.js",
  "js/app-wiring.js",
  "js/snapshot.js",
  "js/tree.js",
  "js/files.js",
  "js/reports.js",
  "js/conversation-body.js",
  "js/help-tip.js",
  "js/i18n.js",
  "js/strings.en.js",
  "js/strings.zh.js",
  "js/inline-rename.js",
  "js/settings.js",
  "js/sse.js",
  "js/active-sessions.js",
  "js/add-source-panel.js",
  "js/agent-editor.js",
  "js/assistant-editor.js",
  "js/awaiting-inbox.js",
  "js/backup-section.js",
  "js/blobs-drawer.js",
  "js/branding.js",
  "js/column-resize.js",
  "js/conversation-tree.js",
  "js/proxy-routes.js",
  "js/compaction-form.js",
  "js/context-usage.js",
  "js/conversation-actions.js",
  "js/editor-skeleton.js",
  "js/format-bytes.js",
  "js/mcp-drawer.js",
  "js/mcp-picker.js",
  "js/mcp-tokens-drawer.js",
  "js/model-cooldown.js",
  "js/model-groups-drawer.js",
  "js/model-source-form.js",
  "js/new-project-modal.js",
  "js/notifications.js",
  "js/panel-collapse.js",
  "js/project-form.js",
  "js/project-export.js",
  "js/prompt-modal.js",
  "js/schedules.js",
  "js/sectioned-modal.js",
  "js/session-list.js",
  "js/settings-tabs.js",
  "js/skills-drawer.js",
  "js/steer-queue.js",
  "js/system-drawer.js",
  "js/toggle-switch.js",
  "js/ui-dialog.js",
  "js/unread.js",
  "js/views.js",
];

/** 全部前端脚本的拼接源码（文件之间以空行分隔）。 */
export async function loadFrontendSource() {
  const parts = [];
  for (const rel of FRONTEND_SCRIPT_FILES) {
    parts.push(await readFile(join(WEB_DIR, rel), "utf8"));
  }
  return parts.join("\n");
}

/** 从拼接源码里按 `function <name>(` 切出一个顶层函数的完整源码（花括号配平）。 */
export function sliceFunction(source, name) {
  const anchor = source.indexOf(`function ${name}(`);
  assert.ok(anchor >= 0, `前端源码里找不到函数 ${name}`);
  let i = anchor + `function ${name}`.length;
  let parens = 0;
  for (; i < source.length; i += 1) {
    if (source[i] === "(") parens += 1;
    else if (source[i] === ")") {
      parens -= 1;
      if (parens === 0) break;
    }
  }
  const bodyStart = source.indexOf("{", i);
  assert.ok(bodyStart > 0, `函数 ${name} 没有函数体`);
  let depth = 0;
  for (let j = bodyStart; j < source.length; j += 1) {
    if (source[j] === "{") depth += 1;
    else if (source[j] === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(anchor, j + 1);
    }
  }
  throw new Error(`函数 ${name} 的源码没切完（花括号不配平）`);
}
