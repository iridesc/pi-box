// 票 #269：默认模型改为模型条目上的互斥勾选，移除顶部默认模型下拉。
//
// 两层验证：
// 1. 静态断言——顶部下拉三件套（.default-model-bar / #default-model-select /
//    #default-model-hint）已从 index.html / app.js / style.css 移除；
//    新勾选控件与 /api/settings/default 调用存在于 app.js。
// 2. 逐字切出 isDefaultModel（判定勾选态的纯函数，默认模型全局唯一的依据），
//    用 new Function 搭最小求值环境验证互斥语义（AC-2/AC-3）。
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { loadFrontendSource } from "./frontend-source.mjs";

const _srcDir = dirname(fileURLToPath(import.meta.url));
const WEB_DIR = join(dirname(_srcDir), "web");
const html = await readFile(join(WEB_DIR, "index.html"), "utf8");
const appJs = await loadFrontendSource();
const css = await readFile(join(WEB_DIR, "style.css"), "utf8");

/** 从 app.js 源文件里按 `function <name>(` 切出顶层函数的完整源码（花括号配平）。 */
function sliceFunction(name) {
  const anchor = appJs.indexOf(`function ${name}(`);
  assert.ok(anchor >= 0, `web/app.js 里找不到函数 ${name}`);
  let i = anchor + `function ${name}`.length;
  let parens = 0;
  for (; i < appJs.length; i += 1) {
    if (appJs[i] === "(") parens += 1;
    else if (appJs[i] === ")") {
      parens -= 1;
      if (parens === 0) break;
    }
  }
  const bodyStart = appJs.indexOf("{", i);
  assert.ok(bodyStart > 0, `函数 ${name} 没有函数体`);
  let depth = 0;
  for (let j = bodyStart; j < appJs.length; j += 1) {
    if (appJs[j] === "{") depth += 1;
    else if (appJs[j] === "}") {
      depth -= 1;
      if (depth === 0) return appJs.slice(anchor, j + 1);
    }
  }
  throw new Error(`函数 ${name} 的源码没切完（花括号不配平）`);
}

// ─── AC-1：顶部默认模型栏整体移除 ────────────────────────────────────────

test("AC-1：index.html 不再有 .default-model-bar / #default-model-select / #default-model-hint", () => {
  assert.ok(!html.includes("default-model-bar"), "index.html 不应再有 default-model-bar");
  assert.ok(!html.includes("default-model-select"), "index.html 不应再有 default-model-select");
  assert.ok(!html.includes("default-model-hint"), "index.html 不应再有 default-model-hint");
});

test("AC-1：app.js 移除了 renderDefaultModelSelect 与 default-model-select/hint 绑定", () => {
  assert.ok(!appJs.includes("renderDefaultModelSelect"), "app.js 不应再有 renderDefaultModelSelect");
  assert.ok(!appJs.includes("default-model-select"), "app.js 不应再引用 default-model-select");
  assert.ok(!appJs.includes("default-model-hint"), "app.js 不应再引用 default-model-hint");
});

test("AC-1：style.css 移除了 .default-model-bar 规则", () => {
  assert.ok(!css.includes("default-model-bar"), "style.css 不应再有 default-model-bar 规则");
});

// ─── AC-2/AC-4：新勾选控件存在，且走 POST /api/settings/default ──────────

test("AC-2：app.js 有模型条目「设为默认」勾选控件 defaultModelCheck（勾选态来自 defaultModel）", () => {
  assert.match(appJs, /function defaultModelCheck\(sourceId, modelId\)/, "应有 defaultModelCheck 控件工厂");
  assert.match(
    appJs,
    /box\.checked = isDefaultModel\(cfgSettings, sourceId, modelId\)/,
    "勾选态应由 isDefaultModel(cfgSettings, …) 判定",
  );
});

