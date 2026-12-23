# 代码风格判据（CODE-STYLE）

> 本文是 pi-box 仓库的**语言无关、可判定**代码风格判据，把 `straight-code-flavor` 技能的核心哲学翻译为 pi-box 适用的口径，作为 developer 与 verifier 的共同基线。引用格式：`CODE-STYLE:<条款编号>`（如 `CODE-STYLE:CS-5`）。

## pi-box 适用性说明

`straight-code-flavor` 原则库的原文以 **Python** 为例（如严格整型/布尔校验函数、装饰器式重试、Python 专有的字符串格式化与调试插值语法），这些是语言特有的工具与语法，**不直接适用于本仓库**。本仓库是 **Node ESM（后端 `pi-boxd/`）+ 浏览器原生 JS（前端 `pi-boxd/web/`）**，因此本文：

- **只采纳其哲学**：确定性、显式原则、零冗余，以及分层、异常、极简、表达等执行准则；
- **改写为语言无关条款**：每条判据给出「何时产生作用」的判定场景与 JS/ESM 示例，不出现 Python 专有语法；
- 原文中的语言级工具（严格校验库、装饰器式重试、专用字符串格式化）在本文中被替换为等价的 JS 口径（如 `Number.isSafeInteger` 显式校验、显式异步重试循环、模板字符串）。

## 核心思想

1. **确定性**：行为必须基于观测（事实），而非直觉（猜测）。不能证明某行代码在某种输入下一定有意义，它就不该存在。
2. **显式原则**：宁可报错，也不做隐式兜底或静默转换。系统状态的偏移往往始于"为了安全"的隐式处理。
3. **零冗余**：不产生行为的代码、不被消费的字段、不改变状态的赋值，都是系统噪音，必须剔除。

以下判据编号 CS-1 ~ CS-13，每条包含：**判据**（规则本身）、**何时产生作用**（什么输入/场景让它可判定）、**示例**（JS/ESM）。

---

## CS-1 确定性

**判据**：任何一行为，必须能指出它对应的外部事实（下游接口的真实返回、观测到的格式、明确的契约）；指不出来的行为是猜的，删掉或先观测再写。

**何时产生作用**：写任何与外部系统交互的代码时——解析响应、拼请求、处理错误分支。典型触发输入：你正准备写一个"下游大概会……"的分支。

**示例**：

```js
// ✗ 猜的：「下游一般会返回 data.list」——没观测过就写了解包
const items = res.data.list ?? [];

// ✓ 观测过：抓包确认响应体顶层就是数组
const items = res.items;
if (!Array.isArray(res.items)) {
  throw new Error(`上游响应格式不符：期望数组，实际 ${typeof res.items}`);
}
```

## CS-2 分层边界：入口层严格校验

**判据**：API 参数、配置读取、外部输入等边界处，**严格校验、拒绝即报错**，不做隐式类型转换、不用默认值静默吞掉非法输入；非法值在发起任何业务逻辑之前被拒绝。

**何时产生作用**：每个信任边界（HTTP 路由参数、`JSON.parse` 结果、环境变量、第三方 SDK 返回值）上出现"要不要容错一下"的念头时。触发输入：类型不符、缺字段、越界数值的请求。

**示例**：

```js
// ✗ 隐式兜底：NaN 会一路流进下游
const page = Number(req.query.page) || 1;

// ✓ 严格校验，入口直接拒绝
function strictPage(raw) {
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1) {
    throw new TypeError(`page 必须为正整数，收到：${String(raw)}`);
  }
  return n;
}
```

## CS-3 分层边界：逻辑层是事实对象（SSOT、无派生值、无副作用）

**判据**：逻辑层（领域模型、核心算法、状态存储）只存**原始事实**，一个信息只存一份（SSOT）；**不存展示派生值**（拼接、格式化、截断后的副本）；逻辑层函数**不产生副作用**（不发网络请求、不写盘、不弹提示）。派生值一律在适配层按需生成。

