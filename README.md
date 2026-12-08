# dsh-dingtalk-self

> **English TL;DR** — A DeepSeek Harness (dsh) plugin that answers DingTalk direct messages **as your own account**. It watches the chats you pick, asks the agent (bound to a DSH workspace) to look the answer up, and sends it back through the `dws` CLI with an opt-out marker line. No bot account, no forwarded questions. Requires macOS + `dws auth login`; replies are Markdown, and tables/charts/flow diagrams can be rendered to PNG by the host.

DSH 插件：**钉钉代答**。别人在钉钉问你，agent 自己去你绑定的工作区里查资料，然后**以你本人身份**直接答复对方——
你不用把问题转发给 agent，对方收到的也是「你」发的普通消息，不是机器人、不是数字员工账号。

---

## 它和普通钉钉插件的区别

| | 机器人 / 自建应用插件 | 本插件 |
|---|---|---|
| 发送身份 | 机器人 | **你本人** |
| 读取范围 | 机器人被拉进的群 | **你的私聊** |
| AI 角标 | 有 | 关闭（`--ai-tag=false`） |
| 回复内容来源 | 插件自带 prompt | **你绑定的 DSH 工作区** |
| 权限 | 插件的权限 | **工作区只读（仅可查看）** |

链路：

```
对方私聊你 / 群里 @你
   ↓  dws event +listen-im 常驻订阅（all-direct + at-me）   ← 没有定时轮询
过滤 / 去重 / 合并
   ↓  dws chat message list 只拉命中的会话（启动/恢复时按 lastFetchAt 补断档）
   ↓  投递到绑定的 DSH 工作区（仅可查看）
生成回复
   ↓  出站护栏（禁代码 / 禁路径 / 禁内网地址）
dws chat message send --ai-tag=false --idempotency-key
   ↓
对方看到「你」发的普通消息
```

订阅断开 2 分钟由看门狗重启，10 分钟还没恢复会弹系统通知；期间不退回轮询，
所以断流期间的消息不会补推，恢复后靠 `lastFetchAt` 补一轮。

---

## 安装

```bash
# 1. 装进你的 profile（路径改成你的实际目录；日常用桌面版就是 desktop）
dsh plugin --profile desktop add ~/projects/dsh-dingtalk-self

# 2. 重启 DSH App，然后刷新页面
# 3. 打开 设置 → 钉钉代答（设置侧栏里，order=45）
```

装好后检查两处（缺一不可）：

```bash
python3 -c "import json;d=json.load(open('$HOME/.dsh/profiles/desktop/package.json'));print('deps:', 'dsh-dingtalk-self' in d['dependencies'], 'bundles:', 'dsh-dingtalk-self' in d['dsh']['profile']['bundles'])"
cat ~/.dsh/data/dsh-dingtalk-self/boot.log   # 应有一行 version=0.2.0 ... schema=yes
```

- 客户端半边（设置页）由 `package.json` 的 `dsh.client` 声明，**普通 JS、无需构建**；
  重装/改代码后必须重启 App 才会重新装配（实测 Host 侧改代码不会热重载插件）。

卸载：

```bash
dsh plugin --profile web remove dsh-dingtalk-self
```

> `dsh` 不在 PATH 时用全路径：
> `/Applications/DeepSeek\ Harness.app/Contents/Resources/runtime/cli/bin/dsh`

### 前置条件（缺一不可）

1. **`dws` 已安装**（`dws --version` 有输出）
2. **已完成个人 OAuth 登录**：

```bash
dws auth login          # 扫码授权
dws auth status         # 应返回 "authenticated": true
```

   ⚠️ `dws auth login` 必须在你自己的终端里执行 —— 在 Agent 沙箱里跑会因无法写 `~/.dws` 而 `EPERM`。

3. **有一个可绑定的 DSH 工作区**（侧栏里那个，例如 `my-workspace`）

---

## 设置页（client 半边）

`设置 → 钉钉代答` 一页完成全部操作，不需要手改配置文件：

| 区块 | 内容 |
|---|---|
| 运行状态 | dws 登录态 / 本人 userId、急停开关、**立即检查一次**、**上次检查**（读了几条 / 新私聊几条 / 出了什么）、重新诊断、刷新、版本、配置来源、计数 |
| 监听分组 | **一个工作区挂多位联系人**：每组一张卡 = 工作区下拉 + 成员列表（从钉钉通讯录搜索选人，姓名/ID 只读）+ 组级「允许真实发送」。每位联系人使用独立会话，互不串上下文 |
| 行为设置 | 总开关、三档模式、合并窗口、断档补抓上限、每小时上限、回复字数上限、静默时段 |
| 模拟回答 | 粘贴一条对方可能发来的消息，走真实生成通道跑一遍但**不发送**，看它会怎么答（可能耗时 1–3 分钟） |
| 待确认草稿 | 每条可「发送」/「丢弃」 |
| 主动发送 | 以你本人身份直接给同事/群发一条消息（不经过代答生成）：名单内选人或搜通讯录、写正文、二次确认后发送 |
| 最近草稿 / 最近审计 | 新的在前，用于回看为什么回/为什么没回 |
| 自检 | 一键六项：Node、状态目录、dws 可执行、个人身份登录、工作区、联系人绑定 |

