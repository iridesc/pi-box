// 会话读写与消息收发（详情、上下文、提示词、压缩、发送、附件、插话队列与中断）（票 #481：从 routes.mjs 的 buildExtraRoutes 按职责搬出，条目代码原样保留）。

import { queryOf, sendJson } from "./routes-shared.mjs";

import { listProjects } from "./agents.mjs";
import { deliverAwaitingAnswer, findAwaitingSlot } from "./awaiting-tools.mjs";
// 不经 agents.mjs 桶文件：桶文件有导出契约（test/agents-split.test.mjs），新符号不扩契约。
import { effectiveKeepRecentTokens } from "./agent-compaction.mjs";
import { buildAttachmentContent, deleteAttachment, readAttachment, saveAttachment } from "./attachments.mjs";
import { buildConversationTrees } from "./conversation-tree.mjs";
import { conversationContextSummary, queryConversationSummaries } from "./box-snapshot.mjs";
import { loadConversationDetail } from "./conversation-detail-read.mjs";
import { parseDetailCursor } from "./conversation-detail.mjs";
import { setConversationMeta } from "./extension.mjs";
import { createRoleConversation } from "./harness.mjs";
import { DEFAULT_IMAGE_LIMITS, detectImageMime, prepareImageBlocks } from "./image-slices.mjs";
import { readBody } from "./io.mjs";
import { mcpConfigCacheStats } from "./mcp-config-cache.mjs";
import { isConversationPendingDestroy } from "./project-destroy.mjs";
import { modelGateOf } from "./model-gate-handle.mjs";
import { ProjectMutationError, renameConversationTitle } from "./project-mutations.mjs";
import { staticCacheStats } from "./snapshot-cache.mjs";
import { abortRejection, forgetSubmission, steeringQueueOf, trackIfQueued } from "./steering-queue.mjs";
import { getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import { AgentDoc } from "@earendil-works/pi-durable";
import { rename } from "node:fs/promises";

export function conversationRoutes({harness, context}) {
  return {
    // 会话详情：尾部优先分页 + 向更早翻页 + 向更新增量（ADR 0006）。旧的一次性全量语义下线。
    "/api/conversation": {
      method: "GET",
      async handler(req, res) {
        const url = new URL(req.url, `http://${req.headers.host}`);
        const id = url.searchParams.get("id");
        const conversation = id ? await harness.conversation(id, context) : undefined;
        // ADR 0016（票 #184 AC-3）：已记账待销毁的会话对用户侧即「不存在」（无恢复入口）；
        // 物理销毁延后到下一个空闲维护窗口，但详情接口立即拒绝。
        const pendingDestroy = id != null && (await isConversationPendingDestroy(Number(id)));
        if (!conversation || pendingDestroy) {
          res.writeHead(404, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: "Conversation not found" }));
        }
        const { before, after } = parseDetailCursor(url.searchParams);
        const detail = await loadConversationDetail(harness, id, context, { before, after });
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        res.end(JSON.stringify(detail));
      },
    },
    // 快照静态块缓存观测（票 #57 AC-1）：命中/未命中/失效次数与 TTL。
    "/api/snapshot-stats": {
      method: "GET",
      async handler(req, res) {
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        res.end(JSON.stringify(staticCacheStats()));
      },
    },
    // MCP 配置读缓存观测（票 #129 AC-1）：命中/未命中/失效/读盘次数与 TTL。
    "/api/mcp-stats": {
      method: "GET",
      async handler(req, res) {
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        res.end(JSON.stringify(mcpConfigCacheStats()));
      },
    },
    // 上下文占用：会话顶部的「上下文 xx%」和压缩按钮靠它。
    "/api/context": {
      method: "GET",
      async handler(req, res) {
        const url = new URL(req.url, `http://${req.headers.host}`);
        const id = url.searchParams.get("id");
        const conversation = id ? await harness.conversation(id, context) : undefined;
        if (!conversation) {
          res.writeHead(404, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: "Conversation not found" }));
        }
        const summary = await conversationContextSummary(harness, conversation);
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        res.end(JSON.stringify(summary));
      },
    },
    // 会话提示词查看（票 #176）：按会话 id 回放当前上下文的系统消息，返回当前生效的
    // 提示词全文与工具清单。全程只读：不写任何会话数据、不触发生成。
    // 回放口径直接用 pi-ai 的 transcript replay（首个全量基线 + 增量补丁，含 null 删除），
    // 与平台发送路径同一套函数，保证接口返回与平台回放结果逐字相同。
    "/api/prompt": {
      method: "GET",
      async handler(req, res) {
        const url = new URL(req.url, `http://${req.headers.host}`);
        const id = url.searchParams.get("id");
        const conversation = id ? await harness.conversation(id, context) : undefined;
        if (!conversation) {
          res.writeHead(404, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: "Conversation not found" }));
        }
        const view = await conversation.context(context);
        const messages = view.messages ?? [];
        const prompt = getCurrentSystemPrompt(messages);
        const tools = getCurrentTools(messages).map((tool) => ({
          name: tool.name,
          description: String(tool.description ?? ""),
        }));
        // 会话创建时快照的角色提示词（AgentDoc.instructions）：尚无请求时前端拿它做降级展示（AC-7）。
        const agent = await harness.snapshot(AgentDoc, Number(conversation.id), context).catch(() => undefined);
        const ref = agent?.model;
        sendJson(res, 200, {
          conversationId: String(conversation.id),
          model: ref ? `${ref.provider}/${ref.modelId}` : null,
          prompt,
          tools,
          instructions: agent?.instructions ?? null,
        });
      },
    },
    // 手动压缩：会话顶部的压缩入口（自动压缩默认已开，票 #530）。忙碌时 durable 会排到下一个边界落摘要。
    "/api/compact": {
      method: "POST",
      async handler(req, res) {
        const { conversationId, instructions } = await readBody(req);
        const conversation = conversationId ? await harness.conversation(String(conversationId), context) : undefined;
        if (!conversation) {
          res.writeHead(404, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: "Conversation not found" }));
        }
        const focus = typeof instructions === "string" && instructions.trim() ? instructions.trim() : undefined;
        // 上下文本来就比「保留的最近上下文」还短时，压缩不会产出摘要——先说清楚，别让用户点了没反应。
        const summary = await conversationContextSummary(harness, conversation);
        const used = Number.isFinite(summary.tokens?.measured) ? summary.tokens.measured : summary.tokens?.estimated ?? 0;
        // 口径统一（票 #547）：保留量用该会话实际生效的 keepRecentTokens（窗口 × keepRatio，
        // #112 已写入 AgentDoc.compaction），与自动压缩同一个值；不可得时才回落环境变量 / 8000。
        const agent = await harness.snapshot(AgentDoc, Number(conversation.id), context).catch(() => undefined);
        const keep = effectiveKeepRecentTokens(agent?.compaction);
        if (used <= keep) {
          res.writeHead(200, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ ok: true, skipped: `上下文只有 ${Math.round(used)} tokens，比保留窗口（${keep}）还短，没有可压缩的内容` }));
        }
        try {
          const taskId = await conversation.compact(focus, context);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, taskId: String(taskId) }));
        } catch (error) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
        }
      },
    },
    // 发送消息：whenBusy 决定会话忙碌时是排队（followUp）还是插话引导（steer）；
    // 「等待人工」的会话固定走 steer（票 #658，见下方归一口径）。
    "/api/send": {
      method: "POST",
      async handler(req, res) {
        // 附件走单独的上传端点先落盘，这里只带路径：请求体不用塞 base64，图片那份
        // 从磁盘读，行为与 read 工具完全一致（同一个 prepareImageBlocks）。
        const { conversationId, content, whenBusy, attachments } = await readBody(req);
        const conversation = conversationId ? await harness.conversation(String(conversationId), context) : undefined;
        if (!conversation) {
          res.writeHead(404, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: "Conversation not found" }));
        }
        const text = String(content ?? "");
        let payload = text;
        let entry;
        if (Array.isArray(attachments) && attachments.length > 0) {
          const conversationDoc = await harness.snapshot(AgentDoc, conversation.id, context).catch(() => undefined);
          const cwd = conversationDoc?.cwd;
          if (!cwd) {
            res.writeHead(400, { "Content-Type": "application/json" });
            return res.end(JSON.stringify({ error: "This conversation has no working directory and cannot receive attachments" }));
          }
          try {
            const built = await buildAttachmentContent({
              root: cwd,
              text,
              attachments,
              // 用户消息里的图不会像 read 工具那样被自动缩放，所以在这里按保守上限先缩一遍。
              prepare: (input) => prepareImageBlocks({ ...input, limits: DEFAULT_IMAGE_LIMITS }),
            });
            payload = built.content;
            // entry.data 只记路径与尺寸，前端靠它渲染缩略图；base64 不落库。
            entry = { kind: "app.user-attachments", data: { attachments: built.attachments } };
          } catch (error) {
            res.writeHead(error.status ?? 500, { "Content-Type": "application/json" });
            return res.end(JSON.stringify({ error: error.message }));
          }
        }
        if (!text.trim() && !entry) {
          res.writeHead(400, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: "Content is empty" }));
        }
        // whenBusy 归一口径：票 #658——「等待人工」的会话 park 后永远给不出
        // final boundary，followUp 会卡在 pi.inbox 等不到 place；人的消息是新输入，
        // 有槽明确按 steer 提交（postTools boundary 逐条 place，不打断生成）。
        // 无槽会话保持原口径：非 steer 一律按 followUp（与 durable inbox 的 mode 同名）。
        // slot 在 submit 前查，供 whenBusy 归一与下方 signal 投递共用（同一次查询）。
        const numericId = Number(conversation.id);
        const slot = await findAwaitingSlot(harness, context, { conversationId: numericId });
        const kind = slot !== null || whenBusy === "steer" ? "steer" : "followUp";
        // 票 #667 F-1：组绑定会话在提交输入前做一次可用性预选 —— durable 在
        // prepare 阶段就定死本轮请求的模型，空闲期可用性变化（首选进冷却）后，
        // 新轮首个请求会撞冷却成员。尽力而为：非组会话 / 轮内锁定中 / 无可用
        // 成员都不写，失败不阻断提交（preselectConversation 内部已吃错误）。
        await modelGateOf(harness)?.preselectConversation?.(conversation.id);
        const submission = await conversation.submit(
          {
            type: "input",
            content: payload,
            whenBusy: kind,
            ...(entry === undefined ? {} : { entry }),
          },
          context,
        );
        submission.wait(context).catch(() => {
          // 判据：引导队列的等待失败不改变提交结果（提交已完成/已失败都会经
          // 各自路径回报）；这里只是不让登记链路产生 unhandledRejection。
        });
        // 票 #312/#624：进入排队的 steer / followUp 提交登记进双队列视图，供
        // /api/steering-queue 展示 placed 态（durable inbox 落库后条目即被
        // 移除，内存登记补齐 placed；空闲即 placed 的提交不登记）。
        await trackIfQueued(harness, context, Number(conversation.id), submission.id, {
          kind,
          // 票 #774 AC-1：/api/send 是人类提交入口。
          source: "human",
          text: payload,
          ...(entry === undefined ? {} : { attachments: entry.data.attachments }),
        });
        // 票 #149 AC-2 + 票 #152 覆盖语义：人类经「发送消息」入口提交成功 →
        // 覆盖写 humanIntervened=true（最后一次写入是人类 → 跑完标待读）；
        // 非人类写入经 refreshLastActivity 覆盖写 false（定时任务 persistent 复用主会话不再误报）。
        // 票 #362 AC-2：人类消息落库即产生新 entry → 每次成功发送都刷新最后活跃时间。
        // 写入失败不影响消息投递，只记日志。numericId 见上方 whenBusy 归一处（票 #658）。
        // 存储层 ownerId 要求 number（同 /api/conversation/rename 的口径）。
        await harness.commit((tx) => setConversationMeta(tx, numericId, {
          lastActivityAt: new Date().toISOString(),
          humanIntervened: true,
        }), context)
          .catch((error) => console.error(`[send] 写会话元数据（人类介入标记/最后活跃时间）失败：${error}`));
        // 票 #650 AC-2：该会话有「等待人工」的举手槽（submit 前已查好，票 #658），
        // 人的消息也是一次答案——同时投一条 text signal 唤醒 park 的 Agent
        // （会话 asleep 时模型不跑，消息只进 inbox 没人消费是死路）。
        // 没有槽时不进这条分支，行为完全不变。
        // AC-4：不预判槽是否已睡——上游 signal() 语义覆盖「值先存、槽后睡上」（即醒）；
        // duplicate（重复答）与 delivered 一样不是错误。
        let awaitingSignal;
        if (slot !== null) {
          awaitingSignal = await deliverAwaitingAnswer(harness, context, slot.taskId, slot.requestId, {
            kind: "text",
            value: text,
          });
          // AC-3：投递失败（not_found/closed/invalid）不假装成功：响应原样带出上游结果，
          // 并留日志；消息本身已提交，ok 仍为 true，但调用方能从 awaitingSignal 看出未唤醒。
          if (awaitingSignal !== "delivered" && awaitingSignal !== "duplicate") {
            console.error(`[send] 等待人工信号投递失败（${awaitingSignal}）：会话 #${numericId} requestId=${slot.requestId}`);
          }
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          ok: true,
          submissionId: String(submission.id),
          ...(awaitingSignal === undefined ? {} : { awaitingSignal }),
        }));
      },
    },
    // 回答路由（票 #650 AC-1）：人在「等待人工」槽上选选项 → 向 park 的 Agent 投
    // choice signal 唤醒它。requestId 来自槽位 checkpoint（= 信号 key），槽位是唯一
    // 事实源，不另存「人对哪个 requestId 答过」（AC-7）。
    "/api/awaiting/answer": {
      method: "POST",
      async handler(req, res) {
        const { requestId, choice } = await readBody(req);
        // 入口严格校验：两个字段都必须是字符串，缺任一直接 400，不往下走。
        if (typeof requestId !== "string" || requestId === "" || typeof choice !== "string") {
          res.writeHead(400, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: "requestId and choice are required and must be strings" }));
        }
        const slot = await findAwaitingSlot(harness, context, { requestId });
        if (slot === null) {
          // AC-3：槽位已不在（或从未存在）→ 明确报，不假装成功。
          res.writeHead(404, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: "The awaiting-human slot no longer exists", result: "not_found" }));
        }
        // AC-4：不预判槽是否已睡，直接投——上游 signal() 把值存进任务 memo，
        // 睡上该 key 即醒；duplicate（重复答/已存值）同样不是错误。
        const result = await deliverAwaitingAnswer(harness, context, slot.taskId, slot.requestId, {
          kind: "choice",
          value: choice,
        });
        if (result === "delivered" || result === "duplicate") {
          return sendJson(res, 200, { ok: true, result });
        }
        // AC-3：投递失败不假装成功——把上游结果原样报出（not_found/closed/invalid）。
        const status = result === "not_found" ? 404 : result === "closed" ? 409 : 400;
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: `Answer was not accepted: ${result}`, result }));
      },
    },
    // 附件上传：请求体就是文件裸流（同 /api/files/upload 的口径）。
    // 落盘到 <项目>/.pi-box/uploads/，文件名由后端生成，前端不能指定路径。
    "/api/attachments/upload": {
      method: "POST",
      async handler(req, res) {
        const params = queryOf(req);
        try {
          // 调用方给 conversationId 而不是项目名：工作目录由会话自己决定，
          // 元项目（没有项目名）也能收附件。
          const conversationId = params.get("conversationId");
          const conversation = conversationId ? await harness.conversation(conversationId, context) : undefined;
          if (!conversation) {
            res.writeHead(404, { "Content-Type": "application/json" });
            return res.end(JSON.stringify({ error: "Conversation not found" }));
          }
          const doc = await harness.snapshot(AgentDoc, conversation.id, context).catch(() => undefined);
          if (!doc?.cwd) {
            res.writeHead(400, { "Content-Type": "application/json" });
            return res.end(JSON.stringify({ error: "This conversation has no working directory" }));
          }
          const saved = await saveAttachment(req, { root: doc.cwd, name: params.get("name") });
          sendJson(res, 200, { ok: true, ...saved });
        } catch (error) {
          res.writeHead(error.status ?? 500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: error.message }));
        }
      },
    },
    // 附件预览：会话记录里的缩略图走这里。按 conversationId 找 cwd，
    // 而不是项目名 —— 元项目没有项目名，但它照样能贴图。
    "/api/attachments/preview": {
      method: "GET",
      async handler(req, res) {
        const params = queryOf(req);
        try {
          const conversation = params.get("conversationId")
            ? await harness.conversation(params.get("conversationId"), context)
            : undefined;
          const doc = conversation ? await harness.snapshot(AgentDoc, conversation.id, context).catch(() => undefined) : undefined;
          if (!doc?.cwd) {
            res.writeHead(404, { "Content-Type": "application/json" });
            return res.end(JSON.stringify({ error: "Conversation not found" }));
          }
          const { bytes } = await readAttachment(doc.cwd, params.get("path"));
          const mime = detectImageMime(bytes) ?? "application/octet-stream";
          res.writeHead(200, { "Content-Type": mime, "Cache-Control": "private, max-age=3600" });
          res.end(bytes);
        } catch (error) {
          res.writeHead(error.status ?? 500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: error.message }));
        }
      },
    },
    // 删除附件（发送失败或用户移除 chip 时调用）。
    "/api/attachments/delete": {
      method: "POST",
      async handler(req, res) {
        const { conversationId, path } = await readBody(req);
        try {
          const conversation = conversationId ? await harness.conversation(String(conversationId), context) : undefined;
          const doc = conversation ? await harness.snapshot(AgentDoc, conversation.id, context).catch(() => undefined) : undefined;
          if (!doc?.cwd) {
            res.writeHead(404, { "Content-Type": "application/json" });
            return res.end(JSON.stringify({ error: "Conversation not found" }));
          }
          await deleteAttachment(doc.cwd, path);
          sendJson(res, 200, { ok: true });
        } catch (error) {
          res.writeHead(error.status ?? 500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: error.message }));
        }
      },
    },
    // 队列只读接口（票 #312 AC-1/AC-2，票 #624 扩展双队列）：按会话返回
    // steer / followUp 队列，按 submissionId 升序（即发送顺序）；Conversation not found → 404。
    "/api/steering-queue": {
      method: "GET",
      async handler(req, res) {
        const params = queryOf(req);
        const conversationId = params.get("conversationId");
        const conversation = conversationId ? await harness.conversation(String(conversationId), context) : undefined;
        if (!conversation) {
          res.writeHead(404, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: "Conversation not found" }));
        }
        const queue = await steeringQueueOf(harness, context, Number(conversation.id));
        sendJson(res, 200, { ok: true, queue });
      },
    },
    // 队列撤回接口（票 #312 AC-3，票 #624 对 followUp 同样生效，票 #774 加来源鉴权）：
    // 先判来源——只有人类来源的条目可撤回，非人类/来源未知一律拒绝
    // （ok:false + result，条目留在队列里，不抛 500）；放行的再对 queued 的
    // steer / followUp 调 durable 撤回：
    // placed → already_placed，不存在 → not_found，已结算 → settled，都不抛 500。
    "/api/steering-queue/abort": {
      method: "POST",
      async handler(req, res) {
        const { conversationId, submissionId } = await readBody(req);
        const id = Number(submissionId);
        if (!Number.isSafeInteger(id) || id <= 0) {
          res.writeHead(400, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: "Missing or invalid submissionId" }));
        }
        const numericConversationId =
          conversationId == null || conversationId === "" ? undefined : Number(conversationId);
        if (numericConversationId !== undefined && (!Number.isSafeInteger(numericConversationId) || numericConversationId <= 0)) {
          res.writeHead(400, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: "Invalid conversationId" }));
        }
        const rejection = await abortRejection(harness, context, id, numericConversationId);
        if (rejection !== null) {
          return sendJson(res, 200, { ok: false, result: rejection });
        }
        const result = await harness.abortSubmission(id, context, numericConversationId);
        if (result === "aborted") forgetSubmission(id);
        sendJson(res, 200, { ok: true, result });
      },
    },
    // 终止会话：中止当前运行（跨后台边界，撤回排队中的输入）。
    "/api/abort": {
      method: "POST",
      async handler(req, res) {
        const { conversationId } = await readBody(req);
        const conversation = conversationId ? await harness.conversation(String(conversationId), context) : undefined;
        if (!conversation) {
          res.writeHead(404, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: "Conversation not found" }));
        }
        await conversation.abort(context, { background: true }).catch(() => {
          // 判据：会话已处终态/已被并发 abort 时 abort 会抛——对调用方而言
          // 「已中止」与「中止成功」等价，保持 200 契约不变。
        });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      },
    },
    // 重命名会话（只改显示名，不动角色/项目归属）。
    // 历史会话按需查询（票 #167 AC-3 接口契约）：快照/SSE 只带「活跃 + 最近 N 条」，
    // 其余会话由客户端按当前选中 actor 用游标分页拉取。只读，不写任何会话数据。
    "/api/conversations/query": {
      method: "GET",
      async handler(req, res) {
        const url = new URL(req.url, `http://${req.headers.host}`);
        const project = url.searchParams.get("project") || null;
        const actorType = url.searchParams.get("actorType") || null;
        const agentPath = url.searchParams.get("agentPath") || null;
        const cursor = url.searchParams.get("cursor");
        const limit = url.searchParams.get("limit");
        try {
          const result = await queryConversationSummaries(harness, { project, actorType, agentPath, cursor, limit });
          sendJson(res, 200, result);
        } catch (error) {
          sendJson(res, 500, { error: error?.message ?? String(error) });
        }
      },
    },
    // 会话树同源接口（票 #558 AC-1/AC-4）：前端三处状态展示（会话列表行状态点 /
    // 项目树助理・Agent 行状态点 / 活跃会话弹窗）全部从这份森林派生。
    // 按需接口，不进 SSE 全量；服务端自带 10s TTL 缓存（#556 AC-5）；
    // ?fresh=1 强制重建（不写缓存），供窗口等偏好保存后立即生效。
    "/api/conversation-tree": {
      method: "GET",
      async handler(req, res) {
        const url = new URL(req.url, `http://${req.headers.host}`);
        const fresh = url.searchParams.get("fresh") === "1";
        const trees = await buildConversationTrees(harness, { fresh });
        sendJson(res, 200, { trees });
      },
    },
    "/api/conversation/rename": {
      method: "POST",
      async handler(req, res) {
        // 票 #593：链路上提到 project-mutations.mjs，与 MCP 工具 rename_conversation
        // 同一份实现；状态码映射保持原口径：Conversation not found → 404，其余校验失败 → 400。
        const { conversationId, title } = await readBody(req);
        try {
          const result = await renameConversationTitle(harness, context, conversationId, title);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
        } catch (error) {
          // 与原实现同口径：非领域校验错误照常上抛（guardErrors 兜底 500）；
          // Conversation not found → 404，其余校验失败 → 400。
          if (!(error instanceof ProjectMutationError)) throw error;
          const status = error.code === "conversation_not_found" ? 404 : 400;
          res.writeHead(status, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: error.message }));
        }
      },
    },
    // 页面为当前助理或 Agent 新建独立持久会话。
    "/api/role-conversations": {
      method: "POST",
      async handler(req, res) {
        const { project, actorType, actorName } = await readBody(req);
        if (!project || !(await listProjects()).includes(project)) {
          res.writeHead(404, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: "Project not found" }));
        }
        try {
          const conversationId = await createRoleConversation(harness, project, actorType, actorName);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, conversationId }));
        } catch (error) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: error.message }));
        }
      },
    },
  };
}
