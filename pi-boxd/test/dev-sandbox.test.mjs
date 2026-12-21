// 受支持的隔离实例入口（票 #76 / spec #70 / ADR 0009）。
//
// 验证 scripts/dev-sandbox.mjs：
// - AC-1 一条命令起隔离实例：输出端口、数据目录、工作区、日志路径；实例真的能服务请求；
// - AC-2 实例数据目录不是平台数据目录（启动输出 + 沙箱内真的长出 session.sqlite）；
// - AC-3 正常退出（SIGTERM）与异常退出（端口被占、实例起不来、--copy-config 失败、
//   实例 spawn 后立即崩溃）都清理沙箱目录；
// - 票 #98 边缘：--port 0 显式拒绝（避免横幅打印 http://127.0.0.1:0 的误导输出）。
// - AC-4 隔离环境与票 #72 平台机制同源：沙箱布局来自 runtime-guard 的 SANDBOX_PATH_VARS
//   （data/workspace/meta/mcp.json/skills-*，断言这些路径都在沙箱内）。
//
// 运行时隔离（pi-box-runtime-guard）：本测试不 import 任何 pi-boxd/src 模块、不开任何库，
// 只 spawn 子进程；子进程环境里的「平台数据目录」是 mkdtemp 假目录，绝不指向
// /home/agent/.pi-boxd；端口全部现挑空闲端口，不碰 8790。
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";

const REPO_ROOT = join(dirname(dirname(fileURLToPath(import.meta.url))), "..");
const DEV_SANDBOX_MJS = join(REPO_ROOT, "scripts", "dev-sandbox.mjs");

const root = await mkdtemp(join(tmpdir(), "pibox-dev-sandbox-test-"));
// 「平台」侧的假环境：子进程继承它，但实例一律不该用它。
const platformData = join(root, "platform-data");
const platformWorkspace = join(root, "platform-workspace");
const devSandboxRoot = join(root, "dev-sandboxes");

test.after(async () => {
  await rm(root, { recursive: true, force: true });
});

/** 子进程环境：假平台目录 + 独立开发沙箱根。 */
function childEnv() {
  return {
    ...process.env,
    PI_BOXD_DATA_DIR: platformData,
    PI_BOX_WORKSPACE: platformWorkspace,
    PI_BOX_PROJECTS_DIR: platformWorkspace,
    PI_BOX_META_DIR: join(root, "platform-meta"),
    PI_BOX_MCP_CONFIG: join(root, "platform-mcp.json"),
    PI_BOX_DEV_SANDBOX_ROOT: devSandboxRoot,
    // 容器里的生产端口绝不进子进程环境（即使被误用也撞不上 8790）。
    PORT: "0",
  };
}

/** 挑一个当前空闲端口。 */
function pickFreePort() {
  return new Promise((resolvePort, rejectPort) => {
    const probe = createServer();
    probe.once("error", rejectPort);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolvePort(port));
    });
  });
}

/** 起 dev-sandbox 脚本，收集 stdout/stderr；返回 { proc, output, exited }。 */
function launch(args, env = childEnv()) {
  const proc = spawn(process.execPath, [DEV_SANDBOX_MJS, ...args], { cwd: REPO_ROOT, env });
  let output = "";
  proc.stdout.on("data", (chunk) => (output += chunk));
  proc.stderr.on("data", (chunk) => (output += chunk));
  const exited = new Promise((resolveExit) => {
    proc.once("exit", (code, signal) => resolveExit({ code, signal }));
    proc.once("error", (error) => resolveExit({ code: 1, error }));
  });
  return { proc, getOutput: () => output, exited };
}

/** 从启动输出里抓「数据目录 : <path>」行。 */
function parseOutputField(output, label) {
  const match = output.match(new RegExp(`\\[dev-sandbox\\] ${label}\\s*:\\s*(\\S+)`));
  assert.ok(match, `启动输出里应有「${label}」行，实际输出:\n${output}`);
  return match[1];
}

/** 轮询直到 HTTP GET 返回状态码（或超时返回 null）。 */
async function pollHttp(port, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(2000) });
      return response.status;
    } catch {
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  return null;
}

