/** The Mini App's JSON API (listener and admin endpoints). */
import { invoiceLink, MAX_STARS, parseStars, refundDonation, starBalance } from "../bot/donate.ts";
import { startKey, defaultStart, fillName, START_KEY, startTemplate } from "../bot/user.ts";
import { CAMPAIGN_CODE, newCampaign } from "../bot/growth.ts";
import { addChannel, askChannel, ChannelError, checkChannels, missingChannels, parseChannel, removeChannel } from "../bot/join.ts";
import { broadcaster, type Draft, isUnreachable, personalText } from "../broadcast.ts";
import { isAdmin } from "../config.ts";
import { type Ctx, withLang } from "../context.ts";
import { type Album, type Artist, type Channel, isAudience, isUserFilter, type Song } from "../db.ts";
import { sendSongs, sendVideo } from "../delivery.ts";
import { detect, esc, isLang, LANGS } from "../i18n.ts";
import { LAST_BACKUP_KEY } from "../maintenance.ts";
import { fill, mayBeTooLong, ownValues } from "../placeholders.ts";
import { startLink } from "../keyboards.ts";
import { type Markup, type Message, TelegramError } from "../telegram.ts";
import { askVideo } from "../bot/videos.ts";
import { parseLink, youtube } from "../video-link.ts";
import { AuthError, safeEqual, signPath, validateInitData, type WebUser } from "./auth.ts";
import { HttpError, json } from "./http.ts";
import { addPiece, largeSongs, play, setPieces, withPlayUrls } from "./play.ts";

const MAX_UPLOAD = 50 * 1024 * 1024; // Bot API upload limit
const MAX_PHOTO = 10 * 1024 * 1024; // Telegram's limit for photos
const MAX_SONGS = 200;
const MAX_EDIT = 2000; // songs an admin can sort, move or delete at once
const MAX_TEXT = 4000; // Telegram allows 4096 characters in a message
const USERS_PAGE = 30;
const DONATIONS_PAGE = 20;
const MAX_JSON = 64 * 1024;

interface Req { ctx: Ctx; user: WebUser; savedLang: string | null; admin: boolean; request: Request; url: URL; id: number;
  /** Required channels the user isn't in. */
  missing: () => Promise<Channel[]> }
type Handler = (r: Req) => Promise<unknown>;

/** Replace Telegram file ids with a signed cover link before a row goes to the browser. */
async function publicRow(ctx: Ctx, row: Artist | Album, kind: "artist" | "album") {
  const { photo_file_id, cover_file_id, ...rest } = row as Artist & Album;
  const fileId = kind === "album" ? cover_file_id : photo_file_id;
  const path = `/api/cover/${kind}/${row.id}`;
  return { ...rest, cover_url: fileId ? `${path}?s=${await signPath(`${path}:${fileId}`, ctx.cfg.token)}` : null };
}
const publicRows = (ctx: Ctx, rows: (Artist | Album)[], kind: "artist" | "album") => Promise.all(rows.map((r) => publicRow(ctx, r, kind)));
const pick = <R extends object, K extends keyof R>(row: R, keys: K[]) => Object.fromEntries(keys.map((k) => [k, row[k]])) as Pick<R, K>;

/** What the app shows of a song's video. ``youtube`` is set when it can play inside the app; ``file``: the bot can send it. */
const publicVideo = (s: Song) => (s.video_url || s.video_file_id
  ? { url: s.video_url, youtube: s.video_url ? youtube(s.video_url) : null, file: !!s.video_file_id } : null);

// ---- request bodies ----------------------------------------------------------------------

async function readJson(request: Request): Promise<Record<string, unknown>> {
  // Counted while reading: the Content-Length header can be missing.
  const decoder = new TextDecoder();
  let [text, size] = ["", 0];
  for await (const chunk of request.body ?? []) {
    size += chunk.length;
    if (size > MAX_JSON) throw new HttpError(413, "Request too large");
    text += decoder.decode(chunk, { stream: true });
  }
  let body: unknown;
  try { body = JSON.parse(text); } catch { throw new HttpError(400, "Bad request"); }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new HttpError(400, "Bad request");
  return body as Record<string, unknown>;
}

