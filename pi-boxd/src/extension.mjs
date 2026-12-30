// pi-box 主扩展的定时任务部分（subagent 派发已拆到 subagent-extension.mjs，票 #6）。
import { AssistantEntry, configure, defineTask, SubmissionSettled } from "@earendil-works/pi-durable";
import {
  assistantInstructions,
  answerText,
  listAgents,
  loadAssistant,
  assistantDisplayName,
  loadRoleAgentDef,
  resolveAgentModelForCreate,
  resolveAgentTools,
  resolveAssistantTools,
  compactionForModel,
  resolveThinkingLevel,
} from "./agents.mjs";
import { runCommand } from "./exec.mjs";
import { ensureSandbox, releaseSandbox, sandboxDirFor } from "./runtime-guard.mjs";
import { logLine, markOccurrence, openRunLog, writeSkippedLog } from "./schedule-log.mjs";
import { ScheduleStores } from "./config-docs.mjs";
import {
  acquireScheduleLockInDraft,
  releaseScheduleLockForOccurrenceInDraft,
  releaseScheduleLockInDraft,
  scheduleStoreSeed,
} from "./schedule-lock.mjs";
import { scheduleOutcome, commandExitOutcome, shouldRunLlmAfterCommand, commandTerminalStatus, NOOP_EXIT_CODE } from "./schedule-outcome.mjs";
import { AnchorTask, ReporterTask, Subagents } from "./subagent-extension.mjs";
import { ConversationMeta, setConversationMeta, refreshLastActivity } from "./conversation-meta.mjs";
import { trackIfQueued } from "./steering-queue.mjs";

export { Subagents, makeSubagentTool, createSubagentExtension, AnchorTask, ReporterTask } from "./subagent-extension.mjs";
export { ConversationMeta, setConversationMeta } from "./conversation-meta.mjs";

/** pi-box 主扩展的 getter。定时任务的隔离会话 spawn 时仍用它在扩展选择里移除主扩展。 */
let piBoxExtensionGetter = () => null;
export function setPiBoxExtensionGetter(getter) {
  piBoxExtensionGetter = getter;
}

/** harness 的晚绑定 getter（票 #667 F-1）：定时任务新建会话时做可用性预选；
 *  扩展在 harness 创建之前构建，拿不到 harness → 等价旧行为（组内第一个可解析成员）。 */
let piBoxHarnessGetter = () => null;
export function setPiBoxHarnessGetter(getter) {
  piBoxHarnessGetter = getter;
}

// ── 定时任务：命令段 + 可选的 LLM 段 ──────────────────────────────────────
//
// 一个定时任务 = 一个 ScheduleCommandTask（durable），按需跑两个阶段：
//   command → spawn 命令，输出流式落日志
//   llm     → 建/复用会话，投喂（渲染后的）提示词，其结果由子任务 ScheduleLlmTask 承载
//   finish  → 汇总子任务 outcome，落日志，按需回流主会话
// 命令任务高频，不把 stdout 放进 checkpoint/outcome（那是 SQLite），只放摘要与日志路径。
//
// 运行锁（ADR 0003 / 票 #529）覆盖整轮：command 段抢锁（纯 LLM 任务在 llm 段抢），
// 锁的单一事实来源是 ScheduleStores 文档的 locks 字段，抢锁/放锁都在 commit 里
// 原子完成；令牌记在 checkpoint.lockToken，直到所有终态出口才释放：finish 完成、
// command 段提前终止（命令失败且 onCommandFailure=skip、命令空跳退出码 3、无 LLM 段、中断/abort）、
// 任务 abort 回调。queue 任务同样抢锁/持锁，抢不到也照常执行（token=null）。

/** 在任务 commit 里释放运行锁（按令牌比对，幂等；令牌不在则空操作）。 */
async function releaseLockInCommit(runtime, ctx, { project, scheduleId }, token) {
  if (!token) return;
  await runtime.commit(async (tx) => {
    const draft = await tx.doc(ScheduleStores, project, scheduleStoreSeed());
    releaseScheduleLockInDraft(draft, { scheduleId, token });
  }, ctx);
}

const PROMPT_SOURCE_CHARS = 4000;
const LLM_ANSWER_CHARS = 4000;

/**
 * ScheduleLlmTask 等 LLM 回答的上限（毫秒，Harness 时钟）：sleeping 的 until。
 * 兜底而非常态——信号先到就立即醒；到点还没回答，按「等待超时」失败结算。
 * 可用 PI_BOX_SCHEDULE_LLM_TIMEOUT_MS 覆盖（正整数毫秒）。
 */
