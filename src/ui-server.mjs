/**
 * 本地图形界面服务：仅监听 127.0.0.1，命令走白名单，不接受任意 shell 输入。
 * 界面将 bin/ke-cang.mjs 的命令串成可视化步骤。
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { downloadAll, downloadFilename, resourceKey } from './download.mjs';
import { clearCache, CACHE_TARGETS } from './cache.mjs';
import { readJson, writeJson } from './utils.mjs';
import { sameCourse } from './pipeline.mjs';
import { parseUrl } from '../adapters/zhihuishu-ai.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'bin', 'ke-cang.mjs');
const UI_HTML = path.join(ROOT, 'ui', 'index.html');
const COURSE_URL_EXAMPLE = path.join(ROOT, 'ui', 'course-url-example.png');

const ALLOWED = new Set(['init', 'discover', 'fetch']);

/** 白名单校验：防止界面请求被篡改成任意命令或参数 */
export function validateStep(step) {
  if (!step || !ALLOWED.has(step.cmd)) throw new Error('不允许的命令');
  const args = step.args ?? [];
  if (!Array.isArray(args)) throw new Error('参数格式错误');
  if (step.cmd === 'init') {
    if (args.length !== 2 || args[0] !== '--url' || typeof args[1] !== 'string' || !parseUrl(args[1]).courseId) {
      throw new Error('请提供有效的智慧树 AI 课程页地址');
    }
  } else if (args.length) {
    throw new Error('不允许的参数');
  }
  return { cmd: step.cmd, args };
}

function overview(dataDir) {
  const read = (f, fallback = null) => {
    try { return JSON.parse(fs.readFileSync(path.join(dataDir, f), 'utf8')); } catch { return fallback; }
  };
  const session = read('session.json');
  const nodesCache = read('nodes.json');
  const resourcesCache = read('resources.json');
  const nodes = sameCourse(nodesCache, session) ? nodesCache : null;
  const resources = sameCourse(resourcesCache, session) ? resourcesCache : null;
  const outDir = path.join(dataDir, 'downloads');
  let files = [];
  try {
    files = fs.readdirSync(outDir, { withFileTypes: true })
      .filter((f) => f.isFile() && !f.name.endsWith('.part')).map((f) => f.name);
  } catch { /* 尚无下载目录 */ }
  const itemList = (resources?.resources || []).map((r) => {
    let fname;
    try { fname = downloadFilename(r); } catch { /* 无效条目不会显示为已下载 */ }
    return {
      id: resourceKey(r),
      name: r.name,
      suffix: r.suffix || '',
      size: Number(r.size) || 0,
      nodes: r.nodes || [],
      chapter: r.chapter || null,
      done: files.includes(fname),
    };
  });
  return {
    courseId: session?.courseId || null,
    classId: session?.classId || null,
    nodes: nodes?.nodes?.length || 0,
    resources: itemList.length,
    hasResourceList: Boolean(resources),
    items: itemList,
    partial: Boolean(resources?.partial),
    downloads: files.length,
    hasProfile: fs.existsSync(path.join(dataDir, '.browser-profile')),
    cacheItems: CACHE_TARGETS.filter((p) => fs.existsSync(path.join(dataDir, p))).length,
  };
}

