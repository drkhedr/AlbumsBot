/** Links to a song's video: checking them, and finding the YouTube video in one. */

const MAX_LINK = 500;

/** A clean http(s) address, or null. Strict, because Telegram refuses a whole message when a button's link is bad. */
export function parseLink(text: string): string | null {
  const s = text.trim();
  if (!s || s.length > MAX_LINK || /\s/.test(s)) return null;
  const u = URL.parse(/^[a-z][a-z0-9+.-]*:/i.test(s) ? s : `https://${s}`);
  if (!u || !/^https?:$/.test(u.protocol) || u.username || u.password || !/\.[a-z][a-z0-9-]+$/.test(u.hostname)) return null;
  return u.href;
}

export interface YouTube { id: string; start: number; vertical: boolean }

/** "90", "90s" or "1h2m3s" in seconds. */
function seconds(t: string | null): number {
  const m = /^(?:(\d{1,3})h)?(?:(\d{1,4})m)?(?:(\d{1,6})s?)?$/.exec(t ?? "");
  return m ? Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0) : 0;
}

/** The video a YouTube link points to, or null for channels, playlists and other sites. */
export function youtube(link: string): YouTube | null {
  const u = URL.parse(link);
  if (!u) return null;
  const host = u.hostname.replace(/^(www|m|music)\./, "");
  const [, first, second] = u.pathname.split("/");
  let id: string | null | undefined;
  if (host === "youtu.be") id = first;
  else if (host === "youtube.com" || host === "youtube-nocookie.com") {
    id = first === "watch" ? u.searchParams.get("v") : ["shorts", "live", "embed", "v"].includes(first) ? second : null;
  }
  if (!id || !/^[\w-]{11}$/.test(id)) return null;
  return { id, start: seconds(u.searchParams.get("t") ?? u.searchParams.get("start")), vertical: first === "shorts" };
}
