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
#   DOMAIN       domain pointing at this server; enables HTTPS (nginx) and the Mini App.
#                Use DOMAIN=none to skip the web app.
#   REPO_URL     git repository (default: https://github.com/drkhedr/AlbumsBot.git)
#   BRANCH       git branch (default: main)
#   INSTALL_DIR  install location (default: /opt/albumsbot)
#   PORT         internal web server port (default: 8080, or the one already in .env). If it's
#                taken by another program, the next free port is used (unless you set PORT).
#   CLOUDFLARE   auto (default) | yes | no. "auto" detects a proxied (orange cloud) Cloudflare record
#                and then has nginx serve HTTP and HTTPS without redirects, which avoids
#                "too many redirects". Otherwise a Let's Encrypt certificate is requested (certbot).
#   CF_ORIGIN_CERT, CF_ORIGIN_KEY
#                paths to a Cloudflare Origin Certificate and key, for SSL/TLS mode "Full (strict)".
#                Without them a self-signed origin certificate is used: Cloudflare's "Automatic",
#                "Flexible" and "Full" modes all work.
#   PROXY        auto (default) | nginx | external. "auto" uses nginx, unless another program
#                (for example a Docker reverse proxy such as Nginx Proxy Manager or Traefik) already
#                owns ports 80/443: then the bot is set up behind that proxy and you add one proxy host.
#   CF_ONLY      yes (default) | no. Behind Cloudflare, refuse connections that don't come from
#                Cloudflare's IP ranges, so the server can't be reached directly around it.
#
# Re-running the same command updates the code and restarts the bot; your .env and database are kept.
set -euo pipefail
umask 022

REPO_URL="${REPO_URL:-https://github.com/drkhedr/AlbumsBot.git}"
BRANCH="${BRANCH:-main}"
INSTALL_DIR="${INSTALL_DIR:-/opt/albumsbot}"
PORT_GIVEN="${PORT:-}"
PORT="${PORT:-8080}"
CLOUDFLARE="${CLOUDFLARE:-auto}"
CF_ORIGIN_CERT="${CF_ORIGIN_CERT:-}"
CF_ORIGIN_KEY="${CF_ORIGIN_KEY:-}"
CF_ONLY="${CF_ONLY:-yes}"
PROXY="${PROXY:-auto}"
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

