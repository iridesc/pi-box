// 票 #188（父 spec #182）：维护中横幅 + 保留最后一份好数据 + 状态请求判状态码。
//
// 覆盖（逐条对应 issue 的 AC）：
// - AC-1：收到带维护标记的状态数据时，本地已有的项目 / 会话 / 详情数据不被空占位清空
//         （preserveSnapshotUnderMaintenance），并渲染「维护中（步骤 X）」横幅（renderMaintenanceBanner）。
// - AC-2：维护期间「新建项目」按钮不误禁用——只有明确 hasKey === false 才禁用（renderStatus）。
// - AC-3：维护标记消失后横幅自动隐藏（renderMaintenanceBanner），无标记快照原样透传、
//         实时数据直接驱动界面（preserveSnapshotUnderMaintenance + diffSnapshot 感知维护标记变化）。
// - AC-4：refresh() 先判 HTTP 状态码，非 2xx 的响应体不覆盖已有状态。
// - AC-5：删除会话行为由既有回归覆盖（session-delete-button.test.mjs / conversation-delete.test.mjs），
//         本文件额外验证 deleteConversation 的删除路径仍经 forgetDeletedConversation + refresh。
//
// 做法沿用 #57 / #123：从 web/app.js 逐字切出真实实现（sliceFunction），在 new Function 里
// 注入假 DOM / 假 fetch 执行，不引入 DOM 依赖，也不起网络/服务。
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { loadFrontendSource } from "./frontend-source.mjs";
import { setLocale, t } from "../web/js/i18n.js";

// 票 #733：界面文案已迁移到 i18n 字典；本文件断言口径仍是中文，
// 统一切到 zh locale，并把 t 注入全局（new Function 切片代码在全局作用域求值）。
setLocale("zh");
globalThis.t = t;

const _srcDir = dirname(fileURLToPath(import.meta.url));
const APP_JS = join(dirname(_srcDir), "web", "app.js");

/** 从 app.js 源文件里按 `function <name>(` 切出一个顶层函数的完整源码（花括号配平）。 */
function sliceFunction(source, name) {
  const anchor = source.indexOf(`function ${name}(`);
  assert.ok(anchor >= 0, `web/app.js 里找不到函数 ${name}`);
  // 异步函数：把 `async ` 前缀一并切进来，否则函数体里的 await 会语法报错。
  const start = source.lastIndexOf("async ", anchor) === anchor - 6 ? anchor - 6 : anchor;
  let i = anchor + `function ${name}`.length;
  let parens = 0;
  for (; i < source.length; i += 1) {
    if (source[i] === "(") parens += 1;
    else if (source[i] === ")") {
      parens -= 1;
      if (parens === 0) break;
    }
  }
  const bodyStart = source.indexOf("{", i);
  assert.ok(bodyStart > 0, `函数 ${name} 没有函数体`);
  let depth = 0;
  for (let j = bodyStart; j < source.length; j += 1) {
    if (source[j] === "{") depth += 1;
    else if (source[j] === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(start, j + 1);
    }
  }
  throw new Error(`函数 ${name} 的源码没切完（花括号不配平）`);
}

const source = await loadFrontendSource();

// ── 纯函数：本地数据保留（AC-1 / AC-3）────────────────────────────────────────
// eslint-disable-next-line no-new-func
const preserveSnapshotUnderMaintenance = new Function(
  `${sliceFunction(source, "preserveSnapshotUnderMaintenance")}\n return preserveSnapshotUnderMaintenance;`,
)();

