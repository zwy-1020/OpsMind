# OpsMind Linux 自部署方案（BFF + PostgreSQL + 钉钉扫码登录）

> 版本 v1.0 ｜ 2026-12-30 ｜ 基于《OpsMind部署方案设计.md》方案 B 落地，认证改为钉钉 OAuth 2.0 扫码登录（账号密码作兜底）
> 目标：**脱离 WorkBuddy 云服务**，在 Linux 服务器（Docker Compose 或裸机 systemd）一键部署；使用人员通过**钉钉扫码**进入，权限模型不变。

---

## 一、总体架构

```
┌────────────┐  HTTPS   ┌───────────────┐  /api/*  ┌──────────────────────────────┐
│ 浏览器 SPA │─────────▶│ Nginx          │────────▶│ Node BFF (Express 4)         │
│ (app.js 等)│◀──SSE────│ 静态资源 + 反代 │◀──SSE───│  auth(JWT) · rbac · audit    │
└────────────┘          └───────────────┘         │  routes/* · services/*       │
                                                  └───┬─────────┬─────────┬──────┘
                                              pg       │         │ HTTPS   │ HTTPS
                                                       ▼         ▼         ▼
                                               ┌────────────┐ ┌──────────┐ ┌──────────────┐
                                               │ PostgreSQL │ │ 钉钉开放平台 │ │ OpenAI 兼容 API │
                                               │ 16 + pgvector│ │ OAuth 2.0 │ │ LLM / Embedding│
                                               └────────────┘ └──────────┘ └──────────────┘
```

**设计原则**
1. `js/app.js`（2291 行视图与交互）**零改动**；`similarity.js` 零改动。
2. 只替换三个适配层：`api.js`（SDK 查询 → REST）、`llm.js`（云通道 → BFF SSE）、`embedding.js`（浏览器持 Key → BFF 代理，Key 存服务端加密）。
3. 权限从 PostgreSQL RLS 收到 BFF 中间件（`auth` → `requireRole` → `resourceGuard`），表结构去掉 RLS，保留 `owner_id`。
4. 所有密钥（钉钉 ClientSecret、LLM Key、Embedding Key、JWT Secret、加密主密钥）**只在服务端**，浏览器不再接触任何 Key。

---

## 二、钉钉扫码登录流程

```
浏览器                         BFF                          钉钉开放平台
  │                             │                              │
  │ ① 打开 /login               │                              │
  │  GET /api/auth/dingtalk/config ─▶ 返回 { clientId, redirectUri, corpId? }
  │                             │                              │
  │ ② 内嵌二维码 DTFrameLogin   │                              │
  │  (ddlogin.js)  ───────────────────────────────────────────▶ │ 展示二维码
  │  ◀───────────────── authCode + state ────────────────────── │ 用户扫码确认
  │                             │                              │
  │ ③ POST /api/auth/dingtalk/login { authCode, state }        │
  │                             │ ④ 校验 state（防 CSRF）       │
  │                             │ ⑤ POST /v1.0/oauth2/userAccessToken {clientId, clientSecret, code, grantType}
  │                             │ ◀──────── accessToken ─────── │
  │                             │ ⑥ GET /v1.0/contact/users/me (x-acs-dingtalk-access-token)
  │                             │ ◀──────── { nick, unionId, openId, avatarUrl, mobile? }
  │                             │ ⑦ upsert users(dingtalk_union_id) → role（首个用户自动 admin）
  │                             │ ⑧ 签发 JWT → Set-Cookie httpOnly
  │  ◀──────── { user } ────────│                              │
  │ ④ enterApp() → /api/auth/me │                              │
```

**关键点**
- `redirect_uri` 必须与钉钉开发者后台「安全设置 → 重定向 URL」登记的域名一致；内嵌二维码页面与 `redirect_uri` **同源**。
- `authCode` 一次性，5 分钟有效；BFF 用后即弃。
- `state` 由 BFF 下发（HttpOnly Cookie `dd_state`），回调时比对，防 CSRF。
- 钉钉企业内部应用**不支持跨组织**，天然限定为本企业员工。
- 可选 `corpId` 限定组织：配置 `DINGTALK_CORP_ID` 后，`/contact/users/me` 返回的 `corpId` 不匹配则拒绝。

