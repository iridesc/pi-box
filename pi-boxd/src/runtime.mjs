// 运行时可替换装配：Harness / Context / MCP 桥 / 定时任务调度器。
//
// 维护流程（系统维护）需要在**不重启容器**的前提下重建 Harness：
//   scheduler.close() → 中止运行中的任务 → harness.close()（含 Storage）
//   → 清理 SQLite + VACUUM（此时无连接）→ 重新 createHarness() → 恢复调度
//
// 为了让 routes / web 层不用改成 getter，这里导出 `harness` / `context` / `mcpBridge`
// 三个**转发 Proxy**：读取时总是取当前运行时的目标对象并绑定 this。
import { cleanDatabase, dueForAutoMaintenance, loadMaintenanceConfig, pruneAllLogs, recordMaintenanceRun } from "./maintenance.mjs";
import { pruneExpiredSessions } from "./auth-sessions.mjs";
import { DATA_DIR } from "./paths.mjs";
import { backupDatabase, dueForAutoBackup, loadBackupConfig } from "./backup.mjs";
import { cleanDestroyedProjects, cleanOrphanConversations, loadPendingDestroy, savePendingDestroy } from "./project-destroy.mjs";
import { reconcileOnBoot, createHarness, syncAllConfig, closeModelGate, closeToolWatchdog } from "./harness.mjs";
import { boxSnapshot, boxSnapshotParts } from "./box-snapshot.mjs";
import { listProjects } from "./agents.mjs";
import { startProjectScheduler } from "./schedules.mjs";
import { listDegraded, loadDegraded, repairGuidance, setRecoveryTrigger } from "./resilience.mjs";
import { versionOf } from "./snapshot-cache.mjs";
import { emptyModelRuns } from "./model-runs.mjs";
import { getHasKey, currentModel } from "./model.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let current = null;
let scheduler = null;
let maintenance = null;

export class MaintenanceError extends Error {
  constructor(message) {
    super(message);
    this.code = "MAINTENANCE";
  }
}

function target() {
  if (!current) throw new MaintenanceError("Service is not ready yet");
  return current;
}

function forwardProxy(getTarget) {
  return new Proxy(
    {},
    {
      get(_t, prop) {
        const value = getTarget()[prop];
        return typeof value === "function" ? value.bind(getTarget()) : value;
      },
      set(_t, prop, value) {
        getTarget()[prop] = value;
        return true;
      },
      has(_t, prop) {
        return prop in getTarget();
      },
      ownKeys() {
        return Reflect.ownKeys(getTarget());
      },
      getOwnPropertyDescriptor(_t, prop) {
        const descriptor = Object.getOwnPropertyDescriptor(getTarget(), prop);
        return descriptor ? { ...descriptor, configurable: true } : undefined;
      },
    },
  );
}

/** 转发到当前 Harness（维护期间指向重建后的新实例）。 */
export const harness = forwardProxy(() => target().harness);
/** 转发到 chorus Context（进程内固定，但走代理以便统一取值）。 */
export const context = forwardProxy(() => target().context);
/** 转发到当前 MCP 桥（跟随 Harness 一起重建）。 */
export const mcpBridge = forwardProxy(() => target().mcpBridge);

export function getRuntime() {
  return target();
}

export function getMaintenance() {
  return maintenance;
}

export function isMaintenance() {
  return maintenance !== null;
}

