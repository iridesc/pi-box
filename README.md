# pi-box：持久化多 Agent 管理台

`pi-boxd` 基于 `pi-durable` 提供按项目隔离的持久会话、后台Agent、MCP、项目级定时任务和 Web 管理台。会话、任务、模型配置与 Agent 配置在容器重启后恢复。

## 架构

- `/workspace`：用户项目、项目 Agent、全局 Agent 与项目定时任务配置。
- `/home/agent/.pi-boxd`：Durable SQLite、模型配置和应用偏好。
- `/home/agent/.pi/agent`：MCP 配置、用户 Skills 与相关运行数据。
- 项目定时任务由 pi-boxd 内置调度器发现，并作为 Durable submission 提交给项目助理；不依赖 Linux cron 或 crontab。

```text
pi-box/
├── Dockerfile
├── docker-compose.yml
├── entrypoint.sh
├── pi-boxd/                 # Durable 守护进程、HTTP API 与 Web 管理台
├── workspace/               # 宿主机持久化项目目录
└── agent-home/              # 宿主机持久化应用 HOME
```

## 启动

```bash
cp .env.example .env
podman compose up -d --build
```

打开 <http://127.0.0.1:8790>，在系统设置中配置模型厂商、模型、API Key、MCP 与全局 Agent。

## 隔离实例（开发验证）

想不起一个不碰现有实例（生产数据目录与 8790 端口）的 pi-box 做端到端验证时，用受支持的入口：

```bash
node scripts/dev-sandbox.mjs              # 自动挑空闲端口
node scripts/dev-sandbox.mjs --port 8912 # 指定端口
node scripts/dev-sandbox.mjs --copy-config <config.json 路径>  # 可选：复制模型配置进沙箱（真调模型时用）
```

它做的事：

- 建一个临时沙箱目录（缺省 `/tmp/pi-box-dev-sandboxes/<scope>`，可用 `PI_BOX_DEV_SANDBOX_ROOT` 覆盖），数据目录、工作区、元项目、MCP 配置（空配置）、skills 目录全部指向沙箱内，平台内部认证凭据不进入实例环境；
- 启动时输出实例地址、数据目录、工作区与日志文件路径，并断言实例数据目录 ≠ 平台数据目录（不同就直接拒绝启动）；
- 退出即清理：Ctrl-C / SIGTERM / 实例崩溃都会删掉沙箱目录（含日志），端口随进程退出释放。只有脚本本身被 `SIGKILL` 强杀才可能残留，手动 `rm -rf` 沙箱根即可。

**隔离环境与平台的「子进程环境隔离」机制（`pi-boxd/src/runtime-guard.mjs`，票 #72）同源**：脚本不自己罗列任何 `PI_BOX_*` 变量，而是直接调用平台模块的 `ensureSandbox()` / `sandboxEnv()` / `releaseSandbox()`——平台变量清单以后增删，这里自动跟上。

本命令替代此前手工拼环境变量的做法（`PORT=89xx PI_BOXD_DATA_DIR=/tmp/<临时目录> node src/index.mjs`）：手工拼法漏一个变量就会撞上生产会话库（2026-12-17 事故成因，见 `docs/adr/0009-platform-data-directory-access-policy.md`），不要再用。

## MCP 与外部服务

pi-box 只负责 MCP 客户端的连接与工具注入，**不内置任何具体 MCP 服务**。想在助理或 Agent 上使用某个外部服务时：

1. 单独部署那个服务（它自己有部署方式，pi-box 不管）
2. 在「系统设置 → MCP」里加一条记录，`command`（stdio）或 `url`（Streamable HTTP）二选一
3. 在助理 / Agent 的 `.md` frontmatter 里写 `mcps: [<server 名>]`

```json
{
  "mcpServers": {
    "my-service": {
      "url": "http://my-service:8788/mcp",
      "headers": { "Authorization": "Bearer <token>" },
      "description": "给模型看的一句话说明",
      "timeout": 60
    }
  }
}
```

