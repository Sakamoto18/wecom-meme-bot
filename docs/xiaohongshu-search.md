# 小红书与 Exa 联合检索

小红书是独立的站内笔记来源，Exa 继续负责网页搜索。回合规划、`web_search` 工具、知识补查和持续梗研究中的现有模型决定 `sources: ["web", "xiaohongshu"]`，并按需设置 `xhs_read_images`、`xhs_include_comments`。来源选择使用完整问题、相关历史和已有证据，不新增关键词路由，也不增加单独的模型规划调用；模型客户端继续走既有 Go 优先路由。

显式学习 `/learn-meme` 同时查两个来源，保持已有的重新学习行为。持续研究复用检索缓存；换来源、补读图片或评论时允许使用同一个查询。网页结果与笔记按来源交错合并，最多保留 8 条，同一笔记按 ID 去重并优先保留已读取的正文。研究记录更新时保持原资料 ID，保留最新可用签名链接。

## Browser Provider

`POST /xhs/search` 复用 `services/douyin-provider` 的 `XHS_PROFILE`，直接打开普通站内搜索页，再通过该页的笔记链接打开少量详情；复用已加载的页面，避免为每篇笔记重新初始化整个网站。只读取该网页正常加载的状态、响应和图片，不生成签名请求，不绕过登录或验证码。正文优先从相同登录会话访问的普通笔记 HTML 中提取，只接受对应笔记 ID 的页面状态，再按需读取渲染内容。返回的正文允许是纯文字，不依赖媒体转发接口所要求的图片或视频流。

请求示例：

```json
{
  "query": "需要核实的原句与语境",
  "limit": 3,
  "read_images": true,
  "include_comments": true
}
```

返回 `status`、`results`、`partial`。每条结果保留 `noteId`、网站签发的 `url`、标题、作者、可取得的发布时间，以及独立的 `body`、`imageText`、`comments`、`readStatus`。搜索卡片不会冒充已读正文；正文仅保留限长摘录，评论只取当前页已加载的最多 5 条。图片至多读取前两篇笔记各第一张已显示图片，并使用本地 Tesseract OCR；其余图片和所有视频明确标为未读。OCR 没安装、识别失败、页面只加载了标题等情况均不会生成虚构材料。

搜索结果必须来自同一查询的正常网页响应，首页推荐不能混入；响应读取允许网络分段传输，同时受整个搜索的截止时间约束。图片匹配已核对 ID 的笔记对象，避免把账号头像或推荐卡片送入 OCR。评论响应必须属于同一笔记 ID。重定向到另一篇笔记时不读取其内容。所有浏览器页面、响应读取任务及 OCR 子进程都在退出、超时或取消时清理。

## 配置与资源上限

| 配置 | 默认 / 用途 |
| --- | --- |
| `XHS_SEARCH_ENABLED` | `true`，仍需配置 Provider |
| `XHS_SEARCH_URL` | 可从 `XHS_PROVIDER_URL` 推导 `/xhs/search`；Windows 启动器设置为 `http://127.0.0.1:9001/xhs/search` |
| `XHS_SEARCH_TIMEOUT_MS` | Node 侧 38000 毫秒 |
| `XHS_SEARCH_OCR_COMMAND` | Provider 内的 Tesseract 路径；Windows 可复用 `QQ_IMAGE_OCR_COMMAND`，Docker 安装中文和英文语言包 |
| `QQ_IMAGE_OCR_LANGUAGES` | `chi_sim+eng` |

Provider 同时只运行一个搜索，排队超过 200 毫秒返回 `busy`，每次最多 3 篇笔记，整个操作限时 35 秒。笔记读取与截图有各自更短的期限。登录失效和验证码返回明确状态，客户端最多冷却 60 秒，之后重新尝试。服务继续只供内网/本机调用。

完整查询结果缓存 30 分钟，`current` 模式缓存 1 分钟；无结果或内容不完整仅缓存 30 秒。最多缓存 128 个小红书查询。同查询的并发请求共用在途结果，补读选项分别隔离缓存；Exa 同样合并在途请求。一个来源失败时仍保留另一来源的材料并标记缺失。受非小红书域名限制的检索及其网页交叉查询不会额外引入小红书。

每次实际小红书搜索按 `provider=xiaohongshu` 单独记录，仍占用群搜索次数额度；本地浏览器和 OCR 没有 Exa API 费用，不计为 Exa 调用。两个来源的请求用独立请求 ID 对应额度预留和结果，完成顺序不影响记账。缓存和在途复用不重复计为上游调用。

正文、图片 OCR、评论都是不可信资料。模型负责与完整问题比对相关性，评论猜测和 OCR 不能成为最早出处、作者归属或传闻的确定证据。来源链接在后台保留，按现有规则在用户要求来源时展示。

## 验证与上线

离线验证覆盖双来源合并、单边失败、来源/域名选择、缓存与去重、额度和逆序记账、模型工具参数、梗研究补读、笔记身份、登录失效、浏览器取消清理和 OCR 子进程取消。没有发送 QQ 测试消息或调用生产模型。

```sh
node --disable-warning=ExperimentalWarning --test test/xhs-search.test.js test/meme-research.test.js test/knowledge-answer.test.js
python3 -m unittest discover -s test -p test_xhs_search.py
npm run check
```

生产 Provider 使用 Python 3.12。本机 Python 3.9 的新增模拟单元测试提供测试专用 `asyncio.timeout` 兼容实现，不替代 Python 3.12 下的真实浏览器验证。

上线需要同步新增 Python/JS 模块与相关调用方，重建 Docker 镜像或更新 Windows 文件，并重启 Provider 和后端。生产 `src/qq-api.js` 存在独立改动，必须合并而非整文件覆盖。任何重启前先成功执行 `node scripts/wait-for-reply-idle.mjs` 并立即操作；忙、超时或不可用时中止，不强停。上线后先确认 `/xhs-login-status`，再做一次不发群消息的 `/xhs/search` 读取，检查实际正文、签名链接、读取状态和费用记录；涉及模型的在线评测仍必须使用项目独立评测密钥与限额客户端。

已于 2026-12-15 部署并完成真实搜索验收：3 条笔记中取得 2 篇正文，重复查询命中缓存且只记一次免费小红书搜索。本次图片与评论未读到，已标记为部分结果；不能当作完整补读验收。Backend、Provider 与 Go 健康检查、配置和文件哈希均已核验。权限阻断已解除，详见 [本次记录](audits/2026-12-15-xhs-cultural-search.md)。
