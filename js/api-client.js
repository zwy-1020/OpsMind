// 通用 API 客户端：Cookie 会话 + CSRF 双提交 + 统一错误 + SSE 流式读取
// 所有前端模块（api.js / llm.js / embedding.js）都通过这里访问 BFF
(function () {
  'use strict';
  const BASE = (window.PUBLIC_CONFIG && window.PUBLIC_CONFIG.API_BASE) || '';
  const CSRF_COOKIE = 'opsmind_csrf';
  let csrfToken = readCookie(CSRF_COOKIE);

  function readCookie(name) {
    const m = document.cookie.match(new RegExp('(?:^|;\\s*)' + name + '=([^;]*)'));
    return m ? decodeURIComponent(m[1]) : '';
  }

  function refreshCsrf() {
    csrfToken = readCookie(CSRF_COOKIE);
    return csrfToken;
  }

  class ApiError extends Error {
    constructor(status, code, message) {
    super(message || code || '请求失败');
      this.status = status;
      this.code = code;
      this.name = 'ApiError';
    }
  }

  async function request(method, path, body, opts) {
    const headers = { Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (method !== 'GET' && method !== 'HEAD') headers['X-CSRF-Token'] = csrfToken || readCookie(CSRF_COOKIE);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), (opts && opts.timeoutMs) || 60000);
    let res;
    try {
      res = await fetch(BASE + path, {
        method,
        headers,
        credentials: 'same-origin',
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: opts && opts.signal ? opts.signal : ctrl.signal
      });
    } catch (e) {
      if (e.name === 'AbortError') throw new ApiError(0, 'TIMEOUT', '请求超时，请稍后重试');
      throw new ApiError(0, 'NETWORK', '网络错误：' + (e.message || e));
    } finally {
      clearTimeout(timer);
    }
    // 登录态变化（登录/刷新）后同步 CSRF
    const c = readCookie(CSRF_COOKIE);
    if (c) csrfToken = c;
    if (res.status === 401) {
      window.dispatchEvent(new CustomEvent('opsmind:unauthorized', { detail: { path } }));
      throw new ApiError(401, 'AUTH_REQUIRED', '登录已过期，请重新登录');
    }
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch (_) { json = null; }
    if (!res.ok) {
      const code = (json && (json.code || json.error)) || 'HTTP_' + res.status;
      const msg = (json && (json.message || json.error_description)) || ('请求失败（HTTP ' + res.status + '）');
      throw new ApiError(res.status, String(code), msg);
    }
    return json && Object.prototype.hasOwnProperty.call(json, 'ok') ? json.data : json;
  }

  // SSE：POST 返回 text/event-stream，逐块解析 OpenAI 风格 data: {...}
  // 返回 async iterator，元素为解析后的 JSON 块；[DONE] 结束
  async function stream(path, body, opts) {
    const headers = { 'Content-Type': 'application/json', Accept: 'text/event-stream', 'X-CSRF-Token': csrfToken || readCookie(CSRF_COOKIE) };
    const ctrl = new AbortController();
    const res = await fetch(BASE + path, { method: 'POST', headers, credentials: 'same-origin', body: JSON.stringify(body), signal: ctrl.signal });
    if (res.status === 401) {
      window.dispatchEvent(new CustomEvent('opsmind:unauthorized', { detail: { path } }));
      throw new ApiError(401, 'AUTH_REQUIRED', '登录已过期，请重新登录');
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      let code = 'HTTP_' + res.status, msg = text.slice(0, 200);
      try { const j = JSON.parse(text); code = j.code || code; msg = j.message || msg; } catch (_) { /* ignore */ }
      throw new ApiError(res.status, code, msg);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    let done = false;
    const iterator = {
      async next() {
        for (;;) {
          if (done && !buf) return { done: true, value: undefined };
          let idx = buf.indexOf('\n');
          while (idx < 0 && !done) {
            const { value, done: d } = await reader.read();
            if (d) { done = true; if (buf) { buf += '\n'; } idx = buf.indexOf('\n'); break; }
            buf += decoder.decode(value, { stream: true });
            idx = buf.indexOf('\n');
          }
          if (idx < 0) return { done: true, value: undefined };
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (payload === '[DONE]') { await iterator.return(); return { done: true, value: undefined }; }
          try { return { done: false, value: JSON.parse(payload) }; } catch (_) { continue; }
        }
      },
      async return() {
        try { await reader.cancel(); } catch (_) { /* ignore */ }
        ctrl.abort();
        return { done: true, value: undefined };
      },
      [Symbol.asyncIterator]() { return iterator; }
    };
    return iterator;
  }

  window.API = {
    ApiError,
    get: (p, o) => request('GET', p, undefined, o),
    post: (p, b, o) => request('POST', p, b === undefined ? {} : b, o),
    put: (p, b, o) => request('PUT', p, b === undefined ? {} : b, o),
    patch: (p, b, o) => request('PATCH', p, b === undefined ? {} : b, o),
    del: (p, o) => request('DELETE', p, undefined, o),
    stream,
    refreshCsrf,
    get csrf() { return csrfToken; }
  };
})();
