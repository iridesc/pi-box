// 票 #187 前端提示：删除会话成功后按回传清单提示「已停用 N 个定时任务」（AC-2）、
// 停用失败时如实提示（AC-4）；停用任务的失败运行原因在定时任务卡片可见（AC-5）。
// 做法沿用 #123：从 web/app.js 逐字切出真实实现，注入假 fetch / uiAlert（票 #751），不起网络。
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { loadFrontendSource } from "./frontend-source.mjs";
import { setLocale, t } from "../web/js/i18n.js";

// 票 #733：界面文案已迁移到 i18n 字典；本文件断言口径仍是中文，
// 统一切到 zh locale，并把 t 注入全局（new Function 切片代码在全局作用域求值）。
setLocale("zh");
globalThis.t = t;

const _srcDir = dirname(fileURLToPath(import.meta.url));
const APP_JS = join(dirname(_srcDir), "web", "app.js");
const source = await loadFrontendSource();

/** 从 app.js 源文件里按 `function <name>(` 切出一个顶层函数的完整源码（花括号配平）。 */
function sliceFunction(src, name) {
  const anchor = src.indexOf(`function ${name}(`);
  assert.ok(anchor >= 0, `web/app.js 里找不到函数 ${name}`);
  const start = src.lastIndexOf("async ", anchor) === anchor - 6 ? anchor - 6 : anchor;
  let i = anchor + `function ${name}`.length;
  let parens = 0;
  for (; i < src.length; i += 1) {
    if (src[i] === "(") parens += 1;
    else if (src[i] === ")") {
      parens -= 1;
      if (parens === 0) break;
    }
  }
  const bodyStart = src.indexOf("{", i);
  let depth = 0;
  for (let j = bodyStart; j < src.length; j += 1) {
    if (src[j] === "{") depth += 1;
    else if (src[j] === "}") {
      depth -= 1;
      if (depth === 0) return src.slice(start, j + 1);
    }
  }
  throw new Error(`函数 ${name} 的源码没切完（花括号不配平）`);
}

function buildDeleteConversation(response, alerts) {
  const fetchStub = async () => ({
    ok: true,
    status: 200,
    json: async () => response,
  });
  const body = `
    // 票 #750 AC-7：自建确认弹窗替换原生 confirm，注入 uiConfirm 异步 stub。
    const uiConfirm = async () => true;
    const conversationBusy = () => false;
    const deletingConversations = new Set();
    const conversationDisplayTitle = (c) => c.title ?? String(c.id);
    const forgetDeletedConversation = () => {};
    const refresh = async () => {};
    const fetch = arguments[0];
    // 票 #751 AC-3/AC-6：停用清单/删除失败提示改走 uiAlert，注入异步 stub（断言口径不变）。
    const uiAlert = async (opts) => { arguments[1].push(String(opts?.message ?? "")); };
    ${sliceFunction(source, "deleteConversation")}
    return deleteConversation;
  `;
  // eslint-disable-next-line no-new-func
  return new Function(body)(fetchStub, alerts);
}

test("AC-2：删除成功且回传停用清单 → 提示「已停用 N 个定时任务」含名称", async () => {
  const alerts = [];
  const del = buildDeleteConversation({
    ok: true,
    deleted: 1,
    conversationId: 42,
    disabledSchedules: [{ id: "s1", name: "每日报告" }, { id: "s2", name: "清理脚本" }],
    scheduleDisableFailures: [],
  }, alerts);
  await del({ id: 42, title: "旧会话" }, null);
  assert.equal(alerts.length, 1);
  assert.ok(alerts[0].includes("已停用 2 个定时任务"));
  assert.ok(alerts[0].includes("每日报告"));
  assert.ok(alerts[0].includes("清理脚本"));
});

test("AC-4：停用失败项如实提示，删除本身不弹错误", async () => {
  const alerts = [];
  const del = buildDeleteConversation({
    ok: true,
    deleted: 1,
    conversationId: 42,
    disabledSchedules: [],
    scheduleDisableFailures: [{ id: "s9", name: "写入失败任务", error: "EISDIR" }],
  }, alerts);
  await del({ id: 42, title: "旧会话" }, null);
  assert.equal(alerts.length, 1);
  assert.ok(alerts[0].includes("1 个定时任务停用失败"));
  assert.ok(alerts[0].includes("写入失败任务"));
});

test("无停用清单时不弹提示（删除行为不变）", async () => {
  const alerts = [];
  const del = buildDeleteConversation({ ok: true, deleted: 1, conversationId: 42 }, alerts);
  await del({ id: 42, title: "旧会话" }, null);
  assert.deepEqual(alerts, []);
});

test("AC-5：定时任务卡片对 failed 运行记录显示错误原因（重新启用后的提示路径）", () => {
  // fillScheduleList 依赖整棵渲染树，这里做源码级断言：失败运行记录必须把
  // latestRun.error 附到「最近运行」行（真实行为由 tester 动态验证界面展示）。
  const fn = sliceFunction(source, "fillScheduleList");
  assert.ok(fn.includes("latestRun.status === \"failed\""), "失败运行分支必须存在");
  assert.ok(fn.includes("latestRun.error"), "失败原因必须展示");
});