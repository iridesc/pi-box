// 自动压缩配置（票 #111 / spec #109，区间口径票 #113；默认开启票 #530）。从 agents.mjs 拆出（票 #484），
// 职责一句话：Agent 定义上自动压缩配置的解析、校验与 token 换算。
// frontmatter 字段（四个，均为可选；未声明 = 默认 开启 / 90 / 80 / 30，票 #530 起默认开）：
//   autoCompaction: true|false   自动压缩开关（durable settings.compaction.enabled）
//   compactionThreshold: 90      压缩阈值（%）：上下文占用超过窗口的这个百分比就阻塞压缩
//   backgroundCompactionStart: 80 后台压缩起点（%）：占用到这个百分比时在后台提前压（0 或 ≥ 阈值 = 不启用后台压缩）
//   compactionKeepRatio: 30      压缩保留比例（%）：摘要后原样保留的最近上下文占**窗口**的百分比
import { models } from "./model.mjs";

export const DEFAULT_COMPACTION = Object.freeze({
  enabled: true,
  threshold: 90,
  backgroundStart: 80,
  keepRatio: 30,
});

/** 自动压缩百分比的**唯一**合法区间：整数 1~99（不含 0 与 100 两个端点）。
 *  保存路径（normalizeCompaction / normalizeCompactionInput）、解析路径（parseCompactionPercent）、
 *  换算层（resolveCompactionSettings）共用同一口径（票 #113 返工 F-1：两层口径必须一致，
 *  否则「存得进、读不回」：端点落盘后被解析层静默丢弃，下一次保存还会把它从文件抹掉）。
 *  端点为什么非法（没有合法的 token 换算语义）：
 *  - 0：语义退化（阈值 0 = 一有上下文就压；起点 0 = 后台压缩永不启用；保留 0 = 压完什么都不留）
 *  - 100：阈值 100 = reserveTokens 0（不留回答余量）；保留比例 100 = 压完仍留满窗口（压了等于没压）；
 *  - >100 / 负数：换算出的 token 数为负，durable 会以 RangeError 拒绝
 *  三层只在「遇到非法值怎么办」上不同（保存路径明确拒绝 / 手写文件解析宽松回落默认值 / 换算层抛 RangeError），
 *  不是「什么算合法」不同。 */
export const COMPACTION_PERCENT_RANGE = Object.freeze({ min: 1, max: 99 });

/** 解析 frontmatter 里的一个百分比字段（加载路径，宽松）：
 *  - 未声明 / 空白 → 默认值；
 *  - 合法整数 1~99（COMPACTION_PERCENT_RANGE）→ 该值；
 *  - 其它（0 / 100 / 越界 / 小数 / 非数字）→ 回落默认值（不让一个手写笔误让整个 Agent 配置失效）。
 *  注：保存路径不接受这些值（normalizeCompaction / normalizeCompactionInput 明确拒绝），
 *  所以「保存成功」与「解析读回」对同一份文件永远一致（票 #113 AC-4）。 */
function parseCompactionPercent(raw, fallback) {
  if (raw === undefined || raw === null) return fallback;
  const text = String(raw).trim();
  if (!text) return fallback;
  if (!/^[+-]?\d+$/.test(text)) return fallback;
  const value = Number.parseInt(text, 10);
  if (!Number.isSafeInteger(value)) return fallback;
  if (value < COMPACTION_PERCENT_RANGE.min || value > COMPACTION_PERCENT_RANGE.max) return fallback;
  return value;
}

/** 解析 frontmatter 里自动压缩相关的四个字段（AC-1）。
 *  只读当前文件声明的值；「未声明时 = 开启、阈值 90、起点 80、保留 30」的默认语义由
 *  normalizeCompaction / resolveCompactionSettings 统一补齐（未设置字段不落盘，AC-2 / AC-5）。
 *  内部导出：仅供 agent-def-markdown.mjs 的 parseAgentDef 复用，不经 agents.mjs 对外。 */
export function parseCompactionFields(fm) {
  const out = {};
  if (fm.autoCompaction !== undefined) {
    const raw = String(fm.autoCompaction).trim();
    if (/^(true|1|yes|on)$/i.test(raw)) out.enabled = true;
    else if (/^(false|0|no|off)$/i.test(raw)) out.enabled = false;
    // 其它写法视为未声明（宽松加载，不阻断会话）。
  }
  if (fm.compactionThreshold !== undefined) {
    const value = parseCompactionPercent(fm.compactionThreshold, undefined);
    if (value !== undefined) out.threshold = value;
  }
  if (fm.backgroundCompactionStart !== undefined) {
    const value = parseCompactionPercent(fm.backgroundCompactionStart, undefined);
    if (value !== undefined) out.backgroundStart = value;
  }
  if (fm.compactionKeepRatio !== undefined) {
    const value = parseCompactionPercent(fm.compactionKeepRatio, undefined);
    if (value !== undefined) out.keepRatio = value;
  }
  return out;
}

