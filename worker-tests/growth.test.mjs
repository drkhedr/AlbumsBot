/** Invite links, campaign links, and placeholders in broadcasts. */
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { ADMIN, buttons, fixture, startBot, USER } from "./harness.mjs";

let bot;
beforeEach(async () => { bot = await startBot(); await bot.library(); });
afterEach(() => bot.mf.dispose());

const get = async (path, uid = ADMIN) => (await bot.api(uid, path)).json();
const send = (path, json, method = "POST") => bot.api(ADMIN, `/api/admin/${path}`, { json, method });
const button = (start) => buttons(bot.last("sendMessage")).find((b) => b.callback_data?.startsWith(start))?.callback_data;
const finished = () => bot.until(() => bot.texts().find((t) => /Broadcast (finished|stopped)/.test(t)), "the report");
const known = (id, name = "Old") => bot.sql("INSERT INTO users (id, first_name, joined_at) VALUES (?, ?, '2020-01-05 00:00:00')", id, name);
const inviteOf = async (uid) => /\?start=(ref_\w+)/.exec((await get("/api/invite", uid)).link)[1];
const referrals = () => bot.sql("SELECT user_id, referrer_id, campaign_id FROM referrals ORDER BY user_id");

async function restore(data) {
  bot.files.bk = data;
  await bot.msg(ADMIN, undefined, { document: { file_id: "bk", file_name: "albums-backup-1.db.gz" } });
  await bot.until(() => bot.texts().some((t) => t.includes("In the backup")), "confirmation");
  await bot.tap(ADMIN, "adm:restore_ok::0:0");
  await bot.until(() => bot.texts().some((t) => t.includes("Backup restored")), "restore");
}

test("an invite link counts new people once, and nobody else", async () => {
  await known(5000);
  await known(5001);
  await bot.msg(5000, "/invite");
  const code = /start=(ref_\w+)/.exec(bot.last("sendMessage").text)[1];
  assert.match(code, /^ref_[0-9a-f]{10}$/);
  assert.ok(buttons(bot.last("sendMessage"))[0].url.includes(code));
  assert.equal(await inviteOf(5000), code); // the same one in the app

  await bot.msg(6000, `/start ${code}`);
  assert.match(bot.last("sendMessage").text, /Hi U6000/);
  await bot.msg(6000, `/start ${code}`);
  await bot.msg(5000, `/start ${code}`); // their own link
  await bot.msg(5001, `/start ${code}`); // already knew the bot
  await bot.api(6001, "/api/me"); // opened the app first, then pressed Start
  await bot.msg(6001, `/start ${code}`);
  await bot.msg(6002, "/start ref_ffffffffff");
  await bot.msg(6003, `/start ${code}`, { chat: { id: -5, type: "group" } });
  assert.deepEqual(await referrals(), [6000, 6001].map((id) => ({ user_id: id, referrer_id: 5000, campaign_id: null })));

  // Two people can't invite each other, and links of blocked people don't count.
  await bot.sql("UPDATE users SET joined_at = datetime('now') WHERE id = 5000");
  await bot.msg(5000, `/start ${await inviteOf(6000)}`);
  await bot.sql("INSERT INTO user_status (user_id, blocked) VALUES (5001, 1)");
  await bot.sql("INSERT INTO referral_codes (user_id, code) VALUES (5001, 'abc')");
  await bot.msg(6004, "/start ref_abc");
  assert.equal((await referrals()).length, 2);

  assert.equal((await get("/api/invite", 5000)).invited, 2);
  assert.deepEqual((await get("/api/admin/campaigns")).inviters.map((u) => [u.id, u.invited]), [[5000, 2]]);
  assert.equal((await get("/api/admin/users/6000")).origin.referrer_id, 5000);
  assert.deepEqual((await get("/api/admin/overview")).origins, { campaigns: 0, invites: 2 });
});

