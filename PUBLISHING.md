# 构建与测试

源文件按职责放在 `src/` 下。请修改源文件，再生成发布文件。项目无需 npm 安装。

## 构建

在项目根目录运行下列命令。需要 Python 3、curl 和 Node.js 22。

```sh
python3 build.py
python3 build.py --check
node --check bilibili-download.user.js
unzip -p bilibili-download.zip | node --check
node --test tests/*.test.cjs
```

构建程序从 `src/header.js` 中读取版本固定的依赖地址和摘要，首次构建下载并校验，之后读取 `.cache/`。只需要轻量版时可以运行 `python3 build.py --script-only`。更新媒体库时同步检查上游分发文件、许可和摘要。

- `bilibili-download.user.js` 是带校验的 @require 版，保留未压缩的自有源码。
- `bilibili-download.zip` 内只有一份独立脚本，内嵌相同的已校验媒体库，不依赖安装时的网络。两种版本共用脚本名和命名空间。

## Chrome 离线测试

准备桌面 Google Chrome、Python Playwright、带 libx264 和 AAC 的 FFmpeg 与 ffprobe。先完成构建。

```sh
python3 -m venv .venv
. .venv/bin/activate
python3 -m pip install playwright
python3 tests/smoke.py --screenshots
python3 tests/smoke.py --light
```

Chrome 在临时环境中运行，所有测试站点请求由本地夹具响应。FFmpeg 只用于生成彩色测试画面和固定频率测试音。测试替代文件选择对话框，实际写入浏览器的 OPFS 文件，再检查成品的轨道、起点、时长及每个压缩包的哈希。还检查封面、取消写入、跨分 P 任务、迟到响应、工具栏重建和限流提示。临时环境关闭后删除测试媒体。

## 实站验收

发布前用实际油猴安装候选脚本，在获准下载的投稿上验证登录与未登录的清晰度差异、分 P 切换、大文件保存与播放、取消和重试。检查登录时不显示不可用画质。请勿记录 Cookie、带鉴权参数的下载地址或个人账号信息。

如发布到 Greasy Fork，使用轻量版，核对外部依赖、脚本版本与平台规则。离线压缩包仅作本地安装用途。
