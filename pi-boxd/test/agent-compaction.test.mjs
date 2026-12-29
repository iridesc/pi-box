// 票 #111（父 spec #109）：Agent 定义 frontmatter 增加自动压缩配置 + 百分比换算。
//
// 覆盖：
// - AC-1：parseAgentDef 解析 autoCompaction / compactionThreshold / backgroundCompactionStart /
//         compactionKeepRatio；未声明 = 开启、阈值 90、起点 80、保留 30（默认语义由 resolveCompactionSettings
//         补齐；默认开启来自票 #530，此前默认为禁用）。
// - AC-2：serializeAgentDef 往返等价；未设置的字段不落盘（与 sessionMode / heredity 同一风格）；
//         保存路径未传 compaction 时保留文件里已有的值。
// - AC-3：resolveCompactionSettings(def, contextWindow) 纯函数（按人类决策 A 修正后的公式）：
//           reserveTokens      = round(W × (1 − 阈值%))
//           backgroundTokens   = max(0, round(W × (1 − 起点%)) − reserveTokens)
//           keepRecentTokens   = round(W × 保留比例%)
//         未声明 → 按默认开启换算（票 #530）；显式 enabled:false 返回 null（显式关仍有效）。
// - AC-4：128k / 200k / 1M 窗口边界；百分比为 0 / 100 / 越界 / 小数 / 非数字：
//         保存路径明确报错（normalizeCompaction，区间 1~99，与解析层 / 换算层同一口径，票 #113 返工 F-1），
//         换算层（resolveCompactionSettings）对端点 0 / 100 同样抛 RangeError（端点无合法换算语义），
//         手写文件解析宽松回落默认值（写清并在测试中固定）。
// - AC-5：未声明压缩配置的旧定义解析/序列化结果不含任何压缩字段（字节级不变），
//         换算时按默认开启补齐（票 #530：此前默认禁用、返回 null）。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-agent-compaction-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
process.env.PI_BOX_USER_SKILLS_DIR = join(root, "skills-user");
process.env.PI_BOX_BUILTIN_SKILLS_DIR = join(root, "skills-builtin");
process.env.PI_BOX_MCP_CONFIG = join(root, "mcp.json");
await mkdir(process.env.PI_BOX_WORKSPACE, { recursive: true });
await mkdir(process.env.PI_BOX_META_DIR, { recursive: true });

const { initProvider } = await import("../src/model.mjs");
const { createHarness } = await import("../src/harness.mjs");
await initProvider();
const { harness, context, mcpBridge } = await createHarness();

const {
  parseAgentDef,
  serializeAgentDef,
  normalizeCompaction,
  resolveCompactionSettings,
  saveAgentFile,
  saveAssistantFile,
  loadAgentDef,
  loadAssistant,
  DEFAULT_COMPACTION,
} = await import("../src/agents.mjs");

test.after(async () => {
  await harness.close(context).catch(() => {});
  await mcpBridge.close().catch(() => {});
  await rm(root, { recursive: true, force: true });
});

const md = (frontmatter, body = "body\n") => `---\n${frontmatter}\n---\n\n${body}`;

// ── AC-1 解析 ────────────────────────────────────────────────────────────────

test("AC-1：parseAgentDef 解析四个自动压缩字段", () => {
  const def = parseAgentDef(md([
    "model: faux/faux-1",
    "autoCompaction: true",
    "compactionThreshold: 90",
    "backgroundCompactionStart: 80",
    "compactionKeepRatio: 30",
  ].join("\n")));
  assert.deepEqual(def.compaction, { enabled: true, threshold: 90, backgroundStart: 80, keepRatio: 30 });
});

test("AC-1：未声明时 compaction 为空对象（默认语义 = 开启 / 90 / 80 / 30 在换算时补齐，票 #530）", () => {
  const def = parseAgentDef(md("model: faux/faux-1"));
  assert.deepEqual(def.compaction, {});
  assert.equal(DEFAULT_COMPACTION.enabled, true);
  assert.equal(DEFAULT_COMPACTION.threshold, 90);
  assert.equal(DEFAULT_COMPACTION.backgroundStart, 80);
  assert.equal(DEFAULT_COMPACTION.keepRatio, 30);
  // 没声明 autoCompaction → 默认开启（票 #530）→ 按默认 90 / 80 / 30 换算。
  assert.deepEqual(resolveCompactionSettings(def, 131072), {
    enabled: true,
    reserveTokens: 13107,
    keepRecentTokens: 39322,
    backgroundTokens: 13107,
  });
});

