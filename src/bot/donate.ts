/** Donations in Telegram Stars. They are voluntary: nothing in the bot is locked behind a payment. */
import type { Ctx } from "../context.ts";
import { withLang } from "../context.ts";
import type { Donation } from "../db.ts";
import { detect, esc, translator } from "../i18n.ts";
import { adm, btn, kb, PAGE_SIZE } from "../keyboards.ts";
import { type Message, type PreCheckoutQuery, TelegramError, type User } from "../telegram.ts";
import type { View } from "./user.ts";

const CURRENCY = "XTR"; // Telegram Stars
const AMOUNTS = [25, 50, 100, 250, 500, 1000];
export const MAX_STARS = 10_000;
/** After /paysupport, the next message within this time is passed on to the admins. */
const SUPPORT_STEP = "paysupport";
const SUPPORT_MS = 15 * 60 * 1000;

/** A whole number of Stars within the limits, also written with Arabic digits; anything else → null. */
export function parseStars(raw: unknown): number | null {
  const s = String(raw ?? "").trim().replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x660));
  const n = /^\d{1,6}$/.test(s) ? Number(s) : 0;
  return n >= 1 && n <= MAX_STARS ? n : null;
}

const invoice = (ctx: Ctx, stars: number) => ({
  title: ctx.t("donate_title"), description: ctx.t("donate_description"), payload: `donate:${stars}`,
  provider_token: "", currency: CURRENCY, prices: [{ label: ctx.t("donate_title"), amount: stars }],
});

/** Forwarded copies of the invoice open the bot (t.me/<bot>?start=donate) instead of being payable themselves. */
export const sendInvoice = (ctx: Ctx, chat: number, stars: number) =>
  ctx.tg.call("sendInvoice", { chat_id: chat, start_parameter: "donate", ...invoice(ctx, stars) });

/** For the Mini App, which opens the payment window itself. */
export const invoiceLink = (ctx: Ctx, stars: number) => ctx.tg.call<string>("createInvoiceLink", invoice(ctx, stars));

/** /donate shows the amounts, /donate 75 goes straight to the invoice. */
export async function donate(ctx: Ctx, chat: number, args = ""): Promise<void> {
  const stars = parseStars(args);
  if (stars) return void (await sendInvoice(ctx, chat, stars));
  const buttons = AMOUNTS.map((n) => btn(`${n} ⭐`, `donate:${n}`));
  await ctx.tg.message(chat, (args.trim() ? `${ctx.t("donate_bad_amount", { max: MAX_STARS })}\n\n` : "") + ctx.t("donate_prompt"),
    kb(buttons.slice(0, 3), buttons.slice(3)));
}

// ---- payments --------------------------------------------------------------------------

/** Telegram cancels the payment unless this is answered within 10 seconds, so nothing else happens first. */
export async function checkPayment(ctx: Ctx, q: PreCheckoutQuery): Promise<void> {
  const ok = q.currency === CURRENCY && q.invoice_payload === `donate:${q.total_amount}`;
  await ctx.tg.call("answerPreCheckoutQuery", { pre_checkout_query_id: q.id, ok,
    error_message: ok ? undefined : translator(detect(q.from.language_code))("donate_invalid") })
    // Not worth a repeat from Telegram: by then the 10 seconds are over.
    .catch((e) => console.error("answerPreCheckoutQuery:", e.message));
}

/**
 * Record a payment or a refund. Errors are passed on, so the webhook call fails and Telegram sends the
 * update again. Returns the new donation's Stars, or null if there is nothing new (repeated updates).
 */
export async function recordPayment(ctx: Ctx, m: Message): Promise<number | null> {
  if (m.refunded_payment) await ctx.db.markRefunded(m.refunded_payment.telegram_payment_charge_id);
  const p = m.successful_payment;
  if (!p || p.currency !== CURRENCY || !m.from) return null;
  const at = m.date ?? Math.floor(Date.now() / 1000);
  return (await ctx.db.addDonation(m.from.id, p.total_amount, p.telegram_payment_charge_id, at)) ? p.total_amount : null;
}

