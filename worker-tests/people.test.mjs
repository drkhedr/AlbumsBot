/** Users section and broadcasts, in the chat and in the Mini App. */
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { ADMIN, buttons, startBot, USER } from "./harness.mjs";

let bot;
beforeEach(async () => { bot = await startBot(); await bot.library(); });
afterEach(() => bot.mf.dispose());

const get = async (path, uid = ADMIN) => (await bot.api(uid, path)).json();
const addUsers = (from, n, lang = "en") => bot.sql(`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?2 - 1)
  INSERT INTO users (id, first_name, language_code) SELECT ?1 + i, 'User ' || (?1 + i), ?3 FROM n`, from, n, lang);
const copiesTo = () => bot.of("copyMessage").map((c) => c.chat_id).filter((id) => id !== ADMIN);
const button = (start) => buttons(bot.last("sendMessage")).find((b) => b.callback_data?.startsWith(start))?.callback_data;
const report = (re = /Broadcast (finished|stopped)/) => bot.until(() => bot.texts().find((t) => re.test(t)), "the report");
async function draft(extra = {}, text = "Hello") {
  await bot.msg(ADMIN, "/broadcast");
  await bot.msg(ADMIN, text, extra);
}

test("a broadcast is previewed, confirmed once, and reaches everyone exactly once over several runs", async () => {
  await addUsers(5000, 80);
  await draft();
  const preview = bot.last("copyMessage");
  assert.deepEqual([preview.chat_id, preview.from_chat_id], [ADMIN, ADMIN]);
  assert.deepEqual(copiesTo(), []); // nothing before the confirmation
  const go = button("adm:bc_go:all");
  assert.equal(buttons(bot.last("sendMessage"))[0].text, "📣 Everyone (80)");
  await Promise.all([bot.tap(ADMIN, go), bot.tap(ADMIN, go)]);
  assert.match(await report(), /Delivered: 80 of 80/);
  assert.deepEqual(copiesTo(), Array.from({ length: 80 }, (_, i) => 5000 + i));
  // Users get the previewed copy, not the admin's message, which could still be edited.
  assert.equal(new Set(bot.of("copyMessage").slice(1).map((c) => c.message_id)).size, 1);
  assert.notEqual(bot.last("copyMessage").message_id, preview.message_id);
  const times = bot.of("copyMessage").slice(1).map((c) => c.at);
  assert.ok(times.at(-1) - times[0] >= 79 * 35, "stays under Telegram's speed limit");
  await bot.tap(ADMIN, go);
  assert.match(bot.last("answerCallbackQuery").text, /no longer waiting/);
});

test("people who left are remembered and skipped, until they come back; blocked people get nothing", async () => {
  await addUsers(5000, 4);
  await bot.sql("INSERT INTO user_status (user_id, blocked) VALUES (5003, 1)");
  bot.fail.push((c) => c.method === "copyMessage" && c.chat_id === 5001 && { status: 403, body: { description: "Forbidden: bot was blocked by the user" } });
  bot.fail.push((c) => c.method === "copyMessage" && c.chat_id === 5002 && { status: 400, body: { description: "Bad Request: something else" } });
  await draft();
  await bot.tap(ADMIN, button("adm:bc_go:all"));
  assert.match(await report(), /Delivered: 1 of 3\n.*: 1\n.*: 1$/);
  assert.deepEqual(copiesTo(), [5000, 5001, 5002]);
  assert.deepEqual(await bot.sql("SELECT user_id FROM user_status WHERE unreachable = 1"), [{ user_id: 5001 }]);
  bot.fail.length = 0;
  await draft();
  assert.equal(buttons(bot.last("sendMessage"))[0].text, "📣 Everyone (2)");
  await bot.msg(5001, "/start");
  await draft();
  assert.equal(buttons(bot.last("sendMessage"))[0].text, "📣 Everyone (3)");
});

test("Telegram's slow-down answer is waited out, and nobody is skipped or messaged twice", async () => {
  await addUsers(5000, 6);
  let hit = 0;
  bot.fail.push((c) => c.method === "copyMessage" && c.chat_id === 5003 && ++hit === 1
    && { status: 429, body: { description: "Too Many Requests", parameters: { retry_after: 1 } } });
  await draft();
  await bot.tap(ADMIN, button("adm:bc_go:all"));
  assert.match(await report(), /Delivered: 6 of 6/);
  const tries = bot.of("copyMessage").filter((c) => c.chat_id === 5003);
  assert.equal(tries.length, 2); // the first was refused
  assert.ok(tries[1].at - tries[0].at >= 1900);
  assert.equal(copiesTo().length, 7);
});

