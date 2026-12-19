// 票 #185：维护期间状态接口返回「上一份可用快照 + 维护标记」。
//
// 覆盖：
// - AC-1：维护窗口期间，状态接口（/api/state 展平读取）与 SSE parts 通道返回的动态块内容
//         取上一份可用快照（项目列表、会话列表、模型与凭据状态不被清空），并附带维护标记；
// - AC-2：维护期间响应里不出现「凭据未配置」语义（hasKey 不被置 false、model 不被置 null），
//         包括「还没有任何快照缓存」的兜底路径；
// - AC-3：维护结束后状态接口恢复实时快照，维护标记消失；
// - AC-4：维护标记形状稳定（{ startedAt, reason, step, recovering }），事件流与一次性读取同一套；
// - AC-5：标记出现与消失都体现在 dynamic 块里（SSE 只推变化块 → 无需前端额外请求即可感知）。
//
// 全部用例用 mkdtemp 临时数据目录（env 在 import 之前赋值），不触碰生产数据目录。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-maintsnap-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
process.env.PI_BOX_USER_SKILLS_DIR = join(root, "skills-user");
process.env.PI_BOX_BUILTIN_SKILLS_DIR = join(root, "skills-builtin");
process.env.PI_BOX_MCP_CONFIG = join(root, "mcp.json");
await mkdir(join(root, "workspace", "demo"), { recursive: true });
await mkdir(join(root, "meta"), { recursive: true });
await writeFile(join(root, "mcp.json"), JSON.stringify({ mcpServers: {} }));
await mkdir(join(root, "data"), { recursive: true });
// 自建来源（不要求 API Key）→ initProvider 后 hasKey=true、model 非空，
// 用于断言维护期间凭据 / 模型状态不被清空（AC-2）。
await writeFile(
  join(root, "data", "config.json"),
  JSON.stringify({
    version: 4,
    providers: {
      localtest: {
        api: "openai-completions",
        baseUrl: "http://127.0.0.1:9/v1",
        models: [{ id: "test-model" }],
      },
    },
  }),
);

// 注意：currentModel 是 live binding，必须走命名空间属性访问（解构会拷成瞬时值）。
const modelMod = await import("../src/model.mjs");
const { initProvider, getHasKey } = modelMod;
const { createHarness } = await import("../src/harness.mjs");
const {
  bootRuntime,
  getRuntime,
  createSnapshotGetter,
  createSnapshotPartsGetter,
  maintenanceSnapshot,
  restartRuntime,
  isMaintenance,
} = await import("../src/runtime.mjs");

await initProvider();

test.after(async () => {
  try {
    const rt = getRuntime();
    await rt.harness.close(rt.context);
    await rt.mcpBridge.close();
  } catch { /* ignore */ }
  await rm(root, { recursive: true, force: true });
});

/** 让 restartRuntime 同步置上的维护态可见（进入下一个事件循环 tick）。 */
async function settle() {
  await new Promise((resolve) => setImmediate(resolve));
}

// ── AC-2（兜底路径）：还没有任何快照缓存时进维护，凭据 / 模型也不被置成「未配置」 ──

test("AC-2（无缓存兜底）：维护快照的凭据 / 模型状态取实时值，不出现「未配置」语义", async () => {
  assert.equal(getHasKey(), true, "前置：自建来源已配置，hasKey 应为 true");
  const pending = restartRuntime({ reason: "no-cache-test", skipClean: true });
  await settle();
  assert.ok(isMaintenance(), "前置：应处于维护态");
  const snap = maintenanceSnapshot();
  assert.equal(snap.dynamic.hasKey, true, "无缓存兜底也不把凭据置成未配置");
  assert.notEqual(snap.dynamic.model, null, "无缓存兜底也不把模型置成 null");
  assert.deepEqual(snap.dynamic.model, modelMod.currentModel, "模型状态与进程级实时状态一致");
  assert.ok(snap.dynamic.maintenance, "维护标记存在");
  await pending;
  assert.equal(isMaintenance(), false, "维护完成后退出维护态");
});

// ── AC-1 / AC-4：缓存上一份可用快照；维护窗口返回它 + 维护标记 ─────────────

let seededConversationId = null;
let getFlat = null;
let getParts = null;

