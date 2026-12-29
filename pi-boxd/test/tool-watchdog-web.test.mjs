// tool watchdog 卡死状态的前端可见性单测（票 #381 AC-3）：
// stuck 状态在会话行状态点 / 状态标签 / 忙碌判定 / 活跃会话弹窗中都有独立档位，
// 用户能区分「模型慢（running）」「排队（queued）」「工具卡死（stuck）」。
//
// 沿用既有前端单测 seam：从 web/ 源码按函数名切出真实实现（逐字），不打桩。
import test from "node:test";
import assert from "node:assert/strict";

import { loadFrontendSource, sliceFunction } from "./frontend-source.mjs";
import { setLocale, t } from "../web/js/i18n.js";

// 票 #733：界面文案已迁移到 i18n 字典；本文件断言口径仍是中文，
// 统一切到 zh locale，并把 t 注入全局（new Function 切片代码在全局作用域求值）。
setLocale("zh");
globalThis.t = t;

const source = await loadFrontendSource();
const runtime = new Function(`
  ${sliceFunction(source, "isHumanFacingConversation")}
  ${sliceFunction(source, "conversationStatusDotPresentation")}
  ${sliceFunction(source, "agentStatusLabel")}
  ${sliceFunction(source, "conversationBusy")}
  ${sliceFunction(source, "activeSessionStatusLabel")}
  ${sliceFunction(source, "isActiveConversationStatus")}
  return { isHumanFacingConversation, conversationStatusDotPresentation, agentStatusLabel,
    conversationBusy, activeSessionStatusLabel, isActiveConversationStatus };
`)();
const {
  conversationStatusDotPresentation, agentStatusLabel,
  conversationBusy, activeSessionStatusLabel, isActiveConversationStatus,
} = runtime;

test("AC-3：stuck 会话的状态点是错误色并说明工具卡死", () => {
  const dot = conversationStatusDotPresentation({ status: "stuck" });
  assert.equal(dot?.kind, "error");
  assert.match(dot?.label ?? "", /卡死/);
});

test("AC-3：running / queued / stuck 三档标签互不相同（能区分模型慢、排队、工具卡死）", () => {
  const labels = new Set([
    agentStatusLabel("running"),
    agentStatusLabel("queued"),
    agentStatusLabel("stuck"),
  ]);
  assert.equal(labels.size, 3);
  assert.match(agentStatusLabel("stuck"), /卡死/);
});

test("AC-3：stuck 会话按忙碌 / 活跃处理（状态会持续出现在界面上）", () => {
  assert.equal(conversationBusy({ status: "stuck" }), true);
  assert.equal(isActiveConversationStatus("stuck"), true);
  assert.equal(activeSessionStatusLabel("stuck"), "工具卡死");
});