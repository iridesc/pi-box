#!/usr/bin/env node
// 受支持的隔离实例入口（票 #76 / spec #70 / ADR 0009「受支持的隔离实例入口」）。
//
// 一条命令起一个隔离的 pi-box 实例做端到端验证：临时数据目录、独立端口、独立工作区，
// 退出即清理（数据目录、日志随沙箱一起删；端口随进程退出释放）。
//
// 隔离环境与票 #72 的平台机制**同一根清单**：本脚本不自己罗列任何 PI_BOX_* 变量，
// 而是直接调用 pi-boxd/src/runtime-guard.mjs 的 ensureSandbox() / sandboxEnv() /
// releaseSandbox()——平台数据目录相关变量（SANDBOX_PATH_VARS）全部改写到沙箱内，
// 平台内部令牌（SANDBOX_SCRUBBED_VARS）从实例环境里摘掉。平台清单以后增删变量，
// 这里自动跟上，不会再出现「规程漏一个变量就撞生产库」。
//
// 另外给实例单独设了 PI_BOX_SANDBOX_DIR（指向沙箱内的子目录）：pi-boxd 退出时会
// releaseAllSandboxes() 清掉自己继承的沙箱根，若不隔离，开发实例退出会误删平台
// 正在用的 agent 沙箱。
//
// 用法：
//   node scripts/dev-sandbox.mjs                 # 自动挑空闲端口
//   node scripts/dev-sandbox.mjs --port 8912    # 指定端口
//   node scripts/dev-sandbox.mjs --copy-config <path>   # 把模型配置复制进沙箱（真调模型时用）
//
// 退出清理：Ctrl-C / SIGTERM / 实例崩溃都会删掉沙箱目录；只有本脚本被 SIGKILL
// 强杀时才可能残留，残留在 PI_BOX_DEV_SANDBOX_ROOT（默认 /tmp/pi-box-dev-sandboxes）下，
// 手动 rm -rf 即可。
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import { copyFile, mkdir, rm, stat } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ensureSandbox,
  releaseSandbox,
  sandboxEnv,
} from "../pi-boxd/src/runtime-guard.mjs";

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const INDEX_MJS = join(REPO_ROOT, "pi-boxd", "src", "index.mjs");

// 开发沙箱根：与平台沙箱根（PI_BOX_SANDBOX_DIR / /tmp/pi-box-sandboxes）分开，
// 避免两边的容量上限互相淘汰对方的沙箱。
const DEV_ROOT = process.env.PI_BOX_DEV_SANDBOX_ROOT
  ? resolve(process.env.PI_BOX_DEV_SANDBOX_ROOT)
  : join(tmpdir(), "pi-box-dev-sandboxes");

function parseArgs(argv) {
  const opts = { port: null, copyConfig: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--port") {
      const value = Number(argv[++i]);
      if (!Number.isInteger(value) || value < 1 || value > 65535) {
        console.error(
          `[dev-sandbox] --port 需要 1-65535 的整数，收到: ${argv[i]}` +
            `（不支持 0：内核随机挑端口会导致横幅打印 http://127.0.0.1:0，拿不到真实地址；` +
            `省略 --port 即可让脚本自动挑空闲端口）`,
        );
        process.exit(2);
      }
      opts.port = value;
    } else if (arg === "--copy-config") {
      opts.copyConfig = resolve(argv[++i] ?? "");
    } else if (arg === "--help" || arg === "-h") {
      console.log("用法: node scripts/dev-sandbox.mjs [--port N] [--copy-config <config.json 路径>]");
      process.exit(0);
    } else {
      console.error(`[dev-sandbox] 未知参数: ${arg}（--help 查看用法）`);
      process.exit(2);
    }
  }
  return opts;
}

/** 挑一个当前空闲的端口（绑定 0 号端口让内核分配，拿到后立刻释放）。 */
async function pickFreePort() {
  return new Promise((resolvePort, rejectPort) => {
    const probe = createServer();
    probe.once("error", rejectPort);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolvePort(port));
    });
  });
}

