// 举手工具（issue #647 / spec #646）：await_human —— Agent 在信号上 park 等人工裁决。
//
// 为什么是独立扩展（与 report-tools / proxy-tools 同一模式）：
//   Agent 会话创建时会 `extensions: { remove: [pi-box] }` 隔离主会话能力，
//   而举手的主力恰恰是 Agent。挂在 pi-box 主扩展上会让它们拿不到。
//   授权闸门是既有的：agent 定义 `tools` 白名单勾选了本工具的会话才能举手，无新机制。
//
// 机制全部是 pi-durable 现成能力（spec #646，不新造概念）：
//   - execute() 返回 park：{ kind: "sleep", checkpoint: { requestId }, signals: [key(requestId)] }，
//     **不写 until**（checkSleep 要求 until 或非空 signals 至少一个 → signals 单挂合法 = 无超时）；
//     park 期间不占 invocation、不占模型并发额度。
//   - replay: "safe"：重启后 execute() 会重跑，靠 api.checkpoint 认出「我上次已经举过手了」——
//     api.wake === undefined 且无 checkpoint 是全新调用，才生成新 requestId；
//     从 checkpoint 已拿到 requestId 就不新建请求、继续 park 在同一个 key 上。
//   - park 里的 details（question / options / context）经 api.details 进槽位 details——
//     这是「待人工」通知详情的来源（另一票消费），不用新字段。
//   - 人答复 → deliverAwaitingAnswer() 投递信号 → 唤醒 → execute() 第二次运行读到
//     api.wake（signal）+ readSignal 的值，把答案作为工具返回文本交给模型；
//     Agent 觉得没解决可再次调用本工具重新 park（新 requestId → 新请求）。
import { randomUUID } from "node:crypto";
import { arr, lit, obj, opt, str, union } from "@earendil-works/pi-schema";
import { defineExtension, defineSignal, defineTool } from "@earendil-works/pi-durable";

/** 举手工具名（唯一事实源；statusDetail / 信箱等判据按同名硬编码，见 spec #646）。 */
export const AWAITING_HUMAN_TOOL = "await_human";

/** 人的答案值形状：choice = 人选中的选项；text = 人在会话里说的话。 */
export const AwaitingAnswerSchema = obj({
  kind: union([lit("choice"), lit("text")]),
  value: str(),
});

/** 举手信号（照 ConcludedSignal 成例）：人答一次投一次。
 *  值可先到——人若在 Agent park 之前就答了，值先存着，一 park 上去立刻醒（上游 deliverSignal 行为）。 */
export const AwaitingHumanSignal = defineSignal({
  name: "pibox.awaiting.human",
  version: 1,
  schema: AwaitingAnswerSchema,
});

/** 投递出口（AC-4）：「人答题」路由与「人在会话里发消息」路径调它唤醒 parked 槽位。
 *  requestId 取工具槽 checkpoint 里的 requestId（= 信号 key）。
 *  返回上游 SignalResult（"delivered"|"duplicate"|"invalid"|"closed"|"not_found"），由调用方判断处理。 */
export async function deliverAwaitingAnswer(harness, context, taskId, requestId, answer) {
  return harness.signal(taskId, AwaitingHumanSignal, requestId, answer, context);
}

/**
 * 在会话里找「等待人工」的举手槽（票 #650 AC-7：槽位是唯一事实源，不另存答案账本）：
 * 举手工具的 pi.tool 任务 park 成 sleeping，signals 挂着本信号的 key，checkpoint 里有 requestId。
 * conversationId / requestId 为可选过滤（答题路由按 requestId 精确定位槽）。
 * 找到返回 { taskId, requestId }，没有返回 null。
 * 只看 sleeping：park 提交前 requestId 尚不可见（mailbox 也无从展示），无需覆盖。
 */
export async function findAwaitingSlot(harness, context, { conversationId, requestId } = {}) {
  const { tasks } = await harness.inspect(context);
  for (const task of tasks) {
    if (task.record.kind !== "pi.tool") continue;
    const state = task.record.state;
    if (state?.status !== "sleeping") continue;
    const listed = (state.signals ?? []).some(
      (s) => s.signal === AwaitingHumanSignal.name && (requestId === undefined || s.key === requestId),
    );
    if (!listed) continue;
    const slotRequestId = state.checkpoint?.checkpoint?.requestId;
    if (typeof slotRequestId !== "string" || (requestId !== undefined && slotRequestId !== requestId)) continue;
    if (conversationId !== undefined && Number(task.record.conversationId) !== Number(conversationId)) continue;
    return { taskId: task.record.id, requestId: slotRequestId };
  }
  return null;
}

const text = (value) => ({ output: [{ type: "text", text: value }] });

/** 交给模型的答案文本：choice = 人选的选项；text = 人说的话。 */
function answerText(answer) {
  return answer.kind === "choice" ? `人选择了：${answer.value}` : `人说：${answer.value}`;
}

const AwaitHumanTool = defineTool({
  name: AWAITING_HUMAN_TOOL,
  description:
    "举手请人裁决。调用后本次会话挂起（park）：不占模型并发额度、没有超时，" +
    "直到人答复（点选项，或在会话里发消息）后，本工具把人的答复作为文本返回，你再据此继续。" +
    "若答复仍没有解决问题，可再次调用本工具重新挂起（新请求 → 新通知）。",
  parameters: obj({
    question: str({ description: "给人看的一句话问题（要裁决什么）" }),
    options: opt(arr(str(), { description: "可让人直接点选的选项；给了选项人才可以点选" })),
    context: opt(str({ description: "人答复时可看到的补充背景（可长文）" })),
  }),
  replay: "safe",
  async execute(args, api, ctx) {
    // 信号唤醒：读答案交给模型。无超时 → expired 不会出现；
    // 万一读不到（理论不可达），落到下面按同一 requestId 重新 park，不丢请求。
    const wake = api.wake;
    if (wake?.reason === "signal" && api.checkpoint !== undefined) {
      const state = await api.readSignal(AwaitingHumanSignal, api.checkpoint.requestId, ctx);
      if (state?.kind === "value") return text(answerText(state.value));
    }
    // 全新调用（wake/checkpoint 都没有）→ 新 requestId；
    // 带 checkpoint 重入（重启后 replay / 同一 park 重跑）→ 沿用，不新建请求。
    const requestId = api.checkpoint?.requestId ?? randomUUID();
    // 槽位 details = 通知详情来源（question / options / context）。
    await api.details(
      { requestId, question: args.question, options: args.options ?? [], context: args.context ?? null },
      ctx,
    );
    return { kind: "sleep", checkpoint: { requestId }, signals: [AwaitingHumanSignal.key(requestId)] };
  },
});

export const AwaitingHumanExtension = defineExtension({
  name: "pi-box-awaiting-human",
  tools: [AwaitHumanTool],
});