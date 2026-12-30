# OpsMind · 运维知识库智能问答系统

面向运维团队的知识沉淀与智能问答系统：问题上报 → AI 自动归类脱敏 → 管理员审核入库 → 知识库语义检索问答，形成知识闭环。支持网页门户访问，双角色（管理运维人员 / 使用人员）RBAC 权限隔离。

**当前版本为 Linux 自部署架构**：Node.js BFF + PostgreSQL（pgvector）+ 钉钉扫码登录，可运行于 Docker Compose 或裸机 systemd。部署步骤见 [docs/部署手册.md](docs/部署手册.md)，架构设计见 [docs/OpsMind-Linux自部署方案.md](docs/OpsMind-Linux自部署方案.md)。

## 功能模块

- **登录与权限**：钉钉扫码登录（企业内部应用 OAuth 2.0）+ 管理员账号密码兜底；会话为 httpOnly Cookie JWT（2 小时）+ CSRF 双提交校验；首个钉钉登录者自动成为管理员；`users` 表 + BFF 中间件强制角色隔离；退出登录 / 禁用账号即时吊销会话
- **智能问答**：提问限 100 字 → 报错码精确匹配优先（不耗额度）→ 未命中时「关键词召回 + 向量召回」并行，RRF 融合取 Top 12 → 大模型语义打分，按 0.85 阈值过滤取 Top 3-5；命中展示来源/适用环境/更新时间；未命中由 AI 生成通用排查思路并可一键上报（自动携带思路）
- **向量检索（pgvector）**：管理员在页面配置外部 OpenAI 兼容 embedding 接口（智谱 / 通义 / 硅基流动 / OpenAI 等），API Key 以 AES-256-GCM 加密存于服务端 `app_settings`，浏览器不可见；入库、编辑、审核通过的条目自动生成向量，存量条目在「向量索引」页分批补建；接口未配置或故障时自动回退为关键词检索，不影响问答
- **知识库管理**：按关键字/产品/模块/分类/类型/状态检索；条目分「故障案例」「常识知识」「产品漏洞」三类；所属产品为字典（初始 AiSort / 数审 / 其他），管理员可在「产品类型」页增删，录入 / 上报 / 导入 / AI 归类均受限于此字典；服务端分页；管理员可新增、编辑、删除、批量修改、批量删除、查看详情
- **批量导入 / 导出**：下载 Excel 模板、上传批量录入（逐行校验、自动脱敏）；**标题与库内相同的行覆盖更新原条目**（仅更新 Excel 中的内容字段，引用次数 / 创建人 / 创建时间 / 来源保留，原为草稿 / 待审核 / 已驳回的条目顺带发布），标题不同的行新增；同一文件内标题重复以最后一行为准；预览阶段按「新增 / 覆盖」分类展示
- **AI 智能入库**：粘贴产品资料/FAQ/处理步骤，AI 自动拆分为多条结构化条目（可编辑、可勾选），确认后入库；支持选择整理模型
- **上报与审核**：上报单初始「待审核」→ 管理员通过/驳回/修改/合并 → 通过后自动发布入库；重复问题提示合并；上报人可查看处理状态
- **审计与控费**：所有增删改查与审核写入操作日志（含来源 IP）；按接口维度统计大模型 Token 用量
- **用户管理**：管理员查看用户列表、调整角色、禁用账号

## 架构

```
浏览器 ──(HTTPS)──► nginx ──► Node BFF (Express) ──► PostgreSQL 16 + pgvector
                      │            │
                      │            ├──► 钉钉 OAuth 2.0（扫码登录 / 换 token / 用户信息）
                      │            └──► 大模型 & Embedding 上游（服务端代理，SSE 流式转发）
                      └─ 静态资源由 BFF 按白名单（/js /css /docs）提供
```

- 前端为纯静态 SPA，所有数据访问经 `/api/*` REST 接口；业务逻辑（`js/app.js` 2200+ 行）与云托管版本完全一致，仅替换了数据访问层与认证段
- BFF 承担鉴权、权限、CSRF、限流、审计、密钥加密、LLM 代理（含首包 20s / 空闲 30s 看门狗）
- 数据库迁移幂等，启动时自动执行 `server/sql/schema.sql`

## 目录结构

