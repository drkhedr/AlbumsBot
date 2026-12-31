"""SQLite storage for artists, albums, songs, users and download statistics."""

from __future__ import annotations

import os
from datetime import datetime, timedelta, timezone
from typing import Any, Iterable

import aiosqlite

SCHEMA = """
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS artists (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    name          TEXT NOT NULL,
    bio           TEXT,
    photo_file_id TEXT,
    created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS albums (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    artist_id     INTEGER NOT NULL REFERENCES artists(id) ON DELETE CASCADE,
    title         TEXT NOT NULL,
    year          INTEGER,
    cover_file_id TEXT,
    created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_albums_artist ON albums(artist_id);

CREATE TABLE IF NOT EXISTS songs (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    album_id       INTEGER NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
    title          TEXT NOT NULL,
    track_no       INTEGER NOT NULL DEFAULT 0,
    file_id        TEXT NOT NULL,
    file_unique_id TEXT,
    duration       INTEGER,
    created_at     TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_songs_album ON songs(album_id);

CREATE TABLE IF NOT EXISTS users (
    id            INTEGER PRIMARY KEY,
    username      TEXT,
    first_name    TEXT,
    last_name     TEXT,
    language_code TEXT,
    joined_at     TEXT NOT NULL DEFAULT (datetime('now')),
    last_seen     TEXT NOT NULL DEFAULT (datetime('now'))
);

-- One row per delivered song. kind = 'song' (single) or 'album' (part of "get all").
CREATE TABLE IF NOT EXISTS downloads (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id    INTEGER NOT NULL,
    song_id    INTEGER REFERENCES songs(id) ON DELETE SET NULL,
    album_id   INTEGER REFERENCES albums(id) ON DELETE SET NULL,
    source     TEXT NOT NULL,
    kind       TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_downloads_created ON downloads(created_at);
CREATE INDEX IF NOT EXISTS idx_downloads_song ON downloads(song_id);

-- Admin-editable settings (e.g. the /start message) and internal state (e.g. last backup time).
CREATE TABLE IF NOT EXISTS settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
"""


def _ago(days: int) -> str:
    return (datetime.now(timezone.utc) - timedelta(days=days)).strftime("%Y-%m-%d %H:%M:%S")


