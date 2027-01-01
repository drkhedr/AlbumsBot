/** Admin panel in chat: statistics, backups, and adding/removing artists, albums and songs. */
import type { Ctx } from "../context.ts";
import type { Artist, Stats } from "../db.ts";
import { esc, isLang, LANGS, type Key, type Lang } from "../i18n.ts";
import { adm, btn, kb, nav, PAGE_SIZE, pageOf } from "../keyboards.ts";
import { RESTORE_STEP } from "../maintenance.ts";
import { type Button, type CallbackQuery, type FileInfo, htmlText, type Markup, MAX_DOWNLOAD, type Message } from "../telegram.ts";
import { makeSetupKey } from "../web/auth.ts";
import { askRefund, donationsView, refund, replyToSupport } from "./donate.ts";
import { campaignCallback, campaignMessage, openCampaigns } from "./growth.ts";
import { channelCallback, channelMessage, openChannels } from "./join.ts";
import { openBroadcast, openUsers, peopleCallback, peopleMessage } from "./people.ts";
import { videoCallback, videoMessage } from "./videos.ts";
import { answer, fillName, renderAlbum, renderArtist, renderHome, show, START_KEY, startKey, startTemplate, type View } from "./user.ts";

function menuKb(ctx: Ctx): Markup {
  const { t, cfg } = ctx;
  return kb(
    [btn(t("adm_btn_stats"), adm("stats")), btn(t("adm_btn_donations"), adm("donations"))],
    [btn(t("adm_btn_users"), adm("users", "all")), btn(t("adm_btn_broadcast"), adm("bc"))],
    [btn(t("adm_btn_campaigns"), adm("campaigns")), btn(t("adm_btn_channels"), adm("channels"))],
    [btn(t("adm_btn_artist"), adm("add_artist")), btn(t("adm_btn_album"), adm("add_album")), btn(t("adm_btn_songs"), adm("add_songs"))],
    [btn(t("adm_btn_start_en"), adm("start_msg", "en")), btn(t("adm_btn_start_ar"), adm("start_msg", "ar"))],
    [btn(t("adm_btn_backup"), adm("backup")), btn(t("adm_btn_restore"), adm("restore"))],
    [cfg.webappUrl ? { text: t("adm_btn_web"), web_app: { url: `${cfg.webappUrl}?admin=1` } } : null],
    [btn(t("adm_btn_browse"), nav("home"))],
  );
}

function formatStats(ctx: Ctx, s: Stats): string {
  const { users: u, catalog: c, downloads: d } = s;
  const lines = [ctx.t("stats", { ...u, ...c, d_total: d.total, d_today: d.today, d_7d: d.last_7d,
    via_bot: d.via_bot, via_webapp: d.via_webapp, full_albums: d.full_albums })];
  for (const [key, rows] of [["stats_top_songs", s.top_songs], ["stats_top_albums", s.top_albums]] as const) {
    if (rows.length) {
      lines.push("", ctx.t(key), ...rows.slice(0, 5).map((r: { title: string; artist_name: string; downloads: number }, i: number) =>
        `${i + 1}. ${esc(r.title)} – ${esc(r.artist_name)} (${r.downloads})`));
    }
  }
  return lines.join("\n");
}

const maintenance = (ctx: Ctx) => ctx.env.MAINTENANCE.get(ctx.env.MAINTENANCE.idFromName("main"));

// ---- pickers ---------------------------------------------------------------------------

function pickKb<R extends { id: number }>(ctx: Ctx, items: R[], kind: string, page: number, label: (item: R) => string, parent = 0): Markup {
  // For albums the page buttons carry the artist's id, to know whose albums to list.
  return kb(
    ...pageOf(items, page).map((it) => [btn(label(it), adm("pick", kind, it.id))]),
    [page > 0 && btn("◀️", adm("page", kind, parent, page - 1)),
      (page + 1) * PAGE_SIZE < items.length && btn("▶️", adm("page", kind, parent, page + 1))],
    [btn(ctx.t("adm_btn_cancel"), adm("menu"))],
  );
}
const artistPicker = (ctx: Ctx, artists: Artist[], kind: string, page = 0) => pickKb(ctx, artists, kind, page, (a) => `🎤 ${a.name}`);

async function albumPicker(ctx: Ctx, artistId: number, page = 0): Promise<Markup | null> {
  const albums = await ctx.db.listAlbums(artistId);
  return albums.length ? pickKb(ctx, albums, "songs_album", page, (a) => `💿 ${a.title} (${a.song_count})`, artistId) : null;
}

