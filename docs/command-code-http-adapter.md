# Command Code Go 直连 HTTP 适配

2026-12-08：按用户选择实施内部 HTTP 协议适配，已部署到 Windows。真实工具往返通过；人格名字与精确格式的联合检查未通过，生产主路由仍为 `official`。当前试验总上限 4 次，已耗尽，不能把本页理解为已启用 Go 主通道。

## 实现与调研依据

`services/commandcode-http-adapter/` 是本仓库自行实现的 Node 服务。请求直接发送到 `https://api.commandcode.ai/v1/generate`，不启动 CLI、ACP 或第三方代理进程。上游模型为 `deepseek/deepseek-v4.1-flash`，对 bot 暴露独立 ID `commandcode-http/deepseek-v4.1-flash`。

协议核对了本地官方 `command-code@1.96.0`，以及 [cmdcode2api a93ee0d 的事件定义](https://github.com/peach0x33a/cmdcode2api/blob/a93ee0d03e222511af0ccf1cd4e2f1d358dc0d5b/internal/app/events.go) 与 [请求转换](https://github.com/peach0x33a/cmdcode2api/blob/a93ee0d03e222511af0ccf1cd4e2f1d358dc0d5b/internal/app/cc.go)。没有复制或运行该无独立 LICENSE 的项目代码，没有伪造设备指纹或轮换账户。

正式支持范围及先前调研见 [代理方案调研](command-code-proxy-research.md)。当前直连是用户明确选择的非官方内部协议方案；一次通过不能证明长期稳定性。

## 能力与回退

- 保留 bot 传入的 system 内容及各 system 之间的顺序，按上游单 system 字段合并；不添加编程助手提示词，不删除人格/资料。消息正文、工具参数和工具结果保持原文。
- 支持文本、原生函数工具、`tool_choice=auto/none`、关闭思考；JSON 依靠模型遵守提示词，不宣称支持 `response_format` 强约束。
- 图片、显式开启思考、必须/指定工具、超出 16 个工具或 4096 输出 token、少于 15 秒时限等不匹配能力的请求继续官方。路由不使用自然语言关键词。
- 失败时仅对明确的上游错误尝试一次官方补答，遵守原始总截止时间；冷却 60 秒。工具处理器已经执行时不重放整轮，避免重复动作。本地额度或记账失败不能触发收费补答。
- 每个上游请求总超时 25 秒、无事件超时 12 秒，最多同时 2 个请求，无队列、无自动重试；客户端断连即取消。
- 接受标准 SSE 和当前接口的逐行 JSON；只执行完整、已声明的 `tool-call`。`provider-metadata` / `cache-write-tokens` 可以作为尾帧出现，但不能改变回答、工具、结束原因或总 token。缺少结束、用量、工具结果关联、截断或异常事件均报错。

## 隔离与部署

| 项目 | 当前值 |
| --- | --- |
| 计划任务 | `Longtu-CommandCode-HTTP`，独立低权限账户 `LongtuCmd` |
| 服务地址 | `http://127.0.0.1:8796/v1`，只监听 loopback |
| 运行文件 | `C:\longtu-commandcode\http\app\` |
| 配置 | `C:\longtu-commandcode\config\http-adapter.json`，含本地鉴权令牌，不得打印/提交 |
| 正式上游 Key | `C:\longtu-commandcode\config\commandcode-http.key`，当前为空 |
| 独立评测 Key | `C:\longtu-commandcode\config\commandcode-eval.key` |
| 累积请求账本 | `C:\longtu-commandcode\data\http-usage.jsonl` |
| 管理报告 | `C:\longtu-commandcode\admin\http-trial-20261208-{a,b,c}.json` |
| 本次部署备份 | `C:\migration-backup\commandcode-http-20261208-173806` |

安装入口为 `scripts/windows/install-commandcode-http-adapter.ps1`，复用此前已建立的隔离服务账户与目录 ACL；不独立创建账户。首次配置 `maxRequests=0`。运行账户不能读取 bot `.env.qq`、AstrBot、NapCat、备份与管理报告目录。正式和评测两套本地令牌、上游凭证分离；上游凭证不发送到第三方代理。

失败也计入 `start` 次数，重启从账本恢复计数。额度不足或密钥未配置时拒绝请求。`usage_snapshot` 是同一请求的用量快照，不能逐行累加；按请求 ID 使用最后快照/finish。原始提示词、回答、密钥不写运行日志。无明确账单依据时现金金额与套餐额度是 `null`，不能视为免费，也不能套用官方 DeepSeek 单价。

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

官方配置 `LLM_API_KEY/LLM_BASE_URL/LLM_MODEL` 完整保留，热切换无需修改它们。当前选中 `official`，HTTP 服务已安装但正式凭证为空、试验次数耗尽。

```powershell
# 随时切回官方；不依赖 HTTP 适配器在线
node C:\longtu-qq-bot\scripts\switch-chat-provider.mjs official C:\longtu-qq-bot\.env.qq

# 后续通过验收、核账并配置正式凭证后才能启用
node C:\longtu-qq-bot\scripts\switch-chat-provider.mjs commandcode-http-trial C:\longtu-qq-bot\.env.qq C:\longtu-commandcode\admin\validated-report.json
```

启用要求：匹配 URL 的 `commandcode-http-trial-v1` 报告在 7 天内；整体通过、人格格式与工具检查全部通过、实际请求数为 2 或 3、核账完成；服务具备正式凭证、未耗尽次数且模型匹配。当前报告不能启用。通过接口能力检查的请求才走 HTTP，其余官方，仍属于混合路由。

再次真实验收必须制定新的小批次预算、保留累积次数及旧报告，不重用报告路径或正式 Key。只重跑未通过的质量项与必要工具往返；先检查评测提示词是否明确，不把传输层保留空格与模型生成精确空格混为一谈。长期启用前还需将订阅现金支出、套餐额度和官方回退费用明确归入日报口径。

最终本地 64 项相关离线检查、Windows 候选环境 54 项检查全部通过（两边既有测试集数量不同）。涵盖转换、格式、尾帧、异常断流、断连/超时、独立凭证、并发/请求上限、现有客户端工具往返、费用记录、回退防重放及切换命令验收门槛。Windows 最终部署完成，后端与 HTTP 服务正常，官方主路由保持不变；代码哈希与原官方配置另作核对。