const fullName = (u: { id: number; first_name?: string | null; last_name?: string | null; username?: string | null }) =>
  ([u.first_name, u.last_name].filter(Boolean).join(" ") || String(u.id)) + (u.username ? ` @${u.username}` : "");
const link = (u: User) => `<a href="tg://user?id=${u.id}">${esc(fullName(u))}</a> (<code>${u.id}</code>)`;

/** Message every admin in their own language. Returns how many got it. */
async function tellAdmins(ctx: Ctx, make: (ctx: Ctx) => View): Promise<number> {
  let sent = 0;
  for (const id of ctx.cfg.adminIds) {
    const view = make(withLang(ctx, await ctx.db.userLang(id)));
    await ctx.tg.message(id, ...view).then(() => sent++, (e) => console.warn("message to an admin:", e.message));
  }
  return sent;
}

export async function thank(ctx: Ctx, m: Message, stars: number): Promise<void> {
  await tellAdmins(ctx, (a) => [a.t("adm_donation", { user: link(m.from!), n: stars }), kb()]);
  await ctx.tg.message(m.chat.id, ctx.t("donate_thanks", { n: stars }));
}

// ---- /paysupport, which Telegram requires of bots that take payments ------------------------

const donationLine = (d: Donation, t: Ctx["t"]) =>
  `${d.created_at.slice(0, 10)} · ${d.amount} ⭐${d.refunded_at ? ` · ${t("donation_refunded")}` : ""}`;

export async function paySupport(ctx: Ctx, uid: number): Promise<void> {
  const own = await ctx.db.userDonations(uid, 5);
  await ctx.db.setStep(uid, SUPPORT_STEP, { at: Date.now() });
  await ctx.tg.message(uid, ctx.t("paysupport_prompt")
    + (own.length ? `\n\n${ctx.t("paysupport_yours")}\n${own.map((d) => donationLine(d, ctx.t)).join("\n")}` : ""));
}

/** The message after /paysupport goes to the admins. Any command ends the wait. Returns true if it was passed on. */
export async function supportMessage(ctx: Ctx, m: Message, command: string | null): Promise<boolean> {
  if (m.chat.type !== "private") return false;
  const step = await ctx.db.takeStep(m.from!.id, SUPPORT_STEP);
  if (!step || command || !m.text || m.text.startsWith("/") || Date.now() - step.at > SUPPORT_MS) return false;
  const uid = m.from!.id;
  const { success } = await ctx.env.SEND_LIMITER.limit({ key: `support:${uid}` });
  const own = await ctx.db.userDonations(uid, 5);
  const sent = success && await tellAdmins(ctx, (a) => [
    `${a.t("adm_support", { user: link(m.from!) })}\n\n${esc(m.text!.slice(0, 2000))}`
      + (own.length ? `\n\n${a.t("adm_support_donations")}\n${own.map((d) => donationLine(d, a.t)).join("\n")}` : ""),
    kb([btn(a.t("adm_btn_reply"), adm("pay_reply", "", uid)), btn(a.t("adm_btn_donations"), adm("donations"))])]);
  await ctx.tg.message(uid, ctx.t(sent ? "paysupport_sent" : "paysupport_failed"));
  return true;
}

/** Payment questions of people an admin blocked. Only those who donated reach the admins. Returns true if this was one. */
export async function paymentHelp(ctx: Ctx, m: Message): Promise<boolean> {
  const command = /^\/(\w+)/.exec(m.text ?? "")?.[1].toLowerCase() ?? null;
  if (command === "terms") await ctx.tg.message(m.chat.id, ctx.t("terms"));
  else if (!(await ctx.db.userDonations(m.from!.id, 1)).length) return false;
  else if (command === "paysupport" || command === "support") await paySupport(ctx, m.from!.id);
  else return supportMessage(ctx, m, command);
  return true;
}

