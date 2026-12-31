/** The admin panel in the Mini App: overview, sorting and moving songs, user groups, donations, richer broadcasts. */
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { ADMIN, buttons, startBot, USER } from "./harness.mjs";

let bot;
beforeEach(async () => { bot = await startBot(); await bot.library(); });
afterEach(() => bot.mf.dispose());

const get = async (path) => (await bot.api(ADMIN, `/api/admin/${path}`)).json();
const send = (path, json, method = "POST") => bot.api(ADMIN, `/api/admin/${path}`, { json, method });
const songs = async (album) => (await bot.sql("SELECT id FROM songs WHERE album_id = ? ORDER BY track_no, id", album)).map((s) => s.id);
const seq = (n) => Array.from({ length: n }, (_, i) => i + 1);

test("only admins reach the panel's endpoints", async () => {
  for (const [path, json, method] of [["overview"], ["donations"], ["albums/1"], ["donations/1/refund", {}], ["songs/move", { song_ids: [1], album_id: 2 }],
    ["songs/delete", { song_ids: [1] }], ["albums/1/order", { song_ids: seq(12) }, "PUT"]]) {
    assert.equal((await bot.api(USER, `/api/admin/${path}`, { json, method })).status, 403, path);
  }
  assert.equal((await songs(1)).length, 12);
});

test("songs are sorted, moved and deleted together", async () => {
  const order = seq(12).reverse();
  assert.equal((await send("albums/1/order", { song_ids: order }, "PUT")).status, 200);
  assert.deepEqual(await songs(1), order);
  // Not exactly the album's songs: somebody else changed it meanwhile.
  for (const bad of [order.slice(1), [...order.slice(1), 11], [...order, 99]]) {
    assert.equal((await send("albums/1/order", { song_ids: bad }, "PUT")).status, 409);
  }
  assert.deepEqual(await (await send("songs/move", { song_ids: [5, 3], album_id: 2 })).json(), { moved: 2 });
  assert.deepEqual(await (await send("songs/move", { song_ids: [9, 3], album_id: 2 })).json(), { moved: 1 }); // 3 is already there
  assert.deepEqual(await songs(2), [5, 3, 9]);
  assert.equal((await send("songs/move", { song_ids: [1], album_id: 99 })).status, 404);
  assert.equal((await send("songs/delete", { song_ids: [5, 12] })).status, 200);
  assert.deepEqual([await songs(2), (await songs(1)).length], [[3, 9], 8]);
  assert.equal((await send("songs/delete", { song_ids: "all" })).status, 400);

  await bot.sql("INSERT INTO artists (id, name) VALUES (2, 'Other')");
  assert.equal((await send("albums/2", { artist_id: 2 }, "PATCH")).status, 200);
  assert.equal((await get("albums/2")).artist_name, "Other");
  assert.equal((await send("albums/2", { artist_id: 7 }, "PATCH")).status, 400);
});

test("the overview compares a period with the one before, in the admin's own days", async () => {
  const log = (song, user, at) => bot.sql(`INSERT INTO downloads (user_id, song_id, album_id, source, kind, created_at) VALUES (?, ?, 1, 'bot', 'song', ${at})`, user, song);
  await log(1, 5000, "datetime('now')");
  await log(1, 5001, "datetime('now')");
  await log(2, 5000, "datetime('now', '-3 days')");
  await log(2, 5000, "datetime('now', '-10 days')");
  await log(3, 5000, "datetime('now', '-40 days')");
  await bot.sql("INSERT INTO donations (user_id, amount, charge_id, refunded_at) VALUES (5000, 50, 'a', NULL), (5000, 9, 'b', 'x')");
  const week = await get("overview?days=7&tz=120");
  assert.deepEqual([week.downloads, week.stars], [{ now: 3, before: 1, people: 2, people_before: 1 }, { now: 50, before: 0 }]);
  assert.deepEqual(week.top_songs.map((s) => [s.id, s.album_id, s.downloads]), [[1, 1, 2], [2, 1, 1]]);
  assert.equal(week.daily.at(-1).day, new Date(Date.now() + 120 * 60_000).toISOString().slice(0, 10));
  assert.deepEqual([week.daily.at(-1).downloads, week.daily.at(-1).people], [2, 2]);
  assert.equal((await get("overview?days=90")).downloads.now, 5);
  assert.deepEqual(week.attention.no_cover.map((a) => a.id), [2, 1]);
  assert.deepEqual(week.attention.empty.map((a) => a.id), [2]);
  assert.equal(week.last_backup_at, null);
  assert.equal((await bot.api(ADMIN, "/api/admin/overview?days=5000")).status, 400);
  assert.equal((await get("albums/1")).songs[0].downloads, 2);
});

