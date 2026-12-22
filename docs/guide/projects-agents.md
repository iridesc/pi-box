# 项目与 Agent

> 本文解决什么问题：`/workspace` 下的项目目录结构、项目助理与 Agent 的组织方式（含派发会话模式与遗传提示词）。适合想理解 pi-box Agent 体系的读者阅读。

## 项目数据

`/workspace` 下每个非隐藏一级目录都是一个项目：

```text
/workspace/
├── .pi-box/
│   └── agents/                # 全局 Agent
└── <项目>/
    └── .pi/
        ├── assistant.md       # 项目助理配置
        ├── agents/*.md        # 项目 Agent（助理的直属 Agent）
        ├── agents/<上级>/*.md # 嵌套 Agent：某 Agent 的直属 Agent（目录名 = 上级名）
        ├── skills/*/SKILL.md  # 项目私有 Skill（可选，同名覆盖用户/内置）
        └── schedules.json     # 项目定时任务及运行记录
```

项目助理可以通过 `subagent` 工具启动持久子会话。项目 Agent 创建后始终可用；全局 Agent 需要在项目助理配置中显式启用。

## 会话模式声明（`sessionMode`，被派发方定义，文件级）

被派发方（直属 Agent）在自己的 frontmatter 里写 `sessionMode` 声明自己的会话形态，取值为 `new`、`reuse`、`new!`、`reuse!`（`!` 后缀 = 强制）。声明会注入在派发方的层级提示词里，派发方 spawn 前可见：

- `subagent` 的 `session` 参数在 spawn 时必填（`new` 或 `reuse`），没有回落默认；缺省直接报错，不创建会话。
- 强制声明（`new!` / `reuse!`）与本次 `session` 冲突 → 工具报错并写明声明值与应改用的 `session`，不创建会话、不改任何状态。
- 倾向声明（`new` / `reuse`）与本次 `session` 相反 → 放行，按本次调用执行（上级有权违背，声明已在其提示词里）。
- 旧字段 `spawnSession` 已直接删除，不做兼容与迁移；旧配置里残留的 `spawnSession` 键静默忽略。决策过程见 `docs/adr/0030-agent-session-mode-declared-on-self.md`。
- 只是文件级配置（界面上没有选择器）；在页面上改其它字段不会把它冲掉。

## 遗传提示词（`heredity`，文件级）

项目助理的 `assistant.md` 与每层 Agent 的 `.md` 都可以在 frontmatter 里写 `heredity: [约定A, 约定B]` 声明一组约定短句（手写裸数组也能解析；保存时逐项校验，空项/非字符串报错）：

- 注入顺序（外 → 内）：系统 → 项目助理（项目根）→ 祖先链 → 自己；越靠内越贴近当前任务，自己这一层会标注「（你自己这一层）」。
- 作用域：只向下。一条条目只出现在「自己 + 自己的后代」的会话里，兄弟分支与祖先看不到；助理会话只注入系统 → 项目助理两层。
- 系统级配置独立于项目，存在平台数据目录的 `heredity.json`（JSON 字符串数组，校验规则与 Agent 定义一致）。
- 容错：某层定义缺失/读不到就跳过该层；所有层都为空时不渲染注入段、不占上下文。在页面上改其它字段不会把它冲掉。

术语与决策见 `GLOSSARY.md`「遗传提示词」和 `docs/adr/0011-heredity-chain-along-agent-tree.md`。

## Agent 层级由目录结构决定

项目助理是第一层，某个 Agent 的直属 Agent 放在与它同名的子目录里（`.pi/agents/<上级>/<name>.md`）。Agent 的身份是它相对于助理根的**路径**而不是名字，所以同名 Agent 在不同路径下互不覆盖。第一层平铺文件天然就是助理的直属 Agent，存量定义无需搬家即可继续工作。详见 `docs/adr/0001-agent-hierarchy-from-directory-layout.md`。

## 直属 Agent 在哪里管理

项目设置只管项目级属性（名称 / 删除 / 定时任务）；直属 Agent 在**角色自己的配置弹窗**里管——项目助理的弹窗管项目根层 Agent 与全局 Agent 授权，每个项目 Agent 的弹窗管它的直属 Agent。删除也由上级发起（Agent 自身弹窗底部没有删除按钮）；全局 Agent 的删除仍在系统设置 → 全局 Agents。上级在界面上是只读的：新建时由入口决定、编辑时沿用现有上级，移动能力暂不在界面暴露。

## 删除项目

删除项目时，目录会先移动到 `/workspace/.pi-box-trash`，便于人工恢复。

延伸阅读：[Skill 管理](./skills.md)（项目私有 Skill）、[项目定时任务](./schedules.md)、[项目文件浏览](./file-browser.md)。