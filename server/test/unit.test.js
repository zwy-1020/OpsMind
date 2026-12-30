// 纯 Node 单测（node --test）：不依赖数据库，覆盖 crypto / JWT 会话 / CSRF / 限流 / 钉钉 OAuth（mock fetch）/ 守卫
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const crypto = require('node:crypto');

process.env.NODE_ENV = 'test';
process.env.DATABASE_URL = 'postgres://u:p@localhost:5432/x';
process.env.JWT_SECRET = 'test-jwt-secret-test-jwt-secret-test-jwt-secret';
process.env.ENC_KEY = crypto.randomBytes(32).toString('hex');
process.env.COOKIE_SECURE = 'false';
process.env.DINGTALK_CLIENT_ID = 'dingtest';
process.env.DINGTALK_CLIENT_SECRET = 'secret-test';
process.env.PUBLIC_URL = 'http://localhost:8080';

// db 层在单测中不应被真正调用（auth 中间件只在没有 token 时跳过查询）
const svcCrypto = require('../services/crypto');
const dingtalk = require('../services/dingtalk');
const authMw = require('../middleware/auth');
const guard = require('../services/guard');

// ---------- crypto ----------
test('crypto: encrypt/decrypt roundtrip', () => {
  const { enc, iv, tag } = svcCrypto.encrypt('sk-abcdef1234567890');
  assert.notEqual(enc.toString('utf8'), 'sk-abcdef1234567890');
  assert.equal(svcCrypto.decrypt(enc, iv, tag), 'sk-abcdef1234567890');
});

test('crypto: tampered ciphertext fails auth', () => {
  const { enc, iv, tag } = svcCrypto.encrypt('hello');
  enc[0] ^= 0xff;
  assert.throws(() => svcCrypto.decrypt(enc, iv, tag));
});

test('crypto: mask keeps head/tail', () => {
  assert.equal(svcCrypto.mask('sk-abcdefghijklmnop'), 'sk-****mnop');
  assert.equal(svcCrypto.mask('short'), '*****');
  assert.equal(svcCrypto.mask(''), '');
});

// ---------- 守卫 ----------
test('guard: admin sees all; user sees published or own', () => {
  const admin = { id: 1, role: 'admin' };
  const user = { id: 2, role: 'user' };
  assert.equal(guard.canSeeItem(admin, { status: '草稿', owner_id: 99 }), true);
  assert.equal(guard.canSeeItem(user, { status: '已发布', owner_id: 99 }), true);
  assert.equal(guard.canSeeItem(user, { status: '待审核', owner_id: 2 }), true);
  assert.equal(guard.canSeeItem(user, { status: '待审核', owner_id: 3 }), false);
  assert.equal(guard.canWriteItem(user), false);
  assert.equal(guard.canWriteItem(admin), true);
});

// ---------- 限流 ----------
test('rateLimit: blocks after max in window', async () => {
  const mw = authMw.rateLimit({ max: 3, windowMs: 1000 });
  const req = { ip: '1.2.3.4', method: 'GET' };
  let blocked = 0;
  const res = { set() {} };
  const next = (err) => { if (err) blocked++; };
  for (let i = 0; i < 5; i++) mw(req, res, next);
  assert.equal(blocked, 2);
});

// ---------- CSRF ----------
test('csrf: GET passes; POST without token rejected; matching token passes', () => {
  const res = {};
  let code = null;
  const next = (err) => { if (err) code = err.code; };
  authMw.requireCsrf({ method: 'GET', cookies: {}, get: () => '' }, res, next);
  assert.equal(code, null);
  authMw.requireCsrf({ method: 'POST', cookies: { opsmind_csrf: 'abc' }, get: () => '' }, res, next);
  assert.equal(code, 'CSRF');
  code = null;
  authMw.requireCsrf({ method: 'POST', cookies: { opsmind_csrf: 'abc' }, get: () => 'abc' }, res, next);
  assert.equal(code, null);
});

// ---------- 会话签发 / Cookie ----------
test('session: signToken verifies and carries uid/role', () => {
  const jwt = require('jsonwebtoken');
  const token = authMw.signToken({ id: 7, role: 'admin', token_version: 2 });
  const payload = jwt.verify(token, process.env.JWT_SECRET);
  assert.equal(payload.uid, 7);
  assert.equal(payload.role, 'admin');
  assert.equal(payload.tv, 2);
});

