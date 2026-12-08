# 日报模型调用渠道

日报图片与文字兜底按实际使用的渠道展示调用次数、成功/失败次数、输入/输出/缓存 Token、已计价费用。群聊、私聊/后台汇总、全部消费用途也展示渠道调用次数。

- `deepseek-*` / `deepseek/*`：官方 API。仅价格表已知型号计算人民币估算；未知型号、缺少 Token 回执明确标记。
- `commandcode-http/*`：Command Code Go。展示调用和 Token；目前未接入生产套餐额度账单，费用与额度金额返回 `null`，显示“未获取，待平台账单核对”。不能套用官方 DeepSeek 单价，不能视为免费。
- `commandcode-cli/*`：单独展示历史 Command Code CLI 调用，避免混作 Go HTTP 调用。
- 其他模型：其他 / 未识别渠道；保留 Jev 已有计费规则。

主模型和 Jev 合并到渠道维度，但金额只在原总额中计入一次。渠道、用途、群聊是同一批调用的不同视图，不能相加收费。日报人民币合计仅包含已计价部分，不包含 Go/CLI 套餐购买费及未取得的额度消耗。

按每次上游调用计数：工具多轮、失败和重试分别统计；Go 失败后官方回退，两条渠道都记录。额度拦截未发出的主模型请求不计入调用。无 Token 回执表示未知，不代表未消耗。

`modelChannels` 在报告总计、群、私聊/后台及 source 上返回；用途返回 `modelChannelCalls`。直接从历史账本的 model ID 聚合，无需迁移数据库。老后端缺少该字段时，渲染仍兼容。

离线验证：

```sh
node --disable-warning=ExperimentalWarning --test test/qq-report-model-channels.test.js test/qq-usage-tracker.test.js test/qq-cost-control.test.js test/chat-provider-switch.test.js
python3 -m unittest test.test_usage_report_card
```

覆盖混用/失败回退、历史模型标识、时间边界、拦截、空报表、仅 Go、未知单价、缺失回执、金额及调用对账、图文渠道展示、学习费用和分页。不调用付费模型，不发送 QQ 测试消息。
