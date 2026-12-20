// 票 #209 AC-1 / AC-2 / AC-3 / AC-4 / AC-5 / AC-6 / AC-9 的纯逻辑单测：
// 闸门内核（获取 / 释放 / FIFO 排队 / 租约回收 / 等待被中止 / 未配置上限不排队）
// 与配置形状 modelLimits 的归一化口径。不 import durable、不碰文件系统。
import test from "node:test";
import assert from "node:assert/strict";
import {
  createModelGate,
  gateKey,
  maxConcurrencyOf,
  normalizeModelLimits,
  DEFAULT_LEASE_MS,
  WAIT_ABORTED,
  limitGainedKeys,
} from "../src/model-gate.mjs";

const KEY = gateKey("local-qwen", "qwen3-35b-a3b");

/** 可控时钟：now() 返回给定时间，advance 推进。 */
function fakeClock(start = 1_000) {
  let t = start;
  return { now: () => t, advance: (ms) => { t += ms; } };
}

test("AC-1：modelLimits 取上限，非法值按不限（null）而不是报错", () => {
  const limits = {
    "a/m": { maxConcurrency: 2 },
    "b/m": { maxConcurrency: 0 },
    "c/m": { maxConcurrency: -3 },
    "d/m": { maxConcurrency: "abc" },
    "e/m": { maxConcurrency: 1.5 },
    "f/m": {},
    "g/m": null,
  };
  assert.equal(maxConcurrencyOf(limits, "a/m"), 2);
  assert.equal(maxConcurrencyOf(limits, "b/m"), null, "0 按不限");
  assert.equal(maxConcurrencyOf(limits, "c/m"), null, "负数按不限");
  assert.equal(maxConcurrencyOf(limits, "d/m"), null, "非数字按不限");
  assert.equal(maxConcurrencyOf(limits, "e/m"), null, "非整数按不限");
  assert.equal(maxConcurrencyOf(limits, "f/m"), null, "缺字段按不限");
  assert.equal(maxConcurrencyOf(limits, "g/m"), null, "null 条目按不限");
  assert.equal(maxConcurrencyOf(limits, "not/configured"), null, "未配置按不限");
  assert.equal(maxConcurrencyOf(undefined, "a/m"), null, "没有 modelLimits 整体按不限");
});

test("AC-1：normalizeModelLimits 只留合法项，非法值丢弃（= 不限）", () => {
  assert.deepEqual(
    normalizeModelLimits({
      "a/m": { maxConcurrency: 2 },
      "bad/zero": { maxConcurrency: 0 },
      "bad/neg": { maxConcurrency: -1 },
      "bad/text": { maxConcurrency: "x" },
      "": { maxConcurrency: 4 },
      "no/count": {},
    }),
    { "a/m": { maxConcurrency: 2 } },
  );
  assert.deepEqual(normalizeModelLimits(null), {});
  assert.deepEqual(normalizeModelLimits([1, 2]), {});
  assert.deepEqual(normalizeModelLimits("nope"), {});
});

test("AC-9：未配置上限时不排队、不等待、行为与没有闸门时一致", () => {
  const gate = createModelGate();
  for (let i = 0; i < 50; i++) {
    const result = gate.acquire(KEY, `owner-${i}`, null);
    assert.equal(result.granted, true, "不限并发时每个会话都立刻拿到额度");
    assert.equal(result.wait, null, "没有上限就不产生等待");
  }
  assert.deepEqual(gate.snapshot(KEY), { limit: null, holders: [], queued: [] }, "不限的 key 不进账本");
  assert.deepEqual(gate.queuedOwners(), [], "没有排队的人");
  // 释放也幂等：没持有过调用 release 不报错。
  assert.equal(gate.release(KEY, "owner-0"), false);
});

