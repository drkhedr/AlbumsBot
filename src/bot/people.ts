/** Admin panel in chat: finding, viewing, blocking and messaging users, and broadcasts. */
import { broadcaster, copyMessage, type Draft, draftOf, isUnreachable, sendPersonal } from "../broadcast.ts";
import { isAdmin } from "../config.ts";
import type { Ctx } from "../context.ts";
import { type Audience, isAudience, type UserFilter, type UserRow, userName } from "../db.ts";
import { detect, esc } from "../i18n.ts";
import { adm, btn, kb, PAGE_SIZE } from "../keyboards.ts";
import { mayBeTooLong, ownValues } from "../placeholders.ts";
import { type CallbackQuery, type Message, TelegramError } from "../telegram.ts";
import { show, type View } from "./user.ts";

const FOUND = 20; // search results shown at once
const [FIND, WRITE, COMPOSE, READY] = ["find_user", "message_user", "broadcast", "broadcast_ready"];

const icon = (u: UserRow) => (u.blocked ? "🚫 " : u.unreachable ? "🔕 " : "");
const userButton = (u: UserRow) => [btn(`${icon(u)}${userName(u)}${u.username ? ` · @${u.username}` : ""}`, adm("user", "", u.id))];

async function renderUsers(ctx: Ctx, filter: UserFilter, page: number): Promise<View> {
  const { t } = ctx;
  const rows = await ctx.db.listUsers({ filter, limit: PAGE_SIZE + 1, offset: page * PAGE_SIZE });
  const tab = (f: UserFilter, label: string) => btn(`${f === filter ? "• " : ""}${label}`, adm("users", f));
  return [rows.length ? t("adm_users") : `${t("adm_users")}\n\n${t("adm_users_none")}`, kb(
    [btn(t("adm_btn_find_user"), adm("user_find"))],
    [tab("all", t("adm_btn_users_all")), tab("blocked", t("adm_btn_users_blocked"))],
    ...rows.slice(0, PAGE_SIZE).map(userButton),
    [page > 0 && btn("◀️", adm("users", filter, 0, page - 1)), rows.length > PAGE_SIZE && btn("▶️", adm("users", filter, 0, page + 1))],
    [btn(t("btn_admin_panel"), adm("menu"))],
  )];
}

async function renderUser(ctx: Ctx, id: number): Promise<View> {
  const { t } = ctx;
  const u = await ctx.db.getUser(id);
  const back = [btn(t("adm_btn_back_users"), adm("users", "all"))];
  if (!u) return [t("adm_user_gone"), kb(back)];
  const admin = isAdmin(ctx.cfg, id);
  const status = admin ? "adm_status_admin" : u.blocked ? "adm_status_blocked" : u.unreachable ? "adm_status_unreachable" : "adm_status_ok";
  return [t("adm_user", {
    name: esc(userName(u)), username: u.username ? `@${esc(u.username)}` : "–", id, lang: detect(u.language_code, u.lang).toUpperCase(),
    joined: u.joined_at.slice(0, 10), seen: u.last_seen.slice(0, 16), songs: u.downloads, status: t(status),
  }), kb(
    [btn(t("adm_btn_message"), adm("user_msg", "", id)),
      !admin && (u.blocked ? btn(t("adm_btn_unblock"), adm("user_unblock", "", id)) : btn(t("adm_btn_block"), adm("user_block", "", id)))],
    back,
  )];
}

/** Telegram delivers an album as separate messages, so only its first part could be sent on. Says so once per album. */
async function refuseAlbum(ctx: Ctx, m: Message, step: string, data: Record<string, unknown>): Promise<boolean> {
  if (!m.media_group_id) return false;
  if (data.album !== m.media_group_id) {
    await ctx.db.setStep(m.from!.id, step, { ...data, album: m.media_group_id });
    await ctx.tg.message(m.chat.id, ctx.t("adm_one_message"));
  }
  return true;
}

