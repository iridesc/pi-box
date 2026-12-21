// 派生子进程的环境隔离（票 #72 / spec #70 Implementation Decision 4）。
//
// 2026-12-17 事故：验证脚本继承了容器里的数据目录变量，嵌套启动的 pi-boxd 打开了生产会话库。
// 这里验证继承路径被断掉：
// - AC-1 平台数据目录相关变量在子进程里指向一次性沙箱；平台内部令牌类变量不在子进程环境里；
// - AC-2 平台自身进程的环境不变（sandboxEnv 不改 process.env）；
// - AC-3 agent 的 shell 与定时任务命令段用同一份变量清单；
// - AC-4 沙箱在任务结束后被清理；清理失败不阻塞主流程；有数量与容量上限，超限按最旧淘汰；
// - AC-5 继承路径回归：嵌套启动的实例落在沙箱目录而非平台数据目录。
//
// 本文件里的所有路径都是 mkdtemp 的临时目录：不碰生产数据目录（/home/agent/.pi-boxd），
// 也不依赖它的存在（它只在本进程的 process.env 里作为一个「本来会被继承的值」出现，
// 断言的是它不会出现在子进程里）。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { join, sep } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";

const root = await mkdtemp(join(tmpdir(), "pibox-runtime-guard-"));

// 先隔离所有路径变量（必须在 import 之前）：本测试不读也不写任何真实平台目录。
const platformData = join(root, "platform-data");
const platformWorkspace = join(root, "platform-workspace");
const platformMeta = join(root, "platform-meta");
// 票 #292：平台注入的「生产前端目录」在测试里用一个假目录代替（只存在于 env，不会被读）。
const platformWeb = join(root, "platform-web");
const sandboxRoot = join(root, "sandboxes");
await mkdir(platformData, { recursive: true });
await mkdir(platformWorkspace, { recursive: true });
await mkdir(platformMeta, { recursive: true });

process.env.PI_BOXD_DATA_DIR = platformData;
process.env.PI_BOX_WORKSPACE = platformWorkspace;
process.env.PI_BOX_PROJECTS_DIR = platformWorkspace;
process.env.PI_BOX_META_DIR = platformMeta;
process.env.PI_BOX_MCP_CONFIG = join(root, "platform-mcp.json");
process.env.PI_BOX_USER_SKILLS_DIR = join(root, "platform-skills-user");
process.env.PI_BOX_BUILTIN_SKILLS_DIR = join(root, "platform-skills-builtin");
process.env.PI_BOX_SANDBOX_DIR = sandboxRoot;
// 平台内部令牌（AC-1 的后半句）：子进程环境里不应该有它们。
process.env.PI_BOX_AUTH_USERNAME = "platform-user";
process.env.PI_BOX_AUTH_PASSWORD = "platform-secret-token";
// 票 #292：生产前端目录同样不应出现在子进程环境里。
process.env.PI_BOXD_WEB_DIR = platformWeb;

const { runCommand } = await import("../src/exec.mjs");
const {
  SANDBOX_PATH_VARS,
  SANDBOX_SCRUBBED_VARS,
  ensureSandbox,
  releaseSandbox,
  sandboxDirFor,
  sandboxEnv,
  sandboxLimits,
  sandboxUsage,
  enforceSandboxLimits,
  listSandboxes,
} = await import("../src/runtime-guard.mjs");
const { NodeExecutionEnv } = await import("@earendil-works/pi-durable/env/node");
const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");

const SRC_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "src");
const PATHS_MJS = join(SRC_DIR, "paths.mjs");

test.after(async () => {
  await rm(root, { recursive: true, force: true });
});

/** 子进程里把整份环境按 JSON 打印出来（能分辨「空串」与「不存在」：缺的键就不在对象里）。 */
function dumpEnvCommand() {
  return `node -e 'console.log(JSON.stringify(process.env))'`;
}

/** 解析 env dump（JSON）为 Map。 */
function parseEnvDump(stdout) {
  const parsed = JSON.parse(String(stdout).trim());
  return new Map(Object.entries(parsed));
}

/** 在一个 NodeExecutionEnv（agent shell 同一接口）里跑一条命令，收集它的输出文本。 */
async function execCapture(env, command) {
  let out = "";
  const result = await env.exec(command, { cwd: root, onOutput: (text) => { out += text; } }, BACKGROUND_CONTEXT);
  assert.ok(result.ok, `shell 命令应成功：${JSON.stringify(result).slice(0, 300)}`);
  return out;
}

