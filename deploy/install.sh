#!/usr/bin/env bash
# OpsMind 裸机安装脚本（Ubuntu 22.04/24.04、Debian 12、RHEL 9 系）
# 以 root 运行：sudo bash deploy/install.sh
# 幂等：可重复执行。不会覆盖已存在的 .env。
set -euo pipefail

APP_HOME=/opt/opsmind
APP_USER=opsmind
SERVICE_SRC="$(cd "$(dirname "$0")" && pwd)/opsmind.service"
REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
MODE="${1:-install}"   # install | uninstall

log()  { printf '\033[32m[opsmind]\033[0m %s\n' "$*"; }
warn() { printf '\033[33m[opsmind]\033[0m %s\n' "$*"; }
die()  { printf '\033[31m[opsmind] 错误：%s\033[0m\n' "$*" >&2; exit 1; }

need_root() { [[ $EUID -eq 0 ]] || die "请用 root 运行：sudo bash $0"; }

detect_os() {
  [[ -r /etc/os-release ]] || die "无法识别操作系统（缺 /etc/os-release）"
  . /etc/os-release
  OS_ID="${ID:-unknown}"
  OS_FAMILY="debian"
  case "$OS_ID" in
    ubuntu|debian|linuxmint) OS_FAMILY="debian" ;;
    rhel|centos|rocky|almalinux|fedora|openEuler|anolis) OS_FAMILY="rhel" ;;
    *) warn "未显式适配的发行版 $OS_ID，按 Debian 系尝试" ;;
  esac
}

# ---------- 依赖安装 ----------
install_node_debian() {
  if ! command -v node >/dev/null 2>&1 || [[ "$(node -v | sed 's/v\([0-9]*\).*/\1/')" -lt 20 ]]; then
    log "安装 Node.js 20（NodeSource）"
    apt-get update -y
    apt-get install -y ca-certificates curl gnupg
    install -d -m 0755 /etc/apt/keyrings
    curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key | gpg --dearmor -o /etc/apt/keyrings/nodesource.gpg
    echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_20.x nodistro main" > /etc/apt/sources.list.d/nodesource.list
    apt-get update -y
    apt-get install -y nodejs
  fi
  log "Node $(node -v)"
}

install_node_rhel() {
  if ! command -v node >/dev/null 2>&1 || [[ "$(node -v | sed 's/v\([0-9]*\).*/\1/')" -lt 20 ]]; then
    log "安装 Node.js 20（NodeSource）"
    curl -fsSL https://rpm.nodesource.com/setup_20.x | bash -
    dnf install -y nodejs || yum install -y nodejs
  fi
  log "Node $(node -v)"
}

install_pg_debian() {
  local pg_ver=16
  if ! command -v psql >/dev/null 2>&1; then
    log "安装 PostgreSQL $pg_ver 与 pgvector"
    apt-get install -y postgresql-common
    /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh -y
    apt-get install -y "postgresql-$pg_ver" "postgresql-client-$pg_ver" "postgresql-$pg_ver-pgvector"
  fi
  if ! dpkg -s "postgresql-$pg_ver-pgvector" >/dev/null 2>&1; then
    apt-get install -y "postgresql-$pg_ver-pgvector"
  fi
  PG_VER="$pg_ver"
}