test("campaigns count openings, new people and listeners, and can open an album", async () => {
  await known(5000);
  const made = await (await send("campaigns", { name: "Instagram Bio", album_id: 1 })).json();
  await send("campaigns", { name: "ملصق", code: "Poster_1" });
  assert.equal((await send("campaigns", { name: "x", code: "poster_1" })).status, 409);
  assert.equal((await send("campaigns", { name: "x", code: "a b" })).status, 400);
  assert.equal((await send("campaigns", { name: "x", album_id: 99 })).status, 404);
  assert.equal((await send("campaigns", { name: " " })).status, 400);
  assert.equal((await send("campaigns", { name: "Instagram bio!" })).status, 200); // the name's code is taken, so it gets another

  await bot.msg(6000, "/start c_instagram-bio");
  assert.match(bot.last("sendMessage").text, /First Album/);
  await bot.tap(6000, "song:1");
  await bot.msg(6000, "/start c_Poster_1"); // came through Instagram already
  assert.match(bot.last("sendMessage").text, /Hi U6000/);
  await bot.msg(5000, "/start c_instagram-bio");
  await bot.msg(6001, "/start c_instagram-bio");
  await bot.msg(6002, "/start c_gone");
  assert.match(bot.last("sendMessage").text, /Hi U6002/);
  const list = async () => Object.fromEntries((await get("/api/admin/campaigns")).campaigns.map((c) => [c.code, [c.opens, c.joined, c.listeners]]));
  const now = await list();
  assert.equal(Object.keys(now).length, 3);
  assert.deepEqual([now["instagram-bio"], now.Poster_1], [[3, 2, 1], [1, 0, 0]]);
  assert.equal((await get("/api/admin/users/6000")).origin.campaign, "Instagram Bio");

  assert.equal((await send(`campaigns/${made.id}`, { name: "Insta", album_id: null }, "PATCH")).status, 200);
  await bot.msg(6003, "/start c_instagram-bio");
  assert.match(bot.last("sendMessage").text, /Hi U6003/);
  assert.equal((await send(`campaigns/${made.id}`, undefined, "DELETE")).status, 200);
  assert.deepEqual(await referrals(), []);
  for (const [method, path] of [["GET", "campaigns"], ["POST", "campaigns"], ["PATCH", "campaigns/1"], ["DELETE", "campaigns/1"]]) {
    assert.equal((await bot.api(USER, `/api/admin/${path}`, { method, ...(method !== "GET" && { json: { name: "x" } }) })).status, 403);
  }
  // The older kinds of links still work.
  await bot.msg(6000, "/start album_2");
  assert.match(bot.last("sendMessage").text, /Second/);
});

test("campaigns in the admin's chat", async () => {
  await bot.msg(USER, "/campaigns");
  assert.equal(bot.of("sendMessage").length, 0);
  await bot.msg(ADMIN, "/campaigns");
  await bot.tap(ADMIN, button("adm:campaign_new"));
  await bot.msg(ADMIN, "TikTok <3");
  assert.match(bot.last("sendMessage").text, /TikTok &lt;3<\/b>\nhttps:\/\/t\.me\/AlbumsTestBot\?start=c_tiktok-3\n/);
  await bot.msg(6000, "/start c_tiktok-3");
  await bot.tap(ADMIN, "adm:campaign::1:0");
  assert.match(bot.last("editMessageText").text, /opened: 1\nNew people: 1\n/);
  await bot.tap(ADMIN, "adm:campaign_del::1:0");
  await bot.tap(ADMIN, "adm:campaign_del_ok::1:0");
  assert.deepEqual(await bot.sql("SELECT * FROM campaigns"), []);
});

