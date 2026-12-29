import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { McpClient, McpSessionExpiredError, McpTimeoutError, StdioTransport, StreamableHttpTransport, mcpServerSummary, toLlmContent } from "@earendil-works/pi-mcp";

import { loadMcpConfig, loadMcpOutputConfig } from "./io.mjs";
import { applyMcpOutputLimit } from "./mcp-output.mjs";
import { PROJECTS_DIR } from "./paths.mjs";
import { setMcpToolsByServer, mcpToolEntry } from "./tool-catalog.mjs";
import { PI_BOX_MCP_TOOL_DEFINITIONS, createPiBoxToolCallers, executePiBoxTool } from "./mcp-server.mjs";
import { ConversationMeta } from "./conversation-meta.mjs";
import { logMcpCall } from "./mcp-audit.mjs";

const NAME_RE = /^[A-Za-z0-9_-]+$/;
const EXPOSURES = new Set(["codemode", "codemode-deferred", "deferred", "direct", "hidden"]);
const RETAINS = new Set(["head", "tail"]);

/** MCP 请求超时默认值（票 #553 AC-1）：从 60s 调大到 120s——浏览器类 MCP（真实浏览器
 *  自动化取数）单次调用可超过 60s，默认 60s 会让整轮取证失败。server 级 `timeout`（秒）可覆盖。 */
export const DEFAULT_MCP_TIMEOUT_SECONDS = 120;

/**
 * 校验一份 outputLimits（票 #466）：形状以 pi-durable 的 `outputLimits(tool)` 为准 ——
 * `{ maxBytes?, maxLines?, retain? }`（`retain` 只认 "head"/"tail"）。
 * 口径：**非法值报错**（与 exposure 校验一致，配置写错必须看得见），未识别的字段也报错（防手滑写错 key 后静默失效）。
 * 返回只含识别字段的新对象（不透传多余 key）。
 */
export function validateOutputLimits(value, what) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`outputLimits of MCP ${what} must be an object: ${JSON.stringify(value)}`);
  }
  const out = {};
  for (const [key, v] of Object.entries(value)) {
    if (key === "maxBytes" || key === "maxLines") {
      if (!Number.isInteger(v) || v <= 0) throw new Error(`outputLimits.${key} of MCP ${what} must be a positive integer: ${v}`);
      out[key] = v;
    } else if (key === "retain") {
      if (!RETAINS.has(v)) throw new Error(`outputLimits.retain of MCP ${what} only supports head/tail: ${v}`);
      out.retain = v;
    } else {
      throw new Error(`outputLimits of MCP ${what} has unknown field: ${key}`);
    }
  }
  return out;
}

function expandValue(value) {
  if (typeof value !== "string") return value;
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name) => process.env[name] ?? "");
}

function resolvedRecord(record = {}) {
  return Object.fromEntries(Object.entries(record).map(([key, value]) => [key, expandValue(value)]));
}

/** 保留标记（票 #506 AC-1）：url 写这个值的 server 是「pi-box 自己」，走进程内直连，
 *  不建 HTTP/stdio 连接、不校验 token，工具集与外部 /mcp 端点同源（AC-6）。
 *  它落在 validatePublicMcpConfig 的 url 分支里天然放行（非空字符串，与 command 互斥）。 */
export const INTERNAL_PI_BOX_URL = "internal://pi-box";

/** 该配置是否为 pi-box 内部 server（保留标记精确匹配；其它 internal:// 前缀仍按普通 url 处理）。 */
export function isInternalPiBoxServer(config) {
  return config?.url === INTERNAL_PI_BOX_URL;
}

/** 从调用会话的 meta 解析 caller 的 Agent 路径（票 #507 审计 caller）。
 *  会话降级/缺 meta/无会话身份 → null：审计信息缺失不打断调用（同 #507 AC-5 精神）。 */
async function internalCallerAgentPath(runtime, conversationId) {
  if (conversationId === undefined || conversationId === null) return null;
  try {
    // pi-durable 的 snapshot 只收数字会话 id（callers 里的会话 id 都是字符串形式）。
    const id = Number(conversationId);
    if (!Number.isSafeInteger(id)) return null;
    const meta = await runtime.harness.snapshot(ConversationMeta, id, runtime.context);
    return meta?.agentPath ?? null;
  } catch {
    return null;
  }
}

/** 内部直连的「客户端」：只实现 callTool / close，不经任何传输层。
 *  pi-box 运行时（harness）在 createHarness 里晚于 bridge 创建，所以延迟到
 *  工具执行时才解析并缓存 callers；工具定义本身是静态的，连接时即可用。 */
