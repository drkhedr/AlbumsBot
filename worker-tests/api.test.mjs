/** The Mini App: pages, login and API. */
import assert from "node:assert/strict";
import { after, afterEach, before, test } from "node:test";
import { ADMIN, initData, startBot, USER } from "./harness.mjs";

let bot;
before(async () => { bot = await startBot(); await bot.library(); });
after(() => bot.mf.dispose());
afterEach(() => { bot.calls.length = 0; });
const get = async (uid, path) => (await bot.api(uid, path)).json();

test("pages are served with security headers", async () => {
  const root = await bot.fetch("/");
  assert.equal(root.headers.get("Location"), "/app/");
  for (const [path, text] of [["/app/?album=1", "telegram-web-app.js"], ["/app/static/app.js", "Mini App"], ["/setup", "setup.js"]]) {
    const r = await bot.fetch(path);
    assert.equal(r.status, 200, path);
    assert.ok((await r.text()).includes(text), path);
    assert.match(r.headers.get("Content-Security-Policy"), /script-src 'self' https:\/\/telegram\.org/);
    assert.equal(r.headers.get("X-Content-Type-Options"), "nosniff");
  }
  assert.equal((await bot.fetch("/app/nope")).status, 404);
});

test("the font is served and kept by the browser", async () => {
  const r = await bot.fetch("/app/static/fonts/plex-arabic-400.woff2");
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("Content-Type"), "font/woff2");
  assert.match(r.headers.get("Cache-Control"), /immutable/);
  assert.equal(Buffer.from(await r.arrayBuffer()).subarray(0, 4).toString(), "wOF2");
  const missing = await bot.fetch("/app/static/fonts/nope.woff2");
  assert.equal(missing.status, 404);
  assert.doesNotMatch(missing.headers.get("Cache-Control") ?? "", /immutable/);
});

test("login data is checked", async () => {
  const call = async (data) => {
    const r = await bot.fetch("/api/me", { headers: { "X-Telegram-Init-Data": data } });
    return [r.status, (await r.json()).code];
  };
  const user = JSON.stringify({ id: USER });
  assert.deepEqual(await call(""), [401, "unauthorized"]);
  assert.deepEqual(await call(initData({ user }, { token: "1:other" })), [401, "unauthorized"]);
  assert.deepEqual(await call(initData({ user }).replace("2000", "1000")), [401, "unauthorized"]);
  assert.deepEqual(await call(`${initData({ user })}&user=x`), [401, "unauthorized"]);
  assert.deepEqual(await call(initData({ user }, { at: Date.now() / 1000 + 3600 })), [401, "unauthorized"]);
  assert.deepEqual(await call(initData({ user: '{"id":"1"}' })), [401, "unauthorized"]);
  assert.deepEqual(await call(initData({ user }, { at: Date.now() / 1000 - 7200 })), [401, "expired"]);
  assert.deepEqual(await call(initData({ user })), [200, undefined]);
  assert.deepEqual(await (await bot.fetch("/api/public/bot")).json(), { bot_username: "AlbumsTestBot" });
});

test("browse, search and send", async () => {
  assert.deepEqual((await get(USER, "/api/me")).is_admin, false);
  const artist = await get(USER, "/api/artists/1");
  assert.deepEqual(artist.albums.map((a) => [a.title, a.song_count]), [["First Album", 12], ["Second", 0]]);
  const album = await get(USER, "/api/albums/1");
  const { play_url, ...song } = album.songs[0];
  assert.match(play_url, /^\/api\/play\/1\?/);
  assert.deepEqual(song, { id: 1, title: "Song 1", track_no: 1, duration: null, video: null });
  assert.equal((await get(USER, "/api/search?q=song+12")).songs[0].id, 12);
  assert.equal((await get(USER, "/api/songs/4")).album_title, "First Album");
  assert.equal((await bot.api(USER, "/api/songs/99")).status, 404);

  assert.deepEqual(await (await bot.api(USER, "/api/send", { json: { song_ids: [2, 1] } })).json(), { sent: 2 });
  assert.deepEqual(bot.last("sendMediaGroup").media.map((m) => m.media), ["file1", "file2"]);
  for (const bad of [{}, { song_ids: "1" }, { song_ids: ["x"] }, { song_ids: Array(201).fill(1) }]) {
    assert.equal((await bot.api(USER, "/api/send", { json: bad })).status, 400, JSON.stringify(bad));
  }
  assert.equal((await bot.api(USER, "/api/send", { method: "POST", body: "x".repeat(70_000) })).status, 413);
});

test("a user who never pressed Start gets a clear answer", async () => {
  bot.fail.push((c) => c.method === "sendAudio" && { status: 403, body: { description: "Forbidden" } });
  const r = await bot.api(2050, "/api/send", { json: { song_ids: [1] }, lang: "ar" });
  bot.fail.length = 0;
  assert.equal(r.status, 403);
  assert.match((await r.json()).error, /افتح محادثة البوت/);
});

test("sending is limited per user", async () => {
  const codes = [];
  for (let i = 0; i < 11; i++) codes.push((await bot.api(2060, "/api/send", { json: { song_ids: [1] } })).status);
  assert.deepEqual(codes, [...Array(10).fill(200), 429]);
});

