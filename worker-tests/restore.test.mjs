/** Backups, restores and the /setup page. Fixtures were written by the server version (make_fixtures.py). */
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { gunzipSync, gzipSync } from "node:zlib";
import { ADMIN, buttons, fixture, ORIGIN, startBot, TOKEN, USER } from "./harness.mjs";

let bot;
beforeEach(async () => { bot = await startBot(); });
afterEach(() => bot.mf.dispose());

function openDb(bytes) {
  const file = join(mkdtempSync(join(tmpdir(), "albumsbot-")), "x.db");
  writeFileSync(file, bytes);
  return new DatabaseSync(file);
}
const dump = (db, table) => db.prepare(`SELECT * FROM ${table} ORDER BY 1`).all().map((r) => ({ ...r }));
const doc = (file_id, file_name = "albums-backup-2026-01-01_00-00.db.gz") => ({ document: { file_id, file_name, mime_type: "application/gzip" } });

/** Send a backup in the chat and confirm. */
async function restoreInChat(bytes, id = "bk") {
  bot.files[id] = bytes;
  await bot.msg(ADMIN, undefined, doc(id));
  const ask = await bot.until(() => bot.of("sendMessage").find((c) => buttons(c).some((b) => b.callback_data === "adm:restore_ok::0:0")), "confirmation");
  await bot.tap(ADMIN, "adm:restore_ok::0:0");
  await bot.until(() => bot.texts().some((t) => /Backup restored|was not restored/.test(t)), "restore");
  return ask;
}

test("restoring a server backup in the chat brings everything back, ids included", async () => {
  const ask = await restoreInChat(fixture("backup.db.gz"));
  assert.match(ask.text, /1 artists · 2 albums · 11 songs\n2 users · 12 songs delivered/);
  assert.equal(bot.of("sendDocument").length, 0); // nothing here worth saving first

  const source = openDb(gunzipSync(fixture("backup.db.gz")));
  for (const table of ["artists", "albums", "songs"]) {
    assert.deepEqual(await bot.sql(`SELECT * FROM ${table} ORDER BY id`), dump(source, table), table);
  }
  assert.deepEqual((await bot.sql("SELECT id, first_name, lang, joined_at FROM users WHERE id <> ? ORDER BY id", ADMIN)),
    dump(source, "users").map(({ id, first_name, lang, joined_at }) => ({ id, first_name, lang, joined_at })));
  assert.deepEqual(await bot.sql("SELECT key, value FROM settings"), [{ key: "start_message.ar", value: "<b>أهلًا</b> {name}" }]);
  await bot.until(async () => (await bot.sql("SELECT COUNT(*) AS n FROM downloads"))[0].n === 12, "statistics");
  assert.deepEqual(await bot.sql("SELECT song_id, kind, source, created_at FROM downloads ORDER BY id"),
    dump(source, "downloads").map(({ song_id, kind, source: s, created_at }) => ({ song_id, kind, source: s, created_at })));

  // Old shared links and the custom greeting work.
  await bot.msg(USER, "/start song_5", { lang: "en" });
  assert.equal(bot.last("sendAudio").audio, "file-5");
  await bot.msg(USER, "/start");
  assert.match(bot.last("sendMessage").text, /^<b>أهلًا<\/b> U2000/);
  // Song 13 was deleted before the backup; its number isn't given to a new song.
  await bot.tap(ADMIN, "adm:pick:songs_album:1:0");
  await bot.msg(ADMIN, undefined, { audio: { file_id: "new", title: "New" } });
  assert.equal((await bot.sql("SELECT id FROM songs WHERE file_id = 'new'"))[0].id, 14);
});

test("replying /restore to an old backup message works, and cancelling changes nothing", async () => {
  await bot.library();
  bot.files.old = fixture("backup.db.gz");
  await bot.msg(ADMIN, "/restore", { reply_to_message: { message_id: 1, chat: { id: ADMIN, type: "private" }, ...doc("old") } });
  await bot.until(() => bot.texts().some((t) => t.includes("In the backup")), "confirmation");
  await bot.tap(ADMIN, "adm:restore_no::0:0");
  await bot.tap(ADMIN, "adm:restore_ok::0:0");
  assert.match(bot.last("answerCallbackQuery").text, /no longer active/);
  assert.equal((await bot.sql("SELECT name FROM artists"))[0].name, "The Band");
});

