import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { readJson, safeFilename, withExt, sleep, writeJson } from './utils.mjs';

const ZIP_SUFFIXES = new Set(['pptx', 'docx', 'xlsx', 'zip', 'odp']);
const MP4_SUFFIXES = new Set(['mp4', 'm4v']);

export function resourceKey(item) {
  return createHash('sha256').update(String(item.url)).digest('hex').slice(0, 24);
}

function resourceInfo(item) {
  const url = URL.parse(item.url ?? '');
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('无效的资源地址');
  }
  const suffix = String(item.suffix || path.posix.extname(url.pathname)).replace(/^\./, '').toLowerCase();
  if (suffix && !/^[a-z0-9]{1,12}$/.test(suffix)) throw new Error('无效的文件后缀');
  return { url, suffix };
}

export function downloadFilename(item) {
  const { suffix } = resourceInfo(item);
  const base = safeFilename(item.name);
  const stem = suffix && base.toLowerCase().endsWith('.' + suffix) ? base.slice(0, -(suffix.length + 1)) : base;
  const short = [...stem].slice(0, 45).join('');
  const reserved = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:[ .]|$)/i.test(short);
  return withExt(`${reserved ? '_' : ''}${short || 'unnamed'}-${resourceKey(item)}`, suffix);
}

const strongEtag = (value) => typeof value === 'string' && /^"[^"\r\n]*"$/.test(value);

/** 检查已知字节数与常见格式标记。 */
export function verifyFile(dest, suffix, expectSize) {
  const stat = fs.statSync(dest);
  if (expectSize && stat.size !== Number(expectSize)) {
    throw new Error(`大小不符：${stat.size} != ${expectSize}`);
  }
  const fd = fs.openSync(dest, 'r');
  try {
    const head = Buffer.alloc(16);
    fs.readSync(fd, head, 0, 16, 0);
    const s = String(suffix || '').toLowerCase();
    if (ZIP_SUFFIXES.has(s)) {
      if (head[0] !== 0x50 || head[1] !== 0x4b) throw new Error('不是有效的 zip/pptx 文件（缺少 PK 头）');
      if (s === 'pptx') {
        // zip central directory 中的条目名是明文，检查幻灯片条目存在
        const tailLen = Math.min(stat.size, 256 * 1024);
        const tail = Buffer.alloc(tailLen);
        fs.readSync(fd, tail, 0, tailLen, stat.size - tailLen);
        if (!tail.includes('ppt/slides/slide')) throw new Error('pptx 缺少幻灯片条目');
      }
    } else if (s === 'ppt') {
      if (!head.subarray(0, 8).equals(Buffer.from('d0cf11e0a1b11ae1', 'hex'))) throw new Error('不是有效的旧版 PPT');
    } else if (s === 'pdf') {
      if (!head.subarray(0, 4).equals(Buffer.from('%PDF'))) throw new Error('不是有效的 PDF');
    } else if (MP4_SUFFIXES.has(s)) {
      if (head.subarray(4, 8).toString('ascii') !== 'ftyp') throw new Error('不是有效的 MP4（缺少 ftyp）');
    }
  } finally {
    fs.closeSync(fd);
  }
  return stat.size;
}

