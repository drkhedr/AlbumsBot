/** The chat interface, end to end. */
import assert from "node:assert/strict";
import { after, afterEach, before, test } from "node:test";
import { ADMIN, buttons, startBot, USER } from "./harness.mjs";

let bot;
before(async () => { bot = await startBot(); await bot.library(); });
after(() => bot.mf.dispose());
afterEach(() => { bot.calls.length = 0; bot.fail.length = 0; });

test("webhook calls without Telegram's secret are refused", async () => {
  assert.equal((await bot.update({ message: { text: "/start" } }, "wrong")).status, 403);
  assert.equal(bot.calls.length, 0);
});

test("with one artist /start shows the albums, in the user's language", async () => {
  await bot.msg(USER, "/start", { lang: "en" });
  const m = bot.last("sendMessage");
  assert.match(m.text, /^👋 Hi U2000!/);
  const labels = buttons(m).map((b) => b.text);
  assert.ok(labels.includes("💿 First Album · 2020 (12)"));
  assert.ok(!labels.some((l) => l.includes("Admin")));
  assert.equal(buttons(m).find((b) => b.web_app).web_app.url, "https://bot.example.com/app/?artist=1");
  await bot.msg(2001, "/start", { lang: "ar-EG" });
  assert.match(bot.last("sendMessage").text, /^👋 أهلًا U2001/);
});

test("album pages, a protected song with a share link, and a long album in the background", async () => {
  await bot.tap(USER, "nav:album:1:0"); // same format as buttons sent by the server version
  const labels = buttons(bot.last("editMessageText")).map((b) => b.text);
  assert.equal(labels[0], "⬇️ Get all 12 songs");
  assert.ok(labels.includes("1/2") && labels.includes("▶️"));

  await bot.tap(USER, "song:3");
  const audio = bot.last("sendAudio");
  assert.equal(audio.audio, "file3");
  assert.equal(audio.protect_content, true);
  assert.match(decodeURIComponent(buttons(audio)[0].url), /t\.me\/AlbumsTestBot\?start=song_3/);

  await bot.tap(USER, "all:1");
  await bot.until(() => bot.texts().some((t) => t.startsWith("✅ Sent 12 songs")), "the rest of the album");
  assert.deepEqual(bot.of("sendMediaGroup").map((c) => c.media.map((m) => m.media)),
    [Array.from({ length: 10 }, (_, i) => `file${i + 1}`), ["file11", "file12"]]);
  assert.ok(bot.of("sendMediaGroup").every((c) => c.protect_content));
  const rows = await bot.sql("SELECT kind, COUNT(*) AS n, COUNT(DISTINCT created_at) AS t FROM downloads WHERE user_id = ? GROUP BY kind ORDER BY kind", USER);
  assert.deepEqual(rows, [{ kind: "album", n: 12, t: 1 }, { kind: "song", n: 1, t: 1 }]);
});

test("a flood limit in the middle of an album is waited out, without repeats", async () => {
  let hit = 0;
  bot.fail.push((c) => c.method === "sendMediaGroup" && c.media.length === 2 && ++hit === 1
    && { status: 429, body: { description: "Too Many Requests", parameters: { retry_after: 1 } } });
  await bot.tap(2002, "all:1");
  await bot.until(() => bot.texts().some((t) => t.startsWith("✅ Sent 12")), "delivery");
  assert.deepEqual(bot.of("sendMediaGroup").map((c) => c.media.length), [10, 2, 2]);
});

test("deep links open songs, albums and artists; dead links fall back to the library", async () => {
  await bot.msg(USER, "/start song_5");
  assert.equal(bot.last("sendAudio").audio, "file5");
  await bot.msg(USER, "/start album_1");
  assert.match(bot.last("sendMessage").text, /First Album/);
  await bot.msg(USER, "/start song_999");
  assert.ok(bot.texts().some((t) => t.includes("no longer available")));
  assert.match(bot.last("sendMessage").text, /👋/);
});

test("search, also for long Arabic text", async () => {
  await bot.sql("UPDATE albums SET title = 'أغنيات من زمن الفن الجميل والطرب الأصيل' WHERE id = 2");
  await bot.msg(USER, "SONG 12");
  assert.deepEqual(buttons(bot.last("sendMessage")).map((b) => b.callback_data).filter(Boolean), ["song:12"]);
  await bot.msg(USER, "أغنيات من زمن الفن الجميل والطرب"); // over D1's 50-byte LIKE limit
  assert.equal(buttons(bot.last("sendMessage"))[0].callback_data, "nav:album:2:0");
  await bot.msg(USER, "100%");
  assert.match(bot.last("sendMessage").text, /Nothing found/);
});

