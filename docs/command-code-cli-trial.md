# Command Code Go 的 CLI 转接试用

此通道用于验证一美元 Go 套餐的官方 CLI 能否服务 bot。它不是官方 Provider API，也不改变 Provider API 对 Go 套餐额度的限制。2026-12-08 实测确认两条成功请求使用 Go 月度额度；第三条超时，整体验证未通过，正式 bot 仍使用官方 API。不能据此承诺一美元包月足够或稳定性等同直接 API。

后续比较了社区直接协议代理与官方 ACP 常驻方式，见 [反代方式调研](command-code-proxy-research.md)。这两种替代方案尚未部署。

## 当前方案

`bot → 127.0.0.1:8795/v1/chat/completions → 官方 command-code CLI → Go 账户`

CLI 固定为 npm 官方仓库的 `command-code@1.96.0`，依赖锁定在 `services/commandcode-adapter/runtime`。本地安装后实测 `--version` 与 `--help`，确认使用的 headless、JSON 输出、单轮限制、无会话、禁用插件与自动更新等参数存在。安装采用 `npm ci --ignore-scripts --no-audit --no-fund`，不运行依赖安装脚本。

服务由独立 Windows 普通账户 `LongtuCmd` 运行，只监听回环地址。该账户明确拒绝访问 bot、AstrBot 和 NapCat 根目录；独立工作目录和全局设置禁止所有 CLI 工具，禁用插件、技能加载和 shell 执行。子进程不继承官方模型密钥、Node 注入参数等环境变量。群聊原文只经 stdin 送入，不拼接到 shell 命令；stdout 解析 NDJSON，stderr 不写入包含请求内容的日志。

Windows 需要为此普通账户单独授予 `SeBatchLogonRight`，安装脚本保留其他策略及原有获准账户；没有授予管理员权限。任务登录密码采用机器范围 DPAPI 加密，所在目录仅 Administrators/SYSTEM 可读，避免公共密钥 SSH 会话间用户范围 DPAPI 无法解密。备份与 SQLite 恢复目录也拒绝此账户访问。

## 与官方通道的切换

原 `LLM_API_KEY`、`LLM_BASE_URL`、`LLM_MODEL` 完整保留。新增独立的适配层令牌和路由文件：

- `QQ_LLM_ROUTE_FILE`：仅包含 `official` 或 `commandcode-trial` 及验证标记，运行中可切换。
- `COMMANDCODE_ADAPTER_BASE_URL`：`http://127.0.0.1:8795/v1`。
- `COMMANDCODE_ADAPTER_TOKEN`：仅用于本地适配层，不是上游账号密钥。

默认 `official`。恢复官方无需适配服务在线，也无需修改或重新填写原密钥：

```powershell
node C:\longtu-qq-bot\scripts\switch-chat-provider.mjs official C:\longtu-qq-bot\.env.qq
```

试用切换需要成功的验证报告、已核实套餐扣费和适配服务就绪：

```powershell
node C:\longtu-qq-bot\scripts\switch-chat-provider.mjs commandcode-trial C:\longtu-qq-bot\.env.qq C:\longtu-commandcode\admin\trial-report.json
```

`commandcode-trial` 是混合试用：只有纯文本、无工具、未要求思考且可用时限不少于 45 秒的请求可以进入 CLI。图片、函数工具、显式思考、短超时的规划/审核和超出适配层大小上限的长资料继续走官方。能力选择只看协议字段，不按自然语言关键词路由。CLI 失败不会自动重复调用官方；可主动切回官方。

## 目前能力边界

CLI 没有原生 Chat Completions 的多角色输入接口。此处将完整角色、顺序、原文、空格与换行编码为会话 JSON，再提示 CLI 回答；这是语义模拟，不能保证与原生 system 角色完全等价。实际人格、JSON 和格式表现必须验证。

CLI 无已核实的硬性 `max_tokens` 或 `temperature` 控制：长度仅作为提示目标，temperature 不会假装已生效；`thinking=disabled` 也不能保证上游完全不产生推理 token。需要精确思考控制的请求保留官方。单轮、45 秒超时、输出字节限制和严格工具禁用限制额外开销，但一次 CLI 运行是否还有辅助模型开销仍需对账确认。

接口直接拒绝图片、工具、流式或无法表示的字段，不丢字段后假装调用成功。退出失败、到达轮次上限、出现工具事件、缺失用量或缺失答案均不作为有效答案。最多单并发、4 个待处理请求；客户端断开会终止其 CLI 子进程树。

## 费用与试用上限

适配服务初始 `maxRequests=0`，没有上游密钥，不会发起模型请求。后续第一次验收最多放行 3 次 CLI 运行；每次启动前持久记录到 `C:\longtu-commandcode\data\usage.jsonl`，失败也占次数，重启不会重置。若某次未返回用量，标记未知，不能当免费请求。

CLI 模型 ID 独立为 `commandcode-cli/deepseek-v4.1-flash`。正式 bot 的账本记录选中通道真实用量；现有日报将没有已核实单价的 CLI 用量列入未知价格，不套用官方 DeepSeek 单价。适配账本中的现金费用和套餐额度消耗暂为 `null`，不是零。后续正式迁移前需补充订阅现金支出、额度消耗与回退费用的对账口径。

Go 当前宣传最高 $3/5 小时、$6/7 天、$10/月使用额度；并非无限量，搜索和官方通道费用仍另计。此轮不启用自动充值。

## 需要账户后执行的验证

