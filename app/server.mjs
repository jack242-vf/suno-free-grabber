#!/usr/bin/env node
import http from 'node:http';
import fs from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import metadata from '../package.json' with { type: 'json' };
import { ROOT, resolveBrowser, resolveFfmpeg } from './paths.mjs';
import { classifySource } from './sources.mjs';
import { saveAudio } from './save-audio.mjs';

const browserAssets = new Map([
  ['/icon.ico', 'image/x-icon'],
  ['/ui.css', 'text/css; charset=utf-8'],
  ['/ui.mjs', 'text/javascript; charset=utf-8'],
  ['/sources.mjs', 'text/javascript; charset=utf-8'],
]);

const argv = process.argv.slice(2);
const openAtStart = argv.includes('--open') && !argv.includes('--no-open');
const portOption = argv.indexOf('--port');
const listenPort = portOption === -1 ? 0 : Number(argv[portOption + 1]);
if (!Number.isInteger(listenPort) || listenPort < 0 || listenPort > 65535) {
  console.error('启动失败：--port 需要 0–65535 之间的整数。');
  process.exit(2);
}
const downloads = path.join(ROOT, 'downloads');
const CLI = path.join(ROOT, 'suno-free-grabber.mjs');
fs.mkdirSync(downloads, { recursive: true });
const ui = fs.readFileSync(new URL('./ui.html', import.meta.url), 'utf8')
  .replaceAll('{{PRODUCT_NAME}}', () => metadata.productName);
const token = randomBytes(24).toString('hex');
const tokenBytes = Buffer.from(token);
const jobs = new Map();

function authorized(value) {
  return typeof value === 'string' && /^[a-f0-9]{48}$/.test(value) && timingSafeEqual(Buffer.from(value), tokenBytes);
}

function json(res, code, obj) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

function fail(message, status = 400) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let length = 0;
    req.on('data', chunk => {
      length += chunk.length;
      if (length > 16 * 1024) reject(fail('请求内容过长', 413));
      else chunks.push(chunk);
    });
    req.on('end', () => {
      if (length > 16 * 1024) return;
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(fail('请求的 JSON 格式无效')); }
    });
    req.on('aborted', () => reject(fail('请求已取消')));
    req.on('error', reject);
  });
}

function emit(job, line) {
  job.lines.push(line);
  if (job.lines.length > 80) job.lines.shift();
  for (const send of job.listeners) send(line);
}

function startJob(source, format, ffmpeg) {
  if ([...jobs.values()].some(job => !job.done)) throw fail('已有下载任务，请等待它完成', 429);
  while (jobs.size >= 24) jobs.delete(jobs.keys().next().value);
  const id = randomUUID();
  const job = { lines: [], listeners: new Set(), done: false, result: null, code: 1 };
  jobs.set(id, job);

  if (source.kind === 'suno') {
    runSunoJob(job, source, format, ffmpeg);
  } else {
    void saveAudio(source.url, { directory: downloads, format, ffmpeg, log: line => emit(job, line) })
      .then(result => {
        job.result = result;
        job.code = 0;
        emit(job, '✔ 完成：' + path.basename(result.file));
      })
      .catch(error => emit(job, '✗ ' + error.message))
      .finally(() => {
        job.done = true;
        for (const listener of job.listeners) listener(null);
        job.listeners.clear();
      });
  }
  return id;
}

/**
 * Suno 歌曲交给命令行入口处理（临时浏览器 + 页面 Service Worker 取分片），
 * 这里只负责把它的 stderr 日志转成任务日志、把 stdout 的 JSON 结果收回来。
 */
function runSunoJob(job, source, format, ffmpeg) {
  const args = [CLI, source.url, '--json', '-v', format === 'mp3' ? '--mp3' : '--source'];
  if (ffmpeg) args.push('--ffmpeg', ffmpeg);
  const child = spawn(process.execPath, args, { cwd: downloads, windowsHide: true });
  let output = '';
  let launchError;
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', text => { output += text; });
  createInterface({ input: child.stderr, crlfDelay: Infinity })
    .on('line', line => { if (line.trimEnd()) emit(job, line.trimEnd()); });
  child.once('error', error => { launchError = error; });
  child.once('close', (code, signal) => {
    job.code = code ?? 1;
    if (launchError) {
      emit(job, '✗ 无法启动下载进程：' + launchError.message);
    } else if (code === 0) {
      try {
        const result = JSON.parse(output);
        if (!result?.ok || typeof result.file !== 'string') throw new Error('缺少输出文件');
        job.result = result;
        emit(job, '✔ 完成：' + path.basename(result.file));
      } catch {
        job.code = 1;
        emit(job, '✗ 下载进程未返回有效的文件信息');
      }
    } else {
      emit(job, '✗ 下载失败（' + (signal || '退出码 ' + code) + '）');
    }
    job.done = true;
    for (const listener of job.listeners) listener(null);
    job.listeners.clear();
  });
}

function openExternal(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true });
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
}