install_pg_rhel() {
  local pg_ver=16
  if ! command -v psql >/dev/null 2>&1; then
    log "安装 PostgreSQL $pg_ver（PGDG）与 pgvector"
    dnf install -y https://download.postgresql.org/pub/repos/yum/reporpms/EL-$(rpm -E %{rhel})-x86_64/pgdg-redhat-repo-latest.noarch.rpm \
      || yum install -y https://download.postgresql.org/pub/repos/yum/reporpms/EL-$(rpm -E %{rhel})-x86_64/pgdg-redhat-repo-latest.noarch.rpm
    dnf install -y "postgresql$pg_ver-server" "postgresql$pg_ver-contrib" || yum install -y "postgresql$pg_ver-server" "postgresql$pg_ver-contrib"
    # pgvector 需要编译：安装工具链后从源码构建
    dnf install -y git make gcc "postgresql$pg_ver-devel" || yum install -y git make gcc "postgresql$pg_ver-devel"
  fi
  if ! ls /usr/pgsql-$pg_ver/share/extension/vector.control >/dev/null 2>&1 && ! ls /usr/share/pgsql/extension/vector.control >/dev/null 2>&1; then
    log "编译 pgvector 扩展"
    tmp=$(mktemp -d)
    git clone --depth 1 https://github.com/pgvector/pgvector.git "$tmp/pgvector"
    make -C "$tmp/pgvector" PG_CONFIG="/usr/pgsql-$pg_ver/bin/pg_config" >/dev/null 2>&1 || make -C "$tmp/pgvector"
    make -C "$tmp/pgvector" install
    rm -rf "$tmp"
  fi
  PG_VER="$pg_ver"
}

# ---------- 应用 ----------
create_user() {
  if ! id -u "$APP_USER" >/dev/null 2>&1; then
    log "创建系统用户 $APP_USER"
    useradd --system --home-dir "$APP_HOME" --shell /usr/sbin/nologin "$APP_USER"
  fi
}

deploy_files() {
  log "同步代码到 $APP_HOME"
  install -d -m 0755 "$APP_HOME"
  # rsync 若不存在则退化为 cp
  if command -v rsync >/dev/null 2>&1; then
    rsync -a --delete \
      --exclude '.git/' --exclude 'node_modules/' --exclude '.workbuddy/' --exclude '.env' \
      --exclude 'test/' --exclude '_*.html' --exclude '_*.png' --exclude '*.zip' \
      "$REPO_ROOT/" "$APP_HOME/"
  else
    cp -r "$REPO_ROOT/." "$APP_HOME/"
  fi
  install -d -m 0750 -o "$APP_USER" -g "$APP_USER" "$APP_HOME"
  chown -R root:"$APP_USER" "$APP_HOME"
  chmod -R g+rX "$APP_HOME"
}

install_deps() {
  log "安装生产依赖"
  ( cd "$APP_HOME/server" && npm ci --omit=dev --no-audit --no-fund 2>/dev/null || npm install --omit=dev --no-audit --no-fund )
  chown -R root:"$APP_USER" "$APP_HOME/server/node_modules"
}

gen_hex() { openssl rand -hex 32 2>/dev/null || node -e 'console.log(require("crypto").randomBytes(32).toString("hex"))'; }

write_env_if_absent() {
  local env_file="$APP_HOME/.env"
  if [[ -f "$env_file" ]]; then
    log ".env 已存在，保留不覆盖"
    return
  fi
  local pg_pass jwt enc admin_pass
  pg_pass="$(gen_hex | cut -c1-24)"
  jwt="$(gen_hex)"
  enc="$(gen_hex)"
  admin_pass="$(gen_hex | cut -c1-16)"
  log "生成 .env（随机口令；请随后编辑 $env_file 填写 PUBLIC_URL 与钉钉参数）"
  cat > "$env_file" <<EOF
# OpsMind 运行配置 —— 由 install.sh 生成于 $(date -Iseconds)
NODE_ENV=production
PORT=8080
# 必改：浏览器访问的对外地址（无尾斜杠）
PUBLIC_URL=http://$(hostname -I 2>/dev/null | awk '{print $1}' || echo localhost):8080
COOKIE_SECURE=false
TRUST_PROXY=1

DATABASE_URL=postgres://opsmind:${pg_pass}@127.0.0.1:5432/opsmind
JWT_SECRET=${jwt}
ENC_KEY=${enc}

ADMIN_USERNAME=admin
ADMIN_PASSWORD=${admin_pass}

# 钉钉扫码登录（留空则仅账号密码登录）
DINGTALK_CLIENT_ID=
DINGTALK_CLIENT_SECRET=
DINGTALK_CORP_ID=
EOF
  chmod 0600 "$env_file"
  chown root:"$APP_USER" "$env_file"
  warn "管理员初始密码：$admin_pass （登录后请在「用户管理」中修改）"
}

