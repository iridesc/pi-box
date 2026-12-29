// 票 #324：快照模块直接调用测试（不经 HTTP）。
// AC-3：快照对象结构与重构前完全一致 —— fixture 是在拆分前的 harness.mjs 上
//       直接调用 boxSnapshot 采集的，规范化临时目录后深度相等。
// AC-4：直接调用快照入口 + aggregateActorStatus 的 rank 规则
//       （#741：stuck > running > waiting-tool > queued > error > idle）。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-snapshot-direct-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
await mkdir(join(root, "workspace", "demo"), { recursive: true });
await mkdir(join(root, "meta"), { recursive: true });
if (!process.env.PI_BOXD_DATA_DIR.startsWith(tmpdir())
    || process.env.PI_BOXD_DATA_DIR.includes(join(".pi-boxd"))) {
  console.error("DATA_DIR 未隔离，拒绝执行");
  process.exit(1);
}

const { boxSnapshot, aggregateActorStatus } = await import("../src/box-snapshot.mjs");

// 票 #528：配置文档存储绑定（本文件不起完整 harness，用独立内存 Session）。
const { bindTestConfigDocs } = await import("./helpers/config-store.mjs");
bindTestConfigDocs();

const { projectCwd } = await import("../src/paths.mjs");
const { AgentDoc, LiveDoc } = await import("@earendil-works/pi-durable");
const { ConversationMeta } = await import("../src/conversation-meta.mjs");

test.after(async () => { await rm(root, { recursive: true, force: true }); });

const metas = {
  1: { project: "demo", actorType: "assistant", actorName: "助理", source: "main", title: "项目主会话", createdAt: 1_700_000_000_000 },
  2: { project: "demo", actorType: "agent", actorName: "worker", agentPath: "lead/worker", agentDepth: 2, source: "subagent", title: "lead/worker", parentConversationId: "1", createdAt: 1_700_000_001_000 },
  3: { project: "demo", actorType: "agent", actorName: "ops", agentPath: "ops/run", agentDepth: 2, source: "subagent", title: "ops/run", parentConversationId: "1", createdAt: 1_700_000_002_000 },
};
const lives = {
  1: null,
  2: { run: {}, tools: [] }, // running
  3: { run: {}, tools: [{ status: "done" }] }, // waiting-tool
};
function fakeHarness() {
  return {
    async commit(fn) {
      return fn({ scanConversations: async () => ({ items: [
        { id: 1, owner: null }, { id: 2, owner: null }, { id: 3, owner: null },
      ] }) });
    },
    async watchTaskGraph() { return { value: null, stop: async () => {} }; },
    async snapshot(def, id) {
      if (def === AgentDoc) return { cwd: projectCwd("demo"), instructions: "" };
      if (def === ConversationMeta) return metas[id] ?? null;
      if (def === LiveDoc) return lives[id] ?? null;
      return null;
    },
  };
}

/** 规范化：把临时目录根路径替换成占位符，fixture 才可比。
 * statusSince 走 statusSinceOf 内存账本（票 #339 AC-2），首次取值是 Date.now()，
 * 不可预先固定 → 统一替换成占位符后再深度比较。 */
const normalize = (value) => JSON.parse(JSON.stringify(value).split(root).join("<TMP_ROOT>")
  .replace(/"statusSince":\d+/g, '"statusSince":"<TS>"'));

/** 重构前（快照逻辑还在 harness.mjs 内联时）直接调用 boxSnapshot 采集的完整快照 fixture。
 * rebase 到 f2c0dbf 后按票 #339（已合入 main）的新基线补齐 model/statusSince/statusDetail 三个字段。 */
