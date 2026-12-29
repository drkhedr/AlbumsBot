/** Donations in Telegram Stars. */
import assert from "node:assert/strict";
import { after, afterEach, before, test } from "node:test";
import { ADMIN, buttons, fixture, startBot, USER } from "./harness.mjs";

let bot;
before(async () => { bot = await startBot(); await bot.library(); });
after(() => bot.mf.dispose());
afterEach(async () => { bot.calls.length = 0; bot.fail.length = 0; await bot.sql("DROP TRIGGER IF EXISTS broken"); });

const from = (id, lang = "en") => ({ id, is_bot: false, first_name: `U${id}`, language_code: lang });
const payment = (n, charge) => ({ currency: "XTR", total_amount: n, invoice_payload: `donate:${n}`, telegram_payment_charge_id: charge, provider_payment_charge_id: "" });
const paid = (uid, n, charge, lang = "en") => bot.msg(uid, undefined, { lang, date: 1767225600, successful_payment: payment(n, charge) });
const donations = () => bot.sql("SELECT user_id, amount, charge_id, created_at, refunded_at FROM donations ORDER BY id");

test("choosing an amount sends an invoice in Stars", async () => {
  await bot.msg(USER, "/start");
  assert.ok(buttons(bot.last("sendMessage")).some((b) => b.callback_data === "donate"));
  await bot.tap(USER, "donate");
  assert.ok(buttons(bot.last("sendMessage")).some((b) => b.callback_data === "donate:100"));
  await bot.tap(USER, "donate:100", "ar");
  const inv = bot.last("sendInvoice");
  assert.deepEqual([inv.chat_id, inv.currency, inv.provider_token, inv.payload, inv.start_parameter, inv.title],
    [USER, "XTR", "", "donate:100", "donate", "دعم البوت"]);
  assert.deepEqual(inv.prices.map((p) => p.amount), [100]);
  await bot.msg(USER, "/donate ٧٥");
  assert.equal(bot.last("sendInvoice").payload, "donate:75");
  await bot.msg(USER, "/start donate");
  assert.match(bot.last("sendMessage").text, /Support the bot/);
  const n = bot.of("sendInvoice").length;
  for (const bad of ["0", "-5", "1.5", "10001", "abc"]) {
    await bot.msg(USER, `/donate ${bad}`);
    assert.match(bot.last("sendMessage").text, /whole number from 1 to 10000/, bad);
  }
  assert.equal(bot.of("sendInvoice").length, n);
});

test("invoice texts fit Telegram's limits", async () => {
  const { STRINGS } = await import("../src/strings.ts");
  for (const s of Object.values(STRINGS)) {
    assert.ok(s.donate_title.length <= 32 && s.donate_description.length <= 255);
    assert.ok(s.adm_refund_gone.length <= 200);
  }
});

test("the pre-checkout query is approved, and refused if it doesn't match", async () => {
  const query = (over) => bot.update({ pre_checkout_query: { id: "q1", from: from(USER), currency: "XTR", total_amount: 50, invoice_payload: "donate:50", ...over } });
  await query();
  assert.deepEqual([bot.last("answerPreCheckoutQuery").pre_checkout_query_id, bot.last("answerPreCheckoutQuery").ok], ["q1", true]);
  await query({ total_amount: 1 });
  const no = bot.last("answerPreCheckoutQuery");
  assert.equal(no.ok, false);
  assert.match(no.error_message, /no longer valid/);
  bot.fail.push((c) => c.method === "answerPreCheckoutQuery" && { status: 400, body: { description: "query is too old" } });
  assert.equal((await query()).status, 200); // or Telegram would keep repeating it
});

test("a payment is recorded once, even if Telegram delivers it twice", async () => {
  await paid(USER, 50, "c1");
  await paid(USER, 50, "c1");
  assert.deepEqual(await donations(), [{ user_id: USER, amount: 50, charge_id: "c1", created_at: "2026-01-01 00:00:00", refunded_at: null }]);
  assert.equal(bot.texts().filter((t) => t.includes("Thank you")).length, 1);
  assert.equal(bot.of("sendMessage").filter((c) => c.chat_id === ADMIN).length, 1);
});

