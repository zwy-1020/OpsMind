// 用户管理（admin）
'use strict';
const express = require('express');
const db = require('../db');
const { HttpError, requireAdmin, requireCsrf, h, audit } = require('../middleware/auth');

const router = express.Router();
router.use(requireAdmin);

router.get('/', h(async (req, res) => {
  const rows = await db.many(`SELECT id, username, name, avatar_url, role, status, dingtalk_union_id IS NOT NULL AS is_dingtalk, last_login_at, created_at FROM users ORDER BY created_at ASC`);
  res.json({ ok: true, data: rows });
}));

router.patch('/:id(\\d+)', requireCsrf, h(async (req, res) => {
  const id = Number(req.params.id);
  const { role, status } = req.body || {};
  if (id === req.user.id && role && role !== 'admin') throw new HttpError(400, 'SELF_DEMOTE', '不能取消自己的管理员角色');
  const sets = [];
  const params = [];
  if (role && ['admin', 'user'].includes(role)) { params.push(role); sets.push('role = $' + params.length); }
  if (status && ['active', 'disabled'].includes(status)) { params.push(status); sets.push('status = $' + params.length); sets.push('token_version = token_version + 1'); }
  if (!sets.length) throw new HttpError(400, 'VALIDATION', '没有需要更新的字段');
  params.push(id);
  const row = await db.one(`UPDATE users SET ${sets.join(', ')} WHERE id = $${params.length} RETURNING id, name, role, status`, params);
  if (!row) throw new HttpError(404, 'NOT_FOUND', '用户不存在');
  await audit(req, '调整角色', id, `role=${row.role} status=${row.status}`);
  res.json({ ok: true, data: row });
}));

module.exports = router;
