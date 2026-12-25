# config.json 迁 durable 文档 + 环境变量协调规则（设计结论）

- 来源：issue #531（#528 的 follow-up，纯设计票，不含实现代码）
- 状态：结论已冻结，ADR 落地与实现分别由后续文档票 / 实现票承接
- 本文只是设计结论的落档载体，**不改任何运行代码**

## 0. 现状事实（调查结论，代码坐标）

| 事实 | 坐标 |
|---|---|
| `config.json` 位于 `DATA_DIR`，`saveConfig` 写后 `chmod 600`，**每次 `loadConfig()` 现读盘**（async） | `pi-boxd/src/io.mjs`（`configPath`、`loadConfig`/`saveConfig`） |
| 版本迁移链：`ensureConfigMigrated()` 只在 `version !== 4` 时写一次；`normalizeConfig()` 承载 R1–R6 语义规则并显式保留 `modelLimits` / `modelThinkingLevels` | `pi-boxd/src/io.mjs` |
| apiKey 支持 `$VAR` / `${VAR}` 环境变量引用，`resolveApiKey` 在**请求时**查 `process.env`；`apiKeyEnvName` 供前端提示「来自环境变量」；不支持 `!command` | `pi-boxd/src/providers.mjs` |
| **env 优先于文件**的既有先例：`loadMcpOutputConfigSync()` 中 `PI_BOX_MCP_MAX_OUTPUT_BYTES` 存在即完全盖过 `mcp-output.json`（该文件属 #528 迁移范围） | `pi-boxd/src/io.mjs` |
| 备份只做 `session.sqlite` 在线备份（`backups/session-*.sqlite`），**当前不备份 `config.json`**；备份产物未显式 chmod（依赖默认权限） | `pi-boxd/src/backup.mjs` |
| `config.json` 的全部读取路径均为 async（`loadConfig`）；仓库内对配置文件的唯一 `readFileSync` 是 `mcp-output.json`（#528 范围） | grep 核对：`readFileSync` 仅 `io.mjs` mcp-output 一处 |
| 部署侧注入通道：`docker-compose.yml` 的 `environment:`（TZ / PI_BOXD_DATA_DIR / PORT / PI_BOX_AUTH_*）+ `env_file: .env`，卷 `./agent-home:/home/agent` | `docker-compose.yml` |
| durable 文档基础设施已就绪：`defineDocFamily` + `harness.commit`（Agent 定义已迁 sqlite，key 值 + revisions） | `pi-boxd/src/agent-def-store.mjs`、ADR 0014 |

## Q1 结论：手改通道 → **方案 (a) 导入/导出入口，文档为唯一真相源**

三选一的裁决与代价：

- **(a) 保留导入/导出入口（选定）**：`config.json` 降级为「交换格式」。系统设置提供「从文件导入配置」（显式一次性动作，导入前展示将生效的归一化结果摘要）与「导出配置」；文件不再是真相源，启动时**不自动合并**。
- (b) 保留文件为种子、启动时合并（k8s apply 式）——**否决**。`config.json` 没有 last-applied/annotation 机制，无法区分「用户删掉的字段」与「应用还没写过的字段」，必然产生丢失更新或字段僵尸复活；合并语义还需要一套三方合并规则，复杂度与出错面远超收益。
- (c) 取消手改通道，只能走 UI/API——**否决**。`docker-compose` 用户挂载 `./agent-home`，vi + 重启是既有且自然的运维动作；一刀切取消会破坏对外契约承诺（ARCHITECTURE「文件即真相」的历史口径），迁移期用户无路可走。

**(a) 的代价（明示）**：
1. 用户失去「vi 改完重启即生效」的便利，必须走设置页导入；
2. 必须新做导入入口（UI + API + 校验/预览），这是后续实现票的工作量；
3. 需要**漂移检测**兜底：启动时若 `DATA_DIR/config.json`（原文件名）重新出现，不自动导入，只在 UI 与日志提示「检测到未导入的外部配置文件，请在设置页导入或删除」——避免用户以为手改生效了。

## Q2 结论：env 与文档的统一协调规则（规则 E）

**一条可判定规则**：

