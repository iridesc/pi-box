// 票 #515：#482 拆分漏接线回归——add-source-panel.js / app-wiring.js 曾是孤儿模块
// （没有任何模块 import，浏览器里从不加载，DOM 事件接线全部失效）。
//
// 覆盖 AC：
// - AC-1/AC-3：静态扫描 web/app.js + web/js/*.js 的 import 图，断言除入口 app.js 外
//            没有孤儿模块、没有指向不存在文件的 import；index.html 的 module 入口
//            清单与实际入口一致（/app.js）；
// - AC-2：用桩 DOM + 桩依赖真实求值 add-source-panel.js / app-wiring.js，
//        断言 8 个按钮的 onclick 都绑定成功；
// - 自检：扫描器对「拆分漏 import」的 fixture 必须报孤儿（测试本身能在漏接线时失败）。
import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir, mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { WEB_DIR } from "./frontend-source.mjs";

/** 提取一行 import/export 语句里的相对路径 specifier（含裸副作用 import 与 re-export）。 */
function relativeSpecifier(line) {
  const m = line.match(/^\s*(?:import|export)\b.*?["'](\.[^"']+)["']/);
  return m ? m[1] : null;
}

/**
 * 静态扫描 web 目录的模块接线。模块集 = app.js + js/*.js；
 * 返回 orphans（除入口 app.js 外没有任何模块 import 的文件）与
 * broken（import 指向不存在的文件，含 js/ 外相对路径解析结果不存在的）。
 */
export async function scanWebImportGraph(webDir) {
  const modules = ["app.js", ...(await readdir(join(webDir, "js"))).filter((f) => f.endsWith(".js")).map((f) => `js/${f}`)];
  const importedBy = new Map(modules.map((m) => [m, []]));
  const broken = [];
  for (const rel of modules) {
    const src = await readFile(join(webDir, rel), "utf8");
    for (const line of src.split("\n")) {
      const spec = relativeSpecifier(line);
      if (!spec) continue;
      const target = relative(webDir, join(dirname(join(webDir, rel)), spec));
      if (importedBy.has(target)) importedBy.get(target).push(rel);
      else broken.push({ from: rel, spec, target });
    }
  }
  return { modules, importedBy, broken, orphans: modules.filter((m) => m !== "app.js" && importedBy.get(m).length === 0) };
}

/** 从真实模块的 import 语句里收集「相对 specifier → 具名导入清单」，用于生成桩依赖。 */
async function collectNamedImports(webDir, rel) {
  const src = await readFile(join(webDir, rel), "utf8");
  const out = [];
  for (const line of src.split("\n")) {
    const m = line.match(/^\s*import\s*\{([^}]+)\}\s*from\s*["'](\.[^"']+)["']/);
    if (m) out.push({ names: m[1].split(",").map((s) => s.trim().split(/\s+as\s+/).pop()), spec: m[2] });
  }
  return out;
}

test("AC-3：web/js 无孤儿模块、无坏 import（#515 盯住 add-source-panel.js / app-wiring.js）", async () => {
  const { orphans, broken, importedBy } = await scanWebImportGraph(WEB_DIR);
  assert.deepEqual(broken, [], "存在指向不存在文件的 import");
  assert.deepEqual(orphans, [], "存在孤儿模块（没有任何模块 import，浏览器里不会加载）");
  // 钉住本票修复点：两个曾成孤儿的接线模块必须被入口 import。
  assert.ok(importedBy.get("js/add-source-panel.js").includes("app.js"), "add-source-panel.js 应由 app.js 接线");
  assert.ok(importedBy.get("js/app-wiring.js").includes("app.js"), "app-wiring.js 应由 app.js 接线");
});

test("AC-3：index.html 的 module 入口清单与实际入口一致", async () => {
  const html = await readFile(join(WEB_DIR, "index.html"), "utf8");
  const entries = [...html.matchAll(/<script\s+type="module"\s+src="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(entries, ["/app.js"], "index.html 的 module 入口应恰好是 /app.js");
  for (const src of entries) {
    await readFile(join(WEB_DIR, src.replace(/^\//, "")), "utf8"); // 入口文件必须真实存在
  }
});

test("AC-3 自检：扫描器必须能在「拆分漏 import」时报出孤儿模块", async () => {
  const dir = await mkdtemp(join(tmpdir(), "web-import-graph-"));
  await writeFile(join(dir, "app.js"), 'import "./js/wired.js";\n');
  await mkdir(join(dir, "js"));
  await writeFile(join(dir, "js", "wired.js"), "");
  await writeFile(join(dir, "js", "orphan.js"), "");
  const { orphans, broken } = await scanWebImportGraph(dir);
  assert.deepEqual(orphans, ["js/orphan.js"], "漏接线的孤儿模块必须被扫描器报出");
  assert.deepEqual(broken, []);
});

test("AC-2：桩 DOM 下真实求值两个接线模块，9 个按钮 onclick 全部绑定", async () => {
  const dir = await mkdtemp(join(tmpdir(), "wiring-eval-"));
  await mkdir(join(dir, "js"));
  // 按真实模块的 import 清单生成桩依赖（具名导入逐一导出，保证 ESM 链接通过）。
  const wiringModules = ["js/add-source-panel.js", "js/app-wiring.js"];
  const stubSpecs = new Map();
  for (const rel of wiringModules) {
    for (const { names, spec } of await collectNamedImports(WEB_DIR, rel)) {
      const stubRel = relative(dir, join(dirname(join(dir, rel)), spec));
      const names_ = stubSpecs.get(stubRel) ?? new Set();
      for (const n of names) names_.add(n);
      stubSpecs.set(stubRel, names_);
    }
  }
  for (const [stubRel, names] of stubSpecs) {
    // 护栏：桩文件必须落在临时目录内（曾因路径算错覆写过仓库真实文件）。
    const stubPath = join(dir, stubRel);
    assert.ok(stubPath.startsWith(dir + "/"), `桩依赖路径越界：${stubRel}`);
    await writeFile(stubPath, [...names].map((n) => `export const ${n} = "stub";`).join("\n"));
  }
  for (const rel of wiringModules) {
    await writeFile(join(dir, rel), await readFile(join(WEB_DIR, rel), "utf8"));
  }

  // 桩 DOM：getElementById 按 id 缓存元素，元素只需支持求值期的 addEventListener /
  // appendChild（票 #806：目录区 helpTip 挂载）与属性赋值。
  const elements = new Map();
  globalThis.document = {
    getElementById: (id) => {
      if (!elements.has(id)) elements.set(id, { addEventListener() {}, appendChild() {} });
      return elements.get(id);
    },
    querySelectorAll: () => [],
  };
  try {
    await import(pathToFileURL(join(dir, "js", "add-source-panel.js")).href);
    await import(pathToFileURL(join(dir, "js", "app-wiring.js")).href);
    for (const id of ["source-save", "source-delete", "source-test", "add-source", "fetch-models", "refresh-models", "source-model-add-btn"]) {
      assert.equal(typeof elements.get(id)?.onclick, "function", `${id} 的 onclick 应绑定成功`);
    }
    for (const id of ["new-project", "new-conversation"]) {
      assert.equal(typeof elements.get(id)?.onclick, "function", `${id} 的 onclick 应绑定成功`);
    }
  } finally {
    delete globalThis.document;
  }
});