test("a broadcast can be stopped, and ends when its message is gone", async () => {
  await addUsers(5000, 120);
  await draft();
  await bot.tap(ADMIN, button("adm:bc_go:all"));
  const stop = await bot.until(() => buttons(bot.of("sendMessage").find((c) => c.text.includes("Sending…")) ?? {})[0]?.callback_data, "progress");
  await bot.until(() => copiesTo().length > 3, "some deliveries");
  await bot.tap(ADMIN, stop);
  await report(/Broadcast stopped<\/b>/);
  const n = copiesTo().length;
  assert.ok(n < 120);
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(copiesTo().length, n);
  await bot.tap(ADMIN, stop);
  assert.match(bot.last("answerCallbackQuery").text, /already ended/);

  await draft();
  const go = button("adm:bc_go:all");
  bot.calls.length = 0;
  bot.fail.push((c) => c.method === "copyMessage" && { status: 400, body: { description: "Bad Request: message to copy not found" } });
  await bot.tap(ADMIN, go);
  await report(/stopped by an error/);
  assert.equal(copiesTo().length, 1);
  assert.equal((await bot.sql("SELECT COUNT(*) AS n FROM user_status"))[0].n, 0);
});

test("one language only, protected songs, and drafts that are replaced or refused", async () => {
  await addUsers(5000, 3);
  await addUsers(6000, 2, "ar-EG");
  await bot.sql("UPDATE users SET lang = 'ar' WHERE id = 5001");
  await draft({ media_group_id: "g", photo: [{ file_id: "p" }] }, undefined);
  await bot.msg(ADMIN, undefined, { media_group_id: "g", photo: [{ file_id: "p2" }] });
  assert.equal(bot.texts().filter((t) => t.includes("Albums of several")).length, 1);
  assert.equal(bot.of("copyMessage").length, 0);
  await bot.msg(ADMIN, "first try");
  const old = button("adm:bc_go:ar");
  await bot.msg(ADMIN, undefined, { audio: { file_id: "a" } });
  const go = button("adm:bc_go:ar");
  await bot.tap(ADMIN, old);
  assert.match(bot.last("answerCallbackQuery").text, /no longer waiting/);
  await bot.tap(ADMIN, go);
  assert.match(await report(), /Delivered: 3 of 3/);
  assert.deepEqual(copiesTo(), [5001, 6000, 6001]);
  assert.equal(bot.last("copyMessage").protect_content, true);
});

test("users in the chat: list, find, view, message, block", async () => {
  await addUsers(5000, 10);
  await bot.sql("UPDATE users SET first_name = '<سارة>', last_name = 'Ali', username = 'SaraA' WHERE id = 5004");
  await bot.msg(USER, "/users");
  assert.equal(bot.of("sendMessage").length, 0); // admins only
  await bot.msg(ADMIN, "/users");
  assert.ok(button("adm:users:all:0:1"));
  for (const q of ["سار", "@saraa", "5004", "ة> al"]) {
    await bot.tap(ADMIN, "adm:user_find::0:0");
    await bot.msg(ADMIN, q);
    assert.equal(button("adm:user:"), "adm:user::5004:0", q);
  }
  await bot.tap(ADMIN, "adm:user::5004:0");
  assert.match(bot.last("editMessageText").text, /&lt;سارة&gt; Ali<\/b>\n@SaraA/);

  await bot.tap(ADMIN, "adm:user_msg::5004:0");
  await bot.msg(ADMIN, "hi there");
  assert.equal(bot.last("copyMessage").chat_id, 5004);
  assert.match(bot.last("sendMessage").text, /Delivered to/);
  await bot.msg(ADMIN, "song 12"); // the step is over: this is a search, not a second message
  assert.equal(bot.of("copyMessage").length, 1);

  await bot.tap(ADMIN, "adm:user_block::5004:0");
  bot.calls.length = 0;
  await bot.msg(5004, "/start");
  assert.deepEqual(bot.texts(), ["🚫 You can't use this bot."]);
  await bot.msg(5004, "song 12");
  await bot.tap(5004, "song:3");
  assert.equal(bot.of("sendMessage").length, 1);
  assert.equal(bot.of("sendAudio").length, 0);
  assert.equal(bot.last("answerCallbackQuery").show_alert, true);
  const r = await bot.api(5004, "/api/me");
  assert.deepEqual([r.status, (await r.json()).code], [403, "blocked"]);
  await bot.tap(ADMIN, "adm:user_unblock::5004:0");
  assert.equal((await bot.api(5004, "/api/me")).status, 200);
  await bot.tap(ADMIN, `adm:user_block::${ADMIN}:0`);
  await bot.msg(ADMIN, "/admin");
  assert.match(bot.last("sendMessage").text, /Admin panel/);
});

