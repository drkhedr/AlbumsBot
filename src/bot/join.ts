/** Required channels: people must be in all of them before they can use the bot or the Mini App. Admins are exempt. */
import type { Ctx } from "../context.ts";
import { withLang } from "../context.ts";
import type { Channel } from "../db.ts";
import { esc, type Key } from "../i18n.ts";
import { adm, btn, kb, parsePayload } from "../keyboards.ts";
import { type CallbackQuery, type ChatMember, type Message, TelegramError, type Update } from "../telegram.ts";
import { supportMessage } from "./donate.ts";
import { answer, arrive, openStart, show, type View } from "./user.ts";

export const MAX_CHANNELS = 10; // each one is a question to Telegram; the free plan allows 50 per request
/** How long someone who is in every channel isn't checked again. Telegram reports it when people leave (memberChanged);
    this is for reports that don't arrive. */
const PASS_SECONDS = 60;

// ---- checking people --------------------------------------------------------------------

type Answer = "in" | "out" | "broken" | "unknown";

const isMember = (m: ChatMember) => ["creator", "administrator", "member"].includes(m.status) || (m.status === "restricted" && !!m.is_member);

/** Someone left a channel: forget that they passed, so the next thing they do is checked again. */
export async function memberChanged(ctx: Ctx, { new_chat_member: m }: NonNullable<Update["chat_member"]>): Promise<void> {
  if (!isMember(m)) await ctx.db.clearJoinPassed(m.user.id);
}

async function ask(ctx: Ctx, channel: Channel, uid: number): Promise<Answer> {
  try {
    const m = await ctx.tg.call<ChatMember>("getChatMember", { chat_id: channel.id, user_id: uid });
    return isMember(m) ? "in" : "out";
  } catch (e) {
    if (e instanceof TelegramError && e.code === 400 && /user not found|PARTICIPANT_ID_INVALID|USER_ID_INVALID/i.test(e.message)) return "out";
    // The bot is no longer an admin there, or the channel is gone. Anything else is a passing problem at Telegram's end.
    const broken = e instanceof TelegramError && (e.code === 400 || e.code === 403);
    console.warn(`membership check in ${channel.id}:`, (e as Error).message);
    return broken ? "broken" : "unknown";
  }
}

/**
 * The channels this person still has to join. A channel that can't be checked doesn't count: otherwise one
 * mistake in a channel's settings would lock everybody out. Admins are told about it.
 */
export async function missingChannels(ctx: Ctx, uid: number): Promise<Channel[]> {
  const { channels, passed, passed_at } = await ctx.db.joinState(uid);
  if (!channels.length) return [];
  const list = channels.map((c) => c.id).join(",");
  const now = Math.floor(Date.now() / 1000);
  if (passed === list && passed_at! > now - PASS_SECONDS) return [];
  // Someone who keeps asking without joining would otherwise use up the questions Telegram allows the bot.
  if (!(await ctx.env.SEND_LIMITER.limit({ key: `join:${uid}` })).success) return channels;
  const answers = await Promise.all(channels.map((c) => ask(ctx, c, uid)));
  for (const c of channels.filter((_, i) => answers[i] === "broken")) await reportBroken(ctx, c);
  if (answers.every((a) => a === "in" || a === "broken")) await ctx.db.setJoinPassed(uid, list, now);
  return channels.filter((_, i) => answers[i] === "out");
}

/** Once a day for each channel. */
async function reportBroken(ctx: Ctx, channel: Channel): Promise<void> {
  const key = `join_notice:${channel.id}`;
  const today = new Date().toISOString().slice(0, 10);
  if ((await ctx.db.getState(key)) === today) return;
  await ctx.db.setState(key, today);
  for (const id of ctx.cfg.adminIds) {
    const { t } = withLang(ctx, await ctx.db.userLang(id));
    await ctx.tg.message(id, t("adm_ch_broken", { title: esc(channel.title) }), kb([btn(t("adm_btn_channels"), adm("channels"))]))
      .catch((e) => console.warn("channel notice:", e.message));
  }
}

