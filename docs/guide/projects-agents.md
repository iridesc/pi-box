# 项目与 Agent

> 本文解决什么问题：`/workspace` 下的项目目录结构、项目助理与 Agent 的组织方式（含派发会话模式与遗传提示词）。适合想理解 pi-box Agent 体系的读者阅读。

## 项目数据

`/workspace` 下每个非隐藏一级目录都是一个项目：

```text
/workspace/
└── <项目>/
    └── .pi/
        ├── skills/*/SKILL.md  # 项目私有 Skill（可选，同名覆盖用户/内置）
        └── schedule-logs/     # 定时任务运行日志（见「项目定时任务」）
```

**项目助理与 Agent 定义存在 durable 数据库**：key 形如 `<项目>/@assistant`（助理）与 `<项目>/<agentPath>`（各层 Agent），每次编辑保留修订历史，可回读与回滚，见 `docs/adr/0014-agent-definitions-in-durable-database.md`。**定时任务定义存在 durable 文档**（原 `.pi/schedules.json` 已迁入数据库）。项目目录下真正还在的文件只剩 Skill（`.pi/skills/<name>/SKILL.md`）与定时任务日志（`.pi/schedule-logs/`）。

项目助理可以通过 `subagent` 工具启动持久子会话。项目 Agent 创建后始终可用。

## 会话模式声明（`sessionMode`，被派发方定义，定义字段）

被派发方（直属 Agent）在自己的定义里写 `sessionMode` 声明自己的会话形态，取值为 `new`、`reuse`、`new!`、`reuse!`（`!` 后缀 = 强制）。声明会注入在派发方的层级提示词里，派发方 spawn 前可见：

- `subagent` 的 `session` 参数在 spawn 时必填（`new` 或 `reuse`），没有回落默认；缺省直接报错，不创建会话。
- 强制声明（`new!` / `reuse!`）与本次 `session` 冲突 → 工具报错并写明声明值与应改用的 `session`，不创建会话、不改任何状态。
- 倾向声明（`new` / `reuse`）与本次 `session` 相反 → 放行，按本次调用执行（上级有权违背，声明已在其提示词里）。
- 旧字段 `spawnSession` 已直接删除，不做兼容与迁移；旧配置里残留的 `spawnSession` 键静默忽略。决策过程见 `docs/adr/0030-agent-session-mode-declared-on-self.md`。
- 只是定义字段（界面上没有选择器）；在页面上改其它字段不会把它冲掉。

## 遗传提示词（`heredity`，定义字段）

项目助理与每层 Agent 的定义都可以写 `heredity: [约定A, 约定B]` 声明一组约定短句（手写裸数组也能解析；保存时逐项校验，空项/非字符串报错）：

- 注入顺序（外 → 内）：系统 → 项目助理（项目根）→ 祖先链 → 自己；越靠内越贴近当前任务，自己这一层会标注「（你自己这一层）」。
- 作用域：只向下。一条条目只出现在「自己 + 自己的后代」的会话里，兄弟分支与祖先看不到；助理会话只注入系统 → 项目助理两层。
- 系统级配置独立于项目，存在 durable 文档中（原平台数据目录的 `heredity.json`；字符串数组，校验规则与 Agent 定义一致）。
- 容错：某层定义缺失/读不到就跳过该层；所有层都为空时不渲染注入段、不占上下文。在页面上改其它字段不会把它冲掉。

术语与决策见 `GLOSSARY.md`「遗传提示词」和 `docs/adr/0011-heredity-chain-along-agent-tree.md`。

## Agent 层级由 Agent 路径决定

项目助理是第一层。Agent 的身份是它相对于助理根的**路径**而不是名字，所以同名 Agent 在不同路径下互不覆盖：`research`、`research/web` 形如路径，父子关系由路径层级表达。详见 `docs/adr/0001-agent-hierarchy-from-directory-layout.md`（层级语义不变）；存储位置已随 `docs/adr/0014-agent-definitions-in-durable-database.md` 从磁盘目录迁到 durable 数据库（key `<项目>/<agentPath>`，助理为 `<项目>/@assistant`）。

## 直属 Agent 在哪里管理

项目设置只管项目级属性（名称 / 删除 / 定时任务）；直属 Agent 在**角色自己的配置弹窗**里管——项目助理的弹窗管项目根层 Agent，每个项目 Agent 的弹窗管它的直属 Agent。删除也由上级发起（Agent 自身弹窗底部没有删除按钮）。上级在界面上是只读的：新建时由入口决定、编辑时沿用现有上级，移动能力暂不在界面暴露。

## 删除项目

删除项目时，目录会先移动到 `/workspace/.pi-box-trash`，便于人工恢复。

延伸阅读：[Skill 管理](./skills.md)（项目私有 Skill）、[项目定时任务](./schedules.md)、[项目文件浏览](./file-browser.md)。