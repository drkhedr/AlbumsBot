/** D1 storage for artists, albums, songs, users and download statistics. */
import { detect, isLang, type Lang } from "./i18n.ts";

export interface Artist { id: number; name: string; bio: string | null; photo_file_id: string | null; created_at: string; album_count?: number }
export interface Album { id: number; artist_id: number; title: string; year: number | null; cover_file_id: string | null; created_at: string; artist_name: string; song_count: number }
export interface Song { id: number; album_id: number; title: string; track_no: number; file_id: string; file_unique_id: string | null; duration: number | null; created_at: string;
  /** From song_videos: a link, and a video file stored on Telegram. */
  video_url: string | null; video_file_id: string | null; video_kind: VideoKind | null }
/** How Telegram stores a video. Each kind has its own send method, and only that one accepts its file_id. */
export type VideoKind = "video" | "document" | "animation";
export interface SongInfo extends Song { album_title: string; artist_id: number; artist_name: string; play_ext?: string | null; play_parts?: string | null }
export interface Donation { id: number; user_id: number; amount: number; charge_id: string; created_at: string; refunded_at: string | null; username?: string | null; first_name?: string | null; last_name?: string | null }
export interface UserRow {
  id: number; username: string | null; first_name: string | null; last_name: string | null; language_code: string | null; lang: string | null;
  joined_at: string; last_seen: string; blocked: number; unreachable: number;
}
/** A channel people must join. ``id`` is Telegram's chat id. */
export interface Channel { id: number; title: string; link: string }
export interface Campaign { id: number; name: string; code: string; album_id: number | null; album_title: string | null; created_at: string;
  /** Times its link was opened, new people it brought, and how many of those got a song. */
  opens: number; joined: number; listeners: number }
/** What a broadcast can fill in for one person. */
export interface Recipient { id: number; username: string | null; first_name: string | null; last_name: string | null; language_code: string | null; lang: string | null;
  joined_at: string; code: string | null; invited: number }
/** The groups an admin can list; each is a condition on USERS. */
const USER_FILTERS = {
  all: "1",
  new: "u.joined_at >= datetime('now', '-7 days')",
  active: "u.last_seen >= datetime('now', '-7 days')",
  donors: "u.id IN (SELECT user_id FROM donations WHERE refunded_at IS NULL)",
  blocked: "st.blocked = 1",
  unreachable: "st.unreachable = 1",
};
export type UserFilter = keyof typeof USER_FILTERS;
export const isUserFilter = (v: unknown): v is UserFilter => typeof v === "string" && Object.hasOwn(USER_FILTERS, v);
export type UserSort = "recent" | "songs";
/** Who gets a broadcast: everyone, or the users who see the bot in one language. */
export type Audience = "all" | Lang;
export const isAudience = (v: unknown): v is Audience => v === "all" || isLang(v);
export const userName = (u: Pick<UserRow, "id" | "first_name" | "last_name">) => [u.first_name, u.last_name].filter(Boolean).join(" ") || String(u.id);
export interface Counts { artists: number; albums: number; songs: number; users: number; downloads: number }

/** The same tables as the server version's SQLite file, so backups work in both directions. */
export const TABLES: Record<string, string> = {
  artists: `CREATE TABLE IF NOT EXISTS artists (
    id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, bio TEXT, photo_file_id TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')))`,
  albums: `CREATE TABLE IF NOT EXISTS albums (
    id INTEGER PRIMARY KEY AUTOINCREMENT, artist_id INTEGER NOT NULL REFERENCES artists(id) ON DELETE CASCADE,
    title TEXT NOT NULL, year INTEGER, cover_file_id TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')))`,
  songs: `CREATE TABLE IF NOT EXISTS songs (
    id INTEGER PRIMARY KEY AUTOINCREMENT, album_id INTEGER NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
    title TEXT NOT NULL, track_no INTEGER NOT NULL DEFAULT 0, file_id TEXT NOT NULL, file_unique_id TEXT,
    duration INTEGER, created_at TEXT NOT NULL DEFAULT (datetime('now')))`,
  // Songs over 20 MB, which bots can't download: the same file stored in pieces, so the app can play it.
  // parts is JSON: [[file_id, bytes], …]. Only used on Cloudflare, but part of backups.
  song_parts: `CREATE TABLE IF NOT EXISTS song_parts (
    song_id INTEGER PRIMARY KEY REFERENCES songs(id) ON DELETE CASCADE, ext TEXT NOT NULL, parts TEXT NOT NULL)`,
  // A song's video: a link (such as YouTube), a file stored on Telegram, or both. A table of its own, so that
  // existing databases get it without a migration. Only used on Cloudflare, but part of backups.
  song_videos: `CREATE TABLE IF NOT EXISTS song_videos (
    song_id INTEGER PRIMARY KEY REFERENCES songs(id) ON DELETE CASCADE, url TEXT, file_id TEXT, kind TEXT)`,
  users: `CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY, username TEXT, first_name TEXT, last_name TEXT, language_code TEXT,
    joined_at TEXT NOT NULL DEFAULT (datetime('now')), last_seen TEXT NOT NULL DEFAULT (datetime('now')), lang TEXT)`,
  // Only for users who are blocked by an admin (blocked), or whom the bot can't message, for example because they
  // blocked it (unreachable). Only used on Cloudflare, but part of backups.
  user_status: `CREATE TABLE IF NOT EXISTS user_status (
    user_id INTEGER PRIMARY KEY, blocked INTEGER NOT NULL DEFAULT 0, unreachable INTEGER NOT NULL DEFAULT 0)`,
  // One row per delivered song. kind = 'song' (single) or 'album' (part of "get all").
  downloads: `CREATE TABLE IF NOT EXISTS downloads (
    id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL,
    song_id INTEGER REFERENCES songs(id) ON DELETE SET NULL, album_id INTEGER REFERENCES albums(id) ON DELETE SET NULL,
    source TEXT NOT NULL, kind TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')))`,
  // Donations in Telegram Stars. charge_id is Telegram's payment id, needed for a refund. Only used on
  // Cloudflare, but part of backups.
  donations: `CREATE TABLE IF NOT EXISTS donations (
    id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, amount INTEGER NOT NULL, charge_id TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL DEFAULT (datetime('now')), refunded_at TEXT)`,
  // Everyone's own invite code, made when it's first needed. Like the next two, only used on Cloudflare, but part of backups.
  referral_codes: "CREATE TABLE IF NOT EXISTS referral_codes (user_id INTEGER PRIMARY KEY, code TEXT NOT NULL UNIQUE)",
  // Links that admins make to see where people come from. album_id: the album the link opens.
  campaigns: `CREATE TABLE IF NOT EXISTS campaigns (
    id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, code TEXT NOT NULL COLLATE NOCASE UNIQUE, album_id INTEGER,
    opens INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT (datetime('now')))`,
  // How a new person found the bot: somebody's invite link or a campaign. No row when they came by themselves.
  referrals: `CREATE TABLE IF NOT EXISTS referrals (
    user_id INTEGER PRIMARY KEY, referrer_id INTEGER, campaign_id INTEGER, created_at TEXT NOT NULL DEFAULT (datetime('now')))`,
  // Admin-editable settings (e.g. the /start message) and the last backup time.
  settings: "CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
};
export const INDEXES = [
  "CREATE INDEX IF NOT EXISTS idx_albums_artist ON albums(artist_id)",
  "CREATE INDEX IF NOT EXISTS idx_songs_album ON songs(album_id)",
  "CREATE INDEX IF NOT EXISTS idx_referrals_referrer ON referrals(referrer_id)",
  "CREATE INDEX IF NOT EXISTS idx_referrals_campaign ON referrals(campaign_id)",
];
export const DOWNLOAD_INDEXES = [
  "CREATE INDEX IF NOT EXISTS idx_downloads_created ON downloads(created_at)",
  "CREATE INDEX IF NOT EXISTS idx_downloads_song ON downloads(song_id)",
];
/** Only used on Cloudflare; not part of backups. */
const WORKER_TABLES = [
  // An admin's current step in a chat conversation (adding an album, editing the start message…).
  "CREATE TABLE IF NOT EXISTS admin_state (user_id INTEGER PRIMARY KEY, step TEXT NOT NULL, data TEXT NOT NULL)",
  // People who were in all required channels (their ids, as a list) at that time, so Telegram isn't asked on every tap.
  "CREATE TABLE IF NOT EXISTS join_checks (user_id INTEGER PRIMARY KEY, channels TEXT NOT NULL, checked_at INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
];

