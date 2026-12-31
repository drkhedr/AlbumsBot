/** Placeholders in broadcasts, such as {name}: each person gets the message with their own details filled in. */
import type { Ctx } from "./context.ts";
import type { Recipient } from "./db.ts";
import { detect, esc, type Lang, translator } from "./i18n.ts";
import { startLink } from "./keyboards.ts";

/** Each placeholder and the most characters it can turn into. */
const MAX_LENGTH = { name: 64, full_name: 129, username: 64, joined: 24, songs: 9, invited: 9, invite_link: 64 };
type Placeholder = keyof typeof MAX_LENGTH;
const PATTERN = new RegExp(`\\{(${Object.keys(MAX_LENGTH).join("|")})\\}`, "gi"); // phones like to write {Name}

export const placeholdersIn = (html: string): Set<Placeholder> =>
  new Set([...html.matchAll(PATTERN)].map((m) => m[1].toLowerCase() as Placeholder));

/** One person's values, not escaped. */
export function valuesFor(ctx: Ctx, r: Recipient, songs: number): Record<Placeholder, string> {
  const lang: Lang = detect(r.language_code, r.lang);
  const name = r.first_name || translator(lang)("there");
  return {
    name, full_name: [r.first_name, r.last_name].filter(Boolean).join(" ") || name,
    username: r.username ? `@${r.username}` : name,
    joined: new Date(`${r.joined_at.replace(" ", "T")}Z`).toLocaleDateString(lang === "ar" ? "ar-EG-u-nu-latn" : "en-GB", { dateStyle: "medium", timeZone: "UTC" }),
    songs: String(songs), invited: String(r.invited),
    invite_link: r.code ? startLink(ctx.botName ?? "", "ref", r.code) : `https://t.me/${ctx.botName ?? ""}`,
  };
}

/** Filled in one go, so a name that looks like a placeholder stays a name. */
export const fill = (html: string, values: Record<Placeholder, string>): string =>
  html.replace(PATTERN, (_, key: string) => esc(values[key.toLowerCase() as Placeholder]));

/** Whether the message could pass Telegram's limit for somebody, once the values are in. */
export function mayBeTooLong(html: string, limit: number): boolean {
  const plain = html.replace(/<[^>]*>/g, "").replace(/&(#\d+|#x[\da-f]+|\w+);/gi, "x");
  let length = plain.length;
  for (const [match, key] of plain.matchAll(PATTERN)) length += MAX_LENGTH[key.toLowerCase() as Placeholder] - match.length;
  return length > limit;
}

/** The admin's own values, for previews. */
export async function ownValues(ctx: Ctx, userId: number): Promise<Record<Placeholder, string>> {
  const [[me], songs] = await Promise.all([ctx.db.recipients([userId], true), ctx.db.songCounts(userId)]);
  return valuesFor(ctx, me, songs[userId] ?? 0);
}
