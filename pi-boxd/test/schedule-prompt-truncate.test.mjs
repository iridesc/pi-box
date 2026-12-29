// 票 #490：项目设置定时任务区去掉折叠 + LLM 提示词默认截断 120 字符。
//
// 覆盖（逐条对应 issue 的 AC）：
// - AC-4：LLM 段提示词超过 120 字符时卡片上只展示前 120 字符 + 「…」；
//         不超过 120 字符时原样展示。
// - AC-5：被截断的提示词不能在卡片上展开全文（卡片 DOM 里不存在完整原文）。
// - AC-7：只动 LLM 段 prompt；schedule.command.run 与旧字段 schedule.prompt 不截断。
//
// 做法沿用 #454：从 web/app.js 逐字切出真实 fillScheduleList 实现，注入假 DOM，
// 纯前端切片测试，不 import 后端模块、不起网络、不触碰任何数据目录。
import test from "node:test";
import assert from "node:assert/strict";
import { loadFrontendSource, sliceFunction } from "./frontend-source.mjs";
import { setLocale, t } from "../web/js/i18n.js";

// 票 #733：界面文案已迁移到 i18n 字典；本文件断言口径仍是中文，
// 统一切到 zh locale，并把 t 注入全局（new Function 切片代码在全局作用域求值）。
setLocale("zh");
globalThis.t = t;

const source = await loadFrontendSource();

function createFakeDom() {
  class FakeNode {
    constructor(kind) {
      this.kind = kind;
      this.childNodes = [];
      this.parentNode = null;
      this.className = "";
      this._text = "";
      this.onclick = null;
      this.disabled = false;
      this._attrs = {};
      this._listeners = new Map();
    }
    // 票 #565：卡片开关走 aria-checked + click 监听，垫片补齐最小能力。
    setAttribute(name, value) { this._attrs[name] = String(value); }
    getAttribute(name) { return this._attrs[name] ?? null; }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push(fn);
    }
    get textContent() {
      if (this.kind === "text") return this._text;
      return this.childNodes.map((c) => c.textContent).join("");
    }
    set textContent(value) {
      this._text = String(value ?? "");
      if (this.kind === "text") return;
      this.childNodes = [];
      if (this._text) this.appendChild(document.createTextNode(this._text));
    }
    appendChild(node) {
      if (node.parentNode) node.parentNode.removeChild(node);
      node.parentNode = this;
      this.childNodes.push(node);
      return node;
    }
    removeChild(node) {
      const i = this.childNodes.indexOf(node);
      if (i >= 0) { this.childNodes.splice(i, 1); node.parentNode = null; }
      return node;
    }
    append(...nodes) { for (const n of nodes) this.appendChild(n); }
    replaceChildren(...nodes) {
      this.childNodes = [];
      for (const n of nodes) this.appendChild(n);
    }
    querySelectorAll(selector) {
      const [tag, ...classes] = String(selector).trim().split(".");
      const out = [];
      const match = (node) => {
        if (node.kind !== "element") return false;
        if (tag && String(node.tagName ?? "").toLowerCase() !== tag.toLowerCase()) return false;
        const own = String(node.className).split(/\s+/);
        return classes.every((cls) => own.includes(cls));
      };
      const walk = (node) => {
        for (const c of node.childNodes) { if (match(c)) out.push(c); walk(c); }
      };
      walk(this);
      return out;
    }
  }
  const document = {
    createElement(tag) {
      const node = new FakeNode("element");
      node.tagName = String(tag).toUpperCase();
      return node;
    },
    createTextNode(text) {
      const node = new FakeNode("text");
      node._text = String(text ?? "");
      return node;
    },
  };
  return { document };
}

