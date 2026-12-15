#!/usr/bin/env bash
# One-line installer / updater for AlbumsBot on a Debian or Ubuntu server.
#
#   curl -fsSL https://raw.githubusercontent.com/drkhedr/AlbumsBot/main/deploy.sh | sudo bash
#
# Non-interactive (all values up front):
#   curl -fsSL https://raw.githubusercontent.com/drkhedr/AlbumsBot/main/deploy.sh | \
#     sudo BOT_TOKEN=123:abc ADMIN_IDS=111,222 DOMAIN=music.example.com bash
#
# Variables (all optional; you'll be asked for BOT_TOKEN / ADMIN_IDS / DOMAIN if missing):
#   BOT_TOKEN    token from @BotFather
#   ADMIN_IDS    comma-separated Telegram user ids of admins
#   DOMAIN       domain pointing at this server; enables HTTPS (Caddy) and the Mini App.
#                Use DOMAIN=none to skip the web app.
#   REPO_URL     git repository (default: https://github.com/drkhedr/AlbumsBot.git)
#   BRANCH       git branch (default: main)
#   INSTALL_DIR  install location (default: /opt/albumsbot)
#   PORT         internal web server port (default: 8080)
#
# Re-running the same command updates the code and restarts the bot; your .env and database are kept.
set -euo pipefail

REPO_URL="${REPO_URL:-https://github.com/drkhedr/AlbumsBot.git}"
BRANCH="${BRANCH:-main}"
INSTALL_DIR="${INSTALL_DIR:-/opt/albumsbot}"
PORT="${PORT:-8080}"
SERVICE=albumsbot
APP_USER=albumsbot

say()  { printf '\033[1;32m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m!!\033[0m %s\n' "$*"; }
die()  { printf '\033[1;31mxx\033[0m %s\n' "$*" >&2; exit 1; }

ask() { # ask VAR "Question" [secret]
  local var="$1" q="$2" ans=""
  [ -n "${!var:-}" ] && return 0
  [ -r /dev/tty ] || die "$var is required (pass it as an environment variable)."
  if [ "${3:-}" = secret ]; then read -rsp "$q: " ans </dev/tty; echo >/dev/tty
  else read -rp "$q: " ans </dev/tty; fi
  printf -v "$var" '%s' "$ans"
}

[ "$(id -u)" -eq 0 ] || die "Please run as root (use: ... | sudo bash)."
command -v apt-get >/dev/null || die "This script supports Debian/Ubuntu (apt). See README for Docker/manual setup."

ENV_FILE="$INSTALL_DIR/.env"
FIRST_INSTALL=1
[ -f "$ENV_FILE" ] && FIRST_INSTALL=0

if [ "$FIRST_INSTALL" = 1 ]; then
  ask BOT_TOKEN "Bot token from @BotFather" secret
  [[ "$BOT_TOKEN" =~ ^[0-9]+:[A-Za-z0-9_-]+$ ]] || die "That doesn't look like a bot token."
  ask ADMIN_IDS "Admin Telegram user ids, comma-separated (get yours from @userinfobot)"
  ask DOMAIN "Domain for the web app, pointing to this server (or 'none')"
fi

say "Installing system packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq git python3 python3-venv python3-pip curl ca-certificates >/dev/null

if ! id "$APP_USER" >/dev/null 2>&1; then
  useradd --system --home "$INSTALL_DIR" --shell /usr/sbin/nologin "$APP_USER"
fi

say "Fetching code ($BRANCH)"
if [ -d "$INSTALL_DIR/.git" ]; then
  git -C "$INSTALL_DIR" fetch -q origin "$BRANCH"
  git -C "$INSTALL_DIR" checkout -q "$BRANCH"
  git -C "$INSTALL_DIR" reset -q --hard "origin/$BRANCH"
else
  mkdir -p "$INSTALL_DIR"
  git clone -q --branch "$BRANCH" "$REPO_URL" "$INSTALL_DIR"
