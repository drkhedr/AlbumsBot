/** Videos of songs: links and stored files, in the chat, in the app's API and in backups. */
import assert from "node:assert/strict";
import { gunzipSync } from "node:zlib";
import { after, afterEach, before, test } from "node:test";
import { ADMIN, buttons, startBot, USER } from "./harness.mjs";

let bot;
before(async () => { bot = await startBot(); await bot.library(); });
after(() => bot.mf.dispose());
afterEach(() => { bot.calls.length = 0; });
const rows = () => bot.sql("SELECT * FROM song_videos ORDER BY song_id");
const find = (call, data) => buttons(call).find((b) => b.callback_data === data);
const link = (id, video_url) => bot.api(ADMIN, `/api/admin/songs/${id}`, { method: "PATCH", json: { video_url } });
const video = async (id) => (await (await bot.api(USER, `/api/songs/${id}`)).json()).video;

test("an admin adds a link and a video file in the chat, and listeners get both", async () => {
  await bot.tap(ADMIN, "nav:album:1:0");
  assert.ok(find(bot.last("editMessageText"), "adm:videos::1:0"));
  await bot.tap(ADMIN, "adm:videos::1:0");
  assert.ok(find(bot.last("editMessageText"), "adm:video::3:0"));
  await bot.tap(ADMIN, "adm:video::3:0");
  await bot.msg(ADMIN, "not a link");
  assert.match(bot.last("sendMessage").text, /isn't a link/);
  await bot.msg(ADMIN, "youtu.be/dQw4w9WgXcQ?t=43");
  await bot.msg(ADMIN, undefined, { video: { file_id: "vid3", file_size: 900e6 } });
  assert.match(bot.last("sendMessage").text, /youtu\.be\/dQw4w9WgXcQ[\s\S]*✅ saved/);
  await bot.msg(ADMIN, "/done");
  assert.ok(buttons(bot.last("sendMessage")).some((b) => b.text === "3. Song 3 🎬"));
  assert.deepEqual(await rows(), [{ song_id: 3, url: "https://youtu.be/dQw4w9WgXcQ?t=43", file_id: "vid3", kind: "video" }]);

  await bot.tap(USER, "song:3");
  const song = bot.last("sendAudio");
  assert.equal(buttons(song).find((b) => b.web_app).web_app.url, "https://bot.example.com/app/?song=3&video=1");
  assert.ok(find(song, "video:3"));
  await bot.tap(USER, "video:3");
  const sent = bot.last("sendVideo");
  assert.equal(sent.video, "vid3");
  assert.equal(sent.protect_content, true);
  await bot.tap(USER, "video:4");
  assert.match(bot.last("answerCallbackQuery").text, /no longer available/);
  await bot.tap(USER, "song:4");
  assert.equal(buttons(bot.last("sendAudio")).length, 2); // no video, so only share and open album
});

test("videos sent as files and videos without sound keep their own kind", async () => {
  await bot.tap(ADMIN, "adm:video::5:0");
  await bot.msg(ADMIN, undefined, { document: { file_id: "doc5", mime_type: "video/x-matroska" } });
  await bot.tap(USER, "video:5");
  assert.equal(bot.last("sendDocument").document, "doc5");
  await bot.msg(ADMIN, undefined, { animation: { file_id: "gif5" }, document: { file_id: "gif5", mime_type: "video/mp4" } });
  await bot.tap(USER, "video:5");
  assert.equal(bot.last("sendAnimation").animation, "gif5");
  await bot.tap(ADMIN, "adm:video_nofile::5:0");
  assert.equal((await rows()).length, 1);
  await bot.msg(ADMIN, "/cancel");
});

test("the app's API: YouTube links are recognised, bad ones refused", async () => {
  const id = "dQw4w9WgXcQ";
  for (const [url, want] of [
    [`https://www.youtube.com/watch?list=x&v=${id}&t=1m5s`, { id, start: 65, vertical: false }],
    [`https://m.youtube.com/shorts/${id}?si=a`, { id, start: 0, vertical: true }],
    [`https://music.youtube.com/watch?v=${id}`, { id, start: 0, vertical: false }],
    ["https://www.youtube.com/@artist", null], ["https://youtube.com.evil.example/watch?v=" + id, null], ["https://vimeo.com/1", null],
  ]) {
    assert.equal((await link(6, url)).status, 200, url);
    assert.deepEqual(await video(6), { url, youtube: want, file: false });
  }
  await bot.tap(USER, "song:6"); // not YouTube: a normal link button
  assert.ok(buttons(bot.last("sendAudio")).some((b) => b.url === "https://vimeo.com/1"));
  for (const bad of ["javascript:alert(1)", "http://localhost/x", "hello", "https://a:b@c.com/", "tg://user?id=1"]) assert.equal((await link(6, bad)).status, 400, bad);
  assert.equal((await link(6, "")).status, 200);
  assert.equal(await video(6), null);
  await bot.api(ADMIN, "/api/admin/songs/3", { method: "PATCH", json: { title: "Song 3", track_no: 3 } });
  assert.equal((await video(3)).file, true); // other edits leave the video alone
  const album = await (await bot.api(USER, "/api/albums/1")).json();
  assert.equal(album.songs[2].video.youtube.start, 43);
  assert.ok(!JSON.stringify(album).includes("vid3"));
});

test("the app sends the stored video, and asks an admin for one in the chat", async () => {
  assert.equal((await bot.api(USER, "/api/songs/3/video", { method: "POST" })).status, 200);
  assert.equal(bot.last("sendVideo").chat_id, USER);
  assert.equal((await bot.api(USER, "/api/songs/4/video", { method: "POST" })).status, 404);
  assert.equal((await bot.api(USER, "/api/admin/songs/7/video/ask", { method: "POST" })).status, 403);
  await bot.api(ADMIN, "/api/admin/songs/7/video/ask", { method: "POST" });
  await bot.msg(ADMIN, undefined, { video: { file_id: "vid7" } });
  assert.equal((await video(7)).file, true);
  await bot.api(ADMIN, "/api/admin/songs/7/video", { method: "DELETE" });
  assert.equal(await video(7), null);
  await bot.msg(ADMIN, "/done");
});

test("the page may show YouTube's player and tells it the domain; /setup tells nobody", async () => {
  const app = (await bot.fetch("/app/")).headers;
  assert.match(app.get("content-security-policy"), /frame-src https:\/\/www\.youtube-nocookie\.com/);
  assert.equal(app.get("referrer-policy"), "strict-origin-when-cross-origin");
  assert.equal((await bot.fetch("/setup")).headers.get("referrer-policy"), "no-referrer");
});

test("backups carry videos, and deleting a song deletes its video", async () => {
  const before = await rows();
  assert.equal(before.length, 1);
  await bot.msg(ADMIN, "/backup");
  const file = await bot.until(() => bot.last("sendDocument"), "backup");
  const bytes = file.files.document.data;
  assert.ok(gunzipSync(bytes).includes("vid3"));
  await bot.sql("DELETE FROM song_videos");
  bot.files.bk = bytes;
  await bot.msg(ADMIN, undefined, { document: { file_id: "bk", file_name: "albums-backup-x.db.gz" } });
  await bot.until(() => bot.of("sendMessage").find((c) => find(c, "adm:restore_ok::0:0")), "confirmation");
  await bot.tap(ADMIN, "adm:restore_ok::0:0");
  await bot.until(() => bot.texts().some((t) => /Backup restored/.test(t)), "restore");
  assert.deepEqual(await rows(), before);
  await bot.sql("DELETE FROM songs WHERE id = 3");
  assert.equal((await rows()).length, 0);
});
