/* AlbumsBot Mini App: browse artists → albums → songs, play them, pick songs/albums and have the bot send them.
   Admins also get an Admin tab, which lives in admin.js. */
(() => {
  "use strict";
  const tg = window.Telegram?.WebApp;
  const { T } = window.I18N;
  const { Player, VideoPopup, Admin } = window;
  const $ = (sel, root = document) => root.querySelector(sel);
  const view = $("#view");
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  const state = {
    me: null, isAdmin: false, canPlay: false, canMessage: false, canManage: false, botUsername: null, focusSong: null, tab: "library",
    stack: [],             // navigation history of {name, params}
    selSongs: new Set(),   // selected song ids (album view)
    selAlbums: new Set(),  // selected album ids (artist view)
    current: null,         // data of the current view
  };

  // ---- API -------------------------------------------------------------------------
  async function api(path, opts = {}) {
    const headers = { "X-Telegram-Init-Data": tg?.initData || "" };
    let body = opts.body;
    if (body && !(body instanceof FormData)) { headers["Content-Type"] = "application/json"; body = JSON.stringify(body); }
    const res = await fetch(path, { method: opts.method || "GET", headers, body });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) {
      showSessionError(data);
      throw Object.assign(new Error(data.error || T("unauthorized")), { session: true });
    }
    if (data.code === "join") { // left a required channel, or the admin added one: show what to join
      checkJoined();
      throw Object.assign(new Error(data.error), { session: true });
    }
    if (!res.ok) throw new Error(data.error || T("request_failed", { status: res.status }));
    return data;
  }

  // An expired or invalid session can't be fixed from inside the page: ask the user to reopen the app.
  function showSessionError(data) {
    setMainButton(null);
    if (!tg?.initData) return showOutsideTelegram();
    view.innerHTML = `<div class="empty">🔒 ${esc(data.error || T("reopen"))}
      ${tg?.close ? `<br><br><button class="btn" id="close-app">${T("close_app")}</button>` : ""}</div>`;
    $("#close-app")?.addEventListener("click", () => tg.close());
  }

  // Opened in a normal browser (no Telegram login data): point people to the bot instead of an error.
  async function showOutsideTelegram() {
    $("#tabs").hidden = true;
    $(".search").hidden = true;
    let bot = null;
    try { bot = (await (await fetch("/api/public/bot")).json()).bot_username; } catch (e) { /* offline */ }
    // Keep a shared item: ?song=12 → t.me/<bot>?start=song_12
    const qs = new URLSearchParams(location.search);
    const kind = ["song", "album", "artist"].find((k) => /^\d+$/.test(qs.get(k) || ""));
    const link = bot ? `https://t.me/${encodeURIComponent(bot)}${kind ? `?start=${kind}_${qs.get(kind)}` : ""}` : null;
    view.innerHTML = `<div class="landing">
      <div class="landing-icon">🎵</div>
      <h1>${T("outside_title")}</h1>
      <p class="sub">${T("outside_text")}</p>
      ${link ? `<a class="btn block" href="${esc(link)}">${T("outside_open", { bot: esc("@" + bot) })}</a>
        <p class="sub small">${T("outside_search", { bot: esc("@" + bot) })}</p>`
        : `<p class="sub">${T("outside_menu")}</p>`}
    </div>`;
  }

  // ---- Required channels -----------------------------------------------------------
  // The admin can require people to join channels first. Until then the API only answers /api/me.
  let joining = false;
  function showJoin(channels) {
    joining = true;
    setMainButton(null);
    Player.pause();
    if (VideoPopup.isOpen()) VideoPopup.close();
    tg?.BackButton?.hide();
    $("#modal").hidden = true;
    $("#tabs").hidden = true;
    $(".search").hidden = false; // only for the language button
    document.documentElement.classList.add("must-join");
    view.innerHTML = `<div class="landing">
      <div class="landing-icon">📢</div>
      <h1>${T("join_title")}</h1>
      <p class="sub">${T("join_text")}</p>
      <div class="list join-list">${channels.map((c, i) => `<div class="item"><div class="grow"><div class="name" dir="auto">${esc(c.title)}</div></div>
        <button class="btn" data-join="${i}" aria-label="${esc(T("join_channel", { title: c.title }))}">${T("join")}</button></div>`).join("")}</div>
      <button class="btn block" id="joined">${T("join_done")}</button>
    </div>`;
    view.querySelectorAll("[data-join]").forEach((b) => (b.onclick = () => { haptic(); openLink(channels[+b.dataset.join].link); }));
    $("#joined").onclick = async (e) => {
      const button = e.currentTarget;
      button.disabled = true;
      if (await checkJoined()) toast(T("join_not_yet"));
      button.disabled = false;
    };
  }
  let checking = null;
  /** Ask the bot again; resolves with true when something is still missing. Starts the app when nothing is. */
  function checkJoined() {
    checking ??= (async () => {
      try {
        const { join } = await api("/api/me");
        if (join?.length) { showJoin(join); return true; }
        if (joining) {
          joining = false;
          $("#toast").hidden = true;
          document.documentElement.classList.remove("must-join");
          notify("success");
          await boot();
        } else render();
      } catch (e) { if (!e.session) toast(e.message); }
      return false;
    })().finally(() => (checking = null));
    return checking;
  }
  // Coming back to the app: they may have joined a channel meanwhile, or left one.
  document.addEventListener("visibilitychange", async () => {
    if (document.hidden || !state.me || state.isAdmin) return;
    if (joining) return checkJoined();
    try {
      const { join } = await api("/api/me");
      if (join?.length && !joining) showJoin(join);
    } catch (e) { /* the next tap shows what's wrong */ }
  });

  // ---- UI helpers ----------------------------------------------------------------
  let toastTimer;
  /** ``opts``: true keeps the message on screen; {label, run} adds a button, such as Undo. */
  function toast(msg, opts = false) {
    const t = $("#toast"); t.textContent = msg; t.hidden = false;
    clearTimeout(toastTimer);
    if (opts.run) {
      const b = document.createElement("button");
      b.textContent = opts.label;
      b.onclick = () => { t.hidden = true; opts.run(); };
      t.append(b);
    }
    if (opts !== true) toastTimer = setTimeout(() => (t.hidden = true), opts.run ? 6000 : 2600);
  }
  const haptic = (t = "light") => tg?.HapticFeedback?.impactOccurred?.(t);
  const notify = (t) => tg?.HapticFeedback?.notificationOccurred?.(t);
  const initials = (s) => esc((s || "?").trim().slice(0, 1).toUpperCase());
  const cover = (kind, item, cls = "cover") => {
    return item.cover_url ? `<img class="${cls}" src="${esc(item.cover_url)}" alt="" loading="lazy">`
               : `<div class="${cls}">${initials(item.title || item.name)}</div>`;
  };
  const fmtDur = (s) => (s ? `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}` : "");
  const plural = (n, w) => T(`n_${w}`, { n });
  const loading = () => (view.innerHTML = `<div class="empty">${T("loading")}</div>`);

  function confirmBox(message) {
    return new Promise((resolve) => {
      if (tg?.showConfirm && tg.initData) tg.showConfirm(message, resolve);
      else resolve(window.confirm(message));
    });
  }

  // Generic modal form. fields: [{name, label, value, type}] or [{name, label, value, options: [[value, text]]}] → resolves with FormData or null.
  function modalForm(title, fields, okText = "Save", note = "") {
    return new Promise((resolve) => {
      $("#modal-title").textContent = title;
      $("#modal-ok").textContent = okText;
      $("#modal-body").innerHTML = (note ? `<p class="sub">${esc(note)}</p>` : "") + fields.map((f) => f.options ? `<label>${esc(f.label)}
        <select name="${f.name}">${f.options.map(([v, text]) => `<option value="${esc(v)}" ${v === f.value ? "selected" : ""}>${esc(text)}</option>`).join("")}</select></label>`
        : `<label>${esc(f.label)}
        <input name="${f.name}" type="${f.type || "text"}" ${f.type === "url" ? 'dir="ltr" readonly' : ""} value="${esc(f.value ?? "")}" ${f.accept ? `accept="${f.accept}"` : ""}></label>`).join("");
      const modal = $("#modal"); modal.hidden = false;
      const form = $("#modal-form");
      const done = (val) => { modal.hidden = true; form.onsubmit = null; $("#modal-cancel").onclick = null; resolve(val); };
      form.onsubmit = (e) => { e.preventDefault(); done(new FormData(form)); };
      $("#modal-cancel").onclick = () => done(null);
    });
  }

  // ---- Main button / back button ------------------------------------------------
  let mainHandler = null;
  function setMainButton(text, handler) {
    const mb = tg?.MainButton;
    if (mainHandler && mb) mb.offClick(mainHandler);
    mainHandler = null;
    const fallback = $("#fallback-main");
    if (!text) { mb?.hide(); if (fallback) fallback.remove(); return; }
    mainHandler = handler;
    if (mb && tg.initData) { mb.setText(text); mb.onClick(handler); mb.show(); return; }
    // Outside Telegram (dev mode): render an in-page button instead.
    let b = fallback;
    if (!b) { b = document.createElement("button"); b.id = "fallback-main"; b.className = "btn block";
      b.style.cssText = "position:fixed;left:12px;right:12px;bottom:12px;width:auto;z-index:6"; document.body.append(b); }
    b.textContent = text; b.onclick = handler;
  }
  function updateBackButton() {
    const show = VideoPopup.isOpen() || (state.tab === "admin" ? Admin.canBack() : state.stack.length > 1);
    if (tg?.BackButton) show ? tg.BackButton.show() : tg.BackButton.hide();
  }

  // Songs are sent protected (no forwarding), so sharing means sharing a link that opens the bot on the item.
  const startLink = (kind, id) => `https://t.me/${state.botUsername}?start=${kind}_${id}`;
  const share = (kind, id, text) => shareLink(startLink(kind, id), text);
  function shareLink(link, text) {
    const url = `https://t.me/share/url?url=${encodeURIComponent(link)}&text=${encodeURIComponent(text)}`;
    haptic();
    if (tg?.openTelegramLink && tg.initData) tg.openTelegramLink(url);
    else if (navigator.share) navigator.share({ url: link, text }).catch(() => {});
    else copyLink(link);
  }
  async function copyLink(link) {
    try { await navigator.clipboard.writeText(link); toast(T("link_copied")); } catch (e) { toast(link); }
  }

  async function sendSongs(payload, label) {
    try {
      tg?.MainButton?.showProgress?.();
      const r = await api("/api/send", { method: "POST", body: payload });
      notify("success");
      toast(T("sent", { n: r.sent, from: label }));
      state.selSongs.clear(); state.selAlbums.clear();
      rerender();
    } catch (e) { notify("error"); toast(e.message); }
    finally { tg?.MainButton?.hideProgress?.(); }
  }

  // ---- Navigation ---------------------------------------------------------------------
  function go(name, params = {}, replace = false) {
    if (replace) state.stack.pop();
    state.stack.push({ name, params });
    state.selSongs.clear(); state.selAlbums.clear();
    render();
  }
  function back() {
    if (VideoPopup.isOpen()) return VideoPopup.close();
    if (state.tab === "admin") return Admin.back();
    if (state.stack.length > 1) { state.stack.pop(); state.selSongs.clear(); state.selAlbums.clear(); render(); }
  }
  function rerender() { render(true); }

  async function render(keepData = false) {
    updateBackButton();
    setMainButton(null);
    if (state.tab === "admin") { await Admin.render(); return Player.refresh(); }
    const top = state.stack[state.stack.length - 1];
    const fn = { home: renderHome, artist: renderArtist, album: renderAlbum, search: renderSearch }[top.name];
    try { await fn(top.params, keepData); } catch (e) { if (!e.session) view.innerHTML = `<div class="empty">⚠️ ${esc(e.message)}</div>`; }
    Player.refresh();
    window.scrollTo(0, 0);
  }

  // ---- Playing songs ---------------------------------------------------------------------
  // play_url is missing when the API can't stream (the server version): then there's no button.
  const playButton = (s, fallback = "") => (s.play_url ? `<button class="play" data-play="${s.id}"></button>` : fallback);
  Player.init({
    async problem(code, s, tapped) {
      if (code === "expired") return toast(T("reopen"));
      if (code === "join") return void checkJoined();
      if (code !== "too_big" && code !== "format") return toast(T(code === "gone" ? "song_gone" : "play_failed"));
      if (!tapped) return toast(T("play_skipped", { title: s.title }));
      if (await confirmBox(T(code === "too_big" ? "play_too_big" : "play_format"))) sendSongs({ song_ids: [s.id] });
    },
  });

  // ---- Videos of songs -------------------------------------------------------------------
  // s.video: { url, youtube, file }, or missing (also in the server version, which has no videos).
  const videoChip = (s) => (s.video ? `<button class="chip" data-video="${s.id}" aria-label="${T("watch_video")}">🎬 ${T("video")}</button>` : "");
  function openLink(url) {
    if (/^https?:\/\/t\.me\//i.test(url) && tg?.openTelegramLink && tg.initData) tg.openTelegramLink(url);
    else if (tg?.openLink && tg.initData) tg.openLink(url);
    else window.open(url, "_blank", "noopener");
  }
  async function getVideo(s) {
    try {
      await api(`/api/songs/${s.id}/video`, { method: "POST" });
      notify("success"); toast(T("video_sent"));
    } catch (e) { if (!e.session) { notify("error"); toast(e.message); } }
  }
  /** YouTube plays in a pop-up. Without anything to choose, a link opens and a file is sent right away. */
  function openVideo(s) {
    const { url, youtube, file } = s.video;
    haptic();
    if (!youtube && !(url && file)) return url ? openLink(url) : getVideo(s);
    Player.pause();
    VideoPopup.open({ title: s.title, youtube, url, onLink: openLink, onFile: file ? () => getVideo(s) : null, onChange: updateBackButton });
  }

  // ---- Library views -------------------------------------------------------------------
  async function renderHome() {
    loading();
    const artists = await api("/api/artists");
    if (artists.length === 1) return go("artist", { id: artists[0].id, single: true }, true);
    if (!artists.length) {
      view.innerHTML = `<div class="empty">${T("empty_library")}${state.isAdmin ? `<br>${T("empty_library_admin")}` : ""}</div>`;
      return;
    }
    view.innerHTML = `<h1>${T("artists")}</h1><p class="sub">${plural(artists.length, "artist")}</p>
      <div class="grid">${artists.map((a) => `<div class="card" data-id="${a.id}">${cover("artist", a)}
        <div class="meta"><div class="title">${esc(a.name)}</div><div class="hint">${plural(a.album_count, "album")}</div></div></div>`).join("")}</div>`;
    view.querySelectorAll(".card").forEach((c) => (c.onclick = () => { haptic(); go("artist", { id: +c.dataset.id }); }));
  }

  async function renderArtist({ id }, keepData) {
    if (!keepData || state.current?.kind !== "artist" || state.current.id !== id) {
      loading();
      state.current = { kind: "artist", id, data: await api(`/api/artists/${id}`) };
    }
    const a = state.current.data;
    const sel = state.selAlbums;
    view.innerHTML = `<h1>${esc(a.name)}</h1>${a.bio ? `<p class="sub">${esc(a.bio)}</p>` : ""}
      <p class="sub">${plural(a.albums.length, "album")} · ${T("albums_hint")}</p>
      ${a.albums.length ? `<div class="grid">${a.albums.map((al) => `
        <div class="card ${sel.has(al.id) ? "selected" : ""}" data-id="${al.id}">
          ${cover("album", al)}<button class="check" data-check="${al.id}" aria-label="${T("select")}">${sel.has(al.id) ? "✓" : ""}</button>
          <div class="meta"><div class="title">${esc(al.title)}</div>
          <div class="hint">${al.year ? al.year + " · " : ""}${plural(al.song_count, "song")}</div></div></div>`).join("")}</div>`
        : `<div class="empty">${T("no_albums")}</div>`}`;
    view.querySelectorAll(".card").forEach((c) => (c.onclick = (e) => {
      const id2 = +c.dataset.id;
      if (e.target.closest("[data-check]")) {
        haptic(); sel.has(id2) ? sel.delete(id2) : sel.add(id2); rerender(); return;
      }
      haptic(); go("album", { id: id2 });
    }));
    if (sel.size) {
      const n = a.albums.filter((al) => sel.has(al.id)).reduce((t, al) => t + al.song_count, 0);
      setMainButton(T("get_albums", { albums: sel.size, songs: n }),
        () => sendSongs({ album_ids: [...sel] }));
    }
  }

  async function renderAlbum({ id }, keepData) {
    if (!keepData || state.current?.kind !== "album" || state.current.id !== id) {
      loading();
      state.current = { kind: "album", id, data: await api(`/api/albums/${id}`) };
    }
    const al = state.current.data;
    const sel = state.selSongs;
    view.innerHTML = `
      <div class="album-head">${cover("album", al)}<div>
        <h1>${esc(al.title)}</h1><p class="sub">${esc(al.artist_name)}${al.year ? " · " + al.year : ""}<br>${plural(al.songs.length, "song")}</p>
        <div class="row">${al.songs.length ? `<button class="btn" id="get-all">${T("get_all_songs")}</button>` : ""}
        ${state.botUsername ? `<button class="btn ghost" id="share-album" aria-label="${T("share_album")}">${T("share")}</button>` : ""}</div>
      </div></div>
      ${al.songs.length ? `<div class="row" style="justify-content:space-between;margin:0 4px 6px">
          <h2 style="margin:8px 2px">${T("songs")}</h2>
          <button class="crumbs" id="toggle-all">${sel.size === al.songs.length ? T("clear_selection") : T("select_all")}</button></div>
        <div class="list">${al.songs.map((s) => `
          <div class="item${state.focusSong === s.id ? " focus" : ""}" data-id="${s.id}">
            <div class="box ${sel.has(s.id) ? "on" : ""}">${sel.has(s.id) ? "✓" : ""}</div>
            ${playButton(s, `<div class="no">${s.track_no}</div>`)}
            <div class="grow"><div class="name">${esc(s.title)}</div><div class="hint">${s.play_url ? [s.track_no, fmtDur(s.duration)].filter(Boolean).join(" · ") : fmtDur(s.duration)} ${videoChip(s)}</div></div>
            ${state.botUsername ? `<button class="icon" data-share="${s.id}" aria-label="${T("share_song")}">🔗</button>` : ""}
            <button class="icon" data-get="${s.id}" aria-label="${T("get_song")}">⬇️</button>
          </div>`).join("")}</div>`
        : `<div class="empty">${T("no_songs")}</div>`}
      ${state.isAdmin ? `<button class="btn block manage" id="manage">${T("manage_album")}</button>` : ""}`;

    $("#get-all")?.addEventListener("click", () => sendSongs({ album_ids: [al.id] }, al.title));
    $("#share-album")?.addEventListener("click", () => share("album", al.id, `💿 ${al.title} – ${al.artist_name}`));
    if (state.focusSong) {
      view.querySelector(".item.focus")?.scrollIntoView({ block: "center" });
      state.focusSong = null;
    }
    $("#toggle-all")?.addEventListener("click", () => {
      if (sel.size === al.songs.length) sel.clear(); else al.songs.forEach((s) => sel.add(s.id));
      rerender();
    });
    view.querySelectorAll(".item").forEach((row) => (row.onclick = async (e) => {
      const sid = +row.dataset.id;
      if (e.target.closest("[data-play]")) {
        haptic();
        return Player.tap(al.songs.map((s) => ({ ...s, artist: al.artist_name, album: al.title, cover: al.cover_url })), sid);
      }
      if (e.target.closest("[data-video]")) return openVideo(al.songs.find((s) => s.id === sid));
      if (e.target.closest("[data-get]")) { haptic("medium"); return sendSongs({ song_ids: [sid] }); }
      if (e.target.closest("[data-share]")) {
        const song = al.songs.find((x) => x.id === sid);
        return share("song", sid, `🎵 ${song.title} – ${al.artist_name}`);
      }
      haptic(); sel.has(sid) ? sel.delete(sid) : sel.add(sid); rerender();
    }));
    $("#manage")?.addEventListener("click", () => { state.tab = "admin"; syncTabs(); Admin.openAlbum(al.id); });
    if (sel.size) setMainButton(T("send_selected", { n: sel.size }), () => sendSongs({ song_ids: [...sel] }));
    else if (al.songs.length) setMainButton(T("get_all_n", { n: al.songs.length }), () => sendSongs({ album_ids: [al.id] }, al.title));
  }

  async function renderSearch({ q }) {
    loading();
    const r = await api(`/api/search?q=${encodeURIComponent(q)}`);
    const section = (title, items, html) => (items.length ? `<h2>${title}</h2><div class="list">${items.map(html).join("")}</div>` : "");
    const total = r.artists.length + r.albums.length + r.songs.length;
    view.innerHTML = total ? section(T("search_artists"), r.artists, (a) => `<div class="item" data-go="artist" data-id="${a.id}">🎤<div class="grow">${esc(a.name)}</div></div>`)
      + section(T("search_albums"), r.albums, (a) => `<div class="item" data-go="album" data-id="${a.id}">💿<div class="grow"><div class="name">${esc(a.title)}</div><div class="hint">${esc(a.artist_name)}</div></div></div>`)
      + section(T("search_songs"), r.songs, (s) => `<div class="item" data-song="${s.id}">${playButton(s, "🎵")}<div class="grow"><div class="name">${esc(s.title)}</div><div class="hint">${esc(s.artist_name)} · ${esc(s.album_title)}</div>${s.video ? `<div class="hint">${videoChip(s)}</div>` : ""}</div><button class="icon" aria-label="${T("get_song")}">⬇️</button></div>`)
      : `<div class="empty">${T("nothing_found", { q: esc(q) })}</div>`;
    view.querySelectorAll("[data-go]").forEach((el) => (el.onclick = () => go(el.dataset.go, { id: +el.dataset.id })));
    view.querySelectorAll("[data-song]").forEach((el) => (el.onclick = (e) => {
      if (e.target.closest("[data-video]")) return openVideo(r.songs.find((s) => s.id === +el.dataset.song));
      if (!e.target.closest("[data-play]")) return sendSongs({ song_ids: [+el.dataset.song] });
      haptic();
      Player.tap(r.songs.map((s) => ({ ...s, artist: s.artist_name, album: s.album_title })), +el.dataset.song);
    }));
  }

  // Language: follows Telegram by default; the 🌐 button switches and remembers it (shared with the bot's /language).
  function applyStaticTexts() {
    document.querySelector('[data-tab="library"]').textContent = T("tab_library");
    document.querySelector('[data-tab="admin"]').textContent = T("tab_admin");
    $("#search").placeholder = T("search");
    $("#modal-cancel").textContent = T("cancel");
    $("#lang-btn").textContent = I18N.lang === "ar" ? "EN" : "ع";
    $("#lang-btn").title = T("language");
    $("#invite-btn").title = T("invite_title"); $("#invite-btn").setAttribute("aria-label", T("invite_title"));
    $("#donate-btn").title = T("donate_title"); $("#donate-btn").setAttribute("aria-label", T("donate_title"));
    Player.refresh();
  }
  $("#lang-btn").addEventListener("click", async () => {
    const next = I18N.lang === "ar" ? "en" : "ar";
    I18N.set(next); applyStaticTexts(); haptic();
    if (!joining) rerender();
    try { await api("/api/me/lang", { method: "PUT", body: { lang: next } }); } catch (e) { /* keep local choice */ }
    if (joining) checkJoined();
  });

  // Everyone's own invite link. The bot counts the new people who come through it.
  $("#invite-btn").addEventListener("click", async () => {
    haptic();
    try {
      const { link, invited } = await api("/api/invite");
      const ok = await modalForm(T("invite_title"), [{ name: "link", label: T("invite_link"), type: "url", value: link }], T("share"), `${T("invite_note")} ${T("invite_count", { n: invited })}`);
      if (ok) shareLink(link, T("invite_text"));
    } catch (e) { if (!e.session) toast(e.message); }
  });

  // Donations in Telegram Stars: the bot makes the invoice, Telegram shows the payment window.
  $("#donate-btn").addEventListener("click", async () => {
    haptic();
    const fd = await modalForm(T("donate_title"), [{ name: "amount", label: T("donate_amount"), type: "number", value: 50 }], T("donate_ok"), T("donate_note"));
    if (!fd) return;
    try {
      const { url } = await api("/api/donate", { method: "POST", body: { amount: fd.get("amount") } });
      if (!tg?.isVersionAtLeast?.("6.1")) return tg?.openLink?.(url);
      tg.openInvoice(url, (status) => {
        if (status === "paid") { notify("success"); toast(T("donate_thanks")); }
        else if (status === "failed") { notify("error"); toast(T("donate_failed")); }
      });
    } catch (e) { if (!e.session) toast(e.message); }
  });

  // ---- Tabs, search, boot ----------------------------------------------------------
  function syncTabs() {
    document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("active", t.dataset.tab === state.tab));
    $(".search").hidden = state.tab !== "library";
    const admin = state.tab === "admin";
    document.documentElement.classList.toggle("in-admin", admin);
    if (!admin) Admin.close();
    // Dragging songs and the chart shouldn't also pull the whole app down.
    if (tg?.isVersionAtLeast?.("7.7")) admin ? tg.disableVerticalSwipes() : tg.enableVerticalSwipes();
  }
  document.querySelectorAll(".tab").forEach((t) => (t.onclick = () => { if (state.tab === t.dataset.tab) return; state.tab = t.dataset.tab; syncTabs(); setMainButton(null); render(); }));

  let searchTimer;
  $("#search").addEventListener("input", (e) => {
    clearTimeout(searchTimer);
    const q = e.target.value.trim();
    searchTimer = setTimeout(() => {
      const top = state.stack[state.stack.length - 1];
      if (q.length >= 2) go("search", { q }, top.name === "search");
      else if (top.name === "search") back();
    }, 300);
  });

  // Phones only: on a computer, full screen would take over the whole monitor. Telegram older than 8.0
  // can't do it and stays at the expanded height. style.css keeps the page clear of the notch and Telegram's buttons.
  function openFullscreen() {
    if (!["ios", "android", "android_x"].includes(tg?.platform) || !tg.isVersionAtLeast("8.0")) return;
    const sync = () => document.documentElement.classList.toggle("fullscreen", !!tg.isFullscreen);
    tg.onEvent("fullscreenChanged", sync);
    tg.onEvent("fullscreenFailed", sync); // "already full screen" arrives as a failure
    sync();
    try {
      tg.setHeaderColor("secondary_bg_color"); // the page's own colour, so the clock and battery stay readable
      if (!tg.isFullscreen) tg.requestFullscreen();
    } catch (e) { /* stays at the expanded height */ }
  }

  Admin.init({
    api, esc, toast, haptic, notify, confirmBox, cover, fmtDur, plural, share, shareLink, copyLink, startLink, state, view, updateBackButton,
    openInLibrary(id) { state.tab = "library"; syncTabs(); state.stack = [{ name: "home", params: {} }]; go("album", { id }); },
  });

  tg?.ready(); tg?.expand();
  openFullscreen();
  I18N.set(I18N.detect(tg?.initDataUnsafe?.user?.language_code || navigator.language));
  applyStaticTexts();
  tg?.BackButton?.onClick(back);

  /** Also runs again once someone has joined the required channels. */
  async function boot() {
    try {
      const me = await api("/api/me");
      state.me = me.user; state.isAdmin = me.is_admin; state.canPlay = !!me.can_play; state.canMessage = !!me.can_message; state.canManage = !!me.can_manage; state.botUsername = me.bot_username;
      $("#invite-btn").hidden = !me.can_invite;
      $("#donate-btn").hidden = !me.can_donate; // the server version has no donations
      if (me.lang) { I18N.set(me.lang); applyStaticTexts(); }
      if (me.join?.length) return showJoin(me.join);
    } catch (e) {
      if (!e.session) view.innerHTML = `<div class="empty">⚠️ ${esc(e.message)}</div>`;
      return;
    }
    $("#tabs").hidden = !state.isAdmin;
    // Deep links: ?album=ID, ?artist=ID, ?admin=1 (also via Telegram start_param "album_ID").
    const qs = new URLSearchParams(location.search);
    const sp = tg?.initDataUnsafe?.start_param || "";
    const [spKind, spId] = sp.split("_");
    state.stack = [{ name: "home", params: {} }];
    if (qs.get("admin") && state.isAdmin) { state.tab = "admin"; }
    const songId = +(qs.get("song") || (spKind === "song" ? spId : 0));
    let watch = null; // ?song=ID&video=1: the bot's "Watch video" button
    if (songId) {
      try {
        const song = await api(`/api/songs/${songId}`);
        state.focusSong = song.id;
        if (qs.get("video") && song.video) watch = song;
        state.stack.push({ name: "album", params: { id: song.album_id } });
      } catch (e) { if (e.session) return; toast(T("song_gone")); }
    } else if (qs.get("album") || spKind === "album") state.stack.push({ name: "album", params: { id: +(qs.get("album") || spId) } });
    else if (qs.get("artist") || spKind === "artist") state.stack.push({ name: "artist", params: { id: +(qs.get("artist") || spId) } });
    syncTabs();
    render();
    if (watch) openVideo(watch);
  }
  boot();
})();
