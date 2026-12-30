// OpsMind BFF 入口：中间件装配、管理员引导、API 路由、静态资源、优雅退出
'use strict';
const path = require('path');
const express = require('express');
const helmet = require('helmet');
const compression = require('compression');
const cookieParser = require('cookie-parser');
const bcrypt = require('bcryptjs');

const config = require('./config');
const db = require('./db');
const { attachUser, notFound, errorHandler } = require('./middleware/auth');

const app = express();
app.set('trust proxy', config.trustProxy ? 1 : false);
app.disable('x-powered-by');

// ---------- 安全头 ----------
app.use(helmet({
  contentSecurityPolicy: false, // 前端为纯静态 SPA，钉钉二维码 iframe 需要放行；TLS 由 Nginx 终止
  crossOriginEmbedderPolicy: false,
  crossOriginOpenerPolicy: { policy: 'same-origin-allow-popups' }
}));
app.use(compression());
app.use(express.json({ limit: '4mb' }));
app.use(express.urlencoded({ extended: false, limit: '1mb' }));
app.use(cookieParser());

// ---------- 健康检查 ----------
app.get('/healthz', async (req, res) => {
  const ok = await db.ping();
  res.status(ok ? 200 : 503).json({ ok, db: ok, time: new Date().toISOString() });
});

// ---------- 全局：会话解析（仅 /api） ----------
app.use('/api', attachUser);

// ---------- API 路由 ----------
const authRouter = require('./routes/auth');
app.use('/api/auth', authRouter);
app.use('/api/knowledge', require('./routes/knowledge').router);
app.use('/api/reports', require('./routes/reports'));
app.use('/api/product-types', require('./routes/product-types'));
app.use('/api/vectors', require('./routes/vectors'));
app.use('/api/llm', require('./routes/llm'));
app.use('/api/settings', require('./routes/settings'));
app.use('/api/users', require('./routes/users'));
app.use('/api/logs', require('./routes/logs'));

// 钉钉 redirect_uri 指向根路径 /auth/dingtalk/callback（不带 /api，与开放平台登记的一致）
app.get('/auth/dingtalk/callback', authRouter.dingtalkCallback);

// ---------- 兜底 404（API）/ 静态资源（只暴露前端所需白名单）----------
app.use('/api', notFound);
const ROOT = path.resolve(__dirname, '..');
const staticOpts = { index: false, maxAge: '1h', etag: true, lastModified: true };
app.use('/js', express.static(path.join(ROOT, 'js'), staticOpts));
app.use('/css', express.static(path.join(ROOT, 'css'), staticOpts));
app.use('/docs', express.static(path.join(ROOT, 'docs'), { index: false, maxAge: '1d' }));
app.get('/favicon.ico', (req, res) => res.status(204).end());
app.get(['/'], (req, res) => res.sendFile(path.join(ROOT, 'index.html'), { cacheControl: false, headers: { 'Cache-Control': 'no-cache' } }));
// 兼容直访 hash 路由外的路径（其余回 index.html）
app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api/')) return next();
  if (req.path.includes('.')) return next(); // 带扩展名的不回退
  res.sendFile(path.join(ROOT, 'index.html'), { cacheControl: false, headers: { 'Cache-Control': 'no-cache' } });
});
app.use((req, res) => res.status(404).end());

// ---------- 统一错误处理（必须是最后一个中间件）----------
app.use(errorHandler);

// ---------- 管理员引导（ADMIN_USERNAME / ADMIN_PASSWORD） ----------
async function ensureAdminAccount() {
  const { username, password } = config.admin;
  if (!username || !password) {
    const n = await db.one('SELECT COUNT(*)::int AS n FROM users WHERE role = $1', ['admin']);
    if (!n || n.n === 0) console.warn('[bootstrap] 未设置 ADMIN_PASSWORD 且库中无管理员：首位钉钉登录者将自动成为管理员');
    return;
  }
  const hash = await bcrypt.hash(password, 12);
  const existing = await db.one('SELECT id FROM users WHERE username = $1', [username]);
  if (!existing) {
    await db.q('INSERT INTO users (username, name, password_hash, role) VALUES ($1, $2, $3, $4)', [username, '管理员', hash, 'admin']);
    console.log(`[bootstrap] 已创建管理员账号 ${username}`);
  } else {
    await db.q('UPDATE users SET password_hash = $1, role = $2, status = $3 WHERE id = $4', [hash, 'admin', 'active', existing.id]);
    console.log(`[bootstrap] 已同步管理员账号 ${username} 的密码/角色`);
  }
}

// ---------- 启动 ----------
async function main() {
  await db.migrate();
  await ensureAdminAccount();
  const server = app.listen(config.port, () => {
    console.log(`[opsmind] listening on :${config.port} (env=${config.env}, dingtalk=${config.dingtalk.enabled ? 'on' : 'off'})`);
  });
  server.requestTimeout = 0; // SSE 长连接
  server.headersTimeout = 65 * 1000;
  server.keepAliveTimeout = 75 * 1000;

  const shutdown = (sig) => {
    console.log(`[opsmind] ${sig} received, shutting down…`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 10000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('unhandledRejection', (e) => console.error('[unhandledRejection]', e));
  process.on('uncaughtException', (e) => console.error('[uncaughtException]', e));
}

main().catch((e) => {
  console.error('[opsmind] 启动失败：', e);
  process.exit(1);
});

module.exports = app;