![设置页：按工作区分组管理联系人](docs/settings-page.png)

![行为设置：回复格式、附件、配图](docs/settings-behavior.png)

数据通道（契约见 [`docs/client-host-api.md`](docs/client-host-api.md)）：客户端不直连宿主服务，
而是访问插件自己注册的一组同源 HTTP 端点：

```
GET  /dsh-dingtalk-self/api/state
POST /dsh-dingtalk-self/api/config     { patch }
POST /dsh-dingtalk-self/api/pause      { paused }
POST /dsh-dingtalk-self/api/confirm    { contact, action }
POST /dsh-dingtalk-self/api/diagnose
POST /dsh-dingtalk-self/api/contacts/search   { query }
POST /dsh-dingtalk-self/api/cycle              {}   // 立即检查一次
POST /dsh-dingtalk-self/api/test-reply         { message }   // 模拟回答，不发送
POST /dsh-dingtalk-self/api/send               { target, text }   // 主动发送（真实发出）
```

**配置存放位置（当前 DSH 版本）**：本机 `settings` 服务没有 `register`，`describe()` 也不返回插件条目，
所以配置落在 `~/.dsh/data/dsh-dingtalk-self/config.json`，设置页里「配置来源」会显示这一点。
宿主若提供可写的 `settings.update`，代码会优先走 DSH 原生 settings（响应里的 `configSource: "settings"`）。

---

## 配置

设置页里的字段与含义（同一份 schema 也是 `lib/settings.js` 里的 `Config`）：

| 字段 | 默认 | 说明 |
|---|---|---|
| `enabled` | `false` | 总开关，默认关 |
| `mode` | `draft` | `draft` 只出草稿 / `confirm` 等人工确认 / `auto` 直接发 |
| `selfUserId` | 空 | 你的 userId，用于过滤自己发的消息 |
| `contacts[]` | `[]` | 监控名单，空 = 什么都不做 |
| `contacts[].name` | — | 联系人名，用于日志与会话标题 |
| `contacts[].openDingTalkId` | — | 对方 ID（设置页从通讯录选人时自动带入，发送时免反查） |
| `contacts[].workspaceId` | — | **绑定到哪个 DSH 工作区**（存工作区 id，界面显示标题；同一个人一个条目，同一工作区多人 = 多条 `workspaceId` 相同的联系人） |
| `contacts[].autoReply` | `false` | 是否允许真实发送 |
| `contacts[].sessionId` | 空 | 指定要接管的会话；留空时由插件在首次生成后自动记录（`state.sessions`），每人的上下文互相隔离 |
| `maxBackfillSeconds` | `86400` | 断档补抓上限：启动/订阅恢复后最多回看多久（秒） |
| `initialLookbackSeconds` | `900` | **首次启用**（还没有游标和抓取记录）时回看多久的私聊；之后按 `lastFetchAt` 补 |
| `mergeWindowSeconds` | `20` | 连发合并窗口 |
| `quietHours` | 关 | 静默时段，命中转草稿 |
| `limits.maxRepliesPerHour` | `10` | 每人每小时上限 |
| `limits.minSecondsBetweenReplies` | `30` | 两条之间最小间隔 |
| `limits.maxReplyChars` | `1200` | 回复长度上限；超过会被截断并在末尾加「…」 |
| `replyFormat` | `markdown` | 回复格式：`markdown`（钉钉渲染加粗/列表/小标题）/ `text`（纯文本 `•` 列表） |
| `replyMarker` | `（本条由助手代答）` | **出站标识**：附在每条发出去的消息末尾，让对方知道不是本人手打；留空则不加 |
| `guard.*` | 全开 | 出站护栏开关与禁用词 |
| `agent.kind` | `headless` | `headless`（默认，已验证）/ `session`（宿主内，待适配） |
| `agent.provider` / `agent.model` | 空 | **生成回复用的模型**；留空 = 跟随 DSH 当前默认模型（设置页可下拉选择） |
| `agent.reasoningEffort` | 空 | 推理档位（low/medium/high/max），留空用模型默认 |
| `agent.readOnly` | `true` | **只读**：生成回复时只在工作区查资料，不改文件（子进程注入 `DSH_PERMISSION_MODE=read-only`） |
| `agent.profile` | `headless` | headless 用的 profile |
| `agent.persona` | 简洁自然 | 口吻补充说明 |
| `agent.timeoutSeconds` | `240` | 单次生成超时（秒）。**查资料型回答通常要 1–2 分钟**，别调太小 |

