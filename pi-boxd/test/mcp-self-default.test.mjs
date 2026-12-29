// 票 #703：pi-box 自身 MCP 默认集成并开启 + 元项目助理默认启用。
// 覆盖 AC-1（全新部署 mcp.json 出现默认启用的自身记录）、
// AC-2（升级路径补齐不覆盖；同义记录不重复；显式删除后不强行加回）、
// AC-3（元项目助理默认 mcps 接线；用户取消勾选后不改回）、
// AC-4（工具目录出现 pi-box 整组，工具数与内外同源清单一致）、
// AC-6（mcp.json 缺失/为空时读取兜底不变）。
// 隔离纪律：helpers/isolated-env.mjs 在任何动态 import ../src/* 之前隔离 env。
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createIsolatedTestEnv } from "./helpers/isolated-env.mjs";

const root = createIsolatedTestEnv("pibox-mcp-self-default-");
assert.ok(process.env.PI_BOXD_DATA_DIR.startsWith(tmpdir()));
assert.ok(!process.env.PI_BOXD_DATA_DIR.includes("/home/agent/.pi-boxd"));

const mcpPath = process.env.PI_BOX_MCP_CONFIG;

// 模拟生产首启：entrypoint 把元项目 seed 放进 META_DIR，首次启动由
// migrateAgentDefinitionsFromFileLayer 导入数据库（mcp.json 此刻还不存在）。
await mkdir(process.env.PI_BOX_META_DIR, { recursive: true });
await writeFile(join(process.env.PI_BOX_META_DIR, "assistant.md"), [
  "---",
  "tools: [read, write, edit, bash]",
  "skills: []",
  "---",
  "",
  "你是 pi-box 的元项目助理。",
  "",
].join("\n"));

const { initProvider } = await import("../src/model.mjs");
await initProvider();
const { createHarness } = await import("../src/harness.mjs");
const { buildExtraRoutes } = await import("../src/routes.mjs");
const { loadMcpConfig } = await import("../src/io.mjs");
const { loadAssistant } = await import("../src/assistant-def.mjs");
const { getAgentDef, updateAgentDef } = await import("../src/agent-def-store.mjs");
const { mcpCatalog } = await import("../src/tool-catalog.mjs");
const { PI_BOX_MCP_TOOL_DEFINITIONS } = await import("../src/mcp-server.mjs");
const { INTERNAL_PI_BOX_URL } = await import("../src/mcp-bridge.mjs");
const {
  PI_BOX_SELF_MCP_NAME,
  ensurePiBoxSelfMcpRecord,
  withSelfRemovalMark,
} = await import("../src/mcp-self-default.mjs");

/** 读隔离的 mcp.json 原文（不存在的 ENOENT 原样抛出）。 */
const readMcpFile = () => readFile(mcpPath, "utf-8").then((raw) => JSON.parse(raw));

let rt = null;
async function boot() {
  rt = await createHarness();
  rt.harness.resume();
  return rt;
}
async function shutdown() {
  await rt.harness.close(rt.context);
  await rt.mcpBridge.close();
  rt = null;
}

test.after(async () => {
  if (rt) await shutdown();
  await rm(root, { recursive: true, force: true });
});

test("AC-1/AC-3/AC-4：全新部署（种子态）启动后，自身记录默认启用且元项目助理已接线", async () => {
  await boot();

  // AC-1：mcp.json 已被补齐，自身记录以新默认名 pibox-manage 写入且为启用状态。
  assert.equal(PI_BOX_SELF_MCP_NAME, "pibox-manage", "默认名必须是 pibox-manage（票 #760）");
  const cfg = await readMcpFile();
  const self = cfg.mcpServers["pibox-manage"];
  assert.ok(self, "全新部署启动后 mcp.json 应出现 pibox-manage 自身记录");
  assert.equal(self.url, INTERNAL_PI_BOX_URL);
  assert.notEqual(self.enabled, false, "自身记录必须是启用状态");
  assert.equal(cfg.mcpServers["pi-box"], undefined, "不得再写入旧默认名 pi-box");

  // AC-4：工具目录出现 pibox-manage 整组，工具数与内外同源清单一致（#506 AC-6）。
  const entry = mcpCatalog().find((item) => item.server === "pibox-manage");
  assert.ok(entry, "MCP 目录应包含 pibox-manage 自身 server");
  assert.equal(entry.tools.length, PI_BOX_MCP_TOOL_DEFINITIONS.length);
  // 工具 ID 是实际产出形态：normalizePart 把连字符归一为下划线（AC-4）。
  assert.ok(entry.tools.every((tool) => tool.name.startsWith("mcp__pibox_manage__")),
    `工具前缀应为 mcp__pibox_manage__<tool>，实际：${entry.tools.map((t) => t.name).join(", ")}`);
  assert.ok(entry.tools.some((tool) => tool.name === "mcp__pibox_manage__list_projects"),
    "应包含 mcp__pibox_manage__list_projects");

  // AC-3：元项目助理定义已包含 mcps 接线（种子文件导入 + 启动补齐），写入新默认名。
  const def = await getAgentDef("meta", null);
  assert.deepEqual(def.mcps, ["pibox-manage"]);
  const asst = await loadAssistant("meta");
  assert.deepEqual(asst.mcps, ["pibox-manage"]);
  // 元项目助理强制工具不受影响。
  for (const tool of ["read", "write", "edit", "bash"]) {
    assert.ok(asst.tools.includes(tool), `元项目助理应保留强制工具 ${tool}`);
  }
});

