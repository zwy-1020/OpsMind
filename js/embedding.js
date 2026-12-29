// Embedding 模块：调用外部 OpenAI 兼容 /v1/embeddings 接口把文本转为向量
// 配置由管理员在「向量索引」设置里填写，保存在浏览器 localStorage（仅管理员本机）。
// 兼容：OpenAI / 智谱 / 通义 / 硅基流动 / DeepInfra / Ollama(OpenAI 兼容模式) 等。
const EMBEDDING = (function () {
  'use strict';
  const STORE_KEY = 'kb_embedding_config';
  const VECTOR_DIM = 1024; // 必须与 database/vector.sql 的 vector(1024) 一致

  // 各平台默认配置，用户只需填 Key；也可完全自定义
  const PRESETS = {
    zhipu: {
      label: '智谱 AI（embedding-3）',
      baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
      model: 'embedding-3',
      dims: 1024
    },
    dashscope: {
      label: '阿里云百炼（text-embedding-v3）',
      baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      model: 'text-embedding-v3',
      dims: 1024
    },
    siliconflow: {
      label: '硅基流动（bge-m3）',
      baseUrl: 'https://api.siliconflow.cn/v1',
      model: 'BAAI/bge-m3',
      dims: 1024
    },
    openai: {
      label: 'OpenAI（text-embedding-3-large）',
      baseUrl: 'https://api.openai.com/v1',
      model: 'text-embedding-3-large',
      dims: 1024
    },
    custom: { label: '自定义（OpenAI 兼容接口）', baseUrl: '', model: '', dims: 1024 }
  };

  function getConfig() {
    try {
      const raw = localStorage.getItem(STORE_KEY);
      if (!raw) return null;
      const c = JSON.parse(raw);
      if (!c || !c.baseUrl || !c.model) return null;
      return c;
    } catch (e) {
      return null;
    }
  }

  function setConfig(cfg) {
    const c = Object.assign({ preset: 'custom', baseUrl: '', model: '', apiKey: '', dims: VECTOR_DIM }, cfg || {});
    c.baseUrl = String(c.baseUrl || '').trim().replace(/\/+$/, '');
    c.model = String(c.model || '').trim();
    c.apiKey = String(c.apiKey || '').trim();
    c.dims = Number(c.dims) || VECTOR_DIM;
    localStorage.setItem(STORE_KEY, JSON.stringify(c));
    return c;
  }

  function clearConfig() {
    localStorage.removeItem(STORE_KEY);
  }

  function isConfigured() {
    return !!getConfig();
  }

  function presetOf(cfg) {
    return PRESETS[cfg && cfg.preset] || PRESETS.custom;
  }

  // 组装条目用于向量化的文本：标题 + 现象 + 方案 + 标签，控制在 ~1500 字符内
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

  function withTimeout(promise, ms, label) {
    let timer;
    const t = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(label + '超时（' + Math.round(ms / 1000) + ' 秒）')), ms);
    });
    return Promise.race([promise, t]).finally(() => clearTimeout(timer));
  }

  async function postEmbeddings(cfg, inputs, dims) {
    const body = { model: cfg.model, input: inputs };
    // OpenAI 支持通过 dimensions 截断；部分兼容平台不支持该参数时自动去掉重试
    if (dims && cfg.preset === 'openai') body.dimensions = dims;
    const res = await withTimeout(fetch(cfg.baseUrl + '/embeddings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + cfg.apiKey },
      body: JSON.stringify(body)
    }), 30000, 'embedding 接口');
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      let msg = 'HTTP ' + res.status;
      try { const j = JSON.parse(text); msg += ' ' + (j.error && (j.error.message || j.error.code) || text.slice(0, 120)); } catch (e) { if (text) msg += ' ' + text.slice(0, 120); }
      throw new Error('embedding 接口返回错误：' + msg);
    }
    const json = await res.json();
    const list = Array.isArray(json.data) ? json.data : [];
    if (list.length !== inputs.length) throw new Error('embedding 返回数量不匹配（期望 ' + inputs.length + '，实际 ' + list.length + '）');
    return list;
  }

  // 向量转 pgvector 字面量：'[0.1,0.2,...]'
  function toVectorLiteral(vec) {
    if (!Array.isArray(vec) || !vec.length) throw new Error('空向量');
    if (vec.length !== VECTOR_DIM) {
      throw new Error('向量维度 ' + vec.length + ' 与库定义 ' + VECTOR_DIM + ' 不一致，请在设置中更换模型或调整 dimensions');
    }
    return '[' + vec.map((v) => Number(v).toFixed(6)).join(',') + ']';
  }

  // 批量向量化：返回与 inputs 等长的向量数组；单批失败自动降为逐条重试
  async function embedBatch(texts) {
    const cfg = getConfig();
    if (!cfg) throw new Error('未配置 embedding 接口');
    if (!texts.length) return [];
    const BATCH = 16;
    const out = [];
    for (let i = 0; i < texts.length; i += BATCH) {
      const chunk = texts.slice(i, i + BATCH);
      let data;
      try {
        data = await postEmbeddings(cfg, chunk, cfg.dims);
      } catch (e) {
        if (chunk.length === 1) throw e;
        // 整批失败：逐条重试，定位坏数据
        for (const t of chunk) {
          data = (data || []).concat(await postEmbeddings(cfg, [t], cfg.dims));
        }
      }
      data.sort((a, b) => a.index - b.index);
      data.forEach((d) => out.push(d.embedding));
    }
    return out;
  }

  async function embedQuery(text) {
    const vecs = await embedBatch([String(text || '').slice(0, 1500)]);
    return vecs[0];
  }

  // 连通性测试：返回 { ok, dims, model, latencyMs, message }
  async function testConnection(cfg) {
    const t0 = Date.now();
    try {
      const data = await postEmbeddings(cfg, ['运维知识库连通性测试'], cfg.dims);
      const vec = data[0] && data[0].embedding;
      const ok = Array.isArray(vec) && vec.length === VECTOR_DIM;
      return {
        ok,
        dims: vec ? vec.length : 0,
        model: cfg.model,
        latencyMs: Date.now() - t0,
        message: ok ? '连通正常，维度 ' + vec.length : '维度 ' + (vec ? vec.length : 0) + ' 与库定义 ' + VECTOR_DIM + ' 不一致'
      };
    } catch (e) {
      return { ok: false, dims: 0, model: cfg.model, latencyMs: Date.now() - t0, message: e.message };
    }
  }

  return { VECTOR_DIM, PRESETS, getConfig, setConfig, clearConfig, isConfigured, presetOf, itemToText, embedBatch, embedQuery, toVectorLiteral, testConnection };
})();
window.EMBEDDING = EMBEDDING;
