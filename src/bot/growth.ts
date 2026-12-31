/** Invite links for everyone, and campaign links for admins. */
import type { Ctx } from "../context.ts";
import type { Campaign } from "../db.ts";
import { esc } from "../i18n.ts";
import { adm, btn, kb, PAGE_SIZE, pageOf, shareButton, startLink } from "../keyboards.ts";
import type { CallbackQuery, Message } from "../telegram.ts";
import { show, type View } from "./user.ts";

const NAME = "campaign_name"; // the admin's step while the bot waits for a new campaign's name
/** The part of a campaign link after "c_". Telegram allows 64 characters in all. */
export const CAMPAIGN_CODE = /^[A-Za-z0-9_-]{1,40}$/;

const random = () => crypto.randomUUID().slice(0, 6);
/** "Instagram bio" → "instagram-bio". Names without Latin letters or digits get a random one. */
const codeFrom = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 30) || random();

/** Create a campaign with a link made from its name. */
export async function newCampaign(ctx: Ctx, name: string, albumId: number | null = null): Promise<number> {
  const code = codeFrom(name);
  return (await ctx.db.addCampaign(name, code, albumId)) ?? (await ctx.db.addCampaign(name, `${code}-${random()}`, albumId))!;
}

/** Sends a user their own invite link. */
export async function invite(ctx: Ctx, chat: number, uid: number): Promise<void> {
  const { code, invited } = await ctx.db.inviteOf(uid);
  if (!ctx.botName || !code) return void (await ctx.tg.message(chat, ctx.t("err_generic")));
  await ctx.tg.message(chat, ctx.t("invite", { link: startLink(ctx.botName, "ref", code), n: invited }),
    kb([shareButton(ctx.botName, ctx.t("btn_share_invite"), "ref", code, ctx.t("invite_share_text"))]));
}

// ---- campaigns in the admin's chat -----------------------------------------------------

async function renderCampaigns(ctx: Ctx, page = 0): Promise<View> {
  const { t } = ctx;
  const all = await ctx.db.listCampaigns();
  return [t("adm_campaigns") + (all.length ? "" : `\n\n${t("adm_campaigns_none")}`), kb(
    [btn(t("adm_btn_new_campaign"), adm("campaign_new"))],
    ...pageOf(all, page).map((c) => [btn(`${c.name} · ${c.joined}`, adm("campaign", "", c.id))]),
    [page > 0 && btn("◀️", adm("campaigns", "", 0, page - 1)), (page + 1) * PAGE_SIZE < all.length && btn("▶️", adm("campaigns", "", 0, page + 1))],
    [btn(t("btn_admin_panel"), adm("menu"))],
  )];
}

function campaignView(ctx: Ctx, c: Campaign | null): View {
  const { t } = ctx;
  const back = [btn(t("adm_btn_back_campaigns"), adm("campaigns"))];
  if (!c) return [t("adm_campaign_gone"), kb(back)];
  return [t("adm_campaign", { name: esc(c.name), link: startLink(ctx.botName ?? "", "c", c.code), target: c.album_title ? `💿 ${esc(c.album_title)}` : t("adm_campaign_home"),
    opens: c.opens, joined: c.joined, listeners: c.listeners }),
  kb([shareButton(ctx.botName, t("btn_share"), "c", c.code, ""), btn(t("adm_btn_delete"), adm("campaign_del", "", c.id))], back)];
}

export async function openCampaigns(ctx: Ctx, chat: number): Promise<void> {
  await ctx.tg.message(chat, ...(await renderCampaigns(ctx)));
}

/** Returns false when another step is open. */
export async function campaignMessage(ctx: Ctx, m: Message, command: string | null, step: string): Promise<boolean> {
  if (step !== NAME) return false;
  const name = command ? "" : (m.text ?? "").trim().slice(0, 100);
  if (!name) await ctx.tg.message(m.chat.id, ctx.t("adm_send_text"));
  else {
    await ctx.db.clearStep(m.from!.id);
    await ctx.tg.message(m.chat.id, ...campaignView(ctx, await ctx.db.getCampaign(await newCampaign(ctx, name))));
  }
  return true;
}

export async function campaignCallback(ctx: Ctx, cb: CallbackQuery, action: string, id: number, page: number): Promise<string | undefined> {
  const { db, t } = ctx;
  switch (action) {
    case "campaigns":
      await show(ctx, cb, await renderCampaigns(ctx, page));
      return;
    case "campaign":
      await show(ctx, cb, campaignView(ctx, await db.getCampaign(id)));
      return;
    case "campaign_new":
      await db.setStep(cb.from.id, NAME);
      await ctx.tg.message(cb.message?.chat.id ?? cb.from.id, t("adm_campaign_ask"), kb([btn(t("adm_btn_cancel"), adm("menu"))]));
      return;
    case "campaign_del": {
      const c = await db.getCampaign(id);
      await show(ctx, cb, c ? [t("adm_delete_campaign", { name: esc(c.name) }),
        kb([btn(t("adm_yes_delete"), adm("campaign_del_ok", "", id)), btn(t("adm_keep"), adm("campaign", "", id))])] : campaignView(ctx, null));
      return;
    }
    case "campaign_del_ok":
      await db.removeCampaign(id);
      await show(ctx, cb, await renderCampaigns(ctx));
      return t("adm_deleted");
  }
}
