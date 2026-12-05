/**
 * suno-audio.mjs — Suno 歌曲音频取回（供命令行与本地界面共用）
 *
 * 原理（不抓包、不读你日常浏览器的登录态）：
 *   1. 用无头 Edge/Chrome 开一个临时 profile，访问歌曲页；
 *   2. 等页面的 Service Worker 初始化完成后，向它请求 /_sw-mango/manifest.m3u8；
 *   3. 解析出 init 分片和 seg-N 分片，逐片在页面上下文里 fetch，再经 CDP 取回；
 *   4. 按顺序拼成 fMP4，可选调用 ffmpeg 转 MP3。
 *
 * 关键点：manifest 参数里【不能】带 muffleAfter，否则 Service Worker 会在
 * 10 秒后做低通滤波，音质被闷掉（>8kHz 掉 60dB）。
 *
 * 对外接口：
 *   grabSunoAudio({ url, id }, options) -> { clipId, title, artist, segments, duration, file, bytes, sha256 }
 *   runDoctor(options) -> 退出码
 */

import { spawn, execSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import crypto from 'node:crypto';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import metadata from '../package.json' with { type: 'json' };
import { resolveBrowser as defaultBrowser, resolveFfmpeg as defaultFfmpeg } from './paths.mjs';

const VERSION = metadata.version;
const CLIP_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const SONG_PATH = /^\/song\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\/?$/i;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class CliError extends Error {
  constructor(message, exitCode = 1) {
    super(message);
    this.exitCode = exitCode;
  }
}

function fail(message, exitCode = 1) {
  throw new CliError(message, exitCode);
}

function isFile(file) {
  try { return fs.statSync(file).isFile(); } catch { return false; }
}

function pickBrowser(explicit) {
  if (explicit) return isFile(explicit) ? path.resolve(explicit) : fail(`浏览器不存在：${explicit}`, 2);
  return defaultBrowser();
}

function pickFfmpeg(explicit) {
  if (explicit) return isFile(explicit) ? path.resolve(explicit) : fail(`ffmpeg 不存在：${explicit}`, 2);
  return defaultFfmpeg();
}

/* ------------------------------- 输入识别 ------------------------------- */

export function classifyTarget(input) {
  const text = typeof input === 'string' ? input.trim() : '';
  if (!text) fail('缺少歌曲链接', 2);
  if (CLIP_ID.test(text)) return { url: `https://suno.com/song/${text}`, id: text };

  const match = text.match(/https?:\/\/[^\s<>"'，。！？、（）《》]+/i)?.[0];
  const link = match === text ? match : match?.replace(/[),.;]+$/, '');
  if (!link) fail('请输入 Suno 歌曲页、/s/ 分享短链或 clip id', 2);

  let url;
  try { url = new URL(link); } catch { fail('链接格式无法解析', 2); }

  const song = SONG_PATH.exec(url.pathname);
  if (song) return { url: `https://suno.com/song/${song[1]}`, id: song[1] };
  if (/^\/s\/[^/]+\/?$/.test(url.pathname)) return { url: url.href, id: null };
  fail('这个链接里没有歌曲 id（支持 /song/<uuid> 与 /s/<短码>）', 2);
}

/* -------------------------------- 代理 --------------------------------- */

/**
 * 无头浏览器不继承系统代理，必须显式传 --proxy-server，否则在需要代理的网络里
 * 会直接 ERR_CONNECTION_TIMED_OUT。判断标准不是"系统代理开关"，而是"这个端口
 * 能不能真的 CONNECT 到 suno.com"。
 */
function proxyCandidates() {
  const out = [];
  const add = (value) => {
    if (!value) return;
    let text = String(value).trim();
    if (!text) return;
    if (text.includes(';')) text = text.split(';')[0];
    if (text.includes('=') && !/^\w+:\/\/[^/]*:\d+$/.test(text)) text = text.split('=').pop();
    text = text.replace(/^"(.*)"$/, '$1');
    if (!/^\w+:\/\//.test(text)) text = `http://${text}`;
    if (!out.includes(text)) out.push(text);
  };

  if (process.platform === 'win32') {
    let server = '';
    try {
      server = (/ProxyServer\s+REG_SZ\s+(\S+)/i.exec(execSync(
        'reg query "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings" /v ProxyServer',
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })) || [])[1] || '';
    } catch { /* 读不到就跳过 */ }
    add(server);
  }

  add(process.env.HTTPS_PROXY); add(process.env.https_proxy);
  add(process.env.HTTP_PROXY); add(process.env.http_proxy);
  for (const port of [12450, 7890, 7891, 7897, 10809, 1080, 2080, 8889]) {
    out.push(`http://127.0.0.1:${port}`);
  }
  return out;
}

function testProxy(url, host = 'suno.com', timeout = 3500) {
  return new Promise((resolve) => {
    let parsed;
    try { parsed = new URL(url); } catch { return resolve(false); }
    if (parsed.protocol !== 'http:') return resolve(false);
    const request = http.request({
      host: parsed.hostname,
      port: Number(parsed.port || 80),
      method: 'CONNECT',
      path: `${host}:443`,
      timeout,
    });
    const done = (value) => { try { request.destroy(); } catch {} resolve(value); };
    request.on('connect', (response) => { response.socket?.destroy(); done(response.statusCode === 200); });
    request.on('error', () => done(false));
    request.on('timeout', () => done(false));
    request.end();
  });
}

async function resolveProxy(explicit) {
  if (explicit) return explicit;
  for (const candidate of proxyCandidates()) {
    if (await testProxy(candidate)) return candidate;
  }
  return null;
}

/* ------------------------------ CDP 客户端 ------------------------------ */

class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    ws.onmessage = (event) => {
      const message = JSON.parse(event.data);
      const pending = this.pending.get(message.id);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pending.delete(message.id);
      pending.resolve(message);
    };
    ws.onclose = () => {
      for (const pending of this.pending.values()) {
        clearTimeout(pending.timer);
        pending.reject(new Error('浏览器调试连接已关闭'));
      }
      this.pending.clear();
    };
  }

  static async connect(url) {
    const ws = new WebSocket(url);
    let timer;
    try {
      await new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error('浏览器调试连接超时')), 5000);
        ws.onopen = resolve;
        ws.onerror = () => reject(new Error('无法连接浏览器调试端口'));
      });
    } catch (error) {
      ws.close();
      fail(error.message, 3);
    } finally {
      clearTimeout(timer);
    }
    return new Cdp(ws);
  }

  send(method, params = {}, timeout = 15000) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      if (this.ws.readyState !== WebSocket.OPEN) {
        reject(new Error('浏览器调试连接已关闭'));
        return;
      }
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`浏览器调试请求超时：${method}`));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  async evaluate(expression, timeout = 180000) {
    const reply = await this.send('Runtime.evaluate',
      { expression, awaitPromise: true, returnByValue: true, timeout }, timeout + 1000);
    if (reply.error) throw new Error(reply.error.message);
    const result = reply.result || {};
    if (result.exceptionDetails) {
      const detail = result.exceptionDetails;
      throw new Error(detail.exception?.description || detail.text || '页面内执行出错');
    }
    return result.result?.value;
  }

  close() { try { this.ws.close(); } catch {} }
}

