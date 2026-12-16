# 飞书机器人配置接入 SuperAgent 完整教程

本文说明如何把飞书企业自建应用中的机器人接入 SuperAgent，并使用飞书长连接接收消息、更新流式卡片、处理决策/确认/排队按钮、收发图片与文件，以及配置飞书原生语音识别或外部 ASR。

> **核心结论：不需要公网服务器。** SuperAgent 使用飞书官方 SDK 的 `Lark.WSClient` 建立 WebSocket 长连接接收事件与卡片回调；运行 SuperAgent 的机器只要能出站访问飞书开放平台即可，不需要公网 IP、域名、HTTPS 证书、Webhook 地址或内网穿透。

## 1. 适用前提与接入原理

### 1.1 适用前提

- 一个可以创建企业自建应用的飞书企业；你需要应用创建/配置权限，发布版本时可能需要企业管理员审批。
- 已按 [README.zh-CN.md](../README.zh-CN.md) 启动 SuperAgent（Web 控制台或桌面端均可），并能打开「设置 → 系统 → 消息通道」。
- 当前实现固定使用飞书中国版域名 `Lark.Domain.Feishu` 和企业自建应用类型 `Lark.AppType.SelfBuild`；本教程不适用于未改源码的 Lark 国际版。
- 仅需飞书长连接和消息 API，无需在 SuperAgent 中填写事件加密 Key、Verification Token 或 Webhook 地址。

### 1.2 数据流向

```text
飞书客户端（单聊/群聊）
        │
        ▼
飞书开放平台
        │  WebSocket 长连接（Lark.WSClient）
        │  im.message.receive_v1 / card.action.trigger
        ▼
SuperAgent FeishuChannelAdapter
        │
        ▼
ChannelManager → Orchestrator（鹈鹕助理 / 项目 Commander）
        │
        ▼
飞书 REST OpenAPI（发送文本/卡片/图片/文件、更新卡片、Typing 表情等）
        │
        ▼
飞书客户端
```

SuperAgent 代码中，入站消息事件与卡片回调都注册在同一个长连接客户端上；出站回复通过 `im.message.create` / `im.message.patch` / CardKit API 发回飞书，不需要飞书主动访问 SuperAgent。

## 2. Step 1：创建飞书企业自建应用并开启机器人能力