function internalPiBoxClient(getPiBoxRuntime) {
  let callers = null;
  let runtime = null;
  return {
    async callTool(name, args, opts) {
      if (callers === null) {
        runtime = getPiBoxRuntime?.();
        if (!runtime) throw new Error("Internal MCP server cannot resolve the pi-box runtime (bridge did not inject getPiBoxRuntime)");
        callers = createPiBoxToolCallers(runtime);
      }
      // 内部路径审计埋点（票 #507）：每次调用结束追加一行审计；
      // caller 身份 = 调用会话的 agentPath（opts.caller 由 durableTool 从 api.conversationId 透传）。
      const startedAt = Date.now();
      const result = await executePiBoxTool(callers, name, args);
      const ok = result.isError !== true;
      await logMcpCall({
        caller: { kind: "internal", agentPath: await internalCallerAgentPath(runtime, opts?.caller?.conversationId) },
        tool: name,
        ok,
        durationMs: Date.now() - startedAt,
        ...(ok ? {} : { error: result.content?.[0]?.text }),
      });
      return result;
    },
    async close() {},
  };
}

export function validatePublicMcpConfig(name, config) {
  if (!NAME_RE.test(name)) throw new Error(`MCP name may only contain letters, digits, '-', '_': ${name}`);
  if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error(`MCP "${name}" has invalid configuration`);
  const hasUrl = typeof config.url === "string" && config.url.length > 0;
  const hasCommand = typeof config.command === "string" && config.command.length > 0;
  if (hasUrl === hasCommand) throw new Error(`MCP "${name}" must configure exactly one of url or command`);
  const exposure = config.exposure ?? "codemode";
  if (!EXPOSURES.has(exposure)) throw new Error(`MCP "${name}" has invalid exposure: ${exposure}`);
  for (const [pattern, toolExposure] of Object.entries(config.toolExposure ?? {})) {
    if (!EXPOSURES.has(toolExposure)) throw new Error(`MCP "${name}" tool rule ${pattern} has invalid exposure: ${toolExposure}`);
  }
  // outputLimits（server 级）与 toolOutputLimits（per-tool 级，形状与 toolExposure 对齐：工具名或 * 模式 → limits）。
  const outputLimits = config.outputLimits === undefined
    ? undefined
    : validateOutputLimits(config.outputLimits, `"${name}"`);
  const toolOutputLimits = {};
  for (const [pattern, limits] of Object.entries(config.toolOutputLimits ?? {})) {
    toolOutputLimits[pattern] = validateOutputLimits(limits, `"${name}" tool ${pattern}`);
  }
  return {
    ...config,
    exposure,
    ...(outputLimits === undefined ? {} : { outputLimits }),
    ...(Object.keys(toolOutputLimits).length === 0 ? {} : { toolOutputLimits }),
  };
}

/** 传输对象工厂（可注入：测试用假传输，不必真连远程 MCP）。 */
export function transportFor(name, config) {
  if (config.url) {
    return new StreamableHttpTransport({
      url: expandValue(config.url),
      headers: resolvedRecord(config.headers),
      // 既有的 GET 流重连不动（AC-6 只涉及 stdio/stateless 语义，这里不改）。
      openGetStream: true,
    });
  }
  // stderr: "pipe" —— 子进程自己报的错（文件不存在、依赖缺失…）是这个场景唯一的原因线索。
  return new StdioTransport({
    command: expandValue(config.command),
    args: (config.args ?? []).map(expandValue),
    cwd: resolve(PROJECTS_DIR, expandValue(config.cwd ?? ".")),
    env: resolvedRecord(config.env),
    inheritEnv: true,
    stderr: "pipe",
  });
}

/** stderr 摘要长度上限：连接失败时这是唯一能看清原因的地方。 */
const STDERR_TAIL_LIMIT = 600;

/** 取 stdio 子进程 stderr 的尾部摘要。子进程秒退时，握手错误只会说「连接关闭」，真正原因在这里。 */
function stderrTail(transport) {
  const raw = typeof transport?.stderr === "string" ? transport.stderr : "";
  const trimmed = raw.trim();
  if (!trimmed) return "";
  return trimmed.length > STDERR_TAIL_LIMIT ? `…${trimmed.slice(-STDERR_TAIL_LIMIT)}` : trimmed;
}