async function httpJson(url, options) {
  const response = await fetch(url, { signal: AbortSignal.timeout(5000), ...options });
  if (!response.ok) throw new Error(`HTTP ${response.status} ${url}`);
  return response.json();
}

function portFree(port) {
  return new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1');
    const done = (value) => { try { socket.destroy(); } catch {} resolve(value); };
    socket.on('connect', () => done(false));
    socket.on('error', () => done(true));
    socket.setTimeout(400, () => done(true));
  });
}

function canConnect(host, port, timeout = 2500) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const done = (value) => { try { socket.destroy(); } catch {} resolve(value); };
    socket.setTimeout(timeout, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

/* ------------------------------ 浏览器控制 ------------------------------ */

export async function launchBrowser(options = {}) {
  const exe = pickBrowser(options.browser);
  if (!exe) fail('找不到 Edge/Chrome/Chromium，请用 --browser 指定', 3);
  if (options.port && !(await portFree(options.port))) fail(`调试端口 ${options.port} 已被占用`, 3);

  const proxy = options.proxy ?? (await resolveProxy(null));
  const profile = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'suno-audio-'));
  const args = [
    '--headless=new',
    `--remote-debugging-port=${options.port ?? 0}`,
    `--user-data-dir=${profile}`,
    '--no-first-run', '--no-default-browser-check',
    '--disable-gpu', '--disable-extensions', '--mute-audio',
    '--autoplay-policy=no-user-gesture-required',
    ...(proxy ? [`--proxy-server=${proxy}`, '--proxy-bypass-list=<-loopback>'] : []),
    'about:blank',
  ];

  let child;
  let browserSocket;
  const running = () => child?.pid && child.exitCode === null && child.signalCode === null;

  const close = async () => {
    try {
      if (browserSocket) {
        try {
          const cdp = await Cdp.connect(browserSocket);
          try { await cdp.send('Browser.close', {}, 2000); } finally { cdp.close(); }
        } catch { /* 关闭时连接可能先断开 */ }
        if (running()) {
          await once(child, 'exit', { signal: AbortSignal.timeout(2000) }).catch(() => {});
        }
      }
      if (running()) child.kill();
    } finally {
      await fs.promises.rm(profile, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 })
        .catch(() => {});
    }
  };

  try {
    child = spawn(exe, args, { stdio: 'ignore', windowsHide: true });
    let startupError;
    child.on('error', (error) => { startupError = error; });

    const deadline = Date.now() + 30000;
    let port = options.port;
    while (Date.now() < deadline) {
      if (startupError) fail(`启动浏览器失败：${startupError.message}`, 3);
      if ((child.exitCode !== null && child.exitCode !== 0) || child.signalCode !== null) {
        fail(`浏览器启动后提前退出（${child.exitCode ?? child.signalCode}）`, 3);
      }
      try {
        if (!port) {
          const content = await fs.promises.readFile(path.join(profile, 'DevToolsActivePort'), 'utf8');
          port = Number(content.split(/\r?\n/, 1)[0]);
        }
        const version = await httpJson(`http://127.0.0.1:${port}/json/version`,
          { signal: AbortSignal.timeout(1000) });
        browserSocket = version.webSocketDebuggerUrl;
        return { port, exe, proxy, close };
      } catch {
        await sleep(500);
      }
    }
    fail(`浏览器调试端口${port ? ` ${port}` : ''}未就绪`, 3);
  } catch (error) {
    await close();
    if (error instanceof CliError) throw error;
    fail(`启动浏览器失败：${error.message}`, 3);
  }
}

