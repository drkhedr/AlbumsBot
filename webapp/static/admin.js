/* The admin panel of the Mini App: overview, music, people, broadcast and settings. app.js opens it for admins
   and passes in the helpers both parts share. Texts are in admin-i18n.js, styles in admin.css.
   The server version's API has fewer features (no can_manage / can_message): those parts are hidden there. */
(() => {
  "use strict";
  const { T } = window.I18N;
  const { Player } = window;
  const tg = window.Telegram?.WebApp;
  let app; // set by init()
  let api, esc, toast, haptic, notify, confirmBox;

  const svg = (d) => `<svg viewBox="0 0 24 24" aria-hidden="true">${d}</svg>`;
  const ICON = {
    overview: svg('<path d="M4 20V11M9.300 20V5M14.700 20v-6M20 20V8"/>'),
    music: svg('<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="2.500"/><path d="M12 6.200A5.800 5.800 0 0 1 17.800 12"/>'),
    people: svg('<circle cx="9" cy="8" r="3.500"/><path d="M2.500 20c.4-3.700 3-5.800 6.500-5.800s6.100 2.100 6.500 5.800M15.500 4.800a3.500 3.500 0 0 1 0 6.400M18 14.800c2 .8 3.200 2.600 3.500 5.200"/>'),
    broadcast: svg('<path d="M4 9.500v5h3.500L17 19.500v-15L7.500 9.500zM20 9.500v5M8 14.500l1.200 5h2.300l-1-4"/>'),
    settings: svg('<path d="M4 7h9M17.500 7H20M4 17h2.500M11 17h9"/><circle cx="15.200" cy="7" r="2.300"/><circle cx="8.800" cy="17" r="2.300"/>'),
    back: svg('<path d="M14.500 5 8 12l6.500 7"/>'),
    chevron: svg('<path d="M9.500 6l5.500 6-5.500 6"/>'),
    more: svg('<g fill="currentColor" stroke="none"><circle cx="5.500" cy="12" r="1.800"/><circle cx="12" cy="12" r="1.800"/><circle cx="18.500" cy="12" r="1.800"/></g>'),
    grip: svg('<path d="M5 9h14M5 15h14"/>'),
    close: svg('<path d="M6 6l12 12M18 6L6 18"/>'),
    plus: svg('<path d="M12 5v14M5 12h14"/>'),
    check: svg('<path d="M5 12.500l4.500 4.500L19 7.500"/>'),
    image: svg('<rect x="3.500" y="4.500" width="17" height="15" rx="3"/><circle cx="9" cy="10" r="1.700"/><path d="M4 17.500l5-4 3.500 2.500 3.500-3.500 4.500 4"/>'),
    link: svg('<path d="M10 14a4 4 0 0 0 5.700 0l3-3A4 4 0 0 0 13 5.300l-1 1M14 10a4 4 0 0 0-5.700 0l-3 3A4 4 0 0 0 11 18.700l1-1"/>'),
    alert: svg('<path d="M12 4 2.800 19.500h18.400zM12 10v4.500M12 17v.1"/>'),
  };

  const locale = () => (I18N.lang === "ar" ? "ar-EG-u-nu-latn" : "en-GB");
  const num = (n) => Number(n || 0).toLocaleString(locale());
  const utc = (s) => new Date(`${s.replace(" ", "T")}Z`); // the database stores UTC
  const day = (iso, opts = { day: "numeric", month: "short" }) => new Date(`${iso}T00:00:00Z`).toLocaleDateString(locale(), { ...opts, timeZone: "UTC" });
  const date = (d) => d.toLocaleDateString(locale(), { dateStyle: "medium" });
  const dateTime = (d) => d.toLocaleString(locale(), { dateStyle: "medium", timeStyle: "short" });
  /** "today", "3 days ago"; a plain date when it's longer ago. */
  function ago(d) {
    const midnight = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate());
    const days = Math.round((midnight(d) - midnight(new Date())) / 864e5);
    return days < -30 ? date(d) : new Intl.RelativeTimeFormat(locale(), { numeric: "auto" }).format(Math.min(0, days), "day");
  }
  const personName = (u) => [u.first_name, u.last_name].filter(Boolean).join(" ") || String(u.id);
  const plainText = (html) => new DOMParser().parseFromString(html, "text/html").body.textContent;

  // ---- navigation ----------------------------------------------------------------------
  // Each section keeps its own trail of screens, so switching sections and coming back changes nothing.
  const ROOTS = ["overview", "music", "people", "broadcast", "settings"];
  const trails = Object.fromEntries(ROOTS.map((r) => [r, [{ name: r, params: {} }]]));
  let section = "overview";
  let body = null;
  let openSheet = null;
  let leave = null; // cleanup of the current screen
  const cache = new Map(); // answers shown again when going back; emptied by every change

  const top = () => trails[section].at(-1);
  const sections = () => ROOTS.filter((r) => app.state.canMessage || !["people", "broadcast"].includes(r));

  async function get(path) {
    if (!cache.has(path)) cache.set(path, await api(path));
    return cache.get(path);
  }
  /** Any request that changes something. */
  async function change(path, method, data) {
    const r = await api(path, { method, body: data });
    cache.clear();
    return r;
  }

  function go(name, params = {}) {
    top().y = window.scrollY;
    trails[section].push({ name, params });
    cache.clear();
    render();
  }
  function back() {
    if (openSheet) return openSheet.close();
    if (trails[section].length > 1) { trails[section].pop(); render(); }
  }
  function openSection(name) {
    top().y = window.scrollY;
    if (section === name) { trails[name].length = 1; trails[name][0].y = 0; }
    section = name;
    cache.clear();
    render();
  }

  const failure = (e) => { if (!e.session) { notify("error"); toast(e.message); } };
  /** Run the handler named by data-a on the tapped element. */
  function on(root, handlers) {
    root.addEventListener("click", async (e) => {
      const el = e.target.closest("[data-a]");
      if (!el || !root.contains(el) || !handlers[el.dataset.a]) return;
      try { await handlers[el.dataset.a](el, e); } catch (err) { failure(err); }
    });
  }

  async function render() {
    leave?.(); leave = null;
    clearTimeout(pollTimer);
    app.updateBackButton();
    drawNav();
    const { name, params, y } = top();
    // A new element each time: a slow answer for a screen that was left ends up nowhere.
    const mine = body = document.createElement("div");
    mine.className = `adm adm-${name}`;
    mine.innerHTML = `<div class="skeleton" role="status" aria-label="${T("loading")}"><i></i><i></i><i></i></div>`;
    app.view.replaceChildren(mine);
    try { await SCREENS[name](mine, params); } catch (e) {
      if (e.session) return;
      mine.innerHTML = `${trails[section].length > 1 ? header("") : ""}<div class="empty">${esc(e.message)}<br><br><button class="btn" data-a="retry">${T("a_retry")}</button></div>`;
      on(mine, { retry: () => { cache.clear(); render(); }, back });
    }
    if (mine.isConnected) window.scrollTo(0, y || 0);
  }

  function drawNav() {
    let nav = document.querySelector(".adm-nav");
    if (!nav) {
      nav = document.createElement("nav");
      nav.className = "adm-nav";
      document.body.append(nav);
      on(nav, { open: (el) => { haptic(); openSection(el.dataset.s); } });
    }
    nav.setAttribute("aria-label", T("tab_admin"));
    const active = uploads.some((u) => u.status === "up" || u.status === "wait");
    nav.innerHTML = sections().map((s) => `<button data-a="open" data-s="${s}" ${s === section ? 'aria-current="page"' : ""}>
      ${ICON[s]}<span>${T(`a_nav_${s}`)}</span>${s === "music" && active ? '<i class="dot"></i>' : ""}</button>`).join("");
  }

  const header = (title, { sub = "", actions = "" } = {}) => `<header class="adm-head">
    ${trails[section].length > 1 ? `<button class="round" data-a="back" aria-label="${T("a_back")}">${ICON.back}</button>` : ""}
    <div class="grow"><h1 dir="auto">${title}</h1>${sub ? `<p>${sub}</p>` : ""}</div>${actions}</header>`;
  const round = (a, icon, label) => `<button class="round" data-a="${a}" aria-label="${esc(label)}">${ICON[icon]}</button>`;
  const segment = (a, options, value) => `<div class="seg" role="group">${options.map(([v, label]) =>
    `<button type="button" data-a="${a}" data-v="${v}" aria-pressed="${v === value}">${label}</button>`).join("")}</div>`;
  const thumb = (kind, item) => app.cover(kind, item, "thumb");

  // ---- sheets --------------------------------------------------------------------------
  /**
   * A panel from the bottom of the screen. With ``submit`` it's a form: errors show inside it, and it closes
   * when saving worked. ``acts`` are data-a handlers. Resolves with submit's result, or null when dismissed.
   */
  function sheet({ title, html, ok, after = "", submit, acts = {}, setup }) {
    return new Promise((resolve) => {
      const d = document.createElement("dialog");
      d.className = "adm adm-sheet";
      d.setAttribute("aria-label", title);
      d.innerHTML = `<form><header><h2 dir="auto">${esc(title)}</h2><button type="button" class="round" data-a="dismiss" aria-label="${T("a_close")}">${ICON.close}</button></header>
        ${html}<p class="problem" role="alert" hidden></p>${ok ? `<button class="btn block" data-submit>${ok}</button>` : ""}${after}</form>`;
      let result = null;
      const previous = openSheet;
      // The dialog's "close" event comes a moment later, but whoever closes it may go on to another screen at once.
      const self = { el: d, close(value = null) { result = value; if (openSheet === self) openSheet = previous; d.close(); } };
      const problem = (e) => { if (e.session) return d.close(); notify("error"); const p = d.querySelector(".problem"); p.textContent = e.message; p.hidden = false; };
      d.addEventListener("close", () => { if (openSheet === self) openSheet = previous; d.remove(); app.updateBackButton(); resolve(result); });
      d.addEventListener("click", (e) => { if (e.target === d) d.close(); }); // the backdrop
      on(d, { dismiss: () => d.close() });
      d.addEventListener("click", async (e) => {
        const el = e.target.closest("[data-a]");
        if (el && acts[el.dataset.a]) try { await acts[el.dataset.a](el, self); } catch (err) { problem(err); }
      });
      const form = d.querySelector("form");
      form.onsubmit = async (e) => {
        e.preventDefault();
        if (!submit) return;
        const button = form.querySelector("[data-submit]");
        button.disabled = true;
        try { self.close((await submit(new FormData(form), self)) ?? true); } catch (err) { problem(err); button.disabled = false; }
      };
      document.body.append(d);
      openSheet = self;
      d.showModal();
      app.updateBackButton();
      setup?.(d, self);
    });
  }

  const field = (label, input) => `<label class="field"><span>${label}</span>${input}</label>`;
  /** A picture that opens the file picker when tapped and shows the chosen file. */
  const photoField = (kind, item, label) => `<label class="photo-field">${item?.cover_url ? thumb(kind, item) : `<span class="thumb blank">${ICON.image}</span>`}
    <span>${label}</span><input type="file" name="photo" accept="image/*"></label>`;
  function photoPreview(d) {
    const input = d.querySelector('[name="photo"]');
    input.onchange = () => {
      if (!input.files[0]) return;
      const img = document.createElement("img");
      img.className = "thumb"; img.alt = ""; img.src = URL.createObjectURL(input.files[0]);
      d.querySelector(".photo-field .thumb").replaceWith(img);
    };
  }
  const withoutEmptyPhoto = (fd) => { if (!fd.get("photo")?.size) fd.delete("photo"); return fd; };
  const menuItem = (a, label, cls = "") => `<button type="button" class="menu-item ${cls}" data-a="${a}">${label}</button>`;

  // ---- overview ------------------------------------------------------------------------
  let period = 30;
  let topKind = "songs";

  /** The server version only has fixed 14-day statistics; bring them into the same shape. */
  function fromOldStats(s) {
    return { days: 14, catalog: s.catalog, daily: s.daily.map((d) => ({ ...d, people: d.users })), top_songs: s.top_songs, top_albums: s.top_albums,
      downloads: { now: s.daily.reduce((n, d) => n + d.downloads, 0) }, users: { total: s.users.total } };
  }

  function delta({ now, before }, days) {
    if (before === undefined || (!now && !before)) return "";
    if (!before) return `<span class="delta">${T("a_none_before", { days })}</span>`;
    const pct = Math.round(((now - before) / before) * 100);
    if (!pct) return `<span class="delta">${T("a_same_before", { days })}</span>`;
    return `<span class="delta ${pct > 0 ? "up" : "down"}">${T(pct > 0 ? "a_more_before" : "a_less_before", { pct: num(Math.abs(pct)), days })}</span>`;
  }

  async function overview(el) {
    const manage = app.state.canManage;
    const tz = manage ? -new Date().getTimezoneOffset() : 0;
    const s = manage ? await get(`/api/admin/overview?days=${period}&tz=${tz}`) : fromOldStats(await get("/api/admin/stats"));
    const byDay = Object.fromEntries(s.daily.map((d) => [d.day, d]));
    const days = Array.from({ length: s.days }, (_, i) => new Date(Date.now() + tz * 60e3 - (s.days - 1 - i) * 864e5).toISOString().slice(0, 10))
      .map((d) => byDay[d] ?? { day: d, downloads: 0, people: 0 });
    const max = Math.max(1, ...days.map((d) => d.downloads));
    const total = `<strong>${num(s.downloads.now)}</strong><span>${T("a_delivered", { days: s.days })}</span>${delta(s.downloads, s.days)}`;

    const issues = [];
    if (s.attention?.no_cover.length) issues.push(["no_cover", T("a_no_cover", { n: s.attention.no_cover.length })]);
    if (s.attention?.empty.length) issues.push(["empty", T("a_empty_albums", { n: s.attention.empty.length })]);
    if (s.backup_interval_hours > 0 && s.catalog.songs && Date.now() / 1000 - (s.last_backup_at ?? 0) > 2 * 3600 * s.backup_interval_hours) {
      issues.push(["backup", s.last_backup_at ? T("a_backup_late", { t: ago(new Date(s.last_backup_at * 1000)) }) : T("a_backup_never")]);
    }
    const fact = (a, value, label, d = "") => `<${a ? `button data-a="${a}"` : "div"} class="fact"><strong>${value}</strong><span>${label}</span>${d}</${a ? "button" : "div"}>`;
    const step = (v) => { // short form for the narrow facts
      const diff = v.now - v.before;
      return diff ? `<span class="delta ${diff > 0 ? "up" : "down"}"><bdi>${diff > 0 ? "+" : "−"}${num(Math.abs(diff))}</bdi></span>` : "";
    };

    el.innerHTML = `${manage ? segment("period", [7, 30, 90].map((d) => [d, T("a_days", { n: d })]), period) : ""}
      <section class="pulse"><div class="readout" aria-live="polite">${total}</div>
        <div class="chart" tabindex="0" role="slider" aria-label="${T("a_chart")}" aria-valuemin="1" aria-valuemax="${days.length}" aria-valuenow="${days.length}" aria-valuetext="${num(s.downloads.now)}">
          <span class="chart-max">${num(max)}</span>
          <div class="bars ${days.length > 45 ? "dense" : ""}">${days.map((d) => `<i style="--h:${d.downloads / max}" ${d.downloads ? "" : 'class="zero"'}></i>`).join("")}</div></div>
        <div class="chart-days"><span>${day(days[0].day)}</span><span>${day(days[days.length >> 1].day)}</span><span>${T("a_today")}</span></div></section>
      <section class="facts">${manage ? `
        ${fact(app.state.canMessage ? "newcomers" : "", num(s.users.now), T("a_new_people"), step(s.users))}
        ${fact("", num(s.downloads.people), T("a_listeners"), step({ now: s.downloads.people, before: s.downloads.people_before }))}
        ${fact("donations", num(s.stars.now), T("a_stars"), step(s.stars))}` : fact("", num(s.users.total), T("total_users"))}</section>
      ${issues.length ? `<h2>${T("a_attention")}</h2><div class="rows">${issues.map(([k, text]) =>
        `<button class="line" data-a="issue" data-k="${k}"><span class="warn">${ICON.alert}</span><span class="grow">${text}</span><span class="go">${ICON.chevron}</span></button>`).join("")}</div>` : ""}
      ${manage ? `<div class="after-facts">${growthLine(s.origins)}</div>` : ""}
      <div class="with-seg"><h2>${T("a_popular")}</h2>${segment("top", [["songs", T("songs")], ["albums", T("albums")]], topKind)}</div>
      <div id="top"></div>
      <h2>${T("library")}</h2><button class="line solo" data-a="music"><span class="grow">${[["artist", "artists"], ["album", "albums"], ["song", "songs"]].map(([w, k]) => app.plural(s.catalog[k], w)).join(T("a_comma"))}</span><span class="go">${ICON.chevron}</span></button>
      ${s.users.total !== undefined && app.state.canMessage ? `<button class="line solo" data-a="everyone"><span class="grow">${T("a_people_total", { n: s.users.total })}</span><span class="go">${ICON.chevron}</span></button>` : ""}
      <details class="as-table"><summary>${T("a_as_table")}</summary><table><tr><th>${T("a_day")}</th><th>${T("songs")}</th><th>${T("a_listeners")}</th></tr>
        ${days.filter((d) => d.downloads).reverse().map((d) => `<tr><td>${day(d.day)}</td><td>${num(d.downloads)}</td><td>${num(d.people)}</td></tr>`).join("")}</table></details>`;

    const drawTop = () => {
      const rows = topKind === "songs" ? s.top_songs : s.top_albums;
      el.querySelector("#top").innerHTML = rows.length ? `<div class="rows ranked">${rows.map((r, i) => `
        <button class="line" data-a="ranked" data-id="${(topKind === "songs" ? r.album_id : r.id) ?? ""}" style="--w:${r.downloads / rows[0].downloads}">
          <span class="rank">${num(i + 1)}</span><span class="grow"><span class="name" dir="auto">${esc(r.title)}</span><span class="hint" dir="auto">${esc(r.album_title ?? r.artist_name)}</span></span>
          <b>${num(r.downloads)}</b></button>`).join("")}</div>` : `<div class="empty">${T("no_downloads")}</div>`;
    };
    drawTop();
    chart(el, days, total);
    const people = (filter) => { Object.assign(find, { q: "", filter }); trails.people.length = 1; section = "people"; cache.clear(); render(); };
    on(el, {
      period: (b) => { period = +b.dataset.v; haptic(); render(); },
      top: (b) => { topKind = b.dataset.v; press(b); drawTop(); },
      ranked: (b) => b.dataset.id && openAlbum(+b.dataset.id),
      newcomers: () => people("new"), everyone: () => people("all"),
      donations: () => go("donations"),
      growth: () => go("growth"),
      music: () => openSection("music"),
      issue: (b) => {
        if (b.dataset.k === "backup") return openSection("settings");
        const albums = s.attention[b.dataset.k];
        if (albums.length === 1) return openAlbum(albums[0].id);
        return sheet({ title: b.textContent.trim(), html: `<div class="rows">${albums.map((a) => `<button type="button" class="line" data-a="pick" data-id="${a.id}">
          <span class="grow"><span class="name" dir="auto">${esc(a.title)}</span><span class="hint" dir="auto">${esc(a.artist_name)}</span></span><span class="go">${ICON.chevron}</span></button>`).join("")}</div>`,
          acts: { pick: (x, d) => { d.close(); openAlbum(+x.dataset.id); } } });
      },
    });
  }
  const press = (b) => b.parentElement.querySelectorAll("button").forEach((x) => x.setAttribute("aria-pressed", x === b));

  /** Drag along the chart to read each day, like scrubbing through a song. */
  function chart(el, days, total) {
    const [box, readout] = [el.querySelector(".chart"), el.querySelector(".readout")];
    const bars = [...box.querySelectorAll(".bars i")];
    let at = -1;
    const pick = (i) => {
      if (i === at) return;
      bars[at]?.classList.remove("on");
      at = i;
      box.classList.toggle("reading", i >= 0);
      if (i < 0) { readout.innerHTML = total; return; }
      bars[i].classList.add("on");
      const d = days[i];
      const label = day(d.day, { weekday: "long", day: "numeric", month: "long" });
      readout.innerHTML = `<strong>${num(d.downloads)}</strong><span>${label}</span><span class="delta">${T("a_day_people", { n: d.people })}</span>
        <button class="text-btn" data-a="whole">${T("a_whole_period")}</button>`;
      box.setAttribute("aria-valuenow", i + 1);
      box.setAttribute("aria-valuetext", `${label}: ${num(d.downloads)}`);
      tg?.HapticFeedback?.selectionChanged?.();
    };
    const fromPointer = (e) => {
      const r = box.getBoundingClientRect();
      const x = (document.dir === "rtl" ? r.right - e.clientX : e.clientX - r.left) / r.width;
      pick(Math.max(0, Math.min(days.length - 1, Math.floor(x * days.length))));
    };
    box.onpointerdown = (e) => { box.setPointerCapture(e.pointerId); fromPointer(e); };
    box.onpointermove = (e) => { if (box.hasPointerCapture(e.pointerId)) fromPointer(e); };
    box.onkeydown = (e) => {
      const step = { ArrowLeft: -1, ArrowRight: 1 }[e.key] * (document.dir === "rtl" ? -1 : 1);
      if (step) { e.preventDefault(); pick(at < 0 ? days.length - 1 : Math.max(0, Math.min(days.length - 1, at + step))); }
      if (e.key === "Escape") pick(-1);
    };
    on(el, { whole: () => pick(-1) });
  }

  // ---- campaigns and invites -----------------------------------------------------------
  const growthLine = (o) => `<button class="line solo" data-a="growth"><span class="grow"><span class="name">${T("a_growth")}</span>
    <span class="hint">${o && (o.campaigns || o.invites) ? T("a_growth_recent", { campaigns: num(o.campaigns), invites: num(o.invites) }) : T("a_growth_sub")}</span></span><span class="go">${ICON.chevron}</span></button>`;

  async function growth(el) {
    const { campaigns, inviters } = await get("/api/admin/campaigns");
    el.innerHTML = `${header(T("a_growth"))}
      <h2>${T("a_campaigns")}</h2><p class="hint">${T("a_campaign_help")}</p>
      ${campaigns.length ? `<div class="rows">${campaigns.map((c) => `<button class="line" data-a="campaign" data-id="${c.id}"><span class="grow"><span class="name" dir="auto">${esc(c.name)}</span>
        <span class="hint">${T("a_opened_n", { n: c.opens })}</span></span><b>${T("a_new_n", { n: num(c.joined) })}</b><span class="go">${ICON.chevron}</span></button>`).join("")}</div>` : ""}
      <button class="btn block" data-a="add">${ICON.plus}${T("a_new_campaign")}</button>
      <h2>${T("a_inviters")}</h2>
      ${inviters.length ? `<div class="rows ranked">${inviters.map((u, i) => `<button class="line" data-a="person" data-id="${u.id}" style="--w:${u.invited / inviters[0].invited}">
        <span class="rank">${num(i + 1)}</span><span class="grow"><span class="name" dir="auto">${esc(personName(u))}</span></span><b>${T("a_invited_n", { n: u.invited })}</b></button>`).join("")}</div>`
        : `<p class="hint">${T("a_no_inviters")}</p>`}`;
    on(el, { back, campaign: (b) => go("campaign", { id: +b.dataset.id }), person: (b) => go("person", { id: +b.dataset.id }), add: () => campaignSheet() });
  }

  async function campaign(el, { id }) {
    const c = (await get("/api/admin/campaigns")).campaigns.find((x) => x.id === id);
    if (!c) throw new Error(T("a_campaign_gone"));
    const link = app.startLink("c", c.code);
    const fact = (n, label) => `<div class="fact"><strong>${num(n)}</strong><span>${label}</span></div>`;
    el.innerHTML = `${header(esc(c.name), { actions: round("menu", "more", T("a_options")) })}
      <div class="panel"><p class="link-text" dir="ltr">${esc(link)}</p><div class="pair"><button class="btn" data-a="copy">${T("a_copy")}</button><button class="btn ghost" data-a="share">${T("a_share")}</button></div></div>
      <section class="facts">${fact(c.opens, T("a_opened"))}${fact(c.joined, T("a_new_people_c"))}${fact(c.listeners, T("a_got_song"))}</section>
      <p class="hint after-facts">${T("a_campaign_note")}</p>
      <dl class="rows"><div class="line"><dt class="grow">${T("a_opens")}</dt><dd dir="auto">${c.album_title ? esc(c.album_title) : T("a_opens_home")}</dd></div>
        <div class="line"><dt class="grow">${T("a_created")}</dt><dd>${date(utc(c.created_at))}</dd></div></dl>`;
    on(el, {
      back, copy: () => app.copyLink(link), share: () => app.shareLink(link, ""),
      menu: () => sheet({ title: c.name, html: `<div class="menu">${menuItem("edit", T("a_edit_details"))}${menuItem("remove", T("a_delete_campaign"), "danger")}</div>`,
        acts: {
          edit: (x, d) => { d.close(); campaignSheet(c); },
          remove: async (x, d) => {
            if (!(await confirmBox(T("a_confirm_delete_campaign", { name: c.name })))) return;
            await change(`/api/admin/campaigns/${id}`, "DELETE");
            d.close(); toast(T("deleted")); back();
          },
        } }),
    });
  }

  async function campaignSheet(c) {
    let album = c?.album_id && c.album_title ? { id: c.album_id, title: c.album_title } : null;
    let draw;
    const r = await sheet({ title: T(c ? "a_edit_details" : "a_new_campaign"), ok: T(c ? "save" : "a_new_campaign"),
      html: `${field(T("a_campaign_name"), `<input name="name" required maxlength="100" dir="auto" value="${esc(c?.name ?? "")}">`)}
        ${c ? "" : `${field(T("a_link_ending"), '<input name="code" maxlength="40" dir="ltr" pattern="[A-Za-z0-9_\\-]+" autocapitalize="off" autocomplete="off" spellcheck="false" placeholder="instagram">')}<p class="hint">${T("a_link_ending_help")}</p>`}
        <div class="field"><span>${T("a_opens")}</span><div class="attach" id="target"></div></div>`,
      setup: (d) => {
        draw = () => { d.querySelector("#target").innerHTML = album
          ? `<span class="chip"><span dir="auto">${esc(album.title)}</span><button type="button" data-a="home" aria-label="${T("a_remove")}">${ICON.close}</button></span>`
          : `<span class="chip">${T("a_opens_home")}</span><button type="button" class="chip" data-a="pick">${ICON.music}${T("a_choose_album")}</button>`; };
        draw();
      },
      acts: { home: () => { album = null; draw(); }, pick: async () => { const al = await pickAlbum(T("a_choose_album")); if (al) { album = al; draw(); } } },
      submit: (fd) => change(`/api/admin/campaigns${c ? `/${c.id}` : ""}`, c ? "PATCH" : "POST", { name: fd.get("name"), code: fd.get("code") ?? "", album_id: album?.id ?? null }) });
    if (!r) return;
    notify("success"); toast(T(c ? "saved" : "a_campaign_created"));
    if (c) render(); else go("campaign", { id: r.id });
  }

  // ---- donations -----------------------------------------------------------------------
  async function donations(el) {
    const first = await get("/api/admin/donations");
    const { totals: t, balance } = first;
    el.innerHTML = `${header(T("a_donations"))}
      <section class="facts"><div class="fact"><strong>${num(t.total)}</strong><span>${T("a_stars_total")}</span></div>
        <div class="fact"><strong>${num(t.donors)}</strong><span>${T("a_donors")}</span></div>
        ${balance === null ? "" : `<div class="fact"><strong>${num(balance)}</strong><span>${T("a_balance")}</span></div>`}</section>
      <div class="rows" id="list"></div><div id="more"></div>`;
    const list = el.querySelector("#list");
    const add = (r) => {
      list.insertAdjacentHTML("beforeend", r.donations.map((d) => `<div class="line"><span class="grow"><span class="name" dir="auto">${esc(personName({ ...d, id: d.user_id }))}</span>
        <span class="hint">${dateTime(utc(d.created_at))}</span></span><b>${T("a_n_stars", { n: d.amount })}</b>
        ${d.refunded_at ? `<span class="tag">${T("a_refunded")}</span>` : `<button class="text-btn danger" data-a="refund" data-id="${d.id}" data-n="${d.amount}" data-name="${esc(personName({ ...d, id: d.user_id }))}">${T("a_refund")}</button>`}</div>`).join(""));
      el.querySelector("#more").innerHTML = r.next ? `<button class="btn ghost block" data-a="more" data-at="${r.next}">${T("show_more")}</button>` : "";
    };
    add(first);
    if (!first.donations.length) list.outerHTML = `<div class="empty">${T("a_no_donations")}</div>`;
    on(el, {
      back,
      more: async (b) => { b.disabled = true; add(await api(`/api/admin/donations?offset=${b.dataset.at}`)); },
      refund: async (b) => {
        if (!(await confirmBox(T("a_confirm_refund", { n: b.dataset.n, name: b.dataset.name })))) return;
        b.disabled = true;
        try { await change(`/api/admin/donations/${b.dataset.id}/refund`, "POST"); } catch (e) { b.disabled = false; throw e; }
        notify("success"); toast(T("a_refund_done")); render();
      },
    });
  }

  // ---- music ---------------------------------------------------------------------------
  const albumLine = (al, a = "album") => `<button type="button" class="line" data-a="${a}" data-id="${al.id}">${thumb("album", al)}
    <span class="grow"><span class="name" dir="auto">${esc(al.title)}</span><span class="hint">${[al.year, app.plural(al.song_count, "song")].filter(Boolean).join(T("a_comma"))}</span></span>
    ${al.cover_url ? "" : `<span class="tag">${T("a_tag_no_cover")}</span>`}<span class="go">${ICON.chevron}</span></button>`;

  async function music(el) {
    const artists = await get("/api/artists");
    // With a single artist the list would be one pointless tap: show their albums right away.
    const only = artists.length === 1 ? await get(`/api/artists/${artists[0].id}`) : null;
    el.innerHTML = `<div class="find"><input type="search" placeholder="${T("search")}" aria-label="${T("search")}" autocomplete="off"></div><div id="found" hidden></div>
      <div id="all">${only ? artistHtml(only, true) : artists.length ? `${header(T("artists"), { actions: `<button class="btn small" data-a="add-artist">${ICON.plus}${T("a_artist")}</button>` })}
        <div class="rows">${artists.map((a) => `<button class="line" data-a="artist" data-id="${a.id}">${thumb("artist", a)}<span class="grow"><span class="name" dir="auto">${esc(a.name)}</span>
          <span class="hint">${app.plural(a.album_count, "album")}</span></span><span class="go">${ICON.chevron}</span></button>`).join("")}</div>`
        : `<div class="empty"><p>${T("a_start_artist")}</p><button class="btn" data-a="add-artist">${T("add_artist")}</button></div>`}</div>`;
    const [input, found, all] = [el.querySelector("input"), el.querySelector("#found"), el.querySelector("#all")];
    let timer;
    let latest = 0;
    input.oninput = () => {
      clearTimeout(timer);
      timer = setTimeout(async () => {
        const q = input.value.trim();
        const mine = ++latest;
        found.hidden = q.length < 2; all.hidden = q.length >= 2;
        if (q.length < 2) return;
        try {
          const r = await api(`/api/search?q=${encodeURIComponent(q)}`);
          if (mine !== latest) return;
          const line = (a, id, title, hint) => `<button class="line" data-a="${a}" data-id="${id}"><span class="grow"><span class="name" dir="auto">${esc(title)}</span>${hint ? `<span class="hint" dir="auto">${esc(hint)}</span>` : ""}</span><span class="go">${ICON.chevron}</span></button>`;
          const group = (title, rows) => (rows.length ? `<h2>${title}</h2><div class="rows">${rows.join("")}</div>` : "");
          found.innerHTML = group(T("songs"), r.songs.map((s) => line("album", s.album_id, s.title, s.album_title)))
            + group(T("albums"), r.albums.map((a) => line("album", a.id, a.title, a.artist_name)))
            + group(T("artists"), r.artists.map((a) => line("artist", a.id, a.name))) || `<div class="empty">${T("nothing_found", { q: esc(q) })}</div>`;
        } catch (e) { failure(e); }
      }, 300);
    };
    on(el, { ...artistActions(only), artist: (b) => go("artist", { id: +b.dataset.id }), "add-artist": () => artistSheet() });
  }

  const artistHtml = (a, root) => `${header(esc(a.name), { sub: app.plural(a.albums.length, "album"),
    actions: `${root ? round("add-artist", "plus", T("add_artist")) : ""}${round("artist-menu", "more", T("a_options"))}` })}
    ${a.bio ? `<p class="bio" dir="auto">${esc(a.bio)}</p>` : ""}
    <button class="btn block" data-a="add-album">${ICON.plus}${T("a_new_album")}</button>
    ${a.albums.length ? `<div class="rows">${a.albums.map((al) => albumLine(al)).join("")}</div>` : `<div class="empty">${T("a_no_albums")}</div>`}`;

  const artistActions = (a) => ({
    back,
    album: (b) => go("album", { id: +b.dataset.id }),
    "add-album": () => albumSheet(null, a.id),
    "artist-menu": () => sheet({ title: a.name, html: `<div class="menu">${menuItem("edit", T("a_edit_details"))}${app.state.botUsername ? menuItem("share", T("a_share")) : ""}${menuItem("remove", T("delete_artist"), "danger")}</div>`,
      acts: {
        edit: (x, d) => { d.close(); artistSheet(a); },
        share: (x, d) => { d.close(); app.share("artist", a.id, a.name); },
        remove: async (x, d) => {
          if (!(await confirmBox(T("confirm_delete_artist", { name: a.name })))) return;
          await change(`/api/admin/artists/${a.id}`, "DELETE");
          d.close(); toast(T("deleted")); trails.music.length = 1; render();
        },
      } }),
  });

  async function artist(el, { id }) {
    const a = await get(`/api/artists/${id}`);
    el.innerHTML = artistHtml(a, false);
    on(el, artistActions(a));
  }

  async function artistSheet(a) {
    const r = await sheet({ title: a ? T("a_edit_details") : T("add_artist"), ok: a ? T("save") : T("add_artist"), setup: photoPreview,
      html: `${photoField("artist", { ...a, cover_url: a?.cover_url }, T(a?.cover_url ? "a_change_photo" : "a_add_photo"))}
        ${field(T("name"), `<input name="name" required maxlength="200" dir="auto" value="${esc(a?.name ?? "")}">`)}
        ${field(T("bio_opt"), `<textarea name="bio" rows="3" dir="auto">${esc(a?.bio ?? "")}</textarea>`)}`,
      submit: (fd) => change(`/api/admin/artists${a ? `/${a.id}` : ""}`, a ? "PATCH" : "POST", withoutEmptyPhoto(fd)) });
    if (!r) return;
    notify("success"); toast(T(a ? "saved" : "artist_added"));
    if (a) render(); else go("artist", { id: r.id });
  }

  async function albumSheet(al, artistId) {
    const artists = await get("/api/artists");
    const r = await sheet({ title: al ? T("a_edit_details") : T("a_new_album"), ok: al ? T("save") : T("create_album"), setup: photoPreview,
      html: `${photoField("album", al, T(al?.cover_url ? "a_change_cover" : "a_add_cover"))}
        ${field(T("album_title"), `<input name="title" required maxlength="200" dir="auto" value="${esc(al?.title ?? "")}">`)}
        ${field(T("year_opt"), `<input name="year" type="number" inputmode="numeric" min="1900" max="2100" value="${al?.year ?? ""}">`)}
        ${artists.length > 1 ? field(T("artist"), `<select name="artist_id">${artists.map((a) => `<option value="${a.id}" ${a.id === (al?.artist_id ?? artistId) ? "selected" : ""}>${esc(a.name)}</option>`).join("")}</select>`)
          : `<input type="hidden" name="artist_id" value="${al?.artist_id ?? artistId}">`}`,
      submit: (fd) => change(`/api/admin/albums${al ? `/${al.id}` : ""}`, al ? "PATCH" : "POST", withoutEmptyPhoto(fd)) });
    if (!r) return;
    notify("success"); toast(T(al ? "saved" : "a_album_created"));
    if (al) render(); else go("album", { id: r.id });
  }

  /** Choose an album: for moving songs, or for the button under a broadcast. */
  async function pickAlbum(title, { artistId, except } = {}) {
    const artists = (await get("/api/artists")).filter((a) => a.album_count);
    if (!artists.length) { toast(T("a_no_other_album")); return null; }
    let current = artists.find((a) => a.id === artistId) ?? artists[0];
    let albums = [];
    const fill = async (d) => {
      albums = (await get(`/api/artists/${current.id}`)).albums.filter((x) => x.id !== except);
      d.querySelector("#albums").innerHTML = albums.length ? `<div class="rows">${albums.map((x) => albumLine(x, "pick")).join("")}</div>` : `<div class="empty">${T("a_no_other_album")}</div>`;
    };
    return sheet({ title, html: `${artists.length > 1 ? `<select aria-label="${T("artist")}">${artists.map((a) => `<option value="${a.id}" ${a === current ? "selected" : ""}>${esc(a.name)}</option>`).join("")}</select>` : ""}<div id="albums"></div>`,
      setup: (d) => {
        const select = d.querySelector("select");
        if (select) select.onchange = () => { current = artists.find((a) => a.id === +select.value); fill(d).catch(failure); };
        fill(d).catch(failure);
      },
      acts: { pick: (x, d) => d.close(albums.find((a) => a.id === +x.dataset.id)) } });
  }

  // ---- one album -----------------------------------------------------------------------
  async function album(el, { id }) {
    const albumPath = app.state.canManage ? `/api/admin/albums/${id}` : `/api/albums/${id}`;
    const al = await get(albumPath);
    let songs = al.songs;
    let selecting = false;
    const selected = new Set();
    const hint = (s) => [app.fmtDur(s.duration), s.video ? T("a_has_video") : "", s.downloads === undefined ? "" : T("a_times", { n: s.downloads })].filter(Boolean).join(T("a_comma"));

    el.innerHTML = `${header(esc(al.title), { sub: `<bdi>${esc(al.artist_name)}</bdi>${al.year ? T("a_comma") + al.year : ""}`, actions: round("menu", "more", T("a_options")) })}
      <div class="album-top"><label class="cover-pick">${al.cover_url ? app.cover("album", al) : `<span class="cover blank">${ICON.image}</span>`}<span>${T(al.cover_url ? "a_change_cover" : "a_add_cover")}</span>
        <input type="file" accept="image/*" id="cover"></label>
        <div class="album-act"><label class="btn block">${ICON.plus}${T("a_upload_songs")}<input type="file" id="files" accept="audio/*,.flac,.m4a,.opus" multiple></label>
          <button class="btn ghost block" data-a="edit">${T("a_edit_details")}</button></div></div>
      <div id="uploads"></div>
      <div class="with-seg" id="list-head"></div>
      <div class="rows songs" id="songs"></div>`;
    const list = el.querySelector("#songs");

    function draw() {
      el.classList.toggle("selecting", selecting);
      document.documentElement.classList.toggle("adm-selecting", selecting);
      el.querySelector("#list-head").innerHTML = songs.length ? `<h2>${selecting ? T("a_selected", { n: selected.size }) : app.plural(songs.length, "song")}</h2>
        ${selecting ? `<button class="text-btn" data-a="all">${T(selected.size === songs.length ? "clear_selection" : "select_all")}</button><button class="text-btn" data-a="done">${T("a_done")}</button>`
          : `<button class="text-btn" data-a="select">${T("select")}</button>`}` : "";
      list.innerHTML = songs.map((s, i) => `<div class="song" data-id="${s.id}">
        <button class="line" data-a="song" ${selecting ? `aria-pressed="${selected.has(s.id)}"` : ""}>${selecting ? `<span class="tick">${ICON.check}</span>` : `<span class="rank">${num(s.track_no)}</span>`}
          <span class="grow"><span class="name" dir="auto">${esc(s.title)}</span><span class="hint">${hint(s)}</span></span></button>
        ${selecting ? "" : `<button class="grip" data-i="${i}" aria-label="${esc(T("a_move_song", { title: s.title }))}">${ICON.grip}</button>`}</div>`).join("");
      if (!songs.length && !uploads.some((u) => u.album.id === id)) list.innerHTML = `<div class="empty">${T("a_no_songs")}</div>`;
      let bar = document.querySelector(".adm-bar");
      if (!selecting) return bar?.remove();
      if (!bar) {
        bar = document.createElement("div");
        bar.className = "adm-bar";
        document.body.append(bar);
        on(bar, { move: () => moveSelected(songs.filter((s) => selected.has(s.id)).map((s) => s.id)), remove: () => removeSongs(songs.filter((s) => selected.has(s.id))) });
      }
      bar.innerHTML = `<button class="btn ghost" data-a="move" ${selected.size ? "" : "disabled"}>${T("a_move")}</button><button class="btn danger" data-a="remove" ${selected.size ? "" : "disabled"}>${T("a_delete")}</button>`;
    }
    leave = () => { document.querySelector(".adm-bar")?.remove(); document.documentElement.classList.remove("adm-selecting"); };

    /** Show the new order at once and save it; ``undo`` is what to go back to. */
    let saving = Promise.resolve();
    function reorder(next, offerUndo = true) {
      const before = songs;
      songs = next.map((s, i) => ({ ...s, track_no: i + 1 }));
      draw();
      saving = saving.then(() => change(`/api/admin/albums/${id}/order`, "PUT", { song_ids: songs.map((s) => s.id) })).then(
        () => { if (offerUndo) toast(T("a_order_saved"), { label: T("a_undo"), run: () => reorder(before, false) }); else toast(T("saved")); },
        (e) => { failure(e); if (el.isConnected && !e.session) { cache.clear(); render(); } });
      return saving;
    }
    const moveTo = (from, to) => { const next = [...songs]; next.splice(to, 0, ...next.splice(from, 1)); return next; };

    async function moveSelected(ids) {
      const target = await pickAlbum(T("a_move_to"), { artistId: al.artist_id, except: id });
      if (!target) return;
      const { moved } = await change("/api/admin/songs/move", "POST", { song_ids: ids, album_id: target.id });
      notify("success"); toast(T("a_moved", { n: moved, album: target.title })); render();
    }
    async function removeSongs(which) {
      const question = which.length === 1 ? T("a_confirm_delete_song", { title: which[0].title }) : T("a_confirm_delete_songs", { n: which.length });
      if (!(await confirmBox(question))) return false;
      await change("/api/admin/songs/delete", "POST", { song_ids: which.map((s) => s.id) });
      toast(T("deleted")); render();
      return true;
    }

    function songSheet(s) {
      const at = songs.findIndex((x) => x.id === s.id);
      const videos = s.video !== undefined; // the server version has none
      return sheet({ title: s.title, ok: T("save"),
        html: `${s.downloads === undefined ? "" : `<p class="hint">${[app.fmtDur(s.duration), T("a_sent_times", { n: s.downloads })].filter(Boolean).join(T("a_comma"))}</p>`}
          ${field(T("title"), `<input name="title" required maxlength="200" dir="auto" value="${esc(s.title)}">`)}
          ${field(T("a_position", { n: songs.length }), `<input name="position" type="number" inputmode="numeric" min="1" max="${songs.length}" required value="${at + 1}">`)}
          ${videos ? field(T("a_video_link"), `<input name="video_url" inputmode="url" dir="ltr" autocomplete="off" autocapitalize="off" placeholder="https://youtu.be/…" value="${esc(s.video?.url ?? "")}">`) : ""}`,
        after: `${videos ? `<div class="menu">${menuItem("video-ask", T(s.video?.file ? "a_video_replace" : "a_video_add"))}${s.video?.file ? menuItem("video-remove", T("a_video_remove"), "danger") : ""}</div>` : ""}
          <div class="menu">${s.play_url ? menuItem("play", T("play")) : ""}${menuItem("send", T("a_send_me"))}${app.state.botUsername ? menuItem("share", T("a_share")) : ""}
            ${menuItem("move", T("a_move_album"))}${menuItem("remove", T("a_delete_song"), "danger")}</div>`,
        acts: {
          play: (x, d) => { d.close(); Player.tap(songs.map((y) => ({ ...y, artist: al.artist_name, album: al.title, cover: al.cover_url })), s.id); },
          send: async (x, d) => { x.disabled = true; try { await api("/api/send", { method: "POST", body: { song_ids: [s.id] } }); } finally { x.disabled = false; } d.close(); toast(T("sent", { n: 1 })); },
          share: (x, d) => { d.close(); app.share("song", s.id, `🎵 ${s.title} – ${al.artist_name}`); },
          // The file goes through the chat: Telegram allows far bigger files there than an app may upload.
          "video-ask": async (x, d) => {
            await change(`/api/admin/songs/${s.id}/video/ask`, "POST");
            d.close();
            if (await confirmBox(T("a_video_asked"))) tg?.close?.();
          },
          "video-remove": async (x, d) => {
            if (!(await confirmBox(T("a_confirm_video_remove")))) return;
            await change(`/api/admin/songs/${s.id}/video`, "DELETE");
            d.close(); toast(T("deleted")); top().y = window.scrollY; render();
          },
          move: (x, d) => { d.close(); moveSelected([s.id]).catch(failure); },
          remove: async (x, d) => { if (await removeSongs([s])) d.close(); },
        },
        submit: async (fd) => {
          const edits = {};
          const title = fd.get("title").trim();
          const link = (fd.get("video_url") ?? "").trim();
          if (title !== s.title) edits.title = title;
          if (videos && link !== (s.video?.url ?? "")) edits.video_url = link;
          if (Object.keys(edits).length) {
            await change(`/api/admin/songs/${s.id}`, "PATCH", edits);
            songs = (await get(albumPath)).songs;
          }
          const to = +fd.get("position") - 1;
          if (to !== at) reorder(moveTo(at, to)); else { draw(); toast(T("saved")); }
        } });
    }

    on(el, {
      back, edit: () => albumSheet(al), select: () => { selecting = true; draw(); }, done: () => { selecting = false; selected.clear(); draw(); },
      all: () => { if (selected.size === songs.length) selected.clear(); else songs.forEach((s) => selected.add(s.id)); draw(); },
      song: (b) => {
        const sid = +b.parentElement.dataset.id;
        haptic();
        if (!selecting) return songSheet(songs.find((s) => s.id === sid));
        if (!selected.delete(sid)) selected.add(sid);
        draw();
      },
      menu: () => sheet({ title: al.title, html: `<div class="menu">${menuItem("open", T("a_view_listener"))}${app.state.botUsername ? menuItem("share", T("a_share")) : ""}
          ${songs.length > 1 ? menuItem("sort", T("a_sort_title")) : ""}${app.state.canPlay && songs.length ? menuItem("large", T("a_large")) : ""}${menuItem("remove", T("delete_album"), "danger")}</div>`,
        acts: {
          open: (x, d) => { d.close(); app.openInLibrary(id); },
          share: (x, d) => { d.close(); app.share("album", id, `💿 ${al.title} – ${al.artist_name}`); },
          sort: (x, d) => { d.close(); reorder([...songs].sort((a, b) => a.title.localeCompare(b.title, undefined, { numeric: true }))); },
          large: (x, d) => { d.close(); addLargeSongs(songs); },
          remove: async (x, d) => {
            if (!(await confirmBox(T("confirm_delete_album", { title: al.title })))) return;
            await change(`/api/admin/albums/${id}`, "DELETE");
            for (let i = uploads.length; i--;) if (uploads[i].album.id === id && uploads[i].status !== "up") uploads.splice(i, 1);
            d.close(); toast(T("album_deleted")); back();
          },
        } }),
    });
    el.querySelector("#cover").onchange = async (e) => {
      if (!e.target.files[0]) return;
      const fd = new FormData(); fd.append("photo", e.target.files[0]);
      el.querySelector(".cover-pick").classList.add("busy");
      try { await change(`/api/admin/albums/${id}`, "PATCH", fd); notify("success"); toast(T("a_cover_saved")); } catch (err) { failure(err); }
      if (el.isConnected) render();
    };
    el.querySelector("#files").onchange = (e) => { addUploads(al, e.target.files); e.target.value = ""; };
    // On a computer, files can also be dropped on the page.
    el.ondragover = (e) => e.preventDefault();
    el.ondrop = (e) => { e.preventDefault(); addUploads(al, e.dataTransfer.files); };
    sortable(list, () => songs.length, (from, to) => reorder(moveTo(from, to)));
    draw();
    drawUploads();
  }

  /** Drag a row by its handle, or move it with the arrow keys. ``drop(from, to)`` applies the move. */
  function sortable(list, count, drop) {
    list.addEventListener("pointerdown", (e) => {
      const grip = e.target.closest(".grip");
      if (!grip || e.button) return;
      e.preventDefault();
      const rows = [...list.children];
      const row = grip.closest(".song");
      const from = rows.indexOf(row);
      const height = row.offsetHeight;
      const startY = e.clientY + window.scrollY;
      let [y, to, frame] = [e.clientY, from, 0];
      const move = () => {
        const shift = y + window.scrollY - startY;
        const next = Math.max(0, Math.min(count() - 1, from + Math.round(shift / height)));
        if (next !== to) { to = next; tg?.HapticFeedback?.selectionChanged?.(); }
        rows.forEach((r, i) => {
          const by = i === from ? Math.max(-from * height, Math.min((count() - 1 - from) * height, shift)) : i > from && i <= to ? -height : i < from && i >= to ? height : 0;
          r.style.transform = by ? `translateY(${by}px)` : "";
        });
      };
      // Near the top or bottom of the screen the page scrolls along.
      const scroll = () => {
        const edge = 110;
        const speed = y < edge ? y - edge : y > innerHeight - edge ? y - innerHeight + edge : 0;
        if (speed) { window.scrollBy(0, speed / 7); move(); }
        frame = requestAnimationFrame(scroll);
      };
      const end = (ev) => {
        cancelAnimationFrame(frame);
        grip.removeEventListener("pointermove", track);
        row.classList.remove("dragging"); list.classList.remove("sorting");
        rows.forEach((r) => (r.style.transform = ""));
        if (ev.type === "pointerup" && to !== from) drop(from, to);
      };
      const track = (ev) => { y = ev.clientY; move(); };
      grip.setPointerCapture(e.pointerId);
      row.classList.add("dragging"); list.classList.add("sorting");
      haptic("medium");
      frame = requestAnimationFrame(scroll);
      grip.addEventListener("pointermove", track);
      grip.addEventListener("pointerup", end, { once: true });
      grip.addEventListener("pointercancel", end, { once: true });
    });
    list.addEventListener("keydown", (e) => {
      const grip = e.target.closest(".grip");
      const step = { ArrowUp: -1, ArrowDown: 1 }[e.key];
      if (!grip || !step) return;
      e.preventDefault();
      const [from, to] = [+grip.dataset.i, +grip.dataset.i + step];
      if (to < 0 || to >= count()) return;
      drop(from, to);
      list.querySelector(`.grip[data-i="${to}"]`)?.focus();
    });
  }

  function openAlbum(id) {
    top().y = window.scrollY;
    section = "music";
    trails.music.length = 1;
    trails.music.push({ name: "album", params: { id } });
    cache.clear();
    render();
  }

  // ---- uploads -------------------------------------------------------------------------
  // The queue lives outside the screens, so uploads go on while the admin does something else in the app.
  // status: new (title can still be changed) → wait → up → gone from the list, or failed
  const uploads = [];
  let nextUpload = 1;
  let pumping = false;
  const BIG = 20 * 1024 * 1024; // Telegram doesn't let bots download more, so bigger songs are also stored in pieces
  const PIECE = 19 * 1024 * 1024;
  const MAX_FILE = 50 * 1024 * 1024;
  const mb = (n) => T("a_mb", { n: (n / 1048576).toLocaleString(locale(), { maximumFractionDigits: 1 }) });

  /** "02 - The Band - Song_name.flac" → "Song name" */
  function songTitle(name, artistName) {
    let t = name.replace(/\.[a-z0-9]{2,4}$/i, "").replace(/_/g, " ").trim();
    t = t.replace(/^\d{1,3}\s*[-.)]+\s*(?=\S)/, "").replace(/^0\d\s+(?=\S)/, "");
    if (t.toLowerCase().startsWith(`${artistName.toLowerCase()} - `)) t = t.slice(artistName.length + 3).trim();
    return t || name;
  }

  function addUploads(al, files) {
    const audio = [...files].filter((f) => f.type.startsWith("audio/") || /\.(mp3|m4a|flac|ogg|opus|wav|aac)$/i.test(f.name))
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    if (!audio.length) return files.length && toast(T("a_not_audio"));
    for (const file of audio) {
      const tooBig = file.size > MAX_FILE;
      uploads.push({ id: nextUpload++, album: { id: al.id, title: al.title }, file, title: songTitle(file.name, al.artist_name), done: 0,
        status: tooBig ? "failed" : "new", error: tooBig ? T("a_too_big") : "", final: tooBig });
    }
    drawUploads();
    body.querySelector("#uploads")?.scrollIntoView({ block: "nearest" });
  }

  function drawUploads() {
    const box = section === "music" && top().name === "album" ? body?.querySelector("#uploads") : null;
    if (!box) return;
    const mine = uploads.filter((u) => u.album.id === top().params.id);
    if (!mine.length) { box.innerHTML = ""; return; }
    const ready = mine.filter((u) => u.status === "new").length;
    const busy = mine.filter((u) => u.status === "wait" || u.status === "up").length;
    box.innerHTML = `<div class="with-seg"><h2>${busy ? T("a_uploading", { n: busy }) : ready ? T("a_check_titles") : T("a_upload_failed")}</h2></div>
      <div class="rows">${mine.map((u) => `<div class="line upload ${u.status}" data-id="${u.id}"><span class="grow">
        ${u.status === "new" ? `<input value="${esc(u.title)}" maxlength="200" dir="auto" aria-label="${T("title")}">` : `<span class="name" dir="auto">${esc(u.title)}</span>`}
        <span class="hint">${uploadNote(u)}</span><span class="meter" ${u.status === "up" ? "" : "hidden"}><i style="width:${u.done * 100}%"></i></span></span>
        ${u.status === "failed" && !u.final ? `<button class="text-btn" data-a="retry-upload">${T("a_retry")}</button>` : ""}
        ${u.status === "up" ? "" : round("drop-upload", "close", T("a_remove_file", { title: u.title }))}</div>`).join("")}</div>
      ${ready ? `<button class="btn block" data-a="start-uploads">${T("a_start_upload", { n: ready })}</button>` : busy ? `<p class="hint">${T("a_keep_open")}</p>` : ""}`;
    if (box.dataset.ready) return;
    box.dataset.ready = "1";
    const one = (b) => uploads.find((u) => u.id === +b.closest(".upload").dataset.id);
    box.addEventListener("input", (e) => { one(e.target).title = e.target.value; });
    on(box, {
      "start-uploads": () => { for (const u of uploads) if (u.album.id === top().params.id && u.status === "new") { u.status = "wait"; u.title = u.title.trim() || u.file.name; } pump(); },
      "retry-upload": (b) => { Object.assign(one(b), { status: "wait", error: "", done: 0 }); pump(); },
      "drop-upload": (b) => { uploads.splice(uploads.indexOf(one(b)), 1); drawUploads(); drawNav(); },
    });
  }
  const uploadNote = (u) => (u.status === "failed" ? `<span class="problem">${esc(u.error)}</span>` : u.status === "wait" ? T("a_waiting")
    : u.status === "up" ? (u.done >= 1 ? T("a_storing") : `${Math.floor(u.done * 100)}%`) : mb(u.file.size));

  function progress(u, done) {
    u.done = done;
    const row = body?.querySelector(`.upload[data-id="${u.id}"]`);
    if (!row) return;
    row.querySelector(".meter i").style.width = `${done * 100}%`;
    row.querySelector(".hint").innerHTML = uploadNote(u);
  }

  /** Like api(), but reports how much was sent, which fetch() can't. */
  function post(path, fd, sent) {
    return new Promise((resolve, reject) => {
      const x = new XMLHttpRequest();
      x.open("POST", path);
      x.setRequestHeader("X-Telegram-Init-Data", tg?.initData || "");
      x.upload.onprogress = (e) => e.lengthComputable && sent(e.loaded / e.total);
      x.onerror = () => reject(new Error(T("a_connection")));
      x.onload = () => {
        let data = {};
        try { data = JSON.parse(x.responseText); } catch (e) { /* an error page */ }
        if (x.status >= 200 && x.status < 300) resolve(data);
        else reject(Object.assign(new Error(data.error || T("request_failed", { status: x.status })), { session: x.status === 401 }));
      };
      x.send(fd);
    });
  }

  async function uploadPieces(songId, file, sent = () => {}) {
    const parts = [];
    for (let at = 0; at < file.size; at += PIECE) {
      const fd = new FormData();
      fd.append("file", file.slice(at, at + PIECE), `${songId}-${parts.length + 1}.bin`);
      parts.push((await post("/api/admin/pieces", fd, (p) => sent((at + p * Math.min(PIECE, file.size - at)) / file.size))).part);
    }
    await api(`/api/admin/songs/${songId}/pieces`, { method: "PUT", body: { ext: file.name.split(".").pop(), parts } });
  }

  async function pump() {
    if (pumping) return drawUploads();
    pumping = true;
    tg?.enableClosingConfirmation?.();
    const touched = new Set();
    let ok = 0;
    for (let u; (u = uploads.find((x) => x.status === "wait"));) {
      u.status = "up";
      drawUploads(); drawNav();
      const pieces = app.state.canPlay && u.file.size > BIG; // sent twice, so each round is half of the bar
      try {
        const fd = new FormData();
        fd.append("album_id", u.album.id); fd.append("title", u.title); fd.append("file", u.file, u.file.name);
        // Also in the address: the Cloudflare version streams the body to Telegram without reading it.
        const qs = new URLSearchParams({ album_id: u.album.id, filename: u.file.name, title: u.title });
        const r = await post(`/api/admin/songs?${qs}`, fd, (p) => progress(u, pieces ? p / 2 : p));
        ok++;
        touched.add(u.album.id);
        uploads.splice(uploads.indexOf(u), 1, ...(pieces ? [u] : []));
        if (pieces) {
          try { await uploadPieces(r.id, u.file, (p) => progress(u, 0.5 + p / 2)); uploads.splice(uploads.indexOf(u), 1); }
          catch (e) { Object.assign(u, { status: "failed", final: true, error: T("a_large_failed") }); } // the song itself is there
        }
      } catch (e) {
        Object.assign(u, { status: "failed", error: e.session ? T("reopen") : e.message });
        if (e.session) for (const x of uploads) if (x.status === "wait") Object.assign(x, { status: "failed", error: T("reopen") });
      }
    }
    pumping = false;
    tg?.disableClosingConfirmation?.();
    cache.clear();
    drawNav();
    const failed = uploads.some((u) => u.status === "failed");
    notify(failed ? "error" : "success");
    if (ok) toast(T("a_uploaded", { n: ok }));
    if (app.state.tab === "admin" && section === "music" && top().name === "album" && touched.has(top().params.id) && !openSheet
      && !uploads.some((u) => u.status === "new")) { top().y = window.scrollY; render(); } else drawUploads();
  }

  // "02 - Song name.flac" and "Song name" are the same song.
  const plainName = (s) => s.normalize("NFKC").toLowerCase().replace(/\.[a-z0-9]{2,4}$/, "").replace(/^\d+\s*[-._)]*\s*/, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim();

  /** Pick the original files of songs over 20 MB, check which is which, and store them in pieces. */
  function addLargeSongs(songs) {
    const input = document.createElement("input");
    input.type = "file"; input.multiple = true; input.accept = "audio/*,.flac";
    input.onchange = async () => {
      const files = [...input.files].filter((f) => f.size > BIG).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
      if (!files.length) return toast(T("large_none"));
      const match = (f) => { const same = songs.filter((s) => plainName(s.title) === plainName(f.name)); return same.length === 1 ? same[0].id : ""; };
      const jobs = await sheet({ title: T("a_large"), ok: T("upload"),
        html: `<p class="hint">${T("large_help")}</p>${files.map((f, i) => { const m = match(f); return field(esc(f.name), `<select name="f${i}"><option value="">${T("large_skip")}</option>${songs.map((s) =>
          `<option value="${s.id}" ${s.id === m ? "selected" : ""}>${s.track_no}. ${esc(s.title)}</option>`).join("")}</select>`); }).join("")}`,
        submit: (fd) => files.map((file, i) => ({ file, id: +fd.get(`f${i}`) })).filter((j) => j.id) });
      if (!jobs?.length) return;
      const failed = [];
      tg?.enableClosingConfirmation?.();
      for (const [i, { file, id }] of jobs.entries()) {
        toast(T("large_progress", { i: i + 1, n: jobs.length, name: file.name }), true);
        try { await uploadPieces(id, file); } catch (e) { failed.push(`${file.name}: ${e.message}`); if (e.session) break; }
      }
      tg?.disableClosingConfirmation?.();
      notify(failed.length ? "error" : "success");
      toast([T("large_done", { ok: jobs.length - failed.length, n: jobs.length }), ...failed].join("\n"));
    };
    input.click();
  }

  // ---- people --------------------------------------------------------------------------
  const find = { q: "", filter: "all", sort: "recent" };
  const FILTERS = ["all", "new", "active", "donors", "blocked", "unreachable"];

  async function people(el) {
    const filters = app.state.canManage ? FILTERS : ["all", "blocked"];
    el.innerHTML = `<div class="find"><input type="search" placeholder="${T("user_search")}" aria-label="${T("user_search")}" value="${esc(find.q)}" autocomplete="off">
        <select aria-label="${T("a_sort")}"><option value="recent">${T("a_sort_recent")}</option><option value="songs" ${find.sort === "songs" ? "selected" : ""}>${T("a_sort_songs")}</option></select></div>
      <div class="chips" role="group">${filters.map((f) => `<button data-a="filter" data-v="${f}" aria-pressed="${f === find.filter}">${T(`a_f_${f}`)}</button>`).join("")}</div><div id="list"></div>`;
    if (app.state.canManage) el.insertAdjacentHTML("afterbegin", growthLine());
    const list = el.querySelector("#list");
    let latest = 0; // answers to older searches are ignored
    async function load(offset = 0) {
      const mine = ++latest;
      const r = await get(`/api/admin/users?${new URLSearchParams({ ...find, offset })}`);
      if (mine !== latest) return;
      list.querySelector(".more")?.remove();
      if (!offset) list.innerHTML = r.users.length ? '<div class="rows"></div>' : `<div class="empty">${T("no_users_found")}</div>`;
      list.querySelector(".rows")?.insertAdjacentHTML("beforeend", r.users.map((u) => `<button class="line" data-a="person" data-id="${u.id}">
        <span class="face">${esc([...personName(u)][0].toUpperCase())}</span><span class="grow"><span class="name" dir="auto">${esc(personName(u))}</span>
        <span class="hint">${u.username ? `<bdi>@${esc(u.username)}</bdi>${T("a_comma")}` : ""}${find.sort === "songs" ? app.plural(u.downloads, "song") : T("a_seen", { t: ago(utc(u.last_seen)) })}</span></span>
        ${u.blocked ? `<span class="tag danger">${T("badge_blocked")}</span>` : u.unreachable ? `<span class="tag">${T("badge_unreachable")}</span>` : ""}</button>`).join(""));
      if (r.next) list.insertAdjacentHTML("beforeend", `<button class="btn ghost block more" data-a="more" data-at="${r.next}">${T("show_more")}</button>`);
    }
    let timer;
    el.querySelector("input").oninput = (e) => { find.q = e.target.value.trim(); clearTimeout(timer); timer = setTimeout(() => load().catch(failure), 300); };
    el.querySelector("select").onchange = (e) => { find.sort = e.target.value; load().catch(failure); };
    on(el, {
      filter: (b) => { find.filter = b.dataset.v; press(b); haptic(); return load(); },
      growth: () => go("growth"),
      person: (b) => go("person", { id: +b.dataset.id }),
      more: (b) => { b.disabled = true; return load(+b.dataset.at); },
    });
    el.querySelector('.chips [aria-pressed="true"]').scrollIntoView({ block: "nearest", inline: "center" });
    await load();
  }

  const originLines = (o) => (!o ? "" : `${o.campaign ? `<button type="button" class="line" data-a="campaign" data-id="${o.campaign_id}"><dt class="grow">${T("a_came_from")}</dt><dd dir="auto">${esc(o.campaign)}</dd><span class="go">${ICON.chevron}</span></button>` : ""}
    ${o.referrer_id ? `<button type="button" class="line" data-a="person" data-id="${o.referrer_id}"><dt class="grow">${T("a_invited_by")}</dt><dd dir="auto">${esc(personName({ ...o, id: o.referrer_id }))}</dd><span class="go">${ICON.chevron}</span></button>` : ""}
    <div class="line"><dt class="grow">${T("a_invited_people")}</dt><dd>${num(o.invited)}</dd></div>`);

  async function person(el, { id }) {
    const u = await get(`/api/admin/users/${id}`);
    const name = personName(u);
    const status = u.is_admin ? "status_admin" : u.blocked ? "status_blocked" : u.unreachable ? "status_unreachable" : "";
    el.innerHTML = `${header(esc(name), { sub: u.username ? `<a href="https://t.me/${encodeURIComponent(u.username)}" data-a="profile"><bdi>@${esc(u.username)}</bdi></a>` : `<bdi>${u.id}</bdi>` })}
      ${status ? `<p class="note">${T(status)}</p>` : ""}
      <section class="facts"><div class="fact"><strong>${num(u.downloads)}</strong><span>${T("songs_received")}</span></div>
        ${u.stars === undefined ? "" : `<div class="fact"><strong>${num(u.stars)}</strong><span>${T("a_stars")}</span></div>`}
        <div class="fact"><strong>${esc(ago(utc(u.last_seen)))}</strong><span>${T("last_seen_on")}</span></div></section>
      <h2>${T("a_write")}</h2><form class="panel"><textarea name="text" rows="3" maxlength="4000" dir="auto" required aria-label="${T("message_label")}" placeholder="${T("a_write_hint")}"></textarea>
        <button class="btn block">${T("send_message")}</button></form>
      ${u.activity?.length ? `<h2>${T("a_recent_songs")}</h2><div class="rows">${u.activity.map((a) => `<div class="line"><span class="grow"><span class="name" dir="auto">${esc(a.title ?? T("a_deleted_song"))}</span>
        <span class="hint">${a.kind === "album" ? `${app.plural(a.songs, "song")}${T("a_comma")}` : ""}${ago(utc(a.at))}</span></span></div>`).join("")}</div>` : ""}
      <h2>${T("a_details")}</h2><dl class="rows"><div class="line"><dt class="grow">${T("user_id")}</dt><dd>${u.id}</dd></div><div class="line"><dt class="grow">${T("joined_on")}</dt><dd>${date(utc(u.joined_at))}</dd></div>${originLines(u.origin)}</dl>
      ${u.is_admin ? "" : `<button class="btn block ${u.blocked ? "ghost" : "danger"}" data-a="block">${T(u.blocked ? "unblock" : "a_block")}</button>`}`;
    const form = el.querySelector("form");
    form.onsubmit = async (e) => {
      e.preventDefault();
      const button = form.querySelector("button");
      button.disabled = true;
      try { await change(`/api/admin/users/${id}/message`, "POST", { text: form.text.value }); form.reset(); notify("success"); toast(T("message_sent")); } catch (err) { failure(err); }
      button.disabled = false;
    };
    on(el, {
      back, campaign: (b) => go("campaign", { id: +b.dataset.id }), person: (b) => go("person", { id: +b.dataset.id }),
      profile: (a, e) => { if (tg?.openTelegramLink && tg.initData) { e.preventDefault(); tg.openTelegramLink(a.href); } },
      block: async (b) => {
        if (!u.blocked && !(await confirmBox(T("confirm_block", { name })))) return;
        b.disabled = true;
        try { await change(`/api/admin/users/${id}/blocked`, "PUT", { blocked: !u.blocked }); } catch (e) { b.disabled = false; throw e; }
        notify("success"); toast(T(u.blocked ? "unblocked" : "blocked")); render();
      },
    });
  }

  // ---- writing Telegram messages -----------------------------------------------------------
  const TAGS = { B: "b", STRONG: "b", I: "i", EM: "i", U: "u", INS: "u", S: "s", STRIKE: "s", DEL: "s", CODE: "code", PRE: "pre", BLOCKQUOTE: "blockquote", A: "a", "TG-SPOILER": "mark" };

  /** What Telegram makes of its HTML. Only known tags are rebuilt, so nothing in the text can run. */
  function telegramHtml(text) {
    const unknown = new Set();
    const copy = (from, to) => {
      for (const n of from.childNodes) {
        if (n.nodeType === Node.TEXT_NODE) { to.append(n.data); continue; }
        if (n.nodeType !== Node.ELEMENT_NODE) continue;
        const tag = TAGS[n.tagName] ?? (n.tagName === "SPAN" && n.className === "tg-spoiler" ? "mark" : null);
        if (!tag) { unknown.add(n.tagName.toLowerCase()); copy(n, to); continue; }
        const e = document.createElement(tag);
        copy(n, e);
        to.append(e);
      }
    };
    const out = document.createDocumentFragment();
    copy(new DOMParser().parseFromString(`<body>${text}`, "text/html").body, out);
    return { out, unknown: [...unknown] };
  }

  const TOOLS = [["b", "a_bold"], ["i", "a_italic"], ["u", "a_underline"], ["s", "a_strike"], ["tg-spoiler", "a_spoiler"], ["a", "a_link"]];
  const editorHtml = (text, attrs, label) => `<div class="editor"><div class="tools" role="toolbar" aria-label="${T("a_format")}">${TOOLS.map(([t, l]) =>
    `<button type="button" data-tag="${t}" aria-label="${T(l)}" title="${T(l)}">${t === "a" ? ICON.link : `<span class="t-${t}">${T("a_letter")}</span>`}</button>`).join("")}</div>
    <textarea rows="6" dir="auto" aria-label="${label}" ${attrs}>${esc(text)}</textarea></div>`;

  function editor(root) {
    const area = root.querySelector(".editor textarea");
    const bar = root.querySelector(".tools");
    bar.onpointerdown = (e) => e.preventDefault(); // keeps the selection and the keyboard
    const wrap = (open, close) => {
      const [a, b] = [area.selectionStart, area.selectionEnd];
      area.setRangeText(open + area.value.slice(a, b) + close, a, b, "end");
      if (a === b) area.selectionStart = area.selectionEnd = a + open.length;
      area.focus();
      area.dispatchEvent(new Event("input"));
    };
    bar.onclick = async (e) => {
      const tag = e.target.closest("[data-tag]")?.dataset.tag;
      if (!tag) return;
      if (tag !== "a") return wrap(`<${tag}>`, `</${tag}>`);
      const [a, b] = [area.selectionStart, area.selectionEnd];
      const url = await sheet({ title: T("a_link"), ok: T("a_add_link"), html: field(T("a_link_url"), '<input name="url" type="url" inputmode="url" dir="ltr" required placeholder="https://">'),
        submit: (fd) => fd.get("url") });
      if (!url) return;
      area.setSelectionRange(a, b);
      if (a === b) { area.setRangeText(T("a_link"), a, b, "select"); }
      wrap(`<a href="${esc(url)}">`, "</a>");
    };
    // dir="auto" would go by the letters of a leading tag, so an Arabic message starting with <b> would flip.
    const direction = () => { const t = area.value.replace(/<[^>]*>/g, "").match(/[a-z\u0590-\u08ff]/i); area.dir = !t ? "auto" : /[a-z]/i.test(t[0]) ? "ltr" : "rtl"; };
    area.addEventListener("input", direction);
    direction();
    return area;
  }

  /** Draw the message the way it will look in the chat. */
  function drawBubble(box, text, { photo, button } = {}) {
    const { out, unknown } = telegramHtml(text);
    const bubble = document.createElement("div");
    bubble.className = "bubble";
    if (photo) { const img = document.createElement("img"); img.src = photo; img.alt = ""; bubble.append(img); }
    const p = document.createElement("p"); p.dir = "auto";
    if (text.trim()) p.append(out); else { p.className = "hint"; p.textContent = T("a_preview_empty"); }
    if (text.trim() || !photo) bubble.append(p);
    box.replaceChildren(bubble);
    if (button) { const b = document.createElement("div"); b.className = "bubble-button"; b.dir = "auto"; b.textContent = button; box.append(b); }
    if (unknown.length) { const w = document.createElement("p"); w.className = "problem"; w.textContent = T("a_unknown_tags", { tags: unknown.map((t) => `<${t}>`).join(" ") }); box.append(w); }
  }

  // ---- placeholders ----------------------------------------------------------------------
  // The API sends the admin's own value for each placeholder. The server version has none.
  const placeholderChips = (values) => (!values ? "" : `<p class="hint after-facts">${T("a_ph_insert")}</p><div class="attach placeholders">${Object.keys(values).map((k) =>
    `<button type="button" class="chip" data-a="insert" data-k="${k}">${T(`a_ph_${k}`)}</button>`).join("")}</div>`);
  /** The text with the admin's values in it, whether there were any, and what looks like a placeholder but isn't one. */
  function fillIn(text, values) {
    let used = false;
    const unknown = new Set();
    const filled = !values ? text : text.replace(/\{(\w+)\}/g, (all, k) => {
      const key = k.toLowerCase();
      if (!Object.hasOwn(values, key)) { unknown.add(all); return all; }
      used = true;
      return esc(values[key]);
    });
    return { filled, used, unknown: [...unknown] };
  }
  function insert(area, text) {
    area.setRangeText(text, area.selectionStart, area.selectionEnd, "end");
    area.focus();
    area.dispatchEvent(new Event("input"));
  }

  // ---- broadcast -----------------------------------------------------------------------
  const DRAFT_KEY = "albumsbot_broadcast_draft";
  const stored = () => { try { return localStorage.getItem(DRAFT_KEY) ?? ""; } catch (e) { return ""; } };
  const store = (text) => { try { text ? localStorage.setItem(DRAFT_KEY, text) : localStorage.removeItem(DRAFT_KEY); } catch (e) { /* private mode */ } };
  const draft = { text: stored(), photo: null, photoUrl: null, album: null, audience: "all", messageId: null };
  let pollTimer;

  async function broadcast(el) {
    const st = await get("/api/admin/broadcast");
    const n = st.audience;
    if (!n[draft.audience]) draft.audience = "all";
    const extras = app.state.canManage;
    el.innerHTML = `<div id="status"></div>${header(T("a_new_broadcast"))}
      ${editorHtml(draft.text, 'maxlength="4000"', T("bc_message"))}
      ${placeholderChips(st.placeholders)}
      ${extras ? '<div class="attach extras"></div>' : ""}
      <h2>${T("bc_audience")}</h2>${segment("audience", ["all", "ar", "en"].map((a) => [a, `${T(`a_to_${a}`)}<small>${num(n[a])}</small>`]), draft.audience)}
      <h2>${T("a_preview")}</h2><div class="chat"></div><p class="hint" id="filled"></p>
      <div class="send"></div>
      ${st.history?.length || st.last ? `<h2>${T("a_past")}</h2><div class="rows">${(st.history?.length ? st.history : [st.last]).map(pastLine).join("")}</div>` : ""}`;
    for (const b of el.querySelectorAll('[data-a="audience"]')) b.disabled = !n[b.dataset.v];
    const area = editor(el);
    const drawAttach = () => {
      const box = el.querySelector(".extras");
      if (!box) return;
      const chip = (a, icon, label, set) => (set ? `<span class="chip"><span dir="auto">${esc(label)}</span><button type="button" data-a="no-${a}" aria-label="${T("a_remove")}">${ICON.close}</button></span>`
        : a === "photo" ? `<label class="chip">${ICON[icon]}${label}<input type="file" accept="image/*"></label>` : `<button type="button" class="chip" data-a="${a}">${ICON[icon]}${label}</button>`);
      box.innerHTML = chip("photo", "image", draft.photo ? draft.photo.name : T("a_add_picture"), draft.photo) + chip("album", "music", draft.album ? draft.album.title : T("a_add_album"), draft.album);
      const input = box.querySelector("input");
      if (input) input.onchange = () => { if (input.files[0]) { draft.photo = input.files[0]; draft.photoUrl = URL.createObjectURL(draft.photo); changed(); } };
    };
    const drawSend = () => {
      const ready = draft.messageId !== null;
      const empty = !area.value.trim() && !draft.photo;
      el.querySelector(".send").innerHTML = `${ready ? `<p class="note">${T("a_check_test")}</p><button class="btn block" data-a="send">${T("a_send_to", { n: n[draft.audience] })}</button>` : ""}
        <button class="btn block ${ready ? "ghost" : ""}" data-a="test" ${empty || !n.all ? "disabled" : ""}>${T(ready ? "a_test_again" : "a_test")}</button>
        ${ready ? "" : `<p class="hint">${n.all ? T("a_test_first") : T("a_nobody")}</p>`}`;
    };
    /** Users get a copy of the test message, so any change needs a new test. */
    const changed = () => { draft.messageId = null; drawAttach(); redraw(); };
    const redraw = () => {
      const { filled, used, unknown } = fillIn(area.value, st.placeholders);
      el.querySelector("#filled").textContent = [used ? T("a_ph_yours") : "", unknown.length ? T("a_ph_unknown", { tags: unknown.join(" ") }) : ""].filter(Boolean).join(" ");
      drawBubble(el.querySelector(".chat"), filled, { photo: draft.photoUrl, button: draft.album && `💿 ${draft.album.title}` });
      drawSend();
    };
    area.oninput = () => { draft.text = area.value; store(draft.text); draft.messageId = null; redraw(); };
    drawAttach(); redraw();
    showStatus(el, st);

    on(el, {
      insert: (b) => insert(area, `{${b.dataset.k}}`),
      "no-photo": () => { URL.revokeObjectURL(draft.photoUrl); draft.photo = draft.photoUrl = null; changed(); },
      "no-album": () => { draft.album = null; changed(); },
      album: async () => { const al = await pickAlbum(T("a_add_album")); if (al) { draft.album = al; changed(); } },
      audience: (b) => { draft.audience = b.dataset.v; press(b); haptic(); drawSend(); },
      test: async (b) => {
        b.disabled = true;
        const sent = JSON.stringify([draft.text, draft.album?.id, draft.photoUrl]);
        const fd = new FormData();
        fd.append("text", draft.text);
        if (draft.album) fd.append("album_id", draft.album.id);
        if (draft.photo) fd.append("photo", draft.photo);
        try {
          const r = await api("/api/admin/broadcast/preview", { method: "POST", body: extras ? fd : { text: draft.text } });
          if (JSON.stringify([draft.text, draft.album?.id, draft.photoUrl]) === sent) draft.messageId = r.message_id;
          notify("success"); toast(T("a_test_sent"));
        } finally { if (el.isConnected) drawSend(); }
      },
      send: async (b) => {
        if (!(await confirmBox(T("bc_confirm", { n: n[draft.audience] })))) return;
        b.disabled = true;
        try {
          await change("/api/admin/broadcast", "POST", { message_id: draft.messageId, audience: draft.audience, album_id: draft.album?.id ?? null, excerpt: plainText(draft.text).trim().slice(0, 160) });
        } catch (e) { b.disabled = false; throw e; }
        Object.assign(draft, { text: "", photo: null, photoUrl: null, album: null, messageId: null });
        store("");
        notify("success"); toast(T("bc_started")); top().y = 0; render();
      },
      stop: async (b) => {
        if (!(await confirmBox(T("bc_confirm_stop")))) return;
        b.disabled = true;
        await change("/api/admin/broadcast/stop", "POST", { id: +b.dataset.id });
      },
    });
  }

  const pastLine = (b) => `<div class="line"><span class="grow"><span class="name" dir="auto">${esc(b.excerpt || T("a_no_text"))}</span>
    <span class="hint">${dateTime(new Date(b.id))}${T("a_comma")}${T("a_reached", { sent: num(b.sent), total: num(b.total) })}</span>
    ${b.error ? `<span class="problem" dir="auto">${esc(b.error)}</span>` : ""}</span>${b.state === "done" ? "" : `<span class="tag danger">${T(`a_state_${b.state}`)}</span>`}</div>`;

  /** The running broadcast, kept up to date while this screen is open. */
  function showStatus(el, st) {
    const box = el.querySelector("#status");
    const b = st.current;
    if (!b) { box.innerHTML = ""; return; }
    const done = b.sent + b.unreachable + b.failed;
    box.innerHTML = `<div class="panel running"><strong>${T("a_sending", { done: num(done), total: num(b.total) })}</strong><span class="meter"><i style="width:${(done / Math.max(1, b.total)) * 100}%"></i></span>
      <span class="hint">${T("a_counts", { unreachable: num(b.unreachable), failed: num(b.failed) })}${st.queued ? `<br>${T("bc_queued", { n: st.queued })}` : ""}</span>
      <button class="btn danger block" data-a="stop" data-id="${b.id}">${T("a_stop")}</button></div>`;
    clearTimeout(pollTimer);
    const poll = () => { pollTimer = setTimeout(async () => {
      if (!el.isConnected) return;
      try {
        const next = await api("/api/admin/broadcast/status");
        if (!el.isConnected) return;
        if (next.current) return showStatus(el, next);
        cache.clear(); top().y = window.scrollY;
        // Redrawing would interrupt someone who is writing the next message.
        if (el.contains(document.activeElement) || openSheet) box.innerHTML = ""; else render();
      } catch (e) { if (!e.session) poll(); }
    }, 5000); };
    poll();
  }

  // ---- settings ------------------------------------------------------------------------
  let startLang = null;
  const startDrafts = {};

  async function settings(el) {
    const st = await get("/api/admin/settings");
    startLang ??= I18N.lang;
    const lang = startLang;
    const saved = st.start_messages[lang];
    el.innerHTML = `${header(T("a_nav_settings"))}<div class="with-seg"><h2>${T("a_start_message")}</h2>${segment("lang", [["ar", "العربية"], ["en", "English"]], lang)}</div>
      <p class="hint">${T("a_start_help")}</p>
      ${editorHtml(startDrafts[lang] ?? saved, `maxlength="3500"`, T("a_start_message"))}
      <button type="button" class="chip" data-a="name">${T("a_insert_name")}</button>
      <div class="chat"></div>
      <div class="pair"><button class="btn" data-a="save">${T("save")}</button><button class="btn ghost" data-a="reset">${T("reset_default")}</button></div>
      ${st.channels === undefined ? "" : `<h2>${T("a_channels")}</h2><button class="line solo" data-a="channels"><span class="grow"><span class="name">${T("a_channels_row")}</span>
        <span class="hint">${st.channels ? T("a_channels_n", { n: st.channels }) : T("a_channels_none")}</span></span><span class="go">${ICON.chevron}</span></button>`}
      <h2>${T("backups")}</h2><div class="panel"><p>${st.backup_interval_hours > 0 ? T("a_backup_on", { h: st.backup_interval_hours }) : T("a_backup_off")}</p>
        <p class="hint">${T("last_backup", { t: st.last_backup_at ? esc(dateTime(new Date(st.last_backup_at * 1000))) : T("never") })}</p>
        <button class="btn ghost block" data-a="backup">${T("a_backup_now")}</button></div>`;
    const area = editor(el);
    const [saveBtn, resetBtn] = [el.querySelector('[data-a="save"]'), el.querySelector('[data-a="reset"]')];
    const redraw = () => {
      drawBubble(el.querySelector(".chat"), area.value.replaceAll("{name}", esc(app.state.me?.first_name || "")));
      saveBtn.disabled = area.value.trim() === saved.trim();
      resetBtn.hidden = saved === st.default_start_messages[lang];
    };
    area.oninput = () => { startDrafts[lang] = area.value; redraw(); };
    redraw();
    const save = async (text) => {
      saveBtn.disabled = true;
      try {
        const r = await change("/api/admin/settings", "PUT", { lang, start_message: text });
        delete startDrafts[lang];
        notify("success"); toast(T(r.reset ? "reset_done" : "saved_preview")); top().y = window.scrollY; render();
      } catch (e) { redraw(); throw e; }
    };
    on(el, {
      lang: (b) => { startLang = b.dataset.v; top().y = window.scrollY; render(); },
      name: () => insert(area, "{name}"), channels: () => go("channels"),
      save: () => save(area.value),
      reset: async () => { if (await confirmBox(T("a_confirm_reset"))) await save(""); },
      backup: async (b) => { b.disabled = true; try { await change("/api/admin/backup", "POST"); toast(T("backup_sent")); render(); } catch (e) { b.disabled = false; throw e; } },
    });
  }

  // ---- required channels ---------------------------------------------------------------
  async function channels(el) {
    const list = (await get("/api/admin/channels")).channels;
    el.innerHTML = `${header(T("a_channels"))}<p class="hint">${T("a_channels_help")}</p>
      ${list.length ? `<div class="rows">${list.map((c) => `<div class="line"><span class="grow"><span class="name" dir="auto">${esc(c.title)}</span>
        ${c.problem ? `<span class="problem">${esc(c.problem)}</span>` : `<span class="hint"><bdi dir="ltr">${esc(c.link.replace("https://", ""))}</bdi></span>`}</span>
        <button class="text-btn danger" data-a="remove" data-id="${c.id}" aria-label="${esc(`${T("a_remove")}: ${c.title}`)}">${T("a_remove")}</button></div>`).join("")}</div>`
        : `<div class="empty">${T("a_channels_none")}</div>`}
      <button class="btn block" data-a="add">${ICON.plus}${T("a_add_channel")}</button>`;
    on(el, {
      back,
      add: async () => {
        const c = await sheet({ title: T("a_add_channel"), ok: T("a_add_channel"),
          html: `<p class="hint">${T("a_channel_admin")}</p><button type="button" class="btn ghost block" data-a="pick">${T("a_channel_pick")}</button>
            ${field(T("a_channel_name"), '<input name="channel" required maxlength="200" dir="ltr" autocapitalize="off" autocomplete="off" spellcheck="false" placeholder="@channel">')}`,
          acts: { pick: async (x, d) => {
            await change("/api/admin/channels/ask", "POST");
            d.close();
            if (await confirmBox(T("a_channel_asked"))) tg?.close?.();
          } },
          submit: (fd) => change("/api/admin/channels", "POST", { channel: fd.get("channel") }) });
        if (c) { notify("success"); toast(T("a_channel_added")); render(); }
      },
      remove: async (b) => {
        const c = list.find((x) => x.id === +b.dataset.id);
        if (!(await confirmBox(T("a_confirm_remove_channel", { title: c.title })))) return;
        await change(`/api/admin/channels/${c.id}`, "DELETE");
        toast(T("a_channel_removed")); render();
      },
    });
  }

  const SCREENS = { overview, growth, campaign, donations, music, artist, album, people, person, broadcast, settings, channels };

  window.Admin = {
    init(shared) { app = shared; ({ api, esc, toast, haptic, notify, confirmBox } = shared); },
    render,
    back,
    canBack: () => !!openSheet || trails[section].length > 1,
    openAlbum,
    /** The admin went back to the library: tidy up what sits outside the page's main part. */
    close() { leave?.(); leave = null; clearTimeout(pollTimer); top().y = window.scrollY; document.querySelector(".adm-nav")?.remove(); },
  };
})();