/** 超时错误识别（票 #553 AC-2）：与 isMcpSessionExpiredError 同款兜底——错误可能来自
 *  传输回调而不是同一次调用，不能只靠 instanceof，再按 name 兜一层。 */
export function isMcpTimeoutError(error) {
  if (!error || typeof error !== "object") return false;
  if (error instanceof McpTimeoutError) return true;
  return error.name === "McpTimeoutError";
}

/** 超时错误翻译（票 #553 AC-2）：上游 `McpTimeoutError` 文案中性，看不出「这是 pi-box
 *  客户端超时、可在配置里调大」。非超时错误原样返回。 */
export function translateMcpTimeoutError(error) {
  if (!isMcpTimeoutError(error)) return error;
  // 退化输入兜底：name 匹配但没有 timeoutMs 字段时，避免文案里出现 undefinedms。
  const timeoutMs = Number.isFinite(error.timeoutMs) ? error.timeoutMs : DEFAULT_MCP_TIMEOUT_SECONDS * 1000;
  return new Error(`MCP request timed out after ${timeoutMs}ms (pi-box client-side timeout; raise the timeout field in that server config, unit: seconds, default ${DEFAULT_MCP_TIMEOUT_SECONDS})`);
}

/** 把底层错误翻译成一句人能直接看懂的话（前端原样展示，不再只说「连接失败」）。 */
export function describeMcpError(error, transport) {
  const parts = [];
  const translated = translateMcpTimeoutError(error);
  parts.push(translated instanceof Error ? translated.message : String(translated));
  const status = error?.status ?? error?.statusCode;
  if (Number.isFinite(status)) parts.push(`HTTP ${status}`);
  const body = typeof error?.body === "string" ? error.body.trim() : "";
  if (body) parts.push(body.slice(0, 200));
  const stderr = stderrTail(transport);
  if (stderr) parts.push(`stderr: ${stderr}`);
  return parts.join(" · ");
}

function normalizePart(value) {
  return value.replace(/[^A-Za-z0-9_]/g, "_");
}

function toolName(server, tool, used) {
  const base = `mcp__${normalizePart(server)}__${normalizePart(tool)}`;
  let candidate = base.slice(0, 64);
  if (!used.has(candidate)) return candidate;
  const suffix = `_${createHash("sha256").update(`${server}\0${tool}`).digest("hex").slice(0, 8)}`;
  candidate = `${base.slice(0, 64 - suffix.length)}${suffix}`;
  return candidate;
}

function globMatches(pattern, value) {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*");
  return new RegExp(`^${escaped}$`).test(value);
}

function exposureFor(config, toolName) {
  const overrides = config.toolExposure ?? {};
  if (Object.hasOwn(overrides, toolName)) return overrides[toolName];
  for (const [pattern, exposure] of Object.entries(overrides)) {
    if (pattern.includes("*") && globMatches(pattern, toolName)) return exposure;
  }
  return config.exposure === "codemode-deferred" ? "codemode" : config.exposure;
}

/**
 * 一个工具生效的 outputLimits（票 #466）：**per-tool 覆盖 server 级，逐字段合并**
 * （server 配 maxBytes、tool 配 maxLines → 两者都生效）；匹配方式与 toolExposure 对齐
 * （精确名优先，其次 * 模式）。都没配 → 返回 undefined，**不传给 defineTool** = 吃
 * pi-durable 默认（50KB / 2000 行），行为不变（AC-4）。
 */
export function outputLimitsFor(config, toolName) {
  const overrides = config.toolOutputLimits ?? {};
  let toolLimits;
  if (Object.hasOwn(overrides, toolName)) {
    toolLimits = overrides[toolName];
  } else {
    for (const [pattern, limits] of Object.entries(overrides)) {
      if (pattern.includes("*") && globMatches(pattern, toolName)) { toolLimits = limits; break; }
    }
  }
  const merged = { ...(config.outputLimits ?? {}), ...(toolLimits ?? {}) };
  return Object.keys(merged).length > 0 ? merged : undefined;
}

/**
 * 该 server 在 codemode 里有没有东西可调（票 #468）：`codemode` 与 `codemode-deferred` 的工具
 * 都是 codemode 暴露，namespace 行下需要补调用示例；`direct` / `deferred` / `hidden` 不走 codemode，
 * 不吃这行示例（AC-3）。`toolExposure` 的覆盖不参与判定（AC-2：既有语义不变）。
 */
function codemodeInUse(config) {
  return config.exposure === "codemode" || config.exposure === "codemode-deferred";
}

