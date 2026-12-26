// 引导（steer）/ 跟进（followUp）双队列视图（票 #312 建立，票 #624 扩展为双队列）。
// durable 的 pi.inbox 只保存尚未落进 transcript 的条目，且落库后条目即被移除；
// 只读接口还要展示 placed 态（含 entryId），所以这里在内存里记住经 /api/send
// 发出的 steer / followUp 提交，用于补齐其 placed 状态。进程重启后 placed
// 历史不再展示；queued 态不受重启影响 —— durable inbox 才是排队事实源，
// 内存记录只是补充。
import { InboxDoc } from "@earendil-works/pi-durable";

/** inbox 中进入队列视图的条目 mode；mode:"write" 的 durable 条目不返回（票 #624 AC-2）。 */
const QUEUED_MODES = new Set(["steer", "followUp"]);

/**
 * submissionId(number) → { conversationId, kind, text, attachments? }；
 * 按插入序即发送序。kind 为 "steer" | "followUp"（与 inbox 条目的 mode 同名）。
 * text 是 /api/send 实际提交的 payload：纯文本为字符串，带图片附件时为
 * buildAttachmentContent 的内容块数组（image 块内联 base64）。
 */
const tracked = new Map();

/**
 * /api/send 提交成功后登记，供只读接口展示 placed 态。
 * 判据：只有真正进入排队的提交（durable inbox 里存在该条目）才登记 ——
 * 空闲时立即 placed 的提交从未排队，不展示（票 #624 AC-2：只有忙碌时
 * 提交的 steer / followUp 进队列）。进程内登记即可（AC-3），
 * 不要求重启后保留 placed 历史。
 */
export async function trackIfQueued(harness, context, conversationId, submissionId, registration) {
  const inbox = await harness.snapshot(InboxDoc, conversationId, context);
  const queued = (inbox?.items ?? []).some((item) => Number(item.id) === Number(submissionId));
  if (queued) tracked.set(Number(submissionId), registration);
}

/** 撤回成功（aborted）后清除登记；其余状态由 steeringQueueOf 的结算清理兜底。 */
export function forgetSubmission(submissionId) {
  tracked.delete(Number(submissionId));
}

/**
 * 会话的队列：queued（来自 durable inbox 的 steer / followUp 条目）+
 * placed（来自内存登记），按 submissionId 升序（即发送顺序）。
 * 已结算（done / unanswered）的登记顺手清除。
 */
export async function steeringQueueOf(harness, context, conversationId) {
  const inbox = await harness.snapshot(InboxDoc, conversationId, context);
  const queued = new Map();
  for (const item of inbox?.items ?? []) {
    if (QUEUED_MODES.has(item.mode)) queued.set(Number(item.id), item);
  }
  const inspection = await harness.inspect(context);
  const records = new Map(inspection.submissions.map((s) => [Number(s.id), s]));

  const rows = [];
  for (const [id, item] of queued) {
    rows.push({ id, kind: item.mode, text: item.content, attachments: item.entry?.data?.attachments });
  }
  for (const [id, info] of tracked) {
    if (info.conversationId !== conversationId || queued.has(id)) continue;
    const record = records.get(id);
    if (record?.status === "placed") {
      rows.push({ id, kind: info.kind, text: info.text, attachments: info.attachments, entryId: record.entry });
      continue;
    }
    // done / unanswered / 记录已不存在：不再属于队列，清掉登记。
    if (record === undefined || record.status !== "queued") tracked.delete(id);
  }
  rows.sort((a, b) => a.id - b.id);
  return rows.map((row, order) => {
    // 只读接口不透传整个 UserInput：带图片附件的提交存的是内容块数组
    // （image 块内联 base64），原样透传会把整张图片的 base64 灌进响应。
    // 这里只提取 text 块作为 text；图片走 attachments 元数据（队列条目缺
    // 元数据时，用去掉 base64 的 image 块兜底）。
    const blocks = Array.isArray(row.text) ? row.text : undefined;
    const text = typeof row.text === "string"
      ? row.text
      : (blocks ?? [])
        .filter((block) => block?.type === "text")
        .map((block) => block.text)
        .join("\n");
    const images = (blocks ?? [])
      .filter((block) => block?.type === "image")
      .map(({ data: _base64, ...rest }) => rest);
    const attachments = row.attachments ?? (images.length > 0 ? images : undefined);
    return {
      submissionId: String(row.id),
      text,
      ...(attachments === undefined ? {} : { attachments }),
      order,
      ...(row.entryId === undefined
        ? { status: "queued" }
        : { status: "placed", entryId: String(row.entryId) }),
      kind: row.kind,
    };
  });
}