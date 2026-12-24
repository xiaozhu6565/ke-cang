import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { clearCache } from '../src/cache.mjs';

function makeFakeData() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-cache-'));
  const data = path.join(root, 'data');
  fs.mkdirSync(path.join(data, '.browser-profile', 'Default'), { recursive: true });
  fs.writeFileSync(path.join(data, '.browser-profile', 'Default', 'Cookies'), 'fake');
  fs.mkdirSync(path.join(data, 'capture'), { recursive: true });
  fs.writeFileSync(path.join(data, 'capture', 'raw-all.json'), '[]');
  for (const f of ['session.json', 'nodes.json', 'node-resources.json', 'resources.json', 'download-report.json']) {
    fs.writeFileSync(path.join(data, f), '{}');
  }
  fs.mkdirSync(path.join(data, 'downloads'), { recursive: true });
  fs.writeFileSync(path.join(data, 'downloads', '课件.pptx'), 'kept');
  fs.writeFileSync(path.join(root, '重要文件.txt'), 'outside');
  return { root, data };
}

test('清空缓存默认保留已下载文件与 data 外文件', () => {
  const { root, data } = makeFakeData();
  try {
    const r = clearCache(data);
    assert.equal(r.failed.length, 0);
    assert.ok(r.removed.includes('.browser-profile'));
    assert.ok(r.removed.includes('resources.json'));
    assert.ok(!r.removed.includes('downloads'));
    assert.equal(fs.existsSync(path.join(data, 'session.json')), false);
    assert.equal(fs.existsSync(path.join(data, 'downloads', '课件.pptx')), true);
    assert.equal(fs.readFileSync(path.join(root, '重要文件.txt'), 'utf8'), 'outside');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('--all 连已下载文件一起清空，仍不触碰 data 外文件', () => {
  const { root, data } = makeFakeData();
  try {
    const r = clearCache(data, { includeDownloads: true });
    assert.equal(r.failed.length, 0);
    assert.ok(r.removed.includes('downloads'));
    assert.equal(fs.existsSync(path.join(data, 'downloads')), false);
    assert.equal(fs.existsSync(path.join(root, '重要文件.txt')), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('清理命令拒绝带值的 --all 和未知参数，且不受损坏的会话设置影响', () => {
  const { root, data } = makeFakeData();
  const cli = fileURLToPath(new URL('../bin/ke-cang.mjs', import.meta.url));
  const run = (...args) => spawnSync(process.execPath, [cli, 'clear', '--data', data, ...args], {
    encoding: 'utf8',
    timeout: 5000,
  });
  const saved = path.join(data, 'downloads', '课件.pptx');
  const session = path.join(data, 'session.json');
  try {
    assert.equal(run('--all=false').status, 1);
    assert.equal(run('--all', 'false').status, 1);
    assert.equal(run('--all', '--unknown').status, 1);
    assert.ok(fs.existsSync(session));
    assert.ok(fs.existsSync(saved));

    fs.writeFileSync(session, '{"port":"invalid"}');
    assert.equal(run().status, 0);
    assert.equal(fs.existsSync(session), false);
    assert.ok(fs.existsSync(saved));
    assert.equal(run('--all').status, 0);
    assert.equal(fs.existsSync(saved), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