test("AC-2：额度只在内存、按模型分组；同一会话重复取额度幂等（只占 1 份）", () => {
  const gate = createModelGate();
  assert.equal(gate.acquire(KEY, "c1", 1).granted, true, "第一份给 c1");
  assert.equal(gate.acquire(KEY, "c1", 1).granted, true, "同一会话重复取：幂等，仍然拿到");
  assert.equal(gate.snapshot(KEY).holders.length, 1, "同一会话只占 1 份");
  assert.equal(gate.acquire(KEY, "c2", 1).granted, false, "上限 1 已被 c1 占满，c2 必须排队");
  // 另一个模型独立分组，互不影响。
  const other = gateKey("deepseek", "deepseek-chat");
  assert.equal(gate.acquire(other, "c3", 1).granted, true, "另一个模型一组，互不干扰");
  assert.equal(gate.snapshot(KEY).holders.length, 1);
  assert.equal(gate.snapshot(other).holders.length, 1);
});

test("AC-3：额度已满时 FIFO 排队，等待期间不占额度，前一个释放后队首自动开跑", async () => {
  const gate = createModelGate();
  assert.equal(gate.acquire(KEY, "c1", 1).granted, true);
  const order = [];
  const w2 = gate.acquire(KEY, "c2", 1);
  const w3 = gate.acquire(KEY, "c3", 1);
  const w4 = gate.acquire(KEY, "c4", 1);
  assert.equal(w2.granted, false);
  assert.equal(w2.position, 1, "c2 排第一");
  assert.equal(w3.position, 2, "c3 排第二");
  assert.equal(w4.position, 3, "c4 排第三");
  assert.equal(gate.snapshot(KEY).holders.length, 1, "等待期间不占额度（仍只有 1 个持有者）");
  assert.equal(gate.snapshot(KEY).queued.length, 3, "三个在排队");
  w2.wait.then(() => order.push("c2"));
  w3.wait.then(() => order.push("c3"));
  w4.wait.then(() => order.push("c4"));
  // 依次释放：每次释放后队首自动获得额度（不需要用户再操作）。
  gate.release(KEY, "c1");
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(order, ["c2"], "c2 第一个开跑");
  assert.equal(gate.isHolder(KEY, "c2"), true);
  assert.equal(gate.isHolder(KEY, "c3"), false, "c3 还在等");
  gate.release(KEY, "c2");
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(order, ["c2", "c3"], "c3 接着开跑");
  gate.release(KEY, "c3");
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(order, ["c2", "c3", "c4"], "c4 最后开跑");
  assert.equal(gate.snapshot(KEY).holders.length, 1);
  assert.equal(gate.snapshot(KEY).holders[0].owner, "c4");
});

test("AC-3：上限 2 时前两个直接跑，后来的排队，释放一份就放行一个", async () => {
  const gate = createModelGate();
  assert.equal(gate.acquire(KEY, "c1", 2).granted, true);
  assert.equal(gate.acquire(KEY, "c2", 2).granted, true);
  const w3 = gate.acquire(KEY, "c3", 2);
  const w4 = gate.acquire(KEY, "c4", 2);
  assert.equal(w3.granted, false);
  assert.equal(w4.granted, false);
  let c3Ran = false;
  w3.wait.then(() => { c3Ran = true; });
  gate.release(KEY, "c1");
  await new Promise((r) => setImmediate(r));
  assert.equal(c3Ran, true, "释放一份就放行队首 c3");
  assert.equal(gate.snapshot(KEY).holders.length, 2, "仍占着 2 份（c2 与 c3）");
  assert.equal(gate.snapshot(KEY).queued.length, 1, "c4 还在排");
});

test("AC-4：正常回答 / 失败 / 中止三种结束方式都归还，且立即给下一个等待者用", async () => {
  const gate = createModelGate();
  for (const how of ["answer", "failure", "abort"]) {
    const key = gateKey("prov", how);
    assert.equal(gate.acquire(key, "holder", 1).granted, true, `${how}: 先占满`);
    const w = gate.acquire(key, "waiter", 1);
    assert.equal(w.granted, false, `${how}: 后来的排队`);
    let ran = false;
    w.wait.then(() => { ran = true; });
    // 三种路径都只是「归还」这一件事；释放后无需等租约过期就能给下一个用。
    gate.release(key, "holder");
    await new Promise((r) => setImmediate(r));
    assert.equal(ran, true, `${how}: 归还后等待者立刻拿到额度`);
    assert.equal(gate.isHolder(key, "waiter"), true);
    gate.release(key, "waiter");
  }
});

