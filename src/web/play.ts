/** Playing songs inside the Mini App: signed links, and streaming the audio from Telegram.
    Telegram's own file address contains the bot token, so the audio always passes through here. */
import { isAdmin } from "../config.ts";
import { missingChannels } from "../bot/join.ts";
import type { Ctx } from "../context.ts";
import type { Song } from "../db.ts";
import { MAX_DOWNLOAD, type Message, retrying, TelegramError } from "../telegram.ts";
import { pathSigner, safeEqual } from "./auth.ts";
import { HttpError } from "./http.ts";

/** Long enough to listen for an evening without reopening the app. */
const LINK_SECONDS = 6 * 3600;
const CHUNK = 64 * 1024;
/** Players trust the type more than the contents, and Telegram sends application/octet-stream. */
const TYPES: Record<string, string> = {
  mp3: "audio/mpeg", m4a: "audio/mp4", mp4: "audio/mp4", aac: "audio/aac", ogg: "audio/ogg", oga: "audio/ogg",
  opus: "audio/ogg", flac: "audio/flac", wav: "audio/wav",
};

/**
 * Add a link to each song that plays it. An <audio> element can't send the login header, so the link
 * itself is the permission: for one song, one user (for the rate limit) and a few hours.
 */
export async function withPlayUrls<S extends Pick<Song, "id">>(ctx: Ctx, userId: number, songs: S[]): Promise<(S & { play_url: string })[]> {
  const sign = await pathSigner(ctx.cfg.token);
  const until = Math.floor(Date.now() / 1000) + LINK_SECONDS;
  return Promise.all(songs.map(async (s) => {
    const path = `/api/play/${s.id}?u=${userId}&e=${until}`;
    return { ...s, play_url: `${path}&s=${await sign(path)}` };
  }));
}

/** The one byte range asked for, or null to send everything. */
export function parseRange(header: string | null, size: number): { start: number; end: number } | null | "unsatisfiable" {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header?.trim() ?? "");
  if (!m || (!m[1] && !m[2])) return null;
  const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
  const end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  if (m[1] && m[2] && Number(m[2]) < start) return null; // malformed, so ignored
  return start >= size ? "unsatisfiable" : { start, end };
}

/** Copy ``count`` bytes from byte ``start`` of a stream, without holding them in memory. */
async function copyBytes(body: ReadableStream<Uint8Array>, start: number, count: number, toEnd: boolean, to: WritableStream): Promise<void> {
  // The usual case, where the runtime copies everything by itself and it costs no CPU time.
  if (!start && toEnd) return body.pipeTo(to, { preventClose: true });
  const reader = body.getReader({ mode: "byob" });
  let buffer = new ArrayBuffer(CHUNK);
  const read = async (max: number) => {
    const r = await reader.read(new Uint8Array(buffer, 0, Math.min(max, CHUNK)));
    if (r.done || !r.value) throw new Error("the file ended early");
    buffer = r.value.buffer as ArrayBuffer;
    return r.value;
  };
  try {
    for (let left = start; left > 0;) left -= (await read(left)).byteLength;
    if (toEnd) {
      reader.releaseLock();
      return await body.pipeTo(to, { preventClose: true });
    }
    const writer = to.getWriter();
    try {
      for (let left = count; left > 0;) {
        const part = await read(left);
        left -= part.byteLength;
        await writer.write(part.slice());
      }
    } finally {
      writer.releaseLock();
    }
  } finally {
    if (body.locked) await reader.cancel().catch(() => {});
  }
}

interface Piece { fileId: string; size: number; start: number; count: number }

/** The pieces that hold bytes start..end of a song stored in several files. */
export function piecesFor(parts: [fileId: string, size: number][], start: number, end: number): Piece[] {
  const out: Piece[] = [];
  let at = 0;
  for (const [fileId, size] of parts) {
    const from = Math.max(start - at, 0);
    const to = Math.min(end - at, size - 1);
    if (from <= to) out.push({ fileId, size, start: from, count: to - from + 1 });
    at += size;
  }
  return out;
}

/** Join the pieces into one response body. The first is opened before answering, so problems get a proper error. */
async function joined(ctx: Ctx, pieces: Piece[]): Promise<ReadableStream> {
  const open = ({ fileId, size, start, count }: Piece) =>
    ctx.tg.open(fileId, count === size ? null : `bytes=${start}-${start + count - 1}`);
  const first = await open(pieces[0]);
  const out = new FixedLengthStream(pieces.reduce((n, p) => n + p.count, 0));
  const pump = async () => {
    for (const [i, p] of pieces.entries()) {
      const { res } = i ? await open(p) : first;
      const cut = res.status === 206; // Telegram sent just what was asked for
      await copyBytes(res.body!, cut ? 0 : p.start, p.count, cut || p.start + p.count === p.size, out.writable);
    }
    await out.writable.close();
  };
  // Fails when the listener seeks or closes the app; the player asks again if it still needs the rest.
  pump().catch((e) => out.writable.abort(e).catch(() => {}));
  return out.readable;
}

