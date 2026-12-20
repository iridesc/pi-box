// 票 #266：系统设置弹窗尺寸令牌与 .sectioned-modal 对齐的静态断言（AC-1/AC-3/AC-4）。
//
// 纯静态：只读 web/style.css，断言桌面尺寸声明一致、移动端全屏规则仍有效。
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const CSS = join(dirname(dirname(fileURLToPath(import.meta.url))), "web", "style.css");
const css = await readFile(CSS, "utf8");

/** 找 `选择器 { 声明 }` 的单行规则块，返回声明键值对。 */
function singleLineRule(selector) {
  const re = new RegExp(`^${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\{([^}]*)\\}`, "m");
  const match = re.exec(css);
  assert.ok(match, `style.css 里找不到单行规则 ${selector} { ... }`);
  const decls = {};
  for (const part of match[1].split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const idx = trimmed.indexOf(":");
    decls[trimmed.slice(0, idx).trim()] = trimmed.slice(idx + 1).trim();
  }
  return decls;
}

/** 找任一 `@media (max-width: 760px) { ... }` 块内、选择器为 selector 的规则声明。 */
function ruleInsideMobileMedia(selector) {
  const esc = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`\\n\\s*${esc} \\{([^}]*)\\}`);
  // 760px 媒体查询可能有多处：逐个块找，命中即返回。
  let from = 0;
  while (true) {
    const mediaStart = css.indexOf("@media (max-width: 760px) {", from);
    assert.ok(mediaStart >= 0, "style.css 里找不到 760px 移动端媒体查询");
    const match = re.exec(css.slice(mediaStart));
    if (match) {
      const decls = {};
      for (const part of match[1].split(";")) {
        const trimmed = part.trim();
        if (!trimmed) continue;
        const idx = trimmed.indexOf(":");
        decls[trimmed.slice(0, idx).trim()] = trimmed.slice(idx + 1).trim();
      }
      return decls;
    }
    from = mediaStart + 1;
  }
}

const SIZE_KEYS = ["width", "max-width", "height"];

test("AC-1/AC-4：.modal-settings 桌面尺寸声明与 .sectioned-modal 一致", () => {
  const sectioned = singleLineRule(".sectioned-modal");
  const settings = singleLineRule(".modal-settings");
  // 基准：sectioned-modal 的既有令牌（900 / min(96vw,900px) / min(88vh,820px)）。
  assert.equal(sectioned.width, "900px");
  assert.equal(sectioned["max-width"], "min(96vw, 900px)");
  assert.equal(sectioned.height, "min(88vh, 820px)");
  // 对齐断言：逐个尺寸键相同。
  for (const key of SIZE_KEYS) {
    assert.equal(settings[key], sectioned[key], `.modal-settings 的 ${key} 应与 .sectioned-modal 一致`);
  }
});

test("AC-3：760px 移动端全屏规则仍有效（100vw / 100dvh）", () => {
  const mobile = ruleInsideMobileMedia(".modal-content.modal-settings");
  assert.equal(mobile.width, "100vw");
  assert.equal(mobile.height, "100dvh");
  assert.equal(mobile["max-width"], "none");
  assert.equal(mobile["max-height"], "none");
});