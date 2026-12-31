/** Reading and writing backup files: a gzip-compressed SQLite database, the same format the server
    version uses. SQLite itself (sql.js, compiled to WebAssembly) does the parsing. */
import type { Database, SqlJsStatic, SqlValue } from "sql.js";
import initSqlJs from "sql.js/dist/sql-wasm-browser.js";
import wasm from "sql.js/dist/sql-wasm-browser.wasm";
import { type Counts, DOWNLOAD_INDEXES, INDEXES, TABLES } from "./db.ts";

/** Uncompressed size limit: the file is held in memory a few times over and a Worker has 128 MB. */
export const MAX_DB_SIZE = 32 * 1024 * 1024;

export type RestoreErrorKey = "restore_err_format" | "restore_err_size" | "restore_err_telegram_size"
  | "restore_err_download" | "restore_err_safety" | "restore_err_database";
/** A problem to show to the admin; the message is a text key. */
export class RestoreError extends Error {
  constructor(readonly key: RestoreErrorKey) { super(key); }
}

export type Row = SqlValue[];
/** Columns copied between D1 and a backup file, in order. */
export const COLUMNS = {
  artists: ["id", "name", "bio", "photo_file_id", "created_at"],
  albums: ["id", "artist_id", "title", "year", "cover_file_id", "created_at"],
  songs: ["id", "album_id", "title", "track_no", "file_id", "file_unique_id", "duration", "created_at"],
  song_parts: ["song_id", "ext", "parts"],
  song_videos: ["song_id", "url", "file_id", "kind"],
  users: ["id", "username", "first_name", "last_name", "language_code", "joined_at", "last_seen", "lang"],
  user_status: ["user_id", "blocked", "unreachable"],
  referral_codes: ["user_id", "code"],
  campaigns: ["id", "name", "code", "album_id", "opens", "created_at"],
  referrals: ["user_id", "referrer_id", "campaign_id", "created_at"],
  settings: ["key", "value"],
  donations: ["user_id", "amount", "charge_id", "created_at", "refunded_at"],
  downloads: ["user_id", "song_id", "album_id", "source", "kind", "created_at"],
} as const;
export type Table = keyof typeof COLUMNS;

let sqlJs: Promise<SqlJsStatic> | null = null;
function sqlite(): Promise<SqlJsStatic> {
  // sql.js takes Workers for a browser's web worker and reads this address, which it doesn't need here.
  (globalThis as { location?: unknown }).location ??= { href: "" };
  sqlJs ??= initSqlJs({
    // Workers can't compile WebAssembly from bytes, so hand over the module bundled with the script.
    instantiateWasm(imports: WebAssembly.Imports, done: (instance: WebAssembly.Instance) => void) {
      WebAssembly.instantiate(wasm, imports).then(done);
      return {};
    },
  } as object);
  return sqlJs;
}

/** Read a stream into memory, giving up as soon as it is larger than ``max``. */
export async function readAll(stream: ReadableStream<Uint8Array>, max: number): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > max) throw new RestoreError("restore_err_size");
    chunks.push(chunk);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) { out.set(c, at); at += c.length; }
  return out;
}

export class BackupFile {
  private constructor(private readonly db: Database) {}

  /** Open a .db.gz or plain .db file. Throws RestoreError if it isn't a backup of this bot. */
  static async open(file: Uint8Array): Promise<BackupFile> {
    let data = file;
    if (data[0] === 0x1f && data[1] === 0x8b) {
      try {
        data = await readAll(new Blob([data]).stream().pipeThrough(new DecompressionStream("gzip")), MAX_DB_SIZE);
      } catch (e) {
        throw e instanceof RestoreError ? e : new RestoreError("restore_err_format");
      }
    }
    if (data.length > MAX_DB_SIZE) throw new RestoreError("restore_err_size");
    if (data.length < 100 || new TextDecoder().decode(data.subarray(0, 15)) !== "SQLite format 3") {
      throw new RestoreError("restore_err_format");
    }
    // A copy of the server's own database file is in WAL mode, which in-memory SQLite can't open.
    data[18] = data[19] = 1;
    const db = new (await sqlite()).Database(data);
    try {
      if (db.exec("PRAGMA quick_check(1)")[0]?.values[0][0] !== "ok") throw new Error("damaged");
      for (const [table, needed] of [["artists", "name"], ["albums", "title"], ["songs", "file_id"]]) {
        if (!columnsOf(db, table).includes(needed)) throw new Error(`no ${table}`);
      }
    } catch {
      db.close();
      throw new RestoreError("restore_err_format");
    }
    return new BackupFile(db);
  }

  close(): void { this.db.close(); }

  has(table: Table): boolean { return columnsOf(this.db, table).length > 0; }

  counts(): Counts {
    const n = (t: Table) => (columnsOf(this.db, t).length ? Number(this.db.exec(`SELECT COUNT(*) FROM ${t}`)[0].values[0][0]) : 0);
    return { artists: n("artists"), albums: n("albums"), songs: n("songs"), users: n("users"), downloads: n("downloads") };
  }

  /** Rows of a table in COLUMNS order. Tables and columns that older backups lack read as empty / null. */
  *rows(table: Table): Generator<Row> {
    const present = columnsOf(this.db, table);
    if (!present.length) return;
    const cols = COLUMNS[table].map((c) => (present.includes(c) ? c : "NULL")).join(", ");
    const st = this.db.prepare(`SELECT ${cols} FROM ${table} ORDER BY rowid`);
    try {
      while (st.step()) yield st.get();
    } finally {
      st.free();
    }
  }

  /** The highest id ever used per table, so ids of deleted songs aren't given to new ones. */
  sequences(): [string, number][] {
    if (!columnsOf(this.db, "sqlite_sequence").length) return [];
    return (this.db.exec("SELECT name, seq FROM sqlite_sequence WHERE name IN ('artists', 'albums', 'songs')")[0]?.values ?? []) as [string, number][];
  }
}

function columnsOf(db: Database, table: string): string[] {
  return (db.exec(`SELECT name FROM pragma_table_info('${table}')`)[0]?.values ?? []).map((r) => String(r[0]));
}

/** Build a backup file from rows. ``add`` may be called many times per table. */
export async function writeBackup(fill: (add: (table: Table, rows: Iterable<Row>) => void, setSequence: (name: string, seq: number) => void) => Promise<void>): Promise<Uint8Array> {
  const db = new (await sqlite()).Database();
  try {
    for (const sql of [...Object.values(TABLES), ...INDEXES, ...DOWNLOAD_INDEXES]) db.run(sql);
    db.run("BEGIN");
    await fill((table, rows) => {
      const cols = COLUMNS[table];
      const st = db.prepare(`INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`);
      try {
        for (const row of rows) st.run(row);
      } finally {
        st.free();
      }
    }, (name, seq) => {
      db.run("DELETE FROM sqlite_sequence WHERE name = ?", [name]);
      db.run("INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)", [name, seq]);
    });
    db.run("COMMIT");
    const zipped = new Blob([db.export()]).stream().pipeThrough(new CompressionStream("gzip"));
    return new Uint8Array(await new Response(zipped).arrayBuffer());
  } finally {
    db.close();
  }
}