test("a payment that can't be saved is asked for again", async () => {
  await bot.sql("CREATE TRIGGER broken BEFORE INSERT ON donations BEGIN SELECT RAISE(ABORT, 'full'); END");
  assert.equal((await paid(USER, 60, "c2")).status, 500);
  await bot.sql("DROP TRIGGER broken");
  assert.equal((await paid(USER, 60, "c2")).status, 200);
  assert.equal((await donations()).length, 2);
});

test("an admin's own payment counts in the middle of another action", async () => {
  await bot.tap(ADMIN, "adm:add_artist::0:0");
  await paid(ADMIN, 5, "c3");
  assert.equal((await donations()).length, 3);
  await bot.msg(ADMIN, "/cancel");
});

test("admins see donations and can refund one, after confirming", async () => {
  await bot.msg(ADMIN, "/admin");
  assert.ok(buttons(bot.last("sendMessage")).some((b) => b.callback_data === "adm:donations::0:0"));
  await bot.tap(ADMIN, "adm:donations::0:0");
  const m = bot.last("sendMessage");
  assert.match(m.text, /Received: 115 ⭐[\s\S]*3 donations from 2 people\nBot balance now: 75 ⭐/);
  const [{ id }] = await bot.sql("SELECT id FROM donations WHERE charge_id = 'c1'");
  assert.ok(buttons(m).some((b) => b.callback_data === `adm:refund::${id}:0`));

  await bot.tap(USER, `adm:refund_ok::${id}:0`); // not an admin
  await bot.tap(ADMIN, `adm:refund::${id}:0`);
  assert.equal(bot.of("refundStarPayment").length, 0);
  bot.fail.push((c) => c.method === "refundStarPayment" && { status: 400, body: { description: "BALANCE_TOO_LOW" } });
  await bot.tap(ADMIN, `adm:refund_ok::${id}:0`);
  assert.match(bot.last("editMessageText").text, /BALANCE_TOO_LOW/);
  assert.equal((await donations())[0].refunded_at, null);

  bot.fail.length = bot.calls.length = 0;
  await bot.tap(ADMIN, `adm:refund_ok::${id}:0`);
  await bot.tap(ADMIN, `adm:refund_ok::${id}:0`);
  assert.deepEqual(bot.of("refundStarPayment").map((c) => [c.user_id, c.telegram_payment_charge_id]), [[USER, "c1"]]);
  assert.ok((await donations())[0].refunded_at);
  await bot.tap(ADMIN, "adm:donations::0:0");
  assert.match(bot.last("sendMessage").text, /Received: 65 ⭐/);
});

test("a refund made outside the bot is noted from Telegram's message", async () => {
  await bot.update({ message: { message_id: 1, chat: { id: USER, type: "private" }, from: { id: 1, is_bot: true }, refunded_payment: payment(60, "c2") } });
  assert.ok((await donations())[1].refunded_at);
});

test("/paysupport reaches the admins, and their answer reaches the user", async () => {
  await bot.msg(USER, "/paysupport", { lang: "en" });
  assert.match(bot.last("sendMessage").text, /Your latest donations[\s\S]*60 ⭐ · refunded/);
  await bot.msg(USER, "I paid <twice>", { lang: "en" });
  const m = bot.of("sendMessage").find((c) => c.chat_id === ADMIN);
  assert.match(m.text, /I paid &lt;twice&gt;/);
  assert.ok(buttons(m).some((b) => b.callback_data === `adm:pay_reply::${USER}:0`));
  bot.calls.length = 0;
  await bot.msg(USER, "Song 3", { lang: "en" }); // one message only: this is a search again
  assert.ok(!bot.calls.some((c) => c.chat_id === ADMIN));

  await bot.tap(ADMIN, `adm:pay_reply::${USER}:0`);
  await bot.msg(ADMIN, "Fixed & refunded");
  assert.match(bot.of("sendMessage").find((c) => c.chat_id === USER && c.text.includes("Answer")).text, /Fixed &amp; refunded/);

  bot.calls.length = 0;
  await bot.msg(USER, "/paysupport");
  await bot.msg(USER, "/start"); // a command ends the wait
  await bot.msg(USER, "Song 3");
  assert.ok(!bot.calls.some((c) => c.chat_id === ADMIN));
  await bot.msg(USER, "/terms");
  assert.match(bot.last("sendMessage").text, /Donation terms/);
});