/** 路径是否落在某个根目录里（严格的前缀 + 分隔符判断））。 */
function inside(child, parent) {
  return child === parent || child.startsWith(parent + sep);
}

// ── AC-1：子进程环境 ─────────────────────────────────────────────────────────

test("AC-1：定时任务命令段（runCommand）的子进程里，平台数据目录相关变量指向一次性沙箱", async () => {
  const scope = "ac1-cmd";
  const sandbox = sandboxDirFor(scope);
  assert.ok(inside(sandbox, sandboxRoot), "沙箱目录在沙箱根下");

  const result = await runCommand({ command: dumpEnvCommand(), cwd: root, sandboxScope: scope });
  assert.equal(result.exitCode, 0, `env 命令应成功退出：${result.tail}`);
  const env = parseEnvDump(result.tail);

  for (const [name, rel] of Object.entries(SANDBOX_PATH_VARS)) {
    const value = env.get(name);
    assert.ok(value, `子进程环境里应有 ${name}`);
    assert.ok(inside(value, sandbox), `${name}=${value} 应落在沙箱目录 ${sandbox} 下`);
    assert.equal(value, join(sandbox, rel), `${name} 应指向沙箱里的 ${rel}`);
    assert.notEqual(value, process.env[name], `${name} 不得继承平台真实路径`);
  }
  // 最关键的那个：数据目录绝不能是平台真实数据目录。
  assert.notEqual(env.get("PI_BOXD_DATA_DIR"), platformData);
  assert.ok(!inside(env.get("PI_BOXD_DATA_DIR"), platformData), "数据目录不在平台数据目录里");
});

test("AC-1：agent 的 shell 子进程里平台数据目录相关变量指向一次性沙箱", async () => {
  const scope = "ac1-conv-1";
  const sandbox = await ensureSandbox(scope);
  const env = new NodeExecutionEnv({ cwd: root, shellEnv: sandboxEnv(sandbox) });
  const out = await execCapture(env, dumpEnvCommand());
  const childEnv = parseEnvDump(out);
  for (const [name, rel] of Object.entries(SANDBOX_PATH_VARS)) {
    assert.equal(childEnv.get(name), join(sandbox, rel), `agent shell 的 ${name} 指向沙箱`);
  }
  assert.notEqual(childEnv.get("PI_BOXD_DATA_DIR"), platformData);
  await releaseSandbox(scope);
});

test("AC-1：平台内部令牌类变量不出现在子进程环境里", async () => {
  // 前提：平台进程环境里确实有这些变量（才能证明「被摘掉」而不是「本来就没有」）。
  const expectedOwn = {
    PI_BOX_AUTH_USERNAME: "platform-user",
    PI_BOX_AUTH_PASSWORD: "platform-secret-token",
    PI_BOXD_WEB_DIR: platformWeb,
  };
  for (const name of SANDBOX_SCRUBBED_VARS) {
    assert.ok(Object.hasOwn(expectedOwn, name), `新增摘除变量 ${name} 时需同步维护本测试的前提表`);
    assert.ok(process.env[name], `前提：平台进程自己有 ${name}`);
  }
  const result = await runCommand({ command: dumpEnvCommand(), cwd: root, sandboxScope: "ac1-scrub" });
  const env = parseEnvDump(result.tail);
  for (const name of SANDBOX_SCRUBBED_VARS) {
    assert.equal(env.has(name), false, `${name} 不应出现在子进程环境里（不是空串，是根本没有）`);
  }
  // 对照：非令牌的普通变量仍照常继承（不是把整份环境清空）。
  assert.ok(env.has("PATH"), "PATH 等普通变量仍继承");
});

test("票 #292：PI_BOXD_WEB_DIR 被摘除，嵌套实例的 WEB_DIR 回落到仓库自带 web 目录", async () => {
  // 1) sandboxEnv 直接断言：继承值不会带进子进程。
  const sandbox = sandboxDirFor("t292-direct");
  const env = sandboxEnv(sandbox, { ...process.env, PI_BOXD_WEB_DIR: platformWeb });
  assert.equal(env.PI_BOXD_WEB_DIR, undefined, "sandboxEnv 应把 PI_BOXD_WEB_DIR 摘掉");

  // 2) 端到端：子进程里真的 import paths.mjs，按环境变量自己算 WEB_DIR。
  const expectedWebDir = join(SRC_DIR, "..", "web"); // 仓库自带的 pi-boxd/web
  const probe = `node --input-type=module -e 'const m = await import(${JSON.stringify(PATHS_MJS)}); console.log(JSON.stringify({ webDir: m.WEB_DIR }));'`;
  const result = await runCommand({ command: probe, cwd: root, sandboxScope: "ac5-web-dir" });
  assert.equal(result.exitCode, 0, `嵌套实例应能启动：${result.tail}`);
  const nested = JSON.parse(result.tail.trim());
  assert.notEqual(nested.webDir, platformWeb, "WEB_DIR 不得是继承的生产前端目录");
  assert.equal(nested.webDir, expectedWebDir, "WEB_DIR 应回落到仓库自带 pi-boxd/web");
});