async function attachBrowser(port) {
  await httpJson(`http://127.0.0.1:${port}/json/version`);
  return { port, exe: null, proxy: null, close: async () => {} };
}

/* ------------------------------ 页面内脚本 ------------------------------ */

// 定位媒体源：优先用页面 SSR 数据里的 media_urls，退回标准 CDN 路径
const PROBE_SRC = (id) => `(async () => {
  const id = ${JSON.stringify(id)};
  const canonical = 'https://d2lwuy8qc234o3.cloudfront.net/1/clip/' + id + '.m4a';
  const re = new RegExp('https://[a-z0-9.-]+cloudfront\\\\.net/[^"\\\\\\\\]*?' + id + '[^"\\\\\\\\]*?\\\\.m4a', 'i');
  try {
    const html = await (await fetch(location.href)).text();
    const hit = html.match(re);
    if (hit && hit[0].includes(id)) return hit[0];
  } catch (e) {}
  return canonical;
})()`;

// 请求 manifest 并返回 init/分片列表；未就绪时返回 'PENDING: ...'
const SETUP = (id, src) => `(async () => {
  const id = ${JSON.stringify(id)};
  const src = ${JSON.stringify(src)};
  try {
    const query = 'contentId=' + id + '&src=' + encodeURIComponent(src) + '&contentType=clip';
    const manifest = await (await fetch('/_sw-mango/manifest.m3u8?' + query)).text();
    if (!manifest.startsWith('#EXTM3U')) return 'PENDING: ' + manifest.slice(0, 120);
    const lines = manifest.split('\\n').map((line) => line.trim()).filter(Boolean);
    const mapLine = lines.find((line) => line.startsWith('#EXT-X-MAP'));
    const init = /URI="([^"]+)"/.exec(mapLine || '')?.[1];
    if (!init) return 'PENDING: no EXT-X-MAP';
    const segments = lines.filter((line) => !line.startsWith('#'));
    if (!segments.length) return 'PENDING: no segments';
    let duration = 0;
    for (const line of lines) {
      const match = /^#EXTINF:([\\d.]+)/.exec(line);
      if (match) duration += parseFloat(match[1]);
    }
    return JSON.stringify({ init, segs: segments, duration: Math.round(duration * 100) / 100 });
  } catch (error) {
    return 'PENDING: ' + error.message;
  }
})()`;

