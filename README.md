# AlbumsBot

A Telegram bot for sharing the albums of one or more artists. Listeners browse **artists → albums → songs** and get a single song or a whole album sent to their chat. Everything works two ways:

- **In chat**, with inline keyboard buttons.
- **In a Telegram Mini App** (web app) with covers, multi-select and search.

Admins get a panel, in chat (`/admin`) and in the Mini App (Admin tab), to see user statistics and add, edit or delete artists, albums and songs.

## Features

| | Chat (inline buttons) | Mini App |
|---|---|---|
| Browse artists → albums → songs | ✅ (paginated) | ✅ (cover grid) |
| Get one song | ✅ tap the song | ✅ ⬇️ button |
| Get a whole album | ✅ "Get all N songs" | ✅ "Get all" / main button |
| Pick several songs or albums at once | | ✅ checkboxes |
| Search | ✅ type any text or `/search` | ✅ search bar |
| Admin: statistics | ✅ `/stats` | ✅ dashboard with 14-day chart |
| Admin: add artist / album / songs | ✅ guided steps, send or forward audio files | ✅ forms, multi-file upload |
| Admin: edit / delete | ✅ 🗑 buttons while browsing | ✅ edit and delete |
| Admin: edit the /start message | ✅ ✏️ Start message | ✅ ⚙️ Settings |
| Admin: database backup | ✅ automatic + `/backup` | ✅ "Send me a backup now" |

Notes:
- Add as many artists as you like. While there is only one, the bot skips the artist list and shows that artist's albums straight away; once you add a second, users choose the artist first.
- Songs are stored on Telegram's servers (the bot keeps each file's `file_id`), so delivery is instant and the server needs no media storage. A full album is sent as groups of up to 10 audio files.
- Everything lives in one SQLite file. A compressed copy is sent to every admin as a silent message (no notification sound) every 24 hours by default (`BACKUP_INTERVAL_HOURS`), and on demand with `/backup`.
- Statistics: total, new and active users, songs delivered (via chat vs. app), full-album requests, top songs, top albums, recent users, and downloads per day.

## Stack