/**
 * 会话过期错误识别（票 #139）：
 * Streamable HTTP 的 session 被服务端回收后，客户端带旧 `Mcp-Session-Id` 再调 → HTTP 404 →
 * 上游 `StreamableHttpTransport.checkResponse` 抛 `McpSessionExpiredError`（`McpHttpError` 子类，
 * status=404、name="McpSessionExpiredError"）。
 *
 * 除了 `instanceof`，再按 name/status 兜一层：错误可能来自传输回调（transport.onError）而不是
 * 同一次调用，不能依赖同一个类实例。
 */
export function isMcpSessionExpiredError(error) {
  if (!error || typeof error !== "object") return false;
  if (error instanceof McpSessionExpiredError) return true;
  if (error.name === "McpSessionExpiredError") return true;
  return error.status === 404 && /session expired/i.test(String(error.message ?? ""));
}

function durableTool(serverName, config, fallbackClient, mcpTool, used, clientRef, recover) {
  const exposure = exposureFor(config, mcpTool.name);
  if (exposure === "hidden") return null;
  const name = toolName(serverName, mcpTool.name, used);
  used.add(name);
  // 生效的 outputLimits：per-tool 覆盖 server 级；都没配 → 不传 = pi-durable 默认（票 #466 AC-2/AC-4）。
  const limits = outputLimitsFor(config, mcpTool.name);
  // 每个 server 一个共享的连接引用对象（重连后写进同一个对象，既有工具定义立即用上新连接）。
  const ref = clientRef ?? { client: fallbackClient };
  return defineTool({
    name,
    description: mcpTool.description || mcpTool.title || `${serverName}: ${mcpTool.name}`,
    // 1.5.0 起 defineTool 直接接受任意 JSON Schema（pi-schema），MCP 的 inputSchema 本来就是，
    // 不再需要 Type.Unsafe 包一层。
    parameters: {
      ...mcpTool.inputSchema,
      type: "object",
      properties: mcpTool.inputSchema?.properties ?? {},
    },
    annotations: mcpTool.annotations,
    replay: "unsafe",
    ...(limits === undefined ? {} : { outputLimits: limits }),
    ...(exposure === "codemode" ? { callers: ["tools"] } : {}),
    ...(exposure === "deferred" ? { deferred: true } : {}),
    async execute(args, api) {
      const call = () => (ref.client ?? fallbackClient).callTool(mcpTool.name, args, {
        timeoutMs: (config.timeout ?? DEFAULT_MCP_TIMEOUT_SECONDS) * 1000,
        onProgress: (progress) => api.output(`MCP ${serverName}/${mcpTool.name}: ${progress.progress}${progress.total ? `/${progress.total}` : ""}\n`),
        // 仅内部直连（票 #507 审计）：透传调用会话 id 供解析 agentPath；外部 McpClient 不消费该字段。
        ...(isInternalPiBoxServer(config) ? { caller: { conversationId: api.conversationId } } : {}),
      });
      // 没有 recovery 钩子（直接调 createDurableMcpTools 的旧调用方）时保持原样：直接调当前连接。
      // 票 #553 AC-2：抛给模型前把超时错误翻译成带操作指引的文案（非超时错误原样上抛）。
      let result;
      try {
        result = recover ? await recover(call) : await call();
      } catch (error) {
        throw translateMcpTimeoutError(error);
      }
      // 票 #467：在返回（交给 pi-durable）之前先判输出字节长度——超限就写文件 + 只返回路径提示，
      // 不让 pi-durable 的截断把全文丢掉（剩下半截 JSON）。不超限时原样返回（AC-3）。
      // 与票 #466（outputLimits）共存：工具显式配了 outputLimits.maxBytes 时，该工具的兜底阈值
      // 就是 maxBytes 本身（没到配置上限不触发兜底，#466 AC-3 完整内联；超过时仍落盘防
      // pi-durable 静默截断）；没配的工具维持全局兜底（默认 32KB，夹在 pi-durable 默认上限内）。
      const toolMaxBytes = limits?.maxBytes;
      const limited = await applyMcpOutputLimit({
        content: toLlmContent(result),
        server: serverName,
        tool: mcpTool.name,
        maxBytes: toolMaxBytes ?? (await loadMcpOutputConfig()).maxOutputBytes,
        ...(toolMaxBytes === undefined ? {} : { maxBytesCap: toolMaxBytes }),
      });
      return {
        output: limited.content,
        isError: result.isError === true,
        details: {
          server: serverName,
          tool: mcpTool.name,
          ...(limited.truncated ? { fullOutputPath: limited.path, outputBytes: limited.bytes } : {}),
        },
      };
    },
  });
}

