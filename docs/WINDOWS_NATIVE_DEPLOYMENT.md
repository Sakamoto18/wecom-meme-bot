# Windows 原生部署与 Linux 并行保留

## 双核主机后台减载（2026-12-20）

Windows 后端和 Provider 各自每 2 秒读取整机 CPU。连续三个样本达到 85% 后暂缓新的后台重活，连续三个样本低于 65% 才恢复。计数器失效时解除 CPU 限制。群聊回复、用户找片和普通分享保留原有优先级。已经进入播放或发送的任务继续完成，CPU 门槛不能保证整机永远低于 85%。

- 定时学习连续两次未能启动播放器后，保存剩余队列，5 分钟后试下一条。继续失败就再等 5 分钟。排队繁忙走原任务的有界重试，播放中途的故障单独记录。带等待者的点播优先于普通后台学习。
- 学习截图由单个工作线程逐组拼接，保留时间轴和透明图片的合成方式。组间检查前台回复，繁忙时额外间隔 250 毫秒，最后一个任务完成后释放线程。Windows OCR 子进程默认只用一个 OpenMP 线程，保留已设置的 `OMP_THREAD_LIMIT`。
- 贴吧采集分批让行，图库索引和群风格定时刷新避开繁忙时段。补课遇预算限制时最迟 5 分钟后重查，保留原有费用口径、报告和点播预算。
- `Longtu-RuntimeMonitor` 保留原始前五进程，新增 `cpuByRole`。按本机监听端口和进程父子关系汇总可测的进程，`providerEdge` 是 Provider 下面的 Edge，`cardEdge` 是 AstrBot 下面的 Edge。监听归属每两分钟刷新，已知进程退出或 PID 被复用时提前刷新。暂时无法确认的进程单独归类。首个样本没有 CPU 差值的进程只计入 `newProcessCount`。不要把分类数据再和前五进程相加。

验收时分开记录部署、测试、系统维护和日常负载。对比两个以上完整的夜间学习周期，同时检查高负载时长、任务完成率、回复延迟、OneBot 探测和实际发送回执。双核机器上进程连续占整机 50% 约等于占满一个逻辑核。

本轮在 Windows 独立进程中用同一组 18 张 640×360 合成截图做两组拼图。新旧输出的 JPEG 字节和时间轴一致。进程 CPU 用时从 13,469 毫秒降至 7,484 毫秒，实际耗时从 11,439 毫秒降至 6,410 毫秒。主线程上每 20 毫秒触发的定时器，最大延误从 11,421 毫秒降至 452 毫秒。该单次对照只衡量拼图步骤，全天整机占用与实际群聊延迟需要单独统计。

本机 1,450 项 Node 测试、Windows 218 项 Node 和 70 项 Python 测试通过。测试群 `1109147947` 的图文回执 `449091876` 已回读。QQ 和 NapCat 保留原进程，反向 OneBot 连接已建立。四个组件的部署清单及原文件保存在 `C:\migration-backup\cpu-1220-*-20261220-*`。后端保留了线上原有的媒体请求处理差异，回滚时应使用对应的服务器备份。

## CPU 与掉线取证（2026-12-18）

用 AstrBot 已有的 Python 环境运行 `scripts/windows/install-runtime-monitor.ps1`，安装单实例、无窗口的 `Longtu-RuntimeMonitor` 计划任务。每 15 秒记录整机与各核心 CPU、QQ/NapCat 进程 CPU、内存、占用最高的五个进程，以及 OneBot `get_status` 的在线标志和响应耗时。进程 CPU 按整机逻辑核心数归一化；新进程首样为 null，不能当作零占用。记录器不发送群消息、不自动重启服务。

数据保存在已忽略的 `data/windows/metrics/runtime-YYYY-MM-DD.jsonl`，单文件 8 MiB，保留一个轮转副本，超过三天清理。日常清理不要将它们提交到 Git；留存故障摘要即可。停用只需停止/禁用 `Longtu-RuntimeMonitor`，不影响其他组件。诊断时把 UTC 时间换算为北京时间，与 NapCat 收发日志、Bridge 回执和后端用量表的 `latency_ms` 对照；CPU 采样不能证明两个采样点之间没有瞬时尖峰，也不能把接口探测失败直接等同于 QQ 风控。

本次排查：18:14、18:24 的两条回复在后端分别耗时约 76 秒、146 秒，期间 NapCat 仍有收发。16:00 起截取的 89 次 Go 请求完成记录中，39 次为客户端取消；多个请求 HTTP 200 后约 10–13 秒才开始出字。原 8 秒规划预算经常先取消规划，再触发更多串行备用调用。默认预算调整为 16 秒；规划失败时复用已有艾特意图判断，只有模型明确高置信度判定为简单闲聊才取消强制角色深度思考，复杂/不确定、图片、详细解答和需证据的回合保留原路径。工具与人格不关闭。

用量表从本次部署开始记录各 LLM 尝试的耗时（含排队，成功失败均计），此前为零的历史记录无法补算。CPU 历史采样缺失，检查时 CPU 低和没有掉线日志都不足以排除过去瞬间满载，不能将本次修复表述为所有回复已经稳定小于 20 秒。

