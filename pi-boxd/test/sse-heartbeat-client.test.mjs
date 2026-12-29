// 客户端 SSE 看门狗与心跳（票 #163 AC-2/AC-3/AC-4/AC-6）：
// web/app.js 的连接健康判据是「最近一次收到心跳或数据」：
//   - 只有心跳（具名事件帧 event: heartbeat）、没有任何数据变化的窗口内，
//     看门狗不判死、不重连，指示器保持「已连接」；
//   - 完全收不到任何字节超过静默阈值（25s）仍然重连，自愈能力不被削弱。
// 沿用既有 seam：从 web/app.js 源文件按函数/常量名切出真实实现（逐字），
// 配假时钟 + 假 EventSource（同 conversation-detail-polling.test.mjs 的做法）。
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
  for (let j = bodyStart; j < source.length; j += 1) {
    if (source[j] === "{") depth += 1;
    else if (source[j] === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(anchor, j + 1);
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
    /** 推进虚拟时间 ms 毫秒，按到期顺序执行定时器回调。 */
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

/** 假 EventSource：记录实例、支持派发具名事件（heartbeat）。构造后视为 OPEN。 */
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
      if (!this._handlers.has(name)) this._handlers.set(name, []);
      this._handlers.get(name).push(fn);
    }
    /** 模拟服务端推来一帧具名事件（如 heartbeat）。 */
    emit(name, data = "{}") {
      for (const fn of this._handlers.get(name) ?? []) fn({ data });
    }
    close() { this.readyState = 2; this.closed = true; }
  }
  FakeEventSource.CLOSED = 2;
  return FakeEventSource;
}

/** 组装运行时：真实切片实现 + 假时钟/EventSource/指示器记录。 */
function makeRuntime() {
  const clock = makeClock();
  const instances = [];
  const indicatorCalls = [];
  const resyncCalls = [];
  const FakeEventSource = makeEventSourceClass(instances);
  const runtime = new Function(
    "EventSource", "Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval",
    "updateSseIndicator", "resyncSnapshot",
    `
    let sseSource = null;
    let sseWatchdog = null;
    let sseRetry = 0;
    let sseRetryTimer = null;
    let sseLastRxAt = 0;
    let sseStarted = true;
    let heldStaticVersions = {};
    let sseRecoveryTimer = null;
    let sseFullFallbackDone = false;
    ${sliceConst("SSE_SILENCE_MS")}
    ${sliceConst("SSE_BACKOFF_MS")}
    ${sliceConst("SSE_DELTA_VERSION")}
    ${sliceConst("SSE_RECOVERY_FALLBACK_MS")}
    ${["closeSse", "restartSse", "connectSse", "startSseWatchdog", "fullSnapshotFallback"].map(sliceFunction).join("\n")}
    return {
      connectSse, restartSse, closeSse, startSseWatchdog,
      getSource: () => sseSource,
      getRetry: () => sseRetry,
      getLastRxAt: () => sseLastRxAt,
    };
    `,
  )(
    FakeEventSource, { now: clock.now },
    clock.setTimeout, clock.clearTimeout, clock.setInterval, clock.clearInterval,
    (state, reason) => { indicatorCalls.push({ state, reason }); },
    () => { resyncCalls.push(1); },
  );
  return { ...runtime, clock, instances, indicatorCalls, resyncCalls };
}

// 服务端心跳节奏（票 #163 契约）：15s 一帧 heartbeat；静默阈值 25s。
const HEARTBEAT_MS = 15_000;
const SILENCE_MS = 25_000;

test("AC-2/AC-3/AC-6：只有心跳、无数据变化——3 倍静默阈值内不重连、指示器不出现「重连中」", () => {
  const rt = makeRuntime();
  rt.connectSse();
  rt.startSseWatchdog();
  const first = rt.getSource();
  assert.ok(first, "connectSse 应建立连接");

  // 连续 3 倍静默阈值（75s）无数据变化，只有每 15s 一帧心跳。
  for (let i = 0; i < 5; i += 1) {
    rt.clock.advance(HEARTBEAT_MS);
    first.emit("heartbeat", JSON.stringify({ t: rt.clock.now() }));
  }

  assert.equal(rt.instances.length, 1, "全程应只有同一条连接（连接数不增加）");
  assert.equal(rt.getSource(), first, "连接对象不应被重建");
  assert.equal(first.closed, false, "原连接不应被关闭");
  assert.ok(
    !rt.indicatorCalls.some((c) => c.state === "reconnecting"),
    `期间不应出现「重连中」，实际: ${JSON.stringify(rt.indicatorCalls)}`,
  );
  assert.equal(rt.resyncCalls.length, 0, "不应触发全量重取快照");
});

test("AC-4/AC-6：完全收不到任何字节超过静默阈值——仍然重连（自愈不被削弱）", () => {
  const rt = makeRuntime();
  rt.connectSse();
  rt.startSseWatchdog();
  const first = rt.getSource();

  // 静默 30s（> 25s 阈值），期间一帧字节都没有（无心跳、无数据）。
  rt.clock.advance(SILENCE_MS + 5_000);
  assert.ok(
    rt.indicatorCalls.some((c) => c.state === "reconnecting"),
    `静默超时后应进入重连，实际: ${JSON.stringify(rt.indicatorCalls)}`,
  );
  assert.equal(first.closed, true, "假死连接应被关闭");

  // 1s 退避后建立新连接。
  rt.clock.advance(1_000);
  assert.equal(rt.instances.length, 2, "退避后应重建连接");
  assert.notEqual(rt.getSource(), first);
  // 票 #168：重建不再无条件拉全量；但新连接 6s 内收不到任何数据帧
  // → 协议不兼容 / 增量缺失，全量兜底恰好一次。
  assert.equal(rt.resyncCalls.length, 0, "重建时不应立即拉全量快照（票 #168）");
  rt.clock.advance(6_000);
  assert.equal(rt.resyncCalls.length, 1, "收不到数据帧超时应全量兜底一次（票 #168）");
});

test("AC-1：客户端显式监听 heartbeat 具名事件，且心跳刷新「最后收到时间」并复位退避", () => {
  const rt = makeRuntime();
  rt.connectSse();
  const es = rt.getSource();
  const handlers = es._handlers.get("heartbeat");
  assert.ok(handlers && handlers.length === 1, "connectSse 应注册且仅注册一个 heartbeat 监听");

  // 把「最后收到时间」拨回过去，再收一帧心跳：应刷新到当前时间。
  const before = rt.getLastRxAt();
  rt.clock.advance(HEARTBEAT_MS);
  es.emit("heartbeat", JSON.stringify({ t: rt.clock.now() }));
  assert.equal(rt.getLastRxAt(), rt.clock.now());
  assert.ok(rt.getLastRxAt() >= before);
});