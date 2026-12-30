// 设置（LLM / Embedding，Key 加密落库，仅回显掩码）
'use strict';
const express = require('express');
const llm = require('../services/llm');
const { HttpError, requireAdmin, requireCsrf, h, audit } = require('../middleware/auth');

const router = express.Router();

router.get('/:scope(llm|embedding)', requireAdmin, h(async (req, res) => {
  const s = await llm.getSettings(req.params.scope);
  res.json({ ok: true, data: llm.publicSettings(s) });
}));

router.put('/:scope(llm|embedding)', requireAdmin, requireCsrf, h(async (req, res) => {
  const { apiKey, clear, ...valueJson } = req.body || {};
  let saved;
  if (clear) {
    saved = await llm.clearSettings(req.params.scope);
  } else {
    // 未传 apiKey 则保留原密钥
    saved = await llm.saveSettings(req.params.scope, valueJson, apiKey || null, req.user.name);
  }
  await audit(req, clear ? '清除配置' : '保存配置', null, req.params.scope);
  res.json({ ok: true, data: llm.publicSettings(saved) });
}));

router.post('/:scope(llm|embedding)/test', requireAdmin, h(async (req, res) => {
  const draft = req.body || {};
  if (!draft.apiKey) {
    const cur = await llm.getSettings(req.params.scope);
    draft.apiKey = cur ? cur.apiKey : '';
  }
  const r = await llm.testSettings(req.params.scope, draft);
  res.json({ ok: true, data: r });
}));

module.exports = router;
