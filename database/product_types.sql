-- 产品类型字典（增量脚本，每条单语句执行）
-- 作用：所属产品收敛为可管理的字典（初始：AiSort / 数审 / 其他），管理员可在「产品类型」页增删
-- 幂等：可重复执行

-- 1. 字典表
CREATE TABLE IF NOT EXISTS product_types (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  sort_order INTEGER NOT NULL DEFAULT 0,
  is_builtin BOOLEAN NOT NULL DEFAULT false,  -- 内置类型不可删除（AiSort / 数审 / 其他）
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 2. 行级安全：登录用户可读，管理员可写
ALTER TABLE product_types ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE product_types FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE product_types TO authenticated;

DROP POLICY IF EXISTS pt_select ON product_types;
CREATE POLICY pt_select ON product_types FOR SELECT TO authenticated USING (true);
DROP POLICY IF EXISTS pt_write ON product_types;
CREATE POLICY pt_write ON product_types FOR ALL TO authenticated USING (is_admin()) WITH CHECK (is_admin());

-- 3. 初始数据（幂等插入）
INSERT INTO product_types (name, sort_order, is_builtin, created_by) VALUES
  ('AiSort', 1, true, 'system'),
  ('数审', 2, true, 'system'),
  ('其他', 99, true, 'system')
ON CONFLICT (name) DO NOTHING;

-- 4. 存量迁移：aisort（大小写不敏感）→ AiSort；其余非字典值 → 其他
UPDATE knowledge_items SET product = 'AiSort' WHERE lower(product) = 'aisort';
UPDATE knowledge_items SET product = '其他'
WHERE product IS NULL OR product NOT IN (SELECT name FROM product_types);

-- 5. 索引
CREATE INDEX IF NOT EXISTS idx_ki_product ON knowledge_items(product);
