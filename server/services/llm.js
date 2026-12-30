// 上游 OpenAI 兼容 API：chat/completions 流式 + embeddings 批量；配置从 app_settings 读取（Key 解密仅在内存）
'use strict';
const db = require('../db');
const config = require('../config');
const crypto = require('./crypto');

class UpstreamError extends Error {
  constructor(message, code, status) {
    super(message);
    this.code = code || 'UPSTREAM_ERROR';
    this.status = status || 502;
  }
}

// ---------- 配置读取 ----------
// 返回 { baseUrl, model, apiKey, ...extra }；未配置返回 null
async function getSettings(scope) {
  const row = await db.one('SELECT * FROM app_settings WHERE key = $1', [scope]);
  if (!row) return null;
  const v = row.value_json || {};
  let apiKey = '';
  if (row.secret_enc) {
    try { apiKey = crypto.decrypt(row.secret_enc, row.secret_iv, row.secret_tag); } catch (_) { apiKey = ''; }
  }
  return Object.assign({}, v, { apiKey, mask: row.secret_mask || '' });
}

async function saveSettings(scope, valueJson, apiKey, updatedBy) {
  let enc = null, iv = null, tag = null, maskVal = null;
  if (apiKey) {
    const e = crypto.encrypt(apiKey);
    enc = e.enc; iv = e.iv; tag = e.tag; maskVal = crypto.mask(apiKey);
  }
  await db.q(
    `INSERT INTO app_settings (key, value_json, secret_enc, secret_iv, secret_tag, secret_mask, updated_by, updated_at)
     VALUES ($1, $2::jsonb, $3, $4, $5, $6, $7, now())
     ON CONFLICT (key) DO UPDATE SET
       value_json = EXCLUDED.value_json,
       secret_enc = COALESCE(EXCLUDED.secret_enc, app_settings.secret_enc),
       secret_iv = COALESCE(EXCLUDED.secret_iv, app_settings.secret_iv),
       secret_tag = COALESCE(EXCLUDED.secret_tag, app_settings.secret_tag),
       secret_mask = COALESCE(EXCLUDED.secret_mask, app_settings.secret_mask),
       updated_by = EXCLUDED.updated_by,
       updated_at = now()`,
    [scope, JSON.stringify(valueJson || {}), enc, iv, tag, maskVal, updatedBy || null]
  );
  return getSettings(scope);
}

function publicSettings(s) {
  if (!s) return null;
  const { apiKey, ...rest } = s;
  return Object.assign({ hasKey: Boolean(apiKey) }, rest);
}

// 清除配置（密钥一并删除）
async function clearSettings(scope) {
  await db.q('DELETE FROM app_settings WHERE key = $1', [scope]);
  return null;
}

// ---------- 工具 ----------
function joinUrl(base, path) {
  return String(base || '').replace(/\/+$/, '') + path;
}

async function fetchWithTimeout(url, init, timeoutMs) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, Object.assign({}, init, { signal: ctrl.signal }));
  } finally {
    // 注意：流式响应需要 ctrl 存活到读完，这里不在 finally 清理（由调用方负责）
    if (!init || !init.keepAliveSignal) clearTimeout(t);
  }
}

// 非流式 chat（classify / organize 等需要完整 JSON 的场景）
async function chatOnce(body, opts) {
  const s = await getSettings('llm');
  if (!s || !s.baseUrl || !s.model) throw new UpstreamError('大模型未配置，请管理员在「设置」中完成配置', 'LLM_NOT_CONFIGURED', 400);
  const model = (opts && opts.model) || s.model;
  const timeoutMs = Math.min((opts && opts.timeoutMs) || 120000, 180000);
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  const started = Date.now();
  try {
    const res = await fetch(joinUrl(s.baseUrl, '/chat/completions'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + s.apiKey },
      body: JSON.stringify(Object.assign({ model, stream: false }, body)),
      signal: ctrl.signal
    });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch (_) { data = null; }
    if (!res.ok) {
      const msg = (data && data.error && data.error.message) || text.slice(0, 200) || res.statusText;
      throw new UpstreamError(`模型返回 ${res.status}：${msg}`, 'LLM_UPSTREAM', 502);
    }
    const choice = data && data.choices && data.choices[0];
    const content = choice && choice.message ? choice.message.content : '';
    recordUsage({ endpoint: (opts && opts.endpoint) || 'chat', model, usage: data && data.usage, latencyMs: Date.now() - started, ok: true, ownerId: opts && opts.ownerId });
    return { content, usage: data && data.usage, raw: data };
  } catch (e) {
    if (e.name === 'AbortError') throw new UpstreamError('模型响应超时', 'LLM_TIMEOUT', 504);
    if (e instanceof UpstreamError) throw e;
    throw new UpstreamError('模型调用失败：' + e.message, 'LLM_UPSTREAM', 502);
  } finally {
    clearTimeout(t);
  }
}

// ---------- 流式 chat：返回上游 Response（调用方负责读流与 abort） ----------
async function openChatStream(body, opts) {
  const s = await getSettings('llm');
  if (!s || !s.baseUrl || !s.model) throw new UpstreamError('大模型未配置，请管理员在「设置」中完成配置', 'LLM_NOT_CONFIGURED', 400);
  const model = (opts && opts.model) || s.model;
  const timeoutMs = Math.min((opts && opts.timeoutMs) || 120000, 180000);
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  const res = await fetch(joinUrl(s.baseUrl, '/chat/completions'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + s.apiKey },
    body: JSON.stringify(Object.assign({ model, stream: true }, body)),
    signal: ctrl.signal
  }).catch((e) => {
    clearTimeout(t);
    if (e.name === 'AbortError') throw new UpstreamError('模型连接超时', 'LLM_TIMEOUT', 504);
    throw new UpstreamError('模型连接失败：' + e.message, 'LLM_UPSTREAM', 502);
  });
  if (!res.ok) {
    clearTimeout(t);
    const text = await res.text().catch(() => '');
    let msg = text.slice(0, 200);
    try { msg = JSON.parse(text).error.message || msg; } catch (_) { /* ignore */ }
    throw new UpstreamError(`模型返回 ${res.status}：${msg}`, 'LLM_UPSTREAM', 502);
  }
  return { res, ctrl, timer: t, model, started: Date.now() };
}

