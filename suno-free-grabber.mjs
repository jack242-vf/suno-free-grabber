#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { resolveBrowser, resolveFfmpeg } from './app/paths.mjs';
import { classifySource } from './app/sources.mjs';
import { saveAudio } from './app/save-audio.mjs';

const help = '用法：node suno-free-grabber.mjs <授权音频直链或 --file 本地文件> [-o 路径] [--mp3] [--keep-source] [--timeout 秒] [--json] [--doctor]';

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      out: { type: 'string', short: 'o' },
      file: { type: 'string' },
      mp3: { type: 'boolean' },
      'keep-source': { type: 'boolean' },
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
  const source = localFile ? null : classifySource(positionals[0]);
  if (!localFile && !source) throw new Error('请输入有效的 HTTP(S) 音频地址');
  if (source && source.kind !== 'direct') throw new Error(source.message + ' ' + source.url);
  const seconds = values.timeout === undefined ? 120 : Number(values.timeout);
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 600) throw new Error('--timeout 需要大于 0 且不超过 600 秒');
  const result = await saveAudio(localFile ? values.file : source.url, {
    output: values.out, format: values.mp3 ? 'mp3' : 'original', ffmpeg,
    keepSource: values['keep-source'], timeoutSeconds: seconds, localFile,
    log: values.verbose ? line => console.error(line) : undefined,
  });
  console.log(values.json ? JSON.stringify(result) : result.file);
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
