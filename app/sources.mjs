const clipIdPattern = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const clipIdOnly = new RegExp(`^${clipIdPattern}$`, 'i');
const songPath = new RegExp(`^/song/(${clipIdPattern})/?$`, 'i');

function isHost(host, domain) {
  return host === domain || host.endsWith(`.${domain}`);
}

function sunoPage(url, id = null) {
  return { kind: 'suno', name: 'Suno', id, url, message: '在 Suno 的作品菜单中查看你的官方下载选项。' };
}

export function isPlatformMediaHost(host) {
  return ['suno.com', 'suno.ai', 'y.qq.com', 'music.qq.com', 'qqmusic.qq.com', 'music.tc.qq.com',
    'music.163.com', 'music.126.net', '163cn.tv'].some(domain => isHost(host.toLowerCase(), domain));
}

function platformPage(name, url) {
  return {
    kind: 'platform',
    name,
    url: url.href,
    message: `请在${name}的官方客户端查看歌曲的下载选项。已有授权音频直链时，可粘贴直链保存。`,
  };
}

export function classifySource(input) {
  const text = typeof input === 'string' ? input.trim() : '';
  if (clipIdOnly.test(text)) {
    return sunoPage('https://suno.com/song/' + text, text);
  }

  const match = text.match(/https?:\/\/[^\s<>"'，。！？、（）《》]+/i)?.[0];
  const link = match === text ? match : match?.replace(/[),.;]+$/, '');
  if (!link) return null;
  let url;
  try { url = new URL(link); } catch { return null; }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;

  const host = url.hostname.replace(/\.$/, '');
  if (isHost(host, 'y.qq.com') || host === 'music.qq.com') {
    return platformPage('QQ 音乐', url);
  }
  if (isHost(host, 'music.163.com') || isHost(host, '163cn.tv') || isHost(host, 'music.126.net')) {
    if (isHost(host, 'music.126.net')) return platformPage('网易云音乐', new URL('https://music.163.com/'));
    return platformPage('网易云音乐', url);
  }

  const song = songPath.exec(url.pathname);
  if (isHost(host, 'suno.com') || isHost(host, 'suno.ai')) {
    if (song) return sunoPage('https://suno.com/song/' + song[1], song[1]);
    if (/^\/s\/[a-z0-9_-]+\/?$/i.test(url.pathname)) return sunoPage('https://suno.com' + url.pathname);
    return sunoPage('https://suno.com/');
  }

  if (isPlatformMediaHost(host)) {
    return platformPage('QQ 音乐', new URL('https://y.qq.com/'));
  }
  return { kind: 'direct', name: '音频直链', url: url.href };
}
