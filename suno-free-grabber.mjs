#!/usr/bin/env node
/**
 * suno-free-grabber.mjs — 将自己的 Suno 歌曲保存为本地音频
 *
 * 原理
 *   1. 用无头 Edge/Chrome 打开歌曲页（临时 profile，不碰用户登录态）
 *   2. 等页面把 Service Worker 初始化好（未初始化会返回 "ApiSetup not received yet"）
 *   3. 在页面上下文里请求 /_sw-mango/manifest.m3u8，拿 init.mp4 + seg-N.mp4 列表
 *   4. 逐片取回、按顺序拼接为 fMP4，可选 ffmpeg 转 mp3
 *
 * 关键点：manifest 参数里【不能】带 muffleAfter，否则 Service Worker 会在
 * 10 秒后做低通，音质被闷掉（>8kHz 掉 60dB）。
 *
 * 用法
 *   node suno-free-grabber.mjs <歌曲链接|短链|clip-id> [选项]
 *
 *   -o, --out <path>     输出文件；扩展名 .mp3 会转码，.m4a/.mp4 保留原始封装
 *       --mp3            输出 mp3（需要 ffmpeg）
 *       --keep-source    转 mp3 时保留原始 m4a
 *       --browser <exe>  指定浏览器可执行文件（默认自动探测 Edge/Chrome）
 *       --port <n>       指定调试端口（默认自动挑空闲端口）
 *       --attach <port>  复用已开的调试端口，不自己启动浏览器
 *       --ffmpeg <exe>   指定 ffmpeg
 *       --timeout <sec>  等待页面/分片的超时，默认 90
 *       --json           以 JSON 输出结果摘要
 *   -v, --verbose        打印每片进度
 *   -h, --help           帮助
 *
 * 依赖：Node.js >= 22（用到全局 WebSocket / fetch），ffmpeg 可选。
 * 退出码：0 成功；2 参数错误；3 浏览器启动失败；4 页面/SW 未就绪；5 分片失败；6 转码失败。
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
import metadata from './package.json' with { type: 'json' };
import { resolveBrowser, resolveFfmpeg } from './app/paths.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------- 参数解析 ------------------------------- */

function usage() {
  console.log(`${metadata.productName} ${metadata.version}

用法: node suno-free-grabber.mjs <歌曲链接|短链|clip-id> [选项]

  -o, --out <path>     输出文件（.mp3 转码 / .m4a 原始）
      --mp3            输出 mp3
      --keep-source    转码时保留原始 m4a
      --browser <exe>  浏览器可执行文件
      --port <n>       调试端口
      --attach <port>  复用已开浏览器
      --ffmpeg <exe>   ffmpeg 路径
      --proxy <url>    代理，如 http://127.0.0.1:7890（默认读系统代理）
      --doctor         环境自检，不抓取
      --timeout <sec>  超时秒数（默认 90）
      --json           JSON 输出
  -v, --verbose        详细日志
  -h, --help           帮助`);
}

function parseArgs(argv) {
  const o = { input: null, out: null, mp3: false, keepSource: false, browser: null,
              port: null, attach: null, ffmpeg: null, proxy: null, timeout: 90,
              json: false, verbose: false, doctor: false };
  const need = (i, flag) => { if (i >= argv.length) fail(`参数 ${flag} 缺少取值`, 2); return argv[i]; };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      case '-h': case '--help': usage(); return null;
      case '-v': case '--verbose': o.verbose = true; break;
      case '--json': o.json = true; break;
      case '--mp3': o.mp3 = true; break;
      case '--keep-source': o.keepSource = true; break;
      case '-o': case '--out': o.out = need(++i, a); break;
      case '--browser': o.browser = need(++i, a); break;
      case '--port': o.port = Number(need(++i, a)); break;
      case '--attach': o.attach = Number(need(++i, a)); break;
      case '--ffmpeg': o.ffmpeg = need(++i, a); break;
      case '--proxy': o.proxy = need(++i, a); break;
      case '--doctor': o.doctor = true; break;
      case '--timeout': o.timeout = Number(need(++i, a)); break;
      default:
        if (a.startsWith('-')) fail(`未知参数 ${a}（-h 查看帮助）`, 2);
        if (o.input) fail('只能指定一个歌曲链接', 2);
        o.input = a;
    }
  }
  if (!o.input && !o.doctor) { usage(); fail('缺少歌曲链接或 clip id', 2); }
  for (const port of [o.port, o.attach]) {
    if (port !== null && (!Number.isInteger(port) || port < 1 || port > 65535)) {
      fail('--port 和 --attach 需要 1–65535 之间的整数', 2);
    }
  }
  if (!Number.isFinite(o.timeout) || o.timeout <= 0) fail('--timeout 需要正数秒数', 2);
  return o;
}

