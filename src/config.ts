import type { Broadcast } from "./broadcast.ts";
import type { Delivery } from "./delivery.ts";
import type { Maintenance } from "./maintenance.ts";

/** Bindings (wrangler.jsonc) plus the secrets and variables set in the Cloudflare dashboard. */
export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  DELIVERY: DurableObjectNamespace<Delivery>;
  BROADCAST: DurableObjectNamespace<Broadcast>;
  MAINTENANCE: DurableObjectNamespace<Maintenance>;
  API_LIMITER: RateLimit;
  SEND_LIMITER: RateLimit;
  BOT_TOKEN?: string;
  ADMIN_IDS?: string;
  STORAGE_CHAT_ID?: string;
  PROTECT_CONTENT?: string;
  INIT_DATA_MAX_AGE?: string;
  BACKUP_INTERVAL_HOURS?: string;
  SETUP_OPEN?: string;
}

export interface Config {
  token: string;
  adminIds: number[];
  /** Mini App address: always /app/ on the address this Worker is reached at. There is deliberately no
      WEBAPP_URL variable as on the server version: a value copied from there sent people to the old server. */
  webappUrl: string | null;
  /** Chat where files uploaded in the web admin panel are stored; default: the uploading admin's own chat. */
  storageChatId: number | null;
  protect: boolean;
  initDataMaxAge: number;
  backupIntervalHours: number;
}

function num(raw: string | undefined, fallback: number): number {
  const n = Number(raw?.trim() || fallback);
  return Number.isFinite(n) ? n : fallback;
}

export function loadConfig(env: Env, origin?: string): Config {
  return {
    token: env.BOT_TOKEN?.trim() ?? "",
    adminIds: [...new Set((env.ADMIN_IDS ?? "").split(/[\s,;]+/).map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))],
    webappUrl: origin ? `${origin}/app/` : null,
    storageChatId: num(env.STORAGE_CHAT_ID, 0) || null,
    protect: !["0", "false", "no", "off"].includes((env.PROTECT_CONTENT ?? "").trim().toLowerCase()),
    initDataMaxAge: Math.max(1, num(env.INIT_DATA_MAX_AGE, 3600)),
    backupIntervalHours: num(env.BACKUP_INTERVAL_HOURS, 24),
  };
}

export const isAdmin = (cfg: Config, userId: number | undefined): boolean =>
  userId !== undefined && cfg.adminIds.includes(userId);