test("the app gets an invoice link", async () => {
  assert.equal((await (await bot.api(USER, "/api/me")).json()).can_donate, true);
  const r = await bot.api(USER, "/api/donate", { json: { amount: "30" } });
  assert.match((await r.json()).url, /^https:\/\/t\.me\/\$/);
  assert.equal(bot.last("createInvoiceLink").payload, "donate:30");
  assert.equal((await bot.api(USER, "/api/donate", { json: { amount: 0 } })).status, 400);
});

test("a bot connected by an older version starts receiving payment queries by itself", async () => {
  await bot.setup("connect");
  assert.ok(bot.last("setWebhook").allowed_updates.includes("pre_checkout_query"));
  bot.setAllowed(["message", "callback_query"]);
  bot.calls.length = 0;
  const check = async () => (await bot.mf.getWorker()).scheduled({ cron: "*/10 * * * *" });
  await check();
  await check();
  assert.equal(bot.of("setWebhook").length, 1);
  assert.ok(bot.of("setMyCommands")[0].commands.some((c) => c.command === "donate"));
  assert.ok(!bot.texts().some((t) => t.includes("systemctl")));
});

test("backups contain the donations, and an old backup doesn't delete them", async () => {
  const before = await donations();
  const restore = async (id, bytes) => {
    bot.files[id] = bytes;
    bot.calls.length = 0;
    await bot.msg(ADMIN, undefined, { document: { file_id: id, file_name: "albums-backup-1.db.gz" } });
    await bot.until(() => bot.of("sendMessage").some((c) => buttons(c).some((b) => b.callback_data === "adm:restore_ok::0:0")), "question");
    await bot.tap(ADMIN, "adm:restore_ok::0:0");
    await bot.until(() => bot.texts().some((t) => /Backup restored|was not restored/.test(t)), "restore");
    assert.ok(bot.texts().some((t) => t.includes("Backup restored")));
  };
  await bot.msg(ADMIN, "/backup");
  const file = (await bot.until(() => bot.last("sendDocument"), "backup")).files.document.data;
  await restore("old", fixture("backup.db.gz")); // from before donations existed
  assert.deepEqual(await donations(), before);
  // Lost rows come back, a refund made since the backup stays, and nothing is doubled.
  await bot.sql("DELETE FROM donations WHERE charge_id = 'c1'");
  await bot.sql("UPDATE donations SET refunded_at = '2026-02-02 00:00:00' WHERE charge_id = 'c3'");
  await restore("new", file);
  const now = Object.fromEntries((await donations()).map((d) => [d.charge_id, d.refunded_at]));
  assert.deepEqual(now, { c1: before[0].refunded_at, c2: before[1].refunded_at, c3: "2026-02-02 00:00:00" });
});

test("someone an admin blocked can still get help with a payment, and a late payment is thanked", async () => {
  const uid = 7700;
  await paid(uid, 25, "blocked-1");
  await bot.sql("INSERT INTO user_status (user_id, blocked) VALUES (?, 1)", uid);
  bot.calls.length = 0;
  await paid(uid, 30, "blocked-2");
  assert.match(bot.last("sendMessage").text, /Thank you/);
  await bot.msg(uid, "/donate");
  await bot.msg(uid, "hello");
  assert.equal(bot.of("sendMessage").filter((c) => c.chat_id === uid).length, 1);
  await bot.msg(uid, "/paysupport");
  await bot.msg(uid, "Please refund me");
  assert.ok(bot.of("sendMessage").some((c) => c.chat_id === ADMIN && c.text.includes("Please refund me")));
  assert.match(bot.last("sendMessage").text, /was sent to the admins/);
  await bot.msg(uid, "/start");
  assert.match(bot.last("sendMessage").text, /can't use this bot/);
});