**开起来的最小步骤**：`enabled=true` → 加一条 `contacts` → `mode=draft` → 先看草稿。

---

## 回复排版（长文字必须结构化）

`dws chat message send` 的默认消息类型就是 Markdown，钉钉客户端会渲染加粗与列表。排版分三层，**短的和长的走不同档**：

| 层 | 代码 | 做什么 |
|---|---|---|
| 提示词 | `lib/agents/headless.js` | 短回复照聊天写：私聊 ≤20 字、群聊 ≤60 字，一句话说完。长答案（>180 字）要求"先结论、再分点、段间空行" |
| 记号归一 | `lib/core/format.js` | markdown 模式统一 `###` / `- ` / `1.`，压缩空行；text 模式去掉记号、长段按句折行 |
| **出站排版** | `lib/core/format-outbound.js` | **长文字强制结构化**：首句结论加粗、并列信息转 `- ` 分点、`标签：内容` 连续段落转列表、段间补空行；短文字一个字都不改 |

出站排版的档位（`config.format`，默认开）：

| 长度 | 结果 |
|---|---|
| < 60 字（`softChars`） | 原样发出，保持"随手打字"的口吻 |
| 60–180 字 | 只压空行、规整列表行，不加粗不造分点 |
| ≥ 180 字（`longChars`）或 4 句以上 / 3 条以上并列项 | 结构化：**结论加粗** + 分点 + 段间空行 |
| 排版后会超出 `limits.maxReplyChars` | 放弃排版，保住内容完整（绝不因为排版而截断） |

同一套规则也作用于**主动发送**（工具 / 设置页 / Pulse 面板，markdown 档）与 **Pulse 聊天收件箱**（纯文本档，用 `• ` 分点）。
纯文本档不会出现 `**`，也不会用表格。幂等：同一段文字排版两次结果一致。

一个长回答的实际效果（markdown 档，钉钉会渲染成加粗/列表）：

```
**有 T2 日志的是 SQ，搜索和验价都跑通了。**

样本是 SIN–LAX 往返（SQ12 / SQ11），验价沿用 Economy Value（FF41SGL）报价，没有换品牌。

- **供应有回包**：AA、EK、QF（CERT 直连分别 200 / 33 / 100 条品牌报价）
- **无返回**：MH 报 42683 ERROR IN REDIRECTION；AC 报 401 POS not supported
- **没有权限**：EY、TG（不在 M7DD 的 NDC 授权名单）

需要哪家的原始报文我可以单独贴。
```

> 表格和代码围栏在钉钉 Markdown 里渲染不好，两处提示词都禁止模型输出它们，排版层也不会生成。

回复字数上限默认 1200（`limits.maxReplyChars`）；主动发送另有 `proactive.maxChars`（默认 2000，硬顶 8000）。

---

## 配图：表格 / 步骤图（宿主侧渲染）

模型不画图，只输出**结构化块**；插件在**宿主进程**里用 DSH 自带的 Python + Pillow 渲染成 PNG 再发（宿主不受沙箱限制，用户也不用装依赖）。

```
[[render:table|各区域订单量]]
区域 | 渠道 | 订单
华东 | 直营 | 1399
华北 | 直营 | 1344
[[/render]]
```

柱状图（用于对比，值是数字）：

```
[[render:bar|各区域订单量]]
华东 | 1399
华北 | 1344
[[/render]]
```

流程图（有先后/流转的链路）：

```
[[render:flow|工单提交的流转]]
前端提交 | 表单校验通过后上传
服务端校验 | 字段与权限检查
写入记录 | 一单一条，重复只更新
[[/render]]
```

或步骤图：

```
[[render:steps|提交签名接口做了什么]]
接收签名 | 前端一次性上传签名图、邮箱、评价
写签名记录 | 一张工单只保留一条
[[/render]]
```

| 配置 | 默认 | 说明 |
|---|---|---|
| `render.enabled` | `false` | 打开后模型可以输出渲染块 |
| `render.maxBlocks` | `1` | 单条回复最多几张配图 |
| `render.maxRows` | `10` | 表格/流程/步骤最多几行 |
| `render.minRows` | `3` | **少于这么多行就不出图**（防止一句话也配图） |
| `render.width` | `960` | 图片宽度（像素） |
| `render.pythonPath` | 空 | 渲染用的 Python（需 Pillow）；留空用 DSH 自带的 |

