# AlbumsBot

A Telegram bot for sharing the albums of one or more artists. Listeners browse **artists → albums → songs** and get a single song or a whole album sent to their chat. Everything works two ways:

- **In chat**, with inline keyboard buttons.
- **In a Telegram Mini App** (web app) with covers, multi-select and search.

Admins get a panel, in chat (`/admin`) and in the Mini App (Admin tab), to see user statistics and add, edit or delete artists, albums and songs.

## Features

| | Chat (inline buttons) | Mini App |
|---|---|---|
| Browse artists → albums → songs | ✅ (paginated) | ✅ (cover grid) |
| Play songs without leaving the app (Cloudflare version) | | ✅ ▶️ button, player bar with pause, seek and next song |
| Get one song | ✅ tap the song | ✅ ⬇️ button |
| Song videos: a link, a video file, or both (Cloudflare version) | ✅ 🎬 / ▶️ buttons under the song | ✅ 🎬 Video; YouTube plays in a pop-up |
| Get a whole album | ✅ "Get all N songs" | ✅ "Get all" / main button |
| Pick several songs or albums at once | | ✅ checkboxes |
| Protected songs (no forwarding or saving) | ✅ | ✅ |
| Share links that open the bot on a song or album | ✅ 🔗 buttons | ✅ 🔗 buttons |
| Search | ✅ type any text or `/search` | ✅ search bar |
| Donations in Telegram Stars (Cloudflare version) | ✅ `/donate` | ✅ ⭐ button |
| Admin: statistics | ✅ `/stats` | ✅ dashboard with 14-day chart |
| Admin: find, view, block and message users (Cloudflare version) | ✅ `/users` | ✅ 👥 Users |
| Admin: broadcast to all users (Cloudflare version) | ✅ `/broadcast`, any kind of message | ✅ 📣 Broadcast, text |
| Invite links: everyone has their own (Cloudflare version) | ✅ `/invite` | ✅ 👥 button |
| Admin: campaign links with results (Cloudflare version) | ✅ `/campaigns` | ✅ Campaigns and invites |
| Admin: channels people must join first (Cloudflare version) | ✅ `/channels` | ✅ ⚙️ Settings |
| Admin: add artist / album / songs | ✅ guided steps, send or forward audio files | ✅ forms, multi-file upload |
| Admin: add videos to songs (Cloudflare version) | ✅ 🎬 Videos in the album, send a link or a video | |
| Admin: edit / delete | ✅ 🗑 buttons while browsing | ✅ edit and delete |
| Arabic and English, detected automatically | ✅ `/language` to switch | ✅ ع / EN button, right-to-left layout |
| Admin: edit the /start message (per language) | ✅ ✏️ Start message EN / AR | ✅ ⚙️ Settings |
| Admin: database backup | ✅ automatic + `/backup` | ✅ "Send me a backup now" |
| Admin: restore a backup (Cloudflare version) | ✅ send the file or `/restore` | on the `/setup` page |