export function createDurableMcpTools(serverName, config, client, listedTools, used = new Set(), clientRef, recover) {
  if (clientRef) clientRef.client = client;
  return listedTools.map((tool) => durableTool(serverName, config, client, tool, used, clientRef, recover)).filter(Boolean);
}

export class McpDurableBridge {
  constructor(registry, options = {}) {
    this.registry = registry;
    this.connections = new Map();
    this.extensions = new Map();
    this.toolsByServer = new Map();
    this.status = new Map();
    // 每个 server 当前的「连接引用」对象：工具定义与扩展都读它，重建后写进同一个对象，
    // 既有的工具定义与定时任务快照不用重装就自动用上新连接（票 #139）。
    this.clientRefs = new Map();
    // server → 正在进行的重建 Promise（同一 server 并发调用只重建一次）。
    this.rebuilding = new Map();
    // 传输工厂（可注入：测试用假传输，不必真连远程 MCP）。
    this.transportFor = options.transportFor ?? transportFor;
    // 连接对象工厂（可注入）。
    this.createClient = options.createClient ?? ((opts) => new McpClient(opts));
    // pi-box 运行时提供者（内部 server 直连用，票 #506）：() => ({ harness, context })，
    // 工具执行时才解析（内部 server 的 harness 晚于 bridge 创建）。
    this.getPiBoxRuntime = options.getPiBoxRuntime ?? null;
    // 声明「连不上的 server 的 namespace」的扩展（pending）；连接状态每次变化后重建。
    this.pendingExtension = null;
  }

  /** server 在 codemode 里的 namespace 名（与工具名前缀一致：mcp__<server>__<tool>）。 */
  static namespaceName(name) {
    return `mcp__${normalizePart(name)}`;
  }

  /**
   * 正式 namespace 的一行描述：MCP server 在 `initialize` 里给的 `instructions` 首行摘要（票 #465）。
   * server 没给 instructions（或为空）→ 回退 `MCP server ${name}`：namespace 行不能空着。
   */
  static namespaceDescription(name, instructions) {
    return mcpServerSummary(undefined, instructions) || `MCP server ${name}`;
  }

  /**
   * 连不上的 server 的 pending namespace 描述（票 #465 AC-2：文案不变）。
   * 它同时是 statusCatalog 里「这个 server 在 codemode 段显示成什么」的回退。
   */
  static pendingNamespaceDescription(name) {
    return `MCP server ${name}（连接中或暂时不可达；工具就绪后自动可用）`;
  }

  /**
   * 同步 pending namespace 声明：连不上的 server 以 `pending: true` 声明，codemode 的描述里
   * 会显示为「连接中」，脚本可以提前调它的工具并自动等待注册（上游 1.10 的 pending namespaces，
   * 取代了过去「只列已连接 server」的手工 hack）。同名 namespace 首个声明生效，所以连上的
   * server 必须从这里移出，由它自己的扩展声明正式 namespace。
   */
  refreshPendingNamespaces() {
    if (this.pendingExtension) {
      this.registry.uninstall(this.pendingExtension);
      this.pendingExtension = null;
    }
    const pending = [...this.status.entries()]
      // 名称冲突的 server 永远连不上，不值得声明（前端状态页照常展示错误）。
      .filter(([, state]) => !state.connected && !state.permanent)
      .map(([name]) => ({
        name: McpDurableBridge.namespaceName(name),
        description: McpDurableBridge.pendingNamespaceDescription(name),
        pending: true,
      }));
    if (pending.length > 0) {
      this.pendingExtension = defineExtension({ name: "mcp:namespaces", namespaces: pending });
      this.registry.install(this.pendingExtension);
    }
  }

