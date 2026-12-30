// 认证路由：钉钉扫码登录（主）/ 账号密码（管理员兜底）/ me / logout
'use strict';
const express = require('express');
const bcrypt = require('bcryptjs');
const config = require('../config');
const db = require('../db');
const dingtalk = require('../services/dingtalk');
const { randomHex } = require('../services/crypto');
const { HttpError, signToken, setSession, clearSession, nonHttpOnlyCookieOpts, requireAuth, requireCsrf, rateLimit, h, audit, STATE_COOKIE } = require('../middleware/auth');

const router = express.Router();

function publicUser(u) {
  return { id: u.id, name: u.name, role: u.role, avatarUrl: u.avatar_url || null, username: u.username || null };
}

// 登录后统一流程：更新 last_login、签发 token、写审计
async function finishLogin(req, res, user, method) {
  await db.q('UPDATE users SET last_login_at = now() WHERE id = $1', [user.id]);
  const token = signToken(user);
  const csrf = setSession(res, token);
  await audit(req, '登录', null, `method=${method} role=${user.role}`);
  res.json({ ok: true, data: { user: publicUser(user), csrfToken: csrf } });
}

// 首位登录者自动成为管理员（仅当库中尚无 admin）
async function upsertDingtalkUser(info) {
  const existing = await db.one('SELECT * FROM users WHERE dingtalk_union_id = $1', [info.unionId]);
  if (existing) {
    if (existing.status !== 'active') throw new HttpError(403, 'USER_DISABLED', '账号已被禁用，请联系管理员');
    await db.q('UPDATE users SET name = $2, avatar_url = $3, dingtalk_open_id = $4, dingtalk_corp_id = $5 WHERE id = $1',
      [existing.id, info.nick, info.avatarUrl, info.openId, info.corpId]);
    return Object.assign(existing, { name: info.nick, avatar_url: info.avatarUrl });
  }
  const adminCount = Number((await db.one('SELECT COUNT(*)::int AS n FROM users WHERE role = $1', ['admin']))?.n || 0);
  const role = adminCount === 0 ? 'admin' : 'user';
  const row = await db.one(
    `INSERT INTO users (name, avatar_url, role, dingtalk_union_id, dingtalk_open_id, dingtalk_corp_id)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
    [info.nick, info.avatarUrl, role, info.unionId, info.openId, info.corpId]
  );
  return row;
}

// ---------- 钉钉 ----------
// 前端拿到 clientId/redirectUri 后渲染内嵌二维码（DTFrameLogin）
router.get('/dingtalk/config', h(async (req, res) => {
  if (!config.dingtalk.enabled) return res.json({ ok: true, data: { enabled: false } });
  const state = randomHex(16);
  await db.q('INSERT INTO auth_states (state, kind) VALUES ($1, $2) ON CONFLICT (state) DO NOTHING', [state, 'dingtalk']);
  // 同时写入 Cookie（回调时比对，防 CSRF）
  res.cookie(STATE_COOKIE, state, nonHttpOnlyCookieOpts(600));
  res.json({
    ok: true,
    data: {
      enabled: true,
      clientId: config.dingtalk.clientId,
      redirectUri: config.publicUrl + '/auth/dingtalk/callback',
      corpId: config.dingtalk.corpId || null,
      state
    }
  });
}));

// 二维码回调 / 跳转回调 都由此处理：{ authCode, state }
router.post('/dingtalk/login', rateLimit({ max: config.rateLimit.loginPerMin }), h(async (req, res) => {
  const { authCode, state } = req.body || {};
  if (!authCode) throw new HttpError(400, 'VALIDATION', '缺少授权码');
  // state 校验：Cookie 与请求体一致，且在库中存在且未使用
  const cookieState = req.cookies[STATE_COOKIE] || '';
  if (!state || !cookieState || state !== cookieState) throw new HttpError(403, 'STATE', '登录状态校验失败，请刷新页面重试');
  const st = await db.one('SELECT * FROM auth_states WHERE state = $1', [state]);
  if (!st || st.used_at) throw new HttpError(403, 'STATE', '登录状态已失效，请刷新页面重试');
  await db.q('UPDATE auth_states SET used_at = now() WHERE state = $1', [state]);
  res.clearCookie(STATE_COOKIE, { path: '/' });

  let info;
  try {
    info = await dingtalk.loginWithCode(authCode);
  } catch (e) {
    await audit(req, '登录失败', null, `dingtalk ${e.code}: ${e.message}`);
    throw new HttpError(401, e.code === 'CORP_MISMATCH' ? 'CORP_MISMATCH' : 'DINGTALK_AUTH_FAILED', e.message);
  }
  const user = await upsertDingtalkUser(info);
  await finishLogin(req, res, user, 'dingtalk');
}));

// 跳转式回调（备用：浏览器直接跳 /auth/dingtalk/callback?authCode=...&state=...）
// 返回一个极简页面，把参数转交给前端处理
// 注意：钉钉 redirect_uri 指向的是根路径 /auth/dingtalk/callback（不带 /api），
// 该路径由 index.js 以 dingtalkCallback 单独挂载；这里保留 /api/auth/dingtalk/callback 以兼容
function dingtalkCallback(req, res) {
  const authCode = String(req.query.authCode || req.query.code || '');
  const state = String(req.query.state || '');
  const error = String(req.query.error || '');
  res.type('html').send(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>登录中…</title></head>
<body><script>
  try { sessionStorage.setItem('opsmind_dd_cb', JSON.stringify({ authCode: ${JSON.stringify(authCode)}, state: ${JSON.stringify(state)}, error: ${JSON.stringify(error)} })); } catch (e) {}
  location.replace('/#/');
</script></body></html>`);
}
router.get('/dingtalk/callback', dingtalkCallback);

// ---------- 账号密码（管理员兜底） ----------
router.post('/login', rateLimit({ max: config.rateLimit.loginPerMin }), h(async (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password) throw new HttpError(400, 'VALIDATION', '请输入账号与密码');
  const user = await db.one('SELECT * FROM users WHERE username = $1', [username]);
  if (!user || !user.password_hash || !(await bcrypt.compare(password, user.password_hash))) {
    await audit(req, '登录失败', null, `password ${username}`);
    throw new HttpError(401, 'BAD_CREDENTIALS', '账号或密码错误');
  }
  if (user.status !== 'active') throw new HttpError(403, 'USER_DISABLED', '账号已被禁用');
  await finishLogin(req, res, user, 'password');
}));

router.get('/me', requireAuth, h(async (req, res) => {
  const csrf = req.csrf || '';
  res.json({ ok: true, data: { user: publicUser(req.user), csrfToken: csrf } });
}));

router.post('/logout', requireAuth, requireCsrf, h(async (req, res) => {
  await db.q('UPDATE users SET token_version = token_version + 1 WHERE id = $1', [req.user.id]);
  clearSession(res);
  await audit(req, '退出登录', null, null);
  res.json({ ok: true, data: null });
}));

module.exports = router;
module.exports.dingtalkCallback = dingtalkCallback;