验收：本地 1,355 项 Node 测试、Windows 230 项 Node 和 4 项监控测试通过。测试群 `1109147947` 的受控慢规划与规划失败回退分别在约 14.6 秒、4.1 秒交付，回执 `155740220`、`191940262` 已回读；监控验收回执 `2128594305` 已回读。受控模型未调用付费接口，不代表线上模型同样快。初始 14 次采样中整机 CPU 最高 76.45%，QQ/NapCat 合计最高 4.95%，OneBot 全部在线。仅重启后端，QQ/NapCat 原进程保留；回滚备份 `C:\migration-backup\reply-stall-20261218-185406`。

卡片渲染依赖与升级步骤见 [简介图排版](video-share-card.md#排版与部署)；移除仓库字体后须先准备系统浏览器、Playwright 和离线 Emoji 资源。所有重启均先执行 [回复空闲保护](../AGENTS.md)。

目标：Windows Server 2022 上的 **Windows QQ → NapCat Windows → AstrBot → Node QQ 后端**，媒体 Provider 使用 Windows Python + Edge。这里不使用 WSL、Docker Desktop、Linux 容器或嵌套虚拟化。

Linux 继续使用 `docker-compose.server.yml` / `docker-compose.qq.yml` 和原 `.env.qq`。Windows 启动器只对自己的子进程覆盖本机地址与文件路径；人格、群聊学习、联网、缓存 TTL、用量和推送逻辑共用原有代码。`runtime_config.py` 在 Linux 继续默认 `/usr/bin/chromium`、`/data/profile` 和原有启动参数。

## 本次恢复状态（2026-10-29）

- Windows 实例：`124.222.111.193`，2 核 8GB，80GB 系统盘。
- 代码及主备份已解压到 `C:\longtu-qq-bot`。
- 两份原始归档及 SHA256 校验文件在 `C:\migration-backup`，用户已验证 Match=True。
- 一致性 SQLite 源在 `C:\sqlite-restore-temp\consistent-sqlite\data`。
- 已应用 `windows-backend-patch`；一致性恢复脚本已隔离旧 WAL/SHM，并恢复及校验 12 个数据库。Node 后端现在已启动，不要再对运行中的数据重跑恢复脚本。
- Node 22.23.4、Python 3.12.10、Edge、FFmpeg 9.0.2 和 Tesseract 5.5.3.20260724 已安装。已在 Windows 实测中文/英文 OCR、H.264 编码和 ffprobe；OCR 语言包含 `chi_sim`、`eng`、`osd`。
- AstrBot v4.29.3（`f61a7f42696da6df25dc7a249ec9b8d54ed9da18`）原生安装在 `C:\AstrBot`，使用独立 `.venv`，依赖检查通过；匹配的 WebUI 已安装。Bridge v1.9.4 已加载。原部署使用 `latest`，未能可靠恢复其确切版本，因此本次安装了明确版本并验证启动，不能称为版本完全相同的恢复。
- Node 和 Provider 的 `/healthz` 通过。已核对 134,754 条消息、19 个会话、10 份摘要、360 名群成员、53,703 条群事件、832 个群话题、3 份群风格档案、7 份人格档案、284 张图片。`.env.qq` SHA256 与原始归档完全一致，缓存 TTL、群配置及模型配置保持原值。
- Windows QQ 9.9.33-52230 / NapCat v4.18.41 已在线。重启前管理接口无响应，保存配置并重启后恢复；旧快速登录态失效，用户已重新扫码。19:27 核对 `isLogin=true`、`isOffline=false`、`coreReady=true`、`loginPhase=ready`，NapCat 与 AstrBot 的本机反向 WebSocket 已建立，AstrBot 确认 OneBot 适配器连接。
- 用户登录后的自然消息已完成私聊和群聊收发；Bridge 记录 3 次表情图成功发送、1 次分享卡片发送及 1 次视频成功回执（19:28:37），未出现 Bridge 请求失败或视频发送失败。以上依据实际消息和 QQ 回执，未额外主动发送测试消息；单次成功不代表长时间稳定性、全部平台和定时任务均已验收。
- B 站的可移植 storage state 已从原数据复制到 Windows 独立目录，`/bilibili-login-status` 实测 `logged_in=true`。抖音的动态图文和视频样例在原生 Provider 上均解析成功；小红书当前没有有效登录态，尚未完成验收。
- 应用媒体链路已实测 `XTnePPdpL1g` 图文 → `8Q9wtBYz76A` 视频 → 同一图文缓存：两张动态图片转换为 4,636,050 / 3,183,591 字节 GIF，视频下载 1,119,256 字节，作品 ID 和媒体形态保持正确。验证没有向 QQ 发消息。
- 四个组件已配置为 Administrator 登录时启动的 Windows 计划任务，当前均运行。远程桌面断开后会话可以保留；注销会终止交互组件，系统重启后仍需登录 Windows。尚未进行整机重启验收。
- Windows OpenSSH 已修复并验证，服务为 Running / Automatic，使用管理员公钥认证。后续部署可直接走 SSH，无需每次通过 COS 替换代码包。
- 50GB 旧 Linux 数据盘保持原样；Windows 显示 RAW 不等于空盘，不初始化、不格式化。
- WSL2 导入没有成功；误启用的组件已禁用并重启。
- COS 桶 `long-bot-01-1257219847` 保持私有。账号与桶所有者已确认相同；COSBrowser 列表异常并不能证明无权限，当前使用网页控制台上传/下载。

## 1. 安装 Windows 运行环境

部署包中的 `install-runtimes.ps1` 先比对 SHA256 并验证 Windows Authenticode 签名，再安装 Windows x64 Node.js 22.23.4 和 Python 3.12.10。不会启动 Bot，不会更改数据库或 `.env.qq`。

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File C:\migration-backup\windows-native-kit\install-runtimes.ps1
```

`ExecutionPolicy Bypass` 仅影响这一次脚本进程，不修改系统执行策略。安装成功后重开管理员 PowerShell。

## 2. 修复数据库恢复步骤

确认 Node、AstrBot 和任何数据库写入进程尚未启动。应用项目补丁后执行：

部署包的补丁可通过 `apply-project-patch.ps1` 应用：它先核对全部补丁与恢复的代码版本，再备份并覆盖匹配的源文件。如果发现服务器代码与本地基线不一致，会停止，不覆盖未知改动。它不包含 `.env.qq`、密钥或业务数据。

本次原始备份的插件布局已实际核对：根目录只有旧的 `astrabot_plugin_longtu_bridge`（`astra` 中多一个 `a`），其 `video_card.py` 是空文件，且缺少多个被 `main.py` 导入的模块。Compose 实际配置挂载的是 `astrbot_plugin_longtu_bridge`，这个正确目录没有进入原归档。因此原 `windows-native-kit` 增量补丁会报 `Missing restored source`；不是 PowerShell 工作目录错误，也不能只重命名旧目录。

改用基于实际归档生成的完整代码补丁 `windows-backend-patch.zip`。它补齐正确目录的全部 22 个 Bridge 源码/字体/素材文件，保留拼错名字的旧目录和 AstrBot 配置；其余已有后端文件仍严格校验旧版本哈希。生成器只从已跟踪的插件文件和原补丁清单取代码，不把备份数据打入补丁：

```sh
python3 scripts/windows/build-project-patch.py --backup /tmp/longtu-migration-20261028-181454.tar.gz --template .build/windows-native-kit --output /Users/lvyuning/Desktop/windows-backend-patch.zip
```

通过 COS 传入 Windows 并解压到 `C:\migration-backup` 后执行新包里的脚本：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File C:\migration-backup\windows-backend-patch\apply-project-patch.ps1
```

看到 `PROJECT PATCH OK` 后再恢复数据库。新包和本地归档已进行完整性/源文件基线校验，不等于服务器上已成功应用；以实际命令结果为准。

```powershell
py -3.12 C:\longtu-qq-bot\scripts\windows\restore_sqlite.py --source C:\sqlite-restore-temp\consistent-sqlite\data --target C:\longtu-qq-bot\data --backup-root C:\migration-backup\sqlite-before-native --services-stopped
```

脚本先对全部源数据库执行只读 `quick_check`，暂存并比对哈希，再按每个匹配的数据库隔离旧数据库及其 `-wal`、`-shm`、`-journal`，最后安装并校验新副本。旧文件保存在独立备份目录，拷贝失败时回滚。它不会全盘删除 `*-wal`，也不处理没有一致性副本的其他数据库或浏览器档案。恢复后的数据库仍需要启动服务并核对人格、记忆、图库数量。

## 3. 安装后端依赖并逐项验证

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File C:\longtu-qq-bot\scripts\windows\install-backend.ps1
```

Node 使用项目 lockfile。媒体 Provider 使用 `.venv-windows`，AstrBot 使用自己的 `.venv`，避免 FastAPI 等依赖冲突。Python pip 使用腾讯云镜像；浏览器使用服务器已安装的 Windows Edge。首次启动前确认 Edge 可打开。

还需要 Windows x64 FFmpeg（默认 `C:\tools\ffmpeg\bin\ffmpeg.exe`）和 Tesseract OCR（默认 `C:\Program Files\Tesseract-OCR\tesseract.exe`，须有 `chi_sim`、`eng` 语言数据）。本次均已安装并实测。Tesseract 安装器完成主程序、卸载注册和英语包后卡在联网下载 OSD；停止该下载，按 SHA256 校验后补齐官方 `tessdata_fast` 的中文和 OSD 文件，随后通过实际识别测试。安装包与语言文件保留在 `C:\migration-backup\media-native`。

群聊识图会按播放顺序拼接同一 GIF 的最多 6 帧，包含首帧、中间帧、尾帧和差异较大的画面。模型读取一张彩色图，OCR 单独读取竖排关键帧。原始上传、图库文件和发送动画保持不变。解码在独立线程中运行，单图最长 3 秒。超过 12 MiB、画布超过 4194304 像素、帧数超过 512 或累计画布超过 4800 万像素的动图可能只显示一帧，模型会收到相应提示。异常尺寸或损坏文件会单独跳过。

Windows 默认中英 OCR 可为动图额外启用日语。将 [Tesseract 官方 tessdata_fast 4.1.0 的 jpn.traineddata](https://raw.githubusercontent.com/tesseract-ocr/tessdata_fast/4.1.0/jpn.traineddata) 放到 Tesseract 安装目录下的 `tessdata`，配置了 `TESSDATA_PREFIX` 时使用该目录。文件 SHA256 为 `1f5de9236d2e85f5fdf4b3c500f2d4926f8d9449f28f5394472d9e8d83b91b4d`。用 `tesseract --list-langs` 确认后在下次启动时生效。缺少日语包时继续用原语言，静态图片的语言设置保持原样。

路径不同时复制 `.env.windows.example` 为 `.env.windows` 并修改。启动器把 FFmpeg/OCR 目录加入子进程 `Path`，并移除 Linux 的 `TZ`：Windows Python CRT 会将 `Asia/Shanghai` 错解为 POSIX 时区，曾导致日志比本地时间慢七小时。服务器系统时区已设为 `China Standard Time`，AstrBot 日志已复核为 `+0800`；Bridge 定时任务继续显式使用 `ZoneInfo("Asia/Shanghai")`。

在项目根目录分别启动两个窗口：

```powershell
node scripts/windows/run.mjs node
```

```powershell
node scripts/windows/run.mjs provider
```

核验 `http://127.0.0.1:8787/healthz` 和 `http://127.0.0.1:9001/healthz`。不要把这些端口开放到公网。三个网站的 Windows 浏览器状态保存在 `data/windows`；原 Linux profile 保留，跨平台 Cookie 加密可能不兼容，需要重新验证登录。

## 4. Windows QQ / NapCat 与 AstrBot

NapCat 官方 Windows Shell 文档：<https://napneko.github.io/guide/boot/Shell>（以页面 Windows 一键安装部分为准）。官方发布的 `NapCat.Shell.Windows.OneKey.zip` 解压后运行 `NapCatInstaller.exe`，安装器会下载 Windows QQ 与 NapCat，完成后通过生成目录里的 `napcat.bat` 启动并登录机器人账号。它可能还需联网下载组件；失败时保留报错再处理，不能将安装器下载完成视作 QQ 已安装。

已在本次服务器安装中遇到两个前置问题：

- 安装器直接退出，退出码 `-1073741515`（`0xC0000135`），且 `C:\Windows\System32\vcruntime140_1.dll` 不存在：补装微软官方 [Visual C++ x64 运行库](https://aka.ms/vs/17/release/vc_redist.x64.exe)。Node/Python 安装成功不代表这个运行库齐全；原 `install-runtimes.ps1` 没有包含它。
- `NapCat.Shell.zip` 解压报 `Unexpected end of archive`：本次下载只有 7,970,816 字节，官方 v4.18.41 完整包是 35,894,640 字节，SHA256 为 `6801f93e533846cea05f4f531874a0e84371ab2331c5585b57cd7e3b869cf96b`。安装器会复用同目录缓存，直接重跑会再次解压坏包。

可从官方 release 获取完整 Shell ZIP，通过私有 COS 传入 Windows，与 `scripts/windows/repair-napcat-download.ps1` 放在同一目录。退出旧安装器后执行：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File C:\migration-backup\napcat-fix\repair.ps1 -RunInstaller
```

交付用 `napcat-fix.zip` 内将该脚本命名为 `repair.ps1`。脚本先核对官方归档大小、SHA256 和原 OneKey 安装器版本，再暂存替换缓存、保留旧归档；不会删除已下载的 QQ 包、旧 Linux 文件或 Bot 数据。`-RunInstaller` 在原安装目录继续执行原安装器，不会启动 Bot。压缩包同时携带 Windows/Linux 的原生模块，日志中的 `linux.x64.node` 文件名不代表启用了 Linux 运行环境。

AstrBot 先确认备份中的部署版本及 `deploy` 目录结构，再选对应版本安装，避免未经核对直接升级。源码原生部署使用 `C:\AstrBot` 与独立 `.venv`，Windows 需确保 `tzdata` 可用。恢复原 AstrBot `data` 和 Bridge 插件，保留定时推送、群白名单与管理配置。在 `.env.windows` 写入 `ASTRBOT_ROOT=C:/AstrBot` 后：

```powershell
node scripts/windows/run.mjs astrbot
```

启动器为 Bridge 注入本机后端地址和同一个 API token，并把主动视频内部接口绑定到本机；不打印密钥。AstrBot 的 OneBot 反向 WebSocket 监听 `127.0.0.1:6199`，NapCat 的 WebSocket 客户端使用 `ws://127.0.0.1:6199/ws`，两端 token 一致。具体以恢复后的平台配置为准，保持原 platform ID，避免定时任务会话标识失配。

NapCat WebUI 的 Token 是管理页面密钥，与 QQ 登录分开。服务器桌面的 `NapCat Login` 快捷方式从本地配置读取 Token，打开 `/webui/web_login?token=...`；前端路由基路径为 `/webui/`，不能直接访问 `/web_login`。管理页登录后再进行 QQ 扫码。快捷方式脚本不把 Token 写死，也无需把密钥提交到仓库。

## 5. 计划任务与运行验收

需要实际确认：Windows QQ 登录设备、OneBot 双向通信、Bridge 接管无双回复、原人格与群记忆、图库与中文 OCR、搜索、抖音视频/动态图文交替解析、B 站/小红书、定时任务时间和目标。验证时仅做本机健康检查；群消息测试及推送按用户指定范围执行。

原生 QQ/浏览器有桌面会话要求。本次四个任务均使用 Administrator 的交互会话，不使用 SYSTEM 启动 QQ/Edge，不保存 Windows 登录密码。远程桌面断开与注销不同，注销会终止交互进程；重启后需登录 Administrator，不能将此描述为无人登录也会启动。需要保留桌面会话的运行方式下，后续仍须安排一次整机重启验收。

在部署用户的管理员 PowerShell 注册任务（会先备份已有定义，不会自动停止或启动组件）：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File C:\longtu-qq-bot\scripts\windows\install-tasks.ps1
```

| 任务 | 模式 | 本机接口 |
| --- | --- | --- |
| `Longtu-Backend` | `node` | 8787 |
| `Longtu-Provider` | `provider` | 9001 |
| `Longtu-AstrBot` | `astrbot` | 6185、6199、8790 |
| `Longtu-NapCat` | `napcat` | 6099 |

全部监听 `127.0.0.1`。任务以最高权限运行，失败后间隔一分钟重试，最多三次，没有默认三天运行时限，重复启动会被忽略。`task-run.ps1` 为每次启动分别保存 stdout/stderr 到 `data\windows\logs`；启动时清理该组件超过 14 天的旧日志，运行中的单个日志文件尚未做按大小轮转。

PowerShell 5.1 的进程对象需要在等待前保留原生 Handle，否则退出码可能丢失并被当成成功。启动器已处理这一点，Windows 回归脚本 `test\windows-task-runner.test.ps1` 验证 0/7 两种退出码及 stdout/stderr 分离，确保失败能传递给计划任务。

已确认旧手动启动进程全部退出后，才切换到任务启动，避免重复实例争抢端口或浏览器 profile。后续更新代码或 `.env.windows` 后，按组件重启任务并检查端口和健康接口；不要重跑数据恢复。更新 Bridge 时同步项目插件和 `C:\AstrBot\data\plugins\astrbot_plugin_longtu_bridge`。

```powershell
Get-ScheduledTask -TaskName 'Longtu-*' | Select-Object TaskName,State
Stop-ScheduledTask -TaskName Longtu-Backend
Start-ScheduledTask -TaskName Longtu-Backend
```

停止后应确认旧监听和子进程已退出，再执行启动。上述示例只重启后端；QQ 重新启动可能触发扫码，不应作为每次后端更新的固定步骤。

本地自动测试覆盖 Windows 配置保留、时区/工具路径、浏览器默认值、SQLite 日志隔离及 Provider 生命周期回归。Windows 上已验证内部 API 认证、Exa 实际检索、DeepSeek 实际响应、应用 OCR、视频编码及 Provider 解析；未主动向任何群或私聊发送测试消息。旧 Compose、原始 `.env.qq`、原 Linux browser profile 和归档全部保留，Windows 原生配置不自动写回 Linux。

## 6. 恢复远程维护通道

安装组件后，使用 `scripts/windows/enable-ssh.ps1` 初始化新的、尚未启动的 Windows SSH 服务。交付包 `ssh-setup.zip` 包含该脚本（命名为 `enable.ps1`）、部署公钥 `deploy-key.pub` 和 `SSH-SETUP.json`（脚本/公钥哈希、公钥指纹），不包含私钥。

```powershell
Set-Location C:\migration-backup\ssh-setup
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\enable.ps1
```

脚本在检查管理员权限、安装状态和包完整性后，备份 SSH 配置与授权文件，保留已有公钥，将管理员授权文件权限设为 SYSTEM 和 Administrators，限制 SSH 为 administrator 公钥认证，验证配置后启用 TCP 22 防火墙规则和 sshd 自启动。验证失败时恢复原配置；不会重启系统或触碰 Node、NapCat、Provider。默认的远程 shell 保持不变，部署时可显式调用 PowerShell。

### 本次启动失败的诊断记录（已修复）

2026-10-29 初期的服务器截图确认：服务使用 `C:\Windows\System32\OpenSSH\sshd.exe` 和 LocalSystem，系统事件先报告运行（7036）随后异常停止（7034），脚本随后回滚启动类型（7040）。OpenSSH 事件通道没有记录。使用默认配置、回环地址和 22222 端口进行前台调试能正常监听；22 端口未发现监听进程。`ssh` 目录的 SYSTEM/Administrators 完全控制、Authenticated Users 只读，以及 `logs` 目录仅 SYSTEM/Administrators 完全控制的 DACL 均没有展示异常。当时目录所有者、服务退出码和服务模式下的日志仍待确认；这些初期证据不足以直接认定目录权限是根因。

新版 `enable-ssh.ps1 -Diagnostics` 临时启用 `LOCAL0` / `DEBUG3` 文件日志。失败时先收集退出码、程序版本、目录与密钥文件的所有者/SDDL、22 端口及本次启动日志和事件，再执行原有回滚；报告只记录权限元数据，不读取私钥内容。每次尝试的报告在对应备份目录内，包目录另有 `ssh-diagnostic.txt` 便于 VNC 打开。如果成功，则切换为 `LOCAL0` / `INFO` 并重启复核；两次启动均要求服务持续运行五秒且自身进程持有 TCP 22 监听，避免瞬间运行被误报为成功。该分支不改变目录 ACL，不重装 OpenSSH，也不将前台调试当作常驻方案。

18:21 的完整报告补充了明确的主机密钥权限问题：Windows Server 2022 为 20348.5499，OpenSSH 文件版本 9.5.5.1 / 产品版本 9.5p2，服务退出码为 1067，没有新文件日志或应用程序崩溃事件。两个目录的所有者均为 Administrators，配置和管理员授权文件仅 SYSTEM/Administrators 完全控制；但三个私有主机密钥的所有者都是具体账号 `10_0_0_6\Administrator`，且还存在该账号的显式访问 ACE（SDDL 中的 LA）。[官方主机密钥要求](https://github.com/PowerShell/Win32-OpenSSH/wiki/Security-protection-of-various-files-in-Win32-OpenSSH#host-private-key-files) 是 SYSTEM 或 Administrators 组拥有，且不允许其他用户访问。这解释了为何同一密钥可能通过 Administrator 前台检查，却不符合 SYSTEM 服务的要求；是否是唯一启动故障，仍需实际修复后验证。

后续初始化会在 `ssh-keygen -A` 后保存全部标准私有主机密钥的原始安全描述符到独立备份里的 `host-key-permissions.json`，再将所有者和访问规则统一为 Administrators/SYSTEM。只修改 ACL，保留现有密钥内容、主机指纹和 `.pub` 文件；不读取或复制私钥内容。检测到重解析点会停止。后续初始化失败时恢复所保存的权限。已上传的旧诊断包没有这项修复，可先按截图中确认的账号手动修正，再执行原诊断包：

```powershell
cd C:\ProgramData\ssh
icacls ssh_host_*_key /setowner "*S-1-5-32-544"
icacls ssh_host_*_key /remove:g "10_0_0_6\Administrator"
cd C:\migration-backup\ssh-diag
powershell -NoProfile -ep Bypass -File .\enable.ps1 -Diagnostics
```

这组手动命令只适用于本次报告确认的三份标准主机密钥及已有的 SYSTEM/Administrators 完全控制权限。两条 `icacls` 均须显示三文件成功、零失败再继续；原所有者和完整 SDDL 已保存在先前独立诊断备份里。禁止将它直接套用于用户登录私钥或未经核实的其他目录。

生成包含新脚本和原部署公钥的独立诊断包（生成器拒绝非 `.pub` 文件及非 Ed25519 公钥内容）：

```sh
python3 scripts/windows/build-ssh-setup.py --public-key /Users/lvyuning/.ssh/id_ed25519_longtu_windows.pub --output /Users/lvyuning/Desktop/ssh-diag.zip
```

传入 Windows 的 `C:\migration-backup` 后，逐条执行：

```powershell
cd C:\migration-backup
Expand-Archive .\ssh-diag.zip .
cd ssh-diag
powershell -NoProfile -ep Bypass -File .\enable.ps1 -Diagnostics
```

若失败，打开 `notepad .\ssh-diagnostic.txt` 回传报告中的服务退出码、新 OpenSSH 日志和应用程序崩溃事件。若文件日志仍未生成，报告会明确标出，不能把前一次日志当成本次错误。本地的语法和打包校验不代替 Windows 服务执行验收。

用户需回传脚本末尾的服务器 ED25519 主机指纹；连接端先比对再保存新的主机密钥，不能因系统重装而直接跳过主机身份检查。连接端本次专用密钥路径为 `~/.ssh/id_ed25519_longtu_windows`，私钥只保留在本机，不打包、不上传 COS、不提交 Git。

本次修正主机私钥的所有者和 ACL 后，`enable.ps1 -Diagnostics` 已成功，服务稳定运行，正常 INFO 日志恢复，SSH 登录成功。确认的根因是主机私钥权限，不是端口占用或 `ssh` 目录 DACL。成功前的备份位于 `C:\migration-backup\ssh-before-native-298972b2785d4c1890a448d1cb0233b3`。

已核验的服务器 ED25519 指纹为 `SHA256:Rj/1/KUWJWj0kn96eX9MVDZ82YC7NMGwb+6gVjrtakI`，连接端使用独立 known-hosts 文件 `~/.ssh/known_hosts_longtu_windows`，保持严格主机检查。远程默认 shell 是 cmd，自动部署显式调用 PowerShell；长脚本先传文件，避免 cmd 长度限制。

北京时间 2026-11-22 恢复当前 Mac 的维护通道：Full Access 后 SSH 可达，主机指纹与上述记录一致。原 Windows 私钥不在本机，按用户要求新建专用 `~/.ssh/id_ed25519_longtu_windows`（私钥 0600），新公钥指纹 `SHA256:BW4qnUONKNlZwKADUI947XBaqUjFbqyibdi9Di7VtWw`。通过用户已登录的腾讯云 VNC 以键盘输入完成公钥追加，原授权备份为 `C:/ProgramData/ssh/administrators_authorized_keys.before-new-mac`，旧授权保留；未使用旧 Linux 密钥授权。已实测新密钥登录返回 `10_0_0_6\administrator`，SCP、部署和重启后验证均成功。VNC 快速输入会丢字符，`+` 还可能变为 `=`；操作需逐字慢速输入并检查后提交，不重复粘贴未核验长命令。

后续源码、依赖、环境配置同步与健康检查走 SSH；COS 继续用于备份。QQ 登录、WebSocket 及实际私聊/群聊图片和视频收发已验证。迁移剩余验收包括小红书登录、实际定时推送、长时间在线及整机重启后的恢复。不要据本机健康检查宣称这些项目已全部完成。

### 媒体并发与回复延迟（2026-11-02）

2026-12-19 更新。NapCat 未命中缓存时，每条分享在首次抓取前固定等待 2 秒，同一分享的多个链接共用一次等待。命中缓存、复用已开始的抓取和官方 QQ 请求均不等待。等待不占抓取名额，Bridge 收到结果直接发送。页面解析、下载、卡片处理与 QQ 上传保持原有超时和质量设置。Windows 可以在 `.env.windows` 设置 `QQ_MEDIA_START_DELAY_SECONDS=2`，Linux 在 `.env.qq` 设置。缺省为 2 秒，0 关闭，最大 10 秒。旧的 `QQ_MEDIA_START_DELAY_MIN_SECONDS` 和 `QQ_MEDIA_START_DELAY_MAX_SECONDS` 已停用，升级无需修改旧环境文件。以下保留 11 月部署记录。

普通聊天继续随机等待 15–45 秒。媒体未命中缓存时，后端每个请求独立随机等待 1–10 秒，再查询缓存或共用进行中的抓取；已有有效缓存直接返回。等待不占用并发名额。不同链接在名额范围内并发，先完成的先返回；同一链接由最先结束等待的请求启动抓取，后到的请求复用任务或完成后的缓存。成功结果先写入缓存，再清除进行中标记，避免两者之间的空档触发重复抓取。Bridge 收到媒体结果后直接发送，不再叠加普通聊天的延迟；下载、封面处理和 QQ 上传仍按实际耗时完成。

抖音、小红书各使用两个并发抓取名额，每个请求独占页面和响应数据；浏览器初始化仍加锁。排队预算 40 秒、解析预算 35 秒、页面关闭最多 2 秒，HTTP 客户端默认留 85 秒。Node 的 `QQ_MEDIA_MAX_CONCURRENT=2` 保持不变，并修复释放名额到队首时被新请求抢占的间隙。同一链接继续跨群合并解析，失败不缓存；不同链接有界并发；已有缓存不排队。

Windows 现有 `.env.qq` 的 `XHS_PROVIDER_TIMEOUT_SECONDS=20` 小于浏览器解析预算。部署时在实际加载的 `.env.windows` 覆盖为 `XHS_PROVIDER_TIMEOUT_SECONDS=85`，不覆盖人格、群记忆和缓存 TTL。Linux 的配置示例同步说明该预算；已有 Linux 部署使用浏览器 Provider 时也应检查这个显式配置。同步项目中的 Bridge 和 AstrBot 实际插件目录，重启 Backend、Provider、AstrBot；NapCat 与 OneBot Relay 保持运行。

排查依据：服务器媒体用量记录显示 2026-11-01 23:00 三群同一小红书链接共用解析后同时失败，约 22.4 秒；后来同一链接解析成功，缓存命中耗时 3–6 毫秒。原始失败日志未能完整取得，不能仅凭耗时断言该次失败的唯一原因。修复前单独重查原始链接成功（约 13 秒）；代码确认延迟只发生在后端返回之后，与客户端 20 秒预算不足是两个独立问题。

上轮并发修复验证：757 项 Node 测试与 85 项相关 Python 测试通过。线上使用三条真实分享（原失败的小红书链接和两条抖音链接）同时解析，额外加入两次相同链接请求：五个调用全部成功，只产生三次 Provider 调用，最多两个并发；整批约 26 秒。原链接缓存复查约 2 毫秒，没有新增 Provider 调用。另一个抽测的小红书来源跳转平台 `/404`，单独重查也失败，不计为并发成功样例。验证未向群或私聊发送测试消息，因此不代表实际 QQ 上传已做完整复测。

上轮并发修复备份位于 `C:\migration-backup\media-concurrency-20261102-102744`，包括目标文件哈希清单、九个目标文件原件及原 `.env.windows`。部署后 Backend/Provider 健康、Bridge 加载及 OneBot 重连通过，NapCat PID 保持不变。项目中的旧 Bridge 副本也已与 AstrBot 实际插件目录同步。

媒体打散配置为 `QQ_MEDIA_START_DELAY_MIN_SECONDS=1`、`QQ_MEDIA_START_DELAY_MAX_SECONDS=10`，通过 Windows 实际加载的 `.env.windows` 同步；Linux 在 `.env.qq` 配置。最大等待硬上限 10 秒，MAX=0 可以关闭媒体打散。只有未命中缓存才抽取等待时间，过期或身份校验失败的缓存视为未命中。此次行为调整只需重启 Backend。

本轮媒体打散调整通过全部 761 项 Node 测试与语法检查。服务器使用实际生效的环境配置对同一真实抖音分享发起三个并发解析请求，抽到 3607、1213、4871 毫秒；1213 毫秒的请求先启动抓取，另外两次共用任务，只调用一次 Provider，三个请求均取得同一可播放结果。随后缓存请求约 4 毫秒返回，没有新的随机等待或 Provider 调用。验证限于解析和缓存，不向 QQ 发送测试消息。仅重启 Backend，其他服务进程保持不变；回滚备份为 `C:\migration-backup\media-jitter-20261102-112900`，含两份源文件及原 `.env.windows`。

### 群友复读立即发送（2026-11-03）

2026-12-15 更新：复读已移出群内模型队列，NapCat 改为固定等待 2 秒，原模型回复继续输出；下文记录的是旧版部署。

Bridge 对 `repeat-reply` 跳过发送前的随机等待，群友「+1」复读命中后立即发送；普通聊天仍按原配置打散，每轮复读仍只跟一次。项目插件与 AstrBot 实际插件目录中的 `main.py`、`_conf_schema.json` 已同步，替换前后均校验 SHA-256。备份和部署清单位于 `C:\migration-backup\repeat-no-delay-20261103-150216`。

本地 4 项延迟测试与 7 项复读相关测试通过；Windows Python 3.12 以 `-X utf8` 运行部署包内的 4 项延迟测试通过。仅重启 AstrBot，日志确认 Bridge 加载、OneBot 重连成功，三个监听端口恢复，Backend 健康检查通过；NapCat、Backend、Provider 的监听进程 PID 保持不变。未向群或私聊发送测试消息。

### 无引用艾特回看群聊（2026-11-03）

无引用的明确 @（包括纯 @）会在回复前读取同群近期消息；对承接问法补充最近图片，并向模型标明来源。详细范围见 [QQ 部署文档](QQ_DEPLOYMENT.md)。本机 NapCat 的 `get_group_msg_history` 必须传入 `message_seq=触发消息的 OneBot message_id`；省略或传 0 会返回“消息不存在”。已用近期实收消息完成只读实测，成功返回含文字、时间及图片组件的历史；迁移前的旧消息 ID 不一定仍可被 NapCat 定位，查询失败时回退到已有语境。

本地相关 305 项 Node 测试、17 项 Python 测试通过；最后一次图片选择调整后，22 项定向 Node 回归通过。服务器 Python 3.12 上 7 项回看测试通过，并用实际部署的 Node 模块与模拟模型验证纯 @ 能接收多人讨论；测试未向 QQ 发送消息。已同步 4 个 Node 文件及项目、AstrBot 两份 Bridge 模块，共 8 个目标文件；逐一核对哈希后重启 Backend 和 AstrBot，健康检查、Bridge 监听及 OneBot 重连通过。NapCat 和 Provider 进程保持运行。备份和部署结果清单位于 `C:\migration-backup\group-context-20261103-154039`。

### 浏览器负载与找片验收

Windows 双核服务器的抓取服务每次只准一个任务重载网页。找片、普通分享与实时查询、主动回复、学习、日报依次排队。在途群回复、已开始的媒体发送和学习播放不会被抢占。Windows 每两秒读一次系统 CPU，连续三次达到 85% 时，新后台页面暂缓启动，回落后继续，仍受各请求的超时限制。网页播放在播放器挂载后释放加载名额。站内 API、公开 HTML、媒体下载不持有这个名额。普通搜索跳过图片、字体和媒体，截图比对、原图 OCR、播放、音频、报告仍按需加载。

未限定平台时，B 站、抖音、小红书同时提交检索。B 站先用站内 API，浏览器回退共用有限的加载名额。普通找片在核对并解析出视频后撤销剩余任务。最先命中的作品解析失败时继续核对尚未完成的站点，最终仍失败时保留已核实的来源。原作和按画面搜索仍等待多站证据。共享检索只在最后一位使用者退出后取消。卡片缺少定位链接时，先匿名查询站内候选和详情，失败再启动匿名浏览器，最后由模型再次核验标题、作者和封面。

媒体有效期 10 分钟，公开站内来源提示保存 30 分钟。每次复用前由模型核对当前请求。普通候选缓存 5 分钟，视觉候选 90 秒，真实空结果 30 秒，登录或验证受阻冷却 90 秒。截图、明确原作和换片等请求不会复用旧来源。模型明确要求刷新时绕过旧来源和候选。

只在服务器本机查看 `GET http://127.0.0.1:9001/login-status`。抖音没有打开登录页且没有待处理验证时返回 `unknown`，这不能证明掉线。只有明确登录弹窗才返回 `login_required`。搜索遇到可见验证时显示 `challenge`，最多保留一个 Edge 标签页 180 秒供管理员处理。处理后重新发起搜索。90 秒冷却期内，如果 Provider 确认浏览器就绪、没有待处理验证页、也没有登录提示，客户端会允许提前再试。原请求不会自动续跑。管理员主动打开的登录页会在 5 分钟后关闭。不要把登录截图、调试端口和抓取接口暴露到公网。

查延迟时按顺序核对 Node 的 `QQ 视频检索` 日志、Provider 的 `Browser` 和 `Video page/results`、Node 的 `download_ms` 以及 Bridge 的视频发送 `duration_ms` 和 QQ 回执。排队和下载可能重叠，不能简单相加。验证前后比对 OneBot 的在线采样和 6199 的连接端点，单个健康探测超时不能作为账号掉线的证据。
