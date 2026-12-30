// 知识条目：列表/分页/详情/新增/更新/删除/批量/引用/审核记录/上报
'use strict';
const express = require('express');
const db = require('../db');
const guard = require('../services/guard');
const { HttpError, requireAuth, requireAdmin, requireCsrf, h, audit } = require('../middleware/auth');

const router = express.Router();
router.use(requireAuth);

// 与前端 KI_COLS 一致：不含 embedding
const COLS = `id, owner_id, title, content, product, module, category, solution, environment, version, tags,
  vector_id, similarity_ref, source, status, reporter, report_time, auditor, audit_time, audit_opinion,
  cite_count, creator, kind, error_code, created_at, updated_at, embedding_model, embedding_at`;

const WRITABLE = ['title', 'content', 'product', 'module', 'category', 'solution', 'environment', 'version', 'tags',
  'vector_id', 'similarity_ref', 'source', 'status', 'reporter', 'report_time', 'auditor', 'audit_time', 'audit_opinion',
  'creator', 'kind', 'error_code'];

function pick(body, allowed) {
  const out = {};
  for (const k of allowed) if (body[k] !== undefined) out[k] = body[k];
  return out;
}

function buildWhere(query, user) {
  const where = [];
  const params = [];
  const push = (sql, val) => { params.push(val); where.push(sql.replace('?', '$' + params.length)); };
  if (user.role !== 'admin') where.push(`(status = '已发布' OR owner_id = ${user.id})`);
  if (query.status) push('status = ?', query.status);
  if (query.kind) push('kind = ?', query.kind);
  if (query.category) push('category = ?', query.category);
  if (query.source) push('source = ?', query.source);
  if (query.product) push('product ILIKE ?', '%' + query.product + '%');
  if (query.q) {
    const kw = String(query.q).trim();
    if (kw) where.push('(title ILIKE ? OR content ILIKE ? OR error_code ILIKE ? OR tags::text ILIKE ? OR solution ILIKE ?)');
    const like = '%' + kw + '%';
    for (let i = 0; i < 5; i++) params.push(like);
  }
  if (query.ids) {
    const ids = String(query.ids).split(',').map((x) => Number(x)).filter(Number.isFinite);
    if (ids.length) where.push('id = ANY(?)'), params.push(ids);
  }
  return { where: where.join(' AND ') || 'TRUE', params };
}

// ---------- 查询 ----------
router.get('/', h(async (req, res) => {
  const user = req.user;
  const q = req.query || {};
  const { where, params } = buildWhere(q, user);
  const sort = q.sort === 'cite' ? 'cite_count DESC, updated_at DESC' : 'updated_at DESC, id DESC';

  if (q.mode === 'published') {
    const rows = await db.many(`SELECT ${COLS} FROM knowledge_items WHERE status = '已发布' ORDER BY cite_count DESC, updated_at DESC LIMIT $1`, [Math.min(2000, Number(q.limit) || 1000)]);
    return res.json({ ok: true, data: rows });
  }
  if (q.mode === 'titles') {
    const rows = await db.many(`SELECT title FROM knowledge_items WHERE ${where} ORDER BY updated_at DESC LIMIT $${params.length + 1}`, params.concat([Math.min(5000, Number(q.limit) || 2000)]));
    return res.json({ ok: true, data: rows.map((r) => r.title) });
  }
  if (q.mode === 'titleMap') {
    const rows = await db.many(`SELECT id, title, status, updated_at FROM knowledge_items WHERE ${where} ORDER BY updated_at DESC LIMIT $${params.length + 1}`, params.concat([Math.min(5000, Number(q.limit) || 5000)]));
    const map = {};
    for (const r of rows) if (!map[r.title]) map[r.title] = r;
    return res.json({ ok: true, data: map });
  }
  if (q.mode === 'tags') {
    const rows = await db.many(`SELECT id, tags FROM knowledge_items WHERE ${where}`, params);
    return res.json({ ok: true, data: rows });
  }
  if (q.mode === 'list') {
    const rows = await db.many(`SELECT ${COLS} FROM knowledge_items WHERE ${where} ORDER BY ${sort} LIMIT $${params.length + 1}`, params.concat([Math.min(1000, Number(q.limit) || 300)]));
    return res.json({ ok: true, data: rows });
  }
  // 默认：分页 { rows, total, page, pageSize }
  const size = Math.min(500, Math.max(1, Number(q.pageSize) || 100));
  const page = Math.max(1, Number(q.page) || 1);
  const from = (page - 1) * size;
  const totalRow = await db.one(`SELECT COUNT(*)::int AS n FROM knowledge_items WHERE ${where}`, params);
  const rows = await db.many(`SELECT ${COLS} FROM knowledge_items WHERE ${where} ORDER BY ${sort} LIMIT $${params.length + 1} OFFSET $${params.length + 2}`, params.concat([size, from]));
  res.json({ ok: true, data: { rows, total: totalRow ? totalRow.n : 0, page, pageSize: size } });
}));

router.get('/:id(\\d+)', h(async (req, res) => {
  const row = await guard.loadItemFor(req);
  res.json({ ok: true, data: row });
}));

router.get('/:id(\\d+)/audit-logs', requireAdmin, h(async (req, res) => {
  const rows = await db.many('SELECT * FROM audit_logs WHERE knowledge_id = $1 ORDER BY created_at DESC', [req.params.id]);
  res.json({ ok: true, data: rows });
}));

