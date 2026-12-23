// 命令执行：spawn + 流式输出 + 超时/中断时杀整个进程组。
//
// 设计要点（对应 schedule 的 command 阶段）：
// - detached: true → 子进程成为独立进程组 leader，kill(-pid) 能连带杀掉它的所有子孙
//   （python 脚本再 fork 的子进程也会一起死，避免残留）。
// - 输出按块交给调用方（写日志文件），本模块不落盘。
// - 单次输出超过 maxBytes 后只继续排空管道、不再写出，避免撑爆磁盘。
// - 尾部保留 tailLimit 字节，用于塞进 task outcome / UI 摘要。
// - 超时与 AbortSignal 都走同一个终止路径：SIGTERM → graceMs 后 SIGKILL。
// - 子进程环境走 runtime-guard 的沙箱隔离（票 #72）：平台数据目录相关变量指向一次性沙箱，
//   平台内部令牌不在子进程环境里；与 agent 的 shell 用同一份变量清单（sandboxEnv）。
import { spawn } from "node:child_process";
import { ensureSandbox, releaseSandbox, sandboxDirFor, sandboxEnv } from "./runtime-guard.mjs";

export const DEFAULT_TIMEOUT_SEC = 900;
export const MAX_OUTPUT_BYTES = 20 * 1024 * 1024;
const TAIL_LIMIT_BYTES = 8 * 1024;
const KILL_GRACE_MS = 5000;

/** 自建沙箱作用域的递增序号（保证同一进程里每次运行不会撞名）。 */
let commandSeq = 0;

/** 正在运行的子进程（pid → 终止函数）；pi-boxd 退出时兜底清理。 */
const running = new Map();

/** 杀掉所有仍在运行的命令进程组（进程退出兜底）。 */
export function killAllRunningCommands() {
  for (const kill of running.values()) {
    try {
      kill("SIGKILL");
    } catch {
      // 判据：进程已自然退出 → kill 抛 ESRCH，预期分支。
    }
  }
  running.clear();
}

/**
 * 执行一条 shell 命令。
 * @param {object} options
 * @param {string} options.command        交给 `bash -c` 的命令串
 * @param {string} options.cwd            工作目录
 * @param {number} [options.timeoutSec]   超时秒数（默认 900）
 * @param {AbortSignal} [options.signal]  中断信号（task abort / harness 关闭）
 * @param {(chunk: Buffer) => void} [options.write]  输出回调（stdout+stderr 合并，按到达顺序）
 * @param {number} [options.maxBytes]     单次输出上限（默认 20MB）
 * @param {string} [options.sandbox]      沙箱目录（调用方负责建/删）；不给时本次运行自建一次性沙箱，结束后清理
 * @param {string} [options.sandboxScope] 自建沙箱的作用域名（缺省 `cmd-<递增序号>`）
 * @returns {Promise<{exitCode:number|null, signal:string|null, durationMs:number,
 *   timedOut:boolean, aborted:boolean, truncated:boolean, bytes:number, tail:string}>}
 *
 * `tail` 只保留 **stdout**：它是数据通道（定时任务的 {{stdout}} 模板变量直接用它），
 * 不能让 stderr 的日志行混进数据。stderr 仍然通过 write 写进运行日志，只是不进 tail。
 */
