/** Telegram Mini App login check, and other values derived from the bot token.
    See https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app */

const MAX_CLOCK_SKEW = 60; // seconds
const MAX_LENGTH = 8192;
const encoder = new TextEncoder();
type Bytes = Uint8Array<ArrayBuffer>;

export interface WebUser { id: number; username?: string; first_name?: string; last_name?: string; language_code?: string }
export class AuthError extends Error {
  constructor(message: string, readonly expired = false) { super(message); }
}

const hmacKey = (key: Bytes) => crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
async function hmac(key: Bytes, data: string): Promise<Bytes> {
  return new Uint8Array(await crypto.subtle.sign("HMAC", await hmacKey(key), encoder.encode(data)));
}
const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
const derivedKey = async (label: string, token: string): Promise<Bytes> =>
  new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(label + token)));

/** Compare without revealing through timing how much matched. */
export function safeEqual(a: string, b: string): boolean {
  const [x, y] = [encoder.encode(a), encoder.encode(b)];
  let diff = x.length ^ y.length;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ (y[i % (y.length || 1)] ?? 0);
  return diff === 0;
}

/** Check Telegram.WebApp.initData and return the user it was issued to. */
export async function validateInitData(initData: string, token: string, maxAge: number, now = Date.now() / 1000): Promise<WebUser> {
  if (!token || !initData) throw new AuthError("missing init data");
  if (initData.length > MAX_LENGTH) throw new AuthError("init data too long");
  const pairs = new Map<string, string>();
  for (const [k, v] of new URLSearchParams(initData)) {
    if (pairs.has(k)) throw new AuthError("duplicate field"); // the signed and the used value could differ
    pairs.set(k, v);
  }
  const received = pairs.get("hash");
  if (!received) throw new AuthError("missing hash");
  pairs.delete("hash");
  const check = [...pairs.keys()].sort().map((k) => `${k}=${pairs.get(k)}`).join("\n");
  const secret = await hmac(encoder.encode("WebAppData"), token);
  if (!safeEqual(hex(await hmac(secret, check)), received.toLowerCase())) throw new AuthError("bad signature");

  // Only trust the contents once the signature is verified.
  const authDate = Number(pairs.get("auth_date") || NaN);
  if (!Number.isInteger(authDate)) throw new AuthError("bad auth_date");
  if (authDate > now + MAX_CLOCK_SKEW) throw new AuthError("auth_date is in the future");
  if (now - authDate > maxAge) throw new AuthError("session expired", true);
  let user: WebUser | null = null;
  try { user = JSON.parse(pairs.get("user") ?? ""); } catch { /* handled below */ }
  if (typeof user !== "object" || !Number.isSafeInteger(user?.id) || user!.id <= 0) throw new AuthError("no user");
  return user!;
}

/** Makes the short tags that prove a link was made here. Prepares the key once, for signing many links. */
export async function pathSigner(token: string): Promise<(path: string) => Promise<string>> {
  const key = await hmacKey(await derivedKey("albumsbot-url:", token));
  return async (path) => hex(new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(path)))).slice(0, 20);
}
/** Short tag for a public cover link, so covers can't be enumerated. */
export const signPath = async (path: string, token: string): Promise<string> => (await pathSigner(token))(path);

const SETUP_KEY_SECONDS = 15 * 60;
/** Opens the /setup page for 15 minutes; only the bot can make one. */
export async function makeSetupKey(token: string): Promise<string> {
  const until = Math.floor(Date.now() / 1000) + SETUP_KEY_SECONDS;
  return `${until}.${await signPath(`setup:${until}`, token)}`;
}
export async function validSetupKey(key: string, token: string): Promise<boolean> {
  const [until, sig] = key.split(".");
  if (!token || !/^\d+$/.test(until) || Number(until) < Date.now() / 1000) return false;
  return safeEqual(sig ?? "", await signPath(`setup:${until}`, token));
}

/** Telegram sends this with every webhook call, which proves the call is from Telegram. */
export const webhookSecret = async (token: string) => hex(await derivedKey("albumsbot-webhook:", token));