// ---------- 写操作（admin） ----------
router.post('/', requireAdmin, requireCsrf, h(async (req, res) => {
  const rows = Array.isArray(req.body) ? req.body : (Array.isArray(req.body.rows) ? req.body.rows : [req.body]);
  if (!rows.length) throw new HttpError(400, 'VALIDATION', '没有可写入的数据');
  const inserted = [];
  await db.withTx(async (c) => {
    for (const r of rows) {
      const p = pick(r, WRITABLE);
      if (!p.title || !p.content) throw new HttpError(400, 'VALIDATION', '标题与内容不能为空');
      p.status = p.status || '草稿';
      p.owner_id = req.user.id;
      p.creator = p.creator || req.user.name;
      const keys = Object.keys(p);
      const vals = keys.map((k) => p[k]);
      const row = await c.one(`INSERT INTO knowledge_items (${keys.join(',')}) VALUES (${keys.map((_, i) => '$' + (i + 1)).join(',')}) RETURNING ${COLS}`, vals);
      inserted.push(row);
    }
  });
  if (inserted.length <= 20) {
    for (const it of inserted) await audit(req, '新增录入', it.id, it.title);
  } else {
    await audit(req, '批量新增', null, `${inserted.length} 条`);
  }
  res.json({ ok: true, data: inserted.length === 1 && !Array.isArray(req.body) && !Array.isArray(req.body.rows) ? inserted[0] : inserted });
}));

router.put('/:id(\\d+)', requireAdmin, requireCsrf, h(async (req, res) => {
  const row = await db.one('SELECT id, status, embedding IS NOT NULL AS has_vec FROM knowledge_items WHERE id = $1', [req.params.id]);
  if (!row) throw new HttpError(404, 'NOT_FOUND', '条目不存在');
  const p = pick(req.body || {}, WRITABLE);
  if ('owner_id' in (req.body || {}) && req.body.owner_id !== undefined && req.body.owner_id !== null) p.owner_id = req.body.owner_id;
  // 内容字段变化 → 向量失效
  const contentChanged = ['title', 'content', 'solution', 'product', 'module', 'error_code', 'tags', 'kind'].some((k) => k in p);
  if (contentChanged) { p.embedding = null; p.embedding_model = null; p.embedding_at = null; }
  const keys = Object.keys(p);
  if (!keys.length) throw new HttpError(400, 'VALIDATION', '没有需要更新的字段');
  const vals = keys.map((k) => p[k]);
  const updated = await db.one(`UPDATE knowledge_items SET ${keys.map((k, i) `${k} = $${i + 1}`).join(', ')} WHERE id = $${keys.length + 1} RETURNING ${COLS}`, vals.concat([req.params.id]));
  res.json({ ok: true, data: updated });
}));

router.delete('/:id(\\d+)', requireAdmin, requireCsrf, h(async (req, res) => {
  const row = await db.one('DELETE FROM knowledge_items WHERE id = $1 RETURNING id', [req.params.id]);
  if (!row) throw new HttpError(404, 'NOT_FOUND', '条目不存在');
  res.json({ ok: true, data: [row] });
}));

// 批量：{ ids, action: 'update'|'delete', patch }
router.post('/batch', requireAdmin, requireCsrf, h(async (req, res) => {
  const { ids, action, patch } = req.body || {};
  if (!Array.isArray(ids) || !ids.length) throw new HttpError(400, 'VALIDATION', '缺少 ids');
  const numIds = ids.map(Number).filter(Number.isFinite);
  if (action === 'delete') {
    const rows = await db.many('DELETE FROM knowledge_items WHERE id = ANY($1) RETURNING *', [numIds]);
    return res.json({ ok: true, data: rows });
  }
  if (action === 'update') {
    const p = pick(patch || {}, WRITABLE);
    const contentChanged = ['title', 'content', 'solution', 'product', 'module', 'error_code', 'tags', 'kind'].some((k) => k in p);
    if (contentChanged) { p.embedding = null; p.embedding_model = null; p.embedding_at = null; }
    const keys = Object.keys(p);
    if (!keys.length) throw new HttpError(400, 'VALIDATION', '没有需要更新的字段');
    const rows = await db.many(`UPDATE knowledge_items SET ${keys.map((k, i) => `${k} = $${i + 1}`).join(', ')} WHERE id = ANY($${keys.length + 1}) RETURNING *`, keys.map((k) => p[k]).concat([numIds]));
    return res.json({ ok: true, data: rows });
  }
  if (action === 'clear-embedding') {
    const rows = await db.many(`UPDATE knowledge_items SET embedding = NULL, embedding_model = NULL, embedding_at = NULL WHERE status = '已发布' AND embedding IS NOT NULL RETURNING id`, []);
    return res.json({ ok: true, data: rows });
  }
  throw new HttpError(400, 'VALIDATION', '不支持的批量操作');
}));

router.post('/:id(\\d+)/cite', requireCsrf, h(async (req, res) => {
  const row = await guard.loadItemFor(req);
  await db.q('SELECT increment_cite($1)', [row.id]);
  res.json({ ok: true, data: null });
}));

// 兼容旧前端：直接写审计记录（仅 admin）
router.post('/audit-logs', requireAdmin, requireCsrf, h(async (req, res) => {
  const { knowledge_id, action, opinion } = req.body || {};
  if (!knowledge_id || !action) throw new HttpError(400, 'VALIDATION', '参数不完整');
  const row = await db.one(
    'INSERT INTO audit_logs (owner_id, knowledge_id, auditor, action, opinion) VALUES ($1, $2, $3, $4, $5) RETURNING *',
    [req.user.id, knowledge_id, req.user.name, action, opinion || null]
  );
  res.json({ ok: true, data: row });
}));

module.exports = { router, COLS, WRITABLE, pick };