class CliError extends Error {
  constructor(message, exitCode) {
    super(message);
    this.exitCode = exitCode;
  }
}

function fail(message, exitCode = 1) { throw new CliError(message, exitCode); }
function log(o, ...args) { if (!o.json || o.verbose) console.error(...args); }

async function cleanDirectory(directory, description) {
  try {
    await fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch (error) {
    console.warn(`⚠ 无法清理${description} ${directory}：${error.message}`);
  }
}

/* ------------------------------- 小工具 -------------------------------- */

function portFree(port) {
  return new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1');
    const done = (v) => { try { s.destroy(); } catch {} resolve(v); };
    s.on('connect', () => done(false));
    s.on('error', () => done(true));
    s.setTimeout(400, () => done(true));
  });
}

function findBrowser(explicit, hard = true) {
  if (explicit) return fs.existsSync(explicit) ? path.resolve(explicit) : fail(`浏览器不存在: ${explicit}`, 2);
  const hit = resolveBrowser();
  if (!hit && hard) fail('找不到 Edge/Chrome，请用 --browser 指定', 3);
  return hit || null;
}

async function httpJson(url, opts) {
  const r = await fetch(url, { signal: AbortSignal.timeout(5000), ...opts });
  if (!r.ok) throw new Error(`HTTP ${r.status} ${url}`);
  return r.json();
}

/**
 * 探测可用的本地代理。无头浏览器不继承系统代理，必须显式传 --proxy-server，
 * 否则在需要代理的网络里会直接 ERR_CONNECTION_TIMED_OUT。
 * 判断标准不是"系统代理开关"，而是"这个端口能不能真的 CONNECT 到 suno.com"，
 * 因为很多客户端关掉系统代理后仍在本机开着 HTTP 端口。
 */
function proxyCandidates() {
  const out = [];
  const add = (v) => {
    if (!v) return;
    let s = String(v).trim();
    if (!s) return;
    if (s.includes(';')) s = s.split(';')[0];
    if (s.includes('=') && !/^\w+:\/\/[^/]*:\d+$/.test(s)) s = s.split('=').pop();
    s = s.replace(/^"(.*)"$/, '$1');
    if (!/^\w+:\/\//.test(s)) s = `http://${s}`;
    if (!out.includes(s)) out.push(s);
  };
  if (process.platform === 'win32') {
    try {
      const q = (v) =>
        execSync(`reg query "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings" /v ${v}`,
          { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      add((/ProxyServer\s+REG_SZ\s+(\S+)/i.exec(q('ProxyServer')) || [])[1]);
    } catch { /* 读不到就跳过 */ }
  }
  add(process.env.HTTPS_PROXY); add(process.env.https_proxy);
  add(process.env.HTTP_PROXY); add(process.env.http_proxy);
  for (const p of [12450, 7890, 7891, 7897, 10809, 1080, 2080, 8889]) out.push(`http://127.0.0.1:${p}`);
  return out;
}

/** 用 CONNECT 隧道验证代理是否真的能到 suno.com */
function testProxy(url, host = 'suno.com', timeout = 3500) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(url); } catch { return resolve(false); }
    if (u.protocol !== 'http:') return resolve(false);
    const req = http.request({
      host: u.hostname, port: Number(u.port || 80), method: 'CONNECT',
      path: `${host}:443`, timeout,
    });
    const done = (v) => { try { req.destroy(); } catch {} resolve(v); };
    req.on('connect', (res) => { res.socket?.destroy(); done(res.statusCode === 200); });
    req.on('error', () => done(false));
    req.on('timeout', () => done(false));
    req.end();
  });
}

async function resolveProxy(explicit) {
  if (explicit) return explicit;
  for (const c of proxyCandidates()) {
    if (await testProxy(c)) return c;
  }
  return null;
}

/* ------------------------------ CDP 客户端 ------------------------------ */

