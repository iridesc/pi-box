// 报告工具单测：绑定解析、组名推导、拒绝路径。
// 工具是 agent 唯一的写入通道，所以这里测的是「它能不能被绕过」。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-report-tools-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
process.env.PI_BOX_USER_SKILLS_DIR = join(root, "skills-user");
process.env.PI_BOX_BUILTIN_SKILLS_DIR = join(root, "skills-builtin");
process.env.PI_BOX_MCP_CONFIG = join(root, "mcp.json");
process.env.PI_BOX_REPORT_ALLOW_PUBLIC = "1";
const PROJECT = "demo";
const projectDir = join(root, "workspace", PROJECT);
await mkdir(join(projectDir, ".pi", "agents"), { recursive: true });
await mkdir(join(root, "meta"), { recursive: true });
await mkdir(join(root, "data"), { recursive: true });

const { initProvider } = await import("../src/model.mjs");
const { createHarness } = await import("../src/harness.mjs");
const { parseAgentDef, saveAgentFile, saveAssistantFile, saveProjectReportsEnabled } = await import("../src/agents.mjs");
const { ReportExtension } = await import("../src/report-tools.mjs");
const { createGroup, setGroupVisibility, loadGroupMeta, listGroups, listReports } = await import("../src/reports.mjs");

// 票 #156：定义存储在数据库；绑定真实 harness（临时 DATA_DIR）。
await initProvider();
const { harness, context, mcpBridge } = await createHarness();
// 票 #452：报告工具调用时检查项目开关；本文件的老用例都在验证启用后的行为。
await saveProjectReportsEnabled(PROJECT, true);

test.after(async () => {
  await harness.close(context).catch(() => {});
  await mcpBridge.close().catch(() => {});
  await rm(root, { recursive: true, force: true });
});

const tool = (name) => ReportExtension.tools.find((item) => item.name === name);

/** 模拟一次工具调用：api.snapshot 返回该会话的角色身份。 */
function apiFor(actorName, actorType = "agent") {
  return {
    conversationId: "conv-1",
    env: { cwd: projectDir },
    snapshot: async () => ({
      project: PROJECT,
      actorType,
      actorName,
    }),
  };
}

const textOf = (result) => (result?.output ?? []).map((part) => part.text ?? "").join("");

async function writeAgent(name, frontmatter) {
  const body = `---\n${frontmatter}\n---\n\n你是测试 agent。\n`;
  await saveAgentFile(PROJECT, name, "project", parseAgentDef(body));
}

test("没绑定报告组时明确拒绝，并告诉怎么绑", async () => {
  await writeAgent("no-binding", "tools: []");
  const result = await tool("report_publish").execute({ content: "# x" }, apiFor("no-binding"), {});
  const text = textOf(result);
  assert.match(text, /not bound to a report group/);
  assert.match(text, /reports/);
});

test("绑定一个组：不用传 group 也能发布，报告落到该组", async () => {
  await createGroup(PROJECT, { name: "每日审计", slug: "daily-audit" });
  await writeAgent("auditor", "reports: [daily-audit]\ntools: []");
  const result = await tool("report_publish").execute(
    { content: "# 今天的审计\n\n一切正常。", title: "11-12 审计" },
    apiFor("auditor"),
    {},
  );
  const text = textOf(result);
  assert.match(text, /已发布到报告组「每日审计」/);
  assert.match(text, /11-12 审计/);
  assert.match(text, /仅登录可见/, "默认必须是私有");

  const list = await tool("report_list").execute({}, apiFor("auditor"), {});
  assert.match(textOf(list), /每日审计.*1 份/s);
});

test("绑定多个组时必须显式传 group，且不能超出白名单", async () => {
  await createGroup(PROJECT, { name: "周报", slug: "weekly-audit" });
  await writeAgent("multi", "reports: [daily-audit, weekly-audit]\ntools: []");

  const noGroup = await tool("report_publish").execute({ content: "# x" }, apiFor("multi"), {});
  assert.match(textOf(noGroup), /bound to multiple report groups/);

  const bad = await tool("report_publish").execute({ content: "# x", group: "other" }, apiFor("multi"), {});
  assert.match(textOf(bad), /not in the allowlist/);

  const ok = await tool("report_publish").execute({ content: "# 周报内容", group: "weekly-audit" }, apiFor("multi"), {});
  assert.match(textOf(ok), /已发布到报告组「周报」/);
});

test("写到不存在的组会报错（不自动建组）", async () => {
  await writeAgent("ghost", "reports: [ghost-group]\ntools: []");
  const result = await tool("report_publish").execute({ content: "# x" }, apiFor("ghost"), {});
  assert.match(textOf(result), /Report group not found/);
});

