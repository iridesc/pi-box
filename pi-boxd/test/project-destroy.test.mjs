// 项目物理销毁（票 #41 / spec #39 / ADR 0004）端到端：
// 真实 durable harness + faux 模型 + 临时工作区/数据目录，SQLite 直连断言行数。
// 覆盖 AC-1/2/3/4/5/6/7/8/9（AC-10 由上述用例的归属断言共同覆盖，AC-11 约束测试形态）。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";

const root = await mkdtemp(join(tmpdir(), "pibox-project-destroy-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
process.env.PI_BOX_USER_SKILLS_DIR = join(root, "skills-user");
process.env.PI_BOX_BUILTIN_SKILLS_DIR = join(root, "skills-builtin");
process.env.PI_BOX_MCP_CONFIG = join(root, "mcp.json");
process.env.PI_BOX_FAUX_TOKENS_PER_SEC = "1000000";
await mkdir(join(root, "workspace"), { recursive: true });
await mkdir(join(root, "meta"), { recursive: true });
await writeFile(join(root, "mcp.json"), JSON.stringify({ mcpServers: {} }));

const DATA_DIR = join(root, "data");
const WORKSPACE = join(root, "workspace");

const { initProvider } = await import("../src/model.mjs");
const { saveAssistantFile } = await import("../src/agents.mjs");
const { createHarness, createRoleConversation, syncAfterConfigChange } =
  await import("../src/harness.mjs");
const { boxSnapshot } = await import("../src/box-snapshot.mjs");
const { buildExtraRoutes } = await import("../src/routes.mjs");
const { triggerSchedule, upsertSchedule } = await import("../src/schedules.mjs");
const { killAllRunningCommands } = await import("../src/exec.mjs");
const { cleanDestroyedProjects, loadPendingDestroy, savePendingDestroy } = await import("../src/project-destroy.mjs");
const { ConversationMeta } = await import("../src/conversation-meta.mjs");
const { AgentDoc } = await import("@earendil-works/pi-durable");
const { fauxAssistantMessage, fauxToolCall } = await import("@earendil-works/pi-ai/providers/faux");

const PROJECT = "destroy-e2e";
const FAIL_PROJECT = "fail-proj";
const BUSY_PROJECT = "busy-proj";
for (const project of [PROJECT, FAIL_PROJECT, BUSY_PROJECT]) {
  await mkdir(join(WORKSPACE, project), { recursive: true });
}

await initProvider();
// 票 #156：createHarness 内部绑定定义存储层；先建 harness 再写种子。
const { harness, context, mcpBridge } = await createHarness();
const { createProjectConversation, ensureProjectConversation } = await import("../src/project-conversation.mjs");

for (const project of [PROJECT, FAIL_PROJECT, BUSY_PROJECT]) {
  await saveAssistantFile(project, { tools: ["read"], mcps: [], agents: [], instructions: `助理PROMPT-${project}` });
  // 票 #156：助理定义在数据库里，项目目录里放一个真实文件供影响面统计（dirBytes > 0）。
  await writeFile(join(WORKSPACE, project, "data.txt"), "x".repeat(64), "utf-8");
}
for (const project of [PROJECT, FAIL_PROJECT, BUSY_PROJECT]) await createProjectConversation(harness, project, context);
harness.resume();
const routes = buildExtraRoutes(harness, context, null);

function mockRes() {
  return {
    status: null, headers: null, body: "", ended: false,
    writeHead(code, headers) { this.status = code; this.headers = headers; return this; },
    end(chunk) { if (chunk !== undefined) this.body += chunk; this.ended = true; return this; },
  };
}

async function call(path, { method = "GET", body, url } = {}) {
  const req = { method, url: url ?? path, headers: { host: "x" } };
  const res = mockRes();
  if (body !== undefined) {
    const payload = JSON.stringify(body);
    req[Symbol.asyncIterator] = async function* () { yield payload; };
  }
  await routes[path].handler(req, res);
  return res;
}

function projectConversationsOf(snap, project) {
  return snap.conversations.filter((c) => c.project === project);
}

test.after(async () => {
  killAllRunningCommands();
  await Promise.race([
    harness.close(context).catch(() => {}),
    new Promise((resolve) => setTimeout(resolve, 3000)),
  ]);
  await mcpBridge.close().catch(() => {});
  await rm(root, { recursive: true, force: true });
});

// ── AC-2：先记账、后删目录；记账失败不删目录 ──────────────────────────────
test("AC-2 待销毁记录写入失败时目录不被删除，项目保持完整", async () => {
  // 票 #528：账本在 durable 文档里，旧的 EISDIR 文件占位不再适用——
  // 改为包装 commit：对 pibox.pending-destroy 文档的访问一律失败，模拟记账写不进去。
  const originalCommit = harness.commit;
  harness.commit = function (change, ctx, options) {
    return originalCommit.call(this, async (tx) => change(new Proxy(tx, {
      get(target, prop) {
        if (prop === "doc") {
          return (token, ...rest) => {
            if (token?.definition?.kind === "pibox.pending-destroy") {
              throw new Error("注入的账本写入失败");
            }
            return target.doc(token, ...rest);
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    })), ctx, options);
  };
  try {
    const snapBefore = await boxSnapshot(harness);
    const before = await projectConversationsOf(snapBefore, FAIL_PROJECT);
    assert.ok(before.length > 0, "删除前应能看到该项目会话");

    const res = await call("/api/projects/delete", {
      method: "POST",
      body: { name: FAIL_PROJECT, confirmation: FAIL_PROJECT },
    });
    assert.equal(res.status, 500);
    assert.match(JSON.parse(res.body).error, /Failed to write the pending-destroy record|注入的账本写入失败/);

    // 目录仍在，会话仍在快照里，账本没有记录。
    const info = await stat(join(WORKSPACE, FAIL_PROJECT));
    assert.ok(info.isDirectory());
    const snapAfter = await boxSnapshot(harness);
    assert.ok((await projectConversationsOf(snapAfter, FAIL_PROJECT)).length > 0);
    assert.deepEqual(await loadPendingDestroy(), []);
  } finally {
    harness.commit = originalCommit;
  }
});

// ── AC-1/3/6：预检影响面 → 删除 → 快照立即隐藏、目录物理删除、无回收副本 ──
let oldMainId = null;
let oldRoleConvId = null;
let seededEntries = 0;
test("AC-1/3/6 预检返回影响面；删除后快照不再出现该项目会话，目录物理删除且不进回收目录", async () => {
  // 给主会话种几条历史（entries），再建一个角色会话（含属主任务），凑齐三类会话历史。
  const snapBefore = await boxSnapshot(harness);
  const main = await projectConversationsOf(snapBefore, PROJECT).find((c) => !c.owner);
  assert.ok(main, "应有项目主会话");
  oldMainId = main.id;
  const handle = await harness.conversation(Number(main.id), context);
  // 用 faux 队列回一句话，制造 user + assistant 两条 entries。
  const { getFaux } = await import("../src/model.mjs");
  getFaux().appendResponses([() => fauxAssistantMessage("收到")]);
  const submission = await handle.submit({ type: "input", content: "你好" }, context);
  const settled = await submission.wait(context);
  assert.equal(settled.status, "done");
  const page = await handle.entries({ order: "ascending" }, 100, undefined, context);
  seededEntries = page.items.length;
  assert.ok(seededEntries >= 2, "主会话应至少有 user+assistant 两条历史");

  oldRoleConvId = await createRoleConversation(harness, PROJECT, "assistant");

  // AC-6：影响面预检。
  const impact = await call("/api/projects/delete-impact", { url: `/api/projects/delete-impact?project=${PROJECT}` });
  assert.equal(impact.status, 200);
  const impactBody = JSON.parse(impact.body);
  assert.equal(impactBody.project, PROJECT);
  assert.equal(impactBody.conversations, 2, "主会话 + 角色会话");
  assert.ok(impactBody.entries >= seededEntries);
  assert.ok(impactBody.dirBytes > 0);

  // 删除。
  const res = await call("/api/projects/delete", {
    method: "POST",
    body: { name: PROJECT, confirmation: PROJECT },
  });
  assert.equal(res.status, 200);
  const body = JSON.parse(res.body);
  assert.equal(body.destroyed, true);
  assert.equal(body.conversations, 2);

  // AC-3：目录物理删除，不产生回收目录副本。
  await assert.rejects(() => stat(join(WORKSPACE, PROJECT)), /ENOENT/);
  const workspaceEntries = await readdir(WORKSPACE);
  assert.ok(!workspaceEntries.includes(".pi-box-trash"), "不应再写回收目录");

  // AC-1：快照与项目列表立即不再出现该项目任何会话。
  const snapAfter = await boxSnapshot(harness);
  assert.ok(!snapAfter.projects.includes(PROJECT));
  assert.deepEqual(await projectConversationsOf(snapAfter, PROJECT), []);

  // 账里有一条可追溯记录（不变式的前半段）。
  const ledger = await loadPendingDestroy();
  assert.equal(ledger.length, 1);
  assert.equal(ledger[0].project, PROJECT);
  assert.deepEqual(ledger[0].conversationIds.map(Number).sort((a, b) => a - b),
    [Number(oldMainId), Number(oldRoleConvId)].sort((a, b) => a - b));
});

// ── AC-5：未结束任务等不到空闲 → 409，无副作用 ────────────────────────────
test("AC-5 存在不响应中止的未结束任务时删除被拒（409），目录与账本无变化", async () => {
  const snapBefore = await boxSnapshot(harness);
  const busyMain = projectConversationsOf(snapBefore, BUSY_PROJECT).find((c) => !c.owner);
  assert.ok(busyMain, "busy 项目应有主会话");
  // 用真实定时任务链路挂一个长命令：shell 忽略 SIGTERM，中止后只能等 5s 宽限期后的 SIGKILL，
  // 远大于下面的等待预算 → 删除必须在预算内放弃并拒绝（无副作用）。
  // 票 #102：命令启动时落一个 marker 文件。inspect 里任务进入非终态可能早于
  // 命令真正启动，abort 会把尚未启动的任务直接抢占掉（立即变终态），删除就会
  // 错误地放行；等 marker 出现才能确保删除面对的是一个正在运行、且已装好
  // TERM trap 的命令（trap 必须先于 touch，否则窗口期内的 SIGTERM 会直接杀死 bash）。
  const busyMarker = join(root, "busy-cmd-started");
  const schedule = await upsertSchedule(BUSY_PROJECT, {
    name: "慢命令",
    command: {
      run: `trap '' TERM; touch ${busyMarker}; end=$((SECONDS+30)); while [ $SECONDS -lt $end ]; do sleep 0.2; done`,
      timeoutSec: 120,
    },
    cron: "0 9 * * *",
    timezone: "Asia/Shanghai",
    enabled: true,
  });
  await triggerSchedule(harness, context, BUSY_PROJECT, schedule, { scheduledAt: new Date().toISOString() });
  // 等命令真正跑起来（marker 落盘 = bash 已启动并装好 TERM trap）。
  let markerReady = false;
  for (let i = 0; i < 100 && !markerReady; i++) {
    try {
      await stat(busyMarker);
      markerReady = true;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  assert.ok(markerReady, "busy 命令应在等待预算内启动（marker 未落盘）");

  process.env.PI_BOX_PROJECT_DELETE_IDLE_MS = "300";
  try {
    const res = await call("/api/projects/delete", {
      method: "POST",
      body: { name: BUSY_PROJECT, confirmation: BUSY_PROJECT },
    });
    assert.equal(res.status, 409);
    assert.match(JSON.parse(res.body).error, /running tasks/);
  } finally {
    delete process.env.PI_BOX_PROJECT_DELETE_IDLE_MS;
  }

  // 无副作用：目录还在、账本没有 busy 项目、会话仍在快照。
  const info = await stat(join(WORKSPACE, BUSY_PROJECT));
  assert.ok(info.isDirectory());
  const ledger = await loadPendingDestroy();
  assert.ok(!ledger.some((record) => record.project === BUSY_PROJECT));
  const snapAfter = await boxSnapshot(harness);
  assert.ok(projectConversationsOf(snapAfter, BUSY_PROJECT).length > 0);
});

// ── AC-7：删除后同名重建，只有一个有效主会话 ─────────────────────────────
test("AC-7 同名重建后项目下只有一个有效主会话，旧会话不被归属判定命中", async () => {
  await mkdir(join(WORKSPACE, PROJECT), { recursive: true });
  await saveAssistantFile(PROJECT, { tools: ["read"], mcps: [], agents: [], instructions: "助理PROMPT-重建后" });
  await createProjectConversation(harness, PROJECT, context);

  const snap = await boxSnapshot(harness);
  const convs = await projectConversationsOf(snap, PROJECT);
  assert.equal(convs.length, 1, "重建后只应有一个会话（新主会话）");
  const main = convs.find((c) => !c.owner);
  assert.ok(main, "应是主会话");
  assert.notEqual(main.id, oldMainId, "必须是新建的主会话，而不是旧会话");
});

// ── AC-8：配置同步与派发不再命中已删除项目的会话 ─────────────────────────
test("AC-8 配置同步不刷新旧会话；对旧主会话的派发被拒绝", async () => {
  // 改助理配置并同步：新主会话被刷新，旧会话（含角色会话）不在刷新范围内。
  await saveAssistantFile(PROJECT, { tools: ["read"], mcps: [], agents: [], instructions: "助理PROMPT-第二次" });
  await syncAfterConfigChange(harness, { scope: "project", projectName: PROJECT, agentName: null });

  const snap = await boxSnapshot(harness);
  const newMain = (await projectConversationsOf(snap, PROJECT)).find((c) => !c.owner);
  const newAgent = await harness.snapshot(AgentDoc, Number(newMain.id), context);
  assert.match(newAgent.instructions, /第二次/, "新主会话应被同步刷新");

  // 旧主会话与旧角色会话：账里仍标记着，配置同步不应触碰它们。
  const ledger = await loadPendingDestroy();
  const oldIds = ledger.find((record) => record.project === PROJECT)?.conversationIds ?? [];
  assert.ok(oldIds.includes(Number(oldMainId)));
  for (const id of oldIds) {
    const agent = await harness.snapshot(AgentDoc, Number(id), context);
    assert.doesNotMatch(agent.instructions ?? "", /第二次/, `旧会话 #${id} 不应被同步刷新`);
  }

  // 派发守卫：向旧主会话（cwd 恰好指向重建后的同名项目）发起 spawn，应被拒绝。
  const { getFaux } = await import("../src/model.mjs");
  const faux = getFaux();
  faux.appendResponses([
    () => fauxAssistantMessage([fauxToolCall("subagent", { action: "spawn", title: "干活", name: "ghost", message: "干活" })], { stopReason: "toolUse" }),
    () => fauxAssistantMessage("派发被拒绝后的收尾"),
  ]);
  const oldHandle = await harness.conversation(Number(oldMainId), context);
  assert.ok(oldHandle, "旧主会话在离线清理前仍应可访问");
  const submission = await oldHandle.submit({ type: "input", content: "派发一个任务", requestId: "destroy-e2e-dispatch" }, context);
  const settled = await submission.wait(context);
  assert.equal(settled.status, "done", `submission 应完成：${JSON.stringify(settled)}`);
  const page = await oldHandle.entries({ order: "ascending" }, 200, undefined, context);
  const text = JSON.stringify(page.items);
  assert.match(text, /deleted or does not exist/, "派发应被守卫拒绝并留痕");
});

// ── AC-4/9：离线物理清理清零行数，且可重复执行 ───────────────────────────
test("AC-4/9 离线清理后库行数为零、账本摘除，重复执行不报错", async () => {
  const ledger = await loadPendingDestroy();
  const record = ledger.find((item) => item.project === PROJECT);
  assert.ok(record, "清理前应存在待销毁记录");
  const convIds = record.conversationIds.map(Number);

  // 清理前先抓属主任务 id（清理后会话行没了就查不到了）。
  const dbBefore = new DatabaseSync(join(DATA_DIR, "session.sqlite"));
  const placeholders = convIds.map(() => "?").join(",");
  const ownerTaskIds = dbBefore
    .prepare(`SELECT owner_task_id AS id FROM conversations WHERE id IN (${placeholders}) AND owner_task_id IS NOT NULL`)
    .all(...convIds)
    .map((row) => Number(row.id));
  const entriesBefore = Number(dbBefore
    .prepare(`SELECT count(*) AS c FROM entries WHERE conversation_id IN (${placeholders})`)
    .get(...convIds).c);
  const conversationsBefore = Number(dbBefore
    .prepare(`SELECT count(*) AS c FROM conversations WHERE id IN (${placeholders})`)
    .get(...convIds).c);
  dbBefore.close();
  assert.ok(conversationsBefore >= 2);
  assert.ok(entriesBefore >= 2, "清理前应种有历史条目");
  assert.ok(ownerTaskIds.length >= 1, "角色会话应有属主任务");

  // 票 #528：账本由调用方读出传入、清理后回写（runtime.restartRuntime 同款流程）。
  const result = await cleanDestroyedProjects(await loadPendingDestroy());
  assert.equal(result.error, null);
  assert.equal(result.projects, 1);
  assert.equal(result.conversations, conversationsBefore);
  assert.equal(result.entries, entriesBefore);
  assert.ok(result.documents >= 2, "会话元数据等文档应一并删除");
  assert.ok(result.tasks >= ownerTaskIds.length);

  // 直连 SQLite：这些会话及其 documents / entries / tasks 行数为 0。
  const db = new DatabaseSync(join(DATA_DIR, "session.sqlite"));
  const count = (sql, params) => Number(db.prepare(sql).get(...params).c);
  assert.equal(count(`SELECT count(*) AS c FROM conversations WHERE id IN (${placeholders})`, convIds), 0);
  assert.equal(count(`SELECT count(*) AS c FROM entries WHERE conversation_id IN (${placeholders})`, convIds), 0);
  assert.equal(count(`SELECT count(*) AS c FROM submissions WHERE conversation_id IN (${placeholders})`, convIds), 0);
  assert.equal(count(`SELECT count(*) AS c FROM documents WHERE scope_kind = 'conversation' AND owner_id IN (${placeholders})`, convIds), 0);
  const taskPlaceholders = ownerTaskIds.map(() => "?").join(",");
  assert.equal(count(`SELECT count(*) AS c FROM tasks WHERE id IN (${taskPlaceholders})`, ownerTaskIds), 0);
  assert.equal(count(`SELECT count(*) AS c FROM documents WHERE scope_kind = 'task' AND owner_id IN (${taskPlaceholders})`, ownerTaskIds), 0);
  db.close();

  // 账本摘除对应记录（回写失败记录，等价 runtime 的摘账步骤）。
  await savePendingDestroy(result.failedRecords);
  const after = await loadPendingDestroy();
  assert.ok(!after.some((item) => item.project === PROJECT));

  // AC-9：重复执行不报错、不重复删除、不损坏数据。
  const again = await cleanDestroyedProjects(await loadPendingDestroy());
  assert.equal(again.error, null);
  assert.equal(again.projects, 0);
  assert.equal(again.conversations, 0);
  const afterAgain = await loadPendingDestroy();
  assert.deepEqual(afterAgain.map((item) => item.project).sort(), after.map((item) => item.project).sort());
});