/** An admin's answer to a /paysupport message. */
export async function replyToSupport(ctx: Ctx, chat: number, uid: number, text: string): Promise<void> {
  const t = translator(await ctx.db.userLang(uid));
  try {
    await ctx.tg.message(uid, `${t("paysupport_reply")}\n\n${esc(text.slice(0, 3000))}`);
  } catch (e) {
    if (!(e instanceof TelegramError)) throw e;
    return void (await ctx.tg.message(chat, ctx.t("adm_reply_failed", { error: esc(e.message) })));
  }
  await ctx.tg.message(chat, ctx.t("adm_reply_sent"));
}

// ---- admin panel -------------------------------------------------------------------------

/** The real balance also reflects withdrawals. Without an answer from Telegram (null) the rest is still useful. */
export const starBalance = (ctx: Ctx): Promise<number | null> =>
  ctx.tg.call<{ amount: number }>("getMyStarBalance").then((b) => b.amount, () => null);

export async function donationsView(ctx: Ctx, page = 0): Promise<View> {
  const { t } = ctx;
  const [sum, rows] = [await ctx.db.donationTotals(), await ctx.db.listDonations(PAGE_SIZE + 1, page * PAGE_SIZE)];
  const balance = await starBalance(ctx);
  const shown = rows.slice(0, PAGE_SIZE);
  const text = [
    t("adm_donations", { ...sum }),
    ...(balance === null ? [] : [t("adm_donations_balance", { n: balance })]),
    "",
    ...(shown.length ? shown.map((d) => `#${d.id} · ${donationLine(d, t)} · ${esc(fullName({ ...d, id: d.user_id }))}`) : [t("adm_donations_none")]),
  ].join("\n");
  const refunds = shown.filter((d) => !d.refunded_at).map((d) => btn(`↩️ #${d.id} · ${d.amount} ⭐`, adm("refund", "", d.id)));
  return [text, kb(
    ...Array.from({ length: Math.ceil(refunds.length / 2) }, (_, i) => refunds.slice(i * 2, i * 2 + 2)),
    [page > 0 && btn("◀️", adm("donations", "", 0, page - 1)), rows.length > PAGE_SIZE && btn("▶️", adm("donations", "", 0, page + 1))],
    [btn(t("btn_admin_panel"), adm("menu"))],
  )];
}

export async function askRefund(ctx: Ctx, id: number): Promise<View | null> {
  const d = await ctx.db.getDonation(id);
  if (!d || d.refunded_at) return null;
  return [ctx.t("adm_refund_confirm", { n: d.amount, user: esc(fullName({ ...d, id: d.user_id })) }),
    kb([btn(ctx.t("adm_refund_yes"), adm("refund_ok", "", id)), btn(ctx.t("adm_keep"), adm("del_no"))])];
}

/** Give a donation back. ``text`` tells the admin how it went, as HTML. */
export async function refundDonation(ctx: Ctx, id: number): Promise<{ ok: boolean; text: string }> {
  const d = await ctx.db.getDonation(id);
  if (!d || d.refunded_at) return { ok: false, text: ctx.t("adm_refund_gone") };
  try {
    await ctx.tg.call("refundStarPayment", { user_id: d.user_id, telegram_payment_charge_id: d.charge_id });
  } catch (e) {
    if (!(e instanceof TelegramError)) throw e;
    if (!e.message.includes("CHARGE_ALREADY_REFUNDED")) return { ok: false, text: ctx.t("adm_refund_failed", { error: esc(e.message) }) };
  }
  await ctx.db.markRefunded(d.charge_id);
  return { ok: true, text: ctx.t("adm_refund_done", { n: d.amount }) };
}
export const refund = async (ctx: Ctx, id: number): Promise<string> => (await refundDonation(ctx, id)).text;