```
index.html                 单页应用入口
css/style.css              样式
js/config.js               公共配置（API_BASE）
js/api-client.js           fetch 封装：CSRF 头、401 事件、SSE 流解析
js/similarity.js           本地字符级相似度召回 + RRF 融合
js/embedding.js            embedding 接口封装（配置存服务端，启动时拉取）
js/api.js                  数据访问层（REST，导出签名与云版一致）
js/llm.js                  大模型能力封装（经 BFF SSE 代理）
js/app.js                  视图与交互逻辑（路由、页面渲染、表单校验、导入导出、向量索引管理、钉钉扫码登录）
server/
  index.js                 BFF 入口：中间件装配、管理员引导、路由、静态白名单、优雅退出
  config.js                环境变量读取与 fail-fast 校验（内置 .env 加载）
  db.js                    pg 连接池、事务、启动迁移
  sql/schema.sql           幂等建表：users / knowledge_items / audit_logs / operation_logs / product_types / app_settings / usage_stats / auth_states + HNSW + RPC
  middleware/auth.js       JWT 会话、CSRF、角色、限流、统一错误、审计
  services/                crypto（AES-256-GCM）/ dingtalk（OAuth）/ llm（代理与看门狗）/ guard（条目可见性）
  routes/                  auth / knowledge / reports / product-types / vectors / llm / settings / users / logs
  test/                    单元测试（12）+ 真实服务 smoke（36，mock db 层）
deploy/
  Dockerfile               node:20-alpine 多阶段，非 root，tini，healthcheck
  docker-compose.yml       app + pgvector/pgvector:pg16 + nginx（http / https profiles 二选一）
  nginx.http.conf.template 纯 HTTP 反代（SSE 不缓冲、300s 超时）
  nginx.https.conf.template HTTPS 终止 + 80 跳转
  install.sh               裸机一键安装（Node 20 + PostgreSQL 16 + pgvector + systemd），幂等
  opsmind.service          systemd 单元（最小权限加固）
test/                      前端 e2e（fetch 级 REST mock + CDP 驱动，无需后端）
docs/                      架构方案、部署手册、界面截图
database/                  旧云托管版本的 SQL（保留供数据迁移参考）
```

## 测试

```bash
# 后端：单元测试 + 真实服务 smoke（mock db 层，验证鉴权 / CSRF / 角色隔离 / 会话吊销 / 静态白名单 / 钉钉回调）
cd server && npm test

# 前端 e2e（需本机 Chrome；mock.html 拦截 /api/* 的 fetch）
node test/cdp.cjs "file:///<项目绝对路径>/test/mock.html" test/e2e_vectors.js 90000    # 向量检索端到端（27 项）
node test/cdp.cjs "file:///<项目绝对路径>/test/mock.html" test/e2e_products.js 90000   # 产品类型字典端到端（25 项）
node test/cdp.cjs "file:///<项目绝对路径>/test/mock.html" test/e2e_import.js 90000     # 批量导入覆盖端到端（37 项）
```

前端 e2e 覆盖：未配置时的关键词降级、配置保存（Key 不回显）、连通性测试、分批补建与覆盖率、hybrid 检索日志、报错码精确通道优先、BFF 故障自动回退、入库自动建向量、清除配置；产品字典加载与归一、各入口下拉、管理页增删与删除保护；导入新增 / 覆盖 / 混合、文件内重试幂等、系统字段保留、待审核顺带发布、校验错误隔离。

## 部署

详见 [docs/部署手册.md](docs/部署手册.md)。速览：

```bash
# Docker Compose（推荐）
vi .env                                     # 按部署手册 §5 填写：PUBLIC_URL / 密钥 / 钉钉 Client ID & Secret
docker compose -f deploy/docker-compose.yml --env-file .env --profile https up -d --build

# 裸机 systemd
sudo bash deploy/install.sh
```

钉钉开放平台需创建「企业内部应用 → 网页应用」，在安全设置登记回调 `https://<域名>/auth/dingtalk/callback`，并开通通讯录个人信息读权限。

## 说明

- 大模型 / Embedding 的 API Key 由管理员在页面填写，服务端 AES-256-GCM 加密落库；`ENC_KEY` 主密钥与数据库备份须分开保管
- 含首结果 20 秒 / 流空闲 30 秒双看门狗与自动重试、内容抢救
- 入库前自动脱敏：IP 掩码、账号/密码/密钥/Token 替换为 `***`
- `.env` 含明文口令，已加入 `.gitignore`，切勿提交；`js/vendor/` 下的 SheetJS 需自行放置（版权归其所有者）
