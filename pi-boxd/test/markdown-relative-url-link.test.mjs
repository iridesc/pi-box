// 票 #764：Markdown 相对 URL 渲染成可点链接（新标签页打开 blob）前端单测。
//
// 沿用既有前端单测 seam —— 从拼接后的前端源码里按函数名切出真实实现（逐字），
// 用最小 DOM 桩驱动 appendInlineMarkdown，断言链接属性。
//
// 覆盖：
// - AC-1：`/` 开头的相对 URL（如 /api/blobs/<uuid>）出 href + target="_blank" + rel；
// - AC-2：javascript: / data: / 其它非 http(s)、非 `/` 开头的 scheme 仍不设 href；
// - AC-3：既有 https?:// 链接行为逐字不变；行内代码 / 粗体 / 斜体 / 纯文本不受影响；
// - AC-4：blob:// 仍是纯文本，无 autolink。
import test from "node:test";
import assert from "node:assert/strict";
import { loadFrontendSource, sliceFunction } from "./frontend-source.mjs";

const source = await loadFrontendSource();

function makeNode(kind) {
  return { kind, children: [], appendChild(child) { this.children.push(child); } };
}

// appendInlineMarkdown / el 都通过全局 document 建元素，切片求值前装最小桩。
globalThis.document = {
  createElement: (tag) => ({ ...makeNode("el"), tag }),
  createTextNode: (text) => ({ ...makeNode("text"), text }),
};

const { appendInlineMarkdown } = new Function(`
  ${sliceFunction(source, "el")}
  ${sliceFunction(source, "appendInlineMarkdown")}
  return { appendInlineMarkdown };
`)();

/** 渲染一段 Markdown，返回子节点数组。 */
function render(md) {
  const parent = makeNode("div");
  appendInlineMarkdown(parent, md);
  return parent.children;
}

/** 取渲染结果里所有 <a> 元素。 */
function anchors(nodes) {
  return nodes.filter((n) => n.tag === "a");
}

// ── AC-1：`/` 开头的相对 URL 出可点链接 ───────────────────────────

test("AC-1：[/api/blobs/<uuid>](相对 URL) → <a> 带 href + target=_blank + rel", () => {
  const a = anchors(render("[评审报告](/api/blobs/6f1c2ab4-0000-4000-8000-abc123)"));
  assert.equal(a.length, 1);
  assert.equal(a[0].href, "/api/blobs/6f1c2ab4-0000-4000-8000-abc123");
  assert.equal(a[0].target, "_blank");
  assert.equal(a[0].rel, "noopener noreferrer");
});

test("AC-1：相对 URL 链接的文字部分正常渲染", () => {
  const a = anchors(render("[评审报告](/api/blobs/x)"))[0];
  assert.equal(a.textContent, "评审报告");
});

test("AC-1：单个 `/` 也按相对 URL 处理", () => {
  const a = anchors(render("[首页](/)"))[0];
  assert.equal(a.href, "/");
  assert.equal(a.target, "_blank");
  assert.equal(a.rel, "noopener noreferrer");
});

// ── AC-2：安全口径不放松 ────────────────────────────────────────

test("AC-2：javascript: / data: / 其它 scheme 不设 href（行为与改动前一致）", () => {
  for (const href of [
    "javascript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "ftp://example.com/file",
    "mailto:someone@example.com",
    "blob://6f1c2ab4",
    "example.com/path",
    "relative-no-slash/path",
  ]) {
    const a = anchors(render(`[危险链接](${href})`))[0];
    assert.ok(a, `仍渲染 <a> 元素（不带 href）：${href}`);
    assert.equal(a.href, undefined, `不得设 href：${href}`);
    assert.equal(a.target, undefined, `不得设 target：${href}`);
    assert.equal(a.rel, undefined, `不得设 rel：${href}`);
  }
});

// ── AC-3：既有行为逐字不变 ──────────────────────────────────────

test("AC-3：https?:// 链接仍新标签页打开（大小写 scheme 同口径）", () => {
  for (const href of ["https://example.com/a", "http://example.com", "HTTPS://EXAMPLE.COM"]) {
    const a = anchors(render(`[外链](${href})`))[0];
    assert.equal(a.href, href);
    assert.equal(a.target, "_blank");
    assert.equal(a.rel, "noopener noreferrer");
  }
});

test("AC-3：行内代码 / 粗体 / 斜体里的链接样式文本不被链接化", () => {
  const nodes = render("`[文字](/api/blobs/x)` 和 **[/y](/y)** 与 *[/z](/z)*");
  const code = nodes.find((n) => n.tag === "code");
  assert.ok(code, "反引号片段渲染为 <code>");
  assert.equal(code.textContent, "[文字](/api/blobs/x)");
  const strong = nodes.find((n) => n.tag === "strong");
  assert.ok(strong, "粗体渲染为 <strong>");
  assert.equal(strong.textContent, "[/y](/y)");
  const em = nodes.find((n) => n.tag === "em");
  assert.ok(em, "斜体渲染为 <em>");
  assert.equal(em.textContent, "[/z](/z)");
  assert.deepEqual(anchors(nodes), [], "代码 / 粗体 / 斜体里不产生 <a>");
});

test("AC-3：非链接纯文本原样输出", () => {
  const nodes = render("普通文字，没有链接");
  assert.deepEqual(anchors(nodes), []);
  assert.equal(nodes.map((n) => n.text ?? "").join(""), "普通文字，没有链接");
});

// ── AC-4：不做 blob:// scheme 解析、不 autolink ─────────────────

test("AC-4：[文字](blob://<uuid>) 不出 href（blob:// 仍是纯文本链接语义之外）", () => {
  const a = anchors(render("[blob 附件](blob://6f1c2ab4)"))[0];
  assert.equal(a.href, undefined);
});

test("AC-4：裸 URL 不 autolink", () => {
  const nodes = render("见 /api/blobs/6f1c2ab4 与 https://example.com");
  assert.deepEqual(anchors(nodes), [], "裸路径 / 裸 URL 不转成 <a>");
});