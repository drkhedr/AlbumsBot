/* The pop-up with a song's video. YouTube plays inside it; other links and stored files are buttons. */
(() => {
  "use strict";
  const { T } = window.I18N;
  const ORIGIN = "https://www.youtube-nocookie.com";
  let onChange = () => {};
  let frame = null;

  const box = document.createElement("div");
  box.className = "modal"; box.hidden = true;
  box.innerHTML = `<div class="sheet video-sheet" role="dialog" aria-modal="true" aria-labelledby="video-title">
      <div class="video-head"><h3 id="video-title" dir="auto"></h3><button type="button" class="icon" id="video-close">✕</button></div>
      <div id="video-player" style="display:grid"></div>
      <p class="sub" id="video-note" hidden></p>
      <button type="button" class="btn block" id="video-file"></button>
      <button type="button" class="btn ghost block" id="video-link"></button>
    </div>`;
  document.body.append(box);
  const $ = (sel) => box.querySelector(sel);

  function close() {
    if (box.hidden) return;
    box.hidden = true;
    document.body.classList.remove("has-video");
    frame?.remove(); frame = null; // also stops the sound
    onChange();
  }
  box.addEventListener("click", (e) => { if (e.target === box) close(); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") close(); });
  $("#video-close").onclick = close;

  function play({ id, start, vertical }) {
    const q = new URLSearchParams({ autoplay: "1", playsinline: "1", rel: "0", enablejsapi: "1", origin: location.origin, hl: window.I18N.lang });
    if (start) q.set("start", start);
    const f = document.createElement("iframe");
    f.className = `video-frame${vertical ? " vertical" : ""}`;
    f.allow = "autoplay; encrypted-media; fullscreen; picture-in-picture";
    f.referrerPolicy = "strict-origin-when-cross-origin"; // without a referrer YouTube shows error 153
    f.title = T("watch_video");
    // The player reports errors to whoever says it's listening. This is what YouTube's own script does; we don't
    // load that script, so that no outside code runs next to the user's Telegram login.
    f.onload = () => f.contentWindow?.postMessage(JSON.stringify({ event: "listening", id: 1, channel: "widget" }), ORIGIN);
    f.src = `${ORIGIN}/embed/${id}?${q}`;
    frame = f;
    $("#video-player").append(f);
  }
  window.addEventListener("message", (e) => {
    if (!frame || e.origin !== ORIGIN || e.source !== frame.contentWindow) return;
    let data = e.data;
    try { if (typeof data === "string") data = JSON.parse(data); } catch (err) { return; }
    if (data?.event !== "onError") return;
    // Removed, private, or its owner doesn't allow playing it on other sites.
    $("#video-note").hidden = false;
    $("#video-link").classList.remove("ghost");
  });

  window.VideoPopup = {
    /** youtube: { id, start, vertical } or null. onFile is null when there's no stored video. */
    open({ title, youtube, url, onLink, onFile, onChange: changed }) {
      close();
      onChange = changed;
      $("#video-title").textContent = title;
      $("#video-close").setAttribute("aria-label", T("close"));
      $("#video-note").textContent = T("video_blocked");
      $("#video-note").hidden = true;
      $("#video-file").textContent = T("video_get");
      $("#video-file").hidden = !onFile;
      $("#video-file").onclick = () => onFile?.();
      $("#video-link").textContent = T(youtube ? "open_youtube" : "open_link");
      $("#video-link").hidden = !url;
      $("#video-link").classList.add("ghost");
      $("#video-link").onclick = () => { close(); onLink(url); };
      box.hidden = false;
      document.body.classList.add("has-video");
      if (youtube) play(youtube);
      onChange();
    },
    close,
    isOpen: () => !box.hidden,
  };
})();
