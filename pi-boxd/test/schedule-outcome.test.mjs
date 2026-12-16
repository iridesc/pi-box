// 定时任务成败判定：纯 LLM 任务没有命令段，不能因为 exitCode 是 undefined 就判失败。
import test from "node:test";
import assert from "node:assert/strict";
import { scheduleOutcome, NOOP_EXIT_CODE, commandExitOutcome, shouldRunLlmAfterCommand, commandTerminalStatus } from "../src/schedule-outcome.mjs";

test("纯 LLM 任务（没有命令段）LLM 成功 → completed", () => {
  // cp.command 是 undefined，这是线上「异常扫描器自动处置」被误判 failed 的场景
  assert.equal(scheduleOutcome({ command: undefined, llmStatus: "completed" }), "completed");
});

test("纯 LLM 任务 LLM 失败 → failed", () => {
  assert.equal(scheduleOutcome({ command: undefined, llmStatus: "failed" }), "failed");
  assert.equal(scheduleOutcome({ command: undefined, llmStatus: "aborted" }), "failed");
});

test("命令 + LLM：命令成功、LLM 成功 → completed", () => {
  assert.equal(
    scheduleOutcome({ command: { exitCode: 0, timedOut: false }, llmStatus: "completed" }),
    "completed",
  );
});

test("命令 + LLM：命令非零退出 → failed（即使 LLM 跑完了）", () => {
  assert.equal(
    scheduleOutcome({ command: { exitCode: 2, timedOut: false }, llmStatus: "completed" }),
    "failed",
  );
});

test("命令超时 → failed", () => {
  assert.equal(
    scheduleOutcome({ command: { exitCode: 0, timedOut: true }, llmStatus: "completed" }),
    "failed",
  );
});

test("纯命令任务（没有 LLM 段）按退出码判定", () => {
  assert.equal(scheduleOutcome({ command: { exitCode: 0, timedOut: false }, llmStatus: "none" }), "completed");
  assert.equal(scheduleOutcome({ command: { exitCode: 1, timedOut: false }, llmStatus: "none" }), "failed");
});

test("空输入不炸：当作没有命令段、LLM 未失败", () => {
  assert.equal(scheduleOutcome(), "completed");
  assert.equal(scheduleOutcome({}), "completed");
});

// ── 空跳（noop，退出码 3）判定（票 #48 / ADR 0005）─────────────────────────

test("空跳信号约定：退出码为 3", () => {
  assert.equal(NOOP_EXIT_CODE, 3);
});

test("AC-1 场景：command+llm 任务退出码 3 → noop，不进入 LLM 段，运行记录记 skipped", () => {
  assert.equal(commandExitOutcome({ exitCode: 3, timedOut: false }), "noop");
  // 空跳无条件跳过 LLM（不论 onCommandFailure=run 还是 skip）。
  assert.equal(shouldRunLlmAfterCommand({ hasLlm: true, exitState: "noop", onCommandFailure: "run" }), false);
  assert.equal(shouldRunLlmAfterCommand({ hasLlm: true, exitState: "noop", onCommandFailure: "skip" }), false);
  assert.equal(commandTerminalStatus({ exitState: "noop", hasLlm: true }), "skipped");
});

test("AC-2 场景：纯 command 任务退出码 3 → completed + noop 标记，不记 failed", () => {
  assert.equal(shouldRunLlmAfterCommand({ hasLlm: false, exitState: "noop", onCommandFailure: "run" }), false);
  assert.equal(commandTerminalStatus({ exitState: "noop", hasLlm: false }), "completed");
});

test("AC-3 场景：其他非零退出码行为与现状一致", () => {
  assert.equal(commandExitOutcome({ exitCode: 1, timedOut: false }), "failed");
  assert.equal(commandExitOutcome({ exitCode: 7, timedOut: false }), "failed");
  assert.equal(commandExitOutcome({ exitCode: 0, timedOut: false }), "ok");
  assert.equal(commandExitOutcome({ exitCode: 0, timedOut: true }), "failed");
  assert.equal(commandExitOutcome({ exitCode: 3, timedOut: true }), "failed", "超时不算空跳");
  // onCommandFailure 语义不变：skip 不进 LLM，run 进 LLM。
  assert.equal(shouldRunLlmAfterCommand({ hasLlm: true, exitState: "failed", onCommandFailure: "skip" }), false);
  assert.equal(shouldRunLlmAfterCommand({ hasLlm: true, exitState: "failed", onCommandFailure: "run" }), true);
  assert.equal(commandTerminalStatus({ exitState: "failed", hasLlm: true }), "failed");
  // 退出码 0 且无 LLM 段 → completed（现状）。
  assert.equal(shouldRunLlmAfterCommand({ hasLlm: false, exitState: "ok", onCommandFailure: "run" }), false);
  assert.equal(commandTerminalStatus({ exitState: "ok", hasLlm: false }), "completed");
  assert.equal(shouldRunLlmAfterCommand({ hasLlm: true, exitState: "ok", onCommandFailure: "skip" }), true);
  assert.equal(commandTerminalStatus({ exitState: "ok", hasLlm: true }), "completed");
});
