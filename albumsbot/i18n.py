"""Arabic / English texts for the chat interface.

The language for the current update (or web request) is kept in a context variable, set by a
middleware from the user's saved choice or, by default, their Telegram app language.
"""

from __future__ import annotations

from contextvars import ContextVar

LANGS = ("en", "ar")
DEFAULT_LANG = "en"
_current: ContextVar[str] = ContextVar("lang", default=DEFAULT_LANG)


def detect(language_code: str | None, saved: str | None = None) -> str:
    """The user's saved choice if any, else Arabic for Arabic Telegram apps, else English."""
    if saved in LANGS:
        return saved
    return "ar" if (language_code or "").lower().startswith("ar") else DEFAULT_LANG


def set_lang(lang: str) -> None:
    _current.set(lang if lang in LANGS else DEFAULT_LANG)


def get_lang() -> str:
    return _current.get()


def t(key: str, lang: str | None = None, **kwargs) -> str:
    lang = lang or _current.get()
    text = STRINGS.get(lang, {}).get(key) or STRINGS[DEFAULT_LANG][key]
    return text.format(**kwargs) if kwargs else text


STRINGS: dict[str, dict[str, str]] = {
    "en": {
        "cmd_start": "Browse artists and albums",
        "cmd_search": "Search songs and albums",
        "cmd_language": "Change language",
        "cmd_help": "How to use the bot",
        "cmd_admin": "Admin panel",
        "cmd_stats": "Statistics",
        "cmd_backup": "Send me a database backup now",
        "cmd_cancel": "Cancel admin action",
        "err_start_bot": "I can't message you yet. Open the bot chat and press Start, then try again.",
        "err_send_rate": "You're requesting songs too quickly. Wait a minute and try again.",
        # browsing
        "empty_library": "🎵 The library is empty for now. Check back soon!",
        "empty_library_admin": "You're an admin: open the admin panel to add an artist.",
        "choose_artist": "🎤 <b>Choose an artist</b>",
        "choose_album": "💿 Choose an album:",
        "no_albums": "No albums yet.",
        "album_info": "🎵 {n} songs\n\nTap a song to get it, or get the whole album.",
        "start_default": "👋 Hi {name}! Browse the albums below and tap a song to get it.\n"
                         "You can also type a song or album name to search.",
        "there": "there",
        "song_gone": "😕 This song is no longer available.",
        "link_gone": "😕 This link no longer works.",
        "album_gone": "This album no longer exists.",
        "album_empty": "This album has no songs yet.",
        "sending_song": "🎵 Sending {title}…",
        "sending_songs": "⬇️ Sending {n} songs…",
        "search_short": "Type at least 2 characters to search.",
        "search_none": "Nothing found for “{q}”.",
        "search_results": "🔎 Results for “{q}”:",
        "help": "/start – browse artists and albums\n/search &lt;text&gt; – find songs and albums\n"
                "/language – change language\nOr just type a name to search.",
        "help_admin": "\n\n<b>Admin</b>\n/admin – admin panel (stats, add artists/albums/songs)\n"
                      "/stats – quick statistics\n/backup – send me a database backup now\n"
                      "/cancel – cancel the current admin action",
        # buttons
        "btn_open_app": "📱 Open app",
        "btn_admin_panel": "🛠 Admin panel",
        "btn_back_artists": "⬅️ Artists",
        "btn_back_albums": "⬅️ Albums",
        "btn_get_all": "⬇️ Get all {n} songs",
        "btn_add_songs": "➕ Add songs",
        "btn_delete_album": "🗑 Delete album",
        "btn_delete_artist": "🗑 Delete artist",
        "btn_share_album": "🔗 Share album",
        "btn_share_song": "🔗 Share this song",
        "btn_share_this_album": "🔗 Share this album",
        "btn_share_album_n": "🔗 Share album {n}",
        "btn_open_album": "💿 Open album",
        # delivery
        "sent_n": "✅ Sent {n} songs.",
        "protected_note": "🔒 These files can't be forwarded or saved. To share them, use the link below.",
        "share_album_text": "💿 Listen to this album",
        # language
        "lang_prompt": "🌐 Choose your language:",
        "lang_auto": "🔄 Automatic (Telegram language)",
        "lang_set": "✅ Language: English",
        "lang_set_auto": "✅ Language follows your Telegram app.",
        # admin
        "adm_menu": "🛠 <b>Admin panel</b>\n\nAdd artists, albums and songs, or browse the library to delete items "
                    "(admins see 🗑 buttons there). Edit the start message, or get a database backup "
                    "(backups are also sent to admins automatically and silently). /cancel stops any action.",
        "adm_btn_stats": "📊 Statistics",
        "adm_btn_artist": "➕ Artist",
        "adm_btn_album": "➕ Album",
        "adm_btn_songs": "➕ Songs",
        "adm_btn_start_en": "✏️ Start message (EN)",
        "adm_btn_start_ar": "✏️ Start message (AR)",
        "adm_btn_backup": "🗄 Backup now",
        "adm_btn_web": "📱 Admin web panel",
        "adm_btn_browse": "🎵 Browse library (edit/delete)",
        "adm_btn_cancel": "✖️ Cancel",
        "adm_btn_add_artist": "➕ Add artist",
        "adm_btn_add_album": "➕ Add album",
        "adm_cancelled": "Cancelled.",
        "adm_backup_failed": "⚠️ The backup could not be sent. Check the logs.",
        "adm_backup_preparing": "Preparing backup…",
        "adm_start_edit": "✏️ <b>Start message ({language})</b> ({state}). Users see:\n\n{preview}\n\n"
                          "Send the new message. Formatting (bold, italic, links) is kept, and <code>{{name}}</code> "
                          "is replaced with the user's first name. The album buttons appear under it.\n"
                          "/reset restores the default, /cancel keeps it.",
        "adm_custom": "custom",
        "adm_default": "default",
        "adm_start_reset": "✅ Start message reset to the default.",
        "adm_start_saved": "✅ Saved. Preview:\n\n{preview}",
        "adm_start_wrong": "Please send the message as text, /reset or /cancel.",
        "adm_add_artist_first": "Add an artist first.",
        "adm_choose_artist": "🎤 Choose the artist:",
        "adm_ask_artist_name": "🎤 Send the artist's <b>name</b>. (/cancel to stop)",
        "adm_ask_artist_photo": "📷 Send a <b>photo</b> of the artist, or /skip.",
        "adm_artist_added": "✅ Artist <b>{name}</b> added.",
        "adm_new_album": "💿 New album for <b>{name}</b>.\nSend the album <b>title</b>.",
        "adm_ask_year": "📅 Send the release <b>year</b> (e.g. 2021), or /skip.",
        "adm_bad_year": "Please send a year like 2021, or /skip.",
        "adm_ask_cover": "🖼 Send the album <b>cover</b> as a photo, or /skip.",
        "adm_album_created": "✅ Album <b>{title}</b> created.\n\n",
        "adm_no_albums": "This artist has no albums yet.",
        "adm_choose_album": "💿 Choose the album:",
        "adm_album_not_found": "Album not found.",
        "adm_send_songs": "🎵 Now send the songs for <b>{title}</b> as audio files (you can send or forward many at "
                          "once). They're numbered in the order they arrive.\nAdd a caption to set a custom title. "
                          "Send /done when finished.",
        "adm_songs_added": "🎉 Added {n} songs.",
        "adm_send_audio": "Please send an audio file, or /done to finish.",
        "adm_send_photo": "Please send a photo, or /skip.",
        "adm_send_text": "Please send it as text, or /cancel.",
        "adm_already_deleted": "Already deleted.",
        "adm_delete_artist": "Delete artist <b>{name}</b> and all of its albums and songs?",
        "adm_delete_album": "Delete album <b>{name}</b> and all of its songs?",
        "adm_delete_song": "Delete song <b>{name}</b>?",
        "adm_yes_delete": "🗑 Yes, delete",
        "adm_keep": "Keep",
        "adm_kept": "Kept.",
        "adm_deleted": "🗑 Deleted.",
        "stats": "📊 <b>Statistics</b>\n\n<b>👥 Users</b>\nTotal: {total}\n"
                 "New: {new_today} today · {new_7d} in 7 days · {new_30d} in 30 days\n"
                 "Active: {active_today} today · {active_7d} in 7 days\n\n"
                 "<b>⬇️ Songs delivered</b>\nTotal: {d_total} ({d_today} today, {d_7d} in 7 days)\n"
                 "Via chat buttons: {via_bot} · via app: {via_webapp}\nFull-album requests: {full_albums}\n\n"
                 "<b>📚 Library</b>\n{artists} artists · {albums} albums · {songs} songs",
        "stats_top_songs": "<b>🔥 Top songs</b>",
        "stats_top_albums": "<b>💿 Top albums</b>",
    },
    "ar": {
        "cmd_start": "تصفّح الفنانين والألبومات",
        "cmd_search": "ابحث عن أغانٍ وألبومات",
        "cmd_language": "تغيير اللغة",
        "cmd_help": "طريقة استخدام البوت",
        "cmd_admin": "لوحة الإدارة",
        "cmd_stats": "الإحصائيات",
        "cmd_backup": "أرسل لي نسخة احتياطية الآن",
        "cmd_cancel": "إلغاء العملية الحالية",
        "err_start_bot": "لا أستطيع مراسلتك بعد. افتح محادثة البوت واضغط «ابدأ» ثم حاول مجددًا.",
        "err_send_rate": "طلباتك سريعة جدًا. انتظر دقيقة ثم حاول مرة أخرى.",
        "empty_library": "🎵 المكتبة فارغة حاليًا. عُد قريبًا!",
        "empty_library_admin": "أنت مشرف: افتح لوحة الإدارة لإضافة فنان.",
        "choose_artist": "🎤 <b>اختر الفنان</b>",
        "choose_album": "💿 اختر الألبوم:",
        "no_albums": "لا توجد ألبومات بعد.",
        "album_info": "🎵 عدد الأغاني: {n}\n\nاضغط على أغنية لتحصل عليها، أو احصل على الألبوم كاملًا.",
        "start_default": "👋 أهلًا {name}! تصفّح الألبومات بالأسفل واضغط على أي أغنية لتحصل عليها.\n"
                         "ويمكنك أيضًا كتابة اسم أغنية أو ألبوم للبحث.",
        "there": "بك",
        "song_gone": "😕 هذه الأغنية لم تعد متاحة.",
        "link_gone": "😕 هذا الرابط لم يعد يعمل.",
        "album_gone": "هذا الألبوم لم يعد موجودًا.",
        "album_empty": "لا توجد أغانٍ في هذا الألبوم بعد.",
        "sending_song": "🎵 جارٍ إرسال {title}…",
        "sending_songs": "⬇️ جارٍ إرسال {n} أغنية…",
        "search_short": "اكتب حرفين على الأقل للبحث.",
        "search_none": "لا توجد نتائج لـ «{q}».",
        "search_results": "🔎 نتائج البحث عن «{q}»:",
        "help": "/start – تصفّح الفنانين والألبومات\n/search &lt;نص&gt; – ابحث عن أغانٍ وألبومات\n"
                "/language – تغيير اللغة\nأو اكتب أي اسم للبحث مباشرة.",
        "help_admin": "\n\n<b>الإدارة</b>\n/admin – لوحة الإدارة (إحصائيات، إضافة فنانين/ألبومات/أغانٍ)\n"
                      "/stats – إحصائيات سريعة\n/backup – أرسل لي نسخة احتياطية الآن\n"
                      "/cancel – إلغاء العملية الحالية",
        "btn_open_app": "📱 فتح التطبيق",
        "btn_admin_panel": "🛠 لوحة الإدارة",
        "btn_back_artists": "⬅️ الفنانون",
        "btn_back_albums": "⬅️ الألبومات",
        "btn_get_all": "⬇️ احصل على كل الأغاني ({n})",
        "btn_add_songs": "➕ إضافة أغانٍ",
        "btn_delete_album": "🗑 حذف الألبوم",
        "btn_delete_artist": "🗑 حذف الفنان",
        "btn_share_album": "🔗 مشاركة الألبوم",
        "btn_share_song": "🔗 مشاركة هذه الأغنية",
        "btn_share_this_album": "🔗 مشاركة هذا الألبوم",
        "btn_share_album_n": "🔗 مشاركة الألبوم {n}",
        "btn_open_album": "💿 فتح الألبوم",
        "sent_n": "✅ تم إرسال {n} أغنية.",
        "protected_note": "🔒 لا يمكن إعادة توجيه هذه الملفات أو حفظها. لمشاركتها استخدم الرابط بالأسفل.",
        "share_album_text": "💿 استمع إلى هذا الألبوم",
        "lang_prompt": "🌐 اختر اللغة:",
        "lang_auto": "🔄 تلقائي (لغة تيليجرام)",
        "lang_set": "✅ اللغة: العربية",
        "lang_set_auto": "✅ اللغة تتبع لغة تطبيق تيليجرام.",
        "adm_menu": "🛠 <b>لوحة الإدارة</b>\n\nأضف فنانين وألبومات وأغاني، أو تصفّح المكتبة لحذف العناصر "
                    "(يرى المشرفون أزرار 🗑 هناك). عدّل رسالة البداية، أو احصل على نسخة احتياطية من قاعدة البيانات "
                    "(تُرسل النسخ الاحتياطية للمشرفين تلقائيًا وبصمت). /cancel يلغي أي عملية.",
        "adm_btn_stats": "📊 الإحصائيات",
        "adm_btn_artist": "➕ فنان",
        "adm_btn_album": "➕ ألبوم",
        "adm_btn_songs": "➕ أغانٍ",
        "adm_btn_start_en": "✏️ رسالة البداية (EN)",
        "adm_btn_start_ar": "✏️ رسالة البداية (عربي)",
        "adm_btn_backup": "🗄 نسخة احتياطية الآن",
        "adm_btn_web": "📱 لوحة الإدارة على الويب",
        "adm_btn_browse": "🎵 تصفّح المكتبة (تعديل/حذف)",
        "adm_btn_cancel": "✖️ إلغاء",
        "adm_btn_add_artist": "➕ إضافة فنان",
        "adm_btn_add_album": "➕ إضافة ألبوم",
        "adm_cancelled": "تم الإلغاء.",
        "adm_backup_failed": "⚠️ تعذّر إرسال النسخة الاحتياطية. راجع السجلات.",
        "adm_backup_preparing": "جارٍ تجهيز النسخة الاحتياطية…",
        "adm_start_edit": "✏️ <b>رسالة البداية ({language})</b> ({state}). يراها المستخدمون هكذا:\n\n{preview}\n\n"
                          "أرسل الرسالة الجديدة. يُحفظ التنسيق (عريض، مائل، روابط)، ويُستبدل <code>{{name}}</code> "
                          "باسم المستخدم الأول. تظهر أزرار الألبومات تحتها.\n"
                          "/reset يعيد الرسالة الافتراضية، و/cancel يبقيها كما هي.",
        "adm_custom": "مخصّصة",
        "adm_default": "افتراضية",
        "adm_start_reset": "✅ أُعيدت رسالة البداية إلى الافتراضية.",
        "adm_start_saved": "✅ تم الحفظ. معاينة:\n\n{preview}",
        "adm_start_wrong": "أرسل الرسالة كنص، أو /reset أو /cancel.",
        "adm_add_artist_first": "أضف فنانًا أولًا.",
        "adm_choose_artist": "🎤 اختر الفنان:",
        "adm_ask_artist_name": "🎤 أرسل <b>اسم</b> الفنان. (/cancel للإلغاء)",
        "adm_ask_artist_photo": "📷 أرسل <b>صورة</b> للفنان، أو /skip للتخطي.",
        "adm_artist_added": "✅ تمت إضافة الفنان <b>{name}</b>.",
        "adm_new_album": "💿 ألبوم جديد لـ <b>{name}</b>.\nأرسل <b>اسم</b> الألبوم.",
        "adm_ask_year": "📅 أرسل <b>سنة</b> الإصدار (مثل 2021)، أو /skip للتخطي.",
        "adm_bad_year": "أرسل سنة مثل 2021، أو /skip.",
        "adm_ask_cover": "🖼 أرسل <b>غلاف</b> الألبوم كصورة، أو /skip للتخطي.",
        "adm_album_created": "✅ تم إنشاء الألبوم <b>{title}</b>.\n\n",
        "adm_no_albums": "لا توجد ألبومات لهذا الفنان بعد.",
        "adm_choose_album": "💿 اختر الألبوم:",
        "adm_album_not_found": "الألبوم غير موجود.",
        "adm_send_songs": "🎵 أرسل الآن أغاني <b>{title}</b> كملفات صوتية (يمكنك إرسال أو إعادة توجيه عدة ملفات "
                          "مرة واحدة). تُرقّم حسب ترتيب وصولها.\nأضف تعليقًا للملف لتحديد اسم مخصّص. "
                          "أرسل /done عند الانتهاء.",
        "adm_songs_added": "🎉 تمت إضافة {n} أغنية.",
        "adm_send_audio": "أرسل ملفًا صوتيًا، أو /done للإنهاء.",
        "adm_send_photo": "أرسل صورة، أو /skip.",
        "adm_send_text": "أرسله كنص، أو /cancel.",
        "adm_already_deleted": "محذوف بالفعل.",
        "adm_delete_artist": "حذف الفنان <b>{name}</b> وكل ألبوماته وأغانيه؟",
        "adm_delete_album": "حذف الألبوم <b>{name}</b> وكل أغانيه؟",
        "adm_delete_song": "حذف الأغنية <b>{name}</b>؟",
        "adm_yes_delete": "🗑 نعم، احذف",
        "adm_keep": "إبقاء",
        "adm_kept": "تم الإبقاء.",
        "adm_deleted": "🗑 تم الحذف.",
        "stats": "📊 <b>الإحصائيات</b>\n\n<b>👥 المستخدمون</b>\nالإجمالي: {total}\n"
                 "جدد: {new_today} اليوم · {new_7d} خلال 7 أيام · {new_30d} خلال 30 يومًا\n"
                 "نشطون: {active_today} اليوم · {active_7d} خلال 7 أيام\n\n"
                 "<b>⬇️ الأغاني المُرسلة</b>\nالإجمالي: {d_total} ({d_today} اليوم، {d_7d} خلال 7 أيام)\n"
                 "عبر أزرار المحادثة: {via_bot} · عبر التطبيق: {via_webapp}\nطلبات ألبومات كاملة: {full_albums}\n\n"
                 "<b>📚 المكتبة</b>\n{artists} فنان · {albums} ألبوم · {songs} أغنية",
        "stats_top_songs": "<b>🔥 الأغاني الأكثر طلبًا</b>",
        "stats_top_albums": "<b>💿 الألبومات الأكثر طلبًا</b>",
    },
}