test("/language is remembered", async () => {
  await bot.tap(USER, "lang:ar", "en");
  await bot.msg(USER, "/start", { lang: "en" });
  assert.match(bot.last("sendMessage").text, /أهلًا/);
  await bot.tap(USER, "lang:auto", "en");
  await bot.msg(USER, "/start", { lang: "en" });
  assert.match(bot.last("sendMessage").text, /Hi U2000/);
});

test("listeners can't use admin commands or buttons", async () => {
  await bot.msg(USER, "/admin");
  await bot.msg(USER, "/restore");
  assert.equal(bot.of("sendMessage").length, 0);
  await bot.tap(USER, "adm:del_ok:artist:1:0");
  assert.equal((await bot.sql("SELECT COUNT(*) AS n FROM artists"))[0].n, 1);
});

test("an admin adds an artist, an album and songs, and deletes one", async () => {
  await bot.msg(ADMIN, "/admin");
  assert.match(bot.last("sendMessage").text, /Admin panel/);
  await bot.tap(ADMIN, "adm:add_artist::0:0");
  await bot.msg(ADMIN, "New <Artist>");
  await bot.msg(ADMIN, undefined, { photo: [{ file_id: "s" }, { file_id: "big" }] });
  const [artist] = await bot.sql("SELECT * FROM artists WHERE name = 'New <Artist>'");
  assert.equal(artist.photo_file_id, "big");

  await bot.tap(ADMIN, "adm:add_album::0:0"); // two artists now: asks which
  assert.ok(buttons(bot.last("sendMessage")).some((b) => b.callback_data === `adm:pick:album_artist:${artist.id}:0`));
  await bot.tap(ADMIN, `adm:pick:album_artist:${artist.id}:0`);
  await bot.msg(ADMIN, "Debut");
  await bot.msg(ADMIN, "soon");
  assert.match(bot.last("sendMessage").text, /send a year/);
  await bot.msg(ADMIN, "1999");
  await bot.msg(ADMIN, "/skip");
  const [album] = await bot.sql("SELECT * FROM albums WHERE title = 'Debut'");
  assert.equal(album.year, 1999);

  // Sent together: every song gets its own number.
  await Promise.all(Array.from({ length: 8 }, (_, i) => bot.msg(ADMIN, undefined, { audio: { file_id: `a${i}`, file_unique_id: `u${i}`, duration: 60, title: `T${i}` } })));
  await bot.msg(ADMIN, undefined, { document: { file_id: "doc", file_name: "09. Outro.flac", mime_type: "audio/flac" } });
  await bot.msg(ADMIN, "/done");
  assert.ok(bot.texts().includes("🎉 Added 9 songs."));
  const songs = await bot.sql("SELECT * FROM songs WHERE album_id = ? ORDER BY track_no", album.id);
  assert.deepEqual(songs.map((s) => s.track_no), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.equal(songs[8].title, "09. Outro");

  await bot.tap(ADMIN, `adm:del:song:${songs[0].id}:0`);
  await bot.tap(ADMIN, `adm:del_ok:song:${songs[0].id}:0`);
  assert.equal((await bot.sql("SELECT COUNT(*) AS n FROM songs WHERE album_id = ?", album.id))[0].n, 8);
  await bot.tap(ADMIN, `adm:del_ok:artist:${artist.id}:0`);
  assert.equal((await bot.sql("SELECT COUNT(*) AS n FROM songs WHERE album_id = ?", album.id))[0].n, 0);
});

test("the start message keeps its formatting; broken HTML falls back to the default", async () => {
  await bot.tap(ADMIN, "adm:start_msg:en:0:0");
  await bot.msg(ADMIN, "🎵 Hi {name} & all", { entities: [{ type: "bold", offset: 3, length: 9 }, { type: "italic", offset: 6, length: 6 }] });
  await bot.msg(USER, "/start");
  assert.ok(bot.last("sendMessage").text.startsWith("🎵 <b>Hi <i>U2000</i></b> &amp; all\n\n"));
  bot.fail.push((c) => c.method === "sendMessage" && c.text.includes("&amp; all") && { status: 400, body: { description: "can't parse entities" } });
  await bot.msg(USER, "/start");
  assert.match(bot.last("sendMessage").text, /^👋 Hi U2000/);
  await bot.tap(ADMIN, "adm:start_msg:en:0:0");
  await bot.msg(ADMIN, "/reset");
  assert.equal((await bot.sql("SELECT COUNT(*) AS n FROM settings WHERE key LIKE 'start%'"))[0].n, 0);
});

test("every text exists in both languages, with the same placeholders", async () => {
  const { STRINGS } = await import("../src/strings.ts");
  assert.deepEqual(Object.keys(STRINGS.en).sort(), Object.keys(STRINGS.ar).sort());
  const vars = (s) => [...new Set(s.match(/\{\w+\}/g) ?? [])].sort();
  for (const k of Object.keys(STRINGS.en)) assert.deepEqual(vars(STRINGS.ar[k]), vars(STRINGS.en[k]), k);
});