`url` 走 Streamable HTTP，可带 `headers`（鉴权用）；`command` + `args` 走 stdio 子进程。两种都支持 `enabled: false` 临时停用。

> 早期版本把 [msg-hub](https://github.com/iridesc/msg-hub) 消息渠道服务打进镜像并默认写入 `mcp.json`。现已拆出：pi-box 不依赖它，也不再自动写默认配置。要用就按上面三步自己接。

## 模型配置（来源与模型）

模型配置只有两层概念：**来源**（provider）与**模型**（model）。端点不是独立一层，它只是来源的一个属性（Base URL）。

- **内置来源**：OpenAI / DeepSeek / Anthropic / Gemini / Groq / OpenRouter / Mistral / xAI / Moonshot / MiniMax 等。模型目录来自官方 SDK，只需填 API Key（可选 Base URL 覆盖），并勾选要启用的模型。
- **自建来源**：本地推理服务或兼容网关（Ollama / vLLM / SGLang / 自建代理）。自己填 Base URL、协议（OpenAI 兼容或 Anthropic 兼容）、模型 ID，以及每个模型的能力（推理 / 图片输入 / 上下文 / 输出上限）。
- 两者在同一个命名空间里，来源 ID 全局唯一（小写字母开头）。内置 ID 表示「修改该内置来源」，非内置 ID 表示「新增来源」。
- 设置面板左侧是来源树（来源 → 模型），右侧是详情；**默认模型只有一个入口**（面板顶部的下拉），Agent 未指定模型时用它。
- 助理 / Agent 的 frontmatter 用 `model` 字段指定模型，只支持精确写法：`provider/modelId`，例如 `model: anthropic/claude-sonnet-4-5`；不支持只写 modelId 的简写。
- 未指定、格式不对或解析不到可用模型时回退到默认模型；所有来源会同时加载，互不影响。管理台中每个Agent 的配置弹窗（基本信息 → 模型）可直接选择。

配置持久化到 `agent-home/.pi-boxd/config.json`（`version: 4`）。旧版 `version: 3`（`providers` + `custom` 两段）会自动迁移：两段合并成一个 `providers` map，同 ID 同时存在于两段时以自建来源的定义为主，旧版端点级能力下沉为模型级初值。API Key 支持 `$ENV_NAME` 引用环境变量（容器里放密钥更安全）。

管理台采用四栏布局：第一栏选择项目、助理或 Agent，第二栏展示该角色的全部会话及实时状态，第三栏展示当前会话内容，第四栏只展示当前会话及其派生子会话的 Durable 任务图。运行状态属于具体会话，同一个 Agent 可以同时拥有多个会话。

生产环境推荐只拉取已发布镜像，并删除 Compose 中的 `build: .`：

```yaml
services:
  pi:
    image: irid/pi-box:latest
    container_name: pi-box
    restart: unless-stopped
    volumes:
      - ./workspace:/workspace
      - ./agent-home:/home/agent
```

## 大图处理（切块与缩放）

`read` 读到的图、输入框里贴的图，走的是同一条管线（`prepareImageBlocks`）。**只看宽高比选路**：

| 宽高比（长边/短边） | 做法 |
|---|---|
| **> 1.85**（长条图） | 切成**正方形块**，相邻块重叠 15%（块起点步长 = 块边长 × 0.85），末行末列贴边裁剪 |
| **≤ 1.85**（形状正常） | 不切，整图等比缩放 |

两条路最后的缩放都只有一个原则：**等比缩放到长边 = 边长阈值**（只缩不放）。

| 参数 | 默认 | 说明 |
|---|---|---|
| 边长阈值 | **1568** | 系统设置 → 偏好 → 图片边长。也是切块时正方形块的边长（源像素），所以切完不用再缩 |
| 切块重叠 | **15%** | 系统设置 → 偏好 → 切块重叠。保证跨界的文字在两块里都完整 |

边长阈值 1568 的来历：Anthropic 协议的图片接口会把长边缩到 1568，提前缩到同一尺寸就是「交付即最终」，服务端不会再缩一次。

例：1280×9533（比例 7.45）→ 1 列 × 7 行共 7 块，每块 1280×1568，**不损失分辨率**；3916×7008（比例 1.79）→ 不切，缩成 875×1568。

## 品牌（标签页标题与图标）

系统设置 → 系统 → 🏷 品牌可自定义浏览器标签页的外观，全局单份（所有访客一致），页面左上角的品牌名固定为 `pi-box`：

- **页面标题**：写入 `<title>`，最长 120 字符，留空回退默认 `pi-box · 多 Agent 平台`。
- **图标**：三种模式——默认（内置 `favicon.svg`）/ Emoji（任意一个 emoji，前端内联成 SVG data URL）/ 上传图片（png、jpeg、webp、svg、ico，≤ 512KB）。

持久化与接口：

- 偏好存 `agent-home/.pi-boxd/prefs.json` 的 `appTitle` / `appIcon` 字段；上传的图标落在 `agent-home/.pi-boxd/branding/icon.<ext>`（随 `agent-home` 一起持久化）。
- `POST /api/branding/icon`（`{ dataUrl }`）上传、`DELETE /api/branding/icon` 恢复默认、`GET /api/branding/icon` 读取（未上传时回退内置 SVG）。上传的 SVG 以 `Content-Security-Policy: sandbox` + `nosniff` 提供，避免被直接打开时执行脚本。
- 标题与图标在页面启动时由 `/api/prefs` 应用，保存后立即生效，无需刷新。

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

**强制子会话模式（`spawnSession`，文件级）**：发起派发的一方（项目助理的 `assistant.md` 或某个上级 Agent 的 `.md`）可以在 frontmatter 里写 `spawnSession: reuse` 或 `spawnSession: new`，强制由它发出的每次 `spawn` 用哪种会话模式：

- 强制模式优先于调用时传的 `session` 参数；冲突时工具直接报错并指出应改用的模式（不改写调用方意图、不创建会话）。
- 调用没声明 `session` 时按强制模式执行；没配置 `spawnSession` 时按现状回落（沿用当前会话，没有就新建）。
- 只是文件级配置（界面上没有选择器）；在页面上改其它字段不会把它冲掉。

**遗传提示词（`heredity`，文件级）**：项目助理的 `assistant.md` 与每层 Agent 的 `.md` 都可以在 frontmatter 里写 `heredity: [约定A, 约定B]` 声明一组约定短句（手写裸数组也能解析；保存时逐项校验，空项/非字符串报错）：

- 注入顺序（外 → 内）：系统 → 项目助理（项目根）→ 祖先链 → 自己；越靠内越贴近当前任务，自己这一层会标注「（你自己这一层）」。
- 作用域：只向下。一条条目只出现在「自己 + 自己的后代」的会话里，兄弟分支与祖先看不到；助理会话只注入系统 → 项目助理两层。
- 系统级配置独立于项目，存在平台数据目录的 `heredity.json`（JSON 字符串数组，校验规则与 Agent 定义一致）。
- 容错：某层定义缺失/读不到就跳过该层；所有层都为空时不渲染注入段、不占上下文。在页面上改其它字段不会把它冲掉。

术语与决策见 `GLOSSARY.md`「遗传提示词」和 `docs/adr/0011-heredity-chain-along-agent-tree.md`。

**Agent 层级由目录结构决定**：项目助理是第一层，某个 Agent 的直属 Agent 放在与它同名的子目录里（`.pi/agents/<上级>/<name>.md`）。Agent 的身份是它相对于助理根的**路径**而不是名字，所以同名 Agent 在不同路径下互不覆盖。第一层平铺文件天然就是助理的直属 Agent，存量定义无需搬家即可继续工作。详见 `docs/adr/0001-agent-hierarchy-from-directory-layout.md`。

**直属 Agent 在哪里管理**：项目设置只管项目级属性（名称 / 删除 / 定时任务）；直属 Agent 在**角色自己的配置弹窗**里管——项目助理的弹窗管项目根层 Agent 与全局 Agent 授权，每个项目 Agent 的弹窗管它的直属 Agent。删除也由上级发起（Agent 自身弹窗底部没有删除按钮）；全局 Agent 的删除仍在系统设置 → 全局 Agents。上级在界面上是只读的：新建时由入口决定、编辑时沿用现有上级，移动能力暂不在界面暴露。

删除项目时，目录会先移动到 `/workspace/.pi-box-trash`，便于人工恢复。

## 项目文件浏览

左栏每个项目下多了一行「📄 文件」：点进去后**第二栏变成文件树**，**第四栏（原任务图位置）变成预览区**，第三栏对话暂时让位（文件模式下四栏压成三栏）。移动端在「会话」与「预览」两个页签之间切换。

- **浏览**：点文件夹行或箭头展开/收起；目录默认折叠，展开时才按需请求。单个目录最多返回 3000 条（`node_modules` 这类巨型目录不会打爆页面），超出会提示。
- **预览**：文本/代码带行号并用 highlight.js 高亮；Markdown 默认渲染，可切「源码」；图片、PDF、音视频直接内联；二进制只显示大小和下载入口。文本最多读 1MB，超出会在顶部标注「已截断」。
- **下载**：预览头部 `⬇ 下载` 与文件行悬浮 `⬇`，走 `Content-Disposition: attachment`；同一接口支持 `Range`，视频可拖动进度。
- **上传**：文件树面板头 `⬆ 上传`（支持多选），落到树顶上「上传目录」显示的那个目录（点开某个文件夹即切换）。同名文件返回 409，确认后覆盖；写入用隐藏临时文件 + `rename`，失败不会留下半截文件。

安全边界：

- 路径一律是项目内相对路径，`..` 与绝对路径直接拒绝，解析后还会用 `realpath` 校验；符号链接指到项目外一律 400。
- 原文件默认按附件下发，只有图片 / 音频 / 视频 / PDF 允许 inline；SVG inline 时附加 `Content-Security-Policy: sandbox`，并且所有响应都带 `X-Content-Type-Options: nosniff`，HTML 不会被当作页面渲染。
- 上传文件名只取 basename 并去掉控制字符；单文件默认上限 200MB（`PI_BOX_UPLOAD_MAX_BYTES` 可调）。
- 元项目（`meta`）同样可浏览，根目录是 `~/.pi/agent/meta`。

接口（精确路径匹配，参数只能走 query）：

| 接口 | 说明 |
|---|---|
| `GET /api/files/list?project=&path=` | 目录条目（目录优先，含大小与 mtime） |
| `GET /api/files/read?project=&path=` | 预览内容：`text` / `binary` / `media`，带截断标记 |
| `GET /api/files/raw?project=&path=&download=1` | 原文件流（支持 `Range`，`download=1` 强制附件） |
| `POST /api/files/upload?project=&dir=&name=&overwrite=1` | 裸流上传（请求体就是文件内容，不走 base64/multipart） |

代码高亮用的是内置的 highlight.js common 构建（`pi-boxd/web/vendor/hljs/`，离线可用、不依赖 CDN），升级方式见同目录 `VERSION.txt`。

## 元项目（pi-box-expert）

pi-box 启动时会在 `agent-home/.pi/agent/meta/` 下安装一个**身份特殊的内置项目**，代号 `pi-box-expert`。它不是用户创建的业务项目，而是平台级的“管理员项目”，在左侧项目列表中始终排在最前面，标记为 🔧。

### 与业务项目的区别

| 维度 | 业务项目 | 元项目 |
|---|---|---|
| 位置 | `/workspace/<name>/` | `/home/agent/.pi/agent/meta/` |
| 创建方式 | UI “+ 新建项目” | 镜像内置，首启自动安装 |
| 项目助理提示词 | 业务定位、可改 | 写死为管理员身份，UI 不可编辑 |
| 助理文件权限 | 可改 | `chmod 444`、API 拒绝改写 |
| Agent | 项目级 + 全局 | 独立库 `meta/agents/*.md`，业务项目助理看不到 |
| Agent 创建 | UI / API 可创建 | 宿主机直接 `write` `.md` |
| 面向客户 | 交互主题 | 平台管理 |
| `name === "meta"` | 拒绝 | 占位名 |

### 元项目助理的工具（固定，不可关闭）

元项目助理的 `read / write / edit / bash` 是**平台强制项**：文件 `chmod 444` 只防误改，宿主机仍能改写，界面也不允许改写它，所以运行时由后端强制合并一次——文件被清空或改坏也补得回来。界面上这四项显示 🔒 必需且不可取消，元项目助理的编辑器整体只读。

因此它提示词里描述的「查源码 / 调后端 API / 改项目配置」是真能用的。

### 元项目能做什么

- **读**：所有业务项目的源码、`.pi/assistant.md`、`.pi/agents/*.md`、`.pi/schedules.json`、项目任意文件；业务项目助理的 Durable 会话（只读 snapshot）。
- **读写**：业务项目的助理提示词、Agent 定义、定时任务；全局 `config.json` / `prefs.json` / `mcp.json`；自己目录下的直属 Agent。
- **不能做**：给业务项目助理的会话发消息 / reset / abort；调用 `/api/schedules/run` 触发业务项目的 schedule；删除自己目录下的预置 Agent。

### 怎么使用

1. 启动后在左侧项目列表最上面看到 🔧 `meta（元项目）`。
2. 点开它，与 `pi-box-expert` 助理对话；典型问题：
   - “帮我看看 /workspace 下所有项目状态怎么样”
   - “优化 `test` 项目的助理提示词”
   - “为 `travel` 加一个每天 9 点总结昨日日志的定时任务”
   - “在全局 Agent 库新建一个 `code-reviewer`”
3. 元项目助理会调 `bash` + 后端 API 读写文件与配置，操作透明可追。

### 怎么修改元项目助理提示词

只允许在宿主机手动改，首启后 file 已是只读（`chmod 444`）。需要更新时：

```bash
chmod 644 agent-home/.pi/agent/meta/assistant.md
# 编辑后
chmod 444 agent-home/.pi/agent/meta/assistant.md
```

或者重新部署 image（从 `pi-boxd/seed/meta/assistant.md` 拉取新版；仅在本地不存在时复制）：

```bash
rm agent-home/.pi/agent/meta/assistant.md
podman compose restart
```

> 镜像里的 seed 更新后，实际文件不会自动跟着变（避免覆盖你手工改过的提示词）。容器启动时若发现两者不一致，会在日志里打一行提示；**确认要用新版 seed 时**（同步会覆盖手工修改，先 diff 一下）在宿主机执行：

```bash
cp pi-boxd/seed/meta/assistant.md agent-home/.pi/agent/meta/assistant.md
chmod 444 agent-home/.pi/agent/meta/assistant.md
podman compose restart
```

### 元项目 Agent 怎么加

```bash
cat > agent-home/.pi/agent/meta/agents/<name>.md <<'EOF'
---
locked: true        # 预置 agent 一般加锁，防止被误删（依然可通过 tools:[] 软停用）
---

你是 <role> ... 提示词 ...
EOF
chmod 444 agent-home/.pi/agent/meta/agents/<name>.md
podman compose restart
```

`locked: true` 只能宿主机改；被锁定的 Agent 在 UI 中显示 🔒、不能编辑、不能删除、不能通过 API 改写。“软停用”只需将其 frontmatter `tools:` 改为空数组 `[]`，助理仍然在但Agent 不会被 spawn。

## Skill 管理

Skill 是「按需加载的专项说明」：系统提示词里只登记名字、描述和文件路径，模型判断任务匹配时才用 `read` 读取正文，不会一直占满上下文。

### 技能库（文件只有一份）

```text
/opt/pi-box/skills/<name>/SKILL.md          # 内置（只读，镜像自带）
/home/agent/.pi/agent/skills/<name>/SKILL.md # 用户库（界面上的「上传」落在这里）
<项目>/.pi/skills/<name>/SKILL.md           # 项目私有（同名覆盖用户/内置）
```

Skill 目录可以带 `scripts/`、`references/` 等附属文件，正文里的相对路径按 SKILL.md 所在目录解析。

### 谁在用哪些 Skill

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

### read 是硬依赖

Skill 正文靠 `read` 工具加载，因此配置了 skill 就必须启用 `read`：界面勾选 skill 时会自动勾上并锁定 `read`，后端保存时也会校验（`tools` 未配置时视为继承默认工具集，天然含 `read`，不报错）。

### 注入机制

Skill 由独立的 Durable 扩展 `pi-box-skills` 的 prompt section 注入，**每次请求现算**：改 frontmatter、改全局开关、重新上传，下一轮对话立即生效，不需要重启，也不需要同步已有会话（包括已 spawn 的直属 Agent 和定时任务的隔离会话）。Agent 会话创建时只移除 `pi-box` 主扩展（隔离定时任务等主会话能力），不影响 skill 注入。

### 上传与管理

在「系统设置 → Skills」上传单个 `SKILL.md`（可附选整个目录一并上传 `scripts/`、`references/` 等文本文件）。也可以直接调 API：

```bash
curl -s -X POST http://127.0.0.1:8790/api/skills/upload \
  -H 'Content-Type: application/json' \
  -d '{"name":"pdf-tools","content":"---\nname: pdf-tools\ndescription: 从 PDF 提取文本与表格。\n---\n\n正文"}'
```

名称须符合 Agent Skills 规范（小写字母/数字/连字符，≤64 字符），`description` 必填（≤1024 字符），且 frontmatter 的 `name` 必须与目录名一致。

> ⚠️ Skill 可以指示模型执行脚本，上传等同于授予在本容器内执行的权限；请只安装可信来源。

## 项目定时任务

定时任务在项目设置页面配置。支持每隔一段时间、每天、工作日、每周、每月以及指定时间仅运行一次，也可以手动立即运行。

每个任务由两个可选阶段组成，因此分三类：

| 类型 | 配置 | 行为 |
|---|---|---|
| 纯命令 | `command` | 到点直接 `bash -c` 执行，**不创建会话、不消耗 token** |
| 纯模型 | `llm` | 把提示词交给指定角色执行，产生会话 |
| 命令 + 模型 | 两者 | 先跑命令，再把输出（`{{stdout}}` / `{{exitCode}}` / `{{logPath}}` / `{{durationMs}}`）交给模型出结论 |

- 命令段可配 `timeoutSec`（默认 900）与 `concurrency`（`skip` 重叠跳过 / `queue` 允许并行），由 `bash -c` 在项目目录执行，环境变量沿用容器全局配置。
- 模型段可配 `agent`（`assistant` 或 `agent:<项目内Agent>`）、`session`（`ephemeral` 每次新建 / `persistent` 沿用会话）、`onCommandFailure`（命令失败时是否继续交给模型）与 `reportTo`（`none` / `main`）。
- 每次运行都是一个 Durable 任务（`pibox.schedule.command` + 子任务 `pibox.schedule.llm`），带 `abandonOnRestart`：进程重启时中断而不重跑，避免重复执行有副作用的命令。
- 运行日志：`<项目>/.pi/schedule-logs/<任务 id>/<YYYYmmdd-HHMMSS>.log`（含命令输出与模型回答，`latest.log` 指向最近一次），单次输出上限可配（默认 20 MB）。
- 任务定义与最近运行记录保存在 `<项目>/.pi/schedules.json`，Durable 执行状态与完整会话历史保存在 SQLite 中。没有 `command` / `llm` 字段的旧任务（只有 `prompt`）继续按「纯模型」执行，以保持兼容。

## 数据清理

设置 → 🧹 数据清理，集中管理日志与数据库的保留策略（配置存在 `agent-home/.pi-boxd/cleanup.json`）。

| 项 | 默认 | 说明 |
|---|---|---|
| 日志默认保留天数 | 7 | 单个任务可用 `log.retentionDays` 覆盖；`0` = 不删除 |
| 单次输出上限 | 20 MB | 命令输出超过后截断，避免单任务擑爆磁盘 |
| 自动清理日志 | 开 | 每 6 小时检查一次，在线删文件，**不中断服务** |
| 任务/会话保留天数 | 90 | 删除早于该天数的已结束任务及其独立会话、消息、文档 |
| 清理后压缩（VACUUM） | 开 | 需要约等于库大小的临时磁盘空间；不够或失败会如实报告并跳过 |
| 自动清理数据库 | 开 | 每天到点执行，**仅在确认没有任务运行时**才动手 |
| 自动清理时间 | 03:30 | 容器时区 |
| 运行记录条数 | 300 | 每个任务在 `schedules.json` 里保留的最近运行记录数 |

两类清理的风险等级不同：

- **日志清理**是纯文件删除，运行中可以随时执行。
- **数据库清理**必须先把 Harness（及其 SQLite 连接）关掉，因为 `VACUUM` 需要独占写锁，而且 pi-durable 在内存里缓存了文档与上下文。因此点「立即清理并压缩」会走一个短维护窗口：停调度 → 中断运行中的任务 → 关 Harness → 删数据 + VACUUM → 重建 Harness（实测约 15–30 ms，有运行中任务时更长）。窗口内其它接口返回 503。

安全边界：只删「已结束且超过保留期」的任务，以及它们拥有的独立会话（项目主会话的 `owner_task_id` 为空，永远不会被选中）；`record_ids`（ID 分配表）不动。


## 持久化与备份

生产环境只需备份：

```text
workspace/
agent-home/
```

备份 `agent-home/.pi-boxd/session.sqlite*` 时应先停止容器，确保 SQLite 主文件、WAL 和 SHM 一致。

`agent-home` 可能包含模型 API Key、MCP Token 和聊天记录，应限制宿主机访问权限，不要提交到 Git。

## 常用命令

```bash
podman compose up -d
podman compose logs -f pi
podman compose restart pi
podman compose down
```

## 环境变量

- `TZ`：容器时区，默认 `Asia/Shanghai`。
- `PI_BOXD_DATA_DIR`：Durable 数据目录；镜像默认 `/home/agent/.pi-boxd`。
- `PI_BOX_USER_SKILLS_DIR`：用户 Skill 库；默认 `~/.pi/agent/skills`。
- `PI_BOX_BUILTIN_SKILLS_DIR`：内置 Skill 库；默认 `/opt/pi-box/skills`。
- `PI_BOX_UPLOAD_MAX_BYTES`：项目文件上传的单文件上限；默认 200MB。
- `PORT`：HTTP 监听端口；镜像默认 `8790`。
- `PI_BOX_AUTH_USERNAME` / `PI_BOX_AUTH_PASSWORD`：应用层 HTTP Basic Auth；密码为空时禁用认证。

## 安全建议

- 管理台只绑定到 `127.0.0.1`，通过 Caddy/Nginx 提供 HTTPS。
- 为 `.env`、模型配置、MCP 配置和 SQLite 数据库设置严格权限。
- 不要把 `agent-home` 或项目敏感文件提交到 Git。
- 定期检查 `.pi-box-trash` 并按恢复策略清理。