const DEFAULT_SCHEDULE_LLM_TIMEOUT_MS = 2 * 60 * 60 * 1000;

/** 读等待上限：未设置用默认常量；设置了但非法（如 "30m"）直接报错，不静默退回默认。 */
function scheduleLlmTimeoutMs() {
  const raw = process.env.PI_BOX_SCHEDULE_LLM_TIMEOUT_MS;
  if (raw === undefined || raw === "") return DEFAULT_SCHEDULE_LLM_TIMEOUT_MS;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`PI_BOX_SCHEDULE_LLM_TIMEOUT_MS must be a positive integer number of milliseconds (got ${JSON.stringify(raw)})`);
  }
  return value;
}

/** LLM 段异常出口：console.error + 运行日志落盘 + 结算（aborted/failed）。submit/collect 两阶段共用。 */
async function failLlmPhase(task, runtime, ctx, error) {
  const { conversationId, project, scheduleId, logStamp } = task.input;
  const message = error instanceof Error ? error.message : String(error);
  console.error(`[schedule] LLM 段失败 conversation#${conversationId}:`, message, error instanceof Error ? error.stack : "");
  if (project && scheduleId && logStamp) {
    try {
      const log = await openRunLog({ project, scheduleId, stamp: logStamp });
      log.write(logLine(`LLM 段失败：${message}`));
      await log.close();
    } catch {
      // 判据：失败已用 console.error 记录；运行日志落盘失败（磁盘满/并发关闭）
      // 不能影响任务状态回传主路径。
    }
  }
  if (runtime.signal.aborted) {
    await runtime.commit(
      () => ({ status: "terminal", outcome: { status: "aborted", reason: "schedule aborted" } }),
      ctx,
    );
    return;
  }
  await runtime.commit(
    () => ({ status: "terminal", outcome: { status: "failed", error: { message } } }),
    ctx,
  );
}

export const ScheduleLlmTask = defineTask({
  name: "pibox.schedule.llm",
  version: 1,
  initial: () => ({ phase: "submit" }),
  phases: {
    /**
     * 票 #527：投递后**不占 invocation** 地等回答——与 #524 的 ReporterTask 同款。
     * 投递时带 notify（结算时把 SubmissionSettled 信号投到本任务），随即把任务提交成
     * sleeping（睡在那个 key 上），模型回答或 until 到点才唤醒。
     * key 与本任务一一对应（`answered-<taskId>`）：上游一个 key 只能被一次 sleep 消费。
     */
    submit: async (task, runtime, ctx) => {
      const { conversationId, prompt, occurrenceId } = task.input;
      const conversation = await runtime.conversation(conversationId, ctx);
      if (!conversation) throw new Error(`Schedule LLM conversation #${conversationId} not found`);
      const key = `answered-${runtime.taskId}`;
      try {
        // requestId 保证重启重投不会双发（durable 的 submissions_by_request 去重）。
        const submission = await conversation.submit(
          {
            type: "input",
            content: prompt,
            requestId: `pibox-schedule-llm:${occurrenceId}`,
            notify: { taskId: runtime.taskId, key },
          },
          ctx,
        );
        // 票 #774 AC-1/AC-2：定时任务的 submit 登记为 schedule 来源。
        // 这里没传 whenBusy，只有会话忙碌时才会真排队（空闲即 placed 不登记）。
        await trackIfQueued(runtime, ctx, conversationId, submission.id, {
          kind: "followUp",
          source: "schedule",
          text: prompt,
        });
        // 票 #362 AC-2：定时任务提示词落库即产生新 entry → 刷新该会话的最后活跃时间。
        await refreshLastActivity(runtime, conversationId, ctx);
        // sleeping：等待期间不占 invocation（上游 checkSleep：until 或非空 signals 至少一个）。
        // timeoutMs 随 checkpoint 落库：超时文案用投递时的值，不在醒来时重读 env。
        const timeoutMs = scheduleLlmTimeoutMs();
        await runtime.commit(() => ({
          status: "sleeping",
          signals: [SubmissionSettled.key(key)],
          until: runtime.now() + timeoutMs,
          checkpoint: { phase: "collect", key, timeoutMs },
        }), ctx);
      } catch (error) {
        await failLlmPhase(task, runtime, ctx, error);
      }
    },
    /**
     * 醒来后读结算信号，每种情况都要有出路（票 #527 AC-3/AC-5）：
     * - value：模型结算了（done/unanswered）→ 走原来的答案/失败分支；
     * - expired：等到上限还没回答 → 按「等待超时」失败结算；
     * - undefined：信号没到（既没值也没过期）→ 按「等待结果丢失」失败结算，不静默丢。
     */
    collect: async (task, runtime, ctx) => {
      const { key, timeoutMs } = task.state.checkpoint;
      try {
        const signal = await runtime.readSignal(SubmissionSettled, key, ctx);
        if (signal?.kind === "expired") {
          await runtime.commit(
            () => ({
              status: "terminal",
              outcome: { status: "failed", error: { message: `LLM wait timed out: no answer within ${timeoutMs}ms` } },
            }),
            ctx,
          );
          return;
        }
        if (signal === undefined) {
          await runtime.commit(
            () => ({
              status: "terminal",
              outcome: { status: "failed", error: { message: "LLM wait result lost (no signal received)" } },
            }),
            ctx,
          );
          return;
        }
        const settled = signal.value;
        let answer = "";
        if (settled.status === "done" && settled.type === "input") {
          const entry = await runtime.entry(AssistantEntry, settled.answer, ctx);
          answer = answerText(entry?.model?.[0]) ?? "";
        } else if (settled.status === "unanswered") {
          // 模型报错/被中断：不能算成功，否则定时任务会把“没得到回答”当正常结果。
          const reason = String(settled.reason ?? "unknown");
          await runtime.commit(
            () =>
              ({
                status: "terminal",
                outcome:
                  reason === "aborted"
                    ? { status: "aborted", reason }
                    : { status: "failed", error: { message: `LLM gave no answer: ${reason}` } },
              }),
            ctx,
          );
          return;
        }
        await runtime.commit(
          () => ({
            status: "terminal",
            outcome: {
              status: "completed",
              result: { answer: String(answer).slice(0, LLM_ANSWER_CHARS), answerChars: String(answer).length },
            },
          }),
          ctx,
        );
      } catch (error) {
        await failLlmPhase(task, runtime, ctx, error);
      }
    },
  },
  abort: async (task, runtime, ctx) =>
    runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted", reason: "schedule aborted" } }), ctx),
});