渲染块会从正文里抽掉，正文仍然能独立读；渲染失败只记审计，文字照发。渲染产物落在 `~/.dsh/data/dsh-dingtalk-self/outbox/`，随后按附件链路补发。

**什么时候画**：按**对方意图**判断，不是按数据类型一刀切。

| 对方想要 | 给什么 |
|---|---|
| 明细 / 清单 / 多列信息 | 表格（table），不画图 |
| 对比 / 谁多谁少 / 占比 / 分布 / 变化 | 柱状图（bar），正文一句话点结论 |
| 先后顺序 / 状态流转 | 流程图（flow） |
| 并列或有序的几个步骤 | 步骤图（steps） |
| 单一结论 / 一两句解释 / 概念定义 / 寒暄 | 不画 |

两层约束：提示词按上表判断；代码闸门 `render.minRows`（默认 3）会丢掉少于 3 行/步/节点的块（柱状图少于 2 项也不画）。每条回复最多一张图。

附件（`attachments.enabled`）支持工作区里已有的图片与常见文档：`png/jpg/webp/gif/pdf/docx/xlsx/csv/md/txt/zip`。

---

## 回复附带图片（附件）

钉钉的 Markdown 内联图只认**公网 URL**；本地图片只能走 `--msg-type file` 作为**文件附件**发（不是内联大图）。所以附件是「文字发完再补发文件」的两条消息。

| 配置 | 默认 | 说明 |
|---|---|---|
| `attachments.enabled` | `false` | 打开后模型可以在正文末尾用 `[[attach:相对路径]]` 引用文件 |
| `attachments.maxCount` | `2` | 单条回复最多几个附件 |
| `attachments.maxBytes` | `10485760` | 单个附件大小上限（10MB） |

安全与边界：

- 只允许 `png/jpg/webp/gif/pdf/docx/xlsx/csv/md/txt/zip`；
- 路径必须落在**工作区目录**、插件数据目录或 `outbox` 里（越界直接拒绝并记审计）；
- 路径指令会被抽出来，正文里不会出现路径（否则护栏会抹成 `[路径]`）；
- 附件被拒时**只记审计**，文字照发，不会因为一张图失败而整条不回；
- 草稿/确认模式会把附件一起存进待确认队列，人工确认发送时一并补发。

> 「让它自己生成图」目前受限：`agent.readOnly` 默认开（不能写文件），而且这台机器没有可用的沙箱后端，`bash` 在 headless 里跑不了，所以它没法跑绘图脚本生成 PNG。要走到这一步，需要关掉只读并给它一个可用的画图/渲染能力。

---

## 读对方发来的图片

钉钉消息里的图片正文就是 `[图片消息](mediaId=…)` 这种占位；`mediaId` 能换下载地址，所以插件会：

1. 从占位里取出 `mediaId`（连同 `openMessageId`、`openConversationId`），
2. `dws chat message download-media` 落到插件数据目录 `media/`（按文件头改对扩展名，`read_image` 校验扩展名），
3. 把**本机路径**写进 prompt，让回复模型用 `read_image` 打开——和你在 DSH 里发图给它是同一条链路。

`mediaId` 只在下载器内部用，**不进 prompt、不进审计**；占位符也会被剥掉。

| 配置 | 默认 | 说明 |
|---|---|---|
| `images.enabled` | `true` | 关掉就恢复旧行为：图片消息直接丢弃，不生成回复 |
| `images.maxCount` | `2` | 单轮最多看几张；超出的标「超过上限」 |
| `images.maxBytes` | `10485760` | 单张上限，超了删文件并标原因 |
| `images.keepDays` | `1` | 本地留几天，每轮顺手清理（0 = 不清理） |

前提与边界：

- 回复模型必须声明图片输入（`agent.model`，如 `deepseek-v4.1-flash-0.4#codex`）。headless profile 里的模型声明要和 desktop 一致，否则 `read_image` 会报 `does not declare image input`，模型只能如实回「图没加载出来」。
- 单聊、群里 @我 都能读；进的是同一个只读工作区，图只读当轮下载的路径。
- 下载失败、拿不到 `mediaId`、格式不是图片：都只标原因，**不抛错、不拖垮整轮**，模型会按「看不到就说看不到」回一句人话。
- 图片会发到公司网关（模型侧），本地只留 `keepDays` 天；含客票号/客户信息的截图如果需要完全不出本机，把 `images.enabled` 关掉。

---

## 会话标题：一眼看出是跟谁的对话

插件每次生成都会在绑定的工作区里留一个 DSH 会话。为了让侧栏里能分辨，会话标题被固定成：

```
【钉钉代答·赵迎凯】保养合同从 APP 提交签名到最终签收，经过哪些状态？（+1 条）
```