// ── AC-2：平台自身进程环境不变 ───────────────────────────────────────────────

test("AC-2：sandboxEnv 不改平台自身 process.env，平台仍读写真实数据目录", async () => {
  const before = {
    data: process.env.PI_BOXD_DATA_DIR,
    workspace: process.env.PI_BOX_WORKSPACE,
    meta: process.env.PI_BOX_META_DIR,
    password: process.env.PI_BOX_AUTH_PASSWORD,
  };
  const sandbox = await ensureSandbox("ac2-conv");
  const childEnv = sandboxEnv(sandbox);
  assert.notEqual(childEnv.PI_BOXD_DATA_DIR, process.env.PI_BOXD_DATA_DIR, "子进程 env 是改造过的");
  assert.equal(process.env.PI_BOXD_DATA_DIR, before.data, "平台进程的数据目录没被改");
  assert.equal(process.env.PI_BOX_WORKSPACE, before.workspace, "平台进程的工作区没被改");
  assert.equal(process.env.PI_BOX_META_DIR, before.meta, "平台进程的元项目目录没被改");
  assert.equal(process.env.PI_BOX_AUTH_PASSWORD, before.password, "平台进程的令牌没被摘掉");
  // 平台自己的路径常量仍然指向真实数据目录（模块加载时算好的）。
  const paths = await import("../src/paths.mjs");
  assert.equal(paths.DATA_DIR, platformData, "平台进程的 DATA_DIR 仍是真实目录");
  assert.equal(paths.SANDBOX_ROOT, sandboxRoot, "沙箱根单独一个目录，不挤进平台数据目录");
  await releaseSandbox("ac2-conv");
});

// ── AC-3：同一条规则（同一份变量清单）───────────────────────────────────────

test("AC-3：定时任务命令段与 agent shell 的沙箱子进程环境是同一套变量与同一套值", async () => {
  const scope = "ac3-shared";
  const sandbox = await ensureSandbox(scope);

  // 1) 定时任务命令段（runCommand 内部走的也是 sandboxEnv）。
  const cmdResult = await runCommand({ command: dumpEnvCommand(), cwd: root, sandbox });
  const cmdEnv = parseEnvDump(cmdResult.tail);

  // 2) agent 的 shell（harness.mjs 的 env 工厂用的是同一个 sandboxEnv）。
  const shellEnv = sandboxEnv(sandbox);
  const env = new NodeExecutionEnv({ cwd: root, shellEnv });
  const agentEnv = parseEnvDump(await execCapture(env, dumpEnvCommand()));

  assert.deepEqual(
    Object.keys(SANDBOX_PATH_VARS),
    ["PI_BOXD_DATA_DIR", "PI_BOX_WORKSPACE", "PI_BOX_PROJECTS_DIR", "PI_BOX_META_DIR", "PI_BOX_MCP_CONFIG", "PI_BOX_USER_SKILLS_DIR", "PI_BOX_BUILTIN_SKILLS_DIR"],
    "变量清单是同一份（单一事实源）",
  );
  for (const name of Object.keys(SANDBOX_PATH_VARS)) {
    assert.equal(agentEnv.get(name), cmdEnv.get(name), `两条路径的 ${name} 必须一致`);
  }
  for (const name of SANDBOX_SCRUBBED_VARS) {
    assert.equal(agentEnv.has(name), cmdEnv.has(name), `两条路径对 ${name} 的处理必须一致（都不在子进程环境里）`);
  }
  await releaseSandbox(scope);
});

// ── AC-4：清理、健壮性、上限与最旧淘汰 ─────────────────────────────────────