fi

say "Installing Python dependencies"
python3 -m venv "$INSTALL_DIR/.venv"
"$INSTALL_DIR/.venv/bin/pip" install -q --upgrade pip
"$INSTALL_DIR/.venv/bin/pip" install -q -r "$INSTALL_DIR/requirements.txt"

if [ "$FIRST_INSTALL" = 1 ]; then
  WEBAPP_URL=""
  if [ -n "${DOMAIN:-}" ] && [ "$DOMAIN" != none ]; then WEBAPP_URL="https://$DOMAIN/app/"; fi
  say "Writing $ENV_FILE"
  umask 077
  cat > "$ENV_FILE" <<EOF
BOT_TOKEN=$BOT_TOKEN
ADMIN_IDS=$ADMIN_IDS
WEBAPP_URL=$WEBAPP_URL
HOST=127.0.0.1
PORT=$PORT
DATABASE_PATH=$INSTALL_DIR/data/albums.db
BACKUP_INTERVAL_HOURS=24
# STORAGE_CHAT_ID=
EOF
  umask 022
else
  say "Keeping existing $ENV_FILE"
  DOMAIN="$(sed -n 's#^WEBAPP_URL=https://\([^/]*\)/.*#\1#p' "$ENV_FILE")"
fi

mkdir -p "$INSTALL_DIR/data"
chown -R "$APP_USER:$APP_USER" "$INSTALL_DIR"

if [ -n "${DOMAIN:-}" ] && [ "$DOMAIN" != none ]; then
  if ! command -v caddy >/dev/null; then
    say "Installing Caddy (automatic HTTPS)"
    apt-get install -y -qq debian-keyring debian-archive-keyring apt-transport-https gnupg >/dev/null
    curl -fsSL 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
    curl -fsSL 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list
    apt-get update -qq
    apt-get install -y -qq caddy >/dev/null
  fi
  CADDYFILE=/etc/caddy/Caddyfile
  if ! grep -q "^$DOMAIN {" "$CADDYFILE" 2>/dev/null; then
    say "Configuring HTTPS for $DOMAIN"
    # Replace the stock placeholder config; otherwise append our site.
    if grep -q '^:80 {' "$CADDYFILE" 2>/dev/null; then : > "$CADDYFILE"; fi
    cat >> "$CADDYFILE" <<EOF

$DOMAIN {
	encode gzip
	reverse_proxy 127.0.0.1:$PORT
}
EOF
  fi
  systemctl enable -q caddy
  systemctl reload caddy 2>/dev/null || systemctl restart caddy
fi

say "Setting up the $SERVICE service"
cat > /etc/systemd/system/$SERVICE.service <<EOF
[Unit]
Description=AlbumsBot Telegram bot and Mini App
After=network-online.target
Wants=network-online.target

[Service]
User=$APP_USER
WorkingDirectory=$INSTALL_DIR
EnvironmentFile=$ENV_FILE
ExecStart=$INSTALL_DIR/.venv/bin/python -m albumsbot.main
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable -q "$SERVICE"
systemctl restart "$SERVICE"
sleep 3

if systemctl is-active -q "$SERVICE"; then
  say "AlbumsBot is running."
else
  warn "The service failed to start. Recent logs:"
  journalctl -u "$SERVICE" -n 30 --no-pager || true
  exit 1
fi

echo
echo "  Logs:     journalctl -u $SERVICE -f"
echo "  Config:   $ENV_FILE (then: systemctl restart $SERVICE)"
echo "  Update:   re-run the same install command"
if [ -n "${DOMAIN:-}" ] && [ "$DOMAIN" != none ]; then
  echo "  Web app:  https://$DOMAIN/app/  (make sure DNS for $DOMAIN points here and ports 80/443 are open)"
fi
echo "  Next:     open your bot in Telegram, press Start, then send /admin"
