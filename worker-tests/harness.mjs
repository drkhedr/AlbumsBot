/** Runs the built Worker (dist/) in Cloudflare's own runtime with D1, Durable Objects and a fake Telegram. */
import { createHmac, createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { convertV4MiniflareOptions, Miniflare, Response } from "miniflare";

const ROOT = join(import.meta.dirname, "..");
const DIST = join(ROOT, "dist");
export const TOKEN = "123456:TEST-token_abc";
export const ADMIN = 1000;
export const USER = 2000;
export const ORIGIN = "https://bot.example.com";
export const fixture = (name) => readFileSync(join(import.meta.dirname, "fixtures", name));
const SECRET = createHash("sha256").update(`albumsbot-webhook:${TOKEN}`).digest("hex");

export async function startBot(vars = {}) {
  const calls = []; // every Telegram API call: {method, ...params, files}
  const files = {}; // file_id → bytes for getFile downloads
  const fileRequests = []; // downloads: {path, range}
  const fail = []; // [(call) => ({status, body}) | undefined]
  const channels = {}; // chat id → {username, title, type, bot: the bot's status there, members: {user id: status}}
  const findChat = (id) => Object.entries(channels).find(([k, c]) => k === String(id) || (c.username && `@${c.username}` === id));
  let webhook = "";
  let allowed;
  let menu = { type: "commands" };
  let next = 1;

  async function telegram(request) {
    const url = new URL(request.url);
    if (url.host !== "api.telegram.org") return new Response("unexpected host", { status: 500 });
    if (url.pathname.startsWith("/file/")) {
      const data = files[decodeURIComponent(url.pathname.split("/").at(-1))];
      fileRequests.push({ path: url.pathname, range: request.headers.get("range") });
      if (!data) return new Response("", { status: 404 });
      const range = bot.ranges && /^bytes=(\d+)-(\d*)$/.exec(request.headers.get("range") ?? "");
      if (!range) return new Response(data, { headers: { "Content-Length": String(data.length) } });
      const [start, end] = [Number(range[1]), Math.min(Number(range[2] || Infinity), data.length - 1)];
      return new Response(data.subarray(start, end + 1), { status: 206, headers: { "Content-Range": `bytes ${start}-${end}/${data.length}`, "Content-Length": String(end - start + 1) } });
    }
    if (!url.pathname.startsWith(`/bot${TOKEN}/`)) return Response.json({ ok: false, description: "Unauthorized" }, { status: 401 });
    const call = { method: url.pathname.split("/").at(-1), ...Object.fromEntries(url.searchParams), files: {}, at: Date.now() };
    if (request.headers.get("content-type")?.includes("multipart")) {
      for (const [k, v] of await request.formData()) {
        if (typeof v === "string") call[k] = v;
        else call.files[k] = { name: v.name, data: Buffer.from(await v.arrayBuffer()) };
      }
    } else Object.assign(call, await request.json().catch(() => ({})));
    calls.push(call);
    for (const f of fail) {
      const r = f(call);
      if (r) return Response.json({ ok: false, ...r.body }, { status: r.status });
    }
    const refuse = (description) => Response.json({ ok: false, description: `Bad Request: ${description}` }, { status: 400 });
    if (["getChat", "getChatMember", "createChatInviteLink"].includes(call.method)) {
      const [id, c] = findChat(call.chat_id) ?? [];
      if (!c) return refuse("chat not found");
      if (call.method === "getChat") return Response.json({ ok: true, result: { id: Number(id), type: c.type ?? "channel", title: c.title, username: c.username } });
      const admin = (c.bot ?? "administrator") === "administrator";
      if (call.method === "createChatInviteLink") return admin && !c.noInvite ? Response.json({ ok: true, result: { invite_link: `https://t.me/+inv${next++}` } }) : refuse("not enough rights");
      if (!admin) return refuse("member list is inaccessible");
      const status = call.user_id === Number(TOKEN.split(":")[0]) ? "administrator" : c.members?.[call.user_id] ?? "left";
      return Response.json({ ok: true, result: typeof status === "string" ? { status } : status });
    }
    const n = next++;
    const message = { message_id: n, chat: { id: Number(call.chat_id), type: "private" } };
    const result = {
      getMe: () => ({ id: 1, username: "AlbumsTestBot" }),
      getFile: () => ({ file_path: `documents/${encodeURIComponent(call.file_id)}`, file_size: files[call.file_id]?.length }),
      setWebhook: () => { webhook = call.url; allowed = call.allowed_updates; return true; },
      deleteWebhook: () => { webhook = ""; return true; },
      setChatMenuButton: () => { menu = call.menu_button; return true; },
      getChatMenuButton: () => menu,
      getWebhookInfo: () => ({ url: webhook, pending_update_count: 0, allowed_updates: allowed }),
      createInvoiceLink: () => `https://t.me/$inv${n}`,
      getMyStarBalance: () => ({ amount: 75 }),
      sendAudio: () => ({ ...message, audio: { file_id: `aud${n}`, file_unique_id: `u${n}`, duration: 180 } }),
      sendPhoto: () => ({ ...message, photo: [{ file_id: "small" }, { file_id: `pho${n}` }] }),
      sendMessage: () => message,
      sendVideo: () => message, sendAnimation: () => message,
      copyMessage: () => ({ message_id: n }),
      sendDocument: () => {
        const data = call.files.file?.data;
        if (!data) return message;
        files[`doc${n}`] = data;
        return { ...message, document: { file_id: `doc${n}`, file_size: data.length } };
      }, editMessageText: () => message,
      sendMediaGroup: () => call.media.map(() => message),
    }[call.method]?.() ?? true;
    return Response.json({ ok: true, result });
  }

  const modules = readdirSync(DIST).filter((f) => /\.(js|wasm)$/.test(f)).sort((a) => (a === "index.js" ? -1 : 1))
    .map((f) => ({ type: f.endsWith(".wasm") ? "CompiledWasm" : "ESModule", path: join(DIST, f), contents: readFileSync(join(DIST, f)) }));
  const mf = new Miniflare(convertV4MiniflareOptions({
    modulesRoot: DIST, modules, compatibilityDate: "2026-12-01",
    bindings: { BOT_TOKEN: TOKEN, ADMIN_IDS: String(ADMIN), ...vars },
    d1Databases: ["DB"],
    durableObjects: { DELIVERY: { className: "Delivery", useSQLite: true }, MAINTENANCE: { className: "Maintenance", useSQLite: true }, BROADCAST: { className: "Broadcast", useSQLite: true } },
    ratelimits: { API_LIMITER: { namespace_id: "1", simple: { limit: 120, period: 60 } }, SEND_LIMITER: { namespace_id: "2", simple: { limit: 10, period: 60 } } },
    assets: { directory: join(ROOT, "webapp"), binding: "ASSETS", routerConfig: { invoke_user_worker_ahead_of_assets: true, has_user_worker: true } },
    outboundService: telegram,
  }));

  const bot = {
    mf, calls, files, fileRequests, fail, channels,
    ranges: false, // whether Telegram's file server answers Range requests
    menu: () => menu,
    setMenu(text, url) { menu = { type: "web_app", text, web_app: { url } }; },
    setAllowed(list) { allowed = list; },
    /** What the server version does whenever it starts. */
    oldServerStarts() { menu = { type: "web_app", web_app: { url: "https://old.example/app/" } }; webhook = ""; },
    of: (method) => calls.filter((c) => c.method === method),
    last: (method) => calls.filter((c) => c.method === method).at(-1),
    texts: () => calls.filter((c) => c.method === "sendMessage").map((c) => c.text),
    sql: async (q, ...p) => (await (await mf.getD1Database("DB")).prepare(q).bind(...p).all()).results,
    fetch: (path, init = {}) => mf.dispatchFetch(ORIGIN + path, { redirect: "manual", ...init }),
    async update(body, secret = SECRET) {
      return bot.fetch("/telegram/webhook", {
        method: "POST", body: JSON.stringify({ update_id: next++, ...body }),
        headers: { "Content-Type": "application/json", "X-Telegram-Bot-Api-Secret-Token": secret },
      });
    },
    msg: (uid, text, extra = {}) => bot.update({ message: {
      message_id: next++, chat: { id: uid, type: "private" }, from: user(uid, extra.lang), text, ...extra } }),
    tap: (uid, data, lang) => bot.update({ callback_query: {
      id: String(next++), from: user(uid, lang), data, message: { message_id: next++, chat: { id: uid, type: "private" } } } }),
    api: (uid, path, init = {}) => bot.fetch(path, {
      ...init, body: init.json ? JSON.stringify(init.json) : init.body, method: init.method ?? (init.json ? "POST" : "GET"),
      headers: { "X-Telegram-Init-Data": initData({ user: JSON.stringify({ id: uid, first_name: "T", language_code: init.lang }) }),
        ...(init.json ? { "Content-Type": "application/json" } : {}), ...init.headers },
    }),
    setup: (path, body, token = TOKEN) => bot.fetch(`/setup/${path}`, { method: "POST", body, headers: { "X-Bot-Token": token, "X-Setup-Key": bot.key ?? "" } }),
    async until(check, what = "condition", ms = 15000) {
      for (const end = Date.now() + ms; Date.now() < end;) {
        const r = await check();
        if (r) return r;
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error(`timed out waiting for ${what}`);
    },
    async library() {
      await bot.api(ADMIN, "/api/me");
      await bot.sql("INSERT INTO artists (id, name) VALUES (1, 'The Band')");
      await bot.sql("INSERT INTO albums (id, artist_id, title, year) VALUES (1, 1, 'First Album', 2020), (2, 1, 'Second', NULL)");
      for (let i = 1; i <= 12; i++) await bot.sql("INSERT INTO songs (album_id, title, track_no, file_id) VALUES (1, ?, ?, ?)", `Song ${i}`, i, `file${i}`);
      calls.length = 0;
    },
  };
  await mf.ready;
  return bot;
}

const user = (id, lang) => ({ id, is_bot: false, first_name: `U${id}`, language_code: lang });
export const buttons = (call) => (call.reply_markup?.inline_keyboard ?? []).flat();

export function initData(fields, { token = TOKEN, at = Date.now() / 1000 } = {}) {
  const all = { auth_date: String(Math.floor(at)), ...fields };
  const check = Object.keys(all).sort().map((k) => `${k}=${all[k]}`).join("\n");
  const key = createHmac("sha256", "WebAppData").update(token).digest();
  return new URLSearchParams({ ...all, hash: createHmac("sha256", key).update(check).digest("hex") }).toString();
}