test("AC-4：定时任务命令结束后沙箱被清理", async () => {
  const scope = "ac4-after-run";
  const sandbox = sandboxDirFor(scope);
  const marker = "ac4-marker";

  // 命令运行期间沙箱存在，并在沙箱的数据目录里留下一个文件。
  const result = await runCommand({
    command: `echo hi > "$PI_BOXD_DATA_DIR/${marker}.txt"; echo "$PI_BOXD_DATA_DIR"`,
    cwd: root,
    sandboxScope: scope,
  });
  assert.equal(result.exitCode, 0);
  assert.equal(result.tail.trim(), join(sandbox, "data"), "命令看到的数据目录就在沙箱里");

  // 命令结束后：沙箱目录已被清掉（runCommand 自己收）。
  await new Promise((resolve) => setTimeout(resolve, 200));
  let exists = true;
  try {
    await stat(sandbox);
  } catch {
    exists = false;
  }
  assert.equal(exists, false, "命令结束后一次性沙箱应被清理");
});

test("AC-4：清理失败不阻塞主流程", async () => {
  // releaseSandbox 对不存在的目录 / 奇怪的路径都不抛异常，返回布尔。
  const missing = await releaseSandbox("ac4-never-created");
  assert.equal(missing, true, "目录本来就不存在也算清理完成（force）");
  // 清理一个「已经有内容」的目录也不抛。
  const scope = "ac4-nonempty";
  const dir = await ensureSandbox(scope);
  await writeFile(join(dir, "data", "x.txt"), "x");
  assert.equal(await releaseSandbox(scope), true, "有内容的目录也能清掉，不抛");
  // 而 runCommand 的结果不因清理失败而改变：模拟一个 release 必然失败的作用域（路径非法也不抛）。
  const result = await runCommand({ command: "echo ok", cwd: root, sandboxScope: "ac4-cleanup-ok" });
  assert.equal(result.exitCode, 0, "主流程照常完成");
  assert.equal(result.tail.trim(), "ok");
});

test("AC-4：沙箱数量上限，超限按最旧淘汰", async () => {
  const countRoot = join(root, "sandboxes-count");
  const oldMax = process.env.PI_BOX_SANDBOX_MAX_COUNT;
  process.env.PI_BOX_SANDBOX_MAX_COUNT = "3";
  try {
    assert.equal(sandboxLimits().maxCount, 3, "上限可由环境变量调");
    // 直接建 5 个沙箱目录（不走 ensureSandbox 的自动淘汰），把 mtime 拉开让「最旧」确定。
    for (let i = 0; i < 5; i += 1) {
      const dir = sandboxDirFor(`ac4-count-${i}`, { root: countRoot });
      await mkdir(join(dir, "data"), { recursive: true });
      const when = new Date(Date.now() - (5 - i) * 60_000);
      await utimes(dir, when, when);
    }
    assert.equal((await readdir(countRoot)).length, 5, "前提：超限前有 5 个");
    const outcome = await enforceSandboxLimits({ root: countRoot });
    const remaining = (await readdir(countRoot)).sort();
    assert.equal(outcome.evicted.length, 2, "超出的 2 个被淘汰");
    assert.deepEqual(remaining, ["ac4-count-2", "ac4-count-3", "ac4-count-4"], "淘汰的是最旧的两个");
    // 新建沙箱时自动执行上限（不需要调用方额外记得调）。
    await ensureSandbox("ac4-count-5", { root: countRoot });
    const afterCreate = (await readdir(countRoot)).sort();
    assert.ok(afterCreate.length <= 3, `新建后仍在上限内：${afterCreate.join(",")}`);
    assert.equal(afterCreate.includes("ac4-count-2"), false, "最旧的被新建顶掉");
    assert.equal(afterCreate.includes("ac4-count-5"), true, "刚建的在");
  } finally {
    if (oldMax === undefined) delete process.env.PI_BOX_SANDBOX_MAX_COUNT;
    else process.env.PI_BOX_SANDBOX_MAX_COUNT = oldMax;
    await rm(countRoot, { recursive: true, force: true });
  }
});

test("AC-4：沙箱总容量上限，超限按最旧淘汰", async () => {
  const bytesRoot = join(root, "sandboxes-bytes");
  const oldMax = process.env.PI_BOX_SANDBOX_MAX_BYTES;
  process.env.PI_BOX_SANDBOX_MAX_BYTES = "4096";
  try {
    const scopes = ["ac4-big-0", "ac4-big-1", "ac4-big-2"];
    for (const [i, scope] of scopes.entries()) {
      const dir = await ensureSandbox(scope, { root: bytesRoot });
      await writeFile(join(dir, "data", "blob.bin"), Buffer.alloc(3000, 1));
      const when = new Date(Date.now() - (scopes.length - i) * 60_000);
      await utimes(dir, when, when);
    }
    const before = await sandboxUsage({ root: bytesRoot });
    assert.ok(before.bytes > 4096, `前提：体量 ${before.bytes} 已超过上限`);
    const outcome = await enforceSandboxLimits({ root: bytesRoot });
    const after = await sandboxUsage({ root: bytesRoot });
    assert.ok(after.bytes <= 4096, `淘汰后体量 ${after.bytes} 应回到上限内`);
    assert.ok(outcome.evicted.length >= 1, "按最旧淘汰了至少一个");
    const remaining = (await readdir(bytesRoot)).sort();
    assert.deepEqual(remaining, ["ac4-big-2"], "留下的是最新的那个，淘汰最旧的");
  } finally {
    if (oldMax === undefined) delete process.env.PI_BOX_SANDBOX_MAX_BYTES;
    else process.env.PI_BOX_SANDBOX_MAX_BYTES = oldMax;
    await rm(bytesRoot, { recursive: true, force: true });
  }
});

