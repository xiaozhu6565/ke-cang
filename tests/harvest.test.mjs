import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { runInNewContext } from 'node:vm';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as adapter from '../adapters/zhihuishu-ai.mjs';
import { capture, collect, extractResources, writeResources } from '../src/pipeline.mjs';
import { verifyFile, downloadOne, downloadFilename } from '../src/download.mjs';
import { safeFilename, withExt, parseArgs } from '../src/utils.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

test('all 只进入一次 discover，并在缺少调试浏览器时正常报错', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-cli-'));
  try {
    const result = spawnSync(process.execPath, [
      path.join(__dirname, '../bin/ke-cang.mjs'), 'all', '--data', dir,
    ], { encoding: 'utf8', timeout: 5000 });
    assert.equal(result.status, 1);
    assert.equal((result.stdout.match(/=== discover ===/g) || []).length, 1);
    assert.match(result.stderr, /请先执行 init/);
  } finally {
    fs.rmdirSync(dir);
  }
});

test('all 处理从课程入口跳到学习页并完成课件下载', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-cli-all-'));
  const profile = path.join(dir, '.browser-profile');
  const target = adapter.nodeUrl({ courseId: '1', nodeUid: '2', classId: '3' });
  const entry = adapter.entryUrl({ courseId: '1', classId: '3', nodeUid: null });
  const browser = 'ws://127.0.0.1:9333/devtools/browser/fixture';
  const asset = 'https://example.invalid/sample.pptx';
  const preload = `
    globalThis.fetch = async (input) => {
      const url = String(input);
      if (url.endsWith('/json/version')) return Response.json({ webSocketDebuggerUrl: ${JSON.stringify(browser)} });
      if (url.endsWith('/json/list')) return Response.json([{
        type: 'page', url: ${JSON.stringify(entry)},
        webSocketDebuggerUrl: 'ws://127.0.0.1:9333/devtools/page/fixture'
      }]);
      if (url === ${JSON.stringify(asset)}) return new Response('PK-ppt/slides/slide1.xml');
      throw new Error('Unexpected request');
    };
    globalThis.WebSocket = class extends EventTarget {
      constructor() {
        super();
        queueMicrotask(() => this.dispatchEvent(new Event('open')));
      }
      send(raw) {
        const { id, method, params } = JSON.parse(raw);
        if (method === 'Page.addScriptToEvaluateOnNewDocument') this.hook = params.source;
        let result = {};
        if (method === 'Runtime.evaluate') {
          let value;
          if (params.expression === 'performance.timeOrigin') value = 1;
          else if (this.hook.includes('get-course-knowledge-dic')) value = JSON.stringify({
            data: { themeList: [{ subThemeList: [{ knowledgeList: [{ knowledgeId: '2', knowledgeName: '示例' }] }] }] }
          });
          else value = JSON.stringify({ data: { resourceList: [{ resourcesDetail: {
            resourcesUrl: ${JSON.stringify(asset)}, resourcesSuffix: 'pptx', resourcesName: '示例课件'
          } }] } });
          result = { result: { value: typeof value === 'string' ? { url: ${JSON.stringify(target.split('?')[0])}, body: value } : value } };
        }
        queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id, result }) })));
      }
      close() { this.dispatchEvent(new Event('close')); }
    };
  `;
  try {
    fs.mkdirSync(profile);
    fs.writeFileSync(path.join(profile, '.courseharvest-devtools.json'), JSON.stringify({ endpoint: browser }));
    fs.writeFileSync(path.join(dir, 'session.json'), JSON.stringify({ courseId: '1', classId: '3', nodeUid: null }));
    const result = spawnSync(process.execPath, [
      '--import', 'data:text/javascript,' + encodeURIComponent(preload),
      path.join(__dirname, '../bin/ke-cang.mjs'), 'all', '--data', dir, '--wait', '10', '--timeout', '10',
    ], { encoding: 'utf8', timeout: 5000 });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual([...result.stdout.matchAll(/^=== (\w+) ===$/gm)].map((match) => match[1]), [
      'discover', 'fetch', 'download',
    ]);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'session.json'), 'utf8')).nodeUid, '2');
    const [file] = fs.readdirSync(path.join(dir, 'downloads'));
    assert.match(file, /\.pptx$/);
    assert.equal(fs.readFileSync(path.join(dir, 'downloads', file), 'utf8'), 'PK-ppt/slides/slide1.xml');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('清单检测拒绝跳到其他班级的页面', async () => {
  const entry = adapter.entryUrl({ courseId: '1', classId: '3' });
  const other = adapter.nodeUrl({ courseId: '1', classId: '4', nodeUid: '2' });
  const cdp = {
    send: async () => {},
    eval: async (expression) => expression === 'performance.timeOrigin'
      ? 1 : { url: other, body: '{"data":{"themeList":[]}}' },
  };
  await assert.rejects(capture(cdp, adapter, entry, 10), /重载后未停在对应的课程页/);
});