const cancelKb = (ctx: Ctx) => kb([btn(ctx.t("adm_btn_cancel"), adm("menu"))]);

export async function openUsers(ctx: Ctx, chat: number): Promise<void> {
  await ctx.tg.message(chat, ...(await renderUsers(ctx, "all", 0)));
}
export async function openBroadcast(ctx: Ctx, chat: number, uid: number): Promise<void> {
  await ctx.db.setStep(uid, COMPOSE);
  await ctx.tg.message(chat, ctx.t("adm_bc_ask"), cancelKb(ctx));
}

/** Show the message as users will get it, and ask who gets it. */
async function previewBroadcast(ctx: Ctx, m: Message): Promise<void> {
  const { t } = ctx;
  const draft = draftOf(ctx, m);
  if (draft.personal && mayBeTooLong(draft.personal.html, draft.personal.caption ? 1024 : 4096)) {
    await ctx.tg.message(m.chat.id, t("adm_bc_too_long"));
    return;
  }
  let preview: number;
  try {
    // Users get copies of the preview, so editing the original afterwards changes nothing.
    const plain = { ...draft, protect: false };
    preview = (await (draft.personal ? sendPersonal(ctx, m.chat.id, plain, await ownValues(ctx, m.from!.id)) : copyMessage(ctx, m.chat.id, plain))).message_id;
  } catch (e) {
    if (!(e instanceof TelegramError) || e.code !== 400) throw e;
    await ctx.tg.message(m.chat.id, t("adm_bc_bad"));
    return;
  }
  const n = await ctx.db.audienceCounts(m.from!.id);
  if (!n.all) {
    await ctx.db.clearStep(m.from!.id);
    await ctx.tg.message(m.chat.id, t("adm_bc_nobody"));
    return;
  }
  await ctx.db.setStep(m.from!.id, READY, { ...draft, messageId: preview });
  const go = (a: Audience, label: string) => btn(label, adm("bc_go", a, preview));
  await ctx.tg.message(m.chat.id, (draft.personal ? `${t("adm_bc_personal")}\n\n` : "") + t("adm_bc_confirm"), kb(
    [go("all", t("adm_btn_bc_all", { n: n.all }))],
    // One language is only worth offering when both have users.
    n.ar > 0 && n.en > 0 ? [go("ar", t("adm_btn_bc_ar", { n: n.ar })), go("en", t("adm_btn_bc_en", { n: n.en }))] : [],
    [btn(t("adm_btn_cancel"), adm("bc_no", "", preview))],
  ), { reply_parameters: { message_id: preview, allow_sending_without_reply: true } });
}

/** An admin's message while one of the steps above is open. Returns false for other steps. */
export async function peopleMessage(ctx: Ctx, m: Message, command: string | null, step: string, data: Record<string, any>): Promise<boolean> {
  const { db, t } = ctx;
  const uid = m.from!.id;
  const say = (...args: [string, ReturnType<typeof kb>?]) => ctx.tg.message(m.chat.id, ...args);
  switch (step) {
    case FIND: {
      const q = command ? "" : m.text?.trim().slice(0, 100);
      if (!q) {
        await say(t("adm_find_user"), cancelKb(ctx));
        return true;
      }
      const rows = await db.listUsers({ q, limit: FOUND + 1 });
      if (!rows.length) await say(t("adm_find_none", { q: esc(q) }), cancelKb(ctx)); // stays open for another try
      else {
        await db.clearStep(uid);
        await say(t(rows.length > FOUND ? "adm_found_many" : "adm_found", { q: esc(q), n: FOUND }), kb(
          ...rows.slice(0, FOUND).map(userButton),
          [btn(t("adm_btn_find_user"), adm("user_find")), btn(t("adm_btn_back_users"), adm("users", "all"))]));
      }
      return true;
    }
    case WRITE: {
      if (command) {
        await say(t("adm_send_message"), cancelKb(ctx));
        return true;
      }
      if (await refuseAlbum(ctx, m, step, data)) return true;
      const again = kb([btn(t("adm_btn_message_again"), adm("user_msg", "", data.id)), btn(t("adm_btn_back_user"), adm("user", "", data.id))]);
      try {
        await copyMessage(ctx, data.id, draftOf(ctx, m));
        await db.clearStep(uid);
        await say(t("adm_message_sent", { name: esc(data.name) }), again);
      } catch (e) {
        if (!(e instanceof TelegramError) || (e.code !== 400 && e.code !== 403)) throw e;
        if (!isUnreachable(e)) await say(t("adm_bc_bad"), cancelKb(ctx));
        else {
          await db.clearStep(uid);
          await db.markUnreachable([data.id]);
          await say(t("adm_user_unreachable"), again);
        }
      }
      return true;
    }
    case COMPOSE:
    case READY: // a new message replaces the one waiting to be confirmed
      if (command) await say(t("adm_send_message"), cancelKb(ctx));
      else if (!(await refuseAlbum(ctx, m, step, data))) await previewBroadcast(ctx, m);
      return true;
  }
  return false;
}

