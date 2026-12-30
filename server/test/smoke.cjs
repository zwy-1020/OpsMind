// 联调 smoke：mock db 层，启动真实 Express，用 fetch 验证关键契约
// 运行：cd server && node test/smoke.cjs
'use strict';
const NODE_ENV = 'production';
Object.assign(process.env, {
  NODE_ENV,
  DATABASE_URL: 'postgres://x:y@127.0.0.1:5432/z',
  JWT_SECRET: 'smoke-jwt-secret',
  ENC_KEY: 'a'.repeat(64),
  ADMIN_USERNAME: 'admin',
  ADMIN_PASSWORD: 'smoke-pass',
  COOKIE_SECURE: 'false',
  PORT: '0',
  DINGTALK_CLIENT_ID: 'dingtest',
  DINGTALK_CLIENT_SECRET: 'secrettest',
  DINGTALK_CORP_ID: 'corp123'
});

const path = require('path');
const users = new Map();
const dbMock = {
  migrated: false,
  async migrate() { this.migrated = true; },
  async ping() { return true; },
  async one(sql, params) {
    if (/FROM users WHERE id/.test(sql)) return Object.assign({}, users.get(params[0])) || null;
    if (/FROM users WHERE username/.test(sql)) { for (const u of users.values()) if (u.username === params[0]) return Object.assign({}, u); return null; }
    if (/FROM users WHERE dingtalk_union_id/.test(sql)) { for (const u of users.values()) if (u.dingtalk_union_id === params[0]) return u; return null; }
    if (/COUNT\(\*\)/.test(sql)) return { n: users.size };
    return null;
  },
  async q(sql, params) {
    if (/INSERT INTO users \(username, name, password_hash, role\)/.test(sql)) {
      const id = users.size + 1;
      users.set(id, { id, username: params[0], name: params[1], role: params[3], status: 'active', token_version: 0, avatar_url: null, password_hash: params[2] });
      return null;
    }
    if (/token_version = token_version \+ 1/.test(sql)) { const u = users.get(params[0]); if (u) u.token_version = (u.token_version || 0) + 1; return null; }
    if (/UPDATE users SET password_hash/.test(sql)) {
      const u = users.get(params[3]); if (u) { u.password_hash = params[0]; u.role = params[1]; }
      return null;
    }
    return null;
  },
  async many() { return []; },
  async withTx(fn) { return fn({ query: async () => ({ rows: [] }), release() {} }); },
  async close() {}
};
const dbPath = require.resolve(path.join(__dirname, '..', 'db.js'));
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: dbMock };
const bcrypt = require('bcryptjs');
const realCompare = bcrypt.compare;
bcrypt.compare = async (plain, hash) => (plain === 'smoke-pass' && typeof hash === 'string' && hash.length > 10) || realCompare(plain, hash);

const app = require(path.join(__dirname, '..', 'index.js'));

