# pi-box

pi-box 是一个多项目 Agent 管理台：把持久化会话能力包装成项目、助理、多级 Agent、定时任务、报告与文件浏览的统一界面。

## 语言

### 层级结构

**项目助理（Assistant）**:
一个项目的根 Agent，唯一且常驻；负责理解意图并把工作派发出去。
_Avoid_: 根 agent、元 agent

**Agent 定义（Definition）**:
一个 Agent 的静态配置：提示词、模型、工具集、以及它在项目内的位置。
_Avoid_: 角色、配置文件

**Agent 会话（Session）**:
一个 Agent 定义的一次运行实例。同一个定义可以有多个会话。
_Avoid_: 子 agent 会话

**Agent 路径（Path）**:
Agent 在所属范围内的唯一标识，由其所在层级决定，形如 `research`、`research/web`。派发时用它指认目标。
_Avoid_: 名字（名字只在同级内唯一）

**直属 Agent**:
与自己只差一层的 Agent。助理的直属 Agent 是项目内第一层；某个 Agent 的直属 Agent 是它的下一层。
_Avoid_: 子 agent、下级

**后代 Agent**:
任意深度的下级，包含直属 Agent。只在删除与级联场景中作为整体出现。
_Avoid_: 子 agent、子孙 agent

**派发（Dispatch）**:
把任务交给直属 Agent 并接收其回答的动作。回答逐级向上回流。
_Avoid_: 委派、下发、调用

### Agent 的来源与归属

**项目 Agent**:
属于某个项目、随该项目生效的 Agent。
_Avoid_: 私有 agent、局部 agent

**全局 Agent**:
存放在全局库、可被任意项目复用的 Agent 本体。它本质仍是 Agent；被某个助理显式启用后，即成为该助理的直属 Agent。
_Avoid_: 全局模板、共享模板

**元项目（Meta Project）**:
以平台管理员视角组织的管理项目，不属于任何业务项目，其助理不可被程序改写。
_Avoid_: 超级项目、平台项目

**启用（Enable）**:
助理显式把全局 Agent 纳入本项目可派发范围。启用是单向的授权动作，不建立父子关系。
_Avoid_: 挂载、引用、继承

**锁定（Locked）**:
Agent 定义被标记为受保护，不可被删除或改写。锁定的后代会阻止其上级被删除。
_Avoid_: 冻结、保护
