// Embedding 模块：文本 → 向量。自部署版：Key 与调用均在 BFF 服务端，浏览器不接触 Key。
// 对外签名与云服务版保持一致（getConfig / isConfigured 同步读内存缓存；启动时 loadRemote() 拉取）。
const EMBEDDING = (function () {
  'use strict';
  const A = window.API;
  const VECTOR_DIM = 1024; // 必须与 server/sql/schema.sql 的 vector(1024) 一致

  // 各平台默认配置，管理员只需填 Key；也可完全自定义
  const PRESETS = {
    zhipu: { label: '智谱 AI（embedding-3）', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', model: 'embedding-3', dims: 1024 },
    dashscope: { label: '阿里云百炼（text-embedding-v3）', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'text-embedding-v3', dims: 1024 },
    siliconflow: { label: '硅基流动（bge-m3）', baseUrl: 'https://api.siliconflow.cn/v1', model: 'BAAI/bge-m3', dims: 1024 },
    openai: { label: 'OpenAI（text-embedding-3-large）', baseUrl: 'https://api.openai.com/v1', model: 'text-embedding-3-large', dims: 1024 },
    custom: { label: '自定义（OpenAI 兼容接口）', baseUrl: '', model: '', dims: 1024 }
  };

  // 内存缓存：服务端配置的非敏感部分 + hasKey
  let cache = null;
  let loaded = false;

  function detectPreset(baseUrl, model) {
    for (const k of Object.keys(PRESETS)) {
      if (k === 'custom') continue;
      const p = PRESETS[k];
      if (p.baseUrl && baseUrl && String(baseUrl).replace(/\/+$/, '') === p.baseUrl) return k;
    }
    return 'custom';
  }

  // 从服务端拉取配置（管理员）；非管理员调用会 403，静默忽略
  async function loadRemote() {
    try {
      const s = await A.get('/api/settings/embedding');
      cache = s && s.baseUrl && s.model
        ? { preset: s.preset || detectPreset(s.baseUrl, s.model), baseUrl: s.baseUrl, model: s.model, dims: s.dims || VECTOR_DIM, apiKey: '', hasKey: !!s.hasKey, mask: s.mask || '' }
        : null;
    } catch (e) {
      cache = null;
    }
    loaded = true;
    return cache;
  }

  // 同步读取：已配置 = 有 baseUrl/model 且服务端有 Key（或刚保存过）
  function getConfig() {
    return cache;
  }

  function isConfigured() {
    return !!(cache && cache.baseUrl && cache.model && cache.hasKey !== false);
  }

  // 保存配置到服务端（apiKey 为空表示沿用原 Key）
  async function setConfig(cfg) {
    const c = Object.assign({ preset: 'custom', baseUrl: '', model: '', apiKey: '', dims: VECTOR_DIM }, cfg || {});
    c.baseUrl = String(c.baseUrl || '').trim().replace(/\/+$/, '');
    c.model = String(c.model || '').trim();
    c.apiKey = String(c.apiKey || '').trim();
    c.dims = Number(c.dims) || VECTOR_DIM;
    const s = await A.put('/api/settings/embedding', {
      preset: c.preset, baseUrl: c.baseUrl, model: c.model, dims: c.dims,
      apiKey: c.apiKey || undefined
    });
    cache = { preset: s.preset || c.preset, baseUrl: s.baseUrl, model: s.model, dims: s.dims || VECTOR_DIM, apiKey: '', hasKey: !!s.hasKey, mask: s.mask || '' };
    return cache;
  }

  // 清除：服务端删除配置（向量数据保留）
  async function clearConfig() {
    try { await A.put('/api/settings/embedding', { baseUrl: '', model: '', preset: 'custom', dims: VECTOR_DIM, apiKey: '', clear: true }); } catch (e) { /* ignore */ }
    cache = null;
  }

  function presetOf(cfg) {
    return PRESETS[cfg && cfg.preset] || PRESETS.custom;
  }

  // 组装条目用于向量化的文本（与服务端 buildText 保持一致）
  function itemToText(it) {
    return [
      it.title || '',
      it.kind === '产品漏洞' ? '产品漏洞' : '',
      it.product ? '产品:' + it.product : '',
      it.module ? '模块:' + it.module : '',
      it.error_code ? '报错码:' + it.error_code : '',
      String(it.content || '').slice(0, 600),
      it.solution ? '解决:' + String(it.solution).slice(0, 500) : '',
      (it.tags || []).length ? '标签:' + it.tags.join(' ') : ''
    ].filter(Boolean).join('\n');
  }

  // 向量转 pgvector 字面量：'[0.1,0.2,...]'（服务端也接受数组；保留以便 app.js 兼容）
  function toVectorLiteral(vec) {
    if (!Array.isArray(vec) || !vec.length) throw new Error('空向量');
    if (vec.length !== VECTOR_DIM) {
      throw new Error('向量维度 ' + vec.length + ' 与库定义 ' + VECTOR_DIM + ' 不一致，请更换模型或调整 dimensions');
    }
    return '[' + vec.map((v) => Number(v).toFixed(6)).join(',') + ']';
  }

  // 批量向量化：服务端调用上游；返回与 inputs 等长的向量数组
  async function embedBatch(texts) {
    if (!isConfigured()) throw new Error('未配置 embedding 接口');
    if (!texts.length) return [];
    const BATCH = 16;
    const out = [];
    for (let i = 0; i < texts.length; i += BATCH) {
      const chunk = texts.slice(i, i + BATCH);
      let vecs;
      try {
        vecs = await A.post('/api/vectors/embed', { texts: chunk }, { timeoutMs: 90000 });
      } catch (e) {
        if (chunk.length === 1) throw e;
        // 整批失败：逐条重试，定位坏数据
        for (const t of chunk) {
          const one = await A.post('/api/vectors/embed', { texts: [t] }, { timeoutMs: 60000 });
          out.push(one[0]);
        }
        continue;
      }
      vecs.forEach((v) => out.push(v));
    }
    return out;
  }

  async function embedQuery(text) {
    const vec = await A.post('/api/vectors/embed-query', { text: String(text || '').slice(0, 1500) }, { timeoutMs: 60000 });
    return vec;
  }

  // 连通性测试：走服务端（草稿配置）
  async function testConnection(cfg) {
    const t0 = Date.now();
    try {
      const r = await A.post('/api/settings/embedding/test', cfg, { timeoutMs: 30000 });
      const ok = !!r.ok;
      return {
        ok,
        dims: r.dim || 0,
        model: cfg.model,
        latencyMs: r.latencyMs || (Date.now() - t0),
        message: ok
          ? (r.dimWarning ? '连通正常，但' + r.dimWarning : '连通正常，维度 ' + (r.dim || VECTOR_DIM))
          : (r.error || '连接失败')
      };
    } catch (e) {
      return { ok: false, dims: 0, model: cfg.model, latencyMs: Date.now() - t0, message: e.message };
    }
  }

  return { VECTOR_DIM, PRESETS, getConfig, setConfig, clearConfig, isConfigured, presetOf, itemToText, embedBatch, embedQuery, toVectorLiteral, testConnection, loadRemote };
})();
window.EMBEDDING = EMBEDDING;