const SONG_COLUMNS = "s.*, v.url AS video_url, v.file_id AS video_file_id, v.kind AS video_kind";
const SONG_VIDEO = "LEFT JOIN song_videos v ON v.song_id = s.id";
const USER_COLUMNS = `u.id, u.username, u.first_name, u.last_name, u.language_code, u.lang, u.joined_at, u.last_seen,
  COALESCE(st.blocked, 0) AS blocked, COALESCE(st.unreachable, 0) AS unreachable`;
const USERS = "users u LEFT JOIN user_status st ON st.user_id = u.id";
/** The same choice as detect() in i18n.ts. */
const USER_LANG = "CASE WHEN u.lang IN ('en', 'ar') THEN u.lang WHEN lower(u.language_code) LIKE 'ar%' THEN 'ar' ELSE 'en' END";
/** People count as new for a few minutes, because some open the app before they press Start. */
const IS_NEW = "u.joined_at >= datetime('now', '-10 minutes')";
const CAMPAIGNS = `SELECT c.*, al.title AS album_title, COALESCE(r.joined, 0) AS joined, COALESCE(r.listeners, 0) AS listeners
  FROM campaigns c LEFT JOIN albums al ON al.id = c.album_id
  LEFT JOIN (SELECT campaign_id, COUNT(*) AS joined, SUM(user_id IN (SELECT user_id FROM downloads)) AS listeners
    FROM referrals WHERE campaign_id IS NOT NULL GROUP BY campaign_id) r ON r.campaign_id = c.id`;
const CAN_GET_BROADCASTS = "COALESCE(st.blocked, 0) = 0 AND COALESCE(st.unreachable, 0) = 0";

/** Setting: the channels people must join, as JSON. */
const CHANNELS_KEY = "join_channels";

let schemaReady: Promise<unknown> | null = null; // once per isolate

const ago = (days: number) => new Date(Date.now() - days * 864e5).toISOString().slice(0, 19).replace("T", " ");

export class Db {
  constructor(readonly d1: D1Database) {}

  /** Create missing tables. Costs one cheap query each time Cloudflare starts a new copy of the Worker. */
  async ready(): Promise<this> {
    schemaReady ??= this.d1.batch([...Object.values(TABLES), ...INDEXES, ...DOWNLOAD_INDEXES, ...WORKER_TABLES]
      .map((sql) => this.d1.prepare(sql)));
    try {
      await schemaReady;
    } catch (e) {
      schemaReady = null;
      throw e;
    }
    return this;
  }

  private async all<R>(sql: string, ...params: unknown[]): Promise<R[]> {
    return (await this.d1.prepare(sql).bind(...params).all<R>()).results;
  }
  private one<R>(sql: string, ...params: unknown[]): Promise<R | null> {
    return this.d1.prepare(sql).bind(...params).first<R>();
  }
  private run(sql: string, ...params: unknown[]): Promise<D1Result> {
    return this.d1.prepare(sql).bind(...params).run();
  }
  private async insert(sql: string, ...params: unknown[]): Promise<number> {
    return (await this.one<{ id: number }>(`${sql} RETURNING id`, ...params))!.id;
  }

