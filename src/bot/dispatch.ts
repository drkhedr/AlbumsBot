/** Telegram webhook: works out who sent an update and which handler gets it. */
import { isAdmin } from "../config.ts";
import { type Ctx, withLang } from "../context.ts";
import { detect } from "../i18n.ts";
import { ADMIN_ONLY } from "../setup.ts";
import { TelegramError, type Update } from "../telegram.ts";
import { adminCallback, adminMessage } from "./admin.ts";
import { checkPayment, paymentHelp, recordPayment, thank } from "./donate.ts";
import { holdCallback, holdMessage, memberChanged } from "./join.ts";
import { answer, userCallback, userMessage } from "./user.ts";

export async function handleUpdate(base: Ctx, update: Update): Promise<void> {
  const { message: m, callback_query: cb, pre_checkout_query: pay } = update;
  if (pay) return checkPayment(base, pay);
  if (update.chat_member) return memberChanged(base, update.chat_member);
  const payment = m?.successful_payment || m?.refunded_payment;
  // Outside the try below: when a payment can't be saved, Telegram has to send it again.
  const stars = payment ? await recordPayment(base, m) : null;
  const from = m?.from ?? cb?.from;
  if (!from || from.is_bot) return;
  let ctx = withLang(base, detect(from.language_code));
  // Payments always count. Admins are left out because adding many songs at once is normal for them.
  if (!payment && !isAdmin(base.cfg, from.id) && !(await base.env.API_LIMITER.limit({ key: `chat:${from.id}` })).success) return;
  try {
    const known = await base.db.touchUser(from);
    ctx = withLang(base, detect(from.language_code, known.lang));
    if (payment) {
      if (stars) await thank(ctx, m!, stars);
      return;
    }
    if (known.blocked && !isAdmin(ctx.cfg, from.id)) { // only buttons, /start and questions about payments get an answer
      if (cb) await answer(ctx, cb, ctx.t("err_blocked"), true);
      else if (m?.chat.type === "private" && !(await paymentHelp(ctx, m)) && m.text?.startsWith("/start")) {
        await ctx.tg.message(m.chat.id, ctx.t("err_blocked"));
      }
      return;
    }
    if (cb) {
      const parts = (cb.data ?? "").split(":");
      if (parts[0] === "adm" && isAdmin(ctx.cfg, from.id)) {
        // In a group everyone would see the answer: users' names, payments, or a backup of the database.
        if (cb.message && cb.message.chat.type !== "private") await answer(ctx, cb, ctx.t("adm_private_only"), true);
        else await adminCallback(ctx, cb, parts);
      }
      else if (isAdmin(ctx.cfg, from.id) || !(await holdCallback(ctx, cb, parts))) await userCallback(ctx, cb, parts);
    } else if (m) {
      const [, command, bot, args] = /^\/(\w+)(?:@(\w+))?(?:\s+([\s\S]*))?$/.exec(m.text ?? "") ?? [];
      if (bot && bot.toLowerCase() !== ctx.botName?.toLowerCase()) return; // for another bot in a group
      const name = command?.toLowerCase() ?? null;
      if (isAdmin(ctx.cfg, from.id)) {
        if (m.chat.type === "private") {
          if (await adminMessage(ctx, m, name)) return;
        } else if ((ADMIN_ONLY as readonly (string | null)[]).includes(name)) {
          await ctx.tg.message(m.chat.id, ctx.t("adm_private_only"));
          return;
        }
      } else if (await holdMessage(ctx, m, name, args ?? "")) return;
      await userMessage(ctx, m, name, args ?? "");
    }
  } catch (e) {
    if (e instanceof TelegramError && e.code === 403) return; // the user blocked the bot
    console.error("update failed", e);
    await ctx.tg.message(m?.chat.id ?? from.id, ctx.t("err_generic")).catch(() => {});
  }
}
