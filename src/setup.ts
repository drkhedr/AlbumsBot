/** The owner's /setup page: check the installation, load a backup, and move the bot here.
    Every call must carry the bot token, which only the owner knows. Once the bot runs here the page
    is closed as well: it opens only with a link the bot sends to an admin (/setup in the chat). */
import type { Env } from "./config.ts";
import type { Ctx } from "./context.ts";
import { LANGS, translator } from "./i18n.ts";
import { retrying } from "./telegram.ts";
import { makeSetupKey, safeEqual, validSetupKey, webhookSecret } from "./web/auth.ts";
import { HttpError, json } from "./web/http.ts";

export const WEBHOOK_PATH = "/telegram/webhook";
export const CONNECTED = "connected"; // state key: set while Telegram sends updates here

/** Closed pages answer like pages that don't exist. SETUP_OPEN=1 (set in the Cloudflare dashboard)
    opens it for an owner whose bot can't send the link. */
export async function requireSetupOpen(ctx: Ctx, request: Request, url: URL): Promise<void> {
  if (ctx.env.SETUP_OPEN?.trim() === "1" || !(await ctx.db.getState(CONNECTED))) return;
  const key = request.headers.get("X-Setup-Key") || url.searchParams.get("key") || "";
  if (!(await validSetupKey(key, ctx.cfg.token))) throw new HttpError(404, "Not found");
}

/** Command menus in both languages, and the menu button that opens the Mini App. */
async function setupBotUi(ctx: Ctx): Promise<void> {
  const common = ["start", "search", "language", "help"] as const;
  const admin = [...common, "admin", "stats", "backup", "restore", "setup", "cancel"] as const;
  for (const lang of LANGS) {
    const t = translator(lang);
    const list = (names: readonly (typeof admin)[number][]) => names.map((n) => ({ command: n, description: t(`cmd_${n}`) }));
    const language_code = lang === "en" ? undefined : lang; // English is the default
    await ctx.tg.call("setMyCommands", { commands: list(common), language_code });
    for (const id of ctx.cfg.adminIds.slice(0, 10)) {
      await ctx.tg.call("setMyCommands", { commands: list(admin), language_code, scope: { type: "chat", chat_id: id } })
        .catch((e) => console.warn("admin commands (has this admin pressed Start?):", e.message));
    }
  }
  await ctx.tg.call("setChatMenuButton", { menu_button: { type: "web_app", text: "Open app", web_app: { url: ctx.cfg.webappUrl } } });
}

export async function handleSetup(env: Env, ctx: Ctx, request: Request, url: URL): Promise<Response> {
  await requireSetupOpen(ctx, request, url);
  if (!ctx.cfg.token) throw new HttpError(503, "BOT_TOKEN is not set", "no_token");
  if (request.method !== "POST") throw new HttpError(405, "Use POST");
  if (!safeEqual(request.headers.get("X-Bot-Token")?.trim() ?? "", ctx.cfg.token)) {
    // Only wrong guesses count: 10 a minute per address.
    const { success } = await env.SEND_LIMITER.limit({ key: `setup:${request.headers.get("CF-Connecting-IP")}` });
    throw success ? new HttpError(401, "Wrong token", "wrong_token") : new HttpError(429, "Too many requests", "slow_down");
  }
  const webhook = url.origin + WEBHOOK_PATH;
  const secret = await webhookSecret(ctx.cfg.token);

  switch (url.pathname) {
    case "/setup/status": {
      const info = await ctx.tg.call<{ url: string; pending_update_count: number; last_error_message?: string }>("getWebhookInfo");
      return json({
        bot: ctx.botName, admins: ctx.cfg.adminIds.length, connected: info.url === webhook,
        other_webhook: info.url !== webhook && info.url ? new URL(info.url).host : null,
        last_error: info.url === webhook ? info.last_error_message ?? null : null, counts: await ctx.db.counts(),
      });
    }
    case "/setup/restore": {
      if (!ctx.cfg.adminIds.length) throw new HttpError(400, "ADMIN_IDS is not set", "no_admins");
      if (!request.body) throw new HttpError(400, "No file", "restore_err_format");
      const result = await env.MAINTENANCE.get(env.MAINTENANCE.idFromName("main"))
        .restoreUpload(request.body, url.searchParams.get("apply") === "1");
      return json(result, result.ok ? 200 : 400);
    }
    case "/setup/connect":
      if (!ctx.cfg.adminIds.length) throw new HttpError(400, "ADMIN_IDS is not set", "no_admins");
      await setupBotUi(ctx);
      await retrying(() => ctx.tg.call("setWebhook", {
        url: webhook, secret_token: secret, allowed_updates: ["message", "callback_query"], drop_pending_updates: false,
      }));
      await ctx.db.setState(CONNECTED, "1");
      return json({ ok: true, key: await makeSetupKey(ctx.cfg.token) }); // keeps this visit going
    case "/setup/disconnect":
      await ctx.tg.call("deleteWebhook", { drop_pending_updates: false });
      await ctx.db.setState(CONNECTED, null);
      return json({ ok: true });
  }
  throw new HttpError(404, "Not found");
}