test("AC-5：持有者续租时超过一个租约周期也不会被回收；失联则租约过期自动回收额度", () => {
  const clock = fakeClock();
  const gate = createModelGate({ now: clock.now, leaseMs: DEFAULT_LEASE_MS });
  assert.equal(gate.acquire(KEY, "alive", 1).granted, true);
  assert.equal(gate.acquire(KEY, "dead", 1).granted, false, "dead 排队");

  // alive 持续续租：每半个租约周期续一次，走过 5 个租约周期仍然持有。
  for (let i = 0; i < 10; i++) {
    clock.advance(DEFAULT_LEASE_MS / 2);
    assert.equal(gate.renew(KEY, "alive"), true);
    gate.tick();
    assert.equal(gate.isHolder(KEY, "alive"), true, `续租后第 ${i + 1} 次 tick 不会被回收`);
    assert.equal(gate.snapshot(KEY).holders.length, 1, "tick 不给排队者偷跑（额度仍满）");
  }
  // dead 一直没拿到额度，不属于持有者，与它无关。
  // alive 现在失联：不再续租，过一个租约周期后 tick 回收它的额度并放行队首 dead。
  clock.advance(DEFAULT_LEASE_MS);
  const reclaimed = gate.tick();
  assert.equal(reclaimed, 1, "失联持有者的额度被兜底回收");
  assert.equal(gate.isHolder(KEY, "alive"), false);
  assert.equal(gate.isHolder(KEY, "dead"), true, "回收出来的额度自动给队首");
});

test("AC-5：acquire 时也会先回收过期租约（下一轮无需等 tick）", () => {
  const clock = fakeClock();
  const gate = createModelGate({ now: clock.now, leaseMs: 1_000 });
  assert.equal(gate.acquire(KEY, "dead", 1).granted, true);
  clock.advance(1_000);
  assert.equal(gate.acquire(KEY, "next", 1).granted, true, "过期租约在取额度时就地回收");
  assert.equal(gate.snapshot(KEY).holders.map((h) => h.owner).join(","), "next");
});

test("AC-6：等待中被取消（会话被请求中止）→ 放弃等待、不占额度、不阻塞后面", async () => {
  const gate = createModelGate();
  assert.equal(gate.acquire(KEY, "c1", 1).granted, true);
  const w2 = gate.acquire(KEY, "c2", 1);
  const w3 = gate.acquire(KEY, "c3", 1);
  assert.equal(w2.position, 1);
  // c2 等待中被取消。
  assert.equal(gate.cancelWait(KEY, "c2"), false, "c2 没占额度，取消排队不算归还额度");
  assert.equal(gate.waitingKeyOf("c2"), null, "c2 不再排队");
  assert.equal(gate.snapshot(KEY).queued.length, 1, "队列里只剩 c3");
  assert.equal(gate.snapshot(KEY).queued[0].owner, "c3");
  assert.equal(gate.snapshot(KEY).queued[0].position, 1, "c3 顶到队首");
  // 释放 c1 后 c3 直接开跑；c2 的等待永远不 resolve（它已经放弃了）。
  let c2Ran = false;
  let c3Ran = false;
  w2.wait.then(() => { c2Ran = true; });
  w3.wait.then(() => { c3Ran = true; });
  gate.release(KEY, "c1");
  await new Promise((r) => setImmediate(r));
  assert.equal(c2Ran, false, "被取消的等待不再开跑");
  assert.equal(c3Ran, true, "后面的 c3 立刻拿到额度");
  assert.equal(gate.isHolder(KEY, "c2"), false);
});

