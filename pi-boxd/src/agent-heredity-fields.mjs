// heredity frontmatter 字段的解析与校验（遗传提示词，票 #89）。
// 从 agents.mjs 拆出（票 #484），职责一句话：Agent 定义 heredity 字段的解析与校验。
// 注意与 heredity.mjs（会话提示词链的构建/渲染）区分：这里只管定义文件里的字段形态。

/** 解析 frontmatter 里的 heredity 字段（遗传提示词，票 #89）。
 *  落盘格式是 JSON 数组（serializeAgentDef 保证），条目可含逗号/引号也能往返；
 *  同时兼容手写的裸数组写法（`heredity: [约定A, 约定B]`，按逗号分隔、去首尾引号）。
 *  加载路径宽松：形态非法（非 `[...]`、JSON 与裸写法都解不出）→ null，跳过该层不阻断会话（AC-7）；
 *  严格校验在保存路径 normalizeHeredity（AC-2）。 */
export function parseHeredityField(raw) {
  if (raw === undefined || raw === null) return null;
  const text = String(raw).trim();
  if (!text.startsWith("[") || !text.endsWith("]")) return null;
  try {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed)) return parsed.map((item) => String(item));
  } catch {
    // 判据：JSON.parse 抛错 = 手写裸数组形态（`[约定A, 约定B]`），属预期合法输入，
    // 不是 Bug：落到下面按逗号分隔的兼容分支。
  }
  const inner = text.slice(1, -1).trim();
  if (!inner) return [];
  return inner
    .split(",")
    .map((item) => item.trim().replace(/^"(.*)"$/, "$1"))
    .filter(Boolean);
}

/** 校验并规范化 heredity 取值（保存路径，AC-2）：
 *  - undefined = 未传（调用方据此保留旧值，见 saveAgentFile / saveAssistantFile）；
 *  - null = 清空；
 *  - 数组：逐项 trim，出现非字符串或空项 → 报错；全空数组 = 清空（返回 null）。
 *  系统级配置的保存也走这里，两边规则一致。 */
export function normalizeHeredity(value) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (!Array.isArray(value)) {
    throw new Error("heredity must be an array of short strings, e.g. heredity: [rule A, rule B]");
  }
  const out = [];
  for (const item of value) {
    if (typeof item !== "string") throw new Error("heredity entries must be short strings");
    const text = item.trim();
    if (!text) throw new Error("heredity entry must not be empty");
    out.push(text);
  }
  return out.length > 0 ? out : null;
}