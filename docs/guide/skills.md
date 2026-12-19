# Skill 管理

> 本文解决什么问题：如何安装、启用与上传 Skill，以及 Skill 的注入与生效机制。适合想给助理或 Agent 增加专项能力的读者阅读。

Skill 是「按需加载的专项说明」：系统提示词里只登记名字、描述和文件路径，模型判断任务匹配时才用 `read` 读取正文，不会一直占满上下文。

## 技能库（文件只有一份）

```text
/opt/pi-box/skills/<name>/SKILL.md          # 内置（只读，镜像自带）
/home/agent/.pi/agent/skills/<name>/SKILL.md # 用户库（界面上的「上传」落在这里）
<项目>/.pi/skills/<name>/SKILL.md           # 项目私有（同名覆盖用户/内置）
```

Skill 目录可以带 `scripts/`、`references/` 等附属文件，正文里的相对路径按 SKILL.md 所在目录解析。

## 谁在用哪些 Skill

“启用哪些 skill”是**角色级**配置，写在各自的 `.md` frontmatter 里：

```markdown
---
model: openai/gpt-4o
tools: [read, bash]        # 启用 skill 必须保留 read
skills: [pdf-tools]        # 不写 = 不启用任何 skill
---
```

- 助理写 `.pi/assistant.md`，Agent 写 `.pi/agents/<name>.md`；主会话与子会话各自按自己的清单注入。
- 系统设置 → Skills 里的开关是**全局闸门**：关掉后任何角色都无法使用（用户库里写一个 `.disabled` 标记）。
- 最终生效 = 全局启用 ∧ 属于该角色的清单。上传一个 skill 不会自动对所有角色生效。
- 引用不存在的 skill 会在保存配置时被拒绝；skill 被删除后，其他角色会跳过它并记录日志。
- 元项目助理看不到项目私有 skill（它的技能解析只有「内置 + 用户库」两层）；它给业务项目装 skill 应走 `POST /api/skills/upload` 落用户库。

## read 是硬依赖

Skill 正文靠 `read` 工具加载，因此配置了 skill 就必须启用 `read`：界面勾选 skill 时会自动勾上并锁定 `read`，后端保存时也会校验（`tools` 未配置时视为继承默认工具集，天然含 `read`，不报错）。

## 注入机制

Skill 由独立的 Durable 扩展 `pi-box-skills` 的 prompt section 注入，**每次请求现算**：改 frontmatter、改全局开关、重新上传，下一轮对话立即生效，不需要重启，也不需要同步已有会话（包括已 spawn 的直属 Agent 和定时任务的隔离会话）。Agent 会话创建时只移除 `pi-box` 主扩展（隔离定时任务等主会话能力），不影响 skill 注入。

## 上传与管理

在「系统设置 → Skills」上传单个 `SKILL.md`（可附选整个目录一并上传 `scripts/`、`references/` 等文本文件）。也可以直接调 API：

```bash
curl -s -X POST http://127.0.0.1:8790/api/skills/upload \
  -H 'Content-Type: application/json' \
  -d '{"name":"pdf-tools","content":"---\nname: pdf-tools\ndescription: 从 PDF 提取文本与表格。\n---\n\n正文"}'
```

名称须符合 Agent Skills 规范（小写字母/数字/连字符，≤64 字符），`description` 必填（≤1024 字符），且 frontmatter 的 `name` 必须与目录名一致。

> ⚠️ Skill 可以指示模型执行脚本，上传等同于授予在本容器内执行的权限；请只安装可信来源。