/** Fields of a form or JSON body, and the attached photo if there is one. */
async function readForm(request: Request): Promise<{ fields: Record<string, string>; photo: File | null }> {
  if (!request.headers.get("Content-Type")?.startsWith("multipart/form-data")) {
    const body = await readJson(request);
    return { fields: Object.fromEntries(Object.entries(body).map(([k, v]) => [k, String(v ?? "").trim()])), photo: null };
  }
  const length = Number(request.headers.get("Content-Length") ?? NaN);
  if (!(length <= MAX_PHOTO + MAX_JSON)) throw new HttpError(413, "The picture is too big (max 10 MB)");
  const fields: Record<string, string> = {};
  let photo: File | null = null;
  for (const [k, v] of await request.formData()) {
    if (typeof v === "string") fields[k] = v.trim();
    else if ((v as File).size) photo = v as File;
  }
  return { fields, photo };
}

function int(raw: unknown, name: string): number;
function int(raw: unknown, name: string, optional: true): number | null;
function int(raw: unknown, name: string, optional = false): number | null {
  if (optional && (raw === undefined || raw === null || raw === "")) return null;
  const n = raw === "" || raw === null ? NaN : Number(raw);
  if (!Number.isSafeInteger(n)) throw new HttpError(400, `${name} must be a number`);
  return n;
}

function idList(raw: unknown, name: string, max = MAX_SONGS): number[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > max) throw new HttpError(400, `${name} must be a list of at most ${max} ids`);
  return raw.map((v) => int(v, name));
}

function required(value: string | undefined, message: string): string {
  if (!value) throw new HttpError(400, message);
  return value.slice(0, 200);
}

function messageText(raw: unknown): string {
  const text = String(raw ?? "").trim();
  if (!text) throw new HttpError(400, "Write a message first");
  if (text.length > MAX_TEXT) throw new HttpError(400, `The message is too long (max ${MAX_TEXT} characters)`);
  return text;
}

/** The button under a broadcast that opens an album in the bot. */
async function albumButton(ctx: Ctx, raw: unknown): Promise<Markup | undefined> {
  const id = int(raw, "album_id", true);
  if (id === null || !ctx.botName) return undefined;
  const album = await ctx.db.getAlbum(id);
  if (!album) throw new HttpError(404, "Album not found");
  return { inline_keyboard: [[{ text: `💿 ${album.title}`, url: startLink(ctx.botName, "album", id) }]] };
}

/** State key: the last message an admin tested, so that everyone gets exactly that text. */
const testedKey = (uid: number) => `broadcast_test:${uid}`;

const campaignName = (raw: unknown) => {
  const name = String(raw ?? "").trim().slice(0, 100);
  if (!name) throw new HttpError(400, "Name is required");
  return name;
};
async function campaignAlbum(ctx: Ctx, raw: unknown): Promise<number | null> {
  const id = int(raw, "album_id", true);
  if (id !== null && !(await ctx.db.getAlbum(id))) throw new HttpError(404, "Album not found");
  return id;
}

// ---- uploads to Telegram -------------------------------------------------------------------

const storageChat = ({ ctx, user }: Req) => ctx.cfg.storageChatId ?? user.id;

async function uploadPhoto(r: Req, photo: File | null, caption: string): Promise<string | null> {
  if (!photo) return null;
  const form = new FormData();
  form.set("chat_id", String(storageChat(r)));
  form.set("caption", caption);
  form.set("photo", photo);
  const msg = await r.ctx.tg.send<Message>("sendPhoto", { body: form });
  return msg.photo!.at(-1)!.file_id;
}

/**
 * Upload an audio file to Telegram, which stores it; we keep its file_id. The request body goes
 * straight through to Telegram without being held in memory, so everything the Worker needs to
 * know is in the query string: ?album_id=3&filename=Song.mp3 (the file is the form field "file").
 */
async function addSong(r: Req): Promise<unknown> {
  const { ctx, url, request } = r;
  const type = request.headers.get("Content-Type") ?? "";
  const album = await ctx.db.getAlbum(int(url.searchParams.get("album_id"), "album_id"));
  if (!album) throw new HttpError(400, "Album not found");
  if (!type.startsWith("multipart/form-data") || !request.body) throw new HttpError(400, "Attach an audio file");
  if (Number(request.headers.get("Content-Length") ?? 0) > MAX_UPLOAD + MAX_JSON) throw new HttpError(413, "The file is too big (max 50 MB)");
  const filename = url.searchParams.get("filename") ?? "";
  const title = (url.searchParams.get("title")?.trim() || filename.replace(/(?<=.)\.[^.]*$/, "") || "Untitled").slice(0, 200);
  const msg = await ctx.tg.send<Message>("sendAudio", { body: request.body, headers: { "Content-Type": type } }, {
    chat_id: String(storageChat(r)), audio: "attach://file", title, performer: album.artist_name.slice(0, 200),
    caption: `💿 ${album.title} · saved to the library`,
  });
  const file = msg.audio ?? msg.document;
  if (!file) throw new HttpError(400, "Telegram didn't recognise this as an audio file");
  const song = await ctx.db.addSong(album.id, title, file);
  return { id: song.id, title };
}

