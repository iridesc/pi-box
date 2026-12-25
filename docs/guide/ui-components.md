# UI 组件规范

> 本文解决什么问题：pi-box web 前端「每类控件唯一怎么写」的唯一事实源。新增或改造任何界面控件前，先按本文对号入座；同一交互意图只允许一种写法。适合要写/改 `pi-boxd/web/` 界面代码的开发者阅读。

术语见 [`GLOSSARY.md`](../../GLOSSARY.md)：启用开关、帮助提示、禁用态；树状引导线几何对应的既有术语是「层级引导线（Tree Guide Line）」。

## 总前提：无构建、无框架

pi-box 前端**无框架、无构建**（见 `docs/ARCHITECTURE.md`）：`pi-boxd/web/` 下的 ES module 与单一 `style.css` 直接进镜像，浏览器原样加载。

- 不引入任何第三方 UI 框架/组件库（React/Vue/tailwind/组件 npm 包等）。
- 不引入任何构建工具（webpack/vite/tsc/babel 等）。
- 所有「组件」都是手写纯 DOM 模块函数 + 对应 `style.css` 规则；本文定义的每个组件都以这个前提实现。

**反例**：为了一个开关引入任何 UI 库或构建步骤——一律不允许。

## 1. 滑动开关（启用开关）

启用/停用类二元开关的**唯一写法**是滑动开关：胶囊轨道 + 圆形滑块。

### 唯一写法

- 组件：`toggle({ checked, onChange, ariaLabel, title, disabled })`，产出
  `<button type="button" role="switch" class="ui-toggle" aria-checked="true|false">`；
  轨道与滑块用 CSS 伪元素画，按钮内**不放置任何文字**。
- 视觉状态：
  - **开** = 轨道填充（主题色）+ 滑块靠右；
  - **关** = 浅色轨道 + 滑块靠左。
- **不带文字**：开/关状态只由轨道颜色与滑块位置表达，旁边不写「开/关」「启用/停用」等文字。
- 位置（硬规则）：**开关永远在行的最右端**。
  - 有行标签的表单行：行标签靠左 + 开关靠右（`margin-left: auto` 或行尾 flex 布局）；
  - 卡片式条目：开关放**标题行右端**；
  - 行尾操作区：裸开关（无行标签），此时 `aria-label` 与 `title` **必填**（说明这个开关管什么）。

### 反例

- 开关放在行首/标签左侧（禁止出现行首开关）。
- 开关旁再放「启用」「已启用」文字标签表达状态。
- 用原生 `checkbox` 裸奔表达启用/停用（main 现状共 6 处，待代码票收敛，见下文「现状清单」）。
- 用两个徽标按钮「已启用/已停用」让人点击切换（定时任务卡片旧形态）。

## 2. 下拉单选

下拉单选的**唯一写法**是薄封装 `selectField` + 统一 class。

### 唯一写法

- 组件：`selectField({ options, value, onChange, className? })`，`options` 为 `[{ value, label, disabled? }]`；
  内部负责 option 循环与 `selected` 赋值，调用方不手写 option。
- 产出必为原生 `<select>` 且挂 `.ui-select` class（`className` 只能用于追加布局尺寸，不能承载外观）。
- **外观样式只从 `.ui-select` 一处来**：边框、背景、圆角、字号等一律写在 `.ui-select` 规则里，其他选择器不得再对 select 打外观补丁。

### 反例

- 直接 `document.createElement("select")` 散落各处、各处手拼 option（main 现状 18 处，见「现状清单」）。
- 按容器打补丁：`.brand-icon select`、`.schedule-inline-rule select`、`.cfg-thinking-select` 这类只管宽度的补丁可以，管外观的不允许。
- **自绘下拉**（隐藏原生 select、自画弹层列表）：不做。原生 select 移动端体验更好，没有理由自绘。

## 3. 禁用态

禁用态的**唯一写法**是全站一套 token + 一个 CSS 入口。

### 唯一写法

- 数值只由两个 CSS token 承载（定义在 `:root`）：
  - `--disabled-opacity`：禁用透明度；
  - `--disabled-fg`：禁用前景色。
- CSS 里禁用外观**只有 `:disabled` 一个入口**（形如 `button:disabled, input:disabled, select:disabled` 一条规则，取上述两个 token 值）；任何组件不得再写自己的 `:disabled` 外观补丁。
- **被禁用元素必须带 `title` 说明原因**（为什么现在不能点、什么条件下能点）。没有原因的禁用是设计缺陷。

### 反例（main 现状中要删除的补丁规则清单）

以下写法与全局 token 规则重复且数值各异，属待收敛的补丁（由代码票删除，本文先立规矩）：

- `.session-delete.session-delete-disabled`（`style.css`，用 class 模拟禁用而非 `:disabled`）；
- `.agent-option-disabled`（`style.css`，同上）；
- `.btn-danger:disabled`（`style.css`，自定一套边框/背景/颜色）；
- `tree.js` 内联 `style.cursor = "not-allowed"`（JS 内联样式管禁用外观）。