class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    ws.onmessage = (e) => {
      const message = JSON.parse(e.data);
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
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, timeout }, timeout + 1000);
    if (r.error) throw new Error(r.error.message);
    const res = r.result || {};
    if (res.exceptionDetails) {
      const d = res.exceptionDetails;
      throw new Error(d.exception?.description || d.text || '页面内执行出错');
    }
    return res.result?.value;
  }
  close() { try { this.ws.close(); } catch {} }
}

/* ------------------------------ 浏览器控制 ------------------------------ */

async function launchBrowser(o) {
  const exe = findBrowser(o.browser);
  if (o.port && !(await portFree(o.port))) fail(`浏览器调试端口 ${o.port} 已被占用`, 3);
  const proxy = o.proxy ?? (await resolveProxy(null));
  if (proxy) log(o, '浏览器已配置代理');
  const profile = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'suno-free-grabber-'));
  const args = [
    '--headless=new',
    `--remote-debugging-port=${o.port ?? 0}`,
    `--user-data-dir=${profile}`,
    '--no-first-run', '--no-default-browser-check',
    '--disable-gpu', '--disable-extensions', '--mute-audio',
    '--autoplay-policy=no-user-gesture-required',
    ...(proxy ? [`--proxy-server=${proxy}`, '--proxy-bypass-list=<-loopback>'] : []),
    'about:blank',
  ];
  let child;
  let browserSocket;
  const isRunning = () => child?.pid && child.exitCode === null && child.signalCode === null;
  const close = async () => {
    try {
      if (browserSocket) {
        try {
          const cdp = await Cdp.connect(browserSocket);
          try { await cdp.send('Browser.close', {}, 2000); }
          finally { cdp.close(); }
        } catch { /* 浏览器关闭时可能先断开调试连接。 */ }
        if (isRunning()) await once(child, 'exit', { signal: AbortSignal.timeout(2000) }).catch(() => {});
      }
      if (isRunning()) child.kill();
    } finally {
      await cleanDirectory(profile, '浏览器临时目录');
    }
  };

  try {
    child = spawn(exe, args, { stdio: 'ignore', windowsHide: true });
    let startupError;
    child.on('error', (error) => { startupError = error; });
    const deadline = Date.now() + 30000;
    let port = o.port;
    while (Date.now() < deadline) {
      if (startupError) fail(`启动浏览器失败：${startupError.message}`, 3);
      // Windows 上的浏览器启动器可能成功退出，实际浏览器进程稍后才就绪。
      if ((child.exitCode !== null && child.exitCode !== 0) || child.signalCode !== null) {
        fail(`浏览器启动后提前退出（${child.exitCode ?? child.signalCode}）`, 3);
      }
      try {
        if (!port) {
          const portInfo = await fs.promises.readFile(path.join(profile, 'DevToolsActivePort'), 'utf8');
          port = Number(portInfo.split(/\r?\n/, 1)[0]);
        }
        const version = await httpJson(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1000) });
        browserSocket = version.webSocketDebuggerUrl;
        return { port, exe, close };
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
  return { port, exe: null, profile: null, close: async () => {} };
}

/* ------------------------------ 页面内脚本 ------------------------------ */

// 定位媒体文件地址：优先用页面 SSR 数据里的 media_urls，退回标准 CDN 路径
const PROBE_SRC = (id) => `(async () => {
  const id = ${JSON.stringify(id)};
  const canonical = 'https://d2lwuy8qc234o3.cloudfront.net/1/clip/' + id + '.m4a';
  const re = new RegExp('https://[a-z0-9.-]+cloudfront\\\\.net/[^"\\\\\\\\]*?' + id + '[^"\\\\\\\\]*?\\\\.m4a', 'i');
  try {
    const html = await (await fetch(location.href)).text();
    const m = html.match(re);
    // 只认包含当前 clip id 的地址，避免匹配到「更多作品」里的其它歌
    if (m && m[0].includes(id)) return m[0];
  } catch (e) {}
  return canonical;
})()`;

