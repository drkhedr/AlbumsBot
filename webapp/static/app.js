/* AlbumsBot Mini App: browse artists → albums → songs, play them, pick songs/albums and have the bot send them.
   Admins also get an Admin tab (statistics + add/edit/delete artists, albums and songs). */
(() => {
  "use strict";
  const tg = window.Telegram?.WebApp;
  const { T } = window.I18N;
  const { Player, VideoPopup } = window;
  const $ = (sel, root = document) => root.querySelector(sel);
  const view = $("#view");
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  const state = {
    me: null, isAdmin: false, canPlay: false, canMessage: false, botUsername: null, focusSong: null, tab: "library",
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

  // ---- UI helpers ----------------------------------------------------------------
  let toastTimer;
  function toast(msg, stay = false) {
    const t = $("#toast"); t.textContent = msg; t.hidden = false;
    clearTimeout(toastTimer); if (!stay) toastTimer = setTimeout(() => (t.hidden = true), 2600);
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
    const show = VideoPopup.isOpen() || (state.stack.length > 1 && state.tab === "library");
    if (tg?.BackButton) show ? tg.BackButton.show() : tg.BackButton.hide();
  }

  // Songs are sent protected (no forwarding), so sharing means sharing a link that opens the bot on the item.
  function share(kind, id, text) {
    const link = `https://t.me/${state.botUsername}?start=${kind}_${id}`;
    const url = `https://t.me/share/url?url=${encodeURIComponent(link)}&text=${encodeURIComponent(text)}`;
    haptic();
    if (tg?.openTelegramLink && tg.initData) tg.openTelegramLink(url);
    else if (navigator.share) navigator.share({ url: link, text }).catch(() => {});
    else { navigator.clipboard?.writeText(link); toast(T("link_copied")); }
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
    Player.refresh();
    window.scrollTo(0, 0);
  }

  // ---- Playing songs ---------------------------------------------------------------------
  // play_url is missing when the API can't stream (the server version): then there's no button.
  const playButton = (s, fallback = "") => (s.play_url ? `<button class="play" data-play="${s.id}"></button>` : fallback);
  Player.init({
    async problem(code, s, tapped) {
      if (code === "expired") return toast(T("reopen"));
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

  // Telegram doesn't let bots download files over 20 MB. Those are also stored in pieces the bot can download.
  const BIG = 20 * 1024 * 1024;
  const PIECE = 19 * 1024 * 1024;
  async function uploadPieces(songId, file) {
    const parts = [];
    for (let at = 0; at < file.size; at += PIECE) {
      const fd = new FormData();
      fd.append("file", file.slice(at, at + PIECE), `${songId}-${parts.length + 1}.bin`);
      parts.push((await api("/api/admin/pieces", { method: "POST", body: fd })).part);
    }
    await api(`/api/admin/songs/${songId}/pieces`, { method: "PUT", body: { ext: file.name.split(".").pop(), parts } });
  }

  // "02 - Song name.flac" and "Song name" are the same song.
  const plainName = (s) => s.normalize("NFKC").toLowerCase().replace(/\.[a-z0-9]{2,4}$/, "").replace(/^\d+\s*[-._)]*\s*/, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ").trim();

  /** Admin: pick the original files of songs that are over 20 MB, check which is which, and store them in pieces. */
  function addLargeSongs(al) {
    const input = document.createElement("input");
    input.type = "file"; input.multiple = true; input.accept = "audio/*,.flac";
    input.onchange = async () => {
      const files = [...input.files].filter((f) => f.size > BIG).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
      if (!files.length) return toast(T("large_none"));
      const options = [["", T("large_skip")], ...al.songs.map((s) => [s.id, `${s.track_no}. ${s.title}`])];
      const match = (f) => {
        const same = al.songs.filter((s) => plainName(s.title) === plainName(f.name));
        return same.length === 1 ? same[0].id : "";
      };
      const fd = await modalForm(T("large_title"), files.map((f, i) => ({ name: `f${i}`, label: f.name, value: match(f), options })), T("upload"), T("large_help"));
      if (!fd) return;
      const jobs = files.map((file, i) => ({ file, id: +fd.get(`f${i}`) })).filter((j) => j.id);
      const failed = [];
      for (const [i, { file, id }] of jobs.entries()) {
        toast(T("large_progress", { i: i + 1, n: jobs.length, name: file.name }), true);
        try { await uploadPieces(id, file); } catch (e) { if (e.session) return; failed.push(`${file.name}: ${e.message}`); }
      }
      if (jobs.length) { notify(failed.length ? "error" : "success"); toast([T("large_done", { ok: jobs.length - failed.length, n: jobs.length }), ...failed].join("\n")); }
    };
    input.click();
  }

  // ---- Library views -------------------------------------------------------------------
  async function renderHome() {
    loading();
    const artists = await api("/api/artists");
    if (artists.length === 1) return go("artist", { id: artists[0].id, single: true }, true);
    if (!artists.length) {
      view.innerHTML = `<div class="empty">${T("empty_library")}${state.isAdmin ? "<br>" + T("empty_library_admin") : ""}</div>`;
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
    const admin = state.isAdmin;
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
            ${admin ? `<button class="icon" data-edit="${s.id}" aria-label="${T("edit")}">✏️</button>` : ""}
            ${state.botUsername ? `<button class="icon" data-share="${s.id}" aria-label="${T("share_song")}">🔗</button>` : ""}
            <button class="icon" data-get="${s.id}" aria-label="${T("get_song")}">⬇️</button>
          </div>`).join("")}</div>`
        : `<div class="empty">${T("no_songs")}</div>`}
      ${admin ? `<div class="row" style="margin-top:14px">
          <button class="btn ghost" id="adm-add">${T("add_songs")}</button>
          ${state.canPlay && al.songs.length ? `<button class="btn ghost" id="adm-large">${T("large_songs")}</button>` : ""}
          <button class="btn ghost" id="adm-edit">${T("edit_album")}</button>
          <button class="btn danger" id="adm-del">${T("delete_album")}</button></div>` : ""}`;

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
      if (e.target.closest("[data-edit]")) return editSong(al.songs.find((s) => s.id === sid));
      haptic(); sel.has(sid) ? sel.delete(sid) : sel.add(sid); rerender();
    }));
    if (admin) {
      $("#adm-add").onclick = () => { state.tab = "admin"; adminState.section = "songs"; adminState.albumId = al.id; adminState.artistId = al.artist_id; syncTabs(); render(); };
      $("#adm-large")?.addEventListener("click", () => addLargeSongs(al));
      $("#adm-edit").onclick = () => editAlbum(al);
      $("#adm-del").onclick = async () => {
        if (!(await confirmBox(T("confirm_delete_album", { title: al.title })))) return;
        await api(`/api/admin/albums/${al.id}`, { method: "DELETE" }); toast(T("album_deleted")); back();
      };
    }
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

  // ---- Admin ----------------------------------------------------------------------------
  const adminState = { section: "stats", artistId: null, albumId: null, userQuery: "", userFilter: "all", broadcastText: "" };
  const userName = (u) => [u.first_name, u.last_name].filter(Boolean).join(" ") || String(u.id);

  async function editSong(s) {
    const fd = await modalForm(T("edit_song"), [
      { name: "title", label: T("title"), value: s.title },
      { name: "track_no", label: T("track_no"), value: s.track_no, type: "number" },
    ]);
    if (!fd) return;
    await api(`/api/admin/songs/${s.id}`, { method: "PATCH", body: Object.fromEntries(fd) });
    toast(T("saved")); render();
  }

  async function editAlbum(al) {
    const fd = await modalForm(T("edit_album").replace("✏️ ", ""), [
      { name: "title", label: T("title"), value: al.title },
      { name: "year", label: T("year"), value: al.year || "", type: "number" },
      { name: "cover", label: T("new_cover"), type: "file", accept: "image/*" },
    ]);
    if (!fd) return;
    if (!fd.get("cover")?.size) fd.delete("cover");
    await api(`/api/admin/albums/${al.id}`, { method: "PATCH", body: fd });
    toast(T("saved")); render();
  }

  async function renderAdmin() {
    clearTimeout(pollTimer);
    const sections = { stats: T("sec_stats"),
      ...(state.canMessage ? { users: T("sec_users"), broadcast: T("sec_broadcast") } : {}), // not in the server version
      artist: T("sec_artist"), album: T("sec_album"), songs: T("sec_songs"),
      manage: T("sec_manage"), settings: T("sec_settings") };
    view.innerHTML = `<div class="segmented">${Object.entries(sections).map(([k, v]) =>
      `<button data-sec="${k}" class="${adminState.section === k ? "active" : ""}">${v}</button>`).join("")}</div><div id="admin-body"></div>`;
    view.querySelectorAll("[data-sec]").forEach((b) => (b.onclick = () => { adminState.section = b.dataset.sec; renderAdmin(); }));
    const body = $("#admin-body");
    body.innerHTML = `<div class="empty">${T("loading")}</div>`;
    try {
      await { stats: adminStats, users: adminUsers, broadcast: adminBroadcast, artist: adminArtist, album: adminAlbum, songs: adminSongs, manage: adminManage, settings: adminSettings }[adminState.section](body);
    } catch (e) { if (!e.session) body.innerHTML = `<div class="empty">⚠️ ${esc(e.message)}</div>`; }
  }

  async function adminStats(body) {
    const s = await api("/api/admin/stats");
    const stat = (v, l) => `<div class="stat"><div class="v">${v}</div><div class="l">${l}</div></div>`;
    const days = [];
    for (let i = 13; i >= 0; i--) { const d = new Date(Date.now() - i * 864e5); days.push(d.toISOString().slice(0, 10)); }
    const byDay = Object.fromEntries(s.daily.map((d) => [d.day, d.downloads]));
    const max = Math.max(1, ...days.map((d) => byDay[d] || 0));
    const top = (rows, f) => rows.length ? `<div class="list">${rows.map((r, i) => `<div class="item"><div class="no">${i + 1}</div><div class="grow"><div class="name">${f(r)}</div></div><b>${r.downloads}</b></div>`).join("")}</div>` : `<div class="empty">${T("no_downloads")}</div>`;
    const name = (u) => esc([u.first_name, u.last_name].filter(Boolean).join(" ") || u.id) + (u.username ? ` <span class="hint">@${esc(u.username)}</span>` : "");
    body.innerHTML = `
      <h2>${T("users")}</h2><div class="stats">
        ${stat(s.users.total, T("total_users"))}${stat(s.users.active_7d, T("active_7d"))}
        ${stat(s.users.new_today, T("new_today"))}${stat(s.users.new_7d, T("new_7d"))}</div>
      <h2>${T("delivered")}</h2><div class="stats">
        ${stat(s.downloads.total, T("all_time"))}${stat(s.downloads.last_7d, T("last_7d"))}
        ${stat(s.downloads.via_bot, T("via_bot"))}${stat(s.downloads.via_webapp, T("via_app"))}</div>
      <h2>${T("daily")}</h2>
      <div class="bars" style="margin-bottom:22px">${days.map((d) => `<div title="${d}: ${byDay[d] || 0}" style="height:${((byDay[d] || 0) / max) * 100}%"><span>${d.slice(8)}</span></div>`).join("")}</div>
      <h2>${T("library")}</h2><div class="stats">${stat(s.catalog.artists, T("st_artists"))}${stat(s.catalog.albums, T("st_albums"))}${stat(s.catalog.songs, T("st_songs"))}${stat(s.downloads.full_albums, T("full_albums"))}</div>
      <h2>${T("top_songs")}</h2>${top(s.top_songs, (r) => `${esc(r.title)} <span class="hint">· ${esc(r.artist_name)}</span>`)}
      <h2>${T("top_albums")}</h2>${top(s.top_albums, (r) => `${esc(r.title)} <span class="hint">· ${esc(r.artist_name)}</span>`)}
      <h2>${T("recent_users")}</h2><div class="list">${s.recent_users.map((u) => `<div class="item"><div class="grow"><div class="name">${name(u)}</div>
        <div class="hint">${T("joined", { d: esc(u.joined_at.slice(0, 10)), s: esc(u.last_seen.slice(0, 16)) })}</div></div><b>${u.downloads}</b></div>`).join("") || `<div class="empty">${T("no_users")}</div>`}</div>`;
  }

  // ---- Admin: users ----
  async function adminUsers(body) {
    body.innerHTML = `<div class="user-tools"><input id="user-q" type="search" placeholder="${esc(T("user_search"))}" aria-label="${esc(T("user_search"))}" value="${esc(adminState.userQuery)}" autocomplete="off">
      <select id="user-filter" aria-label="${esc(T("user_filter"))}">${["all", "blocked"].map((f) => `<option value="${f}" ${f === adminState.userFilter ? "selected" : ""}>${T("users_" + f)}</option>`).join("")}</select></div>
      <div id="user-list"></div>`;
    const list = $("#user-list");
    let latest = 0; // answers to older searches are ignored
    async function load(offset = 0) {
      const mine = ++latest;
      const q = new URLSearchParams({ q: adminState.userQuery, filter: adminState.userFilter, offset });
      const r = await api(`/api/admin/users?${q}`);
      if (mine !== latest || !list.isConnected) return;
      $("#user-more")?.remove();
      if (!offset) list.innerHTML = r.users.length ? `<div class="list"></div>` : `<div class="empty">${T("no_users_found")}</div>`;
      $(".list", list)?.insertAdjacentHTML("beforeend", r.users.map((u) => `<button class="item user" data-user="${u.id}">
        <span class="grow"><span class="name" dir="auto">${esc(userName(u))}</span>
        <span class="hint">${u.username ? `<bdi>@${esc(u.username)}</bdi> · ` : ""}${T("last_seen", { s: `<bdi>${esc(u.last_seen.slice(0, 10))}</bdi>` })}</span></span>
        ${u.blocked ? `<span class="badge danger">${T("badge_blocked")}</span>` : u.unreachable ? `<span class="badge">${T("badge_unreachable")}</span>` : ""}</button>`).join(""));
      if (r.next) {
        list.insertAdjacentHTML("beforeend", `<button class="btn ghost block more" id="user-more">${T("show_more")}</button>`);
        $("#user-more").onclick = (e) => { e.target.disabled = true; load(r.next).catch((err) => { toast(err.message); e.target.disabled = false; }); };
      }
    }
    list.onclick = (e) => {
      const row = e.target.closest("[data-user]");
      if (row) { haptic(); openUser(body, +row.dataset.user); }
    };
    let timer;
    $("#user-q").oninput = (e) => {
      adminState.userQuery = e.target.value.trim();
      clearTimeout(timer);
      timer = setTimeout(() => load().catch((err) => toast(err.message)), 300);
    };
    $("#user-filter").onchange = (e) => { adminState.userFilter = e.target.value; load().catch((err) => toast(err.message)); };
    await load();
  }

  async function openUser(body, id) {
    let u;
    try { u = await api(`/api/admin/users/${id}`); } catch (e) { return toast(e.message); }
    const row = (label, value) => `<div class="fact"><span>${label}</span><bdi>${value}</bdi></div>`;
    const status = u.is_admin ? "status_admin" : u.blocked ? "status_blocked" : u.unreachable ? "status_unreachable" : "status_ok";
    body.innerHTML = `<button class="crumbs" id="users-back">${T("back_users")}</button>
      <div class="form"><h1 dir="auto">${esc(userName(u))}</h1>
        <div>${row(T("username"), u.username ? `<a href="https://t.me/${encodeURIComponent(u.username)}" id="user-link">@${esc(u.username)}</a>` : "–")}
        ${row(T("user_id"), u.id)}${row(T("joined_on"), esc(u.joined_at.slice(0, 10)))}${row(T("last_seen_on"), `${esc(u.last_seen.slice(0, 16))} UTC`)}
        ${row(T("songs_received"), u.downloads)}</div>
        <p class="sub">${T(status)}</p>
        ${u.is_admin ? "" : `<button class="btn ${u.blocked ? "ghost" : "danger"}" id="user-block">${T(u.blocked ? "unblock" : "block")}</button>`}</div>
      <form class="form" id="user-form" style="margin-top:12px">
        <label>${T("message_label")}<textarea name="text" rows="4" maxlength="4000" dir="auto" required></textarea></label>
        <button class="btn">${T("send_message")}</button></form>`;
    window.scrollTo(0, 0);
    $("#users-back").onclick = () => renderAdmin();
    $("#user-link")?.addEventListener("click", (e) => {
      if (tg?.openTelegramLink && tg.initData) { e.preventDefault(); tg.openTelegramLink(e.currentTarget.href); }
    });
    $("#user-block")?.addEventListener("click", async (e) => {
      if (!u.blocked && !(await confirmBox(T("confirm_block", { name: userName(u) })))) return;
      e.target.disabled = true;
      try {
        await api(`/api/admin/users/${id}/blocked`, { method: "PUT", body: { blocked: !u.blocked } });
        toast(T(u.blocked ? "unblocked" : "blocked")); openUser(body, id);
      } catch (err) { toast(err.message); e.target.disabled = false; }
    });
    $("#user-form").onsubmit = async (e) => {
      e.preventDefault();
      const form = e.target; const btn = form.querySelector("button"); btn.disabled = true;
      try {
        await api(`/api/admin/users/${id}/message`, { method: "POST", body: { text: form.text.value } });
        notify("success"); toast(T("message_sent")); form.reset();
      } catch (err) { notify("error"); toast(err.message); }
      btn.disabled = false;
    };
  }

  // ---- Admin: broadcast ----
  let pollTimer;
  const POLL_MS = 5000;

  async function adminBroadcast(body) {
    const st = await api("/api/admin/broadcast");
    const n = st.audience;
    body.innerHTML = `<div id="bc-status"></div>
      <form class="form" id="bc-form">
        <label>${T("bc_message")}<textarea name="text" rows="6" maxlength="4000" dir="auto" required>${esc(adminState.broadcastText)}</textarea></label>
        <label>${T("bc_audience")}<select name="audience"><option value="all">${T("bc_all", { n: n.all })}</option>
          <option value="ar" ${n.ar ? "" : "disabled"}>${T("bc_ar", { n: n.ar })}</option><option value="en" ${n.en ? "" : "disabled"}>${T("bc_en", { n: n.en })}</option></select></label>
        <button class="btn" ${n.all ? "" : "disabled"}>${T("bc_preview")}</button>
        <div id="bc-confirm" hidden><p class="sub">${T("bc_check")}</p>
          <button type="button" class="btn block" id="bc-send"></button></div></form>
      <p class="sub small">${T("bc_help")}</p>`;
    showBroadcast(st);
    const form = $("#bc-form");
    const [text, audience, confirm, sendBtn] = [form.elements.text, form.elements.audience, $("#bc-confirm"), $("#bc-send")];
    let preview = null; // the previewed message in the admin's chat; any change to the text needs a new one
    text.oninput = () => { adminState.broadcastText = text.value; preview = null; confirm.hidden = true; };
    const label = () => { sendBtn.textContent = T("bc_send", { n: n[audience.value] }); };
    audience.onchange = label; label();
    form.onsubmit = async (e) => {
      e.preventDefault();
      const btn = form.querySelector("button"); btn.disabled = true;
      const sent = text.value;
      try {
        const r = await api("/api/admin/broadcast/preview", { method: "POST", body: { text: sent } });
        if (text.value === sent) { preview = r.message_id; confirm.hidden = false; confirm.scrollIntoView({ block: "nearest" }); }
        toast(T("bc_preview_sent"));
      } catch (err) { notify("error"); toast(err.message); }
      btn.disabled = false;
    };
    sendBtn.onclick = async () => {
      if (!preview) return;
      if (!(await confirmBox(T("bc_confirm", { n: n[audience.value] })))) return;
      sendBtn.disabled = true;
      try {
        await api("/api/admin/broadcast", { method: "POST", body: { message_id: preview, audience: audience.value } });
        notify("success"); adminState.broadcastText = ""; toast(T("bc_started")); renderAdmin();
      } catch (err) { notify("error"); toast(err.message); sendBtn.disabled = false; }
    };
  }

  /** The running broadcast, kept up to date while this section is open, or the result of the last one. */
  function showBroadcast(st) {
    const box = $("#bc-status");
    if (!box) return;
    const b = st.current || st.last;
    if (!b) return;
    const done = b.sent + b.unreachable + b.failed;
    box.innerHTML = `<div class="form"><b>${T("bc_state_" + b.state)}</b>
      ${st.current ? `<progress max="${Math.max(1, b.total)}" value="${done}"></progress>` : ""}
      <div>${T("bc_counts", b)}</div>${b.error ? `<div class="sub" dir="auto">${esc(b.error)}</div>` : ""}
      ${st.queued ? `<div class="sub">${T("bc_queued", { n: st.queued })}</div>` : ""}
      ${st.current ? `<button class="btn danger" id="bc-stop">${T("bc_stop")}</button>` : ""}</div>`;
    $("#bc-stop")?.addEventListener("click", async (e) => {
      if (!(await confirmBox(T("bc_confirm_stop")))) return;
      e.target.disabled = true;
      try { await api("/api/admin/broadcast/stop", { method: "POST", body: { id: b.id } }); } catch (err) { toast(err.message); }
    });
    if (st.current) poll();
  }
  function poll() {
    clearTimeout(pollTimer);
    pollTimer = setTimeout(async () => {
      if (!$("#bc-status")) return; // another section or tab is open now
      try { showBroadcast(await api("/api/admin/broadcast/status")); } catch (e) { if (!e.session) poll(); }
    }, POLL_MS);
  }

  async function adminArtist(body) {
    body.innerHTML = `<form class="form" id="f">
      <label>${T("name")}<input name="name" required maxlength="200"></label>
      <label>${T("bio_opt")}<textarea name="bio" rows="2"></textarea></label>
      <label>${T("photo_opt")}<input name="photo" type="file" accept="image/*"></label>
      <button class="btn">${T("add_artist")}</button></form>`;
    $("#f").onsubmit = async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target); if (!fd.get("photo")?.size) fd.delete("photo");
      const btn = e.target.querySelector("button"); btn.disabled = true;
      try { const r = await api("/api/admin/artists", { method: "POST", body: fd });
        notify("success"); toast(T("artist_added")); adminState.artistId = r.id; adminState.section = "album"; renderAdmin();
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
    if (!artists.length) { body.innerHTML = `<div class="empty">${T("add_artist_first")}</div>`; return; }
    body.innerHTML = `<form class="form" id="f">
      <label>${T("artist")}<select name="artist_id">${html}</select></label>
      <label>${T("album_title")}<input name="title" required maxlength="200"></label>
      <label>${T("year_opt")}<input name="year" type="number" min="1900" max="2100"></label>
      <label>${T("cover_opt")}<input name="cover" type="file" accept="image/*"></label>
      <button class="btn">${T("create_album")}</button></form>`;
    $("#f").onsubmit = async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target); if (!fd.get("cover")?.size) fd.delete("cover");
      const btn = e.target.querySelector("button"); btn.disabled = true;
      try { const r = await api("/api/admin/albums", { method: "POST", body: fd });
        notify("success"); toast(T("album_created"));
        adminState.artistId = +fd.get("artist_id"); adminState.albumId = r.id; adminState.section = "songs"; renderAdmin();
      } catch (err) { toast(err.message); btn.disabled = false; }
    };
  }

  async function adminSongs(body) {
    const { artists, selected, html } = await artistOptions(adminState.artistId);
    if (!artists.length) { body.innerHTML = `<div class="empty">${T("add_artist_album_first")}</div>`; return; }
    adminState.artistId = selected;
    const artist = await api(`/api/artists/${selected}`);
    if (!artist.albums.some((a) => a.id === adminState.albumId)) adminState.albumId = artist.albums[0]?.id ?? null;
    body.innerHTML = `<form class="form" id="f">
      <label>${T("artist")}<select id="artist">${html}</select></label>
      ${artist.albums.length ? `<label>${T("album")}<select name="album_id" id="album">${artist.albums.map((a) =>
        `<option value="${a.id}" ${a.id === adminState.albumId ? "selected" : ""}>${esc(a.title)} (${a.song_count})</option>`).join("")}</select></label>
      <label>${T("audio_files")}<input id="files" type="file" accept="audio/*" multiple required></label>
      <button class="btn">${T("upload")}</button><div class="progress" id="progress"></div>`
      : `<div class="empty">${T("no_albums_create")}</div>`}</form>
      <p class="sub" style="margin-top:10px">${T("upload_tip")}</p>`;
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
        // Also in the address: the Cloudflare version streams the body to Telegram without reading it.
        const qs = new URLSearchParams({ album_id: albumId, filename: f.name });
        try { const r = await api(`/api/admin/songs?${qs}`, { method: "POST", body: fd });
          let note = "";
          if (state.canPlay && f.size > BIG) {
            try { await uploadPieces(r.id, f); } catch (err) { if (err.session) throw err; note = ` (${T("large_failed")})`; }
          }
          log.push(`✅ ${r.title}${note}`); }
        catch (err) { log.push(`❌ ${f.name}: ${err.message}`); }
        prog.textContent = log.join("\n");
      }
      notify("success"); btn.disabled = false; $("#files").value = "";
      prog.textContent = log.join("\n") + "\n\n" + T("upload_done", { ok: log.filter((l) => l.startsWith("✅")).length, n: files.length });
    };
  }

  async function adminManage(body) {
    const { artists, selected, html } = await artistOptions(adminState.artistId);
    if (!artists.length) { body.innerHTML = `<div class="empty">${T("nothing_manage")}</div>`; return; }
    adminState.artistId = selected;
    const a = await api(`/api/artists/${selected}`);
    body.innerHTML = `<div class="form"><label>${T("artist")}<select id="artist">${html}</select></label>
      <div class="row"><button class="btn ghost" id="ren">${T("edit_artist")}</button><button class="btn danger" id="del">${T("delete_artist")}</button></div></div>
      <h2>${T("albums")}</h2>${a.albums.length ? `<div class="list">${a.albums.map((al) => `<div class="item" data-id="${al.id}">
        <div class="grow"><div class="name">${esc(al.title)}</div><div class="hint">${al.year || ""} ${plural(al.song_count, "song")}</div></div>
        <button class="icon" data-open aria-label="${T("open")}">›</button></div>`).join("")}</div>` : `<div class="empty">${T("no_albums")}</div>`}`;
    $("#artist").onchange = (e) => { adminState.artistId = +e.target.value; renderAdmin(); };
    $("#ren").onclick = async () => {
      const fd = await modalForm(T("edit_artist").replace("✏️ ", ""), [{ name: "name", label: T("name"), value: a.name }, { name: "bio", label: T("bio"), value: a.bio || "" },
        { name: "photo", label: T("new_photo"), type: "file", accept: "image/*" }]);
      if (!fd) return; if (!fd.get("photo")?.size) fd.delete("photo");
      await api(`/api/admin/artists/${a.id}`, { method: "PATCH", body: fd }); toast(T("saved")); renderAdmin();
    };
    $("#del").onclick = async () => {
      if (!(await confirmBox(T("confirm_delete_artist", { name: a.name })))) return;
      await api(`/api/admin/artists/${a.id}`, { method: "DELETE" }); adminState.artistId = null; toast(T("deleted")); renderAdmin();
    };
    body.querySelectorAll(".item").forEach((row) => (row.onclick = () => {
      state.tab = "library"; syncTabs(); state.stack = [{ name: "home", params: {} }]; go("album", { id: +row.dataset.id });
    }));
  }

  async function adminSettings(body) {
    const st = await api("/api/admin/settings");
    const last = st.last_backup_at ? new Date(st.last_backup_at * 1000).toLocaleString() : T("never");
    const every = T("backup_every", { h: st.backup_interval_hours });
    const form = (lang) => `<form class="form" data-lang="${lang}">
      <label>${T("start_message", { lang: lang === "ar" ? "العربية" : "English" })}
        <textarea name="start_message" rows="5" maxlength="3500" dir="${lang === "ar" ? "rtl" : "ltr"}">${esc(st.start_messages[lang])}</textarea></label>
      <div class="row"><button class="btn">${T("save")}</button><button type="button" class="btn ghost" data-reset>${T("reset_default")}</button></div>
    </form>`;
    body.innerHTML = `${form("en")}<div style="height:10px"></div>${form("ar")}
      <p class="sub" style="margin-top:8px;font-size:13px">${T("start_help")}</p>
      <h2>${T("backups")}</h2>
      <div class="form"><div>${T("backup_info", { every: esc(every) })}<br>
        <span style="color:var(--hint)">${T("last_backup", { t: esc(last) })}</span></div>
        <button class="btn ghost" id="backup">${T("backup_now")}</button></div>`;
    const save = async (lang, text) => {
      try { const r = await api("/api/admin/settings", { method: "PUT", body: { lang, start_message: text } });
        notify("success"); toast(r.reset ? T("reset_done") : T("saved_preview")); renderAdmin();
      } catch (err) { notify("error"); toast(err.message); }
    };
    body.querySelectorAll("form[data-lang]").forEach((f) => {
      f.onsubmit = (e) => { e.preventDefault(); save(f.dataset.lang, new FormData(f).get("start_message")); };
      f.querySelector("[data-reset]").onclick = () => save(f.dataset.lang, "");
    });
    $("#backup").onclick = async (e) => {
      e.target.disabled = true;
      try { await api("/api/admin/backup", { method: "POST" }); toast(T("backup_sent")); renderAdmin(); }
      catch (err) { toast(err.message); e.target.disabled = false; }
    };
  }

  // Language: follows Telegram by default; the 🌐 button switches and remembers it (shared with the bot's /language).
  function applyStaticTexts() {
    document.querySelector('[data-tab="library"]').textContent = T("tab_library");
    document.querySelector('[data-tab="admin"]').textContent = T("tab_admin");
    $("#search").placeholder = T("search");
    $("#modal-cancel").textContent = T("cancel");
    $("#lang-btn").textContent = I18N.lang === "ar" ? "EN" : "ع";
    $("#lang-btn").title = T("language");
    $("#donate-btn").title = T("donate_title"); $("#donate-btn").setAttribute("aria-label", T("donate_title"));
    Player.refresh();
  }
  $("#lang-btn").addEventListener("click", async () => {
    const next = I18N.lang === "ar" ? "en" : "ar";
    I18N.set(next); applyStaticTexts(); haptic(); rerender();
    try { await api("/api/me/lang", { method: "PUT", body: { lang: next } }); } catch (e) { /* keep local choice */ }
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

  async function boot() {
    tg?.ready(); tg?.expand();
    openFullscreen();
    I18N.set(I18N.detect(tg?.initDataUnsafe?.user?.language_code || navigator.language));
    applyStaticTexts();
    tg?.BackButton?.onClick(back);
    try {
      const me = await api("/api/me");
      state.me = me.user; state.isAdmin = me.is_admin; state.canPlay = !!me.can_play; state.canMessage = !!me.can_message; state.botUsername = me.bot_username;
      $("#donate-btn").hidden = !me.can_donate; // the server version has no donations
      if (me.lang) { I18N.set(me.lang); applyStaticTexts(); }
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