async function askAlbum(ctx: Ctx, chat: number, artistId: number): Promise<void> {
  const markup = await albumPicker(ctx, artistId);
  if (markup) await ctx.tg.message(chat, ctx.t("adm_choose_album"), markup);
  else await ctx.tg.message(chat, ctx.t("adm_no_albums"), kb([btn(ctx.t("adm_btn_add_album"), adm("add_album"))]));
}

async function startAlbum(ctx: Ctx, chat: number, uid: number, artist: Artist): Promise<void> {
  await ctx.db.setStep(uid, "album_title", { artist_id: artist.id });
  await ctx.tg.message(chat, ctx.t("adm_new_album", { name: esc(artist.name) }));
}

async function startSongs(ctx: Ctx, chat: number, uid: number, albumId: number, intro = ""): Promise<void> {
  const album = await ctx.db.getAlbum(albumId);
  if (!album) return void (await ctx.tg.message(chat, ctx.t("adm_album_not_found")));
  await ctx.db.setStep(uid, "songs", { album_id: albumId, before: await ctx.db.countSongs(albumId) });
  await ctx.tg.message(chat, intro + ctx.t("adm_send_songs", { title: esc(album.title) }));
}

// ---- messages --------------------------------------------------------------------------

const stripExt = (name: string) => name.replace(/(?<=.)\.[^./]*$/, "");

function songTitle(m: Message): string {
  const title = m.caption?.trim().split("\n")[0] || m.audio?.title
    || (m.audio?.file_name && stripExt(m.audio.file_name)) || (m.document?.file_name && stripExt(m.document.file_name));
  return (title || "Untitled").slice(0, 200);
}

const backupFile = (m: Message | undefined): FileInfo | null =>
  (/\.(db|sqlite3?)(\.gz)?$/i.test(m?.document?.file_name ?? "") ? m!.document! : null);

async function checkBackup(ctx: Ctx, m: Message, uid: number, doc: FileInfo): Promise<void> {
  await ctx.tg.message(m.chat.id, ctx.t("adm_restore_checking"));
  await maintenance(ctx).enqueue({ type: "check", chatId: uid, lang: ctx.lang, fileId: doc.file_id, fileName: doc.file_name ?? "backup" });
}

