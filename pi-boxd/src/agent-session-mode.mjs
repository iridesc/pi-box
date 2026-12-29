// 会话模式声明（票 #284 / 父 spec #283）：写在**被派发方**（Agent 定义）上，
// 声明「派给我时该用新会话还是旧会话」。从 agents.mjs 拆出（票 #484），职责一句话：
// Agent 会话模式声明的取值与规范化。
//   new / reuse = 倾向（上级违背放行）；new! / reuse! = 强制（`!` 后缀，违背报错）；
//   缺省 / 空 = 未指定。

export const SESSION_MODES = ["new", "reuse", "new!", "reuse!"];

/** 规范化 sessionMode 取值：
 *  - undefined = 未传（调用方据此保留旧值，见 saveAgentFile）；
 *  - null / 空串 = 清空（未指定）；
 *  - 合法取值 = 归一化后原样返回；
 *  - 其它 = 报错并说明合法取值。 */
export function normalizeSessionMode(value) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const raw = String(value).trim();
  if (!raw) return null;
  if (!SESSION_MODES.includes(raw)) {
    throw new Error(`Invalid sessionMode: "${raw}". Valid values: new, reuse, new!, reuse! (or omit for unset)`);
  }
  return raw;
}

/** 是否强制声明（`!` 后缀）。非法值 / 未指定 → false。 */
export function isForcedSessionMode(mode) {
  return mode === "new!" || mode === "reuse!";
}

/** 强制声明对应的基础会话模式（new! → new，reuse! → reuse）；非强制 → null。 */
export function forcedSessionModeBase(mode) {
  return isForcedSessionMode(mode) ? mode.slice(0, -1) : null;
}

/** 会话模式声明的摘要（层级段 / 助理名单注入用，AC-6）：
 *  强制/倾向新会话、强制/倾向复用；未指定或非法值一律「未指定」。 */
export function sessionModeSummary(mode) {
  switch (mode) {
    case "new!": return "强制新会话";
    case "reuse!": return "强制复用";
    case "new": return "倾向新会话";
    case "reuse": return "倾向复用";
    default: return "未指定";
  }
}