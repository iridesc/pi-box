# 模型配置（来源与模型）

> 本文解决什么问题：如何配置模型来源、模型与 API Key，让 Agent 能真正对话。适合需要在管理台里配置模型的使用者阅读。

模型配置只有两层概念：**来源**（provider）与**模型**（model）。端点不是独立一层，它只是来源的一个属性（Base URL）。

- **内置来源**：OpenAI / DeepSeek / Anthropic / Gemini / Groq / OpenRouter / Mistral / xAI / Moonshot / MiniMax 等。模型目录来自官方 SDK，只需填 API Key（可选 Base URL 覆盖），并勾选要启用的模型。
- **自建来源**：本地推理服务或兼容网关（Ollama / vLLM / SGLang / 自建代理）。自己填 Base URL、协议（OpenAI 兼容或 Anthropic 兼容）、模型 ID，以及每个模型的能力（推理 / 图片输入 / 上下文 / 输出上限）。
- 两者在同一个命名空间里，来源 ID 全局唯一（小写字母开头）。内置 ID 表示「修改该内置来源」，非内置 ID 表示「新增来源」。
- 设置面板左侧是来源树（来源 → 模型），右侧是详情；**默认模型只有一个入口**（面板顶部的下拉），Agent 未指定模型时用它。
- 助理 / Agent 的 frontmatter 用 `model` 字段指定模型，只支持精确写法：`provider/modelId`，例如 `model: anthropic/claude-sonnet-4-5`；不支持只写 modelId 的简写。
- 未指定、格式不对或解析不到可用模型时回退到默认模型；所有来源会同时加载，互不影响。管理台中每个Agent 的配置弹窗（基本信息 → 模型）可直接选择。

配置持久化到 `agent-home/.pi-boxd/config.json`（`version: 4`）。旧版 `version: 3`（`providers` + `custom` 两段）会自动迁移：两段合并成一个 `providers` map，同 ID 同时存在于两段时以自建来源的定义为主，旧版端点级能力下沉为模型级初值。API Key 支持 `$ENV_NAME` 引用环境变量（容器里放密钥更安全）。

管理台采用三栏布局：第一栏选择项目、助理或 Agent，第二栏展示该角色的全部会话及实时状态，第三栏展示当前会话内容。运行状态属于具体会话，同一个 Agent 可以同时拥有多个会话；在项目文件浏览模式下由预览区取代会话内容（见 [项目文件浏览](./file-browser.md)）。

## 生产部署：只拉取已发布镜像

生产环境推荐只拉取已发布镜像，并删除 Compose 中的 `build: .`：

```yaml
services:
  pi:
    image: ghcr.io/iridesc/pi-box:latest
    container_name: pi-box
    restart: unless-stopped
    volumes:
      - ./workspace:/workspace
      - ./agent-home:/home/agent
```

延伸阅读：[环境变量](./operations.md#环境变量)、[安全建议](./operations.md#安全建议)。