// 模型供应商与平台设置（providers、models、settings 读写与连通性测试）（票 #481：从 routes.mjs 的 buildExtraRoutes 按职责搬出，条目代码原样保留）。

import { normalizeThinkingLevel } from "./agents.mjs";
import { syncAllConfig } from "./harness.mjs";
import { dropSourceModelLimits, dropSourceModelThinkingLevels, enabledModelIds, isThinkingLevel, loadConfig, mergeSourceModelLimits, mergeSourceModelThinkingLevels, normalizeModelGroups, readBody, saveConfig } from "./io.mjs";
import { modelGateOf } from "./model-gate-handle.mjs";
import { limitGainedKeys } from "./model-gate.mjs";
import { currentModel, models, refreshProvider, testCustomProviderConnection, testProviderConnection } from "./model.mjs";
import { CUSTOM_API_LIST, PROVIDER_LIST, apiKeyEnvName, isBuiltinProvider, validateSourceEntry } from "./providers.mjs";
import { getProviderModelCatalog } from "./model-catalog-online.mjs";
import { getCustomProviderCatalog } from "./model-catalog-custom.mjs";
import { maxRetriesFromConfig, parseMaxRetries } from "./retry-backoff.mjs";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";

export function settingsRoutes({harness, context}) {
  return {
    // 来源目录（内置来源全部 + 已保存的自建来源）
    "/api/providers": {
      method: "GET",
      async handler(_req, res) {
        const cfg = await loadConfig();
        const custom = Object.keys(cfg.providers ?? {})
          .filter((id) => !isBuiltinProvider(id))
          .map((id) => {
            const entry = cfg.providers[id];
            return {
              id,
              name: entry.name || id,
              defaultModel: entry.models?.[0]?.id ?? "",
              defaultBaseUrl: entry.baseUrl,
              custom: true,
              api: entry.api,
            };
          });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ providers: [...PROVIDER_LIST, ...custom] }));
      },
    },
    // 某个来源的模型目录：内置来源取 SDK 目录，自建来源返回已定义的模型 id；
    // 自建来源带 online:true 时在线获取候选 id（票 #805，只补候选不写配置）。
    "/api/models": {
      method: "POST",
      async handler(req, res) {
        const { provider, force, online, baseUrl, apiKey, api } = await readBody(req);
        if (!isBuiltinProvider(provider)) {
          const cfg = await loadConfig();
          const entry = cfg.providers?.[provider];
          // 票 #805：表单当前值（baseUrl/apiKey/api）可直接携带，不必先保存来源。
          if (online === true) {
            const result = await getCustomProviderCatalog(provider, {
              saved: entry,
              form: { baseUrl, apiKey, api },
            });
            if (!result.ok) {
              res.writeHead(400, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ error: result.error, reason: result.reason }));
              return;
            }
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify(result));
            return;
          }
          if (!entry) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: `Unknown provider: ${provider}` }));
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ provider, models: (entry.models ?? []).map((m) => m.id), source: "source" }));
          return;
        }
        // 票 #804：在线目录 + SDK 内建目录合并（在线不可达时静默回退内建，
        // AC-3）；force=true 跳过缓存窗口强制刷新（AC-6）。本接口只读目录、
        // 从不写配置：勾选（enabledModels）与默认模型不随目录变动（AC-7/AC-8）。
        const cfg = await loadConfig();
        const catalog = await getProviderModelCatalog(provider, { force: force === true });
        const modelIds = catalog.entries.map((m) => m.id);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          provider,
          // 旧字段保持为模型 id 列表（既有前端据此渲染候选）。
          models: modelIds,
          // 完整候选条目：能力位 + 来源标识（AC-1 / AC-9）。
          entries: catalog.entries,
          source: "provider-catalog",
          online: catalog.online,
          // AC-7：已勾选但目录中已无此项 → 标记给界面；配置里的勾选状态保留。
          missingEnabled: enabledModelIds(cfg, provider).filter((id) => !modelIds.includes(id)),
        }));
      },
    },
    // 用当前表单或已保存凭证发一个最小真实请求（内置来源与自建来源分流）。
    "/api/settings/test": {
      method: "POST",
      async handler(req, res) {
        const input = await readBody(req);
        const cfg = await loadConfig();
        try {
          let result;
          if (!isBuiltinProvider(input.provider)) {
            // 自建来源：API Key 可空，直接用表单值测（未保存也能测）。
            result = await testCustomProviderConnection({ ...input, id: input.provider });
          } else {
            const saved = cfg.providers?.[input.provider] ?? {};
            result = await testProviderConnection({ ...saved, ...input, apiKey: input.apiKey || saved.apiKey });
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
        } catch (error) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: error.message }));
        }
      },
    },
    // 模型设置：GET 读全部来源；POST 保存一个来源（新建或更新）。
    "/api/settings": {
      methods: ["GET", "POST"],
      async handler(req, res) {
        const cfg = await loadConfig();
        if (req.method === "GET") {
          const sources = Object.entries(cfg.providers ?? {}).map(([id, value]) => ({
            id,
            name: value.name || "",
            builtin: isBuiltinProvider(id),
            baseUrl: value.baseUrl ?? "",
            api: value.api ?? "",
            hasKey: !!value.apiKey,
            keyFromEnv: apiKeyEnvName(value.apiKey),
            models: (value.models ?? []).map((m) => {
              // 票 #307 AC-6：可用等级列表——优先运行时模型对象（带 thinkingLevelMap），
              // 未加载时按配置能力位（reasoning）推导。
              let runtimeModel = null;
              try { runtimeModel = models.getModel(id, m.id); } catch { runtimeModel = null; }
              return {
                id: m.id, name: m.name ?? "", reasoning: !!m.reasoning,
                input: m.input ?? ["text"], contextWindow: m.contextWindow, maxTokens: m.maxTokens,
                // 票 #307 AC-1/AC-6：该模型的默认思考等级（未配置 → null）+ 可用等级。
                thinkingLevel: isThinkingLevel(m.thinkingLevel) ? m.thinkingLevel : null,
                supportedThinkingLevels: getSupportedThinkingLevels(runtimeModel ?? { reasoning: !!m.reasoning }),
              };
            }),
            enabledModels: enabledModelIds(cfg, id),
            // retry（票 #205 AC-2/AC-4）：读回当前生效的额外重试次数；
            // 未配置/非法值按缺省 8（maxRetriesFromConfig 口径，0 按 0）。
            retry: { maxRetries: maxRetriesFromConfig(cfg, id) },
          }));
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            version: cfg.version ?? 4,
            defaultModel: cfg.defaultModel ?? null,
            currentModel,
            sources,
            catalog: PROVIDER_LIST,
            apis: CUSTOM_API_LIST,
            // 票 #210：并发上限配置 + 每个已配上限模型的实时占用/排队数（闸门账本）。
            modelLimits: cfg.modelLimits ?? {},
            // 票 #307：内置来源启用模型的默认思考等级表（与 modelLimits 同形）。
            modelThinkingLevels: cfg.modelThinkingLevels ?? {},
            // 模型组（票 #666 AC-4）：当前组列表（有序，顺序即优先级）。
            modelGroups: cfg.modelGroups ?? [],
            gateStats: Object.fromEntries(Object.keys(cfg.modelLimits ?? {}).map((key) => {
              const snap = modelGateOf(harness)?.gate?.snapshot?.(key);
              return [key, { holders: snap?.holders?.length ?? 0, queued: snap?.queued?.length ?? 0 }];
            })),
          }));
          return;
        }
        const input = await readBody(req);
        const id = String(input.id ?? input.provider ?? "").trim();
        const old = await loadConfig();
        // 模型组（票 #666 AC-4）：带 modelGroups 即保存整份组列表（新增 / 改名 /
        // 调序 / 删组 / 增删成员）；非法项归一化丢弃（与 modelLimits 同口径，AC-3）。
        // 保存即生效：配置每次请求现读，syncAllConfig 把新解析值刷进已有会话。
        if (input.modelGroups !== undefined) {
          const next = { ...old, modelGroups: normalizeModelGroups(input.modelGroups, old.providers) };
          await saveConfig(next);
          await syncAllConfig(harness);
          res.writeHead(200, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ ok: true, modelGroups: next.modelGroups }));
        }
        const existing = old.providers?.[id] ?? null;
        // 思考等级（票 #307 AC-1）：严格校验——非法值返回 400 并列出合法取值；
        // 空 / 未传 = 未设置（合法）。models[] 条目与 modelThinkingLevels 表都验。
        try {
          for (const m of Array.isArray(input.models) ? input.models : []) {
            if (m && typeof m === "object") normalizeThinkingLevel(m.thinkingLevel ?? null);
          }
          for (const value of Object.values(input.modelThinkingLevels ?? {})) {
            normalizeThinkingLevel(value ?? null);
          }
        } catch (error) {
          res.writeHead(400, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: error.message }));
        }
        // retry（票 #205 AC-1/AC-3）：严格校验——非法（负数/小数/非数字/>100）
        // 返回 400 并说明原因；未传 retry（旧客户端）保留已有配置不抹掉。
        let retryInput;
        if (input.retry !== undefined && input.retry !== null) {
          if (typeof input.retry !== "object" || Array.isArray(input.retry)) {
            res.writeHead(400, { "Content-Type": "application/json" });
            return res.end(JSON.stringify({ error: `providers.${id}.retry is invalid: expected an object, got ${typeof input.retry}` }));
          }
          retryInput = { ...input.retry };
          if (retryInput.maxRetries !== undefined) {
            try {
              retryInput.maxRetries = parseMaxRetries(retryInput.maxRetries, id);
            } catch (error) {
              res.writeHead(400, { "Content-Type": "application/json" });
              return res.end(JSON.stringify({ error: error.message }));
            }
          }
        }
        let entry;
        try {
          entry = validateSourceEntry(id, input, { existing: existing ? { ...existing, id } : null });
        } catch (error) {
          res.writeHead(400, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: error.message }));
        }
        // 掩码星号 / 空值 = 保留已存 key（前端不回显明文）。
        if (input.apiKey === undefined || input.apiKey === null || input.apiKey === "" || /^\*+$/.test(input.apiKey)) {
          entry.apiKey = existing?.apiKey ?? "";
        }
        // retry（票 #205）：传了就合并写入（合法值已校验），没传保留已有配置。
        if (retryInput !== undefined) {
          entry.retry = { ...(existing?.retry ?? {}), ...retryInput };
          if (Object.keys(entry.retry).length === 0) delete entry.retry;
        }
        // 该来源最终可见的模型列表：自建来源存 models[] 定义，内置来源不存
        // （normalizeSourceEntry 给内置条目补 models:[] 空数组）→ 用 enabledModels。
        // 判据：不能用 `entry.models?.map(...) ?? entry.enabledModels` 回落——
        // 空数组不是 nullish，?? 不回落，第二次保存时可见列表会被误判为空，
        // 把该来源的 modelLimits / modelThinkingLevels 既有条目清空（#307 返工）。
        const modelIds = entry.models?.length
          ? entry.models.map((m) => m.id)
          : (entry.enabledModels ?? []);
        const next = {
          version: 4,
          defaultModel: old.defaultModel ?? null,
          providers: { ...(old.providers ?? {}), [id]: entry },
          // 并发上限（票 #210）：按该来源最终可见的模型合并——合法新值写入，
          // 非法/空值不写（=不限），被移除模型的旧条目自动消失。
          modelLimits: mergeSourceModelLimits(
            old.modelLimits,
            id,
            modelIds,
            input.modelLimits,
          ),
          // 思考等级默认（票 #307）：与 modelLimits 同形合并；
          // 保存后 syncAllConfig 会把新解析值刷进已有会话（AC-5）。
          modelThinkingLevels: mergeSourceModelThinkingLevels(
            old.modelThinkingLevels,
            id,
            modelIds,
            input.modelThinkingLevels,
          ),
          // 模型组（票 #666 AC-2）：保存来源不抹掉组列表。
          modelGroups: old.modelGroups ?? [],
        };
        // 设为全局默认：模型优先取表单指定，其次该来源第一个可用模型。
        if (input.setDefault) {
          const modelId = String(input.defaultModelId ?? entry.enabledModels?.[0] ?? entry.models?.[0]?.id ?? "");
          if (modelId) next.defaultModel = { provider: id, modelId };
        }
        await saveConfig(next);
        // 票 #218：运行期把并发上限从「未配置」新增为 N 时，已开跑的会话在旧口径下
        // acquire(limit=null) 没有建组记账（AC-9）—— 不补记的话 gateStats 占用不含它们，
        // 新会话会被放行到超过新上限。这里把它们的活跃运行补记入账本（不抢占，只记账）。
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
        // 按各项目/agent 定义重新解析，而不是把所有会话粗暴覆盖成全局模型。
        await syncAllConfig(harness);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          ok: true, hasKey: newHasKey, id,
          models: modelIds,
          baseUrl: entry.baseUrl,
          defaultModel: next.defaultModel, effectiveProvider: currentModel.provider,
        }));
      },
    },
    // 设置全局默认模型（唯一入口）。
    "/api/settings/default": {
      method: "POST",
      async handler(req, res) {
        const { provider, modelId } = await readBody(req);
        const old = await loadConfig();
        if (!old.providers?.[provider]) {
          res.writeHead(400, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: `Provider not configured: ${provider}` }));
        }
        const next = { ...old, defaultModel: modelId ? { provider, modelId: String(modelId) } : null };
        await saveConfig(next);
        await refreshProvider();
        await syncAllConfig(harness);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, defaultModel: next.defaultModel, effectiveProvider: currentModel.provider }));
      },
    },
    // 删除某个来源的已保存配置（API Key、模型定义等），不影响其他来源。
    "/api/settings/delete": {
      method: "POST",
      async handler(req, res) {
        const { provider } = await readBody(req);
        const old = await loadConfig();
        if (!old.providers?.[provider]) {
          res.writeHead(404, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: `Provider was never configured: ${provider}` }));
        }
        const next = { ...old, providers: { ...(old.providers ?? {}) } };
        delete next.providers[provider];
        if (next.defaultModel?.provider === provider) next.defaultModel = null;
        // 票 #210 AC-5：删除来源后，它的并发上限配置不残留。
        next.modelLimits = dropSourceModelLimits(old.modelLimits, provider);
        // 票 #307：删除来源后，它的思考等级默认也不残留。
        next.modelThinkingLevels = dropSourceModelThinkingLevels(old.modelThinkingLevels, provider);
        await saveConfig(next);
        await refreshProvider();
        await syncAllConfig(harness);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, provider, defaultModel: next.defaultModel }));
      },
    },
  };
}