/** ``target``: what to open afterwards, written like a start link's payload (album_3). */
export function joinView(ctx: Ctx, missing: Channel[], target = ""): View {
  return [ctx.t("join_prompt"), kb(...missing.map((c) => [{ text: `📢 ${c.title}`, url: c.link }]), [btn(ctx.t("join_btn_done"), `join:${target}`)])];
}

// Payment help has to work for everyone who ever donated, and people should be able to read the request to join.
const ALWAYS = ["terms", "paysupport", "support", "language", "lang"];
/** The commands the bot answers in groups. Others there may be meant for another bot. */
const IN_GROUPS = ["start", "help", "search", "invite", "donate"];

/** Returns true when this person has to join first; they have been told so. */
export async function holdMessage(ctx: Ctx, m: Message, command: string | null, args: string): Promise<boolean> {
  const wanted = m.chat.type === "private" ? !!m.text : IN_GROUPS.includes(command ?? "");
  if (!wanted || ALWAYS.includes(command ?? "")) return false;
  const missing = await missingChannels(ctx, m.from!.id);
  if (!missing.length) return false;
  if (await supportMessage(ctx, m, command)) return true;
  // Counted now: by the time they have joined, they might no longer count as new.
  const target = command === "start" ? await arrive(ctx, m, args) : "";
  await ctx.tg.message(m.chat.id, ...joinView(ctx, missing, safeTarget(target)));
  return true;
}

/** Only what fits in a button and can be opened later. */
const safeTarget = (target: string) => (target === "donate" || parsePayload(target) ? target : "");

/** The same for buttons. Also answers the "I've joined" button. */
export async function holdCallback(ctx: Ctx, cb: CallbackQuery, [prefix, a, b]: string[]): Promise<boolean> {
  if (prefix === "lang") return false;
  const uid = cb.from.id;
  const chat = cb.message?.chat ?? { id: uid, type: "private" };
  const missing = await missingChannels(ctx, uid);
  if (prefix === "join") {
    const target = safeTarget(a ?? "");
    if (missing.length) {
      await show(ctx, cb, joinView(ctx, missing, target));
      await answer(ctx, cb, ctx.t("join_not_yet", { names: missing.map((c) => c.title).join(", ") }), true);
    } else {
      await answer(ctx, cb);
      await show(ctx, cb, [ctx.t("join_thanks"), kb()]);
      await openStart(ctx, { message_id: 0, chat, from: cb.from }, target);
    }
    return true;
  }
  if (!missing.length) return false;
  const target = prefix === "nav" ? `${a}_${b}` : prefix === "all" ? `album_${a}` : prefix === "donate" ? prefix : `${prefix}_${a}`;
  await answer(ctx, cb);
  await ctx.tg.message(chat.id, ...joinView(ctx, missing, safeTarget(target)));
  return true;
}

// ---- managing the list (admins) -----------------------------------------------------------

/** A problem to show to the admin; the message is a text key. */
export class ChannelError extends Error {
  constructor(readonly key: Key, readonly vars: Record<string, string | number> = {}) { super(key); }
}

/** "@name", "t.me/name" or "-100…" → what Telegram accepts as chat_id. Anything else → null. */
export function parseChannel(raw: string): string | number | null {
  const s = raw.trim();
  if (/^-100\d{5,13}$/.test(s)) return Number(s);
  const name = /^(?:@|(?:https?:\/\/)?(?:t|telegram)\.me\/)?([a-z]\w{3,31})(?:\/\d*)?$/i.exec(s)?.[1];
  return name ? `@${name}` : null;
}

interface Chat { id: number; type: string; title?: string; username?: string }