const FIXTURE = {
  "conversations": [
    {
      "id": "1",
      "owner": null,
      "project": "demo",
      "actorType": "assistant",
      "actorName": "助理",
      "agentPath": null,
      "agentDepth": null,
      "source": "main",
      "title": "项目主会话",
      "parentConversationId": null,
      "parentAgentPath": null,
      "scheduleId": null,
      "createdAt": 1700000000000,
      "humanIntervened": false,
      "lastActivityAt": 1700000000000,
      "status": "idle",
      "model": null,
      "statusSince": "<TS>",
      "statusDetail": null
    },
    {
      "id": "2",
      "owner": null,
      "project": "demo",
      "actorType": "agent",
      "actorName": "worker",
      "agentPath": "lead/worker",
      "agentDepth": 2,
      "source": "subagent",
      "title": "lead/worker",
      "parentConversationId": "1",
      "parentAgentPath": "lead",
      "scheduleId": null,
      "createdAt": 1700000001000,
      "humanIntervened": false,
      "lastActivityAt": 1700000001000,
      "status": "running",
      "model": null,
      "statusSince": "<TS>",
      "statusDetail": null
    },
    {
      "id": "3",
      "owner": null,
      "project": "demo",
      "actorType": "agent",
      "actorName": "ops",
      "agentPath": "ops/run",
      "agentDepth": 2,
      "source": "subagent",
      "title": "ops/run",
      "parentConversationId": "1",
      "parentAgentPath": "ops",
      "scheduleId": null,
      "createdAt": 1700000002000,
      "humanIntervened": false,
      "lastActivityAt": 1700000002000,
      "status": "waiting-tool",
      "model": null,
      "statusSince": "<TS>",
      "statusDetail": null
    }
  ],
  "convCoverage": {
    "total": 3,
    "rule": "active+recent",
    "recentLimit": 60,
    "included": 3
  },
  "taskGraph": null,
  "model": {
    "provider": "openai",
    "modelId": "gpt-4o"
  },
  "hasKey": false,
  "projects": [
    "meta",
    "demo"
  ],
  "metaProject": "meta",
  "metaDir": "<TMP_ROOT>/meta",
  "agentsStatus": {
    "meta": {},
    "demo": {
      "lead/worker": {
        "status": "running",
        "conversationId": "2",
        "conversationIds": [
          "2"
        ]
      },
      "ops/run": {
        "status": "waiting-tool",
        "conversationId": "3",
        "conversationIds": [
          "3"
        ]
      }
    }
  },
  "assistantStatus": {
    "meta": {
      "status": "idle",
      "conversationId": null,
      "conversationIds": []
    },
    "demo": {
      "status": "idle",
      "conversationId": null,
      "conversationIds": [
        "1"
      ]
    }
  },
  "modelRuns": {
    "groups": [
      {
        "key": "unknown",
        "provider": null,
        "modelId": "unknown",
        "limit": null,
        "runs": [
          {
            "type": "session",
            "status": "running",
            "conversationId": "2",
            "project": "demo",
            "title": "lead/worker"
          },
          {
            "type": "session",
            "status": "waiting-tool",
            "conversationId": "3",
            "project": "demo",
            "title": "ops/run"
          }
        ],
        "queued": []
      }
    ],
    "totals": {
      "groups": 1,
      "runs": 2,
      "queued": 0
    }
  },
  "modelCooldown": [],
  "toolWatchdog": {
    "stuckAfterMs": 1800000,
    "stuck": []
  },
  "degradedConversations": [],
  "repair": {
    "summary": "存在降级会话：它们已从正常会话列表隔离，平台其余部分保持可用。",
    "backupDir": "<TMP_ROOT>/data/backups",
    "degradedListUrl": "/api/degraded",
    "degradedQueryUrl": "/api/degraded",
    "isolateUrl": "/api/degraded/isolate",
    "recheckUrl": "/api/degraded/recheck",
    "steps": [
      "1. 先保住现场：不要删除 data-dir 里的 session.sqlite；备份在 <TMP_ROOT>/data/backups（最新一份可在 GET /api/degraded 的 latestBackup 里看到）。",
      "2. 查看坏会话：GET /api/degraded（或 GET /api/degraded 列表），错误原因会写明是哪份文档物化失败。",
      "3. 修好后重新检查：POST /api/degraded/recheck（body {\"id\": <会话id>} 只查一个；不传则全部）——通过后会话自动回到正常列表。",
      "4. 也可以先把它人工隔离：POST /api/degraded/isolate（body {\"id\": <会话id>}），确认后再修。",
      "5. 需要回滚时用备份目录里最新的完整副本（在停机维护窗口里替换 session.sqlite）。"
    ]
  },
  "agentsByProject": {
    "meta": [],
    "demo": []
  },
  "projectIcons": {},
  "projectReportsEnabled": {},
  "assistantByProject": {
    "meta": {
      "name": null,
      "model": null,
      "tools": [
        "read",
        "write",
        "edit",
        "bash"
      ],
      "mcps": null,
      "mcpTools": null,
      "skills": null,
      "agents": [],
      "reports": null,
      "thinkingLevel": null,
      "heredity": null,
      "compaction": {},
      "icon": null,
      "instructions": ""
    },
    "demo": {
      "name": null,
      "model": null,
      "tools": [
        "read",
        "write",
        "edit",
        "bash"
      ],
      "mcps": null,
      "mcpTools": null,
      "skills": null,
      "agents": [],
      "reports": null,
      "thinkingLevel": null,
      "heredity": null,
      "compaction": {},
      "icon": null,
      "instructions": ""
    }
  },
  "schedulesByProject": {
    "meta": [],
    "demo": []
  },
  "availableTools": [
    "read",
    "write",
    "edit",
    "bash"
  ],
  "toolCatalog": [
    {
      "name": "内置",
      "tools": [
        {
          "name": "read",
          "label": "read",
          "available": true,
          "locked": false,
          "reason": null
        },
        {
          "name": "write",
          "label": "write",
          "available": true,
          "locked": false,
          "reason": null
        },
        {
          "name": "edit",
          "label": "edit",
          "available": true,
          "locked": false,
          "reason": null
        },
        {
          "name": "bash",
          "label": "bash",
          "available": true,
          "locked": false,
          "reason": null
        }
      ]
    }
  ],
  "mcpCatalog": [],
  "staticVersions": {
    "agents": "13f3932db91097c1",
    "assistants": "027262b40ad49283",
    "icons": "bc914570578ce696",
    "schedules": "edfe813e2fdc6634",
    "tools": "38a8cca846986e36"
  }
};

