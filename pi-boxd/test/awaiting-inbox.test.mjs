// 「人类信箱」前端派生单测（票 #651 AC-1/AC-2/AC-3/AC-6；票 #705 去已阅）。
// 沿用既有 seam（同 active-sessions-modal.test.mjs）：从前端源码按函数名
// 切出真实实现（逐字），用 new Function 搭最小求值环境，不引入 DOM。
import test from "node:test";
import assert from "node:assert/strict";
import { loadFrontendSource } from "./frontend-source.mjs";

const source = await loadFrontendSource();

/** 从拼接源码里按 `function <name>(` 切出一个顶层函数的完整源码（花括号配平）。 */
function sliceFunction(name) {
  const anchor = source.indexOf(`function ${name}(`);
  assert.ok(anchor >= 0, `前端源码里找不到函数 ${name}`);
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
  throw new Error(`函数 ${name} 的源码没切完（花括号不配平）`);
}

// eslint-disable-next-line no-new-func
const { deriveAwaitingInbox, awaitingUnreadCount } = new Function(`
  ${sliceFunction("deriveAwaitingInbox")}
  ${sliceFunction("awaitingUnreadCount")}
  return { deriveAwaitingInbox, awaitingUnreadCount };
`)();

/** waiting-human 会话（快照形状：statusDetail + 随快照下发的 awaiting）。 */
function waitingConv(id, awaiting = {}) {
  return {
    id: String(id),
    status: "waiting-tool",
    statusDetail: "waiting-human",
    project: "demo",
    actorType: "agent",
    actorName: "developer",
    title: null,
    awaiting: { requestId: `req-${id}`, question: `问题 ${id}`, options: ["A", "B"], ...awaiting },
  };
}

// ---- AC-2：筛选判据唯一 —— statusDetail === "waiting-human" ----

test("#651 AC-2：只筛 statusDetail === waiting-human，其它状态一律不进箱", () => {
  const snapshot = {
    conversations: [
      waitingConv(3),
      { id: "1", status: "running", statusDetail: null, awaiting: { requestId: "x" } },
      { id: "2", status: "waiting-tool", statusDetail: "waiting-subagent", awaiting: { requestId: "y" } },
      { id: "4", status: "idle", statusDetail: null },
    ],
  };
  const items = deriveAwaitingInbox(snapshot);
  assert.deepEqual(items.map((i) => i.conversationId), ["3"], "只有 waiting-human 进箱");
});

test("#651 AC-2：快照为空 / conversations 缺失 → 空箱（不抛错）", () => {
  assert.deepEqual(deriveAwaitingInbox(null), []);
  assert.deepEqual(deriveAwaitingInbox({}), []);
  assert.deepEqual(deriveAwaitingInbox({ conversations: null }), []);
});

// ---- AC-3：条目字段 = 归属 + 摘要 + 选项 + requestId；排序确定 ----

test("#651 AC-3：条目带归属（项目/名字/id）、摘要、选项与 requestId；无 read 字段（#705 AC-5）", () => {
  const items = deriveAwaitingInbox({ conversations: [waitingConv(7)] });
  assert.deepEqual(items, [{
    conversationId: "7",
    project: "demo",
    actorName: "developer",
    title: null,
    question: "问题 7",
    options: ["A", "B"],
    context: null,
    requestId: "req-7",
  }]);
  assert.ok(!("read" in items[0]), "票 #705 AC-5：已阅概念删除，条目不带 read 字段");
});

// ---- #662 AC-1/AC-3：context 透传（截断已在服务端做一次，前端只透传）----

test("#662：awaiting.context 字符串透传；缺失/非字符串 → null", () => {
  const items = deriveAwaitingInbox({
    conversations: [
      { id: "1", statusDetail: "waiting-human", awaiting: { requestId: "r1", context: "# 背景\n- 要点" } },
      { id: "2", statusDetail: "waiting-human", awaiting: { requestId: "r2", context: 42 } },
      { id: "3", statusDetail: "waiting-human", awaiting: { requestId: "r3" } },
    ],
  });
  assert.equal(items[0].context, "# 背景\n- 要点", "字符串 context 原样透传（不重复截断）");
  assert.equal(items[1].context, null, "非字符串 → null");
  assert.equal(items[2].context, null, "缺失 → null");
});

test("#651 AC-3：awaiting 缺失 / 形状异常按空退化，选项过滤非字符串", () => {
  const items = deriveAwaitingInbox({
    conversations: [{ id: "1", statusDetail: "waiting-human", awaiting: { options: ["A", 5, null] } }],
  });
  assert.equal(items.length, 1);
  assert.equal(items[0].requestId, null);
  assert.equal(items[0].question, "");
  assert.deepEqual(items[0].options, ["A"]);
});

test("#651 AC-6：排序按会话 id 升序（确定性，与快照顺序无关）", () => {
  const items = deriveAwaitingInbox({ conversations: [waitingConv(9), waitingConv(2), waitingConv(5)] });
  assert.deepEqual(items.map((i) => i.conversationId), ["2", "5", "9"]);
});

// ---- 票 #705 AC-4：未读数 = 条目数（消息在就亮，不看已阅）----

test("#705 AC-4：未读数 = items.length；空箱 → 0", () => {
  const snapshot = { conversations: [waitingConv(1), waitingConv(2), waitingConv(3)] };
  assert.equal(awaitingUnreadCount(deriveAwaitingInbox(snapshot)), 3);
  assert.equal(awaitingUnreadCount([]), 0, "条目消失（槽 done）→ 角标归零");
});

test("#705 AC-4/AC-5：未读判定无已阅输入——同快照重复派生计数稳定", () => {
  const snapshot = { conversations: [waitingConv(1), waitingConv(2)] };
  // 已阅账本已删除（AC-5）：派生不接收任何已阅参数，计数只随条目数变。
  assert.equal(awaitingUnreadCount(deriveAwaitingInbox(snapshot)), 2);
  assert.equal(awaitingUnreadCount(deriveAwaitingInbox(snapshot)), 2);
});