实现上做了两件事（`lib/agents/headless.js`）：

1. 提示词**首行**就是这条标题（DSH 的标题 fallback 取首条消息的前 N 字节）；
2. 每次运行的 overlay 里关掉标题小模型（`session-title-llm`），并把 `session-title` 的
   `fallbackMaxBytes` 精确设成首行的字节数——否则小模型会把名字改掉（实测会变成「钉钉代答简单算术问题」）。

会话数量方面：

- **真实回复**每个联系人复用一个会话（`state.sessions`），上下文连续；
- **模拟回答**每个联系人复用一个「模拟会话」（`state.simSessions`），与真实会话隔离，不再每点一次多一个。

---

## 出站标识（让对方知道是助手代答）

每条发出去的消息末尾会附一行标识，默认 `（本条由助手代答）`，可在 `设置 → 钉钉代答 → 行为设置 → 回复标识` 改或留空关闭。

- 标识前留**一个空行**（Markdown 里单换行不分段，直接紧跟会糊在最后一句后面）；
- 标识在**护栏截断之后**追加，字数上限会先给标识留空间；
- 草稿、待确认队列里存的也是带标识的正文，人工确认发出去同样带；
- 审计里会同时记录这条回复是哪个模型产生的（`config.agent.provider/model`，留空则显示为空）。

---

## 主动发送：直接给同事/群发消息

代答是「别人找你 → 你回」；主动发送是「你 → 找别人」。两个入口，都走同一条后端通道（runner 的 `POST /send`）：

| 入口 | 用法 |
|---|---|
| 设置页「主动发送」 | 选名单内的联系人/群，或搜通讯录选人 → 写正文 → 二次确认 → 发送 |
| agent 工具 `dingtalk_self_send` | 在 DSH 会话里说「帮我给张三发条消息…」，agent 用 `to` + `text` 调用；重名会返回候选，可改用 `openDingTalkId` |

行为与边界（v0.13 起与代答共用同一套硬约束）：

- **以你本人身份发出**，不转发、不换号；默认**不带**「AI 发送」角标（`proactive.aiTag`）。
- **不经过生成、不进待确认队列**：正文就是输入的内容，点发送即发出，**不可撤回**。
- **急停对两条通道都生效**：`dingtalk_self_pause` / 设置页急停一开，代答和主动发送一起停，不写审计也不发请求。
- **单聊收件人必须在代答名单里**（`proactive.allowOutsideRoster` 默认关）：
  名单外的姓名不会再去搜通讯录，名单外的 ID 直接拒绝；群里发消息按 `chatId` 放行，不受名单限制。
- **出站护栏分三档**：`via=tool` → strict（代码块/绝对路径/内网地址被改写，清理后为空整条拦）；
  `via=page|pulse` → mark（**一个字符都不改**，只在返回值和审计里回传命中项，让人自己决定）；
  关掉 `proactive.guard` 则为 off。禁用词任何档位都整条拦下。
- **频控 + 防重**：`proactive.maxPerHour`（默认 20，硬顶 200，只算成功发送）；
  同一收件人 + 同一正文在 `proactive.dedupeSeconds`（默认 120，0 关闭）内只发一次；
  调用方也可传 `idempotencyKey`（转给 `dws --idempotency-key` 并按它防重）。
- 字数上限 `proactive.maxChars`（默认 2000，硬顶 8000，**超出直接拒绝，不截断**）。
- 审计：成功 `action: "proactive"`（`via`、正文、`chars`、`guard:{level,hits}`）；
  失败 `action: "error", stage: "proactive"`；被名单/护栏/防重拦下 `action: "blocked", stage: "proactive"`。
  计数 `stats.proactive` / `stats.proactiveErrors` / `stats.proactiveBlocked`。
- 开关分工：`paused` = 停一切（两条通道）；`enabled` = 代答总开关；`proactive.enabled` = 主动发送开关。
- 暂不支持：群发多人、DING（电话/短信）、附件、定时发送。

配置项（`lib/settings.js` DEFAULTS.proactive）：

| 字段 | 默认 | 含义 |
|---|---|---|
| `enabled` | true | 主动发送总开关 |
| `maxChars` | 2000 | 单条字数上限（20–8000） |
| `aiTag` | false | 是否带 AI 角标 |
| `guard` | true | 护栏是否生效（false = off 档） |
| `allowOutsideRoster` | false | 允许给名单外的人发单聊 |
| `maxPerHour` | 20 | 每小时最多发几条 |
| `dedupeSeconds` | 120 | 同收件人同正文的防重窗口（0 = 关） |

---

## 群聊：@我 才回（v0.12 起）

