/** Admin panel in chat: the video link and video file of a song. */
import type { Ctx } from "../context.ts";
import type { Song, VideoKind } from "../db.ts";
import { esc } from "../i18n.ts";
import { adm, btn, getVideo, kb, nav, PAGE_SIZE, pageOf } from "../keyboards.ts";
import type { CallbackQuery, Message } from "../telegram.ts";
import { parseLink } from "../video-link.ts";
import { renderAlbum, show, type View } from "./user.ts";

const STEP = "song_video";

async function renderVideos(ctx: Ctx, albumId: number, page: number): Promise<View | null> {
  const album = await ctx.db.getAlbum(albumId);
  if (!album) return null;
  const songs = await ctx.db.listSongs(albumId);
  const marks = (s: Song) => `${s.video_url ? " 🔗" : ""}${s.video_file_id ? " 🎬" : ""}`;
  return [ctx.t("adm_videos", { title: esc(album.title) }), kb(
    ...pageOf(songs, page).map((s) => [btn(`${s.track_no}. ${s.title}${marks(s)}`, adm("video", "", s.id))]),
    [page > 0 && btn("◀️", adm("videos", "", albumId, page - 1)),
      (page + 1) * PAGE_SIZE < songs.length && btn("▶️", adm("videos", "", albumId, page + 1))],
    [btn(ctx.t("btn_open_album"), nav("album", albumId))],
  )];
}

function renderVideo(ctx: Ctx, s: Song): View {
  const { t } = ctx;
  const none = t("adm_video_none");
  return [t("adm_video", { title: esc(s.title), link: s.video_url ? esc(s.video_url) : none, file: s.video_file_id ? t("adm_video_stored") : none }), kb(
    [!!s.video_file_id && btn(t("adm_btn_video_show"), getVideo(s.id))],
    [!!s.video_url && btn(t("adm_btn_video_nolink"), adm("video_nolink", "", s.id)), !!s.video_file_id && btn(t("adm_btn_video_nofile"), adm("video_nofile", "", s.id))],
    [btn(t("adm_btn_back_videos"), adm("videos", "", s.album_id))],
  )];
}

/** Ask an admin for a song's video in the chat. Returns false when the song is gone. */
export async function askVideo(ctx: Ctx, uid: number, songId: number): Promise<boolean> {
  const song = await ctx.db.getSong(songId);
  if (!song) return false;
  await ctx.tg.message(uid, ...renderVideo(ctx, song));
  await ctx.db.setStep(uid, STEP, { song_id: songId });
  return true;
}

function videoFile(m: Message): { file_id: string; kind: VideoKind } | null {
  // Telegram turns videos without sound into animations, and also describes those as a document.
  for (const kind of ["video", "animation"] as const) if (m[kind]) return { file_id: m[kind].file_id, kind };
  return m.document?.mime_type?.startsWith("video/") ? { file_id: m.document.file_id, kind: "document" } : null;
}

/** An admin's message while the step above is open. Returns false for other steps. */
export async function videoMessage(ctx: Ctx, m: Message, command: string | null, step: string, data: Record<string, any>): Promise<boolean> {
  if (step !== STEP) return false;
  const { db, t } = ctx;
  const uid = m.from!.id;
  const say = (text: string, markup?: View[1]) => ctx.tg.message(m.chat.id, text, markup, { link_preview_options: { is_disabled: true } });
  const song = await db.getSong(data.song_id);
  if (!song || command === "done") {
    await db.clearStep(uid);
    const view = song && (await renderAlbum(ctx, uid, song.album_id));
    await say(...(view ?? ([t("song_gone"), kb()] as View)));
    return true;
  }
  const file = videoFile(m);
  const link = !file && !command && m.text ? parseLink(m.text) : null;
  if (file) await db.setVideoFile(song.id, file);
  else if (link) await db.setVideoLink(song.id, link);
  else {
    await say(t(m.text && !command ? "err_video_link" : "adm_video_wrong"));
    return true;
  }
  const [text, markup] = renderVideo(ctx, (await db.getSong(song.id)) ?? song);
  await say(`${t("adm_video_saved")}\n\n${text}`, markup);
  return true;
}

/** Handles the buttons above. Returns the short notice to show, if any. */
export async function videoCallback(ctx: Ctx, cb: CallbackQuery, action: string, id: number, page: number): Promise<string | undefined> {
  const { db, t } = ctx;
  const uid = cb.from.id;
  if (action === "videos") {
    await db.clearStep(uid);
    const view = await renderVideos(ctx, id, page);
    if (!view) return t("album_gone");
    await show(ctx, cb, view);
    return;
  }
  if (action === "video_nolink") await db.setVideoLink(id, null);
  if (action === "video_nofile") await db.setVideoFile(id, null);
  const song = await db.getSong(id);
  if (!song) return t("song_gone");
  await db.setStep(uid, STEP, { song_id: id });
  await show(ctx, cb, renderVideo(ctx, song));
  return action === "video" ? undefined : t("adm_deleted");
}
