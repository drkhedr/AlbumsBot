/** Playing songs inside the Mini App. */
import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { gunzipSync } from "node:zlib";
import { ADMIN, startBot, TOKEN, USER } from "./harness.mjs";

let bot;
const audio = Buffer.from(Array.from({ length: 300_000 }, (_, i) => (i * 7 + (i >> 8)) % 256));
before(async () => { bot = await startBot(); await bot.library(); });
after(() => bot.mf.dispose());
beforeEach(() => { bot.calls.length = 0; bot.fileRequests.length = 0; bot.ranges = false; });

const album = async () => (await bot.api(USER, "/api/albums/1")).json();
const link = async (i) => (await album()).songs[i].play_url;
const range = (url, r) => bot.fetch(url, r ? { headers: { Range: r } } : {});
const bytes = async (r) => Buffer.from(await r.arrayBuffer());

test("albums and search results carry play links, without file ids", async () => {
  const songs = (await album()).songs;
  assert.match(songs[0].play_url, /^\/api\/play\/1\?u=2000&e=\d+&s=[0-9a-f]{20}$/);
  const found = await (await bot.api(USER, "/api/search?q=song+12")).json();
  assert.match(found.songs[0].play_url, /^\/api\/play\/12\?/);
  assert.ok(!JSON.stringify([songs, found]).includes("file1"));
});

for (const ranges of [false, true]) {
  test(`plays and seeks when Telegram ${ranges ? "answers" : "ignores"} ranges`, async () => {
    bot.ranges = ranges;
    bot.files[`file${ranges ? 2 : 1}`] = audio;
    const url = await link(ranges ? 1 : 0);
    const whole = await range(url);
    assert.equal(whole.status, 200);
    assert.equal(whole.headers.get("Accept-Ranges"), "bytes");
    assert.equal(whole.headers.get("Content-Length"), "300000");
    assert.ok((await bytes(whole)).equals(audio));
    for (const [asked, start, end] of [["bytes=0-1", 0, 1], ["bytes=0-", 0, 299999], ["bytes=200001-", 200001, 299999],
      ["bytes=70000-270000", 70000, 270000], ["bytes=299999-900000", 299999, 299999], ["bytes=-10", 299990, 299999]]) {
      const r = await range(url, asked);
      assert.equal(r.status, 206, asked);
      assert.equal(r.headers.get("Content-Range"), `bytes ${start}-${end}/300000`, asked);
      assert.equal(r.headers.get("Content-Length"), String(end - start + 1), asked);
      assert.equal(r.headers.get("Content-Type"), "audio/mpeg");
      assert.ok(!JSON.stringify([...r.headers]).includes(TOKEN.split(":")[1]));
      assert.ok((await bytes(r)).equals(audio.subarray(start, end + 1)), asked);
    }
    assert.equal((await range(url, "bytes=300000-")).status, 416);
    assert.equal(bot.of("getFile").length, 1); // the file's address is remembered
  });
}

test("a forgotten file address is asked for again", async () => {
  bot.files.file3 = audio;
  const url = await link(2);
  await bytes(await range(url));
  delete bot.files.file3;
  assert.equal((await range(url)).status, 502);
  assert.equal(bot.of("getFile").length, 2);
  bot.files.file3 = audio;
  assert.equal((await bytes(await range(url))).length, audio.length);
});

test("songs over Telegram's 20 MB limit get a clear answer", async () => {
  bot.fail.push((c) => c.method === "getFile" && { status: 400, body: { description: "Bad Request: file is too big" } });
  const r = await range(await link(3), "bytes=0-0");
  bot.fail.length = 0;
  assert.deepEqual([r.status, (await r.json()).code], [413, "too_big"]);
});

