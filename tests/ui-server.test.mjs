import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { validateStep, createUiServer } from '../src/ui-server.mjs';

const course = 'https://ai-smart-course-student-pro.zhihuishu.com/learnPage/1/2/3';

async function browserHeaders(base) {
  const html = await fetch(base + '/');
  assert.equal(html.status, 200);
  const page = await html.text();
  assert.match(page, /课藏/);
  return {
    'X-Ke-Cang-Token': page.match(/name="ke-cang-token" content="([a-f0-9]+)"/)[1],
    'Content-Type': 'application/json',
  };
}

test('界面命令白名单校验', () => {
  assert.deepEqual(
    validateStep({ cmd: 'init', args: ['--url', course] }),
    { cmd: 'init', args: ['--url', course] },
  );
  assert.deepEqual(validateStep({ cmd: 'fetch', args: [] }), { cmd: 'fetch', args: [] });
  assert.throws(() => validateStep({ cmd: 'rm' }), /不允许的命令/);
  assert.throws(() => validateStep({ cmd: 'playlist' }), /不允许的命令/);
  assert.throws(() => validateStep({ cmd: 'fetch', args: ['--data', 'x'] }), /不允许的参数/);
  assert.throws(() => validateStep({ cmd: 'init', args: ['--url', course, '--browser', 'x'] }), /课程页地址/);
  assert.throws(() => validateStep({ cmd: 'init', args: ['--url', 'https://example.invalid/learnPage/1/2/3'] }), /课程页地址/);
});

test('本地界面服务：首页、状态与非法请求拒绝', async () => {
  const ui = createUiServer();
  await new Promise((r) => ui.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${ui.server.address().port}`;
  try {
    const headers = await browserHeaders(base);
    const example = await fetch(base + '/course-url-example.png');
    assert.equal(example.status, 200);
    assert.equal(example.headers.get('content-type'), 'image/png');
    assert.equal(Buffer.from(await example.arrayBuffer()).subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    assert.equal((await fetch(base + '/api/state')).status, 403);
    assert.equal((await fetch(base + '/api/state', { headers: { ...headers, Origin: 'https://example.invalid' } })).status, 403);

    const state = await (await fetch(base + '/api/state', { headers })).json();
    assert.equal(state.busy, false);
    assert.equal(typeof state.data.nodes, 'number');
    assert.ok(Array.isArray(state.lines));

    const bad = await fetch(base + '/api/run', {
      method: 'POST',
      headers,
      body: JSON.stringify({ cmd: 'evil' }),
    });
    assert.equal(bad.status, 400);

    const stopIdle = await (await fetch(base + '/api/stop', { method: 'POST', headers })).json();
    assert.equal(stopIdle.ok, false);

    const emptyPick = await fetch(base + '/api/download', {
      method: 'POST',
      headers,
      body: JSON.stringify({ ids: [] }),
    });
    assert.equal(emptyPick.status, 400);
  } finally {
    await new Promise((r) => ui.server.close(r));
  }
});

test('本地界面服务：/api/clear-cache 清理缓存并保留下载', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-ui-cache-'));
  const data = path.join(root, 'data');
  fs.mkdirSync(path.join(data, 'downloads'), { recursive: true });
  fs.writeFileSync(path.join(data, 'resources.json'), '{}');
  fs.writeFileSync(path.join(data, 'downloads', '课件.pptx'), 'kept');
  const ui = createUiServer({ dataDir: data });
  await new Promise((r) => ui.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${ui.server.address().port}`;
  try {
    const headers = await browserHeaders(base);
    const before = await (await fetch(base + '/api/state', { headers })).json();
    assert.ok(before.data.cacheItems >= 1);
    assert.equal(before.data.downloads, 1);

    const r = await fetch(base + '/api/clear-cache', {
      method: 'POST', headers, body: JSON.stringify({ all: false }),
    });
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.ok(body.removed.includes('resources.json'));
    assert.equal(fs.existsSync(path.join(data, 'resources.json')), false);
    assert.equal(fs.existsSync(path.join(data, 'downloads', '课件.pptx')), true);

    const after = await (await fetch(base + '/api/state', { headers })).json();
    assert.equal(after.data.cacheItems, 0);
  } finally {
    await new Promise((r) => ui.server.close(r));
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('界面只列出当前课程的资源，且状态响应不包含下载地址', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-ui-scope-'));
  const file = 'https://example.invalid/asset.pptx?ticket=synthetic';
  const courseA = { courseId: '1', classId: '3' };
  const courseB = { courseId: '1', classId: '4' };
  const writeSession = (session) => fs.writeFileSync(path.join(dir, 'session.json'), JSON.stringify(session));
  writeSession(courseB);
  fs.writeFileSync(path.join(dir, 'resources.json'), JSON.stringify({
    ...courseA, resources: [{ url: file, name: '示例课件', suffix: 'pptx' }],
  }));
  const ui = createUiServer({ dataDir: dir });
  await new Promise((resolve) => ui.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${ui.server.address().port}`;
  try {
    const headers = await browserHeaders(base);
    const state = async () => (await fetch(base + '/api/state', { headers })).json();
    assert.deepEqual((await state()).data.items, []);
    writeSession(courseA);
    const items = (await state()).data.items;
    assert.equal(items[0].name, '示例课件');
    assert.match(items[0].id, /^[a-f0-9]+$/);
    assert.doesNotMatch(JSON.stringify(items), /example\.invalid|ticket/);
  } finally {
    await new Promise((resolve) => ui.server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
