/** Messages from admins to users: one person, or a broadcast to everyone in the background. */
import { DurableObject } from "cloudflare:workers";
import type { Env } from "./config.ts";
import { type Ctx, makeContext, withLang } from "./context.ts";
import type { Audience } from "./db.ts";
import { esc, type Lang } from "./i18n.ts";
import { adm, btn, kb } from "./keyboards.ts";
import { fill, placeholdersIn, valuesFor } from "./placeholders.ts";
import { htmlText, type Markup, type Message, retrying, sleep, TelegramError } from "./telegram.ts";

const PER_RUN = 35; // users per run; with the progress messages it stays below the free plan's 50 outgoing requests
const PACE_MS = 40; // at most 25 a second: Telegram allows about 30, and people keep using the bot meanwhile
const PROGRESS_MS = 10_000;

const HISTORY = 20;

/** ``markup``: Telegram leaves buttons out of copies, so they are added again to each one. */
export interface Draft { fromChat: number; messageId: number; protect: boolean; markup?: Markup;
  /** Set only when the text has placeholders: the text (or a picture's or file's caption) as HTML, filled in for each person. */
  personal?: { html: string; caption: boolean; options?: Record<string, unknown> } }

/** ``caption``: the text belongs to a picture or file. */
export const personalText = (html: string, caption: boolean, options?: Record<string, unknown>): Draft["personal"] =>
  (placeholdersIn(html).size ? { html, caption, options } : undefined);
interface Job extends Draft {
  id: number; adminId: number; chatId: number; lang: Lang; audience: Audience; total: number; startedAt: string;
  excerpt?: string; // the start of the text, for the list of past broadcasts
  cursor: number; // the last user tried
  sent: number; unreachable: number; failed: number;
  problems: number; // connection problems in a row
  progressId?: number; progressAt?: number;
}
export interface Summary { id: number; audience: Audience; total: number; sent: number; unreachable: number; failed: number; state: "sending" | "done" | "stopped" | "error"; error?: string; excerpt?: string }

export const broadcaster = (env: Env) => env.BROADCAST.get(env.BROADCAST.idFromName("main"));

/** The user blocked the bot, deleted their account, or never pressed Start. */
export const isUnreachable = (e: unknown): boolean => e instanceof TelegramError
  && (e.code === 403 || (e.code === 400 && /chat not found|user not found|PEER_ID_INVALID/i.test(e.message)));

