/*
 * YTV — inside a Twitch extension (Hearthstone Deck Tracker…) only while YTV shows a stream on YouTube with Extensions on.
 * An extension lies over the whole picture, so the mouse and keys land in it, not in Twitch's player: this passes the
 * same things on to YTV as the player does (a scroll for the grid, a sideways swipe, YTV's keys, "the mouse moved"),
 * and nothing else. The extension itself keeps working as usual. It reads and sends nothing else, and does nothing
 * anywhere but inside YouTube.
 */
(() => {
  "use strict";
  const PARENT = "https://www.youtube.com";
  const anc = location.ancestorOrigins;
  if (window === window.top || !anc || !anc.length || anc[anc.length - 1] !== PARENT || ![...anc].includes("https://www.twitch.tv")) return; // (inside YTV's Twitch page, nowhere else)
  const say = (m) => { try { window.top.postMessage({ ytvTw: m }, PARENT); } catch {} };
  let mx = -1, my = -1, last = 0;
  window.addEventListener("mousemove", (e) => {
    if (e.screenX === mx && e.screenY === my) return; mx = e.screenX; my = e.screenY;
    const t = performance.now(); if (t - last > 150) { last = t; say({ move: true }); }
  }, true);
  window.addEventListener("wheel", (e) => {
    if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) { e.preventDefault(); say({ swipe: Math.max(-400, Math.min(400, Math.round(e.deltaX * (e.deltaMode === 1 ? 16 : 1)))) }); return; }
    say({ wheel: Math.max(-400, Math.min(400, Math.round(e.deltaY * (e.deltaMode === 1 ? 16 : 1)))) });
  }, { capture: true, passive: false });
  window.addEventListener("keydown", (e) => {
    const t = e.target;
    if (t && (/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName || "") || t.isContentEditable)) return;
    if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && String(e.key).toLowerCase() === "z") { e.preventDefault(); e.stopImmediatePropagation(); say({ key: "z", code: "KeyZ", shift: false, ctrl: !!e.ctrlKey, meta: !!e.metaKey, alt: false }); return; }
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key.length !== 1 && !/^(Escape|Arrow\w+|Delete|Backspace|Page\w+|F\d+)$/.test(e.key)) return;
    e.preventDefault(); e.stopImmediatePropagation();
    say({ key: e.key.slice(0, 12), code: String(e.code || "").slice(0, 20), shift: e.shiftKey, ctrl: false, meta: false, alt: false });
  }, true);
  let lastUp = 0, lx = -99, ly = -99, sentAt = 0;
  const dbl = () => { const t = performance.now(); if (t - sentAt < 500) return; sentAt = t; say({ dbl: true }); };
  window.addEventListener("dblclick", dbl, true);
  window.addEventListener("pointerup", (e) => {
    if (e.button !== 0 || (e.target && e.target.closest && e.target.closest('button, a, input, select, [role="button"]'))) return;
    const t = performance.now();
    if (t - lastUp < 400 && Math.abs(e.clientX - lx) < 10 && Math.abs(e.clientY - ly) < 10) { lastUp = 0; dbl(); return; }
    lastUp = t; lx = e.clientX; ly = e.clientY;
  }, true);
  // a click on the picture (here: on the extension over it, not on its own buttons): YTV's open side panel closes, as on YouTube
  window.addEventListener("click", (e) => { if (e.button === 0 && !(e.target && e.target.closest && e.target.closest('button, a, input, select, [role="button"]'))) say({ click: true }); }, true);
  // "the mouse rests" (from YTV, through Twitch's page): the pointer hides over the extension too; passed on to the
  // extension's own frame inside this one
  const ORIGIN = "https://www.twitch.tv", EXT_ORIGIN = /^https:\/\/[a-z0-9-]+\.ext-twitch\.tv$/;
  const style = document.createElement("style");
  style.textContent = "html.ytv-idle,html.ytv-idle *{cursor:none!important}.ytv-gone{display:none!important}";
  (document.head || document.documentElement).append(style);
  window.addEventListener("message", (e) => {
    if (e.source !== window.parent || (e.origin !== ORIGIN && !EXT_ORIGIN.test(e.origin))) return; // (only from the frame this one sits in: Twitch's page, or Twitch's extension host)
    const m = e.data && e.data.ytvTw; if (!m || typeof m !== "object" || m.cmd !== "idle") return;
    document.documentElement.classList.toggle("ytv-idle", !!m.on);
    for (const f of document.querySelectorAll("iframe")) { let to = ""; try { to = new URL(f.src).origin; } catch {} if (EXT_ORIGIN.test(to) && f.contentWindow) try { f.contentWindow.postMessage({ ytvTw: { cmd: "idle", on: !!m.on } }, to); } catch {} }
  });
  // Deck Tracker's Bob's Buddy panel stays out of sight (its card pop-ups stay)
  const BOB = /bob'?s\s*buddy/i;
  let bq = 0;
  const hideBob = () => {
    bq = 0;
    if (document.hidden) return; // (nothing to see: not now)
    const w = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT);
    for (let n = w.nextNode(); n; n = w.nextNode()) {
      if (!BOB.test(n.nodeValue || "")) continue;
      let el = n.parentElement;
      while (el && el.parentElement && el.parentElement !== document.body && getComputedStyle(el).position === "static") el = el.parentElement; // (the whole panel: its outermost placed box)
      if (!el || el === document.body) continue;
      const r = el.getBoundingClientRect(); if (r.width > innerWidth * 0.5 || r.height > innerHeight * 0.5) continue; // (never the whole overlay)
      el.classList.add("ytv-gone");
    }
  };
  // ...and the extension's small floating button at the right edge (its menu / logo): only small things right at the edge
  // of the picture, so the deck, the hover areas and the card pop-ups stay
  const hideCorner = () => {
    const W = innerWidth, H = innerHeight;
    for (const n of document.querySelectorAll('button, a, [role="button"], img, svg')) {
      const r = n.getBoundingClientRect();
      if (!r.width || r.width > 90 || r.height > 90 || W - r.right > 40 || r.left < W * 0.6) continue; // (small, and right at the right-hand edge)
      let box = n;
      for (let p = n.parentElement; p && p !== document.body; p = p.parentElement) { const pr = p.getBoundingClientRect(); if (pr.width > 120 || pr.height > 160) break; box = p; }
      if (box.getBoundingClientRect().height < H * 0.3) box.classList.add("ytv-gone");
    }
  };
  const t0 = performance.now();
  const tidy = () => { hideBob(); if (performance.now() - t0 < 120000) hideCorner(); };
  new MutationObserver(() => { if (!bq) bq = setTimeout(tidy, 4000); }).observe(document.documentElement, { childList: true, subtree: true }); // (looked at no more than every 1.5 s)
})();
