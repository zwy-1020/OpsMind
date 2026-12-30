// 环境变量读取与校验（fail fast：缺关键项直接退出，避免带病运行）
'use strict';

function loadDotenv() {
  // 极简 .env 加载（不引入 dotenv 依赖）；已存在的环境变量优先
  const fs = require('fs');
  const path = require('path');
  const candidates = [
    process.env.ENV_FILE,
    path.join(__dirname, '..', '.env'),
    path.join(process.cwd(), '.env')
  ].filter(Boolean);
  for (const file of candidates) {
    try {
      if (!fs.existsSync(file)) continue;
      const text = fs.readFileSync(file, 'utf8');
      for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) continue;
        const eq = line.indexOf('=');
        if (eq <= 0) continue;
        const key = line.slice(0, eq).trim();
        let val = line.slice(eq + 1).trim();
        if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1);
        if (process.env[key] === undefined) process.env[key] = val;
      }
      return file;
    } catch (_) {
      /* 读不到就尝试下一个 */
    }
  }
  return null;
}
loadDotenv();

function required(name) {
  const v = process.env[name];
  if (!v || !v.trim()) {
    console.error(`[config] 缺少必需环境变量 ${name}`);
    process.exit(1);
  }
  return v.trim();
}

function int(name, def) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : def;
}

const env = process.env.NODE_ENV || 'production';
const isProd = env === 'production';

const publicUrl = (process.env.PUBLIC_URL || `http://localhost:${process.env.PORT || 8080}`).replace(/\/+$/, '');

const config = {
  env,
  isProd,
  port: int('PORT', 8080),
  publicUrl,
  databaseUrl: required('DATABASE_URL'),
  jwtSecret: required('JWT_SECRET'),
  encKey: required('ENC_KEY'),
  jwtTtlSec: int('JWT_TTL_SEC', 2 * 3600),
  cookieSecure: String(process.env.COOKIE_SECURE || (isProd ? 'true' : 'false')) === 'true',
  trustProxy: String(process.env.TRUST_PROXY || (isProd ? '1' : '0')) === 'true' || process.env.TRUST_PROXY === '1',

  // 钉钉企业内部应用（网页应用 · 扫码登录）
  dingtalk: {
    clientId: process.env.DINGTALK_CLIENT_ID || '',
    clientSecret: process.env.DINGTALK_CLIENT_SECRET || '',
    corpId: process.env.DINGTALK_CORP_ID || '', // 可选：限定组织
    enabled: Boolean(process.env.DINGTALK_CLIENT_ID && process.env.DINGTALK_CLIENT_SECRET)
  },

  // 管理员兜底账号（钉钉故障时仍可登录；仅 admin）
  admin: {
    username: process.env.ADMIN_USERNAME || 'admin',
    password: process.env.ADMIN_PASSWORD || ''
  },

  // 限流
  rateLimit: {
    loginPerMin: int('RL_LOGIN_PER_MIN', 5),
    llmPerMin: int('RL_LLM_PER_MIN', 30),
    windowMs: 60 * 1000
  },

  // LLM / Embedding 看门狗
  watchdog: {
    firstChunkMs: int('LLM_FIRST_CHUNK_MS', 20000),
    idleMs: int('LLM_IDLE_MS', 30000),
    maxTokens: int('LLM_MAX_TOKENS', 4096)
  },

  logLevel: process.env.LOG_LEVEL || 'info'
};

if (!/^[0-9a-fA-F]{64}$/.test(config.encKey)) {
  console.warn('[config] ENC_KEY 建议为 64 位十六进制（32 字节）；当前长度 ' + config.encKey.length + '，将按 SHA-256 派生');
}

module.exports = config;
