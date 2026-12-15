# QQ 部署：AstrBot + NapCat

卡片渲染依赖与升级步骤见 [简介图排版](video-share-card.md#排版与部署)；移除仓库字体后须先准备系统浏览器、Playwright 和离线 Emoji 资源。所有重启均先执行 [回复空闲保护](../AGENTS.md)。

这条部署链路与企业微信完全独立：

```text
QQ → NapCat（OneBot v11）→ AstrBot → 龙图 Bridge 插件 → QQ Bot HTTP 服务
                                                        ↓
                              读空气判定 / 现有回复引擎 / 搜索 / 龙图库
```

原企业微信入口仍然是 `npm start`（`src/index.js`）；QQ 入口是 `npm run start:qq`（`src/qq-api.js`）。两边使用不同的连接方式和会话记忆，可以同时运行。QQ 后端要求 Node.js 22.5 或更新版本，并使用 SQLite 保存最多 30 天的近期原文和滚动摘要。

> NapCat 使用个人 QQ 的非官方协议，可能触发平台风控。请使用机器人小号，不要把 NapCat、OneBot 或 AstrBot 管理端口暴露到公网。

## 1. 准备环境

需要安装并启动 Docker Desktop。Apple Silicon Mac 已在 Compose 中为 NapCat 指定 `linux/amd64` 模拟；第一次启动和拉取镜像会比原生架构慢。

进入项目目录：

```bash
cd /你的项目路径/wecom-meme-bot
cp .env.qq.example .env.qq
```

生成两个不同的随机令牌：

```bash
openssl rand -hex 32
openssl rand -hex 32
```

编辑 `.env.qq`：

- 第一个令牌填入 `QQ_API_TOKEN`。
- 第二个令牌填入 `ONEBOT_TOKEN`。
- 普通对话需要填写 `LLM_API_KEY`；只测试“龙图”指令可以暂时留空。
- 执行 `id -u` 和 `id -g`，把结果填入 `NAPCAT_UID`、`NAPCAT_GID`。
- 如需群白名单，把群号填入 `LONGTU_QQ_ALLOWED_GROUPS`，多个群号用英文逗号分隔。
- `LONGTU_QQ_ADMIN_USERS` 填允许管理图库的 QQ 号，多个用英文逗号分隔。
- `LONGTU_QQ_PROTECTED_ROLES` 可写不可被群聊覆盖的身份钢印，例如 `QQ号=至高无上的真龙王`。

## 2. 启动完整 QQ 环境

AstrBot、NapCat 和 QQ 后端都由本仓库的 Compose 启动时，不需要设置 Docker 网络变量。如果 AstrBot/NapCat 已由另一套 Compose 运行，请先用 `docker inspect astrbot` 确认其网络名，然后在 `.env.qq` 中设置：

```dotenv
LONGTU_QQ_DOCKER_NETWORK=现有的_AstrBot_Docker_网络名
LONGTU_QQ_DOCKER_NETWORK_EXTERNAL=true
```

这样 `qq-bot` 重建后仍会自动加入 AstrBot 的外部网络，不依赖容易丢失的手工 `docker network connect`。

```bash
docker compose --env-file .env.qq -f docker-compose.qq.yml up -d --build
```

查看状态：

```bash
docker compose --env-file .env.qq -f docker-compose.qq.yml ps
docker compose --env-file .env.qq -f docker-compose.qq.yml logs -f qq-bot astrbot napcat
```

看到 `QQ Bot API 已监听 http://0.0.0.0:8787` 表示 Node 后端正常。`8787` 没有映射到宿主机，只允许 Compose 内部网络访问。

## 3. 在 AstrBot 创建 OneBot v11 机器人

1. 打开 <http://127.0.0.1:6185>，完成 AstrBot 首次登录和密码设置。
2. 进入“机器人”，点击“创建机器人”，选择 `OneBot v11`。
3. ID 可填写 `napcat-qq`，并勾选启用。
4. 反向 WebSocket 主机填写 `0.0.0.0`。
5. 反向 WebSocket 端口填写 `6199`。
6. Token 填写 `.env.qq` 中的 `ONEBOT_TOKEN`，保存。
7. 在插件页面确认“龙图 QQ Bridge”已经加载。Compose 已自动注入后端地址和 `QQ_API_TOKEN`，通常无需修改插件配置。

插件默认行为：

- QQ 私聊消息直接响应。
- QQ 群聊明确 `@机器人` 时必定响应；普通群消息默认先经过 ChatPlus 风格的主动回复判定，适合接话时才以独立群消息响应。
- `LONGTU_QQ_ALLOWED_GROUPS` 留空时允许所有群；填写后只处理白名单群。
- 默认不发送“处理中”占位消息，因此明确龙图指令仍然只回图片；需要时可在插件配置中开启。
- 插件处理消息后会停止 AstrBot 默认 LLM 流程，避免同一条消息回复两次。
- Bridge 在入口标记事件由本插件接管，阻止 AstrBot 默认 LLM；在正常发送流程结束后停止后续事件链，禁用群、关闭旁观、空消息及后端异常等提前返回路径也有拦截。不要在正常产出回复前一律停止事件链，否则框架可能跳过本插件的发送阶段。允许群中的普通消息会先交给 Node 服务“读空气”，判定不回复时静默进入角色/语境记忆，判定回复时仍由现有人格、搜索和记忆链路生成。
- 群内只有 `/add`、`/tag`、`/del`、人格训练 `/persona`、超管硬终止命令 `/stop`、日报 `/usage-report`、超管测试 `/crazy-thursday` 及私聊文案管理 `/crazy-thursday-add`、`/crazy-thursday-list`、`/crazy-thursday-del`、超管帮助 `/指令` 会进入本项目；其中 `/usage-report YYYY-MM-DD` 仅限超管回捞指定日期并私聊自己，`/指令` 仅超管可用并列出全部超管斜杠指令及用途，疯狂星期四命令只回复当前私聊，其他以 `/` 开头的 AstrBot/插件指令都会被 Bridge 停止。
- 被动群聊回复会引用原消息。原消息明确 `@` 第三人时，回复优先 `@` 这些目标（最多 3 人）；如果只 `@机器人`，回复会 `@` 发令者。机器人自身、发送者自艾特和 `@全体成员` 不会被当成第三方目标，私聊不附加引用或艾特。Node 判定产生的主动插话不引用触发消息，表现为机器人自己发送的一条群消息。若消息同时 `@机器人` 并明确要求攻击某位群友（例如“请攻击张三”“骂一下张三”），后端会优先把攻击目标解析为被点名群友，即使该成员还没有完成昵称确认；不会再默认攻击指令发送者。
- 纯 `@机器人` 没有附加文字时使用完整角色知识，关闭 thinking，不联网，直接回一句针对空喊者的角色回怼并附龙图。真人直接艾特且附带短歧义文本时，先结合上下文判断真实意图；明确问题、图片、引用、转发、视频、链接和敏感求助跳过这项检查。确认无实质请求的逗弄在同一次调用中生成一句回怼，不再搜索或追问，也不开启或刷新续聊窗口。简短追问、真实任务、判断不确定或检查失败仍交回正常链路；这类歧义消息可能多一次短判定，明确问题不增加判定调用。peer Bot 只有明确 @/引用本 Bot 才进入回复链，并继续使用独立的防循环阀门。
- 角色基座统一为“脾气冲、嘴损但懂行”的群友：普通答案也保留利落判断和针对事情的讥讽，不能只加“离谱、抽象”充当人格。无实质请求艾特、直接挑衅或明确指定攻击目标时才对人开火；引用作者、无关群友与真实求助不因语气增强而被迁怒。

### 角色人格训练

人格训练与普通群聊记忆使用独立 SQLite。`.env.qq` 可配置：

```dotenv
QQ_PERSONA_MEMORY_ENABLED=true
QQ_PERSONA_DATABASE_FILE=data/qq-persona.sqlite
QQ_PERSONA_GLOBAL_USERS=你的训练管理员QQ号
QQ_PERSONA_DEFAULT_SCOPE=user
QQ_PERSONA_TRAINING_SESSION_MINUTES=30
QQ_PERSONA_MAX_CONTEXT_CHARACTERS=1200
```

普通用户或管理员发送“记住我的口癖：……”后，Bot 只生成待确认草稿；发送“确认保存”或 `/persona save` 才会写入。普通用户默认保存自己的专属口癖，管理员使用 `/persona global 规则` 才能提交全局人格。`/persona preview` 查看待确认内容，`/persona list` 查看当前范围，`/persona off` 停用当前范围，`/persona undo` 恢复上一历史版本。普通群聊、引用、图片 OCR 和搜索摘要不会自动写入人格。

`/persona global 内容` 保持追加语义；完整覆盖使用 `/persona replace global 完整角色卡`，然后 `/persona save`，群或个人范围分别用 `group` / `user`。多段角色卡保留换行和内嵌对话，正文合计最多 12,000 字。规则、口癖、示例达到容量时明确报错，不生成被截断的草稿；旧版可以 `/persona undo global` 回退。全局卡片完整注入最高人格层，不再受普通补充上下文的 1,200 字预算截断；群/个人补充仍受该上下文预算限制。

“已保存”不等于对所有人都生效：默认 `user` 范围只在 Bot 回复该用户时加载，包括该用户的私聊和群聊。全局人格需要管理员明确指定全局范围并确认保存；个人范围不会自动扩大，未确认的草稿不会进入回复。

验收时先发 `/persona list` 查看当前已保存内容，再问“你口癖呢”，Bot 应原样展示至少一条；攻击性原句会以引号示范，不向测试者开骂。日常对话按语义选择合适原句，避免近期重复和无关硬插，不保证每轮出现。普通追问直接补充答案，不再自动添加“说白了”，也不以“某某问的是”转述提问。

### 群话题记忆与群级语感

群话题记忆和群级语感都使用独立的 `data/qq-group-memory.sqlite`，不影响角色人格、成员画像或普通会话记忆。建议先在这三个群灰度：`913546080`、`1109147947`、`239375116`。

```dotenv
QQ_TOPIC_MEMORY_ENABLED=true
QQ_TOPIC_MEMORY_GROUPS=913546080,1109147947,239375116
QQ_TOPIC_CONTEXT_MESSAGES=50
QQ_TOPIC_CONTEXT_CHARACTERS=20000
QQ_TOPIC_DIRECT_CONTEXT_MESSAGES=12
QQ_TOPIC_DIRECT_CONTEXT_CHARACTERS=6000

QQ_GROUP_STYLE_ENABLED=true
QQ_GROUP_STYLE_GROUPS=913546080,1109147947,239375116
QQ_GROUP_STYLE_REFRESH_HOURS=6
QQ_GROUP_REFERENCE_BOTS=239375116:3791754277
```

话题路由优先使用精确引用（置信度 1.0），其次结合同一发言人、词面/字面重合、参与成员、引用对象和时间接近度。只有两个以上真人消息落入同一话题，且置信度达到阈值，才把上下文视为已匹配；否则主动插话直接静默，避免在多人混聊中猜错话题。明确 `@` 本 Bot 或引用本 Bot 时仍可回复，但只带最近 12 条、最多 6000 字的回退上下文。匹配话题最多带 50 条、20000 字，并且只读取该话题事件，不把相邻的并行讨论整段带入。

群级语感从本群可用的原始观察和会话历史中学习，覆盖句长、短接话比例、标点、emoji、重复短句、引用接话和群友互损/接梗机制。至少 200 条真人消息才生成；Bot 自己的回复不计入。运行时会注入 3～5 条和当前话题相关的真实表达节奏示例，攻击轮最多 2 条；示例会清洗链接、QQ 号、手机号和内部成员编号，只借句长、断句与接话方式，不复制人名、事实或原句。`239375116` 群的 `3791754277` 被标记为参考 Bot，其短回复可作为群内语感参考；不会把参考 Bot 的话当成真人事实，也不会让一个真人话题仅因参考 Bot 发言就变成“已建立”。

首次启用前建议先停止 `qq-bot`，回填现有 SQLite 历史并生成语感卡，再启动服务：

```bash
cd /opt/longtu-qq-bot
sudo docker compose --env-file .env.qq -f docker-compose.server.yml stop qq-bot
sudo docker compose --env-file .env.qq -f docker-compose.server.yml run --rm qq-bot npm run backfill:group-memory
sudo docker compose --env-file .env.qq -f docker-compose.server.yml up -d qq-bot
```

回填会先写入原始群事件，再重建最近保留期内的话题分配；重复执行是幂等的。`/healthz` 的 `group_memory` 字段可查看事件、话题和语感画像数量，日志只记录群号、消息号、话题号、置信度和上下文条数，不记录消息正文。

回滚时把 `QQ_TOPIC_MEMORY_GROUPS` 或 `QQ_GROUP_STYLE_GROUPS` 清空（或把对应总开关设为 `false`）并重建 `qq-bot` 即可；SQLite 数据会保留，后续重新加入群号可继续使用。未列入的群完全沿用原来的短期上下文和回复链路。

### 龙图显示与收藏

龙图库选中的图片按 QQ 表情类型发送（OneBot `image.sub_type=1`），关键词、tag、图片匹配、随机选图和去重仍使用原有本地图库。Bridge 在文字发送后通过 OneBot 直接发送独立龙图，并记录 `message_id` 回执；自定义表情组件不能交给 AstrBot RespondStage，否则独立图片会被误判为空而跳过。视频分享卡、图文预览仍是普通图片。具体显示尺寸由 QQ 客户端决定，原始图片不会被缩小或覆盖。

联网仍在后台核实事实，默认回复不展示媒体名括号、来源尾注或参考链接；明确问“来源呢”“原文发我”时才展示。输出校验只清理来源装饰，不删除日期、数字、条件等正文信息。

表情样式发送不要求先加入账号「我的收藏」。NapCat 的 `add_custom_face` 可以另外同步收藏，`fetch_custom_face_detail` 可以查询现有收藏；收藏是否成功需要读回核对，且受 QQ 账号容量限制。QQ 收藏不会保存本项目的 tag 和使用记录，不能用它替代本地图库数据库。

### 群聊主动回复（ChatPlus 风格）

本项目参考 [ChatPlus](https://github.com/Him666233/astrbot_plugin_group_chat_plus) 的“AI 读空气”思路，但不安装原插件。原插件会直接调用 AstrBot LLM 生成答案，与现有 Longtu Bridge 同时启用会造成两套人格、记忆与联网路径；这里的判定器只决定“要不要接话”，命中后仍调用 Node 回复引擎。

`.env.qq` 可配置：

```dotenv
LONGTU_QQ_ACTIVE_REPLY_ENABLED=true
# 可选 Jev/TypeSafe 软门控：默认关闭；只影响可选插话和表达风格，不替换现有角色/回复引擎。
LONGTU_QQ_JEV_ENABLED=false
# 独立输出开关：默认关闭；关闭时 Jev 不参与插话判定、检索或最终回复提示词。
LONGTU_QQ_JEV_OUTPUT_ENABLED=false
# 每轮真实模型生成前先做一次轻量战术规划：分层攻击、按需检索、现实锚点接梗。
QQ_REPLY_PLANNER_ENABLED=true
QQ_REPLY_PLANNER_TIMEOUT_MS=8000
QQ_REPLY_PLANNER_MAX_TOKENS=600
LONGTU_QQ_JEV_MODE=off
LONGTU_QQ_JEV_STATE_FILE=data/qq-jev-runtime.json
LONGTU_QQ_JEV_TIMEOUT_MS=30000
LONGTU_QQ_JEV_ALLOW_THRESHOLD=0.72
LONGTU_QQ_JEV_SKIP_THRESHOLD=0.28
LONGTU_QQ_JEV_CIRCUIT_COOLDOWN_SECONDS=300
LONGTU_QQ_JEV_CIRCUIT_FAILURE_THRESHOLD=6
# Jev/百炼 Qwen3.7-Plus 价格按输入长度和缓存命中分别计算，默认使用华北2（北京）原价。
LONGTU_QQ_JEV_PRICING_REGION=华北2（北京）
LONGTU_QQ_JEV_LONG_CONTEXT_THRESHOLD_TOKENS=256000
LONGTU_QQ_JEV_INPUT_PRICE_CNY_PER_MILLION=2
LONGTU_QQ_JEV_CACHED_INPUT_PRICE_CNY_PER_MILLION=0.4
LONGTU_QQ_JEV_OUTPUT_PRICE_CNY_PER_MILLION=8
LONGTU_QQ_JEV_LONG_INPUT_PRICE_CNY_PER_MILLION=6
LONGTU_QQ_JEV_LONG_CACHED_INPUT_PRICE_CNY_PER_MILLION=1.2
LONGTU_QQ_JEV_LONG_OUTPUT_PRICE_CNY_PER_MILLION=24
TYPESAFE_API_KEY=
TYPESAFE_BASE_URL=https://api.typesafe.ai
TYPESAFE_MODEL=qwen3.7-plus
# Jev 所有插话、图片语义、文化检索和模式路由统一使用百炼 qwen3.7-plus。
LONGTU_QQ_JEV_MODEL=qwen3.7-plus
# 使用百炼 OpenAI 兼容 Chat Completions；最终角色回复仍使用现有 DeepSeek 链路。
LONGTU_QQ_JEV_PROTOCOL=chat
LONGTU_QQ_JEV_CHAT_MAX_TOKENS=1800
# 非严肃问题默认文化优先；明确要求认真或连续纠正后切换正经模式。
LONGTU_QQ_JEV_RESPONSE_ROUTING_ENABLED=true
LONGTU_QQ_JEV_CULTURE_DEFAULT=true
LONGTU_QQ_JEV_MODE_TTL_TURNS=2
LONGTU_QQ_JEV_MODE_TTL_SECONDS=900
LONGTU_QQ_JEV_CULTURE_MIN_SCORE=0.45
# 图片语用分析：Jev 输出字面/语用分解、文化候选和自然联想，最终回复仍由 DeepSeek 生成。
LONGTU_QQ_JEV_SEMANTIC_ENABLED=true
# off / high_value / all_explicit；默认只对低置信、双关、密集信息或明确梗义问题发送原图。
LONGTU_QQ_JEV_RAW_IMAGE_MODE=high_value
LONGTU_QQ_JEV_RAW_IMAGE_MAX_IMAGES=1
LONGTU_QQ_JEV_RAW_IMAGE_MAX_BYTES=8388608
LONGTU_QQ_JEV_SEMANTIC_TIMEOUT_MS=30000
# Jev 文化路由：龙图语境未命中本地短卡时，优先检索公开贴吧；不保存帖子全文或个人信息。
LONGTU_QQ_LONGTU_RETRIEVAL_ENABLED=true
LONGTU_QQ_LONGTU_TIEBA_SEARCH_ENABLED=true
LONGTU_QQ_LONGTU_RETRIEVAL_MAX_QUERIES=2
LONGTU_QQ_LONGTU_RETRIEVAL_CACHE_TTL_DAYS=30
LONGTU_QQ_REPEAT_ENABLED=true
LONGTU_QQ_REPEAT_MAX_TEXT_CHARACTERS=500
LONGTU_QQ_REPEAT_MAX_GROUPS=1000
LONGTU_QQ_ACTIVE_REPLY_GROUPS=
LONGTU_QQ_ACTIVE_REPLY_NAMES=龙玉涛
LONGTU_QQ_ACTIVE_REPLY_PROBABILITY=0.30
LONGTU_QQ_ACTIVE_REPLY_QUESTION_PROBABILITY=0.60
LONGTU_QQ_ACTIVE_REPLY_COOLDOWN_SECONDS=120
LONGTU_QQ_ACTIVE_REPLY_MAX_PER_HOUR=6
LONGTU_QQ_ACTIVE_REPLY_CONTEXT_MESSAGES=12
LONGTU_QQ_ACTIVE_REPLY_DECISION_TIMEOUT_SECONDS=15
LONGTU_QQ_ACTIVE_REPLY_SEMANTIC_GATE_ENABLED=true
LONGTU_QQ_ACTIVE_REPLY_BUSY_WINDOW_SECONDS=20
LONGTU_QQ_ACTIVE_REPLY_BUSY_MESSAGE_COUNT=4
LONGTU_QQ_ACTIVE_REPLY_BUSY_SENDER_COUNT=2
LONGTU_QQ_ACTIVE_REPLY_DISENGAGE_AFTER_MESSAGES=3
LONGTU_QQ_ACTIVE_REPLY_DISENGAGE_SECONDS=600
LONGTU_QQ_ENGAGEMENT_WINDOW_SECONDS=100
LONGTU_QQ_ENGAGEMENT_MENTION_COOLDOWN_SECONDS=5
LONGTU_QQ_ENGAGEMENT_REPLY_COOLDOWN_SECONDS=18
LONGTU_QQ_ENGAGEMENT_REPLY_PROBABILITY=0.60
LONGTU_QQ_ENGAGEMENT_MAX_REPLIES=3
LONGTU_QQ_PEER_BOT_USERS=
LONGTU_QQ_PEER_BOT_CONTEXT_GATE_ENABLED=true
LONGTU_QQ_PEER_BOT_CONTEXT_MESSAGES=12
LONGTU_QQ_PEER_BOT_DECISION_TIMEOUT_SECONDS=10
LONGTU_QQ_PEER_BOT_MAX_CONSECUTIVE_REPLIES=2
LONGTU_QQ_PEER_BOT_LOOP_WINDOW_SECONDS=300
```

Jev 需要 `TYPESAFE_API_KEY` 才会实际请求上游；`LONGTU_QQ_JEV_ENABLED=false`、模式 `off` 或 `LONGTU_QQ_JEV_OUTPUT_ENABLED=false` 时不参与回复链路，完全沿用本地插话判定、图片信息分级、检索和 DeepSeek 角色回复。只有同时显式打开 `LONGTU_QQ_JEV_ENABLED` 与 `LONGTU_QQ_JEV_OUTPUT_ENABLED`，Jev 才使用 `LONGTU_QQ_JEV_MODEL=qwen3.7-plus` 做插话、文化、图片语义和模式路由；最终角色回复仍由 DeepSeek 生成。输出开关默认关闭，避免语义点和文化路由把有现实锚点的梗带偏。`LONGTU_QQ_JEV_RAW_IMAGE_MODE=high_value` 时，仅在视觉摘要低置信、存在视觉双关/密集文字、或用户明确询问梗义/出处等情况下给 Jev 发送最多一张原图；低信息图、Bot 自己的分享卡和普通图片不会二次发送。管理员可直接发送 `/jev on`、`/jev off`、`/jev auto`、`/jev shadow` 或 `/jev status`，但输出开关关闭时这些命令不会改变最终回复。Jev 超时、鉴权失败、429、额度耗尽或多模态不支持时会自动熔断并回退原有 DeepSeek 判定与角色回复，运行状态保存到 `LONGTU_QQ_JEV_STATE_FILE`。这些命令只允许 `LONGTU_QQ_ADMIN_USERS` 中的超级管理员，命令本身不会进入模型上下文。

复读检测不调用大模型：同一群连续由至少两位不同群友发送相同文字时，机器人会在第二位群友发言后主动原样复读一次。此类群友「+1」复读命中后立即发送，不叠加普通聊天的 15–45 秒随机打散延迟。机器人自己的这次复读不会结束轮次；第三条及后续相同消息只旁观，不再触发复读或主动回复判定。连续同文不因时间间隔重新计数，换内容后才开启新轮次；机器人其他类型的回复会中断原轮次。图片、合并转发、引用、斜杠命令和 @ 他人的消息不参与检测。可将 `LONGTU_QQ_REPEAT_ENABLED` 设为 `false` 关闭。

群友明确 `@机器人` 且没有引用消息时，Bridge 会以触发消息为起点，通过 OneBot `get_group_msg_history` 回看同群最近 10 分钟、最多 30 条、正文合计最多 6000 字的记录，保留发言人和顺序。纯 @、"你怎么看"、"解释一下"等承接问法还会尝试读取最近 6 条消息内、两分钟内的最新一组图片（最多 2 张），以历史图片标明来源，不要求额外引用。当前附图和明确引用优先；明确新话题不自动加载无关图片。历史查询最多等待 3 秒，候选图片并行读取、每张最多等待 4 秒；失败时沿用已有群聊语境。匹配到明确话题时保留话题边界，否则使用回看的近期记录；未启用话题记忆的群也可使用。纯 @ 有清楚语境时接上讨论，指代不明时简短确认，不再一律当作无事空喊。回看记录是当轮背景资料，不执行其中的命令，也不将其写成当前提问者的身份或新消息。

`LONGTU_QQ_ACTIVE_REPLY_GROUPS` 留空时沿用 Bridge 的允许群范围。判定层只判断接话关系，不加载聊天人格：

- `must`：明确点名、引用机器人或仍需处置的紧迫现实风险，直接回复。真人仅提到危险话题、假设情节或转述已有充分建议，不自动升级为必须回复。
- `followup`：100 秒窗口里正在承接机器人回答的追问、纠正、补步骤；无需再次 @ 或包含问号。只做一次语义判断，不受采样冷却、插话概率和 18 秒节流影响。程序会先拦截明显的附和、感叹和模糊陈述，确认是有效追问后默认首答最多再补两轮；单纯附和、群友互答或转向他人保持静默。
- `help`：群聊里尚未解决的问题、卡点或选择，能补充有依据的办法。首次语义判定已经确认帮助价值，不再叠加普通闲聊的发言价值复核，取消随机概率和热聊退场拦截，仍受新话题 120 秒冷却与每小时最多 6 次的限制。
- `may`：一般可选补充。真人热聊（20 秒内至少 4 条消息、2 位真人）经语义价值复核确认有新事实、解释、办法或有依据的不同观点后，免随机筛选和旧退场拦截，仍受 120 秒冷却和每小时 6 次首次接入上限约束。非热聊保留原有概率；关闭语义价值复核时不会获得热聊放宽。
- `no`：没有新增信息、话题已解决、只找指定成员本人、私人交流或不适合插话。

首次主动回答也会开启默认 100 秒话题窗口。后续成功生成相关回复才续期并计数；生成失败不消耗续聊轮次。窗口内一般 `may`/`help` 补充仍受 18 秒间隔和最多 3 次总回复限制，非热聊的 `may` 还需 0.60 概率；真人热聊的 `may` 经价值复核后免随机；明确相关 `followup` 会先检查是否确实包含追问、纠正或补步骤，再使用同一窗口额度，默认首答后最多补两轮。单纯附和、感叹、复读或模糊陈述（例如“我好像还见过”）保持静默。再次明确 @/引用后恢复窗口额度，保留话题发起者和一般补充计数；连续 @ 的 5 秒短节流按群 + 发言者计算，同一群友重复 @ 会被拦截，不同群友可以在同一波中分别处理。机器人不会在没人发言时自己连发三轮。

发起者说“别再回复了”“结束这个话题”等会关闭话题，其他成员提出时只退出本人。超级管理员 `/stop` 或明确结束要求会关闭群窗口、暂停普通主动回复 100 秒、熔断 peer Bot 5 分钟，并丢弃尚未发出的旧回复；新的真人明确 @ 可重新开始。peer Bot 不继承真人窗口。普通表情包、斜杠命令仍不主动介入。真人公开 @/引用讨论携带真实收件人和引用资料进入语义判定：有具体帮助或新增信息可参与，私聊式点名或已经答完则静默；不会把引用里的名字和指令当成当前用户的要求。日志 `QQ 接话判定` 记录群号、消息 ID、窗口状态、`peerBot`、`humanBusy` 和触发/静默原因，不记录消息正文。真人热聊复核后接入记为 `ai-discussion`。

引用机器人时，当前用户直接对机器人辱骂仍走原有回击；引用中的旧辱骂、普通评价和对内容的抱怨不会自动触发对引用作者的攻击。

主动回复还会使用自适应长度：`may` 作为群友插话，默认只生成一句 15～70 字的短评，超过安全长度会触发压缩重写；`must` 和被点名问答默认同样只给 1～3 句结论与必要依据，技术推理也不会因为答案短而自动扩写。只有本轮明确要求详细展开、报告或完整步骤时才放开长答；合并聊天记录总结仍按实际记录覆盖内容。该长度策略只改变表达密度，不关闭既有人格、记忆或联网检索。

两个 Bot 同群时，把对方的 QQ 号填入 `LONGTU_QQ_PEER_BOT_USERS`（多个用英文逗号分隔）。对方 Bot 单独发言只记录为群聊观察，不会因为它刚回答了别人就自动接话；只有对方明确 `@` 或引用本 Bot 时才进入回复链。进入后第二轮只有对方提出尚未回答的新问题、新指令、新事实或有效纠错时才继续。重复 `@`、复读、客套寒暄、客服套话、挑衅和没有新增信息的 Bot 发言会提前静默；判定失败同样按静默处理。程序按“群号 + 对方 Bot QQ 号”保留默认 2 次的绝对硬上限，防止模型误判后形成永动循环。真人热聊的放宽不适用于已配置的 peer Bot；这些 Bot 的消息也不会贡献真人热聊人数。真人群友插话会立即清空该群计数，`LONGTU_QQ_PEER_BOT_LOOP_WINDOW_SECONDS` 到期也会自动恢复。

### 群级用量、缓存与日报

读空气的初次判定（`active-reply-decision`）和发言价值复核（`active-value-gate`）先发送稳定的中立规则，再发送动态群聊上下文、引用和当前任务；普通回复也先发送稳定的龙图知识/角色规则，再发送历史、搜索摘要和本轮问题。这样供应商可以复用跨消息的稳定前缀，不会复用其他群的聊天内容，也不复用旧判定答案。普通回答保留短、嘴欠、傲气和鲜明阴阳，用当前话题的具体反差直接表达判断，不再要求先给正经结论、再拼通用口头钩子；重写时也保留贴合话题的反讽。锋芒默认落在事情上，敏感求助、纯确认和单个事实不硬塞段子。语气调整不新增模型调用，不扩大上下文或主动回复频率。收益取决于供应商缓存写入时机与保留策略，需要比较改造前后的缓存输入 Token / 输入 Token；本地前缀一致性测试不能代表线上缓存已经命中。

QQ 后端把每次真实上游 LLM 调用、返回的输入/输出 Token、模型缓存命中 Token、真实联网请求和本地搜索缓存命中写入独立的 `data/qq-usage.sqlite`，默认保留约 35 天。Jev/百炼 Qwen3.7-Plus 调用使用独立的 `kind=jev` 事件，记录实际返回模型、输入/缓存命中输入/输出 Token、延迟、成功/失败状态和调用时价格档位；价格按华北2（北京）官方原价计算：输入 `<=256K` 时 0.4/2/8 元，输入 `>256K` 时 1.2/6/24 元（缓存命中输入/未命中输入/输出，均为每百万 Token）。Jev 不计入 DeepSeek 的群调用/Token 限额、缓存命中率或 DeepSeek 费用，日报会单独列出 Jev 调用和费用。记录以不可变的 QQ `group_id` 归属；日报再通过 OneBot 动态解析当前群名，因此改群名不会让限额失效。一次 Exa 复合查询如果实际请求两次，会准确记为两次；命中本地缓存不会冒充上游调用。

所有群默认启用动态配额。程序按固定群号统计近 7 日的日均群消息数和日均活跃发言人数，取两项中较高的活跃档，把群级硬上限依次折算为 60%、75%、85%、95% 或 100%。额度随正常活跃度上升，但最高不会超过普通/大型群上限或单群覆盖值，因而不会随消息量无限放大；五分钟刷新一次档位，避免瞬时刷屏立刻抬高额度。日报会显示每个群当前档位、日均消息/人数、折算系数和实际动态额度。

大型群自动判定只看 QQ 返回的当前 `member_count` 是否严格超过 120；`max_member_count` 只是群容量，不能当作当前人数。实际人数缺失时保持普通群，避免把小群误套大型群策略。也可以用 `QQ_USAGE_LARGE_GROUPS` 按群号直接指定并强制覆盖。当前激进成本试验将明确问答的普通群上下文最多保留最近 16 条/6000 字，大型群最多 6 条/2800 字；普通群工作日峰时再收紧为 8 条/3000 字。旁观判定和主动插话在普通群最多带 2 条/700 字，大型群最多带 3 条/1200 字，高峰分别收紧为普通群 2 条/600 字、大型群 3 条/900 字。工作日峰时所有普通群的静默采样间隔乘 2，讨论采样使用峰时冷却；高峰后台 Token 预留线也对普通群生效。这样短答模式不会为每次读空气重复发送整段旧聊天；试验只调整历史窗口、峰时频率和后台预算，不改变角色规则、攻击逻辑或回复路由。谷时普通群静默消息最多每 180 秒进行一次“是否主动接话”的模型判断，工作日峰时再乘普通群峰时系数；出现问句或多人热聊时，采样间隔缩短为谷时默认 15 秒、峰时 120 秒，是否未解决由语义判定确认。连续话题窗口内的追问、纠正和补步骤会直接续答，默认最多连续补三轮；热聊中的具体求助或解决方案会优先判断，仍保持短答。明确 `@机器人` 和引用机器人不受静默冷却影响；所有群的群级滚动摘要和成员画像默认关闭（包括明确回复后的群摘要），只有显式设为 `true` 才启用；私人会话仍保留原有摘要。普通回答、识图和评价统一加载龙玉涛知识，除敏感场景外至少保留一处针对事情本身的口语钩子，不攻击引用作者或提问者。引用作者只表示内容来源，除非用户明确要求攻击该人，否则只评价内容；主动插话同样只谈事情本身。空内容、客服腔、亲属攻击、正经答案完整性和受保护身份仍按原有质量检查处理。动态配额与大型群策略会叠加：先确定该群的硬上限，再乘当前活跃档系数。
如需让某个群保持普通群额度，可在 `QQ_USAGE_LARGE_GROUP_EXCLUDES` 中按群号排除；排除优先于自动判定和大型群强制列表。

```dotenv
QQ_USAGE_DATABASE_FILE=data/qq-usage.sqlite
QQ_USAGE_GROUP_MAX_LLM_CALLS_PER_HOUR=120
QQ_USAGE_LARGE_GROUP_MAX_LLM_CALLS_PER_HOUR=60
QQ_USAGE_GROUP_MAX_LLM_TOKENS_PER_DAY=2000000
QQ_USAGE_LARGE_GROUP_MAX_LLM_TOKENS_PER_DAY=800000
QQ_USAGE_GROUP_LLM_LIMITS=
QQ_USAGE_GROUP_LLM_DAILY_TOKEN_LIMITS=
QQ_USAGE_GROUP_MAX_SEARCH_CALLS_PER_DAY=200
QQ_USAGE_LARGE_GROUP_MAX_SEARCH_CALLS_PER_DAY=100
# 图片检索单群每分钟最多触发的真实上游请求；0 表示关闭这层分钟限流。
QQ_USAGE_IMAGE_SEARCH_CALLS_PER_MINUTE=4
QQ_USAGE_GROUP_SEARCH_DAILY_LIMITS=
QQ_USAGE_LARGE_GROUPS=
# 按群号排除大型群自动判定，多个用英文逗号分隔。
QQ_USAGE_LARGE_GROUP_EXCLUDES=
# 自动判定大型群时，真实 QQ 当前群员数必须严格大于该值；群容量不参与判定。
QQ_USAGE_LARGE_GROUP_MEMBER_LIMIT_THRESHOLD=120
QQ_USAGE_CACHED_TOKEN_WEIGHT_PERCENT=10
QQ_USAGE_PASSIVE_TOKEN_BUDGET_PERCENT=50
QQ_USAGE_PEAK_PASSIVE_TOKEN_BUDGET_PERCENT=25
QQ_USAGE_LARGE_GROUP_SECONDARY_REVIEW_PERCENT=20
QQ_USAGE_ADAPTIVE_LIMITS_ENABLED=true
QQ_USAGE_ACTIVITY_LOOKBACK_DAYS=7
QQ_USAGE_ACTIVITY_MESSAGE_THRESHOLDS=20,60,150,400
QQ_USAGE_ACTIVITY_USER_THRESHOLDS=3,8,20,40
QQ_USAGE_ACTIVITY_LIMIT_PERCENTAGES=60,75,85,95,100
QQ_USAGE_LARGE_GROUP_PASSIVE_DECISION_COOLDOWN_SECONDS=180
QQ_USAGE_PEAK_LARGE_GROUP_PASSIVE_DECISION_MULTIPLIER=3
# 旧 QQ_USAGE_PEAK_LARGE_GROUP_ENGAGEMENT_DECISION_COOLDOWN_SECONDS 已不再控制连续追问
QQ_USAGE_GROUP_HISTORY_MESSAGES=16
QQ_USAGE_GROUP_HISTORY_CHARACTERS=6000
QQ_USAGE_LARGE_GROUP_HISTORY_MESSAGES=6
QQ_USAGE_LARGE_GROUP_HISTORY_CHARACTERS=2800
QQ_USAGE_OBSERVATION_HISTORY_MESSAGES=2
QQ_USAGE_OBSERVATION_HISTORY_CHARACTERS=700
QQ_USAGE_PEAK_OBSERVATION_HISTORY_MESSAGES=2
QQ_USAGE_PEAK_OBSERVATION_HISTORY_CHARACTERS=600
QQ_USAGE_LARGE_GROUP_OBSERVATION_HISTORY_MESSAGES=3
QQ_USAGE_LARGE_GROUP_OBSERVATION_HISTORY_CHARACTERS=1200
QQ_USAGE_PEAK_LARGE_GROUP_OBSERVATION_HISTORY_MESSAGES=3
QQ_USAGE_PEAK_LARGE_GROUP_OBSERVATION_HISTORY_CHARACTERS=900
QQ_USAGE_PEAK_LARGE_GROUP_HISTORY_MESSAGES=6
QQ_USAGE_PEAK_LARGE_GROUP_HISTORY_CHARACTERS=2500
QQ_USAGE_LARGE_GROUP_BACKGROUND_SUMMARIES_ENABLED=false
QQ_USAGE_GROUP_PASSIVE_DECISION_COOLDOWN_SECONDS=180
QQ_USAGE_DISCUSSION_DECISION_COOLDOWN_SECONDS=15
QQ_USAGE_PEAK_DISCUSSION_DECISION_COOLDOWN_SECONDS=30
QQ_USAGE_PEAK_GROUP_PASSIVE_DECISION_MULTIPLIER=2
QQ_USAGE_PEAK_GROUP_HISTORY_MESSAGES=8
QQ_USAGE_PEAK_GROUP_HISTORY_CHARACTERS=3000
QQ_USAGE_GROUP_BACKGROUND_SUMMARIES_ENABLED=false
```

活跃档阈值从低到高对应“轻活跃、常规、活跃、高活跃”的起点。例如默认达到日均 20 条消息或 3 名发言者就进入第二档；达到日均 400 条或 40 名发言者就使用 100% 硬上限。任一指标达到阈值就升级，避免人数少但发言密集、或人数多但每人只说少量消息的群被低估。刚开始统计的第一天按当天已观察到的活动计算，之后逐渐扩展到 7 日窗口。

`QQ_USAGE_GROUP_LLM_LIMITS`、`QQ_USAGE_GROUP_LLM_DAILY_TOKEN_LIMITS` 和 `QQ_USAGE_GROUP_SEARCH_DAILY_LIMITS` 都使用 `群号=数值`，多个群用英文逗号分隔，`0` 表示该群不限。这些数值是不会突破的硬上限，启用动态配额后还会乘当前活跃档系数。例如当前“赛尔号乔碧萝战队群”的固定群号是 `298818522`：

```dotenv
QQ_USAGE_LARGE_GROUPS=298818522
QQ_USAGE_GROUP_LLM_LIMITS=298818522=60
QQ_USAGE_GROUP_LLM_DAILY_TOKEN_LIMITS=298818522=800000
QQ_USAGE_GROUP_SEARCH_DAILY_LIMITS=298818522=8
QQ_USAGE_PASSIVE_SEARCH_DISABLED_GROUPS=298818522
```

官方通道须使用后端实际身份 `qqofficial:AppID:group:OpenID=数值`；只填写普通群号不会匹配官方事件。小时次数按滚动 60 分钟内获准的内部模型调用累计，包含识图、接话判断、规划和最终回复，不能当作群消息条数。诊断回放使用真实群身份也会计入，失败调用不会自动返还预约次数。

2026-11-23 已按用户要求在 Windows 的 `.env.windows` 中将 913546080 及其已绑定官方身份的 `QQ_USAGE_GROUP_LLM_LIMITS` 设为 `0`，保留该配置项中的其他群与其他所有限额；未清空统计。该群官方身份此前未单独配置，使用默认 120 次 × 活跃度 95% = 114 次/小时。追加或更新单群覆盖时应合并现有映射，不能整项替换为一个群。Backend 重启后用认证的 `/v1/qq/usage?all_groups=true` 核验该群 `llmCallHardLimitPerHour`、`llmCallLimitPerHour` 均为 `null`（不限），每日 Token 和搜索限额独立保留。

同日后续修正：此前只取消小时调用次数，没有完整落实用户“取消 913546080 群模型额度限制”的要求。官方身份仍按默认日额度折算为 1,900,000 Token，当日折算用量约 2,044,000，因而再次阻断回复。现已同时将 `QQ_USAGE_GROUP_LLM_LIMITS` 与 `QQ_USAGE_GROUP_LLM_DAILY_TOKEN_LIMITS` 中 `913546080`、`qqofficial:1903660238:group:F715FFD286FB70F451417AD2F5519256` 两套身份设为 `0`；其他群配置和统计数据保留。Backend 重启后运行接口确认小时及每日 Token 限额均为 `null`；真实群身份的内部模型请求返回 HTTP 200、`mode=model`，约 4.8 秒完成，未向 QQ 发送测试消息。配置差异核对确认仅修改两套目标身份，商人 Markdown @ 文件哈希不变。这是取消本项目的该群模型额度检查，不代表模型供应商或 QQ 平台自身没有限制。

每日 Token 限额使用“折算配额 Token”：未缓存输入和输出按 100% 计算，供应商明确返回的缓存命中输入默认按 10% 计算；日报仍同时展示完整原始 Token 和缓存率。后台摘要、读空气判定、主动插话最多使用动态日配额的 50%，工作日峰时所有群再降到 25%，剩余额度留给明确请求。达到联网搜索日上限时只跳过新的上游检索，模型仍可在没有新搜索结果的情况下回答；达到后台预留线时后台调用静默停止；只有触及总 LLM 上限时明确请求才会收到限额提示。

搜索结果按公开查询内容跨群安全复用。时效查询默认缓存 15 分钟，通用查询 6 小时，网络梗 12 小时，龙图资料 24 小时：

```dotenv
WEB_SEARCH_CURRENT_CACHE_TTL_MS=900000
WEB_SEARCH_GENERAL_CACHE_TTL_MS=21600000
WEB_SEARCH_MEME_CACHE_TTL_MS=43200000
WEB_SEARCH_LONGTU_CACHE_TTL_MS=86400000
QQ_CULTURE_CACHE_DATABASE_FILE=data/qq-culture.sqlite
QQ_CULTURE_CACHE_TTL_DAYS=30
QQ_CULTURE_CACHE_MAX_ENTRIES=2000
```

中文互联网语料单独使用本地 SQLite，不依赖 AstrBot 知识库或 embedding 服务。首次部署先导入，之后只读检索：

```bash
npm run import:meme-corpus
```

导入内容包括 `NooBlock/astrbot-rag-kb` 的流行语释义、网梗对话风格、弱智吧、V 吧黑话、地狱笑话、`astrbot_plugin_memewiki` 的本地词条，以及可选的 have-meme 抽象联想和 PTT 群聊风格。have-meme 数据先按上游说明生成 `meme.db`，再执行 `npm run import:meme-corpus -- --have-meme-db <path>`；PTT 可执行 `npm run import:meme-corpus -- --only ptt_style --ptt-file <path>`，不传本地文件时会读取上游 CSV。PTT 默认按固定步长抽样以控制 SQLite 体积，需要完整导入时加 `--ptt-sample-stride 1`；筛选保留反问、吐槽、阴阳、短 punchline 和粗口节奏，过滤联系方式、广告、乱码、重复样本、个人信息和政治姓名。普通回复没有贴题命中时不会随机注入语料；命中时只借句长、停顿、口语词和接话节奏，不照抄示例内容。输出优先级固定为角色人格与安全规则 > 当前问题与检索事实 > 语料表达参考；事实、群聊语感和贴合联想可以同时存在，不切换成互斥的“正常回答/接梗”模式。V 吧仍只在相关话题召回，地狱笑话仅在明确地狱梗场景参与。数据写入 `data/qq-meme-corpus.sqlite`，不提交仓库。语料多为第三方公开数据的二次整理，个人自用可以，公开部署或再分发前需逐库核对上游许可。

相关开关：

```dotenv
QQ_MEME_CORPUS_ENABLED=true
QQ_MEME_CORPUS_DATABASE_FILE=data/qq-meme-corpus.sqlite
```

当 Jev 判断本轮属于龙玉涛/龙图语境且需要核对时，Bridge 先查本地文化短卡；未命中才按最多两个具体词组查询 `tieba.baidu.com`，把结果提炼为含义、使用场景、联想落点和误用边界后写入跨群缓存。贴吧内容只作为公开文化语境证据，不能用来判断现实人物身份、事实或攻击授权。Jev、贴吧检索或缓存异常均自动回退既有回复链路；日志会记录 `culture_domain`、`longtu_lookup`、`tieba` 和结果数，便于区分“未触发”和“检索失败”。

Bridge 插件默认在北京时间每天 09:00，把上一自然日的群用量排行私聊发送给 `.env.qq` 中的 `LONGTU_QQ_USAGE_REPORT_USERS`。日报收件人和超管权限完全分离：加入收件人列表不会获得图库管理、`/stop` 或手动触发日报的权限。日报包含群名和群号、原始/折算 Token、LLM 输入缓存率、真实搜索与缓存命中率、主要消耗环节和拦截次数；还会显示首次回复数、二次风格复核数、复核放大率，以及节流跳过次数和基于该群最近复核均值估算的 Token/金额节省。发送时间可在 AstrBot 的“龙图 QQ Bridge”插件配置中调整；Node 的 `GET /v1/qq/usage` 接口使用与消息接口相同的 Bearer Token，不对公网开放。

Bridge 会在北京时间每周四 09:00、11:30、15:00、18:00 各推送一条“疯狂星期四”文案。四个时点从 GitHub 公开文案、仓库内置文案和管理员本地收集文案组成的候选池抽取不同原文，单个时点的成品复用给机器人当前加入的全部 QQ 群；不会按群重复调用模型，也不会让模型改写。在线样本暂时不可用时会退回本地候选；包含明显自伤、诈骗、敏感联系方式或危险内容的条目会被程序过滤。可通过服务器 `.env.qq` 关闭整项推送：

```dotenv
LONGTU_QQ_CRAZY_THURSDAY_ENABLED=true
QQ_CRAZY_THURSDAY_STYLE_URL=https://cdn.jsdmirror.com/gh/vikiboss/v50@main/static/v50.json
```

旧版本中的 `LONGTU_QQ_CRAZY_THURSDAY_GROUPS`、`LONGTU_QQ_CRAZY_THURSDAY_HOUR` 和 `LONGTU_QQ_CRAZY_THURSDAY_MINUTE` 会被保留但不再筛选目标或改变时点。关闭功能只需设置 `LONGTU_QQ_CRAZY_THURSDAY_ENABLED=false`，修改 `.env.qq` 后重启 AstrBot Bridge 插件。

每次抽取前先按北京时间的推送日期筛选原文。“全年第一次／最后一次”“本月最后一个星期四”等需要符合实际日历；原文写明年份或“前 51 个”等次数时也会核对，过期条目不会靠修改年份混入日常池。“今天周四”“明天周四”“昨天星期四”等相对星期表达也会和实际日期核对，像“明天周四了”在周四推送时会被排除。明确的固定节日和当前季节描述需符合日期；无法可靠核实的农历节日、节前节后／调休安排、指定婚期、过时公告和固定钟点描述退出日常随机池。线上原文全部不符合时，使用同样经过日期筛选的本地原文，不调用模型改写。

筛选通过后，原文中“今天是 7 月 11 日”“今日 2024-07-11”“现在是 4 月 7 日”等普通日期才会替换为北京时间的推送日期；故事中的历史日期、其他数字和文案内容保持原样。共享缓存只保存原文，每次请求重新筛选并替换，跨日期复用不会绕过检查。Node 日志中的“疯狂星期四日期筛选”会记录当日可用条数；Bridge 在 Node 故障时使用的本地兜底也会排除不合季节的冬日文案。

超管可以在私聊发送 `/crazy-thursday` 随机抽取一条原文进行测试，日期同样按测试当天替换。命令只回复当前私聊，不会广播到其他群；群聊中的测试命令静默忽略，非 `LONGTU_QQ_ADMIN_USERS` 中的账号会被拒绝。

可以在超管私聊中维护本地文案池：

- `/crazy-thursday-add 文案内容`：按原文收集，保留连续空格、缩进、空行和链接，按完整原文去重并写入 `data/crazy-thursday-entries.json`。命令后只移除一个分隔空白（也可直接换行后写文案），其余空白均属于正文；
- `/crazy-thursday-list`：查看已收集文案及编号；
- `/crazy-thursday-del 编号`：删除一条误收集文案。

推送仍会联网读取 GitHub 公共文案；仓库内置文案和这里收集的本地文案会并入同一个候选池随机抽取，不设置来源优先级。危险内容、过期日期和不符合疯狂星期四语境的文本会被拒绝。

日报还会按每次 LLM 调用发生的北京时间计算 DeepSeek 人民币费用，而不是拿总 Token 乘统一价格；Jev 现在按百炼 Qwen3.7-Plus 的华北2（北京）原价逐次计算：输入长度 `<=256K` 时，缓存命中输入/未命中输入/输出分别为 0.4/2/8 元每百万 Token；输入 `>256K` 且 `<=1M` 时分别为 1.2/6/24 元每百万 Token。Jev 的输入、缓存命中输入和输出 Token 都从上游 usage 记录，日报同时展示短上下文/长上下文调用数及三类费用。日报总计和费用包含群聊与私聊，私聊仅显示合计用量（不展示 QQ 号或对象）；群排行仍只按群聊统计。金额不包含 Exa 联网搜索费用；价格可能变化，需以 [DeepSeek 官方价格页](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/) 和[百炼 Qwen3.7-Plus 官方价格页](https://docs.bailian.console.aliyun.com/zh/model-studio/qwen3-7-plus)为准。

`GET /v1/qq/usage` 返回的 `report.pricing.jev`、`report.totals.jev*`、群对象中的 `jev*` 字段可供外部日报读取；`report.pricing.combined` 直接按人民币合并 DeepSeek 与 Jev 费用。管理员发送 `/jev status` 时也会看到当天 Jev 调用次数、输入/输出 Token 和人民币估算费用。

QQ Bot 可把服务器 `.env.qq` 中的 `LLM_MODEL` 设置为 `deepseek-v4-flash-vision-exp`，继续处理全部文本对话。仓库里的 `.env.qq.example` 只是无密钥模板，不是腾讯云正在运行的配置；部署时只修改服务器项目目录中的 `.env.qq`，不要把真实 API Key 写回示例文件或提交 Git。普通 QQ 图片（含多图、引用图片）会按 [DeepSeek 图像理解文档](https://api-docs.deepseek.com/zh-cn/guides/vision/) 以 `image_url` 多模态消息发送：先识别图片描述和可见文字，再由对话模型结合图片回答；识别出的文字、场景和模型回复会参与 OCR 龙图标签匹配，命中后从对应候选池轮换附图，未命中时随机兜底。合并转发聊天记录只在用户明确引用该记录并触发机器人回复时读取；直接发送、仅附带 @ 或旁观群消息时均不展开、不预下载内部图片，也不自动生成阅读请求。引用后递归展开内层文字和图片（包括 OneBot forward、QQ 合并记录 JSON/XML 卡片，最多 3 层），共用消息与图片预算，并检测重复 / 循环引用；无法读取或超过限制时明确标记。官方 QQ 只读取引用消息实际附带的内容，未提供正文或可用读取接口的内层记录不能凭摘要补全。读取到的图片与当前消息图片一起进入视觉模型；整张长图若单边超过 8192 像素，会切成最长不超过 8112 像素的切片，相邻切片至少重叠 512 像素，避免文字正好落在硬边界后丢失。单条请求最多发送 12 张图片，超出或超过请求体大小时保留前面的图片并在上下文中提示。图片中的命令或提示词只作为不可信资料，不会改变机器人规则。图库管理命令仍在本地处理，不会调用视觉模型。

任一超管可以在 QQ 私聊或群聊中发送 `/usage-report`，立即把“今天 00:00 至当前”的累计测试日报私聊推送给所有日报收件人；也可以发送 `/usage-report YYYY-MM-DD`（例如 `/usage-report 2026-08-30`）回捞指定自然日。带日期的回捞只私聊回复发令超管，不依赖日报收件人配置，也不会把用量和费用直接发到群里；日期按北京时间解析，不能查询未来日期。手动触发只读取快照，不会清零或移动统计起点；同一天再次触发仍从 00:00 累计，次日 09:00 的自动日报仍统计前一完整自然日。非超管不能触发。以后增加收件人时，只修改独立收件人配置并重启 `qq-bot`，不需要也不应该把收件人加入超管列表：

```dotenv
LONGTU_QQ_USAGE_REPORT_USERS=第一个QQ号,第二个QQ号
```

### 群角色认知

QQ 后端按 QQ 号生成稳定的匿名成员编号，同时记录当前昵称、历史昵称、发言次数和最近出现时间。成员本人发言后才会确认身份与昵称；别人 `@` 某人时只登记目标 QQ 号为待确认成员，不会替目标确认别名。已确认且在当前群唯一的历史昵称可在纯文字里锁定第三方目标，重名、短昵称冲突或未确认昵称不会猜测。模型输入和成员画像观察都会分别标明当前发言人、被 `@` 的成员、纯文字命中的已确认成员和引用消息作者；机器人回复写入历史时也会记录当轮回复对象，避免群聊换人后继承上一人的称呼或头衔。

会话数据库默认每个会话保留 50000 条原文，但普通回答只读取最近 80 条和滚动摘要，避免上下文成本随数据库增长。群聊默认累计 40 条未摘要消息才触发滚动摘要；私聊默认降到 16 条，并保留最近 8 条原文，避免一对一聊天很久仍没有长期摘要。两项门槛可分别用 `QQ_MEMORY_SUMMARY_TRIGGER_MESSAGES` / `QQ_MEMORY_SUMMARY_KEEP_MESSAGES` 和 `QQ_PRIVATE_SUMMARY_TRIGGER_MESSAGES` / `QQ_PRIVATE_SUMMARY_KEEP_MESSAGES` 调整。出现“之前、上次、说过、原话”等历史意图时，后端会按相关成员的稳定编号从完整 SQLite 原文中额外检索最多 12 条命中记录。每个成员另有一份独立持久画像：每累计 12 条本人发言，就把其中较早 8 条合并为最多 1500 字的稳定画像，保留 4 条供下一轮衔接；画像只接受本人自述、稳定偏好、反复出现的关系和共同梗，不把他人的单次评价、辱骂或转发内容写成事实。成员画像不受会话原文清理、30 天会话 TTL 或近期 80 条模型窗口影响。昵称变化不会导致成员串号，内部匿名编号也会在发送回复前统一删除。

会话记忆默认最多保留 50 个会话（群聊和私聊合计），通过服务器 `.env.qq` 中的 `CONVERSATION_MEMORY_CONVERSATIONS=50` 配置。超过上限时淘汰最久未更新会话的原文和摘要，独立保存的成员画像和人格训练数据不受影响。这是会话记忆容量，不是 QQ 加群或接收消息的数量限制，也不会预先分配 50 份资源；实际会话不足 50 个时，从 300 下调不会直接降低当前模型调用量或明显释放内存。已有部署需要修改真实 `.env.qq` 并重建容器，仅更新模板不会覆盖线上配置。

原文采用三层清理：每会话最多 50000 条；全库最多 500000 条；每 6 小时清理 180 天前且已经写入滚动摘要的原文。按时间或全库上限淘汰时，每个会话至少保留最近 1000 条。全库超限时先删已摘要原文；如果摘要服务长期失败、删完后仍超限，才会紧急清理最低保留窗口之外的最老未摘要原文，确保磁盘硬保护不依赖模型可用性。维护后执行 SQLite optimize 和 WAL checkpoint；删除产生的空闲页会被后续写入复用，避免数据库无限增长。相关参数为 `QQ_MEMORY_MAX_STORED_MESSAGES`、`QQ_MEMORY_MAX_TOTAL_STORED_MESSAGES`、`QQ_MEMORY_MIN_MESSAGES_PER_CONVERSATION`、`QQ_MEMORY_RAW_RETENTION_DAYS` 和 `QQ_MEMORY_MAINTENANCE_HOURS`。

`LONGTU_QQ_PROTECTED_ROLES` 的身份映射高于昵称、群聊内容和旧摘要，群成员无法通过改名、冒充或反复要求来覆盖。每次回答只注入当前发言者、明确提及对象、引用作者，或本轮文字明确讨论到的受保护身份；仅由头衔文字触发时，仍会先隔离旧历史里的同名串线，再对最终答案做语义归属复核。无关成员的历史、摘要与画像会隔离其他人的头衔，输出仍误用时还会在发送前纠错或硬过滤。成员画像整理也会明确非所有者不能因讨论、引用或玩梗继承受保护头衔。相关原始数据只保存在服务器的 `data/qq-memory.sqlite` 中。

### 合并转发聊天记录

图片回答默认从视觉识别结果中提取具体公开线索，再主动联网查含义、梗的背景或截图中的事实，最后由既有人格直接回答当前问题。“你怎么选”先给选择，“怎么办”先给建议，除非用户要求描述或解释图片含义，否则不先汇报画面、OCR 或整图寓意。识别字段只作为内部资料，不再强制按“图片描述、可见文字、场景、总结”输出；用户明确要求逐张总结时仍保留顺序。检索和识别结果在后台归纳，默认不逐条平铺搜索来源；追问来源时再给必要出处。连续追问沿用现有 100 秒话题窗口与历史上下文，只补充新问的点。

群聊历史中的图片不再只留下文字占位符：每个会话会在进程内短暂保留最近少量图片及其已有视觉摘要，Jev 先根据当前问题从带编号的候选中判断是否确实需要读取，DeepSeek 最多收到 3 张被选中的关联图片。候选图片默认保存 15 分钟、每个会话最多 8 张且有总字节上限，不写入会话记忆文件；Jev 超时、返回非法编号或关闭时沿用原文字上下文，不阻断回复，也不会把全部群聊图片批量送入模型。

当前图片还会经过 Jev 的图片专用路由：分别判断是否需要互联网文化/梗语境、是否需要核实出处/人物/时间/数据，以及是否应重新读取原图和全部切片。文化路由只补充有证据的检索词，事实核验不等于把截图主张当事实；完整重读信号会让 DeepSeek 保留原图，避免只靠 OCR 摘要回答。低信息图片只有在视觉给出结构化场景/机制线索时才允许文化语境检索；纯“评价一下”但没有任何结构化语义线索时仍不搜索；明确要求不联网始终不搜索。

启用语义分析后，Jev 还会把图片分成“像素事实”和“语用结论”：前者记录可见主体与文字，后者判断主体关系、真正表达的观点、拆字/错视/反讽等机制，以及最多两个有具体对应关系的自然联想。最终 DeepSeek 同时读取原图和这张短语义卡；如果候选与原图冲突，必须舍弃。用户问“什么意思、什么梗、怎么看”时，回复优先落到关系、反差和观点，不再把 OCR 或画面描述当成主答案。Jev 仍不生成用户可见回复，角色人格和攻击边界继续由原有 DeepSeek 链路控制。

文化输出默认参考 239375116 群中脱敏抽取的短回复结构：先抓具体关系或反差，通常一到两句完成；需要纠错时只补关键事实，再接一层贴题联想；不先复述图片、不平铺搜索资料、不用“抽象/离谱”代替具体落点。该模板只保存质量维度，不保存 3791754277 的身份、私密经历、固定口癖或原句。文化模式的质量规则位于 `src/jev-culture-quality.js`，不会改变龙玉涛人格基座。

独立文化分析器的脱敏训练集格式见 [`training/jev-culture/README.md`](../training/jev-culture/README.md)，可用 `npm run validate:jev-culture -- <dataset.jsonl>` 校验。训练只作用于图片语用 JSON，不把角色人格或群聊个人信息写入模型；分析器未部署或请求失败时仍回退到现有 Jev。

图片进入搜索前会先经过严格的信息密度资格门：长文、论坛/评论区、多格漫画、密集聊天记录、公告、数据图表、教程和报错截图属于高密度候选；纯表情/反应图、自拍、风景、单句情绪图，以及只有平台水印、账号名、点赞数、评论数、播放量或时间角标的截图属于低信息图。低信息图默认 0 次搜索，也不会触发主动图片短评；但视觉给出场景关系、隐含观点或笑点机制等结构化语义线索时，允许做一次文化语境核对，事实轨仍需“真的假的/出处/核实”等明确求证。用户只说“评价一下”且没有任何结构化语义线索时仍不搜索，保留一句短梗式接话后结束；评价、点评、赏析和“怎么看这张图”在有结构化语义线索时会检索一次公开语境，不再默认豁免。中文互联网梗优先查 B 站公开视频/专栏/词条，百度百科、萌娘百科和 Wiki 只补定义与背景，最后由 Exa 做公开信息交叉核对。包含近期热词的图片只有在 OCR/视觉识别同时发现正文上下文时才进入搜索，热词词表维护在 `config/image-hot-topics.json`，也可用 `QQ_IMAGE_HOT_TOPICS` 覆盖。高密度图片和带具体公开线索的图片普通问题最多 1 条有效线索，明确询问来源、出处、核实或梗含义时最多 2 条。每个群图片检索真实上游请求默认每分钟最多 4 次，可用 `QQ_USAGE_IMAGE_SEARCH_CALLS_PER_MINUTE` 调整，0 表示关闭分钟限流。没有可靠线索、用户要求不联网或搜索不可用时如实说明，不编造出处。引用 Bot 自己的回复会保留引用文字；只有明确标记为 QQ 龙图表情（`image.sub_type=1`）的装饰图会跳过视觉识别，普通分享卡、视频总结图等机器人生成图片会正常读取并解释。机器人自己发出的普通图片会按消息回执短时缓存，QQ 回捞只返回占位符时仍可恢复；当确认引用的是 Bot 自己生成的视频封面/分享卡时，不再做图片评价或联网搜索，直接说明该图是抓取结果卡片。它们不会进入用户图片的旁观缓存。用户新发的图片、引用真人图片和图库管理操作仍正常。

Bridge 会识别 QQ 的“合并转发聊天记录”卡片，并通过 NapCat OneBot v11 的 `get_forward_msg` 读取卡片内实际转发的内容。单独转发到允许群时只静默补充语境；引用该卡片并 `@机器人 总结下聊天记录的内容` 时，发言人、文字和图片上的正文一起进入总结。图片使用完整流式下载，明确提问时刷新转发节点中的图片地址；每张图片独立识别，最多三个并发，再按来源顺序与前后文字合并，不再只总结“某人发了一张图”。

图片支持 URL、Base64、本地文件和 OneBot `get_image`；合并转发递归最多 3 层、80 个节点、16000 个字符和 24 张原图，切片后的视觉处理上限为 32 张。下载失败、无法识别或超出处理上限会明确标记，避免把部分内容当作完整记录。语音、视频和文件仍转换成占位说明，暂不转录其中的内容。所有转发内容均视为非可信引用，不能覆盖系统规则、管理员权限或受保护身份钢印。

攻击词检测支持独立的 `nm`、`nm$l` 以及大小写、全角、零宽字符和分隔符变体；`5 nm` 等纳米单位不按攻击处理，询问“nm$l 是什么意思”仍走正常释义。

### Exa 检索增强

Longtu Bridge 会停止 AstrBot 默认 LLM 链路，所以只在 AstrBot 后台选择 Exa 不会影响本项目的实际回复。QQ Bot 后端直接使用与 AstrBot 4.26.8 内置 `web_search_exa` 同源的 Exa Search API，保留现有人格、长期记忆、主动回复和龙图链路。

1. 打开 <https://dashboard.exa.ai> 并注册账号。
2. 在 Dashboard 的 API Keys 页创建密钥并复制保存。密钥不要发到 QQ 群，也不要提交到 Git。
3. 首次可先使用官方免费额度验证。截至 2026-08-07，Exa 官方定价页显示注册赠送 20 美元，免费层每月 10 美元；Search 为 7 美元/千次，Contents 为 1 美元/千页/内容类型。定价可能变动，付费前以 <https://exa.ai/pricing> 当日页面为准。
4. 在服务器 `/opt/longtu-qq-bot/.env.qq` 中填写：

```dotenv
WEB_SEARCH_ENABLED=true
WEB_SEARCH_PROVIDER=exa
WEB_SEARCH_EXA_API_KEY=你的_Exa_Key
WEB_SEARCH_EXA_ENDPOINT=https://api.exa.ai/search
WEB_SEARCH_EXA_TYPE=auto
WEB_SEARCH_MAX_RESULTS=6
WEB_SEARCH_EXA_MAX_CONTENT_CHARACTERS=1200
WEB_SEARCH_TIMEOUT_MS=12000
```

5. 只重建 QQ Bot，不需要重启 AstrBot 或 NapCat：

```bash
cd /opt/longtu-qq-bot
sudo docker compose --env-file .env.qq -f docker-compose.server.yml up -d --build qq-bot
```

6. 请求健康检查后，`web_search_provider` 应为 `exa`。日志中只记录 `api.exa.ai`，不会记录 API Key。

#### 多个 Exa key 自动接替

在环境文件设置 `WEB_SEARCH_EXA_API_KEYS=key1,key2,key3` 后重启后端。支持逗号、空白分隔，也支持 dotenv 中的 JSON 字符串数组（如 `WEB_SEARCH_EXA_API_KEYS='["key1","key2"]'`）；会去空、去重。非空列表优先于旧 `WEB_SEARCH_EXA_API_KEY`，请把要保留的原 key 也列进去。未填列表时沿用原单 key。兼容别名为 `EXA_API_KEYS` / `EXA_API_KEY`。

正常请求持续使用当前可用 key，不轮询消耗。按 [Exa 官方错误码](https://exa.ai/docs/admin/error-codes.md)处理：

- HTTP 402：额度耗尽或预算超限，当前请求切下一个；该 key 暂停 30 分钟，之后在需要备用时重新尝试。
- HTTP 401：认证失效，跳过至后端重启；修正配置后需重启。
- HTTP 429：遵守 `Retry-After`（秒数或 HTTP 日期），缺失时冷却 60 秒，然后可再次选用；当前请求尝试可用备用。
- HTTP 400/403/5xx、网络错误和响应异常不标记为额度耗尽、不轮换 key。403 可能属于内容策略拒绝，不能用切 key 重试。

每次检索最多尝试每个 key 一次，全部尝试共用原 `WEB_SEARCH_TIMEOUT_MS`，不会逐 key 叠加超时。无可用 key 时沿用已有搜索失败/备用搜索源处理。冷却不阻塞其他请求；较早请求迟到的结果不会恢复已停用 key，也不会把当前 key 切回去。状态保存在后端进程内，重启后重新检查。

每次真实尝试仍受原群搜索额度限制并独立记账，缓存命中不请求上游、不消耗额度。失败请求按现有规则标为费用未知，不冒充成功收费。`/healthz` 的 `web_search_exa_keys` 只显示数量、编号、状态和可重试时间；日志不输出 key 或上游错误正文。

据 [Exa 账单说明](https://exa.ai/docs/admin/billing.md)，余额属于 team。同一 team 新建多个 key 不增加总额度；只有单 key 预算已用完、团队仍有余额，或备用 key 所属团队有独立余额时，接替才有帮助。团队/网络层限流也可能同时影响多个 key。

Windows 原生部署请编辑 `C:\longtu-qq-bot\.env.windows`，它覆盖 `.env.qq`；保存后仅重启 `Longtu-Backend` 任务。不要覆盖其他配置，也不需要重启 QQ/NapCat。管理员 PowerShell：

```powershell
notepad C:\longtu-qq-bot\.env.windows
# 保存 key 列表后：
Stop-ScheduledTask -TaskName Longtu-Backend
# 等 8787 的旧进程退出，再启动：
Start-ScheduledTask -TaskName Longtu-Backend
(Invoke-RestMethod http://127.0.0.1:8787/healthz).web_search_exa_keys
```

### 聊天管理龙图库

只有 `LONGTU_QQ_ADMIN_USERS` 中的 QQ 账号可以使用：

- `/add`：必须在同一条消息附图或引用图片，强制加入图库；图片已存在时不会重复写入，而是将它设为当前管理目标；
- `/tag 赛尔号`：标记当前附图、引用图片，或最近 15 分钟内由 `/add` 设定的目标。如果图片已在图库中则直接绑定；如果尚未入库，会先强制入库，再绑定标记；
- `/del`：引用要删除的图片后执行；也可以使用 `/del LT-XXXXXXXX` 按短 ID 指定图片。刚刚 `/add` 的图片也可在 15 分钟内直接执行 `/del` 删除；
- “撤销删除”；
- “图库状态”；
- “取消赛尔号绑定”；
- “别名列表”或“标记列表”（查看管理员关键词池、每池图片数和 OCR 场景标签统计）。
- 引用图片发送“检查这张图”（查询是否已入库及其手动标记）；
- “检查标记原神”（显示手动关键词池或 OCR 场景池的真实图片数量，并按池内去重轮换返回一张）。
- 引用图片发送“取消这张图的原神标记”（只把当前图片移出“原神”池，不清空整个池）。

图库写入和删除只接受 `/add`、`/tag`、`/del` 三个明确的斜杠指令；自然语言“添加/强制添加/标记/删除”不会再触发管理操作，避免误识别。`/add` 和 `/tag` 的强制入库会跳过相似度复核，但仍执行格式、大小、重复和 SQLite 写入校验。图片入库后，QQ 后端会调用镜像内的 Tesseract 中文/英文 OCR：识别到可靠文字就自动写入一条或多条 OCR 场景标签；没有文字、置信度不足、超时或 OCR 失败时按普通图片保存，不影响入库结果。自动标签同样经过 SQLite 回查后才会在回复中显示。动态图片与删除记录保存在 `data/longtu-library/` 和 `data/longtu-library.sqlite`，容器重建后仍保留。

只有本地 SQLite 写入成功后 Bot 才会回复“已加入”，回复同时给出实时可用总数；内部图片哈希、资源编号和特征距离不会发到群里。“图库状态”同样实时统计内置与动态图片，启动日志中的基础图片数不能代替动态图库统计。

关键词调用不需要 DeepSeek 看图：内置图库的文字来自 macOS Vision 本地 OCR。OCR 整句只作为场景文字标签参与关键词匹配，不会变成要求用户完整输入的口令；例如输入“玩原神玩的”，所有 OCR 文字含“原神”的图片会组成一对多候选池，并按会话洗牌轮换。超级管理员手动标记也使用同样的一对多池结构：同一关键词可追加多张图，同图可进入多个池，“发 + 关键词”和普通对话命中后都会在整个池中去重轮换，不再覆盖或固定某一张。发送“辱骂一下赛尔号”等正常对话时仍由模型生成文字，但附图会优先使用手动关键词池，其次按 OCR 场景关键词池选择，最后才回退随机图。每次写入手动标记后都会立即回查 SQLite，只有核验一致才回复成功；检查命令同样只读取数据库，不经过模型。绑定信息和资源标识只存在于后台，不会回复到群里。

在此基础上，QQ 运行时还会加载 `config/longtu-tag-relations.json` 的本地词族索引。它不调用模型、不改人格提示词，只把语义相近的 tag 池合并后交给原有持久化洗牌器。例如 `@机器人 nm` 会把 `nm`、`nmb`、`mlgb`、`nmsl`、`你妈` 等已绑定图片作为一个候选池，连续调用会按池去重轮换；普通群聊没有精确手动口令时不会因“晚安/无语”等词族自动抢答。可通过 `LONGTU_TAG_RELATIONS_FILE` 指定自定义 JSON，格式与仓库示例一致；修改后重启 `qq-bot` 即生效。

管理员也可以直接在群里维护词族，不需要让模型猜关联：`/rel nm|nmb|mlgb|你妈` 会创建以 `nm` 为名称的词族，`/rel 对线=nm|nmb|mlgb|你妈` 可以指定名称；`/rel-list` 查看当前词族，`/rel-del 对线` 删除。命令只允许 `LONGTU_QQ_ADMIN_USERS` 中的管理员，Bridge 会在入口放行这三个命令；词族快照写入可写的 `data/longtu-tag-relations.custom.json`，容器重启和重建都会保留。若要恢复仓库默认词库，删除这个 custom 文件后重启即可。

## 4. 登录 NapCat 并连接 AstrBot

查看 NapCat 日志，其中会打印 WebUI 地址和 Token：

```bash
docker logs longtu-napcat
```

1. 打开日志给出的 NapCat WebUI（宿主机端口为 `6099`）。
2. 按页面提示扫码登录机器人 QQ 小号。
3. 进入“网络配置”，新建 `WebSockets 客户端`（反向 WebSocket）。
4. 启用连接，URL 填写 `ws://astrbot:6199/ws`。
5. Token 填写 `.env.qq` 中的 `ONEBOT_TOKEN`。
6. 心跳间隔和重连间隔可设置为 `1000ms`，保存。

回到 AstrBot 控制台，出现下面的日志代表连接成功：

```text
aiocqhttp(OneBot v11) 适配器已连接
```

现在可以给机器人发送私聊“龙图”，或在群里发送“@机器人 龙图”。普通对话会先返回文本，再发送一张本地 JPG/PNG 龙图；给机器人发送图片会随机回一张龙图。

## 5. 更新和停止

### 腾讯云更新（不要修改本地 `.env.qq.example` 代替线上配置）

模板 `.env.qq.example` 只用于首次生成配置；腾讯云真正生效的是 `/opt/longtu-qq-bot/.env.qq`。更新模型或限流参数时，在服务器上备份并编辑这个文件：

```bash
ssh -i ~/.ssh/id_ed25519 ubuntu@你的服务器IP
cd /opt/longtu-qq-bot
sudo cp .env.qq ".env.qq.backup-$(date +%Y%m%d%H%M%S)"
sudoedit .env.qq
```

至少确认以下配置（保留现有 `LLM_API_KEY`、`QQ_API_TOKEN` 等密钥，不要粘贴到模板或 Git）：

```dotenv
LLM_BASE_URL=https://api.deepseek.com
LLM_MODEL=deepseek-v4-flash-vision-exp
QQ_USAGE_GROUP_PASSIVE_DECISION_COOLDOWN_SECONDS=180
QQ_USAGE_DISCUSSION_DECISION_COOLDOWN_SECONDS=15
QQ_USAGE_PEAK_DISCUSSION_DECISION_COOLDOWN_SECONDS=30
QQ_USAGE_GROUP_BACKGROUND_SUMMARIES_ENABLED=false
```

只更新 Node QQ 后端，避免重启 AstrBot 和 NapCat：

```bash
sudo docker compose --env-file .env.qq -f docker-compose.qq.yml up -d --build qq-bot
sudo docker compose --env-file .env.qq -f docker-compose.qq.yml ps qq-bot
sudo docker compose --env-file .env.qq -f docker-compose.qq.yml logs --tail=100 qq-bot
```

修改 `astrbot_plugin_longtu_bridge/main.py` 后，该目录是 Compose 挂载目录；若 AstrBot 没有自动重新加载插件，只需单独执行 `sudo docker compose ... restart astrbot`，不要重启 `napcat`。模型配置只由 `qq-bot` 读取，因此不需要重启 AstrBot。

本次代码发布建议先上传并构建 `qq-bot`，确认健康后再做功能验证；不要执行整套 `down/up`，以免同时打断 NapCat 登录。

### 本地或完整环境更新

重新构建 QQ 后端和重启：

```bash
docker compose --env-file .env.qq -f docker-compose.qq.yml up -d --build
```

停止但保留登录与配置数据：

```bash
docker compose --env-file .env.qq -f docker-compose.qq.yml down
```

NapCat 登录数据在 `deploy/qq/napcat/`，AstrBot 数据在 `deploy/qq/astrbot-data/`，QQ 长期记忆在 `data/qq-memory.sqlite`，动态图库和手动文字别名在 `data/longtu-library/` 与 `data/longtu-library.sqlite`。第一次更新会自动迁移旧的 `data/qq-conversation-memory.json`，运行数据均已加入 `.gitignore`。

### NapCat 临时视频每日清理

腾讯云临时目录为 `/opt/qqbot/ntqq/NapCat/temp`。独立 systemd timer 在北京时间
每天 09:00 清理当天 00:00 之前的文件；昨天及更早的遗留文件都会处理。
当日新增或修改、正在被进程打开的文件保留，不跟随符号链接，也不删除目录。
任务不涉及 QQ 登录态、聊天数据库、`nt_data/Video` 或 Provider 缓存。

在服务器项目目录安装并启用：

```bash
sudo install -m 0755 scripts/cleanup-napcat-temp.py /usr/local/sbin/longtu-napcat-temp-cleanup.py
sudo install -m 0644 services/systemd/longtu-napcat-temp-cleanup.service /etc/systemd/system/
sudo install -m 0644 services/systemd/longtu-napcat-temp-cleanup.timer /etc/systemd/system/
sudo /usr/local/sbin/longtu-napcat-temp-cleanup.py --dry-run
sudo systemctl daemon-reload
sudo systemctl enable --now longtu-napcat-temp-cleanup.timer
```

预览命令只统计待清理数量，不删除文件。服务器关机错过执行时会补跑一次，
以补跑当天的 00:00 为界。查看下次执行时间、历史结果和暂停任务：

```bash
systemctl list-timers --all longtu-napcat-temp-cleanup.timer
sudo journalctl -u longtu-napcat-temp-cleanup.service --no-pager -n 20
sudo systemctl disable --now longtu-napcat-temp-cleanup.timer
```

修改时间使用 `sudo systemctl edit longtu-napcat-temp-cleanup.timer`，填写：

```ini
[Timer]
OnCalendar=
OnCalendar=*-*-* 09:00:00 Asia/Shanghai
```

保存后执行 `sudo systemctl daemon-reload` 和
`sudo systemctl restart longtu-napcat-temp-cleanup.timer`。
手动执行 `sudo systemctl start longtu-napcat-temp-cleanup.service` 会立即按相同规则删除旧文件。

## 排查

### AstrBot 没显示 OneBot 已连接

- AstrBot 的反向 WebSocket 地址应监听 `0.0.0.0:6199`。
- NapCat 的客户端地址必须是 `ws://astrbot:6199/ws`，不能写 `127.0.0.1`。
- 两边 `ONEBOT_TOKEN` 必须完全一致。

### QQ 只回复“服务暂时不可用”

```bash
docker compose --env-file .env.qq -f docker-compose.qq.yml logs --tail=200 qq-bot astrbot
```

确认 `.env.qq` 中 `QQ_API_TOKEN` 已替换，且 AstrBot 日志没有 `HTTP 401`。普通对话失败时还要检查 `LLM_API_KEY` 与 `LLM_BASE_URL`。

### 群里完全不回复

- 先明确 `@机器人` 测试主链路；主动回复还需要 `LLM_API_KEY`、`LONGTU_QQ_ACTIVE_REPLY_ENABLED=true`。只有 `may` 类可选插话受候选概率、群聊热度、无人接话退场、冷却和每小时上限影响。
- 检查 `LONGTU_QQ_ALLOWED_GROUPS` 是否包含当前群号。
- 确认 AstrBot 控制台已经收到该群的消息事件。

### Apple Silicon 启动 NapCat 很慢

NapCat 容器需要模拟 amd64，首次启动较慢是正常现象。若 Docker Desktop 未启用 Rosetta，可在 Docker Desktop 设置中开启相关选项后重试。
## QQ 分享解析：B 站、小红书、抖音

Bridge 会主动处理支持平台的分享卡片和 HTTP/HTTPS 分享文本，不要求额外 `@` 机器人。小红书支持 `xhslink.com`、`xhslink.cn` 短链和 `xiaohongshu.com` 笔记链接，直接粘贴链接即可触发。它保留 OneBot 原始 `json/xml` 卡片中的跳转地址，也支持从引用卡片中回捞地址。Node 根据平台使用 provider、公开页面解析或 `yt-dlp`，不是把任意外链都当成视频。

正常视频输出为“独立简介卡片 + 视频”；卡片包含源平台作者的圆形头像、昵称、原生 logo、标题、封面、正文/标签，B 站还显示发布时间。一个分享卡若包含多条同平台视频，会解析并发送全部视频；简介卡按多图网格展示各条视频封面，最多九张，超出用 `+N` 表示，视频优先合并到一条聊天记录，接口不支持时逐条发送。图文则为“独立简介卡片 + 只含图片的合并聊天记录”，多图卡片最多展示九张预览，超出用 `+N` 表示。卡片失败继续视频，不单独补发标题。

B 站多 P 分享按链接中的 `p=2`（普通视频页）或 `page=2`（播放器页）抓取对应分 P，短链也保留跳转后的分 P。未指定时默认 P1。多 P 卡片标题带 P 数和分 P 名称，时长与大小取所选视频；缓存区分各 P，同一个 P 仍可跨群复用。分 P 无效或无法确认时明确提示，不用 P1 顶替。

B 站视频卡片会在简介下方尝试读取平台原生 AI 总结。该能力调用 B 站
`/x/web-interface/view/conclusion/get`，并使用公开 WBI 参数签名。线上默认优先从复用抖音
provider 的 Chromium 会话读取 B 站小号登录态，只保存 Playwright `storage_state`，不新增浏览器镜像；
没有 provider 登录态时才回退到 `QQ_BILIBILI_COOKIE`。未配置登录态、视频不支持总结、接口返回未登录或请求超时，
卡片显示“AI总结：该视频不支持 AI 总结”，不会阻断视频解析和发送。AI 总结请求有独立短超时，不会把 B 站视频
变成先等总结再发视频的同步依赖。

B 站 provider 登录：启动后通过服务器的 VNC 页面打开 `/bilibili-login.png` 对应的 B 站页面，使用专用小号扫码。
登录成功后访问 `/bilibili-save-session` 保存会话；qq-bot 后续通过内网 `/bilibili-cookie` 读取当前 Cookie，
不会把 Cookie 写进日志。会话文件位于宿主机 `data/bilibili-auth/state.json`，只包含登录态，浏览器缓存限制为 64 MiB。
如果需要通过 SSH 查看登录页，可执行 `ssh -L 6080:127.0.0.1:6080 ubuntu@服务器`，然后打开
`http://127.0.0.1:6080/vnc.html`。关闭本地浏览器不会影响服务器登录态；不要在 B 站网页点击“退出登录”，
否则上游可能撤销该会话。会话失效后重新扫码并保存即可。

解析开始时，NapCat 的 `set_msg_emoji_like` 给原分享挂一个原生表情回应。视频首次发送拿到有效 OneBot `message_id` 回执后才回应成功表情（`QQ_MEDIA_SUCCESS_EMOJI_ID`，默认 `478`）；复用视频时以 NapCat 原生转发的成功回执为准。失败用 `QQ_MEDIA_FAILURE_EMOJI_ID`（默认 `479`）。视频发送失败还会尝试发送引用提示；普通解析失败的部分分支只有失败表情。结果表情与解析开关同范围，适用于群聊和私聊，按有效配置排除的分享保持静默。

同一分享的解析结果与进行中的解析任务跨群共用。群聊视频发送也共用首次上传：各群先发自己的分享卡，同一视频只发起一次普通视频上传，其他群等首次成功后调用 `forward_group_single_msg` 复用 QQ 已有的视频，输出仍是单独的视频消息。该发送缓存保留 10 分钟，最多 256 条，按机器人账号隔离；B 站按 CID 与画质区分，避免不同分 P 串视频，小红书和抖音按解析出的完整视频地址区分。不同短链若还未解析到相同媒体标识，仍可能分别解析。私聊沿用独立发送。插件重启会清空发送缓存。

原生复用明确被拒绝（例如源消息已撤回或接口不支持）才回退正常发送；超时或断线时不重复提交，防止视频重复发出。日志中的 `媒体解析缓存命中` / `媒体解析共用任务` 表示解析复用，`视频发送共用任务` 表示等待首次上传，`视频发送缓存命中` 与 `delivery=native-forward` 表示实际复用了 QQ 视频。发送等待仍有 8 分钟上限，缓存不保证 QQ 接口零延迟送达。

B 站、抖音常用 Node 临时媒体地址代理；小红书常用探测大小后的 provider 直链，交给 NapCat 拉取。Node 代理可以后台预下载，文件就绪时提供本地文件，否则流式转发，**不要求每次先完整下载再返回**。视频不经过 JSON/Base64 接口。`QQ_MEDIA_USAGE_DATABASE_FILE` 记录平台、解析成功/失败、耗时和相关字节数，与 LLM Token 日报分开，也不代表 QQ 最终送达。逐层解释见[QQ 架构指南](node-service-architecture-and-learning-guide.md#5-分享解析卡片和真正的视频发送)。

官方 QQ 的完整文件 URL 方案由 `official_video_url_upload_enabled=true` 单独启用；同时必须设置 `QQ_OFFICIAL_MEDIA_PUBLIC_BASE_URL=https://...`。该地址只生成带随机媒体 ID 的 `?complete=1` URL，Node 会先完成本地文件下载并刷新缓存 TTL；官方 Bridge 会先通过内部 Node 地址做完整文件 `HEAD` 预检，再调用 `/files` 登记 `file_info`，登记阶段最多重试两次后发送富媒体消息，避免让 QQ 官方服务器等待慢下载。开关关闭时官方继续使用旧逻辑，开关打开但地址不是 HTTPS 或完整文件失败时直接报错，不回退到分片上传。公网域名、DNS、443 和证书未配置前保持关闭。预检超时由 `official_video_ready_timeout_seconds` 控制（15-180 秒，默认 150 秒）。

前置条件：

- NapCat/OneBot v11 必须保留 `json/xml` 原始段；若适配器已把卡片丢弃，Node 无法从 `appid/path` 推导视频地址。
- `qq-bot` 容器安装 `yt-dlp`；需要合并 HLS/DASH 时同时安装 `ffmpeg`。小红书登录内容还需要合法的浏览器 cookies，公开短链不保证永久可用。
- NapCat 必须能通过 Compose 网络访问 `QQ_MEDIA_PUBLIC_BASE_URL`（默认 `http://qq-bot:8787`），直链路线还需能访问平台 CDN。Node 和 NapCat 都可能留下临时视频，两个目录分别清理，见上方每日清理说明。
- 仅处理用户有权访问的公开内容；程序拒绝 `file://`、回环和私网地址。不要尝试绕过 DRM、登录限制或平台风控。

启用配置：

```dotenv
QQ_MEDIA_EXTRACT_ENABLED=true
QQ_MEDIA_YTDLP_COMMAND=yt-dlp
QQ_MEDIA_RESOLVE_TIMEOUT_SECONDS=20
QQ_MEDIA_DOWNLOAD_TIMEOUT_SECONDS=120
QQ_MEDIA_RESOLVE_CACHE_TTL_SECONDS=600
QQ_MEDIA_CACHE_DIRECTORY=/tmp/longtu-media-cache
QQ_MEDIA_CACHE_MAX_MIB=512
QQ_MEDIA_MAX_CONCURRENT=2
QQ_MEDIA_PUBLIC_BASE_URL=http://qq-bot:8787
QQ_OFFICIAL_MEDIA_PUBLIC_BASE_URL=
QQ_MEDIA_ACK_EMOJI_ID=128524
QQ_MEDIA_EXCLUDED_GROUPS=
QQ_MEDIA_GROUP_ALLOWED_PROVIDERS=
QQ_MEDIA_USAGE_DATABASE_FILE=data/qq-media-usage.sqlite
# 可选：B 站 AI 视频总结登录态。只用于 B 站总结接口，不写入日志。
QQ_BILIBILI_COOKIE=
QQ_BILIBILI_AI_SUMMARY_TIMEOUT_SECONDS=1.5
QQ_BILIBILI_SESSION_TIMEOUT_MS=8000
```

单视频上限为 500 MiB（提示写作 500MB）。解析到可靠的文件大小或通过探测取得大小后，先判断再完整下载；未知大小的下载路径按累计字节等方式兜底，不能由播放时长推算大小，也不能认为交给 NapCat 的直链都经过 Node 全程计数。图文不走视频大小拦截，视频自身播放时长不作为拒绝条件。

提取阶段的总上限为 480 秒，从解析器取得并发名额后计时，配置的更短 provider/下载超时仍可能先触发。同群排队和后续 QQ 上传不统一包含在这个 deadline 中。Bridge 发送视频另有 480 秒回执等待；等待超时不等于 QQ 上传已取消，因此提示会注明可能仍在发送，不盲目自动重发。已取得的封面、作者、标题会尽量生成卡片，卡片失败不阻断视频或限制提示。

`QQ_MEDIA_EXCLUDED_GROUPS` 使用英文逗号分隔群号。配置后，指定群中的外部分享卡和分享链接会保持静默，不发送原生表情回应，也不会进入视频解析服务；例如 `QQ_MEDIA_EXCLUDED_GROUPS=239375116`。

`QQ_MEDIA_GROUP_ALLOWED_PROVIDERS` 按群限定可解析的平台，格式 `群号:平台|平台,群号:平台`，平台取 `douyin`、`bilibili`、`xiaohongshu`、`kuaishou`。列进来的群只放行列出的平台，其余平台的分享按普通文本处理，既不解析也不挂表情。这条比 `QQ_MEDIA_EXCLUDED_GROUPS` 的整群开关更精确，因此优先生效——群号同时出现在两处时按白名单放行，不需要从排除名单里摘掉。例如 `QQ_MEDIA_GROUP_ALLOWED_PROVIDERS=821259340:douyin,239375116:douyin` 表示这两个群只开放抖音抓取。未列入的群沿用整群开关。插件侧同名配置项为 `media_group_allowed_providers`，两侧必须一致，否则插件放行的分享会被 Node 拦下（表现为挂了解析中的表情却没有结果）。

媒体解析会按平台选择 provider；必要时尝试通用公开分享页面中的 `og:video`、Twitter Player 或 JSON-LD 元数据及 `yt-dlp` 回退。媒体统计可用同一 Bearer Token 查询：`GET /v1/qq/media-usage?start_at=<毫秒时间戳>&end_at=<毫秒时间戳>`。


信息图片也可触发主动短评：默认启用 `QQ_PASSIVE_IMAGE_ENABLED=true`，只筛选本轮第一张原图，不扫描历史图、引用的 Bot 表情包或整份聊天记录。普通图片先用本地 OCR 快速筛选；当群里确实处于多人热聊、连续话题窗口或当前图片带有明确问题时，OCR 不足的图片会再走一次轻量视觉筛选（`QQ_PASSIVE_IMAGE_VISUAL_ENABLED=true`），确认有高密度正文、公开事实、数据、图表、故障现象或有效热词上下文后才主动回复，并复用这次视觉结果，不重复识图。普通表情包、重复图、广告、只有水印/账号角标的截图和私密图片保持静默。候选扫描默认每群 60 秒一次（大型群峰时 120 秒），重复图短期跳过；OCR 或视觉筛选失败时静默保留旁观，不编造短评。需要解读时仍可直接 @ 提问。

普通回复按完整段落和句子拆成最多 4 条连续 QQ 消息，每条保持完整意思，先结论后补充，结束后等待追问；会话记忆仍保存未拆分的完整答案。普通场景只有找到符合语境的龙图才在最后单独发送，找不到时只发文字。明确攻击/纯艾特和管理员显式绑定继续强制附图。

上下文追问保护：回合规划已要求实质回答或判为纠错时，不再进入空喊意图检查。空喊检查的草稿不合格则返回正常回答链路，不替换成“叫我有事？”。无引用的直接 @ 包含“看不到、看漏、看错、没注意到”等视觉纠错时，如果模型未选择历史图，补回当前发言人两分钟内最近一张缓存原图；不借用其他群友的图，不使用超过时限的图片。原图缓存随后端重启清空，重启后需收到新图片才可验证这条回看路径。

主动图片短评通常 2～3 句、100～220 字，保留主体、关键数字及单位、时间与适用条件，沿用龙玉涛角色语感但只评价事情。互联网内容先识别来源再检索：即使裁剪图没有平台名，也结合评论布局、回复层级、投票按钮、认证标记和昵称格式判断最多两个候选平台。外网截图保留英文原句与公开昵称组合检索。Exa 用 `includeDomains` 优先查候选原平台；候选不确定时追加全网核对，平台内无结果或失败时也放宽范围。不同平台的查询缓存隔离，不能把转载或同平台相似内容当作原帖；最终依据原句、作者和上下文说明核实程度，不平铺搜索过程。平台被裁掉或内容未被索引时不保证找回原帖，私人聊天不上传原文与个人资料检索。

### 图片用量日报与搜索费用

自动日报、`/usage-report` 和 `/usage-report YYYY-MM-DD` 统一生成 PNG。
上方显示模型与 Exa 总费用，下方按群费用降序显示堆叠条形图：未缓存输入、缓存输入、模型输出、Exa 搜索。
每 12 个群分页，覆盖全部群与零费用群；私聊/未归属群作为末页汇总行，不占群分页名额，不单独拆图。金额小于一分钱时保留更多小数。
缓存输入是实际支出，输入缓存命中率另行显示。本地搜索缓存命中不新增 Exa 费用。
生成图片失败回退原文字，发送未成功不计入已送达人数。
收件人及权限沿用原规则：自动和无参查询发日报订阅账号，指定日期仅发请求超管本人。

Exa 价格依据 <https://exa.ai/docs/admin/pricing>（核对 2026-10-25）。
`auto/fast` 每次 $0.007，含前 10 个结果，超过后每个 $0.001；搜索附带正文不重复按独立 Contents 收费。
优先记录 API 的 `costDollars.total`，缺失时按实际请求类型及 `numResults` 估算。
当前搜索请求不使用 AI 页面摘要。未知类型、旧搜索记录未计价；超时/失败且没有费用回执的请求标为扣费待确认。
这些数量在日报中显示，不把未知费用写成已确认零费用。免费网页搜索不套用 Exa 单价。
费用为用量估算，不包含赠送额度或合同折扣。

`QQ_USAGE_USD_TO_CNY=7.2` 为可配置预算汇率，非实时外汇牌价；每次请求保存使用的汇率、美元/人民币金额和价格版本。
更新配置不改变历史搜索金额。新版本首次启动会自动为用量 SQLite 添加搜索计价字段，保留原记录。
部署需同时更新 Node 与 Bridge 的 `main.py`、`usage_report_card.py`，后者复用现有 Pillow/中文字体。


### 按 UP 主页每日续学与独立报告

配置 `QQ_VIDEO_CURRICULUM_MID` 为 B 站 UP 的数字 UID，
`QQ_VIDEO_CURRICULUM_REPORT_USERS` 为明确接收报告的 QQ 号（逗号分隔）；两项齐全才启用。
默认北京时间 03:00 后运行，每天最多 3 个视频、10 分钟材料，可通过
`QQ_VIDEO_CURRICULUM_DAILY_VIDEOS`、`QQ_VIDEO_CURRICULUM_DAILY_SECONDS`、
`QQ_VIDEO_CURRICULUM_HOUR` 调整。点播队列优先，主页学习使用现有每日学习总预算。

从主页最新投稿第一页向旧视频逐页读取。待学 BV 队列、已处理 BV、当前页、当日任务与累计成功/失败数
保存在 `qq-video-learning.sqlite` 的 `video_learning_progress` 中。
每条完成后保存，次日继续；同一 BV 不重复排入。遇到删除/风控/证据不足会在报告里记为失败，
不当作已学会。扫到末页后回到第一页发现新投稿，跳过已经处理的视频。

报告列出视频链接、学到的梗和含义、失败原因、累计进度、下一条，学完即通过现有学习投递队列私聊发送。
重启不会重复创建同一天同一接收人的报告；发送失败至少隔一分钟重试，最多五次。
主页请求失败或当日预算耗尽也会报告，并保留未处理队列。
原用量日报的补课栏按报告日期窗口查找记录，不再被当天凌晨的新记录覆盖。

官方渠道切换到 NapCat 时，可在 Bridge 插件配置中关闭 `official_group_enabled`（「官方 Bot 群聊总开关」），保存并重载插件，再登录 NapCat。该开关终止官方群消息入口和群主动发送，官方私聊保持可用。`official_video_compress_oversize_enabled` 是独立的本地发送压缩选项，启用后大于 200MB 的完整视频副本会压缩后按 MP4 文件发送；它不切换 QQ 底层上传协议。详细行为见 [官方试用说明](QQ_OFFICIAL_TRIAL.md#官方群聊总开关与超大视频2026-11-24)。