Notes:
- Add as many artists as you like. While there is only one, the bot skips the artist list and shows that artist's albums straight away; once you add a second, users choose the artist first.
- Songs are stored on Telegram's servers (the bot keeps each file's `file_id`), so delivery is instant and the server needs no media storage. A full album is sent as groups of up to 10 audio files.
- **Protected content:** songs are sent with Telegram's content protection, so they can't be forwarded or saved (`PROTECT_CONTENT=0` turns this off). To share, users tap **🔗 Share**, which shares a link instead: `https://t.me/<your_bot>?start=song_12` sends that song when opened, `?start=album_3` opens the album and `?start=artist_1` opens the artist. Protection stops forwarding and saving inside Telegram; it can't stop someone recording their screen or sound.
- **Playing in the app (Cloudflare version):** the Worker streams the song from Telegram through a signed link that is valid for one song and 6 hours. There is no download button, but the audio does reach the listener's device, so this protects less than a protected chat message: someone with technical skills can save it. The sound stops when the app is closed. Plays aren't counted in the statistics.
- **Song videos (Cloudflare version):** each song can have a video link and a video file. Open the album in the chat, tap **🎬 Videos**, choose the song and send a link, a video, or both. The file stays on Telegram like the songs, so its size doesn't matter, it's delivered at once and it's protected the same way. YouTube links play in a pop-up inside the app; if a video's owner doesn't allow that, the pop-up's **Open in YouTube** button still works. Other links open normally. Videos aren't counted in the statistics.
- **Languages:** every user sees the bot and the Mini App in Arabic or English, picked from their Telegram app language (Arabic for any `ar*` code, English otherwise). `/language` in the chat, or the ع / EN button next to the app's search bar, overrides it; choosing **Auto** goes back to detection. The choice is saved per user and shared by the chat and the app. The bot's command menu is translated too.
- Everything lives in one SQLite file (or a D1 database on Cloudflare). A compressed copy is sent to every admin as a silent message (no notification sound) every 24 hours by default (`BACKUP_INTERVAL_HOURS`), and on demand with `/backup`.
- **Donations (Cloudflare version):** listeners can support the bot with Telegram Stars, with preset amounts or their own (`/donate 75`, up to 10,000). Donations are voluntary and unlock nothing. `/terms` shows the terms. `/paysupport`, which Telegram requires, passes the listener's message to the admins, who can answer from the bot. Admins get a message for every donation, and **⭐ Donations** in the admin panel shows the totals, the bot's Star balance and the latest donations, with refunds. Payments are part of backups, and restoring an older backup never deletes them. Telegram asks owners of bots that take payments to turn on two-step verification.
- Statistics: total, new and active users, songs delivered (via chat vs. app), full-album requests, top songs, top albums, recent users, and downloads per day.

## Two ways to run it

