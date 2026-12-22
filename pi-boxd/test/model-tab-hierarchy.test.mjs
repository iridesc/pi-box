// 模型 Tab 三层层级显式化（票 #267，父 spec #265）：
// 提供商 → 模型 → 模型能力，三层在 DOM 与样式上都有明确的从属标识。
// 静态断言写法参考 style-theme.test.mjs。
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadFrontendSource } from "./frontend-source.mjs";

const WEB_DIR = join(dirname(dirname(fileURLToPath(import.meta.url))), "web");
const html = await readFile(join(WEB_DIR, "index.html"), "utf8");
const appJs = await loadFrontendSource();
const css = await readFile(join(WEB_DIR, "style.css"), "utf8");

test("AC-2：右侧面板有「提供商配置」与「模型」两个带标题 section，模型列表在后一个里", () => {
  const providerSection = html.match(/<section class="form-section" id="source-provider-section">[\s\S]*?<\/section>/);
  const modelsSection = html.match(/<section class="form-section" id="source-models-section">[\s\S]*?<\/section>/);
  assert.ok(providerSection, "应有提供商配置 section");
  assert.ok(modelsSection, "应有模型 section");
  assert.match(providerSection[0], /<h4>提供商配置<\/h4>/, "提供商 section 应有标题");
  assert.match(modelsSection[0], /<h4>模型<\/h4>/, "模型 section 应有标题");
  // 提供商级字段（ID / 显示名称 / Base URL / 协议 / API Key）都在提供商 section 内。
  for (const id of ["source-id", "source-name", "source-baseurl", "source-api\"", "source-key\""]) {
    assert.ok(providerSection[0].includes(`id="${id.replace(/\\"$/, '"')}`), `${id} 应在提供商 section 内`);
  }
  assert.ok(providerSection[0].includes("form-section-hint"), "section 应有简短区块说明");
  // 模型列表在模型 section 内。
  assert.ok(modelsSection[0].includes('id="source-models-list"'), "模型列表应在模型 section 内");
  // 两个 section 是相邻兄弟（分隔线靠 CSS 相邻选择器）。
  const iProvider = html.indexOf('id="source-provider-section"');
  const iModels = html.indexOf('id="source-models-section"');
  assert.ok(iProvider < iModels, "提供商 section 应在模型 section 之前");
});

test("AC-1：左侧树模型节点有从属标识（source-row model），CSS 给引导线 + 缩进 + 更弱字号/颜色", () => {
  assert.match(appJs, /el\("div", "source-row model"\)/, "模型节点应带 source-row model 类");
  // 桌面规则带引导线（移动端同名覆盖规则只收窄缩进，位于桌面规则之后，见票 #290）。
  const rowRules = css.match(/\.source-row\.model \{[^}]*\}/g) ?? [];
  const desktop = rowRules.find((r) => /border-left/.test(r));
  assert.ok(desktop, `桌面 .source-row.model 应有引导线，实际规则: ${rowRules.join(" | ")}`);
  assert.match(desktop, /margin-left:\s*\d+px/, "模型节点应有缩进");
  const tabModel = css.match(/\.provider-tab\.model \{[^}]*\}/);
  assert.ok(tabModel, "应有 .provider-tab.model 规则");
  assert.match(tabModel[0], /font-size: 12px/, "模型节点字号应更小（12px < 提供商 13px）");
  assert.match(tabModel[0], /color: #6e7681/, "模型节点颜色应更弱（#6e7681 muted）");
});

