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
/** State key, set while the bot is meant to run here: the address it was connected at ("1" if it was
    connected before addresses were recorded). */
export const CONNECTED = "connected";

/** Without pre_checkout_query Telegram cancels every payment. chat_member tells when someone leaves a required channel. */
const UPDATES = ["message", "callback_query", "pre_checkout_query", "chat_member"];

/** Make Telegram send updates to ``origin`` and open the Mini App there. */
async function connect(ctx: Ctx, origin: string): Promise<void> {
  await setCommands(ctx);
  await setMenuButton(ctx, origin);
  const secret_token = await webhookSecret(ctx.cfg.token);
  await retrying(() => ctx.tg.call("setWebhook", {
    url: origin + WEBHOOK_PATH, secret_token, allowed_updates: UPDATES, drop_pending_updates: false,
  }));
}

/**
 * Keep the menu button right, and take the bot back if another copy took it. The server version does that whenever it starts: it
 * points the menu button at its own address and removes the webhook. Admins are told, once a day at most.
 */
export async function keepConnected(ctx: Ctx): Promise<void> {
  const origin = await ctx.db.getState(CONNECTED);
  if (!origin?.startsWith("https://")) return;
  const info = await ctx.tg.call<{ url: string; allowed_updates?: string[] }>("getWebhookInfo");
  if (info.url === origin + WEBHOOK_PATH) {
    // Connected by an older version: ask for the kinds of updates added since, and refresh the command menus.
    if (UPDATES.some((u) => !info.allowed_updates?.includes(u))) return connect(ctx, origin);
    const menu = await ctx.tg.call<MenuButton>("getChatMenuButton");
    if (menu.text !== MENU_TEXT || menu.web_app?.url !== `${origin}/app/`) await setMenuButton(ctx, origin);
    // An update of the bot can bring new commands.
    if ((await ctx.db.getState(COMMANDS_SET)) !== commandsVersion(ctx)) await setCommands(ctx);
    return;
  }
  console.warn("another copy of the bot took over; connecting again");
  await connect(ctx, origin);
  const today = new Date().toISOString().slice(0, 10);
  if ((await ctx.db.getState("takeover_notice")) === today) return;
  await ctx.db.setState("takeover_notice", today);
  for (const id of ctx.cfg.adminIds) {
    const t = translator(await ctx.db.userLang(id));
    await ctx.tg.message(id, t("adm_taken_back")).catch((e) => console.warn("takeover notice:", e.message));
  }
}

let originSaved = false; // once per isolate
/** Fill in the address for bots connected before it was recorded, from a request that just came in.
    Only the owner's own domains lead to this Worker, so any of them is right. */
export async function rememberOrigin(ctx: Ctx, origin: string): Promise<void> {
  if (originSaved || !origin.startsWith("https://")) return;
  if ((await ctx.db.getState(CONNECTED)) === "1") {
    await ctx.db.setState(CONNECTED, origin);
    // Put the button (and the bot, if the old server took it) right now instead of at the next check.
    await keepConnected(ctx).catch((e) => console.error("connection check failed", e));
  }
  originSaved = true;
}

/** Closed pages answer like pages that don't exist. SETUP_OPEN=1 (set in the Cloudflare dashboard)
    opens it for an owner whose bot can't send the link. */
export async function requireSetupOpen(ctx: Ctx, request: Request, url: URL): Promise<void> {
  if (ctx.env.SETUP_OPEN?.trim() === "1" || !(await ctx.db.getState(CONNECTED))) return;
  const key = request.headers.get("X-Setup-Key") || url.searchParams.get("key") || "";
  await rememberOrigin(ctx, url.origin);
  if (!(await validSetupKey(key, ctx.cfg.token))) throw new HttpError(404, "Not found");
}

/** The button next to the message box; the owner chose this one label for everyone. */
const MENU_TEXT = "الالبومات";
interface MenuButton { type: string; text?: string; web_app?: { url: string } }

async function setMenuButton(ctx: Ctx, origin: string): Promise<void> {
  await retrying(() => ctx.tg.call("setChatMenuButton", { menu_button: { type: "web_app", text: MENU_TEXT, web_app: { url: `${origin}/app/` } } }));
}

const COMMANDS = ["start", "search", "invite", "donate", "language", "help", "paysupport"] as const;
/** They show or change private things, so they only work in an admin's private chat with the bot. */
export const ADMIN_ONLY = ["admin", "stats", "users", "broadcast", "campaigns", "channels", "backup", "restore", "setup", "cancel"] as const;
const ADMIN_COMMANDS = [...COMMANDS, ...ADMIN_ONLY] as const;
/** State key: the commands and admins the menus were last made for. */
const COMMANDS_SET = "commands_set";
const commandsVersion = (ctx: Ctx) => `${ADMIN_COMMANDS.join(" ")} | ${ctx.cfg.adminIds.join(" ")}`;

/** Command menus in both languages. */
async function setCommands(ctx: Ctx): Promise<void> {
  for (const lang of LANGS) {
    const t = translator(lang);
    const list = (names: readonly (typeof ADMIN_COMMANDS)[number][]) => names.map((n) => ({ command: n, description: t(`cmd_${n}`) }));
    const language_code = lang === "en" ? undefined : lang; // English is the default
    await ctx.tg.call("setMyCommands", { commands: list(COMMANDS), language_code });
    for (const id of ctx.cfg.adminIds.slice(0, 10)) {
      await ctx.tg.call("setMyCommands", { commands: list(ADMIN_COMMANDS), language_code, scope: { type: "chat", chat_id: id } })
        .catch((e) => console.warn("admin commands (has this admin pressed Start?):", e.message));
    }
  }
  await ctx.db.setState(COMMANDS_SET, commandsVersion(ctx));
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

  switch (url.pathname) {
    case "/setup/status": {
      const info = await ctx.tg.call<{ url: string; pending_update_count: number; last_error_message?: string }>("getWebhookInfo");
      const menu = await ctx.tg.call<MenuButton>("getChatMenuButton");
      return json({
        app: ctx.cfg.webappUrl, menu: menu.web_app?.url ?? null,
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
      await connect(ctx, url.origin);
      await ctx.db.setState(CONNECTED, url.origin);
      return json({ ok: true, key: await makeSetupKey(ctx.cfg.token) }); // keeps this visit going
    case "/setup/disconnect":
      await ctx.tg.call("deleteWebhook", { drop_pending_updates: false });
      await ctx.db.setState(CONNECTED, null);
      return json({ ok: true });
  }
  throw new HttpError(404, "Not found");
}
