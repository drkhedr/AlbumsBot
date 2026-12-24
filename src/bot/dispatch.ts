/** Telegram webhook: works out who sent an update and which handler gets it. */
import { isAdmin } from "../config.ts";
import { type Ctx, withLang } from "../context.ts";
import { detect } from "../i18n.ts";
import { TelegramError, type Update } from "../telegram.ts";
import { adminCallback, adminMessage } from "./admin.ts";
import { userCallback, userMessage } from "./user.ts";

export async function handleUpdate(base: Ctx, update: Update): Promise<void> {
  const { message: m, callback_query: cb } = update;
  const from = m?.from ?? cb?.from;
  if (!from || from.is_bot) return;
  let ctx = withLang(base, detect(from.language_code));
  try {
    ctx = withLang(base, detect(from.language_code, await base.db.touchUser(from)));
    if (cb) {
      const parts = (cb.data ?? "").split(":");
      if (parts[0] === "adm" && isAdmin(ctx.cfg, from.id)) await adminCallback(ctx, cb, parts);
      else await userCallback(ctx, cb, parts);
    } else if (m) {
      const [, command, bot, args] = /^\/(\w+)(?:@(\w+))?(?:\s+([\s\S]*))?$/.exec(m.text ?? "") ?? [];
      if (bot && bot.toLowerCase() !== ctx.botName?.toLowerCase()) return; // for another bot in a group
      const name = command?.toLowerCase() ?? null;
      if (isAdmin(ctx.cfg, from.id) && (await adminMessage(ctx, m, name))) return;
      await userMessage(ctx, m, name, args ?? "");
    }
  } catch (e) {
    if (e instanceof TelegramError && e.code === 403) return; // the user blocked the bot
    console.error("update failed", e);
    await ctx.tg.message(m?.chat.id ?? from.id, ctx.t("err_generic")).catch(() => {});
  }
}
