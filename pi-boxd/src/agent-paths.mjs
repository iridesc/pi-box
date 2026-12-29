// Agent 路径规范化的**唯一实现**。
//
// 为什么单独成文件：读定义、写定义、派发查找三条路径都必须给出相同答案。
// 规则散落在三处 = 迟早出现"读得到但写不进"或"能写但读不到"这类不一致。
//
// 路径形态（ADR-0001）：
//   "research"            → 助理的直属 Agent
//   "research/web"        → research 的直属 Agent
// 身份 = 相对路径。名字只在同级内唯一。
//
// 允许的字符：Agent 名支持中文与 Unicode 字母数字，外加 - 和 _。
// 禁止：.. 上跳、绝对路径、空段、其它一切分隔符。

/** 单段 Agent 名的合法性。 */
export const AGENT_SEGMENT_RE = /^[\p{L}\p{N}_-]+$/u;

/** 路径错误：调用方直接把 message 展示给用户。 */
export class AgentPathError extends Error {
  constructor(message) {
    super(message);
    this.name = "AgentPathError";
  }
}

/**
 * 规范化 Agent 路径 → 段数组。
 *
 * 规则（与"路径逃逸"直接相关的几条都硬拒，不做静默修正）：
 *   - 绝对路径 → 拒绝（只接受相对路径）
 *   - 含 ".." 段 → 拒绝（不允许路径逃逸）
 *   - 空段（"a//b"、前导/尾随 "/"）→ 拒绝
 *   - 段名含非法字符 → 拒绝
 *
 * 合法输入原样返回（不改变大小写、不去空白以外的东西）。
 */
export function normalizeAgentPath(input, { allowNested = true } = {}) {
  if (input === undefined || input === null) {
    throw new AgentPathError("Missing agent path");
  }
  const raw = String(input).trim();
  if (!raw) {
    throw new AgentPathError("Missing agent path");
  }
  if (raw.startsWith("/") || raw.startsWith("\\") || /^[a-zA-Z]:[\\/]/.test(raw)) {
    throw new AgentPathError(`Agent path must be relative; absolute paths are not allowed: ${raw}`);
  }
  const segments = raw.split("/");
  for (const segment of segments) {
    if (segment === "..") {
      throw new AgentPathError(`Agent path must not escape the root (".." is not allowed): ${raw}`);
    }
    if (!segment) {
      throw new AgentPathError(`Agent path must not contain empty segments: ${raw}`);
    }
    if (!AGENT_SEGMENT_RE.test(segment)) {
      throw new AgentPathError(`Invalid agent path segment (only letters (any language), digits, '-', '_' allowed): ${raw}`);
    }
  }
  if (!allowNested && segments.length !== 1) {
    throw new AgentPathError(
      `Agent path must be the name of a direct agent (no cross-level paths): ${raw}`,
    );
  }
  return segments;
}

/** 规范化并拼回字符串形式（段之间用 /）。 */
export function canonicalAgentPath(input, options = {}) {
  return normalizeAgentPath(input, options).join("/");
}

/**
 * 校验「目标是不是某 Agent 的直属 Agent」，并返回目标的**单段名字**。
 *
 * 层级纪律由平台强制：父只能派给自己的直属 Agent，不能跨层。
 * parentPath = null 表示助理（根），它的直属 Agent 就是根层单段路径。
 */
export function assertDirectChild(parentPath, childPath) {
  const child = normalizeAgentPath(childPath).join("/");
  const parent = parentPath ? normalizeAgentPath(parentPath).join("/") : null;
  if (parent === null) {
    // 助理的直属 Agent = 根层单段路径。
    if (child.includes("/")) {
      throw new AgentPathError(`Dispatch is only allowed to direct agents of the assistant; cross-level paths are not allowed: ${child}`);
    }
    return child;
  }
  const prefix = `${parent}/`;
  if (!child.startsWith(prefix)) {
    throw new AgentPathError(
      `Can only dispatch to your own direct agents; no cross-level or upward paths: ${child}`,
    );
  }
  const rest = child.slice(prefix.length);
  if (!rest || rest.includes("/")) {
    throw new AgentPathError(`Can only dispatch to your own direct agents; cross-level paths are not allowed: ${child}`);
  }
  return rest;
}
