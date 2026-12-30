// 票 #751 AC-7：静态防丑回归门禁 —— pi-boxd/web/ 全部前端脚本
// （app.js + js/*.js）不得再出现裸 alert( 调用（window. / globalThis. 前缀同禁）。
//
// 口径说明（human_decision 2026-12-30，选项 A）：本门禁只拦 alert 回潮；
// confirm / prompt 不在本票范围（confirm 已由 #750 清零，prompt 由 #770 覆盖）。
// 判别用大小写敏感匹配：uiAlert( / uiConfirm( 等自建封装含大写 A，不会误报。
import test from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { WEB_DIR } from "./frontend-source.mjs";

/** 裸 alert( 调用：行首/非标识符字符开头，可带 window. / globalThis. 前缀。 */
const BARE_ALERT = /(^|[^A-Za-z0-9_$])(?:(?:window|globalThis)\s*\.\s*)?alert\s*\(/;

test("AC-7：门禁口径自检（命中裸调用与 window./globalThis. 前缀，不误报 uiAlert）", () => {
  assert.ok(BARE_ALERT.test("alert('x')"), "裸 alert( 必须命中");
  assert.ok(BARE_ALERT.test("  window.alert('x')"), "window.alert( 必须命中");
  assert.ok(BARE_ALERT.test("globalThis . alert('x')"), "globalThis. 前缀必须命中");
  assert.ok(!BARE_ALERT.test("await uiAlert({ message: m })"), "uiAlert 不得误报");
  assert.ok(!BARE_ALERT.test("import { uiAlert } from \"./ui-dialog.js\";"), "uiAlert import 不得误报");
  assert.ok(!BARE_ALERT.test("const halted = 1;"), "普通代码不得误报");
});

test("AC-7：app.js 与 js/*.js 无裸 alert( 调用（长期防回潮）", async () => {
  const jsDir = join(WEB_DIR, "js");
  const jsFiles = (await readdir(jsDir)).filter((name) => name.endsWith(".js"));
  assert.ok(jsFiles.length > 0, "js/ 目录应能读到脚本清单");
  const files = ["app.js", ...jsFiles.map((name) => join("js", name))];
  const hits = [];
  for (const rel of files) {
    const src = await readFile(join(WEB_DIR, rel), "utf8");
    src.split("\n").forEach((line, index) => {
      if (BARE_ALERT.test(line)) hits.push(`${rel}:${index + 1}: ${line.trim()}`);
    });
  }
  assert.deepEqual(hits, [], `发现裸 alert( 调用（票 #751 要求收口为就地提示或 uiAlert）：\n${hits.join("\n")}`);
});