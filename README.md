# suno免费端抓取器

用于把自己的 Suno 歌曲保存为本地音频。

## 使用

1. 从 [GitHub Releases](https://github.com/jack242-vf/suno-free-grabber/releases/latest) 下载 Windows x64 便携 ZIP，完整解压后双击 `启动.cmd`。
2. 在打开的窗口粘贴歌曲链接，选择 MP3 或原始 m4a，再点「开始下载」。
3. 在同一文件夹的 `downloads` 里找音频。关闭启动时出现的控制台可停止本地服务。

包内包含 Node.js 和 FFmpeg，可以直接使用 MP3 转码。电脑需要有 Edge、Chrome 或 Chromium，并能联网访问 Suno。程序使用独立的临时浏览器配置。

## 搬到其他电脑或 U 盘

复制整个 `suno-free-grabber` 文件夹，然后在新位置双击 `启动.cmd`。选择可写的目录，以便程序创建 `downloads` 和保存音频。`app/config.json` 是转码配置，默认自动使用包内工具。若把其中的 `ffmpeg` 字段改成相对路径，路径以便携包根目录为准。

软件会自动查找目标电脑上的浏览器。如果浏览器装在自定义目录，可通过环境变量 `SUNO_BROWSER` 指定可执行文件。如果已有解压版 Chromium，也可把完整的浏览器目录内容放到 `runtime/browser`，使可执行文件位于 `runtime/browser/chrome.exe`。

## 命令行

在便携包目录打开 PowerShell，可指定输出文件或查看自检结果。

```powershell
.\runtime\node.exe .\suno-free-grabber.mjs --doctor
.\runtime\node.exe .\suno-free-grabber.mjs 'https://suno.com/s/你的歌曲分享码' -o '.\downloads\我的歌曲.mp3'
```

## 从源码运行

需要 Node.js 22 或以上版本，以及 Edge、Chrome 或 Chromium。FFmpeg 用于 MP3 转码，可设置 `SUNO_FFMPEG` 或将它放在 PATH 上。在仓库根目录运行 `npm start` 打开界面，运行 `npm run check` 检查源码语法。项目只使用 Node.js 内置模块。

## 随包组件

- Node.js 24.19.0 x64。许可证位于 `runtime/Node-LICENSE.txt`。[Node.js 发布页与校验值](https://nodejs.org/en/blog/release/v24.19.0/)
- FFmpeg 9.0.2 Essentials x64。许可证和构建说明位于 `runtime/FFmpeg-LICENSE.txt` 与 `runtime/FFmpeg-README.txt`。[Gyan 构建包](https://www.gyan.dev/ffmpeg/builds/) · [对应的 FFmpeg 源码](https://github.com/FFmpeg/FFmpeg/tree/946fcce07b)
