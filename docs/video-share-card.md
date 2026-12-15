# Video share cards

Source identity belongs to the video author. QQ sender data must never replace
the author or avatar. Bilibili displays the original description below the cover;
Xiaohongshu displays source topics there. An absent description/topic list leaves
the footer blank. The renderer measures text before allocating the canvas.

Official wordmarks and their provenance are in
astrbot_plugin_longtu_bridge/assets/logos/README.md. Logo assets are loaded locally;
we do not fetch favicons or crop platform screenshots.

## 排版与部署

视频简介、用量报表、商人卡片共用 `card_text.py`。Pillow 画图片与图形，系统 Edge/Chrome/Chromium 用 `system-ui,sans-serif` 排整段文字、组合字符、换行与截断。每个插件进程复用一个后台线程、一个隐藏浏览器页面；所有网页网络请求被禁止，文本作为 textContent 写入。

不再携带或读取仓库字体，不对昵称做 NFKC 花体归一化。标准 Emoji 使用 Twemoji 15 SVG；旧版 Google 私用区旗帜/键帽编码按官方 emoji4unicode 表转成对应 Unicode。未分配私用字形没有通用呈现保证；普通异形字仍依赖操作系统实际字形覆盖。

安装前保留旧插件与依赖清单。原生部署在 AstrBot 的 Python 环境执行：

```sh
python -m pip install -r astrbot_plugin_longtu_bridge/requirements.txt
python scripts/prepare-card-renderer.py
```

Windows 使用 `C:\AstrBot\.venv\Scripts\python.exe` 和已安装 Edge。须在运行 AstrBot 的同一账户准备资源，或用 `LONGTU_CARD_EMOJI_DIRECTORY` 指向共享可读目录；可用 `LONGTU_CARD_BROWSER_EXECUTABLE` 指定浏览器。离线部署先准备两个固定版本 npm 归档，再传 `--archives DIR`；安装脚本核验 SHA512，运行不下载资源。

Emoji 缓存默认 `~/.cache/longtu-cards/twemoji-15`，约 3.8 MiB，含 parser、压缩 SVG、manifest 和许可证。来源为 [@twemoji/api 15.0.3](https://www.npmjs.com/package/@twemoji/api/v/15.0.3)（MIT）和 [@twemoji/svg 15.0.0](https://www.npmjs.com/package/@twemoji/svg/v/15.0.0)（CC-BY 4.0，Twitter/Twemoji contributors）。禁止把缺失 Emoji 静默删除；资源缺失明确报错，卡片发送仍沿原有文本/视频降级规则。

`docker-compose.qq.yml` 构建 `deploy/qq/Dockerfile.astrbot`，安装系统 Chromium、标准系统字形、Playwright 和离线 Emoji。已有独立 AstrBot 容器（包括 `docker-compose.server.yml` 外部网络）须将它的镜像升级为同一 Dockerfile 构建的 `longtu-astrbot:local` 并保留原卷/网络/账户配置；仅重建 Node 服务不足以升级渲染器。浏览器依赖属于运行环境开销，不能把删除仓库字体的数字当成整体运行内存或镜像的下降。

更新项目与实际 AstrBot 插件目录的全部 `.py`、requirements 和 assets/logos，再按 [空闲保护](../AGENTS.md) 重启 AstrBot；不要重启 NapCat。若回滚，恢复整套旧插件及原字体，不仅回滚 `video_card.py`。用量和商人卡片也依赖共享排版模块。

## 显示样例与验证

![字符对照，用户选择右侧浏览器排版](images/card-render-comparison.png)

上图为 2026-12-15 macOS 原型；实际实现沿用右侧的浏览器排版。[Windows 实际渲染样图](images/card-render-windows.png) 使用人工构造昵称。Windows Edge 已检查三平台花体、组合音标、颜文字、生僻字、旗帜和肤色组合 Emoji，以及用量/商人卡片。一次验收连续生成五类图片只创建一个页面；首张冷启动约 17 秒，随后约 0.3～1 秒，取决于机器和内容。

```sh
npm run check && npm test
python -m unittest test.test_card_text test.test_video_card test.test_usage_report_card test.test_merchant_alert
```

在安装 AstrBot 的 Python 环境运行完整 Bridge 测试，`LONGTU_BRIDGE_TEST_PLUGIN_ROOT` 指向隔离候选目录。`scripts/verify-video-card.py PLUGIN_DIR message.json result.png` 使用真实 Bridge 方法取封面并生成本地 PNG；它只能证明生成成功。用户已授权固定在 `1109147947` 实际发送验收，修复后须核对图片消息回执与卡片在视频前的顺序，再报告验证完成；模拟测试和付费模型评测仍遵守 [AGENTS.md](../AGENTS.md)。Linux 镜像仍需在有 Docker 的目标机验证构建及其实际字形覆盖。

简介卡生成最多等待 60 秒（含取图与浏览器冷启动），QQ 图片上传另有 30 秒回执期限；两阶段分别记录耗时。视频、图集和限制提示共用卡片发送方法，官方 QQ 使用相同生成期限。原来的 12 秒总期限会取消约 17 秒的首张冷启动，造成只有视频送达。卡片必须有有效 `message_id` 才记成功；上传结果不明时不自动重发，原视频继续发送。

媒体缓存有效期依照媒体 TTL，不随可选卡片元数据变化；跨群分享继续复用解析结果。平台 logo 来源及许可见 `assets/logos/README.md`。

## Bilibili transfer

Use the original UPOS URLs in the playback API's backup_url before edge nodes,
retaining all alternatives for the same MP4. Resolution still returns a streaming
proxy immediately at 720P. The proxy switches sources after 8 seconds without
data, resumes interrupted transfers with validated byte ranges, and logs the
CDN hostname, transferred bytes, and elapsed time without exposing signed URLs.
The cover/avatar renderer and media resolution cache are independent of this.

## Video delivery receipts

The bridge sends a video through OneBot directly, after its independent card,
and only marks the source share successful after receiving a video message ID.
AstrBot's normal yielded response pipeline logs and swallows send exceptions;
it cannot be used as proof of delivery. A failed or missing receipt produces a
failure reaction and a short reply to the source share.

Video calls get an eight-minute receipt wait using a private copy of the
aiocqhttp transport wrappers. Ordinary messages retain their existing timeout.
This wait is separate from the resolver's 500 MiB / eight-minute extraction
guards. A receipt timeout does not cancel QQ's upload, so the notice says the
video may still be sending; the bridge does not blindly retry and duplicate it.
