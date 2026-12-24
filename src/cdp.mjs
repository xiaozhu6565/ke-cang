/**
 * 极简 CDP 客户端 —— 仅使用 Node 22 内置的 WebSocket / fetch，零第三方依赖。
 */

export class CDP {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.handlers = [];
    ws.addEventListener('message', (e) => {
      let m;
      try { m = JSON.parse(e.data); } catch { return; }
      if (m.id && this.pending.has(m.id)) {
        const { res, rej, timer } = this.pending.get(m.id);
        clearTimeout(timer);
        this.pending.delete(m.id);
        m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result);
      } else if (m.method) {
        for (const h of this.handlers) {
          try { h(m); } catch { /* 事件监听器异常不阻断主流程 */ }
        }
      }
    });
    const disconnect = () => {
      for (const { rej, timer } of this.pending.values()) {
        clearTimeout(timer);
        rej(new Error('调试浏览器连接已断开'));
      }
      this.pending.clear();
    };
    ws.addEventListener('close', disconnect);
    ws.addEventListener('error', disconnect);
  }

  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((res, rej) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rej(new Error(`浏览器调试命令超时：${method}`));
      }, 10000);
      this.pending.set(id, { res, rej, timer });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(id);
        rej(e);
      }
    });
  }

  /** 注册 CDP 事件监听器 */
  on(fn) {
    this.handlers.push(fn);
  }

  /** Runtime.evaluate；表达式应自行包成 (() => ...)() 或 async IIFE */
  async eval(expr, awaitPromise = true) {
    const r = await this.send('Runtime.evaluate', {
      expression: expr,
      awaitPromise,
      returnByValue: true,
    });
    if (r.exceptionDetails) {
      throw new Error('eval failed: ' + JSON.stringify(r.exceptionDetails.exception || r.exceptionDetails));
    }
    return r.result.value;
  }

  close() {
    try { this.ws.close(); } catch { /* ignore */ }
  }
}

export async function listTargets(devtools = 'http://127.0.0.1:9333') {
  const r = await fetch(devtools + '/json/list', { signal: AbortSignal.timeout(5000), redirect: 'error' });
  if (!r.ok) throw new Error(`无法读取 DevTools 目标列表: HTTP ${r.status}`);
  return r.json();
}

export async function connectPage(pred = () => true, devtools = 'http://127.0.0.1:9333', prefer = () => false) {
  const targets = await listTargets(devtools);
  const pages = targets.filter((t) => t.type === 'page' && pred(t));
  const target = pages.find(prefer) ?? pages[0];
  if (!target) throw new Error('未找到匹配的课程标签页，请登录并打开对应课程');
  const endpoint = URL.parse(target.webSocketDebuggerUrl ?? '');
  if (endpoint?.protocol !== 'ws:' || endpoint.host !== new URL(devtools).host
      || !endpoint.pathname.startsWith('/devtools/page/')) throw new Error('无效的本地调试地址');
  const ws = new WebSocket(endpoint.href);
  await new Promise((res, rej) => {
    const timer = setTimeout(() => {
      ws.close();
      rej(new Error('连接调试浏览器超时'));
    }, 5000);
    ws.addEventListener('open', () => { clearTimeout(timer); res(); }, { once: true });
    ws.addEventListener('error', () => { clearTimeout(timer); rej(new Error('无法连接调试浏览器')); }, { once: true });
  });
  return { cdp: new CDP(ws), target, close: () => ws.close() };
}