/** 单文件下载：支持 Range 续传、临时文件、失败重试与校验 */
export async function downloadOne(item, {
  outDir,
  timeoutMs = 120000,
  retries = 2,
  onProgress = () => {},
} = {}) {
  let info;
  let dest;
  try {
    info = resourceInfo(item);
    dest = path.join(outDir, downloadFilename(item));
    fs.mkdirSync(outDir, { recursive: true });
  } catch (e) {
    return { status: 'fail', name: item.name, error: e.message };
  }
  const { url, suffix } = info;
  const expect = item.size ? Number(item.size) : 0;

  if (fs.existsSync(dest)) {
    try {
      if (!fs.lstatSync(dest).isFile()) throw new Error('目标不是普通文件');
      verifyFile(dest, suffix, 0); // 资源元数据大小有时与服务端实际大小不同
      return { status: 'skip', file: dest, size: fs.statSync(dest).size, name: item.name };
    } catch { /* 已有文件损坏，重新下载 */ }
  }

  const tmp = dest + '.part';
  const resumeFile = dest + '.resume.part';
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const previous = fs.lstatSync(tmp, { throwIfNoEntry: false });
      if (previous && !previous.isFile()) throw new Error('临时下载目标不是普通文件');
      const etag = readJson(resumeFile)?.etag;
      const offset = strongEtag(etag) ? previous?.size ?? 0 : 0;
      const baseHeaders = { 'User-Agent': 'ke-cang', 'Accept-Encoding': 'identity' };
      const headers = { ...baseHeaders };
      if (offset > 0) {
        headers.Range = `bytes=${offset}-`;
        headers['If-Range'] = etag;
      }
      let resp = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
      let range = resp.headers.get('content-range')?.match(/^bytes (\d+)-(\d+)\/(\d+)$/i)?.slice(1).map(Number);
      if (offset && (resp.status === 416 || (resp.status === 206
          && (!range || range[0] !== offset || range[1] < offset || range[1] + 1 !== range[2]
            || (resp.headers.has('etag') && resp.headers.get('etag') !== etag)
            || !range.every(Number.isSafeInteger))))) {
        await resp.body?.cancel();
        resp = await fetch(url, { headers: baseHeaders, signal: AbortSignal.timeout(timeoutMs) });
        range = null;
      }
      if (resp.status !== 200 && !(resp.status === 206 && offset > 0 && range)) {
        await resp.body?.cancel();
        throw new Error(`HTTP ${resp.status}，无法验证完整响应`);
      }
      const append = resp.status === 206;
      const cl = Number(resp.headers.get('content-length')) || 0;
      const encoded = resp.headers.get('content-encoding');
      if (encoded && encoded !== 'identity') {
        await resp.body?.cancel();
        throw new Error('下载响应使用了不支持的内容编码');
      }
      const resolvedExpect = append ? range[2] : (cl || expect);
      const mode = append ? 'a' : 'w';
      let got = append ? offset : 0;
      const fh = fs.openSync(tmp, mode);
      try {
        if (!append) {
          const nextEtag = resp.headers.get('etag');
          if (strongEtag(nextEtag)) writeJson(resumeFile, { etag: nextEtag });
          else fs.rmSync(resumeFile, { force: true });
        }
        if (resp.body) {
          for await (const chunk of resp.body) {
            const buf = Buffer.from(chunk);
            fs.writeSync(fh, buf);
            got += buf.length;
            onProgress({ name: item.name, got, expect });
          }
        }
      } finally {
        fs.closeSync(fh);
      }
      try {
        verifyFile(tmp, suffix, resolvedExpect);
      } catch (e) {
        if (!resolvedExpect || got >= resolvedExpect) fs.unlinkSync(tmp);
        throw e;
      }
      fs.renameSync(tmp, dest);
      fs.rmSync(resumeFile, { force: true });
      return { status: 'ok', file: dest, size: got, name: item.name };
    } catch (e) {
      lastErr = e;
      if (attempt < retries) await sleep(800 * (attempt + 1));
    }
  }
  return { status: 'fail', file: dest, name: item.name, error: String(lastErr?.message || lastErr) };
}

/** 按后缀过滤并并发下载 */
export async function downloadAll(items, {
  outDir,
  types = null,
  concurrency = 3,
  ...opts
} = {}) {
  const allow = types ? new Set(types.map((t) => t.toLowerCase().replace(/^\./, ''))) : null;
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 32) {
    throw new Error('并发下载数必须是 1–32 的整数');
  }
  const queue = [...new Map(items.filter((it) => !allow || allow.has(String(it.suffix || '').toLowerCase()))
    .map((it) => [it.url, it])).values()];
  const results = new Array(queue.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
    while (cursor < queue.length) {
      const i = cursor++;
      results[i] = await downloadOne(queue[i], { outDir, ...opts });
    }
  });
  await Promise.all(workers);
  return results;
}