test("AC-1：只声明开关（autoCompaction: true）时其余三个百分比取默认 90 / 80 / 30", () => {
  const def = parseAgentDef(md("autoCompaction: true"));
  assert.deepEqual(def.compaction, { enabled: true });
  assert.deepEqual(resolveCompactionSettings(def, 128000), {
    enabled: true,
    reserveTokens: 12800,      // round(128000 × 0.1)
    keepRecentTokens: 38400,   // round(128000 × 0.3)
    backgroundTokens: 12800,   // round(128000 × 0.2) − 12800
  });
});

test("AC-1：autoCompaction: false 也解析出来，但换算仍返回 null（禁用）", () => {
  const def = parseAgentDef(md("autoCompaction: false\ncompactionThreshold: 70"));
  assert.deepEqual(def.compaction, { enabled: false, threshold: 70 });
  assert.equal(resolveCompactionSettings(def, 131072), null);
});

test("AC-1：没有 frontmatter 的 md 也有空的 compaction（字段结构稳定）", () => {
  const def = parseAgentDef("just instructions\n");
  assert.deepEqual(def.compaction, {});
  assert.equal(def.instructions, "just instructions");
});

// ── AC-2 序列化往返 ───────────────────────────────────────────────────────────

test("AC-2：serializeAgentDef → parseAgentDef 往返等价", () => {
  const original = parseAgentDef(md([
    "model: faux/faux-1",
    "tools: [read, bash]",
    "autoCompaction: true",
    "compactionThreshold: 85",
    "backgroundCompactionStart: 60",
    "compactionKeepRatio: 40",
  ].join("\n"), "instructions v1\n"));
  const roundTrip = parseAgentDef(serializeAgentDef(original));
  assert.deepEqual(roundTrip.compaction, original.compaction);
  assert.equal(roundTrip.model, original.model);
  assert.deepEqual(roundTrip.tools, original.tools);
  assert.equal(roundTrip.instructions, original.instructions);
});

test("AC-2：未设置的压缩字段不落盘（空对象 / 只写开关）", () => {
  const noCompaction = serializeAgentDef({ model: "faux/faux-1", instructions: "x" });
  assert.equal(noCompaction.includes("autoCompaction"), false);
  assert.equal(noCompaction.includes("compactionThreshold"), false);
  assert.equal(noCompaction.includes("backgroundCompactionStart"), false);
  assert.equal(noCompaction.includes("compactionKeepRatio"), false);

  const onlySwitch = serializeAgentDef({ model: "faux/faux-1", compaction: { enabled: true }, instructions: "x" });
  assert.match(onlySwitch, /^autoCompaction: true$/m);
  assert.equal(onlySwitch.includes("compactionThreshold"), false);
  assert.equal(onlySwitch.includes("backgroundCompactionStart"), false);
  assert.equal(onlySwitch.includes("compactionKeepRatio"), false);
});

test("AC-2：saveAgentFile 未传 compaction 时保留文件里已有的值（与 sessionMode / heredity 同风格）", async () => {
  const project = "p111-keep";
  await saveAgentFile(project, "keeper", "project", {
    model: "faux/faux-1",
    tools: ["read"],
    compaction: { enabled: true, threshold: 85, backgroundStart: 70, keepRatio: 25 },
    instructions: "v1",
  });
  // 只改模型/工具，不带 compaction → 文件里的压缩配置原样保留
  await saveAgentFile(project, "keeper", "project", {
    model: "faux/faux-2",
    tools: ["read", "bash"],
    instructions: "v2",
  });
  const after = await loadAgentDef(project, "keeper");
  assert.equal(after.model, "faux/faux-2");
  assert.deepEqual(after.compaction, { enabled: true, threshold: 85, backgroundStart: 70, keepRatio: 25 });

  // 显式传 compaction → 只覆盖明确给出的字段，其余压缩字段保留（票 #113 AC-3：改一个字段不影响其它）
  await saveAgentFile(project, "keeper", "project", {
    model: "faux/faux-2",
    tools: ["read", "bash"],
    compaction: { enabled: false },
    instructions: "v3",
  });
  const replaced = await loadAgentDef(project, "keeper");
  assert.deepEqual(replaced.compaction, { enabled: false, threshold: 85, backgroundStart: 70, keepRatio: 25 });

  // 显式 compaction: null → 清空压缩配置（回到默认值）
  await saveAgentFile(project, "keeper", "project", {
    model: "faux/faux-2",
    tools: ["read", "bash"],
    compaction: null,
    instructions: "v4",
  });
  assert.deepEqual((await loadAgentDef(project, "keeper")).compaction, {});
});