export function createUiServer({ onQuit = () => {}, dataDir = path.join(ROOT, 'data') } = {}) {
  const token = randomBytes(32).toString('hex');
  const state = {
    busy: false,
    step: null,
    stepIndex: 0,
    stepTotal: 0,
    lines: [],
    lastExit: null,
    stopped: false,
  };
  let currentProc = null;

  const pushLine = (kind, text) => {
    for (const line of String(text).split(/\r?\n/)) {
      if (!line.trim()) continue;
      state.lines.push({ kind, text: line.slice(0, 600) });
    }
    if (state.lines.length > 600) state.lines.splice(0, state.lines.length - 600);
  };

  const runOne = (step) => new Promise((resolve) => {
    state.step = step.cmd;
    pushLine('sys', `> ke-cang ${step.cmd}`);
    const p = spawn(process.execPath, [CLI, step.cmd, ...step.args, `--data=${dataDir}`], {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    currentProc = p;
    p.stdout.on('data', (d) => pushLine('out', d));
    p.stderr.on('data', (d) => pushLine('err', d));
    p.on('close', (code) => {
      currentProc = null;
      state.lastExit = code ?? 1;
      resolve(code ?? 1);
    });
    p.on('error', (e) => {
      pushLine('err', String(e.message));
      currentProc = null;
      state.lastExit = 1;
      resolve(1);
    });
  });

  const sendJson = (res, code, obj) => {
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(obj));
  };

  const readBody = (req) => new Promise((resolve, reject) => {
    let body = '';
    let bytes = 0;
    req.setEncoding('utf8');
    req.on('data', (c) => {
      bytes += Buffer.byteLength(c);
      if (bytes > 64 * 1024) {
        reject(new Error('请求体过大'));
        return;
      }
      body += c;
    });
    req.on('end', () => {
      try {
        const payload = JSON.parse(body);
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error();
        resolve(payload);
      } catch { reject(new Error('JSON 格式错误')); }
    });
    req.on('error', reject);
  });

  const server = http.createServer(async (req, res) => {
    try {
      const authority = `127.0.0.1:${server.address().port}`;
      const origin = 'http://' + authority;
      if (req.headers.host !== authority || (req.headers.origin && req.headers.origin !== origin)) {
        sendJson(res, 403, { error: '请求来源无效' });
        return;
      }
      const url = new URL(req.url, origin);
      if (url.origin !== origin || (url.pathname.startsWith('/api/') && req.headers['x-ke-cang-token'] !== token)) {
        sendJson(res, 403, { error: '请求会话无效' });
        return;
      }
      if (req.method === 'POST' && req.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
        sendJson(res, 415, { error: '请发送 JSON 请求' });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/') {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'Content-Security-Policy': "frame-ancestors 'none'",
        });
        res.end(fs.readFileSync(UI_HTML, 'utf8').replace('__KE_CANG_TOKEN__', token));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/course-url-example.png') {
        const image = fs.readFileSync(COURSE_URL_EXAMPLE);
        res.writeHead(200, { 'Content-Type': 'image/png', 'X-Content-Type-Options': 'nosniff' });
        res.end(image);
        return;
      }
      if (req.method === 'GET' && url.pathname === '/favicon.ico') {
        res.writeHead(204); res.end(); return;
      }
      if (req.method === 'GET' && url.pathname === '/api/state') {
        sendJson(res, 200, { ...state, data: overview(dataDir) });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/run') {
        if (state.busy) { sendJson(res, 409, { error: '已有任务在运行' }); return; }
        const body = await readBody(req);
        if (state.busy) { sendJson(res, 409, { error: '已有任务在运行' }); return; }
        const steps = (body.steps || (body.cmd ? [body] : [])).map(validateStep);
        if (!steps.length) { sendJson(res, 400, { error: '没有可执行步骤' }); return; }
        state.busy = true;
        state.lines = [];
        state.lastExit = null;
        state.stopped = false;
        state.stepIndex = 0;
        state.stepTotal = steps.length;
        sendJson(res, 202, { ok: true });
        // 后台顺序执行，页面通过 /api/state 轮询进度
        (async () => {
          try {
            for (const step of steps) {
              state.stepIndex++;
              const code = await runOne(step);
              if (code !== 0) break;
            }
            pushLine('sys', state.stopped
              ? '✓ 已停止检测，之前检测到的资源仍可在下方勾选下载'
              : state.lastExit === 0 ? '✓ 全部完成' : `✗ 执行结束（退出码 ${state.lastExit}）`);
          } finally {
            state.busy = false;
            state.step = null;
          }
        })();
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/stop') {
        if (!state.busy || !currentProc) { sendJson(res, 200, { ok: false, reason: '当前没有运行中的任务' }); return; }
        state.stopped = true;
        pushLine('sys', '正在停止…已检测到的资源会保留');
        currentProc.kill();
        sendJson(res, 200, { ok: true });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/download') {
        if (state.busy) { sendJson(res, 409, { error: '已有任务在运行' }); return; }
        const body = await readBody(req);
        if (state.busy) { sendJson(res, 409, { error: '已有任务在运行' }); return; }
        const session = readJson(path.join(dataDir, 'session.json'));
        const cache = readJson(path.join(dataDir, 'resources.json'));
        const all = sameCourse(cache, session) ? cache.resources : [];
        const ids = new Set(Array.isArray(body.ids) ? body.ids : []);
        const chosen = all.filter((r) => ids.has(resourceKey(r)));
        if (!chosen.length) { sendJson(res, 400, { error: '请至少勾选一个要下载的文件' }); return; }
        state.busy = true;
        state.lines = [];
        state.lastExit = null;
        state.stopped = false;
        state.step = 'download';
        state.stepIndex = 1;
        state.stepTotal = 1;
        sendJson(res, 202, { ok: true });
        (async () => {
          try {
            pushLine('sys', `准备下载 ${chosen.length} 个文件`);
            const results = await downloadAll(chosen, {
              outDir: path.join(dataDir, 'downloads'),
              concurrency: 3,
              onProgress: () => {},
            });
            writeJson(path.join(dataDir, 'download-report.json'), results);
            let ok = 0;
            for (const r of results) {
              if (r.status === 'ok') ok++;
              pushLine(r.status === 'fail' ? 'err' : 'out',
                `${r.status === 'ok' ? 'OK' : r.status === 'skip' ? '已存在' : 'FAIL'} ${r.name}${r.error ? ': ' + r.error : ''}`);
            }
            state.lastExit = results.some((r) => r.status === 'fail') ? 1 : 0;
            pushLine('sys', state.lastExit === 0 ? `✓ 下载完成（新增 ${ok} 个）` : '✗ 部分文件下载失败，可重新勾选重试');
          } catch (e) {
            pushLine('err', String(e.message || e));
            state.lastExit = 1;
          } finally {
            state.busy = false;
            state.step = null;
          }
        })();
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/open') {
        const dir = path.join(dataDir, 'downloads');
        fs.mkdirSync(dir, { recursive: true });
        const cmd = process.platform === 'win32' ? 'explorer' : process.platform === 'darwin' ? 'open' : 'xdg-open';
        const p = spawn(cmd, [dir], { detached: true, stdio: 'ignore' });
        p.on('error', (e) => pushLine('err', e.message));
        p.unref();
        sendJson(res, 200, { ok: true });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/clear') {
        if (!state.busy) state.lines = [];
        sendJson(res, 200, { ok: true });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/clear-cache') {
        if (state.busy) { sendJson(res, 409, { error: '请先停止当前任务再清理缓存' }); return; }
        const body = await readBody(req);
        if (state.busy) { sendJson(res, 409, { error: '请先停止当前任务再清理缓存' }); return; }
        if (typeof body.all !== 'boolean') { sendJson(res, 400, { error: '请选择清理范围' }); return; }
        const result = clearCache(dataDir, { includeDownloads: body.all });
        pushLine('sys', `清理缓存：${result.removed.length ? result.removed.join('、') : '无缓存'}`
          + (result.includeDownloads ? '（含已下载文件）' : '（保留已下载文件）'));
        for (const f of result.failed) pushLine('err', `无法删除 ${f.path}：${f.error}（请先关闭抓取用的浏览器窗口再试）`);
        sendJson(res, 200, result);
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/quit') {
        sendJson(res, 200, { ok: true });
        if (currentProc) currentProc.kill();
        setTimeout(onQuit, 100);
        return;
      }
      sendJson(res, 404, { error: 'not found' });
    } catch (e) {
      sendJson(res, 400, { error: String(e.message || e) });
    }
  });

  return {
    server,
    stop: () => {
      if (currentProc) currentProc.kill();
      try { server.close(); } catch { /* ignore */ }
    },
  };
}
