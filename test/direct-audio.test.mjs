import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { downloadDirectAudio, isPublicAddress, resolveDirectTarget } from '../app/direct-audio.mjs';
import { saveWithoutOverwrite } from '../app/save-audio.mjs';

const demoUrl = 'https://files.example.com/demo.wav';
const publicDns = async () => [{ address: '8.8.8.8', family: 4 }];
const wav = Buffer.from('RIFFxxxxWAVEfmt-local-test', 'ascii');

function reply(statusCode, headers, chunks = []) {
  return Object.assign(Readable.from(chunks), { statusCode, headers });
}

async function workspace(t) {
  const folder = await mkdtemp(path.join(os.tmpdir(), 'suno-audio-test-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  return folder;
}

test('限制直链到公网 IPv4 和 IPv6 范围', () => {
  for (const address of ['127.0.0.1', '10.0.0.3', '169.254.0.5', '192.0.2.2', '::1', '::ffff:8.8.8.8', '2001:db8::1', 'ff02::1']) {
    assert.equal(isPublicAddress(address), false);
  }
  for (const address of ['8.8.8.8', '2606:4700:4700::1111']) assert.equal(isPublicAddress(address), true);
});

test('拒绝含有非公网地址的解析结果并固定公网结果', async () => {
  await assert.rejects(resolveDirectTarget(demoUrl, async () => [
    { address: '8.8.8.8', family: 4 }, { address: '127.0.0.1', family: 4 },
  ]), /公网/);
  const result = await resolveDirectTarget(demoUrl, publicDns);
  assert.equal(result.address, '8.8.8.8');
  assert.equal(result.family, 4);
  assert.equal(result.url.href, demoUrl);
});

test('逐跳检查地址，平台和非公网跳转不发出请求', async t => {
  const folder = await workspace(t);
  for (const location of ['https://suno.com/song/demo', 'https://localhost/demo.wav']) {
    let sent = 0;
    const file = path.join(folder, 'target');
    await assert.rejects(downloadDirectAudio(demoUrl, file, {
      lookupHost: async name => name === 'localhost' ? [{ address: '127.0.0.1', family: 4 }] : publicDns(),
      request: async () => {
        sent++;
        return reply(302, { location });
      },
    }), /公网|官方/);
    assert.equal(sent, 1);
  }
  assert.deepEqual(await readdir(folder), []);
});

test('处理跨读取块的文件头并保持音频字节一致', async t => {
  const folder = await workspace(t);
  const file = path.join(folder, 'target');
  const result = await downloadDirectAudio(demoUrl, file, {
    lookupHost: publicDns,
    request: async () => reply(200, { 'content-type': 'audio/wav', 'content-length': String(wav.length) },
      [wav.subarray(0, 4), wav.subarray(4, 12), wav.subarray(12)]),
  });
  assert.equal(result.extension, 'wav');
  assert.equal(result.bytes, wav.length);
  assert.deepEqual(await readFile(file), wav);
});

test('检查响应声明和流式体积，失败后清理临时文件', async t => {
  const folder = await workspace(t);
  const file = path.join(folder, 'target');
  for (const headers of [{ 'content-type': 'audio/wav', 'content-length': '100' }, { 'content-type': 'audio/wav' }]) {
    await assert.rejects(downloadDirectAudio(demoUrl, file, {
      limit: 16, lookupHost: publicDns,
      request: async () => reply(200, headers, [wav.subarray(0, 12), wav.subarray(12)]),
    }), /体积上限/);
    assert.deepEqual(await readdir(folder), []);
  }
});

test('并发同名保存会编号并保留原文件', async t => {
  const folder = await workspace(t);
  const input = path.join(folder, 'input');
  const output = path.join(folder, 'demo.wav');
  await writeFile(input, wav);
  await writeFile(output, '原文件');
  const files = await Promise.all(Array.from({ length: 2 }, () => saveWithoutOverwrite(input, output)));
  assert.deepEqual(files.sort(), [path.join(folder, 'demo (2).wav'), path.join(folder, 'demo (3).wav')]);
  assert.equal(await readFile(output, 'utf8'), '原文件');
  for (const file of files) assert.deepEqual(await readFile(file), wav);
});
