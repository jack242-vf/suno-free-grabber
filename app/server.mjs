#!/usr/bin/env node
/**
 * server.mjs — suno-grab 的本地应用外壳（零依赖）
 *
 * 只监听 127.0.0.1，用一个无地址栏的浏览器窗口当界面，
 * 后台直接调用 ../suno-grab.mjs，不重复实现抓取逻辑。
 *
 * 用法: node app/server.mjs [--open] [--port 9123]
 */

import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { ROOT, resolveBrowser, resolveFfmpeg } from './paths.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(ROOT, 'suno-grab.mjs');
const UI = path.join(__dirname, 'ui.html');

const argv = process.argv.slice(2);
const flag = (n) => argv.includes(n);
const valOf = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : null; };

const OPEN = flag('--open') && !flag('--no-open');
const FIXED_PORT = valOf('--port') ? Number(valOf('--port')) : null;
const DOWNLOADS = path.join(ROOT, 'downloads');
fs.mkdirSync(DOWNLOADS, { recursive: true });

/* ------------------------------ 工具函数 ------------------------------ */

function portFree(port) {
  return new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1');
    const done = (v) => { try { s.destroy(); } catch {} resolve(v); };
    s.on('connect', () => done(false));
    s.on('error', () => done(true));
    s.setTimeout(400, () => done(true));
  });
}

async function pickPort(start = 9120) {
  for (let p = start; p < start + 200; p++) if (await portFree(p)) return p;
  throw new Error('找不到空闲端口');
}

/* -------------------------------- 任务管理 ------------------------------- */

const jobs = new Map();

function emit(job, line) {
  job.lines.push(line);
  for (const fn of job.listeners) fn(line);
}

function runJob(input, format) {
  const id = Math.random().toString(36).slice(2, 10);
  const job = { id, lines: [], listeners: new Set(), done: false, code: null, result: null };
  jobs.set(id, job);

  const ff = resolveFfmpeg();
  const args = [CLI, input, '--json', '-v'];
  if (format === 'mp3') {
    args.push('--mp3');
    if (ff) args.push('--ffmpeg', ff);
  }

  const child = spawn(process.execPath, args, { cwd: DOWNLOADS, windowsHide: true });
  let out = '';
  // --json 模式下 stdout 只有 JSON，日志都在 stderr
  child.stdout.on('data', (b) => { out += b.toString('utf8'); });
  child.stderr.on('data', (b) => {
    for (const raw of b.toString('utf8').split(/\r?\n/)) {
      const line = raw.trimEnd();
      if (line) emit(job, line);
    }
  });

  child.on('exit', (code) => {
    job.done = true;
    job.code = code;
    if (code === 0) {
      try {
        const m = out.match(/\{[\s\S]*\}/);
        job.result = m ? JSON.parse(m[0]) : null;
        emit(job, `✔ 完成：${job.result?.file || ''}`);
      } catch { emit(job, '✔ 完成'); }
    } else {
      emit(job, `✗ 失败（退出码 ${code}）`);
    }
    for (const fn of job.listeners) fn(null);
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

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const p = url.pathname;

  try {
    if (p === '/' || p === '/index.html') {
      const html = fs.readFileSync(UI, 'utf8');
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(html);
    }

    if (p === '/api/config') {
      return json(res, 200, { ok: true, ffmpeg: resolveFfmpeg(), downloads: DOWNLOADS, version: '1.0.0' });
    }

    if (p === '/api/grab' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}');
      if (!body.url || typeof body.url !== 'string') return json(res, 400, { ok: false, error: '缺少 url' });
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
      if (job.done) {
        res.write(`event: done\ndata: ${JSON.stringify({ code: job.code, result: job.result })}\n\n`);
        return res.end();
      }
      job.listeners.add((line) => {
        if (line === null) {
          res.write(`event: done\ndata: ${JSON.stringify({ code: job.code, result: job.result })}\n\n`);
          res.end();
        } else send(line);
      });
      req.on('close', () => job.listeners.clear());
      return;
    }

    if (p === '/api/reveal' && req.method === 'POST') {
      const { file } = JSON.parse((await readBody(req)) || '{}');
      if (!file || !fs.existsSync(file)) return json(res, 400, { ok: false, error: '文件不存在' });
      if (process.platform === 'win32') spawn('explorer.exe', ['/select,', file], { detached: true }).unref();
      else if (process.platform === 'darwin') spawn('open', ['-R', file], { detached: true }).unref();
      else spawn('xdg-open', [path.dirname(file)], { detached: true }).unref();
      return json(res, 200, { ok: true });
    }

    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('not found');
  } catch (e) {
    json(res, 500, { ok: false, error: e.message });
  }
});

/* --------------------------------- 启动 --------------------------------- */

const port = FIXED_PORT ?? (await pickPort());
server.listen(port, '127.0.0.1', () => {
  const url = `http://127.0.0.1:${server.address().port}`;
  console.log(`suno-grab 本地应用已启动: ${url}`);
  console.log('关闭此窗口即退出。');
  if (!OPEN) return;
  const exe = resolveBrowser();
  if (exe) {
    // 独立 profile + 禁用扩展/首次运行：避免把用户日常的扩展和导入流程带进来
    const instance = createHash('sha256').update(path.resolve(ROOT)).digest('hex').slice(0, 16);
    spawn(exe, [
      `--app=${url}`,
      '--window-size=980,780',
      `--user-data-dir=${path.join(os.tmpdir(), `suno-grab-app-${instance}`)}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--disable-sync',
      '--disable-features=msImplicitSignin',
    ], { detached: true, stdio: 'ignore' }).unref();
  } else {
    const cmd = process.platform === 'win32' ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
    spawn(cmd, [url], { detached: true, stdio: 'ignore' }).unref();
  }
});