test("AC-2/AC-3：section 间有分隔线；能力编辑有归属引导线", () => {
  assert.match(css, /\.provider-form \.form-section \+ \.form-section \{[^}]*border-top: 1px solid #30363d/, "两个 section 之间应有分隔线");
  const detail = css.match(/\.cfg-model-detail \{[\s\S]*?\}/);
  assert.ok(detail, "应有 .cfg-model-detail 规则");
  assert.match(detail[0], /border-left: 2px solid #21262d/, "能力编辑应有归属引导线");
  // 能力编辑仍在模型条目内展开（renderSourceModels 把 editor 挂进 item）。
  assert.match(appJs, /if \(cfgEditingModel === m\.id\) item\.appendChild\(modelCapabilityEditor\(m\)\)/, "能力编辑应挂在模型条目内");
});

test("AC-4：模型条目行的操作入口收进独立容器，默认勾选控件有预留槽位", () => {
  assert.match(appJs, /el\("div", "cfg-model-actions"\)/, "操作入口应有独立容器");
  assert.match(appJs, /el\("span", "cfg-model-default-slot"\)/, "应有默认勾选控件预留槽位");
  const actions = css.match(/\.cfg-model-actions \{[^}]*\}/);
  assert.ok(actions, "应有 .cfg-model-actions 规则");
  assert.match(actions[0], /flex-shrink: 0/, "操作区不应被挤压");
  assert.match(actions[0], /margin-left: auto/, "操作区应靠右成组");
  const idRule = css.match(/\.cfg-model-head \.cfg-model-id \{[^}]*\}/);
  assert.ok(idRule && /flex-shrink: 0/.test(idRule[0]), "模型 ID 不应被挤压");
});

test("AC-5：移动端（≤760px）保留层级可读性（引导线缩进收窄）", () => {
  const media = css.match(/@media \(max-width: 760px\) \{[\s\S]*\n\}/);
  assert.ok(media, "应有 ≤760px 媒体查询");
  assert.match(media[0], /\.source-row\.model \{[^}]*margin-left/, "移动端应保留模型节点缩进规则");
  assert.match(media[0], /\.provider-form \.form-section/, "移动端应有 form-section 适配");
});

// 票 #290（#267 follow-up）：与桌面规则特异性相同的移动端覆盖规则，
// 层叠由文件顺序决胜——覆盖规则写在桌面规则之前即为死代码。
test("AC-5（#290）：移动端覆盖规则位于同名桌面规则之后且包在 ≤760px 媒体块内", () => {
  const overrides = [
    { selector: ".source-row.model", mobile: "margin-left: 8px", desktop: "margin-left: 16px" },
    { selector: ".provider-form .form-section + .form-section", mobile: "margin-top: 10px", desktop: "margin-top: 14px" },
    { selector: ".provider-form .form-section-head", mobile: "margin-bottom: 6px", desktop: "margin-bottom: 10px" },
  ];
  /** 找出选择器在文件里的全部规则块（按 `selector {` 到最近 `}` 截取）。 */
  const rulesOf = (selector) => {
    const found = [];
    let i = 0;
    for (;;) {
      const start = css.indexOf(selector + " {", i);
      if (start === -1) break;
      const end = css.indexOf("}", start);
      found.push({ start, end, body: css.slice(start, end + 1) });
      i = end + 1;
    }
    return found;
  };
  for (const { selector, mobile, desktop } of overrides) {
    const rules = rulesOf(selector);
    const d = rules.find((r) => r.body.includes(desktop));
    const m = rules.find((r) => r.body.includes(mobile));
    assert.ok(d, `${selector} 应有含 ${desktop} 的桌面规则`);
    assert.ok(m, `${selector} 应有含 ${mobile} 的移动端覆盖规则`);
    assert.ok(m.start > d.start,
      `${selector} 移动端覆盖规则必须在桌面规则之后（位置 ${d.start} → ${m.start}），否则层叠失效`);
    // 移动端规则必须包在桌面规则之后开始的 ≤760px 媒体块里（最近媒体起点 + 花括号深度 ≥ 1）。
    const mediaStart = css.lastIndexOf("@media (max-width: 760px) {", m.start);
    assert.ok(mediaStart > d.start,
      `${selector} 移动端覆盖规则应位于桌面规则之后的 ≤760px 媒体块内（媒体块起点 ${mediaStart}）`);
    const between = css.slice(mediaStart, m.start);
    const depth = (between.match(/\{/g)?.length ?? 0) - (between.match(/\}/g)?.length ?? 0);
    assert.ok(depth >= 1, `${selector} 移动端覆盖值应仍在媒体块花括号内`);
  }
});
