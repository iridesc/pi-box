// 票 #264（历史）：身份条曾挪进 panel-head。票 #709 改形：身份条仅移动端
// 可见（CSS 默认隐藏，≤760px 显示图标+角色名一行），桌面端不显示。
// 静态结构断言（index.html / style.css）+ renderSessions 行为断言
// （切片求值 + 最小 DOM 垫片，同 conversation-time-buckets 的 seam 写法）。
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setLocale, t } from "../web/js/i18n.js";

// 票 #733：界面文案已迁移到 i18n 字典；本文件断言口径仍是中文，
// 统一切到 zh locale，并把 t 注入全局（new Function 切片代码在全局作用域求值）。
setLocale("zh");
globalThis.t = t;

const _srcDir = dirname(fileURLToPath(import.meta.url));
const WEB = join(dirname(_srcDir), "web");
const html = await readFile(join(WEB, "index.html"), "utf8");
const css = await readFile(join(WEB, "style.css"), "utf8");
const appSource = await readFile(join(WEB, "app.js"), "utf8");

/** 从 app.js 源文件里按 `function <name>(` 切出顶层函数的完整源码（花括号配平）。 */
function sliceFunction(name) {
  const anchor = appSource.indexOf(`function ${name}(`);
  assert.ok(anchor >= 0, `web/app.js 里找不到函数 ${name}`);
  let i = anchor + `function ${name}`.length;
  let parens = 0;
  for (; i < appSource.length; i += 1) {
    if (appSource[i] === "(") parens += 1;
    else if (appSource[i] === ")") {
      parens -= 1;
      if (parens === 0) break;
    }
  }
  const bodyStart = appSource.indexOf("{", i);
  assert.ok(bodyStart > 0, `函数 ${name} 没有函数体`);
  let depth = 0;
  for (let j = bodyStart; j < appSource.length; j += 1) {
    if (appSource[j] === "{") depth += 1;
    else if (appSource[j] === "}") {
      depth -= 1;
      if (depth === 0) return appSource.slice(anchor, j + 1);
    }
  }
  throw new Error(`函数 ${name} 花括号不配平`);
}

/** 最小 DOM 垫片：只覆盖 renderSessions 用到的节点操作。 */
function makeNode(tagName, className = "") {
  return {
    tagName,
    className,
    textContent: "",
    hidden: false,
    children: [],
    appendChild(child) { child.parent = this; this.children.push(child); return child; },
    replaceChildren(...children) {
      this.children = children;
      for (const child of children) child.parent = this;
    },
    remove() {
      const idx = this.parent?.children?.indexOf(this) ?? -1;
      if (idx >= 0) this.parent.children.splice(idx, 1);
    },
    querySelector() { return null; },
    addEventListener() {},
  };
}