test("AC-2：saveAssistantFile 同样保留 / 落盘压缩配置，loadAssistant 读得出来", async () => {
  const project = "p111-assistant";
  await mkdir(join(root, "workspace", project, ".pi"), { recursive: true });
  await saveAssistantFile(project, {
    model: "faux/faux-1",
    tools: ["read"],
    compaction: { enabled: true, threshold: 95, backgroundStart: 80, keepRatio: 30 },
    instructions: "assistant v1",
  });
  assert.deepEqual((await loadAssistant(project)).compaction, {
    enabled: true, threshold: 95, backgroundStart: 80, keepRatio: 30,
  });
  await saveAssistantFile(project, { model: "faux/faux-1", tools: ["read"], instructions: "assistant v2" });
  assert.deepEqual((await loadAssistant(project)).compaction, {
    enabled: true, threshold: 95, backgroundStart: 80, keepRatio: 30,
  });
});

// ── AC-3 百分比 → token 换算 ──────────────────────────────────────────────────

test("AC-3：默认配置（阈值 90 / 起点 80 / 保留 30）在 128k 窗口 → 13107 / 13107 / 39322", () => {
  const def = { compaction: { enabled: true } };
  assert.deepEqual(resolveCompactionSettings(def, 131072), {
    enabled: true,
    reserveTokens: 13107,     // round(131072 × 0.1)
    keepRecentTokens: 39322,  // round(131072 × 0.3)
    backgroundTokens: 13107,  // round(131072 × 0.2) − 13107 → 后台起点 = blocking(118965) − 13107 = 104858 = 80% 窗口
  });
  // background 起点恰在 80% 窗口处（spec #109 语义）
  const blocking = 131072 - 13107;
  assert.equal(blocking - 13107, Math.round(131072 * 0.8));
});

test("AC-3：人类决策 A 的例子（W=131072、起点 90%）→ backgroundTokens 钳到 0", () => {
  const def = { compaction: { enabled: true, threshold: 90, backgroundStart: 90 } };
  assert.deepEqual(resolveCompactionSettings(def, 131072), {
    enabled: true,
    reserveTokens: 13107,
    keepRecentTokens: 39322,
    backgroundTokens: 0,      // round(131072 × 0.1) − 13107 = −13107 → 按 0（禁用后台压缩）
  });
});

test("AC-3：起点 > 阈值时 backgroundTokens 恒为 0（不为负）", () => {
  const def = { compaction: { enabled: true, threshold: 90, backgroundStart: 95 } };
  assert.equal(resolveCompactionSettings(def, 131072).backgroundTokens, 0);
  assert.equal(resolveCompactionSettings(def, 200000).backgroundTokens, 0);
  assert.equal(resolveCompactionSettings(def, 1048576).backgroundTokens, 0);
});

test("AC-3：无配置 / 空配置 → 按默认开启换算（票 #530）；显式 enabled:false → 返回 null（AC-4 显式关仍有效）", () => {
  const defaultResolved = {
    enabled: true,
    reserveTokens: 13107,
    keepRecentTokens: 39322,
    backgroundTokens: 13107,
  };
  assert.deepEqual(resolveCompactionSettings(null, 131072), defaultResolved);
  assert.deepEqual(resolveCompactionSettings({}, 131072), defaultResolved);
  assert.deepEqual(resolveCompactionSettings({ compaction: {} }, 131072), defaultResolved);
  // 显式关掉仍然是关（默认开不等于强制开，票 #530 AC-4）。
  assert.equal(resolveCompactionSettings({ compaction: { enabled: false } }, 131072), null);
});