  /** 连接单个 server 并把工具装进 registry。失败只记录状态，不抛（一个 server 挂掉不该拖垮其它）。 */
  async connectServer(name, rawConfig, used) {
    const attempts = (this.status.get(name)?.attempts ?? 0) + 1;
    let client = null;
    let transport = null;
    try {
      const config = validatePublicMcpConfig(name, rawConfig);
      let listed;
      if (isInternalPiBoxServer(config)) {
        // 内部 server（票 #506）：不建客户端、不建传输、不握手，工具定义直接取共享清单；
        // 后续的安装 / 命名 / 状态 / 目录注入路径与外部 server 完全一致。
        client = internalPiBoxClient(this.getPiBoxRuntime);
        listed = PI_BOX_MCP_TOOL_DEFINITIONS;
      } else {
        client = this.createClient({ name: "pi-box", version: "0.1.0", requestTimeoutMs: (config.timeout ?? DEFAULT_MCP_TIMEOUT_SECONDS) * 1000 });
        transport = this.transportFor(name, config);
        await client.connect(transport);
        // 会话过期也可能从后台 GET 流报上来（transport.onError）。它没有调用栈可抛，只记状态：
        // 下一次调用走 callWithSessionRecovery 触发重建，看门狗/`/api/mcp/retry` 也能看到它（AC-3）。
        client.onError?.((error) => {
          if (isMcpSessionExpiredError(error)) this.markSessionExpired(name, error);
        });
        listed = await client.listTools();
      }
      const ref = this.clientRefs.get(name) ?? { client };
      ref.client = client;
      this.clientRefs.set(name, ref);
      const tools = createDurableMcpTools(name, config, client, listed, used, ref, (call) =>
        this.callWithSessionRecovery(name, call));
      const namespace = McpDurableBridge.namespaceName(name);
      // 票 #465：摘要 = server instructions 首行，没给时回退 `MCP server <name>`。
      const summary = McpDurableBridge.namespaceDescription(name, client.instructions);
      // 票 #468：模型看到的 namespace 行只有 description（上游把换行压成一行）。走 codemode 的 server
      // 在摘要后追加一句调用示例：先用 api("<namespace>") 查签名，再调 tools.<namespace>.<toolName>({...})。
      // 占位符形式（不写死 server 名）；direct / deferred / hidden 不吃这行（AC-3）。
      const callHint = `api("${namespace}") shows its tool signatures; call tools.${namespace}.<toolName>({...})`;
      const extension = defineExtension({
        name: `mcp:${name}`,
        tools,
        // 每个 server 自己的 codemode namespace（上游 1.6+ 由扩展声明，不再是 codemode 的全局选项）。
        namespace: {
          name: namespace,
          description: codemodeInUse(config) ? `${summary} · ${callHint}` : summary,
        },
      });
      // 重连场景：旧扩展可能还挂着，先卸后装，避免同名工具重复注册。
      const stale = this.extensions.get(name);
      if (stale) this.registry.uninstall(stale);
      this.registry.install(extension);
      const superseded = this.connections.get(name);
      this.connections.set(name, client);
      this.extensions.set(name, extension);
      this.toolsByServer.set(name, tools);
      this.status.set(name, {
        connected: true,
        tools: tools.map((tool) => tool.name),
        error: null,
        attempts,
        namespaceDescription: extension.namespace.description,
        at: new Date().toISOString(),
      });
      // 旧连接已经不需要了（重建场景）：关掉它，免得留着一条过期会话继续收错误。
      if (superseded && superseded !== client) await superseded.close().catch(() => {
        // 判据：过期连接关闭失败无妨——它已不再服务任何请求。
      });
      this.refreshPendingNamespaces();
      return { ok: true, tools };
    } catch (error) {
      const message = describeMcpError(error, transport);
      if (client) await client.close().catch(() => {
        // 判据：失败路径上的尽力关闭——关闭失败不掩盖真实 error，error 照常下抛。
      });
      // 重建失败（AC-4）：状态回落为 connected: false 并带可读 error。
      this.status.set(name, {
        connected: false,
        tools: [],
        error: message,
        attempts,
        at: new Date().toISOString(),
      });
      console.error(`[mcp] ${name} 连接失败：${message}`);
      this.refreshPendingNamespaces();
      return { ok: false, error: message };
    }
  }

  async reload() {
    await this.close();
    const { mcpServers = {} } = await loadMcpConfig();
    const used = new Set();
    const normalizedServers = new Set();
    for (const [name, rawConfig] of Object.entries(mcpServers)) {
      if (rawConfig.enabled === false) continue;
      const normalizedServer = normalizePart(name);
      if (normalizedServers.has(normalizedServer)) {
        const message = `MCP name conflicts with another server after normalization: ${name}`;
        // permanent：名字永远冲突，不该出现在 pending namespace 里让模型白等。
        this.status.set(name, { connected: false, tools: [], error: message, attempts: 1, permanent: true, at: new Date().toISOString() });
        console.error(`[mcp] ${message}`);
        continue;
      }
      normalizedServers.add(normalizedServer);
      await this.connectServer(name, rawConfig, used);
    }
    setMcpToolsByServer(this.toolsByServer);
    this.refreshPendingNamespaces();
    return this.snapshot();
  }

