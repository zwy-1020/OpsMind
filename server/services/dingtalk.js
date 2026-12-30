// 钉钉开放平台 OAuth 2.0 客户端（新版接口，仅服务端持有 ClientSecret）
'use strict';

// 延迟读取：便于测试中替换 config；运行时无影响
const cfg = () => require('../config');

const TOKEN_URL = 'https://api.dingtalk.com/v1.0/oauth2/userAccessToken';
const ME_URL = 'https://api.dingtalk.com/v1.0/contact/users/me';

class DingtalkError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code || 'DINGTALK_ERROR';
  }
}

async function postJson(url, body, timeoutMs) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs || 10000);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: ctrl.signal
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (_) { data = null; }
    if (!res.ok) {
      const code = data && (data.code || data.errcode) ? String(data.code || data.errcode) : 'HTTP_' + res.status;
      const msg = (data && (data.message || data.errmsg)) || text.slice(0, 200) || res.statusText;
      throw new DingtalkError(`钉钉接口失败：${msg}`, code);
    }
    return data || {};
  } finally {
    clearTimeout(t);
  }
}

async function getJson(url, accessToken, timeoutMs) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs || 10000);
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { 'x-acs-dingtalk-access-token': accessToken },
      signal: ctrl.signal
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (_) { data = null; }
    if (!res.ok) {
      const code = data && (data.code || data.errcode) ? String(data.code || data.errcode) : 'HTTP_' + res.status;
      const msg = (data && (data.message || data.errmsg)) || text.slice(0, 200) || res.statusText;
      throw new DingtalkError(`钉钉接口失败：${msg}`, code);
    }
    return data || {};
  } finally {
    clearTimeout(t);
  }
}

// 授权码换用户 token（authCode 一次性，5 分钟有效）
async function exchangeUserToken(authCode) {
  if (!cfg().dingtalk.enabled) throw new DingtalkError('钉钉登录未配置（DINGTALK_CLIENT_ID / SECRET）', 'DINGTALK_NOT_CONFIGURED');
  if (!authCode) throw new DingtalkError('缺少授权码', 'AUTHCODE_MISSING');
  const data = await postJson(TOKEN_URL, {
    clientId: cfg().dingtalk.clientId,
    clientSecret: cfg().dingtalk.clientSecret,
    code: authCode,
    grantType: 'authorization_code'
  });
  if (!data.accessToken) throw new DingtalkError('钉钉未返回 accessToken', 'TOKEN_MISSING');
  return data; // { accessToken, refreshToken, expireIn, corpId }
}

// 获取当前授权用户信息
async function getUserInfo(accessToken) {
  const u = await getJson(ME_URL, accessToken);
  if (!u || !u.unionId) throw new DingtalkError('钉钉未返回用户 unionId', 'USER_MISSING');
  return {
    unionId: u.unionId,
    openId: u.openId || null,
    nick: u.nick || u.name || '钉钉用户',
    avatarUrl: u.avatarUrl || null,
    mobile: u.mobile || null,
    email: u.email || null,
    corpId: u.corpId || null
  };
}

// 一步到位：authCode → 用户信息（已校验 corpId）
async function loginWithCode(authCode) {
  const token = await exchangeUserToken(authCode);
  const user = await getUserInfo(token.accessToken);
  const expectedCorp = cfg().dingtalk.corpId;
  if (expectedCorp && user.corpId && user.corpId !== expectedCorp) {
    throw new DingtalkError('您不属于本组织，无法登录', 'CORP_MISMATCH');
  }
  return user;
}

module.exports = { DingtalkError, exchangeUserToken, getUserInfo, loginWithCode };
