-- =====================================================================
-- 运维知识库 · 向量检索（pgvector）增量脚本
-- 在 init.sql 之后执行；每条语句单独执行（云服务环境要求单语句）。
-- 作用：为 knowledge_items 增加 embedding 列、HNSW 索引与向量搜索 RPC。
-- 向量维度固定 1024，对应主流中文 embedding 模型（如 bge-large-zh、text-embedding-3-large 可配置 1024）。
-- =====================================================================

-- 1. 启用扩展
CREATE EXTENSION IF NOT EXISTS vector;

-- 2. 向量列（记录所用模型与时间，便于模型更换后重建）
ALTER TABLE knowledge_items
  ADD COLUMN IF NOT EXISTS embedding vector(1024),
  ADD COLUMN IF NOT EXISTS embedding_model TEXT,
  ADD COLUMN IF NOT EXISTS embedding_at TIMESTAMPTZ;

-- 3. HNSW 索引（余弦距离；万级数据量下召回延迟在毫秒级）
CREATE INDEX IF NOT EXISTS idx_ki_embedding_hnsw
  ON knowledge_items USING hnsw (embedding vector_cosine_ops)
  WITH (m = 16, ef_construction = 64);

-- 4. 向量搜索函数（SECURITY DEFINER 绕过 RLS 以走索引，再按 RLS 同等规则手动过滤）
CREATE OR REPLACE FUNCTION kb_vector_search(query_vec vector, match_count INTEGER DEFAULT 50, min_sim REAL DEFAULT 0.30)
RETURNS TABLE(id BIGINT, title TEXT, content TEXT, solution TEXT, error_code TEXT, product TEXT, module TEXT, category TEXT, kind TEXT, tags TEXT[], cite_count INTEGER, status TEXT, owner_id TEXT, updated_at TIMESTAMPTZ, similarity REAL)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT ki.id, ki.title, ki.content, ki.solution, ki.error_code, ki.product, ki.module, ki.category, ki.kind, ki.tags, ki.cite_count, ki.status, ki.owner_id, ki.updated_at,
         (1 - (ki.embedding <=> query_vec))::REAL AS similarity
  FROM knowledge_items ki
  WHERE ki.embedding IS NOT NULL
    AND (ki.status = '已发布' OR ki.owner_id = auth.uid() OR is_admin())
    AND 1 - (ki.embedding <=> query_vec) >= min_sim
    AND ki.id IN (
      SELECT id FROM knowledge_items
      WHERE embedding IS NOT NULL
        AND (status = '已发布' OR owner_id = auth.uid() OR is_admin())
      ORDER BY embedding <=> query_vec
      LIMIT GREATEST(1, LEAST(match_count, 200))
    )
  ORDER BY ki.embedding <=> query_vec
$$;

-- 5. 权限：仅登录用户可执行
REVOKE EXECUTE ON FUNCTION kb_vector_search(vector, INTEGER, REAL) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION kb_vector_search(vector, INTEGER, REAL) TO authenticated;