test("AC-2/AC-3：升级路径补齐不覆盖已有配置；用户取消勾选后不强行改回", async () => {
  // 模拟老实例：用户已在 UI 上取消勾选元项目助理的 MCP（mcps 落盘为空数组）。
  await updateAgentDef("meta", null, { mcps: [] });
  await shutdown();

  // 老实例的 mcp.json：只有用户自己的 server（含自定义字段），没有自身记录。
  const userServer = { command: "node", args: ["demo.mjs"], enabled: false, customField: "keep-me" };
  await writeFile(mcpPath, JSON.stringify({ mcpServers: { demo: userServer } }, null, 2));

  await boot();

  // 补齐：其它 server 记录原样保留（不覆盖、不删除、不改字段），自身记录补上。
  const cfg = await readMcpFile();
  assert.deepEqual(cfg.mcpServers.demo, userServer, "已有 server 记录的任何字段都不得被改动");
  assert.equal(cfg.mcpServers["pibox-manage"].url, INTERNAL_PI_BOX_URL);

  // AC-3：用户取消勾选过（空数组 = 显式配置）→ 不强行改回。
  const def = await getAgentDef("meta", null);
  assert.deepEqual(def.mcps, [], "用户取消勾选后不得被强行改回");
});

test("AC-2：显式删除（UI 路径）后，下次启动不再强行加回", async () => {
  // 走真实路由删除 pi-box 自身记录。
  const routes = buildExtraRoutes(rt.harness, rt.context, rt.mcpBridge);
  const server = createServer((req, res) => {
    const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
    const route = routes[pathname];
    if (!route) {
      res.writeHead(404);
      return res.end("not found");
    }
    return route.handler(req, res);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const res = await fetch(`${base}/api/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "pibox-manage", delete: true }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, deleted: "pibox-manage" });

    // 删除落了显式移除标记，其它记录不动。
    const cfg = await readMcpFile();
    assert.equal(cfg.mcpServers["pibox-manage"], undefined, "记录应已被删除");
    assert.equal(cfg.piBoxSelfMcp?.removed, true, "删除自身记录应落显式移除标记");
    assert.ok(cfg.mcpServers.demo, "其它 server 记录不受影响");

    // 再次启动补齐：尊重删除决定，不加回。
    assert.equal(await ensurePiBoxSelfMcpRecord(), false, "用户删除过 → 启动补齐必须跳过");
    const after = await readMcpFile();
    assert.equal(after.mcpServers["pibox-manage"], undefined, "不得强行加回");
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("AC-2：同义记录（新/旧同名或同 url）不重复添加；移除标记存在时跳过", async () => {
  // 同 url 不同名：视为已配过，不添加。
  const synonym = { mcpServers: { pibox: { url: INTERNAL_PI_BOX_URL } } };
  await writeFile(mcpPath, JSON.stringify(synonym, null, 2));
  assert.equal(await ensurePiBoxSelfMcpRecord(), false);
  assert.deepEqual(await readMcpFile(), synonym, "已有同义记录时配置文件一字不动");

  // 旧默认名 pi-box 的同名记录（url 是内部标记或普通 http 都算）：不重复添加。
  for (const legacy of [
    { mcpServers: { "pi-box": { url: INTERNAL_PI_BOX_URL } } },
    { mcpServers: { "pi-box": { url: "http://example.test/mcp" } } },
  ]) {
    await writeFile(mcpPath, JSON.stringify(legacy, null, 2));
    assert.equal(await ensurePiBoxSelfMcpRecord(), false, "旧默认名 pi-box 记录应视为同义");
    assert.deepEqual(await readMcpFile(), legacy, "已有同义记录时配置文件一字不动");
  }

  // 同名（哪怕 url 不是内部标记）：视为已配过，不添加。
  const sameName = { mcpServers: { "pibox-manage": { url: "http://example.test/mcp" } } };
  await writeFile(mcpPath, JSON.stringify(sameName, null, 2));
  assert.equal(await ensurePiBoxSelfMcpRecord(), false);
  assert.deepEqual(await readMcpFile(), sameName);

  // 显式移除标记 + 无记录：跳过。
  const tombstoned = { mcpServers: {}, piBoxSelfMcp: { removed: true } };
  await writeFile(mcpPath, JSON.stringify(tombstoned, null, 2));
  assert.equal(await ensurePiBoxSelfMcpRecord(), false);

  // 移除标记只会在删除自身记录时落：删普通 server 的配置原样返回。
  const plain = { mcpServers: { demo: { command: "node" } } };
  assert.equal(withSelfRemovalMark(plain, "demo", plain.mcpServers.demo), plain);
});

test("AC-6：mcp.json 缺失时读取兜底不变（空 mcpServers，不抛错）", async () => {
  await rm(mcpPath, { force: true });
  assert.deepEqual(await loadMcpConfig(), { mcpServers: {} });

  // 空文件同样兜底。
  await writeFile(mcpPath, "", "utf-8");
  assert.deepEqual(await loadMcpConfig(), { mcpServers: {} });
});