1. 确认账户的免费/现有额度；不足时再购买 [Go 月付套餐](https://commandcode.ai/docs/plans/go)。关闭自动充值，不购买年付或额外充值包。
2. 在同一个账户下生成独立试验 API key，安全写入服务器 `C:\longtu-commandcode\config\commandcode-eval.key`，不要发到群聊或提交 Git。正式 key 文件 `commandcode.key` 可暂时留空。这里的 key 是官方 CLI 支持的登录凭证，不代表请求走 Provider API。
3. 将适配设置中的 `maxRequests` 从 0 调为 3，重启 `Longtu-CommandCode`。本地评测令牌与正式适配令牌已经分离；上游评测 key 也不得复用正式 key。
4. 通过仓库规定的独立评测入口执行最多三次验证：

```powershell
node C:\longtu-qq-bot\scripts\evaluate-commandcode-adapter.mjs --live --env C:\longtu-commandcode\admin\evaluation.env --output C:\longtu-commandcode\admin\trial-report.json
```

5. 核对文本、JSON、人名及空格换行；再核对账户套餐余额、额外 credits 和费用变化。报告默认 `billingVerified=false`，只有确认实际扣的是 Go 额度后才能更新。单次失败先排查，不能为了通过而无限重跑或清空账本。
6. 三项通过只证明最小文本链路。进一步验证 bot 的实际人格与事实问答质量、延迟及账单分类后再考虑正式使用；原官方能力始终可切回。

参考：[官方 Headless 模式](https://commandcode.ai/docs/headless)、[CLI 参数](https://commandcode.ai/docs/reference/cli)、[权限模型](https://commandcode.ai/docs/permissions)。

## 部署验收记录

2026-12-08 北京时间，CLI 1.96.0 已安装到 `C:\longtu-commandcode\cli`，独立服务任务为 `Longtu-CommandCode`。以实际服务账户验证：CLI 版本与参数正确；bot 密钥、AstrBot、NapCatSetup、迁移备份、SQLite 恢复和适配管理员目录全部拒绝读取；无凭证访问官方公开模型列表成功。此网络验证不调用推理模型。

本地 45 项相关检查通过，补充断线/异常输出后最终 10 项适配与切换测试通过；184 项消息服务与预算回归通过。Windows 候选环境 45 项适配、聊天、用量及评测入口检查通过，最终 10 项适配/切换测试也通过。所有模型响应均由离线模拟提供，未发送 QQ 测试消息。生产后端部署备份为 `C:\migration-backup\commandcode-adapter-20261208-161228`。

已验证 11 个初始部署文件哈希一致；补充长资料与剩余时限的能力边界后，单独校验并更新路由模块。停止适配服务时，实际执行切回官方命令成功，后端保持健康；重启适配服务后，401 鉴权、422 能力拒绝及 503 未配置拦截均符合预期，上游尝试次数仍为 0。8787 后端、6199/8790 Bridge 和 9001 provider 全部正常。部署完成时正式路由为 `official`，上游正式与评测 key 均为空、请求额度为 0；尚未验证 Go 账户真实扣费。

## 首次真实调用：2026-12-08

用户购买 Go 后，在同一账户下创建独立评测 Key，保留用户自行创建的正式候选 Key。通过 `scripts/evaluate-commandcode-adapter.mjs` 和规定的评测客户端执行三次调用，没有发送 QQ 消息。三次启动均持久记账，失败也占次数；`maxRequests=3` 已耗尽，不追加或重置。

| 检查 | 结果 | 适配层端到端耗时 | 输入 / 输出 token |
| --- | --- | --- | --- |
| 仅回复“连接成功” | 通过 | 约 15.0 秒 | 15,175 / 4 |
| 严格 JSON 与“龙玉涛”人名指令 | 通过 | 约 9.4 秒 | 15,244 / 13 |
| 两行文本的空格、换行 | 45 秒上限后超时 | 约 45.3 秒 | 未知 |

JSON 检查只验证执行该人名指令，不代表已通过完整人格、FGO 事实查证或未知梗追查测试。格式检查没有返回答案，不能判断是模型改坏格式。超时日志只有 `cli_timeout`，尚不能定位为套餐限流、网络或 CLI 初始化问题。

北京时间 16:51:52，从已登录账户的账单和用量数据核对：

- 试验前运行数及 token 为 0；Go 生效，授予 $10 月度额度，额外余额为 $0，自动充值关闭；本次订阅实际支付 $1.36（包含附加费用）。
- 试验后平台有两条 `agent` 模式的 DeepSeek V4.1 Flash 成功记录，输入合计 30,419、输出 17，与本地账本一致。缓存输入合计 11,392。
- 两条费用分别为 $0.002976756、$0.002820096；`totalMonthlyCredits=0.005796852`，`totalPurchasedCredits=0`，`totalFreeCredits=0`，剩余月度额度 $9.994203148。此处费用是套餐额度消耗，不能重复算作新增现金付款。
- 超时调用当时没有平台用量记录，本地仍标记用量未知；未记账不等于保证永不扣费。

服务器报告为 `C:\longtu-commandcode\admin\trial-report-20261208-0850.json`，原始报告、独立评测账本及脱敏账单证据在同目录保留。`billingVerified=true` 仅确认两条成功请求的额度来源；`passed=false` 保持不变，切换条件不满足。正式密钥文件仍为空，独立评测密钥已配置；后端健康，路由仍为 `official`。

短提示也带入约 1.5 万输入 token；平台记录的模型耗时分别约 6.2 秒、1.7 秒，端到端时间更长。当前 CLI 转接存在固定上下文与启动/网络开销，不能等同原生 API 的效率。三次样本不足以推算长期故障率，但已不足以支持切换主通道。后续须在独立有界评测中确认稳定性、完整能力、失败处理与实际预算；当前代码不在 CLI 失败后自动补发官方请求。
