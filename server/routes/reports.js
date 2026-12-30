// 上报与审核：上报（登录用户）/ 我的上报 / 审核（admin，事务内更新 + 审计）
'use strict';
const express = require('express');
const db = require('../db');
const { HttpError, requireAuth, requireAdmin, requireCsrf, h, audit } = require('../middleware/auth');
const { COLS, pick, WRITABLE } = require('./knowledge');

const router = express.Router();
router.use(requireAuth);

// 上报：status=待审核，owner=当前用户
router.post('/', requireCsrf, h(async (req, res) => {
  const b = req.body || {};
  if (!b.title || !b.content) throw new HttpError(400, 'VALIDATION', '标题与问题现象不能为空');
  const p = pick(b, ['title', 'content', 'product', 'module', 'category', 'solution', 'environment', 'version', 'tags', 'kind', 'error_code', 'reporter', 'report_time', 'creator']);
  p.status = '待审核';
  p.source = '用户上报';
  p.owner_id = req.user.id;
  p.creator = p.creator || req.user.name;
  p.reporter = p.reporter || req.user.name;
  p.report_time = p.report_time || new Date().toISOString();
  const keys = Object.keys(p);
  const row = await db.one(`INSERT INTO knowledge_items (${keys.join(',')}) VALUES (${keys.map((_, i) => '$' + (i + 1)).join(',')}) RETURNING ${COLS}`, keys.map((k) => p[k]));
  await audit(req, '问题上报', row.id, { title: row.title, product: row.product, category: row.category });
  res.json({ ok: true, data: row });
}));

// 列表：mine=1 仅本人（任何角色）；admin 可看全部
router.get('/', h(async (req, res) => {
  const q = req.query || {};
  const where = [];
  const params = [];
  if (q.mine === '1') { where.push('owner_id = $' + (params.length + 1)); params.push(req.user.id); }
  else if (req.user.role !== 'admin') { where.push('(status = $' + (params.length + 1) + ' OR owner_id = $' + (params.length + 2) + ')'); params.push('已发布', req.user.id); }
  if (q.status) { where.push('status = $' + (params.length + 1)); params.push(q.status); }
  const sql = `SELECT ${COLS} FROM knowledge_items WHERE ${where.join(' AND ') || 'TRUE'} ORDER BY updated_at DESC LIMIT $${params.length + 1}`;
  const rows = await db.many(sql, params.concat([Math.min(1000, Number(q.limit) || 300)]));
  res.json({ ok: true, data: rows });
}));

// 审核：{ action: 'approve'|'reject'|'merge', opinion, targetId, patch }
router.post('/:id(\\d+)/audit', requireAdmin, requireCsrf, h(async (req, res) => {
  const { action, opinion, targetId, patch } = req.body || {};
  const id = Number(req.params.id);
  const row = await db.one('SELECT * FROM knowledge_items WHERE id = $1', [id]);
  if (!row) throw new HttpError(404, 'NOT_FOUND', '条目不存在');
  const now = new Date().toISOString();
  const name = req.user.name;

  await db.withTx(async (c) => {
    if (action === 'approve') {
      const extra = pick(patch || {}, WRITABLE);
      await c.q(
        `UPDATE knowledge_items SET status = '已发布', auditor = $1, audit_time = $2, audit_opinion = NULL,
          title = COALESCE($3, title), content = COALESCE($4, content), solution = COALESCE($5, solution),
          product = COALESCE($6, product), module = COALESCE($7, module), category = COALESCE($8, category),
          kind = COALESCE($9, kind), tags = COALESCE($10, tags), error_code = COALESCE($11, error_code)
         WHERE id = $12`,
        [name, now, extra.title, extra.content, extra.solution, extra.product, extra.module, extra.category, extra.kind, extra.tags, extra.error_code, id]
      );
      await c.q('INSERT INTO audit_logs (owner_id, knowledge_id, auditor, action, opinion) VALUES ($1, $2, $3, $4, $5)', [req.user.id, id, name, '通过', opinion || null]);
    } else if (action === 'reject') {
      await c.q(`UPDATE knowledge_items SET status = '已驳回', auditor = $1, audit_time = $2, audit_opinion = $3 WHERE id = $4`, [name, now, opinion || null, id]);
      await c.q('INSERT INTO audit_logs (owner_id, knowledge_id, auditor, action, opinion) VALUES ($1, $2, $3, $4, $5)', [req.user.id, id, name, '驳回', opinion || null]);
    } else if (action === 'merge') {
      if (!targetId) throw new HttpError(400, 'VALIDATION', '合并需要 targetId');
      const target = await c.one('SELECT id FROM knowledge_items WHERE id = $1', [targetId]);
      if (!target) throw new HttpError(404, 'NOT_FOUND', '合并目标不存在');
      await c.q(`UPDATE knowledge_items SET status = '已驳回', auditor = $1, audit_time = $2, audit_opinion = $3 WHERE id = $4`, [name, now, `合并至条目 #${targetId}`, id]);
      await c.q('INSERT INTO audit_logs (owner_id, knowledge_id, auditor, action, opinion) VALUES ($1, $2, $3, $4, $5)', [req.user.id, id, name, '合并', `合并至条目 #${targetId}`]);
      await c.q('SELECT increment_cite($1)', [targetId]);
    } else {
      throw new HttpError(400, 'VALIDATION', '不支持的审核操作');
    }
    await c.q('INSERT INTO operation_logs (owner_id, operator, action, target_id, detail, ip) VALUES ($1, $2, $3, $4, $5, $6)',
      [req.user.id, name, action === 'approve' ? '审核通过' : action === 'reject' ? '审核驳回' : '合并重复', String(id), opinion || null, req.ip]);
  });

  const updated = await db.one(`SELECT ${COLS} FROM knowledge_items WHERE id = $1`, [id]);
  res.json({ ok: true, data: updated });
}));

module.exports = router;
