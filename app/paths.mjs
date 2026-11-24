import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = fileURLToPath(new URL('../', import.meta.url));

function isFile(file) {
  try { return fs.statSync(file).isFile(); }
  catch { return false; }
}

function onPath(names) {
  return (process.env.PATH || '').split(path.delimiter)
    .map((dir) => dir.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean)
    .flatMap((dir) => names.map((name) => path.resolve(dir, name)))
    .find(isFile);
}

export function resolveBrowser() {
  const configured = process.env.SUNO_BROWSER;
  if (configured) {
    const executable = path.resolve(ROOT, configured);
    if (isFile(executable)) return executable;
    const command = path.basename(configured) === configured && onPath([configured]);
    if (command) return command;
  }

  if (process.platform === 'win32') {
    const portable = ['chrome.exe', 'msedge.exe', 'chromium.exe']
      .map((name) => path.join(ROOT, 'runtime', 'browser', name));
    const installations = ['Microsoft/Edge/Application/msedge.exe',
      'Google/Chrome/Application/chrome.exe', 'Chromium/Application/chrome.exe'];
    const locations = [...new Set([process.env['ProgramFiles(x86)'], process.env.ProgramW6432,
      process.env.ProgramFiles, process.env.LOCALAPPDATA].filter(Boolean))];
    const installed = installations.flatMap((exe) => locations.map((dir) => path.join(dir, exe)));
    return [...portable, ...installed].find(isFile) || onPath(['msedge.exe', 'chrome.exe', 'chromium.exe']) || null;
  }

  const installed = process.platform === 'darwin' ? [
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
  ] : [];
  return installed.find(isFile) || onPath(['microsoft-edge', 'google-chrome', 'chromium', 'chromium-browser']) || null;
}

export function resolveFfmpeg() {
  let configured;
  try {
    configured = JSON.parse(fs.readFileSync(path.join(ROOT, 'app', 'config.json'), 'utf8')).ffmpeg;
  } catch {}

  const executable = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const candidates = [process.env.SUNO_FFMPEG, configured, path.join('runtime', executable), executable];
  return candidates.filter((file) => typeof file === 'string' && file.trim())
    .map((file) => path.resolve(ROOT, file))
    .find(isFile) || onPath([executable]) || null;
}