test("everyone gets a broadcast with their own details", async () => {
  await bot.sql(`INSERT INTO users (id, first_name, last_name, username, language_code, joined_at) VALUES
    (5000, '<b>{songs}', 'Ali', 'sara', 'en', '2020-01-05 00:00:00'), (5001, NULL, NULL, NULL, 'ar', '2020-01-05 00:00:00')`);
  await bot.sql("INSERT INTO downloads (user_id, song_id, album_id, source, kind) VALUES (5000, 1, 1, 'bot', 'song'), (5000, 2, 1, 'bot', 'song')");
  await bot.sql("INSERT INTO referrals (user_id, referrer_id) VALUES (7000, 5000)");
  const text = "<b>{Name}</b>|{full_name}|{username}|{joined}|{songs}|{invited}|{invite_link}|{other}";
  const { message_id } = await (await send("broadcast/preview", { text })).json();
  assert.match(bot.last("sendMessage").text, /^<b>T<\/b>\|T\|T\|/);
  // An older test, or a message that was never tested, would show the admin's name to everyone.
  assert.equal((await send("broadcast", { message_id: message_id - 1, audience: "all" })).status, 409);
  bot.calls.length = 0;
  assert.equal((await send("broadcast", { message_id, audience: "all" })).status, 200);
  assert.match(await finished(), /Delivered: 2 of 2/);
  const [a, b] = [5000, 5001].map((id) => bot.of("sendMessage").find((c) => c.chat_id === id).text);
  const link = async (id) => `https://t.me/AlbumsTestBot?start=${await inviteOf(id)}`;
  assert.equal(a, `<b>&lt;b&gt;{songs}</b>|&lt;b&gt;{songs} Ali|@sara|5 Jan 2020|2|1|${await link(5000)}|{other}`);
  assert.match(b, /^<b>بك<\/b>\|بك\|بك\|/);
  assert.ok(b.endsWith(`|0|0|${await link(5001)}|{other}`));
  assert.equal(bot.of("copyMessage").length, 0);
  assert.equal((await send("broadcast/preview", { text: `${"x".repeat(3990)}{full_name}` })).status, 400);
});

test("placeholders in the chat: formatting is kept, captions are filled in on a copy", async () => {
  await known(5000, "Mona & Co");
  await bot.msg(ADMIN, "/broadcast");
  await bot.msg(ADMIN, "Hi {name}!", { entities: [{ type: "bold", offset: 3, length: 6 }] });
  assert.equal(bot.of("sendMessage").at(-2).text, `Hi <b>U${ADMIN}</b>!`);
  assert.match(bot.last("sendMessage").text, /your own details/);
  await bot.msg(ADMIN, undefined, { photo: [{ file_id: "p" }], caption: "For {name}", caption_entities: [{ type: "italic", offset: 0, length: 3 }] });
  const preview = bot.last("copyMessage");
  assert.equal(preview.caption, `<i>For</i> U${ADMIN}`);
  await bot.tap(ADMIN, button("adm:bc_go:all"));
  assert.match(await finished(), /Delivered: 1 of 1/);
  const copy = bot.last("copyMessage");
  assert.deepEqual([copy.chat_id, copy.caption, copy.parse_mode, copy.from_chat_id], [5000, "<i>For</i> Mona &amp; Co", "HTML", ADMIN]);
  assert.notEqual(copy.message_id, preview.message_id);
});

test("placeholders cost no queries per person", async () => {
  await bot.sql(`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 79)
    INSERT INTO users (id, first_name) SELECT 5000 + i, 'User ' || i FROM n`);
  const { message_id } = await (await send("broadcast/preview", { text: "{name} {invite_link} {songs}" })).json();
  await send("broadcast", { message_id, audience: "all" });
  assert.match(await finished(), /Delivered: 80 of 80/);
  const sent = bot.of("sendMessage").filter((c) => c.chat_id >= 5000);
  assert.deepEqual(sent.map((c) => c.text.split(" https")[0]), Array.from({ length: 80 }, (_, i) => `User ${i}`));
  assert.equal(new Set(sent.map((c) => /ref_\w+/.exec(c.text)[0])).size, 80);
});

test("invites and campaigns survive a backup, and an older backup leaves them alone", async () => {
  await known(5000);
  const code = await inviteOf(5000);
  await send("campaigns", { name: "Poster", album_id: 1 });
  await bot.msg(6000, "/start c_poster");
  await bot.msg(6001, `/start ${code}`);
  const all = async () => [await bot.sql("SELECT * FROM referral_codes ORDER BY user_id"), await bot.sql("SELECT * FROM campaigns"), await bot.sql("SELECT * FROM referrals ORDER BY user_id")];
  const before = await all();
  assert.deepEqual(before.map((t) => t.length), [1, 1, 2]);
  await bot.msg(ADMIN, "/backup");
  const file = (await bot.until(() => bot.last("sendDocument"), "backup")).files.document.data;
  for (const t of ["referral_codes", "campaigns", "referrals"]) await bot.sql(`DELETE FROM ${t}`);
  await restore(file);
  assert.deepEqual(await all(), before);
  bot.calls.length = 0;
  await restore(fixture("old.db.gz"));
  assert.deepEqual(await all(), before);
});