/** Nobody can get this broadcast: the message was deleted, or the bot token stopped working. */
const isHopeless = (e: unknown): boolean => e instanceof TelegramError
  && (e.code === 401 || e.code === 404 || /message to copy not found|message can't be copied|MESSAGE_ID_INVALID/i.test(e.message));

/** Songs stay protected like everywhere else in the bot; other messages may be forwarded. */
export const draftOf = (ctx: Ctx, m: Message): Draft => ({
  fromChat: m.chat.id, messageId: m.message_id,
  protect: ctx.cfg.protect && !!(m.audio || m.document?.mime_type?.startsWith("audio/")),
  personal: personalText(m.text ? htmlText(m.text, m.entities) : htmlText(m.caption ?? "", m.caption_entities), !m.text,
    m.text ? { link_preview_options: m.link_preview_options } : { show_caption_above_media: m.show_caption_above_media }),
});

/** Send a copy of a message, without a "forwarded from" line. Works for text, pictures, videos, files… */
export const copyMessage = (ctx: Ctx, chatId: number, d: Draft): Promise<{ message_id: number }> =>
  ctx.tg.call("copyMessage", { chat_id: chatId, from_chat_id: d.fromChat, message_id: d.messageId, protect_content: d.protect, reply_markup: d.markup });

const summary = (j: Job, state: Summary["state"], error?: string): Summary =>
  ({ id: j.id, audience: j.audience, total: j.total, sent: j.sent, unreachable: j.unreachable, failed: j.failed, state, error, excerpt: j.excerpt });

/** Send the message with a person's own values. Pictures and files are copies with a new caption. */
export function sendPersonal(ctx: Ctx, chatId: number, d: Draft, values: ReturnType<typeof valuesFor>): Promise<{ message_id: number }> {
  const { html, caption, options } = d.personal!;
  const text = fill(html, values);
  const common = { chat_id: chatId, parse_mode: "HTML", protect_content: d.protect, reply_markup: d.markup, ...options };
  return caption ? ctx.tg.call("copyMessage", { ...common, from_chat_id: d.fromChat, message_id: d.messageId, caption: text })
    : ctx.tg.call("sendMessage", { ...common, text });
}

/** One for the whole bot, so broadcasts go out one after another and share one speed limit. */
export class Broadcast extends DurableObject<Env> {
  private async jobs(): Promise<[string, Job][]> {
    return [...(await this.ctx.storage.list<Job>({ prefix: "job:" }))];
  }

  /** Queue a broadcast. Asking twice for the same message sends it once. */
  async start(draft: Draft, to: { adminId: number; chatId: number; lang: Lang; audience: Audience; total: number; excerpt?: string }): Promise<void> {
    const mark = `${draft.fromChat}:${draft.messageId}`;
    if ((await this.ctx.storage.get("last_message")) === mark) return;
    if ((await this.jobs()).some(([, j]) => `${j.fromChat}:${j.messageId}` === mark)) return;
    const id = Math.max(Date.now(), ((await this.ctx.storage.get<number>("last_id")) ?? 0) + 1);
    const job: Job = { ...draft, ...to, id, startedAt: new Date(id).toISOString().slice(0, 19).replace("T", " "),
      cursor: 0, sent: 0, unreachable: 0, failed: 0, problems: 0 };
    await this.ctx.storage.put({ last_id: id, last_message: mark, [`job:${String(id).padStart(15, "0")}`]: job });
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now());
  }

  /** Returns false when that broadcast has already ended. */
  async stop(id: number): Promise<boolean> {
    if (!(await this.jobs()).some(([, j]) => j.id === id)) return false;
    await this.ctx.storage.put(`stop:${id}`, true);
    await this.ctx.storage.setAlarm(Date.now()); // it may be waiting for Telegram
    return true;
  }

  async status(): Promise<{ current: Summary | null; queued: number; last: Summary | null; history: Summary[] }> {
    const jobs = await this.jobs();
    return {
      current: jobs.length ? summary(jobs[0][1], "sending") : null, queued: Math.max(0, jobs.length - 1),
      last: (await this.ctx.storage.get<Summary>("last")) ?? null,
      history: (await this.ctx.storage.get<Summary[]>("history")) ?? [],
    };
  }

  async alarm(): Promise<void> {
    const next = (await this.jobs())[0];
    if (!next) return;
    let wait: number | null;
    try {
      wait = await this.run(...next);
    } catch (e) { // most likely the database's daily limit
      console.error("broadcast paused, trying again in 10 minutes", e);
      wait = 600;
    }
    if (wait || (await this.jobs()).length) await this.ctx.storage.setAlarm(Date.now() + (wait ?? 0) * 1000);
  }

  /** Send to the next users. Returns how many seconds to wait before going on, if any. */
  private async run(key: string, job: Job): Promise<number | null> {
    const ctx = withLang(await makeContext(this.env), job.lang);
    const { storage } = this.ctx;
    const users = await ctx.db.audiencePage(job.audience, job.adminId, job.startedAt, job.cursor, PER_RUN);
    const personal = job.personal && await this.values(ctx, job, users);
    await this.showProgress(ctx, job);
    const unreachable: number[] = [];
    let state: Summary["state"] = "sending";
    let error: string | undefined;
    let wait: number | null = null;

    for (const id of users) {
      if (await storage.get(`stop:${job.id}`)) { state = "stopped"; break; }
      const began = Date.now();
      const before = job.cursor;
      // Saved before sending: if Cloudflare stops this run here, the user is skipped rather than messaged twice.
      job.cursor = id;
      await storage.put(key, job);
      try {
        await (personal ? sendPersonal(ctx, id, job, personal(id)) : copyMessage(ctx, id, job));
        job.sent++;
        job.problems = 0;
      } catch (e) {
        if (e instanceof TelegramError && e.retryAfter) { // too fast; this message was not sent
          job.cursor = before;
          wait = e.retryAfter + 1;
          break;
        }
        if (isHopeless(e)) {
          job.cursor = before;
          state = "error";
          error = (e as Error).message;
          break;
        }
        if (isUnreachable(e)) {
          job.unreachable++;
          unreachable.push(id);
        } else {
          job.failed++;
          console.warn("broadcast to a user failed:", (e as Error).message);
          if (!(e instanceof TelegramError) || e.code >= 500) { // Telegram has a problem: pause, longer each time
            wait = Math.min(30 * 2 ** job.problems++, 600);
            break;
          }
        }
      }
      await sleep(Math.max(0, PACE_MS - (Date.now() - began)));
    }
    await storage.put(key, job);
    if (unreachable.length) await ctx.db.markUnreachable(unreachable).catch((e) => console.error("marking users failed", e));

    if (state === "sending" && !wait && users.length < PER_RUN) state = "done";
    if (state === "sending") return wait;
    const result = summary(job, state, error);
    await storage.put({ last: result, history: [result, ...((await storage.get<Summary[]>("history")) ?? [])].slice(0, HISTORY) });
    await storage.delete([key, `stop:${job.id}`, `songs:${job.id}`]);
    await this.report(ctx, job, state, error);
    return null;
  }

  /** Looks up the placeholder values of these users with a few queries in all, not some for each user. */
  private async values(ctx: Ctx, job: Job, users: number[]): Promise<(id: number) => ReturnType<typeof valuesFor>> {
    const used = placeholdersIn(job.personal!.html);
    if (used.has("invite_link") && !ctx.botName) throw new Error("the bot's name is not known yet");
    const people = new Map((await ctx.db.recipients(users, used.has("invite_link"))).map((r) => [r.id, r]));
    let songs: Record<number, number> = {};
    if (used.has("songs")) { // counted once per broadcast, because that reads the whole table
      const key = `songs:${job.id}`;
      songs = (await this.ctx.storage.get<typeof songs>(key)) ?? await ctx.db.songCounts();
      await this.ctx.storage.put(key, songs);
    }
    return (id) => valuesFor(ctx, people.get(id)!, songs[id] ?? 0);
  }

  private async showProgress(ctx: Ctx, job: Job): Promise<void> {
    if (Date.now() - (job.progressAt ?? 0) < PROGRESS_MS) return;
    job.progressAt = Date.now();
    const text = ctx.t("adm_bc_progress", { done: job.sent + job.unreachable + job.failed, total: job.total });
    const markup = kb([btn(ctx.t("adm_btn_bc_stop"), adm("bc_stop", "", job.id))]);
    try {
      if (job.progressId) {
        await ctx.tg.call("editMessageText", { chat_id: job.chatId, message_id: job.progressId, text, parse_mode: "HTML", reply_markup: markup });
      } else job.progressId = (await ctx.tg.message(job.chatId, text, markup)).message_id;
    } catch (e) {
      console.warn("broadcast progress:", (e as Error).message);
    }
  }

  private async report(ctx: Ctx, job: Job, state: Summary["state"], error = ""): Promise<void> {
    if (job.progressId) {
      await ctx.tg.call("editMessageReplyMarkup", { chat_id: job.chatId, message_id: job.progressId, reply_markup: kb() }).catch(() => {});
    }
    const title = ctx.t(state === "done" ? "adm_bc_done" : state === "stopped" ? "adm_bc_stopped" : "adm_bc_error", { error: esc(error) });
    const counts = ctx.t("adm_bc_counts", { sent: job.sent, total: job.total, unreachable: job.unreachable, failed: job.failed });
    await retrying(() => ctx.tg.message(job.chatId, `${title}\n\n${counts}`))
      .catch((e) => console.error("broadcast report failed", (e as Error).message));
  }
}
