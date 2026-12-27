// 「人类信箱」的快照出口（票 #651 AC-2/AC-3，票 #662：context 进快照、上限 1000 字）。
// 覆盖：parkedAwaitingSlotInfo 判据（与 deriveStatusDetail 的 waiting-human 同源）、
// boxSnapshot 会话摘要按需下发 awaiting（requestId / question / options / context，
// context 截到 1000 字）、非 waiting-human 会话不带 awaiting 键（摘要瘦身）。
//
// 隔离：数据目录全部 mkdtemp 临时目录（pi-box-runtime-guard），不碰生产
// /home/agent/.pi-boxd、不监听端口。fakeHarness 与 snapshot-conv-status-fields.test.mjs 同形。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-awaiting-inbox-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
await mkdir(join(root, "workspace", "demo"), { recursive: true });
await mkdir(join(root, "meta"), { recursive: true });

// 强制隔离断言：任何路径落在生产数据目录内都拒绝执行。
if (process.env.PI_BOXD_DATA_DIR.includes("/home/agent/.pi-boxd")) {
  throw new Error("测试拒绝使用生产数据目录 /home/agent/.pi-boxd");
}

const {
  boxSnapshot,
  deriveStatusDetail,
  parkedAwaitingSlotInfo,
} = await import("../src/box-snapshot.mjs");
// 举手工具名唯一事实源（#647）：判据里硬编码 "await_human"，一致性由下方单测钉住。
const { AWAITING_HUMAN_TOOL } = await import("../src/awaiting-tools.mjs");

// 票 #528：配置文档存储绑定（本文件不起完整 harness，用独立内存 Session）。
const { bindTestConfigDocs } = await import("./helpers/config-store.mjs");
bindTestConfigDocs();

const { projectCwd } = await import("../src/paths.mjs");
const { AgentDoc } = await import("@earendil-works/pi-durable");
const { ConversationMeta } = await import("../src/conversation-meta.mjs");

test.after(async () => { await rm(root, { recursive: true, force: true }); });

/** 造假 harness：单会话，LiveDoc 可变（模拟 parked 举手槽）。 */
function fakeHarness({ live = null, id = 1 } = {}) {
  const state = { live };
  return {
    state,
    async commit(fn) {
      return fn({ scanConversations: () => ({ items: [{ id, owner: null }] }) });
    },
    async watchTaskGraph() { return { value: null, stop: async () => {} }; },
    async snapshot(def) {
      if (def === AgentDoc) return { cwd: projectCwd("demo"), instructions: "" };
      if (def === ConversationMeta) {
        return { project: "demo", actorType: "agent", actorName: "developer", title: "发布裁决", createdAt: 1_700_000_000_000 };
      }
      return state.live; // LiveDoc
    },
  };
}

/** parked 举手槽的 live（park 提交后的形状：槽 sleeping + details 已写入）。 */
function parkedLive(overrides = {}) {
  return {
    run: {},
    tools: [{
      name: AWAITING_HUMAN_TOOL,
      status: "sleeping",
      details: {
        requestId: "req-9",
        question: "发布到哪个组？",
        options: ["A组", "B组"],
        context: "一段可以很长的补充背景".repeat(50),
      },
      ...overrides,
    }],
  };
}

// ---- AC-3：parkedAwaitingSlotInfo 判据（纯函数）----

test("#651 AC-3 / #662 AC-1：parked 举手槽 → { requestId, question, options, context }，与 waiting-human 判据同源", () => {
  for (const status of ["pending", "sleeping", "waiting"]) {
    const live = parkedLive({ status });
    const info = parkedAwaitingSlotInfo(live);
    assert.deepEqual(
      { requestId: info.requestId, question: info.question, options: info.options, context: info.context },
      {
        requestId: "req-9",
        question: "发布到哪个组？",
        options: ["A组", "B组"],
        context: "一段可以很长的补充背景".repeat(50), // 550 字 < 1000：原样不截断
      },
      `await_human 槽 status=${status} 应提取出通知详情`,
    );
    assert.equal(deriveStatusDetail(live), "waiting-human");
  }
});