/** Handle an admin's message. Returns false to let the listener commands have it. */
export async function adminMessage(ctx: Ctx, m: Message, command: string | null): Promise<boolean> {
  const { db, t } = ctx;
  const uid = m.from!.id;
  const chat = m.chat.id;
  const say = (text: string, markup?: Markup) => ctx.tg.message(chat, text, markup);

  switch (command) {
    case "admin":
    case "cancel":
      await db.clearStep(uid);
      await say(t(command === "admin" ? "adm_menu" : "adm_cancelled"), menuKb(ctx));
      return true;
    case "stats":
      await say(formatStats(ctx, await db.stats()));
      return true;
    case "users":
      await db.clearStep(uid);
      await openUsers(ctx, chat);
      return true;
    case "broadcast":
      await openBroadcast(ctx, chat, uid);
      return true;
    case "campaigns":
      await db.clearStep(uid);
      await openCampaigns(ctx, chat);
      return true;
    case "channels":
      await db.clearStep(uid);
      await openChannels(ctx, chat);
      return true;
    case "backup":
      await maintenance(ctx).enqueue({ type: "backup", chatId: chat, lang: ctx.lang });
      return true;
    case "setup": {
      if (m.chat.type !== "private" || !ctx.cfg.webappUrl) return true; // the link is only for this admin
      const url = `${new URL(ctx.cfg.webappUrl).origin}/setup?key=${await makeSetupKey(ctx.cfg.token)}`;
      await say(t("adm_setup_link"), kb([{ text: t("adm_btn_setup"), url }]));
      return true;
    }
    case "restore": {
      const doc = backupFile(m.reply_to_message);
      if (doc) await checkBackup(ctx, m, uid, doc);
      else await say(t("adm_restore_help"));
      return true;
    }
  }
  const backup = backupFile(m);
  if (backup) {
    await checkBackup(ctx, m, uid, backup);
    return true;
  }

  const state = await db.getStep(uid);
  if (await channelMessage(ctx, m, command, state?.step)) return true;
  if (!state) return false;
  const { step, data } = state;
  const text = m.text && !m.text.startsWith("/") ? m.text.trim() : null;
  const photo = m.photo?.at(-1)?.file_id ?? null;

  switch (step) {
    case "start_message": {
      const lang: Lang = isLang(data.lang) ? data.lang : ctx.lang;
      if (command === "reset") {
        await db.setSetting(startKey(lang), null);
        await db.setSetting(START_KEY, null);
        await db.clearStep(uid);
        await say(t("adm_start_reset"), menuKb(ctx));
      } else if (text) {
        const html = htmlText(m.text!, m.entities);
        if (html.length > 3500) await say(t("adm_start_wrong"));
        else {
          await db.setSetting(startKey(lang), html);
          await db.clearStep(uid);
          await say(t("adm_start_saved", { preview: fillName(html, m.from!.first_name, lang) }), menuKb(ctx));
        }
      } else await say(t("adm_start_wrong"));
      return true;
    }
    case "pay_reply":
      if (!text) await say(t("adm_send_text"));
      else {
        await db.clearStep(uid);
        await replyToSupport(ctx, chat, data.user_id, text);
      }
      return true;
    case "artist_name":
      if (!text) await say(t("adm_send_text"));
      else {
        await db.setStep(uid, "artist_photo", { name: text.slice(0, 200) });
        await say(t("adm_ask_artist_photo"));
      }
      return true;
    case "artist_photo":
      if (!photo && command !== "skip") await say(t("adm_send_photo"));
      else {
        const id = await db.addArtist(data.name, null, photo);
        await db.clearStep(uid);
        await say(t("adm_artist_added", { name: esc(data.name) }));
        await say(...(await renderArtist(ctx, uid, id)));
      }
      return true;
    case "album_title":
      if (!text) await say(t("adm_send_text"));
      else {
        await db.setStep(uid, "album_year", { ...data, title: text.slice(0, 200) });
        await say(t("adm_ask_year"));
      }
      return true;
    case "album_year": {
      const year = /^\d{4}$/.test(text ?? "") ? Number(text) : null;
      if (command !== "skip" && !(year && year >= 1900 && year <= 2100)) await say(t("adm_bad_year"));
      else {
        await db.setStep(uid, "album_cover", { ...data, year });
        await say(t("adm_ask_cover"));
      }
      return true;
    }
    case "album_cover":
      if (!photo && command !== "skip") await say(t("adm_send_photo"));
      else {
        const id = await db.addAlbum(data.artist_id, data.title, data.year, photo);
        await startSongs(ctx, chat, uid, id, t("adm_album_created", { title: esc(data.title) }));
      }
      return true;
    case "songs": {
      const file = m.audio ?? (m.document?.mime_type?.startsWith("audio/") ? m.document : null);
      if (file) {
        const title = songTitle(m);
        const song = await db.addSong(data.album_id, title, file);
        await ctx.tg.message(chat, `✅ ${song.track_no}. ${esc(title)}${(file.file_size ?? 0) > MAX_DOWNLOAD ? `\n${t("adm_song_big")}` : ""}`, undefined,
          { reply_parameters: { message_id: m.message_id, allow_sending_without_reply: true } });
      } else if (command === "done") {
        await db.clearStep(uid);
        await say(t("adm_songs_added", { n: Math.max(0, (await db.countSongs(data.album_id)) - (data.before ?? 0)) }));
        const view = await renderAlbum(ctx, uid, data.album_id);
        if (view) await say(...view);
      } else await say(t("adm_send_audio"));
      return true;
    }
  }
  return (await videoMessage(ctx, m, command, step, data)) || (await campaignMessage(ctx, m, command, step)) || peopleMessage(ctx, m, command, step, data);
}

// ---- buttons ---------------------------------------------------------------------------

