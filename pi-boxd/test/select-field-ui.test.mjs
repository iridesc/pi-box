// 票 #566（父 spec #563）：下拉单选薄封装 selectField + .ui-select 的回归保护。
//  - AC-1/AC-5：selectField 产出挂 .ui-select 的 <select>，option 循环与选中值、
//    onChange 接线正确；option 的 value/textContent/disabled 语义不变；
//  - AC-2：全站（除 select-field.js 封装自身外）再无裸 document.createElement("select")，
//    也无 el("select") 绕过封装；
//  - AC-3：3 处补丁样式（.cfg-thinking-select / .schedule-inline-rule select /
//    .brand-icon select）已从 style.css 删除，样式统一来自 .ui-select。
// DOM 求值方式参考 help-tip.test.mjs：桩 document + new Function 切源码求值。
import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { WEB_DIR } from "./frontend-source.mjs";

/** 最小桩 DOM：只覆盖 select-field.js 用到的节点能力。 */
function createFakeDom() {
  class FakeNode {
    constructor(tag) {
      this.tagName = tag;
      this.childNodes = [];
      this.className = "";
      this.dataset = {};
      this._value = undefined;
      this.disabled = false;
      this.textContent = "";
      this.onchange = null;
    }
    get value() { return this._value ?? ""; }
    set value(v) { this._value = String(v); }
    appendChild(node) { this.childNodes.push(node); return node; }
    replaceChildren(...nodes) { this.childNodes = nodes; }
  }
  return {
    document: {
      createElement(tag) { return new FakeNode(String(tag).toLowerCase()); },
    },
  };
}

async function makeSelectField() {
  const source = await readFile(join(WEB_DIR, "js", "select-field.js"), "utf8");
  const { document } = createFakeDom();
  return new Function(
    "document",
    `${source.replaceAll("export ", "")}\nreturn { selectField, setSelectOptions };`,
  )(document);
}

// ─── AC-1/AC-5：封装本体（DOM 结构 / option 语义 / onChange）─────────────────

test("AC-1：selectField 产出挂 .ui-select 的 <select>，option 数量与选中值正确", async () => {
  const { selectField } = await makeSelectField();
  const sel = selectField({
    options: [
      { value: "a", text: "甲" },
      { value: "b", text: "乙" },
      { value: "c", text: "丙" },
    ],
    value: "b",
  });
  assert.equal(sel.tagName, "select");
  assert.ok(sel.className.split(/\s+/).includes("ui-select"), "应挂 .ui-select class");
  assert.equal(sel.childNodes.length, 3);
  assert.equal(sel.value, "b");
  assert.deepEqual(
    sel.childNodes.map((o) => [o.value, o.textContent]),
    [["a", "甲"], ["b", "乙"], ["c", "丙"]],
  );
});

test("AC-1/AC-5：className 追加、onChange 接线、option 的 disabled/dataset 语义", async () => {
  const { selectField } = await makeSelectField();
  let fired = 0;
  const sel = selectField({
    options: [
      { value: "run", text: "继续", disabled: false },
      { value: "skip", text: "跳过", disabled: true, dataset: { help: "说明" } },
    ],
    value: "skip",
    onChange: () => { fired += 1; },
    className: "ui-select-narrow",
  });
  assert.equal(sel.className, "ui-select ui-select-narrow");
  assert.equal(sel.childNodes[0].disabled, false);
  assert.equal(sel.childNodes[1].disabled, true);
  assert.equal(sel.childNodes[1].dataset.help, "说明");
  assert.equal(typeof sel.onchange, "function");
  sel.onchange();
  assert.equal(fired, 1);
});

test("AC-1：不传 value 时不赋值（保持浏览器默认第一项选中）", async () => {
  const { selectField } = await makeSelectField();
  const sel = selectField({ options: [{ value: "x", text: "X" }] });
  assert.equal(sel._value, undefined, "未传 value 不应主动赋值");
});

test("setSelectOptions：整体替换选项集（动态重建场景）", async () => {
  const { selectField, setSelectOptions } = await makeSelectField();
  const sel = selectField({ options: [{ value: "1", text: "一" }] });
  setSelectOptions(sel, [
    { value: "", text: "跟随模型默认" },
    { value: "high", text: "high" },
  ]);
  assert.equal(sel.childNodes.length, 2);
  assert.deepEqual(sel.childNodes.map((o) => o.value), ["", "high"]);
});

// ─── AC-2：全站无裸 createElement("select") / el("select")（源码断言）────────

test("AC-2：除 select-field.js 封装自身外，全站再无裸 createElement(\"select\") 或 el(\"select\")", async () => {
  const files = ["app.js", ...(await readdir(join(WEB_DIR, "js")))
    .filter((f) => f.endsWith(".js"))
    .map((f) => join("js", f))];
  const offenders = [];
  for (const rel of files) {
    if (rel === "js/select-field.js") continue; // 封装本体是唯一生成入口
    const src = await readFile(join(WEB_DIR, rel), "utf8");
    for (const [i, line] of src.split("\n").entries()) {
      if (line.includes('createElement("select")') || line.includes('el("select"')) {
        offenders.push(`${rel}:${i + 1}: ${line.trim()}`);
      }
    }
  }
  assert.deepEqual(offenders, [], `以下位置仍绕过 selectField：\n${offenders.join("\n")}`);
});

// ─── AC-3：3 处补丁样式已删，样式统一来自 .ui-select（源码断言）──────────────

test("AC-3：style.css 已删 3 处补丁规则，且 .ui-select 规则存在", async () => {
  const css = await readFile(join(WEB_DIR, "style.css"), "utf8");
  assert.ok(!css.includes(".cfg-thinking-select"), ".cfg-thinking-select 补丁应已删除");
  assert.ok(!css.includes(".schedule-inline-rule select"), ".schedule-inline-rule select 补丁应已删除");
  assert.ok(!/\.brand-icon select/.test(css), ".brand-icon select 补丁应已删除");
  assert.match(css, /\.ui-select\s*\{/, "应有 .ui-select 统一样式规则");
  assert.match(css, /\.ui-select:focus\s*\{/, "应有 .ui-select:focus 规则");
});