  /**
   * 该 server 是否值得纳入重连候选（AC-3）：
   * - 断开的（`connected === false`）；
   * - 看上去连着、但最后一次调用报过 session 过期的（`sessionExpired: true`）。
   *   只看 `!connected` 会把它跳过，看门狗每轮白跑（票 #139）。
   */
  isRetryCandidate(state) {
    if (!state) return false;
    if (state.permanent) return false;
    return !state.connected || state.sessionExpired === true;
  }

  /**
   * 标记 session 过期（AC-3）：给重连候选筛选一个信号。
   * 如果 server 还连着，工具仍可用（重建会换新连接），但看门狗与 `/api/mcp/retry` 必须能看到它。
   */
  markSessionExpired(name, error) {
    const state = this.status.get(name);
    if (!state) return;
    this.status.set(name, {
      ...state,
      sessionExpired: true,
      error: describeMcpError(error, null),
      at: new Date().toISOString(),
    });
  }

  /**
   * 重建单个 server 的会话（AC-1 / AC-2）：重新 connect + listTools + 刷新 registry / 工具目录。
   * 同一 server 并发调用只重建一次（共用同一个 Promise）；建好的连接写进同一个 clientRef，
   * 既有工具定义立即用上新连接。
   * 失败时状态回落为 `connected: false` 并带可读 error（AC-4）。
   */
  async rebuildServer(name) {
    const inflight = this.rebuilding.get(name);
    if (inflight) return inflight;
    const run = (async () => {
      const { mcpServers = {} } = await loadMcpConfig();
      const raw = mcpServers[name];
      if (!raw || raw.enabled === false) {
        // 配置已删或已停用：不能重建。保持/回落为断开状态，并让看门狗不再反复尝试。
        const state = this.status.get(name) ?? { connected: false, tools: [], attempts: 0 };
        this.status.set(name, {
          ...state,
          connected: false,
          sessionExpired: false,
          error: state.error ?? `MCP server "${name}" is disabled or its configuration was removed`,
          at: new Date().toISOString(),
        });
        this.refreshPendingNamespaces();
        return { ok: false, error: `MCP server "${name}" is unavailable` };
      }
      // 工具名全局唯一：重建时要避开其它已连接 server 已占用的名字。
      const used = new Set();
      for (const [other, tools] of this.toolsByServer) {
        if (other === name) continue;
        for (const tool of tools) used.add(tool.name);
      }
      const result = await this.connectServer(name, raw, used);
      if (result.ok) setMcpToolsByServer(this.toolsByServer);
      this.refreshPendingNamespaces();
      return result;
    })();
    this.rebuilding.set(name, run);
    try {
      return await run;
    } finally {
      if (this.rebuilding.get(name) === run) this.rebuilding.delete(name);
    }
  }

  /**
   * 调用工具，遇 session 过期时重建该 server 的会话并重试一次（AC-1 / AC-2）。
   * 本次调用就能成功返回，不会把 404 当普通错误抛给模型。
   *
   * `call` 每次被调用都从 `clientRefs` 取**当时**的连接（重建换掉连接后，重试自动用新连接）。
   *
   * @param {string} serverName
   * @param {() => Promise<any>} call
   */
  async callWithSessionRecovery(serverName, call) {
    try {
      return await call();
    } catch (error) {
      if (!isMcpSessionExpiredError(error)) throw error;
      this.markSessionExpired(serverName, error);
      const rebuilt = await this.rebuildServer(serverName);
      if (!rebuilt.ok) {
        // 重建失败：状态已回落为 connected: false + 可读 error（AC-4），把重建失败原因给调用方。
        throw new Error(`MCP server "${serverName}" session rebuild failed: ${rebuilt.error}`);
      }
      // 重试用重建后的新连接（clientRefs 在 connectServer 里已经换成新 client）。
      return await call();
    }
  }