**账号密码兜底**：管理员可用 `ADMIN_USERNAME / ADMIN_PASSWORD` 登录（钉钉故障时不致锁死），普通用户不开放。

---

## 三、目录结构

```
OpsMind/
├── index.html / css/ / js/          # 前端（api.js / llm.js / embedding.js 改为 REST）
├── server/
│   ├── package.json
│   ├── index.js                     # 启动：中间件装配、静态资源、优雅退出
│   ├── config.js                    # env 读取与校验（fail fast）
│   ├── db.js                        # pg Pool + withTx()
│   ├── middleware/
│   │   ├── auth.js                  # JWT 校验 → req.user；requireRole('admin')
│   │   ├── rate-limit.js            # 登录 / 模型接口限流（内存滑动窗口）
│   │   ├── error.js                 # 统一错误 { ok:false, code, message }
│   │   └── audit.js                 # 写操作留痕助手
│   ├── routes/
│   │   ├── auth.js                  # 钉钉 config/login/callback、账号密码、me、logout
│   │   ├── knowledge.js             # 条目 CRUD、分页、批量、引用、导入
│   │   ├── reports.js               # 上报 / 我的上报 / 审核
│   │   ├── product-types.js         # 产品类型字典
│   │   ├── vectors.js               # 向量检索 / 建向量 / 统计
│   │   ├── llm.js                   # /api/llm/chat（SSE）、/api/llm/models
│   │   ├── settings.js              # 模型 / embedding 配置（加密）、连通性测试
│   │   ├── users.js                 # 用户列表、改角色
│   │   └── logs.js                  # 操作日志、用量
│   ├── services/
│   │   ├── dingtalk.js              # OAuth：userAccessToken、users/me
│   │   ├── llm.js                   # 上游 chat/completions 流式转发
│   │   ├── embedding.js             # 上游 /v1/embeddings 批量
│   │   ├── crypto.js                # AES-256-GCM 加解密、掩码
│   │   └── guard.js                 # resourceGuard（归属 / 状态可见性）
│   └── sql/
│       ├── schema.sql               # 全量建表（去 RLS）
│       └── migrate-from-cloud.sql   # 从云库 pg_dump 导入的列映射说明
├── deploy/
│   ├── Dockerfile
│   ├── docker-compose.yml
│   ├── nginx.conf.template          # envsubst 生成（域名 / TLS）
│   ├── .env.example
│   ├── install.sh                   # 裸机：Node 20 + PostgreSQL 16 + pgvector + systemd
│   └── opsmind.service
├── database/                        # 旧云库脚本（保留作历史参考）
├── docs/
│   ├── OpsMind-Linux自部署方案.md    # 本文
│   └── 部署手册.md                   # 操作步骤
└── test/
```

---

## 四、数据模型（相对云库的变化）

| 表 | 变化 |
|---|---|
| `users`（替代 `profiles`） | 新增 `dingtalk_union_id UNIQUE`、`dingtalk_open_id`、`avatar_url`、`password_hash`（仅 admin 兜底）、`status`、`token_version`、`last_login_at`；`role` 仍为 `admin/user` |
| `knowledge_items` | 保留全部列（含 `embedding vector(1024)`），去 RLS；`owner_id` 改为引用 `users.id` |
| `audit_logs` / `operation_logs` | 保留，去 RLS |
| `product_types` | 保留，去 RLS |
| `app_settings`（新） | `key TEXT PK, value_enc BYTEA, iv, tag, mask, updated_by, updated_at`——存 LLM / Embedding 配置（Key 加密） |
| `usage_stats`（新） | `endpoint, model, prompt_tokens, completion_tokens, latency_ms, ok, err_code, created_at` |
| `auth_states`（新） | 钉钉 OAuth `state` 一次性票据（内存亦可，落表便于多副本） |