test("only a fresh, unchanged link plays, and not as a page", async () => {
  bot.files.file5 = audio;
  const url = await link(4);
  for (const bad of ["/api/play/5", url.replace("/5?", "/6?"), url.replace("u=2000", "u=2001"), url.replace(/e=\d/, "e=9"), url.slice(0, -1)]) {
    assert.equal((await bot.fetch(bad)).status, 404, bad);
  }
  assert.equal((await bot.fetch(url, { headers: { "Sec-Fetch-Dest": "document" } })).status, 404);
  assert.equal(bot.calls.length, 0);
  await bot.sql("DELETE FROM songs WHERE id = 5");
  assert.equal((await bot.fetch(url)).status, 404);
});

for (const ranges of [false, true]) {
  test(`a song stored in pieces plays as one (Telegram ${ranges ? "answers" : "ignores"} ranges)`, async () => {
    bot.ranges = ranges;
    const parts = [];
    for (let at = 0; at < audio.length; at += 130_000) {
      const fd = new FormData();
      fd.set("file", new File([audio.subarray(at, at + 130_000)], "part.bin"));
      const enc = new Response(fd);
      const body = Buffer.from(await enc.arrayBuffer());
      const r = await bot.api(ADMIN, "/api/admin/pieces", { method: "POST", body,
        headers: { "Content-Type": enc.headers.get("Content-Type"), "Content-Length": String(body.length) } });
      assert.equal(r.status, 200);
      parts.push((await r.json()).part);
    }
    assert.deepEqual(parts.map((p) => p[1]), [130_000, 130_000, 40_000]);
    const save = (uid, json) => bot.api(uid, "/api/admin/songs/7/pieces", { method: "PUT", json });
    assert.equal((await save(USER, { ext: "flac", parts })).status, 403);
    for (const bad of [{ ext: "exe", parts }, { ext: "flac", parts: [] }, { ext: "flac", parts: [["x", 0]] }]) assert.equal((await save(ADMIN, bad)).status, 400);
    assert.equal((await save(ADMIN, { ext: "FLAC", parts })).status, 200);

    const url = (await album()).songs.find((s) => s.id === 7).play_url;
    const whole = await range(url);
    assert.deepEqual([whole.status, whole.headers.get("Content-Type"), whole.headers.get("Content-Length")], [200, "audio/flac", "300000"]);
    assert.ok((await bytes(whole)).equals(audio));
    for (const [start, end] of [[0, 1], [129_999, 130_000], [100, 299_999], [130_000, 259_999], [200_000, 270_000], [299_999, 299_999]]) {
      const r = await range(url, `bytes=${start}-${end}`);
      assert.equal(r.headers.get("Content-Range"), `bytes ${start}-${end}/300000`);
      assert.ok((await bytes(r)).equals(audio.subarray(start, end + 1)), `${start}-${end}`);
    }
  });
}

test("songs that still need pieces are listed for the admin", async () => {
  bot.fail.push((c) => c.method === "getFile" && ["file9", "file7"].includes(c.file_id) && { status: 400, body: { description: "Bad Request: file is too big" } });
  assert.equal((await bot.api(USER, "/api/admin/large-songs")).status, 403);
  const list = async (after) => (await bot.api(ADMIN, `/api/admin/large-songs?after=${after}`)).json();
  assert.deepEqual(await list(0), { songs: [{ id: 9, title: "Song 9", file_id: "file9" }], next: null }); // 7 has pieces
  assert.deepEqual((await list(9)).songs, []);
  bot.fail.length = 0;
});

test("pieces are part of backups and go away with their song", async () => {
  await bot.msg(ADMIN, "/backup");
  const file = await bot.until(() => bot.last("sendDocument")?.files.document, "backup");
  assert.ok(gunzipSync(file.data).includes("song_parts"));
  assert.ok(gunzipSync(file.data).includes('[["doc'));
  await bot.sql("DELETE FROM songs WHERE id = 7");
  assert.equal((await bot.sql("SELECT COUNT(*) AS n FROM song_parts"))[0].n, 0);
});
