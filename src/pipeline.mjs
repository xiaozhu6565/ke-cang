import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJson, sleep, writeJson } from './utils.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HOOK_SOURCE = fs.readFileSync(path.join(__dirname, 'hook.js'), 'utf8');

/** 装载页内 API 观察钩子；对每次新文档自动生效 */
async function installHook(cdp, adapter, endpoint) {
  await cdp.send('Page.enable');
  const config = JSON.stringify({ origin: adapter.origin, apiOrigin: adapter.apiOrigin, endpoint });
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: `${HOOK_SOURCE.trim()}(${config});` });
}

async function observe(cdp, navigate, timeoutMs, acceptPage, parse) {
  const before = await cdp.eval('performance.timeOrigin');
  const nav = await navigate();
  if (nav?.errorText) throw new Error('无法打开课程页：' + nav.errorText);
  const poll = `performance.timeOrigin !== ${JSON.stringify(before)}
    ? { url: location.origin + location.pathname, body: window.__apiLog?.at(-1)?.t ?? null }
    : null`;
  const end = Date.now() + timeoutMs;
  let status = 'waiting-for-page';
  while (Date.now() < end) {
    await sleep(Math.min(400, Math.max(0, end - Date.now())));
    let page;
    try { page = await cdp.eval(poll); } catch { continue; }
    if (!page || !acceptPage(page.url)) continue;
    if (status === 'waiting-for-page') status = 'waiting-for-response';
    if (!page.body) continue;
    try {
      return { value: parse(page.body), url: page.url };
    } catch {
      status = 'invalid-response';
    }
  }
  return { value: null, status };
}

export async function capture(cdp, adapter, url, waitMs = 18000) {
  const selected = adapter.parseUrl(url);
  if (!selected.courseId) throw new Error('请打开受支持的课程学习页');
  const sameSelection = (pageUrl) => {
    const current = adapter.parseUrl(pageUrl);
    return current.courseId === selected.courseId && (!selected.classId || current.classId === selected.classId);
  };
  await installHook(cdp, adapter, adapter.manifestApi);
  const result = await observe(cdp, () => cdp.send('Page.reload'), waitMs, sameSelection, (body) => {
    const nodes = adapter.parseManifest(body);
    if (!nodes.length) throw new Error('知识点清单为空');
    return nodes;
  });
  if (result.value) return { nodes: result.value, ...adapter.parseUrl(result.url) };
  if (result.status === 'waiting-for-page') throw new Error('重载后未停在对应的课程页，请在独立浏览器确认已登录并打开该课程');
  if (result.status === 'invalid-response') throw new Error('课程页返回的知识点清单为空或格式不受支持');
  if (!selected.nodeUid) throw new Error('课程入口页未返回知识点清单。请在独立浏览器打开该课程的任意知识点学习页（即能看到视频或 PPT 的那一页，地址含 /learnPage/），然后重试。');
  throw new Error('课程页没有返回知识点清单，请确认课程已加载后重试');
}

/**
 * 逐知识点导航并收集资源接口响应，支持断点续跑。
 * 注意：必须用 Page.navigate 整页跳转，router.push 只改 URL 不刷新数据。
 */
export async function collect(cdp, adapter, {
  courseId,
  classId,
  nodes,
  outFile,
  resourcesOut = null,
  timeoutMs = 15000,
  resume = true,
  onProgress = () => {},
} = {}) {
  const scope = { courseId, classId };
  const cache = resume ? readJson(outFile) : null;
  const entries = sameCourse(cache, scope) ? cache.entries : null;
  const results = Object.create(null);
  for (const node of nodes) {
    if (Array.isArray(entries?.[node.id]?.resourceList)) {
      results[node.id] = { ...entries[node.id], node };
    }
  }
  const save = () => {
    writeJson(outFile, { ...scope, entries: results });
    const pending = nodes.filter((node) => !Array.isArray(results[node.id]?.resourceList)).length;
    if (resourcesOut) writeResources(results, adapter, resourcesOut, { ...scope, partial: pending > 0, pending });
  };
  save();
  await installHook(cdp, adapter, adapter.resourceApi);
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    if (Array.isArray(results[node.id]?.resourceList)) continue;
    const url = adapter.nodeUrl({ courseId, classId, nodeUid: node.id });
    const target = new URL(url);
    const expectedPage = target.origin + target.pathname.replace(/\/$/, '');
    const start = Date.now();
    const { value: resourceList } = await observe(cdp, () => cdp.send('Page.navigate', { url }),
      timeoutMs, (current) => current?.replace(/\/$/, '') === expectedPage, adapter.parseResources);
    results[node.id] = { node, resourceList, ts: Date.now() };
    save();
    onProgress({ index: i + 1, total: nodes.length, node, count: resourceList ? resourceList.length : -1, elapsed: Date.now() - start });
  }
  return results;
}

export function sameCourse(a, b) {
  return Boolean(a?.courseId && b?.courseId && a.courseId === b.courseId && a.classId === b.classId);
}

export function writeResources(collected, adapter, outFile, meta = {}) {
  const resources = extractResources(collected, adapter);
  writeJson(outFile, { ...meta, resources });
  return resources;
}

/**
 * 按资源直链去重，输出统一结构。
 * 关键：resourcesUid 在不同知识点下各不相同，不能作为去重键。
 */
export function extractResources(collected, adapter) {
  const byUrl = new Map();
  for (const entry of Object.values(collected || {})) {
    for (const r of entry.resourceList || []) {
      const item = adapter.normalizeResource(r, entry.node);
      if (!item || !item.url) continue;
      if (!byUrl.has(item.url)) {
        byUrl.set(item.url, { ...item, nodes: [entry.node?.name].filter(Boolean) });
      } else {
        const exist = byUrl.get(item.url);
        if (entry.node?.name && !exist.nodes.includes(entry.node.name)) exist.nodes.push(entry.node.name);
      }
    }
  }
  return [...byUrl.values()];
}
