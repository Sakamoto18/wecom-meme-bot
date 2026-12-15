# Video share cards

Source identity belongs to the video author. QQ sender data must never replace
the author or avatar. Bilibili displays the original description below the cover;
Xiaohongshu displays source topics there. An absent description/topic list leaves
the footer blank. The renderer measures text before allocating the canvas.

Official wordmarks and their provenance are in
astrbot_plugin_longtu_bridge/assets/logos/README.md. They are loaded locally;
card generation does not request a favicon or use a screenshot.

## 字符渲染对照（本地原型）

![简介图字符渲染对照：左侧为本机现有实现，右侧为浏览器排版样图](images/card-render-comparison.png)

人工构造的抖音卡片样例，2026-12-15 在 macOS 上生成。左侧使用现有 Pillow 实现，右侧使用浏览器排版与系统字体回退，未加载仓库字体或下载字体。对比花体昵称、特殊符号和生僻字；这是待评审原型，尚未上线，Windows/Linux 和私用区字符兼容性仍待验证。

## Production paths

The live Xiaohongshu provider is the host service on port 9000:

- systemd: spider-xhs-provider.service
- live helper: /opt/Spider_XHS/page_content.py
- repository source: services/spider-xhs/page_content.py

Deploying only qq-bot or the optional spider-xhs Docker service does not update
that helper. The original helper discarded note.user, causing all downstream
author parsing attempts to receive no author fields. It now retains author,
avatarUrl and tags along with the existing media data.

The Node service runs from /opt/longtu-qq-bot and is rebuilt via its qq-bot Compose
service. The AstrBot plugin is mounted from that directory's
astrbot_plugin_longtu_bridge folder. Deploy main.py, video_card.py and assets/logos
together. Restart AstrBot after all files are present; do not recreate NapCat.

## Verification

- npm test
- python3 -m unittest discover -s test -p 'test_*py'
- scripts/verify-video-card.py invokes the deployed Bridge method directly with
  live resolver JSON, fetches actual cover/avatar images, and writes a PNG.
- Inspect both platforms' PNGs, then check the test group's OneBot image message
  IDs. A generated log or successful file copy alone does not validate contents.

Media cache validity depends on the media TTL, not optional card metadata.
Repeated shares across groups continue to reuse the resolved video/gallery.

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