// ---- endpoints -------------------------------------------------------------------------------

const routes: [method: string, path: RegExp, handler: Handler][] = [
  ["GET", /^\/api\/me$/, async ({ ctx, user, admin, savedLang, missing }) => (
    // join: channels to join before anything else works
    { user, join: (await missing()).map(({ title, link }) => ({ title, link })), is_admin: admin, can_manage: true, can_play: true, can_message: true, can_donate: true, can_invite: !!ctx.botName, bot_username: ctx.botName, lang: ctx.lang, lang_choice: savedLang ?? "auto" }
  )],
  // Shared with the bot's /language setting.
  ["PUT", /^\/api\/me\/lang$/, async ({ ctx, user, request }) => {
    const choice = (await readJson(request)).lang;
    if (!isLang(choice) && choice !== "auto") throw new HttpError(400, "lang must be en, ar or auto");
    const saved = choice === "auto" ? null : choice;
    await ctx.db.setUserLang(user.id, saved);
    return { lang: detect(user.language_code, saved), lang_choice: choice };
  }],
  ["POST", /^\/api\/donate$/, async ({ ctx, request }) => {
    const stars = parseStars((await readJson(request)).amount);
    if (!stars) throw new HttpError(400, ctx.t("donate_bad_amount", { max: MAX_STARS }));
    return { url: await invoiceLink(ctx, stars) };
  }],
  ["GET", /^\/api\/invite$/, async ({ ctx, user }) => {
    const { code, invited } = await ctx.db.inviteOf(user.id);
    if (!code || !ctx.botName) throw new HttpError(503, ctx.t("err_generic"));
    return { link: startLink(ctx.botName, "ref", code), invited };
  }],
  ["GET", /^\/api\/songs\/(\d+)$/, async ({ ctx, id }) => {
    const song = await ctx.db.getSong(id);
    if (!song) throw new HttpError(404, "Song not found");
    return { ...pick(song, ["id", "title", "album_id", "album_title", "artist_name"]), video: publicVideo(song) };
  }],
  ["GET", /^\/api\/artists$/, async ({ ctx }) => publicRows(ctx, await ctx.db.listArtists(), "artist")],
  ["GET", /^\/api\/artists\/(\d+)$/, async ({ ctx, id }) => {
    const artist = await ctx.db.getArtist(id);
    if (!artist) throw new HttpError(404, "Artist not found");
    return { ...(await publicRow(ctx, artist, "artist")), albums: await publicRows(ctx, await ctx.db.listAlbums(id), "album") };
  }],
  ["GET", /^\/api\/albums\/(\d+)$/, async ({ ctx, user, id }) => {
    const album = await ctx.db.getAlbum(id);
    if (!album) throw new HttpError(404, "Album not found");
    const songs = (await ctx.db.listSongs(id)).map((s) => ({ ...pick(s, ["id", "title", "track_no", "duration"]), video: publicVideo(s) }));
    return { ...(await publicRow(ctx, album, "album")), songs: await withPlayUrls(ctx, user.id, songs) };
  }],
  ["GET", /^\/api\/search$/, async ({ ctx, user, url }) => {
    const q = (url.searchParams.get("q") ?? "").trim().slice(0, 100);
    if (q.length < 2) return { artists: [], albums: [], songs: [] };
    const r = await ctx.db.search(q);
    return {
      artists: await publicRows(ctx, r.artists, "artist"),
      albums: await publicRows(ctx, r.albums, "album"),
      songs: await withPlayUrls(ctx, user.id, r.songs.map((s) => ({ ...pick(s, ["id", "title", "album_id", "album_title", "artist_name", "track_no", "duration"]), video: publicVideo(s) }))),
    };
  }],
  ["POST", /^\/api\/send$/, async ({ ctx, user, request }) => {
    const body = await readJson(request);
    const albumIds = idList(body.album_ids, "album_ids");
    const songIds = idList(body.song_ids, "song_ids");
    if (!(await ctx.env.SEND_LIMITER.limit({ key: String(user.id) })).success) throw new HttpError(429, ctx.t("err_send_rate"));
    const songs: Song[] = albumIds.length ? await ctx.db.getAlbumSongs(albumIds) : [];
    if (songIds.length) {
      const have = new Set(songs.map((s) => s.id));
      songs.push(...(await ctx.db.getSongs(songIds)).filter((s) => !have.has(s.id)));
    }
    if (!songs.length) throw new HttpError(400, "Nothing to send");
    if (songs.length > MAX_SONGS) throw new HttpError(400, `Too many songs at once (max ${MAX_SONGS})`);
    return { sent: await sendSongs(ctx, user.id, songs, "webapp", albumIds.length ? "album" : "song") };
  }],

  ["POST", /^\/api\/songs\/(\d+)\/video$/, async ({ ctx, user, id }) => {
    if (!(await ctx.env.SEND_LIMITER.limit({ key: String(user.id) })).success) throw new HttpError(429, ctx.t("err_send_rate"));
    const song = await ctx.db.getSong(id);
    if (!song || !(await sendVideo(ctx, user.id, song))) throw new HttpError(404, ctx.t("video_gone"));
    return { ok: true };
  }],

  // ---- admin ----
  ["GET", /^\/api\/admin\/stats$/, ({ ctx }) => ctx.db.stats()],
  ["GET", /^\/api\/admin\/overview$/, async ({ ctx, url }) => {
    const days = int(url.searchParams.get("days") ?? 30, "days");
    const tz = int(url.searchParams.get("tz") ?? 0, "tz");
    if (![7, 30, 90].includes(days) || Math.abs(tz) > 14 * 60) throw new HttpError(400, "days must be 7, 30 or 90");
    const last = await ctx.db.getSetting(LAST_BACKUP_KEY);
    return { ...(await ctx.db.overview(days, tz)), last_backup_at: last ? Number(last) : null, backup_interval_hours: ctx.cfg.backupIntervalHours };
  }],
  ["GET", /^\/api\/admin\/donations$/, async ({ ctx, url }) => {
    const offset = Math.max(0, int(url.searchParams.get("offset") ?? 0, "offset"));
    const [rows, totals, balance] = await Promise.all([ctx.db.listDonations(DONATIONS_PAGE + 1, offset),
      offset ? null : ctx.db.donationTotals(), offset ? null : starBalance(ctx)]);
    return { totals, balance, next: rows.length > DONATIONS_PAGE ? offset + DONATIONS_PAGE : null,
      donations: rows.slice(0, DONATIONS_PAGE).map(({ charge_id, ...d }) => d) };
  }],
  ["POST", /^\/api\/admin\/donations\/(\d+)\/refund$/, async ({ ctx, id }) => {
    const { ok, text } = await refundDonation(ctx, id);
    if (!ok) throw new HttpError(409, text.replace(/<[^>]+>/g, ""));
    return { ok };
  }],
  ["GET", /^\/api\/admin\/settings$/, async ({ ctx }) => {
    const last = await ctx.db.getSetting(LAST_BACKUP_KEY);
    return {
      start_messages: Object.fromEntries(await Promise.all(LANGS.map(async (l) => [l, (await startTemplate(ctx.db, l)).text]))),
      default_start_messages: Object.fromEntries(LANGS.map((l) => [l, defaultStart(l)])),
      backup_interval_hours: ctx.cfg.backupIntervalHours,
      last_backup_at: last ? Number(last) : null,
      channels: (await ctx.db.listChannels()).length,
    };
  }],
  // The new text is first sent to the admin as a preview, so Telegram validates the HTML.
  ["PUT", /^\/api\/admin\/settings$/, async ({ ctx, user, request }) => {
    const body = await readJson(request);
    const lang = body.lang ?? "en";
    if (!isLang(lang)) throw new HttpError(400, "lang must be en or ar");
    const text = String(body.start_message ?? "").trim();
    if (!text || text === defaultStart(lang)) {
      await ctx.db.setSetting(startKey(lang), null);
      await ctx.db.setSetting(START_KEY, null);
      return { ok: true, reset: true };
    }
    if (text.length > 3500) throw new HttpError(400, "The message is too long (max 3500 characters)");
    try {
      await ctx.tg.message(user.id, `✏️ New start message preview:\n\n${fillName(text, user.first_name, lang)}`, undefined, { disable_notification: true });
    } catch (e) {
      if (!(e instanceof TelegramError)) throw e;
      // 403: the admin never pressed Start, so there's no preview; save anyway.
      if (e.code !== 403) throw new HttpError(400, `Telegram can't display this message: ${e.message}. Check the HTML tags.`);
    }
    await ctx.db.setSetting(startKey(lang), text);
    return { ok: true };
  }],
  ["POST", /^\/api\/admin\/backup$/, async ({ ctx, user }) => {
    if (!(await ctx.env.MAINTENANCE.get(ctx.env.MAINTENANCE.idFromName("main")).backup([user.id]))) throw new HttpError(403, ctx.t("err_start_bot"));
    return { ok: true };
  }],
  ["GET", /^\/api\/admin\/users$/, async ({ ctx, url }) => {
    const p = url.searchParams;
    const offset = Math.max(0, int(p.get("offset") ?? 0, "offset"));
    const users = await ctx.db.listUsers({ q: (p.get("q") ?? "").slice(0, 100), filter: isUserFilter(p.get("filter")) ? p.get("filter") as "all" : "all",
      sort: p.get("sort") === "songs" ? "songs" : "recent", limit: USERS_PAGE + 1, offset });
    return { users: users.slice(0, USERS_PAGE), next: users.length > USERS_PAGE ? offset + USERS_PAGE : null };
  }],
  ["GET", /^\/api\/admin\/users\/(\d+)$/, async ({ ctx, id }) => {
    const user = await ctx.db.getUser(id);
    if (!user) throw new HttpError(404, ctx.t("adm_user_gone"));
    const [activity, donations, origin] = await Promise.all([ctx.db.userActivity(id, 15), ctx.db.userDonations(id, 20), ctx.db.origin(id)]);
    return { ...user, is_admin: isAdmin(ctx.cfg, id), activity, origin,
      stars: donations.reduce((n, d) => n + (d.refunded_at ? 0 : d.amount), 0) };
  }],
  ["PUT", /^\/api\/admin\/users\/(\d+)\/blocked$/, async ({ ctx, id, request }) => {
    const { blocked } = await readJson(request);
    if (typeof blocked !== "boolean") throw new HttpError(400, "blocked must be true or false");
    if (isAdmin(ctx.cfg, id)) throw new HttpError(400, ctx.t("adm_status_admin"));
    if (!(await ctx.db.getUser(id))) throw new HttpError(404, ctx.t("adm_user_gone"));
    await ctx.db.setBlocked(id, blocked);
    return { ok: true };
  }],
  ["POST", /^\/api\/admin\/users\/(\d+)\/message$/, async ({ ctx, id, request }) => {
    const text = messageText((await readJson(request)).text);
    if (!(await ctx.db.getUser(id))) throw new HttpError(404, ctx.t("adm_user_gone"));
    try {
      await ctx.tg.message(id, esc(text));
    } catch (e) {
      if (!isUnreachable(e)) throw e;
      await ctx.db.markUnreachable([id]);
      throw new HttpError(409, ctx.t("adm_user_unreachable"));
    }
    return { ok: true };
  }],
  ["GET", /^\/api\/admin\/broadcast$/, async ({ ctx, user }) => (
    { audience: await ctx.db.audienceCounts(user.id), placeholders: await ownValues(ctx, user.id), ...(await broadcaster(ctx.env).status()) }
  )],
  ["GET", /^\/api\/admin\/broadcast\/status$/, ({ ctx }) => broadcaster(ctx.env).status()],
  // The message goes to the admin's own chat first. Users then get copies of exactly that message.
  ["POST", /^\/api\/admin\/broadcast\/preview$/, async ({ ctx, user, request }) => {
    const { fields, photo } = await readForm(request);
    const text = photo ? fields.text ?? "" : messageText(fields.text);
    if (text.length > MAX_TEXT) throw new HttpError(400, `The message is too long (max ${MAX_TEXT} characters)`);
    const personal = personalText(text, !!photo);
    if (personal && mayBeTooLong(text, photo ? 1024 : 4096)) throw new HttpError(400, ctx.t("adm_bc_too_long"));
    const markup = await albumButton(ctx, fields.album_id);
    const shown = personal ? fill(text, await ownValues(ctx, user.id)) : text;
    try {
      const sent = photo ? await ctx.tg.photo(user.id, photo, shown, markup) : await ctx.tg.message(user.id, shown, markup);
      await ctx.db.setState(testedKey(user.id), JSON.stringify({ messageId: sent.message_id, personal }));
      return { message_id: sent.message_id };
    } catch (e) {
      if (e instanceof TelegramError && e.code === 400) throw new HttpError(400, ctx.t("adm_bad_html", { error: e.message }));
      throw e;
    }
  }],
  ["POST", /^\/api\/admin\/broadcast$/, async ({ ctx, user, request }) => {
    const body = await readJson(request);
    const messageId = int(body.message_id, "message_id");
    if (!isAudience(body.audience)) throw new HttpError(400, "audience must be all, ar or en");
    const tested = JSON.parse((await ctx.db.getState(testedKey(user.id))) ?? "{}") as Partial<Draft>;
    // Without the tested text, everyone would get a copy with the admin's own name in it.
    if (tested.messageId !== messageId) throw new HttpError(409, ctx.t("adm_bc_test_again"));
    const total = (await ctx.db.audienceCounts(user.id))[body.audience];
    if (!total) throw new HttpError(400, ctx.t("adm_bc_nobody"));
    await broadcaster(ctx.env).start({ fromChat: user.id, messageId, protect: false, personal: tested.personal, markup: await albumButton(ctx, body.album_id) },
      { adminId: user.id, chatId: user.id, lang: ctx.lang, audience: body.audience, total, excerpt: String(body.excerpt ?? "").slice(0, 160) });
    return { ok: true };
  }],
  ["POST", /^\/api\/admin\/broadcast\/stop$/, async ({ ctx, request }) => (
    { ok: await broadcaster(ctx.env).stop(int((await readJson(request)).id, "id")) }
  )],
  ["GET", /^\/api\/admin\/channels$/, async ({ ctx }) => ({ channels: await checkChannels(ctx) })],
  ["POST", /^\/api\/admin\/channels$/, async ({ ctx, request }) => {
    const chat = parseChannel(String((await readJson(request)).channel ?? ""));
    try {
      if (!chat) throw new ChannelError("adm_ch_bad");
      return await addChannel(ctx, chat);
    } catch (e) {
      throw e instanceof ChannelError ? new HttpError(400, ctx.t(e.key, e.vars)) : e;
    }
  }],
  // Telegram's own list of channels only opens from a button in the chat.
  ["POST", /^\/api\/admin\/channels\/ask$/, async ({ ctx, user }) => { await askChannel(ctx, user.id); return { ok: true }; }],
  ["DELETE", /^\/api\/admin\/channels\/(-\d+)$/, async ({ ctx, id }) => { await removeChannel(ctx, id); return { ok: true }; }],
  ["GET", /^\/api\/admin\/campaigns$/, async ({ ctx }) => {
    const [campaigns, inviters] = await Promise.all([ctx.db.listCampaigns(), ctx.db.topInviters(20)]);
    return { campaigns, inviters };
  }],
  ["POST", /^\/api\/admin\/campaigns$/, async ({ ctx, request }) => {
    const body = await readJson(request);
    const name = campaignName(body.name);
    const code = String(body.code ?? "").trim();
    if (code && !CAMPAIGN_CODE.test(code)) throw new HttpError(400, ctx.t("adm_campaign_bad_code"));
    const album = await campaignAlbum(ctx, body.album_id);
    const id = code ? await ctx.db.addCampaign(name, code, album) : await newCampaign(ctx, name, album);
    if (id === null) throw new HttpError(409, ctx.t("adm_campaign_taken"));
    return { id };
  }],
  // The link itself never changes: it may already be printed somewhere.
  ["PATCH", /^\/api\/admin\/campaigns\/(\d+)$/, async ({ ctx, id, request }) => {
    const body = await readJson(request);
    const changes: Record<string, unknown> = {};
    if ("name" in body) changes.name = campaignName(body.name);
    if ("album_id" in body) changes.album_id = await campaignAlbum(ctx, body.album_id);
    await ctx.db.update("campaigns", id, changes);
    return { ok: true };
  }],
  ["DELETE", /^\/api\/admin\/campaigns\/(\d+)$/, async ({ ctx, id }) => { await ctx.db.removeCampaign(id); return { ok: true }; }],
  ["POST", /^\/api\/admin\/artists$/, async (r) => {
    const { fields, photo } = await readForm(r.request);
    const name = required(fields.name, "Name is required");
    return { id: await r.ctx.db.addArtist(name, fields.bio || null, await uploadPhoto(r, photo, `🎤 ${name}`)) };
  }],
  ["PATCH", /^\/api\/admin\/artists\/(\d+)$/, async (r) => {
    const { fields, photo } = await readForm(r.request);
    const changes: Record<string, unknown> = {};
    if ("name" in fields) changes.name = required(fields.name, "Name is required");
    if ("bio" in fields) changes.bio = fields.bio || null;
    if (photo) changes.photo_file_id = await uploadPhoto(r, photo, `🎤 ${fields.name ?? ""}`);
    await r.ctx.db.update("artists", r.id, changes);
    return { ok: true };
  }],
  ["DELETE", /^\/api\/admin\/artists\/(\d+)$/, async ({ ctx, id }) => { await ctx.db.remove("artists", id); return { ok: true }; }],
  ["POST", /^\/api\/admin\/albums$/, async (r) => {
    const { fields, photo } = await readForm(r.request);
    const artistId = int(fields.artist_id, "artist_id");
    const year = int(fields.year, "year", true);
    const title = required(fields.title, "A title and an existing artist are required");
    if (!(await r.ctx.db.getArtist(artistId))) throw new HttpError(400, "A title and an existing artist are required");
    return { id: await r.ctx.db.addAlbum(artistId, title, year, await uploadPhoto(r, photo, `💿 ${title}`)) };
  }],
  ["PATCH", /^\/api\/admin\/albums\/(\d+)$/, async (r) => {
    const { fields, photo } = await readForm(r.request);
    const changes: Record<string, unknown> = {};
    if ("title" in fields) changes.title = required(fields.title, "A title is required");
    if ("year" in fields) changes.year = int(fields.year, "year", true);
    if ("artist_id" in fields) {
      changes.artist_id = int(fields.artist_id, "artist_id");
      if (!(await r.ctx.db.getArtist(changes.artist_id as number))) throw new HttpError(400, "Artist not found");
    }
    if (photo) changes.cover_file_id = await uploadPhoto(r, photo, `💿 ${fields.title ?? ""}`);
    await r.ctx.db.update("albums", r.id, changes);
    return { ok: true };
  }],
  ["DELETE", /^\/api\/admin\/albums\/(\d+)$/, async ({ ctx, id }) => { await ctx.db.remove("albums", id); return { ok: true }; }],
  ["GET", /^\/api\/admin\/albums\/(\d+)$/, async ({ ctx, user, id }) => {
    const album = await ctx.db.getAlbum(id);
    if (!album) throw new HttpError(404, "Album not found");
    const songs = (await ctx.db.albumSongs(id)).map((s) => ({ ...pick(s, ["id", "title", "track_no", "duration", "downloads"]), video: publicVideo(s) }));
    return { ...(await publicRow(ctx, album, "album")), songs: await withPlayUrls(ctx, user.id, songs) };
  }],
  ["PUT", /^\/api\/admin\/albums\/(\d+)\/order$/, async ({ ctx, id, request }) => {
    const ids = idList((await readJson(request)).song_ids, "song_ids", MAX_EDIT);
    if (!(await ctx.db.orderSongs(id, ids))) throw new HttpError(409, ctx.t("adm_album_changed"), "changed");
    return { ok: true };
  }],
  ["POST", /^\/api\/admin\/songs\/move$/, async ({ ctx, request }) => {
    const body = await readJson(request);
    const albumId = int(body.album_id, "album_id");
    if (!(await ctx.db.getAlbum(albumId))) throw new HttpError(404, "Album not found");
    return { moved: await ctx.db.moveSongs(idList(body.song_ids, "song_ids", MAX_EDIT), albumId) };
  }],
  ["POST", /^\/api\/admin\/songs\/delete$/, async ({ ctx, request }) => {
    await ctx.db.removeSongs(idList((await readJson(request)).song_ids, "song_ids", MAX_EDIT));
    return { ok: true };
  }],
  ["POST", /^\/api\/admin\/songs$/, addSong],
  ["GET", /^\/api\/admin\/large-songs$/, ({ ctx, url }) => largeSongs(ctx, int(url.searchParams.get("after") ?? 0, "after"))],
  ["POST", /^\/api\/admin\/pieces$/, (r) => addPiece(r.ctx, r.request, storageChat(r))],
  ["PUT", /^\/api\/admin\/songs\/(\d+)\/pieces$/, async ({ ctx, id, request }) => setPieces(ctx, id, await readJson(request))],
  ["PATCH", /^\/api\/admin\/songs\/(\d+)$/, async ({ ctx, id, request }) => {
    const { fields } = await readForm(request);
    const changes: Record<string, unknown> = {};
    if ("title" in fields) changes.title = required(fields.title, "A title is required");
    if ("track_no" in fields) changes.track_no = int(fields.track_no, "track_no");
    if ("video_url" in fields) {
      const link = fields.video_url ? parseLink(fields.video_url) : null;
      if (fields.video_url && !link) throw new HttpError(400, ctx.t("err_video_link"));
      await ctx.db.setVideoLink(id, link);
    }
    await ctx.db.update("songs", id, changes);
    return { ok: true };
  }],
  // The bot asks for the video in the admin's chat: files sent there may be far bigger than uploads from the app.
  ["POST", /^\/api\/admin\/songs\/(\d+)\/video\/ask$/, async ({ ctx, user, id }) => {
    if (!(await askVideo(ctx, user.id, id))) throw new HttpError(404, ctx.t("song_gone"));
    return { ok: true };
  }],
  ["DELETE", /^\/api\/admin\/songs\/(\d+)\/video$/, async ({ ctx, id }) => { await ctx.db.setVideoFile(id, null); return { ok: true }; }],
  ["DELETE", /^\/api\/admin\/songs\/(\d+)$/, async ({ ctx, id }) => { await ctx.db.remove("songs", id); return { ok: true }; }],
];