另外：用非禁用态元素（可点的 `<div>`）+ class 变灰来冒充禁用、点击后弹 alert 提示——不允许，能用 `disabled` 就用 `disabled` + `title`。

## 4. 帮助提示

说明性长文的**唯一写法**是帮助提示（票 #433 的 `help-tip.js` 组件）。

### 唯一写法

- 交互不变（沿用 #433 已实现的行为，不得改动）：
  - 点击图标打开，点击气泡外部 / 按 ESC 关闭；
  - 同一时刻全站只开一个气泡（模块级单例）；
  - hover 不弹出（不挂悬停监听，保证触屏可用）。
- 无障碍：触发按钮必带 `aria-expanded` 与 `aria-controls`。
- 图标：**不用 emoji**。改为小号、低对比度的字符图标，hover 才变亮（具体字符由代码票在 PR 中给出）。
- 气泡文本纯文本展示（`textContent`），换行由 CSS `white-space: pre-line` 保留。

### 文案判据（硬规则，判断一处文案该用哪种载体）

| 文案类型 | 载体 |
|---|---|
| 静态长解释（> 20 字） | 帮助提示气泡 |
| ≤ 20 字的按钮/动作说明 | 原生 `title` |
| 状态型（加载中/已保存）、空态占位、错误文案 | 平铺 `.muted` 或 `form-status` |

### 反例

- 把 > 20 字的静态解释塞进原生 `title`（要悬停很久才看到，移动端不可达）。
- 把「已保存」「加载中」这类状态文案做成帮助提示（状态必须平铺可见）。
- 用 ❓ emoji 做大而显眼的图标、hover 即弹。
- 自绘 tooltip 弹层替代本组件。

## 5. 树状引导线几何

层级引导线的几何**唯一写法**如下（#491 已实现，本文只是把票里的几何沉淀为规范）。

### 唯一写法

- 根层缩进 **28px**；每往深一级缩进 **+16px**；
- 每层画 **1px 竖线**，子行画**横线**接入（列位由 JS 按祖先列计算写入，CSS 只画线样式）；
- 参考实现：`tree.js` 缩进计算与 `style.css` 中 `.tree-level-1 { padding-left: 28px }` 及引导线规则。

**声明：后续任何涉及树状视图的改动必须对齐该几何；本期（规范文档票）不再改树状代码。**

### 反例

- 缩进用非 16px 倍数、或根层不是 28px；
- 引导线用 border-left 逐层堆叠导致线色/列位随主题漂移出第二套数值；
- 在树里新增层级却不画引导线。

## 现状清单（截至本文档落地时 main 分支）

以下是 main 上与该规范不符的现状事实，供后续代码票收敛时对照（本规范票不修改任何代码）：

- 启用/停用入口共 **6 处**，形态各异：
  1. 定时任务卡片徽标按钮「已启用/已停用」（`js/schedules.js`）；
  2. 定时任务弹窗 `checkbox`「启用这个定时任务」（`js/schedules.js`）；
  3. Skill 列表行尾裸 `checkbox`，`title="全局启用/停用"`（`js/skills-drawer.js`）；
  4. MCP 服务行尾裸 `checkbox`，`title="启停"`（`js/mcp-drawer.js`）；
  5. 直属 Agent 列表 `checkbox`+「启用」文字（`js/agent-editor.js`）；
  6. 项目设置 `checkbox`「启用报告功能」（`app.js` 的 `buildReportsToggle`）。
- 下拉单选：`document.createElement("select")` 共 **18 处**（`schedules.js` 10、`system-drawer.js` 3、`agent-editor.js` 2、`add-source-panel.js` / `assistant-editor.js` / `model-source-form.js` 各 1），另有 `mcp-drawer.js` 模板字符串内 2 处原生 select；尚无 `selectField` / `.ui-select`。
- 禁用态补丁：`.session-delete-disabled`、`.agent-option-disabled`、`.btn-danger:disabled`、`tree.js` 内联 `style.cursor`（见第 3 节）。
- 帮助提示：`helpTip` 已在设置等页面使用（`settings.js` 14 处、`agent-editor.js` 7 处等）；`app.js` 0 处，说明性长句仍平铺 `.muted`；图标仍是 ❓ emoji。

## 验收自查（改前端控件前过一遍）

1. 这个交互在本文有对应章节吗？只按「唯一写法」实现。
2. 开关在最右端吗？开关上没有文字吗？
3. 下拉走 `selectField` + `.ui-select` 了吗？没有自绘吧？
4. 禁用元素带 `title` 说原因了吗？没有新增第二个禁用样式入口吧？
5. 文案判据对吗（> 20 字静态解释 → 帮助提示；≤ 20 字动作 → `title`；状态/空态/错误 → 平铺）？
6. 没有引入框架或构建工具吧？