test("AC-9：重复排队同一 owner 幂等（不会一条会话占两个坑）", () => {
  const gate = createModelGate();
  assert.equal(gate.acquire(KEY, "c1", 1).granted, true);
  const first = gate.acquire(KEY, "c2", 1);
  const second = gate.acquire(KEY, "c2", 1);
  assert.equal(first.granted, false);
  assert.equal(second.granted, false);
  assert.equal(second.position, 1, "复用同一条排队");
  assert.equal(gate.snapshot(KEY).queued.length, 1, "队列里只出现一次");
  assert.equal(first.wait, second.wait, "两次拿到的等待是同一个");
});

test("AC-5：releaseOwner 释放该会话在所有模型上的持有与排队", () => {
  const gate = createModelGate();
  const KEY2 = gateKey("p2", "m2");
  assert.equal(gate.acquire(KEY, "c1", 1).granted, true);
  assert.equal(gate.acquire(KEY2, "c1", 1).granted, true);
  const w = gate.acquire(KEY, "c2", 1);
  gate.releaseOwner("c1");
  assert.equal(gate.isHolder(KEY, "c1"), false);
  assert.equal(gate.isHolder(KEY2, "c1"), false);
  assert.equal(gate.isHolder(KEY, "c2"), true, "空出的额度给了队首");
  assert.ok(w.wait);
});

test("setLimit：上限变大立即放行队首；配置删掉回落不限", () => {
  const gate = createModelGate();
  assert.equal(gate.acquire(KEY, "c1", 1).granted, true);
  const w = gate.acquire(KEY, "c2", 1);
  assert.equal(w.granted, false);
  gate.setLimit(KEY, 2);
  assert.equal(gate.isHolder(KEY, "c2"), true, "上限提到 2 后 c2 立刻开跑");
  gate.setLimit(KEY, null);
  assert.deepEqual(gate.snapshot(KEY).holders, [], "上限被删掉 → 这一组退场（不限并发）");
});

test("WAIT_ABORTED 是一个稳定的错误码串（等待被中止时的拒绝码）", () => {
  assert.equal(WAIT_ABORTED, "GATE_WAIT_ABORTED");
});

// —— 评审 finding F-2 回归：上限被删掉 / 变成非法值时，排队者必须得到确定结局 ——

test("F-2：排队中上限被删掉（setLimit null）→ 等待者 promise 被 settle、等待记录清空", async () => {
  const gate = createModelGate();
  assert.equal(gate.acquire(KEY, "c1", 1).granted, true, "c1 持有唯一额度");
  const w2 = gate.acquire(KEY, "c2", 1);
  assert.equal(w2.granted, false, "c2 排队");

  // 上限被删掉（配置移除 / 非法值 / 读取失败归为 null）：
  gate.setLimit(KEY, null);

  // 等待者的 promise 必须 settle（不能永不 resolve 把会话卡死在排队里）：
  let settled = false;
  w2.wait.then(() => { settled = true; });
  await Promise.race([w2.wait, new Promise((r) => setTimeout(r, 100))]);
  assert.equal(settled, true, "等待者的 promise 得到确定结局");
  assert.equal(gate.waitingKeyOf("c2"), null, "waiting 记录清空（快照不再显示 queued）");
  assert.deepEqual(gate.queuedOwners(), [], "没有残留等待者");
  assert.equal(gate.snapshot(KEY).limit, null, "该组已退场（不限并发）");
});

