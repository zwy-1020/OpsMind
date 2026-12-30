// 向量：检索（登录）/ 统计 / 待建 / 服务端建向量（admin）/ 查询向量（登录，供问答 embedQuery）
'use strict';
const express = require('express');
const db = require('../db');
const llm = require('../services/llm');
const { HttpError, requireAuth, requireAdmin, requireCsrf, h, audit } = require('../middleware/auth');

const router = express.Router();
router.use(requireAuth);

function toLiteral(vec) {
  if (!Array.isArray(vec) || !vec.length) throw new HttpError(400, 'VALIDATION', '向量格式错误');
  return '[' + vec.map((x) => Number(x)).join(',') + ']';
}

// 组合用于 embedding 的文本（与前端 embedding.js 的 buildText 保持一致）
function buildText(it) {
  const parts = [`标题：${it.title}`, `产品：${it.product || ''}${it.module ? ' / ' + it.module : ''}`];
  if (it.error_code) parts.push(`报错码：${it.error_code}`);
  if (Array.isArray(it.tags) && it.tags.length) parts.push(`标签：${it.tags.join('、')}`);
  parts.push(`现象：${it.content || ''}`);
  if (it.solution) parts.push(`方案：${it.solution}`);
  return parts.join('\n');
}

// 检索
router.post('/search', h(async (req, res) => {
  const { queryVec, topK, minSim } = req.body || {};
  const rows = await db.many('SELECT * FROM kb_vector_search($1::vector, $2, $3)', [toLiteral(queryVec), Math.min(200, Math.max(1, Number(topK) || 50)), typeof minSim === 'number' ? minSim : 0.3]);
  res.json({ ok: true, data: rows });
}));

// 统计
router.get('/stats', h(async (req, res) => {
  const row = await db.one(`SELECT COUNT(*) FILTER (WHERE status = '已发布')::int AS published, COUNT(*) FILTER (WHERE status = '已发布' AND embedding IS NOT NULL)::int AS embedded FROM knowledge_items`);
  res.json({ ok: true, data: row || { published: 0, embedded: 0 } });
}));

// 查询向量（问答用）：服务端调 embedding，返回向量
router.post('/embed-query', h(async (req, res) => {
  const text = String((req.body || {}).text || '').trim();
  if (!text) throw new HttpError(400, 'VALIDATION', '文本为空');
  const vecs = await llm.embed([text], { ownerId: req.user.id });
  res.json({ ok: true, data: vecs[0] || [] });
}));

// 批量向量（前端 ensureEmbedding 用）：{ texts: [] } → vectors
router.post('/embed', h(async (req, res) => {
  const texts = (req.body || {}).texts;
  if (!Array.isArray(texts) || !texts.length) throw new HttpError(400, 'VALIDATION', 'texts 为空');
  const vecs = await llm.embed(texts.slice(0, 64), { ownerId: req.user.id });
  res.json({ ok: true, data: vecs });
}));

// 待建列表
router.get('/missing', requireAdmin, h(async (req, res) => {
  const model = req.query.model ? String(req.query.model) : null;
  const cond = model ? 'embedding IS NULL OR embedding_model <> $2' : 'embedding IS NULL';
  const params = model ? ['已发布', model, Math.min(500, Number(req.query.limit) || 100)] : ['已发布', Math.min(500, Number(req.query.limit) || 100)];
  const rows = await db.many(
    `SELECT id, title, content, solution, product, module, error_code, tags, kind, embedding_model
     FROM knowledge_items WHERE status = $1 AND (${cond}) ORDER BY cite_count DESC LIMIT $${params.length}`,
    params
  );
  res.json({ ok: true, data: rows });
}));

// 服务端建向量：{ ids?, model?, limit? } → { done, failed, model }
router.post('/build', requireAdmin, requireCsrf, h(async (req, res) => {
  const { ids, model, limit } = req.body || {};
  const BATCH = 16;
  const s = await llm.getSettings('embedding');
  if (!s || !s.apiKey) throw new HttpError(400, 'EMBEDDING_NOT_CONFIGURED', 'Embedding 未配置');
  const modelName = model || s.model;
  let rows;
  if (Array.isArray(ids) && ids.length) {
    rows = await db.many(`SELECT id, title, content, solution, product, module, error_code, tags, kind FROM knowledge_items WHERE id = ANY($1) AND status = '已发布'`, [ids.map(Number)]);
  } else {
    const cap = Math.min(500, Number(limit) || 100);
    rows = await db.many(
      `SELECT id, title, content, solution, product, module, error_code, tags, kind FROM knowledge_items
       WHERE status = '已发布' AND (embedding IS NULL OR embedding_model IS NULL OR embedding_model <> $1)
       ORDER BY cite_count DESC LIMIT $2`, [modelName, cap]
    );
  }
  let done = 0, failed = 0;
  for (let i = 0; i < rows.length; i += BATCH) {
    const chunk = rows.slice(i, i + BATCH);
    const texts = chunk.map(buildText);
    let vectors = null;
    try { vectors = await llm.embed(texts, { model: modelName, ownerId: req.user.id }); }
    catch (e) {
      // 整批失败 → 逐条重试
      for (let j = 0; j < chunk.length; j++) {
        try {
          const v = await llm.embed([texts[j]], { model: modelName, ownerId: req.user.id });
          await db.q('UPDATE knowledge_items SET embedding = $1::vector, embedding_model = $2, embedding_at = now() WHERE id = $3', [toLiteral(v[0]), modelName, chunk[j].id]);
          done++;
        } catch (_) { failed++; }
      }
      continue;
    }
    for (let j = 0; j < chunk.length; j++) {
      if (!vectors[j]) { failed++; continue; }
      await db.q('UPDATE knowledge_items SET embedding = $1::vector, embedding_model = $2, embedding_at = now() WHERE id = $3', [toLiteral(vectors[j]), modelName, chunk[j].id]);
      done++;
    }
  }
  await audit(req, '建向量', null, `${done} 成功 / ${failed} 失败 / ${modelName}`);
  res.json({ ok: true, data: { done, failed, model: modelName } });
}));

// 写单条向量（兼容前端 ensureEmbedding：{ id, vector, model }）
router.put('/item/:id(\\d+)', requireAdmin, requireCsrf, h(async (req, res) => {
  const { vector, model } = req.body || {};
  if (!Array.isArray(vector)) throw new HttpError(400, 'VALIDATION', 'vector 必填');
  const row = await db.one(
    'UPDATE knowledge_items SET embedding = $1::vector, embedding_model = $2, embedding_at = now() WHERE id = $3 RETURNING id, embedding_model',
    [toLiteral(vector), model || 'unknown', Number(req.params.id)]
  );
  res.json({ ok: true, data: row });
}));

module.exports = router;