async function cover(ctx: Ctx, url: URL, exec: ExecutionContext): Promise<Response> {
  const [, kind, rawId] = /^\/api\/cover\/(album|artist)\/(\d+)$/.exec(url.pathname) ?? [];
  const id = Number(rawId);
  const fileId = kind === "album" ? (await ctx.db.getAlbum(id))?.cover_file_id : kind && (await ctx.db.getArtist(id))?.photo_file_id;
  if (!fileId || !safeEqual(url.searchParams.get("s") ?? "", await signPath(`/api/cover/${kind}/${id}:${fileId}`, ctx.cfg.token))) {
    throw new HttpError(404, "Not found");
  }
  const cache = caches.default;
  // Without anything added to the address, or each variation would be fetched from Telegram again.
  const key = `${url.origin}${url.pathname}?s=${url.searchParams.get("s")}`;
  const hit = await cache.match(key);
  if (hit) return hit;
  let file: Response;
  try {
    file = await ctx.tg.download(fileId);
  } catch (e) {
    if (e instanceof TelegramError) throw new HttpError(404, "Not found");
    throw e;
  }
  const res = new Response(file.body, { headers: { "Content-Type": "image/jpeg", "Cache-Control": "public, max-age=604800, immutable" } });
  exec.waitUntil(cache.put(key, res.clone()));
  return res;
}