test("#324 AC-3/AC-4：不经 HTTP 直接调用 boxSnapshot，结构与重构前 fixture 深度相等", async () => {
  const snap = await boxSnapshot(fakeHarness());
  assert.deepStrictEqual(normalize(snap), FIXTURE);
});

test("#741 AC-4：aggregateActorStatus 的 rank 规则 stuck > running > waiting-tool > queued > error > idle", () => {
  const ranks = ["stuck", "running", "waiting-tool", "queued", "error", "idle"];
  // 任意两档同场：高的一档必须是代表状态，且与输入顺序无关。
  for (let i = 0; i < ranks.length; i++) {
    for (let j = i + 1; j < ranks.length; j++) {
      for (const order of [[ranks[i], ranks[j]], [ranks[j], ranks[i]]]) {
        const { assistant } = aggregateActorStatus(order.map((status, index) => ({
          id: String(index + 1), actorType: "assistant", actorName: "助理", status,
        })));
        assert.equal(assistant.status, ranks[i],
          `${ranks[i]} 应压过 ${ranks[j]}（rank 顺序 ${ranks.join(" > ")}，输入 ${order.join(",")}）`);
      }
    }
  }
  // 同档多个会话：id 全留，conversationId 指向最先出现的那个。
  const same = aggregateActorStatus([
    { id: "7", actorType: "agent", actorName: "w", agentPath: "a/w", status: "running" },
    { id: "8", actorType: "agent", actorName: "w", agentPath: "a/w", status: "running" },
  ]);
  assert.deepEqual(same.agents["a/w"], { status: "running", conversationId: "7", conversationIds: ["7", "8"] });
});

test("#741 AC-4：pending 已从 rank 表删除；queued 不压过 running", () => {
  // pending 不再是会话状态：rank 表无此档（?? 0），永远压不过 idle。
  const withPending = aggregateActorStatus([
    { id: "1", actorType: "assistant", actorName: "助理", status: "pending" },
    { id: "2", actorType: "assistant", actorName: "助理", status: "idle" },
  ]);
  assert.equal(withPending.assistant.status, "idle", "pending 不应再压过 idle");
  // queued 低于 running / waiting-tool（#741：queued 不抢「最活跃」代表权）。
  const running = aggregateActorStatus([
    { id: "1", actorType: "assistant", actorName: "助理", status: "running" },
    { id: "2", actorType: "assistant", actorName: "助理", status: "queued" },
  ]);
  assert.equal(running.assistant.status, "running");
});