// 请求 manifest 并返回 init/分片列表；未就绪时返回 'PENDING: ...'
// 参数全部内联，避免页面跳转丢掉 window 上的状态
const SETUP = (id, src) => `(async () => {
  const id = ${JSON.stringify(id)};
  const src = ${JSON.stringify(src)};
  try {
    const q = 'contentId=' + id + '&src=' + encodeURIComponent(src) + '&contentType=clip';
    const man = await (await fetch('/_sw-mango/manifest.m3u8?' + q)).text();
    if (!man.startsWith('#EXTM3U')) return 'PENDING: ' + man.slice(0, 120);
    const lines = man.split('\\n').map((s) => s.trim()).filter(Boolean);
    const mapLine = lines.find((l) => l.startsWith('#EXT-X-MAP'));
    const init = /URI="([^"]+)"/.exec(mapLine || '')?.[1];
    if (!init) return 'PENDING: no EXT-X-MAP';
    const segs = lines.filter((l) => !l.startsWith('#'));
    if (!segs.length) return 'PENDING: no segments';
    let dur = 0;
    for (const l of lines) {
      const m = /^#EXTINF:([\\d.]+)/.exec(l);
      if (m) dur += parseFloat(m[1]);
    }
    return JSON.stringify({ init, segs, duration: Math.round(dur * 100) / 100 });
  } catch (e) {
    return 'PENDING: ' + e.message;
  }
})()`;

const FETCH_URI = (uri) => `(async () => {
  const r = await fetch('/_sw-mango/' + ${JSON.stringify(uri)});
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const b = new Uint8Array(await r.arrayBuffer());
  let s = '';
  const C = 0x8000;
  for (let k = 0; k < b.length; k += C) s += String.fromCharCode.apply(null, b.subarray(k, k + C));
  return btoa(s);
})()`;

const META = `(async () => JSON.stringify({
  title: document.title.replace(/\\s+\\|\\s+Suno\\s*$/, '').replace(/\\s+by\\s+.*$/, ''),
  by: (document.title.match(/\\sby\\s(.+?)\\s*\\|/) || [])[1] || '',
  url: location.href,
}))()`;

/* -------------------------------- 环境自检 ------------------------------- */

async function doctor(o) {
  const rows = [];
  const push = (k, v, ok, hint) => rows.push({ k, v, ok, hint });

  const major = Number(process.versions.node.split('.')[0]);
  push('Node', process.version, major >= 22, major >= 22 ? '' : '需要 >= 22（全局 WebSocket/fetch）');

  const exe = findBrowser(o.browser, false);
  push('浏览器', exe || '未找到', !!exe, exe ? '' : '用 --browser 指定 Edge/Chrome 路径');

  const proxy = o.proxy || (await resolveProxy(null));
  push('代理', proxy || '未探测到', true, proxy ? '' : '若网络需要代理，用 --proxy http://127.0.0.1:<端口> 指定');

  let net = '未测试（没有可用代理）';
  let netOk = false;
  if (proxy) {
    netOk = await testProxy(proxy);
    net = netOk ? '可连接 suno.com' : '代理在，但连不到 suno.com';
  }
  push('连通性', net, netOk, netOk ? '' : '抓取必须能访问 suno.com');

  const ff = o.ffmpeg || resolveFfmpeg();
  push('ffmpeg', ff || '未找到', !!ff, ff ? '' : '只影响 mp3 输出，仍可导出 m4a');

  const dir = o.out ? path.dirname(path.resolve(o.out)) : process.cwd();
  let writable = false;
  try { fs.accessSync(dir, fs.constants.W_OK); writable = true; } catch {}
  push('输出目录', dir, writable, writable ? '' : '不可写，换一个目录或用 -o 指定');

  console.log(`${metadata.productName} ${metadata.version} 环境自检 (${process.platform} ${process.arch})`);
  for (const r of rows) {
    console.log(`${r.ok ? '[ok]' : '[!!]'} ${r.k.padEnd(10)} ${r.v}`);
    if (r.hint) console.log(`     ↳ ${r.hint}`);
  }
  const fatal = rows.filter((r) => ['Node', '浏览器', '输出目录'].includes(r.k) && !r.ok);
  if (fatal.length) {
    console.log(`\n✗ ${fatal.length} 项必须修复后才能运行`);
    return 1;
  }
  if (!netOk && !proxy) console.log('\n⚠ 已检查本地环境，直连 Suno 需在下载时验证。');
  else if (!netOk) console.log('\n⚠ 代理无法连接 Suno，请检查配置。');
  else console.log('\n✔ 环境就绪');
  return 0;
}

/* -------------------------------- 主流程 -------------------------------- */

