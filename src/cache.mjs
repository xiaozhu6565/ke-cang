/**
 * 本地缓存清理：只删除 <data> 目录内的登录态与检测缓存，默认保留已下载文件。
 * 所有目标路径都经过目录边界校验，绝不触碰 data 目录之外的内容。
 * 注意：<data>/.ui-profile 是当前界面窗口自身正在使用的 Chrome 配置（不含登录态），
 * 运行时会被锁定，因此不列入清理目标；退出程序后可直接手动删除。
 */
import fs from 'node:fs';
import path from 'node:path';

/** 登录态与检测缓存（默认清理项） */
export const CACHE_TARGETS = [
  '.browser-profile',   // 抓取浏览器的独立配置（含登录 Cookie）
  'session.json',       // 当前课程参数
  'nodes.json',         // 知识点清单
  'node-resources.json',// 逐节点检测检查点
  'resources.json',     // 去重后的资源清单
  'download-report.json',
  'capture',            // 原始接口响应记录
];

export function clearCache(dataDir, { includeDownloads = false } = {}) {
  const root = path.resolve(dataDir);
  const targets = includeDownloads ? [...CACHE_TARGETS, 'downloads'] : CACHE_TARGETS;
  const removed = [];
  const failed = [];

  for (const rel of targets) {
    const target = path.resolve(root, rel);
    // 边界校验：只允许删除 dataDir 的直接子项
    if (path.dirname(target) !== root) {
      failed.push({ path: rel, error: '路径越界' });
      continue;
    }
    if (!fs.existsSync(target)) continue;
    try {
      fs.rmSync(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
      removed.push(rel);
    } catch (e) {
      failed.push({ path: rel, error: e.code || e.message });
    }
  }
  return { removed, failed, includeDownloads };
}
