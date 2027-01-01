/** Required channels: who is held back, what stays open, and how admins manage the list. */
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { ADMIN, buttons, startBot, TOKEN, USER } from "./harness.mjs";

const [NEWS, SECRET] = [-1001111111111, -1002222222222];
let bot;
beforeEach(async () => {
  bot = await startBot();
  await bot.library();
  bot.channels[NEWS] = { username: "band_news", title: "Band <News>", members: {} };
  bot.channels[SECRET] = { title: "Secret", members: {} };
});
afterEach(() => bot.mf.dispose());

const add = (channel) => bot.api(ADMIN, "/api/admin/channels", { json: { channel: String(channel) } });
const last = () => bot.last("sendMessage");
const urls = (call) => buttons(call).filter((b) => b.url).map((b) => b.url);
const held = (call) => /One step first/.test(call.text);
const doneButton = () => buttons(last()).find((b) => b.callback_data?.startsWith("join:")).callback_data;
const join = (uid, ...ids) => ids.forEach((id) => (bot.channels[id].members[uid] = "member"));
const checks = () => bot.of("getChatMember").filter((c) => c.user_id !== Number(TOKEN.split(":")[0])).length;
/** As if the last successful check was long ago. */
const expire = () => bot.sql("UPDATE join_checks SET checked_at = 0");

test("without required channels nothing is asked", async () => {
  await bot.msg(USER, "/start");
  assert.match(last().text, /Hi U2000/);
  assert.deepEqual((await (await bot.api(USER, "/api/me")).json()).join, []);
  assert.equal(checks(), 0);
});

test("people must be in every channel; then they go on to what they came for", async () => {
  await add("@band_news");
  await add(SECRET);
  await bot.msg(USER, "/start album_1");
  assert.ok(held(last()));
  assert.deepEqual(urls(last()), ["https://t.me/band_news", urls(last())[1]]);
  assert.match(urls(last())[1], /^https:\/\/t\.me\/\+inv/);
  const done = doneButton();
  assert.equal(done, "join:album_1");

  join(USER, NEWS);
  await bot.tap(USER, done);
  assert.match(bot.last("answerCallbackQuery").text, /still need to join: Secret$/);
  assert.equal(urls(bot.last("editMessageText")).length, 1);

  join(USER, SECRET);
  await bot.tap(USER, done);
  assert.match(bot.last("editMessageText").text, /Thank you/);
  assert.match(last().text, /First Album/);

  // Remembered for a while, and noticed later when they leave.
  const before = checks();
  await bot.msg(USER, "/start");
  assert.match(last().text, /Hi U2000/);
  assert.equal(checks(), before);
  bot.channels[NEWS].members[USER] = "left";
  await expire();
  await bot.msg(USER, "song");
  assert.ok(held(last()));
});

test("buttons, searches and every API route wait; admins don't", async () => {
  await add(NEWS);
  for (const data of ["song:1", "all:1", "nav:album:1:0", "video:1", "invite", "donate:50"]) await bot.tap(USER, data);
  assert.equal(bot.of("sendAudio").length + bot.of("sendMediaGroup").length + bot.of("sendInvoice").length, 0);
  assert.ok(bot.of("sendMessage").every(held));
  for (const path of ["artists", "artists/1", "albums/1", "songs/1", "search?q=song", "invite"]) {
    const r = await bot.api(USER + 1, `/api/${path}`);
    assert.deepEqual([r.status, (await r.json()).code], [403, "join"], path);
  }
  for (const [path, json] of [["send", { song_ids: [1] }], ["donate", { amount: 5 }], ["songs/1/video", {}]]) {
    assert.equal((await bot.api(USER + 2, `/api/${path}`, { json })).status, 403, path);
  }
  const me = await (await bot.api(USER + 2, "/api/me")).json();
  assert.deepEqual(me.join, [{ title: "Band <News>", link: "https://t.me/band_news" }]);
  assert.equal((await bot.api(USER + 2, "/api/me/lang", { method: "PUT", json: { lang: "ar" } })).status, 200);

  assert.equal((await bot.api(ADMIN, "/api/artists")).status, 200);
  await bot.msg(ADMIN, "/start");
  assert.match(last().text, /Hi U1000/);
  join(USER + 2, NEWS);
  assert.equal((await bot.api(USER + 2, "/api/artists")).status, 200);
});

