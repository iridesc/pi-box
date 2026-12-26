// 票 #339：会话快照补 model / statusSince / statusDetail 三个字段——服务端单测。
// 覆盖 AC-1（字段存在且类型正确、null 退化）、AC-2（statusSince 内存账本语义）、
// AC-3（statusDetail 判定分支）、AC-4（既有快照契约不变）。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-conv-status-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
await mkdir(join(root, "workspace", "demo"), { recursive: true });
await mkdir(join(root, "meta"), { recursive: true });

const {
  boxSnapshot,
  deriveAgentStatus,
  deriveStatusDetail,
  statusSinceOf,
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

/**
 * 造假 harness：单会话。agentModel / live 可在测试里改写（模拟跨轮状态跃迁）。
 * 与 snapshot-conv-slim.test.mjs 的 fakeHarness 同形，外加可变 LiveDoc / 模型。
 */
function fakeHarness({ agentModel = null, live = null, id = 1 } = {}) {
  const state = { agentModel, live };
  return {
    state,
    async commit(fn) {
      return fn({ scanConversations: () => ({ items: [{ id, owner: null }] }) });
    },
    async watchTaskGraph() { return { value: null, stop: async () => {} }; },
    async snapshot(def, id) {
      if (def === AgentDoc) {
        return {
          cwd: projectCwd("demo"),
          instructions: "",
          ...(state.agentModel ? { model: state.agentModel } : {}),
        };
      }
      if (def === ConversationMeta) {
        return { project: "demo", actorType: "assistant", actorName: "助理", title: "t1", createdAt: 1_700_000_000_000 };
      }
      return state.live; // LiveDoc
    },
  };
}

// ---- AC-3：deriveStatusDetail 判定分支（纯函数）----

test("#339 AC-3：run 活跃 + 停放的 subagent 槽且无 running 槽 → waiting-subagent", () => {
  for (const status of ["pending", "sleeping", "waiting"]) {
    assert.equal(
      deriveStatusDetail({ run: {}, tools: [{ name: "subagent", status }] }),
      "waiting-subagent",
      `subagent 槽 status=${status} 应判 waiting-subagent`,
    );
  }
});

test("#339 AC-3：普通工具等待 → null；存在 running 槽 → null", () => {
  assert.equal(
    deriveStatusDetail({ run: {}, tools: [{ name: "bash", status: "waiting" }] }),
    null,
    "等普通工具结果不是 waiting-subagent",
  );
  assert.equal(
    deriveStatusDetail({ run: {}, tools: [
      { name: "subagent", status: "waiting" },
      { name: "bash", status: "running" },
    ] }),
    null,
    "有 running 槽时不判 waiting-subagent",
  );
  assert.equal(
    deriveStatusDetail({ run: {}, tools: [{ name: "subagent", status: "running" }] }),
    null,
    "subagent 槽自己在跑不算等待子会话",
  );
});

test("#339 AC-3：run 不活跃 / 无槽 → null（null 退化）", () => {
  assert.equal(deriveStatusDetail(null), null);
  assert.equal(deriveStatusDetail({}), null);
  assert.equal(deriveStatusDetail({ run: {} }), null, "run 活跃但没有槽 → null");
  assert.equal(
    deriveStatusDetail({ run: {}, tools: [{ name: "subagent", status: "done" }] }),
    null,
    "done 槽不是停放槽",
  );
});

// ---- 票 #649：deriveStatusDetail 的 waiting-human 分支 ----

test("#649 AC-1：parked 的 await_human 槽且无 running 槽 → waiting-human（三种 parked 状态）", () => {
  for (const status of ["pending", "sleeping", "waiting"]) {
    assert.equal(
      deriveStatusDetail({ run: {}, tools: [{ name: AWAITING_HUMAN_TOOL, status }] }),
      "waiting-human",
      `await_human 槽 status=${status} 应判 waiting-human`,
    );
  }
});

test("#649 AC-1：有 running 槽 → null；无举手工具槽 → null", () => {
  assert.equal(
    deriveStatusDetail({ run: {}, tools: [
      { name: AWAITING_HUMAN_TOOL, status: "sleeping" },
      { name: "bash", status: "running" },
    ] }),
    null,
    "有 running 槽时不判 waiting-human",
  );
  assert.equal(
    deriveStatusDetail({ run: {}, tools: [{ name: AWAITING_HUMAN_TOOL, status: "done" }] }),
    null,
    "done 槽不是停放槽 → null",
  );
  assert.equal(
    deriveStatusDetail({ run: {}, tools: [{ name: "bash", status: "waiting" }] }),
    null,
    "无举手工具槽 → null",
  );
});

test("#649 AC-2：waiting-subagent 口径不回归；两者同时成立时 waiting-human 优先（优先级钉住）", () => {
  assert.equal(
    deriveStatusDetail({ run: {}, tools: [{ name: "subagent", status: "waiting" }] }),
    "waiting-subagent",
    "同样输入仍判 waiting-subagent，不被新分支截走",
  );
  assert.equal(
    deriveStatusDetail({ run: {}, tools: [
      { name: AWAITING_HUMAN_TOOL, status: "sleeping" },
      { name: "subagent", status: "waiting" },
    ] }),
    "waiting-human",
    "parked 举手槽与 parked subagent 槽同时成立 → waiting-human 优先",
  );
});

test("#649 AC-3：deriveAgentStatus 枚举不变——等人工的会话仍是 waiting-tool", () => {
  assert.equal(
    deriveAgentStatus({ run: {}, tools: [{ name: AWAITING_HUMAN_TOOL, status: "sleeping" }] }),
    "waiting-tool",
    "status 枚举不因 waiting-human 新增取值",
  );
});

// ---- AC-2：statusSinceOf 账本语义（纯函数）----

test("#339 AC-2：账本无记录时回落 now；同状态跨轮沿用；跃迁后刷新", () => {
  const id = "unit-ledger-1";
  const t0 = 1_700_000_100_000;
  const t1 = t0 + 5_000;
  // 账本为空（首轮 / 重启后）→ now
  const first = statusSinceOf(id, "idle", t0);
  assert.equal(first, t0);
  // 同状态跨轮 → 沿用旧值
  assert.equal(statusSinceOf(id, "idle", t1), t0, "同状态跨轮不变");
  // 状态跃迁 → 记新时刻
  assert.equal(statusSinceOf(id, "running", t1), t1, "状态跃迁后刷新为 now");
  // 跃迁后再回到旧值也是新时刻（只与上一轮比较）
  assert.equal(statusSinceOf(id, "idle", t1), t1);
});

// ---- 票 #349：账本按快照活跃集合修剪（无界增长 follow-up）----

test("#349：被删会话的账本条目被修剪，存活会话不受影响", async () => {
  const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
  // 首轮：会话 349 入快照，账本记下它的 statusSince。
  const first = await boxSnapshot(fakeHarness({ id: 349 }));
  const since349 = first.conversations[0].statusSince;

  // 模拟会话 349 被删除（scan 里不再出现），只剩会话 450 走一轮装配。
  await tick();
  const second = await boxSnapshot(fakeHarness({ id: 450 }));
  const since450 = second.conversations[0].statusSince;

  // 被删会话的条目已被修剪：再取值回落 now，而不是沿用旧值。
  const t = since450 + 60_000;
  assert.equal(statusSinceOf("349", "idle", t), t, "被删会话的账本条目应被修剪，回落 now");
  // 存活会话的条目不受修剪影响。
  assert.equal(statusSinceOf("450", "idle", t), since450, "存活会话的账本条目保留原 since");
});

// ---- AC-1 / AC-2 / AC-4：快照装配处的字段下发 ----

test("#339 AC-1/AC-4：会话摘要带 model / statusSince / statusDetail，类型正确（含 null 退化）", async () => {
  const snap = await boxSnapshot(fakeHarness({
    agentModel: { provider: "anthropic", modelId: "claude-x" },
    live: { run: {}, tools: [{ name: "subagent", status: "waiting" }] },
  }));
  const conv = snap.conversations[0];
  assert.equal(conv.model, "anthropic/claude-x", "model 拼为 provider/modelId");
  assert.ok(Number.isInteger(conv.statusSince) && conv.statusSince > 0, "statusSince 为毫秒时间戳");
  assert.equal(conv.statusDetail, "waiting-subagent");
  // 既有契约不变：既有字段与 modelRuns / agentsStatus / assistantStatus 形状不动。
  assert.equal(conv.status, "waiting-tool", "status 取值不受 statusDetail 影响");
  assert.ok(Array.isArray(snap.modelRuns?.groups) && snap.modelRuns?.totals, "modelRuns 形状不变");
  assert.equal(typeof snap.agentsStatus, "object");
  assert.equal(typeof snap.assistantStatus, "object");

  // null 退化：无模型、无 live 的会话字段仍在且为 null。
  const idleSnap = await boxSnapshot(fakeHarness());
  const idleConv = idleSnap.conversations[0];
  assert.equal(idleConv.model, null, "无模型时 model 为 null");
  assert.equal(idleConv.statusDetail, null, "无 run 时 statusDetail 为 null");
  assert.ok(Number.isInteger(idleConv.statusSince), "idle 会话也有 statusSince");
});

test("#339 AC-2：装配处账本——同状态跨轮 statusSince 不变，跃迁后刷新，账本空回落 now", async () => {
  // 轮次间微等：保证相邻两轮的 Date.now() 可区分（同一毫秒内快照会得到相同时间戳）。
  const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
  // 独立会话 id：确保首轮时账本里没有它的记录（真「账本空」语义）。
  const harness = fakeHarness({ agentModel: null, live: null, id: 202 });
  const before = Date.now();
  const first = await boxSnapshot(harness);
  const after = Date.now();
  assert.ok(first.conversations[0].statusSince >= before && first.conversations[0].statusSince <= after,
    "账本为空（首轮）时 statusSince 回落 now");

  // 第二轮同状态（idle）→ 沿用。
  await tick();
  const second = await boxSnapshot(harness);
  assert.equal(second.conversations[0].statusSince, first.conversations[0].statusSince,
    "同状态跨轮不变");

  // 状态跃迁为 running → 刷新。
  harness.state.live = { run: {} };
  await tick();
  const third = await boxSnapshot(harness);
  assert.equal(third.conversations[0].status, "running");
  assert.notEqual(third.conversations[0].statusSince, second.conversations[0].statusSince,
    "状态跃迁后 statusSince 更新");
  assert.ok(third.conversations[0].statusSince > second.conversations[0].statusSince,
    "刷新后的时刻更晚");

  // 跃迁回 idle → 再刷新（只与上一轮比较）。
  harness.state.live = null;
  await tick();
  const fourth = await boxSnapshot(harness);
  assert.notEqual(fourth.conversations[0].statusSince, third.conversations[0].statusSince,
    "再次跃迁同样刷新");
});