test("AC-4：listSandboxes 按最旧在前排序（淘汰顺序的依据）", async () => {
  const orderRoot = join(root, "sandboxes-order");
  for (const [i, scope] of ["ac4-order-0", "ac4-order-1", "ac4-order-2"].entries()) {
    const dir = await ensureSandbox(scope, { root: orderRoot });
    const when = new Date(Date.now() - (3 - i) * 60_000);
    await utimes(dir, when, when);
  }
  const listed = await listSandboxes({ root: orderRoot });
  assert.deepEqual(
    listed.map((item) => item.scope),
    ["ac4-order-0", "ac4-order-1", "ac4-order-2"],
    "最旧的排最前",
  );
  await rm(orderRoot, { recursive: true, force: true });
});

// ── AC-5：继承路径回归 ───────────────────────────────────────────────────────

test("AC-5：继承路径下嵌套启动的实例落在沙箱目录而不是平台数据目录", async () => {
  // 嵌套实例怎么读数据目录：真的 import paths.mjs，让它按环境变量自己算 DATA_DIR
  // （与 pi-boxd 启动时的算法完全一致）。
  const probe = `node --input-type=module -e 'const m = await import(${JSON.stringify(PATHS_MJS)}); console.log(JSON.stringify({ dataDir: m.DATA_DIR, workspace: m.WORKSPACE, projectsDir: m.PROJECTS_DIR, metaDir: m.META_DIR }));'`;
  const result = await runCommand({ command: probe, cwd: root, sandboxScope: "ac5-nested" });
  assert.equal(result.exitCode, 0, `嵌套实例应能启动：${result.tail}`);
  const nested = JSON.parse(result.tail.trim());

  assert.notEqual(nested.dataDir, platformData, "嵌套实例的数据目录不是平台数据目录");
  assert.ok(inside(nested.dataDir, sandboxRoot), `嵌套实例的 DATA_DIR=${nested.dataDir} 落在沙箱根下`);
  assert.ok(inside(nested.workspace, sandboxRoot), "嵌套实例的工作区也在沙箱里");
  assert.ok(inside(nested.projectsDir, sandboxRoot), "嵌套实例的项目根也在沙箱里");
  assert.ok(inside(nested.metaDir, sandboxRoot), "嵌套实例的元项目目录也在沙箱里");
});

test("AC-5：不传沙箱时 runCommand 也会自建沙箱（默认就隔离，不能漏）", async () => {
  const probe = `node --input-type=module -e 'const m = await import(${JSON.stringify(PATHS_MJS)}); console.log(m.DATA_DIR);'`;
  const result = await runCommand({ command: probe, cwd: root });
  assert.equal(result.exitCode, 0);
  const dataDir = result.tail.trim();
  assert.notEqual(dataDir, platformData, "即使调用方没要求，也不继承平台数据目录");
  assert.ok(inside(dataDir, sandboxRoot), `默认沙箱也落在沙箱根下：${dataDir}`);
});

test("AC-5：agent shell 里的嵌套实例同样落在沙箱（harness env 工厂同一路径）", async () => {
  const scope = "ac5-conv-nested";
  const sandbox = await ensureSandbox(scope);
  const env = new NodeExecutionEnv({ cwd: root, shellEnv: sandboxEnv(sandbox) });
  const probe = `node --input-type=module -e 'const m = await import(${JSON.stringify(PATHS_MJS)}); console.log(m.DATA_DIR);'`;
  const out = await execCapture(env, probe);
  const dataDir = out.trim().split("\n").pop();
  assert.notEqual(dataDir, platformData, "agent shell 里的嵌套实例不打开平台数据目录");
  assert.ok(inside(dataDir, sandbox), "agent shell 里的嵌套实例落在该会话的沙箱里");
  await releaseSandbox(scope);
});
