# 会话观察员（@JSH-BITSAE/session-observer）

> 非官方社区插件，由 JSH-BITSAE 独立开发维护，与 DeepSeek 官方无关。

DSH 会话视图页签「观察」：**不打断主会话**地随时告诉你——

- **现在在干什么**：正在跑哪个工具、已跑多久、模型是不是正在输出；
- **进度到哪了**：待办清单（todo_write）、已完成/进行中、累计工具调用与失败；
- **打算做什么**：目标、计划模式、最近一次用户要求；
- **是否顺利**：工具失败、模型重试、上下文压缩、审批等待、后台任务。

再加一个独立的「AI 观察员」：它用 DSH 已配置的默认模型（`agent-default-model`）读一遍会话日志的**摘要**，产出四段状态简报，或直接回答你的追问。效果等同于在主会话里打断智能体问一句「你在干嘛、还要多久」，但**完全不进主会话**。

---

## 为什么它是「独立」的

| 边界 | 本插件的做法 |
|---|---|
| 不改会话日志 | 只用 `ctx.sessions`（进程内 live Session）/ `ctx.sessionPersistence`（落盘日志）**只读**事件流；从不 `append` |
| 不打断智能体 | 不调用 `agent.send` / `followup` / `cancel`，不写 inbox，不触发 steer，所以正在跑的轮次不会收到任何东西 |
| 不污染主会话的模型请求 | 播报/问答走 `ctx.llm.stream()`，**不带 sessionId、不带 purpose**：既不会写进主会话日志，也不会参与主会话的请求序列与 replay |
| 标签页切走不丢状态 | 前端把每个会话的状态/问答放在模块级缓存里，进行中的流式请求不随组件卸载中断 |

唯一的共享资源是 DeepSeek 账号的 token 额度：每次播报约 2–4k 输入 token，问答类似。

---

## 界面

页签顺序：`对话 / 轨迹 / 上下文 / 画廊 / 编队 / 交付件 / 轮次 / 观察`（窗口较窄时可能收进右侧「…」菜单）。

```
┌ ● 工作中  第 5 轮 · 第 80 步                      [模型 ▾] [自动播报] [刷新状态]   ← 吸顶
├──────────────────────────────────────────────────────────────────────
│ 状态播报                       AI 观察员              [生成播报/重新生成/停止]
│   正在做            │ 进度                    ← 简报按两列排，宽屏不拉成长条
│   接下来            │ 是否顺利
│ 待办清单  完成 3/6                          ← 进度条 + 勾选列表
│ 问一句
│   [快捷问题]  [单行输入框──────────────][问]
│   你问的：…                                 ← 问答只有一条，紧贴输入框
│   观察员 · 模型 · 耗时 · 时间 / 回答正文（流式）
│ 最近动作                                    ← 时间 · 工具 · 参数摘要 · ✓/✗ · 耗时
│ 异常与提醒                                  ← 工具失败 / 重试 / 压缩 / 审批 / 后台任务
└──────────────────────────────────────────────────────────────────────
```

页面是**单列纵向流**，任何宽度下都不会出现「某一侧整块空白」；只有简报的四个小节在
≥860px 时排成 2×2，窄屏变单列。顶部**只保留一个状态胶囊 + 轮次/步**（工作中 / 空闲 /
已结束 / 等待审批 / 重试中），不显示耗时、活动时间、模型名、统计这类明细。

- **模型**：右上角下拉框选择本插件的播报/问答使用哪个模型，列表来自 DSH 已注册的
  provider 与模型（见下节）。
- **自动播报**：**默认关闭**（打开右侧开关后才自动；显式打开/关闭都会记进 localStorage，之后的会话沿用）。只有「会话正在运行 + 有新日志 + 距上次 ≥90s」才发起，所以空闲时不烧钱。想先看一次就点「生成播报」。
- **问一句**：单行输入、Enter 发送；界面上**只保留一条问答**，再问就覆盖上一条（上一轮问答作为追问上下文）；可「停止」。
- **最近动作**：最近 12 条工具调用（名称、参数摘要、✓/✗、耗时），失败行可悬停看错误。
- 右上「刷新状态」只是立刻重拉一次结构化状态（不花 token）；每次进入本页签都会从顶部开始。