test("users and broadcasts in the Mini App", async () => {
  await addUsers(5000, 35);
  for (const path of ["users", "users/5000", "broadcast", "broadcast/status"]) assert.equal((await bot.api(USER, `/api/admin/${path}`)).status, 403, path);
  for (const path of ["broadcast", "broadcast/preview", "broadcast/stop", "users/5000/message"]) {
    assert.equal((await bot.api(USER, `/api/admin/${path}`, { json: { text: "x", message_id: 1, audience: "all", id: 1 } })).status, 403, path);
  }
  const first = await get("/api/admin/users");
  assert.deepEqual([first.users.length, first.next], [30, 30]);
  const rest = await get("/api/admin/users?offset=30");
  assert.equal(rest.next, null);
  assert.equal(new Set([...first.users, ...rest.users].map((u) => u.id)).size, first.users.length + rest.users.length);

  const block = (id, blocked) => bot.api(ADMIN, `/api/admin/users/${id}/blocked`, { method: "PUT", json: { blocked } });
  assert.deepEqual([(await block(5000, true)).status, (await block(ADMIN, true)).status, (await block(1, true)).status], [200, 400, 404]);
  assert.deepEqual((await get("/api/admin/users?filter=blocked")).users.map((u) => u.id), [5000]);
  assert.equal((await get("/api/admin/users/5000")).blocked, 1);

  assert.equal((await bot.api(ADMIN, "/api/admin/users/5001/message", { json: { text: "1 < 2" } })).status, 200);
  assert.deepEqual([bot.last("sendMessage").chat_id, bot.last("sendMessage").text], [5001, "1 &lt; 2"]);
  bot.fail.push((c) => c.chat_id === 5002 && { status: 403, body: { description: "Forbidden: bot was blocked by the user" } });
  assert.equal((await bot.api(ADMIN, "/api/admin/users/5002/message", { json: { text: "x" } })).status, 409);
  assert.equal((await get("/api/admin/users/5002")).unreachable, 1);

  const { audience, current } = await get("/api/admin/broadcast");
  assert.deepEqual([audience.all, current], [first.users.length + rest.users.length - 3, null]); // not the admin, 5000 or 5002
  const { message_id } = await (await bot.api(ADMIN, "/api/admin/broadcast/preview", { json: { text: "<b>News</b>" } })).json();
  const send = () => bot.api(ADMIN, "/api/admin/broadcast", { json: { message_id, audience: "all" } });
  assert.deepEqual((await Promise.all([send(), send()])).map((r) => r.status), [200, 200]);
  await report();
  await send(); // a late repeat of the same request
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(copiesTo().length, audience.all);
  const { last } = await get("/api/admin/broadcast/status");
  assert.deepEqual([last.state, last.sent], ["done", audience.all]);
});

test("blocked users stay blocked through a backup and restore", async () => {
  await addUsers(5000, 1);
  await bot.sql("INSERT INTO user_status (user_id, blocked) VALUES (5000, 1)");
  await bot.msg(ADMIN, "/backup");
  const file = (await bot.until(() => bot.last("sendDocument"), "backup")).files.document.data;
  await bot.sql("DELETE FROM user_status");
  bot.files.bk = file;
  await bot.msg(ADMIN, undefined, { document: { file_id: "bk", file_name: "albums-backup-1.db.gz" } });
  await bot.until(() => bot.texts().some((t) => t.includes("In the backup")), "confirmation");
  await bot.tap(ADMIN, "adm:restore_ok::0:0");
  await bot.until(() => bot.texts().some((t) => t.includes("Backup restored")), "restore");
  assert.deepEqual(await bot.sql("SELECT * FROM user_status"), [{ user_id: 5000, blocked: 1, unreachable: 0 }]);
});
