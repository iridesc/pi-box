// 票 #73（父 spec #70 ID-5 / ADR 0009）：平台数据目录独占，第二个进程打开即失败。
//
// 覆盖：
// - AC-1：平台进程运行期间，第二个进程打开同一数据目录立即失败；错误信息含「数据目录已被占用」与占用者标识；
//         失败不降级为只读、不静默继续；
// - AC-2：持锁进程退出后锁自动释放（含被杀留下陈旧锁的情况），随后的进程可立即取得，无需人工清理；
// - AC-3：平台进程内因维护窗口重建运行时（关闭 harness 后重建）不误判为被他人占用，重建后服务正常；
// - AC-4：数据目录被占用时启动失败并输出可读原因（走真实的启动入口判断路径）。
//
// 全部用例一律使用 mkdtemp 的临时数据目录（env 在 import 之前赋值），不触碰生产数据目录。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile, stat } from "node:fs/promises";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const root = await mkdtemp(join(tmpdir(), "pibox-data-dir-lock-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
process.env.PI_BOX_USER_SKILLS_DIR = join(root, "skills-user");
process.env.PI_BOX_BUILTIN_SKILLS_DIR = join(root, "skills-builtin");
process.env.PI_BOX_MCP_CONFIG = join(root, "mcp.json");
await mkdir(join(root, "workspace"), { recursive: true });
await mkdir(join(root, "meta"), { recursive: true });
await writeFile(join(root, "mcp.json"), JSON.stringify({ mcpServers: {} }));

const LOCK_MODULE = fileURLToPath(new URL("../src/data-dir-lock.mjs", import.meta.url));
const {
  acquireDataDirLock,
  releaseDataDirLock,
  holdsDataDirLock,
  DataDirOccupiedError,
  LOCK_FILE_NAME,
  describeOwner,
} = await import("../src/data-dir-lock.mjs");

test.after(async () => {
  await releaseDataDirLock();
  await rm(root, { recursive: true, force: true });
});

/** 写一个「占住数据目录锁」的子进程脚本（子进程 = 第二个平台进程的最小模型）。 */
async function writeHolderScript(name) {
  const script = join(root, `${name}.mjs`);
  await writeFile(
    script,
    `import { acquireDataDirLock } from ${JSON.stringify(LOCK_MODULE)};
const dir = process.argv[2];
const owner = await acquireDataDirLock({ dir });
console.log("LOCKED " + JSON.stringify(owner));
// 占住锁：等 stdin 关闭（正常退出 → 释放）或被杀（陈旧锁 → 下一个进程接管）。
process.stdin.resume();
process.stdin.on("end", () => process.exit(0));
setInterval(() => {}, 1000);
`,
    "utf-8",
  );
  return script;
}

/** 启动持锁子进程，等到它打印 LOCKED（拿到锁）为止。 */
function startHolder(script, dataDir) {
  const child = spawn(process.execPath, [script, dataDir], {
    env: { ...process.env, PI_BOXD_DATA_DIR: dataDir },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let buffer = "";
  const locked = new Promise((resolve, reject) => {
    child.stdout.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const match = /LOCKED (\{.*\})/.exec(buffer);
      if (match) resolve(JSON.parse(match[1]));
    });
    child.on("exit", (code) => reject(new Error(`持锁子进程提前退出：code=${code} stderr=${buffer}`)));
  });
  return { child, locked };
}

// ── AC-1：第二个进程打开同一数据目录立即失败，并报出占用者 ──────────────────

test("AC-1：另一个进程持锁时，本进程获取锁立即失败，错误含「数据目录已被占用」与占用者标识", async () => {
  const dataDir = join(root, "data-ac1");
  await mkdir(dataDir, { recursive: true });
  const script = await writeHolderScript("holder-ac1");
  const { child, locked } = startHolder(script, dataDir);
  try {
    const owner = await locked;
    assert.equal(owner.pid, child.pid);
    assert.ok(owner.startedAt, "占用者信息里有起始时间");

    // 本进程（第二个「平台进程」）打开同一数据目录 → 立即失败
    await assert.rejects(
      () => acquireDataDirLock({ dir: dataDir }),
      (error) => {
        assert.equal(error.code, "DATA_DIR_OCCUPIED");
        assert.equal(error instanceof DataDirOccupiedError, true);
        assert.match(error.message, /Data directory is already locked/);
        assert.match(error.message, new RegExp(`pid=${child.pid}`), "错误信息要带占用者标识（pid）");
        assert.match(error.message, /host=/);
        return true;
      },
    );
    // 失败后本进程没有「半持有」：不是自己持锁状态
    assert.equal(holdsDataDirLock({ dir: dataDir }), false, "失败不能留下本进程的持锁记录（不静默继续）");
  } finally {
    child.kill("SIGKILL");
    await new Promise((resolve) => child.once("exit", resolve));
  }
});

