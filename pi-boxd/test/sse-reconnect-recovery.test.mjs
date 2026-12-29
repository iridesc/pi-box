// 重连恢复走增量（票 #168，spec #162「重连恢复」）：
//   - AC-1：重连（restartSse 路径）不再无条件拉一次全量状态；新连接带
//     delta= 与 sv= 回报，由事件流增量通道补齐断线期间的变化；
//   - AC-2：全量拉取保留为兜底——重连后超过 SSE_RECOVERY_FALLBACK_MS
//     一帧数据帧都没收到（协议不兼容 / 增量缺失）才拉一次 /api/state；
//   - AC-3：断线期间的变化由新连接首个 tick 的完整 dynamic 帧补齐
//     （服务端行为，sse-parts.test.mjs 覆盖）；这里断言客户端合并入口
//     （mergeSnapshotPayload）仍被数据帧驱动；
//   - AC-4：连续重连失败不反复拉全量——一段连续没收到数据帧的失败内，
//     全量兜底至多一次；收到数据帧（增量通道恢复）后上限清除。
// 沿用既有 seam：从 web/app.js 源文件按函数/常量名切出真实实现（逐字），
// 配假时钟 + 假 EventSource（同 sse-heartbeat-client.test.mjs 的做法）。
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
  for (; i < source.length; i += 1) {
    if (source[i] === "{") depth += 1;
    else if (source[i] === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(anchor, i + 1);
    }
  }
  throw new Error(`函数 ${name} 的源码没切完（花括号不配平）`);
}

/** 从源文件里切一个顶层 `const NAME = ...;` 声明。 */
function sliceConst(name) {
  const re = new RegExp(`^(?:export )?const ${name} = [^\\n]*?;`, "m");
  const match = re.exec(source);
  assert.ok(match, `web/app.js 里找不到常量 ${name}`);
  return match[0].replace(/^export /, "");
}

/** 假时钟：手动推进，驱动 setTimeout/setInterval（不 sleep）。 */
function makeClock() {
  let t = 1_700_000_000_000;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => t,
    setTimeout(fn, ms) { const id = nextId++; timers.set(id, { at: t + Number(ms), every: null, fn }); return id; },
    clearTimeout(id) { timers.delete(id); },
    setInterval(fn, ms) { const id = nextId++; timers.set(id, { at: t + Number(ms), every: Number(ms), fn }); return id; },
    clearInterval(id) { timers.delete(id); },
    advance(ms) {
      const end = t + ms;
      for (;;) {
        let dueId = null;
        let due = null;
        for (const [id, tm] of timers) {
          if (tm.at <= end && (due === null || tm.at < due.at)) { dueId = id; due = tm; }
        }
        if (!due) break;
        t = due.at;
        if (due.every !== null) due.at = t + due.every;
        else timers.delete(dueId);
        due.fn();
      }
      t = end;
    },
  };
}

/** 假 EventSource：构造后视为 OPEN，记录 URL。 */
function makeEventSourceClass(instances) {
  class FakeEventSource {
    constructor(url) {
      this.url = url;
      this.readyState = 1; // OPEN
      this._handlers = new Map();
      this.closed = false;
      instances.push(this);
    }
    addEventListener(name, fn) {
      this._handlers.set(name, [...(this._handlers.get(name) ?? []), fn]);
    }
    emit(name, data = "{}") {
      for (const fn of this._handlers.get(name) ?? []) fn({ data });
    }
    /** 模拟收到一帧数据（走 onmessage）。 */
    emitData(data) {
      if (typeof this.onmessage === "function") this.onmessage({ data });
    }
    close() { this.readyState = 2; this.closed = true; }
  }
  FakeEventSource.CLOSED = 2;
  return FakeEventSource;
}

