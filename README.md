# Suno 音频工具

Windows x64 便携版。可在一个窗口保存自己的 Suno 作品与授权音频，也可打开音乐平台的官方下载入口。

## 快速开始

1. 在 [GitHub Releases](https://github.com/jack242-vf/suno-free-grabber/releases) 下载 `suno-free-grabber-v1.1.4-windows-x64.zip`，完整解压到有写权限的文件夹。
2. 双击 `启动.cmd`。程序会在本机启动，并打开 Edge、Chrome 或 Chromium。也可以在浏览器打开启动窗口显示的完整地址。
3. 在「Suno」粘贴自己的作品链接（歌曲页、分享短链或歌曲 ID），选择「MP3」或「原始音频」后开始下载。成品位于同一文件夹的 `downloads/`。Suno 歌曲默认转成 MP3。
4. 音频直链页签可保存你有权保存的 HTTP(S) 文件地址；QQ 音乐和网易云音乐的分享链接会打开相应官网。下载选项以对应平台给你的账号显示的内容为准。关闭启动时出现的控制台即可停止本地程序。

| 输入 | 处理方式 |
| --- | --- |
| Suno 歌曲页、分享短链或歌曲 ID | 下载音频，默认转成 MP3；`--source` 保留原始 M4A 封装。请仅保存自己创作或已获授权的作品。 |
| QQ 音乐、网易云音乐分享页 | 打开官方页面并在对应客户端查看下载选项。 |
| 授权的 HTTP(S) 音频文件地址 | 保存原始 MP3、M4A、WAV、FLAC 或 OGG，也可输出 MP3。 |

Suno 下载需要能访问 suno.com。网络需要代理时，命令行可用 `--proxy http://127.0.0.1:7890` 显式指定；不指定时会读取系统代理并实测连通性。

[Suno 官方下载说明](https://help.suno.com/en/articles/2409921)

## 保存与迁移

- 单个输入音频和 MP3 输出都以 100 MiB 为上限。程序校验公网地址和每次重定向，HTTPS 下载保持 HTTPS。
- 同名文件依次编号，例如 `歌曲 (2).mp3`。界面里的「打开所在文件夹」对应当前下载任务。
- 程序只在本机回环地址启动。每次启动会生成新的会话地址，从控制台复制时应保留完整地址。
- 迁移到其他盘符或电脑时，先关闭工具，再复制整个便携目录。已有音频在 `downloads/` 中。运行包内已经包含 Node.js 和 FFmpeg。
- 如需指定自定义浏览器，设置环境变量 `SUNO_BROWSER`。FFmpeg 路径可通过 `SUNO_FFMPEG` 或 `app/config.json` 配置。配置中的相对路径以程序目录为准。

## 命令行与源码

源码需要 Node.js 22 或更新版本。可以运行 `npm start` 启动，`npm run check` 检查语法，`npm test` 运行回归测试。项目使用 Node.js 内置模块。

便携包自检、下载 Suno 作品和处理授权直链的示例：

```powershell
.\runtime\node.exe .\suno-free-grabber.mjs --doctor
.\runtime\node.exe .\suno-free-grabber.mjs 'https://suno.com/s/你的分享码' --proxy http://127.0.0.1:7890
.\runtime\node.exe .\suno-free-grabber.mjs 'https://example.com/audio/recording.wav' --mp3
.\runtime\node.exe .\suno-free-grabber.mjs --file '.\已授权的本地音频.wav' --mp3 -o '.\downloads\歌曲.mp3'
```

`--doctor` 检查 Node.js、浏览器和 FFmpeg 路径。Suno 歌曲默认输出 MP3，加 `--source` 保留原始 M4A 封装；网络需要代理时用 `--proxy` 指定。将示例网址换成自己的作品或有权下载的实际音频地址。若网络工具把公网域名解析为 Fake-IP，直链校验会拒绝该地址，可以通过官方入口取得文件，再用 `--file` 在本地转码。

## 随包组件

- **Node.js 24.22.3 x64**。核对了发行 ZIP 和可执行文件的上游 SHA-256。许可证位于 `runtime/Node-LICENSE.txt`。[Node.js 官方发行页](https://nodejs.org/en/blog/release/v24.22.3/)
- **FFmpeg 9.1 Essentials x64**。运行包附带 Gyan 发行包内的许可证与构建说明，位于 `runtime/FFmpeg-LICENSE.txt` 和 `runtime/FFmpeg-README.txt`。[Gyan 构建及校验值](https://www.gyan.dev/ffmpeg/builds/) · [对应 FFmpeg 源码](https://github.com/FFmpeg/FFmpeg/commit/74e4393595)

如需从源码重打便携包，把上述版本的两个可执行文件和随附许可证放入 `runtime/`。Node.js 发行包中的 `LICENSE` 保存为 `Node-LICENSE.txt`，FFmpeg 发行包中的 `LICENSE` 与 `README.txt` 保存为 `FFmpeg-LICENSE.txt` 与 `FFmpeg-README.txt`。在 Windows PowerShell 运行 `./scripts/package-win.ps1`，脚本会校验组件并在 `release/` 生成实际 ZIP 和 SHA-256 文件。

## 许可证

[MIT](LICENSE) © 2026 张毅 (jack242-vf)

本项目仅用于保存自己创作或已获授权的音频。使用者应自行遵守各音乐平台的服务条款。