test("AC-1：数据目录被占用时不会降级为只读、不静默继续——拿不到锁就是拒绝，不是继续用", async () => {
  const dataDir = join(root, "data-ac1b");
  await mkdir(dataDir, { recursive: true });
  const script = await writeHolderScript("holder-ac1b");
  const { child, locked } = startHolder(script, dataDir);
  try {
    await locked;
    let threw = null;
    try {
      await acquireDataDirLock({ dir: dataDir });
    } catch (error) {
      threw = error;
    }
    assert.ok(threw, "必须抛出（不返回、不继续）");
    assert.equal(threw.code, "DATA_DIR_OCCUPIED");
    // 锁文件仍属于占用者（未被本进程删改）
    const onDisk = JSON.parse(await readFile(join(dataDir, LOCK_FILE_NAME), "utf-8"));
    assert.equal(onDisk.pid, child.pid, "占用者的锁文件不能被后来者改写/删除");
  } finally {
    child.kill("SIGKILL");
    await new Promise((resolve) => child.once("exit", resolve));
  }
});

// ── AC-2：持锁进程退出后锁自动释放，随后进程可立即取得 ─────────────────────

test("AC-2：持锁进程被杀（陈旧锁留在盘上）→ 随后的进程无需人工清理即可立即取得", async () => {
  const dataDir = join(root, "data-ac2a");
  await mkdir(dataDir, { recursive: true });
  const script = await writeHolderScript("holder-ac2a");
  const { child, locked } = startHolder(script, dataDir);
  await locked;
  // SIGKILL：进程来不及做 exit 清理，锁文件留在磁盘上（模拟崩溃）
  child.kill("SIGKILL");
  await new Promise((resolve) => child.once("exit", resolve));
  // 磁盘上确实还留着陈旧锁
  const staleRaw = await readFile(join(dataDir, LOCK_FILE_NAME), "utf-8");
  assert.equal(JSON.parse(staleRaw).pid, child.pid, "前提：被杀进程留下的锁文件还在");

  // 下一个进程（本进程）直接拿锁：不删文件、不用人工介入，立即成功
  const owner = await acquireDataDirLock({ dir: dataDir });
  assert.equal(owner.pid, process.pid);
  assert.notEqual(JSON.parse(staleRaw).pid, owner.pid);
  assert.equal(holdsDataDirLock({ dir: dataDir }), true);
  await releaseDataDirLock({ dir: dataDir });
});

test("AC-2：持锁进程正常退出 → 锁文件被清掉，随后进程可直接取得", async () => {
  const dataDir = join(root, "data-ac2b");
  await mkdir(dataDir, { recursive: true });
  const script = await writeHolderScript("holder-ac2b");
  const { child, locked } = startHolder(script, dataDir);
  await locked;
  // 关掉子进程的 stdin → 事件循环没东西了 → 正常退出（exit 钩子删锁）
  child.stdin.end();
  await new Promise((resolve) => child.once("exit", resolve));
  await assert.rejects(() => stat(join(dataDir, LOCK_FILE_NAME)), /ENOENT/, "正常退出应把锁文件清掉");

  const owner = await acquireDataDirLock({ dir: dataDir });
  assert.equal(owner.pid, process.pid);
  await releaseDataDirLock({ dir: dataDir });
});

test("AC-2：本进程释放锁后，锁文件没了，可被下一个进程立即取得", async () => {
  const dataDir = join(root, "data-ac2c");
  await mkdir(dataDir, { recursive: true });
  await acquireDataDirLock({ dir: dataDir });
  assert.equal(holdsDataDirLock({ dir: dataDir }), true);
  assert.equal(await releaseDataDirLock({ dir: dataDir }), true);
  assert.equal(holdsDataDirLock({ dir: dataDir }), false);
  await assert.rejects(() => stat(join(dataDir, LOCK_FILE_NAME)), /ENOENT/);
  const again = await acquireDataDirLock({ dir: dataDir });
  assert.equal(again.pid, process.pid, "释放后可再次取得");
  await releaseDataDirLock({ dir: dataDir });
});

// ── AC-3：维护窗口重建运行时不误判为被他人占用 ─────────────────────────────

