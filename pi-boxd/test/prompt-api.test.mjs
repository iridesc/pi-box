// 票 #176（父 spec #175）：提示词只读接口 GET /api/prompt。
//
// 活体验证（真实 durable harness + buildExtraRoutes 起真 HTTP 服务，不打桩）：
// - AC-2 会话存在时返回提示词全文 / 工具清单 / 模型标识 / 会话 id，且不写任何会话数据；
// - AC-3 回放口径与平台发送路径一致：接口返回与平台自己的回放（pi-ai transcript replay）
//        逐字相同，含「首个全量基线 + 增量补丁 + 某段被删除（null）」的语义；
// - AC-7 数据分支：会话尚无请求（无系统消息）时 prompt 为空、tools 为空，但返回创建时
//        快照的角色提示词（AgentDoc.instructions）；
// - AC-8 会话不存在 → 404。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { tmpdir } from "node:os";

// 运行时隔离（pi-box-runtime-guard）：动态 import 之前先把数据目录指到临时目录。
const root = await mkdtemp(join(tmpdir(), "pibox-prompt-api-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
process.env.PI_BOX_USER_SKILLS_DIR = join(root, "skills-user");
process.env.PI_BOX_BUILTIN_SKILLS_DIR = join(root, "skills-builtin");
process.env.PI_BOX_MCP_CONFIG = join(root, "mcp.json");
await mkdir(join(root, "workspace"), { recursive: true });
await mkdir(join(root, "meta"), { recursive: true });
await writeFile(join(root, "mcp.json"), JSON.stringify({ mcpServers: {} }));
assert.ok(process.env.PI_BOXD_DATA_DIR.startsWith(tmpdir()));
assert.ok(!process.env.PI_BOXD_DATA_DIR.includes("/home/agent/.pi-boxd"));

const { initProvider } = await import("../src/model.mjs");
const { createHarness } = await import("../src/harness.mjs");
const { buildExtraRoutes } = await import("../src/routes.mjs");
// 平台自己的回放口径（发送路径同款函数），测试用它做逐字对照。
const { getCurrentSystemPrompt, getCurrentTools } = await import("@earendil-works/pi-ai/utils/transcript");

await initProvider();
const { harness, context, mcpBridge } = await createHarness();
harness.resume();

const routes = buildExtraRoutes(harness, context, mcpBridge);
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

test.after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  await harness.close(context);
  await mcpBridge.close();
  await rm(root, { recursive: true, force: true });
});

/** GET /api/prompt?id=…，返回 { status, data }。 */
async function getPrompt(id) {
  const res = await fetch(`${base}/api/prompt?id=${encodeURIComponent(String(id))}`);
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

/** 新建一个带 cwd 与角色提示词快照的独立会话。 */
async function newConversation(instructions) {
  const cwd = join(root, "workspace", `prompt-${Math.random().toString(36).slice(2)}`);
  await mkdir(cwd, { recursive: true });
  const created = await harness.createConversation({
    ownership: { kind: "ownerless" },
    agent: { cwd, ...(instructions === undefined ? {} : { instructions }) },
  }, context);
  return created;
}

async function appendEntry(conv, entry) {
  await conv.commit((tx) => tx.appendEntry(conv.id, entry), context);
}

async function latestEntryId(conv) {
  return conv.commit((tx) => tx.latestEntryId(conv.id), context);
}

test("AC-3/AC-2：基线 + 增量补丁（含 null 删除段与工具移除）→ 与平台回放逐字相同，且不写会话数据", async () => {
  const conv = await newConversation("你是测试角色");
  // 首个全量基线：两个提示词段 + 两个工具声明。
  await appendEntry(conv, {
    kind: "pi.system",
    model: [{
      role: "system",
      content: "",
      sections: { role: "<role>\n角色说明 R1\n</role>", env: "环境说明 E1" },
      toolsAdded: [
        { name: "read", description: "读取文件内容\n第二行说明", parameters: { type: "object" } },
        { name: "write", description: "写入文件", parameters: { type: "object" } },
      ],
      timestamp: 100,
    }],
  });
  await appendEntry(conv, {
    kind: "pi.user",
    model: [{ role: "user", content: [{ type: "text", text: "你好" }], timestamp: 150 }],
  });
  // 增量补丁：删掉 role 段（null 语义）、改 env 段、移除 write 工具。
  await appendEntry(conv, {
    kind: "pi.system",
    model: [{
      role: "system",
      content: "",
      sections: { role: null, env: "环境说明 E2" },
      toolsRemoved: [{ name: "write" }],
      timestamp: 200,
    }],
  });

  const before = await latestEntryId(conv);
  const { status, data } = await getPrompt(conv.id);
  const after = await latestEntryId(conv);

  assert.equal(status, 200);
  assert.equal(after, before, "接口不得写任何会话数据（entry 数不变）");
  assert.equal(data.conversationId, String(conv.id));

  // AC-3 断言方式：与平台自己的回放结果逐字相同。
  const view = await conv.context(context);
  assert.equal(data.prompt, getCurrentSystemPrompt(view.messages ?? []));
  const platformTools = getCurrentTools(view.messages ?? []).map((tool) => tool.name);
  assert.deepEqual(data.tools.map((tool) => tool.name), platformTools);

  // 删除语义与补丁语义在返回内容里真实生效。
  assert.ok(data.prompt.includes("环境说明 E2"), "补丁后的 env 段应生效");
  assert.ok(!data.prompt.includes("环境说明 E1"), "被替换的旧 env 段不应出现");
  assert.ok(!data.prompt.includes("角色说明 R1"), "被 null 删除的 role 段不应出现");
  assert.deepEqual(platformTools, ["read"], "被移除的 write 工具不应在清单里");
  // AC-2：模型标识与会话 id；未配置模型时为 null。
  assert.equal(data.model, null);
  // AC-7 数据：创建时快照的角色提示词始终返回。
  assert.equal(data.instructions, "你是测试角色");
});

test("AC-7 数据分支：会话尚无请求（无系统消息）→ prompt 与 tools 为空，instructions 仍返回", async () => {
  const conv = await newConversation("新会话的角色提示词");
  const { status, data } = await getPrompt(conv.id);
  assert.equal(status, 200);
  assert.equal(data.prompt, "");
  assert.deepEqual(data.tools, []);
  assert.equal(data.instructions, "新会话的角色提示词");
});

test("AC-8：会话不存在 → 404", async () => {
  const { status, data } = await getPrompt(999999999);
  assert.equal(status, 404);
  assert.equal(data.error, "Conversation not found");
});