/** A small Telegram Bot API client, plus the parts of Telegram's types the bot uses. */

export interface User { id: number; is_bot?: boolean; first_name?: string; last_name?: string; username?: string; language_code?: string }
export interface Entity { type: string; offset: number; length: number; url?: string; user?: User; language?: string; custom_emoji_id?: string }
export interface FileInfo { file_id: string; file_unique_id?: string; file_name?: string; file_size?: number; mime_type?: string; duration?: number; title?: string }
export interface Payment { currency: string; total_amount: number; invoice_payload: string; telegram_payment_charge_id: string }
export interface PreCheckoutQuery { id: string; from: User; currency: string; total_amount: number; invoice_payload: string }
export interface Message {
  message_id: number;
  date?: number;
  chat: { id: number; type: string };
  from?: User;
  text?: string;
  caption?: string;
  entities?: Entity[];
  caption_entities?: Entity[];
  link_preview_options?: Record<string, unknown>;
  show_caption_above_media?: boolean;
  photo?: FileInfo[];
  audio?: FileInfo;
  video?: FileInfo;
  animation?: FileInfo;
  document?: FileInfo;
  reply_to_message?: Message;
  successful_payment?: Payment;
  refunded_payment?: Payment;
  media_group_id?: string;
  /** The channel an admin chose with a request_chat button. */
  chat_shared?: { request_id: number; chat_id: number };
}
export interface ChatMember { status: string; is_member?: boolean; user: User }
export interface CallbackQuery { id: string; from: User; data?: string; message?: Message }
export interface Update { update_id: number; message?: Message; callback_query?: CallbackQuery; pre_checkout_query?: PreCheckoutQuery;
  /** Someone joined or left a channel where the bot is an admin. */
  chat_member?: { chat: { id: number }; new_chat_member: ChatMember } }
export interface Button { text: string; callback_data?: string; url?: string; web_app?: { url: string } }
export interface Markup { inline_keyboard: Button[][] }

export class TelegramError extends Error {
  constructor(readonly code: number, message: string, readonly retryAfter = 0) { super(message); }
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export class Telegram {
  constructor(private readonly token: string) {}

  async call<R = unknown>(method: string, params: Record<string, unknown> = {}): Promise<R> {
    return this.send<R>(method, { headers: { "Content-Type": "application/json" }, body: JSON.stringify(params) });
  }

  /** POST any body. ``query`` carries parameters that aren't in the body. */
  async send<R = unknown>(method: string, init: RequestInit, query: Record<string, string> = {}): Promise<R> {
    const qs = new URLSearchParams(query).toString();
    const res = await fetch(`https://api.telegram.org/bot${this.token}/${method}${qs ? `?${qs}` : ""}`, { ...init, method: "POST" });
    const data = await res.json<{ ok: boolean; result: R; description?: string; parameters?: { retry_after?: number } }>()
      .catch(() => null);
    if (!data?.ok) {
      throw new TelegramError(res.status, data?.description ?? `HTTP ${res.status}`, data?.parameters?.retry_after ?? 0);
    }
    return data.result;
  }

  photo(chatId: number, photo: File, caption: string, markup?: Markup): Promise<Message> {
    const form = new FormData();
    form.set("chat_id", String(chatId));
    form.set("caption", caption);
    form.set("parse_mode", "HTML");
    if (markup) form.set("reply_markup", JSON.stringify(markup));
    form.set("photo", photo);
    return this.send("sendPhoto", { body: form });
  }

  message(chatId: number, text: string, markup?: Markup, extra: Record<string, unknown> = {}): Promise<Message> {
    return this.call("sendMessage", { chat_id: chatId, text, parse_mode: "HTML", reply_markup: markup, ...extra });
  }

  /** Contents of a file stored on Telegram (at most 20 MB, a Bot API limit). */
  async download(fileId: string): Promise<Response> {
    const f = await this.call<{ file_path?: string }>("getFile", { file_id: fileId });
    const res = await fetch(`https://api.telegram.org/file/bot${this.token}/${f.file_path}`);
    if (!res.ok) throw new TelegramError(res.status, "download failed");
    return res;
  }

  /** Where a file is on Telegram's server, and its size. Remembered, because players read a song piece by piece. */
  async file(fileId: string): Promise<{ path: string; size?: number }> {
    const known = filePaths.get(fileId);
    if (known && known.until > Date.now()) return known;
    const f = await this.call<{ file_path?: string; file_size?: number }>("getFile", { file_id: fileId });
    if (!f.file_path) throw new TelegramError(404, "download failed");
    if (filePaths.size >= 500) filePaths.clear();
    const file = { path: f.file_path, size: f.file_size, until: Date.now() + FILE_PATH_MS };
    filePaths.set(fileId, file);
    return file;
  }

  /** Like download(), but passes on a Range header. Telegram may still answer 200 with the whole file. */
  async open(fileId: string, range: string | null): Promise<{ res: Response }> {
    for (let retry = false; ; retry = true) {
      const { path } = await this.file(fileId);
      const res = await fetch(`https://api.telegram.org/file/bot${this.token}/${path}`, range ? { headers: { Range: range } } : {});
      if (res.ok && res.body) return { res };
      await res.body?.cancel();
      filePaths.delete(fileId); // the remembered address may have expired, so ask once more
      if (retry) throw new TelegramError(res.status, "download failed");
    }
  }
}

/** Bots can't download bigger files (documented as 20 MB). */
export const MAX_DOWNLOAD = 20 * 1024 * 1024;
/** Telegram keeps a file's address valid for at least an hour. */
const FILE_PATH_MS = 50 * 60 * 1000;
const filePaths = new Map<string, { path: string; size?: number; until: number }>();

/** Run a call again when Telegram says to slow down, for waits of up to ``maxWait`` seconds. */
export async function retrying<R>(fn: () => Promise<R>, maxWait = 20): Promise<R> {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (!(e instanceof TelegramError) || !e.retryAfter || e.retryAfter > maxWait || i >= 3) throw e;
      await sleep((e.retryAfter + 1) * 1000);
    }
  }
}