// ---------- embeddings ----------
// 返回 number[][]（与 inputs 顺序一致）
async function embed(inputs, opts) {
  const s = await getSettings('embedding');
  if (!s || !s.baseUrl || !s.model || !s.apiKey) throw new UpstreamError('Embedding 未配置，请管理员在「向量索引」页完成配置', 'EMBEDDING_NOT_CONFIGURED', 400);
  const model = (opts && opts.model) || s.model;
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), (opts && opts.timeoutMs) || 60000);
  const started = Date.now();
  try {
    const res = await fetch(joinUrl(s.baseUrl, '/embeddings'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + s.apiKey },
      body: JSON.stringify({ model, input: inputs }),
      signal: ctrl.signal
    });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch (_) { data = null; }
    if (!res.ok) {
      const msg = (data && data.error && data.error.message) || text.slice(0, 200) || res.statusText;
      throw new UpstreamError(`Embedding 返回 ${res.status}：${msg}`, 'EMBEDDING_UPSTREAM', 502);
    }
    const arr = (data && data.data) || [];
    // 按index排序保证顺序
    arr.sort((a, b) => (a.index || 0) - (b.index || 0));
    const vectors = arr.map((d) => d.embedding);
    // 维度校验：库列为 vector(1024)
    if (vectors.length && vectors[0].length !== 1024) {
      throw new UpstreamError(`Embedding 维度为 ${vectors[0].length}，与库列 vector(1024) 不一致，请更换模型或调整 dimensions`, 'EMBEDDING_DIM', 400);
    }
    recordUsage({ endpoint: 'embedding', model, usage: data && data.usage, latencyMs: Date.now() - started, ok: true, ownerId: opts && opts.ownerId });
    return vectors;
  } catch (e) {
    if (e.name === 'AbortError') throw new UpstreamError('Embedding 超时', 'EMBEDDING_TIMEOUT', 504);
    if (e instanceof UpstreamError) throw e;
    throw new UpstreamError('Embedding 调用失败：' + e.message, 'EMBEDDING_UPSTREAM', 502);
  } finally {
    clearTimeout(t);
  }
}

// 连通性测试：返回 { ok, latencyMs, model?, models?, error? }
async function testSettings(scope, draft) {
  const baseUrl = draft.baseUrl, apiKey = draft.apiKey, model = draft.model;
  const started = Date.now();
  try {
    if (scope === 'llm') {
      const res = await fetch(joinUrl(baseUrl, '/models'), { headers: { Authorization: 'Bearer ' + apiKey }, signal: AbortSignal.timeout(10000) });
      const text = await res.text();
      if (!res.ok) return { ok: false, latencyMs: Date.now() - started, error: `HTTP ${res.status} ${text.slice(0, 120)}` };
      let models = [];
      try { models = ((JSON.parse(text).data) || []).map((m) => m.id); } catch (_) { models = []; }
      return { ok: true, latencyMs: Date.now() - started, models, model };
    }
    const vectors = await embed(['连通性测试'], { model, timeoutMs: 15000 }).catch(async () => null);
    if (vectors) return { ok: true, latencyMs: Date.now() - started, dim: vectors[0].length, model };
    // 草稿配置测试（未保存）：直接请求上游
    const res = await fetch(joinUrl(baseUrl, '/embeddings'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
      body: JSON.stringify({ model, input: ['连通性测试'] }),
      signal: AbortSignal.timeout(15000)
    });
    const text = await res.text();
    if (!res.ok) return { ok: false, latencyMs: Date.now() - started, error: `HTTP ${res.status} ${text.slice(0, 120)}` };
    const dim = ((JSON.parse(text).data) || [{}])[0].embedding?.length || 0;
    return { ok: true, latencyMs: Date.now() - started, dim, model, dimWarning: dim !== 1024 ? `维度 ${dim} ≠ 1024，需在模型参数中设置 dimensions=1024 或更换模型` : null };
  } catch (e) {
    return { ok: false, latencyMs: Date.now() - started, error: e.message };
  }
}

// ---------- 用量 ----------
function recordUsage(u) {
  const usage = u.usage || {};
  db.q(
    `INSERT INTO usage_stats (owner_id, endpoint, model, prompt_tokens, completion_tokens, latency_ms, ok, err_code)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [u.ownerId || null, u.endpoint || 'chat', u.model || null, usage.prompt_tokens || 0, usage.completion_tokens || 0, u.latencyMs || null, u.ok !== false, u.errCode || null]
  ).catch((e) => console.warn('[usage]', e.message));
}

async function listModels() {
  const s = await getSettings('llm');
  if (!s || !s.baseUrl || !s.apiKey) return [];
  const res = await fetch(joinUrl(s.baseUrl, '/models'), { headers: { Authorization: 'Bearer ' + s.apiKey }, signal: AbortSignal.timeout(10000) });
  if (!res.ok) return [];
  const data = await res.json().catch(() => ({}));
  return (data.data || []).map((m) => ({ id: m.id, name: m.id, enabled: true }));
}

module.exports = { UpstreamError, getSettings, saveSettings, clearSettings, publicSettings, chatOnce, openChatStream, embed, testSettings, recordUsage, listModels };