export async function handleApi(base: Ctx, request: Request, url: URL, exec: ExecutionContext): Promise<Response> {
  const path = url.pathname;
  if (request.method === "GET" && path.startsWith("/api/cover/")) return cover(base, url, exec);
  if (request.method === "GET" && path.startsWith("/api/play/")) return play(base, request, url);
  // No login needed: lets the page link to the bot when it's opened outside Telegram.
  if (request.method === "GET" && path === "/api/public/bot") return json({ bot_username: base.botName });

  let user: WebUser;
  try {
    user = await validateInitData(request.headers.get("X-Telegram-Init-Data") ?? "", base.cfg.token, base.cfg.initDataMaxAge);
  } catch (e) {
    if (!(e instanceof AuthError)) throw e;
    throw e.expired ? new HttpError(401, "Your session has expired. Close the app and open it again from the bot.", "expired")
      : new HttpError(401, "Unauthorized. Open this app from the Telegram bot.", "unauthorized");
  }
  if (!(await base.env.API_LIMITER.limit({ key: String(user.id) })).success) throw new HttpError(429, "Too many requests. Please slow down.");
  const admin = isAdmin(base.cfg, user.id);
  if (path.startsWith("/api/admin/") && !admin) throw new HttpError(403, "Admins only");
  if (!admin && Number(request.headers.get("Content-Length") ?? 0) > MAX_JSON) throw new HttpError(413, "Request too large");

  const { lang: saved, blocked } = await base.db.touchUser(user);
  const ctx = withLang(base, detect(user.language_code, saved));
  if (blocked && !admin) throw new HttpError(403, ctx.t("err_blocked"), "blocked");
  const missing = async () => (admin ? [] : missingChannels(ctx, user.id));
  // Everything else waits until they have joined. The app shows the channels from /api/me.
  if (!/^\/api\/me(\/lang)?$/.test(path) && (await missing()).length) throw new HttpError(403, ctx.t("join_first"), "join");
  for (const [method, pattern, handler] of routes) {
    const m = method === request.method && pattern.exec(path);
    if (!m) continue;
    try {
      return json(await handler({ ctx, user, savedLang: saved, admin, request, url, id: Number(m[1]), missing }));
    } catch (e) {
      if (!(e instanceof TelegramError)) throw e;
      if (e.code === 403) throw new HttpError(403, ctx.t("err_start_bot"));
      throw new HttpError(502, `Telegram error: ${e.message}`);
    }
  }
  throw new HttpError(404, "Not found");
}