(async () => {
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const out = [];
  const ok = (name, cond, extra) => { out.push((cond ? 'PASS ' : 'FAIL ') + name + (extra ? '  [' + extra + ']' : '')); if (!cond) process.exitCode = 1; };
  const j = async (p, opts) => { const r = await fetch(base + p, opts); const t = await r.text(); let b; try { b = JSON.parse(t); } catch (_) { b = t; } return { status: r.status, body: b, headers: r.headers }; };

  let r = await j('/healthz');
  ok('healthz 200 且 db=true', r.status === 200 && r.body.ok === true && r.body.db === true, JSON.stringify(r.body));
  ok('迁移已执行', dbMock.migrated === true);

  r = await j('/');
  ok('/ 返回 index.html 且 no-cache', r.status === 200 && /OpsMind/.test(String(r.body)) && /no-cache/i.test(r.headers.get('cache-control') || ''), 'cache=' + r.headers.get('cache-control'));
  r = await j('/js/api-client.js');
  ok('/js/api-client.js 可访问', r.status === 200 && /window\.API/.test(String(r.body)));
  ok('静态 js 有 max-age', /max-age=3600/.test(r.headers.get('cache-control') || ''), r.headers.get('cache-control'));
  r = await j('/js/app.js'); ok('/js/app.js 可访问', r.status === 200);
  r = await j('/css/style.css'); ok('/css/style.css 可访问', r.status === 200);
  r = await j('/docs/部署手册.md'); ok('/docs/部署手册.md 可访问', r.status === 200);
  r = await j('/server/config.js'); ok('server/ 不暴露', r.status === 404);
  r = await j('/.env'); ok('.env 不暴露', r.status === 404);
  r = await j('/package.json'); ok('package.json 不暴露', r.status === 404);
  r = await j('/test/mock.html'); ok('test/ 不暴露', r.status === 404);
  r = await j('/some/random/path'); ok('未知路径回 index.html（SPA）', r.status === 200 && /OpsMind/.test(String(r.body)));
  r = await j('/');
  ok('helmet: X-Content-Type-Options', r.headers.get('x-content-type-options') === 'nosniff');
  ok('helmet: 无 X-Powered-By', !r.headers.get('x-powered-by'));

  r = await j('/api/knowledge?mode=published');
  ok('未登录 → 401 AUTH_REQUIRED', r.status === 401 && r.body.ok === false && r.body.code === 'AUTH_REQUIRED', JSON.stringify(r.body));
  r = await j('/api/auth/me'); ok('/api/auth/me 未登录 → 401', r.status === 401);
  r = await j('/api/nonexist');
  ok('未知 API → 404 NOT_FOUND JSON', r.status === 404 && r.body.ok === false && r.body.code === 'NOT_FOUND', JSON.stringify(r.body));

  r = await j('/api/auth/dingtalk/config');
  ok('钉钉配置返回 enabled/clientId/redirectUri/state', r.status === 200 && r.body.data.enabled === true && r.body.data.clientId === 'dingtest' && /\/auth\/dingtalk\/callback$/.test(r.body.data.redirectUri) && !!r.body.data.state, JSON.stringify(r.body.data));
  ok('钉钉配置写了 state cookie', /opsmind_dd_state=/.test(r.headers.get('set-cookie') || ''));

  r = await j('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'smoke-pass' }) });
  ok('密码登录成功返回 user+csrfToken', r.status === 200 && r.body.data.user.role === 'admin' && !!r.body.data.csrfToken, JSON.stringify(r.body.data).slice(0, 120));
  const setCookie = r.headers.get('set-cookie') || '';
  ok('登录设置 httpOnly session cookie', /opsmind_session=.+HttpOnly/i.test(setCookie));
  ok('登录设置 csrf cookie（非 httpOnly）', /opsmind_csrf=[^;]+/.test(setCookie));
  const session = (setCookie.match(/opsmind_session=([^;]+)/) || [])[1];
  const csrf = (setCookie.match(/opsmind_csrf=([^;]+)/) || [])[1];
  ok('session cookie 带 SameSite=Lax', /SameSite=Lax/i.test(setCookie));
  const cookie = `opsmind_session=${session}; opsmind_csrf=${csrf}`;

  r = await j('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'wrong' }) });
  ok('密码错误 → 401', r.status === 401 && r.body.ok === false);

  r = await j('/api/auth/me', { headers: { cookie } });
  ok('/me 返回当前用户', r.status === 200 && r.body.data.user.username === 'admin');

  r = await j('/api/users/1', { method: 'PATCH', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ role: 'user' }) });
  ok('写操作缺 CSRF header → 403 CSRF', r.status === 403 && r.body.code === 'CSRF', 'status=' + r.status + ' code=' + r.body.code);
  r = await j('/api/users/1', { method: 'PATCH', headers: { cookie, 'content-type': 'application/json', 'x-csrf-token': 'wrong' }, body: JSON.stringify({ role: 'user' }) });
  ok('CSRF 不匹配 → 403', r.status === 403);

  r = await j('/api/users', { headers: { cookie } });
  ok('admin 访问 /api/users 通过鉴权', r.status === 200 && r.body.ok === true, 'status=' + r.status);

  for (const u of users.values()) u.role = 'user';
  r = await j('/api/users', { headers: { cookie } });
  ok('user 访问 admin 接口 → 403 FORBIDDEN', r.status === 403 && r.body.code === 'FORBIDDEN', 'status=' + r.status + ' code=' + r.body.code);
  for (const u of users.values()) u.role = 'admin';

  const admin = [...users.values()][0];
  admin.token_version = 1;
  r = await j('/api/auth/me', { headers: { cookie } });
  ok('token_version 变更后旧会话失效 → 401', r.status === 401);
  admin.token_version = 0; admin.status = 'disabled';
  r = await j('/api/auth/me', { headers: { cookie } });
  ok('禁用账号后 → 401', r.status === 401);
  admin.status = 'active';

  r = await j('/api/auth/logout', { method: 'POST', headers: { cookie, 'x-csrf-token': csrf } });
  ok('退出登录 200', r.status === 200 && r.body.ok === true);
  r = await j('/api/auth/me', { headers: { cookie } });
  ok('退出后 /me → 401', r.status === 401);

  r = await j('/auth/dingtalk/callback?authCode=abc&state=xyz');
  ok('钉钉回调返回中转 HTML', r.status === 200 && /sessionStorage/.test(String(r.body)) && /authCode/.test(String(r.body)));

  r = await j('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'a', password: 'x'.repeat(5 * 1024 * 1024) }) });
  ok('超大 JSON → 413 或 400（不 500）', [413, 400].includes(r.status), 'status=' + r.status);

  server.close();
  await new Promise((res) => setTimeout(res, 200));
  console.log(out.join('\n'));
  console.log(`\n${out.filter((x) => x.startsWith('PASS')).length} passed, ${out.filter((x) => x.startsWith('FAIL')).length} failed`);
  process.exit(process.exitCode || 0);
})().catch((e) => { console.error('SMOKE ERROR', e); process.exit(1); });
