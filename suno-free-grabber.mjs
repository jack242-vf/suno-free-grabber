#!/usr/bin/env node
import path from 'node:path';
import process from 'node:process';
import { parseArgs } from 'node:util';
import { resolveBrowser, resolveFfmpeg } from './app/paths.mjs';
import { classifySource } from './app/sources.mjs';
import { saveAudio } from './app/save-audio.mjs';
import { grabSunoAudio } from './app/suno-audio.mjs';

const help = [
  '用法：node suno-free-grabber.mjs <Suno 链接|授权音频直链> [-o 路径] [选项]',
  '',
  '  Suno 歌曲链接、/s/ 短链或歌曲 ID 会下载音频，默认输出 MP3。',
  '  音频直链保存原文件，也可用 --mp3 转码。',
  '',
  '  -o, --out <path>   输出文件；.mp3 结尾会转码',
  '      --file <path>  转换本机已有的音频文件',
  '      --mp3          输出 MP3',
  '      --source       Suno 歌曲保留原始封装（M4A），不转码',
  '      --keep-source  转 MP3 时保留原始文件',
  '      --proxy <url>  Suno 下载使用的代理，如 http://127.0.0.1:7890（默认读系统代理并实测）',
  '      --browser <exe> 指定浏览器',
  '      --ffmpeg <exe> 指定 ffmpeg',
  '      --timeout <秒> 默认 120，最大 600',
  '  -v, --verbose       打印分片进度',
  '      --json          JSON 输出',
  '      --doctor        检查环境',
  '  -h, --help          帮助',
].join('\n');

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      out: { type: 'string', short: 'o' },
      file: { type: 'string' },
      mp3: { type: 'boolean' },
      source: { type: 'boolean' },
      'keep-source': { type: 'boolean' },
      proxy: { type: 'string' },
      browser: { type: 'string' },
      port: { type: 'string' },
      attach: { type: 'string' },
      ffmpeg: { type: 'string' },
      timeout: { type: 'string' },
      verbose: { type: 'boolean', short: 'v' },
      json: { type: 'boolean' },
      doctor: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  const ffmpeg = values.ffmpeg || resolveFfmpeg();
  if (values.doctor) {
    console.log(JSON.stringify({ node: process.version, ffmpeg, browser: resolveBrowser() }, null, 2));
    return;
  }
  const localFile = Boolean(values.file);
  if (values.help || positionals.length !== (localFile ? 0 : 1)) {
    console.log(help);
    if (!values.help) process.exitCode = 2;
    return;
  }
  const input = localFile ? null : classifySource(positionals[0]);
  if (!localFile && !input) throw new Error('请输入有效的 HTTP(S) 音频地址或 Suno 歌曲链接');
  if (input && input.kind === 'platform') throw new Error(input.message + ' ' + input.url);

  const seconds = values.timeout === undefined ? 120 : Number(values.timeout);
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 600) {
    throw new Error('--timeout 需要大于 0 且不超过 600 秒');
  }

  // Suno 歌曲：无头浏览器取分片，默认转成 MP3（M4A 里装的是 Opus，不少播放器不认）
  if (input?.kind === 'suno') {
    const result = await grabSunoAudio(input, {
      out: values.out || null,
      mp3: values.mp3 || !values.source,
      keepSource: values['keep-source'],
      proxy: values.proxy || null,
      browser: values.browser || null,
      port: values.port === undefined ? null : Number(values.port),
      attach: values.attach === undefined ? null : Number(values.attach),
      ffmpeg: ffmpeg || null,
      timeout: seconds,
      json: Boolean(values.json),
      verbose: Boolean(values.verbose),
      directory: process.cwd(),
    });
    console.log(values.json ? JSON.stringify({ ok: true, ...result }) : result.file);
    return;
  }

  const result = await saveAudio(localFile ? values.file : input.url, {
    output: values.out, format: values.mp3 ? 'mp3' : 'original', ffmpeg,
    keepSource: values['keep-source'], timeoutSeconds: seconds, localFile,
    log: values.verbose ? line => console.error(line) : undefined,
  });
  console.log(values.json ? JSON.stringify(result) : result.file);
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
