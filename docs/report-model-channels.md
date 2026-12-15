# 日报模型调用渠道

日报图片与文字兜底按实际使用的渠道展示调用次数、成功/失败次数、输入/输出/缓存 Token、已计价费用。群聊、私聊/后台汇总、全部消费用途也展示渠道调用次数。

- `deepseek-*` / `deepseek/*`：官方 API。仅价格表已知型号计算人民币估算；未知型号、缺少 Token 回执明确标记。
- `commandcode-http/*`：Command Code Go。展示调用和 Token；本时段调用的逐笔扣额度尚未核对，`modelChannels` 中费用与额度金额仍为 `null`，不能套用官方 DeepSeek 单价或视为免费。下方独立账户额度面板展示平台当前余额和限额。
- `commandcode-cli/*`：单独展示历史 Command Code CLI 调用，避免混作 Go HTTP 调用。
- 其他模型：其他 / 未识别渠道；保留已停用模型的历史入账费用。

主模型和历史调用合并到渠道维度，但金额只在原总额中计入一次。渠道、用途、群聊是同一批调用的不同视图，不能相加收费。日报人民币合计仅包含已计价部分，不包含 Go/CLI 套餐购买费及未取得的额度消耗。

按每次上游调用计数：工具多轮、失败和重试分别统计；Go 失败后官方回退，两条渠道都记录。额度拦截未发出的主模型请求不计入调用。无 Token 回执表示未知，不代表未消耗。

`modelChannels` 在报告总计、群、私聊/后台及 source 上返回；用途返回 `modelChannelCalls`。直接从历史账本的 model ID 聚合，无需迁移数据库。老后端缺少该字段时，渲染仍兼容。

离线验证：

```sh
node --disable-warning=ExperimentalWarning --test test/qq-report-model-channels.test.js test/qq-usage-tracker.test.js test/qq-cost-control.test.js test/chat-provider-switch.test.js
python3 -m unittest test.test_usage_report_card
```

覆盖混用/失败回退、历史模型标识、时间边界、拦截、空报表、仅 Go、未知单价、缺失回执、金额及调用对账、图文渠道展示、学习费用和分页。不调用付费模型，不发送 QQ 测试消息。

## Go 账户额度与窗口

日报新增 `commandCodeQuota`，通过本机适配器的鉴权 `GET /quota` 读取平台 `/v1/billing/credits`、`/v1/billing/subscriptions`，需要还原月度总额时再查询带当前订阅起点 `since` 的 `/v1/usage/summary`。没有推理请求，不消耗模型 Token 或本地调用次数；按需查询，缓存 5 分钟、合并并发、整轮超时 7 秒，无后台轮询。只使用正式账户查询，独立评测令牌不能访问该接口。

2026-12-08 账户响应：5 小时上限 $3、7 天上限 $6；独立日限额未返回。Go 的月度总额约 $10，可由 `monthlyCreditsGranted` 直接取得时优先采用，否则由本账期 `totalMonthlyCredits + monthlyCredits` 还原并标“约”（两次读取不是原子快照）。不使用总费用 `totalCost` 或充值池使用量推算套餐上限，不把未知值当 0 或无限额。

三个窗口同时限制同一份用量，不是三个可以累加的钱包。同一笔 $0.10 套餐用量同时计入 5 小时、7 天、月度累计，但只扣一次；短窗口重置不返还月度余额。以平台返回的 `resetAt` 和订阅 `currentPeriodEnd` 显示北京时间，不把 7 天当自然周，也不把订阅月当自然月。

平台窗口是**账户当前额度快照**，包含该账户 CLI、评测等全部用量；日报调用是本 bot 在报表时段的账本，两者口径不同。历史日报也明确标注当前快照时间。额度单位美元不等于额外现金消费，不加进人民币费用总计；每次调用/当日日报的 Go 扣额度仍未逐笔核对。

另列本地 `productionMaxRequestsPerDay` 的已用、上限、剩余与重置时间（当前 1000 次 / UTC 日，即北京时间 08:00 重置），它仅是 bot 防异常保护，不是 Go 套餐日限额；不修改现有路由或限额。

查询失败时保留本进程最近快照并标“刷新失败，显示旧值”和原时间；没有快照则明确显示未获取。限额查询异常不阻断日报、不触发模型补答。密钥只在适配器侧读文件，不经日报返回；响应只提取额度字段，不输出账号身份或任意上游正文。图片和文字兜底均展示说明，原后端无额度字段时继续兼容。

额外验证：`node --test test/commandcode-quota.test.js test/commandcode-http-adapter.test.js test/chat-provider-switch.test.js`，覆盖真实窗口结构、未知/零额度、过期账期、缓存/并发/凭证变化、失败旧值、鉴权、UTC 跨日、日报全链路和金额不重复计入；Python 报表测试覆盖限额与共用窗口说明、异常状态及分页。

已停用模型的历史账单只读数据库中的入账金额，不再加载服务配置或重算总价；图表的输入/缓存/输出拆分按原费率比例分摊，实际总额以入账记录为准。