test("#651 AC-3：无 parked 举手槽 / run 不活跃 → null（非 waiting-human 恒无详情）", () => {
  assert.equal(parkedAwaitingSlotInfo(null), null);
  assert.equal(parkedAwaitingSlotInfo({}), null);
  assert.equal(parkedAwaitingSlotInfo({ run: {} }), null, "run 活跃但没有槽 → null");
  assert.equal(parkedAwaitingSlotInfo(parkedLive({ status: "done" })), null, "done 槽不是停放槽");
  assert.equal(parkedAwaitingSlotInfo(parkedLive({ status: "running" })), null, "running 槽不判 waiting-human");
  assert.equal(
    parkedAwaitingSlotInfo({ run: {}, tools: [{ name: "subagent", status: "waiting" }] }),
    null,
    "waiting-subagent 不带信箱详情",
  );
});

test("#651 AC-3：details 缺失 / 形状异常按空退化，不抛错", () => {
  assert.deepEqual(
    parkedAwaitingSlotInfo({ run: {}, tools: [{ name: AWAITING_HUMAN_TOOL, status: "sleeping" }] }),
    { requestId: null, question: "", options: [], context: null },
  );
  assert.deepEqual(
    parkedAwaitingSlotInfo({
      run: {},
      tools: [{ name: AWAITING_HUMAN_TOOL, status: "sleeping", details: { requestId: 42, options: ["A", 7], context: 42 } }],
    }),
    { requestId: null, question: "", options: ["A"], context: null },
  );
});

// ---- #662 AC-1：context 上限 1000 字，超出截断加省略标记 ----

test("#662 AC-1：context ≤1000 字原样；>1000 字截到 1000 字加省略标记", () => {
  const info1000 = parkedAwaitingSlotInfo(parkedLive({
    details: { requestId: "r", question: "q", options: [], context: "x".repeat(1000) },
  }));
  assert.equal(info1000.context, "x".repeat(1000), "恰好 1000 字不截断");

  const long = "y".repeat(1500);
  const infoLong = parkedAwaitingSlotInfo(parkedLive({
    details: { requestId: "r", question: "q", options: [], context: long },
  }));
  assert.equal(infoLong.context, `${"y".repeat(1000)}…`, "截断保留前 1000 字原文 + 省略标记");
  assert.ok(!infoLong.context.includes(long), "不把原文整段塞进快照");
});

test("#662 AC-1：context 缺失 → null（不带空字符串占位）", () => {
  const info = parkedAwaitingSlotInfo(parkedLive({
    details: { requestId: "r", question: "q", options: [] },
  }));
  assert.equal(info.context, null);
});

// ---- AC-2/AC-3：boxSnapshot 会话摘要按需下发 awaiting ----

test("#651 AC-2/AC-3 + #662 AC-1：waiting-human 会话的摘要带 awaiting（含截断后的 context），statusDetail 不变", async () => {
  const harness = fakeHarness({ live: parkedLive({
    details: {
      requestId: "req-9", question: "发布到哪个组？", options: ["A组", "B组"], context: "c".repeat(1200),
    },
  }) });
  const snap = await boxSnapshot(harness);
  const conv = snap.conversations.find((c) => String(c.id) === "1");
  assert.equal(conv.statusDetail, "waiting-human");
  assert.deepEqual(
    { requestId: conv.awaiting.requestId, question: conv.awaiting.question, options: conv.awaiting.options },
    { requestId: "req-9", question: "发布到哪个组？", options: ["A组", "B组"] },
  );
  assert.equal(conv.awaiting.context, `${"c".repeat(1000)}…`, "context 随快照下发且截到 1000 字");
});

test("#651 AC-2：非 waiting-human 会话摘要不带 awaiting 键（瘦身口径）", async () => {
  const harness = fakeHarness({ live: null }); // idle
  const snap = await boxSnapshot(harness);
  const conv = snap.conversations.find((c) => String(c.id) === "1");
  assert.equal(conv.statusDetail, null);
  assert.equal("awaiting" in conv, false, "没有举手槽的会话不带 awaiting 键");
});