const COMPACTION_PERCENT_KEYS = Object.freeze(["threshold", "backgroundStart", "keepRatio"]);

/** 把一个百分比入参转成整数（或抛错）。
 *  - number：必须是整数；
 *  - 非空字符串：只接受纯十进制整数写法（/^[+-]?\d+$/），"" / " " / "0x10" / "1e2" 一律拒绝（票 #113 F-2：
 *    Number("") === 0、Number("0x10") === 16 会把非法输入悄悄变成合法数字）；
 *  - 其它类型（布尔、对象、数组、NaN…）→ 拒绝。
 *  区间必须落在 COMPACTION_PERCENT_RANGE（1~99）：保存层与解析层/换算层同一口径。 */
function parsePercentInput(key, raw) {
  let number;
  if (typeof raw === "number") {
    number = raw;
  } else if (typeof raw === "string" && /^[+-]?\d+$/.test(raw.trim())) {
    number = Number(raw.trim());
  } else {
    number = NaN;
  }
  if (!Number.isSafeInteger(number) || number < COMPACTION_PERCENT_RANGE.min || number > COMPACTION_PERCENT_RANGE.max) {
    throw new Error(
      `compaction.${key} must be an integer between ${COMPACTION_PERCENT_RANGE.min} and ${COMPACTION_PERCENT_RANGE.max} (percent), got: ${JSON.stringify(raw)}`
    );
  }
  return number;
}

/** 校验并规范化路由层（POST /api/agents、/api/assistant）提交的自动压缩配置（票 #113 AC-1）。
 *  - undefined / null = 未传（调用方据此保留文件里已有的值，AC-3 的旧客户端兼容）；
 *  - 对象 = 逐字段校验：enabled 必须是布尔；三个百分比必须是 1~99 的整数（COMPACTION_PERCENT_RANGE，
 *    与解析层/换算层同一口径；0 / 100 端点没有合法换算语义 → 拒绝并在错误正文写明合法区间 1~99）；
 *    其它键 / 非对象 → 报错；
 *  - 只返回明确给出的字段（未给出的字段不出现 → 落盘时与文件里已有的值合并，AC-3 的「改一个不影响其它」）；
 *  - 不补默认值：默认语义（开启 / 90 / 80 / 30，票 #530）由 DEFAULT_COMPACTION 与换算时补齐。 */
export function normalizeCompactionInput(value) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error("compaction must be an object like { enabled: true, threshold: 90, backgroundStart: 80, keepRatio: 30 } (or omit to leave unset)");
  }
  const out = {};
  for (const key of Object.keys(value)) {
    if (key === "enabled") {
      if (typeof value.enabled !== "boolean") {
        throw new Error(`compaction.enabled must be a boolean (true / false), got: ${JSON.stringify(value.enabled)}`);
      }
      out.enabled = value.enabled;
      continue;
    }
    if (COMPACTION_PERCENT_KEYS.includes(key)) {
      const raw = value[key];
      if (raw === undefined || raw === null) continue;
      out[key] = parsePercentInput(key, raw);
      continue;
    }
    throw new Error(`compaction has unknown field: ${key} (valid fields: enabled / threshold / backgroundStart / keepRatio)`);
  }
  return out;
}

/** 校验并规范化自动压缩配置（保存路径，AC-4 的「明确拒绝」）。
 *  - undefined / null = 未传（调用方据此保留文件里已有的值，见 saveAgentFile / saveAssistantFile）；
 *  - 对象 = 逐字段校验：enabled 必须是布尔；三个百分比必须是整数；其它键 / 非对象 → 报错；
 *  - 只返回明确给出的字段（未给出的字段不出现，也不落盘）。
 *  百分比区间 = COMPACTION_PERCENT_RANGE（整数 1~99）：与解析层（parseCompactionPercent）、
 *  换算层（resolveCompactionSettings）同一口径，端点 0 / 100 一律拒绝（票 #113 返工 F-1）。
 *  这里不补默认值：默认语义由 resolveCompactionSettings 在换算时补齐。 */
