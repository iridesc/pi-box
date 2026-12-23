// 票 #473（AC-1）：设置类弹窗的防重入登记。
// 每个 open* 入口绑定一个稳定 key；「打开流程在途（await 数据中）」或
// 「弹窗已打开」期间，同一入口的再次点击被直接忽略（claimModal 返回 false，
// 调用方直接 return，不再走第二个 async 流程、不再 append 第二个 overlay）。
// 弹窗关闭（或打开流程失败 / 用户取消等待）后 releaseModal(key) 释放，可再次打开。
//
// 为什么不做全局遮罩（AC-4）：后台 SSE 仍在正常刷新，整页冻住会让用户以为卡死；
// 所以只做入口级局部防重入 + 即时 loading 反馈（骨架见 settings.js 的
// openEditorWithSkeleton）。

const activeKeys = new Set();

/** 该入口是否已被占用（打开流程在途或弹窗已打开）。 */
export function isModalActive(key) {
  return activeKeys.has(key);
}

/** 占用入口：未占用 → 占用并返回 true；已占用 → 返回 false（调用方忽略本次点击）。 */
export function claimModal(key) {
  if (activeKeys.has(key)) return false;
  activeKeys.add(key);
  return true;
}

/** 释放入口（弹窗关闭、打开流程失败或用户取消等待后调用；可重复调用）。 */
export function releaseModal(key) {
  activeKeys.delete(key);
}