> **规则 E**：配置项的取值 = env > durable 文档 > 代码默认，**但 env 通道只对「env 注入白名单」内的配置项开放**；白名单之外的配置项一律不读 env（只有 文档 > 默认 两级）。env 生效盖过文档值时，系统必须记一条 WARN 日志，且 UI 对该项显示「来自/被环境变量覆盖」标识（沿用 `apiKeyEnvName` 的提示模式）。

### env 注入白名单（规则 E 第 1 级的适用清单，封闭枚举）

| 配置项 | env 通道 | 形态 | 时效 |
|---|---|---|---|
| `mcp-output.json` 的 `maxOutputBytes` | `PI_BOX_MCP_MAX_OUTPUT_BYTES`（既有先例，规则不变） | 直接覆盖值 | 每次读取现查 env |
| provider `apiKey` | **只允许引用写法** `$VAR` / `${VAR}`（见 Q3；不存在「env 直接覆盖 apiKey 字段」的通道） | 引用解析 | 每次请求现解析（进程 env 不可变 → 换引用目标需重启） |
| provider `baseUrl` | **不允许** env 注入 | — | — |

### 不适用清单（白名单之外，一律不读 env）

`providers` 结构（增删来源）、每个来源的 `name` / `api` / `models`（模型定义）/ `enabledModels`、`defaultModel`、`modelLimits`、`modelThinkingLevels`、`retry.maxRetries`。理由：这些都是**结构性声明数据**，env 无法安全表达（列表/映射无法用标量注入），且现状代码也没有此类通道——规则 E 是把现状口径冻结成契约，不是新增能力。

### 进程级 env（与文档协调无关，单独归类）

以下 `PI_BOX_*` 是**进程级/部署侧配置，从不进任何配置文档**，不参与规则 E（它们没有文档对应物，天然 env-only）：

- 路径/引导类：`PI_BOXD_DATA_DIR`、`PI_BOX_WORKSPACE`、`PI_BOX_META_DIR`、`PI_BOX_MCP_CONFIG`、`PI_BOXD_WEB_DIR`、`PI_BOX_USER_SKILLS_DIR`、`PI_BOX_BUILTIN_SKILLS_DIR`、`PI_BOX_PROJECTS_DIR`、`PI_BOX_SANDBOX_DIR`
- 认证/网络：`PI_BOX_AUTH_USERNAME`、`PI_BOX_AUTH_PASSWORD`、`PI_BOX_PUBLIC_URL`、`PI_BOX_COOKIE_SECURE`、`PORT`、`TZ`
- 资源阈值/超时（模块加载或请求时读，值为进程常量）：`PI_BOX_UPLOAD_MAX_BYTES`、`PI_BOX_CODEMODE_TIMEOUT_MS`、`PI_BOX_REPORTER_TIMEOUT_MS`、`PI_BOX_COMPACT_KEEP_TOKENS`（>0 时生效，否则回落硬编码 8000）、`PI_BOX_ATTACHMENT_MAX_BYTES` / `_MAX_COUNT` / `_MAX_IMAGES`、`PI_BOX_API_COMPRESS_MIN_BYTES`
- 运维/杂项：`PI_BOX_REPORT_RETENTION_DAYS`、`PI_BOX_REPORT_ALLOW_PUBLIC`、`PI_BOX_PROJECT_DELETE_IDLE_MS`、`PI_BOX_STATIC_CACHE_TTL_MS`、`PI_BOX_FAUX_TOKENS_PER_SEC`、`PI_BOX_IMAGE`

### 时效语义（文档化）

- **env 改动必须重启进程才生效**（env 在进程内不可变；`PI_BOX_UPLOAD_MAX_BYTES` 等甚至是模块级常量）。这条要写进用户文档——现状没有任何地方明说。
- **文档改动下一次读取即生效**：迁移后保留「保存即生效」语义（`loadConfig()` 语义不变，只是读 durable 文档而非文件）。
- 冲突告警：规则 E 第 2 级的 WARN + UI 标识是硬要求（可判定：白名单项 env 生效而无提示 = 违反规则 E）。

## Q3 结论：apiKey 存法 → **文档只存引用，明文永不进 sqlite**

