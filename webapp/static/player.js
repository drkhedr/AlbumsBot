/* The player bar: plays songs that came with a play_url. The server version of the API doesn't send
   those, and then no play button is shown. */
(() => {
  "use strict";
  const { T } = window.I18N;
  const $ = (sel) => document.querySelector(sel);
  const ICONS = {
    play: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.1v13.8c0 .8.9 1.3 1.5.8l10.3-6.9c.6-.4.6-1.2 0-1.6L9.5 4.300C8.9 3.8 8 4.3 8 5.100z"/></svg>',
    pause: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="6" y="4.5" width="4.2" height="15" rx="1.2"/><rect x="13.8" y="4.5" width="4.2" height="15" rx="1.2"/></svg>',
    next: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 5.600v12.800c0 .8.9 1.3 1.5.8l8.8-6.400c.5-.4.5-1.2 0-1.600L6.5 4.800C5.9 4.3 5 4.8 5 5.600z"/><rect x="16.5" y="4.5" width="3" height="15" rx="1.2"/></svg>',
    close: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg>',
  };
  const fmt = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

  // One element for all songs: iPhones let it go on to the next song only after a tap started it.
  const audio = new Audio();
  audio.preload = "auto";
  let queue = [];
  let index = -1;
  let tapped = false;   // the current song was picked by hand, not reached at the end of another
  let broken = false;   // loading failed, so the next tap has to load the song again
  let seeking = false;
  let hooks = { problem() {} };

  const song = () => queue[index] ?? null;
  const duration = () => (Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : song()?.duration || 0);

  function load(i, { byHand, at = 0 }) {
    index = i; tapped = byHand; broken = false; seeking = false;
    audio.src = song().play_url;
    if (at) audio.addEventListener("loadedmetadata", () => { audio.currentTime = at; }, { once: true });
    start();
    if ("mediaSession" in navigator && window.MediaMetadata) {
      const s = song();
      navigator.mediaSession.metadata = new MediaMetadata({ title: s.title, artist: s.artist || "", album: s.album || "",
        artwork: s.cover ? [{ src: new URL(s.cover, location.href).href }] : [] });
    }
    draw();
  }
  // Rejects when another song was picked meanwhile, or when loading fails; "error" handles the latter.
  function start() { audio.play().catch(() => draw()); }

  function toggle() {
    if (!song()) return;
    if (broken) load(index, { byHand: true, at: audio.currentTime });
    else if (audio.paused) start();
    else audio.pause();
  }
  function next(byHand) {
    if (index + 1 < queue.length) load(index + 1, { byHand });
    else draw();
  }
  function stop() {
    queue = []; index = -1; broken = false;
    audio.pause(); audio.removeAttribute("src"); audio.load();
    if ("mediaSession" in navigator) navigator.mediaSession.metadata = null;
    draw();
  }

  audio.addEventListener("error", async () => {
    const s = song();
    if (!s || !audio.getAttribute("src")) return;
    broken = true;
    draw();
    // The element doesn't say what went wrong, so ask the server for one byte.
    let code = "network";
    try {
      const r = await fetch(s.play_url, { headers: { Range: "bytes=0-0" } });
      code = r.ok ? "format" : (await r.json()).code || (r.status === 404 ? "gone" : "network");
    } catch (e) { /* offline */ }
    if (song() !== s || !broken) return;
    hooks.problem(code, s, tapped);
    if (!tapped && ["too_big", "gone", "format"].includes(code)) next(false); // keep the album going
  });
  audio.addEventListener("ended", () => next(false));
  for (const e of ["play", "pause", "playing", "waiting"]) audio.addEventListener(e, draw);
  for (const e of ["timeupdate", "durationchange", "emptied"]) audio.addEventListener(e, drawTime);

  // ---- the bar ---------------------------------------------------------------------
  const bar = document.createElement("section");
  bar.id = "player"; bar.className = "player"; bar.hidden = true;
  bar.innerHTML = `<div class="player-row">
      <button type="button" class="player-main" id="pl-toggle"></button>
      <div class="player-text"><div class="player-title" id="pl-title" dir="auto"></div><div class="player-sub" id="pl-sub" dir="auto"></div></div>
      <button type="button" class="player-btn" id="pl-next">${ICONS.next}</button>
      <button type="button" class="player-btn" id="pl-close">${ICONS.close}</button></div>
    <div class="player-seek" dir="ltr"><span id="pl-now">0:00</span><input id="pl-seek" type="range" min="0" max="0" value="0" step="1"><span id="pl-total"></span></div>`;
  document.body.append(bar);
  const seek = $("#pl-seek");
  $("#pl-toggle").onclick = toggle;
  $("#pl-next").onclick = () => next(true);
  $("#pl-close").onclick = stop;
  seek.addEventListener("input", () => { seeking = true; drawTime(); });
  seek.addEventListener("change", () => { seeking = false; audio.currentTime = +seek.value; drawTime(); });

  function draw() {
    const s = song();
    bar.hidden = !s;
    document.body.classList.toggle("has-player", !!s);
    const playing = !!s && !audio.paused && !broken;
    // Song rows are drawn again and again by app.js, so mark whatever is on the page now.
    document.querySelectorAll("[data-play]").forEach((b) => {
      const current = !!s && +b.dataset.play === s.id;
      b.innerHTML = current && playing ? ICONS.pause : ICONS.play;
      b.setAttribute("aria-label", T(current && playing ? "pause" : "play"));
      b.closest(".item").classList.toggle("playing", current);
    });
    if (!s) return;
    $("#pl-toggle").innerHTML = playing ? ICONS.pause : ICONS.play;
    $("#pl-toggle").classList.toggle("busy", playing && audio.readyState < 3);
    $("#pl-toggle").setAttribute("aria-label", T(playing ? "pause" : "play"));
    $("#pl-next").setAttribute("aria-label", T("next_song"));
    $("#pl-next").disabled = index + 1 >= queue.length;
    $("#pl-close").setAttribute("aria-label", T("close_player"));
    seek.setAttribute("aria-label", T("seek"));
    $("#pl-title").textContent = s.title;
    $("#pl-sub").textContent = s.artist || "";
    drawTime();
  }
  function drawTime() {
    const total = duration();
    seek.max = Math.floor(total);
    if (!seeking) seek.value = Math.floor(audio.currentTime);
    seek.style.setProperty("--done", `${total ? Math.min(100, (seek.value / Math.floor(total)) * 100) : 0}%`);
    $("#pl-now").textContent = fmt(+seek.value);
    $("#pl-total").textContent = total ? fmt(total) : "";
  }

  // Lock screen and headphone buttons, where Telegram lets the sound go on.
  if ("mediaSession" in navigator) {
    const on = (name, fn) => { try { navigator.mediaSession.setActionHandler(name, fn); } catch (e) { /* not supported */ } };
    on("play", toggle); on("pause", toggle); on("nexttrack", () => next(true));
    on("seekto", (d) => { audio.currentTime = d.seekTime; });
  }

  window.Player = {
    /** problem(code, song, tapped): code is too_big, gone, expired, join, format or network. */
    init(h) { hooks = h; },
    /** Tap on a song's play button: play it and then the rest of the list, or pause it. */
    tap(list, id) {
      if (song()?.id === id) return toggle();
      queue = list;
      load(list.findIndex((s) => s.id === id), { byHand: true });
    },
    pause() { audio.pause(); },
    refresh: draw,
  };
})();