test("AC-1：维护标记 + 空占位列表 → 本地已有数据保留，不被清空", () => {
  const prev = {
    projects: ["demo"],
    conversations: [{ id: "7", title: "旧会话" }],
    agentsByProject: { demo: [{ path: "web" }] },
    hasKey: true,
  };
  const fallback = {
    projects: [],
    conversations: [],
    agentsByProject: {},
    hasKey: true,
    maintenance: { startedAt: "t", reason: "r", step: "cleaning-database", recovering: false },
    recovery: { failed: false },
  };
  const merged = preserveSnapshotUnderMaintenance(prev, fallback);
  assert.deepEqual(merged.projects, ["demo"]);
  assert.deepEqual(merged.conversations, [{ id: "7", title: "旧会话" }]);
  assert.deepEqual(merged.agentsByProject, { demo: [{ path: "web" }] });
  // 维护标记 / 恢复信息照常采纳（降级登记是实时值）
  assert.equal(merged.maintenance.step, "cleaning-database");
  assert.deepEqual(merged.recovery, { failed: false });
  // 本地保留不改写原对象
  assert.deepEqual(prev.conversations, [{ id: "7", title: "旧会话" }]);
});

test("AC-1：维护标记 + 非空数据（上一份好快照）→ 照常采纳服务端数据", () => {
  const prev = { projects: ["old"], conversations: [{ id: "1" }] };
  const fresh = {
    projects: ["demo", "other"],
    conversations: [{ id: "2" }],
    maintenance: { startedAt: "t", reason: "r", step: "aborting-tasks", recovering: false },
  };
  const merged = preserveSnapshotUnderMaintenance(prev, fresh);
  assert.deepEqual(merged.projects, ["demo", "other"]);
  assert.deepEqual(merged.conversations, [{ id: "2" }]);
});

test("AC-3：无维护标记 → 快照原样透传（实时数据直接驱动界面）", () => {
  const prev = { projects: ["old"], conversations: [{ id: "1" }] };
  const live = { projects: ["demo"], conversations: [{ id: "3" }] };
  const merged = preserveSnapshotUnderMaintenance(prev, live);
  assert.equal(merged, live); // 原样透传，不做包装
});

test("AC-1：首次加载（本地无数据）→ 维护兜底快照照常采纳，不阻塞渲染", () => {
  const fallback = { projects: [], conversations: [], maintenance: { step: "starting-harness" } };
  const merged = preserveSnapshotUnderMaintenance(null, fallback);
  assert.equal(merged, fallback);
});

// ── diffSnapshot 感知维护标记（AC-1 / AC-3 的 SSE 路径）────────────────────────
// eslint-disable-next-line no-new-func
const diffSnapshot = new Function(
  `${sliceFunction(source, "diffSnapshot")}\n${sliceFunction(source, "sameJson")}\n return diffSnapshot;`,
)();

test("AC-1/AC-3：维护标记出现 / 消失都触发状态栏重绘（横幅随之显隐）", () => {
  const base = { projects: ["demo"], conversations: [], model: { provider: "p", modelId: "m" }, hasKey: true };
  const withMarker = { ...base, maintenance: { step: "cleaning-database" } };
  assert.equal(diffSnapshot(base, withMarker).status, true); // 标记出现
  assert.equal(diffSnapshot(withMarker, base).status, true); // 标记消失（维护结束）
  const step2 = { ...withMarker, maintenance: { step: "starting-harness" } };
  assert.equal(diffSnapshot(withMarker, step2).status, true); // 换步骤
});

// ── 假 DOM ────────────────────────────────────────────────────────────────────
function fakeClassList(initial = new Set()) {
  const set = new Set(initial);
  return {
    add: (c) => set.add(c),
    remove: (c) => set.delete(c),
    contains: (c) => set.has(c),
  };
}

function makeFakeDocument() {
  const nodes = {
    "new-project": { disabled: false },
    "maintenance-banner": { textContent: "", className: "", classList: fakeClassList(["hidden"]) },
  };
  return { nodes, getElementById: (id) => nodes[id] ?? null };
}

