// 在目标课程页面上，仅观察适配器指定的接口响应。
(({ origin, apiOrigin, endpoint }) => {
  if (location.origin !== origin || window.top !== window) return;
  if (window.__apiHookInstalled) return;
  window.__apiHookInstalled = true;
  window.__apiLog = [];

  const wanted = (input) => {
    try {
      const url = new URL(input, location.href);
      return url.origin === apiOrigin && url.pathname.endsWith('/' + endpoint);
    } catch {
      return false;
    }
  };
  const push = (t) => {
    if (typeof t !== 'string' || t.length > 8 * 1024 * 1024) return;
    (window.__apiLog = window.__apiLog || []).splice(0, Infinity, { t });
  };

  const originalFetch = window.fetch;
  window.fetch = async function (...args) {
    const response = await originalFetch.apply(this, args);
    const input = args[0]?.url ?? args[0];
    if (response.ok && wanted(input) && wanted(response.url)) {
      try { response.clone().text().then(push).catch(() => {}); } catch { /* 页面仍可读取响应 */ }
    }
    return response;
  };

  const send = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function (...args) {
    this.addEventListener('load', () => {
      if (this.status < 200 || this.status >= 300 || !wanted(this.responseURL)) return;
      try {
        if (this.responseType === 'json') push(JSON.stringify(this.response));
        else if (!this.responseType || this.responseType === 'text') push(this.responseText);
      } catch { /* 页面仍可读取响应 */ }
    }, { once: true });
    return send.apply(this, args);
  };
})