async function reveal(jobId) {
  const candidate = jobs.get(jobId)?.result?.file;
  if (!candidate) throw fail('找不到这次下载的文件', 404);
  const file = await realpath(candidate).catch(() => null);
  const base = await realpath(downloads);
  if (!file || path.dirname(file) !== base || !(await stat(file)).isFile()) throw fail('下载文件已经移动或不存在', 404);
  if (process.platform === 'win32') await openExternal('explorer.exe', ['/select,', file]);
  else if (process.platform === 'darwin') await openExternal('open', ['-R', file]);
  else await openExternal('xdg-open', [base]);
}

const server = http.createServer({ headersTimeout: 12_000, requestTimeout: 30_000 }, async (req, res) => {
  const host = req.headers.host?.toLowerCase();
  const port = server.address().port;
  if ((host !== '127.0.0.1:' + port && host !== 'localhost:' + port) ||
      (req.headers.origin && req.headers.origin !== 'http://' + host)) {
    return json(res, 403, { ok: false, error: '请从本地启动器打开应用' });
  }
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('referrer-policy', 'no-referrer');
  res.setHeader('cache-control', 'no-store');
  res.setHeader('content-security-policy', "default-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
  try {
    const url = new URL(req.url, 'http://127.0.0.1');
    const p = url.pathname;
    const get = req.method === 'GET';
    if (get && (p === '/' || p === '/index.html')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(ui);
    }
    if (get && browserAssets.has(p)) {
      const asset = fs.readFileSync(new URL('.' + p, import.meta.url));
      res.writeHead(200, { 'content-type': browserAssets.get(p) });
      return res.end(asset);
    }
    if (p.startsWith('/api/') && !authorized(p === '/api/events'
      ? url.searchParams.get('session') : req.headers['x-suno-session'])) {
      return json(res, 403, { ok: false, error: '此页面缺少启动授权，请重新打开应用' });
    }

    if (get && p === '/api/config') {
      return json(res, 200, { ok: true, ffmpeg: Boolean(resolveFfmpeg()), version: metadata.version });
    }
    if (p === '/api/grab' && req.method === 'POST') {
      const body = await readBody(req);
      const source = classifySource(body?.url);
      if (!source) throw fail('请输入有效的 HTTP(S) 音频直链或 Suno 歌曲链接');
      if (source.kind === 'platform') return json(res, 422, { ok: false, error: source.message, source });
      const format = body.format === 'mp3' ? 'mp3' : 'original';
      const ffmpeg = resolveFfmpeg();
      if (format === 'mp3' && !ffmpeg) throw fail('未找到 FFmpeg，无法转成 MP3');
      return json(res, 200, { ok: true, jobId: startJob(source, format, ffmpeg) });
    }
    if (get && p === '/api/events') {
      const job = jobs.get(url.searchParams.get('id'));
      if (!job) throw fail('任务不存在', 404);
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', connection: 'keep-alive' });
      const send = line => res.write('data: ' + JSON.stringify(line) + '\n\n');
      for (const line of job.lines) send(line);
      const finish = () => res.end('event: done\ndata: ' + JSON.stringify({ code: job.code, result: job.result }) + '\n\n');
      if (job.done) return finish();
      const listener = line => line === null ? finish() : send(line);
      job.listeners.add(listener);
      res.on('close', () => job.listeners.delete(listener));
      return;
    }
    if (p === '/api/reveal' && req.method === 'POST') {
      const { jobId } = await readBody(req) ?? {};
      await reveal(jobId);
      return json(res, 200, { ok: true });
    }
    return json(res, 404, { ok: false, error: '页面不存在' });
  } catch (error) {
    if (error.status === 413) res.setHeader('connection', 'close');
    json(res, error.status ?? 500, { ok: false, error: error.status ? error.message : '本地应用无法处理请求' });
  }
});

server.on('error', error => {
  console.error('启动本地服务失败：' + error.message);
  process.exitCode = 1;
});
server.listen(listenPort, '127.0.0.1', async () => {
  const url = 'http://127.0.0.1:' + server.address().port + '/#' + token;
  console.log(metadata.productName + ' ' + metadata.version + ' 已启动：' + url);
  console.log('关闭此窗口即退出。');
  if (!openAtStart) return;
  const browser = resolveBrowser();
  try {
    if (browser) {
      const id = createHash('sha256').update(path.resolve(ROOT)).digest('hex').slice(0, 16);
      await openExternal(browser, [
        '--app=' + url, '--window-size=980,780',
        '--user-data-dir=' + path.join(os.tmpdir(), 'suno-free-grabber-app-' + id),
        '--no-first-run', '--no-default-browser-check', '--disable-extensions',
        '--disable-sync', '--disable-features=msImplicitSignin',
      ]);
    } else {
      await openExternal(process.platform === 'win32' ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open', [url]);
    }
  } catch {
    console.error('无法自动打开浏览器。请在浏览器打开启动时显示的完整地址。');
  }
});
