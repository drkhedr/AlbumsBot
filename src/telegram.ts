/** A small Telegram Bot API client, plus the parts of Telegram's types the bot uses. */

export interface User { id: number; is_bot?: boolean; first_name?: string; last_name?: string; username?: string; language_code?: string }
export interface Entity { type: string; offset: number; length: number; url?: string; user?: User; language?: string; custom_emoji_id?: string }
export interface FileInfo { file_id: string; file_unique_id?: string; file_name?: string; file_size?: number; mime_type?: string; duration?: number; title?: string }
export interface Message {
  message_id: number;
  chat: { id: number; type: string };
  from?: User;
  text?: string;
  caption?: string;
  entities?: Entity[];
  photo?: FileInfo[];
  audio?: FileInfo;
  document?: FileInfo;
  reply_to_message?: Message;
}
export interface CallbackQuery { id: string; from: User; data?: string; message?: Message }
export interface Update { update_id: number; message?: Message; callback_query?: CallbackQuery }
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
}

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