# Give the code to root, so that the service can't change what root runs on the next update.
own_code() {
  find "$INSTALL_DIR" -path "$INSTALL_DIR/data" -prune -o -path "$ENV_FILE" -prune -o ! -type l \
    -exec chown root:root {} + -exec chmod go-w,go+rX {} +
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

# Earlier versions of this installer used Caddy. Remove its AlbumsBot site, and stop Caddy if that was
# all it served, so it doesn't hold ports 80/443 (which nginx needs).
retire_caddy() {
  local cf=/etc/caddy/Caddyfile
  [ -f "$cf" ] || return 0
  grep -qE "albumsbot begin|^$DOMAIN \{" "$cf" || return 0
  say "Removing the old Caddy setup for $DOMAIN (nginx replaces it)"
  python3 - "$cf" "$DOMAIN" <<'PY'
import re, sys
path, domain = sys.argv[1], sys.argv[2]
text = open(path).read()
text = re.sub(r"\n?# albumsbot begin\n.*?# albumsbot end\n", "\n", text, flags=re.S)
text = re.sub(r"\n?^" + re.escape(domain) + r" \{\n(?:\t.*\n)*\}\n", "\n", text, flags=re.M)
# the Caddy package's placeholder site (":80 { root * /usr/share/caddy ... }") counts as nothing
text = re.sub(r"(?ms)^:80 \{[^}]*?/usr/share/caddy.*?^\}\n?", "", text)
open(path, "w").write(text.rstrip("\n") + "\n" if text.strip() else "")
PY
  if ! grep -qE '^[^#[:space:]].*\{' "$cf"; then
    systemctl disable --now -q caddy 2>/dev/null || true
    say "Stopped Caddy (it served nothing else)"
  else
    warn "Caddy still serves other sites in $cf; it must not use ports 80/443 or nginx can't start."
    systemctl reload caddy 2>/dev/null || true
  fi
}

# Another reverse proxy already owns ports 80/443 (often a Docker container): run the bot behind it.
setup_external_proxy() {
  local owners bind_ip
  owners="$(port_80_443_owners)"
  warn "Ports 80/443 already belong to: $(printf '%s' "$owners" | awk '{print $1}' | sort -u | tr '\n' ' ')"
  say "Setting the bot up behind that existing proxy instead of installing nginx"
  bind_ip=127.0.0.1
  if printf '%s' "$owners" | grep -q '^docker'; then
    # A proxy inside Docker can't reach the host's 127.0.0.1; listen on the Docker bridge address instead.
    bind_ip="$(ip -4 -o addr show docker0 2>/dev/null | awk '{print $4}' | cut -d/ -f1 | head -n 1)"
    bind_ip="${bind_ip:-172.17.0.1}"
    if command -v ufw >/dev/null && ufw status 2>/dev/null | grep -q 'Status: active'; then
      ufw allow from 172.16.0.0/12 to any port "$PORT" proto tcp comment albumsbot >/dev/null
      say "Firewall (ufw): allowed Docker containers to reach port $PORT"
    fi
  fi
  if grep -q '^HOST=' "$ENV_FILE"; then sed -i "s/^HOST=.*/HOST=$bind_ip/" "$ENV_FILE"; else echo "HOST=$bind_ip" >> "$ENV_FILE"; fi
  UPSTREAM_IP="$bind_ip"
  UPSTREAM="http://$bind_ip:$PORT"
  # Undo a half-finished nginx setup from an earlier run: it can't get the ports anyway.
  if [ -f /etc/nginx/conf.d/albumsbot.conf ]; then
    rm -f /etc/nginx/conf.d/albumsbot.conf
    systemctl is-active -q nginx || systemctl disable -q nginx 2>/dev/null || true
  fi
}

# Programs other than nginx listening on port 80 or 443 (one "name pid" per line).
port_80_443_owners() {
  ss -ltnpH '( sport = :80 or sport = :443 )' 2>/dev/null \
    | grep -o 'users:(("[^"]*",pid=[0-9]*' | sed 's/users:(("\([^"]*\)",pid=\([0-9]*\)/\1 \2/' \
    | grep -v '^nginx ' | sort -u || true
}

# (Re)start nginx; on failure explain why and stop the installer.
start_nginx() {
  local owners err i
  for i in 1 2 3 4 5; do  # give a just-stopped server (e.g. Caddy) a moment to let go of the ports
    owners="$(port_80_443_owners)"
    [ -z "$owners" ] && break
    sleep 1
  done
  if [ -n "$owners" ]; then
    warn "Ports 80/443 are used by another program, so nginx can't start:"
    printf '     %s\n' "$owners"
    die "Stop or reconfigure that program (e.g. sudo systemctl disable --now apache2), then re-run this command."
  fi
  systemctl enable -q nginx
  if ! systemctl is-active -q nginx || ! systemctl reload nginx 2>/dev/null; then
    systemctl restart nginx 2>/dev/null || true
  fi
  sleep 1
  if ! systemctl is-active -q nginx; then
    warn "nginx failed to start. Its error:"
    err="$(journalctl -u nginx -n 30 --no-pager -o cat 2>/dev/null | grep -E 'emerg|alert|crit|error' | tail -n 5)"
    printf '     %s\n' "${err:-(no log lines; see: sudo journalctl -xeu nginx)}"
    nginx -t 2>&1 | sed 's/^/     /' || true
    if printf '%s' "$err" | grep -q 'Address family not supported'; then
      warn "IPv6 is disabled on this server but an nginx site listens on [::]. Remove the 'listen [::]:...' lines"
      warn "from /etc/nginx/sites-enabled/* (for example the stock 'default' site), then re-run this command."
    fi
    die "nginx is not running."
  fi
}

# write_nginx_site cloudflare|direct|acme-only  -> /etc/nginx/conf.d/albumsbot.conf
write_nginx_site() {
  local mode="$1" v6="" access="" proxy
  [ -f /proc/net/if_inet6 ] && v6=yes
  proxy="    client_max_body_size 55m;   # admin uploads (Telegram's limit is 50 MB)
    gzip on;
    gzip_types application/json application/javascript text/css image/svg+xml;

    location / {
        proxy_pass http://127.0.0.1:$PORT;
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_read_timeout 300s;          # sending a big album can take a while
        proxy_request_buffering off;
    }"
  if [ "$mode" = cloudflare ] && [ "$CF_ONLY" = yes ]; then
    # Only Cloudflare may connect, so nobody can reach the server directly around it.
    access="    # Cloudflare IP ranges (https://www.cloudflare.com/ips/)
$(printf '    allow %s;\n' $CF_RANGES)
    deny all;
"
  fi
  {
    echo "# Written by the AlbumsBot installer (deploy.sh). Re-running it rewrites this file."
    case "$mode" in
      cloudflare)
        cat <<EOF
# Behind Cloudflare: answer both HTTP and HTTPS and never redirect, so every Cloudflare
# SSL/TLS mode (Automatic, Flexible, Full, Full (strict) with an Origin Certificate) works.
server {
    listen 80;
    listen 443 ssl;
$( [ -n "$v6" ] && printf '    listen [::]:80;\n    listen [::]:443 ssl;\n' )
    server_name $DOMAIN;

    ssl_certificate     $CERT;
    ssl_certificate_key $KEY;
    ssl_protocols       TLSv1.2 TLSv1.3;

$access
$proxy
}
EOF
        ;;
      direct)
        cat <<EOF
server {
    listen 80;
$( [ -n "$v6" ] && printf '    listen [::]:80;\n' )
    server_name $DOMAIN;
    location /.well-known/acme-challenge/ { root $ACME_ROOT; }
    location / { return 301 https://\$host\$request_uri; }
}

server {
    listen 443 ssl;
$( [ -n "$v6" ] && printf '    listen [::]:443 ssl;\n' )
    server_name $DOMAIN;

    ssl_certificate     $CERT;
    ssl_certificate_key $KEY;
    ssl_protocols       TLSv1.2 TLSv1.3;

$proxy
}
EOF
        ;;
      acme-only)
        cat <<EOF
server {
    listen 80;
$( [ -n "$v6" ] && printf '    listen [::]:80;\n' )
    server_name $DOMAIN;
    location /.well-known/acme-challenge/ { root $ACME_ROOT; }
$proxy
}
EOF
        ;;
    esac
  } > "$SITE_CONF"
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
  # Installs made by earlier versions also gave the code to the service user. Take it back first, because
  # the commands below run parts of it as root.
  own_code
  repo_git() { git -C "$INSTALL_DIR" "$@"; }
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