1. 登录 [飞书开放平台](https://open.feishu.cn/app)，进入「开发者后台」。
2. 点击「创建企业自建应用」，填写应用名称、描述和图标。建议名称直接使用「鹈鹕助理」或团队约定的机器人名称。
3. 进入应用详情页，打开「添加应用能力」→「机器人」，启用机器人能力。
4. 进入「凭证与基础信息」，复制以下两个值：
   - **App ID**：以 `cli_` 开头，例如 `cli_xxxxxxxxxxxxxxxx`。
   - **App Secret**：应用密钥，仅在服务端保存，**不要提交到 Git、截图外传或写入文档**。
5. 如果后续在飞书后台重置了 App Secret，需要回到 SuperAgent 设置页重新填写并保存，长连接才会用新凭证重连。

> **提示**：SuperAgent 设置页会校验 App ID 必须以 `cli_` 开头。App Secret 输入后失焦自动保存；页面不会回显已保存的 Secret，留空表示保持原值。

## 3. Step 2：配置权限清单

### 3.1 代码内置的批量权限 JSON

SuperAgent 设置页「消息通道 → 配置引导与所需权限」提供**一键复制批量导入权限**按钮，复制内容与下面这段完全一致（`tenant` 为应用身份权限，`user` 为空）：

```json
{
  "scopes": {
    "tenant": [
      "im:message",
      "im:message:readonly",
      "im:message:send_as_bot",
      "im:message:update",
      "im:message.reactions:write_only",
      "im:resource",
      "cardkit:card:write",
      "speech_to_text:speech"
    ],
    "user": []
  }
}
```

在飞书开发者后台进入「权限管理」，可直接粘贴上述 JSON 批量导入，也可按下面的表格逐项搜索添加。

### 3.2 核心必填权限

| Scope | 飞书权限名称 | 在 SuperAgent 中的用途 | 代码实际调用的接口 | 缺失后的影响 |
| --- | --- | --- | --- | --- |
| `im:message` | 获取与发送单聊、群组消息 | 机器人基础消息能力；覆盖消息收发、读取、资源下载与表情回应等多个接口的权限校验 | `im.message.create`、`im.message.reply`、`im.message.patch`、`im.message.get`、`im.messageResource.get`、`im.messageReaction.create` / `delete` | 消息收发、读取或卡片更新等基础能力不可用 |
| `im:message:readonly` | 获取单聊、群组消息 | 读取消息内容，用于引用回复摘要、合并转发文本提取，以及下载图片/文件/语音资源 | `im.message.get`、`im.messageResource.get` | 引用回复和合并转发可能无法提取；消息资源读取可能失败 |
| `im:message:send_as_bot` | 以应用的身份发消息 | 以机器人身份发送文本、卡片、图片、文件消息，以及回复消息 | `im.message.create`、`im.message.reply`、`im.message.patch` | 无法向用户/群聊发送或回复消息 |
| `im:message:update` | 更新消息 | 原位更新已发送卡片；CardKit 不可用时降级为 patch 刷新；更新排队状态卡 | `im.message.patch` | 卡片无法原位更新，降级路径和排队卡刷新会失败 |
| `im:message.reactions:write_only` | 发送、删除消息表情回复 | 给用户消息添加/移除 `Typing` 表情，提示机器人正在处理 | `im.messageReaction.create`、`im.messageReaction.delete` | 降级：不显示 `Typing` 表情，但不阻断主对话（代码按 best-effort 处理） |
| `cardkit:card:write` | 创建与更新卡片 | 创建 Card 2.0 流式卡片（初始 `streaming_mode: true`）、更新卡片元素、通过 `card.settings` 关闭 `streaming_mode` 并写入最终卡片 | `cardkit.v1.card.create`、`cardkit.v1.card.settings`、`cardkit.v1.card.update`、`cardkit.v1.cardElement.content` | 流式卡片不可用，自动降级为 `im.message.create` + `im.message.patch` 的静态卡片；若 `im:message:update` 也缺失，卡片无法刷新 |

> 飞书的多个消息接口支持“多选一”权限（例如发送消息可用 `im:message` 或 `im:message:send_as_bot`，更新消息可用 `im:message`、`im:message:send_as_bot` 或 `im:message:update`）。SuperAgent 内置批量 JSON 同时申请上述全部 8 个 Scope，避免不同接口和旧版后台的权限差异。

### 3.3 扩展可选权限（图片/文件/语音转写）

| Scope | 飞书权限名称 | 在 SuperAgent 中的用途 | 代码实际调用的接口 | 未开通时的表现 |
| --- | --- | --- | --- | --- |
| `im:resource` | 获取与上传图片或文件资源 | 上传并发送图片/文件：小图优先走原生图片消息，其他附件走文件消息 | `POST /open-apis/im/v1/images`（`im.image.create`）、`POST /open-apis/im/v1/files`（`im.file.create`） | 可收发文本/卡片，但发送图片或文件失败；接收消息中的图片/文件/语音下载接口由 `im:message` / `im:message:readonly` 覆盖 |
| `speech_to_text:speech` | 语音识别 | 使用飞书原生语音识别转写语音消息，复用当前应用，无需额外 Key | `POST /open-apis/speech_to_text/v1/speech/file_recognize`（`speech_to_text.v1.speech.fileRecognize`） | 飞书原生 ASR 不可用，语音消息会收到权限/失败提示；可改用外部 OpenAI 兼容 ASR 或关闭识别 |

### 3.4 代码实际调用的飞书 OpenAPI 全表

下表按代码真实调用列出所有飞书 OpenAPI，以及对应的权限校验关系：

| OpenAPI（HTTP 方法与路径） | SDK 调用 | 对应 Scope | 必填/可选 | 代码中的用途 |
| --- | --- | --- | --- | --- |
| `POST /open-apis/im/v1/messages` | `im.message.create` | `im:message` 或 `im:message:send_as_bot` | 必填 | 发送文本、交互卡片、图片、文件消息；流式卡片发送时引用 `card_id` |
| `POST /open-apis/im/v1/messages/:message_id/reply` | `im.message.reply` | `im:message` 或 `im:message:send_as_bot` | 必填（排队状态卡按需使用） | 将排队状态卡片作为原消息的回复发送 |
| `PATCH /open-apis/im/v1/messages/:message_id` | `im.message.patch` | `im:message`、`im:message:send_as_bot` 或 `im:message:update` 任一 | 必填 | 原位更新卡片；作为 CardKit 失败后的降级更新路径 |
| `GET /open-apis/im/v1/messages/:message_id` | `im.message.get` | `im:message` 或 `im:message:readonly` | 可选（引用/合并转发） | 读取被引用消息或合并转发消息以提取文本 |
| `GET /open-apis/im/v1/messages/:message_id/resources/:file_key` | `im.messageResource.get` | `im:message` 或 `im:message:readonly`（代码清单同时包含 `im:resource`） | 可选（收图片/文件/语音时） | 下载入站图片（`type=image`）、文件/语音（`type=file`） |
| `POST /open-apis/im/v1/messages/:message_id/reactions` | `im.messageReaction.create` | `im:message` 或 `im:message.reactions:write_only` | 可选（best-effort） | 给消息添加 `Typing` 表情 |
| `DELETE /open-apis/im/v1/messages/:message_id/reactions/:reaction_id` | `im.messageReaction.delete` | `im:message` 或 `im:message.reactions:write_only` | 可选（best-effort） | 处理结束或语音失败后移除 `Typing` 表情 |
| `POST /open-apis/im/v1/images` | `im.image.create` | `im:resource` | 可选（发图） | 上传小于等于 10 MB 的受支持图片，作为原生图片消息发送 |
| `POST /open-apis/im/v1/files` | `im.file.create` | `im:resource` | 可选（发文件） | 上传文件消息；图片上传失败或图片超过 10 MB 时也回退到此接口 |
| `POST /open-apis/cardkit/v1/cards` | `cardkit.v1.card.create` | `cardkit:card:write` | 必填（流式卡片） | 创建 CardKit 2.0 流式卡片实体 |
| `PATCH /open-apis/cardkit/v1/cards/:card_id/settings` | `cardkit.v1.card.settings` | `cardkit:card:write` | 必填（流式卡片） | 关闭 `streaming_mode`（创建卡片时初始开启） |
| `PUT /open-apis/cardkit/v1/cards/:card_id` | `cardkit.v1.card.update` | `cardkit:card:write` | 必填（流式卡片） | 写入最终 Card JSON 2.0，或异常时写错误卡片 |
| `PUT /open-apis/cardkit/v1/cards/:card_id/elements/:element_id/content` | `cardkit.v1.cardElement.content` | `cardkit:card:write` | 必填（流式卡片） | 流式更新 Markdown 元素内容（元素 ID `stream_md`） |
| `POST /open-apis/speech_to_text/v1/speech/file_recognize` | `speech_to_text.v1.speech.fileRecognize` | `speech_to_text:speech` | 可选（原生语音转写） | 将 OGG/Opus 解码为 16 kHz PCM 后调用飞书原生语音识别 |

补充说明：

- 长连接接收 `im.message.receive_v1` 与 `card.action.trigger` 由 `Lark.WSClient` 完成，不属于上述 REST OpenAPI，也不需要额外填写 Webhook URL。
- 外部 ASR 调用的是用户配置的 OpenAI 兼容接口 `POST <Base URL>/audio/transcriptions`（若 Base URL 已以 `/audio/transcriptions` 结尾则直接使用），不经过飞书 OpenAPI，也不需要飞书权限 Scope。
- 如果在飞书后台订阅 `im.message.receive_v1` 时，控制台按当前版本的事件权限模型提示补充单聊/群聊接收权限，按控制台提示补充对应接收 Scope 并重新发布即可；SuperAgent 代码实际收发与更新使用的权限以上表为准。

## 4. Step 3：配置事件订阅与卡片回调

### 4.1 先启动 SuperAgent 长连接，再在飞书后台保存（重要顺序）

飞书后台选择“使用长连接接收事件/回调”并保存时，会检测当前应用是否已有活跃的 WebSocket 长连接。**正确顺序是先在 SuperAgent 启动连接，再回飞书后台保存订阅**：

1. 在 SuperAgent 打开 **设置 → 系统 → 消息通道**。
2. 填入 App ID / App Secret，打开「飞书机器人（长连接）」开关。
3. 等待状态徽章变为 **已连接**（若显示「连接异常」，先排查 App ID/Secret、机器人能力、网络和外网访问）。
4. 再进入飞书开发者后台「事件与回调」保存长连接事件订阅和卡片回调。

> **常见坑**：如果先在飞书后台保存长连接订阅，SuperAgent 还没有建立连接，飞书后台可能提示未检测到长连接或保存失败。此时不要反复改事件配置，先回 SuperAgent 确认状态为「已连接」，再回飞书后台重新保存。

### 4.2 配置事件订阅 `im.message.receive_v1`

1. 飞书开发者后台 → 应用详情 → **事件与回调** → **事件订阅**。
2. 订阅方式选择 **使用长连接接收事件**（不要选择“将事件发送至开发者服务器”或 Webhook）。
3. 添加事件：**消息与群组 → 接收消息 v2.0**，事件名必须为 `im.message.receive_v1`。
4. 保存配置。

SuperAgent 收到该事件后进入 `handleIncomingEvent`，按 `message_id` 做 10 分钟去重（最多缓存 500 条），并立即返回 ACK，再异步处理业务，避免超过飞书 3 秒的 ACK 超时限制。当前支持处理的入站消息类型：

- `text`：纯文本，自动清理 `<at>` / `@_user_N` 提及占位符；
- `image`：图片，下载到本地上传目录并作为图片附件交给会话；
- `post`：富文本，提取文本段落与内嵌图片；
- `file`：文件，流式下载到本地上传目录；
- `audio`：语音，下载并按 ASR 配置转写；
- `merge_forward`：合并转发，读取并提取文本（最多约 1500 字）。

其他未支持类型会收到提示卡片：「暂不支持该消息类型」，建议改发文字、语音、图片或文件。

### 4.3 配置卡片回调 `card.action.trigger`

1. 飞书开发者后台 → 应用详情 → **事件与回调** → **回调配置**。
2. 订阅方式选择 **使用长连接接收回调**（不要选择 Webhook / 请求网址）。
3. 添加回调：**卡片回传交互**，回调名必须为 `card.action.trigger`。
4. 保存配置。

SuperAgent 通过 `card.action.trigger` 支撑以下交互，并返回 toast 与更新后的卡片：

| 交互 | 卡片上的按钮 | 回调 `action.value` 关键字段 | 处理结果 |
| --- | --- | --- | --- |
| 待决策选项 `1-4` 或 `A-D` | `选 1`、`选 1（推荐）`、`选 A` 等（最多 4 个） | `kind: 'decision'`、`key` / `choice`、`replyText`、`sessionId`、`projectId` | 将选项文本回发给目标会话；数字选项回复 `1-4`，字母选项回复小写 `a-d`；卡片原位更新为已选择状态并移除按钮 |
| 确认按钮 | `确认`、`取消` 或 `[[confirm:自定义1\|自定义2]]` 指定的标签 | `kind: 'confirm'`、`key`、`choice`、`replyText`、`sessionId`、`projectId` | 将用户点击的按钮文案回发给目标会话，toast 提示「已提交 ...，正在执行…」 |
| 排队卡片「插队执行」 | `插队执行` | `action: 'queue_interrupt'`、`sessionId`、`queueItemId` | 调用 `steerQueuedMessage` 将该排队消息插队执行，卡片原位切换为处理中 |
| 排队卡片「取消排队」 | `取消排队` | `action: 'queue_cancel'`、`sessionId`、`queueItemId` | 调用 `removeQueuedMessage` 移除排队项，卡片更新为「已取消排队」并移除按钮 |

交互权限与幂等行为：

- 只有已绑定白名单的 `open_id` 才能点击按钮；未绑定用户会收到 toast「未授权用户，请先配对绑定」。
- 同一个决策卡片重复点击会返回 toast「该决策已提交，无需重复点击」。
- 排队项已开始处理或已取消时再点击，会返回 toast「该消息已开始处理或已取消」等状态提示。
- 回调处理异常时返回 toast「处理失败，请稍后再试」；未注册处理器时返回「该操作暂不支持」。

### 4.4 卡片按钮如何触发

SuperAgent 的卡片回复会根据 Markdown 内容自动生成按钮，不需要用户手动配置：

1. **决策选项**：只在独立的 `待决策` 标题/标签行下解析，最多 4 个不重复选项，支持 `1-4` 与 `A-D`，例如：

   ```markdown
   ### 待决策
   1. 方案一（推荐）
   2. 方案二
   ```

   或：

   ```markdown
   待决策：
   A. 方案一
   B. 方案二
   ```

   含「推荐」的选项会成为高亮按钮，按钮文案为「选 1（推荐）」/「选 A（推荐）」。普通编号列表如果没有出现在 `待决策` 块中，不会变成按钮。

2. **确认按钮**：Agent 在回复中使用独立一行的 `[[confirm:确认|取消]]`、`[[confirm:继续|取消]]` 或 `[[confirm]]` 指令，SuperAgent 会将其转换为最多 4 个确认按钮。代码块和行内代码中的指令不会解析。

3. **排队按钮**：当目标会话正忙、新消息进入队列时，SuperAgent 会自动发送排队状态卡「已加入队列（第 N 位），等待当前任务完成」，并附上「插队执行」「取消排队」两个按钮。

## 5. Step 4：配置可用范围、创建版本并发布上线

1. 进入飞书开发者后台 → **应用发布 → 版本管理与发布**（不同后台版本菜单名可能略有差异，通常在「版本管理与发布」中）。
2. 点击 **创建版本**，填写版本号与更新说明。
3. 在 **可用范围** 中至少加入需要使用机器人的用户；如果使用群聊，确保机器人已被拉入群且群内允许机器人发言。单人自用建议先只加入自己，验证通过后再扩大范围。
4. 保存并提交发布；如企业开启应用审核，等待管理员审批通过。
5. 发布完成后，在飞书客户端搜索应用名称或从工作台打开机器人，确认可以进入单聊。

> **必须重新发布：** 每次新增/修改权限、事件订阅或卡片回调后，都必须重新「创建版本并发布」。只在后台保存但没有发布新版本，旧版本不会获得新权限/新事件，表现为机器人不回复、按钮无回调或语音识别报权限不足。

## 6. Step 5：在 SuperAgent 设置页填入配置并完成端到端验收

### 6.1 菜单路径与字段说明

打开 SuperAgent Web 控制台（或桌面端）→ 左下角 **设置** → 左侧导航 **系统 → 消息通道**。连接成功后，左侧「消息通道」导航项会显示 `●` 圆点标记。

页面字段与行为如下（均为失焦自动保存，没有单独的“保存”按钮）：

| 页面区域 | 字段/控件 | 说明与校验 |
| --- | --- | --- |
| 飞书机器人（长连接） | 启用开关 | 打开后使用 App ID / App Secret 启动长连接；关闭后状态变为「未启用」并停止连接 |
| 飞书机器人（长连接） | 状态徽章 | 可选状态：`已连接`（绿色）、`连接中`、`连接异常`（红色）、`未启用`、`未连接` |
| 飞书机器人（长连接） | 刷新状态 | 重新拉取服务端状态；连接状态也会通过 WebSocket `channel.status` 自动推送 |
| 凭据与推送 | App ID | 必须以 `cli_` 开头；格式错误会提示「App ID 需以 cli_ 开头」，为空且未启用/未保存时提示「App ID 不能为空」 |
| 凭据与推送 | App Secret | 密码输入框，支持「显示/隐藏」；占位文案为「输入 App Secret」或「已保存密钥，留空则保持不变」。留空不会清除已保存密钥 |
| 凭据与推送 | 将 Operator 异常巡视预警主动推送到飞书 | 默认开启；开启后，已绑定的主人私聊会话会收到「巡视预警 · ...」卡片。需要通道已连接且已绑定主人私聊 |
| 语音转文字（ASR） | 飞书自带识别（推荐） / 外部 OpenAI 兼容 ASR / 关闭语音识别 | 三段式切换，详见第 7 节；默认使用「飞书自带识别（推荐）」 |
| 语音转文字（ASR） | 接口 Base URL | 仅在「外部 OpenAI 兼容 ASR」下显示；占位示例 `https://api.siliconflow.cn/v1` |
| 语音转文字（ASR） | API Key | 仅在外部 ASR 下显示；密码输入框，占位文案「输入 API Key」或「已配置，留空保持不变」 |
| 语音转文字（ASR） | 模型名 | 仅在外部 ASR 下显示；占位示例 `FunAudioLLM/SenseVoiceSmall 或 whisper-1` |
| 安全白名单与配对绑定 | 已绑定 open_id / 解绑 | 列出已绑定的主人 `open_id`；未绑定时显示「暂未绑定主人 open_id」 |
| 安全白名单与配对绑定 | 配对码 / 一键复制 / 生成新配对码 | 页面显示 `/bind <6位配对码>`；配对码有效期 15 分钟；未绑定且已启用时自动生成 |
| 配置引导与所需权限 | 展开引导 / 一键复制批量导入权限 | 展开后显示权限与事件配置步骤；复制上面第 3.1 节的完整 JSON |

**连接测试方式**：页面没有单独的“测试连接”按钮。正确验证方式是：

1. 填好 App ID 和 App Secret，打开启用开关，等待状态变为 **已连接**；
2. 若状态为 **连接异常**，页面会显示服务端返回的 `lastError`（例如「请填写飞书 App ID 与 App Secret」或飞书连接失败信息）；
3. 状态变为 **已连接** 后，用飞书真实发送消息做端到端验收；如果长时间未连接，先确认运行 SuperAgent 的机器能出站访问飞书开放平台。

### 6.2 绑定主人（白名单与主动推送）

SuperAgent 对入站消息有硬白名单：未绑定的飞书账号发送消息时，机器人只回复：

```text
未授权，请先在 Super Agent 设置 → 消息通道 获取配对码并发送 `/bind 配对码` 完成绑定
```

> 提示文案中的「设置 → 消息通道」为运行时报错里的简称；设置页完整路径为「设置 → 系统 → 消息通道」。

绑定步骤：

1. 在 SuperAgent「消息通道 → 安全白名单与配对绑定」点击 **一键复制**，得到 `/bind <配对码>`。
2. 在飞书客户端打开机器人单聊，发送该命令（15 分钟内有效）。
3. 绑定成功后机器人会发送卡片「飞书通道 · 绑定成功」，显示已绑定的 `open_id`；同时该单聊的 `chat_id` 会被记为主人私聊会话，用于接收 Operator 巡视预警等主动推送。
4. 如配对码过期，返回设置页点击「生成新配对码」后重新复制；如要更换主人，点击对应 `open_id` 的「解绑」，再重新绑定。

> **建议使用单聊完成绑定。** 代码只有在收到的消息为单聊（`chat_type === 'p2p'`）时才会设置主人私聊 `primaryChatId`；只在群聊中执行 `/bind` 不会建立主动预警推送所需的私聊会话。

### 6.3 端到端验收清单

完成绑定后，按下面清单逐项验证：

| 验收项 | 操作 | 预期结果 |
| --- | --- | --- |
| 文本对话 | 在单聊中发送「你好」或任意问题 | 消息旁出现 `Typing` 表情；随后收到机器人回复卡片；普通完成回复不显示多余标题，错误回复显示红色错误卡片 |
| 流式卡片 | 发送一个需要多步处理的问题（例如让 Commander 分析一个项目） | 若未在约 1.2 秒内完成，会创建 Card 2.0 流式卡片并持续在原卡片更新内容；最终卡片包含折叠执行轨迹、耗时/脚注（项目 Commander 回复会带脚注）及按钮 |
| 决策按钮 | 让 Agent 输出一个独立 `待决策` 块，列出 `1-4` 或 `A-D` 选项（最多 4 个） | 最终卡片出现「选 1（推荐）」「选 2」或「选 A」等按钮；点击后收到 toast「已选择 …，正在执行…」，原卡片标记已选择并移除按钮；重复点击提示「该决策已提交，无需重复点击」 |
| 确认按钮 | 触发包含独立一行 `[[confirm:确认\|取消]]` 或 `[[confirm]]` 的回复 | 卡片出现确认/取消按钮；点击后收到 toast「已提交 …，正在执行…」，并将按钮文案发送给会话 |
| 排队按钮 | 先发送一个耗时任务，在其执行期间再发送一条消息 | 第二条消息收到排队状态卡「已加入队列（第 N 位），等待当前任务完成」，带「插队执行」「取消排队」按钮；点击「取消排队」后卡片变为「已取消排队」并移除按钮；点击「插队执行」后收到 toast「已插队执行」，原卡片切换为处理中 |
| 收发图片 | 直接发送一张截图/图片；再让 Agent 通过 `[[send-file:...]]` 返回一张本地图片（≤ 10 MB） | 入站图片被下载并作为附件进入会话；出站图片若扩展名受支持（`.jpg/.jpeg/.png/.webp/.gif/.bmp/.ico/.tiff`）且 ≤ 10 MB，优先以飞书原生图片消息发送，否则回退为文件消息 |
| 收发文件 | 发送一个文件给机器人；再让 Agent 通过 `[[send-file:...]]` 返回一个本地文件（≤ 30 MB） | 入站文件被流式保存并作为附件进入会话；出站文件以附件形式发送；超过 30 MB 会提示「文件超过飞书 30 MB 发送上限，请直接在桌面端查看」 |
| 语音转写 | 发送一条 60 秒以内的飞书语音消息 | 先出现 `Typing` 表情；转写成功后最终回复卡片顶部显示 `> 🎙️ 语音转写：“...”`；若关闭语音识别，会收到「语音识别已关闭」提示卡片 |
| 快捷指令 | 分别发送 `/help`、`/status`、`/stop <op-id>`、`/p <项目名或ID> <内容>` | 分别返回指令说明、系统状态、停止 Operator 结果、派发到指定项目 Commander 的结果 |
| 主动预警 | 保持绑定单聊和通道已连接，确认「将 Operator 异常巡视预警主动推送到飞书」开启 | 触发 Operator 异常巡视时，绑定的主人单聊收到「巡视预警 · ...」卡片，卡片中附带 `/stop <op-id>` 建议 |

媒体大小与类型限制（来自真实实现）：

- 入站图片上限 15 MB；入站文件上限 200 MB；入站语音原始音频上限 10 MB。
- 出站文件上限 30 MB；出站图片上限 10 MB。图片优先尝试原生图片上传，失败或超限自动回退为文件上传；文件仍受 30 MB 限制。
- Agent 通过 `[[send-file:<path>]]` 回传文件时，只允许发送项目仓库、上传目录和用户允许的个人目录中的文件；`.pem`、`.key`、`.p12`、`.pfx`、`.kdbx`、`id_rsa`、`id_ed25519` 以及 `.ssh`、`.aws` 等敏感路径会被拒绝并提示。

## 7. Step 6：语音转写专项说明与常见踩坑排查

### 7.1 三种语音转写模式

SuperAgent 设置页「语音转文字（ASR）」提供三种模式：

| 模式 | 界面选项 | 需要填写的字段 | 依赖与限制 | 适用场景 |
| --- | --- | --- | --- | --- |
| 飞书原生 ASR | 飞书自带识别（推荐） | 无额外字段 | 需开通 `speech_to_text:speech` 并发布版本；单条音频 ≤ 60 秒、原始 OGG/Opus ≤ 10 MB；官方 SDK 标注免费版不支持调用，单租户限流 20 QPS | 希望复用当前飞书应用、语音较短、企业版本支持官方语音识别 |
| 外部 ASR | 外部 OpenAI 兼容 ASR | `接口 Base URL`、`API Key`、`模型名` | 外部接口提供 OpenAI 兼容的 `/audio/transcriptions`；原始音频 ≤ 10 MB；超时 30 秒；不强制 60 秒限制 | 飞书免费版/套餐不支持原生识别，或需要更长语音/其他识别模型 |
| 关闭 | 关闭语音识别 | 无 | 收到语音时只回复提示卡片，不执行转写 | 不需要语音输入或暂时排查 ASR 问题 |

### 7.2 飞书原生 ASR 的调用与错误处理

原生 ASR 链路如下：

1. 收到 `audio` 消息后，解析 `file_key` 和 `duration`（毫秒），先尝试添加 `Typing` 表情。
2. 通过 `im.messageResource.get`（`type=file`）下载语音文件。
3. 检查已知时长是否超过 60 秒；随后将 OGG/Opus 用纯 WASM 解码为 16 kHz 单声道 PCM（原始文件上限 10 MB，解码后另有 10 分钟保护上限），再次检查解码时长不超过 60 秒。
4. 调用 `POST /open-apis/speech_to_text/v1/speech/file_recognize`：
   - `speech.speech`：16 kHz PCM 的 Base64；
   - `config.file_id`：随机生成的 16 位文件 ID；
   - `config.format`：`pcm`；
   - `config.engine_type`：`16k_auto`。
5. 读取响应中的 `recognition_text`；成功后保留 `Typing` 表情，并在最终回复卡片顶部展示语音转写横幅；失败时移除表情并发送错误提示卡。

代码中的关键错误码与处理逻辑：

- **`99991672` 权限不足**：`isFeishuSpeechPermissionError` / `classifyFeishuError` 会识别错误码 `99991672`，以及错误消息中的 `speech_to_text`、`permission`、`权限`、`scope`、`授权` 等关键字，归类为 `permission_denied`。用户会收到类似提示：

  ```text
  飞书语音识别权限不足（错误码 code=99991672）：请在飞书开发者后台为应用开通 speech_to_text:speech 权限并重新发布应用版本后重试，或在设置中改用外部语音识别接口。
  ```

  服务端日志/detail 中会保留 `code=99991672` 与飞书返回的真实 `msg`，不会只显示 Axios 的 `ERR_BAD_REQUEST` 或 `Request failed with status code 400`。

- **免费版/套餐/版本不支持**：飞书官方 SDK 文档明确标注 `speech_to_text` 免费版不支持调用。代码会按错误消息中的「免费版、商业版、专业版、旗舰版、企业版、版本限制、版本不支持、套餐、额度、配额、quota、plan、edition、upgrade、free tier、trial、未开通、不支持、unsupported」等关键字识别版本限制（测试覆盖了 `code=99991674` 搭配「当前企业版本不支持语音识别服务」以及 `free edition quota exceeded` 等场景），归类为 `asr_failed`，提示：

  ```text
  当前飞书版本/套餐可能不支持官方语音识别接口（code=...，msg=...），可在设置中切换外部 ASR（如 Whisper / OpenAI 兼容 ASR）。
  ```

- **音频超过 60 秒**：返回 `too_long`，提示「飞书自带语音识别仅支持 60 秒以内语音（当前约 N 秒），可拆段发送或在设置中配置外部语音识别接口」。
- **解码失败 / 音频过大 / 非 OGG/Opus**：返回 `decode_failed`，提示语音解码失败，建议重新发送或改用文字。
- **未识别到有效内容**：返回 `empty`，提示未识别到有效语音内容。
- **语音下载失败或为空**：发送「语音下载失败」提示卡片。
- **ASR 关闭**：发送「语音识别已关闭」提示卡片，并引导到「设置 → 系统 → 消息通道 → 飞书 → 语音转文字」开启。
- **其他飞书业务错误**：优先从 SDK 异常的 `response.data.code` / `response.data.msg` 提取真实业务错误码和消息（兼容对象或 JSON 字符串形式的 `response.data`），再写入日志与 `detail`。

### 7.3 外部 OpenAI 兼容 ASR 的调用与配置

选择「外部 OpenAI 兼容 ASR」后，需要填写：

- **接口 Base URL**：例如 `https://api.siliconflow.cn/v1`。代码会在末尾追加 `/audio/transcriptions`；如果填写的地址已经以 `/audio/transcriptions` 结尾，则直接使用。
- **API Key**：以 `Authorization: Bearer <key>` 发送。留空不会覆盖已保存密钥；若未填写独立 API Key，服务端还会尝试从已启用的统一凭据中查找带 `openai-audio` 端点的配置作为回退。
- **模型名**：例如 `FunAudioLLM/SenseVoiceSmall` 或 `whisper-1`；留空时默认使用 `whisper-1`。

外部 ASR 请求细节：

- 以 multipart/form-data 上传原始 OGG/Opus 音频（字段名 `file`）和 `model` 字段；
- 原始音频上限 10 MB；没有 60 秒硬限制；
- 默认超时 30 秒；
- 期望响应为 JSON，并读取 JSON 的 `text` 字段；
- HTTP 非 2xx、超时、网络错误、响应无法解析或 `text` 为空，都会转成提示卡片，并在日志中记录错误信息。

### 7.4 常见踩坑排查表

| 现象 | 常见原因 | 解决方式 |
| --- | --- | --- |
| 设置页一直显示「未连接」/「连接中」，或状态「连接异常」且 `lastError` 为 `Feishu WebSocket connection failed` | App ID 或 App Secret 填错；未开启机器人能力；App Secret 已重置但 SuperAgent 未更新；运行环境无法出站访问飞书开放平台 | 核对「凭证与基础信息」中的 App ID/Secret；确认已启用「机器人」能力；更新 Secret 后重新启用；检查服务器 DNS/代理/防火墙出站访问；保存后点「刷新状态」等待「已连接」 |
| 飞书后台保存「使用长连接接收事件/回调」失败，提示未检测到长连接 | 先在飞书后台保存订阅，但 SuperAgent 尚未建立长连接；或 SuperAgent 被停用/断开 | 先在 SuperAgent 填入凭证并启用，确认状态为「已连接」；再回飞书后台保存事件和回调；如果修改过凭证，重新连接后再保存 |
| 给机器人发消息完全没反应 | 没有订阅 `im.message.receive_v1`；订阅方式不是「使用长连接接收事件」；权限或事件未发布新版本；发送者不在可用范围；发送者未绑定白名单；误用了 Lark 国际版应用 | 按第 4、5 节检查事件订阅、长连接模式和版本发布；把发送者加入应用可用范围；发送 `/bind <配对码>` 完成绑定；确认使用飞书中国版企业自建应用 |
| 机器人回复「未授权，请先在 Super Agent 设置 → 消息通道 获取配对码并发送 `/bind 配对码` 完成绑定」 | 发送者的 `open_id` 不在白名单中 | 在设置页复制当前 `/bind <配对码>`，用同一飞书账号在 15 分钟内发送；或确认是否绑定了另一个飞书账号 |
| 回复「配对码无效或已过期」 | 配对码超过 15 分钟有效期，或已被使用/重置 | 回到设置页点击「生成新配对码」/「一键复制」，重新发送 `/bind <新配对码>` |
| 能收到文字回复，但流式卡片不更新，或按钮点击无反应 | 未开通 `cardkit:card:write` 或 `im:message:update`；未添加 `card.action.trigger` 回调或未发布版本 | 在「权限管理」确认 `cardkit:card:write`、`im:message:update` 已开通；在「回调配置」用长连接添加 `card.action.trigger`；创建新版本并发布。CardKit 失败时代码会降级为 `im.message.patch`，因此 `im:message:update` 也必须在权限内 |
| 点击卡片按钮提示「未授权用户，请先配对绑定」 | 点击按钮的飞书账号不是已绑定白名单账号（不同用户有不同 `open_id`） | 用点击按钮的账号发送 `/bind <配对码>`；或在设置页解绑旧账号后重新绑定 |
| 点击按钮提示「该决策已提交，无需重复点击」或「该消息已开始处理或已取消」 | 重复点击同一个卡片；或排队消息已被处理/取消，属于幂等保护 | 不需要处理；等待当前任务完成，或发送新消息触发新卡片 |
| `Typing` 表情不显示 | 未开通 `im:message.reactions:write_only` / `im:message`；机器人不在该群；飞书接口返回错误（代码对表情是 best-effort，会吞掉错误并写日志） | 补权限并重新发布；确认机器人在群内且有发言权限；查看服务端日志中的 `feishu add reaction failed` |
| 发送图片/文件失败，或图片变成文件附件 | 未开通 `im:resource`；图片超过 10 MB 或不是支持的原生图片扩展名；文件超过 30 MB；Agent 给出的路径不在允许目录或命中敏感文件规则 | 补 `im:resource` 并发布；图片控制在 10 MB 内且使用 `.jpg/.jpeg/.png/.webp/.gif/.bmp/.ico/.tiff`；文件控制在 30 MB 内；使用项目仓库/上传目录/允许的个人目录中的文件 |
| 语音消息提示「飞书语音识别权限不足（错误码 code=99991672）」 | 未开通 `speech_to_text:speech`，或开通后没有创建并发布新版本；也可能是飞书返回了权限/Scope 类错误 | 在「权限管理」添加 `speech_to_text:speech`，重新创建版本并发布；或改用外部 OpenAI 兼容 ASR |
| 语音消息提示「当前飞书版本/套餐可能不支持官方语音识别接口...」 | 飞书免费版或当前套餐不支持 `speech_to_text`，或官方接口额度/版本受限 | 升级飞书套餐，或在设置页切换为「外部 OpenAI 兼容 ASR」 |
| 语音消息提示「飞书自带语音识别仅支持 60 秒以内语音...」/「语音解码失败...」/「未识别到有效语音内容」 | 语音超过 60 秒；原始音频超过 10 MB；音频不是有效 OGG/Opus；语音过短或静音 | 缩短语音后重发；或切换外部 ASR（仍受原始音频 10 MB 上限）；确认飞书语音消息正常后再试；也可直接发送文字 |
| 外部 ASR 提示「外部语音识别接口地址未配置」/HTTP 401、404、超时/返回无法解析 | Base URL 为空或写错；API Key/模型名无效；接口不兼容 `/audio/transcriptions`；请求超过 30 秒；返回不是 JSON 或没有 `text` 字段 | 填写正确的 Base URL（如 `https://api.siliconflow.cn/v1`，代码会自动补 `/audio/transcriptions`）；核对 API Key 和模型名；确认服务兼容 OpenAI 转写协议；必要时在服务端日志查看 HTTP 状态与返回体 |
| 机器人在群里被 @ 后没有反应 | 群内未 @ 机器人；机器人未被拉入群或没有发言权限；群聊接收权限/事件未发布；发送者未绑定 | 在群内 @ 机器人并重新发送；确认机器人已入群且可发言；确认应用可用范围与版本已发布；必要时先在单聊完成 `/bind` |
| 收不到 Operator 巡视预警推送 | 设置页开关关闭；通道未连接；尚未绑定主人私聊（只在群聊 `/bind` 不会设置 `primaryChatId`）；没有白名单 `open_id` | 打开「将 Operator 异常巡视预警主动推送到飞书」；确认状态「已连接」；在机器人单聊中发送 `/bind <配对码>` 建立主人私聊；确认白名单中有当前账号 |
| 刚改完权限或事件，机器人行为仍然不生效 | 只保存了配置，没有创建并发布新版本；或企业管理员尚未审批通过 | 进入「版本管理与发布」→「创建版本」，填写版本说明并提交发布；确认审批通过后再测试 |

## 8. 附：代码核对来源

本文基于以下仓库实现核对（仅文档改动，未修改业务源码）：

- `apps/server/src/channels/feishu-adapter.ts`：长连接启动、事件/回调注册、消息收发、图片/文件上传下载、参数与限制。
- `apps/server/src/channels/feishu-audio.ts`：OGG/Opus 解码、飞书原生 ASR、外部 OpenAI 兼容 ASR、错误码分类。
- `apps/server/src/channels/feishu-card.ts`：Card 2.0 构建、流式 CardKit 会话、决策/确认/排队按钮。
- `apps/server/src/channels/channel-manager.ts`：配置保存、连接状态、配对绑定、白名单、排队与主动预警。
- `apps/web/src/components/ChannelsView.tsx` 与 `apps/web/src/components/SettingsView.tsx`：设置页菜单、字段名称、连接状态和批量权限 JSON。

