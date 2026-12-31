/** Backups and restores. One background worker for the whole bot, so they never overlap. */
import { DurableObject } from "cloudflare:workers";
import { BackupFile, COLUMNS, MAX_DB_SIZE, readAll, RestoreError, type Row, type Table, writeBackup } from "./backup-file.ts";
import type { Env } from "./config.ts";
import { type Ctx, makeContext, withLang } from "./context.ts";
import { type Counts, DOWNLOAD_INDEXES, TABLES } from "./db.ts";
import { esc, type Lang, type T } from "./i18n.ts";
import { adm, btn, kb } from "./keyboards.ts";
import { retrying, TelegramError } from "./telegram.ts";

export const LAST_BACKUP_KEY = "last_backup_at";
export const RESTORE_STEP = "restore";

type Job =
  | { type: "backup"; chatId: number; lang: Lang }
  | { type: "check"; chatId: number; lang: Lang; fileId: string; fileName: string }
  | { type: "restore"; chatId: number; lang: Lang; fileId: string };
export type RestoreResult = { ok: true; backup: Counts; current: Counts } | { ok: false; error: string };

const PAGE = 10_000; // rows per query
const CHUNK_CHARS = 500_000; // JSON per statement; D1 allows 2 MB and Arabic letters take 2 bytes
const HISTORY_ROWS = 4000; // statistics rows copied per step
// Each statistics row costs 3 of D1's 100,000 free daily writes (the row and two indexes). Stop at
// 60,000 a day so the bot itself can keep working.
const HISTORY_WRITES_PER_DAY = 60_000;
const HISTORY_DONE = "history_done"; // state: last statistics chunk that reached D1

export function countsText(t: T, c: Counts): string {
  return t("adm_restore_counts", { ...c });
}

/** Group rows into JSON arrays small enough for one statement. */
function* jsonChunks(rows: Iterable<Row>, maxRows = Infinity): Generator<{ json: string; rows: number }> {
  let parts: string[] = [];
  let size = 0;
  for (const row of rows) {
    const s = JSON.stringify(row);
    if (parts.length && (size + s.length > CHUNK_CHARS || parts.length >= maxRows)) {
      yield { json: `[${parts.join(",")}]`, rows: parts.length };
      parts = [];
      size = 0;
    }
    parts.push(s);
    size += s.length + 1;
  }
  if (parts.length) yield { json: `[${parts.join(",")}]`, rows: parts.length };
}

/** Older versions could give songs of one album the same track number: renumber those albums. */
function fixTrackNumbers(songs: Row[]): Row[] {
  const [ID, ALBUM, TRACK] = [0, 1, 3];
  const albums = Map.groupBy(songs, (s) => s[ALBUM]);
  for (const list of albums.values()) {
    if (new Set(list.map((s) => s[TRACK])).size === list.length) continue;
    list.sort((a, b) => Number(a[TRACK]) - Number(b[TRACK]) || Number(a[ID]) - Number(b[ID]));
    list.forEach((s, i) => { s[TRACK] = i + 1; });
  }
  return songs;
}

export class Maintenance extends DurableObject<Env> {
  private queue: Promise<unknown> = Promise.resolve();

  /** Run one thing at a time, also when requests and background jobs arrive together. */
  private exclusive<R>(fn: () => Promise<R>): Promise<R> {
    const run = this.queue.then(fn);
    this.queue = run.catch(() => {});
    return run;
  }

  /** Queue work and return at once; the result is sent to the admin's chat. */
  async enqueue(job: Job): Promise<void> {
    await this.ctx.storage.put(`job:${Date.now().toString().padStart(15, "0")}:${crypto.randomUUID()}`, job);
    await this.ctx.storage.setAlarm(Date.now());
  }

