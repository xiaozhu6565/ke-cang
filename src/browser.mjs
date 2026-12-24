import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readJson, sleep, writeJson } from './utils.mjs';

/** 跨平台探测本机浏览器，不捆绑任何浏览器二进制 */
export function findBrowser(explicit) {
  if (explicit) {
    if (fs.existsSync(explicit)) return explicit;
    throw new Error(`指定的浏览器不存在: ${explicit}`);
  }
  const candidates = [];
  if (process.platform === 'win32') {
    const pf = process.env.ProgramFiles || 'C:\\Program Files';
    const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    for (const base of [pf, pf86, local]) {
      candidates.push(
        path.join(base, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        path.join(base, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      );
    }
  } else if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    );
  } else {
    candidates.push('/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser');
  }
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error('未找到 Chrome/Edge，请用 --browser 指定浏览器可执行文件路径');
}

async function browserEndpoint(devtools) {
  try {
    const r = await fetch(devtools + '/json/version', { signal: AbortSignal.timeout(1500), redirect: 'error' });
    if (!r.ok) return null;
    const endpoint = URL.parse((await r.json()).webSocketDebuggerUrl ?? '');
    if (endpoint?.protocol === 'ws:' && endpoint.host === new URL(devtools).host
        && endpoint.pathname.startsWith('/devtools/browser/')) return endpoint.href;
  } catch {
    // 浏览器尚未就绪。
  }
  return null;
}

// 沿用旧版本的标记文件名，让改名前已运行的独立浏览器继续可用。
const browserMarker = (profile) => path.join(profile, '.courseharvest-devtools.json');

export async function requireHarvestBrowser(devtools, profile) {
  const endpoint = await browserEndpoint(devtools);
  if (!endpoint || endpoint !== readJson(browserMarker(profile))?.endpoint) {
    throw new Error('未找到此数据目录的课藏调试浏览器，请先执行 init');
  }
}

/**
 * 启动带独立 user-data-dir 的调试浏览器；不触碰用户日常浏览器配置。
 * 若调试端口已在运行则直接复用。
 */
export async function launchBrowser({
  url,
  profile,
  port = 9333,
  browser,
  headless = false,
} = {}) {
  const devtools = `http://127.0.0.1:${port}`;
  const running = await browserEndpoint(devtools);
  if (running) {
    if (running !== readJson(browserMarker(profile))?.endpoint) {
      throw new Error(`调试端口 ${port} 已被其他浏览器占用，请关闭它或为课藏选择其他端口`);
    }
    if (url) {
      const tab = await fetch(devtools + '/json/new?' + encodeURIComponent(url), {
        method: 'PUT', signal: AbortSignal.timeout(5000), redirect: 'error',
      });
      if (!tab.ok) throw new Error(`无法在独立浏览器中打开课程页（HTTP ${tab.status}）`);
      await tab.body?.cancel();
    }
    return { devtools, started: false };
  }
  const exe = findBrowser(browser);
  fs.mkdirSync(profile, { recursive: true });
  const args = [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--window-size=1400,1000',
    '--lang=zh-CN',
  ];
  if (headless) args.push('--headless=new');
  if (url) args.push(url);
  const proc = spawn(exe, args, { detached: true, stdio: 'ignore' });
  let failed;
  proc.once('error', (error) => { failed = error; });
  proc.unref();

  for (let i = 0; i < 60; i++) {
    await sleep(500);
    if (failed) throw failed;
    const endpoint = await browserEndpoint(devtools);
    if (endpoint) {
      writeJson(browserMarker(profile), { endpoint });
      return { devtools, started: true };
    }
  }
  throw new Error(`浏览器调试端口 ${port} 未就绪；请检查浏览器路径或端口占用`);
}