## 选择模型

顶部下拉框列出**本机 DSH 已注册的 provider 及其模型**（`ctx.llm.listProviders()` +
`ctx.llm.listModels(provider)`，即设置里已配置、当前进程里可用的那些 API），按 provider
分组显示：

- `跟随 · <当前生效的 provider/model>`：不钉住，用下面的优先级里较低的一项；
- 选中具体模型：**立刻**用它做播报与问答，并在本机记住。

优先级：**手动选择 > patch `config.provider/model` > DSH 默认模型**（`agent-default-model`）。
手动选择放最前，因为它是刚在界面上做的显式动作；把下拉框选回「跟随」即清除手动选择。

- 存储位置：`%LOCALAPPDATA%\session-observer\settings.json`（`{ "provider": …, "model": … }`），
  与 DSH profile 无关，卸载/重装插件不丢；删掉该文件等同于「跟随」。
- 选过的 provider 被卸载/改配置后，会自动跳回「跟随」，不会一直报错。
- 列表拉不到的 provider（离线、该 API 不支持列举模型）只显示 provider 行；此时仍可用
  「跟随」，或把 provider/model 写进 patch config。
- 切换后新的一次播报/问答即用新模型；已经生成的那段简报仍标注它当时的模型。

## 数据来源

| 区块 | 来源 |
|---|---|
| 状态 / 轮次 / 步 | `ctx.agents.get(id).status`（`running`/`idle`）+ `turn/start`、`step/start` 事件 |
| 正在执行 | 已发出但还没有 `tool/result` 的 `tool/call`（含已耗时） |
| 模型正在输出 | `agent/assistant-stream` 事件流（进程内实时尾巴） |
| 待办 | `todo/write` 事件（或 `todo_write` 工具参数） |
| 目标 / 计划模式 | `goal/change`、`plan/mode` |
| 失败 / 重试 / 压缩 | `tool/result(isError)`、`llm/retry`、`compaction/*` |
| 审批等待 | `approval/asked` / `approval/decided` 配对 |
| 后台任务 | `job/registered` / `job/settled` |
| 写过的文件 | `write`/`edit`/`present` 等工具调用里的路径（新→旧，最多 12 条） |

live 会话读进程内日志（增量 `snapshotEvents(nextSeq)`）；已关闭/他处打开的会话读 `sessionPersistence`（`stat` + `open('read')` + 增量 `read(offset)`）。

## 路由

全部是 owner-only 精确 Fetch 路由（浏览器用相对路径 `api/...` 调用）：

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/session-observer.ping` | 存活探针 |
| GET | `/api/session-observer.state?sessionId=&digest=1` | 结构化状态；`digest=1` 额外返回喂给模型的摘要全文（调试用） |
| POST | `/api/session-observer.brief` | SSE 状态简报 `{sessionId, force}` |
| POST | `/api/session-observer.ask` | SSE 问答 `{sessionId, question, history[]}` |
| GET | `/api/session-observer.models` | DSH 已注册的 provider/模型目录 + 当前生效的选择（`current.source` = `plugin` / `config` / `default`） |
| POST | `/api/session-observer.model` | 保存本插件使用的模型 `{provider, model}`；两项传空 = 清除手动选择、回到「跟随」 |

SSE 帧：`{t:'start'|'meta'|'delta'|'done'|'error'|'skipped'}`，`done` 带 `ms / usage / seq / truncated / empty`。

## 配置

loader 行（`profile/cordis.patch.yml`）：

```yaml
- insert:
    - id: session-observer
      name: '@JSH-BITSAE/session-observer'
      config:
        rev: 1          # 改这个数字触发热重载（Host 重新 import、Client 重新取 bundle）
        # provider: deepseek-account   # 可选：默认模型（需与 model 一起给）；界面手动选择优先于它
        # model: deepseek-chat
        # maxOutputTokens: 0           # 0 = 用内置值（简报 1400 / 问答 1600）
        # timeoutMs: 120000