setup_database() {
  [[ -f "$APP_HOME/.env" ]] || die "缺少 $APP_HOME/.env"
  # 从 .env 取口令（仅在首次创建角色时使用）
  local pg_pass
  pg_pass="$(sed -n 's#^DATABASE_URL=postgres://opsmind:\([^@]*\)@.*#\1#p' "$APP_HOME/.env" | head -1)"
  [[ -n "$pg_pass" ]] || die "无法从 .env 解析数据库口令"
  local pg_bin="/usr/lib/postgresql/$PG_VER/bin"
  [[ -x "$pg_bin/psql" ]] || pg_bin="/usr/pgsql-$PG_VER/bin"
  local run_as=postgres
  if [[ "$OS_FAMILY" == "rhel" ]]; then
    systemctl enable --now postgresql-$PG_VER >/dev/null 2>&1 || true
  else
    systemctl enable --now postgresql >/dev/null 2>&1 || true
  fi
  log "创建数据库角色与库（幂等）"
  sudo -u "$run_as" "$pg_bin/psql" -tAc "SELECT 1 FROM pg_roles WHERE rolname='opsmind'" | grep -q 1 \
    || sudo -u "$run_as" "$pg_bin/psql" -c "CREATE ROLE opsmind LOGIN PASSWORD '$pg_pass';"
  sudo -u "$run_as" "$pg_bin/psql" -tAc "SELECT 1 FROM pg_database WHERE datname='opsmind'" | grep -q 1 \
    || sudo -u "$run_as" "$pg_bin/psql" -c "CREATE DATABASE opsmind OWNER opsmind;"
  # schema.sql 会 CREATE EXTENSION vector；需要超级用户先在目标库放开信任
  sudo -u "$run_as" "$pg_bin/psql" -d opsmind -c "CREATE EXTENSION IF NOT EXISTS vector;" 2>/dev/null \
    || warn "pgvector 扩展未能预装；应用启动时 schema.sql 会再次尝试，若失败请手动安装 postgresql-$PG_VER-pgvector"
}

install_service() {
  log "安装 systemd 单元"
  install -m 0644 "$SERVICE_SRC" /etc/systemd/system/opsmind.service
  systemctl daemon-reload
  systemctl enable opsmind >/dev/null 2>&1
  systemctl restart opsmind
  sleep 2
  if systemctl is-active --quiet opsmind; then
    log "服务已启动：systemctl status opsmind / journalctl -u opsmind -f"
    if curl -fsS http://127.0.0.1:8080/healthz >/dev/null 2>&1; then
      log "健康检查通过：http://127.0.0.1:8080/healthz"
    else
      warn "健康检查未通过，请查看 journalctl -u opsmind -n 100"
    fi
  else
    die "服务启动失败：journalctl -u opsmind -n 100"
  fi
}

uninstall() {
  need_root
  log "停止并移除 systemd 单元（保留 $APP_HOME 与数据库）"
  systemctl disable --now opsmind >/dev/null 2>&1 || true
  rm -f /etc/systemd/system/opsmind.service
  systemctl daemon-reload
  log "如需彻底清理：rm -rf $APP_HOME && userdel $APP_USER && dropdb opsmind"
}

main() {
  if [[ "$MODE" == "uninstall" ]]; then uninstall; return; fi
  need_root
  detect_os
  log "目标目录 $APP_HOME，发行版 $OS_ID（$OS_FAMILY 系）"
  create_user
  deploy_files
  case "$OS_FAMILY" in
    debian) install_node_debian; install_pg_debian ;;
    rhel)   install_node_rhel;   install_pg_rhel ;;
  esac
  write_env_if_absent
  setup_database
  install_deps
  install_service
  echo
  log "安装完成。后续："
  echo "  1) 编辑 $APP_HOME/.env：PUBLIC_URL、ADMIN_PASSWORD、DINGTALK_*"
  echo "  2) systemctl restart opsmind"
  echo "  3) 反向代理（TLS）配置参考 docs/部署手册.md"
}

main "$@"
