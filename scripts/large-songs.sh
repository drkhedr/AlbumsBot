#!/usr/bin/env bash
# Make songs over 20 MB playable in the web app (Cloudflare version). Run it once for the songs you have:
#
#   curl -fsSL https://raw.githubusercontent.com/drkhedr/AlbumsBot/main/scripts/large-songs.sh | sudo bash
#
# It asks for an api_id and api_hash, which you get at https://my.telegram.org (API development tools).
# The bot token and admin id come from the old installation's .env, or you're asked for them.
# The work goes on in the background: you can close the terminal, the bot reports in your chat.
set -euo pipefail

SOURCE="${SOURCE:-https://raw.githubusercontent.com/drkhedr/AlbumsBot/${BRANCH:-main}/scripts/large_songs.py}"
ENV_FILE="${ENV_FILE:-/opt/albumsbot/.env}"
LOG="${LOG:-/var/log/albumsbot-large-songs.log}"

say() { printf '\033[1;32m==>\033[0m %s\n' "$*"; }
die() { printf '\033[1;31mxx\033[0m %s\n' "$*" >&2; exit 1; }
ask() { # ask VAR "Question" [secret]
  local var="$1" ans=""
  [ -n "${!var:-}" ] && return 0
  [ -r /dev/tty ] || die "$var is required (pass it as an environment variable)."
  if [ "${3:-}" = secret ]; then read -rsp "$2: " ans </dev/tty; echo >/dev/tty
  else read -rp "$2: " ans </dev/tty; fi
  printf -v "$var" '%s' "$ans"
}
from_env() { sed -n "s/^$1=//p" "$ENV_FILE" 2>/dev/null | tail -1 | tr -d "\"'\r"; }

BOT_TOKEN="${BOT_TOKEN:-$(from_env BOT_TOKEN || true)}"
ADMIN_IDS="${ADMIN_IDS:-$(from_env ADMIN_IDS || true)}"
ask BOT_TOKEN "Bot token from @BotFather" secret
ask ADMIN_IDS "Your Telegram user id (an admin of the bot)"
ask API_ID "api_id from my.telegram.org"
ask API_HASH "api_hash from my.telegram.org" secret
[[ "$API_ID" =~ ^[0-9]+$ ]] || die "api_id must be a number."

umask 077
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
say "Preparing"
python3 -m venv "$WORK/venv" || die "Python's venv is missing. On Debian or Ubuntu: apt-get install -y python3-venv"
"$WORK/venv/bin/pip" install -q --disable-pip-version-check telethon==1.46.0 cryptg
curl -fsSL "$SOURCE" -o "$WORK/large_songs.py"

export BOT_TOKEN ADMIN_IDS API_ID API_HASH SESSION="$WORK/session"
say "Checking the login and the songs"
"$WORK/venv/bin/python" "$WORK/large_songs.py" check </dev/null

trap - EXIT
WORK="$WORK" nohup setsid bash -c '"$WORK/venv/bin/python" "$WORK/large_songs.py" run; rm -rf "$WORK"' >"$LOG" 2>&1 </dev/null &
say "Started. You can close this window; the bot shows the progress in your chat. Log: $LOG"
