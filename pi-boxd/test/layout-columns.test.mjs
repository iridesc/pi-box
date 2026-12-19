// 四栏宽度收口守卫（#143 / spec #142）：主布局 grid-template-columns
// 必须只引用 --col-tree / --col-sessions / --col-view / --col-tasks 四个变量；
// 栏宽像素值只允许出现在变量定义处（:root、≤1180px 断点、mode-files、mode-reports），
// 防止后续改动绕过单一宽度来源重新硬编码列宽。
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const WEB_DIR = join(dirname(dirname(fileURLToPath(import.meta.url))), "web");

const css = (await readFile(join(WEB_DIR, "style.css"), "utf8")).replace(/\/\*[\s\S]*?\*\//g, "");

/** 收集所有「非嵌套」规则块：{ selector, body }（@media 内部规则也能被平铺捕获）。
    selector 拆成逗号分隔的单选择器数组，便于精确匹配。 */
function collectRules(text) {
  const rules = [];
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const selectors = m[1]
      .split(",")
      .map((s) => s.trim().replace(/\s+/g, " "))
      .filter(Boolean);
    for (const selector of selectors) rules.push({ selector, body: m[2] });
  }
  return rules;
}

/** 取出某选择器（精确匹配）规则里的 grid-template-columns 声明值。 */
function gridValueOf(rules, selector) {
  const hits = rules
    .filter((r) => r.selector === selector)
    .map((r) => {
      const m = r.body.match(/grid-template-columns:\s*([^;}]*)/);
      return m ? m[1].trim() : null;
    })
    .filter((v) => v !== null);
  return hits;
}

const rules = collectRules(css);

test("AC-1：主布局 grid-template-columns 只引用四个栏宽变量", () => {
  const values = gridValueOf(rules, "main");
  assert.equal(values.length, 1, "应恰好有一条主布局 main 规则声明 grid-template-columns");
  assert.equal(
    values[0],
    "var(--col-tree) var(--col-sessions) var(--col-view) var(--col-tasks)",
    "主布局列宽必须全部由四个变量拼装",
  );
});

test("AC-1：四栏宽度变量在 :root 定义默认值", () => {
  const rootBlock = css.match(/:root\s*\{[^}]*\}/);
  assert.ok(rootBlock, "应有 :root 变量定义");
  const root = rootBlock[0];
  assert.match(root, /--col-tree:\s*260px;/);
  assert.match(root, /--col-sessions:\s*280px;/);
  assert.match(root, /--col-view:\s*minmax\(420px,\s*1fr\);/);
  assert.match(root, /--col-tasks:\s*0px;/);
});

test("AC-1/AC-2：≤1180px 断点只覆盖变量，不直接写列宽", () => {
  const media = css.match(/@media\s*\(max-width:\s*1180px\)\s*\{([\s\S]*?)\n\}/);
  assert.ok(media, "应有 ≤1180px 断点");
  const block = media[1];
  assert.doesNotMatch(block, /grid-template-columns:/, "断点内不得直接写 grid-template-columns");
  assert.match(block, /--col-tree:\s*230px;/);
  assert.match(block, /--col-sessions:\s*250px;/);
  assert.match(block, /--col-view:\s*minmax\(380px,\s*1fr\);/);
});

test("AC-2：mode-files 槽位 260/340/1fr/0（对话隐藏，第 3 槽由预览自动落位）", () => {
  const vals = gridValueOf(rules, "body.mode-files main");
  // 允许存在移动端 grid-template-columns:none 覆盖；栏宽本身必须走变量
  const decls = rules
    .filter((r) => r.selector === "body.mode-files main")
    .map((r) => r.body);
  assert.ok(decls.length >= 1, "应有 body.mode-files main 规则");
  const joined = decls.join("\n");
  assert.match(joined, /--col-tree:\s*260px;/);
  assert.match(joined, /--col-sessions:\s*340px;/);
  // 变量按轨道槽位命名：#panel-view display:none 后，可见的 #panel-tasks（预览）
  // 自动落第 3 槽，故第 3 槽必须给剩余宽度、第 4 槽为 0（与改动前三轨渲染一致）。
  assert.match(joined, /--col-view:\s*minmax\(0,\s*1fr\);/);
  assert.match(joined, /--col-tasks:\s*0px;/);
  assert.ok(vals.every((v) => v === "none"), `文件模式的列宽声明只能走变量（或移动端 none），实际：${vals}`);
});

test("AC-2：mode-reports 栏宽 260/330/1fr/0", () => {
  const decls = rules
    .filter((r) => r.selector === "body.mode-reports main")
    .map((r) => r.body);
  assert.ok(decls.length >= 1, "应有 body.mode-reports main 规则");
  const joined = decls.join("\n");
  assert.match(joined, /--col-tree:\s*260px;/);
  assert.match(joined, /--col-sessions:\s*330px;/);
  assert.match(joined, /--col-view:\s*minmax\(0,\s*1fr\);/);
  assert.match(joined, /--col-tasks:\s*0px;/);
});

test("AC-1：主布局相关规则不再残留硬编码列宽像素值", () => {
  const mainRules = rules.filter((r) => /(^|\s)main$/.test(r.selector) && r.body.includes("grid-template-columns"));
  assert.ok(mainRules.length >= 1, "应能找到主布局相关规则");
  for (const r of mainRules) {
    const v = r.body.match(/grid-template-columns:\s*([^;}]*)/)[1];
    assert.doesNotMatch(
      v,
      /\d+px/,
      `选择器「${r.selector}」仍硬编码列宽像素：${v.trim()}`,
    );
  }
});