test("leaving a channel takes effect at once, also for songs already opened in the app", async () => {
  await add(NEWS);
  join(USER, NEWS);
  bot.files.file1 = Buffer.from("x".repeat(100));
  const song = (await (await bot.api(USER, "/api/albums/1")).json()).songs[0];
  assert.equal((await bot.fetch(song.play_url)).status, 200);
  const changed = (status, chat = NEWS) => bot.update({ chat_member: { chat: { id: chat, type: "channel" }, from: { id: USER },
    old_chat_member: { status: "member", user: { id: USER } }, new_chat_member: { status, user: { id: USER } } } });
  const before = checks();
  await changed("member");
  assert.equal((await bot.fetch(song.play_url)).status, 200);
  assert.equal(checks(), before); // still remembered
  const messages = bot.of("sendMessage").length;
  bot.channels[NEWS].members[USER] = "left";
  assert.equal((await changed("left")).status, 200);
  assert.equal(bot.of("sendMessage").length, messages);
  const r = await bot.fetch(song.play_url);
  assert.deepEqual([r.status, (await r.json()).code], [403, "join"]);
  assert.equal((await bot.api(USER, "/api/artists")).status, 403);
  await bot.tap(USER, "song:1");
  assert.ok(held(last()));
  assert.equal(bot.of("sendAudio").length, 0);

  // A report that never came: noticed after a minute.
  join(USER, NEWS);
  assert.equal((await bot.api(USER, "/api/artists")).status, 200);
  bot.channels[NEWS].members[USER] = "left";
  await bot.sql("UPDATE join_checks SET checked_at = checked_at - 61");
  assert.equal((await bot.api(USER, "/api/artists")).status, 403);
});

test("member, restricted and banned", async () => {
  await add(NEWS);
  const members = bot.channels[NEWS].members;
  Object.assign(members, { 1: "creator", 2: "administrator", 3: { status: "restricted", is_member: true }, 4: { status: "restricted", is_member: false }, 5: "kicked" });
  for (const [uid, n] of [[1, 0], [2, 0], [3, 0], [4, 1], [5, 1], [6, 1]]) {
    assert.equal((await (await bot.api(uid, "/api/me")).json()).join.length, n, String(uid));
  }
});

test("payments, their help and the language always work", async () => {
  await add(NEWS);
  await bot.update({ pre_checkout_query: { id: "q", from: { id: USER }, currency: "XTR", total_amount: 50, invoice_payload: "donate:50" } });
  assert.equal(bot.last("answerPreCheckoutQuery").ok, true);
  await bot.msg(USER, undefined, { successful_payment: { currency: "XTR", total_amount: 50, invoice_payload: "donate:50", telegram_payment_charge_id: "ch" } });
  assert.equal((await bot.sql("SELECT amount FROM donations")).length, 1);
  assert.match(last().text, /50/);
  await bot.msg(USER, "/terms");
  assert.ok(!held(last()));
  await bot.msg(USER, "/paysupport");
  await bot.msg(USER, "Where are my Stars?");
  assert.ok(bot.texts().some((t) => t.includes("Where are my Stars?")));
  await bot.msg(USER, "/language");
  await bot.tap(USER, "lang:ar");
  assert.match(last().text, /خطوة واحدة أولًا/); // and not the library
});

test("invite and campaign links count although the person has to join first", async () => {
  await add(NEWS);
  await bot.sql("INSERT INTO users (id, first_name, joined_at) VALUES (5000, 'Old', '2020-01-05 00:00:00')");
  await bot.sql("INSERT INTO referral_codes (user_id, code) VALUES (5000, 'abc')");
  await bot.sql("INSERT INTO campaigns (id, name, code, album_id) VALUES (1, 'Insta', 'insta', 1)");
  await bot.msg(6000, "/start ref_abc");
  await bot.msg(6001, "/start c_insta");
  const done = doneButton();
  assert.deepEqual(await bot.sql("SELECT user_id, referrer_id, campaign_id FROM referrals ORDER BY user_id"),
    [{ user_id: 6000, referrer_id: 5000, campaign_id: null }, { user_id: 6001, referrer_id: null, campaign_id: 1 }]);
  join(6001, NEWS);
  await bot.tap(6001, done);
  assert.match(last().text, /First Album/);
  assert.equal((await bot.sql("SELECT opens FROM campaigns"))[0].opens, 1);
});

test("in groups only the bot's own commands are answered", async () => {
  await add(NEWS);
  const chat = { chat: { id: -5, type: "group" } };
  const before = bot.of("sendMessage").length;
  await bot.msg(USER, "hello", chat);
  await bot.msg(USER, "/other", chat);
  assert.equal(bot.of("sendMessage").length, before);
  await bot.msg(USER, "/start", chat);
  assert.ok(held(last()));
});

