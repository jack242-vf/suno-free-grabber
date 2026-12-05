import { classifySource } from './sources.mjs';

const $ = (id) => document.getElementById(id);
const progress = $('progress');
const sessionKey = 'suno-downloader-session';
const fragment = location.hash.slice(1);
const sessionToken = /^[a-f0-9]{48}$/.test(fragment) ? fragment : sessionStorage.getItem(sessionKey) || '';
if (/^[a-f0-9]{48}$/.test(fragment)) {
  sessionStorage.setItem(sessionKey, fragment);
  history.replaceState(null, '', location.pathname);
}

function api(path, options = {}) {
  const headers = { ...options.headers, 'x-suno-session': sessionToken };
  return fetch(path, { ...options, headers });
}

let currentDownload;
let lastJobId;

const platformSettings = {
  suno: {
    name: 'Suno', kind: 'suno', heading: 'Suno 歌曲', label: 'Suno 歌曲链接',
    placeholder: '粘贴歌曲链接或分享短链',
    help: '支持歌曲页、分享短链和歌曲 ID，默认保存为 MP3。',
  },
  qq: {
    name: 'QQ 音乐', kind: 'platform', heading: 'QQ 音乐', label: 'QQ 音乐分享链接',
    placeholder: '粘贴 QQ 音乐链接或分享文字',
    help: '在 QQ 音乐客户端查看歌曲的下载选项。',
  },
  netease: {
    name: '网易云音乐', kind: 'platform', heading: '网易云音乐', label: '网易云音乐分享链接',
    placeholder: '粘贴网易云音乐链接或分享文字',
    help: '在网易云音乐客户端查看歌曲的下载选项。',
  },
  direct: {
    name: '音频直链', kind: 'direct', heading: '音频直链', label: '音频文件地址',
    placeholder: '粘贴有权下载的 HTTP(S) 音频地址',
    help: '支持 MP3、M4A、WAV、FLAC 和 OGG，最大 100 MiB。',
  },
};

function createPanel(tab) {
  const id = tab.dataset.platform;
  const settings = platformSettings[id];
  const section = $('platform-template').content.firstElementChild.cloneNode(true);
  const item = (name) => section.querySelector(`[data-item="${name}"]`);
  const field = item('field');
  const help = item('help');
  const formats = item('formats');
  const download = item('download');
  const official = item('official');
  const guide = settings.kind === 'platform';

  section.id = `panel-${id}`;
  section.setAttribute('aria-labelledby', tab.id);
  item('heading').textContent = settings.heading;
  field.id = `link-${id}`;
  field.placeholder = settings.placeholder;
  help.id = `help-${id}`;
  field.setAttribute('aria-describedby', help.id);
  item('label').htmlFor = field.id;
  item('label').textContent = settings.label;
  formats.hidden = guide;
  download.hidden = guide;
  official.hidden = !guide;
  if (guide) item('official-label').textContent = `打开 ${settings.name} 官方页面`;

  const panel = {
    tab, section, field, help, formats, download, official, guide, settings,
    recognized: item('recognized'), warning: item('warning'), downloadLabel: item('download-label'),
  };
  updateSource(panel);
  field.addEventListener('input', () => {
    field.removeAttribute('aria-invalid');
    updateSource(panel);
  });
  section.querySelector('form').addEventListener('submit', (event) => {
    event.preventDefault();
    if (!guide) submitDownload(panel);
  });
  $('source-panels').append(section);
  return panel;
}

function updateSource(panel) {
  const { field, help, recognized, official, guide, settings } = panel;
  const source = classifySource(field.value);
  const matches = source?.kind === settings.kind && (!guide || source.name === settings.name);
  recognized.hidden = !matches;
  recognized.textContent = matches ? `已识别 ${settings.name}` : '';
  help.hidden = matches && !guide;
  if (matches && guide) {
    help.textContent = source.message;
  } else if (source && !matches) {
    help.textContent = `请切换到「${source.name}」处理这个链接。`;
  } else {
    help.textContent = settings.help;
  }
  if (guide) {
    official.setAttribute('aria-disabled', String(!matches));
    if (matches) official.href = source.url;
    else official.removeAttribute('href');
  }
  return { source, matches };
}

const tabList = $('platform-tabs');
const panels = [...tabList.querySelectorAll('[role="tab"]')].map(createPanel);

function selectPlatform(selectedTab) {
  for (const { tab, section } of panels) {
    const selected = tab === selectedTab;
    tab.setAttribute('aria-selected', String(selected));
    tab.tabIndex = selected ? 0 : -1;
    section.hidden = !selected;
  }
}

for (const { tab } of panels) tab.addEventListener('click', () => selectPlatform(tab));
tabList.addEventListener('keydown', (event) => {
  const current = panels.findIndex(({ tab }) => tab === event.target);
  if (current < 0) return;
  const last = panels.length - 1;
  let next;
  switch (event.key) {
    case 'ArrowUp': case 'ArrowLeft': next = current === 0 ? last : current - 1; break;
    case 'ArrowDown': case 'ArrowRight': next = current === last ? 0 : current + 1; break;
    case 'Home': next = 0; break;
    case 'End': next = last; break;
    default: return;
  }
  event.preventDefault();
  selectPlatform(panels[next].tab);
  panels[next].tab.focus();
});
selectPlatform(panels[0].tab);

