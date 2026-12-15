"""Entry point: runs the Telegram bot and the Mini App web server in one process."""

from __future__ import annotations

import asyncio
import logging
from typing import Any, Awaitable, Callable

from aiogram import BaseMiddleware, Bot, Dispatcher
from aiogram.client.default import DefaultBotProperties
from aiogram.enums import ParseMode
from aiogram.fsm.storage.memory import MemoryStorage
from aiogram.types import BotCommand, BotCommandScopeChat, MenuButtonWebApp, TelegramObject, User, WebAppInfo
from aiogram.webhook.aiohttp_server import SimpleRequestHandler
from aiohttp import web

from . import links
from .backup import backup_loop
from .config import Config, load_config
from .db import Database
from .handlers import admin, user
from .i18n import DEFAULT_LANG, detect, set_lang, t
from .web.server import create_app

log = logging.getLogger("albumsbot")


class TrackUsersMiddleware(BaseMiddleware):
    """Records every user who interacts with the bot (for statistics) and picks their language."""

    async def __call__(self, handler: Callable[[TelegramObject, dict], Awaitable[Any]],
                       event: TelegramObject, data: dict[str, Any]) -> Any:
        u: User | None = data.get("event_from_user")
        if u and not u.is_bot:
            db = data["db"]
            await db.touch_user(u.id, u.username, u.first_name, u.last_name, u.language_code)
            set_lang(detect(u.language_code, await db.get_user_lang(u.id)))
        else:
            set_lang(DEFAULT_LANG)
        return await handler(event, data)


def build_dispatcher(config: Config, db: Database) -> Dispatcher:
    dp = Dispatcher(storage=MemoryStorage())
    dp["config"] = config
    dp["db"] = db
    dp.update.outer_middleware(TrackUsersMiddleware())
    dp.include_router(admin.router)  # admin first so its conversation states win
    dp.include_router(user.router)
    return dp


def _commands(lang: str, admin: bool) -> list[BotCommand]:
    names = ["start", "search", "language", "help"] + (["admin", "stats", "backup", "cancel"] if admin else [])
    return [BotCommand(command=n, description=t(f"cmd_{n}", lang)) for n in names]


async def setup_bot_ui(bot: Bot, config: Config) -> None:
    # English is the default; Telegram shows the Arabic list to users whose app is in Arabic.
    for lang, code in (("en", None), ("ar", "ar")):
        await bot.set_my_commands(_commands(lang, False), language_code=code)
        for admin_id in config.admin_ids:
            try:
                await bot.set_my_commands(_commands(lang, True), scope=BotCommandScopeChat(chat_id=admin_id),
                                          language_code=code)
            except Exception:  # admin hasn't started the bot yet
                log.warning("Could not set admin commands for %s (have they pressed Start?)", admin_id)
    if config.webapp_url:
        await bot.set_chat_menu_button(menu_button=MenuButtonWebApp(
            text="Open app", web_app=WebAppInfo(url=config.webapp_url)))


async def run() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    config = load_config()
    db = Database(config.database_path)
    await db.connect()
    bot = Bot(config.bot_token, default=DefaultBotProperties(parse_mode=ParseMode.HTML))
    dp = build_dispatcher(config, db)
    app = create_app(config, db, bot)

    if config.webhook_base_url:
        SimpleRequestHandler(dp, bot, secret_token=config.webhook_secret).register(app, path="/telegram/webhook")

    runner = web.AppRunner(app)
    await runner.setup()
    await web.TCPSite(runner, config.host, config.port).start()
    log.info("Web server listening on %s:%s (Mini App at /app/)", config.host, config.port)

    await links.init(bot)
    backups = asyncio.create_task(backup_loop(bot, db, config))
    try:
        await setup_bot_ui(bot, config)
        if config.webhook_base_url:
            url = f"{config.webhook_base_url}/telegram/webhook"
            await bot.set_webhook(url, secret_token=config.webhook_secret,
                                  allowed_updates=dp.resolve_used_update_types(), drop_pending_updates=False)
            log.info("Webhook set to %s", url)
            await asyncio.Event().wait()
        else:
            await bot.delete_webhook(drop_pending_updates=False)
            log.info("Starting long polling")
            await dp.start_polling(bot, allowed_updates=dp.resolve_used_update_types())
    finally:
        backups.cancel()
        await runner.cleanup()
        await db.close()
        await bot.session.close()


def main() -> None:
    try:
        asyncio.run(run())
    except (KeyboardInterrupt, SystemExit) as e:
        if isinstance(e, SystemExit) and e.code not in (None, 0):
            raise


if __name__ == "__main__":
    main()
