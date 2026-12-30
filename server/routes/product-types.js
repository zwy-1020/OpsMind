// 产品类型字典
'use strict';
const express = require('express');
const db = require('../db');
const { HttpError, requireAuth, requireAdmin, requireCsrf, h, audit } = require('../middleware/auth');

const router = express.Router();
router.use(requireAuth);

const COLS = 'id, name, sort_order, is_builtin';

router.get('/', h(async (req, res) => {
  const rows = await db.many(`SELECT ${COLS} FROM product_types ORDER BY sort_order ASC, id ASC`);
  res.json({ ok: true, data: rows });
}));

router.post('/', requireAdmin, requireCsrf, h(async (req, res) => {
  const name = String((req.body || {}).name || '').trim();
  if (!name) throw new HttpError(400, 'VALIDATION', '名称不能为空');
  const dup = await db.one('SELECT id FROM product_types WHERE name = $1', [name]);
  if (dup) throw new HttpError(409, 'DUPLICATE', '该产品类型已存在');
  const maxRow = await db.one('SELECT sort_order FROM product_types ORDER BY sort_order DESC LIMIT 1');
  const max = maxRow && typeof maxRow.sort_order === 'number' ? maxRow.sort_order : 0;
  const row = await db.one(
    `INSERT INTO product_types (name, sort_order, is_builtin, created_by) VALUES ($1, $2, false, $3) RETURNING ${COLS}`,
    [name, max + 1, req.user.name]
  );
  await audit(req, '新增产品类型', null, name);
  res.json({ ok: true, data: row });
}));

router.delete('/:id(\\d+)', requireAdmin, requireCsrf, h(async (req, res) => {
  const id = Number(req.params.id);
  const row = await db.one('SELECT * FROM product_types WHERE id = $1', [id]);
  if (!row) throw new HttpError(404, 'NOT_FOUND', '类型不存在');
  if (row.is_builtin) throw new HttpError(400, 'BUILTIN', '内置类型不可删除');
  const used = await db.one('SELECT COUNT(*)::int AS n FROM knowledge_items WHERE product = $1', [row.name]);
  if (used && used.n > 0) throw new HttpError(409, 'IN_USE', `该类型下仍有 ${used.n} 条条目，请先批量修改产品后再删除`);
  await db.q('DELETE FROM product_types WHERE id = $1', [id]);
  await audit(req, '删除产品类型', null, row.name);
  res.json({ ok: true, data: [row] });
}));

// 某产品下的条目数
router.get('/count', h(async (req, res) => {
  const name = String(req.query.name || '');
  const row = await db.one('SELECT COUNT(*)::int AS n FROM knowledge_items WHERE product = $1', [name]);
  res.json({ ok: true, data: row ? row.n : 0 });
}));

module.exports = router;
