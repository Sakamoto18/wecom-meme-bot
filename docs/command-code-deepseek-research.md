# Command Code DeepSeek 接入与费用调研

核实日期：2026-12-08（北京时间）。本次只读取公开文档和公开模型目录，未开户、购买套餐、调用付费模型或切换生产服务。

后续按用户选择新增一美元 Go 的官方 CLI 转接试验，保留官方 API 并可切换，具体实现与验证记录见 [CLI 试用说明](command-code-cli-trial.md)。2026-12-08 三次真实尝试中两次成功、一次超时；两次成功确认消耗 $0.005796852 的 Go 月度额度。正式 bot 保持官方通道，尚不满足试用切换条件。下文套餐 API 结论针对官方 Provider API，与 CLI 转接分开。

## 结论

可以接。Command Code 提供直接的兼容 API，现有 bot 的聊天客户端已经使用 `/chat/completions`，不需要套一层 CLI。接通文本请求改动较小，但完整迁移还需处理模型识别、思考参数、工具调用、图片和订阅记账，不能只换 URL 就认定能力不变。

对于每月约 100 元的总预算，GOAT 的单月试用比年付 MOAT 更适合先验证。优惠来自套餐额度，不是普通 token 标价大幅低于官方。先继续使用本次已上线的节流，迁移另行实施。

## 套餐比较

| 方案 | 当前公开价格 | bot 调 API 的计费方式 | 对当前需求的意义 |
| --- | --- | --- | --- |
| Go | $1/月 | 套餐赠送额度不能支付 Provider API；需另用可用免费或购买 credits | 不能把“$1 得 $10”当成 bot API 方案 |
| GOAT | $10/月，结账附加费用以订单为准 | 文档明确 API 可用套餐额度；V4.1 Flash 当前最高 $100/月 | 值得小规模、单月验证 |
| MOAT | $5/月，按年支付，即 $60/年；文档称无处理费 | 会员费之外另购 credits；V4.1 Flash 当前优惠 60% | 有年付承诺，并非包月包含推理费；暂不优先 |

GOAT 当前还有 **最高 $20/5 小时、$50/7 天**的额度窗口，从上一窗口结束后的首次请求起算。每种模型额度不同：V4.1 Flash 当前 $100、V4 Flash $60、V4 Pro 与实验视觉模型 $20；各模型从共享池消耗，不能把这些数字相加。官网请求次数估算基于高缓存、短输出的编码场景，不宜直接套到梗学习上。

超限后可消耗额外 credits，没有额外 credits 时付费模型暂停；自动充值或无上限官方回退会另增现金支出。若后续试用，应关闭自动充值，并明确回退额度。

按示例汇率 7.2，$10 约 72 元，未含可能的税费、支付附加费用；剩余约 28 元还要覆盖搜索、其他模型和官方回退。该汇率仅用于估算，不是实时兑换报价。

## 价格和条款的实际限制

公开价格表中 V4.1 Flash 非峰时每百万 token 为：未缓存输入 $0.15、输出 $0.60、缓存输入 $0.003；工作日 UTC 01–04、06–10 为高峰，价格翻倍。按上述示例汇率约为 ¥1.08、¥4.32、¥0.0216，与当前项目官方 Flash 计费表 ¥1、¥4、¥0.02 接近。直接使用普通按量 credits 并没有显著优势。

GOAT 页面明确宣称 API 可使用其额度，但服务条款 `Subscriptions, Credits, and Deals` 同时写明不保证超过付费金额 1:1 的 API credits，并保留随时减少、撤回、终止额外额度与优惠的权利。因此“付 $10 可用 $100”只能作为核实时的宣传额度，不能作为长期成本承诺。首次接入前还需用账户账单验证具体扣费来源。

MOAT 最新文档为 $5/月、年付，和部分旧页面/旧说法可能不同；其 `/inference/v1` 入口始终使用额外 credits，不使用套餐额度。GOAT 应用的是 `/provider/v1`，两者不可混用。

## 当前代码的接入点

- `src/chat-client.js`：现有可配置 `baseUrl`、API key、model；支持非流式 Chat Completions 和本地 function tools。候选 base URL 为 `https://api.commandcode.ai/provider/v1`。公开 `GET /models` 已列出 `deepseek/deepseek-v4.1-flash` 及 `/chat/completions` 支持。
- `src/qq-api.js`：Jev 配置目前用 `^deepseek(?:-|$)` 识别官方模型，带 `deepseek/` 的模型 ID 不匹配。需要明确配置该路由的供应商/密钥来源，避免误走其他模型服务。
- 思考与工具：当前透传 DeepSeek 的 `thinking`，现有多轮消息不保存 `reasoning_content`；必须验证中间服务对这些字段的映射和工具续轮要求，不能假设所有兼容参数都等价。
- 图片：接口支持图片内容不等于所有模型都具备视觉能力。公开目录另列实验视觉模型，需验证龙图理解效果及其套餐额度；视频提取/分析管线也不能因更换文本服务而默认等价。
- `src/qq-usage-tracker.js`：当前按照官方 DeepSeek 模型名和人民币单价核算，不能直接用来核算订阅代理。必须区分“订阅实际现金支出”“套餐额度消耗”“额外充值/官方回退”和搜索费用，防止将 $100 宣传额度消耗错误计为实际支出，或把带前缀的模型漏算。
- 重试：429/502 需要有上限的退避；不能让额度耗尽触发无限重试或不记账的官方回退。知识检索、人格基座、准确性审核继续由现有 bot 实现，购买套餐不会自动改善这些能力。

后续如确定试用，先使用独立评测 Key，通过仓库 `scripts/lib/evaluation-client.mjs` 设置有限请求数并持久记账，覆盖人格问答、FGO 查证、未知梗追查、图片、工具调用和日报对账。当前尚未进行登录后的调用与额度扣费验证，也没有验证服务延迟和稳定性。

## 官方资料

- [GOAT：额度、窗口与 API 支持](https://commandcode.ai/docs/plans/goat)
- [Go：API 不使用套餐额度](https://commandcode.ai/docs/plans/go)
- [Provider API：接口、鉴权与错误码](https://commandcode.ai/docs/provider)
- [公开模型目录](https://api.commandcode.ai/provider/v1/models)
- [价格、共享额度与窗口算法](https://commandcode.ai/docs/resources/pricing-limits)
- [MOAT：年费、折扣与独立 API 入口](https://commandcode.ai/docs/moat)
- [服务条款：Subscriptions, Credits, and Deals](https://commandcode.ai/terms)