export function normalizeCompaction(value) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error("compaction must be an object like { enabled: true, threshold: 90, backgroundStart: 80, keepRatio: 30 } (or omit to leave unset)");
  }
  const out = {};
  for (const key of Object.keys(value)) {
    if (key === "enabled") {
      if (typeof value.enabled !== "boolean") {
        throw new Error(`compaction.enabled must be a boolean (true / false), got: ${JSON.stringify(value.enabled)}`);
      }
      out.enabled = value.enabled;
      continue;
    }
    if (COMPACTION_PERCENT_KEYS.includes(key)) {
      const raw = value[key];
      if (raw === undefined || raw === null) continue;
      out[key] = parsePercentInput(key, raw);
      continue;
    }
    throw new Error(`compaction has unknown field: ${key} (valid fields: enabled / threshold / backgroundStart / keepRatio)`);
  }
  return out;
}

/** 路由层 PUT 语义的合并（票 #113 AC-3）：部分更新不抹掉文件里已有的其它压缩字段。
 *  - patch 为 undefined / null → 原样返回（未传压缩字段 = 保留现有配置）；
 *  - 否则 = { ...existing, ...patch }（patch 里明确给出的字段覆盖，其它字段沿用现有值）。 */
function mergeCompactionForSave(existing, patch) {
  if (patch === undefined || patch === null) return existing ?? null;
  const base = existing && typeof existing === "object" && !Array.isArray(existing) ? existing : {};
  return { ...base, ...patch };
}

/** 取 def 上的自动压缩配置（def 可以是 parseAgentDef / loadAgentDef / loadAssistant 的结果）。
 *  两种形态：`{ compaction: { enabled, threshold, backgroundStart, keepRatio } }`（解析结果），
 *  或 frontmatter 字段名直接平铺在 def 上（手写/外部调用）。
 *  - 未声明的字段（undefined / null）才用默认值；
 *  - 明确给出的非法值原样透传，由 resolveCompactionSettings 抛 RangeError（不静默回落）。 */
function compactionOf(def) {
  const source = def?.compaction && typeof def.compaction === "object" ? def.compaction : def ?? {};
  const pick = (...keys) => {
    for (const key of keys) {
      const value = source?.[key];
      if (value !== undefined && value !== null) return value;
    }
    return undefined;
  };
  const percent = (...keys) => {
    const value = pick(...keys);
    if (value !== undefined) return value;
    // 默认值键名与 frontmatter 字段名不同：按先到先得的第一把键反推。
    const name = keys[0];
    return name === "threshold" ? DEFAULT_COMPACTION.threshold
      : name === "backgroundStart" ? DEFAULT_COMPACTION.backgroundStart
      : DEFAULT_COMPACTION.keepRatio;
  };
  const enabled = pick("enabled");
  return {
    enabled: typeof enabled === "boolean" ? enabled : DEFAULT_COMPACTION.enabled,
    threshold: percent("threshold", "compactionThreshold"),
    backgroundStart: percent("backgroundStart", "backgroundCompactionStart"),
    keepRatio: percent("keepRatio", "compactionKeepRatio"),
  };
}

/** 百分比 → durable 的 CompactionPolicy（AC-3，按人类决策 A 修正符号）。
 *  W = contextWindow（该会话当前模型的窗口大小，单位 token）：
 *    reserveTokens      = round(W × (1 − 阈值%))            —— 留给回答的空档；生成阻塞在 contextWindow − reserveTokens 以上
 *    keepRecentTokens   = round(W × 保留比例%)              —— 摘要后原样保留的最近上下文，基数是窗口（不是 reserveTokens）
 *    backgroundTokens   = max(0, round(W × (1 − 起点%)) − reserveTokens)
 *                         —— 后台压缩提前量：后台起点 = blocking − backgroundTokens = 窗口×起点%；
 *                            起点 ≥ 阈值时该值 ≤ 0，按 0 处理（durable 契约：0 = 该会话禁用后台压缩）
 *  显式禁用（enabled=false，只有显式声明才会是 false——默认已是开）时返回 null；
 *  配置非法（百分比越界、contextWindow 非正整数）直接抛 RangeError，不静默回落。
 *  纯函数：不读文件、不碰运行时。 */