/** 端口是否已被占用（占用返回 true）。 */
async function portInUse(port) {
  return new Promise((resolveUsed) => {
    const probe = createServer();
    probe.once("error", () => resolveUsed(true));
    probe.once("listening", () => probe.close(() => resolveUsed(false)));
    probe.listen(port, "0.0.0.0");
  });
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));

  const port = opts.port ?? (await pickFreePort());
  if (opts.port !== null && (await portInUse(port))) {
    console.error(`[dev-sandbox] 端口 ${port} 已被占用，换一个（或不传 --port 让脚本自动挑）`);
    process.exit(2);
  }

  // 沙箱作用域带 pid + 随机串：同一台机器上多个开发实例互不冲突。
  const scope = `dev-sandbox-${process.pid}-${randomBytes(4).toString("hex")}`;
  const sandboxDir = await ensureSandbox(scope, { root: DEV_ROOT });
  // 实例自己的子进程沙箱根（见文件头注释：防 releaseAllSandboxes 误删平台的沙箱）。
  const instanceSandboxRoot = join(sandboxDir, "sandbox-root");
  await mkdir(instanceSandboxRoot, { recursive: true });

  // 与平台同一份变量清单：数据目录/工作区/元项目/MCP/skills 全部指向沙箱内，令牌与
  // PI_BOXD_WEB_DIR（生产前端目录，票 #292）摘掉——实例默认直出本仓库 pi-boxd/web/。
  const env = sandboxEnv(sandboxDir);
  env.PORT = String(port);
  env.PI_BOX_SANDBOX_DIR = instanceSandboxRoot;

  // AC-2 断言：实例的数据目录绝不能是平台数据目录（继承值或其缺省回落）。
  const platformDataDir = resolve(
    process.env.PI_BOXD_DATA_DIR ?? join(process.env.PI_BOX_WORKSPACE ?? "/workspace", ".pi-boxd"),
  );
  if (resolve(env.PI_BOXD_DATA_DIR) === platformDataDir) {
    console.error(`[dev-sandbox] 拒绝启动：实例数据目录与平台数据目录相同（${platformDataDir}）`);
    await rm(sandboxDir, { recursive: true, force: true });
    process.exit(1);
  }

  if (opts.copyConfig) {
    try {
      await copyFile(opts.copyConfig, join(sandboxDir, "data", "config.json"));
    } catch (error) {
      console.error(`[dev-sandbox] --copy-config 失败: ${error.message}`);
      await rm(sandboxDir, { recursive: true, force: true });
      process.exit(2);
    }
  }

  const logPath = join(sandboxDir, "dev-sandbox.log");
  const logStream = createWriteStream(logPath);
  console.log("[dev-sandbox] 隔离 pi-box 实例（退出即清理沙箱；Ctrl-C 停止）");
  console.log(`[dev-sandbox] 实例地址   : http://127.0.0.1:${port}`);
  console.log(`[dev-sandbox] 沙箱根     : ${sandboxDir}`);
  console.log(`[dev-sandbox] 数据目录   : ${join(sandboxDir, "data")}`);
  console.log(`[dev-sandbox] 工作区     : ${join(sandboxDir, "workspace")}`);
  console.log(`[dev-sandbox] 日志文件   : ${logPath}`);
  // 实例环境里 PI_BOXD_WEB_DIR 已被 sandboxEnv 摘除（票 #292），paths.mjs 回落到仓库自带 web 目录。
  console.log(`[dev-sandbox] 前端目录   : ${join(REPO_ROOT, "pi-boxd", "web")}`);
  console.log(`[dev-sandbox] 平台数据目录（继承自环境，本实例未使用）: ${platformDataDir}`);

  let cleaned = false;
  async function cleanup() {
    if (cleaned) return;
    cleaned = true;
    const removed = await releaseSandbox(scope, { root: DEV_ROOT });
    logStream.end();
    console.log(
      removed
        ? `[dev-sandbox] 已清理沙箱: ${sandboxDir}（数据目录、日志已删，端口 ${port} 已释放）`
        : `[dev-sandbox] 清理失败，请手动删除: ${sandboxDir}`,
    );
  }

  const child = spawn(process.execPath, [INDEX_MJS], {
    cwd: join(REPO_ROOT, "pi-boxd"),
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });

  // 实例输出同时进终端与日志文件（日志随沙箱一起被清理）。
  for (const stream of [child.stdout, child.stderr]) {
    stream.on("data", (chunk) => {
      process.stdout.write(chunk);
      logStream.write(chunk);
    });
  }

  // 信号转发：Ctrl-C / SIGTERM 交给实例做优雅停机（它会自己收尾再退出）。
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(signal, () => child.kill(signal));
  }

  // 兜底：实例异常退出（崩溃、端口被抢）也走清理；退出码透传。
  const exitCode = await new Promise((resolveExit) => {
    child.once("exit", (code, signal) => {
      if (signal) console.log(`[dev-sandbox] 实例因信号 ${signal} 退出`);
      resolveExit(code ?? 1);
    });
    child.once("error", (error) => {
      console.error(`[dev-sandbox] 实例启动失败: ${error.message}`);
      resolveExit(1);
    });
  });

  await cleanup();
  process.exit(exitCode);
}

main().catch((error) => {
  console.error(`[dev-sandbox] 失败: ${error?.message ?? error}`);
  process.exit(1);
});