// 系统配置与系统信息 MCP 工具的实现（票 #591）：get_settings / save_settings / get_system。
//
// 与 HTTP 端点同口径但**不改端点文件**（AC-6）：这里复用端点同款底层模块
// （io.mjs 的 loadConfig/saveConfig/merge*、providers.mjs 的 validateSourceEntry、
// retry-backoff.mjs 的 parseMaxRetries 等），走同一条校验链；「同口径」由
// test/mcp-settings-tools.test.mjs 与端点输出逐字段对比来钉住，防止两边漂移。
//
// 脱敏纪律（AC-1 / AC-4）：
// - get_settings 只回 hasKey / keyFromEnv，任何情况下不输出 apiKey（明文或密文）；
// - MCP token 存 durable 文档（票 #528），不在 config.json，也不进这三个工具的返回。
import { readFile } from "node:fs/promises";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { normalizeThinkingLevel } from "./agents.mjs";
import { syncAllConfig } from "./harness.mjs";
import {
  enabledModelIds,
  isThinkingLevel,
  loadConfig,
  mergeSourceModelLimits,
  mergeSourceModelThinkingLevels,
  saveConfig,
} from "./io.mjs";
import { limitGainedKeys } from "./model-gate.mjs";
import { modelGateOf } from "./model-gate-handle.mjs";
import { currentModel, models, refreshProvider } from "./model.mjs";
import { DATA_DIR, PROJECTS_DIR } from "./paths.mjs";
import {
  CUSTOM_API_LIST,
  PROVIDER_LIST,
  apiKeyEnvName,
  isBuiltinProvider,
  validateSourceEntry,
} from "./providers.mjs";
import { maxRetriesFromConfig, parseMaxRetries } from "./retry-backoff.mjs";
import { USER_SKILLS_DIR } from "./skills.mjs";

// 版本读取与 routes-system.mjs 的同名私有函数同口径；不导出复用是为了不改
// 端点文件（AC-6），口径一致性由测试对比钉住。
const PACKAGE_JSON_URL = new URL("../package.json", import.meta.url);

async function readPackageVersion() {
  try {
    const pkg = JSON.parse(await readFile(PACKAGE_JSON_URL, "utf8"));
    return pkg.version || "unknown";
  } catch {
    // 契约要求（票 #541）：package.json 读不到时回 "unknown"，不抛错。
    return "unknown";
  }
}

/** get_settings：与 GET /api/settings 同口径的脱敏快照（AC-1）。 */
export async function getSettingsSummary({ harness = null } = {}) {
  const cfg = await loadConfig();
  const sources = Object.entries(cfg.providers ?? {}).map(([id, value]) => ({
    id,
    name: value.name || "",
    builtin: isBuiltinProvider(id),
    baseUrl: value.baseUrl ?? "",
    api: value.api ?? "",
    hasKey: !!value.apiKey,
    keyFromEnv: apiKeyEnvName(value.apiKey),
    models: (value.models ?? []).map((m) => {
      // 与端点同口径：优先运行时模型对象（带 thinkingLevelMap），未加载时按配置能力位推导。
      let runtimeModel = null;
      try { runtimeModel = models.getModel(id, m.id); } catch { runtimeModel = null; }
      return {
        id: m.id, name: m.name ?? "", reasoning: !!m.reasoning,
        input: m.input ?? ["text"], contextWindow: m.contextWindow, maxTokens: m.maxTokens,
        thinkingLevel: isThinkingLevel(m.thinkingLevel) ? m.thinkingLevel : null,
        supportedThinkingLevels: getSupportedThinkingLevels(runtimeModel ?? { reasoning: !!m.reasoning }),
      };
    }),
    enabledModels: enabledModelIds(cfg, id),
    retry: { maxRetries: maxRetriesFromConfig(cfg, id) },
  }));
  return {
    version: cfg.version ?? 4,
    defaultModel: cfg.defaultModel ?? null,
    currentModel,
    sources,
    catalog: PROVIDER_LIST,
    apis: CUSTOM_API_LIST,
    modelLimits: cfg.modelLimits ?? {},
    modelThinkingLevels: cfg.modelThinkingLevels ?? {},
    // 与端点同口径：模型组列表（票 #666 AC-4）。
    modelGroups: cfg.modelGroups ?? [],
    gateStats: Object.fromEntries(Object.keys(cfg.modelLimits ?? {}).map((key) => {
      const snap = modelGateOf(harness)?.gate?.snapshot?.(key);
      return [key, { holders: snap?.holders?.length ?? 0, queued: snap?.queued?.length ?? 0 }];
    })),
  };
}

/** save_settings：与 POST /api/settings 同一条校验链保存一个来源（AC-2）。
 *  apiKey 传 `***` 或空 = 保留已存值（与页面同口径）；校验失败抛错，
 *  由 executePiBoxTool 转成 isError（消息文案与端点 400 的 error 同源）。 */
