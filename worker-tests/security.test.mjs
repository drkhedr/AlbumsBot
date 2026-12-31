/** Limits on who can do what, and how much. */
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { ADMIN, initData, ORIGIN, startBot, USER } from "./harness.mjs";

let bot;
beforeEach(async () => { bot = await startBot(); await bot.library(); });
afterEach(() => bot.mf.dispose());

const GROUP = -100500;
const group = { chat: { id: GROUP, type: "supergroup" } };
const tapInGroup = (uid, data) => bot.update({ callback_query: {
  id: "g1", from: { id: uid, is_bot: false, first_name: "A" }, data, message: { message_id: 9, ...group } } });
const block = (uid) => bot.sql("INSERT INTO user_status (user_id, blocked) VALUES (?, 1)", uid);

test("admin commands and buttons show nothing in a group, where everyone would see it", async () => {
  for (const c of ["admin", "stats", "users", "broadcast", "backup", "restore", "setup"]) {
    bot.calls.length = 0;
    await bot.msg(ADMIN, `/${c}`, group);
    assert.deepEqual(bot.texts(), ["🔒 Admin tools only work in your private chat with the bot."], c);
  }
  bot.calls.length = 0;
  for (const data of ["adm:menu::0:0", "adm:stats::0:0", "adm:users:all:0:0", "adm:donations::0:0", "adm:del_ok:album:1:0"]) await tapInGroup(ADMIN, data);
  assert.deepEqual([...new Set(bot.calls.map((c) => c.method))], ["answerCallbackQuery"]);
  assert.match(bot.last("answerCallbackQuery").text, /private chat/);
  assert.equal((await bot.sql("SELECT id FROM albums")).length, 2);
  await new Promise((r) => setTimeout(r, 1000)); // a backup would be sent in the background
  assert.equal(bot.of("sendDocument").length, 0);
});

test("what an admin writes in a group isn't taken as the answer to an open question", async () => {
  await bot.tap(ADMIN, "adm:start_msg:en:0:0");
  await bot.msg(ADMIN, "lunch?", group);
  assert.deepEqual(await bot.sql("SELECT key FROM settings WHERE key LIKE 'start%'"), []);
  await bot.msg(ADMIN, "Welcome!");
  assert.equal((await bot.sql("SELECT value FROM settings WHERE key = 'start_message.en'"))[0].value, "Welcome!");
});

test("songs asked for in the chat count towards the same limit as in the app", async () => {
  for (let i = 0; i < 12; i++) await bot.tap(USER, "song:1");
  assert.equal(bot.of("sendAudio").length, 10);
  assert.match(bot.last("answerCallbackQuery").text, /too quickly/);
  await bot.tap(USER, "all:1");
  await bot.msg(USER, "/start song_1");
  assert.equal(bot.of("sendMediaGroup").length, 0);
  assert.equal(bot.of("sendAudio").length, 10);
  assert.equal((await bot.api(USER, "/api/send", { json: { song_ids: [1] } })).status, 429);
  await bot.tap(3000, "song:1"); // others aren't affected
  assert.equal(bot.of("sendAudio").length, 11);
});

test("one person can't keep the bot busy, but payments and admins always get through", async () => {
  const send = (uid, n) => Promise.all(Array.from({ length: n }, () => bot.msg(uid, "/terms")));
  await send(USER, 140);
  assert.equal(bot.of("sendMessage").length, 120);
  await bot.msg(USER, undefined, { successful_payment: { currency: "XTR", total_amount: 5, invoice_payload: "donate:5", telegram_payment_charge_id: "c" } });
  assert.equal((await bot.sql("SELECT amount FROM donations")).length, 1);
  bot.calls.length = 0;
  await send(ADMIN, 140);
  assert.equal(bot.of("sendMessage").length, 140);
});

test("blocking someone also stops their play links", async () => {
  bot.files.file1 = Buffer.from("audio");
  const url = (await (await bot.api(USER, "/api/albums/1")).json()).songs[0].play_url;
  assert.equal((await bot.fetch(url)).status, 200);
  await block(USER);
  assert.equal((await bot.fetch(url)).status, 403);
});

test("blocked people reach the admins through /paysupport only if they donated", async () => {
  await block(USER);
  const ask = async () => { bot.calls.length = 0; await bot.msg(USER, "/paysupport"); await bot.msg(USER, "hello admins"); };
  await ask();
  assert.equal(bot.of("sendMessage").length, 0);
  await bot.sql("INSERT INTO donations (user_id, amount, charge_id) VALUES (?, 5, 'c')", USER);
  await ask();
  assert.ok(bot.of("sendMessage").some((c) => c.chat_id === ADMIN && c.text.includes("hello admins")));
});

test("a big request without a length is refused while reading it", async () => {
  const body = new ReadableStream({
    start(c) { c.enqueue(new TextEncoder().encode(`{"lang":"en","x":"${"a".repeat(100_000)}"}`)); c.close(); },
  });
  const res = await bot.mf.dispatchFetch(`${ORIGIN}/api/me/lang`, { method: "PUT", body, duplex: "half",
    headers: { "X-Telegram-Init-Data": initData({ user: JSON.stringify({ id: USER }) }) } });
  assert.equal(res.status, 413);
});

test("extra text in a cover's address doesn't fetch it from Telegram again", async () => {
  await bot.sql("UPDATE albums SET cover_file_id = 'cov' WHERE id = 1");
  bot.files.cov = Buffer.from("jpeg");
  const { cover_url: url } = await (await bot.api(USER, "/api/albums/1")).json();
  for (const extra of ["", "", "&x=1", "&x=2"]) {
    const r = await bot.fetch(url + extra);
    assert.equal(r.status, 200);
    await r.arrayBuffer();
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(bot.fileRequests.length, 1);
});
