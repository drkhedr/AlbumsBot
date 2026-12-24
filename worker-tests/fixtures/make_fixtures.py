"""Creates the backup files used by the tests with the server version's own code.

Run from the repository root: python worker-tests/fixtures/make_fixtures.py
"""
import asyncio
import gzip
import sqlite3
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent.parent))
from albumsbot.backup import make_backup  # noqa: E402
from albumsbot.db import Database  # noqa: E402


async def current() -> None:
    db = Database(":memory:")
    await db.connect()
    gone = await db.add_artist("Deleted artist")
    artist = await db.add_artist("أم كلثوم", "كوكب الشرق", "photo-file-id")  # id 2
    await db.delete_artist(gone)
    album = await db.add_album(artist, "إنت عمري", 1964, "cover-file-id")
    other = await db.add_album(artist, "Live & <Rare>")
    songs = [await db.add_song(album, f"أغنية {i}", f"file-{i}", f"u{i}", 100 + i) for i in range(1, 13)]
    last = await db.add_song(other, "Deleted last song", "file-x")  # id 13 must never be reused
    await db.delete_song(songs[2])  # leaves a gap: ids must survive the restore
    await db.delete_song(last)
    await db.touch_user(7_000_000_001, "mona", "منى", None, "ar")  # ids above 2^32
    await db.touch_user(2000, None, "U", None, "en")
    await db.set_user_lang(2000, "ar")
    await db.set_setting("start_message.ar", "<b>أهلًا</b> {name}")
    await db.set_setting("last_backup_at", "1700000000")
    await db.log_downloads(2000, await db.list_songs(album), source="bot", kind="album")
    await db.log_downloads(7_000_000_001, (await db.list_songs(album))[:1], source="webapp", kind="song")
    (HERE / "backup.db.gz").write_bytes((await make_backup(db))[1])
    await db.close()


def first_release() -> None:
    """The first release had no settings table and no users.lang, and could repeat track numbers."""
    path = HERE / "old.db"
    path.unlink(missing_ok=True)
    c = sqlite3.connect(path)
    c.executescript("""
        CREATE TABLE artists (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, bio TEXT, photo_file_id TEXT,
            created_at TEXT NOT NULL DEFAULT (datetime('now')));
        CREATE TABLE albums (id INTEGER PRIMARY KEY AUTOINCREMENT, artist_id INTEGER NOT NULL, title TEXT NOT NULL,
            year INTEGER, cover_file_id TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')));
        CREATE TABLE songs (id INTEGER PRIMARY KEY AUTOINCREMENT, album_id INTEGER NOT NULL, title TEXT NOT NULL,
            track_no INTEGER NOT NULL DEFAULT 0, file_id TEXT NOT NULL, file_unique_id TEXT, duration INTEGER,
            created_at TEXT NOT NULL DEFAULT (datetime('now')));
        CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT, first_name TEXT, last_name TEXT, language_code TEXT,
            joined_at TEXT NOT NULL DEFAULT (datetime('now')), last_seen TEXT NOT NULL DEFAULT (datetime('now')));
        INSERT INTO artists (name) VALUES ('Old');
        INSERT INTO albums (artist_id, title) VALUES (1, 'Broken'), (1, 'Fine');
        INSERT INTO songs (album_id, title, track_no, file_id) VALUES (1, 'B0', 1, 'b0'), (1, 'B1', 1, 'b1'),
            (1, 'B2', 1, 'b2'), (2, 'F1', 5, 'f1'), (2, 'F2', 9, 'f2');
        INSERT INTO users (id, first_name) VALUES (5, 'Five');
        PRAGMA journal_mode = WAL;
    """)
    c.close()
    (HERE / "old.db.gz").write_bytes(gzip.compress(path.read_bytes(), mtime=0))
    path.unlink()


asyncio.run(current())
first_release()