**何时产生作用**：设计任何"存什么"的结构时。触发输入：你正准备把一个格式化后的字符串、或一个"算出来就不变"的值存进事实对象；或准备在纯计算函数里发一个请求"顺手确认一下"。

**示例**：

```js
// ✗ 事实对象里存派生值：原始 url 变了，display 就撒谎
const record = { finalUrl: url, displayUrl: shorten(url) };

// ✓ 事实对象只存事实，展示在适配层生成
const record = { finalUrl: url };
// 适配层：
const displayUrl = shorten(record.finalUrl);
```

## CS-4 分层边界：适配层行为等价

**判据**：重写/替换旧实现、调用第三方 SDK 时，**先建立可差分的基线**（记录旧行为的字段、顺序、错误类型），再写新实现；实现完成后逐条对比。同时明确区分下游依赖的"契约行为"（怪但必须保留）与"历史 Bug"（该修正），不许把两者混着"顺手改"。

**何时产生作用**：任何重构、迁移、换 SDK 的 PR。触发输入：diff 里出现"行为不变"的声称，但拿不出差分证据。

**示例**：重构前先落基线，再对拍：

```js
// 基线：把旧实现对同一批输入的输出快照下来（字段、顺序、抛错类型）
const baseline = inputs.map((x) => captureResult(legacyParse, x));
// 新实现逐条差分，差异必须是「已知契约差异」清单里的一条
for (const [i, x] of inputs.entries()) {
  assertEquivalent(baseline[i], captureResult(newParse, x), KNOWN_DIFFS);
}
```

## CS-5 异常分级

**判据**：失败必须分三级处理，级别由**失败的性质**决定，不由"哪个 catch 顺手"决定：

1. **非法输入** → 入口抛出（配合 CS-2），不进入业务逻辑；
2. **单条可降级失败**（批处理中某一条坏了，其余仍可完成）→ 记录该条错误并跳过，返回其余结果；
3. **整体不可恢复**（依赖挂了、状态被破坏）→ 向上抛，让整个任务失败，**不许返回空结果掩盖 Bug**。

另：不要为了"安全"把参数取值包进 `try`——这会让错误块因变量未定义抛出次生异常，掩盖真实原因。

**何时产生作用**：写任何 `try/catch` 时。触发输入：你正准备写一个 `return []` 或 `return null` 的 catch 分支——先问它属于哪一级。

**示例**：

```js
// ✗ 整体失败被静默成空结果，上层以为「今天没有任务」
try {
  return await db.queryTasks();
} catch (err) {
  return [];
}

// ✓ 整体不可恢复：向上抛
const tasks = await db.queryTasks();

// ✓ 单条可降级：逐条记录，不影响同批其他项
const results = [];
for (const item of batch) {
  try {
    results.push(await processOne(item));
  } catch (err) {
    log.warn({ item: item.id, err }, '单条处理失败，跳过');
  }
}
```

## CS-6 收尾强制 finally

**判据**：所有**必须执行**的动作（状态回传、锁释放、临时文件清理、连接关闭）必须放在 `finally`。`catch` 只能救"动作执行了但失败"，救不了"根本没走到动作"——只要存在提前 `return`/`throw` 的路径，收尾就必须在 `finally`。

**何时产生作用**：代码里存在 acquire/release、lock/unlock、open/close 配对，且函数有多个出口时。触发输入：函数体中间出现 `return` 或 `throw`，而它后面还有清理动作。

**示例**：

```js
// ✓ 校验失败提前 throw 时，release 仍会执行
await acquireLock(taskId);
try {
  return await runDurable(taskId);
} finally {
  await releaseLock(taskId);
}
```

## CS-7 静默 catch 判据

**判据**：空 `catch`（或 catch 后直接返回空值且不记录）默认视为 Bug，必须给出以下三者之一才可保留：

1. 注释 + 代码共同证明「此失败在本场景下是预期内的正常分支」，且写明防的是什么；
2. 降级路径**记录了原始错误**（含上下文，供事后排查），符合 CS-5 第 2 级；
3. 把错误重新包装后向上抛（`throw new Error(..., { cause: err })`），符合 CS-5 第 3 级。

