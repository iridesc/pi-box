// 删除会话联动停用定时任务（票 #187，父 spec #182 / ADR 0016）。
// 真实 Harness（bootRuntime 装配）+ 临时工作区/数据目录；沿用 conversation-delete.test.mjs 的模式。
//
// 覆盖（逐条对应 issue 的 AC）：
// - AC-1：删除主会话时，指向它的定时任务被停用（enabled=false，不再被调度执行）；
//         其它项目的定时任务与同项目已停用的任务不受影响；非主会话删除不触发停用。
// - AC-2：删除响应回传受影响清单（id / 名称）。
// - AC-3：停用后的任务 nextScheduleRun() 为 null（调度器按 enabled 过滤，不再触发）。
// - AC-4：停用写入失败时删除仍然成功（记账已落），失败项如实回传。
// - AC-5：被停用任务可在设置界面重新启用（upsert enabled=true）；重新启用后
//         主会话已不存在 → 按需新建一个同 cwd 的主会话，triggerSchedule 正常提交。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-schedule-delete-"));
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
await mkdir(join(root, "data"), { recursive: true });
await writeFile(join(root, "mcp.json"), JSON.stringify({ mcpServers: {} }));

const DATA_DIR = join(root, "data");
const WORKSPACE = join(root, "workspace");

// 隔离断言——绝不触碰生产数据目录。
assert.ok(root.startsWith(tmpdir()), "临时根目录应在系统 tmpdir 下");
assert.ok(DATA_DIR.startsWith(root), "DATA_DIR 必须在本次临时根目录内");
assert.ok(!DATA_DIR.includes("/home/agent/.pi-boxd"), "绝不能指向生产数据目录");

const { initProvider } = await import("../src/model.mjs");
const { saveAssistantFile, listProjects } = await import("../src/agents.mjs");
const { createRoleConversation } = await import("../src/harness.mjs");
const { boxSnapshot } = await import("../src/box-snapshot.mjs");
const { bootRuntime, getRuntime } = await import("../src/runtime.mjs");
const { buildExtraRoutes } = await import("../src/routes.mjs");
const { isConversationPendingDestroy } = await import("../src/project-destroy.mjs");
const { listSchedules, nextScheduleRun, triggerSchedule, findSchedulesPointingToConversation, disableSchedules } = await import("../src/schedules.mjs");

const PROJECT_A = "sched-del-a";
const PROJECT_B = "sched-del-b";
const PROJECT_C = "sched-del-c"; // AC-4：停用写入失败的场景
for (const project of [PROJECT_A, PROJECT_B, PROJECT_C]) {
  await mkdir(join(WORKSPACE, project), { recursive: true });
}
await initProvider();

// 票 #156：定义存储在数据库 —— 先起 runtime（绑定存储层），再写助理种子。
const rt = await bootRuntime();
let harness = rt.harness;
let context = rt.context;
const { createProjectConversation } = await import("../src/project-conversation.mjs");
for (const project of [PROJECT_A, PROJECT_B, PROJECT_C]) {
  await saveAssistantFile(project, { tools: ["read"], mcps: [], agents: [], instructions: "助理PROMPT" });
  await createProjectConversation(harness, project, context);
}
harness.resume();

let routes = buildExtraRoutes(harness, context, null);

function mockRes() {
  return {
    status: null, headers: null, body: "", ended: false,
    writeHead(code, headers) { this.status = code; this.headers = headers; return this; },
    end(chunk) { if (chunk !== undefined) this.body += chunk; this.ended = true; return this; },
  };
}

async function call(path, { method = "GET", body } = {}) {
  const live = getRuntime();
  routes = buildExtraRoutes(live.harness, live.context, null);
  const req = { method, url: path, headers: { host: "x" } };
  if (body !== undefined) {
    const payload = JSON.stringify(body);
    req[Symbol.asyncIterator] = async function* () { yield payload; };
  }
  const route = routes[path.split("?")[0]];
  assert.ok(route, `路由不存在：${path}`);
  await route.handler(req, res = mockRes());
  return res;
}
let res;

test.after(async () => {
  try {
    await getRuntime().harness.close(getRuntime().context);
    await getRuntime().mcpBridge.close();
  } catch { /* 清理失败不影响测试结论 */ }
  await rm(root, { recursive: true, force: true });
});

const ids = {};