function makeRuntime({ actor = null, nested = false, conversations = [] } = {}) {
  const sessionList = makeNode("div");
  const createButton = makeNode("button");
  const contextBar = makeNode("div", "session-context");
  const nodes = { "session-list": sessionList, "new-conversation": createButton, "session-context": contextBar };
  const document = { getElementById: (id) => nodes[id] ?? null };
  const el = (tag, className, text) => {
    const node = makeNode(tag, className);
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const fn = new Function(
    "document", "el", "actorFromSelection", "isNestedActor", "actorIcon",
    "assistantDisplayNameFor", "ensureConvHistory", "actorConvCacheKey",
    "actorConversationList", "unreadConversations", "bucketSessions",
    "renderSessionItemsInto", "sessionItemNodes", "sessionBucketNodes", "sessionBucketOpen", "selected",
    // 票 #385 上游新增：renderSessions 消费 convSnapshotIncomplete(state) 决定是否补拉历史会话。
    "convSnapshotIncomplete", "state",
    // 票 #558：renderSessions 开头触发会话树刷新（TTL 门控），这里给不重绘的桩。
    "ensureConversationTree",
    // 切片源码必须和 return 语句拼成同一个 body（new Function 只把最后一个参数当 body）。
    // 票 #567 返工 F-1：renderSessions 的禁用态+title 收敛到 syncNewConversationButton，
    // 两个切片拼进同一 body 一起求值（共用已注入的 document / actor 参数，无需新增桩）。
    `${sliceFunction("syncNewConversationButton")}; ${sliceFunction("renderSessions")}; return renderSessions;`,
  )(
    document, el,
    () => actor, () => nested, () => "🤖", (project) => "助理名",
    () => Promise.resolve(false), () => "k",
    () => conversations, new Set(),
    () => ({ default: conversations, drawers: [] }),
    // 仿真真实行为：每个会话往容器里补一个 session-item 节点。
    (container, items) => {
      for (const conversation of items) {
        container.appendChild(makeNode("div", "session-item"));
      }
    },
    new Map(), new Map(), new Map(), null,
    // 快照视为完整子集（不触发补拉路径），state 仅作为 convSnapshotIncomplete 的入参占位。
    () => false, null,
    () => Promise.resolve(false),
  );
  return { renderSessions: fn, sessionList, createButton, contextBar };
}

// ── 静态结构（AC-1/AC-2/AC-6/AC-7） ──────────────────────────────────────

test("AC-1：身份条节点仍在 panel-head 内（仅移动端可见），不在 #session-list 也不在 h2 内", () => {
  const section = html.slice(html.indexOf('<section id="panel-sessions">'), html.indexOf("</section>", html.indexOf('<section id="panel-sessions">')));
  const head = section.slice(section.indexOf('<div class="panel-head">'), section.indexOf('<div id="session-list"'));
  assert.match(head, /<div id="session-context" class="session-context"/, "身份条节点在栏头内（移动端消费）");
  const list = section.slice(section.indexOf('<div id="session-list"'));
  assert.doesNotMatch(list, /session-context/, "#session-list 内没有身份条节点");
  const h2 = head.slice(head.indexOf("<h2"), head.indexOf("</h2>"));
  assert.doesNotMatch(h2, /session-context/, "身份条不在 h2 内（h2 文本仍只是标题）");
  assert.match(h2, />会话$/, "h2 文本仍是「会话」");
});

test("AC-1/AC-4：桌面端默认隐藏；显示规则只在移动端断点内，旧桌面态规则已删除", () => {
  assert.match(css, /\.session-context \{ display: none; \}/, "默认隐藏（桌面端不显示）");
  assert.match(css, /@media \(max-width: 760px\) \{\s*\.session-context:not\(\[hidden\]\) \{\s*display: flex/,
    "移动端断点内显示极简身份条");
  assert.doesNotMatch(css, /body\.mode-files #session-context/, "mode-files 桌面态规则已删除");
  assert.doesNotMatch(css, /body\.mode-reports #session-context/, "mode-reports 桌面态规则已删除");
  assert.doesNotMatch(css, /\.panel-head \.session-context/, "栏头内旧桌面规则已删除");
});

test("AC-7：sessions-collapsed 隐藏整个 panel-head（身份条随之隐藏）；竖条标题读 h2 不受污染", () => {
  assert.match(css, /body\.sessions-collapsed #panel-sessions \.panel-head/);
  assert.match(appSource, /#panel-\$\{id\} \.panel-head h2/, "竖条标题仍从 .panel-head h2 读取（身份条不在 h2 内）");
});

// ── 行为（票 #709 AC-2/AC-6） ──────────────────────────────────────────

test("AC-2：有 actor 时身份条只 patch 极简一行（图标+角色名），不含项目名，列表内不出现身份条", () => {
  const rt = makeRuntime({ actor: { project: "demo", actorType: "assistant" }, nested: false });
  rt.renderSessions();
  assert.equal(rt.contextBar.hidden, false);
  const texts = rt.contextBar.children.map((child) => child.textContent);
  assert.deepEqual(texts, ["🤖 助理名"], "唯一一行：图标 + 角色名（不再有项目名）");
  assert.equal(rt.sessionList.children.some((child) => child.className?.includes("session-context")), false,
    "#session-list 内没有身份条");
});

test("AC-2/AC-6：嵌套 Agent 身份条也只有图标+角色名；新建按钮不因嵌套禁用（票 #708 口径）", () => {
  const rt = makeRuntime({ actor: { project: "demo", actorType: "agent", actorName: "web" }, nested: true });
  rt.renderSessions();
  assert.deepEqual(rt.contextBar.children.map((child) => child.textContent), ["🤖 web"],
    "嵌套 Agent 不再追加灰字/帮助提示");
  // 票 #708 已放开嵌套限制（issue #709 范围声明：若 #708 先合入，AC-6 前提按当时状态对齐）。
  assert.equal(rt.createButton.disabled, false, "票 #708：嵌套 Agent 新建按钮不再禁用");
  assert.match(rt.createButton.title, /为 Agent web新建独立会话/, "title 说明按钮用途");
});

test("AC-2：未选中 actor 时身份条隐藏，列表显示原有空提示", () => {
  const rt = makeRuntime({ actor: null });
  rt.renderSessions();
  assert.equal(rt.contextBar.hidden, true, "身份条隐藏（不删节点）");
  assert.equal(rt.sessionList.children[0]?.textContent,
    "请在第一栏选择一个助理或 Agent，这里会显示它的全部会话。");
});

test("AC-3：多次调用 renderSessions 不重建栏头/不重建身份条节点（只 patch）", () => {
  const rt = makeRuntime({ actor: { project: "demo", actorType: "assistant" } });
  rt.renderSessions();
  const barOnce = rt.contextBar;
  rt.renderSessions();
  rt.renderSessions();
  assert.equal(rt.contextBar, barOnce, "身份条节点始终同一实例（未被替换）");
  // 栏头里的动态控件（panel-collapse-btn）由 renderCollapseControls 挂在
  // panel-head-actions；renderSessions 从不触碰栏头结构，节点自然保留。
  const actions = makeNode("div", "panel-head-actions");
  const collapseBtn = makeNode("button", "panel-collapse-btn");
  actions.appendChild(collapseBtn);
  rt.renderSessions();
  assert.equal(actions.children[0], collapseBtn, "collapse 按钮节点不受 renderSessions 影响");
});
test("F-1：切到零会话 actor 时旧会话行/抽屉不残留（整体清空为空提示）", () => {
  const rt = makeRuntime({ actor: { project: "demo", actorType: "assistant" }, conversations: [] });
  // 预置旧 actor 的残留：会话行 + 抽屉节点。
  rt.sessionList.appendChild(makeNode("div", "session-item"));
  rt.sessionList.appendChild(makeNode("div", "session-history-group"));
  rt.renderSessions();
  assert.equal(rt.sessionList.children.length, 1, "只剩一个节点");
  assert.equal(rt.sessionList.children[0].textContent, "暂无会话。", "内容是空态提示");
});

test("F-1：非空分支先移除残留空态占位再增量渲染", () => {
  const rt = makeRuntime({
    actor: { project: "demo", actorType: "assistant" },
    conversations: [{ id: 1 }],
  });
  // 预置上一轮的空态占位。
  rt.sessionList.appendChild(makeNode("div", "session-empty"));
  rt.renderSessions();
  assert.equal(rt.sessionList.children.length, 1, "空态占位被移除，只剩会话条目");
  assert.equal(rt.sessionList.children[0].className, "session-item");
});