# The service may only write its data. It can read .env (which has the bot token), other users can't.
own_code
chown "root:$APP_USER" "$ENV_FILE"
chmod 640 "$ENV_FILE"
install -d -m 700 "$INSTALL_DIR/data"
chown -R "$APP_USER:$APP_USER" "$INSTALL_DIR/data"
DB_PATH="$(sed -n 's/^DATABASE_PATH=//p' "$ENV_FILE" | tail -n 1)"
case "$DB_PATH" in
  ""|data/*|"$INSTALL_DIR"/data/*) ;;
  *) warn "DATABASE_PATH is $DB_PATH: make sure the user $APP_USER can write in that folder." ;;
esac

PROXY_MODE=none
if [ -n "${DOMAIN:-}" ] && [ "$DOMAIN" != none ]; then
  PROXY_MODE="$PROXY"
  if [ "$PROXY_MODE" = auto ]; then
    PROXY_MODE=nginx
    [ -n "$(port_80_443_owners)" ] && PROXY_MODE=external
  fi
fi

if [ "$PROXY_MODE" = external ]; then
  setup_external_proxy
fi

if [ "$PROXY_MODE" = nginx ]; then
  say "Installing nginx"
  apt-get install -y -qq nginx openssl >/dev/null

  # Detect a Cloudflare-proxied domain (orange cloud). Behind Cloudflare the server must NOT redirect
  # HTTP to HTTPS: in "Flexible"/"Automatic" mode Cloudflare connects over HTTP, so a redirect loops forever.
  CF_RANGES="$(cf_ranges)"
  if [ -n "$CF_ORIGIN_CERT$CF_ORIGIN_KEY" ]; then CLOUDFLARE=yes; fi
  if [ "$CLOUDFLARE" = auto ]; then
    CLOUDFLARE=no
    if is_cloudflare "$DOMAIN"; then CLOUDFLARE=yes; fi
  fi

  retire_caddy

  CERT_DIR=/etc/nginx/albumsbot
  ACME_ROOT=/var/www/albumsbot-acme
  SITE_CONF=/etc/nginx/conf.d/albumsbot.conf
  install -d -m 755 "$CERT_DIR" "$ACME_ROOT"
  CERT="$CERT_DIR/$DOMAIN.pem"
  KEY="$CERT_DIR/$DOMAIN.key"
  CERT_KIND=""

  if [ -n "$CF_ORIGIN_CERT" ] || [ -n "$CF_ORIGIN_KEY" ]; then
    [ -f "$CF_ORIGIN_CERT" ] && [ -f "$CF_ORIGIN_KEY" ] || die "CF_ORIGIN_CERT / CF_ORIGIN_KEY files not found."
    install -m 644 "$CF_ORIGIN_CERT" "$CERT"
    install -m 600 "$CF_ORIGIN_KEY" "$KEY"
    echo origin > "$CERT_DIR/$DOMAIN.kind"
    CERT_KIND=origin
  elif [ -f "$CERT" ] && [ "$(cat "$CERT_DIR/$DOMAIN.kind" 2>/dev/null)" = origin ]; then
    CERT_KIND=origin  # installed on an earlier run
  fi

  if [ "$CLOUDFLARE" = no ] && [ -z "$CERT_KIND" ]; then
    # Not behind Cloudflare: get a real certificate from Let's Encrypt (renewed automatically by certbot).
    say "Getting a Let's Encrypt certificate for $DOMAIN"
    apt-get install -y -qq certbot >/dev/null
    write_nginx_site acme-only
    if nginx -t -q 2>/dev/null; then start_nginx; fi
    if certbot certonly --webroot -w "$ACME_ROOT" -d "$DOMAIN" --non-interactive --agree-tos \
         --register-unsafely-without-email --keep-until-expiring \
         --deploy-hook "systemctl reload nginx" >/dev/null 2>&1; then
      CERT="/etc/letsencrypt/live/$DOMAIN/fullchain.pem"
      KEY="/etc/letsencrypt/live/$DOMAIN/privkey.pem"
      CERT_KIND=letsencrypt
    else
      warn "Let's Encrypt failed (is DNS for $DOMAIN pointing here and port 80 open?). Using a self-signed certificate for now."
    fi
  fi

  if [ -z "$CERT_KIND" ]; then
    if ! [ -f "$CERT" ] || [ "$(cat "$CERT_DIR/$DOMAIN.kind" 2>/dev/null)" != selfsigned ]; then
      say "Creating a self-signed origin certificate for $DOMAIN"
      openssl req -x509 -nodes -newkey rsa:2048 -days 3650 -subj "/CN=$DOMAIN" \
        -addext "subjectAltName=DNS:$DOMAIN" -keyout "$KEY" -out "$CERT" 2>/dev/null
      chmod 600 "$KEY"
      echo selfsigned > "$CERT_DIR/$DOMAIN.kind"
    fi
    CERT_KIND=selfsigned
  fi

  if [ "$CLOUDFLARE" = yes ]; then
    say "Cloudflare proxy detected for $DOMAIN: serving HTTP and HTTPS with no redirect ($CERT_KIND certificate)"
    write_nginx_site cloudflare
  else
    say "Serving https://$DOMAIN ($CERT_KIND certificate); HTTP redirects to HTTPS"
    write_nginx_site direct
  fi

  # Other nginx sites for the same domain are a classic source of redirect loops: point them out.
  OTHERS="$(grep -rlE "server_name[^;]*[[:space:]]$DOMAIN([[:space:];]|$)" /etc/nginx/sites-enabled /etc/nginx/conf.d 2>/dev/null | grep -v "^$SITE_CONF$" || true)"
  if [ -n "$OTHERS" ]; then
    warn "Other nginx config also serves $DOMAIN (nginx will warn about a conflicting server name):"
    printf '     %s\n' $OTHERS
    warn "If you still see redirect loops, remove $DOMAIN from those files and re-run this command."
  fi

  nginx -t -q 2>/dev/null || { nginx -t || true; die "The nginx configuration is invalid (see above)."; }
  start_nginx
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
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=full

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
  if [ "$PROXY_MODE" = external ]; then
    echo
    echo "  ┌ Add this to the proxy that owns ports 80/443 ────────────────────────────"
    echo "  │ Domain:      $DOMAIN"
    echo "  │ Forward to:  $UPSTREAM   (scheme http)"
    echo "  │ Websockets: not needed. Max upload size: 55 MB if the proxy asks."
    echo "  │ Nginx Proxy Manager: Hosts → Proxy Hosts → Add. Scheme http, Forward Hostname/IP"
    echo "  │   ${UPSTREAM_IP}, Forward Port ${PORT}. SSL tab: request a certificate (optional)."
    echo "  │ Traefik/Caddy: route Host($DOMAIN) to $UPSTREAM."
    echo "  │ Behind Cloudflare with \"Automatic\"/\"Flexible\" SSL: turn OFF \"Force SSL\" / HTTP→HTTPS"
    echo "  │ redirects for this host in the proxy, or they loop (\"too many redirects\")."
    echo "  └──────────────────────────────────────────────────────────────────────────"
  else
    echo "  nginx:    $SITE_CONF"
  fi
  if [ "$PROXY_MODE" = nginx ] && [ "$CLOUDFLARE" = yes ]; then
    if [ "$CERT_KIND" = origin ]; then
      echo "  Cloudflare: Origin Certificate installed; every SSL/TLS mode works, including \"Full (strict)\"."
    else
      echo "  Cloudflare: SSL/TLS mode \"Automatic\", \"Flexible\" or \"Full\" all work. For \"Full (strict)\","
      echo "              re-run with CF_ORIGIN_CERT=/path/cert.pem CF_ORIGIN_KEY=/path/key.pem (see README)."
    fi
  fi
fi
echo "  Next:     open your bot in Telegram, press Start, then send /admin"
