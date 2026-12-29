/** Cloudflare Worker entry point: Telegram webhook, Mini App, its API, /setup, and hourly backups. */
import { handleUpdate } from "./bot/dispatch.ts";
import { type Env, loadConfig } from "./config.ts";
import { makeContext } from "./context.ts";
import { LAST_BACKUP_KEY } from "./maintenance.ts";
import { CONNECTED, handleSetup, keepConnected, rememberOrigin, requireSetupOpen, WEBHOOK_PATH } from "./setup.ts";
import type { Update } from "./telegram.ts";
import { TelegramError } from "./telegram.ts";
import { safeEqual, webhookSecret } from "./web/auth.ts";
import { handleApi } from "./web/api.ts";
import { HttpError, json, secured } from "./web/http.ts";

export { Broadcast } from "./broadcast.ts";
export { Delivery } from "./delivery.ts";
export { Maintenance } from "./maintenance.ts";

async function route(request: Request, env: Env, exec: ExecutionContext, url: URL): Promise<Response> {
  const path = url.pathname;
  const page = (file: string) => env.ASSETS.fetch(new Request(new URL(file, url), { method: request.method, headers: request.headers }));

  if (path === WEBHOOK_PATH && request.method === "POST") {
    const { token } = loadConfig(env);
    const sent = request.headers.get("X-Telegram-Bot-Api-Secret-Token") ?? "";
    if (!token || !safeEqual(sent, await webhookSecret(token))) throw new HttpError(403, "Forbidden");
    // Answer only when done: Telegram then delivers a chat's messages one by one, which keeps songs in order.
    const ctx = await makeContext(env, url.origin);
    await rememberOrigin(ctx, url.origin);
    await handleUpdate(ctx, await request.json<Update>());
    return json({ ok: true });
  }
  if (path.startsWith("/api/")) return handleApi(await makeContext(env, url.origin), request, url, exec);
  if (path.startsWith("/setup/")) return handleSetup(env, await makeContext(env, url.origin), request, url);
  if (path === "/healthz") return json({ ok: true });
  if (request.method !== "GET" && request.method !== "HEAD") throw new HttpError(405, "Method not allowed");
  if (path === "/setup") {
    await requireSetupOpen(await makeContext(env, url.origin), request, url);
    const res = await page("/setup");
    const out = new Response(res.body, res);
    out.headers.set("Cache-Control", "no-store"); // or a browser could show it after it's closed
    return out;
  }
  if (path === "/") return new Response(null, { status: 302, headers: { Location: "/app/" } });
  if (path === "/app") return new Response(null, { status: 302, headers: { Location: `/app/${url.search}` } });
  if (path === "/app/") return page("/");
  if (path.startsWith("/app/static/")) return page(path.slice("/app".length));
  throw new HttpError(404, "Not found");
}

export default {
  async fetch(request, env, exec): Promise<Response> {
    const url = new URL(request.url);
    let res: Response;
    try {
      res = await route(request, env, exec, url);
    } catch (e) {
      if (e instanceof HttpError) res = json({ error: e.message, code: e.code }, e.status);
      else if (e instanceof TelegramError) res = json({ error: `Telegram error: ${e.message}`, code: "telegram" }, 502);
      else {
        console.error("request failed", e);
        res = json({ error: "Something went wrong. Please try again." }, 500);
      }
    }
    return secured(res, url.pathname);
  },

  /** Keep the bot connected here, and send the regular backup when it's due. Only while the bot runs here, so a bot that still runs
      on the old server doesn't send its admins two sets of backups. */
  async scheduled(_event, env): Promise<void> {
    const ctx = await makeContext(env);
    if (!ctx.cfg.token || !(await ctx.db.getState(CONNECTED))) return;
    await keepConnected(ctx).catch((e) => console.error("connection check failed", e));
    const interval = ctx.cfg.backupIntervalHours * 3600;
    if (interval <= 0 || !ctx.cfg.adminIds.length) return;
    const last = Number((await ctx.db.getSetting(LAST_BACKUP_KEY)) ?? 0);
    // Half an hour of slack, so the regular check doesn't push a daily backup later each day.
    if (Date.now() / 1000 < last + interval - 1800) return;
    await env.MAINTENANCE.get(env.MAINTENANCE.idFromName("main")).backup(ctx.cfg.adminIds);
  },
} satisfies ExportedHandler<Env>;
