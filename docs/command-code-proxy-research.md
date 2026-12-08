# Command Code Go 反代方式调研

核实日期：2026-12-08。下文记录最初的只读调研。随后用户明确选择直连 HTTP，并要求先上线试用、限额时自动回退官方；现已按这一授权启用 Go 优先路由。工具往返已通过，之前严格人格/格式未通过项保留。最新实现与扣费见 [HTTP 适配实施记录](command-code-http-adapter.md)。原 CLI 三次试验账本未重置。

## 结论

检视的几个 Go 代理项目采用常驻 HTTP 服务，直接转换并发送 Command Code 的内部生成协议，而非每条消息启动一次完整 CLI。这种结构能去掉本地完整 CLI 的重复启动，并让调用方直接提供 system、messages 和 tools，有机会减少额外编程助手上下文。不能据此保证上游延迟、套餐政策或长期稳定性。

最初建议比较官方 ACP 与内部协议代理；用户随后选择后者，实际实现不再使用 CLI/ACP。`peach0x33a/cmdcode2api` 是新协议参考资料，仓库采用自行实现的适配层。ACP 的以下分析保留为调研记录，不是当前实施方向。

官方 [Pi provider 的说明](https://github.com/CommandCodeAI/pi-commandcode-provider/blob/26e5fe68c2ab4c4d92216cc6114b27eb9401b516/README.md#prerequisites) 明确写 Go 仅供 CLI 使用，不授权该 provider 或其他外部工具使用 Go 凭证。官方 [Provider API 文档](https://commandcode.ai/docs/provider) 也明确 Go 月度额度不支付 Provider API 请求。第三方项目技术上可转接，与平台正式支持范围是两件事；不能把社区案例当作套餐承诺。ACP 是官方文档公开的 CLI 接入接口，但 bot 的具体适配能力与扣费仍须单独验证。

## 三类接法

| 接法 | 是否逐请求启动 CLI | 对固定上下文的影响 | 本 bot 适用性 |
| --- | --- | --- | --- |
| 当前 `cmd -p` 包装 | 是 | 携带完整 CLI 助手上下文 | 已验证 Go 扣费，但 2 次成功、1 次超时，不切主通道 |
| 官方 `cmd acp` 常驻 | 否；一个进程承接多个线程 | 仍保留 CLI harness，不能承诺 token 下降 | 优先验证进程复用；仍需保留现有角色、权限和工具边界 |
| 社区内部协议代理 | 否；直接 HTTP 转换 | 可显式传入 bot 自己的 system 与 tools，避免客户端整套编程上下文 | 更有机会降低开销，但内部协议漂移、平台支持限制与稳定性均须处理 |

ACP 文档明确：启动 `cmd acp` 后，通过 `initialize → session/new → session/prompt` 交互；同一进程服务一个项目目录，可以承接该目录下多个线程。模型选择属于线程，额度与终端相同。它提供的是助手会话接口，不能直接当作原生 Chat Completions。[官方 ACP 文档](https://commandcode.ai/docs/acp)

## 公开项目核对

GitHub 的 `updated_at` 会受仓库活动影响，不等同代码最近更新。本表使用拉取到的实际默认分支提交。

| 项目 | 检视版本 | 发现 | 判断 |
| --- | --- | --- | --- |
| [MAXeaglet/commandcode-proxy](https://github.com/MAXeaglet/commandcode-proxy) | `972828a`，2026-10-09 | Node 常驻、单文件、MIT；支持 Chat Completions / Responses / Anthropic，包含流式、工具、图片、断连取消及重试；当前源码仍调用 `/alpha/generate` | 协议和测试参考资料较完整，但不能因关注度较高就直接采用旧接口 |
| [learningdog1/CommandCodeGo-manager](https://github.com/learningdog1/CommandCodeGo-manager) | `dbe5c6d`，2026-11-11，v0.2.17 | 派生自上述协议层；增加 Windows/macOS 界面、SQLite 账本、用量管理和账户切换 | 管理功能较多，但同源协议不提供独立可靠性证明；现有 bot 已有日报与预算，不必先引入整套管理面板 |
| [peach0x33a/cmdcode2api](https://github.com/peach0x33a/cmdcode2api) | `a93ee0d`，2026-12-05，v0.4.1 | Go 常驻 HTTP 客户端；已使用 `/v1/generate`，源码注明对齐 CLI 1.95.0；支持 system/messages/tools、token 预算、缓存关联、配额读取和 SSE 处理 | 在本轮候选中，更适合作为新协议参考；不等于经过本 bot 验收 |

本地安装的官方 CLI 1.96.0 同样定义 `/v1/generate`，没有 `/alpha/generate` 路径。这是版本对齐证据，不证明旧接口已经失效。`/v1/generate` 仍是 CLI 内部协议，不能与公开 `/provider/v1/chat/completions` 混淆。

第三方源码中还有模拟 CLI 请求头、设备指纹及生命周期请求的逻辑，说明它们依赖客户端内部行为，并非一个仅替换官方 base URL 的稳定接口。没有向这些项目或外部服务传递用户 Key。

## 哪些开销可能改善，哪些不能保证

### 重复启动

当前每条消息新建子进程、加载 CLI 与配置、准备模型目录和助手会话。前次两条成功请求的总耗时约 15.0 / 9.4 秒，平台记录约 6.2 / 1.7 秒；约 8.8 / 7.7 秒处于平台模型计时之外。常驻进程和直接协议均可减少其中一部分，但现有日志没有分阶段时钟，不能把全部差值归因于 Node 启动。

### 默认提示词

[MAXeaglet issue #17](https://github.com/MAXeaglet/commandcode-proxy/issues/17) 报告：旧协议下省略 system 时，一句 `hi` 的输入为 7,653 token；显式提供中性 system 后，报告者观察到 85 token。维护者确认并修复了缺省 system 的处理。

这是社区在其模型和协议上的观测，不是本 bot 的性能数据；不能直接承诺本次约 1.5 万 token 会变成 85。用于 bot 时应完整发送既有人格和知识规则，不能通过删除龙玉涛人格、证据或工具定义来减少 token。新协议候选的空 system 行为也要重新验证。

### 网络与上游

- [MAXeaglet issue #45](https://github.com/MAXeaglet/commandcode-proxy/issues/45) 有多位用户报告 `fetch failed`、`terminated` 和间歇性 502；维护者增加了上游网络代理配置，但这不是所有故障都能消失的证明。
- [cmdcode2api issue #21](https://github.com/peach0x33a/cmdcode2api/issues/21) 于 2026-12-08 报告本地与服务器生成速度不同。维护者建议做线路和其他客户端对照，原因未确定；发帖者猜测 IP 限制，不能当作已证实原因。
- QQ 当前返回完整答案，单纯把中间链路改成 SSE 不会自动缩短最终发送时间；SSE 可帮助区分首事件、首个文字、生成进度与真正卡住。

因此需修正“只要不启动 CLI 就一定快且稳”的推断。启动只是可优化的一段，第三次 45 秒超时的根因仍未定位。

## 不能原样照搬的设置

- `cmdcode2api` 的 HTTP 客户端默认总超时为 600 秒；不适合直接用于群聊即时回答。需服从 bot 的总截止时间与取消信号。
- MAXeaglet 默认允许最多 2 次上游重试（共 3 次尝试），默认并发上限为无限，非流式读空闲超时为 90 秒。多层代理再叠加客户端重试，可能同时拉长延迟和费用；应由一个层级统一限制次数并逐次记账。
- `cmdcode2api` 将 `tool_choice=required` 与 `auto` 一样保留工具列表，不能保证必须调用工具；其请求结构没有当前 bot 使用的 `thinking` 字段。需明确拒绝、准确转换或选择官方通道，不能静默忽略后声称能力不变。
- 会话/缓存标识需由 bot 显式按平台、群或私聊、会话范围生成；不能仅依靠“模型 + system + 第一条用户消息”的缺省关联方式。相同问候可能产生相同缓存标识；该事实本身不证明上游泄漏历史。
- 当前候选源码目录未发现 `cmdcode2api` 的独立 LICENSE 文件；如采用或再分发其代码，需确认许可。其他候选的许可证不能自动套用给它。

源码依据：[新版请求发送与参数转换](https://github.com/peach0x33a/cmdcode2api/blob/a93ee0d03e222511af0ccf1cd4e2f1d358dc0d5b/internal/app/cc.go)、[接受的请求字段](https://github.com/peach0x33a/cmdcode2api/blob/a93ee0d03e222511af0ccf1cd4e2f1d358dc0d5b/internal/app/types.go)、[旧版代理配置及重试说明](https://github.com/MAXeaglet/commandcode-proxy/blob/972828aff37f07c9cb12959bc6a1f4d44aaa005a/README.md)。

## 初始验证建议（实施方向已由用户选择更新）

1. 保持官方主路由，先为现有适配器准备分阶段计时：排队、进程/会话准备、上游首事件、首个文字、完成；仅记录元数据与 token，不记录密钥或完整群聊原文。
2. 优先做 ACP 常驻进程的离线协议验证。同一固定工作目录内创建隔离会话；让 bot 继续管理上下文，避免同时积累 CLI 历史并重复塞入完整 bot 历史。验证取消、跨群隔离、进程退出与重建；不要假定新 session 没有初始化成本。
3. 第三方协议代理作为独立备选实验，与 ACP 分开核对政策、协议版本和计费。完整保留人格、资料与所需工具，不只测一句 `hi`。本轮不调用该通道。
4. 后续真实评测仍须独立评测 Key、明确的小批次请求上限、持久账本；当前三次上限不能自动重置。比较人格、未知梗查证、FGO 工具检索、JSON 和格式，同时采集端到端延迟、首文字时间、缓存与套餐实际扣减。
5. 成功后才考虑小范围切换。短截止时间、未验证的工具/图片/思考控制仍走官方。若新增失败后官方补答，必须先取消试验请求、只补发一次、遵守剩余总时限，并记录两边可能产生的费用；涉及有副作用的工具时不得重复执行。

以上为当时的调研建议。后续直连实现、自动回退、明确调整后的测试额度和未通过项均以 [HTTP 实施记录](command-code-http-adapter.md) 为准。官方 API 与切换能力完整保留。