/** 把最终状态回写到项目 schedules.json 的 runs（失败不影响任务）。 */
async function updateRunRecord(input, patch) {
  try {
    const { finalizeRun } = await import("./schedules.mjs");
    await finalizeRun(input.project, input.runId, patch);
  } catch {
    // 判据：运行记录只是观测数据（schedules.json 写入失败），
    // 不能反过来影响任务结果本身。
  }
}

/** 渲染 {{var}} 模板；未知变量原样保留，便于排查。 */
function renderPrompt(template, vars) {
  return String(template ?? "").replace(/\{\{(\w+)\}\}/g, (whole, key) =>
    Object.prototype.hasOwnProperty.call(vars, key) ? String(vars[key] ?? "") : whole,
  );
}

/** 按 llm.agent 解析出会话配置：assistant（项目助理）或 agent:<name>（项目 Agent）。
 *  定时任务保持改造前的单层能力：Agent 角色不因有直属 Agent 而获得派发工具。
 *  导出说明：仅导出给 schedule-agent-tools.test.mjs 直接断言角色工具装配规则；
 *  生产调用都在本模块内部，保留导出是为了让定时任务装配规则有独立回归保护。 */
export async function resolveScheduleRole(project, agentRef) {
  if (!agentRef || agentRef === "assistant") {
    const assistant = await loadAssistant(project);
    const agents = await listAgents(project);
    // 票 #667 F-1：定时任务新建会话同样做可用性预选（组引用取第一个可用成员）。
    const assistantModel = await resolveAgentModelForCreate(assistant.model, piBoxHarnessGetter());
    // 票 #112 AC-1：定时任务会话的压缩配置按助理定义 + 目标模型窗口换算
    // （未声明 = 默认开启照常换算；仅模型窗口未知时返回 null → 不写，票 #530/#545）。
    const assistantCompaction = compactionForModel(assistant, assistantModel);
    // 票 #307：定时任务角色会话写入解析后的思考等级。
    const assistantThinkingLevel = await resolveThinkingLevel(assistant, assistantModel);
    return {
      actorType: "assistant",
      // 票 #179 AC-7：定时任务助理会话的 actorName 取助理当前名字。
      actorName: assistantDisplayName(project, assistant),
      agentPath: null,
      agentDepth: 0,
      config: {
        model: assistantModel,
        instructions: await assistantInstructions(project, assistant, agents),
        thinkingLevel: assistantThinkingLevel,
        ...(assistantCompaction ? { compaction: assistantCompaction } : {}),
        tools: resolveAssistantTools(assistant.tools, assistant.mcps, assistant.mcpTools),
      },
    };
  }
  const name = String(agentRef).replace(/^agent:/, "");
  // 票 #708：嵌套 Agent 也能作为定时任务角色，与保存时校验同口径。
  const def = await loadRoleAgentDef(project, name);
  if (!def) throw new Error(`Schedule agent "${name}" does not exist or is not enabled in the current project`);
  const agentPath = def.path ?? name;
  const agentModel = await resolveAgentModelForCreate(def.model, piBoxHarnessGetter());
  // 票 #112 AC-1：Agent 角色同理。
  const agentCompaction = compactionForModel(def, agentModel);
  // 票 #307：Agent 角色同理，写入解析后的思考等级。
  const agentThinkingLevel = await resolveThinkingLevel(def, agentModel);
  return {
    actorType: "agent",
    actorName: def.name,
    agentPath,
    agentDepth: agentPath.split("/").length,
    config: {
      model: agentModel,
      instructions: def.instructions,
      thinkingLevel: agentThinkingLevel,
      ...(agentCompaction ? { compaction: agentCompaction } : {}),
      tools: resolveAgentTools(def.tools, def.mcps, def.mcpTools, { role: "agent" })
        .filter((tool) => tool.name !== "subagent"),
    },
  };
}