  async alarm(): Promise<void> {
    const next = [...(await this.ctx.storage.list<Job>({ prefix: "job:", limit: 1 }))][0];
    if (next) {
      // Removed first: a job that crashes must not start again by itself.
      await this.ctx.storage.delete(next[0]);
      await this.exclusive(() => this.runJob(next[1]));
    } else {
      try {
        await this.exclusive(() => this.copyHistory());
      } catch (e) { // most likely D1's daily limit
        console.error("copying statistics failed, trying again in an hour", e);
        await this.ctx.storage.setAlarm(Date.now() + 3600_000);
        return;
      }
    }
    const more = async (prefix: string) => (await this.ctx.storage.list({ prefix, limit: 1 })).size > 0;
    if (await more("job:")) await this.ctx.storage.setAlarm(Date.now());
    else if (await more("history:")) await this.scheduleHistory();
  }

  private async runJob(job: Job): Promise<void> {
    const ctx = withLang(await makeContext(this.env), job.lang);
    const say = (text: string, markup?: ReturnType<typeof kb>) => retrying(() => ctx.tg.message(job.chatId, text, markup));
    try {
      if (job.type === "backup") {
        if (!(await this.sendBackup(ctx, [job.chatId]))) await say(ctx.t("adm_backup_failed"));
        return;
      }
      const file = await this.downloadBackup(ctx, job.fileId);
      if (job.type === "check") {
        const backup = await BackupFile.open(file);
        const inFile = backup.counts();
        backup.close();
        const current = await ctx.db.counts();
        await ctx.db.setStep(job.chatId, RESTORE_STEP, { file_id: job.fileId });
        const text = ctx.t("adm_restore_confirm", {
          file: esc(job.fileName), backup: countsText(ctx.t, inFile), current: countsText(ctx.t, current),
        });
        await say(hasData(current) ? `${text}\n${ctx.t("adm_restore_saved_first")}` : text,
          kb([btn(ctx.t("adm_restore_yes"), adm("restore_ok")), btn(ctx.t("adm_btn_cancel"), adm("restore_no"))]));
      } else {
        const { backup, history } = await this.replaceData(ctx, file, [job.chatId]);
        const text = ctx.t("adm_restore_done", { counts: countsText(ctx.t, backup) });
        await say(history ? `${text}\n\n${ctx.t("adm_restore_history", { n: history })}` : text);
      }
    } catch (e) {
      console.error(`${job.type} failed`, e);
      const error = ctx.t(e instanceof RestoreError ? e.key : "err_generic");
      await say(job.type === "restore" ? ctx.t("adm_restore_failed", { error }) : error).catch(() => {});
    }
  }

  private async downloadBackup(ctx: Ctx, fileId: string): Promise<Uint8Array> {
    try {
      return await readAll((await retrying(() => ctx.tg.download(fileId))).body!, MAX_DB_SIZE);
    } catch (e) {
      if (e instanceof RestoreError) throw e;
      if (e instanceof TelegramError && /too big/i.test(e.message)) throw new RestoreError("restore_err_telegram_size");
      console.error("backup download failed", e);
      throw new RestoreError("restore_err_download");
    }
  }

  // ---- restore ---------------------------------------------------------------------

  /** Used by the /setup page: look inside an uploaded file, or restore it when ``apply`` is set. */
  async restoreUpload(body: ReadableStream<Uint8Array>, apply: boolean): Promise<RestoreResult> {
    return this.exclusive(async () => {
      try {
        const ctx = await makeContext(this.env);
        const current = await ctx.db.counts();
        const file = await readAll(body, MAX_DB_SIZE);
        if (apply) return { ok: true, backup: (await this.replaceData(ctx, file, ctx.cfg.adminIds)).backup, current };
        const backup = await BackupFile.open(file);
        const counts = backup.counts();
        backup.close();
        return { ok: true, backup: counts, current };
      } catch (e) {
        console.error("restore failed", e);
        return { ok: false, error: e instanceof RestoreError ? e.key : "err_generic" };
      }
    });
  }

