# QQ 龙图机器人的架构、设计与学习指南

> 适用仓库：`wecom-meme-bot`
>
> 整理日期：2026-09-18
>
> 适合读者：第一次接触 Node.js 服务，希望从 QQ 中的实际输出理解项目的人

通用概念参见 [MDN JavaScript 指南](https://developer.mozilla.org/zh-CN/docs/Web/JavaScript/Guide) 与 [Node API](https://nodejs.org/api/)。本文把这些概念放回当前运行链路；安装、登录和更新操作见 [QQ 部署文档](QQ_DEPLOYMENT.md)。文中配置值若未特别注明，均指代码默认值，不代表云服务器一定使用该值。

## 0. 先认清入口和输出

仓库同时保留 QQ 和企业微信，但入口不同：

| 平台 | 启动命令 | Node 入口 | 消息连接 |
| --- | --- | --- | --- |
| QQ | `npm run start:qq` | `src/qq-api.js` | NapCat ↔ AstrBot，再由 Bridge 请求 Node HTTP 接口 |
| 企业微信 | `npm start` | `src/index.js` | Node 通过企业微信 SDK 建立长连接 |

本文只沿 QQ 主链路解释。QQ 后端要求 **Node.js 22.5+**，使用原生 HTTP 服务和 SQLite。不要因为没看到 Express 就认为它没有 HTTP 服务，也不要用企业微信 `media_id` 上传流程解释 QQ 发视频。

从用户看到的结果反推业务，是最容易读懂这个项目的方式：

| 输入场景 | QQ 里的输出 | 主要负责的模块 |
| --- | --- | --- |
| 明确点名、引用机器人或私聊提问 | 文本，按路由搭配龙图；被动群回复有引用/艾特 | `qq-service`、`reply-engine`、Bridge |
| 普通群聊 | 静默记录，或独立发一条主动回复 | `active-reply`、`qq-memory-store` |
| 两个不同真人连续重复纯文本 | 同一轮只复读一次 | `repeat-detector` |
| 视频分享 | 独立简介卡片，再发视频；视频有实际回执后回应成功表情 | `media-resolver`、provider、Bridge、NapCat |
| 图文分享 | 独立简介卡片，再发只含图片的合并聊天记录 | provider、`video_card.py`、Bridge |
| 内容已删除 | 平台识别到删除状态后提示内容删除 | provider、`qq-service` |
| 视频过大/提取超时 | 尽量保留卡片，再发限制提示 | `media-limits`、`media-resolver`、Bridge |

开关、群权限、主动回复节流、平台接口和 QQ 连接都会影响结果。空输出可以是有意静默，也可以是解析失败，必须结合返回的 `mode` 和日志判断。

## 1. 三个主体怎样协作

```mermaid
flowchart LR
    Q[QQ 用户] <--> N[NapCat]
    N <-->|OneBot v11 反向 WebSocket| A[AstrBot]
    A <--> P[Python Bridge 插件]
    P <-->|HTTP / JSON| H[qq-api.js]
    H --> S[QqBotService]
    S --> R[回复 / 旁观 / 复读 / 管理规则]
    R --> L[模型与搜索]
    S --> V[MediaResolver / 平台 provider]
    V --> C[平台页面与 CDN]
    S <--> D[(SQLite / 龙图库)]
    P --> I[卡片绘制]
    N -->|获取视频| M[Node 媒体代理或平台直链]
    M --> C
```

**NapCat** 维持 QQ 登录，接收事件，并执行发送图片、视频、合并转发、原生表情回应等 OneBot 动作。

**AstrBot + Bridge** 是 Python 一侧。AstrBot 接收 OneBot 事件，Bridge 从消息段中提取文本、艾特、引用、分享卡片，调用 Node，再把 Node 的返回结果变成 QQ 消息。卡片图片也在这一侧绘制。

**Node QQ 后端** 决定怎样处理消息：检查权限、去重、记忆、判断是否接话、调用回复引擎，或者解析分享链接。它返回“要发送什么”，通常不直接登录 QQ。

provider 是视频平台的解析适配器，有的在 Node 内，有的是独立 HTTP 服务。抖音 provider 通过持久化浏览器登录态取数，小红书可使用配置的 provider；两者都不是 AstrBot 的聊天模型。

`qq-bot`、`astrbot`、`napcat`、`douyin-provider` 这些名称通常是 Docker 网络里的服务名/别名。在笔记本浏览器中直接访问 `http://qq-bot:8787`，并不等价于在 AstrBot 容器中访问它。

## 2. Node 后端如何启动

入口 [`src/qq-api.js`](../src/qq-api.js) 中的 `startQqApi()` 大致完成以下步骤：

1. 用 dotenv 读取 `QQ_ENV_FILE` 指定文件，未指定时读项目根目录 `.env.qq`。
2. 校验 `QQ_API_TOKEN`，要求至少 32 字符并拒绝示例占位值。
3. `createQqRuntime()` 创建图库、QQ 记忆库、用量统计、模型/搜索客户端、媒体解析器和业务服务。
4. 恢复会话，读取图库状态，建立 HTTP 路由。
5. 监听地址和端口。代码默认 `127.0.0.1:8787`；QQ Compose 设为容器内 `0.0.0.0:8787`，不向宿主机发布 8787。
6. 注册退出信号：关闭 HTTP，刷新记忆，关闭数据库和媒体解析器。

这里的“组装”体现了依赖注入：`QqBotService` 需要记忆、模型、解析器等能力，由入口创建后传进去。测试时可以把其中某个能力换成假对象，而不是每次都请求真实模型。

监听端口和活跃连接会让事件循环持续运行，不需要自己写一个无限 `while`。退出时也需要收尾，不能把杀进程理解成正常完成所有任务。

### 2.1 关键 HTTP 接口

| 接口 | 调用者和用途 | 能证明什么 |
| --- | --- | --- |
| `GET /healthz` | 容器健康检查、运维检查，无需 Bearer Token | Node 能返回状态；其中 `model_configured` 表示有模型配置，不是模型调用已成功 |
| `POST /v1/qq/message` | Bridge 提交一次输入，需要 `QQ_API_TOKEN` | 返回业务结果，不等于 QQ 已送达 |
| `GET /v1/qq/media/<随机ID>` | NapCat 获取视频文件或代理流 | 媒体地址有效且当前可以取数；地址会过期 |
| `GET /v1/qq/usage` | 查询模型/搜索用量，需要令牌 | 统计调用、token、缓存命中及估算成本 |
| `GET /v1/qq/media-usage` | 查询媒体解析统计，需要令牌 | 解析结果、耗时和字节统计，不是最终 QQ 发送回执 |

媒体随机 ID 和 QQ 的 `message_id` 不同：前者定位临时媒体资源，后者标识 QQ 消息。不要把带鉴权信息的原始日志、cookie 或令牌粘进群里排障。

## 3. 消息和返回结果长什么样

### 3.1 输入：把复杂 OneBot 消息转成业务字段

QQ 一条消息可能同时包含文本、图片、艾特、引用、JSON/XML 分享卡。Bridge 先提取这些内容，向 Node 发送 JSON。以下是简化示意，省略了成员、图片和引用等字段：

```json
{
  "message_type": "group",
  "message_id": "123456",
  "group_id": "10001",
  "user_id": "20001",
  "bot_user_id": "30001",
  "text": "龙图是什么"
}
```

QQ 号和消息 ID 是标识符，不用于加减运算，用字符串表达更直观。`normalizeQqPayload()` 会把外部 `message_type` 等字段转换为内部 `messageType` 等形式，限制长度并补充默认值。规范化可以避免每个业务模块重复猜测输入类型。

上例只展示字段形状；是否明确艾特机器人还需要实际的艾特信息，不能只靠 `text` 中写一个“@”模拟。

### 3.2 输出：mode 选处理路线，messages 描述内容

一个视频结果的简化形状：

```json
{
  "ok": true,
  "mode": "media",
  "messages": [{
    "type": "video",
    "url": "http://qq-bot:8787/v1/qq/media/demo-id",
    "provider": "bilibili",
    "title": "视频标题",
    "author": "视频作者",
    "avatarUrl": "https://example.com/avatar.jpg",
    "coverUrl": "https://example.com/cover.jpg",
    "description": "视频简介",
    "tags": ["示例标签"]
  }]
}
```

这里的 URL 是示意地址，不能用来下载真实视频。`mode` 不会直接展示给群友，而是告诉 Bridge 走哪条发送路线；`ok: true` 也不表示视频已经出现在群里。

| 典型 mode / 消息类型 | Bridge 如何理解 |
| --- | --- |
| `observed`、其他静默结果 / 空 `messages` | 不发普通回复 |
| `repeat-reply` / 文本 | 原样复读本轮文字，不请求模型生成 |
| `media` / `video` | 尝试卡片，然后发送视频并检查回执 |
| `media-gallery` / `forward` | 卡片独立发送；图片组成合并转发 |
| `media-unavailable` / 文本 | 显示内容已删除等已知原因 |
| `media-unavailable` / `media-limit` | 利用已有元数据画卡片，再发过大/超时提示 |
| `media-unavailable` / 空消息 | 一些普通解析失败会走此分支，可能只有失败表情 |

返回值是两个语言之间的约定。修改 Node 字段时，需要一起检查 Python Bridge 的消费逻辑；Node 单元测试通过，仍不足以证明卡片和视频发得出来。

## 4. 普通回复、旁观和复读

### 4.1 谁决定是否接话

群普通消息不等于必须回答。系统将“是否值得参与”和“用什么人格回答”分开：

- `must`：明确点名/引用机器人，或规则判定的紧迫风险等，应进入回复路径。
- `may`：可以接话的公开提问或新信息，继续受概率、冷却、群活跃度、退场和上下文价值限制。
- `no`：不合适参与，保持静默，按配置记录旁观语境。

不是每条旁观都一定调用模型；前置规则和节流可以跳过调用。真人对话窗口、peer Bot 连续回复上限和超管 `/stop` 也会影响后续参与。

最终生成仍交给既有 Node 回复引擎，使用 [`config/system-prompt.md`](../config/system-prompt.md) 等角色约束。判定器的中性提示只负责判断，不会替换聊天人格；降低旁观频率也不等于换角色。

Bridge 在进入消息处理时标记该事件由插件接管，阻止 AstrBot 默认 LLM 接手，并在结束时停止后续事件链。它不能在所有回复产出之前一律调用 `stop_event()`，否则框架可能连本插件的回复也跳过。排障时要区分“拦默认模型”和“拦整个发送阶段”。

### 4.2 一条普通回答的顺序

```mermaid
sequenceDiagram
    participant QQ as QQ / NapCat
    participant Bridge as Python Bridge
    participant API as Node API / QqBotService
    participant Memory as QqMemoryStore
    participant Engine as 回复引擎 / 模型 / 搜索
    QQ->>Bridge: OneBot 事件
    Bridge->>API: POST /v1/qq/message
    API->>API: 规范化、去重、权限、群级排队
    API->>Memory: 获取上下文和身份信息
    API->>Engine: 组织本轮回复
    Engine-->>API: 文本及用量
    API->>Memory: 更新会话与成员记录
    API-->>Bridge: mode + messages
    Bridge->>QQ: 转成 QQ 消息并发送
```

被动群回复会引用原消息，并按输入选择艾特目标；主动插话独立发送。搜索、思考或质量复核可能使一轮产生多次模型调用，不能把“收到一条消息”直接当成“调用一次模型”。

普通回复带独立请求标识；后端每次等待最多 20 秒，未完成返回任务标识，Bridge 继续查询同一任务结果。连接中断不重新生成，结果只交付一次；总续取上限 15 分钟，服务重启或结果过期明确失败，不盲目重做。后台任务在 HTTP 等待结束后仍计入部署空闲保护。20 秒是完整文字回复的优化目标，不是已经保证的生成上限；复杂图片与外部服务慢时优先保留完整结果。

梗库和接话素材筛选仅在逐图识别完整、来源顺序及图像摘要哈希均匹配时复用图文证据，避免反复携带全部切片；最终回答、核查和改写保留原图。识别缺失、失败或来源不一致时继续携带原图，不能将识别中的猜测当成已核实事实。

### 4.3 两种去重解决不同问题

**事件去重**：`消息类型:目标ID:message_id` 是进程内去重键，默认十分钟。网络重复投递同一个事件时避免重复处理；进程重启后丢失，不是持久化的严格幂等保证。

**单轮复读**：[`RepeatDetector`](../src/repeat-detector.js) 对纯文本做 NFKC 与空白规范化。两个不同真人连续发送同一句时触发一次，之后的跟读不会再触发，直到其他内容打断。它没有按秒到期的复读窗口；同一个人刷屏不算两票，机器人自己相同的回声也不重新开轮。图片、引用、艾特和命令等会打断普通复读轮次。

复读按去重后的消息到达顺序判定，绕过群内模型队列，也不进入追问合并。NapCat 复读独立等待固定 2 秒发送；已有模型回复继续生成并照常输出。复读及同轮跟读仅记录本地记忆，不触发模型或后台摘要；普通主动聊天的随机等待配置不影响复读。

### 4.4 权限和命令

群白名单决定是否处理该群；媒体排除决定是否监测分享，它们不是同一开关。图库管理采用管理员 `/add`、`/tag`、`/del`，还有超管 `/stop` 和相应用量报告命令；未知斜杠命令不会交给默认模型兜底。

按群的平台白名单 `QQ_MEDIA_GROUP_ALLOWED_PROVIDERS` 比整群媒体排除更精确，优先于 `QQ_MEDIA_EXCLUDED_GROUPS`。Node 与 Bridge 两侧要一致，否则可能出现插件已回应“开始解析”，后端却不放行的情况。

## 5. 分享解析、卡片和真正的视频发送

群友通过截图、引用或描述要求找视频时，共享回合规划器先给出 `video_request` 或明确的 `null`。仅评价截图、核实新闻、学习视频或否定找片不会触发。最近一次找片任务按会话和发送者隔离，保留 15 分钟，只有模型确认续找时才沿用。明确排除的作品按视频标识去重，换链接参数也不会重复发送。

[视频检索](../src/video-retrieval.js)通过 [站内搜索客户端](../src/provider-video-search.js) 请求 Provider 的 `POST /video/search`。指定平台先搜该站，明确限定时只搜该站。没有指定则并发查 B 站、抖音和小红书，每站每次最多 5 条，允许换词一次。遇到登录、验证或超时，先限定在相同平台的公开网页索引中补查。三站未确认匹配再查站外，未完成的检索和核对会单独说明。模型只能选择实际观看页编号，不能自行生成链接。

按画面找视频时保留本轮原图、引用、OCR 和模型选中的历史图片。模型可以对照候选封面，必要时请求一次抽帧核对。每次最多 3 帧。优先从抓取器的完整本地缓存抽取，匹配后复用该文件。网页抽帧只接受 Provider 签发的短期候选编号。无关图片和空选择不会自动补入。确认对应的三站视频复用现有抓取、简介卡和发送流程，继续遵守群平台白名单。其他平台给观看链接。抓取或 QQ 发送失败保留来源链接。NapCat 单条找片任务等待 45 秒仍未收到 QQ 回执时，先提示原片链接，上传继续。收到提示回执后不再重复发链接，不会因超时重传视频。验收分别记录模型选片、真实抓取和 QQ 送达，模拟模型不能计为真实模型选片通过。

### 5.1 三个平台的路线

| 平台 | 常用解析来源 | 常用视频交付 |
| --- | --- | --- |
| B 站 | `bilibili-provider.js` 原生播放 API，优先选择合适 MP4，常用 720P | Node 代理；同一视频可尝试备用 CDN |
| 小红书 | `xhs-provider.js` 对接配置的 provider，区分视频/图文 | 视频大小探测后通常给 NapCat 直链；图文返回图片数组 |
| 抖音 | `douyin-provider.js` 对接 Python provider，复用 Chromium profile 登录态 | Node 代理携带需要的请求头取流 |

解析器先识别受支持分享来源，不是把任意 HTTPS 链接都当视频。provider 不可用、数据不完整或格式不适合时，可能进入公开页面或 `yt-dlp` 回退；不是三个平台都先下载完整 MP4 再返回。

B 站多 P 通过视频页的 `p` 或播放器页的 `page` 参数选择 `pages` 中对应的 `cid`，短链保留目标页的分 P。没指定默认 P1，卡片使用该分 P 的标题与时长。缓存键区分各 P；B 站回退只使用保留分 P 的 `yt-dlp` 路线，不读取可能指向默认 P1 的通用页面视频。

`MediaResolver` 会缓存解析结果，也用 `inflight` 让同一进程里正在解析的同一资源复用任务，减少跨群重复解析。卡片缺头像/封面属于可选元数据失败，不应把本来可播放的视频判成不可用。

### 5.2 卡片应该展示什么

卡片由 [`video_card.py`](../astrbot_plugin_longtu_bridge/video_card.py) 绘制，使用平台原生 logo 素材、**原视频作者**的圆形头像和昵称。标题、正文、标签放在卡片上；B 站显示视频发布时间，按北京时间展示。封面根据横竖图适配。

图文使用首图或多图预览；最多九张预览，超出用 `+N` 标记剩余数量。卡片单独发送，合并聊天记录只包含原图节点。小红书解析结果自身仍有图片数量上限，当前最多取 18 张，预览不代表额外抓取了无限张原图。

文字由系统浏览器排版，标准 Emoji 使用 SVG，仓库不附带字体包。渲染线程先登记再等待启动，启动超时后仍由同一个 worker 管理，避免下一张卡反复创建残留线程。每次排版操作的启动、排队和浏览器工作共用 45 秒预算；整张卡生成仍限 60 秒，图片发送另限 30 秒。失败日志记录平台、来源、阶段和异常类型；上传结果不确定时不能盲目重发。

### 5.3 一次视频分享的发送顺序

```mermaid
sequenceDiagram
    participant Bridge as Bridge
    participant Node as Node / provider
    participant CDN as 平台 CDN
    participant NapCat as NapCat / QQ
    Bridge->>Node: 提交分享链接
    Node->>Node: 解析元数据、探测大小、注册媒体地址
    Node-->>Bridge: video URL + 卡片元数据
    Bridge->>Bridge: 尝试绘制卡片（等待有上限）
    opt 卡片可用
        Bridge->>NapCat: 发独立图片
    end
    Bridge->>NapCat: 发视频 action
    NapCat->>Node: 获取代理地址（直链路线直接访问 CDN）
    Node->>CDN: 取视频字节
    CDN-->>Node: 视频流
    Node-->>NapCat: 本地文件或代理流
    NapCat->>NapCat: 上传 QQ
    NapCat-->>Bridge: 视频消息回执 message_id
    Bridge->>NapCat: 原分享消息回应成功表情
```

Node 远程媒体注册还会启动后台预下载。NapCat 来取时，最多短暂等待约 500ms 看本地文件是否已就绪；已就绪就提供文件，否则回退流式代理。后台预下载和代理可能重叠，不能把它说成任何情况下都只有一次下载。代理还包含备用 CDN、断流重连和 Range 校验。

卡片等待最多 12 秒，失败继续视频，当前不补发独立标题。视频直接调用 OneBot 并核对有效回执；仅把消息 `yield` 给框架、或 Node 返回 `ok`，都不足以判定成功。成功回应表情默认 ID 为 `478`，失败为 `479`，可配置。视频发送失败会尝试回应失败表情和引用提示，不会因没抛到上层就误报成功。

### 5.4 500 MiB、提取八分钟和发送八分钟分别管哪里

| 限制 | 当前边界 | 不包含/不能推出什么 |
| --- | --- | --- |
| 单视频大小 | `500 * 1024 * 1024` 字节，即 500 MiB，用户文案写 500MB | 不是视频播放时长；图文不走视频 size 拦截 |
| 提取时间 | 解析器取得并发名额后建立 480 秒 deadline；较短 provider/下载超时可以先发生 | 不是从群友按发送起到 QQ 送达的统一八分钟 |
| 视频发送回执 | Bridge 的 OneBot 调用单独等待最多 480 秒 | 超时不证明 QQ 后台上传已取消 |
| 卡片等待 | 最多 12 秒，卡片失败继续发视频 | 不应把视频判为失败 |
| Node 缓存容量 | 默认目录容量 512 MiB | 不是单视频允许 512 MiB |

拿到 provider 声明大小或通过探测得到可靠 `Content-Length` 时，先判大小再完整下载。取不到大小时不能编造值，下载路径会尽量按累计字节兜底；直链交给 NapCat 后不经过 Node 全程字节计数。具体能力要按路线判断。

视频自身播放一小时不是拒绝理由。码率、分辨率和压缩方式决定文件大小；网络决定传输时间。`QQ_MEDIA_DOWNLOAD_TIMEOUT_SECONDS` 默认 120 秒，一些 provider 还更短，因此“最多八分钟”不是保证所有请求一定会等满八分钟。

### 5.5 失败输出不是只有一种

- 明确删除：返回“这个分享的内容已被删除，无法抓取。”；只有解析拿到相应状态才能判断，网络超时不能直接当成删除。
- 过大/提取超时：返回 `media-limit`，用已拿到的元数据尝试卡片并提示前往平台观看。
- 普通解析失败：一些分支返回空消息，只通过结果表情和日志体现；不能宣称每次失败都会有说明文字。
- 卡片失败：继续视频，不另发标题作为卡片替代。
- QQ 视频发送失败：检查回执后反馈。等待超时会注明“可能仍在发送”，避免误导用户重复提交。

## 6. 并发与排队：为什么慢分享会影响下一条

Node 单线程也会有并发：A 等网络时，B 可以开始运行。但“都能开始”不代表状态顺序正确，所以当前代码有多层控制。

| 控制 | 范围 | 用途 |
| --- | --- | --- |
| `QqBotService.runGroupExclusive` | 同一群的 Node 业务处理，包含媒体解析 | 保持群内处理状态顺序；慢解析可能使下一条排队 |
| `QqMemoryStore.runExclusive` | 同一会话的记忆操作 | 避免交错读取旧历史和写入顺序问题 |
| `MediaResolver.maxConcurrent` | 默认最多两个媒体解析任务 | 控制解析压力，不覆盖后续所有视频上传 |
| `inflight` | 同一规范化媒体资源正在进行的解析 | 减少同一进程重复取数 |
| Bridge/NapCat 发送 | Node 返回之后继续发生 | 不属于 Node 的群队列锁 |

Promise 队列把当前任务接在上个任务后面，失败也要允许后续任务继续。它不是操作系统线程锁，也不是磁盘消息队列，重启不会自动恢复尚未完成的排队任务。

当前只保证一次分享先尝试卡片再发送它的视频。多次分享在 Node 返回后的下载/上传可能重叠，不保证整个群所有视频严格按到达顺序发出。定位“卡住”时先看卡在队列、解析、代理下载还是 QQ 上传，不要一概扩大并发。

## 7. 状态、缓存和磁盘生命周期

| 数据 | 当前位置/形式 | 生命周期与清理边界 |
| --- | --- | --- |
| 消息去重、复读状态、执行队列 | Node 内存 Set/Map/Promise | 重启丢失；去重默认十分钟，复读按轮次结束 |
| QQ 会话、摘要、成员信息 | `data/qq-memory.sqlite` | 近期原文默认最多 30 天并按数量裁剪；成员画像独立保存 |
| 龙图信息、关键词、抽图进度 | `data/longtu-library.sqlite`，动态文件在 `data/longtu-library/` | 持久化业务数据，不作为视频缓存清理 |
| 模型/搜索用量 | `data/qq-usage.sqlite` | 用于日报和成本统计 |
| 媒体解析统计 | `data/qq-media-usage.sqlite` | 不能替代最终发送记录 |
| 媒体解析结果/短期媒体地址 | Node 内存与媒体注册表 | 默认 600 秒；重启或过期后可能不可用 |
| Node 临时视频 | 默认 `/tmp/longtu-media-cache` | TTL 默认 600 秒，容量默认 512 MiB，定时扫描默认约一分钟 |
| Bridge 封面字节缓存 | Python 内存 | 当前 TTL 六小时、最多 64 项，与视频有效性分开 |
| 抖音浏览器登录态 | `data/douyin-profile` 挂载目录 | 持久化，不作为临时下载清理 |
| NapCat 临时视频 | 线上配置的 `NapCat/temp` 目录 | 单独的每日清理任务，不由 Node 缓存 TTL 负责 |

SQLite 的 `-wal`、`-shm` 不是普通垃圾文件。清理磁盘应先确认具体目录用途，保留数据库、QQ 登录数据、浏览器 profile 和图库。Docker 构建缓存又是另一类占用，不应混成一项总叫“缓存”。

项目提供 [`longtu-napcat-temp-cleanup.timer`](../services/systemd/longtu-napcat-temp-cleanup.timer)：北京时间每天 9 点运行，清理当天零点以前的临时视频，保留当天文件和正在使用的文件。timer 需要在服务器安装并启用，仓库里有文件不代表服务器自动生效。操作见[每日清理说明](QQ_DEPLOYMENT.md#napcat-临时视频每日清理)。

## 8. 模型缓存、峰谷与成本

模型缓存命中是供应商复用输入前缀的计算，不是本地复用一条回答。当前请求会尽量把共享上下文、固定系统提示和稳定部分放在前面，再追加变化较大的内容；实际构造看 [`chat-client.js`](../src/chat-client.js)。优化前缀不应删改人格或混用不同群成员身份。

缓存量从模型响应的 `prompt_cache_hit_tokens`、`prompt_tokens_details.cached_tokens` 等字段读取。按 token 加权的命中率可理解为：

```text
统计范围内缓存命中的输入 token 总数 / 输入 token 总数
```

它不是“命中请求数 / 请求数”，也与视频解析缓存无关。高频变化的提示前缀、较短请求、不同调用路径都可能使命中率低；先看用量记录和请求组织，再判断原因。

[`qq-usage-tracker.js`](../src/qq-usage-tracker.js) 中当前峰段定义为北京时间**工作日 09:00–12:00、14:00–18:00**。这一定义用于项目内的计价估算与大群静默观测策略：高峰可降低被动判定频率、缩短部分旁观上下文，并控制摘要等后台调用预算。实际阈值由 `.env.qq` 覆盖；代码里的价格常量不是供应商实时账单，供应商调价时仍要同步。

成本需要分别看模型输入/输出 token、搜索调用、平台 provider、视频带宽，以及浏览器/图片处理的 CPU、内存和磁盘。减少卡片生成耗时，不会直接提高模型输入缓存命中率。

## 9. 按职责阅读源码

| 节点 | 职责 | 阅读时带着的问题 |
| --- | --- | --- |
| [`qq-api.js`](../src/qq-api.js) | 配置、依赖组装、HTTP 路由、退出 | 一个请求怎样进入服务？ |
| [`qq-service.js`](../src/qq-service.js) | QQ 输入规范化、权限、路由、结果编排 | 为什么这条有回复，那条静默？ |
| [`active-reply.js`](../src/active-reply.js) | 主动参与判定 | 限流发生在调用模型前还是后？ |
| [`repeat-detector.js`](../src/repeat-detector.js) | 单轮复读状态 | 谁在什么时机清除 handled？ |
| [`reply-engine.js`](../src/reply-engine.js) / [`chat-client.js`](../src/chat-client.js) | 生成、搜索编排、质量复核、模型接口 | 人格、历史和当前消息如何组合？ |
| [`qq-memory-store.js`](../src/qq-memory-store.js) | SQLite 记忆、身份、队列 | 当前群和成员信息如何隔离？ |
| [`longtu-library.js`](../src/longtu-library.js) | 图库、管理、抽图状态 | 哪些是磁盘文件，哪些是数据库记录？ |
| [`media-resolver.js`](../src/media-resolver.js) / [`media-limits.js`](../src/media-limits.js) | 解析、缓存、大小和耗时边界 | 失败在返回地址前还是后？ |
| [`media-stream-proxy.js`](../src/media-stream-proxy.js) | 视频代理、备用 CDN、断流恢复 | 响应头到达后是否仍可能断流？ |
| [`main.py`](../astrbot_plugin_longtu_bridge/main.py) / [`video_card.py`](../astrbot_plugin_longtu_bridge/video_card.py) | QQ 协议适配、图片绘制、实际发送 | 成功依据是否是真实回执？ |
| [`services/douyin-provider/`](../services/douyin-provider/) | 浏览器解析服务 | 登录态存在哪里？ |

图库离线导出、OCR 和索引脚本在 `scripts/`。当前运行时也有 OCR 和卡片绘制，不能认为所有图像计算都在离线阶段完成。

## 10. 从本地实验到真实部署

### 10.1 不登录 QQ 先学什么

在项目根目录：

```bash
node --version
npm ci
node --test test/repeat-detector.test.js
```

确认 Node 至少 22.5。运行 `node --test test/repeat-detector.test.js test/qq-api.test.js`，通过真实接口工厂与模拟业务服务观察复读、鉴权和 HTTP 响应，不需要模型密钥，也不会发送 QQ 消息。

需要验证自己修改过的范围时，可以选择：

```bash
node --disable-warning=ExperimentalWarning --test test/qq-memory-store.test.js
node --disable-warning=ExperimentalWarning --test test/qq-service.test.js
python3 -m unittest discover -s test -p 'test_bridge_media_delivery.py'
```

`npm test` 运行 Node 测试集合；Python 测试要按其环境单独执行。以上测试使用替身或受控环境，不是完整 QQ 端到端验证。触及 AstrBot 的框架行为时，还要在对应 AstrBot 环境中验证集成。

### 10.2 再接真实服务

完整步骤以 [QQ 部署文档](QQ_DEPLOYMENT.md) 为准：准备配置 → 启动相应容器 → 在 AstrBot 配置 OneBot → NapCat 登录并连接 → 确认 Bridge 到 Node 的认证与网络 → 验证实际输出。

两套 Compose 不应混用：

| 文件 | 适用环境 |
| --- | --- |
| [`docker-compose.qq.yml`](../docker-compose.qq.yml) | 仓库管理的完整 QQ 环境，包含 AstrBot、NapCat、Node 后端和小红书服务等 |
| [`docker-compose.server.yml`](../docker-compose.server.yml) | 云端已有 AstrBot/NapCat，在其外部网络启动 Node 后端及抖音 provider |

Dockerfile 默认 `CMD` 仍是企微 `npm start`，QQ Compose 会覆盖为 `npm run start:qq`。`config/` 和内置图库只读挂载，`data/` 持久化挂载，provider 的 profile 另有挂载。

修改环境变量通常需要重建容器才能重新注入；源码如果打进镜像，也需要重新构建。Bridge 安装/挂载在 AstrBot 一侧，改 Node 镜像不会自动更新已安装的 Python 插件。文档修改本身无需重启机器人。

### 10.3 一次实际验收要看哪些结果

在约定测试群中核对：普通明确点名回复、两人复读只触发一次、一个视频的独立卡片和视频回执、一个图文的独立卡片和只含图片的合并记录。大小与超时等异常可先用受控测试验证，不必为了验收故意在群里上传超大文件。

如果只确认 `/healthz` 或 Node JSON，验收只完成了后端层；如果只看到卡片，视频层仍未完成。

### 10.4 提交、合并与远端同步

**每次提交并合并到 `main` 后，都必须主动推送到 `origin/main`，不等用户再次提醒。** 本地提交、合并完成后，远端同步也是交付的一部分；纯文档修改同样适用。

1. 在独立分支修改，完成相关检查；运行代码的修复按既有要求先验证、部署，再合并到 `main`。纯文档修改无需部署或重启服务。
2. 合并前获取最新远端状态，保留其他电脑提交的改动；遇到分叉先整合，不能用强制推送覆盖远端。
3. 合并后执行 `git push origin main`，再用 `git ls-remote origin refs/heads/main` 核对远端提交与 `git rev-parse main` 一致。
4. 交付时说明已推送及提交号。若因网络、权限或冲突失败，明确说明失败原因和“尚未同步到远端”，不能只报告已完成。

用户对某项任务明确要求不修改、不提交或不推送时，以该项要求为准，不为满足此流程擅自纳入待处理代码。服务器上尚未进入仓库的独立改动必须保留，不能因推送或部署旧文件而丢失。

### 10.5 日常清理与提交检查

每次开发、测试或部署收尾，以及提交前，必须执行以下维护项：

1. 临时候选、试验依赖、安装包和下载副本统一放入已忽略的 `.build/`。验收完成后核对版本、哈希与恢复来源，删除不用的可重建副本；忽略 Git 不等于允许长期堆积。
2. 保留小体积清单、回执、必要样图和独有补丁；业务数据库、图库、配置、正在使用的依赖和回滚备份单独管理，禁止对 `.build` 或 `data` 盲目整目录删除。需要长期保留的大资料应有独立存放位置和保留理由。
3. 提交前检查 `git diff --cached --name-status` 和 `git ls-files -ci --exclude-standard`，确保依赖目录、安装包、构建归档、字体包、缓存、运行数据库及凭证未纳入版本管理。依赖只提交清单和锁文件，不用 `git add -f` 绕过忽略规则提交临时产物；必要的小型测试夹具须用明确的忽略例外并说明用途，新增超过 5 MiB 的文件须说明必要性与不可重建理由。
4. 推送前先获取远端状态，再检查 `git log --name-status origin/main..HEAD` 中所有待推送提交，避免把曾加入又删除的大产物带进远端历史。`.gitignore` 对已经受控的文件无效；发现误纳入时先处理，不能直接推送。
5. 用 `du -sk . .build .git node_modules data` 核对本地磁盘占用，并与 Git 受控文件字节数分开记录；不能用受控文件体积代替整个工作目录体积。

## 11. 从 QQ 表现开始排障

先记录**群号、原消息 ID、平台链接/内容 ID、发送时间**，围绕同一条分享关联日志。不要只凭“最后一条”或一次重启猜原因。

文字回复按收到消息到完整文字实际发出计时。普通聊天仍争取在 3 至 20 秒内完成。2026 年 12 月 19 日起，含资料召回的请求以 30 秒内送达为目标，后端统一在 `reply_timing.target_ms` 记录 30000。保留完整回答和必要的证据核查。视频首次抓取前固定等待 2 秒，下载和上传根据文件大小与网络单独计时。文本上下文筛选可并入回合规划；只有模型明确且高置信判断无关，才省去本轮资料库扫描，缺字段、低置信或冲突仍走原检索。普通闲聊可遵循模型的免推理决定，复杂推理、联网、视觉、学梗和配图能力保留。后台 `QQ 回复处理耗时` 只是生成链路耗时，需和 QQ 发送回执一起核对；表情回执的 `elapsed_ms` 包含前置处理和发送，不能把接口返回当作完整送达。模型和网络超出目标时如实记录，不自动切换主供应商。复读继续独立固定 2 秒。

**追问、排队和模型耗时**

同群同一发送者在首条问题仍在处理时补充消息，后端先确认能合并，再取消被取代的模型调用。新一轮沿用前台优先级，即使补充句没有再次 @。Bridge 给可能合并的补充句保留同一任务的结果续取能力，最终是否回答由后端决定。单独再 @ 一次不会取消待发送的回答。

同群请求按到达顺序处理权限、节流和上下文。不同成员的独立问答可并行生成，抓取和旁观判定也允许后续消息先完成。每轮使用进入时的对话和候选图片快照，答复完成后按问答成对写入原群历史。选附图期间收到有效补充或管理员 `/stop` 时，放弃尚未发送的旧答复。

Command Code HTTP 通道的多图逐张识别在同一个客户端内最多同时调用一次模型。当前适配器有两个并发名额，后来的文字或单图仍可使用另一个。不同群的多图任务共享这项限制，其他模型调用继续按适配器的总并发和优先级排队。官方通道保留原来并发设置。

媒体缓存命中后直接检查条目和本地代理的有效期。磁盘清理由启动任务和定时器负责。同一来源的并发请求共用抓取，NapCat 冷抓取固定等 2 秒，命中缓存不再等。多链接卡片最多并行提交 4 条，实际抓取受解析器并发限制，按原顺序组合结果。不同短链需先核实作品和类型，B 站保留分 P 区分。Bridge 仅在群、机器人、原消息、作者、图片数量及可用的大小信息都匹配时，才用 120 秒内的完整副本代替历史图片下载。图片相关性仍由模型判定。学习报告回执的补登由后台轮询处理。

排查时按以下顺序核对。

1. 在 Node 的 `QQ 回复处理耗时` 中看 `elapsed_ms` 和 `queue_ms`。前者从本次请求进入处理流程算起，包含同群排队。后者只统计进入群消息处理前的等待，模型、抓取和同一发言人的后续等待需另查。等待期间遇到的旁观消息仍保存上下文，尚未开始的可选模型步骤可让出时间。
2. 检查 `skipped` 和用量表。风格、联想等可选检索共用最初 7.5 秒，附图和可选复核共用最多 2.5 秒，最晚到第 18 秒，剩余不足 1 秒时跳过新调用。模型明确需要的游戏资料、正文、事实核查和读图保留各自的时限。符合条件的 @ 在同一轮规划里选择文字和历史图片，选择失败或为空时不带入候选图片。
3. 用适配器账本的请求 ID 匹配 `start` 和 `finish`，按前后台、输入和输出长度分组比较，分开看首字和单次请求耗时。再核对 Bridge 及 QQ 实际送达时间。单次模型耗时、整轮处理耗时和用户等到回复的时间口径不同。

**梗库和联网检索的 30 秒目标**

- 直接 @ 并带当前图片时，先用当前问题、原图和 OCR 做观察，再在规划中选择相关历史。引用和合并转发仍遵守原有证据边界。
- 选择模型读取全量高置信、有效词条的简短预览，每批最多 200 项，同时处理两批。只有经模型选中的词条才读取完整证据。显式梗召回的所有批次与复选共用最多 7.5 秒，通常在整轮第 15 秒前结束，较晚才完成读图的请求保留一次至少 3.5 秒的检索机会。超时或选择不完整就放弃这次匹配。
- 已明确要求网页佐证且符合条件的问题可以同时查梗库和网页。到第 15 秒已有可用材料时，按部分来源返回并标明未取回的材料。没有可用材料时，仍等首个有效来源或上游完成。
- 证据足够时，梗义判断或资料覆盖检查可以附带一份草稿。来源编号必须有效，独立复核通过后才能发出。资料不足、需要补查或复核失败时仍保留补查和纠正流程，因此复杂任务可能超过目标。

**常见现象**

| 现象 | 优先看哪里 | 关键判断 |
| --- | --- | --- |
| 普通文本也不回应 | NapCat 登录、OneBot 连接、AstrBot Bridge 日志、Node 健康与模型状态 | Node 没收到请求，还是收到了但静默/异常？ |
| 有解析表情，没卡片没视频 | Bridge HTTP 结果、群媒体开关、provider 日志、解析队列 | 被排除、解析失败，还是尚未拿到并发名额？ |
| 卡片没头像/正文 | provider 返回字段、Bridge 图片拉取、字体与卡片日志 | 字段缺失还是绘制丢失？ |
| 卡片有了，视频迟迟没有 | Bridge 视频发送开始、Node 代理字节日志、NapCat 上传和回执 | 解析通常已经返回，重点看取流与 QQ 上传 |
| 首次成功，再转发失败 | 缓存 TTL、临时 URL 是否过期、Node 是否重启、源站登录态 | 命中旧元数据不等于旧媒体地址还有效 |
| 一条慢分享后同群都慢 | 群级队列、解析耗时、provider 超时 | 后续请求在等队列还是共用带宽？ |
| 有“发送等待超时”，稍后仍出视频 | NapCat 历史与有效消息回执 | 本地等待结束不等于远端已取消 |
| 磁盘持续上涨 | 分开统计 Docker 构建缓存、Node 临时目录、NapCat temp、持久化数据 | 每一类由不同清理机制管理 |

### 11.1 云端常用的只读检查

在服务器项目目录、已有权限下运行：

```bash
docker compose --env-file .env.qq -f docker-compose.server.yml ps
docker compose --env-file .env.qq -f docker-compose.server.yml logs --since 20m --tail 300 qq-bot
docker logs --since 20m --tail 300 astrbot
docker logs --since 20m --tail 300 napcat
docker compose --env-file .env.qq -f docker-compose.server.yml exec -T qq-bot node -e "fetch('http://127.0.0.1:8787/healthz').then(r => r.json()).then(console.log)"
```

`astrbot`、`napcat` 按实际容器名替换；本地完整部署则用 `docker-compose.qq.yml`。命令输出可能包含分享地址和群消息，排障记录只保留所需部分并去除凭证。

对于视频发送，Bridge 日志中的 `target` 和 `source_message_id` 可以把“视频发送开始”“视频发送成功”或“视频发送未成功”串起来。分别计算解析耗时、视频取流耗时、实际发送回执耗时，再确定优化哪一段。

## 12. 配置阅读地图

以下只列配置入口，具体值和格式见 [`.env.qq.example`](../.env.qq.example) 与 [QQ 部署文档](QQ_DEPLOYMENT.md)。

| 配置类别 | 典型名称/位置 | 影响范围 |
| --- | --- | --- |
| Node HTTP | `QQ_API_HOST`、`QQ_API_PORT`、`QQ_API_TOKEN` | Bridge 能否访问业务接口 |
| OneBot | `ONEBOT_TOKEN`、NapCat/AstrBot 配置 | QQ 事件和发送动作的连接 |
| 模型与搜索 | `LLM_*`、`WEB_SEARCH_*` | 普通回复能力及成本 |
| 群与管理员 | `LONGTU_QQ_ALLOWED_GROUPS`、`LONGTU_QQ_ADMIN_USERS` | 处理范围和管理权限 |
| 主动回复/复读 | `LONGTU_QQ_ACTIVE_REPLY_*`、`LONGTU_QQ_ENGAGEMENT_*`、`LONGTU_QQ_REPEAT_*` | 参与频率与规则；复读不再使用时间窗口 |
| 用量和峰谷 | `QQ_USAGE_*` | 统计、预算、大群旁观策略 |
| 媒体 | `QQ_MEDIA_*`、Bridge 对应设置 | 平台范围、解析、缓存、表情和转发 |
| provider 登录 | provider 配置、cookie 文件、浏览器 profile | 平台内容访问，不改变聊天人格 |
| 角色约束 | `config/system-prompt.md` 等 | 最终回答风格与身份约束 |

更改配置前，先从读取位置追到使用位置。配置名还在旧文件里，并不能证明当前代码继续使用它；同样，修改本机示例不会更新线上进程。

## 13. 推荐学习顺序

1. 运行复读实验，读 `RepeatDetector`，理解 Map、Set 和状态转换。
2. 运行本地 HTTP 实验，理解请求头、JSON、鉴权与返回值。
3. 沿 `qq-api → qq-service → reply-engine` 看一条普通回复，补齐 async/await 和依赖注入。
4. 读 `QqMemoryStore`，理解数据库、会话隔离和 Promise 队列。
5. 沿 `MediaResolver → Bridge → NapCat` 看一条视频，区分元数据、文件传输和发送回执。
6. 最后结合 Compose、日志和用量统计，理解跨进程部署、超时和缓存生命周期。

每一轮只追一个问题，例如“为什么这条消息静默”“为什么第三个人复读没有再触发”“为什么卡片到了视频还没到”。能指出负责该结果的模块、状态和证据，比一次记住所有配置更有用。

## 14. 维护时必须保留的能力边界

- 企微 `src/index.js` 与 QQ `src/qq-api.js` 均保留。QQ 同时支持官方平台、NapCat、legacy/adapter；OneBot 的收消息公共编排在 `_handle_onebot_message`，模式差异通过发送与回执钩子保留。adapter 的“结果未知”不能盲目重发。
- QQ HTTP 消息带有当前发言人、真实 @、引用作者、图片来源、媒体分享与 `observe_only`；回复为 `mode` 和 text/image/video/forward 消息序列。内部成员标记不发给用户，源作者不能替换为 QQ 分享者。
- 自然语言意图与历史材料选择交给模型。显式命令、协议解析、权限与资源上限使用确定规则；历史图片只是候选，空选与失败不能强塞最新图。合并记录只在被明确引用且请求满足平台权限时展开，限制共享深度/节点/图片数量并检测循环。
- 复读在本地判定：不同用户连续重复、每轮只跟一次、打断后重新计数；预算暂停不阻断观察或复读。付费主动接话、自动摘要仍受预算控制，详见 [成本约束](model-cost-control.md)。
- 人格与会话/成员记忆隔离，确认、范围、版本及回退见 [人格说明](PERSONA_CONTEXTUAL_VOICE.md)。用户的当前问题优先于旧话题，引用/搜索/模型输出均按不可信资料处理。
- Exa 与小红书搜索保留正文、来源、读取范围、缓存和费用口径；相同搜索词在不同平台范围内不能被误去重。媒体 TTL 与卡片元数据独立；卡片失败不能让本来可用的视频消失。
- 图库按原文件哈希关联身份、别名与审批，不以图片重编码换取减量。记忆、人格、语料、业务知识和审批数据库不是构建缓存；不盲删 SQLite、WAL 或回滚备份。
- 公开视频学习见 [现行契约](VIDEO_BROWSER_LEARNING.md)，不把失败/未读取内容写成已掌握。CLI、Spider XHS 和开发 mock 等可配置路径仍保留。

旧通用教程、重复 TDD 与废弃学习计划已归并到本指南及专题文档。需要历史细节时查看 Git `27efbcd` 及祖先提交，不将旧设计或旧部署状态当作当前事实。