裸捕获（`catch (err) {}` 或过宽捕获后静默返回默认值）一律不可保留——它会吞掉本应暴露的 Bug。

**何时产生作用**：review 时看到 `catch` 块内没有 `throw`、没有日志、没有注释。触发输入：catch 到的错误类型是"程序 Bug"（TypeError、ReferenceError）而非"外部预期失败"。

**示例**：

```js
// ✗ 静默 catch：TypeError 这种 Bug 被吞，数据悄悄少了
try { render(item); } catch (err) { /* ignore */ }

// ✓ 预期内的可降级失败：记录原始错误 + 原因
try {
  render(item);
} catch (err) {
  // 单条渲染失败可降级：图标解析失败不该拖垮整个列表
  log.warn({ id: item.id, err }, '单条渲染失败，跳过');
}
```

## CS-8 删代码判据

**判据**：对每一行"可疑但没出问题"的代码，回答一个问题：**「删掉这一行，什么输入会炸？」**

- 答不出来（证明不了其必要性）→ 删；
- 证明不了其冗余（存在退化输入的可能）→ 留，但必须补注释说明"防的是什么"。

同族细则：不给"本来就是"的变量重复赋初值；不写恒为真的 `||` 兜底（能证明取值来源在此处不可能为空就删）。

**何时产生作用**：清理存量代码、review 防御性代码时。触发输入：一段 `if (x == null) return default` / `?? fallback`，但没人说得清 `x` 何时会为空。

**示例**：

```js
// ✗ 恒为真的兜底：parseStrict 已保证 name 非空字符串
const name = parsed.name || 'anonymous';

// ✓ 直接用事实；若确实存在退化输入可能，则保留兜底并写明防什么
const name = parsed.name;
// 防旧版本落盘数据缺 name 字段：v1.2 之前的会话文件允许缺失
const name = parsed.name ?? '(legacy: no name)';
```

## CS-9 消费驱动

**判据**：没有消费方的返回值、参数、字段、导出，一律删除。"以后可能用得上"不是保留理由；要用的时候再加，成本低于长期维护死代码。

**何时产生作用**：写函数/类的接口时，以及 review 任何"导出了但没人 import"的符号时。触发输入：一个字段被写入但全仓库（含前端）没有任何读取方。

**示例**：

```js
// ✗ 返回值无人消费
export function loadConfig() {
  const cfg = readConfig();
  return cfg; // 所有调用方都忽略返回值，只关心副作用/抛错
}

// ✓ 要么删返回值，要么让调用方真正消费
export async function loadSessions() {
  const rows = await db.query('SELECT ...');
  return rows.map(toSession); // 调用方据此渲染列表
}
```

## CS-10 保序意识

**判据**：当**顺序参与契约**（字段展示优先级、请求头的处理次序、任务执行队列的顺序）时，必须选用保证顺序的数据结构，并知道哪些结构在哪些输入下不保证顺序。JS 中：`Array`/`Map`/`Set` 保持插入顺序；**普通对象对整数样键（`"0"`、`"42"`）会强制升序重排**——用整数样字符串做键且顺序有契约时是陷阱。

**何时产生作用**：用对象/映射承载"有顺序语义"的数据时。触发输入：键是 `"1"`、`"2"`、`"10"` 这类整数字符串，且消费方按插入顺序遍历。

**示例**：

```js
// ✗ 整数样键被 JS 引擎重排为 "1","2","10"，插入顺序丢失
const steps = { 1: 'first', 2: 'second', 10: 'tenth' };

// ✓ Map 保插入顺序，顺序参与契约时用 Map 或数组
const steps = new Map([[1, 'first'], [2, 'second'], [10, 'tenth']]);
for (const [k, v] of steps) { /* 按插入顺序迭代 */ }
```

## CS-11 注释只写为什么

