// 票 #604：项目设置弹窗「分享 / 导出项目」勾选面板（web/js/project-export.js）。
//
// AC-1：导出面板有必带三段（勾选框 checked + disabled，不可取消）。
// AC-2：额外文件树默认全不选；目录懒加载（首次展开才请求 /api/files/list）；
//       勾选文件记相对路径；点导出 → POST /api/projects/export 只带勾选清单（排序），
//       成功后触发附件下载并提示，失败时状态行显示后端文案且按钮恢复。
//
// 沿用既有 seam（同 skill-upload-modal 口径）：从前端拼接源码按函数名切出
// 真实实现（逐字），new Function 注入最小 DOM 垫片与 fetch / URL 桩。
import test from "node:test";
import assert from "node:assert/strict";
import { loadFrontendSource, sliceFunction } from "./frontend-source.mjs";
import { setLocale, t } from "../web/js/i18n.js";

// 票 #733：界面文案已迁移到 i18n 字典；本文件断言口径仍是中文，
// 统一切到 zh locale，并把 t 注入全局（new Function 切片代码在全局作用域求值）。
setLocale("zh");
globalThis.t = t;

const source = await loadFrontendSource();

/** sliceFunction 只切到 `function <name>(`，async 前缀会丢；这里补回去。 */
function sliceAsyncFn(name) {
  return `async ${sliceFunction(source, name)}`;
}

// ── 最小 DOM 垫片（只覆盖 project-export.js 用到的部分） ─────────────────────
function createFakeDom() {
  class FakeNode {
    constructor(kind) {
      this.kind = kind; // "element" | "text"
      this.childNodes = [];
      this.parentNode = null;
      this.className = "";
      this.dataset = {};
      this.style = {};
      this._text = "";
      this.clicks = 0;
    }
    get textContent() {
      if (this.kind === "text") return this._text;
      return this.childNodes.map((c) => c.textContent).join("");
    }
    set textContent(value) {
      for (const c of this.childNodes) c.parentNode = null;
      this.childNodes = [];
      const text = String(value ?? "");
      if (text) this.appendChild(document.createTextNode(text));
    }
    appendChild(node) {
      if (node.parentNode) node.parentNode.removeChild(node);
      node.parentNode = this;
      this.childNodes.push(node);
      return node;
    }
    append(...nodes) { for (const n of nodes) this.appendChild(n); }
    removeChild(node) {
      const i = this.childNodes.indexOf(node);
      if (i >= 0) { this.childNodes.splice(i, 1); node.parentNode = null; }
      return node;
    }
    click() { this.clicks += 1; }
    get classList() {
      const node = this;
      const tokens = () => node.className.split(/\s+/).filter(Boolean);
      return {
        contains(name) { return tokens().includes(name); },
        toggle(name, force) {
          const has = tokens().includes(name);
          const want = force === undefined ? !has : Boolean(force);
          if (want && !has) node.className = [...tokens(), name].join(" ");
          if (!want && has) node.className = tokens().filter((x) => x !== name).join(" ");
          return want;
        },
      };
    }
  }
  const document = {
    createElement(tag) {
      const node = new FakeNode("element");
      node.tagName = String(tag).toUpperCase();
      return node;
    },
    createTextNode(text) { const n = new FakeNode("text"); n._text = String(text ?? ""); return n; },
  };
  return { document, FakeNode };
}

function findAll(root, predicate) {
  const out = [];
  const walk = (node) => {
    for (const c of node.childNodes) {
      if (c.kind === "element" && predicate(c)) out.push(c);
      walk(c);
    }
  };
  walk(root);
  return out;
}

const byClass = (name) => (node) => node.className.split(/\s+/).includes(name);
const checkboxes = (root) => findAll(root, (n) => n.tagName === "INPUT" && n.type === "checkbox");

/** 文件列表接口桩数据：根目录一文件 + 一目录；docs 下一文件。 */
const FILE_TREE = {
  "": { entries: [{ name: "docs", path: "docs", type: "dir" }, { name: "a.md", path: "a.md", type: "file" }] },
  docs: { entries: [{ name: "spec.txt", path: "docs/spec.txt", type: "file" }] },
};

function makeRuntime({ exportRespond } = {}) {
  const { document } = createFakeDom();
  const calls = { listRequests: [], exportBodies: [], downloads: [] };
  const fetchStub = async (url, options) => {
    if (String(url).startsWith("/api/files/list")) {
      const dir = new URL(url, "http://localhost").searchParams.get("path") ?? "";
      calls.listRequests.push(dir);
      return { ok: true, json: async () => FILE_TREE[dir] ?? { entries: [] } };
    }
    calls.exportBodies.push(JSON.parse(options.body));
    if (exportRespond) return exportRespond();
    return {
      ok: true,
      blob: async () => ({ fake: "zip" }),
    };
  };
  const urlStub = {
    createObjectURL(blob) { calls.downloads.push(blob); return `blob:${calls.downloads.length}`; },
    revokeObjectURL() {},
  };
  // REQUIRED_EXPORT_SECTIONS 是模块级常量：从拼接源码里逐字切出来一起求值。
  const constStart = source.indexOf("const REQUIRED_EXPORT_SECTIONS = [");
  assert.ok(constStart >= 0, "前端源码里找不到 REQUIRED_EXPORT_SECTIONS");
  const constEnd = source.indexOf("];", constStart);
  const runtime = new Function(
    "document", "fetch", "URL",
    `
    ${source.slice(constStart, constEnd + 2)}
    ${sliceFunction(source, "el")}
    ${sliceFunction(source, "buildRequiredExportRow")}
    ${sliceFunction(source, "buildExportFileRow")}
    ${sliceFunction(source, "buildExportDirRow")}
    ${sliceAsyncFn("renderExportFileTree")}
    ${sliceAsyncFn("downloadProjectExport")}
    ${sliceAsyncFn("buildExportSection")}
    return { buildExportSection, downloadProjectExport };
    `,
  )(document, fetchStub, urlStub);
  return { ...runtime, document, calls };
}

