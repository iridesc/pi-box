// 票 #145（父 spec #142）：项目/会话栏拖拽调宽 + localStorage 记忆。
//
// 覆盖面（AC-1..AC-5）：
// - CSS 静态断言：把手 cursor=col-resize 且 hover 变亮；≤760px 隐藏把手；
//   宽度动画只出现在「松手归位」的一次性 col-settle 规则里，主布局 main
//   默认无 transition（拖动过程无动画）。
// - 行为层（真实函数 + 最小垫片）：夹取 [180px, 40vw]；localStorage 读写
//   容错（坏 JSON / 数组 / 写入抛错均不炸）；刷新恢复与移动端清场。
//
// 沿用既有 seam：从 web/app.js 源文件按函数名切出真实实现（逐字）+ 垫片。
// 环境无浏览器，像素级 hover 效果需人工复核（tester 动态验收）。
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { loadFrontendSource } from "./frontend-source.mjs";

const WEB_DIR = join(dirname(dirname(fileURLToPath(import.meta.url))), "web");
const source = await loadFrontendSource();
const css = await readFile(join(WEB_DIR, "style.css"), "utf8");

/** 从 app.js 源文件里按 `function <name>(` 切出顶层函数的完整源码（花括号配平）。 */
function sliceFunction(name) {
  const anchor = source.indexOf(`function ${name}(`);
  assert.ok(anchor >= 0, `web/app.js 里找不到函数 ${name}`);
  let i = anchor + "function".length;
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

/** 切一个顶层 `const NAME = ...;`（数组字面量跨行时切到 `];`）。 */
function sliceConst(name) {
  const anchor = source.indexOf(`const ${name} = `);
  assert.ok(anchor >= 0, `web/app.js 里找不到常量 ${name}`);
  const rest = source.slice(anchor);
  const lineEnd = rest.indexOf("\n");
  const firstLine = rest.slice(0, lineEnd);
  if (/\[\s*$/.test(firstLine)) {
    const endArr = source.indexOf("];", anchor);
    assert.ok(endArr > 0, `常量 ${name} 的数组字面量没切完`);
    return source.slice(anchor, endArr + 2);
  }
  return firstLine;
}

// ── 垫片 ─────────────────────────────────────────────────────────────
function fakeStorage(initial = {}, opts = {}) {
  const data = { ...initial };
  return {
    getItem: (k) => (k in data ? data[k] : null),
    setItem: (k, v) => {
      if (opts.setItemThrows) throw new Error("QuotaExceededError");
      data[k] = String(v);
    },
    _data: data,
  };
}

function fakeMain() {
  const props = new Map();
  const classes = new Set();
  return {
    style: {
      setProperty: (k, v) => props.set(k, String(v)),
      removeProperty: (k) => props.delete(k),
      getPropertyValue: (k) => props.get(k) ?? "",
    },
    classList: {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      contains: (c) => classes.has(c),
    },
    _props: props,
    _classes: classes,
  };
}

/** 把被测函数注入 localStorage / document 垫片后求值，导出给断言用。 */
function buildRuntime(storage) {
  const parts = [
    sliceConst("COLUMN_WIDTHS_STORAGE_KEY"),
    sliceConst("COLUMN_WIDTH_MIN_PX"),
    sliceConst("COLUMN_WIDTH_MAX_RATIO"),
    sliceConst("COLUMN_WIDTH_SLOTS"),
    sliceFunction("clampColumnWidth"),
    sliceFunction("loadColumnWidths"),
    sliceFunction("saveColumnWidths"),
    sliceFunction("applyStoredColumnWidths"),
    sliceFunction("clearColumnWidthOverrides"),
  ];
  const factory = new Function(
    "localStorage",
    `${parts.join("\n")}\nreturn { COLUMN_WIDTHS_STORAGE_KEY, COLUMN_WIDTH_MIN_PX, COLUMN_WIDTH_MAX_RATIO, COLUMN_WIDTH_SLOTS, clampColumnWidth, loadColumnWidths, saveColumnWidths, applyStoredColumnWidths, clearColumnWidthOverrides };`,
  );
  return factory(storage ?? fakeStorage());
}

/** 收集 style.css 里的「选择器 → 声明体」映射（注释已剥掉）。 */
function cssRules(text) {
  const clean = text.replace(/\/\*[\s\S]*?\*\//g, "");
  const rules = [];
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let m;
  while ((m = re.exec(clean)) !== null) {
    for (const selector of m[1].split(",").map((s) => s.trim().replace(/\s+/g, " ")).filter(Boolean)) {
      rules.push({ selector, body: m[2] });
    }
  }
  return rules;
}

// ═══ AC-1：两个栏边界各有一个拖动把手，hover 变亮 + col-resize ═══

test("AC-1：把手规则 cursor=col-resize，hover 有可见高亮", () => {
  const rules = cssRules(css);
  const base = rules.filter((r) => r.selector === ".col-resizer");
  assert.ok(base.length >= 1, "应有 .col-resizer 把手规则");
  assert.ok(base.some((r) => /cursor:\s*col-resize;/.test(r.body)), "把手必须 cursor=col-resize");
  for (const r of base) {
    // 移动端 display:none 规则除外；其余把手规则必须带 col-resize。
    if (!/display:\s*none/.test(r.body)) assert.match(r.body, /cursor:\s*col-resize;/);
  }
  const hover = rules.filter((r) => r.selector.includes(".col-resizer:hover::after"));
  assert.ok(hover.length >= 1, "应有把手 hover 高亮规则");
  for (const r of hover) {
    assert.doesNotMatch(r.body, /background:\s*transparent/, "hover 必须变亮（非 transparent）");
  }
});

test("AC-1：把手挂在「项目」#panel-tree 与「会话」#panel-sessions 两栏，且各对应一个栏宽变量", () => {
  const rt = buildRuntime();
  const slots = rt.COLUMN_WIDTH_SLOTS;
  assert.deepEqual(
    slots.map((s) => [s.panelId, s.variable]),
    [
      ["panel-tree", "--col-tree"],
      ["panel-sessions", "--col-sessions"],
    ],
    "两个槽位必须分别对应项目栏与会话栏",
  );
  // 接线代码存在：initColumnResizers 为每个槽位建把手并绑 pointer 拖拽。
  assert.match(source, /function initColumnResizers\(/);
  assert.match(source, /setupColumnResizer\(main, slot\)/);
  assert.match(source, /handle\.addEventListener\("pointerdown"/);
  assert.match(source, /handle\.addEventListener\("pointermove"/);
  assert.match(source, /handle\.addEventListener\("pointerup"/);
  // 启动时初始化（报告全屏路由不挂，正常三模式都会走到）。
  assert.match(source, /initColumnResizers\(\);\s*\/\/ #145/);
});

// ═══ AC-2：夹取 [180px, 40vw]；仅松手归位用 transition ═══

test("AC-2：clampColumnWidth 夹取在 [180px, 视口 40%]", () => {
  const rt = buildRuntime();
  const clamp = rt.clampColumnWidth;
  assert.equal(rt.COLUMN_WIDTH_MIN_PX, 180);
  assert.equal(rt.COLUMN_WIDTH_MAX_RATIO, 0.4);
  assert.equal(clamp(100, 1000), 180, "小于下限取下限");
  assert.equal(clamp(5000, 1000), 400, "超过 40vw 取上限");
  assert.equal(clamp(300, 1000), 300, "区间内原样");
  assert.equal(clamp(400, 1000), 400, "恰在上限");
  assert.equal(clamp(180, 1000), 180, "恰在下限");
  assert.equal(clamp(300, 400), 180, "视口过小时 40%<180，仍保留 180");
  assert.equal(clamp(299.6, 1000), 300, "取整");
});

test("AC-2：宽度动画只在一次性 col-settle 规则里，主布局 main 默认无 transition", () => {
  const rules = cssRules(css);
  const mainRules = rules.filter((r) => r.selector === "main");
  for (const r of mainRules) {
    assert.doesNotMatch(r.body, /transition/, "main 默认不得带 transition（拖动过程无动画）");
  }
  const settle = rules.filter((r) => r.selector === "main.col-settle");
  assert.ok(settle.length >= 1, "应有 main.col-settle 归位 transition 规则");
  for (const r of settle) assert.match(r.body, /transition:/);
  // JS 侧：仅当松手值被夹取（raw !== width）才挂 col-settle，且用完移除。
  assert.match(source, /if \(raw !== width\) \{[\s\S]*?col-settle[\s\S]*?\}/);
  assert.match(source, /classList\.remove\("col-settle"\)/);
  // 拖动过程有全局禁选中态。
  assert.ok(rules.some((r) => r.selector === "body.col-dragging"), "应有拖动中的 body.col-dragging 态");
});

// ═══ AC-3：localStorage 持久化（版本 key + 容错）与刷新恢复 ═══

test("AC-3：存储 key 带版本号，读写容错风格对齐 expanded-projects", () => {
  const rt = buildRuntime();
  assert.match(rt.COLUMN_WIDTHS_STORAGE_KEY, /^pi-box\.[a-z-]+\.v\d+$/, "key 必须是带版本号的 pi-box.*.vN");
});

test("AC-3：save→load 往返；坏 JSON / 数组 / 非对象容错为空对象", () => {
  const storage = fakeStorage();
  const rt = buildRuntime(storage);
  assert.deepEqual(rt.loadColumnWidths(), {}, "无存储时返回空对象");
  rt.saveColumnWidths({ tree: 320, sessions: 400 });
  assert.deepEqual(rt.loadColumnWidths(), { tree: 320, sessions: 400 }, "往返一致");

  for (const bad of ["{oops", "[1,2]", "null", '"str"', "42"]) {
    const rt2 = buildRuntime(fakeStorage({ [rt.COLUMN_WIDTHS_STORAGE_KEY]: bad }));
    assert.deepEqual(rt2.loadColumnWidths(), {}, `坏数据 ${bad} 应容错为 {}`);
  }
});

test("AC-3：localStorage 写入抛错时 save 不炸（策略禁用场景）", () => {
  const rt = buildRuntime(fakeStorage({}, { setItemThrows: true }));
  assert.doesNotThrow(() => rt.saveColumnWidths({ tree: 300 }));
});

test("AC-3/AC-4：刷新恢复把记忆宽度按当前视口夹取后写回 main 的两个栏宽变量", () => {
  const storage = fakeStorage({ "pi-box.col-widths.v1": JSON.stringify({ tree: 320, sessions: 460 }) });
  const rt = buildRuntime(storage);
  const main = fakeMain();
  const applied = rt.applyStoredColumnWidths(main, 1200);
  assert.equal(applied, 2);
  assert.equal(main._props.get("--col-tree"), "320px");
  // 460 < 1200*0.4=480 → 原样
  assert.equal(main._props.get("--col-sessions"), "460px");
  // 恢复同样走夹取：视口更窄时按 40% 夹
  const main2 = fakeMain();
  rt.applyStoredColumnWidths(main2, 1000);
  assert.equal(main2._props.get("--col-sessions"), "400px", "1000px 视口下 460 夹到 400");
  // 内联变量写在 main 上：内联优先于 mode-files/mode-reports/断点样式表，
  // 因此三套模式（AC-4）下拖出的宽度均生效（模式块本身无需改动）。
  assert.equal(main._props.get("--col-tree"), "320px");
});

test("AC-3：恢复时非法槽位值被跳过，不产生 NaN 宽度", () => {
  const storage = fakeStorage({ "pi-box.col-widths.v1": JSON.stringify({ tree: "abc", sessions: -5 }) });
  const rt = buildRuntime(storage);
  const main = fakeMain();
  const applied = rt.applyStoredColumnWidths(main, 1200);
  assert.equal(applied, 0);
  assert.equal(main._props.size, 0);
});

// ═══ AC-5：≤760px 不渲染把手、不应用记忆宽度 ═══

test("AC-5：≤760px 媒体查询隐藏把手", () => {
  // #282：#176 使首个 760px 媒体块内容变化（prompt-modal 块先出现），
  // 断言不能再锚定「第一个」760px 块；改为遍历全部 760px 媒体块，
  // 只要其中任一块含 .col-resizer { display: none } 即满足 AC。
  const blocks = [...css.matchAll(/@media\s*\(max-width:\s*760px\)\s*\{([\s\S]*?)\n\}/g)];
  assert.ok(blocks.length >= 1, "应有 ≤760px 断点");
  assert.ok(
    blocks.some((b) => /\.col-resizer\s*\{[^}]*display:\s*none/.test(b[1])),
    "移动端必须隐藏把手（所有 760px 媒体块中均未找到隐藏规则）",
  );
});

test("AC-5：移动端断点下清场逻辑移除两个内联栏宽变量", () => {
  const rt = buildRuntime();
  const main = fakeMain();
  main._props.set("--col-tree", "320px");
  main._props.set("--col-sessions", "460px");
  rt.clearColumnWidthOverrides(main);
  assert.equal(main._props.size, 0, "移动端不得应用拖出的宽度");
  // 初始化逻辑：matchMedia 不匹配时走 clear，匹配时走 apply。
  assert.match(source, /clearColumnWidthOverrides\(main\)/);
  assert.match(source, /applyStoredColumnWidths\(main, window\.innerWidth\)/);
  assert.match(source, /const COLUMN_DESKTOP_MEDIA = "\(min-width: 761px\)"/);
});

// ═══ 回归：#143 收口约束不被破坏 ═══

test("回归：栏宽仍只由四个 CSS 变量驱动，未新增硬编码列宽", () => {
  const rules = cssRules(css);
  const mainRules = rules.filter(
    (r) => /(^|\s)main$/.test(r.selector) && /grid-template-columns\s*:/.test(r.body),
  );
  assert.ok(mainRules.length >= 1, "应能找到主布局规则");
  for (const r of mainRules) {
    const v = r.body.match(/grid-template-columns:\s*([^;}]*)/)[1];
    assert.doesNotMatch(v, /\d+px/, `主布局不得硬编码列宽：${v.trim()}`);
  }
});