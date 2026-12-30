// LLM 代理：POST /api/llm/chat（SSE 流式转发）/ GET /api/llm/models
'use strict';
const express = require('express');
const config = require('../config');
const llm = require('../services/llm');
const { HttpError, requireAuth, requireAdmin, requireCsrf, rateLimit, h } = require('../middleware/auth');

const router = express.Router();
router.use(requireAuth);

// SSE：前端 llm.js 的 collectStream 期待 OpenAI 风格 chunk：data: {...}\n\n，结束 data: [DONE]
router.post('/chat', requireCsrf, rateLimit({ max: config.rateLimit.llmPerMin, keyFn: (req) => 'u:' + (req.user ? req.user.id : req.ip) }), h(async (req, res) => {
  const b = req.body || {};
  const messages = Array.isArray(b.messages) ? b.messages : (b.user ? [{ role: 'system', content: b.system || '' }, { role: 'user', content: b.user }] : null);
  if (!messages || !messages.length) throw new HttpError(400, 'VALIDATION', 'messages 不能为空');

  const upstream = await llm.openChatStream({ messages, temperature: b.temperature, max_tokens: Math.min(b.max_tokens || config.watchdog.maxTokens, config.watchdog.maxTokens) }, { model: b.model, timeoutMs: b.timeoutMs });
  const { res: up, ctrl, timer, model, started } = upstream;

  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');

  let firstChunk = true;
  let finished = false;
  let promptTokens = 0, completionTokens = 0;
  let lastUsage = null;
  // 看门狗：首字节 / 空闲
  let idleTimer = null;
  const armIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => { ctrl.abort(); }, config.watchdog.idleMs);
  };
  const firstTimer = setTimeout(() => { if (firstChunk) ctrl.abort(); }, config.watchdog.firstChunkMs);

  const finish = (errCode) => {
    if (finished) return;
    finished = true;
    clearTimeout(firstTimer);
    if (idleTimer) clearTimeout(idleTimer);
    clearTimeout(timer);
    llm.recordUsage({ endpoint: b.endpoint || 'chat', model, prompt_tokens: promptTokens, completion_tokens: completionTokens, latencyMs: Date.now() - started, ok: !errCode, errCode, ownerId: req.user.id });
    try { res.write('data: [DONE]\n\n'); } catch (_) { /* ignore */ }
    try { res.end(); } catch (_) { /* ignore */ }
  };

  req.on('close', () => { if (!finished) { ctrl.abort(); finish('CLIENT_ABORT'); } });

  try {
    const reader = up.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    armIdle();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (payload === '[DONE]') { finish(); return; }
        if (firstChunk) { firstChunk = false; clearTimeout(firstTimer); }
        armIdle();
        try {
          const j = JSON.parse(payload);
          if (j.usage) { lastUsage = j.usage; promptTokens = j.usage.prompt_tokens ?? promptTokens; completionTokens = j.usage.completion_tokens ?? completionTokens; }
        } catch (_) { /* 非 JSON 块原样转发 */ }
        res.write('data: ' + payload + '\n\n');
      }
    }
    finish();
  } catch (e) {
    if (e.name === 'AbortError') {
      // 首字节超时 → 报错；中途超时 → 若已有内容则正常结束
      if (firstChunk) {
        if (!res.headersSent) throw new HttpError(504, 'LLM_TIMEOUT', '模型响应超时');
        finish('LLM_TIMEOUT');
      } else {
        finish('LLM_IDLE_TIMEOUT');
      }
    } else {
      if (!res.headersSent) throw e;
      finish('LLM_UPSTREAM');
    }
  }
}));

// 非流式（内部/测试用）
router.post('/chat-json', requireCsrf, h(async (req, res) => {
  const b = req.body || {};
  const r = await llm.chatOnce({ messages: b.messages, temperature: b.temperature }, { model: b.model, timeoutMs: b.timeoutMs, endpoint: b.endpoint, ownerId: req.user.id });
  res.json({ ok: true, data: { content: r.content, usage: r.usage } });
}));

router.get('/models', requireAdmin, h(async (req, res) => {
  const list = await llm.listModels();
  res.json({ ok: true, data: list });
}));

module.exports = router;