test('session: setSession sets httpOnly cookie + csrf cookie', () => {
  const cookies = {};
  const res = { cookie: (k, v, o) => { cookies[k] = { v, o }; } };
  const csrf = authMw.setSession(res, 'tok');
  assert.ok(cookies.opsmind_session && cookies.opsmind_session.o.httpOnly === true);
  assert.ok(cookies.opsmind_csrf && cookies.opsmind_csrf.o.httpOnly === false);
  assert.equal(cookies.opsmind_csrf.v, csrf);
});

// ---------- 钉钉 OAuth（mock 全局 fetch） ----------
test('dingtalk: loginWithCode exchanges token then fetches user', async () => {
  const calls = [];
  global.fetch = async (url, init) => {
    calls.push({ url, init });
    if (url.endsWith('/oauth2/userAccessToken')) {
      const body = JSON.parse(init.body);
      assert.equal(body.grantType, 'authorization_code');
      assert.equal(body.clientId, 'dingtest');
      return new Response(JSON.stringify({ accessToken: 'at-1', expireIn: 7200, corpId: 'corp1' }), { status: 200 });
    }
    if (url.endsWith('/contact/users/me')) {
      assert.equal(init.headers['x-acs-dingtalk-access-token'], 'at-1');
      return new Response(JSON.stringify({ unionId: 'u-1', openId: 'o-1', nick: '张三', avatarUrl: 'https://a/b.png', corpId: 'corp1' }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  };
  const u = await dingtalk.loginWithCode('code-xyz');
  assert.equal(u.unionId, 'u-1');
  assert.equal(u.nick, '张三');
  assert.equal(calls.length, 2);
});

test('dingtalk: corp mismatch rejected when DINGTALK_CORP_ID set', async () => {
  const cfg = require('../config');
  cfg.dingtalk.corpId = 'corp-expected';
  global.fetch = async (url) => {
    if (url.endsWith('/oauth2/userAccessToken')) return new Response(JSON.stringify({ accessToken: 'at' }), { status: 200 });
    return new Response(JSON.stringify({ unionId: 'u', corpId: 'corp-other' }), { status: 200 });
  };
  await assert.rejects(() => dingtalk.loginWithCode('c'), (e) => e.code === 'CORP_MISMATCH');
  cfg.dingtalk.corpId = '';
});

test('dingtalk: upstream error surfaces DingtalkError with code', async () => {
  global.fetch = async () => new Response(JSON.stringify({ code: 'invalidParameter', message: 'code expired' }), { status: 400 });
  await assert.rejects(() => dingtalk.exchangeUserToken('bad'), (e) => e.code === 'invalidParameter' && /code expired/.test(e.message));
});

// ---------- HTTP 层：401 与 404 行为（不连库） ----------
test('http: /api/x without session returns 401 AUTH_REQUIRED; unknown api 404', async () => {
  // attachUser 在无 cookie 时不会查库；requireAuth 直接 401
  const express = require('express');
  const cookieParser = require('cookie-parser');
  const app = express();
  app.use(cookieParser());
  app.use('/api', authMw.attachUser);
  app.get('/api/ping', authMw.requireAuth, (req, res) => res.json({ ok: true }));
  app.get('/api/admin', authMw.requireAdmin, (req, res) => res.json({ ok: true }));
  app.use('/api', authMw.notFound);
  app.use(authMw.errorHandler);
  const server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  const port = server.address().port;
  const get = (p) => new Promise((resolve, reject) => http.get(`http://127.0.0.1:${port}${p}`, (res) => { let d = ''; res.on('data', (c) => (d += c)); res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(d || '{}') })); }).on('error', reject));
  const r1 = await get('/api/ping');
  assert.equal(r1.status, 401);
  assert.equal(r1.body.code, 'AUTH_REQUIRED');
  const r2 = await get('/api/admin');
  assert.equal(r2.status, 401);
  const r3 = await get('/api/none');
  assert.equal(r3.status, 404);
  assert.equal(r3.body.ok, false);
  server.close();
});