test("existing data is sent as a backup first; without that nothing is replaced", async () => {
  await bot.library();
  await bot.msg(USER, "/start");
  await bot.sql("INSERT INTO song_parts (song_id, ext, parts) VALUES (3, 'flac', '[[\"p\",5]]')");
  bot.fail.push((c) => c.method === "sendDocument" && { status: 403, body: { description: "Forbidden" } });
  await restoreInChat(fixture("backup.db.gz"));
  assert.ok(bot.texts().some((t) => t.includes("was not restored")));
  assert.equal((await bot.sql("SELECT name FROM artists"))[0].name, "The Band");

  bot.fail.length = bot.calls.length = 0;
  await restoreInChat(fixture("backup.db.gz"), "bk2");
  const saved = bot.last("sendDocument");
  assert.equal(saved.disable_notification, "true");
  const db = openDb(gunzipSync(saved.files.document.data));
  assert.equal(dump(db, "songs").length, 12);
  assert.equal((await bot.sql("SELECT name FROM artists"))[0].name, "أم كلثوم");
  assert.equal((await bot.sql("SELECT * FROM song_parts")).length, 0);
  // Undo: the safety backup restores too.
  bot.calls.length = 0;
  await restoreInChat(saved.files.document.data, "undo");
  assert.deepEqual(await bot.sql("SELECT * FROM song_parts"), [{ song_id: 3, ext: "flac", parts: '[["p",5]]' }]);
  assert.equal((await bot.sql("SELECT name FROM artists"))[0].name, "The Band");
});

test("a backup from the first release: missing tables and columns, repeated track numbers, WAL mode", async () => {
  const raw = gunzipSync(fixture("old.db.gz"));
  assert.equal(raw[18], 2); // really is in WAL mode
  await restoreInChat(raw);
  assert.deepEqual(await bot.sql("SELECT title, track_no FROM songs ORDER BY id"), [
    { title: "B0", track_no: 1 }, { title: "B1", track_no: 2 }, { title: "B2", track_no: 3 }, { title: "F1", track_no: 5 }, { title: "F2", track_no: 9 }]);
  assert.equal((await bot.sql("SELECT lang FROM users WHERE id = 5"))[0].lang, null);
});

