// 票 #380 回归测试：codemode 同步 busy loop 在超时/中止下宿主侧立即终态、
// worker 被真正终止（不泄漏空转线程）、close() 不被卡住的执行阻塞。
// 隔离：临时 DATA_DIR/工作区，绝不触碰生产数据目录与 8790 端口。
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-codemode-timeout-"));
process.env.PI_BOXD_DATA_DIR = join(root, "data");
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOX_MCP_CONFIG = join(root, "mcp.json");
assert.ok(!process.env.PI_BOXD_DATA_DIR.includes("/home/agent/.pi-boxd"), "DATA_DIR 必须隔离");

const { CodemodeSandboxWithDefaultTimeout, DEFAULT_CODEMODE_TIMEOUT_MS, resolveCodemodeTimeoutMs } =
  await import("../src/codemode-sandbox.mjs");

// 确定性模式下 Date.now() 读虚拟时钟、永远不动 → 这是永不自然结束的同步 busy loop。
const BUSY_LOOP = `const t = Date.now(); while (Date.now() - t < 60000) {} return "never";`;

/** 有限时间内等 promise；超时即 fail（宿主侧不得无限挂住）。 */
async function within(promise, ms, what) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${what}：${ms} ms 内未终态`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function threadCount() {
  return existsSync(`/proc/${process.pid}/task`) ? readdirSync(`/proc/${process.pid}/task`).length : null;
}

/** 收集每个 worker 的退出 promise（CodemodeSandbox 的 onWorkerStarted 钩子）。 */
function tracking(onWorkerStarted) {
  return (exitPromise) => onWorkerStarted.push(exitPromise);
}

function startOptions(extra = {}) {
  return {
    startedAt: Date.now(),
    seed: 12345,
    tools: [],
    globals: [],
    onCall: () => {},
    onIdle: () => {},
    ...extra,
  };
}

test.after(async () => {
  await rm(root, { recursive: true, force: true });
});

test("AC-1/AC-3：busy loop + 显式短 timeout → 宿主侧有限时间内得到 timeout 终态，不等 worker 自然结束", async () => {
  const exits = [];
  const sandbox = new CodemodeSandboxWithDefaultTimeout({ onWorkerStarted: tracking(exits) });
  const run = sandbox.start(BUSY_LOOP, startOptions({ timeoutMs: 300 }));
  const started = Date.now();
  const result = await within(run.result, 5000, "timeout 终态");
  const elapsed = Date.now() - started;
  assert.equal(result.ok, false);
  assert.equal(result.error.kind, "timeout");
  // busy loop 自然结束需要 60s（虚拟时钟下是无限）；有限时间内终态即证明 finish()
  // 没有等 worker 物理退出（AC-3 前半）。
  assert.ok(elapsed < 5000, `timeout 终态耗时 ${elapsed} ms，应远小于 busy loop 时长`);
  await sandbox.close();
});

test("AC-2：worker 被真正终止：退出 promise 兑现、线程数回落到基线", async () => {
  const baseline = threadCount();
  const exits = [];
  const sandbox = new CodemodeSandboxWithDefaultTimeout({ onWorkerStarted: tracking(exits) });
  assert.equal(exits.length, 0);
  const run = sandbox.start(BUSY_LOOP, startOptions({ timeoutMs: 300 }));
  const result = await within(run.result, 5000, "timeout 终态");
  assert.equal(result.error.kind, "timeout");
  assert.equal(exits.length, 1, "每个执行应恰好启动一个 worker");
  // worker 终止请求确实发出并生效：有限时间内退出（terminate 杀掉忙等线程）。
  await within(Promise.all(exits), 5000, "worker 退出");
  if (baseline !== null) {
    // 没有泄漏的 worker 持续空转：线程数在有界等待内回到基线。
    const deadline = Date.now() + 2000;
    let count = threadCount();
    while (count > baseline && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      count = threadCount();
    }
    assert.ok(count <= baseline, `线程数 ${count} 未回落到基线 ${baseline}（worker 泄漏）`);
  }
  await sandbox.close();
});

test("AC-1/AC-2：busy loop + abort → 宿主侧 aborted 终态且 worker 终止", async () => {
  const exits = [];
  const sandbox = new CodemodeSandboxWithDefaultTimeout({ onWorkerStarted: tracking(exits) });
  const controller = new AbortController();
  const run = sandbox.start(BUSY_LOOP, startOptions({ signal: controller.signal }));
  setTimeout(() => controller.abort(new Error("用户中止")), 200);
  const result = await within(run.result, 5000, "aborted 终态");
  assert.equal(result.ok, false);
  assert.equal(result.error.kind, "aborted");
  assert.match(result.error.message, /用户中止/);
  await within(Promise.all(exits), 5000, "worker 退出");
  await sandbox.close();
});

test("AC-2：close() 不被卡住的执行阻塞：立即终态为 aborted", async () => {
  const exits = [];
  const sandbox = new CodemodeSandboxWithDefaultTimeout({ onWorkerStarted: tracking(exits) });
  // 无 timeoutMs：靠 close() 中止；上游若等 worker 自然结束会永久挂住。
  const run = sandbox.start(BUSY_LOOP, startOptions());
  const started = Date.now();
  await within(sandbox.close(), 2000, "close()");
  assert.ok(Date.now() - started < 2000, "close() 不应被卡住的执行阻塞");
  const result = await within(run.result, 5000, "aborted 终态");
  assert.equal(result.error.kind, "aborted");
  await within(Promise.all(exits), 5000, "worker 退出");
});

test("默认超时注入：未声明 timeout_ms 的 busy loop 也按默认超时终态（生产形态）", async () => {
  const saved = process.env.PI_BOX_CODEMODE_TIMEOUT_MS;
  process.env.PI_BOX_CODEMODE_TIMEOUT_MS = "300";
  try {
    const exits = [];
    const sandbox = new CodemodeSandboxWithDefaultTimeout({ onWorkerStarted: tracking(exits) });
    // 与 pi-durable CodemodeCall 相同：调用方不传 timeoutMs。
    const run = sandbox.start(BUSY_LOOP, startOptions());
    const result = await within(run.result, 5000, "默认超时终态");
    assert.equal(result.error.kind, "timeout");
    await within(Promise.all(exits), 5000, "worker 退出");
    await sandbox.close();
  } finally {
    if (saved === undefined) delete process.env.PI_BOX_CODEMODE_TIMEOUT_MS;
    else process.env.PI_BOX_CODEMODE_TIMEOUT_MS = saved;
  }
});

test("默认超时解析：env 正整数生效，无效值回落 300s 默认", () => {
  const saved = process.env.PI_BOX_CODEMODE_TIMEOUT_MS;
  try {
    process.env.PI_BOX_CODEMODE_TIMEOUT_MS = "1500";
    assert.equal(resolveCodemodeTimeoutMs(), 1500);
    for (const invalid of ["", "abc", "-5", "0", "1.5"]) {
      process.env.PI_BOX_CODEMODE_TIMEOUT_MS = invalid;
      assert.equal(resolveCodemodeTimeoutMs(), DEFAULT_CODEMODE_TIMEOUT_MS, `无效值 ${invalid} 应回落默认`);
    }
    delete process.env.PI_BOX_CODEMODE_TIMEOUT_MS;
    assert.equal(resolveCodemodeTimeoutMs(), DEFAULT_CODEMODE_TIMEOUT_MS);
    assert.equal(DEFAULT_CODEMODE_TIMEOUT_MS, 300_000);
  } finally {
    if (saved === undefined) delete process.env.PI_BOX_CODEMODE_TIMEOUT_MS;
    else process.env.PI_BOX_CODEMODE_TIMEOUT_MS = saved;
  }
});

test("不回归：正常脚本在确定性/普通执行路径都照常出结果", async () => {
  const exits = [];
  const sandbox = new CodemodeSandboxWithDefaultTimeout({ onWorkerStarted: tracking(exits) });
  const run = sandbox.start(`return 1 + 1;`, startOptions({ timeoutMs: 5000 }));
  const result = await within(run.result, 10_000, "正常脚本终态");
  assert.equal(result.ok, true);
  assert.equal(result.value, 2);
  const executed = await within(sandbox.execute(`return 21 * 2;`, { timeoutMs: 5000 }), 10_000, "execute() 终态");
  assert.equal(executed.ok, true);
  assert.equal(executed.value, 42);
  await within(Promise.all(exits), 5000, "worker 退出");
  await sandbox.close();
});