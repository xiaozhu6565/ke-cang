#!/usr/bin/env node
/**
 * 课藏 CLI。归档本人获准下载和保存的课程资料。
 * 需要 Node.js 22+ 与本机 Chrome 或 Edge，无额外 npm 依赖。
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchBrowser, requireHarvestBrowser } from '../src/browser.mjs';
import { connectPage } from '../src/cdp.mjs';
import { capture, collect, extractResources, sameCourse } from '../src/pipeline.mjs';
import { downloadAll } from '../src/download.mjs';
import { clearCache } from '../src/cache.mjs';
import { parseArgs, readJson as loadJson, writeJson as saveJson } from '../src/utils.mjs';
import * as adapter from '../adapters/zhihuishu-ai.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HELP = `课藏 · 课程资料归档工具

用法：ke-cang <command> [options]
从源码运行：node bin/ke-cang.mjs <command> [options]

命令：
  init       启动独立配置的浏览器并打开课程页，等待你本人扫码登录
  discover   抓取首屏接口，解析知识点清单（data/nodes.json）
  fetch      逐知识点收集资源并汇总去重（data/resources.json）
  download   下载资源并做基础完整性检查（默认下载到 data/downloads/）
  all        依次执行 discover → fetch → download
  clear      清空登录态与检测缓存（默认保留已下载文件；加 --all 连下载文件一起删）

通用选项：
  --url <URL>          课程页地址（init 必需；会自动解析 courseId / classId / nodeUid）
  --data <DIR>         数据目录（默认 <项目>/data）
  --port <PORT>        CDP 调试端口（默认 9333）
  --browser <PATH>     浏览器可执行文件路径（默认自动探测 Chrome/Edge）
  --course <ID>        覆盖 courseId
  --class <ID>         覆盖 classId
  --node <ID>          覆盖 nodeUid
  --types <LIST>       下载后缀过滤，如 pptx 或 pptx,mp4（默认全部）
  --out <DIR>          下载输出目录（默认 <data>/downloads）
  --concurrency <N>    并发下载数（默认 3）
  --wait <MS>          discover 首屏等待毫秒数（默认 18000）
  --timeout <MS>       单节点等待毫秒数（默认 15000）
  --no-resume          不使用断点缓存
  --all                配合 clear 使用：连已下载文件一起清空
  --help, -h           显示本帮助

示例：
  ke-cang init --url "https://ai-smart-course-student-pro.zhihuishu.com/learnPage/<courseId>/<nodeUid>/<classId>?catalogActiveTab=personal"
  # 在打开的浏览器窗口完成登录并回到课程页后：
  ke-cang all
`;

function need(cond, msg) {
  if (!cond) throw new Error(msg);
}

function waitTime(value, fallback) {
  const ms = Number(value ?? fallback);
  need(Number.isSafeInteger(ms) && ms > 0, '等待时间必须是正整数毫秒');
  return ms;
}

function clearFromCommandLine(args) {
  let directory = 'data';
  let includeDownloads = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--all') {
      includeDownloads = true;
    } else if (arg === '--data' || arg.startsWith('--data=')) {
      directory = arg === '--data' ? args[++index] : arg.slice('--data='.length);
      need(directory?.trim() && !directory.startsWith('--'), '--data 需要有效的目录路径');
    } else {
      throw new Error('清理命令仅接受 --data <目录> 和不带参数值的 --all');
    }
  }
  const { removed, failed } = clearCache(path.resolve(ROOT, directory), { includeDownloads });
  if (removed.length) console.log('已清理：' + removed.join('、'));
  if (failed.length) {
    for (const f of failed) console.error(`无法删除 ${f.path}：${f.error}`);
    console.error('清理未完成。请关闭占用目录的浏览器窗口后重试。');
    process.exitCode = 1;
  } else if (!removed.length) {
    console.log('没有需要清理的缓存');
  }
  if (!includeDownloads) console.log('已保留下载目录。');
}

async function main(argv = process.argv.slice(2)) {
  const cmd = argv[0];
  if (!cmd || cmd === '--help' || cmd === '-h' || cmd === 'help') {
    console.log(HELP);
    return;
  }
  if (cmd === 'clear' || cmd === 'clear-cache') {
    clearFromCommandLine(argv.slice(1));
    return;
  }

  const opts = parseArgs(argv.slice(1));
  const dataDir = path.resolve(ROOT, opts.data || 'data');
  const profile = path.join(dataDir, '.browser-profile');
  const sessionFile = path.join(dataDir, 'session.json');
  const nodesFile = path.join(dataDir, 'nodes.json');
  const collectedFile = path.join(dataDir, 'node-resources.json');
  const resourcesFile = path.join(dataDir, 'resources.json');
  const outDir = path.resolve(ROOT, opts.out || path.join(dataDir, 'downloads'));

  // 会话参数：命令行 > URL 解析 > 已保存 session
  const fromUrl = opts.url ? adapter.parseUrl(opts.url) : {};
  if (opts.url) need(fromUrl.courseId, '请提供有效的智慧树 AI 课程页地址');
  const session = loadJson(sessionFile, {});
  const port = Number(opts.port ?? session.port ?? 9333);
  need(Number.isInteger(port) && port >= 1 && port <= 65535, '调试端口必须是 1–65535 的整数');
  const devtools = `http://127.0.0.1:${port}`;
  const selected = opts.url ? fromUrl : session;
  const courseId = opts.course ?? selected.courseId ?? null;
  const classId = opts.class ?? selected.classId ?? null;
  const nodeUid = opts.node ?? selected.nodeUid ?? null;
  need([courseId, classId, nodeUid].every((id) => id === null || /^\d+$/.test(String(id))), '课程、班级与知识点 ID 必须是数字');
  const scope = { courseId, classId };

  const open = async () => {
    need(courseId, '请先执行 init 选择课程');
    await requireHarvestBrowser(devtools, profile);
    return connectPage((t) => {
      const ids = adapter.parseUrl(t.url);
      return ids.courseId === courseId && (!classId || ids.classId === classId);
    }, devtools, (t) => Boolean(adapter.parseUrl(t.url).nodeUid));
  };

  switch (cmd) {
    case 'init': {
      need(opts.url, 'init 需要 --url <课程页地址>');
      const ctx = { ...fromUrl, port };
      const entry = adapter.entryUrl(ctx);
      const res = await launchBrowser({ url: entry, profile, port, browser: opts.browser });
      saveJson(sessionFile, ctx);
      console.log(res.started ? '已启动独立浏览器' : '已连接已运行的调试浏览器');
      console.log('请在弹出的浏览器窗口中自行扫码/账号登录，确认回到课程页后执行：');
      console.log(`  node "${fileURLToPath(import.meta.url)}" discover --data "${dataDir}"`);
      return;
    }

    case 'discover': {
      const waitMs = waitTime(opts.wait, 18000);
      const { cdp, target } = await open();
      try {
        const found = await capture(cdp, adapter, target.url, waitMs);
        const { nodes } = found;
        const ctx = { courseId, classId: classId ?? found.classId, nodeUid: found.nodeUid ?? nodeUid, port };
        saveJson(nodesFile, { ...ctx, nodes, capturedAt: Date.now() });
        saveJson(sessionFile, ctx);
        console.log(`知识点清单：${nodes.length} 个 → ${nodesFile}`);
      } finally {
        cdp.close();
      }
      return;
    }

    case 'fetch': {
      const timeoutMs = waitTime(opts.timeout, 15000);
      const cache = loadJson(nodesFile);
      need(sameCourse(cache, scope) && cache.nodes?.length, '请先运行 discover 检测当前课程的知识点');
      need(classId, '缺少 classId，请打开包含班级 ID 的课程页');
      const { cdp } = await open();
      let results;
      try {
        results = await collect(cdp, adapter, {
          ...scope,
          nodes: cache.nodes,
          outFile: collectedFile,
          resourcesOut: resourcesFile,
          timeoutMs,
          resume: !opts['no-resume'],
          onProgress: ({ index, total, node, count, elapsed }) =>
            console.log(`[${index}/${total}] ${node.name} => ${count < 0 ? 'NO DATA' : count + ' 项'} (${elapsed}ms)`),
        });
      } finally {
        cdp.close();
      }
      const resources = extractResources(results, adapter);
      const byType = {};
      for (const r of resources) byType[r.suffix || '?'] = (byType[r.suffix || '?'] || 0) + 1;
      const pending = Object.values(results).filter((entry) => !Array.isArray(entry.resourceList)).length;
      console.log(`已检测 ${Object.keys(results).length - pending}/${cache.nodes.length} 个知识点，去重后 ${resources.length} 个资源`, byType);
      if (pending) {
        console.warn(`仍有 ${pending} 个知识点未取得有效响应，重新执行 fetch 可重试`);
        process.exitCode = 1;
      }
      return;
    }

    case 'download': {
      const cache = loadJson(resourcesFile);
      need(sameCourse(cache, scope) && Array.isArray(cache.resources), '请先运行 fetch 收集当前课程的资源');
      const types = opts.types ? String(opts.types).split(',').map((s) => s.trim()) : null;
      const results = await downloadAll(cache.resources, {
        outDir,
        types,
        concurrency: Number(opts.concurrency || 3),
        onProgress: () => {},
      });
      saveJson(path.join(dataDir, 'download-report.json'), results);
      const ok = results.filter((r) => r.status === 'ok').length;
      const skip = results.filter((r) => r.status === 'skip').length;
      const fail = results.filter((r) => r.status === 'fail');
      for (const f of fail) console.error(`FAIL ${f.name}: ${f.error}`);
      console.log(`下载完成：新增 ${ok}，已存在 ${skip}，失败 ${fail.length} → ${outDir}`);
      if (fail.length) process.exitCode = 1;
      return;
    }

    case 'all': {
      for (const sub of ['discover', 'fetch', 'download']) {
        console.log(`\n=== ${sub} ===`);
        // discover 已将课程、班级与端口写入会话。
        const args = sub === 'discover' ? argv.slice(1)
          : Object.entries(opts).filter(([key]) => !['url', 'course', 'class', 'node'].includes(key))
            .map(([key, value]) => value === true ? `--${key}` : `--${key}=${value}`);
        await main([sub, ...args]);
      }
      return;
    }

    default:
      throw new Error(`未知命令：${cmd}\n${HELP}`);
  }
}

main().catch((e) => {
  console.error('错误：' + (e?.message || e));
  process.exitCode = 1;
});
