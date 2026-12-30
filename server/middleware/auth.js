// 认证与会话：JWT（httpOnly Cookie）+ CSRF 双提交 + 角色判定 + 限流 + 统一错误 + 审计助手
'use strict';
const jwt = require('jsonwebtoken');
const config = require('../config');
const db = require('../db');

const COOKIE_NAME = 'opsmind_session';
const CSRF_COOKIE = 'opsmind_csrf';
const STATE_COOKIE = 'opsmind_dd_state';

class HttpError extends Error {
  constructor(status, code, message) {
    super(message || code);
    this.status = status;
    this.code = code;
  }
}

function cookieOpts(maxAgeSec) {
  return {
    httpOnly: true,
    sameSite: 'lax',
    secure: config.cookieSecure,
    path: '/',
    maxAge: (maxAgeSec || config.jwtTtlSec) * 1000
  };
}

function nonHttpOnlyCookieOpts(maxAgeSec) {
  return Object.assign(cookieOpts(maxAgeSec), { httpOnly: false });
}

// ---------- 会话签发 ----------
function signToken(user) {
  return jwt.sign({ uid: user.id, role: user.role, tv: user.token_version || 0 }, config.jwtSecret, { expiresIn: config.jwtTtlSec });
}

function setSession(res, token) {
  res.cookie(COOKIE_NAME, token, cookieOpts());
  const csrf = require('../services/crypto').randomHex(16);
  res.cookie(CSRF_COOKIE, csrf, nonHttpOnlyCookieOpts());
  return csrf;
}

function clearSession(res) {
  res.clearCookie(COOKIE_NAME, { path: '/' });
  res.clearCookie(CSRF_COOKIE, { path: '/' });
}

// ---------- 中间件 ----------
async function attachUser(req, res, next) {
  req.user = null;
  const token = req.cookies[COOKIE_NAME];
  if (!token) return next();
  try {
    const payload = jwt.verify(token, config.jwtSecret);
    const user = await db.one('SELECT id, username, name, avatar_url, role, status, token_version FROM users WHERE id = $1', [payload.uid]);
    if (!user) return next();
    if (user.status !== 'active') return next();
    if ((user.token_version || 0) !== (payload.tv || 0)) return next(); // 会话已被撤销
    req.user = user;
    req.csrf = req.cookies[CSRF_COOKIE] || '';
  } catch (_) {
    /* 无效/过期 token → 视为未登录 */
  }
  next();
}

function requireAuth(req, res, next) {
  if (!req.user) return next(new HttpError(401, 'AUTH_REQUIRED', '请先登录'));
  next();
}

function requireAdmin(req, res, next) {
  if (!req.user) return next(new HttpError(401, 'AUTH_REQUIRED', '请先登录'));
  if (req.user.role !== 'admin') return next(new HttpError(403, 'FORBIDDEN', '仅管理运维人员可执行此操作'));
  next();
}

// CSRF：非 GET/HEAD/OPTIONS 请求，Header X-CSRF-Token 必须与 Cookie 一致
function requireCsrf(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const header = req.get('x-csrf-token') || '';
  const cookie = req.cookies[CSRF_COOKIE] || '';
  if (!header || !cookie || header !== cookie) return next(new HttpError(403, 'CSRF', '请求校验失败，请刷新页面后重试'));
  next();
}

// ---------- 限流（内存滑动窗口，按 key） ----------
const buckets = new Map();
function rateLimit(opts) {
  const windowMs = (opts && opts.windowMs) || config.rateLimit.windowMs;
  const max = (opts && opts.max) || 60;
  const keyFn = (opts && opts.keyFn) || ((req) => req.ip);
  return (req, res, next) => {
    const key = keyFn(req);
    const now = Date.now();
    let arr = buckets.get(key);
    if (!arr) { arr = []; buckets.set(key, arr); }
    while (arr.length && now - arr[0] > windowMs) arr.shift();
    if (arr.length >= max) {
      res.set('Retry-After', Math.ceil((arr[0] + windowMs - now) / 1000));
      return next(new HttpError(429, 'RATE_LIMITED', '操作过于频繁，请稍后再试'));
    }
    arr.push(now);
    // 防止 Map 无限增长
    if (buckets.size > 10000) {
      for (const [k, v] of buckets) if (!v.length || now - v[v.length - 1] > windowMs) buckets.delete(k);
    }
    next();
  };
}

// 定时清理
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of buckets) {
    while (v.length && now - v[0] > config.rateLimit.windowMs) v.shift();
    if (!v.length) buckets.delete(k);
  }
}, 60 * 1000).unref();

// ---------- 错误处理 ----------
function notFound(req, res, next) {
  next(new HttpError(404, 'NOT_FOUND', '接口不存在'));
}

// eslint-disable-next-line no-unused-vars
function errorHandler(err, req, res, next) {
  const status = err.status || 500;
  const code = err.code || 'INTERNAL';
  const message = status >= 500 && config.isProd ? '服务内部错误' : err.message || code;
  if (status >= 500) console.error('[error]', req.method, req.path, err);
  else if (config.logLevel !== 'silent') console.warn('[warn]', req.method, req.path, status, code, err.message);
  if (res.headersSent) {
    try { res.end(); } catch (_) { /* ignore */ }
    return;
  }
  res.status(status).json({ ok: false, code, message });
}

// ---------- 审计 ----------
function clientIp(req) {
  return (req.ip || '').replace(/^::ffff:/, '');
}

async function audit(req, action, targetId, detail) {
  try {
    await db.q(
      'INSERT INTO operation_logs (owner_id, operator, action, target_id, detail, ip) VALUES ($1, $2, $3, $4, $5, $6)',
      [req.user ? req.user.id : null, req.user ? req.user.name : null, action, targetId == null ? null : String(targetId), detail == null ? null : (typeof detail === 'string' ? detail : JSON.stringify(detail)), clientIp(req)]
    );
  } catch (e) {
    console.warn('[audit]', e.message);
  }
}

// ---------- 路由包装：自动捕获 async 异常 ----------
function h(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

module.exports = {
  HttpError, COOKIE_NAME, CSRF_COOKIE, STATE_COOKIE,
  signToken, setSession, clearSession, nonHttpOnlyCookieOpts,
  attachUser, requireAuth, requireAdmin, requireCsrf, rateLimit,
  notFound, errorHandler, audit, clientIp, h
};