向量检索沿用 `kb_vector_search(query_vec vector(1024), match_count int, min_sim float)` SECURITY DEFINER 函数（在自建库里以超级用户创建即可，不再需要 RLS 旁路）。

---

## 五、REST 契约（前端 api.js 对接）

统一响应：`{ ok:true, data }` / `{ ok:false, code, message }`；HTTP 状态码语义正确（401/403/404/400/500）。Cookie 会话（httpOnly, SameSite=Lax, Secure on HTTPS），非 GET 请求校验 `X-CSRF-Token` 与 Cookie `csrf_token` 双提交。

| 方法 | 路径 | 权限 | 说明 |
|---|---|---|---|
| GET | `/api/auth/dingtalk/config` | 匿名 | `{ clientId, redirectUri, corpId }` |
| POST | `/api/auth/dingtalk/login` | 匿名（限流） | `{ authCode, state }` → 设 Cookie，返回 user |
| POST | `/api/auth/login` | 匿名（限流） | 账号密码兜底 `{ username, password }` |
| GET | `/api/auth/me` | 登录 | `{ id, name, role, avatarUrl }` |
| POST | `/api/auth/logout` | 登录 | 清 Cookie，`token_version++` |
| GET | `/api/knowledge` | 登录 | `q/product/category/kind/status/source/page/pageSize/sort`；user 仅见已发布 + 本人 |
| GET | `/api/knowledge/:id` | 登录+guard | 详情 |
| POST | `/api/knowledge` | admin | 新增（可批量 `rows[]`） |
| PUT | `/api/knowledge/:id` | admin+guard | 更新 |
| DELETE | `/api/knowledge/:id` | admin+guard | 删除 |
| POST | `/api/knowledge/batch` | admin | `{ ids, action: update/delete, patch }` |
| POST | `/api/knowledge/:id/cite` | 登录 | 引用 +1 |
| POST | `/api/reports` | 登录 | 上报（`status=待审核`，`owner_id=req.user`） |
| GET | `/api/reports` | 登录 | `mine=1` 仅本人；admin 全部 |
| POST | `/api/reports/:id/audit` | admin | `{ action: approve/reject/merge, opinion, targetId }` |
| GET | `/api/audit-logs/:knowledgeId` | admin | 审核记录 |
| GET | `/api/product-types` | 登录 | 字典 |
| POST/DELETE | `/api/product-types` `/api/product-types/:id` | admin | 增删 |
| POST | `/api/vectors/search` | 登录 | `{ queryVec, topK, minSim }` |
| GET | `/api/vectors/stats` `/api/vectors/missing` | admin | 统计 / 待建列表 |
| POST | `/api/vectors/build` | admin | `{ ids?, model }` 服务端建向量 |
| POST | `/api/llm/chat` | 登录（限流） | **SSE** `{ endpoint, system, messages[], model?, timeoutMs? }` |
| GET | `/api/llm/models` | admin | 上游模型列表 |
| GET/PUT | `/api/settings/:scope(llm|embedding)` | admin | 配置（GET 返回掩码） |
| POST | `/api/settings/:scope/test` | admin | 连通性测试 |
| GET | `/api/users` / PATCH `/api/users/:id` | admin | 用户与角色 |
| GET | `/api/logs` / `/api/logs/usage` | admin | 操作日志 / 用量 |
| GET | `/healthz` | 匿名 | `{ ok, db: true/false }` |

---

## 六、LLM / Embedding 代理

- **chat**：`POST /api/llm/chat`，BFF 按 `endpoint` 白名单（`ask|classify|score|thinking|organize`）注入 system 提示词可选覆盖；上游 `stream:true`，逐块 `res.write('data: ...\n\n')`；首字节 20s / 空闲 30s 看门狗；客户端断开 → abort 上游；结束写 `usage_stats`。
- **embedding**：`POST /api/vectors/build` 由服务端批量调用上游 `/v1/embeddings`（16/批），向量直接写库，**不经浏览器**，1024 维向量不再下载到前端。
- 前端 `embedding.js` 的 `embedQuery` 改为 `POST /api/vectors/embed-query { text }` → 返回向量（仅用于查询，不是 Key）。

