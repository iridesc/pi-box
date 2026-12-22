// 回归：ESM 导入绑定不可重新赋值。
// app.js 拆出 js/settings.js 后，settings.js 曾直接给导入的 cfgSettings 赋值，
// 打开系统设置模型 Tab 时抛 TypeError: Assignment to constant variable，
// 导致 /api/settings 返回正常但来源树从未渲染。这里锁住 setter 路径与赋值禁令。
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { WEB_DIR } from "./frontend-source.mjs";

test("settings.js 通过 setCfgSettings 更新全局设置，不给导入绑定 cfgSettings 赋值", async () => {
  const app = await readFile(join(WEB_DIR, "app.js"), "utf8");
  const settings = await readFile(join(WEB_DIR, "js/settings.js"), "utf8");
  assert.match(app, /export function setCfgSettings\(next\)\s*\{\s*cfgSettings = next;\s*\}/, "app.js 应导出 setCfgSettings 写回模块内变量");
  assert.match(settings, /import \{[^}]*\bsetCfgSettings\b[^}]*\} from "\.\.\/app\.js";/, "settings.js 应导入 setCfgSettings");
  assert.match(settings, /setCfgSettings\(await \(await fetch\("\/api\/settings"\)\)\.json\(\)\);/, "reloadModelSettings 应调用 setCfgSettings");
  assert.doesNotMatch(settings, /(^|[^.\w$])cfgSettings\s*=(?!=)/m, "settings.js 不得给导入的 cfgSettings 重新赋值");
});
