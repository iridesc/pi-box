// 测试/诊断专用：按 ADR 0006 协议把会话详情翻页读成全量（尾部页 → olderCursor
// 向更早翻，直到 hasOlder=false，最后按时间正序拼起来）。
//
// 放在测试侧而不是生产模块（票 #68 F-6）：线上读路径不走全量重建，
// 生产读取层 conversation-detail-read.mjs 只保留 loadConversationDetail 的一页读。
// 注意：本模块只能在测试里设置好隔离 env（PI_BOXD_DATA_DIR 等指向临时目录）之后再 import。
import { decodeCursor } from "../../src/conversation-detail.mjs";
import { loadConversationDetail } from "../../src/conversation-detail-read.mjs";

export async function loadAllDetailEntries(harness, id, context) {
  const tail = await loadConversationDetail(harness, id, context, {});
  if (!tail) return undefined;
  const pages = [tail];
  let page = tail;
  while (page.hasOlder && page.olderCursor) {
    const before = decodeCursor(page.olderCursor)?.id;
    if (before === undefined || before === null) break;
    page = await loadConversationDetail(harness, id, context, { before });
    pages.unshift(page);
  }
  const entries = pages.flatMap((item) => item.entries);
  const merged = [];
  const seen = new Set();
  for (const entry of entries) {
    if (seen.has(entry.id)) continue;
    seen.add(entry.id);
    merged.push(entry);
  }
  return merged;
}