async function boot() {
  // 会话级故障隔离（票 #75）：启动对账时若撞上坏会话，它会被标成降级（从正常列表隔离）；
  // 但那次失败已经把刚开的 durable 会话打成 failed —— 关掉、重建 harness 再来一次（这次跳过降级会话）。
  // 最多重试 3 次（对应最多 3 个坏会话），避免坏数据把启动卡死。
  //
  // 票 #84 / 票 #528：降级登记表在 durable 文档里（createHarness 已绑定存储），载入挪到
  // 每次 createHarness 之后：进程重启后已知坏会话直接跳过（不用重新撞一遍 failed 才
  // 重建 harness），启动重试预算只花在**新**坏会话上；人工隔离标记（isolated:true）
  // 也不会因为重启丢内存而被自动标记覆盖（文档里存着）。
  for (let attempt = 0; ; attempt += 1) {
    const rt = await createHarness();
    try {
      await loadDegraded();
      await reconcileOnBoot(rt.harness);
      rt.harness.resume();
      // 票 #209 AC-8：重启后闸门账本清空，按 durable 的活跃运行重建（恢复出来的未完成运行计入占用）。
      await rt.modelGate?.rebuildFromDurable?.(rt.harness, rt.context).catch((error) => {
        console.error("[model-gate] 重建账本失败:", error?.message ?? error);
      });
      scheduler = startProjectScheduler({ harness: rt.harness, context: rt.context, listProjects });
      current = rt;
      return rt;
    } catch (error) {
      closeModelGate(rt);
      closeToolWatchdog(rt);
      await rt.harness.close(rt.context).catch(() => {
        // 判据：启动失败路径上的尽力关闭——close 失败不掩盖真实 error，error 照常处理。
      });
      await rt.mcpBridge.close?.().catch?.(() => {});
      if (error?.code !== "CONVERSATION_DEGRADED" || attempt >= 2) throw error;
      console.error(`[boot] 启动时发现坏会话，重建 harness 后重试（第 ${attempt + 1} 次）`);
    }
  }
}

/** 首次启动。 */
export async function bootRuntime() {
  if (current) return current;
  return boot();
}

/**
 * 维护窗口：停调度 → 中止任务 → 关 Harness → 清理 + VACUUM → 重建 Harness。
 * 任何一步失败都保证服务被重新拉起（finally 里补齐 boot）。
 */
