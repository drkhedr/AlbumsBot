/** Chat interface for listeners: browse artists → albums → songs with inline keyboards. */
import { isAdmin } from "../config.ts";
import { type Ctx, withLang } from "../context.ts";
import type { Db } from "../db.ts";
import { sendSongs, sendVideo } from "../delivery.ts";
import { detect, esc, isLang, type Lang, translator } from "../i18n.ts";
import { invite } from "./growth.ts";
import { joinView, missingChannels } from "./join.ts";
import { donate, paySupport, sendInvoice, supportMessage, parseStars } from "./donate.ts";
import { albumsKb, artistsKb, btn, getSong, kb, nav, parsePayload, songsKb, webappButton } from "../keyboards.ts";
import { type CallbackQuery, type Markup, type Message, TelegramError } from "../telegram.ts";

export type View = [text: string, markup: Markup];

export async function renderHome(ctx: Ctx, uid: number, page = 0): Promise<View> {
  const artists = await ctx.db.listArtists();
  const admin = isAdmin(ctx.cfg, uid);
  if (artists.length === 1) return renderArtist(ctx, uid, artists[0].id, page, true);
  if (!artists.length) {
    return [ctx.t("empty_library") + (admin ? `\n\n${ctx.t("empty_library_admin")}` : ""), artistsKb(ctx, [], 0, admin)];
  }
  return [ctx.t("choose_artist"), artistsKb(ctx, artists, page, admin)];
}

export async function renderArtist(ctx: Ctx, uid: number, id: number, page = 0, single?: boolean): Promise<View> {
  const artist = await ctx.db.getArtist(id);
  if (!artist) return renderHome(ctx, uid);
  single ??= (await ctx.db.listArtists()).length === 1;
  const albums = await ctx.db.listAlbums(id);
  const text = `🎤 <b>${esc(artist.name)}</b>${artist.bio ? `\n${esc(artist.bio)}` : ""}\n\n${ctx.t(albums.length ? "choose_album" : "no_albums")}`;
  return [text, albumsKb(ctx, artist, albums, page, !single, isAdmin(ctx.cfg, uid))];
}

export async function renderAlbum(ctx: Ctx, uid: number, id: number, page = 0): Promise<View | null> {
  const album = await ctx.db.getAlbum(id);
  if (!album) return null;
  const songs = await ctx.db.listSongs(id);
  const text = `💿 <b>${esc(album.title)}</b>${album.year ? ` (${album.year})` : ""}\n🎤 ${esc(album.artist_name)}\n${ctx.t("album_info", { n: songs.length })}`;
  return [text, songsKb(ctx, album, songs, page, isAdmin(ctx.cfg, uid))];
}

// ---- start message -------------------------------------------------------------------

export const START_KEY = "start_message"; // older single-language key; now start_message.<lang>
export const startKey = (lang: Lang) => `${START_KEY}.${lang}`;
export const defaultStart = (lang: Lang) => translator(lang)("start_default");

/** A language's own custom text, else an older single custom text, else the default. */
export async function startTemplate(db: Db, lang: Lang): Promise<{ text: string; custom: boolean }> {
  const custom = (await db.getSetting(startKey(lang))) || (await db.getSetting(START_KEY));
  return custom ? { text: custom, custom: true } : { text: defaultStart(lang), custom: false };
}
export const fillName = (template: string, name: string | undefined, lang: Lang) =>
  template.replaceAll("{name}", () => esc(name || translator(lang)("there")));

async function start(ctx: Ctx, m: Message): Promise<void> {
  const [text, markup] = await renderHome(ctx, m.from!.id);
  const { text: template } = await startTemplate(ctx.db, ctx.lang);
  const greet = (tpl: string) => ctx.tg.message(m.chat.id, `${fillName(tpl, m.from!.first_name, ctx.lang)}\n\n${text}`, markup);
  try {
    await greet(template);
  } catch (e) {
    if (!(e instanceof TelegramError) || e.code !== 400) throw e;
    await greet(defaultStart(ctx.lang)); // e.g. invalid HTML in a custom message
  }
}

/** Whether this user may ask for another song or video now. The app counts towards the same limit. */
const maySend = async (ctx: Ctx, uid: number): Promise<boolean> => (await ctx.env.SEND_LIMITER.limit({ key: String(uid) })).success;