class Database:
    def __init__(self, path: str):
        self.path = path
        self.conn: aiosqlite.Connection | None = None

    async def connect(self) -> None:
        if self.path != ":memory:":
            os.makedirs(os.path.dirname(os.path.abspath(self.path)), exist_ok=True)
        self.conn = await aiosqlite.connect(self.path)
        self.conn.row_factory = aiosqlite.Row
        await self.conn.executescript(SCHEMA)
        await self._migrate()
        await self.conn.commit()  # WAL can't be switched on inside the migration's transaction
        await self.conn.execute("PRAGMA journal_mode = WAL")
        await self.conn.commit()

    async def _migrate(self) -> None:
        """Add columns introduced after the first release to existing databases."""
        async with self.conn.execute("PRAGMA table_info(users)") as cur:
            columns = {row[1] for row in await cur.fetchall()}
        if "lang" not in columns:  # the user's chosen language; NULL = follow their Telegram app
            await self.conn.execute("ALTER TABLE users ADD COLUMN lang TEXT")
        # Songs sent to the bot together used to all get track 1 (a race in numbering). Renumber
        # only albums with repeated track numbers, keeping their current order.
        async with self.conn.execute(
            """SELECT id, ROW_NUMBER() OVER (PARTITION BY album_id ORDER BY track_no, id) AS n FROM songs
               WHERE album_id IN (SELECT album_id FROM songs GROUP BY album_id
                                  HAVING COUNT(*) > COUNT(DISTINCT track_no))""") as cur:
            renumber = [(row[1], row[0]) for row in await cur.fetchall()]
        if renumber:
            await self.conn.executemany("UPDATE songs SET track_no = ? WHERE id = ?", renumber)

    async def close(self) -> None:
        if self.conn:
            await self.conn.close()
            self.conn = None

    # ---- helpers -------------------------------------------------------------
    async def _all(self, sql: str, params: Iterable[Any] = ()) -> list[dict]:
        async with self.conn.execute(sql, tuple(params)) as cur:
            return [dict(r) for r in await cur.fetchall()]

    async def _one(self, sql: str, params: Iterable[Any] = ()) -> dict | None:
        async with self.conn.execute(sql, tuple(params)) as cur:
            row = await cur.fetchone()
            return dict(row) if row else None

    async def _write(self, sql: str, params: Iterable[Any] = ()) -> int:
        cur = await self.conn.execute(sql, tuple(params))
        await self.conn.commit()
        return cur.lastrowid

    # ---- settings -------------------------------------------------------------
    async def get_setting(self, key: str, default: str | None = None) -> str | None:
        row = await self._one("SELECT value FROM settings WHERE key = ?", (key,))
        return row["value"] if row else default

    async def set_setting(self, key: str, value: str | None) -> None:
        if value is None:
            await self._write("DELETE FROM settings WHERE key = ?", (key,))
        else:
            await self._write("INSERT INTO settings (key, value) VALUES (?, ?) "
                              "ON CONFLICT(key) DO UPDATE SET value = excluded.value", (key, value))

    async def backup_to(self, path: str) -> None:
        """Write a consistent copy of the whole database to ``path`` (works while the bot is running)."""
        if os.path.exists(path):
            os.remove(path)
        await self.conn.execute("VACUUM INTO ?", (path,))

    # ---- users ---------------------------------------------------------------
    async def touch_user(self, user_id: int, username: str | None, first_name: str | None,
                         last_name: str | None, language_code: str | None) -> None:
        await self._write(
            """INSERT INTO users (id, username, first_name, last_name, language_code)
               VALUES (?, ?, ?, ?, ?)
               ON CONFLICT(id) DO UPDATE SET username=excluded.username,
                   first_name=excluded.first_name, last_name=excluded.last_name,
                   language_code=excluded.language_code, last_seen=datetime('now')""",
            (user_id, username, first_name, last_name, language_code),
        )

    async def get_user_lang(self, user_id: int) -> str | None:
        row = await self._one("SELECT lang FROM users WHERE id = ?", (user_id,))
        return row["lang"] if row else None

    async def set_user_lang(self, user_id: int, lang: str | None) -> None:
        await self._write("UPDATE users SET lang = ? WHERE id = ?", (lang, user_id))

    # ---- artists -------------------------------------------------------------
    async def list_artists(self) -> list[dict]:
        return await self._all(
            """SELECT a.*, (SELECT COUNT(*) FROM albums al WHERE al.artist_id = a.id) AS album_count
               FROM artists a ORDER BY a.name COLLATE NOCASE""")

    async def get_artist(self, artist_id: int) -> dict | None:
        return await self._one("SELECT * FROM artists WHERE id = ?", (artist_id,))

    async def add_artist(self, name: str, bio: str | None = None, photo_file_id: str | None = None) -> int:
        return await self._write("INSERT INTO artists (name, bio, photo_file_id) VALUES (?, ?, ?)",
                                 (name.strip(), bio, photo_file_id))

    async def update_artist(self, artist_id: int, **fields: Any) -> None:
        await self._update("artists", artist_id, fields, {"name", "bio", "photo_file_id"})

    async def delete_artist(self, artist_id: int) -> None:
        await self._write("DELETE FROM artists WHERE id = ?", (artist_id,))

    # ---- albums --------------------------------------------------------------
    async def list_albums(self, artist_id: int) -> list[dict]:
        return await self._all(
            """SELECT al.*, (SELECT COUNT(*) FROM songs s WHERE s.album_id = al.id) AS song_count
               FROM albums al WHERE al.artist_id = ?
               ORDER BY al.year IS NULL, al.year DESC, al.title COLLATE NOCASE""", (artist_id,))

    async def get_album(self, album_id: int) -> dict | None:
        return await self._one(
            """SELECT al.*, ar.name AS artist_name FROM albums al
               JOIN artists ar ON ar.id = al.artist_id WHERE al.id = ?""", (album_id,))

    async def add_album(self, artist_id: int, title: str, year: int | None = None,
                        cover_file_id: str | None = None) -> int:
        return await self._write(
            "INSERT INTO albums (artist_id, title, year, cover_file_id) VALUES (?, ?, ?, ?)",
            (artist_id, title.strip(), year, cover_file_id))

    async def update_album(self, album_id: int, **fields: Any) -> None:
        await self._update("albums", album_id, fields, {"title", "year", "cover_file_id", "artist_id"})

    async def delete_album(self, album_id: int) -> None:
        await self._write("DELETE FROM albums WHERE id = ?", (album_id,))

    # ---- songs ---------------------------------------------------------------
    async def list_songs(self, album_id: int) -> list[dict]:
        return await self._all(
            "SELECT * FROM songs WHERE album_id = ? ORDER BY track_no, id", (album_id,))

    async def get_song(self, song_id: int) -> dict | None:
        return await self._one(
            """SELECT s.*, al.title AS album_title, al.artist_id, ar.name AS artist_name
               FROM songs s JOIN albums al ON al.id = s.album_id
               JOIN artists ar ON ar.id = al.artist_id WHERE s.id = ?""", (song_id,))

    async def get_songs(self, song_ids: list[int]) -> list[dict]:
        if not song_ids:
            return []
        marks = ",".join("?" * len(song_ids))
        return await self._all(
            f"SELECT * FROM songs WHERE id IN ({marks}) ORDER BY album_id, track_no, id", song_ids)

    async def next_track_no(self, album_id: int) -> int:
        row = await self._one("SELECT COALESCE(MAX(track_no), 0) + 1 AS n FROM songs WHERE album_id = ?",
                              (album_id,))
        return row["n"]

    async def add_song(self, album_id: int, title: str, file_id: str, file_unique_id: str | None = None,
                       duration: int | None = None, track_no: int | None = None) -> int:
        """Add a song; without track_no it goes last. The number is picked inside the INSERT itself,
        so songs added at the same moment (an admin sending many files at once) get distinct numbers."""
        return await self._write(
            """INSERT INTO songs (album_id, title, track_no, file_id, file_unique_id, duration)
               SELECT ?, ?, COALESCE(?, (SELECT COALESCE(MAX(track_no), 0) + 1 FROM songs WHERE album_id = ?)),
                      ?, ?, ?""",
            (album_id, title.strip(), track_no, album_id, file_id, file_unique_id, duration))

    async def count_songs(self, album_id: int) -> int:
        row = await self._one("SELECT COUNT(*) AS n FROM songs WHERE album_id = ?", (album_id,))
        return row["n"]

    async def update_song(self, song_id: int, **fields: Any) -> None:
        await self._update("songs", song_id, fields, {"title", "track_no", "album_id"})

    async def delete_song(self, song_id: int) -> None:
        await self._write("DELETE FROM songs WHERE id = ?", (song_id,))

    async def order_songs(self, album_id: int, ids: list[int]) -> bool:
        """Number the album's songs 1, 2, 3… in the given order; False when ``ids`` isn't exactly its songs."""
        have = {s["id"] for s in await self.list_songs(album_id)}
        if len(ids) != len(have) or set(ids) != have:
            return False
        await self.conn.executemany("UPDATE songs SET track_no = ? WHERE id = ?", [(i, s) for i, s in enumerate(ids, 1)])
        await self.conn.commit()
        return True

    async def move_songs(self, ids: list[int], album_id: int) -> int:
        """Move songs to the end of another album, in the given order. Returns how many moved."""
        have = await self.list_songs(album_id)
        last = max((s["track_no"] for s in have), default=0)
        ids = [i for i in ids if i not in {s["id"] for s in have}]
        await self.conn.executemany("UPDATE songs SET album_id = ?, track_no = ? WHERE id = ?",
                                    [(album_id, last + i, s) for i, s in enumerate(ids, 1)])
        await self.conn.commit()
        return len(ids)

    async def delete_songs(self, ids: list[int]) -> None:
        await self.conn.executemany("DELETE FROM songs WHERE id = ?", [(i,) for i in ids])
        await self.conn.commit()

    async def _update(self, table: str, row_id: int, fields: dict, allowed: set[str]) -> None:
        fields = {k: v for k, v in fields.items() if k in allowed}
        if not fields:
            return
        sets = ", ".join(f"{k} = ?" for k in fields)
        await self._write(f"UPDATE {table} SET {sets} WHERE id = ?", (*fields.values(), row_id))

    # ---- search --------------------------------------------------------------
    async def search(self, query: str, limit: int = 20) -> dict[str, list[dict]]:
        like = f"%{query.strip()}%"
        return {
            "artists": await self._all(
                "SELECT * FROM artists WHERE name LIKE ? ORDER BY name LIMIT ?", (like, limit)),
            "albums": await self._all(
                """SELECT al.*, ar.name AS artist_name FROM albums al JOIN artists ar ON ar.id = al.artist_id
                   WHERE al.title LIKE ? ORDER BY al.title LIMIT ?""", (like, limit)),
            "songs": await self._all(
                """SELECT s.*, al.title AS album_title, ar.name AS artist_name FROM songs s
                   JOIN albums al ON al.id = s.album_id JOIN artists ar ON ar.id = al.artist_id
                   WHERE s.title LIKE ? ORDER BY s.title LIMIT ?""", (like, limit)),
        }

    # ---- stats ---------------------------------------------------------------
    async def log_downloads(self, user_id: int, songs: list[dict], source: str, kind: str) -> None:
        await self.conn.executemany(
            "INSERT INTO downloads (user_id, song_id, album_id, source, kind) VALUES (?, ?, ?, ?, ?)",
            [(user_id, s["id"], s["album_id"], source, kind) for s in songs])
        await self.conn.commit()

    async def stats(self) -> dict:
        async def scalar(sql: str, params: Iterable[Any] = ()) -> int:
            row = await self._one(sql, params)
            return int(next(iter(row.values())) or 0) if row else 0

        return {
            "users": {
                "total": await scalar("SELECT COUNT(*) FROM users"),
                "new_today": await scalar("SELECT COUNT(*) FROM users WHERE joined_at >= ?", (_ago(1),)),
                "new_7d": await scalar("SELECT COUNT(*) FROM users WHERE joined_at >= ?", (_ago(7),)),
                "new_30d": await scalar("SELECT COUNT(*) FROM users WHERE joined_at >= ?", (_ago(30),)),
                "active_today": await scalar("SELECT COUNT(*) FROM users WHERE last_seen >= ?", (_ago(1),)),
                "active_7d": await scalar("SELECT COUNT(*) FROM users WHERE last_seen >= ?", (_ago(7),)),
            },
            "catalog": {
                "artists": await scalar("SELECT COUNT(*) FROM artists"),
                "albums": await scalar("SELECT COUNT(*) FROM albums"),
                "songs": await scalar("SELECT COUNT(*) FROM songs"),
            },
            "downloads": {
                "total": await scalar("SELECT COUNT(*) FROM downloads"),
                "today": await scalar("SELECT COUNT(*) FROM downloads WHERE created_at >= ?", (_ago(1),)),
                "last_7d": await scalar("SELECT COUNT(*) FROM downloads WHERE created_at >= ?", (_ago(7),)),
                "via_bot": await scalar("SELECT COUNT(*) FROM downloads WHERE source = 'bot'"),
                "via_webapp": await scalar("SELECT COUNT(*) FROM downloads WHERE source = 'webapp'"),
                "full_albums": await scalar(
                    "SELECT COUNT(*) FROM (SELECT 1 FROM downloads WHERE kind = 'album' "
                    "GROUP BY user_id, album_id, created_at)"),
            },
            "daily": await self._all(
                """SELECT date(created_at) AS day, COUNT(*) AS downloads, COUNT(DISTINCT user_id) AS users
                   FROM downloads WHERE created_at >= ? GROUP BY day ORDER BY day""", (_ago(14),)),
            "top_songs": await self._all(
                """SELECT s.id, s.title, al.title AS album_title, ar.name AS artist_name, COUNT(*) AS downloads
                   FROM downloads d JOIN songs s ON s.id = d.song_id
                   JOIN albums al ON al.id = s.album_id JOIN artists ar ON ar.id = al.artist_id
                   GROUP BY s.id ORDER BY downloads DESC LIMIT 10"""),
            "top_albums": await self._all(
                """SELECT al.id, al.title, ar.name AS artist_name, COUNT(*) AS downloads
                   FROM downloads d JOIN albums al ON al.id = d.album_id JOIN artists ar ON ar.id = al.artist_id
                   GROUP BY al.id ORDER BY downloads DESC LIMIT 10"""),
            "recent_users": await self._all(
                """SELECT u.id, u.username, u.first_name, u.last_name, u.joined_at, u.last_seen,
                          (SELECT COUNT(*) FROM downloads d WHERE d.user_id = u.id) AS downloads
                   FROM users u ORDER BY u.last_seen DESC LIMIT 20"""),
        }