const FETCH_BASE64 = (uri) => `(async () => {
  const response = await fetch(${JSON.stringify(uri)});
  if (!response.ok) throw new Error('HTTP ' + response.status);
  const bytes = new Uint8Array(await response.arrayBuffer());
  let text = '';
  const CHUNK = 0x8000;
  for (let index = 0; index < bytes.length; index += CHUNK) {
    text += String.fromCharCode.apply(null, bytes.subarray(index, index + CHUNK));
  }
  return btoa(text);
})()`;

const META = `(async () => JSON.stringify({
  title: document.title.replace(/\\s+\\|\\s+Suno\\s*$/, '').replace(/\\s+by\\s+.*$/, ''),
  artist: (document.title.match(/\\sby\\s(.+?)\\s*\\|/) || [])[1] || '',
  url: location.href,
}))()`;

/* -------------------------------- 下载 --------------------------------- */

function manifestUri(uri) {
  if (/^https?:/i.test(uri)) return uri;
  return '/_sw-mango/' + String(uri).replace(/^\/+/, '');
}

async function fetchFragment(cdp, uri, label) {
  let lastError;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return Buffer.from(await cdp.evaluate(FETCH_BASE64(manifestUri(uri))), 'base64');
    } catch (error) {
      lastError = error;
      if (attempt < 2) await sleep(800);
    }
  }
  fail(`${label}下载失败：${lastError.message}`, 5);
}

async function downloadAudio(cdp, setup, destination, options) {
  const hash = crypto.createHash('sha256');
  let bytes = 0;
  const handle = await fs.promises.open(destination, 'wx');
  try {
    const fragments = [setup.init, ...setup.segs];
    for (let index = 0; index < fragments.length; index++) {
      const chunk = await fetchFragment(cdp, fragments[index],
        index === 0 ? '初始化分片' : `第 ${index} 个分片`);
      if (index === 0 && !chunk.subarray(0, 12).includes(Buffer.from('ftyp'))) {
        fail('初始化分片不是有效的 MP4 数据', 5);
      }
      await handle.write(chunk);
      hash.update(chunk);
      bytes += chunk.length;
      if (index > 0 && options.verbose) console.error(`  分片 ${index}/${setup.segs.length}`);
    }
  } finally {
    await handle.close();
  }
  return { bytes, sha256: hash.digest('hex') };
}

function sanitize(name) {
  return String(name)
    .replace(/[\\/:*?"<>|\r\n\t]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120) || 'suno-track';
}

async function uniquePath(directory, base, extension) {
  for (let index = 1; index < 1000; index++) {
    const suffix = index === 1 ? '' : ` (${index})`;
    const candidate = path.join(directory, `${base}${suffix}.${extension}`);
    if (!fs.existsSync(candidate)) return candidate;
  }
  return path.join(directory, `${base}-${Date.now()}.${extension}`);
}

function runFfmpeg(ffmpeg, source, destination, meta) {
  const args = ['-y', '-hide_banner', '-loglevel', 'error', '-i', source, '-vn',
    '-c:a', 'libmp3lame', '-b:a', '256k', '-id3v2_version', '3',
    '-metadata', `title=${meta.title || ''}`,
    '-metadata', `artist=${meta.artist || ''}`,
    destination];
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpeg, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (text) => { stderr = (stderr + text).slice(-2000); });
    child.once('error', (error) => reject(new CliError(`FFmpeg 启动失败：${error.message}`, 6)));
    child.once('close', (code, signal) => {
      if (code === 0) return resolve();
      reject(new CliError(`FFmpeg 转码失败（${code ?? signal}）${stderr.trim() ? `：${stderr.trim()}` : ''}`, 6));
    });
  });
}

