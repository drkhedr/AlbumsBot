/* The owner's setup page: check the installation, load a backup, connect the bot to this address. */
(() => {
  "use strict";
  const STRINGS = {
    en: {
      title: "🛠 Bot setup", token: "Bot token (from @BotFather)", continue: "Continue",
      bot: "Bot", admins: "Admins", state: "Status", library: "Library here",
      on: "✅ Running on Cloudflare", off: "⚪️ Not connected yet: the bot still runs wherever it ran before", other: "⚪️ Connected to {host}",
      app: "App address here", menu: "Menu button opens", menu_wrong: "⚠️ {url} (not this one: press the connect button below)", none: "nothing yet",
      last_error: "Last error from Telegram: {e}",
      counts: "{artists} artists · {albums} albums · {songs} songs · {users} users · {downloads} songs delivered",
      restore_title: "1. Load an old backup",
      restore_text: "Choose a backup file the bot sent you (albums-backup-….db.gz). You'll see what's inside before anything changes. Skip this for a new bot.",
      file: "Backup file", checking: "Checking the file…", in_backup: "In the backup", in_bot: "In the bot here now",
      replaces: "Restoring replaces what's here now. That data is sent to the admins as a backup first.",
      restore: "♻️ Restore this backup", restoring: "Restoring… keep this page open.",
      restored: "✅ Backup restored. Delivery statistics keep copying in the background.",
      connect_title: "2. Start the bot here",
      connect_text: "This moves the bot to Cloudflare straight away. Then stop the bot on the old server, or it will take the bot back when it restarts.",
      connect: "🚀 Start the bot on Cloudflare", reconnect: "🔄 Connect again", connected: "✅ The bot now runs on Cloudflare. Send it /start to try it. This page is now closed to others; send /setup to the bot to open it again.",
      disconnect: "Disconnect (go back to the old server)", disconnected: "Disconnected. Start the bot on the old server again.",
      wrong_token: "That's not this bot's token.", no_token: "BOT_TOKEN isn't set. Add it in Cloudflare under Settings → Variables and Secrets, then reload.",
      no_admins: "ADMIN_IDS isn't set. Add it in Cloudflare under Settings → Variables and Secrets.",
      slow_down: "Too many tries. Wait a minute.", telegram: "Telegram didn't accept that. Check that the token is still valid.",
      restore_err_format: "This file isn't an AlbumsBot backup, or it's damaged.", restore_err_size: "This backup is too big to restore here.",
      restore_err_safety: "Couldn't send the admins a backup of the current data first, so nothing was changed. Press Start in the bot chat and try again.",
      restore_err_database: "The database refused the data, so nothing was changed. The free daily limit may be used up: try again after 00:00 UTC.",
      expired: "This link has expired. Send /setup to the bot for a new one.",
      failed: "Something went wrong. Please try again.",
    },
    ar: {
      title: "🛠 إعداد البوت", token: "رمز البوت (من ‎@BotFather)", continue: "متابعة",
      bot: "البوت", admins: "المشرفون", state: "الحالة", library: "المكتبة هنا",
      on: "✅ يعمل على Cloudflare", off: "⚪️ غير متصل بعد: ما زال البوت يعمل في مكانه السابق", other: "⚪️ متصل بـ {host}",
      app: "عنوان التطبيق هنا", menu: "زر القائمة يفتح", menu_wrong: "⚠️ {url} (ليس هذا العنوان: اضغط زر الاتصال بالأسفل)", none: "لا شيء بعد",
      last_error: "آخر خطأ من تيليجرام: {e}",
      counts: "{artists} فنان · {albums} ألبوم · {songs} أغنية · {users} مستخدم · {downloads} أغنية مُرسلة",
      restore_title: "1. تحميل نسخة احتياطية قديمة",
      restore_text: "اختر ملف نسخة احتياطية أرسله لك البوت (albums-backup-….db.gz). سترى محتواه قبل تغيير أي شيء. تخطَّ هذه الخطوة إذا كان البوت جديدًا.",
      file: "ملف النسخة الاحتياطية", checking: "جارٍ فحص الملف…", in_backup: "في النسخة الاحتياطية", in_bot: "في البوت هنا الآن",
      replaces: "الاستعادة تستبدل الموجود هنا الآن. ستُرسل هذه البيانات إلى المشرفين كنسخة احتياطية أولًا.",
      restore: "♻️ استعادة هذه النسخة", restoring: "جارٍ الاستعادة… أبقِ هذه الصفحة مفتوحة.",
      restored: "✅ تمت استعادة النسخة. يستمر نسخ إحصائيات الإرسال في الخلفية.",
      connect_title: "2. تشغيل البوت هنا",
      connect_text: "ينقل هذا البوت إلى Cloudflare فورًا. بعدها أوقف البوت على الخادم القديم، وإلا سيستعيده عند إعادة تشغيله.",
      connect: "🚀 تشغيل البوت على Cloudflare", reconnect: "🔄 إعادة الاتصال", connected: "✅ يعمل البوت الآن على Cloudflare. أرسل له /start للتجربة. أُغلقت هذه الصفحة أمام الآخرين؛ أرسل /setup إلى البوت لفتحها مجددًا.",
      disconnect: "قطع الاتصال (العودة إلى الخادم القديم)", disconnected: "تم قطع الاتصال. شغّل البوت على الخادم القديم مرة أخرى.",
      wrong_token: "هذا ليس رمز هذا البوت.", no_token: "لم يتم ضبط BOT_TOKEN. أضفه في Cloudflare من Settings ← Variables and Secrets ثم أعد تحميل الصفحة.",
      no_admins: "لم يتم ضبط ADMIN_IDS. أضفه في Cloudflare من Settings ← Variables and Secrets.",
      slow_down: "محاولات كثيرة. انتظر دقيقة.", telegram: "لم يقبل تيليجرام الطلب. تأكد من أن الرمز ما زال صالحًا.",
      restore_err_format: "هذا الملف ليس نسخة احتياطية من AlbumsBot، أو أنه تالف.", restore_err_size: "هذه النسخة أكبر من أن تُستعاد هنا.",
      restore_err_safety: "تعذّر إرسال نسخة من البيانات الحالية إلى المشرفين أولًا، لذلك لم يتغير شيء. اضغط «ابدأ» في محادثة البوت ثم حاول مجددًا.",
      restore_err_database: "رفضت قاعدة البيانات البيانات، ولم يتغير شيء. ربما استُهلك الحد اليومي المجاني: حاول بعد الساعة 00:00 بتوقيت UTC.",
      expired: "انتهت صلاحية هذا الرابط. أرسل /setup إلى البوت للحصول على رابط جديد.",
      failed: "حدث خطأ ما. حاول مرة أخرى.",
    },
  };
  const $ = (id) => document.getElementById(id);
  let lang = (navigator.language || "").toLowerCase().startsWith("ar") ? "ar" : "en";
  let key = new URLSearchParams(location.search).get("key") || "";
  let token = "", status = null, file = null, checked = null, message = ["", {}];
  const T = (key, vars = {}) => STRINGS[lang][key].replace(/\{(\w+)\}/g, (m, k) => (k in vars ? vars[k] : m));
  const lines = (el, rows) => el.replaceChildren(...rows.filter(Boolean).map(([label, text]) => {
    const p = document.createElement("div"), b = document.createElement("b");
    b.textContent = label ? `${label}: ` : ""; p.append(b, text); return p;
  }));

  function paint() {
    document.documentElement.lang = lang;
    document.documentElement.dir = lang === "ar" ? "rtl" : "ltr";
    $("lang").textContent = lang === "ar" ? "EN" : "ع";
    document.querySelectorAll("[data-t]").forEach((el) => (el.textContent = T(el.dataset.t)));
    $("msg").textContent = message[0] && T(message[0], message[1]);
    $("login").hidden = !!status; $("panel").hidden = !status;
    if (!status) return;
    lines($("status"), [[T("bot"), `@${status.bot}`], [T("admins"), String(status.admins)],
      [T("state"), status.connected ? T("on") : status.other_webhook ? T("other", { host: status.other_webhook }) : T("off")],
      [T("app"), status.app], [T("menu"), !status.menu ? T("none") : status.connected && status.menu !== status.app ? T("menu_wrong", { url: status.menu }) : status.menu],
      status.last_error && ["", T("last_error", { e: status.last_error })], [T("library"), T("counts", status.counts)]]);
    $("connect").textContent = T(status.connected ? "reconnect" : "connect");
    $("disconnect").hidden = !status.connected;
    $("compare").hidden = $("restore").hidden = !checked;
    if (checked) lines($("compare"), [[T("in_backup"), T("counts", checked.backup)], [T("in_bot"), T("counts", checked.current)], ["", T("replaces")]]);
  }
  const say = (text, vars) => { message = [text, vars]; paint(); };

  async function post(path, body) {
    const res = await fetch(`/setup/${path}`, { method: "POST", headers: { "X-Bot-Token": token, "X-Setup-Key": key }, body });
    const data = await res.json().catch(() => ({}));
    if (res.status === 404) throw new Error("expired");
    if (!res.ok) throw new Error(data.code || data.error || "failed");
    return data;
  }
  async function run(work) {
    const buttons = document.querySelectorAll("button, input");
    buttons.forEach((b) => (b.disabled = true));
    try { await work(); } catch (e) { say(e.message in STRINGS.en ? e.message : "failed"); }
    buttons.forEach((b) => (b.disabled = false));
  }

  $("lang").onclick = () => { lang = lang === "ar" ? "en" : "ar"; paint(); };
  $("login").onsubmit = (e) => {
    e.preventDefault();
    token = $("token").value.trim();
    run(async () => { status = await post("status"); say(""); });
  };
  $("file").onchange = (e) => {
    file = e.target.files[0]; checked = null;
    if (file) run(async () => { say("checking"); checked = await post("restore", file); say(""); });
  };
  $("restore").onclick = () => run(async () => {
    say("restoring");
    await post("restore?apply=1", file);
    checked = null; $("file").value = "";
    status = await post("status"); say("restored");
  });
  $("connect").onclick = () => run(async () => { key = (await post("connect")).key; status = await post("status"); say("connected"); });
  $("disconnect").onclick = () => run(async () => { await post("disconnect"); status = await post("status"); say("disconnected"); });
  paint();
})();