  /**
   * Replace everything in D1 with the backup. The library, users and settings go in as one
   * transaction, so a failure leaves the old data untouched. The delivery statistics can be far
   * bigger than D1's free daily allowance, so they follow in the background.
   */
  private async replaceData(ctx: Ctx, file: Uint8Array, safetyChats: number[]): Promise<{ backup: Counts; history: number }> {
    const backup = await BackupFile.open(file);
    try {
      if (hasData(await ctx.db.counts()) && !(await this.sendBackup(ctx, safetyChats))) {
        throw new RestoreError("restore_err_safety");
      }
      const d1 = this.env.DB;
      const statements = [
        "DROP TABLE IF EXISTS downloads", TABLES.downloads, ...DOWNLOAD_INDEXES,
        "DELETE FROM song_parts", "DELETE FROM song_videos", "DELETE FROM songs", "DELETE FROM albums", "DELETE FROM artists", "DELETE FROM users", "DELETE FROM user_status",
        `DELETE FROM settings WHERE key <> '${LAST_BACKUP_KEY}'`, "DELETE FROM admin_state",
        `DELETE FROM state WHERE key = '${HISTORY_DONE}'`,
      ].map((sql) => d1.prepare(sql));
      const insert = (table: Table, rows: Iterable<Row>) => {
        const cols = COLUMNS[table];
        const values = cols.map((_, i) => `json_extract(value, '$[${i}]')`).join(", ");
        for (const { json } of jsonChunks(rows)) {
          statements.push(d1.prepare(`INSERT INTO ${table} (${cols.join(", ")}) SELECT ${values} FROM json_each(?)`).bind(json));
        }
      };
      insert("artists", backup.rows("artists"));
      insert("albums", backup.rows("albums"));
      insert("songs", fixTrackNumbers([...backup.rows("songs")]));
      insert("song_parts", backup.rows("song_parts"));
      insert("song_videos", backup.rows("song_videos"));
      insert("users", backup.rows("users"));
      insert("user_status", backup.rows("user_status"));
      // Backups from before these tables existed leave them alone, so links that people already shared keep working.
      for (const table of ["referral_codes", "campaigns", "referrals"] as const) {
        if (!backup.has(table)) continue;
        statements.push(d1.prepare(`DELETE FROM ${table}`));
        insert(table, backup.rows(table));
      }
      insert("settings", [...backup.rows("settings")].filter(([key]) => key !== LAST_BACKUP_KEY));
      // Payments are never deleted, whatever the backup's age: they are needed for refunds. Missing ones are added.
      for (const { json } of jsonChunks(backup.rows("donations"))) {
        const v = (i: number) => `json_extract(value, '$[${i}]')`;
        statements.push(d1.prepare(`INSERT INTO donations (${COLUMNS.donations.join(", ")})
          SELECT ${COLUMNS.donations.map((_, i) => v(i)).join(", ")} FROM json_each(?) WHERE true
          ON CONFLICT(charge_id) DO UPDATE SET refunded_at = COALESCE(refunded_at, excluded.refunded_at)`).bind(json));
      }
      for (const [name, seq] of backup.sequences()) {
        statements.push(d1.prepare("UPDATE sqlite_sequence SET seq = MAX(seq, ?) WHERE name = ?").bind(seq, name));
      }

      // Statistics still waiting from an earlier restore belong to the data being replaced.
      const old = [...(await this.ctx.storage.list({ prefix: "history:" })).keys()];
      try {
        await d1.batch(statements);
      } catch (e) {
        console.error("restore transaction failed", e);
        throw new RestoreError("restore_err_database");
      }
      for (const key of old) await this.ctx.storage.delete(key);
      let history = 0;
      let n = 0;
      const id = Date.now().toString().padStart(15, "0");
      for (const chunk of jsonChunks(backup.rows("downloads"), HISTORY_ROWS)) {
        await this.ctx.storage.put(`history:${id}:${String(++n).padStart(6, "0")}`, chunk);
        history += chunk.rows;
      }
      if (history) await this.scheduleHistory();
      return { backup: backup.counts(), history };
    } finally {
      backup.close();
    }
  }