export async function runCommand({
  command,
  cwd,
  timeoutSec = DEFAULT_TIMEOUT_SEC,
  signal,
  write,
  maxBytes = MAX_OUTPUT_BYTES,
  sandbox = null,
  sandboxScope = null,
}) {
  // 沙箱：调用方给了就用它的；没给就自建一个一次性沙箱，命令结束后自己收。
  // 建沙箱失败不阻塞命令：退化成「指向沙箱根的路径」（仍然不继承平台数据目录）。
  let ownedScope = null;
  let sandboxDir = sandbox;
  if (!sandboxDir) {
    ownedScope = sandboxScope ?? `cmd-${process.pid}-${++commandSeq}`;
    // 建沙箱失败时仍把路径指到沙箱根下（目录可能不存在），绝不回落到平台数据目录。
    sandboxDir = await ensureSandbox(ownedScope).catch(() => sandboxDirFor(ownedScope));
  }
  const childEnv = sandboxEnv(sandboxDir);
  const releaseOwned = () => {
    if (!ownedScope) return;
    const scope = ownedScope;
    ownedScope = null;
    // 清理失败不得阻塞主流程（releaseSandbox 自己吞错）。
    void releaseSandbox(scope).catch(() => {
      // 判据：退出兜底清理沙箱——释放失败不能阻断进程退出（releaseSandbox 幂等）。
    });
  };
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const child = spawn("/bin/bash", ["-c", command], {
      cwd,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: childEnv,
    });

    const pid = child.pid;
    let tailBuf = Buffer.alloc(0);
    let bytes = 0;
    let truncated = false;
    let timedOut = false;
    let aborted = false;
    let killTimer = null;
    let timeoutTimer = null;
    let settled = false;

    /** 杀掉整个进程组（含子孙）。 */
    const killTree = (sig) => {
      if (!pid) return;
      try {
        process.kill(-pid, sig);
      } catch {
        try {
          child.kill(sig);
        } catch {
          // 判据：进程（组）已退出 → ESRCH，kill 是幂等空操作。
        }
      }
    };
    running.set(pid, killTree);

    const beginKill = (reason) => {
      if (settled) return;
      if (reason === "timeout") timedOut = true;
      if (reason === "abort") aborted = true;
      killTree("SIGTERM");
      if (killTimer === null) {
        killTimer = setTimeout(() => killTree("SIGKILL"), KILL_GRACE_MS);
        killTimer.unref?.();
      }
    };

    if (timeoutSec > 0) {
      timeoutTimer = setTimeout(() => beginKill("timeout"), timeoutSec * 1000);
      timeoutTimer.unref?.();
    }
    const onAbort = () => beginKill("abort");
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }

    const handleChunk = (chunk, isStderr = false) => {
      if (!truncated) {
        if (bytes + chunk.length > maxBytes) {
          truncated = true;
          const room = Math.max(0, maxBytes - bytes);
          if (room > 0) {
            const head = chunk.subarray(0, room);
            bytes += head.length;
            if (!isStderr) tailBuf = concatTail(tailBuf, head);
            try {
              write?.(head);
            } catch {
              // 判据：日志流写失败（磁盘满/流已关）不应中断命令；
              // 输出仍可从 tailBuf 尾部拿回。
            }
          }
          try {
            write?.(Buffer.from(`\n[... output truncated at ${maxBytes} bytes ...]\n`, "utf8"));
          } catch {
            // 判据：同上，日志写失败不中断命令。
          }
        } else {
          bytes += chunk.length;
          if (!isStderr) tailBuf = concatTail(tailBuf, chunk);
          try {
            write?.(chunk);
          } catch {
            // 判据：日志流写失败（磁盘满/流已关）不中断命令；输出仍可从 tailBuf 拿回。
          }
        }
      }
    };

    // stdout 进 tail（数据），stderr 只进日志，避免日志污染 {{stdout}}。
    child.stdout?.on("data", (chunk) => handleChunk(chunk, false));
    child.stderr?.on("data", (chunk) => handleChunk(chunk, true));

    const finish = (code, closeSignal, spawnError) => {
      if (settled) return;
      settled = true;
      running.delete(pid);
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      if (signal) signal.removeEventListener("abort", onAbort);
      // 自建的一次性沙箱：命令（及抽它的整个进程组）结束后收掉；不阻塞结果返回。
      releaseOwned();
      let exitCode = code;
      if (spawnError) exitCode = 127;
      resolve({
        exitCode,
        signal: closeSignal ?? null,
        durationMs: Date.now() - startedAt,
        timedOut,
        aborted,
        truncated,
        bytes,
        tail: tailBuf.toString("utf8"),
        spawnError: spawnError ? String(spawnError.message ?? spawnError) : null,
      });
    };

    child.on("error", (error) => finish(null, null, error));
    child.on("close", (code, closeSignal) => finish(code, closeSignal, null));
  });
}

/** 只保留最后 TAIL_LIMIT_BYTES 字节。 */
function concatTail(previous, chunk) {
  const merged = previous.length === 0 ? chunk : Buffer.concat([previous, chunk]);
  return merged.length > TAIL_LIMIT_BYTES ? merged.subarray(merged.length - TAIL_LIMIT_BYTES) : merged;
}

// pi-boxd 收到 SIGTERM/SIGINT 或进程退时，别把子进程留在后台。
// 延迟 4s 再强杀：优先让 harness.close() 触发的 task abort 走正常路径（状态记为 aborted），
// 这里只是进程卡住时的兜底。
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => {
    setTimeout(() => killAllRunningCommands(), 4000);
  });
}
process.on("exit", () => {
  killAllRunningCommands();
});