test("language choice", async () => {
  assert.equal((await get(USER, "/api/me")).lang, "en");
  await bot.api(USER, "/api/me/lang", { method: "PUT", json: { lang: "ar" } });
  assert.deepEqual([(await get(USER, "/api/me")).lang, (await get(USER, "/api/me")).lang_choice], ["ar", "ar"]);
  assert.equal((await bot.api(USER, "/api/me/lang", { method: "PUT", json: { lang: "xx" } })).status, 400);
  await bot.api(USER, "/api/me/lang", { method: "PUT", json: { lang: "auto" } });
});

test("covers need their signed link, and file ids stay private", async () => {
  await bot.sql("UPDATE artists SET photo_file_id = 'secret-file' WHERE id = 1");
  bot.files["secret-file"] = Buffer.from("jpeg");
  const body = await (await bot.api(USER, "/api/artists")).text();
  assert.ok(!body.includes("secret-file"));
  const url = JSON.parse(body)[0].cover_url;
  const r = await bot.fetch(url);
  assert.equal(await r.text(), "jpeg");
  assert.match(r.headers.get("Cache-Control"), /immutable/);
  assert.equal((await bot.fetch("/api/cover/artist/1")).status, 404);
  assert.equal((await bot.fetch("/api/cover/artist/1?s=00")).status, 404);
});

test("admin: add, upload, edit, delete", async () => {
  assert.equal((await bot.api(USER, "/api/admin/stats")).status, 403);
  const form = new FormData();
  form.set("name", "Web Artist");
  form.set("photo", new File(["png"], "a.png"));
  const post = async (path, body, init = {}) => {
    const enc = new Response(body);
    const data = Buffer.from(await enc.arrayBuffer());
    const r = await bot.api(ADMIN, path, { method: "POST", ...init, body: data, headers: { "Content-Type": enc.headers.get("Content-Type"), "Content-Length": String(data.length) } });
    return [r.status, await r.json()];
  };
  const [, { id: artistId }] = await post("/api/admin/artists", form);
  assert.equal(Number(bot.last("sendPhoto").chat_id), ADMIN);
  assert.match((await bot.sql("SELECT photo_file_id AS p FROM artists WHERE id = ?", artistId))[0].p, /^pho/);
  const { id: albumId } = await (await bot.api(ADMIN, "/api/admin/albums", { json: { artist_id: artistId, title: "LP", year: 2024 } })).json();

  const song = new FormData();
  song.set("album_id", String(albumId));
  const audio = Buffer.alloc(3_000_000, 7);
  song.set("file", new File([audio], "01 - أغنية.mp3", { type: "audio/mpeg" }));
  const [status, added] = await post(`/api/admin/songs?${new URLSearchParams({ album_id: albumId, filename: "01 - أغنية.mp3" })}`, song);
  assert.equal(status, 200);
  assert.equal(added.title, "01 - أغنية");
  const sent = bot.last("sendAudio");
  assert.deepEqual([sent.audio, sent.performer, Number(sent.chat_id)], ["attach://file", "Web Artist", ADMIN]);
  assert.ok(sent.files.file.data.equals(audio)); // passed through unchanged

  await bot.api(ADMIN, `/api/admin/songs/${added.id}`, { method: "PATCH", json: { title: "Opening", track_no: 3 } });
  assert.deepEqual((await bot.sql("SELECT title, track_no FROM songs WHERE id = ?", added.id))[0], { title: "Opening", track_no: 3 });
  await bot.api(ADMIN, `/api/admin/albums/${albumId}`, { method: "PATCH", json: { year: "" } });
  assert.equal((await bot.sql("SELECT year FROM albums WHERE id = ?", albumId))[0].year, null);
  assert.equal((await bot.api(ADMIN, "/api/admin/albums", { json: { title: "x" } })).status, 400);
  await bot.api(ADMIN, `/api/admin/artists/${artistId}`, { method: "DELETE" });
  assert.equal((await bot.sql("SELECT COUNT(*) AS n FROM songs WHERE id = ?", added.id))[0].n, 0);
});

test("admin: statistics and start messages", async () => {
  await bot.api(2070, "/api/send", { json: { album_ids: [1] } });
  await bot.until(async () => (await get(ADMIN, "/api/admin/stats")).downloads.full_albums === 1, "album in statistics");
  const s = await get(ADMIN, "/api/admin/stats");
  assert.equal(s.top_albums[0].title, "First Album");
  assert.equal(s.daily.length, 1);
  assert.equal(s.recent_users.find((u) => u.id === 2070).downloads, 12);
  assert.ok(s.users.total >= 5 && s.users.new_today === s.users.total);

  const put = (json) => bot.api(ADMIN, "/api/admin/settings", { method: "PUT", json });
  assert.equal((await put({ lang: "ar", start_message: "<b>أهلًا</b> {name}" })).status, 200);
  assert.equal(bot.last("sendMessage").disable_notification, true);
  assert.equal((await get(ADMIN, "/api/admin/settings")).start_messages.ar, "<b>أهلًا</b> {name}");
  bot.fail.push((c) => c.method === "sendMessage" && { status: 400, body: { description: "can't parse" } });
  assert.equal((await put({ lang: "ar", start_message: "<b>" })).status, 400);
  bot.fail.length = 0;
  assert.equal((await (await put({ lang: "ar", start_message: "" })).json()).reset, true);
});