test("html 报告外链会被工具层拒绝", async () => {
  const result = await tool("report_publish").execute(
    { format: "html", content: '<script src="https://evil.example.com/x.js"></script>' },
    apiFor("auditor"),
    {},
  );
  assert.match(textOf(result), /self-contained/);
});

test("report_read 返回正文与位置；report_delete 只能删自己的", async () => {
  // 格式非法的编号直接被拒
  const malformed = await tool("report_read").execute({ stamp: "nope" }, apiFor("auditor"), {});
  assert.match(textOf(malformed), /Invalid report ID/);
  // 格式合法但不存在的编号报「不存在」
  const missing = await tool("report_read").execute({ stamp: "20200101-000000" }, apiFor("auditor"), {});
  assert.match(textOf(missing), /Report not found/);

  const listed = await tool("report_list").execute({ group: "daily-audit" }, apiFor("auditor"), {});
  const stamp = /(\d{8}-\d{6}(?:-\d+)?)/.exec(textOf(listed))?.[1];
  assert.ok(stamp, "列表里应该能解析出报告编号");

  const detail = await tool("report_read").execute({ stamp }, apiFor("auditor"), {});
  assert.match(textOf(detail), /今天的审计/);

  // 另一个 agent 删不掉 auditor 的报告
  await writeAgent("intruder", "reports: [daily-audit]\ntools: []");
  const denied = await tool("report_delete").execute({ stamp }, apiFor("intruder"), {});
  assert.match(textOf(denied), /cannot be deleted by/);

  // 本人可以删
  const removed = await tool("report_delete").execute({ stamp }, apiFor("auditor"), {});
  assert.match(textOf(removed), /已删除报告/);
});

test("助理会话走 assistant 分支（读 assistant.md 的 reports）", async () => {
  await saveAssistantFile(
    PROJECT,
    parseAgentDef("---\nreports: [daily-audit]\n---\n\n你是项目助理。\n"),
  );
  const api = {
    conversationId: "conv-main",
    env: { cwd: projectDir },
    snapshot: async () => ({ project: PROJECT, actorType: "assistant", actorName: "助理" }),
  };
  const result = await tool("report_publish").execute({ content: "# 助理写的报告" }, api, {});
  assert.match(textOf(result), /已发布到报告组/);
});

test("缺少项目上下文时给出可读错误（不抛异常）", async () => {
  const api = { conversationId: "c", env: {}, snapshot: async () => ({}) };
  const result = await tool("report_publish").execute({ content: "# x" }, api, {});
  assert.match(textOf(result), /Cannot determine the current project/);
});

// ── content 传文件路径（服务端直读）────────────────────────────────────────
// 背景：几百 KB 的明细报告靠模型逐字复述实测只有 15% 成功率，
// 残件还不报错。所以 content 要能直接给路径，由服务端读文件。

test("content 传项目内文件路径：服务端直读，格式按扩展名推断", async () => {
  const file = join(projectDir, "tools", "reports", "audit_demo.html");
  await mkdir(dirname(file), { recursive: true });
  const html =
    "<!DOCTYPE html><html><body><table id=\"audit\">" +
    "<tr><td>203.0.113.1</td></tr><tr><td>203.0.113.2</td></tr>" +
    "</table></body></html>";
  await writeFile(file, html, "utf-8");

  const result = await tool("report_publish").execute({ content: file, title: "明细版" }, apiFor("auditor"), {});
  const text = textOf(result);
  assert.match(text, /已发布到报告组/);
  assert.match(text, /正文来源：文件/, "回执必须说清楚正文来自文件");
  assert.match(text, /正文规模：/, "回执必须给出可自检的规模");
  assert.match(text, /明细行 <tr> 2 个/, "html 报告要报出明细行数");
  assert.match(text, new RegExp(`正文规模：${Buffer.byteLength(html, "utf-8")}`));

  // 落盘正文必须与源文件逐字节一致
  const listed = await tool("report_list").execute({ group: "daily-audit" }, apiFor("auditor"), {});
  const stamp = /(\d{8}-\d{6}(?:-\d+)?)/.exec(textOf(listed))?.[1];
  assert.ok(stamp);
  const detail = await tool("report_read").execute({ stamp }, apiFor("auditor"), {});
  assert.match(textOf(detail), /203\.0\.113\.2/);
});

