// 票 #380：生产 codemode 执行走 pi-durable CodemodeCall 的确定性执行路径，即
// CodemodeSandbox.start()。上游 start() 没有沙箱级默认超时：只有脚本源码自己声明
// timeout_ms 才有 deadline；不声明时同步 busy loop（`while (Date.now() - t < ms) {}`，
// 确定性模式下 Date.now() 是虚拟时钟、永远不动）会让 QuickJS worker 无限空转：
// 宿主侧 execution 永不终态，工具任务长期停在 phase=execute，模型并发额度（ADR 0015）
// 不释放。这里给 start() 注入默认 timeoutMs。
//
// 超时后宿主侧按上游语义立即终态：Execution.finish() 置共享中断标志并请求
// worker.terminate()（不等 worker 物理退出）就 resolve 结果，上游 tool task 随之
// 拿到 timeout/aborted 终态、额度随任务结束归还；worker 终止请求另行生效，不泄漏线程。
// 修复不依赖 Bun 行为：Node 24 下 worker.terminate() 对 wasm 内同步忙等的 worker
// 有效（回归测试 codemode-timeout.test.mjs 验证 worker 确实退出、线程数回落）。
import { CodemodeSandbox } from "@earendil-works/pi-codemode";

/** 脚本未声明 timeout_ms 时的默认执行超时（毫秒）：与上游 execute() 的默认 300s 同量级。 */
export const DEFAULT_CODEMODE_TIMEOUT_MS = 300_000;

/** 环境变量 PI_BOX_CODEMODE_TIMEOUT_MS 里的正整数毫秒；无效或未设 → 默认值。 */
export function resolveCodemodeTimeoutMs() {
  const value = Number(process.env.PI_BOX_CODEMODE_TIMEOUT_MS ?? "");
  return Number.isInteger(value) && value > 0 ? value : DEFAULT_CODEMODE_TIMEOUT_MS;
}

/**
 * 带默认超时的 CodemodeSandbox：唯一差异是 start()——调用方没传 timeoutMs 时注入
 * 默认值（每次使用时现读 env，改配置即生效）。显式 timeoutMs（如 pi-durable 恢复
 * 运行重算出的剩余时间）优先，不被覆盖。
 */
export class CodemodeSandboxWithDefaultTimeout extends CodemodeSandbox {
  start(code, options) {
    return super.start(code, { ...options, timeoutMs: options.timeoutMs ?? resolveCodemodeTimeoutMs() });
  }
}