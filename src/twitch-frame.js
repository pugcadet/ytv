/*
 * YTV — inside Twitch's player, only when YTV shows it on YouTube (Twitch).
 * Starts the stream right away (pressing Twitch's own Play or "start watching" button when it asks), with sound and in
 * source quality; keeps a live stream from pausing by itself; leaves Twitch's own play/pause, volume and quality controls (and any
 * hover overlays) working; and passes your keys, mouse movement and double-clicks on to YTV. It reads and sends
 * nothing else, and does nothing on Twitch anywhere else.
 */
(() => {
  "use strict";
  const PARENT = "https://www.youtube.com";
  const anc = location.ancestorOrigins;
  if (window === window.top || !anc || anc.length !== 1 || anc[0] !== PARENT) return; // embedded by YouTube (that is, by YTV), nowhere else
  const params = new URLSearchParams(location.search);
  if (location.hostname === "www.twitch.tv" && params.get("ytvfull") !== "1") return; // (on twitch.tv only YTV's full-page stream; Twitch's chat embed is left alone)
  const live = (params.has("channel") && !params.has("video")) || (location.hostname === "www.twitch.tv" && params.get("ytvfull") === "1"), quality = /^[\w]{1,12}$/.test(params.get("ytvq") || "") ? params.get("ytvq") : "chunked";
  let warm = params.get("ytvwarm") === "1" || params.get("ytvprobe") === "1"; // loaded ahead (when you point at a stream): it already plays, muted and out of sight, until YTV says go
  // Twitch's player: sound on, at full volume. (It remembers "muted" for every next stream, so whenever YTV mutes a stream
  // loaded ahead, this is put back: the next one still starts with sound.)
  const soundPref = () => { try { localStorage.setItem("video-muted", JSON.stringify({ default: false })); } catch {} }; // (the volume is yours: Twitch's slider)
  soundPref();
  const say = (m) => { try { window.parent.postMessage({ ytvTw: m }, PARENT); } catch {} };
  const video = () => (location.hostname === "www.twitch.tv" && document.querySelector(".video-player video")) || document.querySelector("video"); // (on Twitch's full page: the stream's own picture, not a preview elsewhere on the page)
  // Volume levelling (Settings → Twitch): Twitch levels nothing, so a quiet stream stays quiet. "auto" listens to the
  // stream and keeps it near YouTube's loudness, lifting quiet ones and lowering loud ones slowly (no pumping), ignoring
  // silence; a number lifts it by that many dB. A gentle compressor smooths it first, a limiter keeps it from clipping.
  // All here in your browser. It's wired up only once the browser lets sound play (a graph that can't start yet would
  // mean silence), and each video element once. Your volume slider still works: what you set is left out of the measuring.
  const LV = new URLSearchParams(location.search).get("ytvloud") || "0";
  const AUTO = LV === "auto", LOUD = AUTO ? 1 : Math.max(0, Math.min(12, parseInt(LV, 10) || 0));
  const TARGET = -20, MAX_UP = 15, MAX_DOWN = -10, GATE = -52; // (dBFS of the stream's average level; -20 sits close to YouTube's)
  let actx = null, meter = null, lift = null, avg = null, buf = null; const wired = new WeakSet();
  const loudWire = () => {
    if (!LOUD) return;
    const v = video(); if (!v || wired.has(v)) return;
    try {
      if (!actx) actx = new AudioContext();
      if (actx.state !== "running") { actx.resume().catch(() => {}); return; } // (next time round, once it runs)
      const src = actx.createMediaElementSource(v), comp = actx.createDynamicsCompressor(), lim = actx.createDynamicsCompressor();
      lift = actx.createGain();
      comp.threshold.value = -28; comp.knee.value = 12; comp.ratio.value = 3; comp.attack.value = 0.01; comp.release.value = 0.35;
      lift.gain.value = AUTO ? 1 : Math.pow(10, LOUD / 20);
      lim.threshold.value = -2; lim.knee.value = 0; lim.ratio.value = 20; lim.attack.value = 0.002; lim.release.value = 0.12;
      src.connect(comp); comp.connect(lift); lift.connect(lim); lim.connect(actx.destination);
      if (AUTO) { meter = actx.createAnalyser(); meter.fftSize = 2048; buf = new Float32Array(meter.fftSize); comp.connect(meter); lvlStart(); }
      wired.add(v);
    } catch {}
  };
  // ten times a second: how loud is it (before your volume), and ease the lift toward the target
  let lvlTick = 0;
  const level = () => {
    if (!AUTO || !meter || document.hidden) return;
    if (heard >= 20 && (++lvlTick % 3)) return; // (settled: 4 times a second is plenty for an average over seconds)
    const v = video(); if (!v || v.paused || v.muted || !(v.volume > 0.01)) return;
    meter.getFloatTimeDomainData(buf);
    let sum = 0; for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
    const db = 10 * Math.log10(sum / buf.length + 1e-12) - 20 * Math.log10(v.volume);
    if (db < GATE) return; // (silence and pauses don't count)
    // The first two seconds of sound settle it quickly (a quick average, big steps); after that it moves gently, as
    // before. A streamer's level is remembered here, so next time it starts right away at the right loudness.
    heard++;
    const quick = heard < 20;
    avg = avg == null ? db : avg + (db - avg) * (quick ? 0.25 : db > avg ? 0.04 : 0.02);
    const want = Math.max(MAX_DOWN, Math.min(MAX_UP, TARGET - avg));
    const now = 20 * Math.log10(lift.gain.value || 1), step = quick ? 2.5 : want < now ? 0.35 : 0.12; // (down a little quicker than up)
    lift.gain.setTargetAtTime(Math.pow(10, (now + Math.max(-step * 3, Math.min(step, want - now))) / 20), actx.currentTime, quick ? 0.08 : 0.25);
    if (heard % 50 === 0 && LVL_KEY) try { localStorage.setItem(LVL_KEY, String(Math.round(avg * 10) / 10)); } catch {}
  };
  // (whose stream this is, for remembering its level)
  const LVL_WHO = (params.get("channel") || (location.hostname === "www.twitch.tv" ? location.pathname.split("/")[1] : "") || "").toLowerCase();
  const LVL_KEY = /^[a-z0-9_]{2,25}$/.test(LVL_WHO) ? "ytvlvl:" + LVL_WHO : "";
  let heard = 0;
  const lvlStart = () => { // a streamer heard before: start at their level straight away
    if (!AUTO || !lift || !LVL_KEY) return;
    let saved = NaN; try { saved = parseFloat(localStorage.getItem(LVL_KEY)); } catch {}
    if (!Number.isFinite(saved)) return;
    avg = saved; heard = 20; lift.gain.value = Math.pow(10, Math.max(MAX_DOWN, Math.min(MAX_UP, TARGET - saved)) / 20);
  };
  if (AUTO) setInterval(level, 100);
  if (LOUD) {
    let lwN = 0; setInterval(() => { const v = video(); if (v && wired.has(v) && (++lwN % 4)) return; loudWire(); }, 1500); // (wired: checked every 6 s for a new video instead)
    for (const t of ["pointerdown", "keydown", "playing"]) document.addEventListener(t, loudWire, true);
  }
  // Extensions (Settings → Twitch): YTV then shows Twitch's full page here instead of its bare player, because only the
  // full page loads a streamer's extensions (Hearthstone Deck Tracker…). Everything on the page but the player is hidden
  // and the player fills the frame.
  const PROBE = params.get("ytvprobe") === "1"; // (YTV only wants to know whether this streamer uses extensions: silent, lowest quality)
  const WANT_SAVE = { chunked: "chunked", "1080p60": "1080p60", "720p60": "720p60", "720p30": "720p30", "480p30": "480p30", "360p30": "360p30" };
  const FULL = location.hostname === "www.twitch.tv"; // (only reached with ?ytvfull=1, above)
  if (FULL) {
    document.documentElement.classList.add("ytv-full");
    // Twitch's site remembers a quality per browser: set it to yours before its player starts, so it begins there
    try { if (WANT_SAVE[quality]) localStorage.setItem("video-quality", JSON.stringify({ default: WANT_SAVE[quality] })); } catch {}
    // ...and full volume, not muted, as the light player starts (YTV's volume and levelling then work the same on both)
    if (!PROBE) try { localStorage.setItem("volume", "1"); localStorage.setItem("video-muted", JSON.stringify({ default: false })); } catch {}
    // Does this streamer use extensions? Told to YTV as soon as one shows, or "none" after 20 s of playing without any:
    // YTV remembers it, and plays streamers without extensions in Twitch's light player from then on.
    let playingAt = 0;
    const look4ext = setInterval(() => {
      const n = [...document.querySelectorAll("iframe")].filter((f) => { try { return /(^|\.)ext-twitch\.tv$/.test(new URL(f.src).hostname); } catch { return false; } }).length;
      const v = video(); if (v && !v.paused && v.readyState > 2 && !playingAt) playingAt = performance.now();
      // (Twitch only brings a streamer's extensions in once the stream plays, so the look out of sight plays it too:
      // silent, at the lowest quality, and only until the answer is in)
      say({ xs: { probe: PROBE, frames: document.querySelectorAll("iframe").length, ext: n, playing: !!playingAt, t: Math.round(performance.now() / 1000) } }); // (for YTV's temporary Extensions status box)
      if (n) { clearInterval(look4ext); say({ ext: n }); } else if (playingAt && performance.now() - playingAt > 25000) { clearInterval(look4ext); say({ ext: 0 }); }
    }, 1500);
  }
  // a live stream has no pause; YTV's full screen is the one that counts (it keeps YTV's own UI)
  const style = document.createElement("style");
  style.textContent = "" + // (Twitch's own play/pause and volume, bottom left, stay)
    '[data-a-target="player-fullscreen-button"],[data-a-target="player-theatre-mode-button"],button[aria-label^="Theatre"],' +
    // Follow, Subscribe and Gift a Sub (and Twitch's logo link) on the player: not needed here
    '[data-a-target*="follow-button"],[data-a-target*="subscribe-button"],[data-a-target*="gift"],[data-test-selector*="follow-button"],[data-test-selector*="subscribe-button"],[data-test-selector*="gift"],[data-a-target="player-twitch-logo-button"],[data-a-target="player-stream-info-social-panel"],.ytv-hide{display:none!important}' +
    // Twitch's own top bar (picture, title, game: YTV's top bar shows those) and its big Play button and blurred
    // preview while starting (YTV presses Play itself) stay out of sight
    '.video-player__overlay .top-bar,[data-a-target="player-overlay-preview-background"]{display:none!important}[data-a-target="player-overlay-play-button"]{opacity:0!important}' +
    // while YTV picks the quality for you, Twitch's settings menu stays out of sight
    'html.ytv-q [data-a-target="player-settings-menu"],html.ytv-q [role="menu"]{opacity:0!important;pointer-events:none!important}' +
    // YTV's UI went away (the mouse rests): Twitch's own controls and the pointer go with it, and come back with it
    'html.ytv-idle .video-player__overlay [data-a-target="player-controls"],html.ytv-idle .player-controls,html.ytv-idle .video-player__overlay .top-bar{opacity:0!important;transition:opacity .25s ease!important}' +
    // Twitch's full page (for extensions): only the player shows, filling the frame
    'html.ytv-full,html.ytv-full body{overflow:hidden!important;background:#000!important}html.ytv-full body *{visibility:hidden!important}' +
    'html.ytv-full .video-player,html.ytv-full .video-player *{visibility:visible!important}' +
    'html.ytv-full .video-player{position:fixed!important;inset:0!important;width:100vw!important;height:100vh!important;max-width:none!important;max-height:none!important;z-index:2147483000!important;margin:0!important;padding:0!important}' +
    // every box between the player and the picture fills it too (Twitch sizes them for its own page, which left a black frame)
    'html.ytv-full .video-player .video-player__container,html.ytv-full .video-player .video-ref,html.ytv-full .video-player [data-a-target="video-ref"],html.ytv-full .video-player .video-player__default-player{position:absolute!important;inset:0!important;width:100%!important;height:100%!important;max-width:none!important;max-height:none!important;padding:0!important;margin:0!important;transform:none!important}' +
    'html.ytv-full .video-player video{position:absolute!important;inset:0!important;width:100%!important;height:100%!important;max-height:none!important;object-fit:contain!important;object-position:50% 50%!important;margin:0!important;transform:none!important}' +
    'html.ytv-full .video-player .video-player__overlay{position:absolute!important;inset:0!important;height:100%!important;max-height:none!important}' +
    // the rest of Twitch's page is taken out entirely (not only hidden), so the browser doesn't lay it out or draw it
    // what Twitch's page puts over the picture besides the stream and its extensions: predictions and bets with channel
    // points, point claims, polls, hype trains, community highlights, celebrations, notices
    'html.ytv-full .video-player [class*="prediction" i],html.ytv-full .video-player [data-test-selector*="prediction" i],html.ytv-full .video-player [class*="community-points" i],html.ytv-full .video-player [class*="channel-points" i],html.ytv-full .video-player [data-test-selector*="community-points" i],' +
    'html.ytv-full .video-player [class*="community-highlight" i],html.ytv-full .video-player [class*="hype-train" i],html.ytv-full .video-player [class*="poll" i]:not([class*="extension" i]),html.ytv-full .video-player [class*="celebration" i],html.ytv-full .video-player [class*="toast" i],' +
    // Twitch's own extension buttons over the picture (the little icons at the right that open an extension's details)
    'html.ytv-full [class*="extension" i][class*="taskbar" i],html.ytv-full [data-test-selector*="extension-taskbar" i],html.ytv-full [data-a-target*="extension-taskbar" i],html.ytv-full [class*="extension" i][class*="dock" i],html.ytv-full [class*="extension" i][class*="menu" i],html.ytv-full [class*="extension" i][class*="popover" i],html.ytv-full [class*="extension-icon" i],' +
    // Twitch's own floating buttons for its page (open / close the chat beside the stream, and the like)
    'html.ytv-full [data-a-target="right-column__toggle-collapse-btn"],html.ytv-full [class*="toggle-visibility" i],html.ytv-full [class*="right-column__toggle" i],' +
    'html.ytv-full .ReactModalPortal,html.ytv-full [data-a-target="tw-toast"],html.ytv-full [class*="toast-manager" i]{display:none!important}' +
    'html.ytv-full .side-nav,html.ytv-full #sideNav,html.ytv-full [data-a-target="side-nav-bar"],html.ytv-full .top-nav,html.ytv-full nav[data-a-target="top-nav-container"],html.ytv-full .right-column,html.ytv-full .channel-root__right-column,html.ytv-full [data-a-target="right-column-chat-bar"],html.ytv-full .channel-root__info,html.ytv-full .channel-info-content,html.ytv-full footer{display:none!important}' +
    'html.ytv-idle,html.ytv-idle *{cursor:none!important}' +
    'html.ytv-idle.ytv-cb,html.ytv-idle.ytv-cb *{cursor:url("data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7") 0 0,none!important}';
  const hideWatchOn = () => { for (const b of document.querySelectorAll("button:not(.ytv-hide), a:not(.ytv-hide)")) if (/^watch on twitch$/i.test((b.textContent || "").trim())) b.classList.add("ytv-hide"); };
  (document.head || document.documentElement).append(style);
  let started = false, lastTry = 0, unmuted = false, held = false, soundTries = 0; // held: you paused it with Space (only then does a live stream stay paused)
  const START_BUTTONS = ['[data-a-target="player-overlay-mature-accept"]', '[data-a-target*="mature"] button', 'button[data-a-target*="mature"]', '[data-a-target*="start-watching"]', '[data-test-selector*="start-watching"]',
    '[data-a-target*="content-classification"] button', '[data-test-selector*="content-classification"] button', '[data-a-target*="gate"] button', '[data-test-selector*="gate"] button', '[data-a-target="player-overlay-play-button"]'];
  const START_WORDS = /start watching|begin watching|watch now|i understand|continue|kijken|begin met|starten|afspelen|ansehen|regarder|^play$|^watch$/i;
  const startButton = () => {
    for (const sel of START_BUTTONS) { const b = document.querySelector(sel); if (b && b.offsetParent !== null) return b; }
    // anything else over the picture that asks for a click to start (the adult-content notice comes in many wordings)
    for (const b of document.querySelectorAll("button")) {
      if (b.closest('[data-a-target="player-controls"], [data-a-target*="extension"], [data-test-selector*="extension"], [class*="extension"]') || b.offsetParent === null) continue;
      const t = (b.getAttribute("aria-label") || b.textContent || "").trim();
      if (t && t.length < 40 && START_WORDS.test(t)) return b;
    }
    return null;
  };
  const kick = () => {
    if (held) return; // paused with Space: leave it
    const sb = startButton(); if (sb) { sb.click(); return; } // "start watching" (adult content notice) and Play, as you would
    const v = video();
    if (!v) return;
    if (warm) { if (!v.muted) { v.muted = true; setTimeout(soundPref, 0); setTimeout(soundPref, 400); } if (v.paused && v.readyState > 0 && performance.now() - lastTry > 300) { lastTry = performance.now(); v.play().catch(() => {}); } return; } // silent until it's wanted
    // sound on from the very start (not muted first, then on): as soon as the player is there
    if (v.muted && !unmuted && soundTries < 3) { // (if the browser says no, it stays muted and YTV tells you)
      soundTries++; const wasOn = !v.paused; v.muted = false; soundPref();
      const noSound = () => { unmuted = true; v.muted = true; v.play().catch(() => {}); say({ playing: true, muted: true }); };
      if (wasOn) setTimeout(() => { if (v.paused) noSound(); }, 150);
      else { lastTry = performance.now(); v.play().catch((e) => { if (e && e.name === "NotAllowedError") noSound(); }); }
    }
    if (!v.paused && v.readyState > 2) {
      if (!v.muted) unmuted = true; // playing with sound: from now on the sound is yours (Twitch's mute stays muted)
      if (!started) { started = true; say({ playing: true, muted: v.muted }); setTimeout(pickQuality, 600); setTimeout(checkQuality, 4000); setTimeout(checkQuality, 10000); setTimeout(checkQuality, 20000); }
      return;
    }
    if (v.paused && performance.now() - lastTry > 300) { lastTry = performance.now(); v.play().catch((e) => { if (e && e.name === "NotAllowedError") { v.muted = true; v.play().catch(() => {}); } }); }
  };
  // Twitch ignores a saved quality in its player: pick it in its own settings menu, out of sight, once the stream plays
  const QUALITY_MATCH = { chunked: (t) => /\(source\)/i.test(t), "1080p60": (t) => /^1080p60/i.test(t), "720p60": (t) => /^720p60/i.test(t), "720p30": (t) => /^720p(?!60)/i.test(t), "480p30": (t) => /^480p/i.test(t), "360p30": (t) => /^360p/i.test(t), auto: (t) => /^auto/i.test(t) };
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const pickQuality = async () => {
    if (quality === "keep" || !QUALITY_MATCH[quality]) return;
    const gear = document.querySelector('[data-a-target="player-settings-button"]'); if (!gear) return;
    document.documentElement.classList.add("ytv-q");
    try {
      gear.click(); await wait(250);
      const item = document.querySelector('[data-a-target="player-settings-menu-item-quality"]'); if (!item) return;
      item.click(); await wait(250);
      const labels = [...document.querySelectorAll('input[type=radio][data-a-target="tw-radio"]')].map((r) => [r, document.querySelector(`label[for="${window.CSS.escape(r.id)}"]`)]).filter(([, l]) => l);
      const hit = labels.find(([, l]) => QUALITY_MATCH[quality](l.textContent.replace(/\s+/g, " ").trim()));
      if (hit && !hit[0].disabled) hit[1].click();
      else if (hit && hit[0].disabled) say({ qualityLocked: true }); // Twitch only gives higher quality to people logged in to twitch.tv
    } finally {
      await wait(150);
      if (document.querySelector('[data-a-target="player-settings-menu"]')) gear.click(); // close the menu again
      await wait(100); document.documentElement.classList.remove("ytv-q");
    }
  };
  // the pick didn't take (on Twitch's full page the menu can come late): try again while the picture is clearly smaller
  // than asked for
  const WANT_H = { chunked: 1080, "1080p60": 1080, "720p60": 720, "720p30": 720, "480p30": 480, "360p30": 360 };
  const checkQuality = () => { const v = video(), want = WANT_H[quality]; if (!v || !want || !v.videoHeight || warm) return; if (v.videoHeight < want - 100) pickQuality(); };
  let q = 0;
  // Twitch's player changes its page many times a second: until the stream plays, look every frame; after that, at most
  // twice a second (enough for a notice that pops up mid-stream), so a long stream costs next to nothing
  let lastLook = 0;
  let narrow = false;
  // the extensions over the picture get "the mouse rests" too, so the pointer hides over them as well
  const EXT_ORIGIN = /^https:\/\/[a-z0-9-]+\.ext-twitch\.tv$/;
  const toExtensions = (m) => { for (const f of document.querySelectorAll("iframe")) { let to = ""; try { to = new URL(f.src).origin; } catch {} if (EXT_ORIGIN.test(to) && f.contentWindow) try { f.contentWindow.postMessage({ ytvTw: m }, to); } catch {} } };
  // The boxes the player sits in on Twitch's page clip it to the size it had there (that was the black block under the
  // picture). They're told not to clip, move or contain it, so the player can fill the frame. Twitch redraws them now
  // and then, so this is done again whenever the player changes, and every 2 s for the first minute.
  // any other button Twitch floats over its player that isn't the player's own (its control bar): chat, close, expand…
  const STRAY = /chat|close|dismiss|expand|collapse|theat|popout|sidebar|follow|subscribe|gift|share|report/i;
  const hideStrays = (p) => {
    for (const b of p.querySelectorAll('button, [role="button"]')) {
      if (b.closest('[data-a-target="player-controls"], [data-a-target="player-settings-menu"], [role="menu"]') || b.classList.contains("ytv-stray")) continue;
      const lab = (b.getAttribute("aria-label") || "") + " " + (b.getAttribute("data-a-target") || "") + " " + (b.title || "");
      if (STRAY.test(lab)) { b.classList.add("ytv-stray"); b.style.setProperty("display", "none", "important"); }
    }
  };
  const freePlayer = () => {
    const p = document.querySelector(".video-player"); if (!p) return;
    hideStrays(p);
    for (let n = p.parentElement; n && n !== document.documentElement; n = n.parentElement) {
      for (const [k, v] of [["overflow", "visible"], ["transform", "none"], ["contain", "none"], ["filter", "none"], ["clip-path", "none"], ["will-change", "auto"], ["max-height", "none"]])
        if (n.style.getPropertyValue(k) !== v) n.style.setProperty(k, v, "important");
    }
  };
  if (FULL) { const fp = setInterval(freePlayer, 2000); setTimeout(() => clearInterval(fp), 60000); }
  const look = () => {
    q = 0; lastLook = performance.now(); kick(); hideWatchOn();
    // on Twitch's full page, once the stream plays, only the player is watched (the rest of the page, its chat above
    // all, changes all the time and is none of YTV's business); Twitch's chat and side bar are folded away once
    if (FULL) freePlayer();
    if (FULL && started && !narrow) { const p = document.querySelector(".video-player"); if (p) { narrow = true; obs.disconnect(); obs.observe(p, { childList: true, subtree: true });
      for (const sel of ['[data-a-target="right-column__toggle-collapse-btn"]', '[data-a-target="side-nav-arrow"]']) { const b = document.querySelector(sel); if (b && b.getAttribute("aria-label") && !/expand/i.test(b.getAttribute("aria-label"))) b.click(); } } }
  };
  const obs = new MutationObserver(() => { if (q) return; if (!started || warm) q = requestAnimationFrame(look); else q = setTimeout(look, Math.max(0, 500 - (performance.now() - lastLook))); });
  const onMedia = (e) => { kick(); if (live && started && e.type === "pause" && !warm && !held) setTimeout(() => { const v = video(); if (v && v.paused && !held) v.play().catch(() => {}); }, 50); }; // live never pauses by itself (only with Space)
  const begin = () => { obs.observe(document.documentElement, { childList: true, subtree: true }); for (const ev of ["playing", "loadeddata", "pause", "canplay"]) document.addEventListener(ev, onMedia, true); kick(); };
  if (document.documentElement) begin(); else document.addEventListener("readystatechange", begin, { once: true });
  setInterval(() => { if (warm || !started || (video() && video().muted && !unmuted)) kick(); }, 150);
  say({ hello: true, warm }); // (if YTV already wants this one playing, it answers "go")
  // a past broadcast: where you are, every 10 s while it plays (YTV picks it up there next time)
  if (params.has("video")) setInterval(() => { const v = video(); if (v && !v.paused && !warm && v.currentTime > 0) say({ vt: Math.round(v.currentTime), vd: Math.round(Number.isFinite(v.duration) ? v.duration : 0) }); }, 10000);
  // a click on the picture would pause a live stream: not here. Double-click: YTV's full screen.
  // A click on the picture itself (not Twitch's buttons) is passed to YTV too: it closes YTV's open list, as on YouTube.
  window.addEventListener("click", (e) => {
    const pic = e.target && e.target.closest && (e.target.closest('[data-a-target="player-overlay-click-handler"], video') ||
      (location.hostname === "www.twitch.tv" && e.target.closest(".video-player") && !e.target.closest('button, a, input, [role="button"], [role="menu"], [data-a-target="player-controls"]'))); // (Twitch's full page: anywhere on the picture but its buttons)
    if (pic && e.button === 0) say({ click: true });
    if (live && pic) { e.preventDefault(); e.stopImmediatePropagation(); }
  }, true);
  window.addEventListener("dblclick", (e) => { e.preventDefault(); e.stopImmediatePropagation(); say({ dbl: true }); }, true);
  // Twitch's own full-screen button: YTV's full screen instead (the player itself isn't allowed to go full screen)
  window.addEventListener("click", (e) => {
    const b = e.target && e.target.closest && e.target.closest('[data-a-target="player-fullscreen-button"]');
    if (b) { e.preventDefault(); e.stopImmediatePropagation(); say({ dbl: true }); }
  }, true);
  // a scroll down over the stream opens YTV's grid of videos (as over a YouTube video)
  // (every step of it: YTV pulls the grid up with resistance, and a fast flick bounces back)
  // sideways (two fingers): YTV's swipe to the next / previous video. Kept from Twitch and from the browser's own
  // back gesture, as over a YouTube video
  window.addEventListener("wheel", (e) => {
    if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) { e.preventDefault(); say({ swipe: Math.max(-400, Math.min(400, Math.round(e.deltaX * (e.deltaMode === 1 ? 16 : 1)))) }); return; }
    say({ wheel: Math.max(-400, Math.min(400, Math.round(e.deltaY * (e.deltaMode === 1 ? 16 : 1)))) });
  }, { capture: true, passive: false });
  // Twitch's own mute button (and its volume): yours, YTV never turns the sound back on after it
  window.addEventListener("click", (e) => { if (e.target && e.target.closest && e.target.closest('[data-a-target="player-mute-unmute-button"], [data-a-target="player-volume-slider"], .volume-slider__slider-container')) unmuted = true; }, true);
  window.addEventListener("pointerdown", (e) => { if (e.target && e.target.closest && e.target.closest('[data-a-target="player-mute-unmute-button"], [data-a-target="player-volume-slider"], .volume-slider__slider-container')) unmuted = true; }, true);
  // Twitch's own Play/Pause button: a pause there stays (as with Space); its Play plays again
  window.addEventListener("click", (e) => {
    if (!(e.target && e.target.closest && e.target.closest('[data-a-target="player-play-pause-button"]'))) return;
    const v = video(); held = !!(v && !v.paused); say({ paused: held });
  }, true);
  // only a real move of the mouse wakes YTV's UI: Chrome also sends "moves" when the page changes under a still
  // pointer (Twitch's player changes all the time), and those would keep popping it up, also in full screen
  let lastMove = 0, mx = -1, my = -1;
  window.addEventListener("mousemove", (e) => {
    if (e.screenX === mx && e.screenY === my) return;
    mx = e.screenX; my = e.screenY;
    const t = performance.now(); if (t - lastMove > 150) { lastMove = t; say({ move: true }); }
  }, true);
  // keys pressed while the player has the focus belong to YTV (its shortcuts work everywhere, also over the stream)
  window.addEventListener("keydown", (e) => {
    const t = e.target;
    if (t && (/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName || "") || t.isContentEditable)) return;
    if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && String(e.key).toLowerCase() === "z") { e.preventDefault(); e.stopImmediatePropagation(); say({ key: "z", code: "KeyZ", shift: false, ctrl: !!e.ctrlKey, meta: !!e.metaKey, alt: false }); return; } // Cmd/Ctrl+Z: YTV's undo
    if (e.ctrlKey || e.metaKey || e.altKey) return; // the browser's own shortcuts stay the browser's
    if (e.key.length !== 1 && !/^(Escape|Arrow\w+|Delete|Backspace|Page\w+|F\d+)$/.test(e.key)) return;
    e.preventDefault(); e.stopImmediatePropagation();
    say({ key: e.key.slice(0, 12), code: String(e.code || "").slice(0, 20), shift: e.shiftKey, ctrl: false, meta: false, alt: false });
  }, true);
  window.addEventListener("message", (e) => {
    if (e.origin !== PARENT || !e.data || typeof e.data !== "object" || !e.data.ytvTw || typeof e.data.ytvTw !== "object") return;
    const c = e.data.ytvTw, v = video();
    if (c.cmd === "curnudge") { document.documentElement.classList.toggle("ytv-cb"); return; } // (the pointer set again after a Mac swipe)
    if (c.cmd === "idle") { document.documentElement.classList.toggle("ytv-idle", !!c.on); if (FULL) toExtensions({ cmd: "idle", on: !!c.on }); return; }
    if (c.cmd === "go") { if (warm) { warm = false; unmuted = false; soundTries = 0; started = false; soundPref(); kick(); } say({ going: true }); return; }
    if (!v) return;
    if (c.cmd === "mute") { v.muted = !!c.on; unmuted = true; }
    else if (c.cmd === "mutetoggle") { v.muted = !v.muted; unmuted = true; say({ muted: v.muted }); } // (M: from however it is now, also after Twitch's own button)
    else if (c.cmd === "toggle") { if (v.paused) { held = false; v.play().catch(() => {}); } else { held = true; v.pause(); } say({ paused: held, said: true }); }
    else if (c.cmd === "pause") { held = true; v.pause(); }
    else if (c.cmd === "play") { held = false; v.play().catch(() => {}); }
  });
})();
