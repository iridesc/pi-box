import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { McpClient, StdioTransport, StreamableHttpTransport, toLlmContent } from "@earendil-works/pi-mcp";

import { loadMcpConfig } from "./io.mjs";
import { PROJECTS_DIR } from "./paths.mjs";
import { setMcpToolsByServer, mcpToolEntry } from "./agents.mjs";

const NAME_RE = /^[A-Za-z0-9_-]+$/;
const EXPOSURES = new Set(["codemode", "codemode-deferred", "deferred", "direct", "hidden"]);

function expandValue(value) {
  if (typeof value !== "string") return value;
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name) => process.env[name] ?? "");
}

function resolvedRecord(record = {}) {
  return Object.fromEntries(Object.entries(record).map(([key, value]) => [key, expandValue(value)]));
}

export function validatePublicMcpConfig(name, config) {
  if (!NAME_RE.test(name)) throw new Error(`MCP 名称只能含字母、数字、-、_：${name}`);
  if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error(`MCP "${name}" 配置无效`);
  const hasUrl = typeof config.url === "string" && config.url.length > 0;
  const hasCommand = typeof config.command === "string" && config.command.length > 0;
  if (hasUrl === hasCommand) throw new Error(`MCP "${name}" 必须且只能配置 url 或 command`);
  const exposure = config.exposure ?? "codemode";
  if (!EXPOSURES.has(exposure)) throw new Error(`MCP "${name}" 的 exposure 无效：${exposure}`);
  for (const [pattern, toolExposure] of Object.entries(config.toolExposure ?? {})) {
    if (!EXPOSURES.has(toolExposure)) throw new Error(`MCP "${name}" 的工具规则 ${pattern} exposure 无效：${toolExposure}`);
  }
  return { ...config, exposure };
}

function transportFor(name, config) {
  if (config.url) {
    return new StreamableHttpTransport({
      url: expandValue(config.url),
      headers: resolvedRecord(config.headers),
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

/** 把底层错误翻译成一句人能直接看懂的话（前端原样展示，不再只说「连接失败」）。 */
export function describeMcpError(error, transport) {
  const parts = [];
  parts.push(error instanceof Error ? error.message : String(error));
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

function durableTool(serverName, config, client, mcpTool, used) {
  const exposure = exposureFor(config, mcpTool.name);
  if (exposure === "hidden") return null;
  const name = toolName(serverName, mcpTool.name, used);
  used.add(name);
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
    ...(exposure === "codemode" ? { callers: ["tools"] } : {}),
    ...(exposure === "deferred" ? { deferred: true } : {}),
    async execute(args, api) {
      const result = await client.callTool(mcpTool.name, args, {
        timeoutMs: (config.timeout ?? 60) * 1000,
        onProgress: (progress) => api.output(`MCP ${serverName}/${mcpTool.name}: ${progress.progress}${progress.total ? `/${progress.total}` : ""}\n`),
      });
      return {
        output: toLlmContent(result),
        isError: result.isError === true,
        details: { server: serverName, tool: mcpTool.name },
      };
    },
  });
}

export function createDurableMcpTools(serverName, config, client, listedTools, used = new Set()) {
  return listedTools.map((tool) => durableTool(serverName, config, client, tool, used)).filter(Boolean);
}

export class McpDurableBridge {
  constructor(registry) {
    this.registry = registry;
    this.connections = new Map();
    this.extensions = new Map();
    this.toolsByServer = new Map();
    this.status = new Map();
    // 声明「连不上的 server 的 namespace」的扩展（pending）；连接状态每次变化后重建。
    this.pendingExtension = null;
  }

  /** server 在 codemode 里的 namespace 名（与工具名前缀一致：mcp__<server>__<tool>）。 */
  static namespaceName(name) {
    return `mcp__${normalizePart(name)}`;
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
        description: `MCP server ${name}（连接中或暂时不可达；工具就绪后自动可用）`,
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
      client = new McpClient({ name: "pi-box", version: "0.1.0", requestTimeoutMs: (config.timeout ?? 60) * 1000 });
      transport = transportFor(name, config);
      await client.connect(transport);
      const listed = await client.listTools();
      const tools = createDurableMcpTools(name, config, client, listed, used);
      const extension = defineExtension({
        name: `mcp:${name}`,
        tools,
        // 每个 server 自己的 codemode namespace（上游 1.6+ 由扩展声明，不再是 codemode 的全局选项）。
        namespace: {
          name: McpDurableBridge.namespaceName(name),
          description: `MCP server ${name}`,
        },
      });
      // 重连场景：旧扩展可能还挂着，先卸后装，避免同名工具重复注册。
      const stale = this.extensions.get(name);
      if (stale) this.registry.uninstall(stale);
      this.registry.install(extension);
      this.connections.set(name, client);
      this.extensions.set(name, extension);
      this.toolsByServer.set(name, tools);
      this.status.set(name, {
        connected: true,
        tools: tools.map((tool) => tool.name),
        error: null,
        attempts,
        at: new Date().toISOString(),
      });
      this.refreshPendingNamespaces();
      return { ok: true, tools };
    } catch (error) {
      const message = describeMcpError(error, transport);
      if (client) await client.close().catch(() => {});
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
        const message = `MCP 名称与另一服务规范化后冲突：${name}`;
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
   * 只重连失败的 server（已经连上的保持不动，免得打断正在跑的工具调用）。
   * 用途：外部服务比 pi-boxd 晚启动、或临时掉线时，不必重启容器就能自愈。
   */
  async retryFailed() {
    const failed = [...this.status.entries()].filter(([, state]) => !state.connected).map(([name]) => name);
    if (failed.length === 0) return { attempted: [], recovered: [] };
    const { mcpServers = {} } = await loadMcpConfig();
    // 工具名全局唯一：重连时要避开已连接 server 已占用的名字。
    const used = new Set();
    for (const tools of this.toolsByServer.values()) for (const tool of tools) used.add(tool.name);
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
      const tools = this.toolsByServer.get(name) ?? [];
      out.push({
        server: name,
        enabled,
        connected: enabled && state?.connected === true,
        error: enabled ? (state?.error ?? null) : "已停用",
        attempts: state?.attempts ?? 0,
        at: state?.at ?? null,
        tools: tools.map((tool) => mcpToolEntry(name, tool)),
      });
    }
    return out;
  }

  async test(name) {
    const { mcpServers = {} } = await loadMcpConfig();
    const rawConfig = mcpServers[name];
    if (!rawConfig) throw new Error(`不存在 MCP server "${name}"`);
    const config = validatePublicMcpConfig(name, rawConfig);
    const client = new McpClient({ name: "pi-box", version: "0.1.0", requestTimeoutMs: (config.timeout ?? 60) * 1000 });
    try {
      await client.connect(transportFor(name, config));
      return (await client.listTools()).map((tool) => ({ name: tool.name, description: tool.description ?? "" }));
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
    this.status.clear();
    setMcpToolsByServer(this.toolsByServer);
  }
}