**判据**：注释是"代码说不清时的补充"。**写**：为什么这么做——违反直觉的决定、外部接口的怪异约束、防特定退化输入的判据（配合 CS-8）。**不写**：复述代码行为（`const uid = data.uid // 取 uid`）、复述函数名。代码已通过命名与结构清晰表达意图时，注释多余，应删。

**何时产生作用**：写注释、review 注释时。触发输入：删掉这条注释，阅读者对"为什么"的困惑不减——那它就没在干活。

**示例**：

```js
// ✗ 复述代码
const uid = data.uid; // 取uid

// ✓ 写为什么
// 上游网关会剥掉自定义 Header 的前导空格，所以这里必须保留占位空值，
// 传空字符串而不是省略该字段（2026-11 观测）。
headers['X-Trace-Id'] = traceId ?? ' ';
```

## CS-12 模块级常量置顶

**判据**：所有影响行为的配置（超时、重试次数、队列名、路径、阈值）统一提为**模块级常量放在文件顶部**，不散落在函数体内。影响行为的**外部版本必须显式固定**（镜像 tag、协议版本、序列化格式），严禁 `latest` 之类的浮动值。

**何时产生作用**：函数体内出现魔法数/魔法字符串，或 review 时发现同一常量在多处重复定义时。触发输入：`fetch(url, { timeout: 30_000 })` 里的 `30_000` 出现在第 3 个函数里。

**示例**：

```js
// ✗ 行为配置散落在函数体内
export async function pullImage() {
  await exec(`docker pull ghcr.io/iridesc/pi-box:latest`); // 浮动 tag 漂移即行为漂移
}

// ✓ 常量置顶 + 版本固定
const IMAGE_REF = 'ghcr.io/iridesc/pi-box:1.4.0'; // 显式固定：影响部署行为
const PULL_TIMEOUT_MS = 30_000;

export async function pullImage() {
  await exec(`docker pull ${IMAGE_REF}`, { timeout: PULL_TIMEOUT_MS });
}
```

## CS-13 拆文件判据

**判据**：是否把一个大文件拆成多个模块，由**职责与消费边界**决定，不由行数单独决定。满足以下任一即可拆；仅"文件太长"不构成充分理由：

1. 文件内出现两组**独立演进**的职责（改 A 永远不需要动 B），各有独立消费方；
2. 出现清晰的**公共 seam**：一组导出只被另一组导入，切开不产生循环依赖；
3. 测试边界要求：一组纯逻辑需要脱离 I/O 依赖独立测试。

拆分只移动、不改行为（配合 CS-4 基线差分）；拆分本身不夹带重构。

**何时产生作用**：review 巨型文件 PR、或计划把文件一拆为 N 时。触发输入：diff 里既有"移动"又有"行为改动"——应拆开提交。

**示例**：

```js
// 判定示例：image-slices.mjs 的「切块算法」（纯函数）与「读盘/缩放 I/O」
// 是两组独立演进的职责，且切块算法有独立测试消费方 → 可拆。
// 切块算法（纯逻辑，可单测）        vs   I/O 适配（fs、图像库）
export function sliceImage(img, tile, overlap) { /* 纯计算 */ }
export async function loadAndSlice(path, opts) { /* fs + 调用 sliceImage */ }
```

---

## 自查清单（Flavor Checklist）

| 维度 | 条款 | 核心提问 |
|---|---|---|
| 确定性 | CS-1 | 行为是观测到的还是猜的？外部版本固定了吗？ |
| 分层 | CS-2 / CS-3 / CS-4 | 入口够严格吗？逻辑层有派生值或副作用吗？替换实现有基线差分吗？ |
| 异常 | CS-5 / CS-6 / CS-7 | 失败分级了吗？收尾在 `finally` 吗？每个 catch 都答得出"为什么可以吞"吗？ |
| 极简 | CS-8 / CS-9 | 删掉这行，什么输入会炸？有无无消费方的返回值/字段？ |
| 表达 | CS-10 / CS-11 / CS-12 / CS-13 | 顺序有契约的地方选对结构了吗？注释在解释"为什么"吗？常量置顶了吗？拆分是按职责而不是按行数吗？ |