/** 组装运行时：真实切片实现 + 假时钟/EventSource/记录桩。 */
function makeRuntime() {
  const clock = makeClock();
  const instances = [];
  const resyncCalls = [];
  const indicatorCalls = [];
  const diffCalls = [];
  const FakeEventSource = makeEventSourceClass(instances);
  const runtime = new Function(
    "EventSource", "Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval",
    "updateSseIndicator", "resyncSnapshot", "diffSnapshot",
    "trackUnreadConversations", "notifyConversationFinished", "applySnapshotDiff",
    "preserveSnapshotUnderMaintenance", "prunePendingConversations",
    `
    let sseSource = null;
    let sseWatchdog = null;
    let sseRetry = 0;
    let sseRetryTimer = null;
    let sseLastRxAt = 0;
    let sseStarted = true;
    let heldStaticVersions = { agents: "v1" };
    let sseRecoveryTimer = null;
    let sseFullFallbackDone = false;
    let agentsCache = {};
    let schedulesCache = {};
    let state = { conversations: [{ id: "c1", status: "idle" }] };
    ${sliceConst("SSE_SILENCE_MS")}
    ${sliceConst("SSE_BACKOFF_MS")}
    ${sliceConst("SSE_DELTA_VERSION")}
    ${sliceConst("SSE_RECOVERY_FALLBACK_MS")}
    ${["mergeConversationDelta", "mergeSnapshotPayload", "adoptSnapshot", "applySnapshotFrame", "closeSse", "restartSse", "connectSse", "startSseWatchdog", "fullSnapshotFallback"].map(sliceFunction).join("\n")}
    return {
      connectSse, restartSse, closeSse, startSseWatchdog,
      getSource: () => sseSource,
      getRetry: () => sseRetry,
      getState: () => state,
      getFullFallbackDone: () => sseFullFallbackDone,
    };
    `,
  )(
    FakeEventSource, { now: clock.now },
    clock.setTimeout, clock.clearTimeout, clock.setInterval, clock.clearInterval,
    (s, reason) => { indicatorCalls.push({ state: s, reason }); },
    () => { resyncCalls.push(clock.now()); },
    (prev, next) => { const d = { conversations: prev !== next }; diffCalls.push(d); return d; },
    () => ({ changed: false, finished: [] }),
    () => {},
    () => {},
    // 上游 #188 引入的维护态保留纯函数：本沙箱数据无维护标记，透传即可。
    (prev, next) => next,
    // 票 #384：adoptSnapshot 里的乐观占位剪枝，本沙箱无新建占位，空操作即可。
    () => {},
  );
  return { ...runtime, clock, instances, resyncCalls, indicatorCalls, diffCalls };
}

const SILENCE_MS = 25_000;
const RECOVERY_MS = 6_000;

test("AC-1：重连不再拉全量；新连接带 delta= 与 sv= 增量通道参数", () => {
  const rt = makeRuntime();
  rt.connectSse();
  rt.startSseWatchdog();
  const first = rt.getSource();

  // 静默 30s 触发看门狗重建（重连路径）。
  rt.clock.advance(SILENCE_MS + 5_000);
  rt.clock.advance(1_000); // 1s 退避
  const second = rt.getSource();
  assert.equal(rt.instances.length, 2, "退避后应重建连接");
  assert.notEqual(second, first);
  assert.equal(rt.resyncCalls.length, 0, "重连时不应再无条件拉一次全量状态（票 #168 AC-1）");
  assert.match(second.url, /[?&]delta=2(?:&|$)/, "新连接应回报增量能力 delta=2");
  assert.match(second.url, /[?&]sv=/, "新连接应回报已持有静态块版本 sv=");
});

test("AC-2：重连后超时收不到任何数据帧（协议不兼容/增量缺失）才全量兜底一次", () => {
  const rt = makeRuntime();
  rt.connectSse();
  rt.startSseWatchdog();

  rt.clock.advance(SILENCE_MS + 5_000); // 看门狗判死
  rt.clock.advance(1_000);              // 重连
  assert.equal(rt.resyncCalls.length, 0, "重连当下不应拉全量");

  // 恢复窗口内一帧数据都没有 → 兜底一次。
  rt.clock.advance(RECOVERY_MS);
  assert.equal(rt.resyncCalls.length, 1, "超时未收到数据帧应全量兜底一次（AC-2）");

  // 兜底后再等多久也不重复拉（AC-4 上限）。
  rt.clock.advance(60_000);
  assert.equal(rt.resyncCalls.length, 1, "同一失败段内全量兜底至多一次（AC-4）");
});

test("AC-2：首屏连接不启动兜底计时（首屏加载本就走全量）", () => {
  const rt = makeRuntime();
  rt.connectSse(); // 非重连路径
  rt.clock.advance(RECOVERY_MS + 1_000);
  assert.equal(rt.resyncCalls.length, 0, "首屏连接超窗不应触发全量兜底");
});

