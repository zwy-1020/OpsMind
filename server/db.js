// PostgreSQL 连接池 + 事务助手 + 启动时幂等建表
'use strict';
const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');
const config = require('./config');

const pool = new Pool({
  connectionString: config.databaseUrl,
  max: 10,
  idleTimeoutMillis: 30 * 1000,
  connectionTimeoutMillis: 5 * 1000,
  // pg 默认把 BIGSERIAL/bigint 解析为字符串；统一转 Number 便于前端直接使用
  types: {
    getTypeParser: (oid, mode) => {
      if (oid === 20 && mode === 'text') return (v) => (v === null ? null : Number(v));
      return undefined;
    }
  }
});

pool.on('error', (err) => console.error('[db] idle client error', err.message));

// 事务：fn(client) 抛错则回滚
async function withTx(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) { /* ignore */ }
    throw e;
  } finally {
    client.release();
  }
}

function q(text, params) {
  return pool.query(text, params);
}

async function one(text, params) {
  const r = await pool.query(text, params);
  return r.rows[0] || null;
}

async function many(text, params) {
  const r = await pool.query(text, params);
  return r.rows;
}

// 启动时执行 schema.sql（幂等：IF NOT EXISTS）
async function migrate() {
  const file = path.join(__dirname, 'sql', 'schema.sql');
  const sql = fs.readFileSync(file, 'utf8');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(sql);
    await client.query('COMMIT');
    console.log('[db] schema 已就绪');
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) { /* ignore */ }
    throw e;
  } finally {
    client.release();
  }
}

async function close() {
  await pool.end();
}

async function ping() {
  try {
    await pool.query('SELECT 1');
    return true;
  } catch (_) {
    return false;
  }
}

module.exports = { pool, q, one, many, withTx, migrate, close, ping };
