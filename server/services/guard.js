// 资源守卫：替代原 RLS 的行级可见性规则
'use strict';
const db = require('../db');
const { HttpError } = require('../middleware/auth');

// 知识条目可见性：admin 全部；user 仅「已发布」或本人
function canSeeItem(user, item) {
  if (!item) return false;
  if (user.role === 'admin') return true;
  return item.status === '已发布' || item.owner_id === user.id;
}

// 写操作（编辑/删除）：仅 admin
function canWriteItem(user) {
  return user.role === 'admin';
}

// 按 id 取条目并校验可见性；不可见返回 404（不泄露存在性）
async function loadItemFor(req, opts) {
  const row = await db.one('SELECT * FROM knowledge_items WHERE id = $1', [req.params.id]);
  if (!row) throw new HttpError(404, 'NOT_FOUND', '条目不存在');
  if (opts && opts.write) {
    if (!canWriteItem(req.user)) throw new HttpError(403, 'FORBIDDEN', '仅管理运维人员可执行此操作');
    return row;
  }
  if (!canSeeItem(req.user, row)) throw new HttpError(404, 'NOT_FOUND', '条目不存在或不在你的可见范围内');
  return row;
}

module.exports = { canSeeItem, canWriteItem, loadItemFor };