/** t.me/<bot>?start=song_12 | album_3 | artist_1: open the bot straight on that item. */
async function openLink(ctx: Ctx, m: Message, kind: string, id: number): Promise<void> {
  const uid = m.from!.id;
  if (kind === "song") {
    const song = await ctx.db.getSong(id);
    if (!song) {
      await ctx.tg.message(m.chat.id, ctx.t("song_gone"));
      return start(ctx, m);
    }
    if (!(await maySend(ctx, uid))) return void (await ctx.tg.message(m.chat.id, ctx.t("err_send_rate")));
    await ctx.tg.message(m.chat.id, `🎵 <b>${esc(song.title)}</b>\n💿 ${esc(song.album_title)} · 🎤 ${esc(song.artist_name)}`);
    await sendSongs(ctx, uid, [song], "bot", "song");
    return;
  }
  const view = kind === "album" ? await renderAlbum(ctx, uid, id)
    : (await ctx.db.getArtist(id)) && (await renderArtist(ctx, uid, id));
  if (!view) {
    await ctx.tg.message(m.chat.id, ctx.t("link_gone"));
    return start(ctx, m);
  }
  await ctx.tg.message(m.chat.id, ...view);
}

/**
 * Count someone's invite link (ref_…) or a campaign's (c_…), only in the private chat, where links lead.
 * Returns what a start link opens: album_3, donate… or "" for the welcome message.
 */
export async function arrive(ctx: Ctx, m: Message, args: string): Promise<string> {
  const [, kind, code] = /^(ref|c)_([\w-]{1,60})$/.exec(args.trim()) ?? [];
  if (!kind) return args.trim();
  if (m.chat.type !== "private") return "";
  if (kind === "ref") await ctx.db.addReferral(m.from!.id, code);
  else {
    const c = await ctx.db.visitCampaign(m.from!.id, code);
    if (c?.album_id && (await ctx.db.getAlbum(c.album_id))) return `album_${c.album_id}`;
  }
  return "";
}

/** Open what arrive() returned. */
export async function openStart(ctx: Ctx, m: Message, target: string): Promise<void> {
  if (target === "donate") return donate(ctx, m.chat.id);
  const link = parsePayload(target);
  return link ? openLink(ctx, m, ...link) : start(ctx, m);
}

async function search(ctx: Ctx, m: Message, query: string): Promise<void> {
  const q = query.trim().slice(0, 100);
  if (q.length < 2) return void (await ctx.tg.message(m.chat.id, ctx.t("search_short")));
  const r = await ctx.db.search(q, 10);
  if (!r.artists.length && !r.albums.length && !r.songs.length) {
    return void (await ctx.tg.message(m.chat.id, ctx.t("search_none", { q: esc(q) })));
  }
  await ctx.tg.message(m.chat.id, ctx.t("search_results", { q: esc(q) }), kb(
    ...r.artists.map((a) => [btn(`🎤 ${a.name}`, nav("artist", a.id))]),
    ...r.albums.map((a) => [btn(`💿 ${a.title} – ${a.artist_name}`, nav("album", a.id))]),
    ...r.songs.map((s) => [btn(`🎵 ${s.title} – ${s.album_title}`, getSong(s.id))]),
    [webappButton(ctx)],
  ));
}

export async function userMessage(ctx: Ctx, m: Message, command: string | null, args: string): Promise<void> {
  if (await supportMessage(ctx, m, command)) return;
  switch (command) {
    case "start":
      return openStart(ctx, m, await arrive(ctx, m, args));
    case "help":
      return void (await ctx.tg.message(m.chat.id, ctx.t("help") + (isAdmin(ctx.cfg, m.from!.id) ? ctx.t("help_admin") : "")));
    case "language":
    case "lang": {
      const mark = (l: Lang) => (ctx.lang === l ? "✅ " : "");
      return void (await ctx.tg.message(m.chat.id, ctx.t("lang_prompt"), kb(
        [btn(`${mark("en")}🇬🇧 English`, "lang:en"), btn(`${mark("ar")}🇪🇬 العربية`, "lang:ar")],
        [btn(ctx.t("lang_auto"), "lang:auto")])));
    }
    case "invite":
      return invite(ctx, m.from!.id, m.from!.id); // their own link, so not in a group
    case "donate":
      return donate(ctx, m.chat.id, args);
    case "support":
    case "paysupport":
      return paySupport(ctx, m.from!.id);
    case "terms":
      return void (await ctx.tg.message(m.chat.id, ctx.t("terms")));
    case "search":
      return search(ctx, m, args);
    case null:
      if (m.chat.type === "private" && m.text && !m.text.startsWith("/")) await search(ctx, m, m.text);
  }
}