/** 渲染导出面板并取出关键节点。 */
async function renderPanel(rt, project = "demo") {
  const container = rt.document.createElement("div");
  await rt.buildExportSection(container, project);
  return {
    container,
    requiredChecks: findAll(container, byClass("project-export-required-check")),
    fileChecks: findAll(container, byClass("project-export-file-check")),
    dirToggles: findAll(container, byClass("project-export-dir-toggle")),
    exportButton: findAll(container, byClass("project-export-run"))[0],
    status: findAll(container, byClass("form-status"))[0],
  };
}

// ── AC-1 / AC-2：固定三段必带 + 额外文件默认全不选 ─────────────────────

test("AC-1/AC-2：必带三段 checked+disabled；额外文件树默认全不选", async () => {
  const rt = makeRuntime();
  const panel = await renderPanel(rt);
  assert.equal(panel.requiredChecks.length, 3, "固定三段各一个勾选框");
  for (const box of panel.requiredChecks) {
    assert.equal(box.checked, true, "必带段默认勾选");
    assert.equal(box.disabled, true, "必带段不可取消");
  }
  const labels = panel.requiredChecks.map((box) => box.parentNode.textContent);
  assert.ok(labels.some((t) => t.includes("项目与助理")), "第一段是项目与助理");
  assert.ok(labels.some((t) => t.includes("Agent 层级与配置")), "第二段是 Agent 层级与配置");
  assert.ok(labels.some((t) => t.includes("报告组定义")), "第三段是报告组定义");

  assert.equal(panel.fileChecks.length, 1, "根目录只有 a.md 一个文件勾选框（docs 是目录行，懒加载）");
  const rootFile = panel.fileChecks.find((box) => box.dataset.path === "a.md");
  assert.ok(rootFile, "a.md 有勾选框");
  assert.ok(!rootFile.checked, "额外文件默认一个都不选");
  assert.deepEqual(rt.calls.listRequests, [""], "只请求了根目录，子目录未预取");
});

// ── AC-2：目录懒加载 + 勾选集合 + 导出请求体 ─────────────────────────

test("AC-2：目录首次展开才加载；导出只带勾选文件（排序），成功后触发下载", async () => {
  const rt = makeRuntime();
  const panel = await renderPanel(rt);

  // 展开 docs：首次点击才请求 path=docs，子文件出现。
  await panel.dirToggles[0].onclick();
  assert.deepEqual(rt.calls.listRequests, ["", "docs"], "首次展开请求 docs 子目录");
  // 展开后重新查一次（panel.fileChecks 是渲染时的快照，不含懒加载节点）。
  const specCheck = checkboxes(panel.container).find((box) => box.dataset.path === "docs/spec.txt");
  assert.ok(specCheck, "docs/spec.txt 勾选框已渲染");

  // 再点一次只做折叠/展开，不重复请求。
  await panel.dirToggles[0].onclick();
  await panel.dirToggles[0].onclick();
  assert.deepEqual(rt.calls.listRequests, ["", "docs"], "重复展开不重复请求");

  // 勾选 a.md 与 docs/spec.txt（先勾一个再取消，验证可反选）。
  const aCheck = panel.fileChecks.find((box) => box.dataset.path === "a.md");
  aCheck.checked = true; aCheck.onchange();
  aCheck.checked = false; aCheck.onchange();
  specCheck.checked = true; specCheck.onchange();
  aCheck.checked = true; aCheck.onchange();

  await panel.exportButton.onclick();
  assert.deepEqual(rt.calls.exportBodies, [{ project: "demo", files: ["a.md", "docs/spec.txt"] }],
    "导出请求只带勾选清单且按路径排序");
  assert.equal(rt.calls.downloads.length, 1, "成功后触发了一次附件下载");
  assert.ok(panel.status.textContent.includes("已导出"), "状态行提示已导出");
  assert.equal(panel.exportButton.disabled, false, "导出后按钮恢复可用");
});

// ── 失败路径：状态行显示后端文案，按钮恢复 ────────────────────────────

test("导出失败：状态行显示后端错误文案，按钮恢复可用", async () => {
  const rt = makeRuntime({
    exportRespond: () => ({
      ok: false,
      status: 404,
      json: async () => ({ error: "项目 \"demo\" 不存在" }),
    }),
  });
  const panel = await renderPanel(rt);
  await panel.exportButton.onclick();
  assert.ok(panel.status.textContent.includes("项目 \"demo\" 不存在"), "失败文案透出后端 error");
  assert.ok(panel.status.className.includes("err"), "状态行是错误样式");
  assert.equal(panel.exportButton.disabled, false, "失败后按钮恢复可用");
  assert.equal(rt.calls.downloads.length, 0, "失败不触发下载");
});