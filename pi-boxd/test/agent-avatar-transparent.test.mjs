// 票 #727：活跃 Agent 头像按钮背景白色修复（CSS 静态断言）。
//
// 覆盖 AC：
// - AC-1：.active-agent-avatar 显式 background: transparent + border: none，
//         不再回落到 UA 默认按钮底色；且无 hover 改背景的规则；
// - AC-2：.agent-avatar 防御性显式 background: transparent；
// - AC-3：.active-agent-badge 蓝底白字保持不变（唯一应有底色的元素）；
// - AC-4：html 规则设 color-scheme: dark，全站表单控件 UA 样式跟随深色。
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { WEB_DIR } from "./frontend-source.mjs";

const css = await readFile(join(WEB_DIR, "style.css"), "utf8");

/** 切出 `.selector { ... }` 规则块的声明文本；找不到返回 null。 */
function rule(selector) {
  const anchor = css.indexOf(`${selector} {`);
  if (anchor < 0) return null;
  const end = css.indexOf("}", anchor);
  assert.ok(end > anchor, `${selector} 规则块没有收尾 }`);
  return css.slice(anchor + selector.length, end);
}

test("AC-1: .active-agent-avatar 显式透明底、无边框，且无 hover 改背景", () => {
  const decl = rule(".active-agent-avatar");
  assert.ok(decl, "style.css 应有 .active-agent-avatar 规则");
  assert.match(decl, /background:\s*transparent;/);
  assert.match(decl, /border:\s*none;/);
  assert.ok(
    !css.includes(".active-agent-avatar:hover"),
    ".active-agent-avatar 不应有 hover 规则（保持不改背景）",
  );
});

test("AC-2: .agent-avatar 防御性显式透明底", () => {
  const decl = rule(".agent-avatar");
  assert.ok(decl, "style.css 应有 .agent-avatar 规则");
  assert.match(decl, /background:\s*transparent;/);
});

test("AC-3: .active-agent-badge 蓝底白字保持不变", () => {
  const decl = rule(".active-agent-badge");
  assert.ok(decl, "style.css 应有 .active-agent-badge 规则");
  assert.match(decl, /background:\s*#1f6feb;/);
  assert.match(decl, /color:\s*#fff;/);
});

test("AC-4: html 设 color-scheme: dark", () => {
  const decl = rule("html");
  assert.ok(decl, "style.css 应有 html 规则");
  assert.match(decl, /color-scheme:\s*dark;/);
});