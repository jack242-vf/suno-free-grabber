import { createHash } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { open, unlink } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP } from 'node:net';
import { isPlatformMediaHost } from './sources.mjs';

export const MAX_AUDIO_BYTES = 100 * 1024 * 1024;
const redirectCodes = new Set([301, 302, 303, 307, 308]);
const maxRedirects = 5;
const blocked = new BlockList();
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');

for (const [address, mask] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) blocked.addSubnet(address, mask);
for (const [address, mask] of [
  ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20],
]) blocked.addSubnet(address, mask, 'ipv6');

export function isPublicAddress(address) {
  const family = isIP(address);
  if (family === 4) return !blocked.check(address);
  return family === 6 && !address.includes('%') &&
    globalV6.check(address, 'ipv6') && !blocked.check(address, 'ipv6');
}

function withAbort(operation, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    operation.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

export async function resolveDirectTarget(input, lookupHost = lookup, signal = AbortSignal.timeout(10_000)) {
  signal.throwIfAborted();
  let url;
  try { url = new URL(input); } catch { throw new Error('请输入有效的 HTTP(S) 音频地址'); }
  if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password) {
    throw new Error('音频地址必须使用 HTTP(S)，且不能嵌入用户名或密码');
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (isPlatformMediaHost(hostname)) throw new Error('请通过对应平台的官方下载入口保存这首歌');
  const literal = isIP(hostname);
  const records = literal ? [{ address: hostname, family: literal }]
    : await withAbort(lookupHost(hostname, { all: true, order: 'ipv4first' }), signal);
  if (!records.length || records.some(record => record.family !== isIP(record.address) || !isPublicAddress(record.address))) {
    throw new Error('音频地址必须指向公网，内网及保留地址无法用于下载');
  }
  return { url, ...records[0] };
}

function requestPinned({ url, address, family }, signal) {
  const transport = url.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const request = transport.get(url, {
      agent: false,
      autoSelectFamily: false,
      family,
      lookup: (_hostname, options, callback) => {
        if (options?.all) callback(null, [{ address, family }]);
        else callback(null, address, family);
      },
      signal,
      headers: {
        'accept-encoding': 'identity',
        accept: 'audio/*, application/octet-stream;q=0.8',
        'user-agent': 'Suno-Audio-Tool/1.1.3',
      },
    }, resolve);
    request.once('error', reject);
  });
}

function audioExtension(prefix) {
  const magic = prefix.toString('ascii', 0, 4);
  if (magic === 'fLaC') return 'flac';
  if (magic === 'OggS') return 'ogg';
  if ((magic === 'RIFF' || magic === 'RF64') && prefix.toString('ascii', 8, 12) === 'WAVE') return 'wav';
  if (prefix.toString('ascii', 4, 8) === 'ftyp') return 'm4a';
  if (prefix.toString('ascii', 0, 3) === 'ID3' ||
      (prefix[0] === 0xff && (prefix[1] & 0xe0) === 0xe0 &&
        (prefix[1] & 0x06) !== 0 && (prefix[1] & 0x18) !== 0x08)) return 'mp3';
  return null;
}

async function getResponse(url, signal, lookupHost, request) {
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const target = await resolveDirectTarget(url, lookupHost, signal);
    const response = await request(target, signal);
    if (!redirectCodes.has(response.statusCode)) return response;
    const location = response.headers.location;
    response.destroy();
    if (!location || hop === maxRedirects) throw new Error('音频地址的重定向不可用或次数过多');
    const next = new URL(location, target.url);
    if (target.url.protocol === 'https:' && next.protocol !== 'https:') throw new Error('HTTPS 音频地址不能跳转到非 HTTPS 下载');
    url = next;
  }
}

function audioSize(response, limit) {
  const status = response.statusCode;
  if (status === 401 || status === 403) throw new Error('音频地址需要下载授权（HTTP ' + status + '）');
  if (status !== 200) throw new Error('音频下载返回 HTTP ' + status);
  const encoding = response.headers['content-encoding'];
  if (encoding && encoding.toLowerCase() !== 'identity') throw new Error('服务器返回了不支持的传输编码');
  const mime = (response.headers['content-type'] || '').split(';', 1)[0].trim().toLowerCase();
  if (mime && !mime.startsWith('audio/') &&
      !['application/octet-stream', 'binary/octet-stream', 'application/ogg', 'application/mp4'].includes(mime)) {
    throw new Error('链接指向网页或其他内容，请粘贴可直接下载的音频文件地址');
  }
  const length = response.headers['content-length'];
  if (length === undefined) return null;
  if (!/^\d+$/.test(length) || Number(length) < 1) throw new Error('服务器返回的音频大小无效');
  if (Number(length) > limit) throw new Error('音频超过下载体积上限');
  return Number(length);
}

async function writeAudio(stream, destination, { signal, limit, onProgress, size }) {
  const hash = createHash('sha256');
  let bytes = 0;
  let prefix = Buffer.alloc(0);
  let extension;
  let file;
  try {
    file = await open(destination, 'wx');
    for await (const value of stream) {
      signal.throwIfAborted();
      bytes += value.length;
      if (bytes > limit) throw new Error('音频超过下载体积上限');
      let chunk = Buffer.from(value);
      if (!extension) {
        if (prefix.length) chunk = Buffer.concat([prefix, chunk]);
        if (chunk.length < 12) { prefix = chunk; continue; }
        extension = audioExtension(chunk);
        if (!extension) throw new Error('音频格式无法识别，支持 MP3、M4A、WAV、FLAC 和 OGG');
      }
      await file.writeFile(chunk);
      hash.update(chunk);
      onProgress(bytes, size);
    }
    if (!extension || (size !== null && bytes !== size)) throw new Error('音频文件为空或内容不完整');
    await file.close();
    return { extension, bytes, sha256: hash.digest('hex') };
  } catch (error) {
    if (file) {
      await file.close().catch(() => {});
      await unlink(destination).catch(() => {});
    }
    throw error;
  }
}

export async function downloadDirectAudio(url, destination, {
  timeoutSeconds = 120, limit = MAX_AUDIO_BYTES, onProgress = () => {},
  lookupHost = lookup, request = requestPinned,
} = {}) {
  const signal = AbortSignal.timeout(Math.ceil(timeoutSeconds * 1000));
  let response;
  try {
    response = await getResponse(url, signal, lookupHost, request);
    const size = audioSize(response, limit);
    return await writeAudio(response, destination, { signal, limit, onProgress, size });
  } catch (error) {
    if (signal.aborted) throw new Error('下载超时');
    if (error.code) throw new Error('连接或保存音频失败（' + error.code + '）');
    throw error;
  } finally {
    response?.destroy();
  }
}

export async function copyLocalAudio(source, destination, {
  timeoutSeconds = 120, limit = MAX_AUDIO_BYTES, onProgress = () => {},
} = {}) {
  const signal = AbortSignal.timeout(Math.ceil(timeoutSeconds * 1000));
  const file = await open(source, 'r');
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size < 1) throw new Error('请选择有内容的本地音频文件');
    if (info.size > limit) throw new Error('音频超过体积上限');
    return await writeAudio(file.createReadStream({ autoClose: false, signal }), destination,
      { signal, limit, onProgress, size: info.size });
  } finally {
    await file.close();
  }
}