  /** Copy the next part of the delivery statistics into D1. */
  private async copyHistory(): Promise<void> {
    const next = [...(await this.ctx.storage.list<{ json: string; rows: number }>({ prefix: "history:", limit: 1 }))][0];
    if (!next) return;
    const [key, chunk] = next;
    const { db } = await makeContext(this.env);
    // The marker is written together with the rows, so a repeated run can't add them twice.
    if ((await db.getState(HISTORY_DONE)) !== key) {
      const v = (i: number) => `json_extract(value, '$[${i}]')`;
      await this.env.DB.batch([
        // Songs deleted since the restore read as NULL, like downloads of any deleted song.
        this.env.DB.prepare(`INSERT INTO downloads (${COLUMNS.downloads.join(", ")})
          SELECT ${v(0)}, (SELECT id FROM songs WHERE id = ${v(1)}), (SELECT id FROM albums WHERE id = ${v(2)}), ${v(3)}, ${v(4)}, ${v(5)}
          FROM json_each(?)`).bind(chunk.json),
        this.env.DB.prepare("INSERT INTO state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(HISTORY_DONE, key),
      ]);
    }
    const day = new Date().toISOString().slice(0, 10);
    const used = await this.historyWrites();
    await this.ctx.storage.put("history_writes", { day, n: used + chunk.rows * 3 });
    await this.ctx.storage.delete(key);
  }

  private async historyWrites(): Promise<number> {
    const w = await this.ctx.storage.get<{ day: string; n: number }>("history_writes");
    return w?.day === new Date().toISOString().slice(0, 10) ? w.n : 0;
  }

  private async scheduleHistory(): Promise<void> {
    const midnight = new Date().setUTCHours(24, 5, 0, 0); // D1's daily limits reset at 00:00 UTC
    const wait = (await this.historyWrites()) + HISTORY_ROWS * 3 > HISTORY_WRITES_PER_DAY;
    await this.ctx.storage.setAlarm(wait ? midnight : Date.now() + 1000);
  }

  // ---- backup ----------------------------------------------------------------------

  /** Send a backup silently. Returns how many chats received it. */
  async backup(chatIds: number[]): Promise<number> {
    return this.exclusive(async () => this.sendBackup(await makeContext(this.env), chatIds));
  }

  private async sendBackup(ctx: Ctx, chatIds: number[]): Promise<number> {
    const file = await this.makeBackup();
    const c = await ctx.db.counts();
    const caption = `🗄 Database backup · ${c.users} users · ${c.artists} artists · ${c.albums} albums · ${c.songs} songs`;
    const name = `albums-backup-${new Date().toISOString().slice(0, 16).replace("T", "_").replace(":", "-")}.db.gz`;
    let sent = 0;
    for (const chatId of chatIds) {
      try {
        await retrying(() => {
          const form = new FormData();
          form.set("chat_id", String(chatId));
          form.set("caption", caption);
          form.set("disable_notification", "true");
          form.set("document", new File([file], name, { type: "application/gzip" }));
          return ctx.tg.send("sendDocument", { body: form });
        });
        sent++;
      } catch (e) {
        console.error(`Backup to an admin failed: ${(e as Error).message}`);
      }
    }
    if (sent) await ctx.db.setSetting(LAST_BACKUP_KEY, String(Math.floor(Date.now() / 1000)));
    return sent;
  }

  private async makeBackup(): Promise<Uint8Array> {
    const d1 = this.env.DB;
    return writeBackup(async (add, setSequence) => {
      for (const table of Object.keys(COLUMNS) as Table[]) {
        const cols = COLUMNS[table].join(", ");
        for (let last = -1; ;) {
          const page = await d1.prepare(`SELECT rowid, ${cols} FROM ${table} WHERE rowid > ? ORDER BY rowid LIMIT ?`)
            .bind(last, PAGE).raw<Row>();
          add(table, page.map((r) => r.slice(1)));
          if (page.length < PAGE) break;
          last = Number(page[page.length - 1][0]);
        }
      }
      // Include statistics from an earlier restore that haven't reached D1 yet.
      for (const chunk of (await this.ctx.storage.list<{ json: string }>({ prefix: "history:" })).values()) {
        add("downloads", JSON.parse(chunk.json));
      }
      for (const [name, seq] of await d1.prepare("SELECT name, seq FROM sqlite_sequence WHERE name IN ('artists', 'albums', 'songs')")
        .raw<[string, number]>()) setSequence(name, seq);
    });
  }
}

const hasData = (c: Counts) => c.artists + c.users > 1; // the admin who is restoring counts as one user
