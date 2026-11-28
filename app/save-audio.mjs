import path from 'node:path';
import { constants } from 'node:fs';
import { copyFile, mkdir, mkdtemp, realpath, rename, rm, stat } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { copyLocalAudio, downloadDirectAudio, MAX_AUDIO_BYTES } from './direct-audio.mjs';

const run = promisify(execFile);

function normalizedName(input, localFile) {
  let basename = localFile ? path.basename(input) : new URL(input).pathname.split('/').at(-1) || 'audio';
  if (!localFile) {
    try { basename = decodeURIComponent(basename); } catch {}
  }
  const base = basename.replace(/[<>:"/\\|?*\x00-\x1f]/g, '-').replace(/\.[a-z0-9]{2,6}$/i, '')
    .trim().replace(/[. ]+$/, '').slice(0, 80) || 'audio';
  // Windows device names are reserved even with an extension.
  return /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(base) ? 'audio-' + base : base;
}

export async function saveWithoutOverwrite(source, destination) {
  const { dir, name, ext } = path.parse(destination);
  for (let index = 1; index < 1000; index++) {
    const target = index === 1 ? destination : path.join(dir, name + ' (' + index + ')' + ext);
    try {
      await copyFile(source, target, constants.COPYFILE_EXCL);
      return target;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
  throw new Error('同名文件太多，请选择其他文件名');
}

async function convertToMp3(ffmpeg, input, output) {
  try {
    await run(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-n',
      '-protocol_whitelist', 'file,pipe', '-i', input, '-map', '0:a:0', '-vn',
      '-c:a', 'libmp3lame', '-q:a', '2', '-fs', String(MAX_AUDIO_BYTES), output],
    { timeout: 120_000, windowsHide: true, maxBuffer: 128 * 1024 });
  } catch (error) {
    if (error.killed) throw new Error('MP3 转码超时');
    throw new Error('MP3 转码失败，请检查源音频与 FFmpeg');
  }
  const { size } = await stat(output);
  if (size < 1 || size >= MAX_AUDIO_BYTES) throw new Error('MP3 转码结果为空或超过体积上限');
}

export async function saveAudio(input, {
  directory = process.cwd(), output = null, format = 'original', ffmpeg = null,
  keepSource = false, timeoutSeconds = 120, log = () => {}, localFile = false,
} = {}) {
  const asMp3 = format === 'mp3' || (output && /\.mp3$/i.test(output));
  if (asMp3 && !ffmpeg) throw new Error('未找到 FFmpeg，无法转成 MP3');
  const started = Date.now();
  const requested = output ? path.resolve(directory, output) : null;
  const parent = requested ? path.dirname(requested) : directory;
  await mkdir(parent, { recursive: true });
  const local = await realpath(parent);
  const temp = await mkdtemp(path.join(local, '.suno-audio-'));
  try {
    const raw = path.join(temp, 'source.partial');
    let last = -512 * 1024;
    const prepare = localFile ? copyLocalAudio : downloadDirectAudio;
    const result = await prepare(localFile ? path.resolve(directory, input) : input, raw, {
      timeoutSeconds,
      onProgress(bytes, total) {
        if (bytes - last < 512 * 1024 && bytes !== total) return;
        last = bytes;
        log('文件进度 ' + bytes + '/' + (total ?? 0));
      },
    });
    const origin = path.join(temp, 'source.' + result.extension);
    await rename(raw, origin);
    let ready = origin;
    const name = requested ? path.parse(requested).name : normalizedName(input, localFile);
    const extension = asMp3 ? 'mp3' : result.extension;
    if (asMp3 && result.extension !== 'mp3') {
      log('正在转码 MP3');
      ready = path.join(temp, 'encoded.mp3');
      await convertToMp3(ffmpeg, origin, ready);
    }
    const file = await saveWithoutOverwrite(ready, path.join(local, name + '.' + extension));
    const outputBytes = (await stat(file)).size;
    const sourceFile = keepSource && ready !== origin
      ? await saveWithoutOverwrite(origin, path.join(local, name + '.' + result.extension)) : null;
    return { ok: true, file, outputBytes, bytes: result.bytes, sha256: result.sha256, sourceFile, elapsedMs: Date.now() - started };
  } finally {
    if (path.dirname(temp) === local && path.basename(temp).startsWith('.suno-audio-')) {
      await rm(temp, { recursive: true, force: true, maxRetries: 2 }).catch(() => {});
    }
  }
}