test("AC-3：纯函数——不修改入参、同输入同输出", () => {
  const def = Object.freeze({ compaction: Object.freeze({ enabled: true, threshold: 90, backgroundStart: 80, keepRatio: 30 }) });
  const first = resolveCompactionSettings(def, 131072);
  const second = resolveCompactionSettings(def, 131072);
  assert.deepEqual(first, second);
  assert.deepEqual(def.compaction, { enabled: true, threshold: 90, backgroundStart: 80, keepRatio: 30 });
});

// ── AC-4 边界：128k / 200k / 1M + 非法百分比 ──────────────────────────────────

test("AC-4：128k / 200k / 1M 窗口下默认配置的三个数值均正确", () => {
  const def = { compaction: { enabled: true } };  // 阈值 90 / 起点 80 / 保留 30
  const cases = [
    [131072, { reserveTokens: 13107, keepRecentTokens: 39322, backgroundTokens: 13107 }],
    [200000, { reserveTokens: 20000, keepRecentTokens: 60000, backgroundTokens: 20000 }],
    [1048576, { reserveTokens: 104858, keepRecentTokens: 314573, backgroundTokens: 104857 }],
  ];
  for (const [window, expected] of cases) {
    assert.deepEqual(resolveCompactionSettings(def, window), { enabled: true, ...expected }, `W=${window}`);
  }
});

test("AC-4：自定义百分比（阈值 75 / 起点 50 / 保留 10）在 1M 窗口下的换算", () => {
  const def = { compaction: { enabled: true, threshold: 75, backgroundStart: 50, keepRatio: 10 } };
  const settings = resolveCompactionSettings(def, 1048576);
  assert.equal(settings.reserveTokens, 262144);       // round(1048576 × 0.25)
  assert.equal(settings.keepRecentTokens, 104858);    // round(1048576 × 0.1)
  assert.equal(settings.backgroundTokens, 262144);    // round(1048576 × 0.5) − 262144
});

test("AC-4：端点 0 / 100 与越界 / 小数 / 非数字 → 保存路径 normalizeCompaction 明确拒绝（区间 1~99，与解析层同口径）", () => {
  for (const key of ["threshold", "backgroundStart", "keepRatio"]) {
    for (const bad of [0, 100, -5, 101, 90.5, "abc", "", "  ", "0x10", "1e2", NaN, Infinity]) {
      assert.throws(() => normalizeCompaction({ enabled: true, [key]: bad }), /an integer between 1 and 99/, `${key}=${JSON.stringify(bad)}`);
    }
  }
  assert.throws(() => normalizeCompaction({ enabled: "yes" }), /enabled must be a boolean/);
  assert.throws(() => normalizeCompaction({ unknownKey: 1 }), /unknown field/);
  assert.throws(() => normalizeCompaction("nope"), /must be an object/);
  // 合法值（含两个边界 1 / 99）原样通过；undefined / null = 未传（保留旧值语义）
  assert.deepEqual(normalizeCompaction({ enabled: true, threshold: 1, backgroundStart: 99, keepRatio: 50 }),
    { enabled: true, threshold: 1, backgroundStart: 99, keepRatio: 50 });
  // 数字字符串（纯十进制整数写法）强转成整数
  assert.deepEqual(normalizeCompaction({ enabled: true, threshold: "85" }), { enabled: true, threshold: 85 });
  assert.equal(normalizeCompaction(undefined), undefined);
  assert.equal(normalizeCompaction(null), null);
});