export const ScheduleCommandTask = defineTask({
  name: "pibox.schedule.command",
  version: 1,
  initial: (input) => ({
    phase: input.command ? "command" : input.llm ? "llm" : "finish",
    logStamp: null,
    logPath: null,
    startedAt: new Date().toISOString(),
    command: null,
    commandTail: null,
    llmTaskId: null,
    llmConversationId: null,
    llmAnswer: null,
    lockToken: null,
  }),
  phases: {
    // 阶段 1：执行命令（无 command 则直接进入 llm/finish）。
    command: async (task, runtime, ctx) => {
      const input = task.input;
      const cp = task.state.checkpoint;
      const { project, scheduleId, occurrenceId, logRetentionDays } = input;

      // 幂等：同一 occurrence 只执行一次（durable 的 abandonOnRestart 之外的第二道保险）。
      const fresh = await markOccurrence({ project, scheduleId, occurrenceId });
      if (!fresh) {
        // 重入收尾：上一次尝试若在抢锁后异常退出，可能漏下本 occurrence 的锁，这里收掉。
        await runtime.commit(async (tx) => {
          const draft = await tx.doc(ScheduleStores, project, scheduleStoreSeed());
          releaseScheduleLockForOccurrenceInDraft(draft, { scheduleId, occurrenceId });
        }, ctx);
        await updateRunRecord(input, { status: "completed", result: "duplicate-skip", logPath: cp.logPath ?? null });
        await runtime.commit(
          () => ({
            status: "terminal",
            outcome: { status: "completed", result: { status: "duplicate-skip", logPath: cp.logPath ?? null } },
          }),
          ctx,
        );
        return;
      }

      // 运行锁（ADR 0003 / 票 #529）：commit 内原子抢锁——locks 字段的
      // 检查与写入、令牌记入 checkpoint 在同一个 commit 里完成。
      // skip 抢不到就跳过本次；queue 抢不到也照常执行（token=null，不误删他人锁）。
      let lock = null;
      await runtime.commit(async (tx) => {
        const draft = await tx.doc(ScheduleStores, project, scheduleStoreSeed());
        lock = acquireScheduleLockInDraft(draft, {
          scheduleId,
          occurrenceId,
          concurrency: input.command?.concurrency ?? "skip",
        });
        return { status: "running", checkpoint: { ...cp, lockToken: lock.token } };
      }, ctx);
      if (!lock.acquired && lock.blocked) {
        const path = await writeSkippedLog({
          project,
          scheduleId,
          occurrenceId,
          reason: "上一轮仍在运行（并发策略 skip）",
        }).catch(() => null);
        await updateRunRecord(input, { status: "skipped-running", logPath: path });
        await runtime.commit(
          () => ({
            status: "terminal",
            outcome: { status: "completed", result: { status: "skipped-running", logPath: path } },
          }),
          ctx,
        );
        return;
      }

      const log = await openRunLog({ project, scheduleId });
      const hasLlm = Boolean(input.llm);
      // 本次运行的一次性沙箱（票 #72）：按 occurrence 命名。提前建好再调 runCommand，
      // 让 runCommand 拿到现成目录（不在 spawn 前多等一拍）；命令结束后在 finally 里回收。
      const sandboxScope = `run-${project}-${scheduleId}-${occurrenceId}`;
      const sandboxDir = await ensureSandbox(sandboxScope).catch(() => sandboxDirFor(sandboxScope));
      let result;
      try {
        log.write(logLine(`start: ${input.scheduleName} (${input.kind})`));
        log.write(logLine(`occurrence=${occurrenceId}${input.manual ? " manual" : ""}`));
        log.write(logLine(`command=${input.command.run}`));
        log.write(`--- command ---\n`);
        const { loadMaintenanceConfig } = await import("./maintenance.mjs");
        const maintenanceConfig = await loadMaintenanceConfig().catch(() => null);
        result = await runCommand({
          command: input.command.run,
          cwd: input.command.cwd || input.projectCwd,
          timeoutSec: input.command.timeoutSec,
          maxBytes: maintenanceConfig?.logs?.maxRunBytes,
          signal: runtime.signal,
          write: (chunk) => log.write(chunk),
          sandbox: sandboxDir,
        });
        log.write(`\n--- command end: exit=${result.exitCode ?? "null"} duration=${Math.round(result.durationMs / 1000)}s${
          result.timedOut ? " timeout" : ""
        }${result.aborted ? " aborted" : ""}${result.truncated ? " truncated" : ""}\n`);
      } catch (error) {
        log.write(logLine(`命令执行失败：${error instanceof Error ? error.message : String(error)}`));
        result = {
          exitCode: 1,
          durationMs: 0,
          timedOut: false,
          aborted: false,
          truncated: false,
          bytes: 0,
          tail: "",
          signal: null,
        };
      } finally {
        await log.close();
        void releaseSandbox(sandboxScope).catch(() => {
          // 判据：沙箱用完即删；清理失败不阻塞任务收尾（releaseSandbox 幂等）。
        });
        // 锁不在这里释放：它要跨过 llm/finish 段活到终态，释放点见下方各终态出口。
      }

      const commandSummary = {
        exitCode: result.exitCode,
        signal: result.signal ?? null,
        durationMs: result.durationMs,
        timedOut: result.timedOut,
        aborted: result.aborted,
        truncated: result.truncated,
        bytes: result.bytes,
      };
      const nextCheckpoint = {
        ...cp,
        logStamp: log.stamp,
        logPath: log.path,
        command: commandSummary,
        // 只有还需要 LLM 的任务才留一份输出尾巴（放 SQLite，必须小）。
        commandTail: hasLlm ? String(result.tail ?? "").slice(-PROMPT_SOURCE_CHARS * 4) : null,
      };

      if (result.aborted || result.exitCode === null || runtime.signal.aborted) {
        await openRunLog({ project, scheduleId, stamp: log.stamp })
          .then(async (l) => {
            l.write(logLine("命令被中断（进程退出/任务 abort）"));
            await l.close();
          })
          .catch(() => {
            // 判据：补写中断日志失败不影响 abort 终态回传。
          });
        await updateRunRecord(input, { status: "aborted", ...commandSummary, logPath: log.path });
        // 终态出口：先释放锁再 commit——abort 场景下任务可能已被 abort 回调置为终态，
        // 这里的 commit 若抛出，放在后面的释放就永远执行不到了。
        // （释放/抢锁都是独立 commit，提交线串行，不存在检查-写入竞态。）
        await releaseLockInCommit(runtime, ctx, input, lock.token);
        await runtime.commit(
          () => ({
            status: "terminal",
            outcome: { status: "aborted", reason: "schedule aborted", result: { logPath: log.path } },
          }),
          ctx,
        );
        return;
      }

      // 命令段终态判定收在 schedule-outcome.mjs 的纯函数里（可单测，票 #48）：
      // 退出码 3 = 空跳（noop），配置了 LLM 段时跳过 LLM 并记 skipped，纯命令任务记 completed+noop；
      // 其余退出码保持原语义（onCommandFailure 的 run/skip 不变）。
      const exitState = commandExitOutcome({ exitCode: result.exitCode, timedOut: result.timedOut });
      const runLlm = shouldRunLlmAfterCommand({
        hasLlm,
        exitState,
        onCommandFailure: input.llm?.onCommandFailure,
      });
      if (!runLlm) {
        const noop = exitState === "noop";
        const log2 = await openRunLog({ project, scheduleId, stamp: log.stamp });
        if (noop) {
          // AC-1：run 日志写入一行跳过原因。
          log2.write(logLine(hasLlm
            ? `命令退出码 ${NOOP_EXIT_CODE}（空跳），跳过 LLM 段`
            : `命令退出码 ${NOOP_EXIT_CODE}（空跳），本轮无内容`));
        } else {
          log2.write(logLine(hasLlm ? "命令失败且 onCommandFailure=skip，跳过 LLM 段" : "无 LLM 段，任务结束"));
        }
        await log2.close();
        const status = commandTerminalStatus({ exitState, hasLlm });
        await updateRunRecord(input, {
          status,
          ...(noop ? { noop: true } : {}),
          ...commandSummary,
          logPath: log.path,
        });
        // 终态出口：先释放锁再 commit（理由同 abort 分支）。
        await releaseLockInCommit(runtime, ctx, input, lock.token);
        await runtime.commit(
          () => ({
            status: "terminal",
            // AC-7：task outcome 与 run 记录状态可对照——空跳以 completed + result.status="skipped" 表达，
            // 纯命令空跳为 completed + result.status="completed" + noop 标记；失败仍为 failed + error。
            outcome: status === "failed"
              ? { status: "failed", error: { message: `Command exit code ${result.exitCode ?? "null"}`, detail: { ...commandSummary, logPath: log.path } } }
              : { status: "completed", result: { status, ...(noop ? { noop: true } : {}), ...commandSummary, logPath: log.path } },
          }),
          ctx,
        );
        return;
      }

      // 进入 llm 段：锁继续持有，令牌已随抢锁 commit 记入 checkpoint。
      await runtime.commit(
        () => ({ status: "running", checkpoint: { ...nextCheckpoint, phase: "llm", lockToken: lock.token } }),
        ctx,
      );
      void logRetentionDays;
    },

    // 阶段 2：把命令输出交给 LLM（新建/复用会话），结果由子任务承载。
    llm: async (task, runtime, ctx) => {
      const input = task.input;
      let cp = task.state.checkpoint;
      const llm = input.llm;
      if (!llm) {
        await runtime.commit(() => ({ status: "running", checkpoint: { ...cp, phase: "finish" } }), ctx);
        return;
      }

      // 纯 LLM 任务（无 command 阶段）在这里抢运行锁（commit 内原子抢，同上）；
      // command+llm 任务的锁在 command 段已定（持有→令牌在 cp.lockToken；
      // queue 抢不到→无锁照常执行，不再重抢）。
      if (!cp.lockToken && !cp.command) {
        let lock = null;
        await runtime.commit(async (tx) => {
          const draft = await tx.doc(ScheduleStores, input.project, scheduleStoreSeed());
          lock = acquireScheduleLockInDraft(draft, {
            scheduleId: input.scheduleId,
            occurrenceId: input.occurrenceId,
            concurrency: input.command?.concurrency ?? "skip",
          });
          return { status: "running", checkpoint: { ...cp, lockToken: lock.token } };
        }, ctx);
        if (!lock.acquired && lock.blocked) {
          const path = await writeSkippedLog({
            project: input.project,
            scheduleId: input.scheduleId,
            occurrenceId: input.occurrenceId,
            reason: "上一轮仍在运行（并发策略 skip）",
          }).catch(() => null);
          await updateRunRecord(input, { status: "skipped-running", logPath: path });
          await runtime.commit(
            () => ({
              status: "terminal",
              outcome: { status: "completed", result: { status: "skipped-running", logPath: path } },
            }),
            ctx,
          );
          return;
        }
        cp = { ...cp, lockToken: lock.token };
      }

      // 纯 LLM 任务（无 command 阶段）还没有日志文件，这里补建并记入 checkpoint。
      if (!cp.logStamp) {
        const created = await openRunLog({ project: input.project, scheduleId: input.scheduleId });
        cp = { ...cp, logStamp: created.stamp, logPath: created.path };
        await runtime.commit(() => ({ status: "running", checkpoint: cp }), ctx);
        await created.close();
      }

      const log = await openRunLog({ project: input.project, scheduleId: input.scheduleId, stamp: cp.logStamp });
      if (!cp.command) {
        log.write(logLine(`start: ${input.scheduleName} (${input.kind})`));
        log.write(logLine(`occurrence=${input.occurrenceId}${input.manual ? " manual" : ""}`));
      }
      try {
        const role = await resolveScheduleRole(input.project, llm.agent);
        const sessionMode = llm.session === "persistent" ? "persistent" : "ephemeral";
        let conversationId = input.mainConversationId;
        if (sessionMode === "ephemeral") {
          const cwd = input.projectCwd;
          let createdId = null;
          await runtime.commit(async (tx) => {
            const child = await tx.createConversation({ ownership: { kind: "task", taskId: task.id } });
            // Agent 角色保持改造前的单层能力：移除 pi-box 主扩展，不装配派发工具。
            const piBoxExtension = piBoxExtensionGetter();
            await configure(tx, child.id, role.actorType === "agent" && piBoxExtension
              ? { ...role.config, cwd, extensions: { remove: [piBoxExtension] } }
              : { ...role.config, cwd });
            await setConversationMeta(tx, child.id, {
              project: input.project,
              actorType: role.actorType,
              actorName: role.actorName,
              agentPath: role.agentPath ?? null,
              agentDepth: role.agentDepth ?? 0,
              source: "schedule",
              title: input.scheduleName,
              parentConversationId: String(input.mainConversationId),
              scheduleId: input.scheduleId,
              scheduleRunId: input.occurrenceId,
              createdAt: new Date().toISOString(),
            });
            createdId = child.id;
            return { status: "running", checkpoint: { ...cp, llmConversationId: createdId } };
          }, ctx);
          conversationId = createdId ?? conversationId;
        }

        const command = cp.command ?? {};
        const prompt = renderPrompt(llm.prompt || input.prompt || "", {
          stdout: cp.commandTail ?? "",
          logPath: cp.logPath ?? "",
          exitCode: command.exitCode ?? "",
          durationMs: command.durationMs ?? "",
          scheduleName: input.scheduleName,
          scheduledAt: input.scheduledAt,
        });
        log.write(`--- llm ---\n`);
        log.write(logLine(`agent=${llm.agent || "assistant"} session=${sessionMode} conversation=#${conversationId}`));
        log.write(`--- prompt ---\n${prompt}\n--- end prompt ---\n`);
        await log.close();

        {
          let childTaskId = null;
          await runtime.commit(async (tx) => {
            childTaskId = await tx.createTask(
              ScheduleLlmTask,
              {
                conversationId,
                prompt,
                occurrenceId: input.occurrenceId,
                project: input.project,
                scheduleId: input.scheduleId,
                logStamp: cp.logStamp,
              },
              { ownership: { kind: "task", taskId: task.id } },
            );
            return {
              status: "waiting",
              checkpoint: { ...cp, phase: "finish", llmTaskId: childTaskId, llmConversationId: conversationId, lockToken: cp.lockToken },
              on: [childTaskId],
              policy: "failFast",
            };
          }, ctx);
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        log.write(logLine(`LLM 段启动失败：${message}`));
        await log.close();
        // 终态出口：先释放锁再 commit（commit 抛出时释放不会被跳过）。
        await releaseLockInCommit(runtime, ctx, input, cp.lockToken);
        await runtime.commit(
          () => ({ status: "terminal", outcome: { status: "failed", error: { message }, result: { logPath: cp.logPath } } }),
          ctx,
        );
      }
    },

    // 阶段 3：汇总（子任务 outcome → 日志 → 可选回流主会话）→ terminal。
    finish: async (task, runtime, ctx) => {
      const input = task.input;
      const cp = task.state.checkpoint;
      const command = cp.command ?? {};
      let answer = "";
      let llmStatus = "none";

      if (cp.llmTaskId != null) {
        try {
          const [outcome] = await runtime.outcomes([cp.llmTaskId], ctx);
          if (outcome?.status === "completed") {
            llmStatus = "completed";
            answer = String(outcome.result?.answer ?? "");
          } else if (outcome?.status === "aborted") {
            llmStatus = "aborted";
          } else {
            llmStatus = outcome?.status ?? "unknown";
            if (outcome?.error?.message) answer = `[LLM segment failed: ${outcome.error.message}]`;
          }
        } catch (error) {
          llmStatus = "unavailable";
          answer = `[Failed to read LLM segment result: ${error instanceof Error ? error.message : String(error)}]`;
        }
      }

      const log = await openRunLog({ project: input.project, scheduleId: input.scheduleId, stamp: cp.logStamp });
      let terminalCommitted = false;
      try {
        if (answer) log.write(`--- llm answer ---\n${answer}\n--- end answer ---\n`);
        log.write(logLine(`llm status=${llmStatus}`));

        const reportTo = input.llm?.reportTo ?? "none";
        if (reportTo === "main" && answer) {
          try {
            const main = await runtime.conversation(input.mainConversationId, ctx);
            if (main) {
              const payload = `[定时任务 ${input.scheduleName}]\n${answer}`;
              const submission = await main.submit(
                { type: "input", content: payload, whenBusy: "followUp" },
                ctx,
              );
              // 票 #774 AC-1/AC-2：定时任务 finish 阶段回流主会话登记为 schedule 来源。
              await trackIfQueued(runtime, ctx, input.mainConversationId, submission.id, {
                kind: "followUp",
                source: "schedule",
                text: payload,
              });
              // 票 #362 AC-2：定时任务回流落库即产生新 entry → 刷新主会话的最后活跃时间。
              await refreshLastActivity(runtime, input.mainConversationId, ctx);
              log.write(logLine("已回流项目主会话"));
            }
          } catch (error) {
            log.write(logLine(`回流主会话失败：${error instanceof Error ? error.message : String(error)}`));
          }
        } else if (reportTo.startsWith("channel:")) {
          log.write(logLine(`reportTo=${reportTo}：渠道推送将在二期实现，本次只落日志`));
        }

        // 判定收在 schedules.mjs 里（纯函数，可单测）：纯 LLM 任务没有命令段时
        // 不能拿 exitCode 去比 0，否则跑成功了也判 failed。
        const ok = scheduleOutcome({ command: cp.command, llmStatus }) === "completed";
        log.write(logLine(`end: ${ok ? "completed" : "failed"}${answer ? ` answerChars=${answer.length}` : ""}`));
        await log.close();

        const summary = {
          status: ok ? "completed" : "failed",
          exitCode: command.exitCode ?? null,
          durationMs: command.durationMs ?? null,
          timedOut: Boolean(command.timedOut),
          truncated: Boolean(command.truncated),
          llmStatus,
          logPath: cp.logPath ?? null,
        };
        await updateRunRecord(input, summary);
        // 终态出口：放锁与终态在同一个 commit 里原子完成——任务进入终态后
        // 不再接受 commit，不能像文件锁时代那样放到 finally 里补。
        await runtime.commit(async (tx) => {
          const draft = await tx.doc(ScheduleStores, input.project, scheduleStoreSeed());
          releaseScheduleLockInDraft(draft, { scheduleId: input.scheduleId, token: cp.lockToken });
          return ok
            ? { status: "terminal", outcome: { status: "completed", result: summary } }
            : { status: "terminal", outcome: { status: "failed", error: { message: "Schedule task failed", detail: summary }, result: summary } };
        }, ctx);
        terminalCommitted = true;
      } catch (error) {
        await log.close().catch(() => {
          // 判据：关日志失败不掩盖真实错误，error 照常上抛。
        });
        throw error;
      } finally {
        // 终态 commit 没成功（异常路径，任务还在运行）时补一次幂等放锁；
        // 成功时锁已随终态 commit 释放，这里不再 commit。
        if (!terminalCommitted) {
          await releaseLockInCommit(runtime, ctx, input, cp.lockToken);
        }
      }
    },
  },
  abort: async (task, runtime, ctx) => {
    // 命令进程由 runCommand 通过 runtime.signal 终止；这里只落最终状态。
    const cp = task.state.checkpoint;
    // 终态出口：abort 也要释放运行锁（令牌在 command/llm 段已记入 checkpoint）。
    if (task.input?.project && task.input?.scheduleId) {
      await releaseLockInCommit(
        runtime,
        ctx,
        { project: task.input.project, scheduleId: task.input.scheduleId },
        cp?.lockToken,
      );
    }
    if (cp?.logStamp && task.input?.project && task.input?.scheduleId) {
      try {
        const log = await openRunLog({ project: task.input.project, scheduleId: task.input.scheduleId, stamp: cp.logStamp });
        log.write(logLine("任务被中断（abort）"));
        await log.close();
      } catch {
        // 判据：中断已发生；补写中断日志失败（磁盘满/并发关闭）不影响中断本身。
      }
    }
    await runtime.commit(
      () => ({ status: "terminal", outcome: { status: "aborted", reason: "schedule aborted" } }),
      ctx,
    );
  },
});

/** 主扩展（pi-box）只注册定时任务；派发相关任务在 subagent-extension.mjs。 */
export const ScheduleTasks = [ScheduleCommandTask, ScheduleLlmTask];

/** 平台全部自定义任务的完整清单（供文档/测试断言稳定 kind）。 */
export const PiBoxTasks = [AnchorTask, ReporterTask, ScheduleCommandTask, ScheduleLlmTask];