export async function play(ctx: Ctx, request: Request, url: URL): Promise<Response> {
  const id = Number(/^\/api\/play\/(\d+)$/.exec(url.pathname)?.[1] ?? NaN);
  const user = url.searchParams.get("u") ?? "";
  const until = url.searchParams.get("e") ?? "";
  const sign = await pathSigner(ctx.cfg.token);
  if (!ctx.cfg.token || !safeEqual(url.searchParams.get("s") ?? "", await sign(`/api/play/${id}?u=${user}&e=${until}`))
    // A player asks for "audio" or "video"; this is the link opened as a page.
    || request.headers.get("Sec-Fetch-Dest") === "document") throw new HttpError(404, "Not found");
  if (Number(until) < Date.now() / 1000) throw new HttpError(403, "This link has expired. Open the app again.", "expired");
  if (!(await ctx.env.API_LIMITER.limit({ key: `play:${user}` })).success) throw new HttpError(429, "Too many requests. Please slow down.");
  // The link may have been made before an admin blocked this user, or before they left a required channel.
  if (!isAdmin(ctx.cfg, Number(user))) {
    if (await ctx.db.isBlocked(Number(user))) throw new HttpError(403, "Forbidden", "blocked");
    if ((await missingChannels(ctx, Number(user))).length) throw new HttpError(403, "Forbidden", "join");
  }
  const song = await ctx.db.getSong(id);
  if (!song) throw new HttpError(404, "Song not found");

  const asked = request.headers.get("Range");
  const headers = new Headers({ "Accept-Ranges": "bytes", "Cache-Control": "private, max-age=3600" });
  const setType = (ext: string) => headers.set("Content-Type", TYPES[ext.toLowerCase()] ?? "audio/mpeg");

  let parts: [string, number][];
  if (song.play_parts) {
    parts = JSON.parse(song.play_parts);
    setType(song.play_ext ?? "");
  } else {
    let info: { path: string; size?: number };
    try {
      info = await ctx.tg.file(song.file_id);
    } catch (e) {
      if (e instanceof TelegramError && /too big/i.test(e.message)) throw new HttpError(413, "This song is too big to play here", "too_big");
      throw e;
    }
    setType(info.path.split(".").at(-1)!);
    if (!info.size) { // Telegram always tells the size in practice; without it the song plays but can't seek
      return new Response((await ctx.tg.open(song.file_id, null)).res.body, { headers });
    }
    parts = [[song.file_id, info.size]];
  }

  const size = parts.reduce((n, [, s]) => n + s, 0);
  const range = parseRange(asked, size);
  if (range === "unsatisfiable") {
    headers.set("Content-Range", `bytes */${size}`);
    return new Response(null, { status: 416, headers });
  }
  const { start, end } = range ?? { start: 0, end: size - 1 };
  if (range) headers.set("Content-Range", `bytes ${start}-${end}/${size}`); // iPhones only play from servers that do this
  headers.set("Content-Length", String(end - start + 1));
  return new Response(await joined(ctx, piecesFor(parts, start, end)), { status: range ? 206 : 200, headers });
}

// ---- songs over 20 MB --------------------------------------------------------------------
// Telegram doesn't let bots download those, so the admin's browser also uploads them cut into pieces.

const CHECKED_AT_ONCE = 30; // one Telegram call each; the free plan allows 50 per request

/**
 * Songs that can't be played yet, for scripts/large_songs.py. Looks at some songs per call; ``next``
 * is the ``after`` of the next call. The only answer with file ids, because the script needs them.
 */
export async function largeSongs(ctx: Ctx, after: number): Promise<{ songs: Pick<Song, "id" | "title" | "file_id">[]; next: number | null }> {
  const page = await ctx.db.songsWithoutParts(after, CHECKED_AT_ONCE);
  const big = await Promise.all(page.map((s) => retrying(() => ctx.tg.file(s.file_id)).then(() => false, (e) => {
    if (e instanceof TelegramError && /too big/i.test(e.message)) return true;
    if (e instanceof TelegramError && e.code === 400) return false; // a file that's no longer valid
    throw e;
  })));
  return {
    songs: page.filter((_, i) => big[i]).map(({ id, title, file_id }) => ({ id, title, file_id })),
    next: page.length === CHECKED_AT_ONCE ? page.at(-1)!.id : null,
  };
}

/** Store one piece on Telegram. The body goes straight through, like a song upload. */
export async function addPiece(ctx: Ctx, request: Request, chatId: number): Promise<{ part: [string, number] }> {
  const type = request.headers.get("Content-Type") ?? "";
  if (!type.startsWith("multipart/form-data") || !request.body) throw new HttpError(400, "Attach a file");
  if (!(Number(request.headers.get("Content-Length") ?? NaN) <= MAX_DOWNLOAD + 64 * 1024)) throw new HttpError(413, "The piece is too big");
  const msg = await ctx.tg.send<Message>("sendDocument", { body: request.body, headers: { "Content-Type": type } }, {
    chat_id: String(chatId), document: "attach://file", disable_notification: "true", disable_content_type_detection: "true",
    caption: "🎧 Part of a large song, kept so the app can play it. Please don't delete.",
  });
  const file = msg.document;
  if (!file?.file_size) throw new HttpError(502, "Telegram didn't store the piece");
  return { part: [file.file_id, file.file_size] };
}

/** Remember the pieces of a song, once all of them are stored. */
export async function setPieces(ctx: Ctx, songId: number, body: Record<string, unknown>): Promise<{ ok: true }> {
  const { ext, parts } = body;
  const valid = Array.isArray(parts) && parts.length > 0 && parts.length <= 10 && parts.every((p) => Array.isArray(p) && p.length === 2
    && typeof p[0] === "string" && p[0] && Number.isSafeInteger(p[1]) && p[1] > 0 && p[1] <= MAX_DOWNLOAD);
  if (!valid || typeof ext !== "string" || !(ext.toLowerCase() in TYPES)) throw new HttpError(400, "Bad request");
  if (!(await ctx.db.getSong(songId))) throw new HttpError(404, "Song not found");
  await ctx.db.setPlayParts(songId, ext.toLowerCase(), JSON.stringify(parts));
  return { ok: true };
}
