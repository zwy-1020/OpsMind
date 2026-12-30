// 数据访问层：统一封装 REST 调用（BFF）、审计日志与 Token 用量记录
// 导出签名与云服务版完全一致，app.js 无需改动
const DB = (function () {
  'use strict';
  const A = window.API;

  // 仅取标题/映射的 mode 参数走 GET；其余按 REST 语义
  function qs(obj) {
    const p = new URLSearchParams();
    for (const k of Object.keys(obj || {})) {
      const v = obj[k];
      if (v === undefined || v === null || v === '') continue;
      p.set(k, String(v));
    }
    const s = p.toString();
    return s ? '?' + s : '';
  }

  // ---------- 知识条目 ----------
  function listPublished(limit) {
    return A.get('/api/knowledge' + qs({ mode: 'published', limit: limit || 300 }));
  }

  // 全量可见条目（已发布 + 本人相关；管理员可见全部），供列表页/审核页使用
  function listVisible(filters) {
    const f = filters || {};
    return A.get('/api/knowledge' + qs({ mode: 'list', limit: f.limit || 200, status: f.status, product: f.product, category: f.category, q: f.keyword }));
  }

  // 统一过滤条件（分页查询 / 全量导出共用）
  function applyFilters(filters) {
    const f = filters || {};
    return {
      status: f.status, kind: f.kind, category: f.category, source: f.source,
      product: f.product, q: f.keyword
    };
  }

  // 服务端分页：返回 { rows, total }
  function queryItems(filters, page, pageSize) {
    return A.get('/api/knowledge' + qs(Object.assign(applyFilters(filters), { page, pageSize })));
  }

  // 按当前筛选条件拉取全量（导出用，默认上限 5000 条）
  async function listAll(filters, cap) {
    const max = Math.max(1, Number(cap) || 5000);
    const CHUNK = 500;
    let out = [];
    let p = 1;
    for (;;) {
      const res = await queryItems(filters, p, CHUNK);
      out = out.concat(res.rows);
      if (res.rows.length < CHUNK || out.length >= res.total || out.length >= max) break;
      p += 1;
    }
    return out.slice(0, max);
  }

  // 仅取标题（导入查重用）
  function listTitles(limit) {
    return A.get('/api/knowledge' + qs({ mode: 'titles', limit: Math.min(5000, Number(limit) || 2000) }));
  }

  // 标题 → 条目精简信息映射（导入覆盖用：需 id 与现有向量状态）；同名保留 updated_at 最新
  async function listTitleMap(limit) {
    const map = await A.get('/api/knowledge' + qs({ mode: 'titleMap', limit: Math.min(5000, Number(limit) || 5000) }));
    return new Map(Object.entries(map || {}));
  }

  // 按 id 批量取整行（导出所选、批量编辑回显用）
  async function queryItemsByIds(ids) {
    if (!ids || !ids.length) return [];
    const rows = await A.get('/api/knowledge' + qs({ mode: 'list', ids: ids.join(','), limit: 1000 }));
    return rows;
  }

  function getTagsByIds(ids) {
    if (!ids || !ids.length) return Promise.resolve([]);
    return A.get('/api/knowledge' + qs({ mode: 'tags', ids: ids.join(',') }));
  }

  // 批量更新
  function updateItems(ids, patch) {
    if (!ids || !ids.length) return Promise.resolve([]);
    return A.post('/api/knowledge/batch', { ids, action: 'update', patch });
  }

  // 批量删除
  function deleteItems(ids) {
    if (!ids || !ids.length) return Promise.resolve([]);
    return A.post('/api/knowledge/batch', { ids, action: 'delete' });
  }

  // 清空已发布条目的向量（全量重建第一步）
  function clearEmbeddings() {
    return A.post('/api/knowledge/batch', { ids: [], action: 'clear-embedding' });
  }

  // 批量新增（导入新增用）
  function insertMany(rows) {
    return A.post('/api/knowledge', { rows });
  }

  function getItem(id) {
    return A.get('/api/knowledge/' + id);
  }

  function insertReport(payload) {
    return A.post('/api/reports', payload);
  }

  function updateItem(id, patch) {
    return A.put('/api/knowledge/' + id, patch);
  }

  function deleteItem(id) {
    return A.del('/api/knowledge/' + id).then((rows) => Array.isArray(rows) && rows.length ? true : false);
  }

  async function incrementCite(id) {
    try {
      await A.post('/api/knowledge/' + id + '/cite', {});
    } catch (e) {
      console.warn('[cite]', e.message);
    }
  }

  // ---------- 个人档案 / 用户管理 ----------
  function me() {
    return A.get('/api/auth/me');
  }

  // 兼容旧调用：自建版登录时已自动建档，这里仅返回
  async function registerProfile() {
    return { ok: true };
  }

  // 兼容旧调用：getMyProfile(uid) → { role }
  async function getMyProfile() {
    const r = await me();
    return r ? { owner_id: r.user.id, name: r.user.name, role: r.user.role } : null;
  }

  function listUsers() {
    return A.get('/api/users');
  }

  async function updateUserRole(ownerId, role) {
    const r = await A.patch('/api/users/' + ownerId, { role });
    if (!r) throw new Error('角色调整未生效');
    return r;
  }

  // ---------- 审核记录 ----------
  function insertAuditLog(row) {
    return A.post('/api/knowledge/audit-logs', row);
  }

  function listAuditLogs(knowledgeId) {
    return A.get('/api/knowledge/' + knowledgeId + '/audit-logs');
  }

  // ---------- 操作日志 ----------
  async function logOperation(operator, action, targetId, detail) {
    try {
      await A.post('/api/logs', {
        operator: operator || null,
        action: action,
        target_id: targetId ? String(targetId) : null,
        detail: detail == null ? null : detail
      });
    } catch (e) {
      console.warn('[log]', e.message);
    }
  }

  function listOperationLogs(limit) {
    return A.get('/api/logs' + qs({ limit: limit || 200 }));
  }

  // ---------- 向量检索 ----------
  // queryVec 可为 pgvector 字面量 '[...]' 或数组
  function parseVec(queryVec) {
    if (Array.isArray(queryVec)) return queryVec;
    const s = String(queryVec || '').trim();
    if (s.startsWith('[')) return s.slice(1, -1).split(',').map(Number);
    return [];
  }

  async function vectorSearch(queryVec, topK, minSim) {
    const rows = await A.post('/api/vectors/search', {
      queryVec: parseVec(queryVec),
      topK: Math.min(200, Math.max(1, topK || 50)),
      minSim: typeof minSim === 'number' ? minSim : 0.3
    });
    return Array.isArray(rows) ? rows : [];
  }

  // 写入单条向量（管理员）
  function setEmbedding(id, vectorLiteral, modelName) {
    return A.put('/api/vectors/item/' + id, { vector: parseVec(vectorLiteral), model: modelName });
  }

  // 需要建向量的条目
  function listMissingEmbedding(modelName, limit) {
    return A.get('/api/vectors/missing' + qs({ model: modelName || '', limit: Math.min(500, limit || 100) }));
  }

  async function embeddingStats() {
    const s = await A.get('/api/vectors/stats');
    return { published: (s && s.published) || 0, embedded: (s && s.embedded) || 0 };
  }

  // ---------- 产品类型字典 ----------
  function listProductTypes() {
    return A.get('/api/product-types');
  }

  async function addProductType(name, createdBy) {
    return A.post('/api/product-types', { name, createdBy });
  }

  async function deleteProductType(id) {
    const rows = await A.del('/api/product-types/' + id);
    if (Array.isArray(rows) && rows.length === 0) throw new Error('删除未生效：内置类型不可删除');
    return rows;
  }

  async function countByProduct(name) {
    const n = await A.get('/api/product-types/count' + qs({ name }));
    return typeof n === 'number' ? n : 0;
  }

  return {
    me,
    listProductTypes,
    addProductType,
    deleteProductType,
    countByProduct,
    listTitleMap,
    listPublished,
    listVisible,
    queryItems,
    queryItemsByIds,
    listAll,
    listTitles,
    getTagsByIds,
    updateItems,
    deleteItems,
    clearEmbeddings,
    insertMany,
    vectorSearch,
    setEmbedding,
    listMissingEmbedding,
    embeddingStats,
    getItem,
    insertReport,
    updateItem,
    deleteItem,
    incrementCite,
    registerProfile,
    getMyProfile,
    listUsers,
    updateUserRole,
    insertAuditLog,
    listAuditLogs,
    logOperation,
    listOperationLogs
  };
})();