test("wrong, damaged and huge files are refused and change nothing", async () => {
  await bot.library();
  const good = gunzipSync(fixture("backup.db.gz"));
  const damaged = Buffer.from(good);
  damaged.fill(0xff, 4096, 12000);
  const cases = { text: Buffer.from("hello"), cut: fixture("backup.db.gz").subarray(0, 900), damaged, bomb: gzipSync(Buffer.alloc(40 * 1024 * 1024)) };
  for (const [name, bytes] of Object.entries(cases)) {
    bot.files[name] = bytes;
    bot.calls.length = 0;
    await bot.msg(ADMIN, undefined, doc(name));
    await bot.until(() => bot.texts().some((t) => /isn't an AlbumsBot backup|too big/.test(t)), name);
  }
  assert.equal((await bot.sql("SELECT COUNT(*) AS n FROM songs"))[0].n, 12);
});

test("a failure while writing leaves the old data in place", async () => {
  await bot.library();
  const file = join(mkdtempSync(join(tmpdir(), "albumsbot-")), "bad.db");
  writeFileSync(file, gunzipSync(fixture("backup.db.gz")));
  const db = new DatabaseSync(file, { enableForeignKeyConstraints: false });
  db.exec("UPDATE songs SET album_id = 999 WHERE id = 5"); // points to an album that doesn't exist
  db.close();
  await restoreInChat(readFileSync(file));
  assert.ok(bot.texts().some((t) => t.includes("was not restored") && t.includes("database refused")));
  assert.equal((await bot.sql("SELECT COUNT(*) AS n FROM songs"))[0].n, 12);
  assert.equal((await bot.sql("SELECT name FROM artists"))[0].name, "The Band");
});

test("backups made here open as a normal SQLite file with the server version's tables", async () => {
  await restoreInChat(fixture("backup.db.gz"));
  await bot.msg(USER, "/backup");
  assert.equal(bot.of("sendDocument").length, 0);
  await bot.msg(ADMIN, "/backup"); // may run while statistics are still being copied: they must be in it anyway
  const file = (await bot.until(() => bot.last("sendDocument"), "backup")).files.document;
  assert.match(file.name, /^albums-backup-\d{4}-\d\d-\d\d_\d\d-\d\d\.db\.gz$/);
  const ours = openDb(gunzipSync(file.data));
  const theirs = openDb(gunzipSync(fixture("backup.db.gz")));
  for (const t of ["artists", "albums", "songs"]) assert.deepEqual(dump(ours, t), dump(theirs, t), t);
  assert.equal(dump(ours, "downloads").length, 12);
  assert.deepEqual(dump(ours, "sqlite_sequence").find((r) => r.name === "songs"), { name: "songs", seq: 13 });
  const columns = (db, t) => db.prepare(`SELECT name FROM pragma_table_info('${t}')`).all().map((r) => r.name);
  for (const t of ["artists", "albums", "songs", "users", "downloads", "settings"]) assert.deepEqual(columns(ours, t), columns(theirs, t), t);
});

test("a large backup: statistics follow in the background, within the free daily allowance", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "albumsbot-")), "big.db");
  writeFileSync(file, gunzipSync(fixture("backup.db.gz")));
  const db = new DatabaseSync(file);
  db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 8000)
    INSERT INTO users (id, first_name) SELECT 10000 + i, 'مستخدم رقم ' || i || printf('%0100d', i) FROM n`);
  db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 30000)
    INSERT INTO downloads (user_id, song_id, album_id, source, kind) SELECT 10000 + i % 8000, 1, 1, 'bot', 'song' FROM n`);
  db.close();
  await restoreInChat(readFileSync(file));
  assert.ok(bot.texts().some((t) => t.includes("30012 rows")));
  assert.equal((await bot.sql("SELECT COUNT(*) AS n FROM users WHERE id BETWEEN 10001 AND 20000"))[0].n, 8000);
  const count = async () => (await bot.sql("SELECT COUNT(*) AS n FROM downloads"))[0].n;
  await bot.until(async () => (await count()) >= 20000, "statistics", 30000);
  await new Promise((r) => setTimeout(r, 2500));
  assert.equal(await count(), 20000); // the rest waits for tomorrow's allowance
  bot.calls.length = 0;
  await bot.msg(ADMIN, "/backup"); // and is still part of today's backups
  const doc2 = (await bot.until(() => bot.last("sendDocument"), "backup")).files.document;
  assert.equal(openDb(gunzipSync(doc2.data)).prepare("SELECT COUNT(*) AS n FROM downloads").get().n, 30012);
});