test("user groups, sorting, and what one user got", async () => {
  await bot.sql(`INSERT INTO users (id, first_name, joined_at, last_seen) VALUES
    (5000, 'Old', '2020-01-01 00:00:00', '2020-01-02 00:00:00'), (5001, 'New', datetime('now'), datetime('now')), (5002, 'Back', '2020-01-01 00:00:00', datetime('now'))`);
  await bot.sql("INSERT INTO user_status (user_id, blocked, unreachable) VALUES (5000, 0, 1), (5002, 1, 0)");
  await bot.sql("INSERT INTO donations (user_id, amount, charge_id, refunded_at) VALUES (5002, 5, 'a', NULL), (5001, 5, 'b', 'x')");
  await bot.sql("INSERT INTO downloads (user_id, song_id, album_id, source, kind, created_at) SELECT 5000, id, 1, 'bot', 'album', '2020-01-01 10:00:00' FROM songs");
  await bot.sql("INSERT INTO downloads (user_id, song_id, album_id, source, kind, created_at) VALUES (5000, 4, 1, 'bot', 'song', '2020-01-02 10:00:00')");
  const ids = async (qs) => (await get(`users?${qs}`)).users.map((u) => u.id).filter((id) => id >= 5000).sort();
  assert.deepEqual(await ids("filter=new"), [5001]);
  assert.deepEqual(await ids("filter=active"), [5001, 5002]);
  assert.deepEqual(await ids("filter=donors"), [5002]);
  assert.deepEqual(await ids("filter=blocked"), [5002]);
  assert.deepEqual(await ids("filter=unreachable"), [5000]);
  assert.deepEqual(await ids("filter=constructor"), [5000, 5001, 5002]);
  const top = (await get("users?sort=songs")).users[0];
  assert.deepEqual([top.id, top.downloads], [5000, 13]);
  const one = await get("users/5000");
  assert.deepEqual(one.activity.map((a) => [a.kind, a.title, a.songs]), [["song", "Song 4", 1], ["album", "First Album", 12]]);
  assert.deepEqual([(await get("users/5002")).stars, (await get("users/5001")).stars], [5, 0]);
});

test("donations are listed without payment ids and refunded once", async () => {
  await bot.sql("INSERT INTO donations (id, user_id, amount, charge_id) VALUES (1, 5000, 50, 'charge-1'), (2, 5000, 20, 'charge-2')");
  const list = await get("donations");
  assert.deepEqual([list.donations.map((d) => d.id), list.totals.total, list.balance, list.next], [[2, 1], 70, 75, null]);
  assert.ok(!JSON.stringify(list).includes("charge-"));
  assert.equal((await send("donations/1/refund", {})).status, 200);
  assert.deepEqual([bot.last("refundStarPayment").user_id, bot.last("refundStarPayment").telegram_payment_charge_id], [5000, "charge-1"]);
  assert.equal((await send("donations/1/refund", {})).status, 409);
  assert.equal(bot.of("refundStarPayment").length, 1);
  assert.equal((await get("donations")).totals.total, 20);
  bot.fail.push((c) => c.method === "refundStarPayment" && { status: 400, body: { description: "Bad Request: <nope>" } });
  assert.equal((await send("donations/2/refund", {})).status, 409);
  assert.equal((await get("donations")).donations[0].refunded_at, null);
});

test("a broadcast with a picture and an album button, kept in the history", async () => {
  await bot.sql("INSERT INTO users (id, first_name) VALUES (5000, 'A'), (5001, 'B')");
  const form = new FormData();
  form.set("text", "<b>Out now</b>");
  form.set("album_id", "1");
  form.set("photo", new File(["img"], "a.jpg", { type: "image/jpeg" }));
  const body = new Response(form);
  const data = Buffer.from(await body.arrayBuffer());
  const r = await bot.api(ADMIN, "/api/admin/broadcast/preview", { method: "POST", body: data,
    headers: { "Content-Type": body.headers.get("content-type"), "Content-Length": String(data.length) } });
  const { message_id } = await r.json();
  assert.equal(r.status, 200);
  const preview = bot.last("sendPhoto");
  assert.deepEqual([preview.chat_id, preview.caption, preview.parse_mode], [String(ADMIN), "<b>Out now</b>", "HTML"]);
  const button = { text: "💿 First Album", url: "https://t.me/AlbumsTestBot?start=album_1" };
  assert.deepEqual(JSON.parse(preview.reply_markup).inline_keyboard, [[button]]);

  assert.equal((await send("broadcast", { message_id, audience: "all", album_id: 1, excerpt: "Out now" })).status, 200);
  await bot.until(async () => (await get("broadcast/status")).last, "the end");
  const copies = bot.of("copyMessage");
  assert.deepEqual(copies.map((c) => c.chat_id), [5000, 5001]);
  assert.deepEqual(copies.map((c) => buttons(c)), [[button], [button]]);
  const { history } = await get("broadcast");
  assert.deepEqual(history.map((h) => [h.excerpt, h.sent, h.state]), [["Out now", 2, "done"]]);
  assert.equal((await send("broadcast/preview", { text: "x", album_id: 99 })).status, 404);
  assert.equal((await send("broadcast/preview", { text: "" })).status, 400);
});