function buildStatusUi(initialState) {
  const doc = makeFakeDocument();
  const body = `
    ${sliceFunction(source, "maintenanceStepLabel")}
    ${sliceFunction(source, "renderMaintenanceBanner")}
    ${sliceFunction(source, "renderStatus")}
    return { renderStatus, renderMaintenanceBanner };
  `;
  // 票 #567 返工 F-2：renderStatus 现在读写标题常量（禁用原因 title），
  // 按源码真实定义行切片注入，避免测试与实现文案脱钩。
  const titleConstDecls = ["NEW_PROJECT_TITLE_KEY", "NEW_PROJECT_DISABLED_TITLE_KEY"]
    .map((name) => source.match(new RegExp(`^const ${name} = [^\\n]*;`, "m")));
  for (const decl of titleConstDecls) assert.ok(decl, "render-pipeline 源里找不到标题常量声明");
  const api = new Function("state", "document", `${titleConstDecls.map((d) => d[0]).join("\n")}\n${body}`)(initialState, doc);
  return { ...api, doc };
}

// ── AC-2：「新建项目」按钮只在明确 hasKey === false 时禁用（票 #436 后页头状态栏已删除）──
test("AC-2：维护期间（hasKey=true）新建项目按钮不误禁用", () => {
  const ui = buildStatusUi({
    model: { provider: "p", modelId: "m" },
    hasKey: true,
    projects: ["demo"],
    maintenance: { step: "cleaning-database" },
  });
  ui.renderStatus();
  assert.equal(ui.doc.nodes["new-project"].disabled, false);
});

test("AC-2：hasKey 未知（undefined，维护兜底/加载中）不当成「没配」", () => {
  const ui = buildStatusUi({ model: { provider: "p", modelId: "m" }, maintenance: { step: "closing-harness" } });
  ui.renderStatus();
  assert.equal(ui.doc.nodes["new-project"].disabled, false);
});

test("AC-2：真的没配 key（hasKey=false）时新建项目按钮禁用", () => {
  const ui = buildStatusUi({ model: { provider: "p", modelId: "m" }, hasKey: false });
  ui.renderStatus();
  assert.equal(ui.doc.nodes["new-project"].disabled, true);
});

// ── AC-1 / AC-3：横幅显隐 ─────────────────────────────────────────────────────
test("AC-1：维护标记 → 顶部横幅显示「维护中（步骤 X）」，步骤用中文标签", () => {
  const ui = buildStatusUi({
    model: { provider: "p", modelId: "m" },
    hasKey: true,
    maintenance: { startedAt: "t", reason: "数据库清理", step: "cleaning-database", recovering: false },
  });
  ui.renderStatus();
  const banner = ui.doc.nodes["maintenance-banner"];
  assert.equal(banner.classList.contains("hidden"), false);
  assert.ok(banner.textContent.includes("维护中"));
  assert.ok(banner.textContent.includes("清理并压缩数据库")); // maintenanceStepLabel 中文步骤
});

test("AC-3：维护结束（标记消失）→ 横幅自动隐藏并清空文案", () => {
  const ui = buildStatusUi({
    model: { provider: "p", modelId: "m" },
    hasKey: true,
    maintenance: { step: "starting-harness" },
  });
  ui.renderStatus();
  assert.equal(ui.doc.nodes["maintenance-banner"].classList.contains("hidden"), false);
  // 模拟维护结束后的新快照：无 maintenance 标记
  const live = buildStatusUi({ model: { provider: "p", modelId: "m" }, hasKey: true, projects: ["demo"] });
  live.renderStatus();
  assert.equal(live.doc.nodes["maintenance-banner"].classList.contains("hidden"), true);
  assert.equal(live.doc.nodes["maintenance-banner"].textContent, "");
});

test("AC-1：故障恢复中的维护横幅带恢复提示", () => {
  const ui = buildStatusUi({
    model: { provider: "p", modelId: "m" },
    hasKey: true,
    maintenance: { step: "closing-harness", recovering: true },
  });
  ui.renderStatus();
  assert.ok(ui.doc.nodes["maintenance-banner"].textContent.includes("故障恢复中"));
});