私聊之外，还可以按群监听。群里**只有 @你 的消息**会被处理（数据源是 `dws chat message list-mentions`），
普通聊天不会被读、也不会被回。

配置（`groups`，与 `contacts` 并列）：

```json
{
  "groupMode": "confirm",
  "groups": [
    { "name": "项目组", "chatId": "<openConversationId>", "workspaceId": "<DSH 工作区 id>", "autoReply": false }
  ]
}
```

- `chatId` 用 `dws chat search --query "群名"` 查。
- `groupMode` 独立于私聊的 `mode`，默认 `confirm`：生成的回复只进「待确认草稿」，你点发送才进群。
- 群要真正自动发，需要 `groupMode=auto` **且** 该群 `autoReply=true`（双层保险）。
- 回复会 @ 提问人（正文里带 `<@openDingTalkId>` 占位符），并沿用同一套出站护栏与限流。

### 所有群的 @我（`groupScope=all`）

不想维护群名单时，把 `groupScope` 设成 `all`：

- 订阅层本来就收所有群的 @我；`all` 只是不再按名单丢弃，名单外群自动建目标；
- 名单外的群用 `groupDefaultWorkspaceId`（留空则用名单第一个群的工作区）生成，群名自动取；
- 启动/断线恢复后用**一次**跨群 `list-mentions` 补扫，平时只由 at-me 事件触发，不轮询；
- 机器人 @（值班提醒、工单通知、告警）会跳过，不生成草稿。
- 每个群一个 DSH 会话，上下文连续；与私聊互不干扰。

> 注意：群消息全员可见，建议先用 `confirm` 跑一段时间再考虑 `auto`。

### Pulse 聊天收件箱

在独立 runner 的 `config.json` 设 `chatInboxEnabled: true` 后，现有订阅会另外把收到的私聊及任意群的 `@我` 写入本机收件箱（最多 400 条），不要求发送人或群在代答配置里。普通群消息不做后台采集。原有 AI 工作区绑定、拟稿范围和审批模式均不改变。

Pulse 可以按当前登录账号搜索可达联系人或群、按需读取选中会话的最近消息，以及人工确认后发送纯文本。发送等待钉钉回执，不确定时不自动重发。此入口只接受本机 Pulse 的请求。

v0.13 起这条入口与主动发送共用同一套门禁：急停同样生效、单聊同样要求在代答名单里（群放行）、同受
`proactive.maxPerHour` 频控、正文按 **mark** 档过护栏（不改写，命中项写进审计）。请求本身仍用
`requestId` 保证幂等。

## 三种模式

| mode | `autoReply` | 行为 |
|---|---|---|
| `draft` | 任意 | 只生成回复，写审计，不发送 |
| `confirm` | 任意 | 生成后进待确认队列，用工具 `dingtalk_self_confirm` 发送或丢弃 |
| `auto` | `true` | 过策略检查后直接发送 |
| `auto` | `false` | 仍然只出草稿（双层保险，不会误发） |

---

## 生成回复用哪个模型、能不能改文件

这两件事都在 `设置 → 钉钉代答 → 行为设置 → 生成回复` 里：

| 项目 | 行为 |
|---|---|
| 模型 | 下拉选 provider + model（宿主 `/api/models` 提供清单）。留空 = **跟随 DSH 当前默认模型**；选定后每次生成用 `--patch` 临时覆盖 `agent-default-model`，不改 profile 里的持久配置 |
| 推理档位 | 可选 low/medium/high/max，留空交给模型默认 |
| 只读 | 默认开。实现是给 headless 子进程注入 `DSH_PERMISSION_MODE=read-only`（headless profile 的 `sandbox-policy` 本身就吃这个变量）。实测：让模型写文件会被沙箱拒绝 |

两个实现细节（都在没有 GUI 的情况下验证过）：

- **凭据**：headless bundle 把 `credentials` / `authorization` 两个插件禁用了（官方注释：one-shot jobs use launch-time credentials），
  子进程只认环境变量。插件因此从 `$DSH_HOME/.credentials.yaml` 的 `refs` 段读出形如 `DEEPSEEK_API_KEY` / `MAGPIE_GATEWAY_KEY`
  的键，在 spawn 时注入子进程环境（只在内存转发，不落盘、不打日志）。
- **为什么不能"跟随某个工作区"**：DSH 里模型不是工作区的属性，而是「profile 默认 + 每个会话自己选」。
  插件生成发生在独立子进程里，没有你的 GUI 会话，所以只能指定到 profile 级默认。

---

## 统一出站台账（v0.14）

四条出站入口（代答确认 / 主动发送·agent / 主动发送·人 / Pulse 聊天收件箱）最后都走
`lib/core/outbound.js` 的 `deliver()`：**成败都记账**，所以"AI 今天到底替我发了什么"只有一个地方要看。

