// 票 #424：完成提醒三项独立开关（完成时声音 / 标签页未读数字 / 系统弹窗二态）。
//
// 覆盖（AC 对照）：
// - AC-7（后端半）：DEFAULT_PREFS 三项默认值；prefs.json 缺字段按默认读；
//   savePrefs 写入 + loadPrefs 读回；browserNotify 旧值 "hidden" 归一化为 "off"
//   （不回落到新默认 "always"）、"always" 保持、其余非法值落回默认；
//   两个布尔开关非布尔值归一化为默认。
// - AC-1/AC-2/AC-3/AC-5/AC-6（前端半）：从 web/app.js 按函数名切出真实实现
//   （沿用 steer-queue-ui.test.mjs 的切片 seam），垫片验证：
//   声音开关只控制 playCompletionSound（WebAudio 合成，无音频文件）；
//   数字开关关闭时标题文本保留、只去掉 `(N) ` 前缀；
//   browserNotify 二态化后 "off" 不弹通知、"always" 弹；
//   三项开关互不干扰（关一项其余照常）；
//   Notification 权限被拒时不弹通知但不影响声音/数字。
// - AC-7（设置 UI 半）：settings.js 静态断言——三个独立 checkbox 分别读写
//   completionSound / unreadTitleBadge / browserNotify，旧三档 select 已移除。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, writeFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadFrontendSource, WEB_DIR } from "./frontend-source.mjs";
import { setLocale, t } from "../web/js/i18n.js";

// 票 #733：界面文案已迁移到 i18n 字典；本文件断言口径仍是中文，
// 统一切到 zh locale，并把 t 注入全局（new Function 切片代码在全局作用域求值）。
setLocale("zh");
globalThis.t = t;

// ── 后端：io.mjs 的 DEFAULT_PREFS / normalizePrefs / loadPrefs / savePrefs ──