export async function restartRuntime({ reason = "manual", retentionDays, vacuum, orphanConversationIds, skipClean = false, onStep = () => {} } = {}) {
  if (maintenance) throw new MaintenanceError("A maintenance task is already in progress");
  const startedAt = new Date();
  maintenance = { startedAt: startedAt.toISOString(), reason, step: "stopping-scheduler" };
  const step = (name) => {
    maintenance.step = name;
    onStep(name);
  };
  let cleaned = null;
  let destroyed = null;
  let orphans = null;
  const previous = current;
  try {
    step("stopping-scheduler");
    scheduler?.close();
    scheduler = null;

    // 1) 中止运行中的任务；给它们一点时间收尾（命令进程会被 runtime.signal 杀掉）
    step("aborting-tasks");
    if (previous) {
      try {
        const inspection = await previous.harness.inspect(previous.context);
        // inspect() 返回的都是未完成任务；任务 id 在 record 上（TaskInspection = { record, state }）。
        // 旧写法读 task.id / task.status（都是 undefined）：abortTask(undefined) 会把 Session 打成 storage_failed。
        const liveTaskIds = (inspection?.tasks ?? [])
          .map((task) => task.record?.id ?? task.id)
          .filter((id) => id != null);
        await Promise.allSettled(liveTaskIds.map((id) => previous.harness.abortTask(id, previous.context)));
        if (liveTaskIds.length > 0) {
          await Promise.race([previous.harness.waitForIdle(previous.context), sleep(8000)]);
        }
      } catch (error) {
        console.error("[maintenance] 中止运行中任务失败:", error?.message ?? error);
      }
    }

    // 1.5) durable 文档在 Harness 关闭期间不可用（票 #528）：待销毁账本与
    // 维护配置（数据库清理的保留期回落）都在关库前读好；账本摘账回写挪到
    // finally 重建之后。
    step("reading-config-docs");
    let pendingRecords = [];
    try {
      pendingRecords = await loadPendingDestroy();
    } catch (error) {
      console.error("[maintenance] 待销毁账本读取失败，本轮跳过物理销毁:", error?.message ?? error);
    }
    let maintenanceConfig = null;
    try {
      maintenanceConfig = await loadMaintenanceConfig();
    } catch (error) {
      console.error("[maintenance] 维护配置读取失败，清理按缺省值执行:", error?.message ?? error);
    }

    // 2) 关闭 Harness（含 Storage；WAL 在此 TRUNCATE，之后才轮到 VACUUM 独占）
    step("closing-harness");
    if (previous) {
      // 票 #209：闸门账本随运行时关闭而清空（内存账本），重建后的运行时按活跃运行重建。
      closeModelGate(previous);
      closeToolWatchdog(previous);
      const closed = await Promise.race([
        previous.harness.close(previous.context).then(() => true),
        sleep(15000).then(() => false),
      ]);
      if (!closed) console.error("[maintenance] 关闭 Harness 超时，仍继续清理（压缩可能失败）");
    }
    current = null;

    // 3) 清理 + 压缩（skipClean：会话级故障恢复只重建运行时不清理 —— 不删/不改会话数据，保留现场）
    if (!skipClean) {
      // 票 #186 AC-5：待销毁窗口（reason "project-destroy"）不额外触发全局保留期
      // 清理与 VACUUM（那是每日清理的职责）；单次销毁只做账本内的删除（步骤 4）。
      if (reason !== "project-destroy") {
        step("cleaning-database");
        cleaned = await cleanDatabase({ retentionDays, vacuum, config: maintenanceConfig });
      }

      // 4) 已删项目的离线物理清理（ADR 0004：按待销毁记录清库；幂等）。
      // 票 #528：账本只读不写——摘账在 finally 重建 Harness 后回写。
      step("cleaning-destroyed-projects");
      destroyed = await cleanDestroyedProjects(pendingRecords);

      // 5) 人工确认的孤儿会话清理（票 #42）：只删请求时明确携带的会话 id；幂等。
      if (orphanConversationIds?.length > 0) {
        step("cleaning-orphan-conversations");
        orphans = await cleanOrphanConversations(orphanConversationIds);
      }
    }

    step("starting-harness");
  } finally {
    // 无论清理是否成功，都必须把服务拉起来
    try {
      await boot();
    } catch (error) {
      console.error("[maintenance] 重建 Harness 失败，重试一次:", error?.message ?? error);
      await sleep(1000);
      await boot();
    }
    // 票 #528：维护窗口内 durable 文档不可用，两类回写都挪到重建之后——
    // ① 物理清理的摘账（库打开成功才回写；失败记录留到下一轮重试）；
    // ② 数据库清理的 lastRuns 记录。
    if (destroyed?.ledgerUpdated) {
      try {
        await savePendingDestroy(destroyed.failedRecords);
      } catch (error) {
        destroyed.error = `Cleanup completed but failed to remove the ledger entry: ${error instanceof Error ? error.message : String(error)}`;
      }
    }
    if (cleaned) {
      try {
        await recordMaintenanceRun("database", cleaned);
      } catch (error) {
        console.error("[maintenance] lastRuns.database 回写失败:", error?.message ?? error);
      }
    }
    maintenance = null;
  }

  return {
    reason,
    startedAt: startedAt.toISOString(),
    durationMs: Date.now() - startedAt.getTime(),
    result: cleaned,
    destroyedProjects: destroyed,
    orphanConversations: orphans,
  };
}

// ── 会话级故障后的自动恢复（票 #75 / ADR 0010）────────────────────────────
// 单个会话的文档物化失败会把整个 durable 会话置为 failed（storage_failed）—— 之后所有提交
// 都报 "Session failed after a storage error"。恢复方式只有「关掉再重建运行时」：
//   restartRuntime({ reason: "session-failed", skipClean: true })  —— 不清理数据，保留现场
// 恢复期间 maintenance 状态被置上 → 路由 503 + 状态接口返回维护态快照（不是 500）。
// 恢复失败时记下失败状态，供运维看可执行的修复指引（resilience.repairGuidance）。
let recoveryPromise = null;
let recoveryState = { failed: false, error: null, at: null, conversationId: null };

/** 取自动恢复的状态（failed / error / at / conversationId）。 */
export function getRecoveryState() {
  return recoveryState;
}

