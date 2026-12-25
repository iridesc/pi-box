// 票 #545（来源 #537，后端默认开启来自 #530）：前端压缩表单默认值与后端口径对齐。
//
// 覆盖：
// - AC-1：COMPACTION_DEFAULTS.enabled = true，与后端 DEFAULT_COMPACTION.enabled 一致；
//         编辑一个未声明压缩的 Agent 时弹窗里开关显示为「开」（deriveCompactionForm 默认开）。
// - AC-2：未声明压缩的 Agent 直接保存表单不会写入 autoCompaction: false ——
//         开关初始值来自表单默认（源码断言），未动开关时提交的 payload enabled=true，
//         经 normalizeCompactionInput → serializeAgentDef 落盘为 autoCompaction: true（不是 false）；
//         显式把开关拨成「关」再保存才写入 false（显式关仍然有效）。
//
// 隔离：与 agent-compaction.test.mjs 同一手法——先设临时 PI_BOX* env 再动态 import 后端模块，
// 不触碰生产数据目录。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-web-compaction-default-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
process.env.PI_BOX_USER_SKILLS_DIR = join(root, "skills-user");
process.env.PI_BOX_BUILTIN_SKILLS_DIR = join(root, "skills-builtin");
process.env.PI_BOX_MCP_CONFIG = join(root, "mcp.json");
for (const key of ["PI_BOX_WORKSPACE", "PI_BOXD_DATA_DIR", "PI_BOX_META_DIR", "PI_BOX_MCP_CONFIG"]) {
  assert.ok(!process.env[key].startsWith("/home/agent/.pi-boxd"), `${key} 不得指向生产数据目录`);
}
await mkdir(process.env.PI_BOX_WORKSPACE, { recursive: true });
await mkdir(process.env.PI_BOX_META_DIR, { recursive: true });

test.after(() => rm(root, { recursive: true, force: true }));

const { COMPACTION_DEFAULTS, deriveCompactionForm } = await import("../web/js/compaction-form.js");
const { DEFAULT_COMPACTION, normalizeCompactionInput } = await import("../src/agent-compaction.mjs");
const { serializeAgentDef } = await import("../src/agent-def-markdown.mjs");

// ── AC-1：前端默认值 = 后端默认值（默认开启）────────────────────────────────

test("AC-1：COMPACTION_DEFAULTS.enabled 为 true，且与后端 DEFAULT_COMPACTION 完全一致", () => {
  assert.equal(COMPACTION_DEFAULTS.enabled, true);
  assert.deepEqual(
    { enabled: COMPACTION_DEFAULTS.enabled, threshold: COMPACTION_DEFAULTS.threshold, backgroundStart: COMPACTION_DEFAULTS.backgroundStart, keepRatio: COMPACTION_DEFAULTS.keepRatio },
    DEFAULT_COMPACTION,
    "前端默认值必须与后端 DEFAULT_COMPACTION 一致（唯一口径）",
  );
});

test("AC-1：未声明压缩的 Agent 打开弹窗时开关显示为「开」", () => {
  for (const existing of [undefined, null, {}]) {
    assert.equal(deriveCompactionForm(existing).enabled, true, "未声明 = 默认开");
  }
});

// ── AC-2：未声明直接保存不写 false；显式关仍写入 false ──────────────────────

test("AC-2（源码断言）：开关初始值来自表单默认（未动开关 = 提交表单默认值）", async () => {
  const settings = await readFile(new URL("../web/js/settings.js", import.meta.url), "utf8");
  assert.match(settings, /enabledInput\.checked = initial\.enabled;/,
    "开关初始值必须取 deriveCompactionForm 的默认（默认开），否则直接保存会把 false 写进去");
});

test("AC-2：未声明的 Agent 直接保存 → 提交 enabled=true → 落盘 autoCompaction: true（不是 false）", () => {
  // 表单未动：collect() 提交的就是表单默认值（enabled 来自 initial.enabled = true）。
  const payload = deriveCompactionForm(undefined);
  const normalized = normalizeCompactionInput(payload);
  assert.equal(normalized.enabled, true);
  const md = serializeAgentDef({ model: "faux/faux-1", tools: [], mcps: [], skills: [], reports: [], compaction: normalized, instructions: "x" });
  assert.match(md, /^autoCompaction: true$/m);
  assert.doesNotMatch(md, /autoCompaction: false/, "直接保存绝不能写入 false（#545 要修的就是这个）");
});

test("AC-2：显式拨成「关」再保存 → 落盘 autoCompaction: false（显式关仍然有效）", () => {
  // 用户把开关拨到「关」：existing 声明了 enabled:false，表单读回 false，提交 false。
  const payload = deriveCompactionForm({ enabled: false });
  assert.equal(payload.enabled, false, "显式 false 必须原样读回，不能被默认值覆盖");
  const normalized = normalizeCompactionInput(payload);
  const md = serializeAgentDef({ model: "faux/faux-1", tools: [], mcps: [], skills: [], reports: [], compaction: normalized, instructions: "x" });
  assert.match(md, /^autoCompaction: false$/m);
});