test("F-2：排队中新的 acquire 带 limit=null（条目被删/改坏）→ 同样唤醒全部等待者", async () => {
  const gate = createModelGate();
  assert.equal(gate.acquire(KEY, "c1", 1).granted, true);
  const w2 = gate.acquire(KEY, "c2", 1);
  const w3 = gate.acquire(KEY, "c3", 1);
  assert.equal(w2.granted, false);
  assert.equal(w3.granted, false);

  // 有人在满额时带着 null 上限进来（配置刚好在这时变成非法/被删）：
  const newcomer = gate.acquire(KEY, "c4", null);
  assert.equal(newcomer.granted, true, "不限并发立即放行");

  let settled2 = false;
  let settled3 = false;
  w2.wait.then(() => { settled2 = true; });
  w3.wait.then(() => { settled3 = true; });
  await Promise.race([
    Promise.all([w2.wait, w3.wait]),
    new Promise((r) => setTimeout(r, 100)),
  ]);
  assert.equal(settled2 && settled3, true, "两个等待者都被唤醒");
  assert.deepEqual(gate.queuedOwners(), [], "队列清空");
  assert.equal(gate.waitingKeyOf("c2"), null);
  assert.equal(gate.waitingKeyOf("c3"), null);
});

test("票 #211：排队条目记录入队时刻，queuedSnapshot 拍平全部等待者（位置 + enqueuedAt + limit）", () => {
  const clock = fakeClock(10_000);
  const gate = createModelGate({ now: clock.now });
  const other = gateKey("deepseek", "deepseek-chat");
  assert.equal(gate.acquire(KEY, "c1", 2).granted, true);
  assert.equal(gate.acquire(other, "d1", 1).granted, true);
  clock.advance(3_000);
  assert.equal(gate.acquire(KEY, "c2", 2).granted, true, "还没满");
  clock.advance(4_000);
  const w3 = gate.acquire(KEY, "c3", 2);
  assert.equal(w3.granted, false, "满了，c3 排队");
  const w4 = gate.acquire(other, "d2", 1);
  assert.equal(w4.granted, false, "另一组也排队");
  clock.advance(1_500);

  const snap = gate.snapshot(KEY);
  assert.equal(snap.queued[0].owner, "c3");
  assert.equal(snap.queued[0].enqueuedAt, 17_000, "入队时刻 = 入队当时的时钟");

  const flat = gate.queuedSnapshot();
  assert.equal(flat.length, 2, "两个 key 上的等待者都拍平");
  const keyEntry = flat.find((item) => item.key === KEY);
  const otherEntry = flat.find((item) => item.key === other);
  assert.equal(keyEntry.owner, "c3");
  assert.equal(keyEntry.position, 1);
  assert.equal(keyEntry.enqueuedAt, 17_000);
  assert.equal(keyEntry.limit, 2, "带上限（前端显示「上限 N 并发」）");
  assert.equal(otherEntry.owner, "d2");
  assert.equal(otherEntry.position, 1);

  // 放行后从快照消失。
  gate.release(KEY, "c1");
  assert.equal(gate.queuedSnapshot().some((item) => item.owner === "c3"), false, "c3 已被放行");
  assert.deepEqual(gate.queuedSnapshot().filter((item) => item.key === KEY), [], "该组队列空了");
});

// ── 票 #218：运行期新增上限时「从不限变为有上限」的 key 判定（纯函数口径） ──────────

test("#218：limitGainedKeys 只返回从无上限变为有上限的 key", () => {
  const gained = limitGainedKeys(
    {
      "a/m": { maxConcurrency: 2 },   // 一直有上限 → 不算新增
      "b/m": { maxConcurrency: 0 },   // 旧值非法 = 不限 → 新增算
      "c/m": {},                      // 旧无上限，新值仍非法 → 不算
      "d/m": { maxConcurrency: "" },  // 新值非法 = 不限 → 不算
    },
    {
      "a/m": { maxConcurrency: 2 },
      "b/m": { maxConcurrency: 1 },
      "c/m": {},
      "d/m": { maxConcurrency: "" },
      "e/m": { maxConcurrency: 3 },   // 旧表里没有 → 新增算
    },
  );
  assert.deepEqual([...gained].sort(), ["b/m", "e/m"]);
  assert.deepEqual(limitGainedKeys(undefined, { "a/m": { maxConcurrency: 1 } }), ["a/m"], "旧表缺失也能判定");
  assert.deepEqual(limitGainedKeys({ "a/m": { maxConcurrency: 1 } }, undefined), [], "旧有新无 = 删除上限，不是新增");
});