test("AC-1/AC-2：一条命令起隔离实例，端口可服务，数据目录在沙箱内而非平台目录", { timeout: 120_000 }, async () => {
  const port = await pickFreePort();
  const { proc, getOutput, exited } = launch(["--port", String(port)]);

  const status = await pollHttp(port);
  assert.equal(status, 200, `实例应能响应 GET /，实际: ${status}\n${getOutput()}`);

  // AC-1：输出里能看到端口与各项目录。
  const output = getOutput();
  assert.match(output, new RegExp(`http://127\\.0\\.0\\.1:${port}`), "输出应包含实例地址");
  const dataDir = parseOutputField(output, "数据目录");
  const workspaceDir = parseOutputField(output, "工作区");
  const sandboxRootLine = parseOutputField(output, "沙箱根");
  const logFile = parseOutputField(output, "日志文件");
  assert.ok(dataDir.startsWith(devSandboxRoot), `数据目录应在开发沙箱根下: ${dataDir}`);
  assert.ok(workspaceDir.startsWith(devSandboxRoot), `工作区应在开发沙箱根下: ${workspaceDir}`);
  assert.ok(logFile.startsWith(sandboxRootLine), "日志文件应在沙箱根内");

  // AC-2：实例数据目录 ≠ 平台数据目录（输出声明 + 磁盘事实：沙箱里长出了库）。
  const platformLine = parseOutputField(output, "平台数据目录（继承自环境，本实例未使用）");
  assert.equal(platformLine, platformData);
  assert.notEqual(dataDir, platformData);
  await stat(join(dataDir, "session.sqlite"));
  // 沙箱布局与票 #72 的 SANDBOX_PATH_VARS 同源（AC-4）。
  for (const sub of ["data", "workspace", "meta", "mcp.json", "skills-user", "skills-builtin"]) {
    await stat(join(sandboxRootLine, sub));
  }

  // AC-3：SIGTERM → 实例优雅停机 → 沙箱清理、退出码 0。
  proc.kill("SIGTERM");
  const { code } = await exited;
  assert.equal(code, 0, `SIGTERM 后应正常退出，实际退出码 ${code}\n${getOutput()}`);
  const finalOutput = getOutput();
  assert.match(finalOutput, /已清理沙箱/);
  await assert.rejects(() => stat(sandboxRootLine), "退出后沙箱目录应已删除");
});

test("票 #292：继承生产前端目录变量时，实例仍直出本仓库 pi-boxd/web/ 而非继承目录", { timeout: 120_000 }, async () => {
  // 复现场景：父进程环境里有 PI_BOXD_WEB_DIR（生产前端目录），dev-sandbox 子进程
  // 不得继承它；GET /app.js 内容应与仓库 web/app.js 一致。
  const platformWeb = join(root, "platform-web");
  await mkdir(platformWeb, { recursive: true });
  const fakeProduction = "// fake production frontend (ticket #292)\n";
  await writeFile(join(platformWeb, "app.js"), fakeProduction);

  const port = await pickFreePort();
  const { proc, getOutput, exited } = launch(["--port", String(port)], {
    ...childEnv(),
    PI_BOXD_WEB_DIR: platformWeb,
  });

  const status = await pollHttp(port);
  assert.equal(status, 200, `实例应能响应 GET /，实际: ${status}\n${getOutput()}`);

  const response = await fetch(`http://127.0.0.1:${port}/app.js`, { signal: AbortSignal.timeout(5000) });
  assert.equal(response.status, 200, `GET /app.js 应可服务，实际: ${response.status}`);
  const served = await response.text();
  const repoAppJs = await readFile(join(REPO_ROOT, "pi-boxd", "web", "app.js"), "utf8");
  assert.equal(served, repoAppJs, "GET /app.js 应直出本仓库 pi-boxd/web/app.js，而非继承的生产前端目录");
  assert.notEqual(served, fakeProduction, "绝不能是继承目录里的内容");

  // 启动输出里声明了实例实际使用的前端目录（在本仓库内，不在继承目录里）。
  const webLine = parseOutputField(getOutput(), "前端目录");
  assert.equal(webLine, join(REPO_ROOT, "pi-boxd", "web"));
  assert.notEqual(webLine, platformWeb);

  proc.kill("SIGTERM");
  const { code } = await exited;
  assert.equal(code, 0, `SIGTERM 后应正常退出，实际退出码 ${code}\n${getOutput()}`);
});