test("AC-4：勾选控件调用现有 POST /api/settings/default（provider + modelId），成功后重拉设置刷新", () => {
  const fn = sliceFunction("defaultModelCheck");
  assert.match(fn, /fetch\("\/api\/settings\/default"/, "应调用 /api/settings/default");
  assert.match(fn, /method: "POST"/, "应为 POST");
  assert.match(fn, /JSON\.stringify\(\{ provider: sourceId, modelId \}\)/, "body 应为 {provider, modelId}");
  assert.match(fn, /await reloadModelSettings\(cfgCurrentSource\)/, "成功后应重拉 GET /api/settings 并刷新界面");
  assert.match(fn, /refresh\(\)/, "成功后应刷新主界面");
});

test("AC-2/AC-5：内置来源的已启用模型与自建来源的模型条目都挂上勾选控件", () => {
  // 内置来源：模型条目（票 #441 起不再用 chip）的槽位里挂控件。
  assert.match(
    appJs,
    /if \(source\) defaultSlot\.appendChild\(defaultModelCheck\(source\.id, id\)\)/,
    "内置来源的模型条目应挂默认勾选控件",
  );
  // 自建来源：#267 预留槽位里放控件本体。
  assert.match(
    appJs,
    /defaultSlot\.appendChild\(defaultModelCheck\(source\.id, m\.id\)\)/,
    "自建来源模型条目的槽位应挂默认勾选控件",
  );
  // 槽位本身仍在（#267 AC-4 的静态断言不受影响）。
  assert.match(appJs, /el\("span", "cfg-model-default-slot"\)/, "cfg-model-default-slot 槽位应保留");
});

// ─── AC-3：点击已勾选的模型不取消 ────────────────────────────────────────

test("AC-3：勾选控件对已勾选条目 preventDefault 且直接 return，不发起取消请求", () => {
  const fn = sliceFunction("defaultModelCheck");
  const handler = fn.slice(fn.indexOf("box.onclick"));
  assert.match(handler, /ev\.preventDefault\(\)/, "点击应阻止浏览器默认翻转勾选态");
  assert.match(
    handler,
    /if \(isDefaultModel\(cfgSettings, sourceId, modelId\)\) return;/,
    "已是默认模型时应直接返回（不取消、不发请求）",
  );
  // preventDefault 在「已勾选直接返回」之前，保证失败/不取消时视觉状态不变。
  assert.ok(
    handler.indexOf("ev.preventDefault()") < handler.indexOf("isDefaultModel(cfgSettings, sourceId, modelId)) return"),
    "preventDefault 应先于已勾选判断",
  );
});

// ─── AC-6：保存表单不隐式改默认模型 ──────────────────────────────────────

test("AC-6：sourceFormPayload 仍固定 setDefault: false", () => {
  const fn = sliceFunction("sourceFormPayload");
  assert.match(fn, /payload\.setDefault = false/, "保存表单应仍传 setDefault: false");
});

// ─── AC-7：左侧提供商节点的 ★ 徽标保留 ───────────────────────────────────

test("AC-7：提供商节点的 ★ 默认徽标逻辑保留", () => {
  assert.match(appJs, /function isDefaultSource\(id\)/, "应保留 isDefaultSource 判定");
  assert.match(
    appJs,
    /if \(isDefaultSource\(source\.id\)\) btn\.appendChild\(el\("span", "provider-tab-badge default", "★"\)\)/,
    "提供商节点应保留 ★ 徽标",
  );
});

// ─── 互斥语义：逐字切出 isDefaultModel 验证（AC-2 全局唯一的判定依据） ───

// eslint-disable-next-line no-new-func
const { isDefaultModel } = new Function(
  `${sliceFunction("isDefaultModel")}
   return { isDefaultModel };`,
)();

test("AC-2：isDefaultModel 按 provider+modelId 精确匹配 defaultModel", () => {
  const settings = { defaultModel: { provider: "openai", modelId: "gpt-4o" } };
  assert.equal(isDefaultModel(settings, "openai", "gpt-4o"), true, "目标模型应为勾选态");
  assert.equal(isDefaultModel(settings, "openai", "gpt-4o-mini"), false, "同提供商其它模型不勾选");
  assert.equal(isDefaultModel(settings, "anthropic", "gpt-4o"), false, "其它提供商不勾选");
});

test("AC-2：任意时刻至多一个条目为勾选态（互斥的判定依据）", () => {
  const settings = { defaultModel: { provider: "p1", modelId: "m1" } };
  const entries = [
    ["p1", "m1"], ["p1", "m2"], ["p2", "m1"], ["p2", "m2"],
  ];
  const checked = entries.filter(([p, m]) => isDefaultModel(settings, p, m));
  assert.equal(checked.length, 1, "defaultModel 唯一 → 勾选态唯一");
  assert.deepEqual(checked[0], ["p1", "m1"]);
});

test("AC-2：未设置默认模型（defaultModel 缺失/为 null）时无任何勾选", () => {
  for (const settings of [null, undefined, {}, { defaultModel: null }]) {
    assert.equal(isDefaultModel(settings, "p1", "m1"), false, "无默认模型时不应有勾选态");
  }
});