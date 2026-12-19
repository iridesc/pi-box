// 票 #204（父 spec #202）：provider 级重试循环。
//
// durable 的全局 settings.retry 被显式关掉（见 harness.mjs 的 harnessSettings），
// 重试改由 pi-box 在 models.streamSimple 外做：每次请求前按模型所属 provider 读
// config.json 的 providers.<id>.retry.maxRetries（保存即生效，不用重启进程），
// 只对「可重试」错误（pi-ai 的 isRetryableAssistantError：overloaded / 429 / 5xx /
// 网络中断等）重发；配额、计费、鉴权类立刻失败。已经吐过字的流不重发
// （重发会让用户看到重复内容）。
//
// 退避参数（#203 的纯函数口径）：1s 起步指数（1000×2^(n-1)），封顶 60s，±30% 抖动；
// 未配置 retry 的 provider 默认 8 次额外重试。

import { loadConfig } from "./io.mjs";
import { isRetryableAssistantError } from "@earendil-works/pi-ai/utils/retry";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";

// 退避参数与配置的单一事实源在 retry-backoff.mjs（票 #203）；
// 本模块只消费它，并为既有调用方/测试保留同名导出。
import {
  DEFAULT_MAX_RETRIES,
  RETRY_BACKOFF_BASE_MS as BACKOFF_BASE_MS,
  RETRY_BACKOFF_CAP_MS as BACKOFF_MAX_MS,
  retryDelayMs,
  maxRetriesFromConfig,
} from "./retry-backoff.mjs";

export { DEFAULT_MAX_RETRIES, BACKOFF_BASE_MS, BACKOFF_MAX_MS, retryDelayMs, maxRetriesFromConfig };

/** 默认配置读取：每次请求前重新 loadConfig()（保存即生效）。 */
export async function readMaxRetriesFromDisk(providerId) {
  return maxRetriesFromConfig(await loadConfig(), providerId);
}

/** 抛错路径的兜底 AssistantMessage（对齐 pi-ai lazyStream 的合成形状）。 */
function synthesizedErrorMessage(model, error) {
  return {
    role: "assistant",
    content: [],
    api: model?.api ?? "unknown",
    provider: model?.provider ?? "unknown",
    model: model?.id ?? "unknown",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "error",
    errorMessage: error instanceof Error ? error.message : String(error),
    timestamp: Date.now(),
  };
}

/**
 * 包装 pi-ai 的 Models：只拦 streamSimple，加 provider 级重试循环；其余成员原样透传
 * （durable 还会用 getModel / fetchDeferred / cancelDeferred 等）。
 *
 * options（测试注入用）：
 * - readMaxRetries(providerId) → 每次请求前读一次，默认读磁盘 config.json；
 * - sleep(ms) → 重试前的退避，默认 setTimeout；
 * - random() → 抖动随机源，默认 Math.random。
 */
export function withProviderRetry(models, options = {}) {
  const {
    readMaxRetries = readMaxRetriesFromDisk,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    random = Math.random,
  } = options;

  const retryingStreamSimple = (model, context, requestOptions) => {
    const outer = createAssistantMessageEventStream();
    void (async () => {
      let attemptsDone = 0;
      for (;;) {
        attemptsDone += 1;
        // 每次请求前读：保存配置后下一次请求（含本次流内的下一次重发）立刻按新值执行。
        const maxRetries = await readMaxRetries(model?.provider);
        let visible = false;
        let finalMessage;
        let terminalEvent;
        try {
          const inner = models.streamSimple(model, context, requestOptions);
          for await (const event of inner) {
            // 终止事件（done/error）先扣住：EventStream.push 一个终止事件就会把流标成完成，
            // 失败尝试的终止事件一旦转发，本次流就无法再重发了。只有最终决策后才转发。
            if (event.type === "done" || event.type === "error") {
              terminalEvent = event;
              continue;
            }
            outer.push(event);
            // 「已产生可见输出」以真实增量文本为准：空文本块/空 delta 不算吐字
            // （faux 的错误消息会带一个空文本块，不能误判成已出字）。
            if ((event.type === "text_delta" || event.type === "thinking_delta")
                && (event.delta?.length ?? 0) > 0) visible = true;
          }
          if (terminalEvent) {
            finalMessage = terminalEvent.type === "done" ? terminalEvent.message : terminalEvent.error;
          } else {
            finalMessage = await inner.result();
          }
        } catch (error) {
          // 真实 streamSimple 不抛错（pi-ai 会把 setup 失败转成 error 事件）；
          // 假模型/极端路径抛错时按可分类的错误消息处理。
          if (visible) {
            // 已吐字：不重发，直接以合成错误消息收尾（AC-5）。
            outer.end(synthesizedErrorMessage(model, error));
            return;
          }
          finalMessage = synthesizedErrorMessage(model, error);
        }
        // 已产生可见输出就不再重试（AC-5）；只有 pi-ai 判定可重试的错误才重发（AC-4）；
        // attemptsDone-1 是已用掉的重发次数，小于 maxRetries 才还有预算（AC-3）。
        const retryable =
          finalMessage?.stopReason === "error" && !visible && isRetryableAssistantError(finalMessage);
        if (retryable && attemptsDone - 1 < maxRetries) {
          // 失败尝试的终止事件不转发（已扣住），退避后重发。
          await sleep(retryDelayMs(attemptsDone, random));
          continue;
        }
        if (terminalEvent) outer.push(terminalEvent);
        outer.end(finalMessage);
        return;
      }
    })();
    return outer;
  };

  return new Proxy(models, {
    get(target, prop, receiver) {
      if (prop === "streamSimple") return retryingStreamSimple;
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}