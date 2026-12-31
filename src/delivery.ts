/** Sending songs to users. Shared by the chat bot and the Mini App API. */
import { DurableObject } from "cloudflare:workers";
import type { Env } from "./config.ts";
import { type Ctx, makeContext, withLang } from "./context.ts";
import type { Song, VideoKind } from "./db.ts";
import type { Lang } from "./i18n.ts";
import { btn, kb, nav, shareButton, videoButtons } from "./keyboards.ts";
import { retrying, sleep, TelegramError } from "./telegram.ts";

const GROUP = 10; // Telegram's limit for one album message
const GROUPS_PER_RUN = 15; // stays far below the 50 outgoing requests a run may make on the free plan

type Item = Pick<Song, "id" | "album_id" | "title" | "file_id">;
interface Job { chatId: number; lang: Lang; songs: Item[]; sent: number; source: string; kind: string }

async function sendGroup(ctx: Ctx, chatId: number, songs: Item[]): Promise<void> {
  const protect_content = ctx.cfg.protect;
  if (songs.length === 1) {
    await retrying(() => ctx.tg.call("sendAudio", { chat_id: chatId, audio: songs[0].file_id, caption: songs[0].title, protect_content }));
  } else {
    await retrying(() => ctx.tg.call("sendMediaGroup", {
      chat_id: chatId, protect_content, media: songs.map((s) => ({ type: "audio", media: s.file_id, caption: s.title })),
    }));
  }
}

/** After several songs: one message with share buttons (media groups can't carry buttons). */
async function sendShareNote(ctx: Ctx, chatId: number, songs: Item[]): Promise<void> {
  const albums = [...new Set(songs.map((s) => s.album_id))];
  const markup = kb(...albums.slice(0, 5).map((id, i) => [shareButton(ctx.botName,
    albums.length === 1 ? ctx.t("btn_share_this_album") : ctx.t("btn_share_album_n", { n: i + 1 }), "album", id, ctx.t("share_album_text"))]));
  const text = ctx.t("sent_n", { n: songs.length }) + (ctx.cfg.protect ? `\n${ctx.t("protected_note")}` : "");
  await retrying(() => ctx.tg.message(chatId, text, markup, { disable_notification: true }));
}

/**
 * Send songs as audio, 10 per message when there are several. The first message goes out right away,
 * so problems such as a blocked bot reach the caller; the rest is sent by a background job.
 */
export async function sendSongs(ctx: Ctx, chatId: number, songs: Song[], source: "bot" | "webapp", kind: "song" | "album"): Promise<number> {
  if (!songs.length) return 0;
  if (songs.length === 1) {
    const s = songs[0];
    await retrying(() => ctx.tg.call("sendAudio", {
      chat_id: chatId, audio: s.file_id, caption: s.title, protect_content: ctx.cfg.protect,
      reply_markup: kb(videoButtons(ctx, s), [shareButton(ctx.botName, ctx.t("btn_share_song"), "song", s.id, `🎵 ${s.title}`)],
        [btn(ctx.t("btn_open_album"), nav("album", s.album_id))]),
    }));
    await ctx.db.logDownloads(chatId, songs, source, kind);
    return 1;
  }
  await sendGroup(ctx, chatId, songs.slice(0, GROUP));
  if (songs.length > GROUP) {
    const items = songs.map(({ id, album_id, title, file_id }) => ({ id, album_id, title, file_id }));
    await ctx.env.DELIVERY.get(ctx.env.DELIVERY.idFromName(String(chatId)))
      .enqueue({ chatId, lang: ctx.lang, songs: items, sent: GROUP, source, kind });
  } else {
    await ctx.db.logDownloads(chatId, songs, source, kind);
    await sendShareNote(ctx, chatId, songs);
  }
  return songs.length;
}

const SEND_VIDEO: Record<VideoKind, [method: string, field: string]> = {
  video: ["sendVideo", "video"], document: ["sendDocument", "document"], animation: ["sendAnimation", "animation"],
};
/** Send a song's stored video. Returns false when it has none. */
export async function sendVideo(ctx: Ctx, chatId: number, s: Song): Promise<boolean> {
  if (!s.video_file_id) return false;
  const [method, field] = SEND_VIDEO[s.video_kind ?? "video"];
  await retrying(() => ctx.tg.call(method, {
    chat_id: chatId, [field]: s.video_file_id, caption: `🎬 ${s.title}`, protect_content: ctx.cfg.protect,
    reply_markup: kb([shareButton(ctx.botName, ctx.t("btn_share_song"), "song", s.id, `🎵 ${s.title}`)],
      [btn(ctx.t("btn_open_album"), nav("album", s.album_id))]),
  }));
  return true;
}

/** One per chat: sends the rest of long song lists, in order, and survives restarts. */
export class Delivery extends DurableObject<Env> {
  async enqueue(job: Job): Promise<void> {
    await this.ctx.storage.put(`job:${Date.now().toString().padStart(15, "0")}:${crypto.randomUUID()}`, job);
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now());
  }

  async alarm(): Promise<void> {
    const next = [...(await this.ctx.storage.list<Job>({ prefix: "job:", limit: 1 }))][0];
    if (!next) return;
    const [key, job] = next;
    const ctx = withLang(await makeContext(this.env), job.lang);
    let failed = false;
    try {
      for (let i = 0; i < GROUPS_PER_RUN && job.sent < job.songs.length; i++) {
        await sleep(1000); // stay well under flood limits
        const group = job.songs.slice(job.sent, job.sent + GROUP);
        await sendGroup(ctx, job.chatId, group);
        job.sent += group.length;
        await this.ctx.storage.put(key, job);
      }
    } catch (e) {
      if (!(e instanceof TelegramError) || e.code >= 500) throw e; // a passing problem: Cloudflare runs the alarm again
      if (e.retryAfter) {
        await this.ctx.storage.setAlarm(Date.now() + (e.retryAfter + 1) * 1000);
        return;
      }
      console.error(`Delivery to a chat stopped after ${job.sent} songs: ${e.message}`);
      failed = true; // e.g. the user blocked the bot
    }
    if (failed || job.sent >= job.songs.length) {
      await this.ctx.storage.delete(key);
      await ctx.db.logDownloads(job.chatId, job.songs.slice(0, job.sent), job.source, job.kind);
      if (!failed) await sendShareNote(ctx, job.chatId, job.songs).catch((e) => console.error("share note failed", e.message));
    }
    if ((await this.ctx.storage.list({ prefix: "job:", limit: 1 })).size) await this.ctx.storage.setAlarm(Date.now());
  }
}