test("种子：三个项目各有主会话；A 有两条启用 + 一条已停用任务，B 有一条启用任务", async () => {
  const snap = await boxSnapshot(harness);
  for (const project of [PROJECT_A, PROJECT_B, PROJECT_C]) {
    const main = snap.conversations.filter((c) => c.project === project).find((c) => !c.owner);
    assert.ok(main, `${project} 应有项目主会话`);
    ids[project] = Number(main.id);
  }

  const daily = { type: "daily", time: "09:00" };
  const a1 = await call("/api/schedules", { method: "POST", body: { project: PROJECT_A, name: "A-LLM", rule: daily, llm: { prompt: "干活" } } });
  assert.equal(a1.status, 200);
  ids.a1 = JSON.parse(a1.body).schedule.id;
  const a2 = await call("/api/schedules", { method: "POST", body: { project: PROJECT_A, name: "A-CMD", rule: daily, command: { run: "echo hi" } } });
  assert.equal(a2.status, 200);
  ids.a2 = JSON.parse(a2.body).schedule.id;
  const a3 = await call("/api/schedules", { method: "POST", body: { project: PROJECT_A, name: "A-off", rule: daily, command: { run: "echo off" }, enabled: false } });
  assert.equal(a3.status, 200);
  ids.a3 = JSON.parse(a3.body).schedule.id;
  const b1 = await call("/api/schedules", { method: "POST", body: { project: PROJECT_B, name: "B-keep", rule: daily, llm: { prompt: "继续干活" } } });
  assert.equal(b1.status, 200);
  ids.b1 = JSON.parse(b1.body).schedule.id;
});

test("AC-1 前置：findSchedulesPointingToConversation 只认运行 home（主会话）", async () => {
  const pointingA = await findSchedulesPointingToConversation(harness, context, ids[PROJECT_A]);
  assert.deepEqual(pointingA.map((s) => s.id).sort(), [ids.a1, ids.a2].sort(), "主会话被指向 → 该项目启用中的任务全在清单里");
  assert.ok(pointingA.every((s) => s.project === PROJECT_A));
  // 已停用的不在「停用清单」里（无需重复停用）
  assert.ok(!pointingA.some((s) => s.id === ids.a3));

  // 非主会话 → 空清单（删除不波及其它定时任务）
  const roleConvId = Number(await createRoleConversation(harness, PROJECT_B, "assistant"));
  ids.roleB = roleConvId;
  const pointingRole = await findSchedulesPointingToConversation(harness, context, roleConvId);
  assert.deepEqual(pointingRole, []);
});

test("AC-1/AC-2：删除 A 的主会话 → 指向它的任务被停用并回传清单；B 的任务不受影响", async () => {
  const del = await call("/api/conversation/delete", { method: "POST", body: { conversationId: ids[PROJECT_A] } });
  assert.equal(del.status, 200, del.body);
  const result = JSON.parse(del.body);
  assert.equal(result.ok, true);
  assert.equal(result.conversationId, ids[PROJECT_A]);
  // AC-2：回传受影响清单（至少含 id 与名称）
  const disabledIds = result.disabledSchedules.map((s) => s.id).sort();
  assert.deepEqual(disabledIds, [ids.a1, ids.a2].sort());
  for (const item of result.disabledSchedules) {
    assert.equal(typeof item.id, "string");
    assert.ok(item.name.length > 0);
  }
  assert.deepEqual(result.scheduleDisableFailures, []);

  // AC-1：A 项目两条任务已停用
  const aStore = await listSchedules(PROJECT_A);
  const byId = new Map(aStore.schedules.map((s) => [s.id, s]));
  assert.equal(byId.get(ids.a1).enabled, false, "A-LLM 应被停用");
  assert.equal(byId.get(ids.a2).enabled, false, "A-CMD 应被停用");
  assert.equal(byId.get(ids.a3).enabled, false, "本来就停用的任务保持停用");

  // AC-1：B 项目的任务不受影响
  const bStore = await listSchedules(PROJECT_B);
  assert.equal(bStore.schedules.find((s) => s.id === ids.b1).enabled, true, "B-keep 不应被波及");
});

test("AC-1：删除非主会话（B 的角色会话）→ 无任务被停用", async () => {
  const del = await call("/api/conversation/delete", { method: "POST", body: { conversationId: ids.roleB } });
  assert.equal(del.status, 200, del.body);
  const result = JSON.parse(del.body);
  assert.deepEqual(result.disabledSchedules, []);
  const bStore = await listSchedules(PROJECT_B);
  assert.equal(bStore.schedules.find((s) => s.id === ids.b1).enabled, true);
});

test("AC-3：被停用的任务不再被调度（nextScheduleRun 为 null）", async () => {
  const aStore = await listSchedules(PROJECT_A);
  for (const id of [ids.a1, ids.a2]) {
    const schedule = aStore.schedules.find((s) => s.id === id);
    assert.equal(schedule.enabled, false);
    assert.equal(nextScheduleRun(schedule), null, "停用任务没有下次执行时间");
  }
  // 对照：B 的启用任务仍有下次执行时间
  const bStore = await listSchedules(PROJECT_B);
  assert.ok(bStore.schedules.find((s) => s.id === ids.b1).nextRunAt, "启用任务应有 nextRunAt");
});

