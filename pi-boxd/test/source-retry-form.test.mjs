// 来源表单「重试次数」输入框 + 退避机制悬浮提示（票 #206，父 spec #202）。
// 静态断言参考 style-theme.test.mjs 的写法；行为断言沿用
// 「从 web/app.js 切真实函数」的既有 seam。
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadFrontendSource } from "./frontend-source.mjs";
import { setLocale, t } from "../web/js/i18n.js";

// 票 #733：界面文案已迁移到 i18n 字典；本文件断言口径仍是中文，
// 统一切到 zh locale，并把 t 注入全局（new Function 切片代码在全局作用域求值）。
setLocale("zh");
globalThis.t = t;

const WEB_DIR = join(dirname(dirname(fileURLToPath(import.meta.url))), "web");
const html = await readFile(join(WEB_DIR, "index.html"), "utf8");
const appJs = await loadFrontendSource();

/** AC-2 契约文案（冻结）：悬浮提示必须逐字一致。 */
const TOOLTIP_TEXT =
  "模型请求失败（服务端过载 / 限流 / 网络中断等）后的自动重试次数。" +
  "间隔从 1 秒开始指数递增、上限 60 秒，带 30% 抖动；" +
  "不可重试的错误（配额/鉴权）不会重试。0 = 不重试。";

/** 从 app.js 源文件里按 `function <name>(` 切出一个顶层函数的完整源码（花括号配平）。 */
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
  for (; i < appJs.length; i += 1) {
    if (appJs[i] === "{") depth += 1;
    else if (appJs[i] === "}") {
      depth -= 1;
      if (depth === 0) return appJs.slice(anchor, i + 1);
    }
  }
  throw new Error(`函数 ${name} 的源码没切完（花括号不配平）`);
}

test("AC-1：来源表单有「重试次数」数字输入框（0~100 整数步进）", () => {
  const row = html.match(/<div class="form-row">\s*<label for="source-retry"[\s\S]*?<input id="source-retry"[^>]*>[\s\S]*?<\/div>/);
  assert.ok(row, "index.html 应有 source-retry 表单行");
  assert.match(row[0], /type="number"/, "应为数字输入框");
  assert.match(row[0], /min="0"/, "下限 0（0 = 不重试是合法值）");
  assert.match(row[0], /max="100"/, "上限 100（与后端 MAX_MAX_RETRIES 一致）");
  assert.match(row[0], /step="1"/, "步进 1（整数）");
});

test("AC-2：label 与输入框上都有逐字一致的退避机制悬浮提示", () => {
  const count = html.split(TOOLTIP_TEXT).length - 1;
  assert.ok(count >= 2, `悬浮提示文案应逐字出现在 label 与输入框的 title 上（实际 ${count} 处）`);
  const titleAttrs = html.match(/title="[^"]*重试次数[^"]*"/g) ?? [];
  for (const attr of titleAttrs) {
    assert.ok(attr.includes(TOOLTIP_TEXT), `title 属性文案必须逐字一致：${attr.slice(0, 80)}…`);
  }
});

test("AC-1/AC-3：打开表单回填当前值，未配置时显示默认 8；0 原样回填", () => {
  // 回填逻辑：retry?.maxRetries ?? 默认 8（默认常量与后端 DEFAULT_MAX_RETRIES 同值）。
  assert.match(appJs, /const SOURCE_MAX_RETRIES_DEFAULT = 8;/, "默认重试次数常量应为 8");
  assert.match(
    appJs,
    /source\.retry\?\.maxRetries[\s\S]{0,120}SOURCE_MAX_RETRIES_DEFAULT/,
    "回填应读取已存 retry.maxRetries，缺失时回落默认 8",
  );
  // AC-3：0 是合法值，回填与提交都不得把 0 当「未配置」换成 8。
  assert.doesNotMatch(
    appJs,
    /maxRetries\s*\|\|\s*SOURCE_MAX_RETRIES_DEFAULT/,
    "不得用 || 回填（0 会被当成缺省吞掉）",
  );
});

test("AC-4：非法输入（负数/非整数/超上限/空）被前端拒绝并给出文案，不静默吞掉", () => {
  const parse = new Function(
    `${sliceFunction("parseSourceRetryInput")}\n return parseSourceRetryInput;`,
  )();
  // 合法值：0 与正常整数。
  assert.deepEqual(parse("8"), { value: 8 });
  assert.deepEqual(parse("0"), { value: 0 }, "0 是合法值（不重试）");
  assert.deepEqual(parse("100"), { value: 100 });
  assert.deepEqual(parse(" 5 "), { value: 5 });
  // 非法值：一律返回错误文案（界面展示，不发起保存）。
  for (const bad of ["-1", "1.5", "abc", "", "  ", "101", "1e999"]) {
    const r = parse(bad);
    assert.equal(r.value, undefined, `非法输入 ${JSON.stringify(bad)} 不应产出值`);
    assert.match(r.error ?? "", /重试次数/, `非法输入 ${JSON.stringify(bad)} 应有中文提示`);
  }
});

test("AC-4：保存入口在非法重试次数时拒绝发起保存；400 错误文案走通用展示", () => {
  // 保存 handler 先检查 payload.retryError（前端拒绝），
  // 后端 400 的 data.error 由既有 `❌ ${data.error}` 分支展示（AC-4 兜底）。
  assert.match(appJs, /if \(payload\.retryError\) \{[\s\S]{0,200}status\.textContent = `❌ \$\{payload\.retryError\}`/,
    "保存入口应对非法重试次数在界面上拒绝");
  assert.match(appJs, /data\.error \|\| t\("common\.saveFailed"\)/, "400 错误文案应展示给用户（票 #733 走 i18n key）");
  // payload 组装：0 原样进 retry.maxRetries。
  assert.match(appJs, /payload\.retry = \{ maxRetries: retry\.value \}/, "合法值应组装为 retry.maxRetries");
});