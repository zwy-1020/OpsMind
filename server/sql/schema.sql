-- =====================================================================
-- OpsMind 自部署版 · 全量建表脚本（幂等，启动时由 server/db.js 自动执行）
-- 相对云库：去掉 RLS（权限收到 BFF），profiles → users（钉钉身份），
--          owner_id 由 TEXT(auth.uid()) 改为 BIGINT(users.id)，
--          新增 app_settings（加密配置）、usage_stats（用量）、auth_states（OAuth state）。
-- 需要 PostgreSQL 14+ 与 pgvector 扩展（Docker 镜像 pgvector/pgvector:pg16 自带）。
-- =====================================================================

CREATE EXTENSION IF NOT EXISTS vector;

-- ---------- 1. 用户（替代 profiles） ----------
CREATE TABLE IF NOT EXISTS users (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  username TEXT UNIQUE,                       -- 仅管理员兜底账号使用
  name TEXT NOT NULL DEFAULT '用户',
  avatar_url TEXT,
  password_hash TEXT,                          -- 仅管理员兜底账号
  role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('admin','user')),
  dingtalk_union_id TEXT UNIQUE,
  dingtalk_open_id TEXT,
  dingtalk_corp_id TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
  token_version INTEGER NOT NULL DEFAULT 0,    -- 递增即可撤销全部会话
  last_login_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_users_open_id ON users(dingtalk_open_id);

-- ---------- 2. 知识条目 ----------
CREATE TABLE IF NOT EXISTS knowledge_items (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  owner_id BIGINT,                             -- 上报/录入人 users.id（历史导入可为空）
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  product TEXT NOT NULL DEFAULT '未分类',
  module TEXT,
  category TEXT NOT NULL DEFAULT '其他' CHECK (category IN ('数据库','网络','系统','应用','中间件','其他')),
  solution TEXT,
  environment TEXT,
  version TEXT,
  tags TEXT[] DEFAULT '{}',
  vector_id TEXT,
  similarity_ref REAL,
  source TEXT NOT NULL DEFAULT '用户上报' CHECK (source IN ('自动生成','用户上报','管理员录入')),
  status TEXT NOT NULL DEFAULT '待审核' CHECK (status IN ('草稿','待审核','已通过','已驳回','已发布','已归档')),
  reporter TEXT,
  report_time TIMESTAMPTZ,
  auditor TEXT,
  audit_time TIMESTAMPTZ,
  audit_opinion TEXT,
  cite_count INTEGER NOT NULL DEFAULT 0,
  creator TEXT,
  kind TEXT NOT NULL DEFAULT '故障案例' CHECK (kind IN ('故障案例','常识知识','产品漏洞')),
  error_code TEXT,
  embedding vector(1024),
  embedding_model TEXT,
  embedding_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_ki_status ON knowledge_items(status);
CREATE INDEX IF NOT EXISTS idx_ki_owner ON knowledge_items(owner_id);
CREATE INDEX IF NOT EXISTS idx_ki_updated ON knowledge_items(updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_ki_title ON knowledge_items(title);
CREATE INDEX IF NOT EXISTS idx_ki_embedding_hnsw
  ON knowledge_items USING hnsw (embedding vector_cosine_ops)
  WITH (m = 16, ef_construction = 64);

-- ---------- 3. 审核记录 ----------
CREATE TABLE IF NOT EXISTS audit_logs (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  owner_id BIGINT,
  knowledge_id BIGINT NOT NULL REFERENCES knowledge_items(id) ON DELETE CASCADE,
  auditor TEXT,
  action TEXT NOT NULL CHECK (action IN ('通过','驳回','修改','合并')),
  opinion TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_audit_kid ON audit_logs(knowledge_id);

-- ---------- 4. 操作日志 ----------
CREATE TABLE IF NOT EXISTS operation_logs (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  owner_id BIGINT,
  operator TEXT,
  action TEXT NOT NULL,
  target_id TEXT,
  detail TEXT,
  ip TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_oplog_time ON operation_logs(created_at DESC);

-- ---------- 5. 产品类型字典 ----------
CREATE TABLE IF NOT EXISTS product_types (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  sort_order INTEGER NOT NULL DEFAULT 0,
  is_builtin BOOLEAN NOT NULL DEFAULT false,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
INSERT INTO product_types (name, sort_order, is_builtin) VALUES
  ('AiSort', 1, true), ('数审', 2, true), ('其他', 3, true)
ON CONFLICT (name) DO NOTHING;

-- ---------- 6. 应用配置（LLM / Embedding，Key 加密） ----------
CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,                        -- llm | embedding
  value_json JSONB NOT NULL DEFAULT '{}',      -- 非敏感字段：baseUrl / model / presets 等
  secret_enc BYTEA,                            -- AES-256-GCM 密文（apiKey）
  secret_iv BYTEA,
  secret_tag BYTEA,
  secret_mask TEXT,                            -- sk-****ab12
  updated_by TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------- 7. 用量 ----------
CREATE TABLE IF NOT EXISTS usage_stats (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  owner_id BIGINT,
  endpoint TEXT NOT NULL,
  model TEXT,
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  latency_ms INTEGER,
  ok BOOLEAN NOT NULL DEFAULT true,
  err_code TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_usage_time ON usage_stats(created_at);

-- ---------- 8. OAuth state 票据（一次性） ----------
CREATE TABLE IF NOT EXISTS auth_states (
  state TEXT PRIMARY KEY,
  kind TEXT NOT NULL DEFAULT 'dingtalk',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  used_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_auth_states_time ON auth_states(created_at);

-- ---------- 9. 向量搜索函数（自建库无 RLS，直接按状态过滤） ----------
CREATE OR REPLACE FUNCTION kb_vector_search(query_vec vector, match_count INTEGER DEFAULT 50, min_sim REAL DEFAULT 0.30)
RETURNS TABLE(id BIGINT, title TEXT, content TEXT, solution TEXT, error_code TEXT, product TEXT, module TEXT, category TEXT, kind TEXT, tags TEXT[], cite_count INTEGER, status TEXT, owner_id BIGINT, updated_at TIMESTAMPTZ, similarity REAL)
LANGUAGE sql STABLE SET search_path = public
AS $$
  SELECT ki.id, ki.title, ki.content, ki.solution, ki.error_code, ki.product, ki.module, ki.category, ki.kind, ki.tags, ki.cite_count, ki.status, ki.owner_id, ki.updated_at,
         (1 - (ki.embedding <=> query_vec))::REAL AS similarity
  FROM knowledge_items ki
  WHERE ki.embedding IS NOT NULL
    AND ki.status = '已发布'
    AND 1 - (ki.embedding <=> query_vec) >= min_sim
  ORDER BY ki.embedding <=> query_vec
  LIMIT GREATEST(1, LEAST(match_count, 200))
$$;

-- ---------- 10. 引用计数 ----------
CREATE OR REPLACE FUNCTION increment_cite(k_id BIGINT) RETURNS VOID
LANGUAGE sql AS $$
  UPDATE knowledge_items SET cite_count = cite_count + 1 WHERE id = k_id;
$$;

-- ---------- 11. 触发器：updated_at 自动刷新 ----------
DROP TRIGGER IF EXISTS trg_ki_updated ON knowledge_items;
CREATE OR REPLACE FUNCTION touch_updated_at() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN NEW.updated_at = now(); RETURN NEW; END $$;
CREATE TRIGGER trg_ki_updated BEFORE UPDATE ON knowledge_items FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