每条台账记：`ts` / `intent`（reply|proactive）/ `via`（auto|confirm|tool|page|pulse）/ `contact` /
`kind` / `target`（chatId 或 openDingTalkId，供对账）/ `chars` / `preview`（前 80 字）/ `guard:{level,hits}` /
`ok` / `messageId`（成功后从回包挖出来的，可回钉钉核对）/ `error`（失败原因）。保留最近 500 条。

```bash
# 看最近 24 小时发了什么（只读台账，不碰钉钉）
node scripts/reconcile-outbound.mjs --list --hours 24

# 与钉钉侧对账：找"旁路发送"和"台账里有但没落地"
node scripts/reconcile-outbound.mjs --hours 24
```

对账原理：钉钉回包里 `messageAiSendFlag="DWS"` 表示这条是**经 DWS CLI 发出**的（插件或人手动调 CLI 都算），
空值表示手机/网页发的。于是「DWS 标记 + 台账没有」= 旁路；「台账有 + 钉钉没有」= 没落地。
对账窗口要选在台账启用之后，否则更早的 DWS 消息会被误判成旁路。

查询接口（宿主 API，需重启 DSH 后可用）：

```bash
curl -s "http://127.0.0.1:<DSH端口>/dsh-dingtalk-self/api/outbound?limit=20"
curl -s "http://127.0.0.1:39217/outbound?since=<ISO>&limit=20"   # runner 直连，立即可用
```

工具 `dingtalk_self_status` 也带 `recentOutbound`（最近 10 条），会话里问一句就能看到。

## 出站护栏（本方案最关键的安全措施）

「仅可查看」只挡住 agent **改**文件，挡不住它把工作区里的**代码读出来发给你同事**。所以发送前一定过一道减法。
v0.13 起同一套检测有三种处置档位（`guardLevelFor(via)`）：**strict**（agent 写的内容，改写/拦截）、
**mark**（人写的内容，只回报命中项、一个字符都不改）、**off**（`proactive.guard=false` 或 `guard.enabled=false`）。

