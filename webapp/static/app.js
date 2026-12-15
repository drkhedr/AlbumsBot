/* AlbumsBot Mini App: browse artists → albums → songs, pick songs/albums and have the bot send them.
   Admins also get an Admin tab (statistics + add/edit/delete artists, albums and songs). */
(() => {
  "use strict";
  const tg = window.Telegram?.WebApp;
  const $ = (sel, root = document) => root.querySelector(sel);
  const view = $("#view");
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  const state = {
    me: null, isAdmin: false, botUsername: null, focusSong: null, tab: "library",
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
      throw Object.assign(new Error(data.error || "Unauthorized"), { session: true });
    }
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    return data;
  }

  // An expired or invalid session can't be fixed from inside the page: ask the user to reopen the app.
  function showSessionError(data) {
    setMainButton(null);
    if (!tg?.initData) return showOutsideTelegram();
    view.innerHTML = `<div class="empty">🔒 ${esc(data.error || "Please reopen the app from the bot.")}
      ${tg?.close ? `<br><br><button class="btn" id="close-app">Close app</button>` : ""}</div>`;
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
      <h1>Open in Telegram</h1>
      <p class="sub">This music library works inside Telegram. Open the bot to browse albums and get songs.</p>
      ${link ? `<a class="btn block" href="${esc(link)}">Open ${esc("@" + bot)}</a>
        <p class="sub small">Or search for <b>@${esc(bot)}</b> in Telegram.</p>`
        : `<p class="sub">Open this app from the bot's menu button in Telegram.</p>`}
    </div>`;
  }

  // ---- UI helpers ----------------------------------------------------------------
  let toastTimer;
  function toast(msg) {
    const t = $("#toast"); t.textContent = msg; t.hidden = false;
    clearTimeout(toastTimer); toastTimer = setTimeout(() => (t.hidden = true), 2600);
  }
  const haptic = (t = "light") => tg?.HapticFeedback?.impactOccurred?.(t);
  const notify = (t) => tg?.HapticFeedback?.notificationOccurred?.(t);
  const initials = (s) => esc((s || "?").trim().slice(0, 1).toUpperCase());
  const cover = (kind, item, cls = "cover") => {
    return item.cover_url ? `<img class="${cls}" src="${esc(item.cover_url)}" alt="" loading="lazy">`
               : `<div class="${cls}">${initials(item.title || item.name)}</div>`;
  };
  const fmtDur = (s) => (s ? `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}` : "");
  const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;
  const loading = () => (view.innerHTML = `<div class="empty">Loading…</div>`);

  function confirmBox(message) {
    return new Promise((resolve) => {
      if (tg?.showConfirm && tg.initData) tg.showConfirm(message, resolve);
      else resolve(window.confirm(message));
    });
  }

  // Generic modal form. fields: [{name, label, value, type}] → resolves with FormData or null.
  function modalForm(title, fields, okText = "Save") {
    return new Promise((resolve) => {
      $("#modal-title").textContent = title;
      $("#modal-ok").textContent = okText;
      $("#modal-body").innerHTML = fields.map((f) => `<label>${esc(f.label)}
        <input name="${f.name}" type="${f.type || "text"}" value="${esc(f.value ?? "")}" ${f.accept ? `accept="${f.accept}"` : ""}></label>`).join("");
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
    const show = state.stack.length > 1 && state.tab === "library";
    if (tg?.BackButton) show ? tg.BackButton.show() : tg.BackButton.hide();
  }

  // Songs are sent protected (no forwarding), so sharing means sharing a link that opens the bot on the item.
  function share(kind, id, text) {
    const link = `https://t.me/${state.botUsername}?start=${kind}_${id}`;
    const url = `https://t.me/share/url?url=${encodeURIComponent(link)}&text=${encodeURIComponent(text)}`;
    haptic();
    if (tg?.openTelegramLink && tg.initData) tg.openTelegramLink(url);
    else if (navigator.share) navigator.share({ url: link, text }).catch(() => {});
    else { navigator.clipboard?.writeText(link); toast("Link copied"); }
  }

  async function sendSongs(payload, label) {
    try {
      tg?.MainButton?.showProgress?.();
      const r = await api("/api/send", { method: "POST", body: payload });
      notify("success");
      toast(`✅ Sent ${plural(r.sent, "song")} ${label ? `from ${label} ` : ""}to your chat`);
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
    if (state.stack.length > 1) { state.stack.pop(); state.selSongs.clear(); state.selAlbums.clear(); render(); }
  }
  function rerender() { render(true); }

  async function render(keepData = false) {
    updateBackButton();
    setMainButton(null);
    if (state.tab === "admin") return renderAdmin();
    const top = state.stack[state.stack.length - 1];
    const fn = { home: renderHome, artist: renderArtist, album: renderAlbum, search: renderSearch }[top.name];
    try { await fn(top.params, keepData); } catch (e) { if (!e.session) view.innerHTML = `<div class="empty">⚠️ ${esc(e.message)}</div>`; }
    window.scrollTo(0, 0);
  }

  // ---- Library views -------------------------------------------------------------------
  async function renderHome() {
    loading();
    const artists = await api("/api/artists");
    if (artists.length === 1) return go("artist", { id: artists[0].id, single: true }, true);
    if (!artists.length) {
      view.innerHTML = `<div class="empty">🎵 The library is empty for now.${state.isAdmin ? "<br>Use the Admin tab to add an artist." : ""}</div>`;
      return;
    }
    view.innerHTML = `<h1>Artists</h1><p class="sub">${plural(artists.length, "artist")}</p>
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
      <p class="sub">${plural(a.albums.length, "album")} · tap to open, use ○ to select several</p>
      ${a.albums.length ? `<div class="grid">${a.albums.map((al) => `
        <div class="card ${sel.has(al.id) ? "selected" : ""}" data-id="${al.id}">
          ${cover("album", al)}<button class="check" data-check="${al.id}" aria-label="Select">${sel.has(al.id) ? "✓" : ""}</button>
          <div class="meta"><div class="title">${esc(al.title)}</div>
          <div class="hint">${al.year ? al.year + " · " : ""}${plural(al.song_count, "song")}</div></div></div>`).join("")}</div>`
        : `<div class="empty">No albums yet.</div>`}`;
    view.querySelectorAll(".card").forEach((c) => (c.onclick = (e) => {
      const id2 = +c.dataset.id;
      if (e.target.closest("[data-check]")) {
        haptic(); sel.has(id2) ? sel.delete(id2) : sel.add(id2); rerender(); return;
      }
      haptic(); go("album", { id: id2 });
    }));
    if (sel.size) {
      const n = a.albums.filter((al) => sel.has(al.id)).reduce((t, al) => t + al.song_count, 0);
      setMainButton(`GET ${plural(sel.size, "ALBUM").toUpperCase()} (${n} SONGS)`,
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
    const admin = state.isAdmin;
    view.innerHTML = `
      <div class="album-head">${cover("album", al)}<div>
        <h1>${esc(al.title)}</h1><p class="sub">${esc(al.artist_name)}${al.year ? " · " + al.year : ""}<br>${plural(al.songs.length, "song")}</p>
        <div class="row">${al.songs.length ? `<button class="btn" id="get-all">⬇️ Get all songs</button>` : ""}
        ${state.botUsername ? `<button class="btn ghost" id="share-album" aria-label="Share album">🔗 Share</button>` : ""}</div>
      </div></div>
      ${al.songs.length ? `<div class="row" style="justify-content:space-between;margin:0 4px 6px">
          <h2 style="margin:8px 2px">Songs</h2>
          <button class="crumbs" id="toggle-all">${sel.size === al.songs.length ? "Clear selection" : "Select all"}</button></div>
        <div class="list">${al.songs.map((s) => `
          <div class="item${state.focusSong === s.id ? " focus" : ""}" data-id="${s.id}">
            <div class="box ${sel.has(s.id) ? "on" : ""}">${sel.has(s.id) ? "✓" : ""}</div>
            <div class="no">${s.track_no}</div>
            <div class="grow"><div class="name">${esc(s.title)}</div><div class="hint">${fmtDur(s.duration)}</div></div>
            ${admin ? `<button class="icon" data-edit="${s.id}" aria-label="Edit">✏️</button>` : ""}
            ${state.botUsername ? `<button class="icon" data-share="${s.id}" aria-label="Share song">🔗</button>` : ""}
            <button class="icon" data-get="${s.id}" aria-label="Get song">⬇️</button>
          </div>`).join("")}</div>`
        : `<div class="empty">No songs in this album yet.</div>`}
      ${admin ? `<div class="row" style="margin-top:14px">
          <button class="btn ghost" id="adm-add">➕ Add songs</button>
          <button class="btn ghost" id="adm-edit">✏️ Edit album</button>
          <button class="btn danger" id="adm-del">Delete album</button></div>` : ""}`;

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
      if (e.target.closest("[data-get]")) { haptic("medium"); return sendSongs({ song_ids: [sid] }); }
      if (e.target.closest("[data-share]")) {
        const song = al.songs.find((x) => x.id === sid);
        return share("song", sid, `🎵 ${song.title} – ${al.artist_name}`);
      }
      if (e.target.closest("[data-edit]")) return editSong(al.songs.find((s) => s.id === sid));
      haptic(); sel.has(sid) ? sel.delete(sid) : sel.add(sid); rerender();
    }));
    if (admin) {
      $("#adm-add").onclick = () => { state.tab = "admin"; adminState.section = "songs"; adminState.albumId = al.id; adminState.artistId = al.artist_id; syncTabs(); render(); };
      $("#adm-edit").onclick = () => editAlbum(al);
      $("#adm-del").onclick = async () => {
        if (!(await confirmBox(`Delete album “${al.title}” and all its songs?`))) return;
        await api(`/api/admin/albums/${al.id}`, { method: "DELETE" }); toast("Album deleted"); back();
      };
    }
    if (sel.size) setMainButton(`SEND ${sel.size} SELECTED`, () => sendSongs({ song_ids: [...sel] }));
    else if (al.songs.length) setMainButton(`GET ALL ${al.songs.length} SONGS`, () => sendSongs({ album_ids: [al.id] }, al.title));
  }

  async function renderSearch({ q }) {
    loading();
    const r = await api(`/api/search?q=${encodeURIComponent(q)}`);
    const section = (title, items, html) => (items.length ? `<h2>${title}</h2><div class="list">${items.map(html).join("")}</div>` : "");
    const total = r.artists.length + r.albums.length + r.songs.length;
    view.innerHTML = total ? section("Artists", r.artists, (a) => `<div class="item" data-go="artist" data-id="${a.id}">🎤<div class="grow">${esc(a.name)}</div></div>`)
      + section("Albums", r.albums, (a) => `<div class="item" data-go="album" data-id="${a.id}">💿<div class="grow"><div class="name">${esc(a.title)}</div><div class="hint">${esc(a.artist_name)}</div></div></div>`)
      + section("Songs", r.songs, (s) => `<div class="item" data-song="${s.id}">🎵<div class="grow"><div class="name">${esc(s.title)}</div><div class="hint">${esc(s.artist_name)} · ${esc(s.album_title)}</div></div><button class="icon" aria-label="Get">⬇️</button></div>`)
      : `<div class="empty">Nothing found for “${esc(q)}”.</div>`;
    view.querySelectorAll("[data-go]").forEach((el) => (el.onclick = () => go(el.dataset.go, { id: +el.dataset.id })));
    view.querySelectorAll("[data-song]").forEach((el) => (el.onclick = () => sendSongs({ song_ids: [+el.dataset.song] })));
  }

  // ---- Admin ----------------------------------------------------------------------------
  const adminState = { section: "stats", artistId: null, albumId: null };

  async function editSong(s) {
    const fd = await modalForm("Edit song", [
      { name: "title", label: "Title", value: s.title },
      { name: "track_no", label: "Track number", value: s.track_no, type: "number" },
    ]);
    if (!fd) return;
    await api(`/api/admin/songs/${s.id}`, { method: "PATCH", body: Object.fromEntries(fd) });
    toast("Saved"); render();
  }

  async function editAlbum(al) {
    const fd = await modalForm("Edit album", [
      { name: "title", label: "Title", value: al.title },
      { name: "year", label: "Year", value: al.year || "", type: "number" },
      { name: "cover", label: "New cover (optional)", type: "file", accept: "image/*" },
    ]);
    if (!fd) return;
    if (!fd.get("cover")?.size) fd.delete("cover");
    await api(`/api/admin/albums/${al.id}`, { method: "PATCH", body: fd });
    toast("Saved"); render();
  }

  async function renderAdmin() {
    const sections = { stats: "📊 Stats", artist: "➕ Artist", album: "➕ Album", songs: "➕ Songs", manage: "🗂 Manage", settings: "⚙️ Settings" };
    view.innerHTML = `<div class="segmented">${Object.entries(sections).map(([k, v]) =>
      `<button data-sec="${k}" class="${adminState.section === k ? "active" : ""}">${v}</button>`).join("")}</div><div id="admin-body"></div>`;
    view.querySelectorAll("[data-sec]").forEach((b) => (b.onclick = () => { adminState.section = b.dataset.sec; renderAdmin(); }));
    const body = $("#admin-body");
    body.innerHTML = `<div class="empty">Loading…</div>`;
    try {
      await { stats: adminStats, artist: adminArtist, album: adminAlbum, songs: adminSongs, manage: adminManage, settings: adminSettings }[adminState.section](body);
    } catch (e) { if (!e.session) body.innerHTML = `<div class="empty">⚠️ ${esc(e.message)}</div>`; }
  }

  async function adminStats(body) {
    const s = await api("/api/admin/stats");
    const stat = (v, l) => `<div class="stat"><div class="v">${v}</div><div class="l">${l}</div></div>`;
    const days = [];
    for (let i = 13; i >= 0; i--) { const d = new Date(Date.now() - i * 864e5); days.push(d.toISOString().slice(0, 10)); }
    const byDay = Object.fromEntries(s.daily.map((d) => [d.day, d.downloads]));
    const max = Math.max(1, ...days.map((d) => byDay[d] || 0));
    const top = (rows, f) => rows.length ? `<div class="list">${rows.map((r, i) => `<div class="item"><div class="no">${i + 1}</div><div class="grow"><div class="name">${f(r)}</div></div><b>${r.downloads}</b></div>`).join("")}</div>` : `<div class="empty">No downloads yet.</div>`;
    const name = (u) => esc([u.first_name, u.last_name].filter(Boolean).join(" ") || u.id) + (u.username ? ` <span class="hint">@${esc(u.username)}</span>` : "");
    body.innerHTML = `
      <h2>Users</h2><div class="stats">
        ${stat(s.users.total, "Total users")}${stat(s.users.active_7d, "Active, 7 days")}
        ${stat(s.users.new_today, "New today")}${stat(s.users.new_7d, "New, 7 days")}</div>
      <h2>Songs delivered</h2><div class="stats">
        ${stat(s.downloads.total, "All time")}${stat(s.downloads.last_7d, "Last 7 days")}
        ${stat(s.downloads.via_bot, "Via chat buttons")}${stat(s.downloads.via_webapp, "Via app")}</div>
      <h2>Downloads, last 14 days</h2>
      <div class="bars" style="margin-bottom:22px">${days.map((d) => `<div title="${d}: ${byDay[d] || 0}" style="height:${((byDay[d] || 0) / max) * 100}%"><span>${d.slice(8)}</span></div>`).join("")}</div>
      <h2>Library</h2><div class="stats">${stat(s.catalog.artists, "Artists")}${stat(s.catalog.albums, "Albums")}${stat(s.catalog.songs, "Songs")}${stat(s.downloads.full_albums, "Full-album requests")}</div>
      <h2>Top songs</h2>${top(s.top_songs, (r) => `${esc(r.title)} <span class="hint">· ${esc(r.artist_name)}</span>`)}
      <h2>Top albums</h2>${top(s.top_albums, (r) => `${esc(r.title)} <span class="hint">· ${esc(r.artist_name)}</span>`)}
      <h2>Recent users</h2><div class="list">${s.recent_users.map((u) => `<div class="item"><div class="grow"><div class="name">${name(u)}</div>
        <div class="hint">joined ${esc(u.joined_at.slice(0, 10))} · last seen ${esc(u.last_seen.slice(0, 16))}</div></div><b>${u.downloads}</b></div>`).join("") || `<div class="empty">No users yet.</div>`}</div>`;
  }

  async function adminArtist(body) {
    body.innerHTML = `<form class="form" id="f">
      <label>Name<input name="name" required maxlength="200"></label>
      <label>Bio (optional)<textarea name="bio" rows="2"></textarea></label>
      <label>Photo (optional)<input name="photo" type="file" accept="image/*"></label>
      <button class="btn">Add artist</button></form>`;
    $("#f").onsubmit = async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target); if (!fd.get("photo")?.size) fd.delete("photo");
      const btn = e.target.querySelector("button"); btn.disabled = true;
      try { const r = await api("/api/admin/artists", { method: "POST", body: fd });
        notify("success"); toast("Artist added"); adminState.artistId = r.id; adminState.section = "album"; renderAdmin();
      } catch (err) { toast(err.message); btn.disabled = false; }
    };
  }

  async function artistOptions(selected) {
    const artists = await api("/api/artists");
    if (!selected && artists.length) selected = artists[0].id;
    return { artists, selected, html: artists.map((a) => `<option value="${a.id}" ${a.id === selected ? "selected" : ""}>${esc(a.name)}</option>`).join("") };
  }

  async function adminAlbum(body) {
    const { artists, html } = await artistOptions(adminState.artistId);
    if (!artists.length) { body.innerHTML = `<div class="empty">Add an artist first.</div>`; return; }
    body.innerHTML = `<form class="form" id="f">
      <label>Artist<select name="artist_id">${html}</select></label>
      <label>Album title<input name="title" required maxlength="200"></label>
      <label>Year (optional)<input name="year" type="number" min="1900" max="2100"></label>
      <label>Cover (optional)<input name="cover" type="file" accept="image/*"></label>
      <button class="btn">Create album</button></form>`;
    $("#f").onsubmit = async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target); if (!fd.get("cover")?.size) fd.delete("cover");
      const btn = e.target.querySelector("button"); btn.disabled = true;
      try { const r = await api("/api/admin/albums", { method: "POST", body: fd });
        notify("success"); toast("Album created, now add songs");
        adminState.artistId = +fd.get("artist_id"); adminState.albumId = r.id; adminState.section = "songs"; renderAdmin();
      } catch (err) { toast(err.message); btn.disabled = false; }
    };
  }

  async function adminSongs(body) {
    const { artists, selected, html } = await artistOptions(adminState.artistId);
    if (!artists.length) { body.innerHTML = `<div class="empty">Add an artist and an album first.</div>`; return; }
    adminState.artistId = selected;
    const artist = await api(`/api/artists/${selected}`);
    if (!artist.albums.some((a) => a.id === adminState.albumId)) adminState.albumId = artist.albums[0]?.id ?? null;
    body.innerHTML = `<form class="form" id="f">
      <label>Artist<select id="artist">${html}</select></label>
      ${artist.albums.length ? `<label>Album<select name="album_id" id="album">${artist.albums.map((a) =>
        `<option value="${a.id}" ${a.id === adminState.albumId ? "selected" : ""}>${esc(a.title)} (${a.song_count})</option>`).join("")}</select></label>
      <label>Audio files (pick several; titles come from file names, in this order)<input id="files" type="file" accept="audio/*" multiple required></label>
      <button class="btn">Upload</button><div class="progress" id="progress"></div>`
      : `<div class="empty">This artist has no albums. Create one in “➕ Album”.</div>`}</form>
      <p class="sub" style="margin-top:10px">Files up to 50 MB each. Tip: you can also send audio files to the bot in chat with /admin → ➕ Songs.</p>`;
    $("#artist").onchange = (e) => { adminState.artistId = +e.target.value; adminState.albumId = null; renderAdmin(); };
    $("#album")?.addEventListener("change", (e) => (adminState.albumId = +e.target.value));
    const form = $("#f");
    form.onsubmit = async (e) => {
      e.preventDefault();
      const files = [...$("#files").files].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
      const albumId = $("#album").value; const btn = form.querySelector("button"); btn.disabled = true;
      const log = []; const prog = $("#progress");
      for (const [i, f] of files.entries()) {
        prog.textContent = [...log, `⏳ ${i + 1}/${files.length}: ${f.name}`].join("\n");
        const fd = new FormData(); fd.append("album_id", albumId); fd.append("file", f, f.name);
        try { const r = await api("/api/admin/songs", { method: "POST", body: fd }); log.push(`✅ ${r.title}`); }
        catch (err) { log.push(`❌ ${f.name}: ${err.message}`); }
        prog.textContent = log.join("\n");
      }
      notify("success"); btn.disabled = false; $("#files").value = "";
      prog.textContent = log.join("\n") + `\n\nDone: ${log.filter((l) => l.startsWith("✅")).length}/${files.length} uploaded.`;
    };
  }

  async function adminManage(body) {
    const { artists, selected, html } = await artistOptions(adminState.artistId);
    if (!artists.length) { body.innerHTML = `<div class="empty">Nothing to manage yet.</div>`; return; }
    adminState.artistId = selected;
    const a = await api(`/api/artists/${selected}`);
    body.innerHTML = `<div class="form"><label>Artist<select id="artist">${html}</select></label>
      <div class="row"><button class="btn ghost" id="ren">✏️ Edit artist</button><button class="btn danger" id="del">Delete artist</button></div></div>
      <h2>Albums</h2>${a.albums.length ? `<div class="list">${a.albums.map((al) => `<div class="item" data-id="${al.id}">
        <div class="grow"><div class="name">${esc(al.title)}</div><div class="hint">${al.year || ""} ${plural(al.song_count, "song")}</div></div>
        <button class="icon" data-open aria-label="Open">›</button></div>`).join("")}</div>` : `<div class="empty">No albums.</div>`}`;
    $("#artist").onchange = (e) => { adminState.artistId = +e.target.value; renderAdmin(); };
    $("#ren").onclick = async () => {
      const fd = await modalForm("Edit artist", [{ name: "name", label: "Name", value: a.name }, { name: "bio", label: "Bio", value: a.bio || "" },
        { name: "photo", label: "New photo (optional)", type: "file", accept: "image/*" }]);
      if (!fd) return; if (!fd.get("photo")?.size) fd.delete("photo");
      await api(`/api/admin/artists/${a.id}`, { method: "PATCH", body: fd }); toast("Saved"); renderAdmin();
    };
    $("#del").onclick = async () => {
      if (!(await confirmBox(`Delete “${a.name}” with all albums and songs?`))) return;
      await api(`/api/admin/artists/${a.id}`, { method: "DELETE" }); adminState.artistId = null; toast("Deleted"); renderAdmin();
    };
    body.querySelectorAll(".item").forEach((row) => (row.onclick = () => {
      state.tab = "library"; syncTabs(); state.stack = [{ name: "home", params: {} }]; go("album", { id: +row.dataset.id });
    }));
  }

  async function adminSettings(body) {
    const st = await api("/api/admin/settings");
    const last = st.last_backup_at ? new Date(st.last_backup_at * 1000).toLocaleString() : "never";
    const every = st.backup_interval_hours > 0 ? `every ${st.backup_interval_hours} h` : "turned off";
    body.innerHTML = `<form class="form" id="f">
      <label>Start message (shown on /start, above the album buttons)
        <textarea name="start_message" rows="6" maxlength="3500">${esc(st.start_message)}</textarea></label>
      <p class="hint" style="margin:0;font-size:13px;color:var(--hint)">Use {name} for the user's first name.
        Telegram HTML works: &lt;b&gt;bold&lt;/b&gt;, &lt;i&gt;italic&lt;/i&gt;, &lt;a href="…"&gt;link&lt;/a&gt;.
        A preview is sent to your chat when you save.</p>
      <div class="row"><button class="btn">Save</button><button type="button" class="btn ghost" id="reset">Reset to default</button></div>
    </form>
    <h2>Backups</h2>
    <div class="form"><div>The database is sent to all admins silently (no sound) ${esc(every)}.<br>
      <span style="color:var(--hint)">Last backup: ${esc(last)}</span></div>
      <button class="btn ghost" id="backup">🗄 Send me a backup now</button></div>`;
    const save = async (text) => {
      try { const r = await api("/api/admin/settings", { method: "PUT", body: { start_message: text } });
        notify("success"); toast(r.reset ? "Reset to default" : "Saved, preview sent to your chat"); renderAdmin();
      } catch (err) { notify("error"); toast(err.message); }
    };
    $("#f").onsubmit = (e) => { e.preventDefault(); save(new FormData(e.target).get("start_message")); };
    $("#reset").onclick = () => save("");
    $("#backup").onclick = async (e) => {
      e.target.disabled = true;
      try { await api("/api/admin/backup", { method: "POST" }); toast("Backup sent to your chat"); renderAdmin(); }
      catch (err) { toast(err.message); e.target.disabled = false; }
    };
  }

  // ---- Tabs, search, boot ----------------------------------------------------------
  function syncTabs() {
    document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("active", t.dataset.tab === state.tab));
    $(".search").hidden = state.tab !== "library";
  }
  document.querySelectorAll(".tab").forEach((t) => (t.onclick = () => { state.tab = t.dataset.tab; syncTabs(); render(); }));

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

  async function boot() {
    tg?.ready(); tg?.expand();
    tg?.BackButton?.onClick(back);
    try {
      const me = await api("/api/me");
      state.me = me.user; state.isAdmin = me.is_admin; state.botUsername = me.bot_username;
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
    if (songId) {
      try {
        const song = await api(`/api/songs/${songId}`);
        state.focusSong = song.id;
        state.stack.push({ name: "album", params: { id: song.album_id } });
      } catch (e) { if (e.session) return; toast("This song is no longer available"); }
    } else if (qs.get("album") || spKind === "album") state.stack.push({ name: "album", params: { id: +(qs.get("album") || spId) } });
    else if (qs.get("artist") || spKind === "artist") state.stack.push({ name: "artist", params: { id: +(qs.get("artist") || spId) } });
    syncTabs();
    render();
  }
  boot();
})();
