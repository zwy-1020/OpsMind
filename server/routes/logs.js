// 操作日志（admin）与用量统计（admin）；任何登录用户可写操作日志
'use strict';
const express = require('express');
const db = require('../db');
const { HttpError, requireAuth, requireAdmin, requireCsrf, h } = require('../middleware/auth');

const router = express.Router();
router.use(requireAuth);

router.get('/', requireAdmin, h(async (req, res) => {
  const limit = Math.min(1000, Number(req.query.limit) || 200);
  const rows = await db.many('SELECT id, operator, action, target_id, detail, ip, created_at FROM operation_logs ORDER BY created_at DESC LIMIT $1', [limit]);
  res.json({ ok: true, data: rows });
}));

router.post('/', requireCsrf, h(async (req, res) => {
  const { action, target_id, detail } = req.body || {};
  if (!action) throw new HttpError(400, 'VALIDATION', 'action 必填');
  const row = await db.one(
    'INSERT INTO operation_logs (owner_id, operator, action, target_id, detail, ip) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id',
    [req.user.id, req.user.name, action, target_id == null ? null : String(target_id), detail == null ? null : (typeof detail === 'string' ? detail : JSON.stringify(detail)), req.ip]
  );
  res.json({ ok: true, data: row });
}));

router.get('/usage', requireAdmin, h(async (req, res) => {
  const days = Math.min(90, Number(req.query.days) || 30);
  const byEndpoint = await db.many(
    `SELECT endpoint, model, COUNT(*)::int AS calls, SUM(prompt_tokens)::int AS prompt_tokens, SUM(completion_tokens)::int AS completion_tokens,
            ROUND(AVG(latency_ms))::int AS avg_latency_ms, COUNT(*) FILTER (WHERE NOT ok)::int AS errors
     FROM usage_stats WHERE created_at > now() - ($1 || ' days')::interval GROUP BY endpoint, model ORDER BY calls DESC`, [days]
  );
  const byDay = await db.many(
    `SELECT date_trunc('day', created_at)::date AS day, endpoint, COUNT(*)::int AS calls, SUM(prompt_tokens)::int AS prompt_tokens, SUM(completion_tokens)::int AS completion_tokens
     FROM usage_stats WHERE created_at > now() - ($1 || ' days')::interval GROUP BY 1, 2 ORDER BY 1 DESC, 2`, [days]
  );
  res.json({ ok: true, data: { byEndpoint, byDay, days } });
}));

module.exports = router;
