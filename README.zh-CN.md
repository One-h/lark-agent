# Lark Agent

[English](README.md) | [简体中文](README.zh-CN.md)

![Node.js 24](https://img.shields.io/badge/Node.js-24-43853d?logo=nodedotjs&logoColor=white)
[![MIT License](https://img.shields.io/badge/License-MIT-blue)](LICENSE)
[![ACP](https://img.shields.io/badge/ACP-5_engines-7254b1)](docs/topic-execution-engines.md)
![Feishu / Lark](https://img.shields.io/badge/Feishu_%2F_Lark-Bot-3370ff)

在自己的电脑上运行飞书 / Lark 机器人。私聊机器人或在群里 @ 它，就能通过 **Agent Client Protocol（ACP）** 使用本地智能体。Lark Agent 负责衔接上下文、检查工具权限，再把结果送回原会话。

```mermaid
flowchart TD
    chat["Feishu / Lark"]
    runtime["lark-agent Runtime<br/>Session · Approvals · Delivery · Recovery"]
    engines["ACP<br/>Codex · Claude Code · OpenCode<br/>DeepSeek Harness · Antigravity CLI"]
    chat <-->|消息与回复| runtime
    runtime <-->|请求与结果| engines
```

例如，发一句「帮我审查这次改动，把报告作为 Markdown 附件发回来」。运行时会把请求交给选定的引擎，需要审批时给指定的审批人发卡片，并分别记录正文和文件的投递回执。引擎完成任务时，附件可能还在发送中。

## 快速启动

### 运行依赖

- Node.js 24 和 npm。监听器会用到 `sh` 和 `tail`，命令行工具的 `doctor` 检查会通过 `/bin/zsh` 查找可执行文件。
- 已配置机器人身份的 `lark-cli`。让机器人加入目标会话，开通消息接收事件（`im.message.receive_v1`）、卡片回调（`card.action.trigger`）和回复所需的发送权限。
- 已登录的智能体 CLI 和对应的 ACP 启动器。默认使用 Codex，需另行安装 Codex 和 `@agentclientprotocol/codex-acp`（已测试 2.13.0）。运行时不会自动安装引擎或代为登录。

### 第一次对话

首次安装时，在仓库根目录按锁文件安装依赖，再复制[独立运行示例](examples/standalone/lark-agent.toml)。已有配置请保留。

```bash
npm ci
cp examples/standalone/lark-agent.toml ./lark-agent.toml
```

编辑 `lark-agent.toml`。把 `workspace_root` 改成现有目录的绝对路径，用当前机器人应用下对应人员的 Open ID 替换 `approver_id` 和 `trusted_senders` 的占位值。先保留 `mode = "shadow"` 和 `listen = true`。单独运行机器人时，留空 `host_url` 即可。

```bash
npx tsx apps/cli/src/index.ts doctor --config ./lark-agent.toml
npx tsx apps/cli/src/index.ts serve --config ./lark-agent.toml
```

先看 `doctor` 输出的路径、模式，以及本机能否找到 Codex、`codex-acp` 和 `lark-cli`。它无法确认机器人是否已登录、能否收到事件或谁会收到审批卡。启动后另开终端检查服务。

```bash
curl -fsS http://127.0.0.1:4780/v1/health
curl -fsS http://127.0.0.1:4780/v1/readiness
```

在影子模式下，即使健康检查通过，也要查看 `listenerRunning` 和 `approvalListenerRunning`。就绪检查还会验证 CLI 的机器人身份。私聊发一条测试消息，确认本地有记录。影子模式不会回复或调用宿主能力。核对审批人身份后停止进程，把 `mode` 改成 `"active"`，再执行同一条 `serve` 命令。分别试一次私聊和测试群里的 @ 提及，再通过受限操作确认指定人员能收到审批卡，且处理结果能回到当前任务。

## 配置

每个 SQLite 数据库只运行一个实例。控制接口默认监听 `127.0.0.1:4780`，仅供本机单用户使用。数据库默认位于 `./lark-agent.sqlite`。升级时沿用原路径，妥善保护本地消息、附件、审批记录和会话绑定。

启动时优先读取环境变量，再取 TOML 配置。`database`、`port` 和 `listen` 分别对应 `LARK_AGENT_DATABASE`、`PORT` 和 `LARK_AGENT_LISTEN`。工作目录、可信发送人、审批人、提示词和消息偏好会保存在 SQLite。首次配置后，可通过 `GET /v1/settings` 核对[实际生效的执行设置](docs/execution-settings.md)。独立运行时默认关闭可信执行。只有开关已开启，且发送人在可信名单内或本人就是审批人时，才会使用可信会话。

注册和调用宿主能力都需要非空的运行时令牌（TOML 中的 `runtime_token` 或环境变量 `LARK_AGENT_RUNTIME_TOKEN`），请求头使用 Bearer 认证。宿主和 SDK 必须使用同一令牌。内置的 `lark.*` 能力标识受保护，宿主不能覆盖它们来改变审批风险等级。

人物画像和群聊摘要默认关闭。配置运行时令牌后，可在启动时设置 `LARK_AGENT_PERSON_ENTITY_ENABLED=1`，或通过已认证的 `PATCH /v1/settings` 动态修改 `personEntityEnabled`，Forge 也提供此设置。关闭时保留已有数据和配置，停用相关接口、画像上下文注入、偏好写入、摘要进度初始化和两类提取任务。启用前请先确认对话数据的使用范围和访问权限。

### 引擎设置

可从五个内置引擎中任选一个。在 `[defaults]` 下设置 `conversation_engine`，在 `[engines.<id>]` 下用 `launcher` 指向可执行文件的绝对路径。表中后三行的参数由运行时自动传入。

| ID | 引擎 | 启动器或参数 |
| --- | --- | --- |
| `codex` | Codex | `codex-acp` |
| `claude` | Claude Code | `claude-agent-acp` |
| `opencode` | OpenCode | `acp` |
| `dsh` | DeepSeek Harness | `--profile acp` |
| `agy` | Antigravity CLI | `acp --disable-telemetry` |

默认从 PATH 查找 `codex-acp`，也可用 `LARK_AGENT_CODEX_ACP_NATIVE_LAUNCHER` 指定路径。用 `CODEX_PATH` 选择底层 CLI。无需另启 Lark Codex App Server 或配置专用 Codex 套接字。桌面回复桥只负责将同事的答复带回发起提问的桌面会话。

话题可单独指定引擎，优先于所在群的设置。切换只影响新消息，排队中或正在执行的任务沿用原选择。详见[引擎设置与追加输入](docs/topic-execution-engines.md)。在激活模式下，通过 HTTP 注入消息或重试需要运行时令牌。飞书监听器使用独立的身份校验通道。

## 审批与恢复

### 一次审批能覆盖哪些操作

五个引擎共用[审批规则](docs/turn-auto-approval.md)。受限会话首次申请普通操作时，运行时会为当前任务申请整轮授权。默认由人工决定。开启 `turnAutoApprovalEnabled` 后，独立审核模型对照任务意图和实际操作做判断。范围不明、审核出错或超时都会转人工。人工审批过期后，不会执行或自动重试该操作。

- **整轮授权**只覆盖同一活动轮次、消息、请求人和审批人下的授权范围。单次审批只对当时的待处理请求有效，新输入不能复用旧工具令牌。引擎沙箱和宿主校验仍然生效。符合所有者豁免条件或已获自动批准时，可能不会出现人工审批卡。
- **群聊协助中的只读排查**可以在同一数据源、服务、环境、初始化步骤和工作目录内共享已核实的范围。例如，并发查询只调整时间窗或过滤条件时，可以沿用原决定。运行时无法独立确认只读时，审核模型必须明确核实只读范围并批准整轮，否则只能由人工批准当次操作。换目标需重新审核，写操作不能继承只读授权。
- **Bash 命令检查**使用 Tree-sitter 遍历循环、管道和命令替换中的实际命令，递归检查内容明确的嵌套 Shell。仅增加注释、使用参数展开或修改摘要不会使授权失效。解析失败、无法判断是否涉及受保护操作或申请额外权限时，需单独确认。AGY 申请卡和结果卡显示同一审批编号，安全可展示的 `toolSummary` 仅帮助辨认操作，不参与授权。

### 委托后台任务

[Worker 委托](docs/task-orchestration.md)默认关闭。需启用激活模式、配置运行时令牌和独立 Engine Host，在两个进程上都设置 `LARK_AGENT_TASK_ORCHESTRATION=1`，并允许目标会话使用该功能。派工时可以把匹配的整轮授权绑定到具体作业，前台回复结束后该作业仍可继续。

追问可能要修改 Worker 的原任务约定（`expandsScope`），但仍在这条新消息已获批准的意图内。对于受限任务，系统会核对请求人、审批人、工作目录，以及追加任务的目标和影响。确认在范围内后，将本轮授权绑定到新版任务约定和具体作业。范围不明、超出授权或关闭自动审核时转人工。已拒绝的操作不能靠委托绕过。采用 `worker_only` 时，只有成功受理的派工或追问才由 Worker 独自发送对应消息和轮次的最终答复。

**AGY Worker 的重试条件**很严格。只有明确在提交提示词前发生 `model/selector` 选择器错误，且本次尝试没有会话标识、输入、审批或结果等执行证据，才可能重试。任务和约定版本仍须匹配，并且仍允许执行。调度器用新作业 ID 最多重试一次，重启也不会重置次数。再次失败会说明原因，无法确定是否已启动时则保留待核查。

### 投递与重启

飞书收发异步执行。运行时和独立 Engine Host 同步升级后，宿主可通过私有套接字向前台和 Worker 推送对应范围的 ACP 权限请求。漏收或体积过大的请求可通过重新连接核对，旧版宿主仍可通过定期查询补查。

各引擎共用[轮次事件](docs/turn-observations.md)更新进度卡。发送前，运行时先把最终状态和待投递计划写入 SQLite。[崩溃恢复](docs/crash-recovery.md)时会重新校验排队输入，对已提交的任务查验原轮次的执行证据，继续可安全投递的内容。对于已尝试发送的文本、富文本或卡片，如果飞书历史中只有一条完全匹配的记录，就能补齐回执，无需重发。查不到历史不能证明发送失败，结果不确定的调用和投递会暂缓处理。

[热重启](docs/engine-reattach.md)时，核对 Runtime 的 PID 后即可直接发送 `SIGTERM`，无需先等活动任务清零。若启用了独立 Engine Host，请保持它运行，以便重新接管已登记的任务。等本地工作收尾、旧进程退出后，在同一 tmux 会话启动新实例。检查端口、健康和就绪状态，核对宿主实例代次及原轮次 ID。Engine Host 本身的维护另有流程。

## 会话与多媒体

最终答复使用 [Markdown 富文本和数据卡片](docs/rich-replies.md)。较长的结果会把完整 Markdown 作为附件投递，历史记录保留可读原文。[原生话题会话](docs/native-topics.md)默认关闭。启用并明确加入话题后，可通过增量上下文继续对话，无需反复 @ 机器人。关闭后保留原有群聊行为。

机器人主动在群内发言还需通过 `GET/PATCH /v1/settings` 将完整群 ID 加入 `groupSpontaneousChatIds`。默认空名单不允许主动发言。全局开关、采样和冷却时间仍然生效。私聊和直接 @ 提及不受这份名单限制。

`GET /v1/contact-conversations?chat_type=group` 列出已保存的群聊，默认类型为 `p2p`。通过 `/v1/contact-conversations/<oc_chat_id>/messages` 按游标分页读取群消息。会话摘要包含 `chatType`、`chatId` 和 `codexSessionIds`。

运行时按飞书 `chat_id` 保存会话人设。通过 `GET/PUT /v1/chats/:chatId/persona` 读取或保存默认及自定义人设，使用 `POST /v1/chats/:chatId/persona/preview` 预览而不保存。已配置运行时令牌时，这些接口需要认证。

自定义人设会完整替换全局默认风格提示词。事实准确性、回答完整性、进度隐私、权限、审批和工具协议独立生效。新轮次保存当时的人设和全局提示词快照，轮内追加沿用该快照。`execution-configs.jsonl` 记录已接收请求的人设版本和默认提示词哈希，即便自定义模式没有传入默认提示词，哈希仍对应当时的默认值。已保存的提示词覆盖项会保留，只在默认模式使用。请勿把授权规则放进可编辑的人设字段。

### 贴纸、图片与文件

贴纸检索和选择由本机 stdio MCP 服务提供。引入贴纸工具前创建的会话恢复后也能使用。选择只会暂存一张贴纸，发件箱收到最终正文的投递回执后才会发送。详见[贴纸工具约定](docs/sticker-prompt-contract.md)。`npm run test:sticker-tools` 使用真实 ACP，模拟消息投递。

对 AGY，只有内置 `lark_stickers` 服务的 `search` 和 `select` 在令牌匹配当前消息和活动轮次时可免去单独的原生审批。查询历史图片、登记文件或调用其他服务均不适用。

当前消息和直接引用的图片（包括富文本中的多张图）会在本轮下载，无需依赖旧的 Codex 上下文。该 MCP 服务也支持只读检索历史图片，范围限于当前会话和话题中早于本条消息的内容。每轮最多打开四张图片，只能从最近一次搜索结果中选择。群聊仅限可信发送人使用，私聊只查本会话。下载失败会被记录，模型不会把失败的图片当成已看过的内容。

`attach_files` 会校验当前消息 `output/` 目录中的图片和文档，并保存快照。登记后暂不发送。任务正常结束时，发件箱在正文回执到达后分组发送图片、逐个发送文档，也可以只发附件。失败或取消时不会发出暂存文件。有效的旧媒体标签仍可使用，格式错误会被报告，不会原样转发。范围、限制、重试和完成条件见[附件工具约定](docs/attachment-tools.md)。

[群内代答](docs/owner-mention-assist.md)默认关闭，可设全局开关，各群也可选择继承、开启或关闭。群成员 @ 指定人员时，机器人在同一轮决定直接协助、私下准备草稿或保持安静。当事人的新回复可用于补充信息，不会一律取消任务。通过审核的草稿由机器人发布，审核草稿不授予执行权限。

### 跨群询问指定同事

默认关闭。在激活模式且已配置运行时令牌时，可在本地设置 `LARK_AGENT_GROUP_QUESTION_TARGET=oc_group,ou_responder`。请使用目标群 ID 和该机器人应用下答复人的 Open ID，确认机器人能接收群消息且答复人是群成员。仅支持一组目标，群隐私模式会禁用此功能。真实标识只保留在部署配置中。

可信用户可在经校验的 ACP 私聊或群内直接 @ 机器人时明确要求跨群提问。`lark__group__ask` 针对目标群和正文单独申请批准，随后以机器人身份发消息、@ 指定答复人并返回请求 ID。原会话可用此 ID 调用 `lark__group__ask_reply`，最多等待 90 秒。只有指定人员在目标群引用该消息的文字回复才有效。若尚未收到，原请求人可在 24 小时内回到原会话取回答复。原轮次结束后到达的回复不会触发新轮次，第三方答复也不授予后续操作权限。

## 与 Agent Forge 的关系

Lark Agent 可独立运行。[Agent Forge](https://github.com/One-h/agent-forge) 提供可选的网页管理控制台，并承载待办和 Git/Gitea 工作流。两者可单独使用。一起部署时，请放在同级目录，配置双方共享的运行时令牌和宿主令牌，先启动 Lark Agent（`4780`），再启动 Forge（`4731/4732/4734`）。它们各自管理依赖、进程和 SQLite 数据库。Forge 的 `npm run dev` 不负责安装或启动 Lark Agent。

[完整安装指南](https://github.com/One-h/agent-forge/blob/main/docs/INSTALL.md#full-suite)涵盖配置保护、事件与卡片回调、两个令牌、激活和真实消息验收。只运行机器人时可留空 `host_url`，无需 Forge 或其部署适配器。

## 对接 Forge 宿主

为 Forge 设置 `LARK_AGENT_URL=http://127.0.0.1:4780` 和共享的两类令牌。Forge 会注册 PR 评审、问题分类和待办能力。部署工具可选，需要在宿主本机配置适配器。设置上述 URL 后，Forge 的消息页面和监听开关会代理独立运行时，不会启动旧监听器。

注册的能力共用 `lark_tools` 网关。执行前检查当前输入、发送人、会话和授权，发送前将回复和附件写入持久化发件箱。审批计划和宿主能力使用独立的 [`lark_tools` stdio MCP](docs/shared-tool-mcp.md)。恢复的 Codex 会话和支持该协议的本地引擎适配器共用运行时授权检查。

通过已认证的 `POST /v1/internal/outbound`，宿主可以向已配置的联系人发送延迟工作流通知，或回复已保存的原消息 ID。群回复会自动 @ 原发送人。该接口受运行时令牌和本机回环地址保护，调用方必须提供稳定的幂等键。

宿主能力回执分别记录执行和验证结果。只有最终正文和已登记的附件都投递完成后，才会发送完成表情。不会仅因回调丢失而重放失败或结果不确定的操作。

## 测试

在仓库根目录使用 Node.js 24 执行。

```bash
npm run build
npm test
```

每个测试都必须在系统临时目录中新建 SQLite 文件。`SqliteAgentStore` 会识别 Node 测试进程，拒绝打开持久化的 `data/lark-agent.sqlite`、已配置的运行数据库或其他非临时路径。

请勿直接运行单个 `*.test.ts` 文件，也不要为测试设置 `LARK_AGENT_DATABASE`。真实 ACP 验证脚本同样使用隔离的临时目录，可写数据库参数不得指向已有运行库。

## 目录结构

- `packages/core` 定义会话、信任和能力契约。
- `packages/adapter-sqlite` 提供默认持久化存储和发件箱模型。
- `packages/adapter-lark-cli` 解析飞书事件，处理回复、媒体、表情回应和审批卡。
- `packages/conversation-runtime` 管理会话、上下文、Worker 策略、审批、联系人、贴纸和 ACP 轮次。
- `apps/runtime` 提供本机 HTTP 服务，默认端口为 `4780`。
- `apps/cli` 提供 `lark-agent serve --config` 和 `lark-agent doctor --config`。

Forge 迁移记录保存在 Git 历史和 `docs/forge-parity-matrix.md` 中。仅用于迁移的包不参与运行。Agent Forge 是可选组件，其私有能力适配器保留在 Forge 仓库中，对接时通过 SDK 注册。

可选的本机进程管理器会在同级目录 `agent-forge` 或 `autofix-console` 中查找 Forge。其他路径可设置 `LARK_AGENT_FORGE_ROOT`。没有 Forge 及其本机启动器时，只管理 Lark Agent。从 PATH 查找 `tmux`，也可设置 `TMUX_EXECUTABLE`。运维凭据和本机配置请保留在版本控制之外。

如何在两个远端同步同一条主线并保留发布历史，见[仓库同步说明](docs/repository-sync.md)。
