#!/usr/bin/env bash
# ============================================================
#  panelstars — نصب پنل روی سرور شخصی (مدل پاسارگاد)
#  یک دستور، همه‌چیز بالا می‌آید: Docker + پنل + HTTPS خودکار
#
#  استفاده:
#    sudo bash install.sh [دامنه] [رمز]
#  مثال:
#    sudo bash install.sh panelstars.duckdns.org
#    sudo bash install.sh panelstars.duckdns.org MyStr0ngPass
#  اگر دامنه بدهید، Caddy با SSL خودکار (Let's Encrypt) نصب می‌شود
#  و پنل روی https://دامنه در دسترس خواهد بود؛ بدون دامنه روی http://IP:8000
# ============================================================
set -euo pipefail

APP_NAME="panelstars"
APP_DIR="/opt/panelstars"
REPO_TAR="https://github.com/panelstars/V2RayStar/archive/refs/heads/main.tar.gz"
CONTAINER_PORT="8000"

DOMAIN="${1:-${PUBLIC_DOMAIN:-}}"
PASSWORD="${2:-}"

say() { printf '\033[1;36m==>\033[0m \033[1m%s\033[0m\n' "$1"; }
warn() { printf '\033[1;33m[هشدار]\033[0m %s\n' "$1"; }

[ "$(id -u)" -eq 0 ] || { warn "این اسکریپت را با sudo اجرا کنید:  sudo bash install.sh"; exit 1; }

say "۱/۵ — نصب Docker"
if ! command -v docker >/dev/null 2>&1; then
  curl -fsSL https://get.docker.com | sh
fi
systemctl enable --now docker >/dev/null 2>&1 || true
if ! docker compose version >/dev/null 2>&1; then
  apt-get update -y && apt-get install -y docker-compose-plugin
fi

say "۲/۵ — دانلود کد پنل در ${APP_DIR}"
mkdir -p "$APP_DIR"
curl -fsSL "$REPO_TAR" | tar xz --strip-components=1 -C "$APP_DIR"

say "۳/۵ — ساخت تنظیمات (.env)"
cd "$APP_DIR"
if [ ! -f .env ]; then
  if [ -z "$PASSWORD" ]; then
    PASSWORD="$(tr -dc 'A-Za-z0-9' </dev/urandom | head -c 16)"
  fi
  cat > .env <<EOF
ADMIN_PASSWORD=${PASSWORD}
PUBLIC_DOMAIN=${DOMAIN}
EOF
else
  warn "فایل .env از قبل موجود است — دست‌نخورده باقی ماند"
  PASSWORD="$(grep '^ADMIN_PASSWORD=' .env | cut -d= -f2-)"
fi
mkdir -p data

say "۴/۵ — ساخت و اجرای کانتینر پنل"
docker compose up -d --build

say "در انتظار بالا آمدن پنل..."
UP="no"
for _ in $(seq 1 30); do
  if curl -fsS -o /dev/null "http://127.0.0.1:${CONTAINER_PORT}/" 2>/dev/null; then UP="yes"; break; fi
  sleep 2
done
if [ "$UP" = "yes" ]; then
  echo "پنل بالا آمد ✓"
else
  warn "پنل هنوز پاسخ نمی‌دهد — لاگ را ببینید:  docker logs -f panelstars"
fi

if [ -n "$DOMAIN" ]; then
  say "۵/۵ — نصب Caddy برای HTTPS خودکار (${DOMAIN})"
  apt-get install -y debian-keyring debian-archive-keyring apt-transport-https curl >/dev/null
  curl -1fsSL 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg 2>/dev/null
  curl -1fsSL 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | tee /etc/apt/sources.list.d/caddy-stable.list >/dev/null
  apt-get update -y >/dev/null && apt-get install -y caddy >/dev/null
  cat > /etc/caddy/Caddyfile <<EOF
${DOMAIN} {
    reverse_proxy 127.0.0.1:${CONTAINER_PORT}
}
EOF
  systemctl reload caddy || systemctl restart caddy
  echo "HTTPS آماده ✓"
else
  say "۵/۵ — بدون دامنه: پنل روی http://IP-SERVER:${CONTAINER_PORT}"
  warn "برای کانفیگ‌های TLS (پایدارتر در ایران) یک ساب‌دامنه رایگان در duckdns.org بسازید، به IP سرور اشاره دهید و دوباره اسکریپت را با دامنه اجرا کنید"
fi

if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q "active"; then
  ufw allow 8000/tcp >/dev/null 2>&1 || true
  ufw allow 443/tcp >/dev/null 2>&1 || true
  ufw allow 80/tcp >/dev/null 2>&1 || true
fi

echo
echo "============================================================"
echo "  پنل panelstars نصب شد ✓"
if [ -n "$DOMAIN" ]; then
  echo "  آدرس پنل : https://${DOMAIN}"
else
  echo "  آدرس پنل : http://$(curl -fsS -4 ifconfig.me 2>/dev/null || echo '<IP سرور>'):${CONTAINER_PORT}"
fi
echo "  رمز مدیر : ${PASSWORD}"
echo "  فایل‌ها  : ${APP_DIR}   |   داده‌ها: ${APP_DIR}/data"
echo "  گام بعدی : وارد پنل شوید → تب «سرورها» → یک سرور با دامنه و پورت 443 اضافه کنید"
echo "============================================================"