/** Look a channel up, and make sure the bot can check its members. ``known``: what is stored about it, if anything. */
async function inspect(ctx: Ctx, chatId: string | number, known?: Channel): Promise<Channel> {
  const refused = (key: Key, vars = {}) => (e: unknown) => {
    throw e instanceof TelegramError && (e.code === 400 || e.code === 403) ? new ChannelError(key, vars) : e;
  };
  const chat = await ctx.tg.call<Chat>("getChat", { chat_id: chatId }).catch(refused("adm_ch_not_found"));
  if (chat.type !== "channel") throw new ChannelError("adm_ch_not_channel");
  const title = (chat.title || chat.username || String(chat.id)).slice(0, 200);
  const notAdmin = ["adm_ch_not_admin", { title }] as const;
  const me = await ctx.tg.call<ChatMember>("getChatMember", { chat_id: chat.id, user_id: Number(ctx.cfg.token.split(":")[0]) }).catch(refused(...notAdmin));
  if (me.status !== "administrator") throw new ChannelError(...notAdmin);
  let link = chat.username ? `https://t.me/${chat.username}` : known?.link;
  // A private channel has no address of its own, so the bot makes an invite link. An earlier public address is no use.
  if (!chat.username && !/\/(\+|joinchat\/)/.test(link ?? "")) {
    link = (await ctx.tg.call<{ invite_link: string }>("createChatInviteLink", { chat_id: chat.id, name: ctx.botName?.slice(0, 32) })
      .catch(refused("adm_ch_no_invite", { title }))).invite_link;
  }
  return { id: chat.id, title, link: link! };
}

/** Add a channel, or refresh it when it's already in the list (with a new invite link if it's private). */
export async function addChannel(ctx: Ctx, chatId: string | number): Promise<Channel> {
  const channel = await inspect(ctx, chatId);
  const channels = await ctx.db.listChannels();
  const at = channels.findIndex((c) => c.id === channel.id);
  if (at < 0 && channels.length >= MAX_CHANNELS) throw new ChannelError("adm_ch_max", { max: MAX_CHANNELS });
  await ctx.db.setChannels(at < 0 ? [...channels, channel] : channels.with(at, channel));
  return channel;
}

export async function removeChannel(ctx: Ctx, id: number): Promise<void> {
  await ctx.db.setChannels((await ctx.db.listChannels()).filter((c) => c.id !== id));
}

/** The list with each channel's problem, if it has one. Also picks up new names and addresses. */
export async function checkChannels(ctx: Ctx): Promise<(Channel & { problem: string | null })[]> {
  const before = await ctx.db.listChannels();
  const rows = await Promise.all(before.map(async (c) => {
    try {
      return { ...(await inspect(ctx, c.id, c)), problem: null };
    } catch (e) {
      if (!(e instanceof ChannelError) && !(e instanceof TelegramError)) throw e;
      return { ...c, problem: e instanceof ChannelError ? ctx.t(e.key === "adm_ch_no_invite" ? "adm_ch_state_invite" : "adm_ch_state_access") : null };
    }
  }));
  const after = rows.map(({ problem, ...c }) => c);
  if (JSON.stringify(after) !== JSON.stringify(before)) await ctx.db.setChannels(after);
  return rows;
}

// ---- the admin's chat ------------------------------------------------------------------------

const STEP = "channel";
const PICK = 1; // request_id of the picker button

async function renderChannels(ctx: Ctx): Promise<View> {
  const { t } = ctx;
  const channels = await checkChannels(ctx);
  const lines = channels.map((c, i) => `${i + 1}. <a href="${esc(c.link)}">${esc(c.title)}</a>${c.problem ? `\n⚠️ ${c.problem}` : ""}`);
  return [`${t("adm_channels")}\n\n${lines.join("\n") || t("adm_ch_none")}`, kb(
    ...channels.map((c) => [btn(`🗑 ${c.title}`, adm("channel_del", "", c.id))]),
    [channels.length < MAX_CHANNELS && btn(t("adm_btn_add_channel"), adm("channel_add"))],
    [btn(t("btn_admin_panel"), adm("menu"))],
  )];
}