---

## 七、部署形态

### 7.1 Docker Compose（推荐）
`app`（node:20-alpine，多阶段构建）+ `db`（`pgvector/pgvector:pg16`）+ `nginx`（TLS 终止、静态、`/api` 反代，`proxy_buffering off`）。一条 `docker compose up -d` 启动；`schema.sql` 由 app 容器启动时幂等执行。

### 7.2 裸机 systemd
`deploy/install.sh`：安装 Node 20（NodeSource）、PostgreSQL 16 + pgvector、创建库与用户、`npm ci --omit=dev`、渲染 `.env`、安装 `opsmind.service`、Nginx 站点配置。

### 7.3 环境变量（`.env`）
```
PORT=8080
DATABASE_URL=postgres://opsmind:***@db:5432/opsmind
JWT_SECRET=<64 hex>
ENC_KEY=<64 hex>                  # AES-256-GCM 主密钥
PUBLIC_URL=https://opsmind.example.com
COOKIE_SECURE=true
DINGTALK_CLIENT_ID=dingxxxx
DINGTALK_CLIENT_SECRET=***
DINGTALK_CORP_ID=                 # 可选，限定组织
ADMIN_USERNAME=admin
ADMIN_PASSWORD=***                # 首次启动创建/重置
```

---

## 八、前端改动清单

| 文件 | 改动 |
|---|---|
| `index.html` | 移除云 SDK 引用；登录卡片加 `#dd-qr` 容器；加「使用账号密码登录」折叠；加载 `ddlogin.js`（仅登录时动态注入） |
| `js/config.js` | 仅 `window.PUBLIC_CONFIG = { API_BASE: '' }` |
| `js/cloud.js` | 删除 |
| `js/api.js` | 全部改为 `api('/api/...')` 封装（`fetch` + Cookie + CSRF）；导出签名与现在**完全一致** |
| `js/llm.js` | `cloud.llm.chat.completions.create(body)` → `POST /api/llm/chat` 读取 SSE（`collectStream` 解析逻辑复用）；`models.list()` → `/api/llm/models` |
| `js/embedding.js` | 配置改走 `/api/settings/embedding`；`embedBatch` → `POST /api/vectors/embed`；`testConnection` → `/api/settings/embedding/test`；不再在 localStorage 存 Key |
| `js/app.js` | **仅改** `enterApp()` 的会话获取（`cloud.auth.getSession` → `DB.me()`）、登录按钮（钉钉二维码 + 账号密码）、`handleWorkBuddyCallback` → 钉钉回调、`onAuthStateChange` → 401 拦截；其余 2200 行不动 |
| `js/vendor/` | 移除 `workbuddy-cloud-sdk.global.js`；保留 `xlsx.full.min.js` |

---

## 九、安全

- 密钥只在服务端；LLM/Embedding Key AES-256-GCM 加密落库，接口仅回显掩码。
- JWT HS256，2h，`token_version` 可撤销；Cookie httpOnly + SameSite=Lax + Secure。
- CSRF 双提交；钉钉 `state` 一次性票据。
- 登录限流 5 次/分/IP；`/api/llm/chat` 30 次/分/用户。
- 脱敏流水线保持前端执行（入库前），服务端对上报内容二次正则兜底。
- 数据库仅内网可达；Nginx 强制 HTTPS（HSTS）。

---

## 十、迁移路径

1. 云库导出：`knowledge_items`（不含 embedding 列）→ Excel（复用现有导入模板）；`profiles` 导出 role。
2. 部署新系统 → `schema.sql` → 首个钉钉登录者自动 admin（或 `ADMIN_USERNAME`）→ 批量导入 Excel → 「向量索引」页全量重建（服务端）。
3. 旧站保留 1 周只读，入口切换到新域名。