function showTask(state, title, message) {
  $('task').dataset.state = state;
  $('status-title').textContent = title;
  $('status-message').textContent = message;
  $('status-icon').textContent = state === 'success' ? '✓' : state === 'error' ? '!' : '↓';
  progress.hidden = state !== 'working';
}

function appendLog(line) {
  const entry = document.createElement('div');
  entry.textContent = line;
  if (line.startsWith('✗')) entry.className = 'error';
  const log = $('log');
  log.append(entry);
  log.scrollTop = log.scrollHeight;
}

function setBusy(activePanel) {
  currentDownload = activePanel;
  for (const panel of panels) {
    if (panel.guide) continue;
    const active = panel === activePanel;
    panel.field.readOnly = active;
    panel.formats.disabled = active;
    panel.download.disabled = Boolean(activePanel);
    panel.downloadLabel.textContent = active ? '处理中…'
      : activePanel ? '已有下载任务' : '开始下载';
  }
}

function followJob(jobId) {
  return new Promise((resolve, reject) => {
    const query = new URLSearchParams({ id: jobId, session: sessionToken });
    const events = new EventSource('/api/events?' + query);
    let failure;

    events.onmessage = ({ data }) => {
      const line = JSON.parse(data);
      appendLog(line);
      if (line.startsWith('✗') && !failure) failure = line.slice(1).trim();

      const size = /^文件进度 (\d+)\/(\d+)$/.exec(line);
      const chunk = /^分片 (\d+)\/(\d+)$/.exec(line.trim());
      if (size) {
        const received = Number(size[1]);
        const total = Number(size[2]);
        if (total) progress.value = received / total * 100;
        showTask('working', '正在下载', '已接收 ' + (received / 1048576).toFixed(1) + ' MiB。');
      } else if (chunk) {
        const done = Number(chunk[1]);
        const total = Number(chunk[2]);
        if (total) progress.value = done / total * 100;
        showTask('working', '正在下载', `已取回 ${done}/${total} 个分片。`);
      } else if (line.startsWith('正在转码 MP3')) {
        progress.removeAttribute('value');
        showTask('working', '正在转码', '正在生成 MP3 文件。');
      }
    };

    events.addEventListener('done', ({ data }) => {
      events.close();
      const { code, result } = JSON.parse(data);
      if (code === 0 && result) resolve(result);
      else reject(new Error(failure || '下载任务失败，请查看详细日志。'));
    });

    events.onerror = () => {
      events.close();
      reject(new Error('与本地服务的连接已断开。'));
    };
  });
}

function showResult(result, jobId) {
  lastJobId = jobId;
  $('file-name').textContent = result.file.split(/[\\/]/).at(-1);
  $('path').textContent = result.file;
  const { duration, elapsedMs, outputBytes, bytes } = result;
  const size = outputBytes ?? bytes;
  const sizeLabel = size >= 1048576 ? `${(size / 1048576).toFixed(2)} MB` : `${(size / 1024).toFixed(1)} KB`;
  const details = [sizeLabel, `用时 ${(elapsedMs / 1000).toFixed(1)} 秒`];
  if (Number.isFinite(duration)) details.unshift(`时长 ${duration} 秒`);
  $('meta').textContent = details.join(' · ');
  $('done').hidden = false;
  showTask('success', '下载完成', '音频已保存到本机。');
}

async function submitDownload(panel) {
  if (currentDownload) return;
  const { source, matches } = updateSource(panel);
  if (!matches) {
    panel.field.setAttribute('aria-invalid', 'true');
    panel.field.focus();
    if (!source) panel.help.textContent = `请输入有效的${panel.settings.label}。`;
    return;
  }

  const format = panel.formats.querySelector(':checked').value;
  setBusy(panel);
  $('task-source').textContent = source.name;
  $('task-source').hidden = false;
  lastJobId = undefined;
  $('done').hidden = true;
  $('reveal-error').hidden = true;
  $('log').replaceChildren();
  $('details').open = false;
  $('details').hidden = false;
  progress.removeAttribute('value');
  showTask('working', '正在下载', source.kind === 'suno' ? '正在连接 Suno…' : '正在读取音频地址…');

  try {
    const response = await api('/api/grab', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: source.url, format }),
    });
    const data = await response.json();
    if (!response.ok || !data.ok) throw new Error(data.error || '无法启动下载任务。');
    showResult(await followJob(data.jobId), data.jobId);
  } catch (error) {
    if (!$('log').querySelector('.error')) appendLog(`✗ ${error.message}`);
    showTask('error', '下载失败', error.message);
  } finally {
    setBusy(undefined);
  }
}

$('reveal').addEventListener('click', async () => {
  if (!lastJobId) return;
  const feedback = $('reveal-error');
  feedback.hidden = true;
  try {
    const response = await api('/api/reveal', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jobId: lastJobId }),
    });
    const result = await response.json();
    if (!response.ok || !result.ok) throw new Error(result.error || '无法打开文件夹。');
  } catch (error) {
    feedback.textContent = error.message;
    feedback.hidden = false;
  }
});

try {
  const response = await api('/api/config');
  const config = await response.json();
  if (!response.ok || !config.ok) throw new Error('读取配置失败');
  if (!config.ffmpeg) {
    for (const panel of panels) {
      if (panel.guide) continue;
      panel.formats.querySelector('[value="mp3"]').disabled = true;
      panel.formats.querySelector('[value="m4a"]').checked = true;
      panel.warning.hidden = false;
    }
  }
} catch {
  showTask('error', '无法读取应用配置', '请检查应用是否正在运行，或重新启动应用。');
}
