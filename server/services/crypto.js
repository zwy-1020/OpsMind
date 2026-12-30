// AES-256-GCM 加解密（API Key 等敏感配置落库）+ 掩码
'use strict';
const crypto = require('crypto');
const config = require('../config');

// 主密钥：64 hex 直接用；否则 SHA-256 派生到 32 字节
const MASTER = /^[0-9a-fA-F]{64}$/.test(config.encKey)
  ? Buffer.from(config.encKey, 'hex')
  : crypto.createHash('sha256').update(config.encKey, 'utf8').digest();

function encrypt(plaintext) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', MASTER, iv);
  const ct = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return { enc: ct, iv, tag };
}

function decrypt(enc, iv, tag) {
  const decipher = crypto.createDecipheriv('aes-256-gcm', MASTER, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8');
}

// sk-****ab12：保留首 3 与末 4；过短则全掩
function mask(secret) {
  const s = String(secret || '');
  if (!s) return '';
  if (s.length <= 8) return '*'.repeat(s.length);
  return s.slice(0, 3) + '****' + s.slice(-4);
}

function randomHex(bytes) {
  return crypto.randomBytes(bytes || 32).toString('hex');
}

module.exports = { encrypt, decrypt, mask, randomHex };