/** 只含 fillScheduleList 所需依赖的前端运行时（真实实现逐字切片）。 */
function makeRuntime() {
  const { document } = createFakeDom();
  const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const src = [
    // 票 #565：启用/停用改用滑动开关组件，求值环境里用真实实现。
    sliceFunction(source, "toggleSwitchChecked"),
    sliceFunction(source, "setToggleSwitchChecked"),
    sliceFunction(source, "setToggleSwitchLabel"),
    sliceFunction(source, "toggleSwitch"),
    sliceFunction(source, "scheduleToggleLabel"),
    sliceFunction(source, "fillScheduleList"),
    "return { fillScheduleList };",
  ].join("\n");
  const runtime = new Function(
    "document", "el", "fetch", "schedulesCache", "scheduleRunsCache", "selected",
    "scheduleKindLabel", "timezoneLabel", "formatDateTime", "runStatusLabel",
    "openScheduleEditor", "openScheduleLog", "reloadSchedules", "refresh", "render",
    src,
  )(
    document, el,
    async () => ({ ok: true, json: async () => ({}) }),
    {}, {}, null,
    (s) => s.kind ?? "llm",
    (v) => v,
    () => "",
    () => null,
    () => {},
    () => {},
    async () => ({ schedules: [] }),
    async () => {},
    () => {},
  );
  return { ...runtime, document, el };
}

function renderSchedules(schedules) {
  const rt = makeRuntime();
  const body = rt.document.createElement("div");
  rt.fillScheduleList(body, "demo", schedules);
  return { rt, body };
}

test("AC-4：LLM 提示词超过 120 字符 → 卡片只展示前 120 字符 + …", () => {
  const long = "长".repeat(200);
  const { body } = renderSchedules([{ id: "a", name: "长提示词", kind: "llm", llm: { prompt: long } }]);
  const promptNodes = body.querySelectorAll(".schedule-prompt");
  assert.equal(promptNodes.length, 1, "LLM 卡片应有一个 schedule-prompt 节点");
  const shown = promptNodes[0].textContent;
  assert.equal(shown, `${long.slice(0, 120)}…`, "应展示前 120 字符并以 … 结尾");
  assert.equal(shown.length, 121, "截断后长度为 120 字符 + 1 个省略号");
});

test("AC-4：LLM 提示词恰好 120 字符 → 原样展示、无省略号；不足 120 也原样", () => {
  const exactly = "限".repeat(120);
  const short = "短提示";
  const { body } = renderSchedules([
    { id: "a", name: "恰好120", kind: "llm", llm: { prompt: exactly } },
    { id: "b", name: "很短", kind: "llm", llm: { prompt: short } },
  ]);
  const prompts = body.querySelectorAll(".schedule-prompt");
  assert.equal(prompts.length, 2);
  assert.equal(prompts[0].textContent, exactly, "恰好 120 字符应原样展示");
  assert.ok(!prompts[0].textContent.includes("…"), "恰好 120 字符不应追加省略号");
  assert.equal(prompts[1].textContent, short, "不足 120 字符原样展示");
});

test("AC-5：卡片上不存在完整原文，也没有展开入口（全文只在编辑弹窗查看）", () => {
  const head = "头".repeat(120);
  const tail = "尾".repeat(50);
  const { body } = renderSchedules([{ id: "a", name: "截断任务", kind: "llm", llm: { prompt: `${head}${tail}` } }]);
  assert.ok(!body.textContent.includes(tail), "被截断的原文不得出现在卡片 DOM 里");
  const promptNode = body.querySelectorAll(".schedule-prompt")[0];
  assert.equal(promptNode.onclick, null, "提示词节点不应可点击展开全文");
  assert.equal(promptNode.title, undefined, "提示词节点不应通过 title 泄露全文");
});

test("AC-7：命令段 schedule.command.run 与旧字段 schedule.prompt 不截断", () => {
  const longCmd = "c".repeat(200);
  const longLegacy = "p".repeat(200);
  const { body } = renderSchedules([
    { id: "a", name: "纯命令", kind: "command", command: { run: longCmd } },
    { id: "b", name: "旧字段", kind: "llm", prompt: longLegacy },
    { id: "c", name: "命令+LLM", kind: "command+llm", command: { run: longCmd }, llm: { prompt: "短" } },
  ]);
  const prompts = body.querySelectorAll(".schedule-prompt");
  const texts = prompts.map((n) => n.textContent);
  assert.ok(texts.includes(`命令：${longCmd}`), "command.run 应原样展示");
  assert.ok(texts.includes(longLegacy), "旧字段 schedule.prompt 应原样展示");
  assert.ok(!texts.some((t) => t.includes("…")), "命令与旧字段路径不应出现截断省略号");
});