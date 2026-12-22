// 票 #385 AC-3：前端消费 convCoverage 触发历史会话补拉。
// 覆盖：convSnapshotIncomplete 判定（included < total）、renderSessions
// 的补拉触发点确实由该判定门控（接线回归：门控缺失=静默少显示/重复打接口）。
import test from "node:test";
import assert from "node:assert/strict";
import { loadFrontendSource, sliceFunction } from "./frontend-source.mjs";

const source = await loadFrontendSource();

const convSnapshotIncomplete = new Function(`
  ${sliceFunction(source, "convSnapshotIncomplete")}
  return convSnapshotIncomplete;
`)();

test("#385 AC-3：included < total 判为不完整子集", () => {
  assert.equal(convSnapshotIncomplete({ convCoverage: { total: 120, included: 61, rule: "active+recent" } }), true);
});

test("#385 AC-3：included == total（全量携带）不触发补拉", () => {
  assert.equal(convSnapshotIncomplete({ convCoverage: { total: 5, included: 5, rule: "active+recent" } }), false);
});

test("#385 AC-3：convCoverage 缺失或字段非法视为完整（服务端契约保证必带）", () => {
  assert.equal(convSnapshotIncomplete({}), false);
  assert.equal(convSnapshotIncomplete(null), false);
  assert.equal(convSnapshotIncomplete({ convCoverage: null }), false);
  assert.equal(convSnapshotIncomplete({ convCoverage: { total: 10 } }), false, "缺 included 不判不完整");
  assert.equal(convSnapshotIncomplete({ convCoverage: { total: "10", included: "5" } }), false, "字符串字段不判不完整");
});

test("#385 AC-3 接线：renderSessions 的补拉由 convSnapshotIncomplete 门控", () => {
  const renderSessions = sliceFunction(source, "renderSessions");
  const gate = renderSessions.indexOf("convSnapshotIncomplete(state)");
  const fetchCall = renderSessions.indexOf("ensureConvHistory(actor)");
  assert.ok(gate >= 0, "renderSessions 必须消费 convSnapshotIncomplete（否则 convCoverage 无消费点）");
  assert.ok(fetchCall > gate, "ensureConvHistory 调用必须在门控之后（不完整子集才补拉）");
});