test("AC-1/AC-4：维护窗口返回上一份可用快照（项目 / 会话 / 模型 / 凭据不被清空）+ 稳定形状的维护标记", async () => {
  await bootRuntime();
  const rt = getRuntime();
  rt.harness.resume();
  // 造一条会话，让「上一份可用快照」里确实有内容。
  const conv = await rt.harness.createConversation(
    { ownership: { kind: "ownerless" }, agent: { model: modelMod.currentModel, cwd: join(root, "workspace") } },
    rt.context,
  );
  seededConversationId = Number(conv.id);

  getFlat = createSnapshotGetter({ staticFresh: true });
  getParts = createSnapshotPartsGetter();

  // 先各成功读一次 → 缓存建立（两种入口都刷新「上一份可用快照」）。
  const flatBefore = await getFlat();
  const partsBefore = await getParts();
  assert.ok(flatBefore.conversations.some((c) => Number(c.id) === seededConversationId), "前置：快照里有会话");
  assert.ok(flatBefore.projects.includes("demo"), "前置：快照里有项目");
  assert.equal(flatBefore.hasKey, true);

  // 进入维护窗口（skipClean：只重建运行时，不动数据）。
  const pending = restartRuntime({ reason: "window-test", skipClean: true });
  await settle();
  assert.ok(isMaintenance(), "前置：应处于维护态");

  // AC-1：一次性读取（/api/state 展平形状）返回上一份可用快照的内容。
  const flat = await getFlat();
  assert.ok(
    flat.conversations.some((c) => Number(c.id) === seededConversationId),
    "维护期间会话列表取上一份可用快照（不被清空）",
  );
  assert.ok(flat.projects.includes("demo"), "维护期间项目列表取上一份可用快照");
  assert.deepEqual(flat.model, partsBefore.dynamic.model, "维护期间模型状态不被清空");
  assert.equal(flat.hasKey, true, "维护期间凭据状态不被置成未配置（AC-2）");
  assert.ok(Object.keys(flat.agentsByProject).length > 0, "维护期间静态块也取上一份可用快照");

  // AC-4：维护标记形状稳定可断言（{ startedAt, reason, step, recovering }）。
  assert.deepEqual(
    Object.keys(flat.maintenance).sort(),
    ["reason", "recovering", "startedAt", "step"],
    "维护标记形状固定为 { startedAt, reason, step, recovering }",
  );
  assert.equal(flat.maintenance.reason, "window-test");
  assert.equal(typeof flat.maintenance.startedAt, "string");
  assert.equal(typeof flat.maintenance.step, "string");
  assert.equal(typeof flat.maintenance.recovering, "boolean");

  // AC-4：事件流（parts 通道）与一次性读取给出同一套标记语义 + 同样的动态块内容。
  const parts = await getParts();
  assert.deepEqual(parts.dynamic.maintenance, flat.maintenance, "事件流与一次性读取同一套维护标记");
  assert.ok(
    parts.dynamic.conversations.some((c) => Number(c.id) === seededConversationId),
    "SSE parts 通道的动态块也取上一份可用快照",
  );
  assert.equal(parts.dynamic.hasKey, true, "SSE parts 通道维护期间凭据状态不被清空");

  await pending;
});

// ── AC-3 / AC-5：维护结束恢复实时快照、标记消失；标记变化体现在 dynamic 块里 ──

test("AC-3/AC-5：维护结束后恢复实时快照且标记消失；标记出现/消失都改变 dynamic（SSE 可推送感知）", async () => {
  // 先建立维护前的基准 dynamic（未维护时 parts 通道无 maintenance 字段语义：标记为缺席）。
  const before = await getParts();
  assert.equal(before.dynamic.maintenance, undefined, "非维护期间没有维护标记字段");
  const beforeJson = JSON.stringify(before.dynamic);

  const pending = restartRuntime({ reason: "exit-test", skipClean: true });
  await settle();
  const during = await getParts();
  const duringJson = JSON.stringify(during.dynamic);
  assert.ok(during.dynamic.maintenance, "维护期间标记出现");
  assert.notEqual(duringJson, beforeJson, "AC-5：标记出现改变了 dynamic（SSE 只推变化块 → 前端无需额外请求）");

  await pending;
  assert.equal(isMaintenance(), false, "维护完成后退出维护态");

  const after = await getParts();
  assert.equal(after.dynamic.maintenance, undefined, "AC-3：维护结束后标记消失");
  assert.ok(
    after.conversations?.length !== undefined || Array.isArray(after.dynamic.conversations),
    "AC-3：维护结束后恢复实时快照（会话列表照常可列）",
  );
  assert.ok(after.dynamic.conversations.some((c) => Number(c.id) === seededConversationId), "实时快照仍能列出会话");
  assert.equal(after.dynamic.hasKey, true, "实时快照凭据状态正常");

  // AC-3：一次性读取同样恢复（无 maintenance 字段）。
  const flatAfter = await getFlat();
  assert.equal(flatAfter.maintenance, undefined, "一次性读取维护结束后也没有维护标记");
  assert.ok(flatAfter.conversations.some((c) => Number(c.id) === seededConversationId));
});

test("AC-5：维护标记消失同样改变 dynamic（事件流推送即可让界面知道恢复）", async () => {
  const pending = restartRuntime({ reason: "disappear-test", skipClean: true });
  await settle();
  const during = await getParts();
  await pending;
  const after = await getParts();
  assert.notEqual(
    JSON.stringify(during.dynamic),
    JSON.stringify(after.dynamic),
    "维护结束（标记消失）也体现为 dynamic 变化 → SSE 下一次 tick 自动推送",
  );
});