function parseId(input) {
  const s = String(input).trim();
  const m1 = /suno\.com\/song\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(s);
  if (m1) return { id: m1[1], url: `https://suno.com/song/${m1[1]}` };
  const m2 = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(s);
  if (m2) return { id: m2[1], url: `https://suno.com/song/${m2[1]}` };
  if (/^https?:\/\/suno\.com\/s\//i.test(s)) return { id: null, url: s }; // 短链，需在页面里跳转解析
  if (/^https?:\/\//i.test(s)) return { id: null, url: s };
  fail(`无法识别的输入: ${s}`, 2);
}

function sanitize(name) {
  return String(name).replace(/[\\/:*?"<>|\r\n\t]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 120) || 'suno-track';
}

async function fetchFragment(cdp, uri, label) {
  let lastError;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return Buffer.from(await cdp.evaluate(FETCH_URI(uri)), 'base64');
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
  const output = await fs.promises.open(destination, 'wx');
  try {
    const fragments = [setup.init, ...setup.segs];
    for (const [index, uri] of fragments.entries()) {
      const label = index === 0 ? '初始化分片' : `第 ${index} 个分片`;
      const chunk = await fetchFragment(cdp, uri, label);
      if (index === 0 && !chunk.subarray(0, 12).includes(Buffer.from('ftyp'))) {
        fail('初始化分片不是有效的 MP4 数据', 5);
      }
      await output.writeFile(chunk);
      hash.update(chunk);
      bytes += chunk.length;
      if (index > 0 && options.verbose) log(options, `  分片 ${index}/${setup.segs.length}`);
    }
  } finally {
    await output.close();
  }
  return { bytes, sha256: hash.digest('hex') };
}

async function exportAudio(cdp, setup, meta, options) {
  const title = sanitize(meta.title || 'suno-track');
  const explicitPath = options.out ? path.resolve(options.out) : null;
  const wantMp3 = explicitPath ? path.extname(explicitPath).toLowerCase() === '.mp3' : options.mp3;
  const directory = explicitPath ? path.dirname(explicitPath) : process.cwd();
  const file = explicitPath || path.join(directory, `${title}.${wantMp3 ? 'mp3' : 'm4a'}`);
  const ffmpeg = wantMp3 ? (options.ffmpeg || resolveFfmpeg()) : null;
  if (wantMp3 && !ffmpeg) fail('未找到 FFmpeg，请用 --ffmpeg 指定路径或改为导出 M4A', 6);

  let staging;
  try {
    await fs.promises.mkdir(directory, { recursive: true });
    staging = await fs.promises.mkdtemp(path.join(directory, '.suno-free-grabber-'));
    const rawAudio = path.join(staging, 'source.m4a');
    const { bytes, sha256 } = await downloadAudio(cdp, setup, rawAudio, options);
    if (wantMp3) {
      const mp3 = path.join(staging, 'output.mp3');
      await runFfmpeg(ffmpeg, rawAudio, mp3, meta);
      await fs.promises.rename(mp3, file);
      log(options, `转码完成：${file}`);
      if (options.keepSource) {
        const source = path.join(directory, `${title}${explicitPath ? '.source' : ''}.m4a`);
        await fs.promises.rename(rawAudio, source).catch((error) => {
          fail(`MP3 已保存，但保留原始音频失败：${error.message}`, 5);
        });
      }
    } else {
      await fs.promises.rename(rawAudio, file);
    }
    return { file, bytes, sha256 };
  } catch (error) {
    if (error instanceof CliError) throw error;
    fail(`保存音频失败：${error.message}`, 5);
  } finally {
    if (staging) await cleanDirectory(staging, '音频临时目录');
  }
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  if (!o) return;
  if (o.doctor) {
    process.exitCode = await doctor(o);
    return;
  }
  const started = Date.now();
  const target = parseId(o.input);

  log(o, `${metadata.productName} ${metadata.version}  Node ${process.version}  ${process.platform}`);
  const browser = o.attach ? await attachBrowser(o.attach) : await launchBrowser(o);
  log(o, `浏览器: ${browser.exe || '(复用)'}  端口 ${browser.port}`);

  let result;
  try {
    // 先建空标签页再显式导航：/json/new?url= 在某些版本上会停在 about:blank
    const tab = await httpJson(
      `http://127.0.0.1:${browser.port}/json/new?about:blank`,
      { method: 'PUT' }
    );
    const cdp = await Cdp.connect(tab.webSocketDebuggerUrl);
    try {
      await cdp.send('Runtime.enable');
      await cdp.send('Page.enable');

      // 导航到目标页；短链会 307 到 /song/<uuid>，从最终地址里取 id
      // 无论是否已知 id，都必须真的导航一次；短链靠跳转后的地址解析 id
      let href = '';
      let navErr = '';
      let id = target.id;
      for (let attempt = 0; attempt < 3; attempt++) {
        const nav = await cdp.send('Page.navigate', { url: target.url });
        navErr = nav?.result?.errorText || '';
        if (navErr) { await sleep(800); continue; }
        for (let i = 0; i < 40; i++) {
          href = String(await cdp.evaluate('location.href') || '');
          if (/chrome-error/.test(href)) break;
          const m = /\/song\/([0-9a-f-]{36})/i.exec(href);
          if (m && !id) id = m[1];
          if (id && /\/song\//.test(href)) {
            const ready = await cdp.evaluate('document.readyState');
            if (ready === 'complete' || i > 20) break;
          }
          await sleep(500);
        }
        if (id && /\/song\//.test(href)) break;
        await sleep(800);
      }
      if (!id || !/\/song\//.test(href)) {
        const hint = navErr
          ? `（导航失败：${navErr}。若网络需要代理，用 --proxy 指定，例如 --proxy http://127.0.0.1:7890）`
          : `（当前地址: ${href.slice(0, 100)}）`;
        fail(`打不开歌曲页 ${hint}`, 4);
      }
      log(o, `clip id: ${id}`);

      // 等页面与 Service Worker 就绪
      const deadline = Date.now() + o.timeout * 1000;
      let setup = null;
      const src = await cdp.evaluate(PROBE_SRC(id));
      log(o, `媒体源: ${src}`);

      let last = '';
      while (Date.now() < deadline) {
        const r = await cdp.evaluate(SETUP(id, src));
        if (typeof r === 'string' && r.startsWith('{')) { setup = JSON.parse(r); break; }
        last = String(r || '');
        // 这类错误重试无意义，直接报出来
        if (/License server returned 4\d\d|Invalid content_id|not found/i.test(last)) {
          fail(`服务端拒绝：${last.slice(0, 240)}`, 4);
        }
        if (last !== 'PENDING: 1') log(o, `  等待就绪… ${last.slice(0, 80)}`);
        await sleep(1500);
      }
      if (!setup) fail(`页面未就绪，最后一次返回：${last.slice(0, 240)}`, 4);
      const segCount = setup.segs.length;
      log(o, `manifest: ${segCount} 片，时长 ${setup.duration}s`);

      const meta = JSON.parse(await cdp.evaluate(META));
      const exported = await exportAudio(cdp, setup, meta, o);
      result = {
        ok: true,
        clipId: id,
        title: meta.title,
        artist: meta.by,
        segments: segCount,
        duration: setup.duration,
        ...exported,
        elapsedMs: Date.now() - started,
        version: metadata.version,
      };
    } finally {
      cdp.close();
    }
  } finally {
    await browser.close();
  }
  console.log(o.json ? JSON.stringify(result, null, 2) : `✔ ${result.file}`);
}

function runFfmpeg(ff, src, dst, meta) {
  const args = ['-y', '-hide_banner', '-loglevel', 'error', '-i', src, '-vn',
    '-c:a', 'libmp3lame', '-b:a', '256k', '-id3v2_version', '3',
    '-metadata', `title=${meta.title || ''}`,
    '-metadata', `artist=${meta.by || ''}`,
    dst];
  let child;
  try {
    child = spawn(ff, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  } catch (error) {
    fail(`FFmpeg 启动失败：${error.message}`, 6);
  }
  return new Promise((resolve, reject) => {
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (text) => { stderr = (stderr + text).slice(-2000); });
    child.once('error', (error) => reject(new CliError(`FFmpeg 启动失败：${error.message}`, 6)));
    child.once('close', (code, signal) => {
      if (code === 0) {
        resolve();
        return;
      }
      const details = stderr.trim();
      reject(new CliError(`FFmpeg 转码失败（${code ?? signal}）${details ? `：${details}` : ''}`, 6));
    });
  });
}

main().catch((error) => {
  console.error(`✗ ${error.message}`);
  process.exitCode = error instanceof CliError ? error.exitCode : 1;
});
