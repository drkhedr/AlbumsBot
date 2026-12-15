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
#   PORT         internal web server port (default: 8080, or the one already in .env). If it's
#                taken by another program, the next free port is used (unless you set PORT).
#   CLOUDFLARE   auto (default) | yes | no. "auto" detects a proxied (orange cloud) Cloudflare record
#                and then serves HTTP and HTTPS without redirects, which avoids "too many redirects".
#   CF_ORIGIN_CERT, CF_ORIGIN_KEY
#                paths to a Cloudflare Origin Certificate and key, for SSL/TLS mode "Full (strict)".
#                Without them a self-signed origin certificate is used: Cloudflare's "Automatic",
#                "Full" and "Flexible" modes all work.
#   CF_ONLY      yes (default) | no. Behind Cloudflare, refuse connections that don't come from
#                Cloudflare's IP ranges, so the server can't be reached directly around it.
#
# Re-running the same command updates the code and restarts the bot; your .env and database are kept.
set -euo pipefail

REPO_URL="${REPO_URL:-https://github.com/drkhedr/AlbumsBot.git}"
BRANCH="${BRANCH:-main}"
INSTALL_DIR="${INSTALL_DIR:-/opt/albumsbot}"
PORT_GIVEN="${PORT:-}"
PORT="${PORT:-8080}"
CLOUDFLARE="${CLOUDFLARE:-auto}"
CF_ORIGIN_CERT="${CF_ORIGIN_CERT:-}"
CF_ORIGIN_KEY="${CF_ORIGIN_KEY:-}"
CF_ONLY="${CF_ONLY:-yes}"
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

# True if something already listens on 127.0.0.1:$1 (or on all addresses at that port).
port_in_use() {
  python3 - "$1" <<'PY'
import socket, sys
s = socket.socket()
s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)  # same as the bot's server
try:
    s.bind(("127.0.0.1", int(sys.argv[1])))
except OSError:
    sys.exit(0)
finally:
    s.close()
sys.exit(1)
PY
}

# Cloudflare's published IP ranges (IPv4 and IPv6), one per line; built-in copy if offline.
cf_ranges() {
  local v4 v6
  v4="$(curl -fsS --max-time 10 https://www.cloudflare.com/ips-v4 2>/dev/null || true)"
  v6="$(curl -fsS --max-time 10 https://www.cloudflare.com/ips-v6 2>/dev/null || true)"
  if ! printf '%s' "$v4" | grep -q '^[0-9]'; then
    v4="173.245.48.0/20 103.21.244.0/22 103.22.200.0/22 103.31.4.0/22 141.101.64.0/18 108.162.192.0/18
190.93.240.0/20 188.114.96.0/20 197.234.240.0/22 198.41.128.0/17 162.158.0.0/15 104.16.0.0/13
104.24.0.0/14 172.64.0.0/13 131.0.72.0/22"
  fi
  if ! printf '%s' "$v6" | grep -q '^[0-9a-f]'; then
    v6="2400:cb00::/32 2606:4700::/32 2803:f800::/32 2405:b500::/32 2405:8100::/32 2a06:98c0::/29 2c0f:f248::/32"
  fi
  printf '%s\n%s\n' "$v4" "$v6" | tr ' ' '\n' | grep -E '^[0-9a-f.:]+/[0-9]+$'
}