export function resolveCompactionSettings(def, contextWindow) {
  const config = compactionOf(def);
  if (!config.enabled) return null;
  if (!(Number.isSafeInteger(contextWindow) && contextWindow > 0)) {
    throw new RangeError(`contextWindow must be a positive integer (token count), got: ${JSON.stringify(contextWindow)}`);
  }
  for (const [key, value] of [["threshold", config.threshold], ["backgroundStart", config.backgroundStart], ["keepRatio", config.keepRatio]]) {
    if (!Number.isInteger(value) || value < COMPACTION_PERCENT_RANGE.min || value > COMPACTION_PERCENT_RANGE.max) {
      throw new RangeError(`compaction.${key} must be an integer between ${COMPACTION_PERCENT_RANGE.min} and ${COMPACTION_PERCENT_RANGE.max} (percent), got: ${JSON.stringify(value)}`);
    }
  }
  const reserveTokens = Math.round(contextWindow * (1 - config.threshold / 100));
  const keepRecentTokens = Math.round(contextWindow * (config.keepRatio / 100));
  const backgroundTokens = Math.max(0, Math.round(contextWindow * (1 - config.backgroundStart / 100)) - reserveTokens);
  return { enabled: true, reserveTokens, keepRecentTokens, backgroundTokens };
}

/** 模型引用（{ provider, modelId }）→ contextWindow（token 数）。
 *  引用缺失 / 格式不对 / 模型未注册 / contextWindow 非正数 → 返回 null（调用方据此不写压缩配置，不阻断会话）。 */
export function contextWindowOfModel(ref) {
  if (!ref || typeof ref !== "object") return null;
  if (!ref.provider || !ref.modelId) return null;
  let model;
  try {
    model = models.getModel(ref.provider, ref.modelId);
  } catch {
    return null;
  }
  const window = model?.contextWindow;
  return Number.isSafeInteger(window) && window > 0 ? window : null;
}

/** 会话的自动压缩配置（票 #112 接线，父 spec #109；默认开启票 #530）。
 *  把 Agent 定义上的百分比配置按该会话「当前模型的 contextWindow」换算成 durable 的 CompactionPolicy，
 *  供 configure 写入 per-conversation compaction：
 *  - 定义显式禁用（autoCompaction: false，票 #530 AC-4）→ 返回 { enabled: false }：durable 的
 *    compactionPolicy 里会话级 enabled:false 会压过全局开关（全局默认已开，返回 null = 不传
 *    compaction = 继承全局开，关不掉，所以必须显式写会话级 enabled:false）；
 *  - 定义未声明（默认开启）或显式启用但模型窗口未知（模型未注册等）→ 窗口未知时返回 null
 *    （不能换算：宁可保持现状，也不写错 token 数，更要避免 resolveCompactionSettings 的
 *    RangeError 把会话创建/同步整体打断）；
 *  - 定义里的百分比非法（手写越界，如 threshold: 0 / 100）→ resolveCompactionSettings 抛 RangeError，原样向上抛。
 *  纯函数（除读 models 的模型目录外不碰运行时）。 */
export function compactionForModel(def, modelRef) {
  if (compactionOf(def).enabled === false) return { enabled: false };
  const contextWindow = contextWindowOfModel(modelRef);
  if (contextWindow === null) return null;
  return resolveCompactionSettings(def, contextWindow);
}

/** 手动压缩「保留多少」的实际口径（票 #547，来源 #537 follow-up）。
 *  优先取会话压缩策略（AgentDoc.compaction，#112 已按窗口 × keepRatio 换算写入）里的
 *  keepRecentTokens —— 与 durable 手动压缩用的是同一份（compactionPolicy 字段级口径），
 *  手动与自动压缩不再出现「手动按 8k、自动按 30%」两套保留量。
 *  该值不可得（旧会话没写入 / 压缩字段缺失或非法）才回落环境变量
 *  PI_BOX_COMPACT_KEEP_TOKENS，再回落 8000 —— 与 harnessSettings 的全局兜底一致，
 *  即 durable 在会话级字段缺失时字段级回落到的那份。
 *  纯函数：env 可注入，便于测试两条兜底路径。 */
export function effectiveKeepRecentTokens(compaction, env = process.env) {
  const keep = compaction?.keepRecentTokens;
  if (Number.isSafeInteger(keep) && keep > 0) return keep;
  const value = Number(env.PI_BOX_COMPACT_KEEP_TOKENS ?? "");
  return Number.isInteger(value) && value > 0 ? value : 8000;
}

// 说明：mergeCompactionForSave 在拆分前就没有调用方（历史遗留），本票只做拆分、
// 不动行为，是否清理由后续票决定（见 issue #484 评论）。