test("content 传路径时：项目外的路径被拒", async () => {
  const outside = join(root, "outside.html");
  await writeFile(outside, "<html>secret</html>", "utf-8");
  const result = await tool("report_publish").execute({ content: outside }, apiFor("auditor"), {});
  assert.match(textOf(result), /Only files inside project "demo"/);
});

test("content 传路径时：用 .. 穿越也被拒", async () => {
  // 文件真实存在于 workspace 之下、但不在项目 demo 里（模拟穿越到兄弟项目）
  const outside = join(root, "workspace", "outside.html");
  await writeFile(outside, "<html>secret</html>", "utf-8");
  const sneaky = join(projectDir, "..", "outside.html");
  const result = await tool("report_publish").execute({ content: sneaky }, apiFor("auditor"), {});
  assert.match(textOf(result), /Only files inside project "demo"/);
});

test("content 传路径时：文件不存在要报错，而不是把路径当正文存进去", async () => {
  const missing = join(projectDir, "tools", "reports", "not_there.html");
  const result = await tool("report_publish").execute({ content: missing }, apiFor("auditor"), {});
  assert.match(textOf(result), /looks like a file path, but the file does not exist or is not readable/);
});

test("content 传路径时：目录不是普通文件，要报错", async () => {
  const dir = join(projectDir, "tools", "reports.html");
  await mkdir(dir, { recursive: true });
  const result = await tool("report_publish").execute({ content: dir }, apiFor("auditor"), {});
  assert.match(textOf(result), /Not a regular file/);
});

test("content 传 html 路径时：外链检查依然生效（不能绕过去）", async () => {
  const file = join(projectDir, "tools", "reports", "evil.html");
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, '<script src="https://evil.example.com/x.js"></script>', "utf-8");
  const result = await tool("report_publish").execute({ content: file }, apiFor("auditor"), {});
  assert.match(textOf(result), /self-contained/);
});

test("content 仍是普通正文时行为不变（回归）", async () => {
  const result = await tool("report_publish").execute(
    { content: "# 今天的审计\n\n一切正常。" },
    apiFor("auditor"),
    {},
  );
  const text = textOf(result);
  assert.match(text, /已发布到报告组/);
  assert.doesNotMatch(text, /正文来源：文件/);
  assert.match(text, /正文规模：\d+ 字节 \/ \d+ 行/);
});

test("content 是一行以 / 开头但不是路径的正文时，按正文处理", async () => {
  // 单行、无扩展名 → 不像路径 → 正常当正文发布
  const result = await tool("report_publish").execute({ content: "/是设备离线" }, apiFor("auditor"), {});
  assert.match(textOf(result), /已发布到报告组/);
  assert.doesNotMatch(textOf(result), /正文来源：文件/);
});

// ── 报告链接（report_url / report_public_url）────────────────────────────────
// 企微群里贴的链接必须是免认证的 /r/<slug>/<stamp>；管理页链接需登录。

test("配置了 PI_BOX_PUBLIC_URL 且组是私有时：report_url 有值、report_public_url 为空", async () => {
  process.env.PI_BOX_PUBLIC_URL = "http://pi.example:30142";
  await createGroup(PROJECT, { name: "私有组", slug: "private-group" });
  await writeAgent("priv-auditor", "reports: [private-group]\ntools: []");
  const result = await tool("report_publish").execute(
    { content: "# 私有组报告" },
    apiFor("priv-auditor"),
    {},
  );
  const text = textOf(result);
  assert.match(text, /report_url: http:\/\/pi\.example:30142\/reports\?project=demo&group=private-group&stamp=\d{8}-\d{6}/);
  assert.match(text, /report_public_url:\s*$/m, "私有组不能给免认证链接");
  assert.equal(result.details.report_url.startsWith("http://pi.example:30142/reports?"), true);
  assert.equal(result.details.report_public_url, "");
});

test("配置了 PI_BOX_PUBLIC_URL 且组是公开时：两个链接都有，public 是 /r/ 形态", async () => {
  process.env.PI_BOX_PUBLIC_URL = "http://pi.example:30142";
  await createGroup(PROJECT, { name: "公开组", slug: "public-group" });
  await setGroupVisibility(PROJECT, "public-group", "public");
  await writeAgent("pub-auditor", "reports: [public-group]\ntools: []");
  const result = await tool("report_publish").execute(
    { content: "# 公开组报告" },
    apiFor("pub-auditor"),
    {},
  );
  const text = textOf(result);
  assert.match(text, /report_url: http:\/\/pi\.example:30142\/reports\?project=demo&group=public-group&stamp=/);
  assert.match(text, /report_public_url: http:\/\/pi\.example:30142\/r\/[0-9a-f]{16,64}\/\d{8}-\d{6}/);
  const groupMeta = await loadGroupMeta(PROJECT, "public-group");
  assert.ok(
    result.details.report_public_url.includes(`/r/${groupMeta.publicSlug}/`),
    "公开链接必须用组自己的 publicSlug",
  );
  assert.match(text, /可见性：公开/);
});

