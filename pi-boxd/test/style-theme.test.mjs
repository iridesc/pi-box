// 告警色系主题变量守卫：:root 之外的样式不得再硬编码同色系颜色。
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const WEB_DIR = join(dirname(dirname(fileURLToPath(import.meta.url))), "web");

test("告警色系颜色只出现在 :root 主题变量定义里", async () => {
  const css = await readFile(join(WEB_DIR, "style.css"), "utf8");
  const rootMatch = css.match(/:root\s*\{[^}]*\}/);
  assert.ok(rootMatch, "应有 :root 主题变量定义");
  const body = css.replace(rootMatch[0], "");
  const forbidden = [
    /#d29922\b/i,
    /#e3b341\b/i,
    /#f0883e\b/i,
    /#2d2416\b/i,
    /rgba\(\s*210\s*,\s*153\s*,\s*34/i,
  ];
  for (const pattern of forbidden) {
    assert.doesNotMatch(body, pattern, `:root 之外不应硬编码告警色：${pattern}`);
  }
});