/** 清掉恢复失败记录（人工重试 / 重新检查通过后）。 */
export function clearRecoveryFailure() {
  recoveryState = { failed: false, error: null, at: null, conversationId: null };
}

/**
 * 会话级故障触发的自动恢复：重建运行时（不清理数据）。
 * 并发请求合并到同一次恢复上；返回 Promise<boolean>：true=恢复后运行时已可用，
 * false=恢复失败（详情在 getRecoveryState）或当前已有其它维护在跑。
 */
export function requestRuntimeRecovery({ reason = "session-failed", conversationId = null } = {}) {
  if (recoveryPromise) return recoveryPromise;
  if (maintenance) return Promise.resolve(false);
  recoveryPromise = restartRuntime({ reason, skipClean: true })
    .then(() => {
      recoveryState = { failed: false, error: null, at: null, conversationId: null };
      console.log(`[recovery] 运行时已重建（${reason}${conversationId === null ? "" : `，会话 #${conversationId}`}）`);
      return true;
    })
    .catch((error) => {
      recoveryState = {
        failed: true,
        error: error instanceof Error ? error.message : String(error),
        at: new Date().toISOString(),
        conversationId,
      };
      console.error(`[recovery] 运行时重建失败：${recoveryState.error}`);
      return false;
    })
    .finally(() => {
      recoveryPromise = null;
    });
  return recoveryPromise;
}

/** 恢复中（有恢复任务在跑）？ */
export function isRecovering() {
  return recoveryPromise !== null;
}

// 把自动恢复能力注册进 resilience：harness.boxSnapshot 遇到会话级故障时通过它请求重建运行时
// （harness 不直接 import runtime，避开循环依赖）。
setRecoveryTrigger((info) => requestRuntimeRecovery(info));

// ── 票 #185：上一份可用快照缓存（维护态快照 = 上一份可用快照 + 维护标记）──────────
// 每次快照入口（/api/state 展平读取 / SSE parts 通道）成功后把结果缓存下来（parts 形状）；
// 维护窗口期间 maintenanceSnapshot() 复用这份缓存而不是返回空壳（GLOSSARY「维护态快照」：
// 不以空值冒充正常语义——不返回空的项目/会话列表、不把凭据置成未配置）。
// 只缓存成功的快照；维护结束后入口自动恢复实时快照（缓存随之刷新）。
let lastGoodParts = null;

/** 展平形状（/api/state）→ parts 形状：静态块字段名与块内字段名一致（#57 约定），可直接还原。 */
function partsFromFlat(flat) {
  const {
    agentsByProject, projectIcons, projectReportsEnabled,
    assistantByProject, schedulesByProject,
    availableTools, toolCatalog, mcpCatalog,
    staticVersions,
    ...dynamic
  } = flat;
  return {
    dynamic,
    static: {
      blocks: {
        agents: { agentsByProject },
        assistants: { assistantByProject },
        icons: { projectIcons, projectReportsEnabled },
        schedules: { schedulesByProject },
        tools: { availableTools, toolCatalog, mcpCatalog },
      },
      versions: staticVersions ?? {},
    },
  };
}

/**
 * 维护标记（票 #185 AC-4：形状稳定可断言，事件流与一次性读取同一套语义）：
 *   { startedAt: ISO 时间, reason: 原因, step: 当前步骤, recovering: 是否故障恢复 } | null
 */
function maintenanceMarker() {
  return maintenance
    ? {
        startedAt: maintenance.startedAt,
        reason: maintenance.reason,
        step: maintenance.step,
        recovering: isRecovering(),
      }
    : null;
}

/**
 * 维护态快照：维护窗口（系统维护 / 故障恢复的运行时重建）期间 `/api/state` 与 SSE parts
 * 通道的响应。200 + 上一份可用快照 + maintenance / recovery 信息（不是 500，也不是空壳）。
 * 没有缓存时（启动后还没成功过快照）退回空形状，但凭据 / 模型状态取 model.mjs 的进程级
 * 实时状态（票 #185 AC-2：维护期间不出现「凭据未配置」语义）。
 */
export function maintenanceSnapshot() {
  const failed = recoveryState.failed;
  const marker = maintenanceMarker();
  const recovery = failed
    ? { failed: true, error: recoveryState.error, at: recoveryState.at, conversationId: recoveryState.conversationId }
    : { failed: false, error: null, at: null, conversationId: null };

  if (lastGoodParts) {
    // 票 #185 AC-1：动态块内容取上一份可用快照；降级登记 / 修复指引是进程级状态，取实时值。
    return {
      dynamic: {
        ...lastGoodParts.dynamic,
        degradedConversations: listDegraded(),
        repair: repairGuidance(),
        maintenance: marker,
        recovery,
      },
      static: lastGoodParts.static,
    };
  }

  // 无缓存兜底：空的静态块（版本号空）等价于旧版的空字段（agentsByProject: {} / availableTools: [] ...）。
  const staticBlocks = {
    agents: { agentsByProject: {} },
    assistants: { assistantByProject: {} },
    icons: { projectIcons: {}, projectReportsEnabled: {} },
    schedules: { schedulesByProject: {} },
    tools: { availableTools: [], toolCatalog: [], mcpCatalog: [] },
  };
  const versions = {};
  for (const [name, data] of Object.entries(staticBlocks)) versions[name] = versionOf(data);
  return {
    dynamic: {
      conversations: [],
      taskGraph: null,
      // 票 #185 AC-2：凭据 / 模型状态是进程级的（model.mjs），维护窗口不清空它们。
      model: currentModel,
      hasKey: getHasKey(),
      projects: [],
      metaProject: "meta",
      metaDir: null,
      agentsStatus: {},
      assistantStatus: {},
      // 票 #211：维护态下没有运行可列，给空形状保持字段一致。
      modelRuns: emptyModelRuns(),
      degradedConversations: listDegraded(),
      repair: repairGuidance(),
      maintenance: marker,
      recovery,
    },
    static: { blocks: staticBlocks, versions },
  };
}

/**
 * MCP 看门狗：定期重连失败的 MCP server。
 *
 * 为什么要它：MCP 只在启动和配置变更时握手一次。外部服务比 pi-boxd 晚起、或者临时挂掉时，
 * 那条 server 会永远停在「连不上」——配置还在、工具却消失，用户只能重启容器。
 * 这里每隔一段时间重连一次需要自愈的 server：断开的，以及**已连接但最后一次调用报过
 * session 过期**的（票 #139 AC-3）——候选筛选在 `bridge.retryFailed()` 里（`isRetryCandidate`），
 * 看门狗不再自己做 `connected === false` 判断，否则 session 过期的 server 会被永远跳过。
 */
export function startMcpWatchdog({ intervalMs = 60_000 } = {}) {
  let running = false;
  let closed = false;
  const tick = async () => {
    if (running || closed || maintenance) return;   // 维护窗口内 harness 正在重建，别插手
    running = true;
    try {
      const rt = current;
      if (!rt?.mcpBridge) return;
      const result = await rt.mcpBridge.retryFailed();
      if (result.recovered.length === 0) return;
      console.log(`[mcp] 重连成功：${result.recovered.join(", ")}`);
      // 已存在的会话里，agent 的工具集是创建时的快照：刷新一下才能用上恢复的 MCP。
      // （codemode 描述里的 namespace 由 bridge 自己维护 pending 声明，无需额外同步。）
      await syncAllConfig(rt.harness);
    } catch (error) {
      console.error("[mcp] 重连失败：", error?.message ?? error);
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => tick().catch(console.error), intervalMs);
  timer.unref?.();
  return { close: () => { closed = true; clearInterval(timer); }, tick };
}

/** 定时系统维护：备份（在线，先做）+ 日志 / 登录会话过期清理（在线）+ 待销毁物理销毁 / 数据库清理（维护窗口，需空闲）。
 * 全部动作共用同一个「每天到点一次」判定 dueForAutoMaintenance（同一 autoMaintenanceAt，票 #447/#449）。 */
export function startMaintenanceScheduler({ intervalMs = 60_000 } = {}) {
  let running = false;
  let closed = false;
  const tick = async () => {
    if (running || closed || maintenance) return;
    running = true;
    try {
      const config = await loadMaintenanceConfig();
      // 时间点唯一来源：database.autoMaintenanceAt（票 #447 AC-3 / #449）；各路径只传自己的开关与 lastRuns.*。

      // 备份（在线，先于一切清理动作）：备份是清理前的快照，顺序不能反（票 #449 AC-2）。
      const backupConfig = await loadBackupConfig();
      if (dueForAutoBackup(backupConfig, config, backupConfig.lastRun)) {
        try {
          const record = await backupDatabase();
          console.log(`[maintenance] 已备份会话库：${record.name}（${(record.bytes / 1024).toFixed(1)} KB）`);
        } catch (error) {
          console.error("[maintenance] 自动备份失败:", error?.message ?? error);
        }
      }

      // 日志：每天到点按规则清理一次（在线、无中断）。
      if (dueForAutoMaintenance({ autoMaintenance: config.logs.autoPrune, autoMaintenanceAt: config.database.autoMaintenanceAt }, config.lastRuns.logs)) {
        const result = await pruneAllLogs({ config });
        if (result.removedFiles > 0) {
          console.log(`[maintenance] 自动清理日志：${result.removedFiles} 个文件，释放 ${(result.freedBytes / 1024 / 1024).toFixed(1)} MB`);
        }
      }

      // 登录会话过期清理：每天到点一次（在线）；文件不存在 / 读失败不影响其它清理（票 #447 AC-7）。
      if (dueForAutoMaintenance({ autoMaintenance: config.database.autoMaintenance, autoMaintenanceAt: config.database.autoMaintenanceAt }, config.lastRuns.authSessions)) {
        try {
          const removed = await pruneExpiredSessions();
          await recordMaintenanceRun("authSessions", { at: new Date().toISOString(), removed });
          if (removed > 0) console.log(`[maintenance] 自动清理登录会话：删除 ${removed} 个过期条目`);
        } catch (error) {
          console.error("[maintenance] 登录会话过期清理失败:", error?.message ?? error);
        }
      }

      // 待销毁物理销毁与数据库清理都需要维护窗口（restartRuntime），且必须空闲。
      const destroyDue = dueForAutoMaintenance({ autoMaintenance: config.database.autoMaintenance, autoMaintenanceAt: config.database.autoMaintenanceAt }, config.lastRuns.pendingDestroy);
      const dbDue = dueForAutoMaintenance({ autoMaintenance: config.database.autoMaintenance, autoMaintenanceAt: config.database.autoMaintenanceAt }, config.lastRuns.database);
      if (!destroyDue && !dbDue) return;
      const rt = current;
      if (!rt) return;
      const inspection = await rt.harness.inspect(rt.context);
      // inspect() 返回的都是未完成任务（无需再按 status 过滤；旧过滤读的字段不存在）。
      const liveTasks = inspection?.tasks ?? [];
      const busySubmissions = (inspection?.submissions ?? []).filter((item) => item.status === "queued" || item.status === "placed");
      if (liveTasks.length > 0 || busySubmissions.length > 0) {
        return; // 有任务在跑，等下一轮
      }

      // 待销毁（ADR 0004 项目删除 + ADR 0016 会话删除共用同一账本）：到点才做；
      // 用户侧「记账即隐藏」不变，物理销毁延后到每天的时间点。优先于数据库清理，
      // 销毁窗口不触发保留期清理（票 #186 AC-5）；数据库清理留在下一个空闲窗口。
      if (destroyDue) {
        await restartRuntime({ reason: "project-destroy" });
        await recordMaintenanceRun("pendingDestroy", { at: new Date().toISOString() });
        return;
      }

      const out = await restartRuntime({
        reason: "auto",
        retentionDays: config.database.retentionDays,
        vacuum: config.database.vacuum,
      });
      console.log(
        `[maintenance] 自动清理数据库完成：删除 ${out.result?.tasks ?? 0} 个任务、${out.result?.conversations ?? 0} 个会话，` +
          `${((out.result?.sizeBefore ?? 0) / 1024 / 1024).toFixed(1)} MB → ${((out.result?.sizeAfter ?? 0) / 1024 / 1024).toFixed(1)} MB，耗时 ${out.durationMs} ms`,
      );
    } catch (error) {
      console.error("[maintenance] 自动维护失败:", error?.message ?? error);
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => tick().catch(console.error), intervalMs);
  timer.unref?.();
  return { close: () => { closed = true; clearInterval(timer); }, tick };
}

/**
 * 状态快照入口（/api/state 用，展平形状）：
 * - 维护窗口 / 会话级故障自动恢复期间：给「明确维护态」快照（票 #185：上一份可用快照 +
 *   maintenance 标记，不是 500 也不是空壳）；
 * - 其余：走 boxSnapshot（已逐会话容错：坏会话降级、其余会话照常），成功后缓存为
 *   「上一份可用快照」（票 #185，供维护窗口复用）；
 * - boxSnapshot 本身仍抛错（例：会话已 failed 但恢复还没来得及跑）→ 也给维护态快照，不 500。
 * options.staticFresh=true 时强制重建静态块缓存（用户触发的读取不走缓存，#57 语义）。
 */
export function createSnapshotGetter({ staticFresh = false } = {}) {
  return async () => {
    if (maintenance) return flattenMaintenanceSnapshot();
    try {
      const flat = await boxSnapshot(harness, { staticFresh });
      lastGoodParts = partsFromFlat(flat);
      return flat;
    } catch (error) {
      console.error("[snapshot] 快照失败，返回维护态快照:", error?.message ?? error);
      return flattenMaintenanceSnapshot();
    }
  };
}

/**
 * 状态快照入口（SSE 动静分离通道，parts 形状 { dynamic, static: { blocks, versions } }）：
 * 与 createSnapshotGetter 同语义（维护态 / 逐会话容错 / 恢复 / 缓存上一份可用快照），
 * 只是返回 parts 供 SSE 只推变化块。
 */
export function createSnapshotPartsGetter({ staticFresh = false } = {}) {
  return async () => {
    if (maintenance) return maintenanceSnapshot();
    try {
      const parts = await boxSnapshotParts(harness, { staticFresh });
      lastGoodParts = parts;
      return parts;
    } catch (error) {
      console.error("[snapshot] 快照失败，返回维护态快照:", error?.message ?? error);
      return maintenanceSnapshot();
    }
  };
}

/** 维护态快照的展平形状（/api/state 等一次性读取用，同 boxSnapshot 的字段布局）。
 * 票 #185 AC-4：maintenance 标记随 dynamic 一起展平，与 SSE parts 通道给出同一套语义。 */
function flattenMaintenanceSnapshot() {
  const parts = maintenanceSnapshot();
  const { agents, assistants, icons, schedules, tools } = parts.static.blocks;
  return {
    ...parts.dynamic,
    agentsByProject: agents.agentsByProject,
    projectIcons: icons.projectIcons,
    projectReportsEnabled: icons.projectReportsEnabled,
    assistantByProject: assistants.assistantByProject,
    schedulesByProject: schedules.schedulesByProject,
    availableTools: tools.availableTools,
    toolCatalog: tools.toolCatalog,
    mcpCatalog: tools.mcpCatalog,
    staticVersions: parts.static.versions,
  };
}

/** 进程退出前的收尾（只停调度器，Harness 由 index.mjs 关闭）。 */
export function closeScheduler() {
  scheduler?.close();
  scheduler = null;
  // 票 #209：闸门账本只在内存 —— 进程退出即全部释放（这里一并停掉心跳）。
  closeModelGate(current);
  // 票 #381：tool watchdog 扫描随运行时关闭而停。
  closeToolWatchdog(current);
}

export function clearRuntime() {
  current = null;
}
