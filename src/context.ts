import { type Config, type Env, loadConfig } from "./config.ts";
import { Db } from "./db.ts";
import { type Lang, type T, translator } from "./i18n.ts";
import { Telegram } from "./telegram.ts";

/** Everything a handler needs for one request or update. */
export interface Ctx {
  env: Env;
  cfg: Config;
  db: Db;
  tg: Telegram;
  lang: Lang;
  t: T;
  botName: string | null;
}

let botName: { token: string; name: string } | null = null;

/** The bot's @username, for share links. Remembered in memory and in the database. */
export async function getBotName(cfg: Config, db: Db, tg: Telegram): Promise<string | null> {
  if (botName?.token === cfg.token) return botName.name;
  const key = `bot_username:${cfg.token.split(":")[0]}`;
  let name = await db.getState(key);
  if (!name) {
    try {
      name = (await tg.call<{ username: string }>("getMe")).username;
    } catch {
      return null; // share buttons are left out until Telegram answers
    }
    await db.setState(key, name);
  }
  botName = { token: cfg.token, name };
  return name;
}

export async function makeContext(env: Env, origin?: string): Promise<Ctx> {
  const cfg = loadConfig(env, origin);
  const db = await new Db(env.DB).ready();
  const tg = new Telegram(cfg.token);
  return { env, cfg, db, tg, lang: "en", t: translator("en"), botName: await getBotName(cfg, db, tg) };
}

export const withLang = (ctx: Ctx, lang: Lang): Ctx => ({ ...ctx, lang, t: translator(lang) });