export async function adminCallback(ctx: Ctx, cb: CallbackQuery, parts: string[]): Promise<void> {
  const { db, t } = ctx;
  const uid = cb.from.id;
  const chat = cb.message?.chat.id ?? uid;
  const say = (text: string, markup?: Markup) => ctx.tg.message(chat, text, markup);
  const edit = (method: string, params: object = {}) =>
    ctx.tg.call(method, { chat_id: chat, message_id: cb.message?.message_id, ...params }).catch((e) => console.warn(`${method}:`, e.message));
  const [, action, kind, rawId, rawPage] = parts;
  const id = Number(rawId) || 0;
  let notice: string | undefined;
  let alert = false;

  switch (action) {
    case "menu":
      await db.clearStep(uid);
      await say(t("adm_menu"), menuKb(ctx));
      break;
    case "stats":
      await say(formatStats(ctx, await db.stats()));
      break;
    case "backup":
      await maintenance(ctx).enqueue({ type: "backup", chatId: uid, lang: ctx.lang });
      notice = t("adm_backup_preparing");
      break;
    case "donations":
      if (parts[4] === "0" || !cb.message) await say(...(await donationsView(ctx)));
      else await show(ctx, cb, await donationsView(ctx, Number(rawPage) || 0));
      break;
    case "refund": {
      const view = await askRefund(ctx, id);
      if (view) await say(...view);
      else [notice, alert] = [t("adm_refund_gone"), true];
      break;
    }
    case "refund_ok":
      await edit("editMessageText", { text: await refund(ctx, id), parse_mode: "HTML" });
      break;
    case "pay_reply":
      await db.setStep(uid, "pay_reply", { user_id: id });
      await say(t("adm_reply_prompt"));
      break;
    case "restore":
      await db.clearStep(uid);
      await say(t("adm_restore_help"));
      break;
    case "restore_ok": {
      const pending = await db.takeStep(uid, RESTORE_STEP);
      if (!pending) {
        [notice, alert] = [t("adm_restore_expired"), true];
        break;
      }
      await edit("editMessageReplyMarkup", { reply_markup: kb() });
      await say(t("adm_restore_working"));
      await maintenance(ctx).enqueue({ type: "restore", chatId: uid, lang: ctx.lang, fileId: pending.file_id });
      break;
    }
    case "restore_no":
      await db.takeStep(uid, RESTORE_STEP);
      await edit("editMessageReplyMarkup", { reply_markup: kb() });
      notice = t("adm_cancelled");
      break;
    case "start_msg": {
      const lang = LANGS.find((l) => l === kind) ?? ctx.lang;
      await db.setStep(uid, "start_message", { lang });
      const { text, custom } = await startTemplate(db, lang);
      await say(t("adm_start_edit", { language: lang.toUpperCase(), preview: fillName(text, cb.from.first_name, lang), state: t(custom ? "adm_custom" : "adm_default") }));
      break;
    }
    case "add_artist":
      await db.setStep(uid, "artist_name");
      await say(t("adm_ask_artist_name"));
      break;
    case "add_album":
    case "add_songs": {
      await db.clearStep(uid);
      const artists = await db.listArtists();
      if (!artists.length) await say(t("adm_add_artist_first"), kb([btn(t("adm_btn_add_artist"), adm("add_artist"))]));
      else if (artists.length > 1) await say(t("adm_choose_artist"), artistPicker(ctx, artists, action === "add_album" ? "album_artist" : "songs_artist"));
      else if (action === "add_album") await startAlbum(ctx, chat, uid, artists[0]);
      else await askAlbum(ctx, chat, artists[0].id);
      break;
    }
    case "page": {
      const page = Number(rawPage) || 0;
      const markup = kind === "songs_album" ? await albumPicker(ctx, id, page) : artistPicker(ctx, await db.listArtists(), kind, page);
      if (markup) await edit("editMessageReplyMarkup", { reply_markup: markup });
      break;
    }
    case "pick":
      if (kind === "album_artist") {
        const artist = await db.getArtist(id);
        if (artist) await startAlbum(ctx, chat, uid, artist);
      } else if (kind === "songs_artist") await askAlbum(ctx, chat, id);
      else if (kind === "songs_album") await startSongs(ctx, chat, uid, id);
      break;
    case "videos":
    case "video":
    case "video_nolink":
    case "video_nofile":
      notice = await videoCallback(ctx, cb, action, id, Number(rawPage) || 0);
      break;
    case "campaigns":
    case "campaign":
    case "campaign_new":
    case "campaign_del":
    case "campaign_del_ok":
      notice = await campaignCallback(ctx, cb, action, id, Number(rawPage) || 0);
      break;
    case "channels":
    case "channel_add":
    case "channel_del":
    case "channel_del_ok":
      notice = await channelCallback(ctx, cb, action, id);
      break;
    case "del": {
      const name = kind === "artist" ? (await db.getArtist(id))?.name
        : kind === "album" ? (await db.getAlbum(id))?.title : (await db.getSong(id))?.title;
      if (name === undefined) {
        [notice, alert] = [t("adm_already_deleted"), true];
        break;
      }
      const row: Button[] = [btn(t("adm_yes_delete"), adm("del_ok", kind, id)), btn(t("adm_keep"), adm("del_no"))];
      await say(t(`adm_delete_${kind}` as Key, { name: esc(name) }), kb(row));
      break;
    }
    case "del_no":
      await edit("deleteMessage");
      notice = t("adm_kept");
      break;
    case "del_ok": {
      let view: View | null = null;
      if (kind === "artist") await db.remove("artists", id);
      else if (kind === "album") {
        const album = await db.getAlbum(id);
        await db.remove("albums", id);
        if (album) view = await renderArtist(ctx, uid, album.artist_id);
      } else if (kind === "song") {
        const song = await db.getSong(id);
        await db.remove("songs", id);
        if (song) view = await renderAlbum(ctx, uid, song.album_id);
      }
      await edit("editMessageText", { text: t("adm_deleted") });
      await say(...(view ?? (await renderHome(ctx, uid))));
      break;
    }
    default:
      notice = await peopleCallback(ctx, cb, action, kind, id, Number(rawPage) || 0);
  }
  await answer(ctx, cb, notice, alert);
}