export async function openChannels(ctx: Ctx, chat: number): Promise<void> {
  const [text, markup] = await renderChannels(ctx);
  await ctx.tg.message(chat, text, markup, { link_preview_options: { is_disabled: true } });
}

/** Ask for a channel, with a button that opens Telegram's own list and makes the bot an admin of the chosen one. */
export async function askChannel(ctx: Ctx, uid: number): Promise<void> {
  const none = { is_anonymous: false, can_manage_chat: true, can_delete_messages: false, can_manage_video_chats: false, can_restrict_members: false,
    can_promote_members: false, can_change_info: false, can_invite_users: true, can_post_stories: false, can_edit_stories: false,
    can_delete_stories: false, can_send_welcome_messages: false };
  await ctx.db.setStep(uid, STEP);
  await ctx.tg.message(uid, ctx.t("adm_ch_ask"), undefined, { reply_markup: {
    resize_keyboard: true, one_time_keyboard: true,
    keyboard: [[{ text: ctx.t("adm_btn_pick_channel"), request_chat: { request_id: PICK, chat_is_channel: true,
      user_administrator_rights: { ...none, can_promote_members: true }, bot_administrator_rights: none } }], [{ text: ctx.t("adm_btn_cancel") }]],
  } });
}

/** An admin's message: a picked channel, or its name while the step is open. Returns false for anything else. */
export async function channelMessage(ctx: Ctx, m: Message, command: string | null, step: string | undefined): Promise<boolean> {
  const { db, t } = ctx;
  const say = (text: string) => ctx.tg.message(m.chat.id, text, undefined, { reply_markup: { remove_keyboard: true } });
  // Both buttons stay on screen for a while, so they also work when the step is over.
  const picked = m.chat_shared?.request_id === PICK ? m.chat_shared.chat_id : null;
  if (!picked && m.text === t("adm_btn_cancel")) {
    await db.clearStep(m.from!.id);
    await say(t("adm_cancelled"));
    return true;
  }
  if (!picked && step !== STEP) return false;
  const chatId = picked ?? (command ? null : parseChannel(m.text ?? ""));
  try {
    if (!chatId) throw new ChannelError("adm_ch_bad");
    const channel = await addChannel(ctx, chatId);
    if (step === STEP) await db.clearStep(m.from!.id);
    await say(t("adm_ch_added", { title: esc(channel.title) }));
    await openChannels(ctx, m.chat.id);
  } catch (e) {
    if (!(e instanceof ChannelError)) throw e;
    await ctx.tg.message(m.chat.id, problemText(ctx, e));
  }
  return true;
}

/** Plain titles are escaped for Telegram's HTML. */
const problemText = (ctx: Ctx, e: ChannelError) => ctx.t(e.key, Object.fromEntries(Object.entries(e.vars).map(([k, v]) => [k, esc(v)])));

export async function channelCallback(ctx: Ctx, cb: CallbackQuery, action: string, id: number): Promise<string | undefined> {
  const { t } = ctx;
  switch (action) {
    case "channels":
      await openChannels(ctx, cb.from.id);
      return;
    case "channel_add":
      await askChannel(ctx, cb.from.id);
      return;
    case "channel_del": {
      const c = (await ctx.db.listChannels()).find((x) => x.id === id);
      await show(ctx, cb, c ? [t("adm_ch_delete", { title: esc(c.title) }),
        kb([btn(t("adm_yes_delete"), adm("channel_del_ok", "", id)), btn(t("adm_keep"), adm("channels"))])] : await renderChannels(ctx));
      return;
    }
    case "channel_del_ok":
      await removeChannel(ctx, id);
      await show(ctx, cb, await renderChannels(ctx));
      return t("adm_deleted");
  }
}