// io.mjs / paths.mjs 在 import 时固化路径：先设好隔离 env 再动态 import。
const root = await mkdtemp(join(tmpdir(), "pibox-reminder-switches-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
process.env.PI_BOX_MCP_CONFIG = join(root, "mcp.json");
assert.ok(process.env.PI_BOXD_DATA_DIR.startsWith(tmpdir())
  && !process.env.PI_BOXD_DATA_DIR.includes("/home/agent/.pi-boxd"), "DATA_DIR 未隔离，拒绝执行");

const { DEFAULT_PREFS, loadPrefs, savePrefs } = await import("../src/io.mjs");
// 票 #528：UI 偏好存 durable 文档 PrefsDoc（测试用独立内存 Session）。
const { bindTestConfigDocs } = await import("./helpers/config-store.mjs");
const { PrefsDoc, writeSingletonDoc } = await import("../src/config-docs.mjs");
bindTestConfigDocs();

test.after(async () => { await rm(root, { recursive: true, force: true }); });

/** 直接往偏好文档写一份未归一化的原始内容，再经 loadPrefs 读出。 */
async function loadRawPrefs(raw) {
  await writeSingletonDoc(PrefsDoc, raw);
  return loadPrefs();
}

test("AC-7：DEFAULT_PREFS 三项默认值（声音开 / 数字开 / 系统弹窗 always）", () => {
  assert.equal(DEFAULT_PREFS.completionSound, true);
  assert.equal(DEFAULT_PREFS.unreadTitleBadge, true);
  assert.equal(DEFAULT_PREFS.browserNotify, "always");
});

test("AC-7：prefs.json 缺字段时按默认值读（loadPrefs 归一化）", async () => {
  const prefs = await loadRawPrefs({ theme: "light" });
  assert.equal(prefs.completionSound, true, "缺 completionSound → 默认开");
  assert.equal(prefs.unreadTitleBadge, true, "缺 unreadTitleBadge → 默认开");
  assert.equal(prefs.browserNotify, "always", "缺 browserNotify → 默认 always");
  assert.equal(prefs.theme, "light", "已有字段不受影响");
});

test("AC-3 迁移：旧三态值 hidden 读取时归一化为 off（不回落到 always）", async () => {
  const prefs = await loadRawPrefs({ browserNotify: "hidden" });
  assert.equal(prefs.browserNotify, "off");
});

test("AC-3：旧值 always 保持 always；其余非法值落回默认", async () => {
  assert.equal((await loadRawPrefs({ browserNotify: "always" })).browserNotify, "always");
  assert.equal((await loadRawPrefs({ browserNotify: "bogus" })).browserNotify, "always");
  assert.equal((await loadRawPrefs({ browserNotify: 42 })).browserNotify, "always");
});

test("AC-7：两个布尔开关非布尔值归一化为默认 true", async () => {
  const prefs = await loadRawPrefs({ completionSound: "yes", unreadTitleBadge: 1 });
  assert.equal(prefs.completionSound, true);
  assert.equal(prefs.unreadTitleBadge, true);
});

test("AC-7：savePrefs 写入落盘、loadPrefs 读回一致（三开关持久化）", async () => {
  const saved = await savePrefs({
    completionSound: false,
    unreadTitleBadge: false,
    browserNotify: "off",
  });
  assert.deepEqual(
    { completionSound: saved.completionSound, unreadTitleBadge: saved.unreadTitleBadge, browserNotify: saved.browserNotify },
    { completionSound: false, unreadTitleBadge: false, browserNotify: "off" },
  );
  // 票 #528：持久化在 durable 文档里（原 prefs.json 读取的等义替代）。
  const { PrefsDoc, snapshotConfigDoc } = await import("../src/config-docs.mjs");
  const stored = await snapshotConfigDoc(PrefsDoc);
  assert.equal(stored.completionSound, false);
  assert.equal(stored.unreadTitleBadge, false);
  assert.equal(stored.browserNotify, "off");
  const reloaded = await loadPrefs();
  assert.equal(reloaded.completionSound, false);
  assert.equal(reloaded.unreadTitleBadge, false);
  assert.equal(reloaded.browserNotify, "off");
});

// ── 前端：从 web/app.js 切片真实实现 + 垫片 ─────────────────────────────────

const source = await loadFrontendSource();

/** 从拼接源码按 `function <name>(` 切出实现（异步函数补回 async 前缀）。 */
function sliceFunction(name) {
  const anchor = `function ${name}(`;
  const idx = source.indexOf(anchor);
  assert.ok(idx >= 0, `前端源码里找不到函数 ${name}`);
  const prefix = idx >= 6 && source.slice(idx - 6, idx) === "async " ? "async " : "";
  return prefix + source.slice(idx, balanceBraces(source, idx));
}

/** 从 anchor 起找到花括号配平的结束位置（含）。 */
function balanceBraces(src, start) {
  let depth = 0;
  for (let i = start; i < src.length; i += 1) {
    if (src[i] === "{") depth += 1;
    else if (src[i] === "}") {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
  }
  throw new Error(`函数源码花括号不配平：${src.slice(start, start + 60)}`);
}

// 票 #733：branding.js 改为导出 key 常量；切片代码仍按参数注入同名变量。
const DEFAULT_APP_TITLE = "pi-box · 多 Agent 平台";
const DEFAULT_APP_TITLE_KEY = "brand.piBoxMultiAgentPlatform";

/** 提醒区被测实现切片（真实实现，逐字）。 */
const reminderSource = [
  sliceFunction("browserNotifyMode"),
  sliceFunction("canUseSystemNotification"),
  sliceFunction("updateTitleBadge"),
  sliceFunction("playCompletionSound"),
  sliceFunction("notifyConversationFinished"),
].join("\n");

/** WebAudio 垫片：记录每次 start/stop 与 close。 */
function makeAudioEnv() {
  const audio = { started: 0, closed: 0 };
  class FakeAudioContext {
    constructor() { this.currentTime = 0; this.destination = {}; }
    createOscillator() {
      const osc = {
        frequency: {}, type: "", onended: null,
        start: () => { audio.started += 1; },
        stop: () => { osc.onended?.(); },
        connect: () => osc,
      };
      return osc;
    }
    createGain() {
      return { gain: { setValueAtTime: () => {}, exponentialRampToValueAtTime: () => {} }, connect: () => {} };
    }
    close() { audio.closed += 1; }
  }
  return { audio, FakeAudioContext };
}

/**
 * 组装提醒区运行环境：真实切片实现 + 垫片依赖。
 * @param {object} appPrefs 本环境固定的偏好对象（切片实现按值引用读取）
 */
function setupReminderEnv(appPrefs, { unread = new Set(), permission = "granted", notifications = null } = {}) {
  const { audio, FakeAudioContext } = makeAudioEnv();
  const notificationsSeen = notifications ?? [];
  class FakeNotification {
    constructor(title, options) { this.title = title; this.options = options; notificationsSeen.push(this); }
    close() {}
  }
  FakeNotification.permission = permission;
  const document = { title: DEFAULT_APP_TITLE, visibilityState: "visible" };
  const factory = new Function(
    "appPrefs", "DEFAULT_APP_TITLE", "DEFAULT_APP_TITLE_KEY", "unreadConversations", "document",
    "Notification", "AudioContext",
    "conversationNotifyTitle", "conversationSummary", "appIconHref", "openConversationFromNotification",
    `${reminderSource}\nreturn { updateTitleBadge, notifyConversationFinished, browserNotifyMode };`,
  );
  const api = factory(
    appPrefs, DEFAULT_APP_TITLE, DEFAULT_APP_TITLE_KEY, unread, document, FakeNotification, FakeAudioContext,
    (conv) => `demo · ${conv.actorName ?? "assistant"}`,
    async () => "已回复摘要",
    () => "/favicon.svg",
    () => {},
  );
  return { ...api, document, audio, notificationsSeen };
}

const conv = { id: 7, actorName: "开发者", actorType: "agent" };

test("AC-1：声音开关开 → WebAudio 合成一声；关 → 完全不发声", async () => {
  const on = setupReminderEnv({ completionSound: true, browserNotify: "off" }, { unread: new Set(["7"]) });
  await on.notifyConversationFinished(conv);
  assert.equal(on.audio.started, 1, "开：合成了一声");

  const off = setupReminderEnv({ completionSound: false, browserNotify: "off" }, { unread: new Set(["7"]) });
  await off.notifyConversationFinished(conv);
  assert.equal(off.audio.started, 0, "关：完全不发声");
});

test("AC-2：数字开关开 → 标题前缀 (N)；关 → 标题文本保留、只去掉数字", () => {
  const unread = new Set(["1", "2"]);
  const on = setupReminderEnv({ unreadTitleBadge: true }, { unread });
  on.updateTitleBadge();
  assert.equal(on.document.title, "(2) pi-box · 多 Agent 平台");

  const off = setupReminderEnv({ unreadTitleBadge: false }, { unread });
  off.updateTitleBadge();
  assert.equal(off.document.title, "pi-box · 多 Agent 平台", "关闭时标题保留，不是空白");

  // 无未读时两种开关都还原成偏好标题。
  const empty = setupReminderEnv({ unreadTitleBadge: true }, { unread: new Set() });
  empty.updateTitleBadge();
  assert.equal(empty.document.title, "pi-box · 多 Agent 平台");
});

test("AC-3：browserNotify 二态——always 弹系统通知；off 不弹；hidden 不再是特殊档", async () => {
  const always = setupReminderEnv({ browserNotify: "always" }, { unread: new Set(["7"]) });
  await always.notifyConversationFinished(conv);
  assert.equal(always.notificationsSeen.length, 1, "always：弹一条系统通知");
  assert.equal(always.notificationsSeen[0].title, "demo · 开发者", "标题含项目·名字口径");

  const off = setupReminderEnv({ browserNotify: "off" }, { unread: new Set(["7"]) });
  await off.notifyConversationFinished(conv);
  assert.equal(off.notificationsSeen.length, 0, "off：不弹");

  // 旧值 hidden 若透传到前端（理论上服务端已归一化），按二态口径视为提醒档，不炸。
  const legacy = setupReminderEnv({ browserNotify: "hidden" }, { unread: new Set(["7"]) });
  assert.equal(legacy.browserNotifyMode(), "always");
});

test("AC-5：三项开关互不干扰——任意关一项，其余照常", async () => {
  // 关声音、不关数字 → 仍显示 (N)
  const noSound = setupReminderEnv({ completionSound: false, unreadTitleBadge: true }, { unread: new Set(["7"]) });
  await noSound.notifyConversationFinished(conv);
  assert.equal(noSound.audio.started, 0);
  assert.equal(noSound.document.title, "(1) pi-box · 多 Agent 平台");

  // 关数字、不关系统通知 → 仍弹通知
  const noBadge = setupReminderEnv({ completionSound: false, unreadTitleBadge: false, browserNotify: "always" }, { unread: new Set(["7"]) });
  await noBadge.notifyConversationFinished(conv);
  assert.equal(noBadge.notificationsSeen.length, 1, "仍弹通知");
  assert.equal(noBadge.document.title, "pi-box · 多 Agent 平台");

  // 全开 → 声音 + 数字 + 通知都在
  const all = setupReminderEnv({ completionSound: true, unreadTitleBadge: true, browserNotify: "always" }, { unread: new Set(["7"]) });
  await all.notifyConversationFinished(conv);
  assert.equal(all.audio.started, 1);
  assert.equal(all.document.title, "(1) pi-box · 多 Agent 平台");
  assert.equal(all.notificationsSeen.length, 1);
});

test("AC-6：权限被拒不弹通知，但不阻断声音与数字", async () => {
  const env = setupReminderEnv(
    { completionSound: true, unreadTitleBadge: true, browserNotify: "always" },
    { unread: new Set(["7"]), permission: "denied" },
  );
  await env.notifyConversationFinished(conv);
  assert.equal(env.notificationsSeen.length, 0, "权限被拒：不弹通知");
  assert.equal(env.audio.started, 1, "声音照常");
  assert.equal(env.document.title, "(1) pi-box · 多 Agent 平台", "数字照常");
});

// ── AC-7（设置 UI 半）：settings.js 三个独立 checkbox，旧三档 select 移除 ──

test("AC-7：设置页三项独立开关（静态断言）", async () => {
  const settingsJs = await readFile(join(WEB_DIR, "js", "settings.js"), "utf-8");
  assert.match(settingsJs, /soundChk\.checked = prefs\.completionSound !== false/, "声音开关读 completionSound（默认开）");
  assert.match(settingsJs, /soundChk\.onchange[\s\S]{0,220}?savePrefsPatch\(\{ completionSound: soundChk\.checked \}\)/, "声音开关保存 completionSound");
  assert.match(settingsJs, /badgeChk\.checked = prefs\.unreadTitleBadge !== false/, "数字开关读 unreadTitleBadge（默认开）");
  assert.match(settingsJs, /badgeChk\.onchange[\s\S]{0,220}?savePrefsPatch\(\{ unreadTitleBadge: badgeChk\.checked \}\)/, "数字开关保存 unreadTitleBadge");
  assert.match(settingsJs, /notifyChk\.checked = \(prefs\.browserNotify \?\? "always"\) !== "off"/, "系统通知开关读 browserNotify（默认 always）");
  assert.match(settingsJs, /requestNotifyPermission\(\)/, "启用系统通知时沿用手势申请权限");
  assert.doesNotMatch(settingsJs, /\["hidden", "页面在后台时"\]/, "旧三档 select（含 hidden 档）已移除");
  assert.match(settingsJs, /updateTitleBadge\(\)/, "数字开关切换后立即重刷标题（保存即时生效）");
});