test("a channel that can't be checked locks nobody out, and admins hear about it once", async () => {
  await add(NEWS);
  await add(SECRET);
  bot.channels[NEWS].bot = "left";
  await bot.msg(USER, "/start");
  assert.deepEqual(urls(last()).length, 1); // only the other channel
  join(USER, SECRET);
  await bot.msg(USER, "/start");
  assert.match(last().text, /Hi U2000/);
  const notices = bot.of("sendMessage").filter((c) => c.chat_id === ADMIN && /can't check/.test(c.text));
  assert.equal(notices.length, 1);
  assert.match(notices[0].text, /Band &lt;News&gt;/);
  const { channels } = await (await bot.api(ADMIN, "/api/admin/channels")).json();
  assert.match(channels[0].problem, /can't check/);
  assert.equal(channels[1].problem, null);

  // Trouble at Telegram's end: let in, but check again next time.
  await expire();
  bot.fail.push((c) => c.method === "getChatMember" && { status: 500, body: { description: "Internal" } });
  await bot.msg(USER, "/start");
  assert.match(last().text, /Hi U2000/);
  assert.equal((await bot.sql("SELECT checked_at FROM join_checks"))[0].checked_at, 0);
});

test("asking again and again doesn't reach Telegram each time", async () => {
  await add(NEWS);
  for (let i = 0; i < 15; i++) assert.equal((await bot.api(USER, "/api/artists")).status, 403);
  assert.ok(checks() <= 10);
});

test("managing the list in the app", async () => {
  bot.channels[-5] = { type: "supergroup", username: "a_group", title: "Group" };
  bot.channels[-1003] = { username: "not_mine", title: "Other", bot: "left" };
  for (const [name, error] of [["a b", /isn't a channel/], ["https://t.me/+abc", /isn't a channel/], ["@nobody_here", /doesn't know/], ["@a_group", /not a channel/], ["@not_mine", /not an admin of Other/]]) {
    const r = await add(name);
    assert.equal(r.status, 400, name);
    assert.match((await r.json()).error, error);
  }
  bot.channels[SECRET].noInvite = true;
  assert.match((await (await add(SECRET)).json()).error, /Invite users/);

  assert.equal((await add("https://t.me/band_news")).status, 200);
  assert.equal((await add("band_news")).status, 200); // once
  assert.equal((await (await bot.api(ADMIN, "/api/admin/settings")).json()).channels, 1);
  bot.channels[NEWS].title = "Renamed";
  assert.equal((await (await bot.api(ADMIN, "/api/admin/channels")).json()).channels[0].title, "Renamed");
  assert.match((await bot.sql("SELECT value FROM settings WHERE key = 'join_channels'"))[0].value, /Renamed/);
  for (const [method, path] of [["GET", ""], ["POST", ""], ["POST", "/ask"], ["DELETE", `/${NEWS}`]]) {
    assert.equal((await bot.api(USER, `/api/admin/channels${path}`, { method })).status, 403);
  }
  assert.equal((await bot.api(ADMIN, `/api/admin/channels/${NEWS}`, { method: "DELETE" })).status, 200);
  assert.equal((await bot.api(USER, "/api/artists")).status, 200);

  for (let i = 0; i < 11; i++) {
    bot.channels[-1005000000000 - i] = { username: `channel_${i}`, title: `C${i}` };
    assert.equal((await add(`@channel_${i}`)).status, i < 10 ? 200 : 400);
  }
});

test("managing the list in the chat", async () => {
  await bot.msg(USER, "/channels");
  assert.ok(!bot.texts().some((t) => /Required channels/.test(t)));
  await bot.msg(ADMIN, "/channels");
  assert.match(last().text, /None\. Everyone/);
  await bot.tap(ADMIN, "adm:channel_add::0:0");
  const [[pick]] = last().reply_markup.keyboard;
  assert.equal(pick.request_chat.bot_administrator_rights.can_invite_users, true);
  await bot.msg(ADMIN, undefined, { chat_shared: { request_id: pick.request_chat.request_id, chat_id: SECRET } });
  assert.ok(bot.of("sendMessage").some((c) => c.reply_markup?.remove_keyboard && /must now join <b>Secret/.test(c.text)));
  assert.match(last().text, />Secret<\/a>/);
  // Typing a name works too, and the keyboard's Cancel button ends the step.
  await bot.tap(ADMIN, "adm:channel_add::0:0");
  await bot.msg(ADMIN, "@band_news");
  assert.match(last().text, /Band &lt;News&gt;/);
  await bot.tap(ADMIN, "adm:channel_add::0:0");
  await bot.msg(ADMIN, "✖️ Cancel");
  assert.equal(last().reply_markup.remove_keyboard, true);
  assert.deepEqual(await bot.sql("SELECT * FROM admin_state"), []);
  await bot.tap(ADMIN, `adm:channel_del::${SECRET}:0`);
  await bot.tap(ADMIN, `adm:channel_del_ok::${SECRET}:0`);
  assert.equal(JSON.parse((await bot.sql("SELECT value FROM settings WHERE key = 'join_channels'"))[0].value).length, 1);
  // Somebody else sharing a channel changes nothing.
  await bot.msg(USER, undefined, { chat_shared: { request_id: 1, chat_id: SECRET } });
  assert.equal((await (await bot.api(ADMIN, "/api/admin/settings")).json()).channels, 1);
});