test("AC-4：停用写入失败时删除仍成功，失败项如实回传", async () => {
  // 造一条 C 项目的任务
  const daily = { type: "daily", time: "10:00" };
  const c1res = await call("/api/schedules", { method: "POST", body: { project: PROJECT_C, name: "C-task", rule: daily, command: { run: "echo c" } } });
  assert.equal(c1res.status, 200);
  const c1 = JSON.parse(c1res.body).schedule.id;

  // 票 #528：store 已迁 durable 文档，旧的 EISDIR 文件注入不再适用——
  // 改为包装 commit 的 tx：pibox.schedule-stores 文档「读放行、写拒绝」
  // （等价于旧实现「读文件成功、保存 schedules.json 失败」：内存里已算出的
  // 停用清单进入 failed 回传，落库失败）。其它文档（记账账本等）照常提交。
  const originalCommit = harness.commit;
  harness.commit = function (change, ctx, options) {
    return originalCommit.call(this, async (tx) => change(new Proxy(tx, {
      get(target, prop) {
        if (prop === "doc") {
          return async (token, ...rest) => {
            const draft = await target.doc(token, ...rest);
            if (token?.definition?.kind !== "pibox.schedule-stores") return draft;
            return new Proxy(draft, {
              set() { throw new Error("注入的停用写入失败"); },
              get(inner, key) {
                const value = Reflect.get(inner, key, inner);
                return typeof value === "function" ? value.bind(inner) : value;
              },
            });
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    })), ctx, options);
  };

  const del = await call("/api/conversation/delete", { method: "POST", body: { conversationId: ids[PROJECT_C] } });
  assert.equal(del.status, 200, `停用失败不应让删除失败：${del.body}`);
  const result = JSON.parse(del.body);
  assert.equal(result.ok, true);
  assert.deepEqual(result.disabledSchedules, [], "写入失败时不算停用成功");
  assert.equal(result.scheduleDisableFailures.length, 1);
  assert.equal(result.scheduleDisableFailures[0].id, c1);
  assert.equal(result.scheduleDisableFailures[0].name, "C-task");
  assert.ok(result.scheduleDisableFailures[0].error, "失败项应带错误信息");
  // 记账主路径仍然完成（先记账后隐藏的语义不被停用失败影响）
  harness.commit = originalCommit;
  assert.ok(await isConversationPendingDestroy(ids[PROJECT_C]), "删除记账应已落盘");
});

test("AC-4 单元：disableSchedules 只动名单内任务、空名单零动作", async () => {
  const daily = { type: "daily", time: "11:00" };
  const r1 = await call("/api/schedules", { method: "POST", body: { project: PROJECT_B, name: "B-extra-1", rule: daily, command: { run: "echo 1" } } });
  const r2 = await call("/api/schedules", { method: "POST", body: { project: PROJECT_B, name: "B-extra-2", rule: daily, command: { run: "echo 2" } } });
  const id1 = JSON.parse(r1.body).schedule.id;
  const id2 = JSON.parse(r2.body).schedule.id;

  const only1 = await disableSchedules(PROJECT_B, [id1]);
  assert.deepEqual(only1.disabled.map((s) => s.id), [id1]);
  assert.deepEqual(only1.failed, []);
  const empty = await disableSchedules(PROJECT_B, []);
  assert.deepEqual(empty.disabled, []);

  const store = await listSchedules(PROJECT_B);
  const byId = new Map(store.schedules.map((s) => [s.id, s]));
  assert.equal(byId.get(id1).enabled, false);
  assert.equal(byId.get(id2).enabled, true, "名单外任务不受影响");
  assert.equal(byId.get(ids.b1).enabled, true);
});

test("AC-5：重新启用后主会话已删 → 按需新建主会话并正常提交（不再落 failed）", async () => {
  // 重新启用 A-LLM（设置界面的启用路径 = upsert enabled:true）
  const re = await call("/api/schedules", {
    method: "POST",
    body: { project: PROJECT_A, id: ids.a1, name: "A-LLM", rule: { type: "daily", time: "09:00" }, llm: { prompt: "干活" }, enabled: true },
  });
  assert.equal(re.status, 200, re.body);
  assert.equal(JSON.parse(re.body).schedule.enabled, true);

  // 主会话已随删除销毁 → triggerSchedule 按需新建一个同 cwd 的主会话，任务照常提交
  const schedule = (await listSchedules(PROJECT_A)).schedules.find((s) => s.id === ids.a1);
  const run = await triggerSchedule(harness, context, PROJECT_A, schedule);
  assert.equal(run.status, "submitted");
  const snap = await boxSnapshot(harness);
  const newMain = snap.conversations.filter((c) => c.project === PROJECT_A).find((c) => !c.owner);
  assert.ok(newMain, "缺主会话时触发定时任务应按需新建一个项目主会话");
  assert.notEqual(Number(newMain.id), ids[PROJECT_A], "新主会话是新 id，不是已删的旧主会话");
  const { runs } = await listSchedules(PROJECT_A);
  const recorded = runs.find((item) => item.scheduleId === ids.a1);
  assert.equal(recorded.status, "submitted", "运行记录正常落盘（不再落 failed）");
});
