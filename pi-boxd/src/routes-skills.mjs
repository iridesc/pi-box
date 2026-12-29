// 技能扫描、上传、开关与卸载（票 #481：从 routes.mjs 的 buildExtraRoutes 按职责搬出，条目代码原样保留）。

import { readBody } from "./io.mjs";
import { BUILTIN_SKILLS_DIR, USER_SKILLS_DIR, importSkillStream, projectSkillsDir, removeSkill, scanSkills, setSkillEnabled, skillUsage } from "./skills.mjs";

export function skillsRoutes() {
  return {
    // ── Skill 库：列表 / 上传 / 删除 / 全局启停 ─────────────────────────────
    "/api/skills": {
      method: "GET",
      async handler(req, res) {
        const url = new URL(req.url, `http://${req.headers.host}`);
        const project = url.searchParams.get("project");
        const skills = await scanSkills({ project, fresh: true });
        const usage = project ? await skillUsage(project) : {};
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          skills: skills.map((skill) => ({ ...skill, usedBy: usage[skill.name] ?? [] })),
          dirs: {
            builtin: BUILTIN_SKILLS_DIR,
            user: USER_SKILLS_DIR,
            project: projectSkillsDir(project),
          },
        }));
      },
    },
    // 上传（票 #511）：请求体是文件原始字节流（zip / SKILL.md），参数走 query：overwrite=1 可选。
    "/api/skills/upload": {
      method: "POST",
      async handler(req, res) {
        const url = new URL(req.url, `http://${req.headers.host}`);
        const overwrite = url.searchParams.get("overwrite") === "1";
        try {
          const skill = await importSkillStream(req, { overwrite });
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, skill }));
        } catch (error) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: error.message }));
        }
      },
    },
    "/api/skills/delete": {
      method: "POST",
      async handler(req, res) {
        const { name } = await readBody(req);
        try {
          await removeSkill(name);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, name }));
        } catch (error) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: error.message }));
        }
      },
    },
    "/api/skills/toggle": {
      method: "POST",
      async handler(req, res) {
        const { name, enabled } = await readBody(req);
        if (!name) {
          res.writeHead(400, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: "Missing name" }));
        }
        try {
          await setSkillEnabled(name, !!enabled);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, name, enabled: !!enabled }));
        } catch (error) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: error.message }));
        }
      },
    },
  };
}