  // ---- settings and state ------------------------------------------------------
  private async getValue(table: "settings" | "state", key: string): Promise<string | null> {
    return (await this.one<{ value: string }>(`SELECT value FROM ${table} WHERE key = ?`, key))?.value ?? null;
  }
  private async setValue(table: "settings" | "state", key: string, value: string | null): Promise<void> {
    if (value === null) await this.run(`DELETE FROM ${table} WHERE key = ?`, key);
    else await this.run(`INSERT INTO ${table} (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, key, value);
  }
  getSetting(key: string) { return this.getValue("settings", key); }
  setSetting(key: string, value: string | null) { return this.setValue("settings", key, value); }
  getState(key: string) { return this.getValue("state", key); }
  setState(key: string, value: string | null) { return this.setValue("state", key, value); }

  async getStep(userId: number): Promise<{ step: string; data: Record<string, any> } | null> {
    const row = await this.one<{ step: string; data: string }>("SELECT step, data FROM admin_state WHERE user_id = ?", userId);
    return row && { step: row.step, data: JSON.parse(row.data) };
  }
  async setStep(userId: number, step: string, data: Record<string, unknown> = {}): Promise<void> {
    await this.run(`INSERT INTO admin_state (user_id, step, data) VALUES (?, ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET step = excluded.step, data = excluded.data`, userId, step, JSON.stringify(data));
  }
  async clearStep(userId: number): Promise<void> {
    await this.run("DELETE FROM admin_state WHERE user_id = ?", userId);
  }
  /** Read and clear a step in one go, so a double tap can't run it twice. */
  async takeStep(userId: number, step: string): Promise<Record<string, any> | null> {
    const row = await this.one<{ data: string }>("DELETE FROM admin_state WHERE user_id = ? AND step = ? RETURNING data", userId, step);
    return row && JSON.parse(row.data);
  }

  // ---- required channels -----------------------------------------------------------
  async listChannels(): Promise<Channel[]> { return JSON.parse((await this.getSetting(CHANNELS_KEY)) ?? "[]"); }
  setChannels(channels: Channel[]): Promise<void> { return this.setSetting(CHANNELS_KEY, channels.length ? JSON.stringify(channels) : null); }
  /** The required channels, and for which ones this person last passed the check. */
  async joinState(userId: number): Promise<{ channels: Channel[]; passed: string | null; passed_at: number | null }> {
    const row = await this.one<{ channels: string | null; passed: string | null; passed_at: number | null }>(
      `SELECT (SELECT value FROM settings WHERE key = ?2) AS channels, j.channels AS passed, j.checked_at AS passed_at
       FROM (SELECT 1) LEFT JOIN join_checks j ON j.user_id = ?1`, userId, CHANNELS_KEY);
    return { channels: JSON.parse(row?.channels ?? "[]"), passed: row?.passed ?? null, passed_at: row?.passed_at ?? null };
  }
  async clearJoinPassed(userId: number): Promise<void> {
    await this.run("DELETE FROM join_checks WHERE user_id = ?", userId);
  }
  async setJoinPassed(userId: number, channels: string, at: number): Promise<void> {
    await this.run(`INSERT INTO join_checks (user_id, channels, checked_at) VALUES (?, ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET channels = excluded.channels, checked_at = excluded.checked_at`, userId, channels, at);
  }

  // ---- users ---------------------------------------------------------------------
  /** Record a visit; returns the user's saved language and whether an admin blocked them. */
  async touchUser(u: { id: number; username?: string; first_name?: string; last_name?: string; language_code?: string }): Promise<{ lang: string | null; blocked: boolean }> {
    const row = await this.one<{ lang: string | null; blocked: number | null; unreachable: number | null }>(
      `INSERT INTO users (id, username, first_name, last_name, language_code) VALUES (?1, ?2, ?3, ?4, ?5)
       ON CONFLICT(id) DO UPDATE SET username = excluded.username, first_name = excluded.first_name,
         last_name = excluded.last_name, language_code = excluded.language_code, last_seen = datetime('now')
       RETURNING lang, (SELECT blocked FROM user_status WHERE user_id = ?1) AS blocked,
         (SELECT unreachable FROM user_status WHERE user_id = ?1) AS unreachable`, u.id, u.username ?? null, u.first_name ?? null, u.last_name ?? null, u.language_code ?? null);
    // They're back, so broadcasts can try them again.
    if (row?.unreachable) await this.run("UPDATE user_status SET unreachable = 0 WHERE user_id = ?", u.id);
    return { lang: row?.lang ?? null, blocked: !!row?.blocked };
  }
  async userLang(userId: number): Promise<Lang> {
    const u = await this.one<{ language_code: string | null; lang: string | null }>("SELECT language_code, lang FROM users WHERE id = ?", userId);
    return detect(u?.language_code, u?.lang);
  }
  async setUserLang(userId: number, lang: string | null): Promise<void> {
    await this.run("UPDATE users SET lang = ? WHERE id = ?", lang, userId);
  }

  /** Users, latest visitors (or those who got the most songs) first. ``q`` finds part of a name or username, or an exact id. */
  listUsers({ q = "", filter = "all", sort = "recent", limit, offset = 0 }: { q?: string; filter?: UserFilter; sort?: UserSort; limit: number; offset?: number }): Promise<(UserRow & { downloads?: number })[]> {
    const bySongs = sort === "songs";
    return this.all(`SELECT ${USER_COLUMNS}${bySongs ? ", COALESCE(d.n, 0) AS downloads" : ""} FROM ${USERS}
      ${bySongs ? "LEFT JOIN (SELECT user_id, COUNT(*) AS n FROM downloads GROUP BY user_id) d ON d.user_id = u.id" : ""}
      WHERE (?1 = '' OR instr(lower(COALESCE(u.first_name, '') || ' ' || COALESCE(u.last_name, '')), lower(?1))
          OR instr(lower(COALESCE(u.username, '')), lower(?1)) OR CAST(u.id AS TEXT) = ?1)
        AND ${USER_FILTERS[filter]}
      ORDER BY ${bySongs ? "downloads DESC, " : ""}u.last_seen DESC, u.id LIMIT ?2 OFFSET ?3`, q.trim().replace(/^@/, ""), limit, offset);
  }
  /** The last songs a user got. Whole albums count as one entry. */
  userActivity(id: number, limit: number): Promise<{ kind: string; title: string | null; songs: number; at: string }[]> {
    return this.all(`SELECT d.kind, CASE WHEN d.kind = 'album' THEN al.title ELSE s.title END AS title, COUNT(*) AS songs, d.created_at AS at
      FROM (SELECT * FROM downloads WHERE user_id = ?1 ORDER BY id DESC LIMIT 400) d
      LEFT JOIN songs s ON s.id = d.song_id LEFT JOIN albums al ON al.id = d.album_id
      GROUP BY d.created_at, d.kind, CASE WHEN d.kind = 'album' THEN d.album_id ELSE d.id END ORDER BY MAX(d.id) DESC LIMIT ?2`, id, limit);
  }
  getUser(id: number): Promise<(UserRow & { downloads: number }) | null> {
    return this.one(`SELECT ${USER_COLUMNS}, (SELECT COUNT(*) FROM downloads WHERE user_id = u.id) AS downloads FROM ${USERS} WHERE u.id = ?`, id);
  }
  async isBlocked(id: number): Promise<boolean> {
    return !!(await this.one("SELECT 1 FROM user_status WHERE user_id = ? AND blocked = 1", id));
  }
  async setBlocked(id: number, blocked: boolean): Promise<void> {
    await this.run("INSERT INTO user_status (user_id, blocked) VALUES (?, ?) ON CONFLICT(user_id) DO UPDATE SET blocked = excluded.blocked", id, Number(blocked));
  }
  async markUnreachable(ids: number[]): Promise<void> {
    await this.run(`INSERT INTO user_status (user_id, unreachable) SELECT value, 1 FROM json_each(?) WHERE true
      ON CONFLICT(user_id) DO UPDATE SET unreachable = 1`, JSON.stringify(ids));
  }

  // ---- broadcasts ----------------------------------------------------------------
  /** How many users a broadcast by this admin reaches (the admin has already seen it). */
  async audienceCounts(adminId: number): Promise<Record<Audience, number>> {
    const row = await this.one<{ total: number; ar: number }>(`SELECT COUNT(*) AS total, COALESCE(SUM(${USER_LANG} = 'ar'), 0) AS ar
      FROM ${USERS} WHERE u.id <> ? AND ${CAN_GET_BROADCASTS}`, adminId);
    return { all: row!.total, ar: row!.ar, en: row!.total - row!.ar };
  }
  /** The next users to message, by id. People who joined after the broadcast started are left out. */
  async audiencePage(audience: Audience, adminId: number, startedAt: string, afterId: number, limit: number): Promise<number[]> {
    return (await this.all<{ id: number }>(`SELECT u.id FROM ${USERS} WHERE u.id > ?1 AND u.id <> ?2 AND u.joined_at <= ?3
      AND ${CAN_GET_BROADCASTS} AND (?4 = 'all' OR ${USER_LANG} = ?4) ORDER BY u.id LIMIT ?5`, afterId, adminId, startedAt, audience, limit)).map((r) => r.id);
  }

  /** The details that placeholders need. ``codes``: also give those people an invite code who have none yet. */
  async recipients(ids: number[], codes: boolean): Promise<Recipient[]> {
    const list = JSON.stringify(ids);
    if (codes) await this.makeCodes(list);
    return this.all(`SELECT u.id, u.username, u.first_name, u.last_name, u.language_code, u.lang, u.joined_at, c.code,
      (SELECT COUNT(*) FROM referrals WHERE referrer_id = u.id) AS invited
      FROM users u LEFT JOIN referral_codes c ON c.user_id = u.id WHERE u.id IN (SELECT value FROM json_each(?))`, list);
  }
  /** How many songs each person got (or only one person). Reads all of downloads, so not something to do per message. */
  async songCounts(userId: number | null = null): Promise<Record<number, number>> {
    const rows = await this.all<{ id: number; n: number }>("SELECT user_id AS id, COUNT(*) AS n FROM downloads WHERE ?1 IS NULL OR user_id = ?1 GROUP BY user_id", userId);
    return Object.fromEntries(rows.map((r) => [r.id, r.n]));
  }

  // ---- invites and campaigns -------------------------------------------------------
  private async makeCodes(ids: string): Promise<void> {
    await this.run(`INSERT INTO referral_codes (user_id, code) SELECT value, lower(hex(randomblob(5))) FROM json_each(?1)
      WHERE value NOT IN (SELECT user_id FROM referral_codes) ON CONFLICT DO NOTHING`, ids);
  }
  /** A user's invite code, and how many people joined with it. */
  async inviteOf(userId: number): Promise<{ code: string | null; invited: number }> {
    const [me] = await this.recipients([userId], true);
    return { code: me?.code ?? null, invited: me?.invited ?? 0 };
  }
  /** Remember who invited a new person. People who already know the bot don't count, and two people can't invite each other. */
  async addReferral(userId: number, code: string): Promise<void> {
    await this.run(`INSERT INTO referrals (user_id, referrer_id) SELECT u.id, r.id FROM users u
      JOIN referral_codes c ON c.code = ?2 JOIN users r ON r.id = c.user_id LEFT JOIN user_status st ON st.user_id = r.id
      WHERE u.id = ?1 AND ${IS_NEW} AND r.id <> u.id AND r.joined_at <= u.joined_at AND COALESCE(st.blocked, 0) = 0
        AND NOT EXISTS (SELECT 1 FROM referrals WHERE user_id = r.id AND referrer_id = u.id)
      ON CONFLICT(user_id) DO NOTHING`, userId, code.toLowerCase());
  }
  /** Count a visit through a campaign's link. Returns the campaign, or null when it doesn't exist (any more). */
  async visitCampaign(userId: number, code: string): Promise<{ id: number; album_id: number | null } | null> {
    const c = await this.one<{ id: number; album_id: number | null }>("UPDATE campaigns SET opens = opens + 1 WHERE code = ? RETURNING id, album_id", code);
    if (c) {
      await this.run(`INSERT INTO referrals (user_id, campaign_id) SELECT u.id, ?2 FROM users u WHERE u.id = ?1 AND ${IS_NEW}
        ON CONFLICT(user_id) DO NOTHING`, userId, c.id);
    }
    return c;
  }
  listCampaigns(): Promise<Campaign[]> { return this.all(`${CAMPAIGNS} ORDER BY c.id DESC`); }
  getCampaign(id: number): Promise<Campaign | null> { return this.one(`${CAMPAIGNS} WHERE c.id = ?`, id); }
  /** Returns null when the code is taken. */
  async addCampaign(name: string, code: string, albumId: number | null): Promise<number | null> {
    return (await this.one<{ id: number }>("INSERT INTO campaigns (name, code, album_id) VALUES (?, ?, ?) ON CONFLICT(code) DO NOTHING RETURNING id",
      name, code, albumId))?.id ?? null;
  }
  async removeCampaign(id: number): Promise<void> {
    await this.d1.batch(["DELETE FROM referrals WHERE campaign_id = ?", "DELETE FROM campaigns WHERE id = ?"].map((sql) => this.d1.prepare(sql).bind(id)));
  }
  topInviters(limit: number): Promise<{ id: number; first_name: string | null; last_name: string | null; username: string | null; invited: number }[]> {
    return this.all(`SELECT r.referrer_id AS id, u.first_name, u.last_name, u.username, r.invited
      FROM (SELECT referrer_id, COUNT(*) AS invited FROM referrals WHERE referrer_id IS NOT NULL GROUP BY referrer_id ORDER BY invited DESC, referrer_id LIMIT ?) r
      LEFT JOIN users u ON u.id = r.referrer_id ORDER BY r.invited DESC, r.referrer_id`, limit);
  }
  /** How a user found the bot, and how many people they invited. */
  async origin(userId: number): Promise<{ invited: number; campaign_id: number | null; campaign: string | null; referrer_id: number | null; first_name: string | null; last_name: string | null }> {
    return (await this.one(`SELECT (SELECT COUNT(*) FROM referrals WHERE referrer_id = ?1) AS invited, r.campaign_id, c.name AS campaign, r.referrer_id, u.first_name, u.last_name
      FROM (SELECT 1) LEFT JOIN referrals r ON r.user_id = ?1 LEFT JOIN campaigns c ON c.id = r.campaign_id LEFT JOIN users u ON u.id = r.referrer_id`, userId))!;
  }

  // ---- artists -------------------------------------------------------------------
  listArtists(): Promise<Artist[]> {
    return this.all(`SELECT a.*, (SELECT COUNT(*) FROM albums al WHERE al.artist_id = a.id) AS album_count
      FROM artists a ORDER BY a.name COLLATE NOCASE`);
  }
  getArtist(id: number): Promise<Artist | null> { return this.one("SELECT * FROM artists WHERE id = ?", id); }
  addArtist(name: string, bio: string | null = null, photo: string | null = null): Promise<number> {
    return this.insert("INSERT INTO artists (name, bio, photo_file_id) VALUES (?, ?, ?)", name.trim(), bio, photo);
  }

  // ---- albums ----------------------------------------------------------------------
  listAlbums(artistId: number): Promise<Album[]> {
    return this.all(`SELECT al.*, (SELECT COUNT(*) FROM songs s WHERE s.album_id = al.id) AS song_count
      FROM albums al WHERE al.artist_id = ? ORDER BY al.year IS NULL, al.year DESC, al.title COLLATE NOCASE`, artistId);
  }
  getAlbum(id: number): Promise<Album | null> {
    return this.one(`SELECT al.*, ar.name AS artist_name FROM albums al JOIN artists ar ON ar.id = al.artist_id WHERE al.id = ?`, id);
  }
  addAlbum(artistId: number, title: string, year: number | null = null, cover: string | null = null): Promise<number> {
    return this.insert("INSERT INTO albums (artist_id, title, year, cover_file_id) VALUES (?, ?, ?, ?)", artistId, title.trim(), year, cover);
  }

  // ---- songs -----------------------------------------------------------------------
  listSongs(albumId: number): Promise<Song[]> {
    return this.all(`SELECT ${SONG_COLUMNS} FROM songs s ${SONG_VIDEO} WHERE s.album_id = ? ORDER BY s.track_no, s.id`, albumId);
  }
  getSong(id: number): Promise<SongInfo | null> {
    return this.one(`SELECT ${SONG_COLUMNS}, al.title AS album_title, al.artist_id, ar.name AS artist_name, p.ext AS play_ext, p.parts AS play_parts
      FROM songs s JOIN albums al ON al.id = s.album_id JOIN artists ar ON ar.id = al.artist_id
      LEFT JOIN song_parts p ON p.song_id = s.id ${SONG_VIDEO} WHERE s.id = ?`, id);
  }
  getSongs(ids: number[]): Promise<Song[]> {
    return this.all(`SELECT ${SONG_COLUMNS} FROM songs s ${SONG_VIDEO} WHERE s.id IN (SELECT value FROM json_each(?)) ORDER BY s.album_id, s.track_no, s.id`, JSON.stringify(ids));
  }
  /** All songs of several albums, album by album in the given order. */
  getAlbumSongs(albumIds: number[]): Promise<Song[]> {
    return this.all(`SELECT ${SONG_COLUMNS} FROM json_each(?) j JOIN songs s ON s.album_id = j.value ${SONG_VIDEO} ORDER BY j.key, s.track_no, s.id`,
      JSON.stringify([...new Set(albumIds)]));
  }
  async countSongs(albumId: number): Promise<number> {
    return (await this.one<{ n: number }>("SELECT COUNT(*) AS n FROM songs WHERE album_id = ?", albumId))!.n;
  }
  /** Add a song; without trackNo it goes last. The number is picked inside the INSERT, so songs added
      at the same moment get distinct numbers. */
  addSong(albumId: number, title: string, file: { file_id: string; file_unique_id?: string; duration?: number }, trackNo: number | null = null): Promise<{ id: number; track_no: number }> {
    return this.one<{ id: number; track_no: number }>(
      `INSERT INTO songs (album_id, title, track_no, file_id, file_unique_id, duration)
       SELECT ?1, ?2, COALESCE(?3, (SELECT COALESCE(MAX(track_no), 0) + 1 FROM songs WHERE album_id = ?1)), ?4, ?5, ?6
       RETURNING id, track_no`,
      albumId, title.trim(), trackNo, file.file_id, file.file_unique_id ?? null, file.duration ?? null) as Promise<{ id: number; track_no: number }>;
  }

  /** An album's songs with how often each was delivered. */
  albumSongs(albumId: number): Promise<(Song & { downloads: number })[]> {
    return this.all(`SELECT ${SONG_COLUMNS}, (SELECT COUNT(*) FROM downloads WHERE song_id = s.id) AS downloads
      FROM songs s ${SONG_VIDEO} WHERE s.album_id = ? ORDER BY s.track_no, s.id`, albumId);
  }
  /** Number the album's songs 1, 2, 3… in the given order. Returns false when ``ids`` isn't exactly the album's songs. */
  async orderSongs(albumId: number, ids: number[]): Promise<boolean> {
    const list = JSON.stringify(ids);
    const now = await this.one<{ n: number; known: number }>(`SELECT COUNT(*) AS n, COALESCE(SUM(id IN (SELECT value FROM json_each(?2))), 0) AS known
      FROM songs WHERE album_id = ?1`, albumId, list);
    if (new Set(ids).size !== ids.length || now!.n !== ids.length || now!.known !== ids.length) return false;
    // Rows that keep their number aren't written: the free plan counts row writes.
    await this.run(`UPDATE songs SET track_no = j.key + 1 FROM json_each(?2) j
      WHERE songs.id = j.value AND songs.album_id = ?1 AND songs.track_no <> j.key + 1`, albumId, list);
    return true;
  }
  /** Move songs to the end of another album, in the given order. Returns how many moved. */
  async moveSongs(ids: number[], albumId: number): Promise<number> {
    const last = (await this.one<{ n: number }>("SELECT COALESCE(MAX(track_no), 0) AS n FROM songs WHERE album_id = ?", albumId))!.n;
    return (await this.run(`UPDATE songs SET album_id = ?1, track_no = ?2 + j.key + 1 FROM json_each(?3) j
      WHERE songs.id = j.value AND songs.album_id <> ?1`, albumId, last, JSON.stringify(ids))).meta.changes;
  }
  async removeSongs(ids: number[]): Promise<void> {
    await this.run("DELETE FROM songs WHERE id IN (SELECT value FROM json_each(?))", JSON.stringify(ids));
  }

  /** Songs without stored pieces, a page at a time. */
  songsWithoutParts(afterId: number, limit: number): Promise<Pick<Song, "id" | "album_id" | "title" | "file_id">[]> {
    return this.all("SELECT * FROM songs s WHERE id > ? AND NOT EXISTS (SELECT 1 FROM song_parts WHERE song_id = s.id) ORDER BY id LIMIT ?", afterId, limit);
  }
  async setPlayParts(songId: number, ext: string, parts: string): Promise<void> {
    await this.run(`INSERT INTO song_parts (song_id, ext, parts) VALUES (?, ?, ?)
      ON CONFLICT(song_id) DO UPDATE SET ext = excluded.ext, parts = excluded.parts`, songId, ext, parts);
  }

  /** Set or remove (null) a song's video link; the video file stays as it is. */
  setVideoLink(songId: number, url: string | null): Promise<void> { return this.setVideo(songId, { url }); }
  /** Set or remove (null) a song's video file; the link stays as it is. */
  setVideoFile(songId: number, file: { file_id: string; kind: VideoKind } | null): Promise<void> {
    return this.setVideo(songId, file ?? { file_id: null, kind: null });
  }
  private async setVideo(songId: number, fields: Record<string, string | null>): Promise<void> {
    const keys = Object.keys(fields);
    await this.d1.batch([
      this.d1.prepare(`INSERT INTO song_videos (song_id, ${keys.join(", ")}) SELECT id, ${keys.map(() => "?").join(", ")} FROM songs WHERE id = ?
        ON CONFLICT(song_id) DO UPDATE SET ${keys.map((k) => `${k} = excluded.${k}`).join(", ")}`).bind(...Object.values(fields), songId),
      this.d1.prepare("DELETE FROM song_videos WHERE song_id = ? AND url IS NULL AND file_id IS NULL").bind(songId),
    ]);
  }

  /** ``fields`` keys must come from code, never from a request. */
  async update(table: "artists" | "albums" | "songs" | "campaigns", id: number, fields: Record<string, unknown>): Promise<void> {
    const keys = Object.keys(fields);
    if (keys.length) await this.run(`UPDATE ${table} SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE id = ?`, ...Object.values(fields), id);
  }
  async remove(table: "artists" | "albums" | "songs", id: number): Promise<void> {
    await this.run(`DELETE FROM ${table} WHERE id = ?`, id);
  }

  // ---- search ------------------------------------------------------------------------
  /** instr() instead of LIKE because D1 limits LIKE patterns to 50 bytes (about 24 Arabic letters). */
  async search(query: string, limit = 20): Promise<{ artists: Artist[]; albums: Album[]; songs: SongInfo[] }> {
    const q = query.trim();
    const [artists, albums, songs] = await this.d1.batch([
      this.d1.prepare("SELECT * FROM artists WHERE instr(lower(name), lower(?)) ORDER BY name LIMIT ?").bind(q, limit),
      this.d1.prepare(`SELECT al.*, ar.name AS artist_name FROM albums al JOIN artists ar ON ar.id = al.artist_id
        WHERE instr(lower(al.title), lower(?)) ORDER BY al.title LIMIT ?`).bind(q, limit),
      this.d1.prepare(`SELECT ${SONG_COLUMNS}, al.title AS album_title, ar.name AS artist_name FROM songs s ${SONG_VIDEO}
        JOIN albums al ON al.id = s.album_id JOIN artists ar ON ar.id = al.artist_id
        WHERE instr(lower(s.title), lower(?)) ORDER BY s.title LIMIT ?`).bind(q, limit),
    ]);
    return { artists: artists.results as Artist[], albums: albums.results as Album[], songs: songs.results as SongInfo[] };
  }

  // ---- donations ---------------------------------------------------------------------
  /** Record a payment. Returns false if it's already there, since Telegram can deliver an update twice. */
  async addDonation(userId: number, amount: number, chargeId: string, at: number): Promise<boolean> {
    const r = await this.run(`INSERT INTO donations (user_id, amount, charge_id, created_at) VALUES (?, ?, ?, datetime(?, 'unixepoch'))
      ON CONFLICT(charge_id) DO NOTHING`, userId, amount, chargeId, at);
    return r.meta.changes > 0;
  }
  async markRefunded(chargeId: string): Promise<void> {
    await this.run("UPDATE donations SET refunded_at = datetime('now') WHERE charge_id = ? AND refunded_at IS NULL", chargeId);
  }
  getDonation(id: number): Promise<Donation | null> {
    return this.one(`SELECT d.*, u.username, u.first_name, u.last_name FROM donations d LEFT JOIN users u ON u.id = d.user_id WHERE d.id = ?`, id);
  }
  listDonations(limit: number, offset: number): Promise<Donation[]> {
    return this.all(`SELECT d.*, u.username, u.first_name, u.last_name FROM donations d LEFT JOIN users u ON u.id = d.user_id
      ORDER BY d.id DESC LIMIT ? OFFSET ?`, limit, offset);
  }
  userDonations(userId: number, limit: number): Promise<Donation[]> {
    return this.all("SELECT * FROM donations WHERE user_id = ? ORDER BY id DESC LIMIT ?", userId, limit);
  }
  /** Refunded donations don't count. */
  async donationTotals(): Promise<{ total: number; count: number; donors: number; last_30d: number }> {
    return (await this.one(`SELECT COALESCE(SUM(amount), 0) AS total, COUNT(*) AS count, COUNT(DISTINCT user_id) AS donors,
      COALESCE(SUM(CASE WHEN created_at >= ? THEN amount END), 0) AS last_30d FROM donations WHERE refunded_at IS NULL`, ago(30)))!;
  }

  // ---- stats -------------------------------------------------------------------------
  /**
   * The Mini App's overview of the last ``days`` days, the current one included, next to the same stretch of
   * time before it. ``tz`` is the admin's offset from UTC in minutes, so a day starts at their midnight.
   */
  async overview(days: number, tz: number) {
    const at = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");
    const [now, day, shift] = [Date.now(), 864e5, tz * 60_000];
    const start = Math.floor((now + shift) / day) * day - shift - (days - 1) * day;
    // Compared up to the same time of day: a day that has just begun shouldn't look like a drop.
    const [since, before, until] = [at(start), at(start - days * day), at(now - days * day)];
    const p = (sql: string, ...params: unknown[]) => this.d1.prepare(sql).bind(...params);
    const [catalog, downloads, users, stars, daily, songs, albums, noCover, empty, origins] = (await this.d1.batch<any>([
      p("SELECT (SELECT COUNT(*) FROM artists) AS artists, (SELECT COUNT(*) FROM albums) AS albums, (SELECT COUNT(*) FROM songs) AS songs"),
      p(`SELECT COALESCE(SUM(created_at >= ?1), 0) AS now, COALESCE(SUM(created_at < ?2), 0) AS before,
          COUNT(DISTINCT CASE WHEN created_at >= ?1 THEN user_id END) AS people, COUNT(DISTINCT CASE WHEN created_at < ?2 THEN user_id END) AS people_before
          FROM downloads WHERE created_at >= ?3`, since, until, before),
      p(`SELECT COUNT(*) AS total, COALESCE(SUM(joined_at >= ?1), 0) AS now, COALESCE(SUM(joined_at >= ?3 AND joined_at < ?2), 0) AS before FROM users`, since, until, before),
      p(`SELECT COALESCE(SUM(CASE WHEN created_at >= ?1 THEN amount END), 0) AS now, COALESCE(SUM(CASE WHEN created_at < ?2 THEN amount END), 0) AS before
          FROM donations WHERE refunded_at IS NULL AND created_at >= ?3`, since, until, before),
      p(`SELECT date(created_at, ?2) AS day, COUNT(*) AS downloads, COUNT(DISTINCT user_id) AS people
          FROM downloads WHERE created_at >= ?1 GROUP BY day ORDER BY day`, since, `${tz} minutes`),
      p(`SELECT s.id, s.title, s.album_id, al.title AS album_title, d.n AS downloads
          FROM (SELECT song_id, COUNT(*) AS n FROM downloads WHERE song_id IS NOT NULL AND created_at >= ? GROUP BY song_id ORDER BY n DESC LIMIT 10) d
          JOIN songs s ON s.id = d.song_id JOIN albums al ON al.id = s.album_id ORDER BY d.n DESC, s.id`, since),
      p(`SELECT al.id, al.title, ar.name AS artist_name, d.n AS downloads
          FROM (SELECT album_id, COUNT(*) AS n FROM downloads WHERE album_id IS NOT NULL AND created_at >= ? GROUP BY album_id ORDER BY n DESC LIMIT 10) d
          JOIN albums al ON al.id = d.album_id JOIN artists ar ON ar.id = al.artist_id ORDER BY d.n DESC, al.id`, since),
      p(`SELECT al.id, al.title, ar.name AS artist_name FROM albums al JOIN artists ar ON ar.id = al.artist_id
          WHERE al.cover_file_id IS NULL ORDER BY al.id DESC LIMIT 100`),
      p(`SELECT al.id, al.title, ar.name AS artist_name FROM albums al JOIN artists ar ON ar.id = al.artist_id
          WHERE NOT EXISTS (SELECT 1 FROM songs WHERE album_id = al.id) ORDER BY al.id DESC LIMIT 100`),
      p("SELECT COUNT(campaign_id) AS campaigns, COUNT(referrer_id) AS invites FROM referrals WHERE created_at >= ?", since),
    ])).map((r) => r.results);
    return {
      days, catalog: catalog[0], downloads: downloads[0], users: users[0], stars: stars[0], daily,
      top_songs: songs, top_albums: albums, attention: { no_cover: noCover, empty }, origins: origins[0],
    };
  }

  /** Log delivered songs in one statement, so songs of one request share the same timestamp. */
  async logDownloads(userId: number, songs: { id: number; album_id: number }[], source: string, kind: string): Promise<void> {
    if (!songs.length) return;
    await this.run(`INSERT INTO downloads (user_id, song_id, album_id, source, kind)
      SELECT ?1, (SELECT id FROM songs WHERE id = json_extract(value, '$[0]')),
             (SELECT id FROM albums WHERE id = json_extract(value, '$[1]')), ?2, ?3 FROM json_each(?4)`,
      userId, source, kind, JSON.stringify(songs.map((s) => [s.id, s.album_id])));
  }

  async counts(): Promise<Counts> {
    return (await this.one<Counts>(`SELECT (SELECT COUNT(*) FROM artists) AS artists, (SELECT COUNT(*) FROM albums) AS albums,
      (SELECT COUNT(*) FROM songs) AS songs, (SELECT COUNT(*) FROM users) AS users, (SELECT COUNT(*) FROM downloads) AS downloads`))!;
  }

  async stats() {
    const [d1, d7, d14, d30] = [ago(1), ago(7), ago(14), ago(30)];
    const p = (sql: string, ...params: unknown[]) => this.d1.prepare(sql).bind(...params);
    const [users, catalog, downloads, albums, daily, topSongs, topAlbums, recent] = (await this.d1.batch<any>([
      p(`SELECT COUNT(*) AS total, COALESCE(SUM(joined_at >= ?1), 0) AS new_today, COALESCE(SUM(joined_at >= ?2), 0) AS new_7d,
          COALESCE(SUM(joined_at >= ?3), 0) AS new_30d, COALESCE(SUM(last_seen >= ?1), 0) AS active_today,
          COALESCE(SUM(last_seen >= ?2), 0) AS active_7d FROM users`, d1, d7, d30),
      p(`SELECT (SELECT COUNT(*) FROM artists) AS artists, (SELECT COUNT(*) FROM albums) AS albums, (SELECT COUNT(*) FROM songs) AS songs`),
      p(`SELECT COUNT(*) AS total, COALESCE(SUM(created_at >= ?1), 0) AS today, COALESCE(SUM(created_at >= ?2), 0) AS last_7d,
          COALESCE(SUM(source = 'bot'), 0) AS via_bot, COALESCE(SUM(source = 'webapp'), 0) AS via_webapp FROM downloads`, d1, d7),
      p("SELECT COUNT(*) AS n FROM (SELECT 1 FROM downloads WHERE kind = 'album' GROUP BY user_id, album_id, created_at)"),
      p(`SELECT date(created_at) AS day, COUNT(*) AS downloads, COUNT(DISTINCT user_id) AS users
          FROM downloads WHERE created_at >= ? GROUP BY day ORDER BY day`, d14),
      // Count first, then look up names, so each list reads the downloads table only once.
      p(`SELECT s.id, s.title, al.title AS album_title, ar.name AS artist_name, d.n AS downloads
          FROM (SELECT song_id, COUNT(*) AS n FROM downloads WHERE song_id IS NOT NULL GROUP BY song_id ORDER BY n DESC LIMIT 10) d
          JOIN songs s ON s.id = d.song_id JOIN albums al ON al.id = s.album_id JOIN artists ar ON ar.id = al.artist_id
          ORDER BY d.n DESC, s.id`),
      p(`SELECT al.id, al.title, ar.name AS artist_name, d.n AS downloads
          FROM (SELECT album_id, COUNT(*) AS n FROM downloads WHERE album_id IS NOT NULL GROUP BY album_id ORDER BY n DESC LIMIT 10) d
          JOIN albums al ON al.id = d.album_id JOIN artists ar ON ar.id = al.artist_id ORDER BY d.n DESC, al.id`),
      p(`WITH recent AS (SELECT id, username, first_name, last_name, joined_at, last_seen FROM users ORDER BY last_seen DESC LIMIT 20),
          n AS (SELECT user_id, COUNT(*) AS n FROM downloads WHERE user_id IN (SELECT id FROM recent) GROUP BY user_id)
          SELECT recent.*, COALESCE(n.n, 0) AS downloads FROM recent LEFT JOIN n ON n.user_id = recent.id ORDER BY last_seen DESC`),
    ])).map((r) => r.results);
    return {
      users: users[0], catalog: catalog[0], downloads: { ...downloads[0], full_albums: albums[0].n },
      daily, top_songs: topSongs, top_albums: topAlbums, recent_users: recent,
    };
  }
}
export type Stats = Awaited<ReturnType<Db["stats"]>>;
