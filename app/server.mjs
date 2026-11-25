#!/usr/bin/env node
/**
 * server.mjs — 本地应用界面及下载任务管理
 *
 * 只监听 127.0.0.1，用一个无地址栏的浏览器窗口当界面，
 * 后台调用命令行入口处理下载与转码。
 *
 * 用法: node app/server.mjs [--open] [--port 9123]
 */

import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import metadata from '../package.json' with { type: 'json' };
import { ROOT, resolveBrowser, resolveFfmpeg } from './paths.mjs';

const CLI = path.join(ROOT, 'suno-free-grabber.mjs');
const UI = new URL('./ui.html', import.meta.url);

const argv = process.argv.slice(2);
const OPEN = argv.includes('--open') && !argv.includes('--no-open');
const portOption = argv.indexOf('--port');
const PORT = portOption === -1 ? 0 : Number(argv[portOption + 1]);
if (!Number.isInteger(PORT) || PORT < 0 || PORT > 65535) {
  console.error('启动失败：--port 需要 0–65535 之间的整数。');
  process.exit(2);
}
const DOWNLOADS = path.join(ROOT, 'downloads');
fs.mkdirSync(DOWNLOADS, { recursive: true });

/* -------------------------------- 任务管理 ------------------------------- */

const jobs = new Map();

function emit(job, line) {
  job.lines.push(line);
  for (const fn of job.listeners) fn(line);
}

function runJob(input, format) {
  const id = randomUUID();
  const job = { id, lines: [], listeners: new Set(), done: false, code: null, result: null };
  jobs.set(id, job);

  const ff = resolveFfmpeg();
  const args = [CLI, input, '--json', '-v'];
  if (format === 'mp3') {
    args.push('--mp3');
    if (ff) args.push('--ffmpeg', ff);
  }

  const child = spawn(process.execPath, args, { cwd: DOWNLOADS, windowsHide: true });
  let output = '';
  let launchError;
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (text) => { output += text; });
  const logLines = createInterface({ input: child.stderr, crlfDelay: Infinity });
  logLines.on('line', (line) => {
    if (line.trimEnd()) emit(job, line.trimEnd());
  });
  child.once('error', (error) => { launchError = error; });
  child.once('close', (code, signal) => {
    job.code = code ?? 1;
    if (launchError) {
      emit(job, `✗ 无法启动下载进程：${launchError.message}`);
    } else if (code === 0) {
      try {
        const result = JSON.parse(output);
        if (!result?.ok || typeof result.file !== 'string') throw new Error('缺少输出文件');
        job.result = result;
        emit(job, `✔ 完成：${result.file}`);
      } catch {
        job.code = 1;
        emit(job, '✗ 下载进程未返回有效的文件信息');
      }
    } else {
      emit(job, `✗ 下载任务失败（${signal || `退出码 ${code}`}）`);
    }
    job.done = true;
    for (const fn of job.listeners) fn(null);
    job.listeners.clear();
  });

  return id;
}

/* --------------------------------- 服务 --------------------------------- */

function json(res, code, obj) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let d = '';
    req.on('data', (c) => { d += c; if (d.length > 1e6) reject(new Error('body too large')); });
    req.on('end', () => resolve(d));
    req.on('error', reject);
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

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const p = url.pathname;

  try {
    if (p === '/' || p === '/index.html') {
      const html = fs.readFileSync(UI, 'utf8').replaceAll('{{PRODUCT_NAME}}', () => metadata.productName);
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(html);
    }

    if (p === '/api/config') {
      return json(res, 200, { ok: true, ffmpeg: resolveFfmpeg(), downloads: DOWNLOADS, version: metadata.version });
    }

    if (p === '/api/grab' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}');
      if (typeof body?.url !== 'string' || !body.url.trim()) {
        return json(res, 400, { ok: false, error: '请输入歌曲链接' });
      }
      const format = body.format === 'mp3' ? 'mp3' : 'm4a';
      if (format === 'mp3' && !resolveFfmpeg()) return json(res, 400, { ok: false, error: '未找到 ffmpeg，无法转 mp3' });
      return json(res, 200, { ok: true, jobId: runJob(body.url.trim(), format) });
    }

    if (p === '/api/events') {
      const job = jobs.get(url.searchParams.get('id'));
      if (!job) return json(res, 404, { ok: false, error: '任务不存在' });
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      const send = (line) => res.write(`data: ${JSON.stringify(line)}\n\n`);
      for (const l of job.lines) send(l);
      const finish = () => {
        res.write(`event: done\ndata: ${JSON.stringify({ code: job.code, result: job.result })}\n\n`);
        res.end();
      };
      if (job.done) return finish();
      const listener = (line) => line === null ? finish() : send(line);
      job.listeners.add(listener);
      res.on('close', () => job.listeners.delete(listener));
      return;
    }

    if (p === '/api/reveal' && req.method === 'POST') {
      const { file } = JSON.parse((await readBody(req)) || '{}');
      if (!file || !fs.existsSync(file)) return json(res, 400, { ok: false, error: '文件不存在' });
      if (process.platform === 'win32') await openExternal('explorer.exe', ['/select,', file]);
      else if (process.platform === 'darwin') await openExternal('open', ['-R', file]);
      else await openExternal('xdg-open', [path.dirname(file)]);
      return json(res, 200, { ok: true });
    }

    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('not found');
  } catch (e) {
    json(res, 500, { ok: false, error: e.message });
  }
});

/* --------------------------------- 启动 --------------------------------- */

server.on('error', (error) => {
  console.error(`启动本地服务失败：${error.message}`);
  process.exitCode = 1;
});
server.listen(PORT, '127.0.0.1', async () => {
  const url = `http://127.0.0.1:${server.address().port}`;
  console.log(`${metadata.productName} ${metadata.version} 已启动：${url}`);
  console.log('关闭此窗口即退出。');
  if (!OPEN) return;
  const exe = resolveBrowser();
  try {
    if (exe) {
      const instance = createHash('sha256').update(path.resolve(ROOT)).digest('hex').slice(0, 16);
      await openExternal(exe, [
        `--app=${url}`,
        '--window-size=980,780',
        `--user-data-dir=${path.join(os.tmpdir(), `suno-free-grabber-app-${instance}`)}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-extensions',
        '--disable-sync',
        '--disable-features=msImplicitSignin',
      ]);
    } else {
      const cmd = process.platform === 'win32' ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
      await openExternal(cmd, [url]);
    }
  } catch (error) {
    console.error(`无法自动打开浏览器：${error.message}。请在浏览器打开 ${url}`);
  }
});