test("AC-3：异常退出（端口被占）也有兜底清理", { timeout: 120_000 }, async () => {
  // 占住一个端口，让实例 listen 失败退出。
  const blocker = createServer();
  await new Promise((r) => blocker.listen(0, "0.0.0.0", r));
  const port = blocker.address().port;

  const { proc, getOutput, exited } = launch(["--port", String(port)]);
  const { code } = await exited;
  assert.notEqual(code, 0, `端口被占时应非零退出，实际 ${code}\n${getOutput()}`);
  // 启动前就做了端口预检：直接拒绝启动、不留沙箱。
  assert.match(getOutput(), /端口 \d+ 已被占用/);
  const { readdir } = await import("node:fs/promises");
  let leftovers;
  try {
    leftovers = await readdir(devSandboxRoot);
  } catch {
    leftovers = []; // 根目录从未建过也算干净
  }
  assert.deepEqual(leftovers, [], "拒绝启动后不应留下沙箱目录");
  await new Promise((r) => blocker.close(r));
});

test("AC-3：--copy-config 失败（launcher 复制阶段即退出，实例未启动）后不留沙箱", { timeout: 120_000 }, async () => {
  // 预检只挡「端口被占」；--copy-config 指向不存在的文件时，launcher 在复制阶段
  // 失败退出（退出码 2）并自清理——实例从未被 spawn。「实例 spawn 后立即崩溃」
  // 的直接回归用例见下一条测试。
  const { readdir } = await import("node:fs/promises");
  const { proc, getOutput, exited } = launch([
    "--port",
    String(await pickFreePort()),
    "--copy-config",
    join(root, "no-such-config.json"),
  ]);
  const { code } = await exited;
  assert.equal(code, 2, `--copy-config 失败应以退出码 2 结束，实际 ${code}\n${getOutput()}`);
  assert.match(getOutput(), /--copy-config 失败/);
  const leftovers = await readdir(devSandboxRoot).catch(() => []);
  assert.deepEqual(leftovers, [], "复制配置失败后不应留下沙箱目录");
  void proc;
});

test("AC-3：实例 spawn 后立即崩溃，exit 兜底清理沙箱且退出码透传", { timeout: 120_000 }, async () => {
  // 注入用例（票 #98）：用 NODE_OPTIONS --import 让 index.mjs 一加载就退出，
  // 真实演练「spawn 后实例立即崩溃」→ launcher 的 exit 事件 → cleanup 兜底路径。
  // 注入模块只在入口是 index.mjs 时生效（launcher 自身也继承 NODE_OPTIONS，需放行）。
  const { writeFile, readdir } = await import("node:fs/promises");
  const crashModule = join(root, "instant-crash.mjs");
  await writeFile(
    crashModule,
    [
      "if ((process.argv[1] ?? \"\").endsWith('index.mjs')) {",
      "  console.error('[test-inject] index.mjs 启动即崩溃（注入用例）');",
      "  process.exit(7);",
      "}",
      "",
    ].join("\n"),
  );

  const { proc, getOutput, exited } = launch([], {
    ...childEnv(),
    NODE_OPTIONS: `--import ${crashModule}`,
  });
  const { code } = await exited;
  assert.equal(code, 7, `实例崩溃退出码应透传，实际 ${code}\n${getOutput()}`);
  const output = getOutput();
  assert.match(output, /\[test-inject\]/, `注入崩溃信息应出现在输出中:\n${output}`);
  assert.match(output, /已清理沙箱/, `崩溃后应走兜底清理:\n${output}`);
  const leftovers = await readdir(devSandboxRoot).catch(() => []);
  assert.deepEqual(leftovers, [], "崩溃清理后不应留下沙箱目录");
  void proc;
});

test("边缘：--port 0 被显式拒绝（提示改用缺省自动挑），且不创建沙箱", { timeout: 30_000 }, async () => {
  // 票 #98：PORT=0 会让内核随机挑端口，横幅只能打印 http://127.0.0.1:0（误导）；
  // 现在 launcher 在参数解析阶段就拒绝 0。
  const { readdir } = await import("node:fs/promises");
  const { proc, getOutput, exited } = launch(["--port", "0"]);
  const { code } = await exited;
  assert.equal(code, 2, `--port 0 应以退出码 2 拒绝，实际 ${code}\n${getOutput()}`);
  const output = getOutput();
  assert.match(output, /--port 需要 1-65535/, `拒绝信息应说明合法范围:\n${output}`);
  assert.match(output, /不支持 0/, `拒绝信息应解释 0 不可用:\n${output}`);
  const leftovers = await readdir(devSandboxRoot).catch(() => []);
  assert.deepEqual(leftovers, [], "参数拒绝阶段不应留下沙箱目录");
  void proc;
});