| 规则 | strict 档效果 | mark 档效果 |
|---|---|---|
| 删代码围栏 | ```` ``` ```` 包起来的内容整段删掉（含未闭合的） | 只标记 `code` |
| 删行内代码 | `` `x` `` 删掉 | 只标记 `code` |
| 抹绝对路径 | `/Users/...`、`C:\...` → `[路径]` | 只标记 `path` |
| 抹内网地址 | `127.0.0.1`、`localhost`、`*.local` → `[链接]` | 只标记 `internal-url` |
| 禁用词 | 命中即整条拦下不发，写审计 | 同样整条拦下 |
| 长度上限 | 超出截断 | 不截断（主动发送另有 `maxChars` 硬拒） |

清理后若为空（原文全是代码/路径），**不发送**，记审计。命中项写进返回值与审计 `guard.hits`，
Pulse 面板可据此在发送前提示「这条含代码/内网地址」。

---

## 已验证 / 未验证

**已验证（本机，235 个自动化用例 + 真机浏览器）**
- 护栏：剥代码块、抹路径、抹内网地址、禁用词、全代码拦截、截断、可关闭
- 策略：静默时段（含跨零点）、每小时上限、最小间隔、只认对方消息
- 主流程：草稿 / 确认 / 自动三档、`autoReply` 双层保险、自发消息过滤、去重、连发合并、合并窗口、生成失败保留、发送失败不重试、SKIP、护栏拦截留审计、未启用/空名单/急停、非文本跳过
- dws 参数：`--ai-tag=false`、`--idempotency-key`、`--open-dingtalk-id`、`--direction newer`

**真机验证（DSH 0.2.1-rc.3，临时 profile 独立实例，端口 53555）**

- 设置侧栏出现「钉钉代答」，页面完整渲染（见上方截图）
- `dws 未登录` 状态与原因正常显示；一键自检六项全部返回
- 急停 → 生成 `PAUSE` 文件、状态变「已暂停」、toast 提示
- 打开总开关 → 保存 → 写出 `config.json`、配置来源切到「状态目录 config.json」
- 五个 HTTP 端点用 curl 直连验证（state / config / pause / confirm / diagnose）

**已确认的限制（重要）**

1. **本版本没有「自动生成设置页」。** 0.2.1-rc.3 的 `settings` 服务对象上没有 `register`，
   `describe()` 也只返回内置命名空间，所以插件必须自带客户端页（已实现）。
   `Config` 仍然导出，留给 Loader 校验与未来版本使用。
2. **`agent.kind=session` 未适配完成** —— 会话创建 `sessions.create({ workspaceId, agentPreset })` 已确认；但「注入 prompt 并取答复」的方法因 DSH 版本而异，代码里做了能力探测，探测不到会明确报错并提示切 `headless`。**默认走 `headless`。**

**未验证（需要你的账号才能确认）**

3. **`--ai-tag=false` 服务端是否真去掉角标** —— 参数已确认存在，实际效果需你发一条真实消息目视确认。这是整个方案成立的前提。
4. **真实私聊收发** —— 需要先 `dws auth login`，再用一条真实私聊走完「收 → 生成 → 发」。
5. **日常 desktop profile 里的实际加载** —— 本机 desktop profile 由 Electron 独占，CLI 无法 `--dump-config`，只能重启 App 后看设置页与 `boot.log`。

**已修复的两个健壮性问题**

- `@deepseek-ai/schemastery` 解析不到会让**整个插件加载失败**（连带轮询与护栏全部失效）。已改为可选依赖：解析不到就用纯对象默认值，插件照常挂载。
- 状态目录不可写（只读 home / 沙箱）会让 `apply()` 抛 `EPERM` **导致挂载失败**。已改为降级到内存存储，并在日志里明确告警。

---

## 排障

**装完没反应 / 不确定有没有在跑**
先看设置页状态卡的「上次检查」一行（来自 `lastCycle`），或点「立即检查一次」：它会明确告诉你
读了几条、有没有新私聊、有没有生成草稿。三种常见情况：

1. **总开关没开** —— `enabled=false`，插件一次都不会跑（`state.json` 不会刷新）。
2. **首次启用看不到历史消息** —— 首次只回看 `initialLookbackSeconds`（默认 15 分钟）。
3. **模式是 confirm** —— 回复只进「待确认草稿」，要你手动点发送，不会自动发出去；
   想全自动需要 `mode=auto` 且该联系人/分组开启「允许真实发送」。

看 DSH 控制台是否打印 `[dingtalk-self] 已加载`。没有就是挂载失败，检查 profile 是否重启。

**工具注册失败**
插件用 `try/catch` 包了工具注册，失败只告警不影响轮询；`dingtalk_self_status` 不可用时改用审计日志/设置页。

**审计里出现 `dsh 退出码 1: session "dshdt-…" does not exist`**
0.2.1 的 headless runner 里 `--session-id` **只能接管已存在的会话**（不会新建）。
0.2.2 起插件这样处理：每个联系人第一次生成时用 `--json` 跑，从首行 `session` 事件里拿到新建的会话 id
并存进 `state.sessions`，之后再用 `--session-id` 续上同一段上下文；若会话丢失则自动新建一次。

**审计里出现 `[generate] dsh 进程错误：spawn dsh ENOENT`**
宿主进程的 PATH 里没有 `dsh`（它不是全局安装，只在 App 包内）。0.2.1 起会自动按
「配置的 dshCliPath → `DSH_CLI` 环境变量 → App 包内 CLI → `/opt/homebrew/bin` → `/usr/local/bin`」
找真实存在的绝对路径；「环境诊断」里也新增了「dsh CLI（生成回复用）」一项。
还找不到就在配置里填 `dshCliPath`。

**发不出去：`cannot resolve --user ... to openDingTalkId`**
把该联系人的 `openDingTalkId` 填进配置，代码会优先用它。

**sandbox / EPERM**
在 Agent 沙箱里跑 `dws` 会失败，所有 `dws auth` 类操作请在你自己终端执行。

---

## 开发

```bash
node --test test/core.test.js test/plugin.test.js test/plugin-http.test.js test/rpc.test.js test/headless.test.js
```

核心逻辑全部与宿主解耦（`adapters` 注入）；`test/plugin-http.test.js` 用假 ctx 跑真实的 `apply()`，
所以不需要装进 DSH 也能覆盖「设置命名空间 + HTTP 路由 + 配置读写 + 工具注册」这条线。

### 不改你日常 profile 的验证方式

用一个临时 `DSH_HOME` 起一个独立实例（不同端口，互不影响）：

```bash
export DSH_HOME=/tmp/dshdt-verify-home
DSH="/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh"

"$DSH" --profile verify --from-default-profile web --dump-config   # 造 profile
"$DSH" plugin --profile verify add ~/projects/dsh-dingtalk-self
"$DSH" --profile verify --port 53555 --no-open                      # 启动，输出的 URL 带 token

curl -s -b cookie.txt http://127.0.0.1:53555/dsh-dingtalk-self/api/state   # 先访问一次带 token 的 / 拿 cookie

# 清理
kill $(lsof -ti tcp:53555); rm -rf /tmp/dshdt-verify-home
```

改完宿主代码必须重启这个实例（实测 Host 侧没有热重载）；改客户端代码刷新页面即可。