// ── AC-4：refresh() 先判状态码 ────────────────────────────────────────────────
function buildRefresh(fetchStub, initialState) {
  const body = `
    let state = arguments[0];
    let agentsCache = {};
    let schedulesCache = {};
    let expandedProjects = new Set();
    let renderCount = 0;
    const saveExpandedProjects = () => {};
    const rememberStaticVersions = (s) => s;
    // 票 #384：adoptSnapshot 里的乐观占位剪枝，本沙箱无新建占位，空操作即可。
    const prunePendingConversations = () => {};
    ${sliceFunction(source, "adoptSnapshot")}
    function render() { renderCount += 1; }
    const fetch = arguments[1];
    ${sliceFunction(source, "preserveSnapshotUnderMaintenance")}
    ${sliceFunction(source, "refresh")}
    return { call: () => refresh(), getState: () => state, renders: () => renderCount };
  `;
  // eslint-disable-next-line no-new-func
  return new Function(body)(initialState, fetchStub);
}

test("AC-4：非 2xx（503 维护提示）响应体不得覆盖已有状态，也不触发重绘", async () => {
  const local = {
    projects: ["demo"],
    conversations: [{ id: "7" }],
    agentsByProject: { demo: [] },
    hasKey: true,
  };
  const h = buildRefresh(async () => ({
    ok: false,
    status: 503,
    json: async () => ({ error: "服务维护中（系统维护中），请稍后重试", maintenance: { step: "x" } }),
  }), local);
  await h.call();
  assert.equal(h.getState(), local); // 原状态原对象，未被错误响应覆盖
  assert.equal(h.renders(), 0);
});

test("AC-4：2xx 正常快照 → 状态更新并触发重绘", async () => {
  const fresh = {
    projects: ["demo"],
    conversations: [{ id: "8" }],
    agentsByProject: { demo: [] },
    hasKey: true,
    staticVersions: { agents: "v1" },
  };
  const h = buildRefresh(async () => ({ ok: true, status: 200, json: async () => fresh }), null);
  await h.call();
  assert.equal(h.getState(), fresh);
  assert.equal(h.renders(), 1);
});

test("AC-1（经 refresh 路径）：维护兜底快照的空列表不覆盖本地数据", async () => {
  const local = {
    projects: ["demo"],
    conversations: [{ id: "7" }],
    agentsByProject: { demo: [{ path: "web" }] },
    hasKey: true,
  };
  const h = buildRefresh(async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      projects: [],
      conversations: [],
      agentsByProject: {},
      hasKey: true,
      maintenance: { startedAt: "t", reason: "r", step: "cleaning-database", recovering: false },
    }),
  }), local);
  await h.call();
  const s = h.getState();
  assert.deepEqual(s.projects, ["demo"]);
  assert.deepEqual(s.conversations, [{ id: "7" }]);
  assert.deepEqual(s.agentsByProject, { demo: [{ path: "web" }] });
  assert.equal(s.maintenance.step, "cleaning-database");
  assert.equal(h.renders(), 1);
});

// ── AC-5：删除会话路径不被本票改动破坏（静态断言 + 既有回归测试兜底）──────────
test("AC-5：deleteConversation 成功后仍走 forgetDeletedConversation + refresh", () => {
  const src = sliceFunction(source, "deleteConversation");
  assert.ok(src.includes("forgetDeletedConversation(id)"), "删除成功后必须清理本地缓存/选中态");
  assert.ok(src.includes("await refresh()"), "删除成功后必须刷新快照");
  const forget = sliceFunction(source, "forgetDeletedConversation");
  for (const cache of [
    "conversationDetailCache.delete(key)",
    "conversationRenderCache.delete(key)",
    "composerCache.delete(key)",
    "draftCache.delete(key)",
    "unreadConversations.delete(key)",
  ]) {
    assert.ok(forget.includes(cache), `forgetDeletedConversation 必须清理 ${cache}`);
  }
});