test('断点只复用同一课程和班级，失败节点保留待重试状态', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-course-'));
  const outFile = path.join(dir, 'checkpoint.json');
  const resourcesOut = path.join(dir, 'resources.json');
  const nodes = [{ id: '1', name: '示例知识点' }];
  let navigations = 0;
  let currentUrl;
  let payload = JSON.stringify({
    data: { resourceList: [{ resourcesDetail: {
      resourcesUrl: 'https://example.invalid/lesson.pptx', resourcesName: '示例',
    } }] },
  });
  const cdp = {
    send: async (method, params) => {
      if (method === 'Page.navigate') {
        navigations++;
        currentUrl = params.url.split('?')[0];
      }
    },
    eval: async (expression) => expression === 'performance.timeOrigin' ? 1 : { url: currentUrl, body: payload },
  };
  const run = (classId) => collect(cdp, adapter, {
    courseId: '10', classId, nodes, outFile, resourcesOut, timeoutMs: 10,
  });
  const summary = () => JSON.parse(fs.readFileSync(resourcesOut, 'utf8'));
  try {
    await run('20');
    assert.equal(summary().resources.length, 1);
    await run('20');
    assert.equal(navigations, 1);
    payload = JSON.stringify({ data: null });
    await run('30');
    assert.equal(summary().partial, true);
    assert.equal(summary().pending, 1);
    assert.deepEqual(summary().resources, []);
    payload = JSON.stringify({ data: { resourceList: [] } });
    await run('30');
    assert.equal(navigations, 3);
    assert.equal(summary().partial, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('观察钩子只保留指定接口的响应文本', async () => {
  const sample = fs.readFileSync(path.join(__dirname, '../src/hook.js'), 'utf8');
  const endpoint = adapter.apiOrigin + '/run/' + adapter.resourceApi;
  // 构造具有最终响应 URL 的浏览器响应。
  const page = {
    fetch: async (input) => ({ ok: true, url: input, clone: () => new Response('synthetic') }),
  };
  page.top = page;
  class XMLHttpRequest { send() {} }
  runInNewContext(`${sample.trim()}(config);`, {
    window: page, location: new URL(adapter.origin), XMLHttpRequest, URL,
    config: { origin: adapter.origin, apiOrigin: adapter.apiOrigin, endpoint: adapter.resourceApi },
  });
  await page.fetch(endpoint + '-other', { body: 'unrelated' });
  await page.fetch('https://example.invalid/' + adapter.resourceApi);
  assert.equal(page.__apiLog.length, 0);
  await page.fetch(endpoint, { headers: { Authorization: 'synthetic-secret' }, body: 'synthetic-request' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(JSON.stringify(page.__apiLog), '[{"t":"synthetic"}]');
});

test('下载文件名按资源区分，并拒绝无效后缀', () => {
  const a = { name: '同名', suffix: 'pptx', url: 'https://example.invalid/a' };
  assert.notEqual(downloadFilename(a), downloadFilename({ ...a, url: 'https://example.invalid/b' }));
  assert.throws(() => downloadFilename({ ...a, suffix: '../pptx' }), /无效的文件后缀/);
});

test('适配器 URL 解析与地址生成', () => {
  const learn = 'https://ai-smart-course-student-pro.zhihuishu.com/learnPage/1111111111111111111/2222222222222222222/333333?catalogActiveTab=personal';
  assert.deepEqual(adapter.parseUrl(learn), {
    courseId: '1111111111111111111',
    nodeUid: '2222222222222222222',
    classId: '333333',
  });
  assert.equal(adapter.entryUrl(adapter.parseUrl(learn)), learn);
  assert.match(adapter.nodeUrl({ courseId: '1', classId: '2', nodeUid: '3' }), /\/learnPage\/1\/3\/2/);
  assert.deepEqual(
    adapter.parseUrl('https://ai-smart-course-student-pro.zhihuishu.com/singleCourse/knowledgeStudy/123/456'),
    { courseId: '123', classId: '456', nodeUid: null },
  );
  assert.equal(adapter.matchUrl(learn), true);
  assert.equal(adapter.matchUrl('https://example.com'), false);
  assert.deepEqual(adapter.parseUrl(learn.replace('https://', 'https://user@')), {});
  assert.throws(() => adapter.nodeUrl({ courseId: '1', classId: '2', nodeUid: '../other' }), /有效的课程/);
});

test('清单与资源响应解析', () => {
  const manifest = JSON.stringify({
    data: {
      themeList: [{
        themeName: '数据库概述',
        subThemeList: [{
          themeName: 'default',
          knowledgeList: [{ knowledgeId: 101, knowledgeName: '数据管理技术的发展', resourceCount: 1 }],
        }],
      }],
    },
  });
  const nodes = adapter.parseManifest(manifest);
  assert.equal(nodes.length, 1);
  assert.equal(nodes[0].id, '101');
  assert.equal(nodes[0].theme, '数据库概述');

  const res = JSON.stringify({
    data: {
      resourceList: [{
        resourcesDetail: {
          resourcesUrl: 'https://example.invalid/a.pptx',
          resourcesName: '第1章.pptx',
          resourcesSuffix: 'pptx',
          resourcesSize: '12345',
          resourcesUid: 'uid-1',
        },
      }],
    },
  });
  const items = adapter.parseResources(res).map((r) => adapter.normalizeResource(r, nodes[0]));
  assert.equal(items.length, 1);
  assert.equal(items[0].size, 12345);
  assert.equal(items[0].chapter, '数据库概述');
});

test('离线回归：79 个知识点按直链去重得到 14 个唯一资源', () => {
  const collected = JSON.parse(
    fs.readFileSync(path.join(__dirname, 'fixtures', 'node-resources.json'), 'utf8'),
  );
  assert.equal(Object.keys(collected).length, 79);
  const resources = extractResources(collected, adapter);
  assert.equal(resources.length, 14);
  const bySuffix = resources.reduce((acc, r) => ((acc[r.suffix] = (acc[r.suffix] || 0) + 1), acc), {});
  assert.deepEqual(bySuffix, { pptx: 11, mp4: 3 });
  // 同一个 PPT 被多个知识点引用时应合并节点名，而不是重复条目
  const shared = resources.find((r) => r.nodes.length > 1);
  assert.ok(shared, '应存在跨节点复用的资源');
  assert.equal(new Set(resources.map((r) => r.url)).size, 14);
});

test('中途中断时已检测资源仍可汇总下载', () => {
  const all = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'node-resources.json'), 'utf8'));
  const keys = Object.keys(all).slice(0, 10);
  const partial = Object.fromEntries(keys.map((k) => [k, all[k]]));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-partial-'));
  try {
    const out = path.join(dir, 'resources.json');
    const list = writeResources(partial, adapter, out, { courseId: '1', classId: '2', partial: true });
    const saved = JSON.parse(fs.readFileSync(out, 'utf8'));
    assert.equal(saved.partial, true);
    assert.ok(list.length > 0 && list.length <= 14);
    assert.equal(new Set(list.map((r) => r.url)).size, list.length);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('文件校验：pptx 与 mp4 头及结构', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-verify-'));
  try {
    const pptx = path.join(dir, 'ok.pptx');
    // 构造最小可识别样本：PK 头 + 尾部 central directory 中的幻灯片条目名
    fs.writeFileSync(pptx, Buffer.concat([
      Buffer.from('PK\x03\x04'),
      Buffer.alloc(64),
      Buffer.from('ppt/slides/slide1.xml'),
    ]));
    assert.equal(verifyFile(pptx, 'pptx', fs.statSync(pptx).size), fs.statSync(pptx).size);
    assert.throws(() => verifyFile(pptx, 'pptx', fs.statSync(pptx).size + 1), /大小不符/);

    const bad = path.join(dir, 'bad.pptx');
    fs.writeFileSync(bad, Buffer.from('not a zip'));
    assert.throws(() => verifyFile(bad, 'pptx', 0), /PK/);

    const mp4 = path.join(dir, 'ok.mp4');
    const h = Buffer.alloc(16);
    h.write('ftyp', 4, 'ascii');
    fs.writeFileSync(mp4, h);
    assert.equal(verifyFile(mp4, 'mp4', 16), 16);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('下载器检查文件标记、复用成品并验证 Range 续传', async () => {
  const payload = Buffer.concat([
    Buffer.from('PK\x03\x04'),
    Buffer.alloc(2048, 0x41),
    Buffer.from('ppt/slides/slide1.xml'),
  ]);
  const ranges = [];
  let wrongRange = false;
  const server = http.createServer((req, res) => {
    const range = req.headers.range;
    res.setHeader('ETag', '"fixture-v1"');
    if (range) {
      ranges.push({ range, validator: req.headers['if-range'] });
      const start = Number(range.match(/bytes=(\d+)-/)?.[1] || 0);
      const part = payload.subarray(start);
      res.writeHead(206, { 'Content-Length': part.length, 'Content-Range': `bytes ${wrongRange ? 0 : start}-${payload.length - 1}/${payload.length}` });
      res.end(part);
    } else {
      res.writeHead(200, { 'Content-Length': payload.length });
      res.end(payload);
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}/ok.pptx`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-dl-'));
  try {
    const item = { url, name: '测试课件', suffix: 'pptx', size: payload.length };
    const r1 = await downloadOne(item, { outDir: dir });
    assert.equal(r1.status, 'ok');
    assert.equal(fs.statSync(r1.file).size, payload.length);
    const r2 = await downloadOne(item, { outDir: dir });
    assert.equal(r2.status, 'skip');

    // 删除成品并人为截断 .part，验证 Range 续传
    fs.unlinkSync(r1.file);
    const part = r1.file + '.part';
    fs.writeFileSync(part, payload.subarray(0, 40));
    fs.writeFileSync(r1.file + '.resume.part', JSON.stringify({ etag: '"fixture-v1"' }));
    const r3 = await downloadOne(item, { outDir: dir });
    assert.equal(r3.status, 'ok');
    assert.equal(fs.statSync(r3.file).size, payload.length);
    assert.equal(fs.existsSync(part), false);
    assert.deepEqual(ranges, [{ range: 'bytes=40-', validator: '"fixture-v1"' }]);

    wrongRange = true;
    fs.unlinkSync(r1.file);
    fs.writeFileSync(part, Buffer.alloc(40));
    fs.writeFileSync(r1.file + '.resume.part', JSON.stringify({ etag: '"fixture-v1"' }));
    const fallback = await downloadOne(item, { outDir: dir });
    assert.equal(fallback.status, 'ok');
    assert.deepEqual(fs.readFileSync(fallback.file), payload);
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('工具函数：文件名清洗、后缀补齐、参数解析', () => {
  assert.equal(safeFilename('第1章: 数据库/表?'), '第1章_ 数据库_表_');
  assert.equal(withExt('视频一.mp4', 'mp4'), '视频一.mp4');
  assert.equal(withExt('视频一', 'mp4'), '视频一.mp4');
  assert.deepEqual(parseArgs(['download', '--types', 'pptx,mp4', '--concurrency=4', '--no-resume']), {
    types: 'pptx,mp4',
    concurrency: '4',
    'no-resume': true,
  });
});