# True if every address of $1 is in Cloudflare's ranges (i.e. the DNS record is proxied).
is_cloudflare() {
  python3 - "$1" "$CF_RANGES" <<'PY'
import ipaddress, socket, sys
domain = sys.argv[1]
nets = [ipaddress.ip_network(r) for r in sys.argv[2].split()]
try:
    ips = {a[4][0] for a in socket.getaddrinfo(domain, None)}
except socket.gaierror:
    sys.exit(1)
sys.exit(0 if ips and all(any(ipaddress.ip_address(i) in n for n in nets) for i in ips) else 1)
PY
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
  # The checkout belongs to the service user, so tell git (running as root) that it's ours to update;
  # otherwise git refuses with "detected dubious ownership".
  repo_git() { git -c safe.directory="$INSTALL_DIR" -C "$INSTALL_DIR" "$@"; }
  repo_git fetch -q origin "$BRANCH"
  repo_git checkout -q -B "$BRANCH" "origin/$BRANCH"
  repo_git reset -q --hard "origin/$BRANCH"
else
  mkdir -p "$INSTALL_DIR"
  git clone -q --branch "$BRANCH" "$REPO_URL" "$INSTALL_DIR"
fi

say "Installing Python dependencies"
python3 -m venv "$INSTALL_DIR/.venv"
"$INSTALL_DIR/.venv/bin/pip" install -q --upgrade pip
"$INSTALL_DIR/.venv/bin/pip" install -q -r "$INSTALL_DIR/requirements.txt"

# ---- pick the internal port --------------------------------------------------------
# Stop our own running copy first so its port counts as free.
systemctl stop "$SERVICE" 2>/dev/null || true
if [ "$FIRST_INSTALL" = 0 ] && [ -z "$PORT_GIVEN" ]; then
  PORT="$(sed -n 's/^PORT=\([0-9][0-9]*\)$/\1/p' "$ENV_FILE" | tail -n 1)"
  PORT="${PORT:-8080}"
fi
if port_in_use "$PORT"; then
  warn "Port $PORT is already used by another program:"
  ss -ltnp "( sport = :$PORT )" 2>/dev/null | tail -n +2 | sed 's/^/     /' || true
  [ -z "$PORT_GIVEN" ] || die "Choose another PORT, or stop that program."
  NEW_PORT=""
  for p in $(seq $((PORT + 1)) $((PORT + 200))); do
    if ! port_in_use "$p"; then NEW_PORT="$p"; break; fi
  done
  [ -n "$NEW_PORT" ] || die "No free port found near $PORT. Re-run with PORT=<free port>."
  PORT="$NEW_PORT"
  say "Using port $PORT instead"
fi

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
  if grep -q '^PORT=' "$ENV_FILE"; then
    sed -i "s/^PORT=.*/PORT=$PORT/" "$ENV_FILE"
  else
    echo "PORT=$PORT" >> "$ENV_FILE"
  fi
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
  touch "$CADDYFILE"
  # Detect a Cloudflare-proxied domain (orange cloud). Behind Cloudflare, Caddy's usual HTTP→HTTPS
  # redirect causes "too many redirects" with the Flexible SSL mode, and Let's Encrypt may not reach us.
  CF_RANGES="$(cf_ranges)"
  if [ "$CLOUDFLARE" = auto ]; then
    CLOUDFLARE=no
    if is_cloudflare "$DOMAIN"; then CLOUDFLARE=yes; fi
  fi
  if [ -n "$CF_ORIGIN_CERT" ] && [ -n "$CF_ORIGIN_KEY" ]; then
    [ -f "$CF_ORIGIN_CERT" ] && [ -f "$CF_ORIGIN_KEY" ] || die "CF_ORIGIN_CERT / CF_ORIGIN_KEY files not found."
    install -d -m 750 -o root -g caddy /etc/caddy/certs
    install -m 640 -o root -g caddy "$CF_ORIGIN_CERT" "/etc/caddy/certs/$DOMAIN.pem"
    install -m 640 -o root -g caddy "$CF_ORIGIN_KEY" "/etc/caddy/certs/$DOMAIN.key"
    CLOUDFLARE=yes
    TLS_LINE="tls /etc/caddy/certs/$DOMAIN.pem /etc/caddy/certs/$DOMAIN.key"
  elif [ -f "/etc/caddy/certs/$DOMAIN.pem" ] && [ "$CLOUDFLARE" = yes ]; then
    TLS_LINE="tls /etc/caddy/certs/$DOMAIN.pem /etc/caddy/certs/$DOMAIN.key"  # installed on an earlier run
  else
    TLS_LINE="tls internal"
  fi

  # Remove the block a previous run wrote for this domain (marked, or the unmarked one from older versions).
  python3 - "$CADDYFILE" "$DOMAIN" <<'PY'
import re, sys
path, domain = sys.argv[1], sys.argv[2]
text = open(path).read()
text = re.sub(r"\n?# albumsbot begin\n.*?# albumsbot end\n", "\n", text, flags=re.S)
text = re.sub(r"\n?^" + re.escape(domain) + r" \{\n(?:\t.*\n)*\}\n", "\n", text, flags=re.M)
if re.search(r"^:80 \{", text, flags=re.M) and "reverse_proxy" not in text:
    text = ""  # stock placeholder config from the Caddy package
open(path, "w").write(text.rstrip("\n") + "\n" if text.strip() else "")
PY

  if [ "$CLOUDFLARE" = yes ]; then
    say "Cloudflare proxy detected for $DOMAIN: serving HTTP and HTTPS without redirects ($TLS_LINE)"
    SITE="http://$DOMAIN, https://$DOMAIN"
    EXTRA="	$TLS_LINE"
    if [ "$CF_ONLY" = yes ]; then
      # Only Cloudflare may connect, so nobody can bypass it (and its HTTPS) by calling the server directly.
      EXTRA="$EXTRA
	@direct not remote_ip $(echo $CF_RANGES)
	abort @direct"
    fi
  else
    say "Configuring automatic HTTPS (Let's Encrypt) for $DOMAIN"
    SITE="$DOMAIN"
    EXTRA=""
  fi
  {
    echo
    echo "# albumsbot begin"
    echo "$SITE {"
    [ -n "$EXTRA" ] && echo "$EXTRA"
    echo "	encode gzip"
    echo "	reverse_proxy 127.0.0.1:$PORT"
    echo "}"
    echo "# albumsbot end"
  } >> "$CADDYFILE"
  caddy validate --config "$CADDYFILE" --adapter caddyfile >/dev/null 2>&1 || {
    caddy validate --config "$CADDYFILE" --adapter caddyfile || true
    die "The generated $CADDYFILE is invalid (see above)."
  }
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
  if [ "$CLOUDFLARE" = yes ]; then
    if [ "$TLS_LINE" = "tls internal" ]; then
      echo "  Cloudflare: SSL/TLS mode \"Automatic\", \"Full\" or \"Flexible\" all work (not \"Full (strict)\"). For strict mode,"
      echo "              re-run with CF_ORIGIN_CERT=/path/cert.pem CF_ORIGIN_KEY=/path/key.pem (see README)."
    else
      echo "  Cloudflare: Origin Certificate installed; set SSL/TLS encryption mode to \"Full (strict)\"."
    fi
  fi
fi
echo "  Next:     open your bot in Telegram, press Start, then send /admin"
