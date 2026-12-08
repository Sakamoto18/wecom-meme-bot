# Command Code Go 直连 HTTP 适配

2026-12-08 更新：用户明确要求先切到 Go 实际试用，并在限额时自动切回官方。现采用 **Go 优先、官方自动补答** 的混合路由，保留官方手动切换。之前人格名字与精确格式的联合检查仍为未通过，按明确的试用授权放行，没有篡改评测结果。独立评测累计上限仍为 4，未重置或新增收费评测。

## 实现与调研依据

`services/commandcode-http-adapter/` 是本仓库自行实现的 Node 服务。请求直接发送到 `https://api.commandcode.ai/v1/generate`，不启动 CLI、ACP 或第三方代理进程。上游模型为 `deepseek/deepseek-v4.1-flash`，对 bot 暴露独立 ID `commandcode-http/deepseek-v4.1-flash`。

协议核对了本地官方 `command-code@1.96.0`，以及 [cmdcode2api a93ee0d 的事件定义](https://github.com/peach0x33a/cmdcode2api/blob/a93ee0d03e222511af0ccf1cd4e2f1d358dc0d5b/internal/app/events.go) 与 [请求转换](https://github.com/peach0x33a/cmdcode2api/blob/a93ee0d03e222511af0ccf1cd4e2f1d358dc0d5b/internal/app/cc.go)。没有复制或运行该无独立 LICENSE 的项目代码，没有伪造设备指纹或轮换账户。

正式支持范围及先前调研见 [代理方案调研](command-code-proxy-research.md)。当前直连是用户明确选择的非官方内部协议方案；一次通过不能证明长期稳定性。

## 能力与回退

- 保留 bot 传入的 system 内容及各 system 之间的顺序，按上游单 system 字段合并；不添加编程助手提示词，不删除人格/资料。消息正文、工具参数和工具结果保持原文。
- 支持文本、原生函数工具、`tool_choice=auto/none`、关闭思考；JSON 依靠模型遵守提示词，不宣称支持 `response_format` 强约束。
- 图片、显式开启思考、必须/指定工具、超出 16 个工具或 4096 输出 token、少于 15 秒时限等不匹配能力的请求继续官方。路由不使用自然语言关键词。
- 失败时仅对明确的上游错误尝试一次官方补答。Go 每轮最多占用 30 秒，并至少为官方预留原始总时限中的 10 秒；没有延长调用方截止时间。工具已经执行时，把完整消息、工具结果和剩余工具预算交给官方继续回答，不重新执行已完成的工具；只有缺少可恢复状态时才拒绝重放。本地额度或记账失败不能触发收费补答。
- 上游 `Retry-After` 优先（至少 1 分钟、最多 7 天）；没有该信息时，429 限额冷却 15 分钟、402 额度问题 1 小时、401/403 鉴权或访问问题 6 小时，其余故障 1 分钟。冷却期间直接官方，到期下一条兼容请求试一次 Go，成功自动恢复；并发恢复只允许一个试探请求。没有定时推理探测，不为恢复检测额外花 token。冷却保存在进程内，重启后可再次尝试 Go。
- 每个上游请求总超时 25 秒、无事件超时 12 秒，最多同时 2 个请求，无队列、无自动重试；客户端断连即取消。
- 接受标准 SSE 和当前接口的逐行 JSON；只执行完整、已声明的 `tool-call`。`provider-metadata` / `cache-write-tokens` 可以作为尾帧出现，但不能改变回答、工具、结束原因或总 token。缺少结束、用量、工具结果关联、截断或异常事件均报错。

## 隔离与部署

| 项目 | 当前值 |
| --- | --- |
| 计划任务 | `Longtu-CommandCode-HTTP`，独立低权限账户 `LongtuCmd` |
| 服务地址 | `http://127.0.0.1:8796/v1`，只监听 loopback |
| 运行文件 | `C:\longtu-commandcode\http\app\` |
| 配置 | `C:\longtu-commandcode\config\http-adapter.json`，含本地鉴权令牌，不得打印/提交 |
| 正式上游 Key | `C:\longtu-commandcode\config\commandcode-http.key`，独立正式凭证已配置 |
| 独立评测 Key | `C:\longtu-commandcode\config\commandcode-eval.key` |
| 累积请求账本 | `C:\longtu-commandcode\data\http-usage.jsonl` |
| 管理报告 | `C:\longtu-commandcode\admin\http-trial-20261208-{a,b,c}.json` |
| HTTP 初次部署备份 | `C:\migration-backup\commandcode-http-20261208-173806` |
| Go 优先部署备份 | `C:\migration-backup\go-priority-20261208-182237` |

安装入口为 `scripts/windows/install-commandcode-http-adapter.ps1`，复用此前已建立的隔离服务账户与目录 ACL；不独立创建账户。首次配置 `maxRequests=0`。运行账户不能读取 bot `.env.qq`、AstrBot、NapCat、备份与管理报告目录。正式和评测两套本地令牌、上游凭证分离；上游凭证不发送到第三方代理。

失败也计入 `start` 次数，重启从账本恢复计数。`maxRequests=4` 现在只限制独立评测；正式请求采用 `productionMaxRequestsPerDay=1000` 的每日上限，按 UTC 日期计数，次日自动恢复，不清空累计账本。正式达到日限额时返回 429 和至次日的等待秒数，自动转官方；这是本地防异常上限，不代表套餐承诺。Go 自身套餐额度限制仍以上游返回为准。

额度不足或密钥未配置时拒绝请求。`usage_snapshot` 是同一请求的用量快照，不能逐行累加；按请求 ID 使用最后快照/finish。原始提示词、回答、密钥不写运行日志。无明确账单依据时现金金额与套餐额度是 `null`，不能视为免费，也不能套用官方 DeepSeek 单价。Go 和官方补答分别进入 bot 用量账本。

## 真实验收记录

全部使用规定的 `scripts/lib/evaluation-client.mjs` 和独立 Key；没有向 QQ 发测试消息。首轮计划总计 3 次；确认第二次的可修复协议错误和套餐扣费后，明确将本轮总上限调整为 4 次，未清空账本。之后未追加调用。

| 次数 | 结果 | 适配器耗时 | 已知 input/output token |
| --- | --- | --- | --- |
| 1 | HTTP 200 后遇到裸 JSON 行；原 SSE 解析器拒绝。随后增加逐行 JSON 解析 | 1.685 秒 | 未取得；账单暂未观察到对应记录，不能声明永久免费 |
| 2 | 已生成正式工具调用，`finish` 后的合法统计尾帧被误判；随后修复 | 2.558 秒 | 373 / 41，失败仍产生套餐扣减 |
| 3 | 工具调用成功 | 8.867 秒 | 373 / 41 |
| 4 | 工具结果续答成功；工具证据检查通过，联合人格/格式检查失败 | 1.369 秒 | 241 / 126 |

最后两次是一次完整工具往返，端到端 10.452 秒：模型调用 `lookup_reference` 查询“蕾忍”，读取本地测试工具给出的解释和随机 UUID，并在严格 JSON 中正确复述解释和 UUID。**这是工具协议测试，不是实际去 B 站查证，也不是完整 FGO 问答验收。** 工具往返输入共 614、输出共 167 token，证明该短测试没有附带此前 CLI 每轮约 1.5 万 token 的初始化上下文。任务不同、样本很少，不能据此承诺生产节省比例或延迟分位数。

报告 c 的 `tool-evidence-roundtrip=true`，`json-persona-and-format=false`。旧版评测把名字和空白格式合成一个布尔值，未保留原始答案，无法判断究竟是哪一项失败；不能断言模型丢失人格，也不能断言只差一个空格。已补充三个独立诊断标志：JSON 解析、人格名字、格式匹配。没有修改失败结果来绕过验收。

平台核账时间为 09:35:22—09:53:23 UTC。三条已入账请求合计输入 987、输出 208 token，逐条账单与本地用量一致。Go 月度剩余额度从 9.994203148 变为 9.993657448，减少 **0.0005457 美元套餐额度**；其中最后工具往返为 0.0003846。购买额度扣减为 0，未新增充值或套餐购买。此处是额度消耗，不是额外现金消费。安全截取的核账证据另存管理目录 `http-billing-reconciliation-20261208.json`。

## 运维与切换

官方配置 `LLM_API_KEY/LLM_BASE_URL/LLM_MODEL` 完整保留，热切换无需修改它们。当前选择 `commandcode-http-trial`，按用户授权记录 `userApprovedTrial=true`、`validated=false` 和未通过项。正式凭证与评测凭证分开。

```powershell
# 随时切回官方；不依赖 HTTP 适配器在线
node C:\longtu-qq-bot\scripts\switch-chat-provider.mjs official C:\longtu-qq-bot\.env.qq

# 后续通过验收、核账并配置正式凭证后才能启用
node C:\longtu-qq-bot\scripts\switch-chat-provider.mjs commandcode-http-trial C:\longtu-qq-bot\.env.qq C:\longtu-commandcode\admin\validated-report.json

# 本次用户已明确要求试用：只接受已知的人格/格式未通过项，仍要求工具协议、核账和正式服务就绪
node C:\longtu-qq-bot\scripts\switch-chat-provider.mjs commandcode-http-trial C:\longtu-qq-bot\.env.qq C:\longtu-commandcode\admin\http-trial-20261208-c.json --accept-incomplete-quality
```

默认启用要求：匹配 URL 的 `commandcode-http-trial-v1` 报告在 7 天内；整体通过、人格格式与工具检查全部通过、实际请求数为 2 或 3、核账完成；服务具备正式凭证、未耗尽次数且模型匹配。用户明确要求试用时，可以传入上面的接受质量未通过项参数；它不能忽略核账、工具往返、时效、模型或凭证检查，不会把失败报告改成通过。通过接口能力检查的请求才走 HTTP，其余官方。

再次真实验收必须制定新的小批次预算、保留累积次数及旧报告，不重用报告路径或正式 Key。只重跑未通过的质量项与必要工具往返；先检查评测提示词是否明确，不把传输层保留空格与模型生成精确空格混为一谈。长期启用前还需将订阅现金支出、套餐额度和官方回退费用明确归入日报口径。

初次 HTTP 实现时，本地 64 项、Windows 54 项相关检查通过。本次 Go 优先改造后，本地 **68 项**、Windows **58 项**相关离线检查全部通过（两边既有测试集数量不同），新增限额等待、自动恢复、工具结果续答、独立日限额和明确试用授权的测试。未新增收费评测、未发送 QQ 测试消息。

Windows 已切换 `commandcode-http-trial`，后端健康、正式通道就绪；4 次历史评测及未通过项完整保留。正式 Key 独立创建，经加密中转写入原受限配置文件，临时密钥文件已清理。未修改官方 Key、模型或人格配置。当前验证确认部署和自动切换逻辑，真实群聊的稳定性与回答质量仍以之后的实际使用记录为准。

## 首次群艾特故障修复

2026-12-08 10:41 UTC 的实际请求中，Go 侧 7 次调用均成功结束并返回用量。QQ 回复失败发生在模型返回之后：知识问答和引用解释的提前返回分支没有提供 `searchResult`，服务记录搜索日志时直接读取 `generated.searchResult.resultCount`，抛出 TypeError，导致正文未能进入 QQ 响应。上游已成功，因此不会触发模型接口错误的官方回退。

现已补全这些分支的搜索结果统计，并让日志处理兼容统计缺失（记录“结果数未提供”，不伪造零结果）。修复期间临时切回官方，部署后恢复 Go 优先。原失败答案没有留存，不重新发起收费调用或擅自补发 QQ 消息。备份为 `C:\migration-backup\go-reply-fix-20261208-185154`；生产文件只应用本次补丁，保留服务器已有的视频相关差异。

新增回归通过真实的本地 `/v1/qq/message` HTTP 路径，使用模拟 Go 和搜索服务，覆盖群艾特、知识检索成功/失败、引用解释，确认返回正文而非异常；旧代码可复现相同的 `resultCount` 异常。修复后本地 318 项相关测试通过，Windows 针对此故障和切换的 11 项测试通过。Windows 旧测试集另有 23 项既有失败，已用修复前生产代码作对照，失败集合完全一致，没有新增回归；不能把旧测试集描述为全通过。本次未新增模型评测调用，未发送 QQ 测试消息。原人格/格式联合评测未通过项仍保留。