| | Cloudflare Workers | Your own server |
|---|---|---|
| Needs | A free Cloudflare account | A Linux server and a domain |
| Database | D1 | SQLite file |
| Code | `src/` (TypeScript) | `albumsbot/` (Python) |
| Set up | [Run on Cloudflare](#run-on-cloudflare-no-server) | [Deploy with one line](#2-deploy-with-one-line-ubuntudebian-server) |

Both have the same main features (the table above marks what only the Cloudflare version has), share the Mini App in `webapp/`, and read each other's backup files, so you can move in either direction.

## Run on Cloudflare (no server)

Everything can be done from a phone, and it fits Cloudflare's free plan.

### 1. Create the Worker

1. In the [Cloudflare dashboard](https://dash.cloudflare.com/?to=/:account/workers-and-pages) open **Workers & Pages → Create application → GitHub** and pick this repository. Keep the name `albumsbot` and the suggested settings (no build command, deploy command `npx wrangler deploy`), then **Save and Deploy**. The database is created for you, and every later push to `main` updates the bot.
2. In the Worker's **Settings → Variables and Secrets** add two **secrets**:
   - `BOT_TOKEN`: the token from @BotFather. To keep existing songs, use the **same bot** as before: Telegram's file ids only work for the bot that received them.
   - `ADMIN_IDS`: your Telegram user id (several: separate with commas).

If the deploy fails with an authorization error about D1, give the build token **Account → D1 → Edit** (Worker **Settings → Build → API token**) and retry.

### 2. Load your old data and start the bot

Open `https://albumsbot.<your-subdomain>.workers.dev/setup` and enter the bot token.

1. **Load an old backup** (skip for a new bot): send `/backup` to the running bot, save the `albums-backup-….db.gz` file it sends, and choose it on the page. You see what's inside before anything changes.
2. **Start the bot on Cloudflare**: Telegram now sends messages to the Worker.
3. **Stop the old server**: `sudo systemctl disable --now albumsbot`. If it starts again later (for example after a reboot) it takes the bot and the app button back; the Worker checks every 10 minutes, connects the bot again and tells the admins.

To go back, press **Disconnect** on the same page first, then start the old server again.

**Who can use `/setup`:** every action needs the bot token, so a stranger who finds the page can't see or change anything. Once the bot runs on Cloudflare the page is closed too, and answers "Not found". To open it again, send `/setup` to the bot as an admin: you get a link that works for 15 minutes (the token is still needed). If the bot can't answer, add the variable `SETUP_OPEN` = `1` in the Cloudflare dashboard, and remove it afterwards.

### 3. Your own domain (optional)

Add it under the Worker's **Settings → Domains & Routes**. If the domain already points at your old server, delete that DNS record first. Then send `/setup` to the bot, open the link with the new address in place of the old one, and press **Connect again**, so that the bot's buttons use it.

### Restoring a backup later

As an admin, send the backup file to the bot, or reply to an old backup message with `/restore`. The bot shows what's in the file and asks before replacing anything. Good to know:

- The current data is sent to you as a backup first, so a restore can be undone.
- Artists, albums, songs, users and settings change together or not at all. Ids stay the same, so shared links keep working.
- Delivery statistics follow in the background. Cloudflare's free plan allows 100,000 database writes a day, so at most 20,000 statistics rows are copied per day; a long history takes a few days to show up fully in `/stats`.
- Telegram lets bots download files up to 20 MB; for bigger ones send `/setup` and upload them there. The limit there is 32 MB uncompressed.

### Playing songs over 20 MB

Telegram doesn't let bots download files over 20 MB, which includes many FLAC files. The app plays those from a second copy, stored on Telegram in pieces of 19 MB and with unchanged quality. The pieces are silent messages in your chat with the bot (or in `STORAGE_CHAT_ID`); don't delete them.

- **Songs you already have:** run this once on any Linux server. It downloads the large songs from Telegram, stores the pieces, and reports in your chat. You can run it again at any time; finished songs are skipped.

  ```bash
  curl -fsSL https://raw.githubusercontent.com/drkhedr/AlbumsBot/main/scripts/large-songs.sh | sudo bash
  ```

  It asks for an `api_id` and `api_hash`, which you create at <https://my.telegram.org> under *API development tools*.
- **Songs uploaded in the app's Admin tab:** the pieces are stored during the upload.
- **Songs sent to the bot in chat:** the bot tells you when one is over 20 MB. Run the command again, or open the album in the app, tap **🎧 Large songs** and pick the file.

Until then a large song offers to be sent to the chat instead.

### Users and broadcasts

- **Users:** `/users`, or **👥 Users** in the admin panel or the app, lists everyone who used the bot. Find someone by name, @username or id, then block or message them. Messages come from the bot; replies go to the bot as normal searches, not to you.
- **Blocking:** a blocked user can't use the bot or the app and gets no broadcasts. A song they already opened in the app can keep playing until its link expires (6 hours at most). Admins can't be blocked.
- **Broadcasts:** send `/broadcast`, then the message: text, a picture, a video, a file… You get a preview and choose everyone, or only the users who see the bot in Arabic or English. Nothing goes out before that. Audio files are protected like songs (`PROTECT_CONTENT`).
- Delivery runs in the background at up to 25 messages a second, below Telegram's limit of about 30, and reports progress and the result in your chat. **⏹ Stop** ends it early. Nobody gets a broadcast twice; if Cloudflare interrupts it at the wrong moment, one user may be skipped.
- **Placeholders:** write these in a broadcast's text or caption, and everyone gets their own details in their place: `{name}`, `{full_name}`, `{username}`, `{joined}` (the day they joined), `{songs}` (songs received), `{invited}` (people they invited) and `{invite_link}`. The preview shows your own details.

### Required channels

- Choose up to 10 channels that people must join before they can use the bot or the app: `/channels`, or **Settings → Channels people must join** in the app. With none in the list, everyone can use the bot.
- **Adding one:** tap **Choose a channel** in the chat; Telegram adds the bot to it as an admin. For a public channel where the bot is already an admin, its @username or link is enough. The bot needs to be an admin to see who has joined, and **Invite users via link** to make a link to a private channel.
- People who haven't joined see the channels with join buttons. After joining they go on to the song or album they came for, and invite and campaign links still count.
- Someone who leaves a channel is stopped the next time they tap, type, play a song or come back to the app. Telegram reports it to the bot; if a report is lost, it's noticed within a minute. Messages and songs already in their chat stay there.
- Admins don't have to join. Payments, `/paysupport`, `/terms` and `/language` always work.
- If the bot can't check a channel any more, for example because it's no longer an admin there, that channel isn't required until it's fixed, and admins get a message (once a day at most).
- The list is one of the settings in a backup, so restoring a backup also brings back its list.

### Invites and campaigns

- **Invites:** everyone has their own link (`/invite`, or 👥 in the app) and sees how many people joined with it. Admins see who invited the most people, and who invited whom. Invites earn nothing.
- **Campaigns:** make a link for each place you share the bot, such as Instagram or a poster. Each one shows how often it was opened, how many new people it brought, and how many of them got a song. It can open the welcome message or an album. The link itself never changes.
- Only people who are new to the bot count, once, for the first such link they use. Your own link doesn't count for you, and people who already used the bot don't count again.
- Both are part of backups. Restoring a backup from before this feature keeps the current links and numbers.
- People who blocked the bot, deleted their account or never pressed Start are marked 🔕 and skipped until they use the bot again.
- Blocked users are part of backups. The server version ignores that list.

### Good to know

- Settings such as `BACKUP_INTERVAL_HOURS`, `PROTECT_CONTENT`, `STORAGE_CHAT_ID` and `INIT_DATA_MAX_AGE` (see [Configuration](#configuration-env)) can be added as variables next to the secrets. `WEBAPP_URL` isn't used here: the Worker sets the bot's menu button (**الالبومات**) to its own address by itself, and corrects it within 10 minutes if anything changes it, including @BotFather. The rate limits are in `wrangler.jsonc`.
- Logs are in the dashboard under the Worker's **Logs** (observability).
- Development: `npm install`, `npm test` (runs the built Worker in Cloudflare's local runtime against a fake Telegram), `npm run typecheck`, `npm run dev`.

## Server version: stack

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
webapp/            the Mini App (index.html, static/app.js, static/admin.js for the admin panel, static/style.css), used by both versions
webapp/static/fonts/  IBM Plex Sans Arabic, the app's font (SIL Open Font License)
deploy.sh          one-line server installer
src/               the Cloudflare version (Worker, D1, Durable Objects); wrangler.jsonc configures it
```

## 1. Create the bot

1. Talk to [@BotFather](https://t.me/BotFather), send `/newbot` and copy the **token**.
2. Find your own Telegram user id (for example with [@userinfobot](https://t.me/userinfobot)). Admins are listed by id in `ADMIN_IDS`.

## 2. Deploy with one line (Ubuntu/Debian server)

Point a domain (e.g. `music.example.com`) at your server, make sure ports 80 and 443 are open, then run:

```bash
curl -fsSL https://raw.githubusercontent.com/drkhedr/AlbumsBot/main/deploy.sh | sudo bash
```

It asks for the bot token, admin ids and domain, then installs everything: Python environment, a `systemd` service, and [nginx](https://nginx.org/) with HTTPS so the Mini App works (a Let's Encrypt certificate via certbot, or the Cloudflare setup below). To skip the questions:

```bash
curl -fsSL https://raw.githubusercontent.com/drkhedr/AlbumsBot/main/deploy.sh | sudo BOT_TOKEN=123:abc ADMIN_IDS=111,222 DOMAIN=music.example.com bash
```

- Run the same command again to **update** (your `.env` and database are kept).
- Logs: `journalctl -u albumsbot -f` · Config: `/opt/albumsbot/.env` (then `systemctl restart albumsbot`).
- Use `DOMAIN=none` to run the chat bot only, without the Mini App.
- The bot listens internally on port 8080. If another program already uses it, the installer picks the next free port and updates `.env` and nginx to match (or set `PORT=...` yourself).
- `BRANCH=...` installs another branch (the installer uses `main` by default).

### Server that already runs a reverse proxy (Docker, Nginx Proxy Manager, Traefik…)

If another program already owns ports 80/443, for example a Docker container running Nginx Proxy Manager or Traefik, the installer doesn't install nginx. It sets the bot up behind your proxy and prints what to add there:

- **Forward to** `http://172.17.0.1:<PORT>` (the Docker bridge address; the bot listens there so containers can reach it, and the installer opens that port to Docker networks if `ufw` is on). For a proxy running directly on the server it's `http://127.0.0.1:<PORT>`.
- **Behind Cloudflare with "Automatic" or "Flexible" SSL, turn off "Force SSL" / HTTP→HTTPS redirect** for this host in your proxy. Cloudflare reaches your proxy over plain HTTP in Flexible mode, so a redirect there causes "too many redirects".

Force a mode with `PROXY=nginx` or `PROXY=external`.

### Behind Cloudflare (orange-cloud proxy)

The installer detects when your domain's DNS record is proxied by Cloudflare and configures nginx for it (`/etc/nginx/conf.d/albumsbot.conf`): it serves both HTTP and HTTPS **without redirecting**, so Cloudflare's Flexible mode can't loop ("too many redirects"). If you installed an earlier version that used Caddy, just run the install command again: it removes the old Caddy site, stops Caddy if it served nothing else, and sets up nginx.

If you still get "too many redirects", another nginx site on the server probably also serves your domain and redirects to HTTPS. The installer lists such files; remove your domain from them and run it again.

It works with Cloudflare's default **Automatic** SSL/TLS mode, so you can leave that setting alone: whichever mode Cloudflare picks (Flexible or Full), the server answers on both HTTP and HTTPS without redirecting, so there's no loop. If you prefer to choose the mode yourself (dashboard → your domain → **SSL/TLS → Overview**):

| Cloudflare mode | Works? | Notes |
|---|---|---|
| **Automatic** (default) | ✅ | Cloudflare checks your server and uses Full or Flexible; both work. |
| **Full** | ✅ | Traffic to your server is encrypted with a self-signed certificate the installer creates. Nothing else to do. |
| **Full (strict)** | ✅ with an Origin Certificate | Create one in **SSL/TLS → Origin Server → Create Certificate**, save the certificate and private key on the server, then re-run the installer with `CF_ORIGIN_CERT=/root/cert.pem CF_ORIGIN_KEY=/root/key.pem`. Without it you'll get error 526. |
| Flexible | ✅ | Traffic between Cloudflare and your server is unencrypted. |

```bash
# Full (strict) with a Cloudflare Origin Certificate:
curl -fsSL https://raw.githubusercontent.com/drkhedr/AlbumsBot/main/deploy.sh | \
  sudo CF_ORIGIN_CERT=/root/cert.pem CF_ORIGIN_KEY=/root/key.pem bash
```

The server also refuses connections that don't come from Cloudflare, so it can't be reached around Cloudflare (`CF_ONLY=no` turns this off). Detection compares the domain's IPs with [Cloudflare's published ranges](https://www.cloudflare.com/ips/). Force it with `CLOUDFLARE=yes` or turn it off with `CLOUDFLARE=no` (for a grey-cloud, DNS-only record the installer gets a normal Let's Encrypt certificate with certbot and redirects HTTP to HTTPS).

## 3. Other ways to run

### Docker

```bash
cp .env.example .env   # fill in BOT_TOKEN, ADMIN_IDS, WEBAPP_URL
docker compose up -d --build
```

The web server listens on port 8080 of this machine only (`127.0.0.1`; change `ports` in `docker-compose.yml` if your proxy runs elsewhere). Put it behind any HTTPS reverse proxy (nginx, Caddy, Cloudflare Tunnel…) and set `WEBAPP_URL=https://your-domain/app/`.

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
| `WEBHOOK_BASE_URL`, `WEBHOOK_SECRET` | no | Use a webhook (`{WEBHOOK_BASE_URL}/telegram/webhook`) instead of long polling. Without a secret of your own, one is made from the bot token |
| `PROTECT_CONTENT` | no | `1` (default) sends songs protected: no forwarding or saving. `0` turns it off |
| `INIT_DATA_MAX_AGE` | no | Seconds a Mini App session stays valid (default `3600`) |
| `API_RATE_PER_MINUTE`, `SEND_RATE_PER_MINUTE` | no | Per-user limits (defaults `120` and `10`) |
| `DEV_MODE`, `DEV_USER_ID` | no | Local testing only: open the Mini App in a normal browser as this user. **Never enable in production.** |

## Hosting the Mini App

Telegram only opens Mini Apps over HTTPS. The bot's built-in web server serves the app at `/app/` and its API at `/api/`, so you just need HTTPS in front of it:

- The one-line installer does this for you with nginx.
- Otherwise use any reverse proxy to `http://127.0.0.1:8080`, or a tunnel such as `cloudflared tunnel --url http://localhost:8080` while testing.

When `WEBAPP_URL` is set, the bot sets its chat **menu button** to open the app and adds **📱 Open app** buttons next to the inline keyboards. Optionally, also register the app with @BotFather (`/newapp`) to get a `t.me/yourbot/app` link; the app understands `startapp=song_ID`, `startapp=album_ID` and `startapp=artist_ID` deep links (a song link opens its album with the song highlighted).

## Security

- **Signed sessions.** Every Mini App API call carries Telegram's `initData`. The server checks its HMAC-SHA256 signature against your bot token (constant-time compare), rejects duplicate fields, malformed data and an `auth_date` in the future, and rejects sessions older than `INIT_DATA_MAX_AGE` seconds (default **3600**, one hour; it can't be turned off). When a session expires the app asks the user to close and reopen it, which gives it fresh `initData`.
- **Admins** are recognised only by the signed user id matched against `ADMIN_IDS`, for both the chat panel and the `/api/admin/*` endpoints. The chat panel only works in an admin's private chat with the bot, never in a group.
- **Rate limits** per user: `API_RATE_PER_MINUTE` (default 120) API calls and `SEND_RATE_PER_MINUTE` (default 10) song-sending requests per minute. On Cloudflare the same limits (120 and 10) also cover the chat. Listener requests are limited to 64 KB, and at most 200 songs per request.
- **Browser hardening:** a strict Content-Security-Policy (only this site's scripts plus Telegram's SDK, framing only by Telegram Web), `nosniff`, `no-referrer`, HSTS, and `no-store` caching for API responses. All text from the database is HTML-escaped before it's shown.
- **No file ids leak:** the API never returns Telegram `file_id`s to listeners. (Admins get those of large songs, for `scripts/large_songs.py`.) Telegram's file addresses contain the bot token, so audio and covers always pass through the server. Cover images are served through links signed with an HMAC, so they can't be enumerated.
- **Behind Cloudflare,** the installer only accepts connections from Cloudflare's IP ranges (`CF_ONLY=yes`), so nobody can reach the server directly over plain HTTP around Cloudflare. Telegram itself always opens the app over HTTPS. Cloudflare's Automatic mode should pick Full, because the server offers HTTPS, which encrypts the Cloudflare-to-server leg too. Pick Full or Full (strict) yourself if you want that guaranteed.
- `DEV_MODE` skips the signature check for local testing only. Never set it on a server.

## Using it

**Listeners:** `/start`, then tap through artists and albums. Tap a song to get it, or **Get all N songs**. Type any text to search. Or open the app. `/language` switches between العربية and English.

**Admins:** `/admin` opens the panel:
1. **➕ Artist**: send the name, then a photo (or `/skip`).
2. **➕ Album**: pick the artist, send the title, year and cover (or `/skip`).
3. **➕ Songs**: pick the album, then send or forward audio files (many at once is fine). They're numbered in arrival order; the title comes from the caption, the audio's title tag, or the file name. Send `/done` when finished.
4. **📊 Statistics** or `/stats`.
5. **✏️ Start message (EN)** and **✏️ Start message (AR)**: send the new greeting for English or Arabic speakers. Bold, italic and links are kept, and `{name}` becomes the user's first name. `/reset` restores the default.
6. **🗄 Backup now** or `/backup`: get the database file right away.
7. While browsing as an admin you'll see 🗑 buttons to delete songs, albums and artists, and **➕ Add songs** on each album.

The Mini App's **Admin** tab does the same and more, in five sections:

- **Overview:** songs delivered over 7, 30 or 90 days compared with the period before (drag along the chart to read each day), new people, donated Stars, the most requested songs and albums, and what needs attention, such as albums without a cover or an overdue backup. **Stars donated** opens the donations, with refunds.
- **Music:** artists and albums with their pictures. In an album, drag songs into order, tap one to edit it, or select several to move or delete them. Uploads (up to 50 MB per file, Telegram's limit for bots) show their titles for checking first, then the progress of each file, and go on while you use other parts of the app.
- **People:** find, group and sort users, see what someone received, message or block them.
- **Broadcast:** write with formatting buttons and a live preview, add a picture and a button that opens an album, test it in your own chat, then send. Past broadcasts are listed below.
- **Settings:** the welcome message in both languages, and backups.

The server version has Music and Settings, and an Overview of the last 14 days.

## Backups and restore

Admins receive `albums-backup-<date>.db.gz` silently in their chat with the bot (an admin must have pressed Start once). On Cloudflare, see [Restoring a backup later](#restoring-a-backup-later). To restore one on a server:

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