test("setup page: token check, restore by upload, connect and disconnect", async () => {
  assert.equal((await bot.setup("status", undefined, "nope")).status, 401);
  const status = await (await bot.setup("status")).json();
  assert.deepEqual([status.bot, status.connected, status.admins, status.counts.songs], ["AlbumsTestBot", false, 1, 0]);

  const checked = await (await bot.setup("restore", fixture("backup.db.gz"))).json();
  assert.equal(checked.backup.songs, 11);
  assert.equal((await bot.sql("SELECT COUNT(*) AS n FROM songs"))[0].n, 0);
  assert.equal((await bot.setup("restore?apply=1", fixture("backup.db.gz"))).status, 200);
  assert.equal((await bot.sql("SELECT COUNT(*) AS n FROM songs"))[0].n, 11);
  const bad = await bot.setup("restore?apply=1", Buffer.from("nope"));
  assert.deepEqual([bad.status, (await bad.json()).error], [400, "restore_err_format"]);
  assert.equal(bot.of("setWebhook").length, 0); // restoring never touches the live bot

  await bot.setup("connect");
  const hook = bot.last("setWebhook");
  assert.equal(hook.url, `${ORIGIN}/telegram/webhook`);
  assert.match(hook.secret_token, /^[0-9a-f]{64}$/);
  assert.equal(hook.drop_pending_updates, false);
  assert.equal(bot.last("setChatMenuButton").menu_button.web_app.url, `${ORIGIN}/app/`);
  assert.ok(bot.of("setMyCommands").some((c) => c.language_code === "ar" && c.scope?.chat_id === ADMIN));
  // Now the page is closed: even the right token gets nothing without a link from the bot.
  bot.key = "";
  assert.equal((await bot.setup("status")).status, 404);
  await bot.msg(USER, "/setup");
  assert.equal(bot.of("sendMessage").length, 0);
  await bot.msg(ADMIN, "/setup");
  const link = new URL(buttons(bot.last("sendMessage"))[0].url);
  assert.equal(link.origin + link.pathname, `${ORIGIN}/setup`);
  assert.equal((await bot.fetch(link.pathname + link.search)).status, 200);
  bot.key = link.searchParams.get("key");
  assert.equal((await bot.setup("status", undefined, "nope")).status, 401); // the link alone isn't enough
  assert.equal((await (await bot.setup("status")).json()).connected, true);
  const [until, sig] = bot.key.split(".");
  for (const bad of ["", "x", `${Number(until) + 9999}.${sig}`, `1.${sig}`]) {
    assert.equal((await bot.fetch(`/setup?key=${bad}`)).status, 404, bad);
  }
  await bot.setup("disconnect");
  bot.key = "";
  assert.equal((await (await bot.setup("status")).json()).connected, false);
  assert.ok(!JSON.stringify(status).includes(TOKEN));
});

test("scheduled backups run only while the bot is connected here, and only when due", async () => {
  const worker = await bot.mf.getWorker();
  await worker.scheduled({ cron: "*/10 * * * *" });
  assert.equal(bot.of("sendDocument").length, 0);
  await bot.setup("connect");
  await worker.scheduled({ cron: "*/10 * * * *" });
  assert.equal(bot.of("sendDocument").length, 1);
  await worker.scheduled({ cron: "*/10 * * * *" });
  assert.equal(bot.of("sendDocument").length, 1);
  await bot.sql("UPDATE settings SET value = CAST(value - 86400 AS TEXT) WHERE key = 'last_backup_at'");
  await worker.scheduled({ cron: "*/10 * * * *" });
  assert.equal(bot.of("sendDocument").length, 2);
});

test("a stranger can't use any setup action, and guessing is limited", async () => {
  for (const path of ["status", "restore", "restore?apply=1", "connect", "disconnect"]) {
    const r = await bot.setup(path, path.startsWith("restore") ? fixture("backup.db.gz") : undefined, "");
    assert.deepEqual([r.status, await r.json()], [401, { error: "Wrong token", code: "wrong_token" }], path);
  }
  const codes = [];
  for (let i = 0; i < 7; i++) codes.push((await bot.setup("status", undefined, `guess${i}`)).status);
  assert.deepEqual(codes, [401, 401, 401, 401, 401, 429, 429]);
  assert.equal((await bot.setup("status")).status, 200); // the owner isn't locked out
  assert.ok(!bot.calls.some((c) => /Webhook$/.test(c.method)));
  assert.equal((await bot.sql("SELECT COUNT(*) AS n FROM songs"))[0].n, 0);
});

test("without a bot token nothing works; SETUP_OPEN reopens a closed page", async () => {
  const none = await startBot({ BOT_TOKEN: "" });
  for (const path of ["status", "restore", "connect", "disconnect"]) assert.equal((await none.setup(path, undefined, "")).status, 503, path);
  await none.mf.dispose();
  const open = await startBot({ SETUP_OPEN: "1" });
  await open.setup("connect");
  assert.equal((await open.fetch("/setup")).status, 200);
  assert.equal((await open.setup("status")).status, 200);
  assert.equal((await open.setup("status", undefined, "x")).status, 401);
  await open.mf.dispose();
});