const escText = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const escAttr = (s: string) => escText(s).replace(/"/g, "&quot;");

function tags(e: Entity): [string, string] | null {
  switch (e.type) {
    case "bold": return ["<b>", "</b>"];
    case "italic": return ["<i>", "</i>"];
    case "underline": return ["<u>", "</u>"];
    case "strikethrough": return ["<s>", "</s>"];
    case "spoiler": return ["<tg-spoiler>", "</tg-spoiler>"];
    case "code": return ["<code>", "</code>"];
    case "pre": return e.language
      ? [`<pre><code class="language-${escAttr(e.language)}">`, "</code></pre>"] : ["<pre>", "</pre>"];
    case "blockquote": return ["<blockquote>", "</blockquote>"];
    case "expandable_blockquote": return ["<blockquote expandable>", "</blockquote>"];
    case "text_link": return [`<a href="${escAttr(e.url ?? "")}">`, "</a>"];
    case "text_mention": return [`<a href="tg://user?id=${e.user?.id}">`, "</a>"];
    case "custom_emoji": return [`<tg-emoji emoji-id="${escAttr(e.custom_emoji_id ?? "")}">`, "</tg-emoji>"];
    default: return null; // links, mentions, hashtags…: Telegram finds these by itself
  }
}

/** The message text with its formatting as Telegram HTML. Offsets are UTF-16 units, like JS strings. */
export function htmlText(text: string, entities: Entity[] = []): string {
  // Outer entities first, so tags nest properly.
  const list = entities.filter(tags).sort((a, b) => a.offset - b.offset || b.length - a.length);
  const render = (from: number, to: number, items: Entity[]): string => {
    let out = "";
    let pos = from;
    for (let i = 0; i < items.length;) {
      const e = items[i++];
      const end = Math.min(e.offset + e.length, to);
      const inner: Entity[] = [];
      while (i < items.length && items[i].offset < end) inner.push(items[i++]);
      const [open, close] = tags(e)!;
      out += escText(text.slice(pos, e.offset)) + open + render(e.offset, end, inner) + close;
      pos = end;
    }
    return out + escText(text.slice(pos, to));
  };
  return render(0, text.length, list);
}
