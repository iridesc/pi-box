// 会话全量扫描（游标分页收口）。
//
// 历史教训：单页 `tx.scanConversations({}, 1000, undefined)` 在会话数超过 1000 后会静默截断
// （页按 id 升序，只覆盖最早的一千条），新建会话扫不到 → 主会话查找失败、启动对账重复建会话。
// 票 #57 只把快照路径改成了游标翻页；其余调用点（启动对账 / 角色会话 / 配置同步候选 /
// 项目删除 / 项目改名 / 定时任务找主会话）统一收口到这里，按游标翻完所有页。

export const CONVERSATION_SCAN_PAGE = 1000;

/** 分页取完全部会话记录（按 id 升序），返回平铺后的数组。 */
export async function scanAllConversations(harness, context, query = {}) {
  return harness.commit(async (tx) => {
    const records = [];
    let cursor;
    for (;;) {
      const page = await tx.scanConversations(query, CONVERSATION_SCAN_PAGE, cursor);
      records.push(...page.items);
      if (page.next === undefined) break;
      cursor = page.next;
    }
    return records;
  }, context);
}