test("an old WEBAPP_URL variable can't send people to the old server", async () => {
  const copied = await startBot({ WEBAPP_URL: "https://old.example/app/" });
  await copied.setup("connect");
  assert.equal(copied.last("setChatMenuButton").menu_button.web_app.url, `${ORIGIN}/app/`);
  await copied.msg(ADMIN, "/admin");
  assert.equal(buttons(copied.last("sendMessage")).find((b) => b.web_app).web_app.url, `${ORIGIN}/app/?admin=1`);
  await copied.mf.dispose();
});

test("if the old server starts again, the bot is taken back and the admins are told once", async () => {
  const check = async () => (await bot.mf.getWorker()).scheduled({ cron: "*/10 * * * *" });
  bot.key = (await (await bot.setup("connect")).json()).key;
  await check();
  assert.equal(bot.of("setWebhook").length, 1); // nothing to repair
  assert.deepEqual(bot.of("setChatMenuButton").map((c) => [c.menu_button.text, c.menu_button.web_app.url]), [["الالبومات", `${ORIGIN}/app/`]]);

  bot.oldServerStarts();
  assert.equal((await (await bot.setup("status")).json()).menu, "https://old.example/app/");
  await check();
  const status = await (await bot.setup("status")).json();
  assert.deepEqual([status.connected, status.menu, status.app], [true, `${ORIGIN}/app/`, `${ORIGIN}/app/`]);
  bot.oldServerStarts();
  await check();
  assert.equal(bot.of("setWebhook").length, 3);
  assert.equal(bot.texts().filter((t) => t.includes("systemctl disable --now albumsbot")).length, 1);

  await bot.setup("disconnect"); // going back on purpose is respected
  bot.oldServerStarts();
  await check();
  assert.equal(bot.of("setWebhook").length, 3);
});

test("bots connected before the address was recorded get it from Telegram's next call", async () => {
  await bot.setup("connect");
  await bot.sql("UPDATE state SET value = '1' WHERE key = 'connected'");
  await bot.msg(USER, "/start");
  assert.equal((await bot.sql("SELECT value FROM state WHERE key = 'connected'"))[0].value, ORIGIN);
});

test("a bot lost to the old server before the address was recorded comes back by opening /setup", async () => {
  await bot.setup("connect");
  await bot.sql("UPDATE state SET value = '1' WHERE key = 'connected'");
  bot.oldServerStarts();
  assert.equal((await bot.fetch("/setup")).status, 404); // still closed
  assert.equal(bot.of("setWebhook").length, 2);
  assert.equal(bot.last("setChatMenuButton").menu_button.web_app.url, `${ORIGIN}/app/`);
});

test("a connected bot gets the right menu button by itself", async () => {
  await bot.setup("connect");
  await bot.sql("UPDATE state SET value = '1' WHERE key = 'connected'"); // connected before this version
  bot.setMenu("Open app", "https://old.example/app/");
  await bot.msg(USER, "/start"); // any message is enough
  const wanted = { type: "web_app", text: "الالبومات", web_app: { url: `${ORIGIN}/app/` } };
  assert.deepEqual(bot.menu(), wanted);
  bot.setMenu("الالبومات", "https://old.example/app/"); // later, by hand
  await (await bot.mf.getWorker()).scheduled({ cron: "*/10 * * * *" });
  assert.deepEqual(bot.menu(), wanted);
  assert.ok(!bot.texts().some((t) => t.includes("systemctl"))); // the bot wasn't taken, so no warning

  // The command menus are renewed once after an update that changed the commands.
  const check = async () => (await bot.mf.getWorker()).scheduled({ cron: "*/10 * * * *" });
  bot.calls.length = 0;
  await check();
  assert.equal(bot.of("setMyCommands").length, 0);
  await bot.sql("DELETE FROM state WHERE key = 'commands_set'");
  await check();
  assert.ok(bot.last("setMyCommands").commands.some((c) => c.command === "broadcast"));
  bot.calls.length = 0;
  await check();
  assert.equal(bot.of("setMyCommands").length, 0);
});