Python 3.11+, [aiogram 3](https://docs.aiogram.dev/) for the bot, aiohttp for the Mini App and its API, SQLite for storage. The Mini App is plain HTML/CSS/JS (no build step) and follows the user's Telegram theme. Bot and web server run in a single process.

```
albumsbot/
  main.py          entry point (bot + web server)
  config.py        settings from environment / .env
  db.py            SQLite schema, queries and statistics
  delivery.py      sends songs (single or grouped)
  keyboards.py     inline keyboards
  handlers/user.py   listener chat flows
  handlers/admin.py  admin chat flows
  web/server.py    Mini App API (user + admin) and static files
  web/auth.py      Telegram initData signature check
webapp/            the Mini App (index.html, static/app.js, static/style.css)
deploy.sh          one-line server installer
```

## 1. Create the bot

1. Talk to [@BotFather](https://t.me/BotFather), send `/newbot` and copy the **token**.
2. Find your own Telegram user id (for example with [@userinfobot](https://t.me/userinfobot)). Admins are listed by id in `ADMIN_IDS`.

## 2. Deploy with one line (Ubuntu/Debian server)

Point a domain (e.g. `music.example.com`) at your server, make sure ports 80 and 443 are open, then run:

```bash
curl -fsSL https://raw.githubusercontent.com/drkhedr/AlbumsBot/main/deploy.sh | sudo bash
```

It asks for the bot token, admin ids and domain, then installs everything: Python environment, a `systemd` service, and [Caddy](https://caddyserver.com/) for automatic HTTPS so the Mini App works. To skip the questions:

```bash
curl -fsSL https://raw.githubusercontent.com/drkhedr/AlbumsBot/main/deploy.sh | sudo BOT_TOKEN=123:abc ADMIN_IDS=111,222 DOMAIN=music.example.com bash
```

- Run the same command again to **update** (your `.env` and database are kept).
- Logs: `journalctl -u albumsbot -f` · Config: `/opt/albumsbot/.env` (then `systemctl restart albumsbot`).
- Use `DOMAIN=none` to run the chat bot only, without the Mini App.
- `BRANCH=...` installs another branch (the installer uses `main` by default).

### Behind Cloudflare (orange-cloud proxy)

The installer detects when your domain's DNS record is proxied by Cloudflare and configures Caddy for it: it serves both HTTP and HTTPS **without redirecting**, which is what caused the "too many redirects" error in Cloudflare's Flexible mode. If you installed before this fix, run the install command again to update the configuration.

It works with Cloudflare's default **Automatic** SSL/TLS mode, so you can leave that setting alone: whichever mode Cloudflare picks (Flexible or Full), the server answers on both HTTP and HTTPS without redirecting, so there's no loop. If you prefer to choose the mode yourself (dashboard → your domain → **SSL/TLS → Overview**):

| Cloudflare mode | Works? | Notes |
|---|---|---|
| **Automatic** (default) | ✅ | Cloudflare checks your server and uses Full or Flexible; both work. |
| **Full** | ✅ | Traffic to your server is encrypted with a self-signed certificate Caddy creates. Nothing else to do. |
| **Full (strict)** | ✅ with an Origin Certificate | Create one in **SSL/TLS → Origin Server → Create Certificate**, save the certificate and private key on the server, then re-run the installer with `CF_ORIGIN_CERT=/root/cert.pem CF_ORIGIN_KEY=/root/key.pem`. Without it you'll get error 526. |
| Flexible | ✅ | Traffic between Cloudflare and your server is unencrypted. |

```bash
# Full (strict) with a Cloudflare Origin Certificate:
curl -fsSL https://raw.githubusercontent.com/drkhedr/AlbumsBot/main/deploy.sh | \
  sudo CF_ORIGIN_CERT=/root/cert.pem CF_ORIGIN_KEY=/root/key.pem bash
```

Detection compares the domain's IPs with [Cloudflare's published ranges](https://www.cloudflare.com/ips/). Force it with `CLOUDFLARE=yes` or turn it off with `CLOUDFLARE=no` (for a grey-cloud, DNS-only record Caddy gets a normal Let's Encrypt certificate).

## 3. Other ways to run

### Docker

```bash
cp .env.example .env   # fill in BOT_TOKEN, ADMIN_IDS, WEBAPP_URL
docker compose up -d --build
```

The web server listens on port 8080. Put it behind any HTTPS reverse proxy (Caddy, nginx, Cloudflare Tunnel…) and set `WEBAPP_URL=https://your-domain/app/`.

### Manually

```bash
python3 -m venv .venv && . .venv/bin/activate
pip install -r requirements.txt
cp .env.example .env   # fill it in
python -m albumsbot.main
```

## Configuration (`.env`)

| Variable | Required | Description |
|---|---|---|
| `BOT_TOKEN` | yes | Token from @BotFather |
| `ADMIN_IDS` | yes | Comma-separated Telegram user ids with admin rights |
| `WEBAPP_URL` | for the Mini App | Public **HTTPS** URL of the app, ending in `/app/` |
| `HOST`, `PORT` | no | Web server address (default `0.0.0.0:8080`) |
| `DATABASE_PATH` | no | SQLite file (default `data/albums.db`) |
| `BACKUP_INTERVAL_HOURS` | no | How often the database is sent to admins silently (default `24`, `0` turns it off) |
| `STORAGE_CHAT_ID` | no | Private channel where the bot is admin; files uploaded from the web admin panel are stored there. Default: the uploading admin's own chat with the bot |
| `WEBHOOK_BASE_URL`, `WEBHOOK_SECRET` | no | Use a webhook (`{WEBHOOK_BASE_URL}/telegram/webhook`) instead of long polling |
| `DEV_MODE`, `DEV_USER_ID` | no | Local testing only: open the Mini App in a normal browser as this user. **Never enable in production.** |

## Hosting the Mini App

Telegram only opens Mini Apps over HTTPS. The bot's built-in web server serves the app at `/app/` and its API at `/api/`, so you just need HTTPS in front of it:

- The one-line installer does this for you with Caddy.
- Otherwise use any reverse proxy to `http://127.0.0.1:8080`, or a tunnel such as `cloudflared tunnel --url http://localhost:8080` while testing.

When `WEBAPP_URL` is set, the bot sets its chat **menu button** to open the app and adds **📱 Open app** buttons next to the inline keyboards. Optionally, also register the app with @BotFather (`/newapp`) to get a `t.me/yourbot/app` link; the app understands `startapp=album_ID` and `startapp=artist_ID` deep links.

Security: every API request carries Telegram's signed `initData`, which the server checks against your bot token (HMAC-SHA256, max age 24 h). Admin endpoints also check the user id against `ADMIN_IDS`.

## Using it

**Listeners:** `/start`, then tap through artists and albums. Tap a song to get it, or **Get all N songs**. Type any text to search. Or open the app.

**Admins:** `/admin` opens the panel:
1. **➕ Artist**: send the name, then a photo (or `/skip`).
2. **➕ Album**: pick the artist, send the title, year and cover (or `/skip`).
3. **➕ Songs**: pick the album, then send or forward audio files (many at once is fine). They're numbered in arrival order; the title comes from the caption, the audio's title tag, or the file name. Send `/done` when finished.
4. **📊 Statistics** or `/stats`.
5. **✏️ Start message**: send the new greeting. Bold, italic and links are kept, and `{name}` becomes the user's first name. `/reset` restores the default.
6. **🗄 Backup now** or `/backup`: get the database file right away.
7. While browsing as an admin you'll see 🗑 buttons to delete songs, albums and artists, and **➕ Add songs** on each album.

The Mini App's **Admin** tab has the same features plus editing titles, years, track numbers and covers, and multi-file upload (up to 50 MB per file, Telegram's limit for bots).

## Backups and restore

Admins receive `albums-backup-<date>.db.gz` silently in their chat with the bot (an admin must have pressed Start once). To restore one:

```bash
sudo systemctl stop albumsbot
gunzip -c albums-backup-2026-01-01_00-00.db.gz | sudo tee /opt/albumsbot/data/albums.db >/dev/null
sudo chown albumsbot:albumsbot /opt/albumsbot/data/albums.db
sudo systemctl start albumsbot
```

(With Docker, replace `./data/albums.db` and restart the container.) Songs and covers are stored on Telegram by `file_id`, so the database file is all you need.

## Development

```bash
pip install -r requirements-dev.txt
pytest
```

Tests run the real dispatcher and API against a mocked Telegram API, so they need no token or network.