test("AC-4：连续多轮重连失败，全量兜底仍只一次；收到数据帧后上限清除、再失败可再兜底", () => {
  const rt = makeRuntime();
  rt.connectSse();

  // 第一轮：重连 → 超窗兜底一次（走 restartSse 重连路径，退避 1s）。
  rt.restartSse("测试断线");
  rt.clock.advance(1_000);
  rt.clock.advance(RECOVERY_MS);
  assert.equal(rt.resyncCalls.length, 1);
  assert.equal(rt.getFullFallbackDone(), true, "兜底后应处于「本失败段已兜底」状态");

  // 后续两轮重连失败（退避 2s / 5s）：不再重复拉全量。
  for (let i = 0; i < 2; i += 1) {
    rt.restartSse("测试断线");
    rt.clock.advance(20_000); // 退避 + 恢复窗口全部走完
    assert.equal(rt.resyncCalls.length, 1, `第 ${i + 2} 轮重连失败不应再拉全量（AC-4）`);
  }

  // 收到一帧合法数据（增量通道恢复工作）→ 上限清除。
  const es = rt.getSource();
  es.emitData(JSON.stringify({ delta: 2, conv: { added: [{ id: "c2", status: "idle" }] } }));
  assert.equal(rt.getFullFallbackDone(), false, "收到数据帧应清除兜底上限");
  assert.equal(rt.getState().conversations.length, 2, "数据帧应正常合并进本地状态");

  // 再次失败 → 允许再兜底一次（新的失败段）。
  rt.restartSse("测试断线");
  rt.clock.advance(20_000);
  assert.equal(rt.resyncCalls.length, 2, "新失败段应允许再兜底一次");
});

test("#168 AC-1：重连场景字节对比（现网量级合成快照：全量状态 vs 重连恢复帧）", () => {
  // 现网口径（spec #162 实测）：全量状态 737,289 B ≈ dynamic 436,895 B
  //（其中会话数组 420,442 B / 1095 会话）+ 静态块 ≈ 300 KB。
  // 旧重连成本 = 每次重连拉一次全量 /api/state；
  // 新重连成本 = 新连接首帧（完整 dynamic，sv= 无缺失则静态块不重传）。
  const conversations = Array.from({ length: 450 }, (_, i) => ({
    id: `conv-${10000 + i}`,
    title: `会话标题示例 ${i}：一段足够长的中文标题用来贴近现网单会话字节量`,
    status: i % 7 === 0 ? "running" : "idle",
    projectId: `project-${i % 7}`,
    agentPath: `project-${i % 7}/assistant/agent-${i % 13}`,
    updatedAt: 1_700_000_000_000 + i,
    lastMessagePreview: `最近一条消息的预览文本 ${i}：${"内容".repeat(40)}`,
  }));
  const dynamicOther = { taskGraph: { nodes: Array.from({ length: 200 }, (_, i) => ({ id: i, label: `任务 ${i}` })) } };
  // 静态块（客户端已持有全部版本，sv= 回报后服务端不重传）。
  const staticAgents = { agentsByProject: Object.fromEntries(Array.from({ length: 7 }, (_, p) => [
    `project-${p}`,
    Array.from({ length: 40 }, (_, a) => ({ name: `agent-${p}-${a}`, prompt: "提示词正文".repeat(200) })),
  ])) };
  const staticVersions = { agents: "v1" };
  const fullState = { conversations, ...dynamicOther, ...staticAgents, metaProject: "meta", staticVersions };
  // 旧路径：重连拉一次全量 /api/state。
  const oldBytes = Buffer.byteLength(JSON.stringify(fullState));
  // 新路径：重连后首帧 = 完整 dynamic（静态块无缺失不进帧）。
  const recoveryFrame = { dynamic: { conversations, ...dynamicOther } };
  const newBytes = Buffer.byteLength(JSON.stringify(recoveryFrame));
  console.log(`#168 AC-1 重连字节对比（450 会话合成）：全量状态 ${oldBytes} B vs 重连恢复帧 ${newBytes} B（约 ${(oldBytes / newBytes).toFixed(1)}×）`);
  assert.ok(newBytes < oldBytes * 0.75, `重连恢复帧应显著小于全量状态：${newBytes} vs ${oldBytes}`);
});

test("AC-3：数据帧驱动的合并入口保持工作（差量帧合并进本地状态）", () => {
  const rt = makeRuntime();
  rt.connectSse();
  const es = rt.getSource();
  es.emitData(JSON.stringify({
    delta: 2,
    conv: { changed: [{ id: "c1", status: "running" }], removed: [] },
  }));
  assert.deepEqual(
    rt.getState().conversations,
    [{ id: "c1", status: "running" }],
    "差量帧应按 id 原位合并",
  );
  assert.ok(rt.diffCalls.length >= 1, "合并后应触发一次 diff 应用");
});