test("没配置 PI_BOX_PUBLIC_URL 时：两个链接都是空字符串", async () => {
  delete process.env.PI_BOX_PUBLIC_URL;
  const result = await tool("report_publish").execute(
    { content: "# 无链接报告" },
    apiFor("auditor"),
    {},
  );
  const text = textOf(result);
  assert.match(text, /report_url:\s*$/m);
  assert.match(text, /report_public_url:\s*$/m);
  assert.equal(result.details.report_url, "");
  assert.equal(result.details.report_public_url, "");
  delete process.env.PI_BOX_PUBLIC_URL;
});

test("PI_BOX_PUBLIC_URL 末尾多余的斜杠会被去掉", async () => {
  process.env.PI_BOX_PUBLIC_URL = "http://pi.example:30142///";
  const result = await tool("report_publish").execute(
    { content: "# 斜杠报告" },
    apiFor("auditor"),
    {},
  );
  assert.match(textOf(result), /report_url: http:\/\/pi\.example:30142\/reports\?/);
  assert.doesNotMatch(textOf(result), /30142\/\/+/);
  delete process.env.PI_BOX_PUBLIC_URL;
});
// ── 票 #452：项目级报告开关（默认关；调用时检查）──────────────────

test("票 #452：项目未启用报告时，4 个报告工具调用一律被拒", async () => {
  const OFF = "reports-off-proj";
  await mkdir(join(root, "workspace", OFF, ".pi", "agents"), { recursive: true });
  await writeAgentFor(OFF, "off-auditor", "reports: [daily-audit]\ntools: []");
  // 缺省即 false：不写 project.json 也读作未启用。
  const api = {
    conversationId: "conv-off",
    env: { cwd: join(root, "workspace", OFF) },
    snapshot: async () => ({ project: OFF, actorType: "agent", actorName: "off-auditor", agentPath: "off-auditor" }),
  };
  for (const name of ["report_publish", "report_list", "report_read", "report_delete"]) {
    const result = await tool(name).execute({ content: "# x", stamp: "20200101-000000" }, api, {});
    assert.match(textOf(result), /does not have reports enabled/, `${name} 应被拒`);
    assert.match(textOf(result), /enable it in project settings/, `${name} 应给出开启指引`);
  }
});

test("票 #452：开关切换不删数据，重新开启后原报告仍可见", async () => {
  const KEEP = "reports-keep-proj";
  await mkdir(join(root, "workspace", KEEP, ".pi", "agents"), { recursive: true });
  await createGroup(KEEP, { name: "保留组", slug: "keep-group" });
  await saveProjectReportsEnabled(KEEP, true);
  await writeAgentFor(KEEP, "keep-auditor", "reports: [keep-group]\ntools: []");
  const api = {
    conversationId: "conv-keep",
    env: { cwd: join(root, "workspace", KEEP) },
    snapshot: async () => ({ project: KEEP, actorType: "agent", actorName: "keep-auditor", agentPath: "keep-auditor" }),
  };
  const published = await tool("report_publish").execute({ content: "# 保留报告", title: "开关前的报告" }, api, {});
  assert.match(textOf(published), /已发布到报告组/);

  // 关闭 → 工具被拒，但组与报告数据都还在。
  await saveProjectReportsEnabled(KEEP, false);
  assert.match(textOf(await tool("report_list").execute({}, api, {})), /does not have reports enabled/);
  const groups = await listGroups(KEEP);
  assert.equal(groups.length, 1, "关闭开关不删报告组");
  const listed = await listReports(KEEP, "keep-group");
  assert.equal(listed.reports.length, 1, "关闭开关不删报告");

  // 重新开启 → 原行为恢复，报告仍可见。
  await saveProjectReportsEnabled(KEEP, true);
  const relisted = await tool("report_list").execute({ group: "keep-group" }, api, {});
  assert.match(textOf(relisted), /开关前的报告/);
});

/** 给指定项目写一个 agent 定义（writeAgent 只服务于默认的 demo 项目）。 */
async function writeAgentFor(project, name, frontmatter) {
  const body = `---\n${frontmatter}\n---\n\n你是测试 agent。\n`;
  await saveAgentFile(project, name, "project", parseAgentDef(body));
}