- **定论：存引用，不存明文。** durable 文档中 `apiKey` 字段只允许两种值：`$VAR` / `${VAR}` 引用字符串，或空串。明文 literal 在文档写入路径（API/UI/导入）一律拒绝（400 + 明确错误消息「apiKey 必须是环境变量引用」）。
- 依据：现状 `config.json` 不进备份（只备 `session.sqlite`）；一旦明文进 sqlite，**备份会把它带进 `backups/`**，转移面从「一个 0600 文件」扩大到「sqlite + 全部历史备份」。只存引用后，sqlite 与备份中不存在任何明文 key，`backups/` 泄露不含凭据。
- `resolveApiKey` / `apiKeyEnvName` 逻辑**原样保留**（请求时解析引用），文档存的就是引用字面量，与现函数零冲突。
- 安全口径（写入实现的验收项）：
  - `session.sqlite` 权限 0600、`backups/` 目录 0700、备份产物 chmod 0600（现状 `backup.mjs` **没有**对备份产物 chmod，属实现票要补的加固项）；
  - 「导出配置」导出的也是引用，导出文件不含明文，安全；
  - 引用目标 env 未设置时 `resolveApiKey` 返回 `""`（现状语义），设置页必须显示「环境变量 X 未设置」红字提示（用 `apiKeyEnvName` 扩展），不允许静默 401。

## Q4 结论：迁移路径

### 一次性迁移（启动时，幂等）

1. 沿用现有 `ensureConfigMigrated()` 文件层 v4 迁移（先归一化到 v4 结构，R1–R6 规则不变）；
2. 新增一步 `migrateConfigToDoc()`：durable 文档（新 doc family，如 `pibox.app-config`，单文档）为空时，把归一化结果 commit 进文档；文档已有数据则跳过（**文档是唯一真相源**）；
3. 迁移时对明文 apiKey 做**确定性引用改写**：`apiKey: "sk-xxx"` → `apiKey: "$PI_BOX_API_KEY_<PROVIDER_ID 大写，- 换 _>"`，并记 WARN 日志 + 启动后 UI 横幅列出「需要设置的环境变量清单」（**不含值**——值仍在旧文件里，见下一条）；
4. **旧文件处理：留作只读快照**。原文件重命名为 `DATA_DIR/config.json.pre-migration`（保持 0600），**不自动删除**；用户按横幅把明文值设进 `.env` / 容器 env 并确认服务正常后自行删除（UI 提供「删除旧配置快照」按钮）。这同时是明文值的找回通道——改写引用不会丢值。

### 消费面改造（同步读取路径的答案）

- `config.json` 的**全部读取都已是 async**（`loadConfig()`；`model-retry.mjs` 的 `readMaxRetriesFromDisk`、`model-gate-hook.mjs` 的轮询、`model.mjs` 等均是），迁 durable 文档后签名不变、调用方零改动。仓库内配置文件的唯一同步读取是 `loadMcpOutputConfigSync()`（`mcp-output.json`），属 #528 范围，本票不动。
- `saveConfig` / `ensureConfigMigrated` / 漂移检测（Q1 代价 3）在实现票中落地；本票不写实现代码。

## ADR 草案要点（交后续文档票落地为 `docs/adr/0032-*.md`，编号落地时如有冲突顺延）

1. **决策**：`config.json` 迁入 durable 文档（`defineDoc` + commit）；文件降级为导入/导出交换格式，手改不再自动生效。
2. **规则 E**：env > 文档 > 默认，env 仅对白名单（`PI_BOX_MCP_MAX_OUTPUT_BYTES`、apiKey 引用写法）开放；结构性配置禁止 env 注入；env 生效必须 WARN + UI 标识。
3. **apiKey 只存引用**：明文永不进 sqlite/备份；备份产物 0600 加固；引用缺失在 UI 显式告警。
4. **迁移**：启动幂等迁移 + 明文引用改写 + 旧文件留只读快照 `config.json.pre-migration` 不自动删。
5. **后果**：用户失去 vi 手改即生效（需导入入口）；sqlite/备份不再含明文凭据（安全面收窄）；env 改动需重启的语义被显式文档化。