/** Handles the buttons above. Returns the short notice to show, if any. */
export async function peopleCallback(ctx: Ctx, cb: CallbackQuery, action: string, kind: string, id: number, page: number): Promise<string | undefined> {
  const { db, t } = ctx;
  const uid = cb.from.id;
  const chat = cb.message?.chat.id ?? uid;
  const dropButtons = () => ctx.tg.call("editMessageReplyMarkup", { chat_id: chat, message_id: cb.message?.message_id, reply_markup: kb() })
    .catch((e) => console.warn("editMessageReplyMarkup:", e.message));

  switch (action) {
    case "users":
      await show(ctx, cb, await renderUsers(ctx, kind === "blocked" ? "blocked" : "all", page));
      return;
    case "user":
      await show(ctx, cb, await renderUser(ctx, id));
      return;
    case "user_find":
      await db.setStep(uid, FIND);
      await ctx.tg.message(chat, t("adm_find_user"), cancelKb(ctx));
      return;
    case "user_block":
    case "user_unblock": {
      const block = action === "user_block";
      if (isAdmin(ctx.cfg, id)) return t("adm_status_admin");
      await db.setBlocked(id, block);
      await show(ctx, cb, await renderUser(ctx, id));
      return t(block ? "adm_blocked" : "adm_unblocked");
    }
    case "user_msg": {
      const u = await db.getUser(id);
      if (!u) return t("adm_user_gone");
      await db.setStep(uid, WRITE, { id, name: userName(u) });
      await ctx.tg.message(chat, t("adm_message_ask", { name: esc(userName(u)) }), cancelKb(ctx));
      return;
    }
    case "bc":
      await openBroadcast(ctx, chat, uid);
      return;
    case "bc_go": {
      // The button carries the preview's id, so an old button can't send a newer message.
      const ready = await db.getStep(uid);
      const draft = ready?.step === READY && ready.data.messageId === id && isAudience(kind) ? await db.takeStep(uid, READY) : null;
      await dropButtons();
      if (!draft) return t("adm_bc_expired");
      const { fromChat, messageId, protect, personal } = draft as Draft;
      const total = (await db.audienceCounts(uid))[kind as Audience];
      await broadcaster(ctx.env).start({ fromChat, messageId, protect, personal }, { adminId: uid, chatId: chat, lang: ctx.lang, audience: kind as Audience, total });
      return t("adm_bc_started");
    }
    case "bc_no":
      if ((await db.getStep(uid))?.data.messageId === id) await db.takeStep(uid, READY);
      await dropButtons();
      return t("adm_cancelled");
    case "bc_stop": {
      const stopping = await broadcaster(ctx.env).stop(id);
      if (!stopping) await dropButtons();
      return t(stopping ? "adm_bc_stopping" : "adm_bc_over");
    }
  }
}