  /**
   * 只重连失败的 server（已经连上的保持不动，免得打断正在跑的工具调用）。
   * 用途：外部服务比 pi-boxd 晚启动、或临时掉线时，不必重启容器就能自愈。
   * 票 #139：已连接但最后一次调用报过 session 过期的 server 也在候选里（AC-3），
   * 否则看门狗每轮都会跳过它，永远不会自愈。
   */
  async retryFailed() {
    const failed = [...this.status.entries()]
      .filter(([, state]) => this.isRetryCandidate(state))
      .map(([name]) => name);
    if (failed.length === 0) return { attempted: [], recovered: [] };
    const { mcpServers = {} } = await loadMcpConfig();
    // 工具名全局唯一：重连时要避开「本轮不重连」的 server 已占用的名字。
    // 正在重连的 server 自己的旧工具名必须排除（与 rebuildServer 的 `other === name` 一致，票 #141），
    // 否则重建出来的工具名会被加 `_<sha8>` 后缀漂移，mcpTools 收窄名单失效。
    const retrying = new Set(failed);
    const used = new Set();
    for (const [other, tools] of this.toolsByServer) {
      if (retrying.has(other)) continue;
      for (const tool of tools) used.add(tool.name);
    }
    const recovered = [];
    for (const name of failed) {
      const raw = mcpServers[name];
      if (!raw || raw.enabled === false) continue;   // 配置已删或已停用：不重试
      const result = await this.connectServer(name, raw, used);
      if (result.ok) recovered.push(name);
    }
    if (recovered.length > 0) setMcpToolsByServer(this.toolsByServer);
    this.refreshPendingNamespaces();
    return { attempted: failed, recovered };
  }

  snapshot() {
    return Object.fromEntries(this.status);
  }

  /**
   * 全部配置过的 server 的连接状态（含未连接、已停用）。
   * 前端用它把「配了却连不上」的 server 显示出来，而不是让人以为没配。
   */
  async statusCatalog() {
    const { mcpServers = {} } = await loadMcpConfig();
    const out = [];
    for (const [name, raw] of Object.entries(mcpServers)) {
      const enabled = raw?.enabled !== false;
      const state = this.status.get(name);
      const connected = enabled && state?.connected === true;
      const tools = this.toolsByServer.get(name) ?? [];
      // 生效的 server 级 outputLimits（票 #466 AC-5）：配置非法/未配 → null，不让状态目录抛错。
      let outputLimits = null;
      if (enabled) {
        try {
          outputLimits = validatePublicMcpConfig(name, raw).outputLimits ?? null;
        } catch {
          outputLimits = null;
        }
      }
      out.push({
        server: name,
        enabled,
        connected,
        error: enabled ? (state?.error ?? null) : "disabled",
        attempts: state?.attempts ?? 0,
        at: state?.at ?? null,
        sessionExpired: enabled && state?.sessionExpired === true,
        // 模型在 codemode 段里看到的这一行（票 #465）：已连接的取正式 namespace，未连接的取 pending 文案。
        namespaceDescription: connected ? state.namespaceDescription : McpDurableBridge.pendingNamespaceDescription(name),
        outputLimits,
        // per-tool 生效值（server 级 + per-tool 逐字段合并后）直接读工具定义上已生效的 limits。
        tools: tools.map((tool) => ({ ...mcpToolEntry(name, tool), outputLimits: tool.outputLimits ?? null })),
      });
    }
    return out;
  }

  async test(name) {
    const { mcpServers = {} } = await loadMcpConfig();
    const rawConfig = mcpServers[name];
    if (!rawConfig) throw new Error(`MCP server "${name}" not found`);
    const config = validatePublicMcpConfig(name, rawConfig);
    if (isInternalPiBoxServer(config)) {
      // 内部 server 没有可拨号的连接（票 #506）：直接回共享工具清单。
      return PI_BOX_MCP_TOOL_DEFINITIONS.map((tool) => ({ name: tool.name, description: tool.description ?? "" }));
    }
    const client = this.createClient({ name: "pi-box", version: "0.1.0", requestTimeoutMs: (config.timeout ?? DEFAULT_MCP_TIMEOUT_SECONDS) * 1000 });
    try {
      await client.connect(transportFor(name, config));
      return (await client.listTools()).map((tool) => ({ name: tool.name, description: tool.description ?? "" }));
    } catch (error) {
      // 票 #553 AC-2：测试连接的超时错误同样翻译成带指引的文案（/api/mcp/test 原样展示）。
      throw translateMcpTimeoutError(error);
    } finally {
      await client.close();
    }
  }

  async close() {
    for (const extension of this.extensions.values()) this.registry.uninstall(extension);
    if (this.pendingExtension) this.registry.uninstall(this.pendingExtension);
    this.pendingExtension = null;
    await Promise.allSettled([...this.connections.values()].map((client) => client.close()));
    this.connections.clear();
    this.extensions.clear();
    this.toolsByServer.clear();
    this.clientRefs.clear();
    this.rebuilding.clear();
    this.status.clear();
    setMcpToolsByServer(this.toolsByServer);
  }
}
