import assert from 'node:assert/strict';
import test from 'node:test';
import { classifySource } from '../app/sources.mjs';

test('识别 QQ 音乐分享文字和客户端短链', () => {
  const page = 'https://y.qq.com/n/ryqq/songDetail/002V7Mbx16SjSl';
  const source = classifySource(`分享歌曲 ${page}（来自 QQ 音乐）`);
  assert.equal(source.kind, 'platform');
  assert.equal(source.name, 'QQ 音乐');
  assert.equal(source.url, page);
  assert.equal(classifySource('https://c6.y.qq.com/base/fcgi-bin/u?__=sample').name, 'QQ 音乐');
});

test('识别网易云音乐歌曲页和短链', () => {
  for (const url of ['https://music.163.com/#/song?id=1923927650', 'https://163cn.tv/sample']) {
    const source = classifySource(url);
    assert.equal(source.kind, 'platform');
    assert.equal(source.name, '网易云音乐');
    assert.equal(source.url, url);
  }
});

test('保留 Suno 歌曲页、短链和 clip ID 的识别', () => {
  const id = '01234567-89ab-cdef-0123-456789abcdef';
  const song = `https://suno.com/song/${id}`;
  for (const input of [id, `${song}?from=share`]) {
    const info = classifySource(input);
    assert.equal(info.kind, 'suno');
    assert.equal(info.id, id);
    assert.equal(info.url, song);
    assert.match(info.message, /官方/);
  }
  assert.equal(classifySource('https://suno.com/s/example').kind, 'suno');
});

test('保留音频直链的查询参数，并拒绝非 HTTP(S) 地址和冒充平台的域名', () => {
  const direct = 'https://assets.example.com/file?token=abc%2Fxyz';
  assert.equal(classifySource(direct).url, direct);
  assert.equal(classifySource('https://y.qq.com.example.net/song.mp3').kind, 'direct');
  assert.equal(classifySource('https://music.163.com.example.net/song?id=1').kind, 'direct');
  assert.equal(classifySource('file:///C:/music/song.mp3'), null);
  assert.equal(classifySource('https://account:secret@y.qq.com/song'), null);
});