test("AC-3：同一进程重复获取锁是幂等的（维护窗口重建 harness 不会误判为被他人占用）", async () => {
  const dataDir = join(root, "data-ac3");
  await mkdir(dataDir, { recursive: true });
  const first = await acquireDataDirLock({ dir: dataDir });
  const second = await acquireDataDirLock({ dir: dataDir });
  assert.deepEqual(second, first, "同进程重复获取返回同一占用者信息，不报错");
  assert.equal(holdsDataDirLock({ dir: dataDir }), true);
  await releaseDataDirLock({ dir: dataDir });
});

test("AC-3：真实 harness 关闭后重建（维护窗口路径）不误判被占用，重建后 harness 可用", async () => {
  // createHarness 里的 acquireDataDirLock 用的是 DATA_DIR 常量（paths.mjs 加载时固定），
  // 所以这里复用本测试文件的临时 DATA_DIR：先释放锁、清掉旧数据目录，再走两次 createHarness。
  await releaseDataDirLock();
  await rm(process.env.PI_BOXD_DATA_DIR, { recursive: true, force: true });

  const { initProvider } = await import("../src/model.mjs");
  const { createHarness } = await import("../src/harness.mjs");
const { boxSnapshot } = await import("../src/box-snapshot.mjs");
  await initProvider();

  const first = await createHarness();
  assert.equal(holdsDataDirLock(), true, "createHarness 会拿到数据目录锁");
  const onDisk = JSON.parse(await readFile(join(process.env.PI_BOXD_DATA_DIR, LOCK_FILE_NAME), "utf-8"));
  assert.equal(onDisk.pid, process.pid);

  // 维护窗口：关掉 harness 再重建（同一进程）→ 不误判为被他人占用
  await first.harness.close(first.context);
  const second = await createHarness();
  assert.equal(holdsDataDirLock(), true, "重建后仍持有锁");
  // 重建后的 harness 可用（能读快照）
  const snap = await boxSnapshot(second.harness);
  assert.ok(Array.isArray(snap.conversations), "重建后服务仍可用");

  await second.harness.close(second.context);
  await second.mcpBridge.close();
  await releaseDataDirLock();
});

// ── AC-4：数据目录被占用时启动失败并输出可读原因，不进入半可用状态 ───────────

test("AC-4：数据目录被占用时启动失败（exit 非 0 + 可读原因），不进入半可用状态", async () => {
  // 全新的临时目录（不复用本测试进程已占的 DATA_DIR）：子进程跑真实入口 src/index.mjs。
  const dataDir = join(root, "data-ac4");
  const workspace = join(root, "ac4-workspace");
  await mkdir(dataDir, { recursive: true });
  await mkdir(workspace, { recursive: true });
  const script = await writeHolderScript("holder-ac4");
  const { child: holder, locked } = startHolder(script, dataDir);
  try {
    const owner = await locked;
    const indexFile = fileURLToPath(new URL("../src/index.mjs", import.meta.url));
    const started = spawn(process.execPath, [indexFile], {
      env: {
        ...process.env,
        PI_BOXD_DATA_DIR: dataDir,
        PI_BOX_WORKSPACE: workspace,
        PI_BOX_PROJECTS_DIR: workspace,
        PI_BOX_META_DIR: join(root, "ac4-meta"),
        PI_BOX_USER_SKILLS_DIR: join(root, "ac4-skills-user"),
        PI_BOX_BUILTIN_SKILLS_DIR: join(root, "ac4-skills-builtin"),
        PI_BOX_MCP_CONFIG: join(root, "ac4-mcp.json"),
        PORT: "0", // 即使它尝试监听也拿不到生产端口（本用例里会在监听前就退出）
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    started.stdout.on("data", (c) => { out += c.toString("utf8"); });
    started.stderr.on("data", (c) => { out += c.toString("utf8"); });
    const code = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { started.kill("SIGKILL"); reject(new Error(`启动进程没有退出（输出：${out}）`)); }, 30000);
      started.once("exit", (exitCode) => { clearTimeout(timer); resolve(exitCode); });
    });
    assert.notEqual(code, 0, "占用时应启动失败（非 0 退出）");
    assert.match(out, /Data directory is already locked/, "输出可读原因");
    assert.match(out, new RegExp(`pid=${owner.pid}`), "原因里带占用者标识");
    assert.doesNotMatch(out, /pi-boxd 已启动/, "不得进入半可用状态（没有起服务）");
  } finally {
    holder.kill("SIGKILL");
    await new Promise((resolve) => holder.once("exit", resolve));
  }
});