test("AC-4：saveAgentFile 对非法压缩配置报错且不改动已有定义", async () => {
  const project = "p111-reject";
  await saveAgentFile(project, "strict", "project", {
    model: "faux/faux-1", tools: ["read"],
    compaction: { enabled: true, threshold: 90, backgroundStart: 80, keepRatio: 30 },
    instructions: "keep me",
  });
  await assert.rejects(
    () => saveAgentFile(project, "strict", "project", {
      model: "faux/faux-1", tools: ["read"], compaction: { enabled: true, threshold: 101 }, instructions: "bad",
    }),
    /an integer between 1 and 99/,
  );
  // 端点 0 / 100 同样是非法值：拒绝且不改文件（返工 F-1：不能落盘后再被解析层静默丢弃）
  for (const bad of [0, 100]) {
    await assert.rejects(
      () => saveAgentFile(project, "strict", "project", {
        model: "faux/faux-1", tools: ["read"], compaction: { enabled: true, threshold: bad }, instructions: "bad",
      }),
      /an integer between 1 and 99/,
      `threshold=${bad}`,
    );
  }
  const def = await loadAgentDef(project, "strict");
  assert.equal(def.instructions, "keep me");
  assert.deepEqual(def.compaction, { enabled: true, threshold: 90, backgroundStart: 80, keepRatio: 30 });
});

test("AC-4：手写文件里的非法百分比 → 解析宽松回落默认值（不阻断会话）", () => {
  const bad = parseAgentDef(md([
    "autoCompaction: true",
    "compactionThreshold: 0",
    "backgroundCompactionStart: 100",
    "compactionKeepRatio: 150",
  ].join("\n")));
  // 0 / 100 / 150 都不在 1~99 → 不写进解析结果
  assert.deepEqual(bad.compaction, { enabled: true });
  // 回落默认 90 / 80 / 30 后换算仍然正确
  assert.deepEqual(resolveCompactionSettings(bad, 131072), {
    enabled: true, reserveTokens: 13107, keepRecentTokens: 39322, backgroundTokens: 13107,
  });

  const nonNumeric = parseAgentDef(md("autoCompaction: true\ncompactionThreshold: abc\ncompactionKeepRatio: 30.5"));
  assert.deepEqual(nonNumeric.compaction, { enabled: true });
});

test("AC-4：resolveCompactionSettings 对非整数 / 非正 contextWindow 抛 RangeError；对越界百分比抛 RangeError", () => {
  const def = { compaction: { enabled: true } };
  for (const bad of [0, -1, 1.5, "131072", NaN, undefined, null]) {
    assert.throws(() => resolveCompactionSettings(def, bad), RangeError, `contextWindow=${String(bad)}`);
  }
  for (const key of ["threshold", "backgroundStart", "keepRatio"]) {
    for (const bad of [0, 100, -1, 101, 90.5, "90"]) {
      assert.throws(() => resolveCompactionSettings({ compaction: { enabled: true, [key]: bad } }, 131072), RangeError, `${key}=${bad}`);
    }
  }
});

// ── AC-5 未声明压缩配置的行为不变 ───────────────────────────────────────────

test("AC-5：未声明压缩配置的旧定义序列化不新增任何压缩字段（与旧版字节一致）", () => {
  const def = parseAgentDef(md("model: faux/faux-1\ntools: [read, bash]\nheredity: [\"约定A\"]", "旧的正文\n"));
  const serialized = serializeAgentDef(def);
  assert.equal(serialized, "---\nmodel: faux/faux-1\ntools: [read, bash]\nheredity: [\"约定A\"]\n---\n\n旧的正文\n");
  // 其它字段的解析 / 序列化不受影响
  const again = parseAgentDef(serialized);
  assert.equal(again.model, "faux/faux-1");
  assert.deepEqual(again.tools, ["read", "bash"]);
  assert.deepEqual(again.heredity, ["约定A"]);
  assert.deepEqual(again.compaction, {});
});

test("AC-5：未声明压缩配置 → 按默认开启换算（票 #530；此前默认禁用、返回 null）", () => {
  const legacy = parseAgentDef(md("model: faux/faux-1\ntools: [read]"));
  assert.deepEqual(resolveCompactionSettings(legacy, 131072), {
    enabled: true, reserveTokens: 13107, keepRecentTokens: 39322, backgroundTokens: 13107,
  });
  assert.deepEqual(resolveCompactionSettings(legacy, 200000), {
    enabled: true, reserveTokens: 20000, keepRecentTokens: 60000, backgroundTokens: 20000,
  });
  assert.deepEqual(resolveCompactionSettings(legacy, 1048576), {
    enabled: true, reserveTokens: 104858, keepRecentTokens: 314573, backgroundTokens: 104857,
  });
});
