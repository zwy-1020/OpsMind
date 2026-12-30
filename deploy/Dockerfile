# OpsMind BFF + 静态前端 多阶段构建
# 用法：docker build -t opsmind:latest -f deploy/Dockerfile .
#   构建上下文必须是仓库根目录（需要 server/ js/ css/ docs/ index.html）

# ---------- 阶段 1：安装生产依赖 ----------
FROM node:20-alpine AS deps
WORKDIR /app
COPY server/package.json server/package-lock.json* ./
RUN npm ci --omit=dev --no-audit --no-fund 2>/dev/null \
 || npm install --omit=dev --no-audit --no-fund

# ---------- 阶段 2：运行镜像 ----------
FROM node:20-alpine
LABEL org.opencontainers.image.title="OpsMind" \
      org.opencontainers.image.description="运维知识库智能问答系统（BFF + 前端）"
ENV NODE_ENV=production \
    PORT=8080 \
    TZ=Asia/Shanghai
# tini：正确转发 SIGTERM，让 SSE 长连接与优雅退出可靠
RUN apk add --no-cache tini tzdata \
 && cp /usr/share/zoneinfo/$TZ /etc/localtime \
 && echo $TZ > /etc/timezone \
 && addgroup -S app && adduser -S app -G app
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY server ./server
# 前端静态资源（与 server/index.js 的静态白名单保持一致）
COPY index.html ./
COPY js ./js
COPY css ./css
COPY docs ./docs
# js/vendor 不在 git 内：若存在则随上下文一并拷贝；没有则需在构建前放置 xlsx 库
# （见 docs/部署手册.md「前置准备」）
RUN mkdir -p /data && chown -R app:app /app /data
USER app
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8080/healthz || exit 1
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "server/index.js"]