```

不配 `provider/model` 且界面上没有手动选择时，跟随 DSH 默认模型（本机是
`deepseek-account / deepseek-flash`）。手动选择的存储与优先级见「选择模型」一节。

## 安装

要求：DSH 0.2.2-rc.5（Web profile）。

**在 DSH Web 里装**：**Plugins** → 安装插件，填入 `github:JSH-BITSAE/session-observer`，安装后启用本 bundle，再刷新页面（Ctrl+Shift+R）。

**命令行**：

```bash
dsh plugin --profile web add "github:JSH-BITSAE/session-observer"
```

装完在 Plugins 页确认已启用。（会话页签会出现「观察」。）

> 请在 Plugins 页把本包作为 **bundle** 启用。不要手工往 profile 的 `cordis.patch.yml` 里插 `insert` 行加载它：那样官方插件页的开关会和实际加载状态不一致（插件显示「关闭」但仍在运行），DSH 0.3.0 起尤其明显。

**本地开发**：克隆本仓库后安装本地目录：

```bash
dsh plugin --profile web add "link:<本仓库路径>"
```

再在 `$DSH_HOME/profiles/web/cordis.patch.yml` 追加：

```yaml
- insert:
    - id: session-observer
      name: '@JSH-BITSAE/session-observer'
      config:
        rev: 1
```

`rev` 没有业务含义，改大即可让 loader 重新加载 Host 半；Client 半改动刷新页面即可。

**卸载**：`dsh plugin --profile web remove "@JSH-BITSAE/session-observer"`，再删掉 patch 里对应的 `insert` 段。

## 已知限制

- **只看本进程内的会话状态**：已关闭的会话只能从落盘日志推断（状态显示「已结束」，工具时间线来自历史日志）。
- **摘要窗口有界**：工具时间线保留最近 40 条（展示 26 条）、助手发言 6 条、错误 8 条；更早的动作会被「写过的文件」等聚合信息部分补偿，但仍可能「观察不到」很早的事，模型被要求明确说明这一点。
- **推理模型会吃掉输出预算**：若某次输出预算全花在推理上、正文为空，插件会提示并稍后自动重试（不会把空结果记成播报）。
- **需要页面刷新一次**：新装/改版后客户端 bundle 才会加载；之后只改 Host 只需改 `rev` 触发热重载。
- **模型目录依赖 provider 支持列举**：`listModels` 拉不到的 provider（离线、API 不支持列举）在下拉框里没有可选项；此时用「跟随」或把 provider/model 写进 patch config。
- 播报/问答是「旁观者的判断」，可能与实际意图有偏差：它有明确指令要求引用工具名、轮次、耗时作为证据，并在证据不足时说「观察不到」。

## 开发

- `index.js`：Host 半。事件 → 派生状态（`absorbEvents`）→ 摘要文本（`renderDigest`）→ SSE 路由 + `ctx.llm.stream`；模型选择由 `resolveRoute()` 解析（手动 > config > 默认），存在 `%LOCALAPPDATA%\session-observer\settings.json`。
- `client.js`：Client 半。`conversation.view` 注册、2s/6s 轮询、SSE 解析、渲染；模型目录在插件级缓存（`MODELS`），失败 20s 后重试。
- 提示词：`SYSTEM_BRIEF`（四段固定标题）与 `SYSTEM_ASK`（简短、要证据、不编造）。
- 浏览器诊断口：`window.__sessionObserver.state(sessionId)` / `.brief(sessionId, force)` / `.ask(sessionId, question)`。

## 许可

MIT，见 [LICENSE](LICENSE)。
