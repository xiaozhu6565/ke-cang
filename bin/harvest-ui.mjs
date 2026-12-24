#!/usr/bin/env node
/**
 * 图形界面入口：启动本地 UI 服务，并以 Chrome/Edge「应用模式」打开独立窗口。
 * 无地址栏、无第三方依赖，底层复用 bin/ke-cang.mjs。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { findBrowser } from '../src/browser.mjs';
import { createUiServer, ROOT } from '../src/ui-server.mjs';
import { parseArgs } from '../src/utils.mjs';

const opts = parseArgs(process.argv.slice(2));
const port = Number(opts.port || 0);
const noWindow = Boolean(opts['no-window']);

let shuttingDown = false;
let appWin = null;
function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  if (appWin && !appWin.killed) {
    try { appWin.kill(); } catch { /* ignore */ }
  }
  ui.stop();
  process.exit(code);
}

const ui = createUiServer({ onQuit: () => shutdown(0) });
ui.server.listen(port, '127.0.0.1', () => {
  const addr = ui.server.address();
  const url = `http://127.0.0.1:${addr.port}`;
  console.log('课藏界面已启动：' + url);
  if (noWindow) return;

  try {
    const exe = findBrowser(opts.browser);
    const profile = path.join(ROOT, 'data', '.ui-profile');
    fs.mkdirSync(profile, { recursive: true });
    appWin = spawn(exe, [
      `--app=${url}`,
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--window-size=980,860',
      '--lang=zh-CN',
    ], { stdio: 'ignore' });
    appWin.on('exit', () => shutdown(0));
    appWin.on('error', (e) => {
      console.error('无法打开窗口：' + e.message);
      console.log('请手动在浏览器打开：' + url);
    });
  } catch (e) {
    console.error('未找到浏览器：' + e.message);
    console.log('请手动在浏览器打开：' + url);
  }
});

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));
