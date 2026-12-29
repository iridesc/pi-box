// 票 #180：助理名在界面生效（前端纯函数 + 快照 diff）。
// 与 active-sessions-modal.test.mjs 同一套模式：从 web/app.js 源码切片
// 顶层纯函数到最小求值环境断言，不需要 DOM、不需要起服务。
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

const _srcDir = dirname(fileURLToPath(import.meta.url));
const APP_JS = join(dirname(_srcDir), "web", "app.js");
const source = await loadFrontendSource();

/** 从 app.js 源文件里按 `function <name>(` 切出顶层函数的完整源码（花括号配平）。 */
function sliceFunction(name) {
  const anchor = source.indexOf(`function ${name}(`);
  assert.ok(anchor >= 0, `web/app.js 里找不到函数 ${name}`);
  let i = anchor + `function ${name}`.length;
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
  throw new Error(`函数 ${name} 花括号不配平`);
}

const runtimeSource = `
  let state = null;
  ${sliceFunction("assistantDisplayNameFor")}
  ${sliceFunction("conversationDisplayTitle")}
  ${sliceFunction("scheduleAssistantRoleLabel")}
  ${sliceFunction("conversationNotifyTitle")}
  ${sliceFunction("sameJson")}
  ${sliceFunction("diffSnapshot")}
  return { assistantDisplayNameFor, conversationDisplayTitle, scheduleAssistantRoleLabel,
    conversationNotifyTitle, diffSnapshot, setState: (v) => { state = v; } };
`;
// eslint-disable-next-line no-new-func
const {
  assistantDisplayNameFor, conversationDisplayTitle, scheduleAssistantRoleLabel,
  conversationNotifyTitle, diffSnapshot, setState,
} = new Function(runtimeSource)();

const assistantConv = (overrides) => ({
  id: 1, title: "", actorType: "assistant", actorName: "助理", project: "demo", ...overrides,
});

test("AC-1：助理名取自快照 assistantByProject；未设置回落「助理」", () => {
  setState(null);
  assert.equal(assistantDisplayNameFor("demo"), "助理", "无快照 → 默认名");
  setState({ assistantByProject: { demo: { name: null } } });
  assert.equal(assistantDisplayNameFor("demo"), "助理", "name 为 null → 默认名");
  setState({ assistantByProject: { demo: { name: "小助手" } } });
  assert.equal(assistantDisplayNameFor("demo"), "小助手");
  setState({ assistantByProject: { demo: { name: "  小帮手  " } } });
  assert.equal(assistantDisplayNameFor("demo"), "小帮手", "去首尾空白");
});

test("AC-2：无标题助理会话默认标题 = 自定义名 + 会话；未设置 = 「助理会话」", () => {
  setState({ assistantByProject: { demo: { name: "小助手" } } });
  assert.equal(conversationDisplayTitle(assistantConv({})), "小助手会话");
  setState({ assistantByProject: {} });
  assert.equal(conversationDisplayTitle(assistantConv({})), "助理会话", "回落默认名");
  assert.equal(
    conversationDisplayTitle(assistantConv({ title: "自定义" })), "自定义",
    "显式标题优先",
  );
});

test("AC-3/AC-8：会话通知标题（助理型）用当前名字——老会话（actorName 是旧值）也显示新名字", () => {
  setState({ assistantByProject: { demo: { name: "新名字" } } });
  // 老会话的 actorName 还是改名前的字面量「助理」：显示名取快照当前名字。
  assert.equal(conversationNotifyTitle(assistantConv({ actorName: "助理" })), "demo · 新名字");
  const agentConv = { id: 2, title: "", actorType: "agent", actorName: "worker", project: "demo" };
  assert.equal(conversationNotifyTitle(agentConv), "demo · worker", "Agent 会话不受影响");
});

test("AC-5：定时任务角色下拉的助理项 = 自定义名 +（项目助理）身份提示", () => {
  setState({ assistantByProject: { demo: { name: "小助手" } } });
  assert.equal(scheduleAssistantRoleLabel("demo"), "小助手（项目助理）");
  setState({ assistantByProject: {} });
  assert.equal(scheduleAssistantRoleLabel("demo"), "助理（项目助理）");
});

test("AC-7：快照 diff 纳入助理定义比较——改名产生 assistants 差异", () => {
  const prev = {
    projects: ["demo"],
    conversations: [assistantConv({ id: 5 })],
    assistantByProject: { demo: { name: "旧名字", tools: ["read"] } },
    agentsByProject: { demo: [] },
  };
  const next = {
    ...prev,
    assistantByProject: { demo: { name: "新名字", tools: ["read"] } },
  };
  const diff = diffSnapshot(prev, next);
  assert.equal(diff.assistants, true, "助理定义（含名字）变化 → assistants 差异");
  const same = diffSnapshot(prev, { ...prev });
  assert.equal(same.assistants, false, "无变化时不产生 assistants 差异");
});