// ---- buttons -------------------------------------------------------------------------

export const answer = (ctx: Ctx, cb: CallbackQuery, text?: string, show_alert = false) =>
  // Telegram refuses answers after a while; the button still did its job, so that's no error.
  ctx.tg.call("answerCallbackQuery", { callback_query_id: cb.id, text: text?.slice(0, 200), show_alert })
    .catch((e) => console.warn("answerCallbackQuery:", e.message));

/** Change the message the button is on, or send a new one if it can't be edited. */
export async function show(ctx: Ctx, cb: CallbackQuery, [text, markup]: View): Promise<void> {
  const chat_id = cb.message?.chat.id ?? cb.from.id;
  try {
    if (!cb.message) throw new TelegramError(400, "no message");
    await ctx.tg.call("editMessageText", { chat_id, message_id: cb.message.message_id, text, parse_mode: "HTML", reply_markup: markup });
  } catch (e) {
    if (!(e instanceof TelegramError) || e.code !== 400) throw e;
    if (!e.message.includes("message is not modified")) await ctx.tg.message(chat_id, text, markup);
  }
}

export async function userCallback(ctx: Ctx, cb: CallbackQuery, parts: string[]): Promise<void> {
  const uid = cb.from.id;
  const [prefix, a, b, c] = parts;
  const tooFast = () => answer(ctx, cb, ctx.t("err_send_rate"), true);
  switch (prefix) {
    case "nav": {
      const [id, page] = [Number(b) || 0, Number(c) || 0];
      let view: View | null;
      if (a === "home") view = await renderHome(ctx, uid, page);
      else if (a === "artist") view = await renderArtist(ctx, uid, id, page);
      else view = await renderAlbum(ctx, uid, id, page);
      const gone = view ? undefined : ctx.t("album_gone");
      await show(ctx, cb, view ?? (await renderHome(ctx, uid)));
      return void (await answer(ctx, cb, gone, !!gone));
    }
    case "song": {
      const song = await ctx.db.getSong(Number(a) || 0);
      if (!song) return void (await answer(ctx, cb, ctx.t("song_gone"), true));
      if (!(await maySend(ctx, uid))) return void (await tooFast());
      await answer(ctx, cb, ctx.t("sending_song", { title: song.title }));
      return void (await sendSongs(ctx, uid, [song], "bot", "song"));
    }
    case "video": {
      const song = await ctx.db.getSong(Number(a) || 0);
      if (!song?.video_file_id) return void (await answer(ctx, cb, ctx.t(song ? "video_gone" : "song_gone"), true));
      if (!(await maySend(ctx, uid))) return void (await tooFast());
      await answer(ctx, cb, ctx.t("sending_video", { title: song.title }));
      return void (await sendVideo(ctx, uid, song));
    }
    case "all": {
      const songs = await ctx.db.listSongs(Number(a) || 0);
      if (!songs.length) return void (await answer(ctx, cb, ctx.t("album_empty"), true));
      if (!(await maySend(ctx, uid))) return void (await tooFast());
      await answer(ctx, cb, ctx.t("sending_songs", { n: songs.length }));
      return void (await sendSongs(ctx, uid, songs, "bot", "album"));
    }
    case "invite":
      await invite(ctx, uid, uid);
      return void (await answer(ctx, cb));
    case "donate": {
      const stars = parseStars(a);
      if (stars) await sendInvoice(ctx, cb.message?.chat.id ?? uid, stars);
      else await donate(ctx, cb.message?.chat.id ?? uid);
      return void (await answer(ctx, cb));
    }
    case "lang": {
      const choice = isLang(a) ? a : null;
      await ctx.db.setUserLang(uid, choice);
      const next = withLang(ctx, detect(cb.from.language_code, choice));
      await show(next, cb, [next.t(choice ? "lang_set" : "lang_set_auto"), kb()]);
      await answer(next, cb);
      // The language can be changed before joining the required channels, but nothing more.
      const missing = isAdmin(ctx.cfg, uid) ? [] : await missingChannels(next, uid);
      return void (await next.tg.message(cb.message?.chat.id ?? uid, ...(missing.length ? joinView(next, missing) : await renderHome(next, uid))));
    }
    default:
      await answer(ctx, cb); // the page counter ("noop") and buttons from unknown versions
  }
}