export async function saveSettingsSource(harness, context, { id, fields }) {
  const cleanId = String(id ?? "").trim();
  if (!cleanId) throw new Error("id is required");
  if (fields === null || typeof fields !== "object" || Array.isArray(fields)) {
    throw new Error("fields is required (object)");
  }
  const old = await loadConfig();
  const existing = old.providers?.[cleanId] ?? null;
  // 思考等级严格校验：非法值抛错并列出合法取值；空 / 未传 = 未设置（合法）。
  for (const m of Array.isArray(fields.models) ? fields.models : []) {
    if (m && typeof m === "object") normalizeThinkingLevel(m.thinkingLevel ?? null);
  }
  for (const value of Object.values(fields.modelThinkingLevels ?? {})) {
    normalizeThinkingLevel(value ?? null);
  }
  // retry 严格校验：未传保留已有配置不抹掉（与端点同口径）。
  let retryInput;
  if (fields.retry !== undefined && fields.retry !== null) {
    if (typeof fields.retry !== "object" || Array.isArray(fields.retry)) {
      throw new Error(`providers.${cleanId}.retry is invalid: expected an object, got ${typeof fields.retry}`);
    }
    retryInput = { ...fields.retry };
    if (retryInput.maxRetries !== undefined) {
      retryInput.maxRetries = parseMaxRetries(retryInput.maxRetries, cleanId);
    }
  }
  const entry = validateSourceEntry(cleanId, fields, { existing: existing ? { ...existing, id: cleanId } : null });
  // 掩码星号 / 空值 = 保留已存 key（前端不回显明文，MCP 侧同规则）。
  if (fields.apiKey === undefined || fields.apiKey === null || fields.apiKey === "" || /^\*+$/.test(fields.apiKey)) {
    entry.apiKey = existing?.apiKey ?? "";
  }
  if (retryInput !== undefined) {
    entry.retry = { ...(existing?.retry ?? {}), ...retryInput };
    if (Object.keys(entry.retry).length === 0) delete entry.retry;
  }
  // 与端点同口径：自建来源存 models[] 定义，内置来源用 enabledModels；
  // 不能用 ?? 回落——空数组不是 nullish（#307 返工的教训）。
  const modelIds = entry.models?.length
    ? entry.models.map((m) => m.id)
    : (entry.enabledModels ?? []);
  const next = {
    version: 4,
    defaultModel: old.defaultModel ?? null,
    providers: { ...(old.providers ?? {}), [cleanId]: entry },
    modelLimits: mergeSourceModelLimits(old.modelLimits, cleanId, modelIds, fields.modelLimits),
    modelThinkingLevels: mergeSourceModelThinkingLevels(old.modelThinkingLevels, cleanId, modelIds, fields.modelThinkingLevels),
    // 模型组（票 #666 AC-2）：保存来源不抹掉组列表。
    modelGroups: old.modelGroups ?? [],
  };
  if (fields.setDefault) {
    const modelId = String(fields.defaultModelId ?? entry.enabledModels?.[0] ?? entry.models?.[0]?.id ?? "");
    if (modelId) next.defaultModel = { provider: cleanId, modelId };
  }
  await saveConfig(next);
  // 与端点同口径：并发上限从「未配置」新增为 N 时，把已开跑会话补记入账本。
  const gained = limitGainedKeys(old.modelLimits, next.modelLimits);
  if (gained.length > 0) {
    const gate = modelGateOf(harness);
    try {
      await gate?.adoptActiveRuns?.(harness, context, gained);
    } catch (error) {
      console.error("[model-gate] 活跃运行补记入账本失败:", error?.message ?? error);
    }
  }
  const newHasKey = await refreshProvider();
  await syncAllConfig(harness);
  return {
    ok: true, hasKey: newHasKey, id: cleanId,
    models: modelIds,
    baseUrl: entry.baseUrl,
    defaultModel: next.defaultModel, effectiveProvider: currentModel.provider,
  };
}

/** get_system：与 GET /api/system 同口径的运行时信息，不含任何凭据（AC-3）。 */
export async function getSystemInfo() {
  const cfg = await loadConfig();
  const providers = PROVIDER_LIST.map((p) => ({
    id: p.id,
    label: p.name,
    configured: !!cfg.providers?.[p.id]?.apiKey,
  }));
  const sha = process.env.PI_BOX_GIT_SHA ?? "";
  const buildTime = process.env.PI_BOX_BUILD_TIME ?? "";
  return {
    container: {
      image: process.env.PI_BOX_IMAGE ?? "localhost/pi-box_pi:latest",
      hostname: process.env.HOSTNAME ?? "—",
      node: process.version,
      platform: `${process.platform}/${process.arch}`,
      uptimeSec: Math.floor(process.uptime()),
      tz: process.env.TZ ?? "UTC",
      commit: sha ? sha.slice(0, 7) : "unknown",
      buildTime: buildTime || "unknown",
      version: await readPackageVersion(),
    },
    paths: {
      workspace: PROJECTS_DIR,
      dataDir: DATA_DIR,
      userSkills: USER_SKILLS_DIR,
      mcp: "/home/agent/.pi/agent/mcp.json",
    },
    providers,
  };
}