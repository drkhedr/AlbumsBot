/** Inline keyboards. The callback data format is the same as the server version's, so buttons on
    messages sent before the move keep working. */
import type { Ctx } from "./context.ts";
import type { Album, Artist, Song } from "./db.ts";
import type { Button, Markup } from "./telegram.ts";
import { youtube } from "./video-link.ts";

export const PAGE_SIZE = 8;

export const nav = (level: "home" | "artist" | "album", id = 0, page = 0) => `nav:${level}:${id}:${page}`;
export const getSong = (id: number) => `song:${id}`;
export const getVideo = (id: number) => `video:${id}`;
export const getAlbum = (id: number) => `all:${id}`;
export const adm = (action: string, kind = "", id = 0, page = 0) => `adm:${action}:${kind}:${id}:${page}`;

export const btn = (text: string, callback_data: string): Button => ({ text, callback_data });
export const kb = (...rows: (Button | null | undefined | false)[][]): Markup => ({
  inline_keyboard: rows.map((r) => r.filter((b): b is Button => !!b)).filter((r) => r.length),
});

/** t.me/<bot>?start=<kind>_<id>. Besides songs, albums and artists: ref_<invite code> and c_<campaign code>. */
export const startLink = (botName: string, kind: string, id: number | string) => `https://t.me/${botName}?start=${kind}_${id}`;

/** 'song_12' → ["song", 12]. Anything else → null. */
export function parsePayload(payload: string): ["song" | "album" | "artist", number] | null {
  const m = /^(song|album|artist)_(\d{1,12})$/.exec(payload.trim());
  return m && [m[1] as "song", Number(m[2])];
}

/** Opens Telegram's "share to chat" picker with the t.me/<bot>?start=… link. */
export function shareButton(botName: string | null, label: string, kind: string, id: number | string, text: string): Button | null {
  if (!botName) return null;
  const q = new URLSearchParams({ url: startLink(botName, kind, id), text });
  return { text: label, url: `https://t.me/share/url?${q}` };
}

export const pageOf = <T>(items: T[], page: number) => items.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);

function pager(total: number, page: number, make: (page: number) => string): Button[] {
  const pages = Math.ceil(total / PAGE_SIZE);
  if (pages <= 1) return [];
  return [
    ...(page > 0 ? [btn("◀️", make(page - 1))] : []),
    btn(`${page + 1}/${pages}`, "noop"),
    ...(page < pages - 1 ? [btn("▶️", make(page + 1))] : []),
  ];
}

export function webappButton(ctx: Ctx, path = ""): Button | null {
  return ctx.cfg.webappUrl ? { text: ctx.t("btn_open_app"), web_app: { url: ctx.cfg.webappUrl + path } } : null;
}

/** A song's video: get the stored file, and watch the link (YouTube plays inside the app). */
export function videoButtons(ctx: Ctx, s: Pick<Song, "id" | "video_url" | "video_file_id">): (Button | null)[] {
  const label = ctx.t("btn_watch_video");
  return [
    s.video_file_id ? btn(ctx.t("btn_get_video"), getVideo(s.id)) : null,
    !s.video_url ? null : ctx.cfg.webappUrl && youtube(s.video_url)
      ? { text: label, web_app: { url: `${ctx.cfg.webappUrl}?song=${s.id}&video=1` } } : { text: label, url: s.video_url },
  ];
}

export function artistsKb(ctx: Ctx, artists: Artist[], page: number, admin: boolean): Markup {
  return kb(
    ...pageOf(artists, page).map((a) => [btn(`🎤 ${a.name} (${a.album_count})`, nav("artist", a.id))]),
    pager(artists.length, page, (p) => nav("home", 0, p)),
    [webappButton(ctx)],
    [btn(ctx.t("btn_invite"), "invite"), btn(ctx.t("btn_donate"), "donate")],
    [admin && btn(ctx.t("btn_admin_panel"), adm("menu"))],
  );
}

export function albumsKb(ctx: Ctx, artist: Artist, albums: Album[], page: number, showBack: boolean, admin: boolean): Markup {
  return kb(
    ...pageOf(albums, page).map((al) => [btn(`💿 ${al.title}${al.year ? ` · ${al.year}` : ""} (${al.song_count})`, nav("album", al.id))]),
    pager(albums.length, page, (p) => nav("artist", artist.id, p)),
    [admin && btn(ctx.t("btn_delete_artist"), adm("del", "artist", artist.id))],
    [showBack && btn(ctx.t("btn_back_artists"), nav("home")), webappButton(ctx, `?artist=${artist.id}`)],
    [!showBack && btn(ctx.t("btn_invite"), "invite"), !showBack && btn(ctx.t("btn_donate"), "donate")],
    [admin && !showBack && btn(ctx.t("btn_admin_panel"), adm("menu"))],
  );
}

export function songsKb(ctx: Ctx, album: Album, songs: Song[], page: number, admin: boolean): Markup {
  return kb(
    [songs.length > 0 && btn(ctx.t("btn_get_all", { n: songs.length }), getAlbum(album.id))],
    ...pageOf(songs, page).map((s) => [btn(`${s.track_no}. ${s.title}${s.video_url || s.video_file_id ? " 🎬" : ""}`, getSong(s.id)), admin && btn("🗑", adm("del", "song", s.id))]),
    pager(songs.length, page, (p) => nav("album", album.id, p)),
    [admin && btn(ctx.t("btn_add_songs"), adm("pick", "songs_album", album.id)),
      admin && btn(ctx.t("btn_delete_album"), adm("del", "album", album.id))],
    [admin && songs.length > 0 && btn(ctx.t("adm_btn_videos"), adm("videos", "", album.id))],
    [shareButton(ctx.botName, ctx.t("btn_share_album"), "album", album.id, `💿 ${album.title}`)],
    [btn(ctx.t("btn_back_albums"), nav("artist", album.artist_id)), webappButton(ctx, `?album=${album.id}`)],
  );
}