async function finalize(meta, options, download) {
  const title = sanitize(meta.title || 'suno-track');
  const explicit = options.out ? path.resolve(options.out) : null;
  const wantMp3 = explicit
    ? path.extname(explicit).toLowerCase() === '.mp3'
    : options.mp3;
  const directory = explicit
    ? path.dirname(explicit)
    : (options.directory || path.join(process.cwd(), 'downloads'));
  let staging;

  try {
    await fs.promises.mkdir(directory, { recursive: true });
    staging = await fs.promises.mkdtemp(path.join(directory, '.suno-audio-'));
    const raw = path.join(staging, 'source');
    const { bytes, sha256 } = await download(raw);
    const file = explicit || await uniquePath(directory, title, wantMp3 ? 'mp3' : 'm4a');
    if (explicit) await fs.promises.rm(file, { force: true });

    let outputBytes = bytes;
    if (wantMp3) {
      const ffmpeg = pickFfmpeg(options.ffmpeg);
      if (!ffmpeg) fail('未找到 ffmpeg，无法转 MP3（可改用 .m4a 输出）', 6);
      console.error('正在转码 MP3…');
      const mp3 = path.join(staging, 'output.mp3');
      await runFfmpeg(ffmpeg, raw, mp3, meta);
      outputBytes = (await fs.promises.stat(mp3)).size;
      await fs.promises.rename(mp3, file);
      if (options.keepSource) {
        const keep = path.join(directory, `${title}${explicit ? '.source' : ''}.m4a`);
        await fs.promises.rename(raw, keep).catch(() => {});
      }
    } else {
      await fs.promises.rename(raw, file);
    }

    return { file, bytes: outputBytes, sha256 };
  } catch (error) {
    if (error instanceof CliError) throw error;
    fail(`保存音频失败：${error.message}`, 5);
  } finally {
    if (staging) {
      await fs.promises.rm(staging, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
        .catch(() => {});
    }
  }
}

/* -------------------------------- 主流程 -------------------------------- */

export async function grabSunoAudio(target, options = {}) {
  const settings = {
    out: null, mp3: false, keepSource: false, browser: null, port: null,
    attach: null, proxy: null, ffmpeg: null, timeout: 120, json: false, verbose: false,
    ...options,
  };
  const browser = settings.attach
    ? await attachBrowser(settings.attach)
    : await launchBrowser(settings);

  try {
    if (!settings.json || settings.verbose) {
      console.error(`浏览器：${browser.exe || '(复用)'}  端口 ${browser.port}`
        + (browser.proxy ? `  代理 ${browser.proxy}` : ''));
    }
    const remoteHost = (() => { try { return new URL(target.url).hostname; } catch { return ''; } })();
    const isRemoteSuno = remoteHost === 'suno.com' || remoteHost.endsWith('.suno.com');
    if (!settings.attach && !browser.proxy && isRemoteSuno && !(await canConnect('suno.com', 443))) {
      console.error('⚠ 直连 suno.com:443 失败，也没探测到本地代理；如果下面报“打不开歌曲页”，请用 --proxy 指定代理。');
    }

    const tab = await httpJson(`http://127.0.0.1:${browser.port}/json/new?about:blank`,
      { method: 'PUT' });
    const cdp = await Cdp.connect(tab.webSocketDebuggerUrl);

    try {
      await cdp.send('Runtime.enable');
      await cdp.send('Page.enable');

      // 导航并解析 clip id（/s/ 短链靠跳转后的地址拿 id）
      // 每次导航单独计时，整体不超过 min(timeout, 45s)，避免网络不通时长时间挂住
      const pageDeadline = Date.now() + Math.min(settings.timeout, 45) * 1000;
      let href = '';
      let navigationError = '';
      let id = target.id;
      for (let attempt = 0; attempt < 2 && Date.now() < pageDeadline; attempt++) {
        try {
          const navigation = await cdp.send('Page.navigate', { url: target.url }, 8000);
          navigationError = navigation?.result?.errorText || '';
        } catch (error) {
          navigationError = error.message;
        }
        if (navigationError) { await sleep(800); continue; }

        for (let tick = 0; tick < 40 && Date.now() < pageDeadline; tick++) {
          href = String(await cdp.evaluate('location.href') || '');
          if (/chrome-error/.test(href)) break;
          const match = /\/song\/([0-9a-f-]{36})/i.exec(href);
          if (match && !id) id = match[1];
          if (id && /\/song\//.test(href)) {
            const ready = await cdp.evaluate('document.readyState');
            if (ready === 'complete' || tick > 20) break;
          }
          await sleep(500);
        }
        if (id && /\/song\//.test(href)) break;
        await sleep(800);
      }

      if (!id || !/\/song\//.test(href)) {
        const reason = navigationError
          ? `导航失败：${navigationError}`
          : `当前地址：${href.slice(0, 120) || 'about:blank'}`;
        fail(`打不开歌曲页（${reason}）。若网络需要代理，用 --proxy http://127.0.0.1:7890 指定，或先运行 --doctor 检查环境。`, 4);
      }
      if (settings.verbose) console.error(`clip id：${id}`);

      const source = await cdp.evaluate(PROBE_SRC(id));
      if (settings.verbose) console.error(`媒体源：${source}`);

      const deadline = Date.now() + settings.timeout * 1000;
      let setup = null;
      let last = '';
      while (Date.now() < deadline) {
        const reply = await cdp.evaluate(SETUP(id, source));
        if (typeof reply === 'string' && reply.startsWith('{')) { setup = JSON.parse(reply); break; }
        last = String(reply || '');
        if (/License server returned 4\d\d|Invalid content_id|not found/i.test(last)) {
          fail(`服务端拒绝：${last.slice(0, 240)}`, 4);
        }
        if (settings.verbose && last !== 'PENDING: 1') {
          console.error(`  等待就绪… ${last.slice(0, 80)}`);
        }
        await sleep(1500);
      }
      if (!setup) fail(`页面未就绪，最后一次返回：${last.slice(0, 240)}`, 4);

      const meta = JSON.parse(await cdp.evaluate(META));
      if (!settings.json || settings.verbose) {
        console.error(`manifest：${setup.segs.length} 片，时长 ${setup.duration}s`);
      }
      const saved = await finalize(meta, settings,
        (file) => downloadAudio(cdp, setup, file, settings));

      return {
        clipId: id,
        title: meta.title,
        artist: meta.artist,
        segments: setup.segs.length,
        duration: setup.duration,
        ...saved,
      };
    } finally {
      cdp.close();
    }
  } finally {
    await browser.close();
  }
}

/* -------------------------------- 自检 --------------------------------- */

export async function runDoctor(options = {}) {
  const rows = [];
  const push = (name, value, ok, hint) => rows.push({ name, value, ok, hint });

  const major = Number(process.versions.node.split('.')[0]);
  push('Node', process.version, major >= 22, major >= 22 ? '' : '需要 >= 22（全局 WebSocket/fetch）');

  let exe = null;
  try { exe = pickBrowser(options.browser); } catch { /* 已由下方提示覆盖 */ }
  push('浏览器', exe || '未找到', !!exe, exe ? '' : '用 --browser 指定 Edge/Chrome 路径');

  const proxy = options.proxy || (await resolveProxy(null));
  push('代理', proxy || '未探测到', true, proxy ? '' : '需要代理时用 --proxy http://127.0.0.1:<端口>');

  const reachable = proxy ? await testProxy(proxy) : false;
  push('连通性', proxy ? (reachable ? '可连接 suno.com' : '代理在，但连不到 suno.com') : '未测试（没有可用代理）',
    reachable, reachable ? '' : '下载必须能访问 suno.com');

  let ffmpeg = null;
  try { ffmpeg = pickFfmpeg(options.ffmpeg); } catch { /* 可选组件 */ }
  push('ffmpeg', ffmpeg || '未找到', !!ffmpeg, ffmpeg ? '' : '只影响 MP3 输出，仍可导出 m4a');

  console.log(`${metadata.productName} ${VERSION} 环境自检（${process.platform} ${process.arch}）`);
  for (const row of rows) {
    console.log(`${row.ok ? '[ok]' : '[!!]'} ${row.name.padEnd(8)} ${row.value}`);
    if (row.hint) console.log(`     ↳ ${row.hint}`);
  }
  const fatal = rows.filter((row) => ['Node', '浏览器'].includes(row.name) && !row.ok);
  if (fatal.length) {
    console.log(`\n✗ ${fatal.length} 项必须修复后才能运行`);
    return 1;
  }
  console.log(reachable ? '\n✔ 环境就绪' : '\n⚠ 环境已检查，suno.com 连通性需要在下载时验证');
  return 0;
}

/* ------------------------------ 直接运行时 ------------------------------ */

const invokedDirectly = process.argv[1]
  && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (invokedDirectly) {
  const input = process.argv[2];
  if (!input) {
    console.error('用法：node app/suno-audio.mjs <歌曲页|/s/ 短链|clip-id> [--out 文件] [--mp3] [--proxy URL] [--doctor]');
    process.exitCode = 2;
  } else if (process.argv.includes('--doctor')) {
    runDoctor({}).then((code) => { process.exitCode = code; });
  } else {
    const id = process.argv.indexOf('--out');
    grabSunoAudio(classifyTarget(input), {
      out: id === -1 ? null : process.argv[id + 1],
      mp3: process.argv.includes('--mp3'),
      proxy: (() => { const i = process.argv.indexOf('--proxy'); return i === -1 ? null : process.argv[i + 1]; })(),
      verbose: true,
    }).then((result) => console.log(`✔ ${result.file}`))
      .catch((error) => { console.error(`✗ ${error.message}`); process.exitCode = error.exitCode || 1; });
  }
}
