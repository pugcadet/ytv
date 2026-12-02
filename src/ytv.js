/*
 * YTV — watch YouTube like TV.
 *
 * Collections are "channels": each mixes searches (topics, subjects), creators and optionally
 * your home feed. Picking one plays its videos one after another, full screen.
 *
 * How it works:
 *  - Lineups: YTV asks YouTube for the same pages you would open (a search, a creator's Videos
 *    tab, your home page) and reads the video list from the data YouTube puts in those pages.
 *    These requests only ever go to youtube.com itself (enforced in ytFetch and by verify.py),
 *    from the YouTube tab, exactly like browsing there. Nothing is sent anywhere else.
 *  - Playback: YouTube's normal player on the watch page (YouTube refuses embedded players on
 *    youtube.com — error 152-4). YTV makes that player fill the screen, draws its controls on
 *    top, and loads videos into the same player via main-world.js, so nothing reloads.
 */
(() => {
  "use strict";
  if (window.__ytvLoaded) return;
  window.__ytvLoaded = true;
  if (window !== window.top || location.origin !== "https://www.youtube.com" || location.pathname.startsWith("/embed/")) return;

  const SW = globalThis.SW;
  const ID_RE = /^[\w-]{11}$/;
  const TW_RE = /^tw:[a-z0-9_]{2,25}$/; // a Twitch stream in a YTV list ("tw:" + the streamer's name)
  const isItem = (id) => ID_RE.test(id) || TW_RE.test(id);

  // =====================================================================================
  // YouTube data
  // =====================================================================================
  // Reading YouTube's data lives in yt-data.js (one request function, locked to youtube.com).
  const { fetchPage: ytFetch, embeddedJson, extractVideos } = SW.yt;

  // YouTube's own search filters: videos only, optionally uploaded this year / month / week.
  const SEARCH_SP = { any: "EgIQAQ%253D%253D", year: "EgQIBRAB", month: "EgQIBBAB", week: "EgQIAxAB" };
  const spFor = (col) => SEARCH_SP[(col && col.maxAge) || "any"] || SEARCH_SP.any;
  const sourcesOf = (col) => [
    ...col.subjects.map((q) => ({ label: q, path: `/results?search_query=${encodeURIComponent(q)}&sp=${spFor(col)}` })),
    ...col.channels.map((c) => c.startsWith("@") || c.startsWith("channel/")
      ? { label: c, path: `/${c}/videos`, creator: c }
      : { label: c, path: `/results?search_query=${encodeURIComponent(c)}&sp=${spFor(col)}` }),
    ...(col.home ? [{ label: "Home feed", path: "/" }] : []),
  ];

  const readSource = async (src) => {
    if (src.creator) { // a creator's Videos tab: YouTube leaves the name off each video, so add it
      const pg = await SW.yt.pageVideos(src.path);
      return pg.videos.map((v) => ({ ...v, channel: (v.channel && !SW.yt.isStat(v.channel) ? v.channel : "") || pg.title || (src.creator.startsWith("@") ? src.creator : ""), creator: v.creator || src.creator }));
    }
    return SW.yt.videosAt(src.path);
  };

  // =====================================================================================
  // Lineups (cached for a few hours), with creator blocking and "never again" skipping
  // =====================================================================================
  let cfg = null;
  const CACHE_MS = 4 * 3600 * 1000;
  const lsGet = (k, d) => { try { return JSON.parse(localStorage.getItem(k) || "null") ?? d; } catch { return d; } };
  const lsSet = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} };
  // Problems YTV runs into are kept (the last 30) for the health check's report, so they can be fixed.
  const logErr = (where, err) => {
    try {
      const list = lsGet("ytv:errors", []).slice(-29);
      list.push({ at: new Date().toISOString(), where: String(where).slice(0, 60), msg: String((err && (err.stack || err.message)) || err).slice(0, 600) });
      lsSet("ytv:errors", list);
    } catch {}
  };
  window.addEventListener("error", (e) => { if (/ytv\.js|yt-data\.js|common\.js/.test(e.filename || "")) logErr("uncaught", e.error || e.message); });
  window.addEventListener("unhandledrejection", (e) => { const r = e.reason; if (r && /ytv\.js|yt-data\.js/.test(String(r.stack || ""))) logErr("promise", r); });
  const skipped = new Set(lsGet("hush:tv:skip", []).filter((x) => ID_RE.test(x)));
  // Creators found to post music (YouTube's category says so once a video plays) stay out of the lineups.
  const musicBy = new Set(lsGet("hush:tv:musicby", []).filter((x) => typeof x === "string" && x));
  const musicLike = (v) => !!v && (SW.yt.isMusic(v) || (!!creatorKey(v.creator) && musicBy.has(creatorKey(v.creator))) || (!!creatorKey(v.channel) && musicBy.has(creatorKey(v.channel))));
  try { localStorage.removeItem("ytv:hsdecks"); } catch {} // (1.62's Hearthstone decks: no longer used)
  const played = new Set(JSON.parse(sessionStorage.getItem("hush:tv:played") || "[]").filter((x) => ID_RE.test(x)));
  const remember = (id) => { played.add(id); try { sessionStorage.setItem("hush:tv:played", JSON.stringify([...played].slice(-300))); } catch {} };

  const creatorKey = (s) => String(s || "").toLowerCase().replace(/^@/, "").trim();
  // Hidden creators. YouTube names a creator in several ways (an @handle, a channel id, a display name), and a list
  // often only carries one of them: every pair YTV sees together is remembered, so hiding one name hides them all.
  const creatorAlias = new Map(Object.entries(lsGet("ytv:alias", {})).filter(([k, v]) => typeof k === "string" && Array.isArray(v)).map(([k, v]) => [k, new Set(v.filter((x) => typeof x === "string").slice(0, 8))]));
  let aliasT = 0;
  const learnAlias = (v) => {
    const a = creatorKey(v.creator), b = v.channel && !SW.yt.isStat(v.channel) ? creatorKey(v.channel) : "";
    if (!a || !b || a === b || (creatorAlias.has(a) && creatorAlias.get(a).has(b))) return;
    for (const [x, y] of [[a, b], [b, a]]) { const s = creatorAlias.get(x) || new Set(); s.add(y); if (s.size > 8) s.delete(s.values().next().value); creatorAlias.set(x, s); }
    if (creatorAlias.size > 4000) for (const k of [...creatorAlias.keys()].slice(0, creatorAlias.size - 4000)) creatorAlias.delete(k);
    clearTimeout(aliasT); aliasT = setTimeout(() => lsSet("ytv:alias", Object.fromEntries([...creatorAlias].map(([k, s]) => [k, [...s]]))), 3000);
  };
  // Settings → Your channels: hide a creator on every channel (default), or only on the one you hid them on
  let blockMemo = { cfg: null, all: null, per: new WeakMap() };
  const blockedSet = (col) => {
    if (blockMemo.cfg !== cfg) blockMemo = { cfg, all: null, per: new WeakMap() };
    if (cfg && cfg.tv.hideEverywhere && !col.feed && !col.watchLater) return blockMemo.all || (blockMemo.all = new Set([...(cfg.tv.homeBlocked || []), ...cfg.tv.collections.flatMap((c) => c.blocked)].map(creatorKey).filter(Boolean)));
    const list = Array.isArray(col.blocked) ? col.blocked : [];
    let s = blockMemo.per.get(list); if (!s) { s = new Set(list.map(creatorKey).filter(Boolean)); blockMemo.per.set(list, s); }
    return s;
  };
  const isBlocked = (col, v) => {
    if (!v || v.tw || !col || col.twitch) return false;
    learnAlias(v);
    const keys = blockedSet(col);
    if (!keys.size) return false;
    for (const k of [creatorKey(v.creator), creatorKey(v.channel)]) {
      if (!k) continue;
      if (keys.has(k)) return true;
      const al = creatorAlias.get(k); if (al) for (const x of al) if (keys.has(x)) return true;
    }
    return false;
  };
  // Videos YTV has played before (kept across sessions, for "skip videos I've seen").
  const seen = new Set(lsGet("hush:tv:seen", []).filter((x) => ID_RE.test(x)));
  // A video only counts as watched (greyed in the list, left out of later lineups) once you've really watched some of it.
  const WATCHED_SECONDS = 25, WATCHED_FRACTION = 0.2; // (seen: a fifth of it watched, or to the end. The seconds only count when a video's length isn't known)
  // Sorting (S): on, watched videos grey out, fold away under "Watched" and leave up next. Off, the list is just a list:
  // nothing greys, folds, moves or goes. Switching it never rearranges what's there; it counts from that moment on.
  const sortOff = () => !!(cfg && cfg.tv.keepOrder);
  const fullPct = () => (cfg ? cfg.tv.fullPct : 90); // from how far a video counts as fully watched (Settings → List → Rows)
  const dumbPlayed = new Set(); // watched while sorting was off
  const countWatched = (id) => { if (ID_RE.test(id)) { remember(id); markSeen(id); if (sortOff()) dumbPlayed.add(id); } };
  const markSeen = (id) => { if (seen.has(id)) return; seen.add(id); lsSet("hush:tv:seen", [...seen].slice(-5000)); };
  // how old a video is, in days: its exact publish date once it has played here, else what the list said ("3 weeks ago")
  const ageOf = (v) => { if (v && v.pub) { const t = Date.parse(v.pub); if (Number.isFinite(t)) return Math.max(0, (Date.now() - t) / 86400000); } return SW.yt.ageDays(v && v.age); };
  const tooOld = (col, v) => { const max = SW.MAX_AGE_DAYS[col.maxAge] || Infinity; if (max === Infinity) return false; const d = ageOf(v); return d !== null && d > max; };
  // YTV's own record of how far you got in a video (for the progress bar in Up next).
  const progress = lsGet("hush:tv:progress", {});
  const progressOf = (v) => Math.max(Number(v.progress) || 0, Number(progress[v.id]) || 0);
  const saveProgress = (id, pct) => {
    if (!ID_RE.test(id) || !(pct > 0)) return;
    const r = Math.min(100, Math.round(pct));
    if (progress[id] === r) return; // nothing new: no write
    progress[id] = r;
    if (Date.now() - progressT < 5000) return; // at most every few seconds (and when you leave the page)
    flushProgress();
  };
  let progressT = 0;
  const flushProgress = () => {
    progressT = Date.now();
    const keys = Object.keys(progress);
    if (keys.length > 600) for (const k of keys.slice(0, keys.length - 600)) delete progress[k];
    lsSet("hush:tv:progress", progress);
  };
  window.addEventListener("pagehide", flushProgress);
  // Where you left each video, so going back to one carries on from there (kept for the last 300).
  const resumeAt = lsGet("ytv:resume", {});
  let resumeT = 0;
  const saveResume = (id, t, d) => {
    if (!ID_RE.test(id) || !Number.isFinite(t)) return;
    const done = t < 5 || (d > 0 && (d - t < 20 || t / d > 0.95)); // barely started or as good as finished: start over next time
    if (done) { if (!(id in resumeAt)) return; delete resumeAt[id]; } else resumeAt[id] = Math.floor(t);
    if (Date.now() - resumeT < 4000 && !done) return; // at most every few seconds
    resumeT = Date.now();
    const keys = Object.keys(resumeAt);
    if (keys.length > 300) for (const k of keys.slice(0, keys.length - 300)) delete resumeAt[k];
    lsSet("ytv:resume", resumeAt);
  };
  const resumeOf = (id) => Number(resumeAt[id]) || 0;
  // leaving or reloading the page: the last few seconds are written too (they're otherwise saved every few seconds)
  const flushResume = () => { if (Object.keys(resumeAt).length) lsSet("ytv:resume", resumeAt); };
  window.addEventListener("pagehide", flushResume);
  document.addEventListener("visibilitychange", () => { if (document.hidden) flushResume(); });
  const removed = new Set(); // taken out of the queue by hand this session
  const usable = (col, v) => v && isItem(v.id) && (!!v.tw === !!col.twitch || col.feed || col.cont) && ((col.feed && v.f) || (!skipped.has(v.id) && !isBlocked(col, v) &&
    !(col.skipSeen && (v.watched || seen.has(v.id) || progressOf(v) >= fullPct())) && !tooOld(col, v) &&
    !(cfg && cfg.tv.skipMusic && !col.watchLater && !col.homeFeed && !col.watchedChip && !col.cont && musicLike(v)) && !removed.has(v.id) && // (Home shows what YouTube shows)
    (col.feed || !inFeed(v.id)))); // what's on your Feed plays there, not again on another channel
  /** A fair shuffle (Fisher–Yates; sorting by a random number isn't: the first ones tend to stay first). Returns a new list. */
  const shuffled = (arr) => { const a = arr.slice(); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
  const whoKey = (v) => creatorKey(v && (v.creator || v.channel));
  /** Never the same creator twice in a row, as long as there's anyone else: otherwise the list keeps its order (YouTube's). */
  const spread = (arr, before = []) => {
    if (!cfg || !cfg.tv.spreadCreators || arr.length < 2) return arr;
    const rest = arr.slice(), out = [], recent = before.slice(-6).map(whoKey);
    const kinds = new Set(arr.map(whoKey).filter(Boolean)).size;
    const gap = Math.max(1, Math.min(4, kinds - 1)); // this many others before the same creator comes again (as far as there are others)
    const LOOK = 40; // (only from a little further down: the order stays close to YouTube's)
    while (rest.length) {
      const tail = recent.slice(-gap);
      // someone with a big share of what's left goes every other one, evenly, instead of all together at the end
      const cnt = new Map(); let top = "", topN = 0;
      for (const v of rest) { const w = whoKey(v); if (!w) continue; const c = (cnt.get(w) || 0) + 1; cnt.set(w, c); if (c > topN) { topN = c; top = w; } }
      const heavy = top && topN * (gap + 1) > rest.length && recent[recent.length - 1] !== top ? rest.findIndex((v) => whoKey(v) === top) : -1;
      let i = heavy >= 0 ? heavy : rest.findIndex((v, k) => k < LOOK && (!whoKey(v) || !tail.includes(whoKey(v))));
      if (i < 0) { // everyone near was just on: the one who was on longest ago
        let far = -1; i = 0;
        for (let k = 0; k < Math.min(LOOK, rest.length); k++) { const at = recent.lastIndexOf(whoKey(rest[k])), d = at < 0 ? 1e9 : recent.length - at; if (d > far) { far = d; i = k; } }
      }
      const v = rest.splice(i, 1)[0]; out.push(v); recent.push(whoKey(v));
    }
    return out;
  };
  /** What you already mostly watched (here or on youtube.com: YouTube says so in its lists) goes to the end. */
  const sinkWatched = (arr) => {
    if (!cfg || !cfg.tv.sinkWatched) return arr;
    const fresh = [], old = [];
    for (const v of arr) (progressOf(v) >= 50 ? old : fresh).push(v);
    return old.length ? [...fresh, ...old] : arr;
  };
  /** A channel's own mix of videos (not Home, Feed, Watch Later…): watched ones last, creators mixed up. */
  const tidy = (col, arr, before = []) => (col && !col.homeFeed && !col.feed && !col.watchLater && !col.watchedChip && !col.cont && !col.subs && !col.twitch ? spread(sinkWatched(arr), before) : arr);
  const cacheKey = (col) => "tvcache:" + col.id + ":" + col.maxAge + ":" + SW.stableStringify([col.subjects, col.channels, col.home]).length;

  /** Build a channel's lineup. Calls onFirst as soon as the first source has videos. */
  const buildLineup = async (col, onProgress, onFirst, force = false) => {
    const key = cacheKey(col);
    if (col.feed) { // your own Feed: exactly what you put in it, in your order
      const items = feedStore.slice();
      if (items.length) onFirst(items);
      return items;
    }
    if (col.subs) { // newest uploads from the channels you subscribe to (kept for a few minutes)
      const hit = subsCache;
      let items = !force && hit && Date.now() - hit.at < 5 * 60 * 1000 ? hit.items : null;
      if (!items) { items = await readSource({ path: "/feed/subscriptions" }); if (items.length) subsCache = { at: Date.now(), items }; }
      items = items.filter((v) => usable(col, v));
      if (items.length) onFirst(items);
      return items;
    }
    if (col.watchLater) { // your Watch Later list, in playlist order or shuffled
      const wl = await SW.yt.watchLater();
      state.wlCtx = wl.ctx;
      let items = wl.videos.filter((v) => usable(col, v));
      if (cfg.tv.watchLater.order === "shuffle") items = shuffled(items);
      if (items.length) onFirst(items);
      return items;
    }
    if (col.cont) { // Continue watching: what you started and didn't finish, newest first, each from where you were
      const items = contItems().filter((v) => usable(col, v));
      for (const v of items) if (!resumeOf(v.id) && v.progress > 0) { const d = lenSecs(v.len); if (d) resumeAt[v.id] = Math.floor(d * v.progress / 100); }
      if (items.length) onFirst(items);
      return items;
    }
    if (col.watchedChip) { // the "Watched" chip on your home page, in YouTube's order
      const pg = await SW.yt.homeChip(WATCHED_CHIP);
      const items = pg.videos.filter((v) => usable(col, v));
      if (items.length) onFirst(items);
      return items;
    }
    if (col.twitch) { // who of your streamers is live right now, most watched first
      const items = await twitchLive();
      if (items.length) onFirst(items);
      return items;
    }
    if (col.homeFeed) { // always fresh: in YouTube's own order, or fully random (Settings → Home → Order)
      let items = (await readSource({ path: "/" })).filter((v) => usable(col, v));
      if (col.shuffle) items = shuffled(items);
      if (items.length) onFirst(items);
      return items;
    }
    if (!force) try {
      const c = (await chrome.storage.local.get(key))[key];
      if (c && Date.now() - c.at < CACHE_MS && Array.isArray(c.items) && c.items.length) {
        const items = c.items.filter((v) => usable(col, v));
        if (items.length) { onFirst(items); return items; }
      }
    } catch {}
    const srcs = sourcesOf(col);
    if (!srcs.length) return [];
    onProgress(srcs.map((s) => s.label).join(" · "));
    let first = true;
    const lists = await Promise.all(srcs.map(async (s) => {
      const items = (await readSource(s)).filter((v) => usable(col, v));
      if (first && items.length) { first = false; onFirst(tidy(col, col.shuffle ? shuffled(items) : items)); }
      return items;
    }));
    const mixed = [], ids = new Set();
    for (let i = 0; lists.some((l) => i < l.length); i++) for (const l of lists) if (i < l.length && !ids.has(l[i].id)) { ids.add(l[i].id); mixed.push(l[i]); }
    // (YouTube's own ranking of each source is kept: no shuffling here, unless the channel is set to shuffle)
    const items = tidy(col, col.shuffle ? shuffled(mixed) : mixed).slice(0, 120);
    try { if (items.length) await chrome.storage.local.set({ [key]: { at: Date.now(), items } }); } catch {}
    return items;
  };

  // ---- Twitch: asks YTV's background (the only part allowed to reach Twitch, and only once you switched it on)
  // which of your streamers are live. Kept for a minute.
  let twitchCache = { at: 0, items: [], offline: [], err: "" };
  const twitchLive = async (force = false) => {
    if (!cfg || !cfg.tv.twitch.enabled || !cfg.tv.twitch.logins.length) return [];
    const order = (items) => { // your order, or most watched first; always as set right now
      const L = cfg.tv.twitch.logins;
      return cfg.tv.twitch.sort === "yours" ? items.slice().sort((a, b) => L.indexOf(a.login) - L.indexOf(b.login)) : items.slice().sort((a, b) => (b.viewers || 0) - (a.viewers || 0));
    };
    // who's offline goes below, greyed, in your order (Settings: Twitch → show who's offline)
    const once = (list) => { const seen = new Set(); return list.filter((v) => v && !seen.has(v.id) && seen.add(v.id)); }; // (each streamer once; the live entry wins)
    const withOffline = (live) => once(cfg.tv.twitch.offline ? [...live, ...order(twitchCache.offline || []).filter((v) => cfg.tv.twitch.logins.includes(v.login))] : live);
    if (!force && Date.now() - twitchCache.at < 60 * 1000) return withOffline(order(twitchCache.items.filter((v) => cfg.tv.twitch.logins.includes(v.login))));
    let r = null;
    if (staleCheck()) return withOffline(order(twitchCache.items.filter((v) => cfg.tv.twitch.logins.includes(v.login))));
    try { r = await chrome.runtime.sendMessage({ ytv: "twitchLive", logins: cfg.tv.twitch.logins }); } catch {}
    const ok = (s) => typeof s === "string" ? s : "";
    const pic = (u) => (/^https:\/\/static-cdn\.jtvnw\.net\//.test(u || "") ? u : "");
    const offline = (r && Array.isArray(r.offline) ? r.offline : []).filter((x) => x && /^[a-z0-9_]{2,25}$/.test(x.login)).map((x) => ({
      id: "tw:" + x.login, tw: true, off: true, login: x.login, title: ok(x.name).slice(0, 60) || x.login, channel: ok(x.name).slice(0, 60) || x.login, creator: "", len: "", age: "Offline", thumb: pic(x.avatar), progress: 0, watched: false }));
    const items = (r && Array.isArray(r.live) ? r.live : []).filter((x) => x && /^[a-z0-9_]{2,25}$/.test(x.login)).map((x) => ({
      id: "tw:" + x.login, tw: true, login: x.login, title: ok(x.title).slice(0, 200) || `${ok(x.name) || x.login} is live`, channel: ok(x.name).slice(0, 60) || x.login, creator: "",
      len: x.viewers ? `${Intl.NumberFormat(undefined, { notation: "compact" }).format(x.viewers)} watching` : "live", age: ok(x.game).slice(0, 60),
      viewers: Number(x.viewers) || 0, since: Date.parse(ok(x.since)) || 0, game: ok(x.game).slice(0, 60), avatar: pic(x.avatar),
      thumb: /^https:\/\/static-cdn\.jtvnw\.net\//.test(x.thumb || "") ? x.thumb + (x.thumb.includes("?") ? "&" : "?") + "ytv=" + Math.floor(Date.now() / 300000) : "", progress: 0, watched: false })); // (a new preview picture every 5 minutes: the same address would stay cached)
    twitchCache = { at: Date.now(), items, offline, err: (r && r.error) || "" };
    return withOffline(order(items));
  };

  // ---- endless: every source of a channel keeps its place in YouTube's list, so "more" always means the next page.
  // When a source truly runs out (a small creator), videos related to ones on the channel keep it going.
  const pagers = new Map(); // channel id → { srcs: [{ src, more, title, done }], at }
  // The home page chip for videos you've watched, in the languages YouTube shows it in
  const WATCHED_CHIP = /^(watched|bekeken|angesehen|déjà regardées?|vues|vistos|visto|assistidos|guardati|obejrzane|просмотренные|visionnées|gesehen)$/i;
  const pagedSources = (col) => col.twitch || col.cont ? [] : col.watchedChip ? [{ label: "Watched", chip: WATCHED_CHIP }] : col.homeFeed ? [{ label: "Home", path: "/" }] : col.subs ? [{ label: "Subscriptions", path: "/feed/subscriptions" }] : col.feed || col.watchLater ? [] : sourcesOf(col);
  // (`have`: what's in the list already — the first page of a source is usually exactly that, so it never counts as "more")
  const PULL_MORE = 40; // how many a pull past the end of a list (or the ∨ menu) asks for
  const moreLineup = async (col, want = 12, have = new Set()) => {
    let p = pagers.get(col.id);
    if (!p || Date.now() - p.at > 2 * 3600 * 1000) { p = { srcs: pagedSources(col).map((src) => ({ src, more: null, title: "", started: false })), held: [], at: Date.now() }; pagers.set(col.id, p); }
    const named = (s, list) => s.src.creator ? list.map((v) => ({ ...v, channel: (v.channel && !SW.yt.isStat(v.channel) ? v.channel : "") || s.title || (s.src.creator.startsWith("@") ? s.src.creator : ""), creator: v.creator || s.src.creator })) : list;
    const out = [], seen = new Set();
    const take = (list) => { for (const v of list) if (!seen.has(v.id) && !have.has(v.id) && usable(col, v) && !played.has(v.id)) { seen.add(v.id); out.push(v); } };
    if (col.twitch) return twitchLive(); // live streams: just look again
    take((p.held || []).splice(0)); // (kept back last time: one creator had too many at once)
    let again = false;
    for (let round = 0; round < (want > 20 ? 7 : 4) && out.length < want; round++) { // (a pull for more asks for a good batch: more pages)
      const live = p.srcs.filter((s) => !s.started || s.more);
      // Home ran out of pages (YouTube stops after a while, or one answer came back empty): it was then "at its end" for
      // 2 hours and only a reload helped. YouTube's Home always has more when asked again from the top: start it over
      // (what's already in the list or watched is left out as always)
      if (!live.length && col.homeFeed && !again) { again = true; for (const s of p.srcs) { s.started = false; s.more = null; } continue; }
      if (!live.length) break;
      const pages = await Promise.all(live.map(async (s) => {
        const pg = s.started ? await SW.yt.moreVideos(s.more) : s.src.chip ? await SW.yt.homeChip(s.src.chip) : await SW.yt.videosPage(s.src.path);
        s.started = true; s.more = pg.more; if (pg.title) s.title = pg.title;
        return named(s, pg.videos);
      }));
      const mixed = []; for (let i = 0; pages.some((l) => i < l.length); i++) for (const l of pages) if (i < l.length) mixed.push(l[i]);
      take(col.shuffle ? shuffled(mixed) : mixed);
    }
    if (out.length < want && !col.feed && !col.watchLater && !col.watchedChip && !col.cont && !col.homeFeed) { // every source is at its end: related videos keep it going (not on Home: that's YouTube's Home and nothing else)
      const pool = [...(browse.get(col.id) || { items: [] }).items, ...state.queue].filter((v) => v && ID_RE.test(v.id));
      for (let i = 0; i < 3 && out.length < want && pool.length; i++) {
        const v = pool[Math.floor(Math.random() * pool.length)];
        try { take(await similarTo(v.id)); } catch {}
      }
    }
    // one creator never takes over a batch: at most a quarter each (when there are others); the rest waits for the next batch
    const kinds = new Set(out.map(whoKey).filter(Boolean)).size;
    if (cfg.tv.spreadCreators && kinds >= 3 && !col.homeFeed && !col.subs && !col.feed && !col.watchLater && !col.watchedChip && !col.cont) {
      const max = Math.max(3, Math.ceil(out.length / 4)), n = new Map(), keep = [];
      for (const v of out) { const w = whoKey(v), c = (n.get(w) || 0) + 1; n.set(w, c); if (w && c > max) p.held.push(v); else keep.push(v); }
      if (p.held.length > 200) p.held.splice(0, p.held.length - 200);
      return tidy(col, keep);
    }
    return tidy(col, out);
  };

  // One request per watch page, shared by "similar", tags, description, subscribers and comments. A watch page is
  // over a megabyte, so only the last few are kept, and each is read (parsed) once, not once per use.
  const lru = (map, key, make, max) => {
    if (map.has(key)) { const v = map.get(key); map.delete(key); map.set(key, v); return v; }
    const v = make(); map.set(key, v);
    while (map.size > max) map.delete(map.keys().next().value);
    return v;
  };
  const watchCache = new Map(), watchParsed = new Map();
  // (a watch page is a megabyte or more of text: only the last few are kept, and they go after a while)
  const watchPage = (id) => lru(watchCache, id, () => ytFetch(`/watch?v=${id}`).catch(() => ""), 3);
  const watchData = (id) => lru(watchParsed, id, () => watchPage(id).then((html) => ({ data: embeddedJson(html, "ytInitialData") || {}, pr: embeddedJson(html, "ytInitialPlayerResponse") || {} })).catch(() => ({ data: {}, pr: {} })), 4);
  setInterval(() => { if (document.hidden) { watchCache.clear(); watchParsed.clear(); } }, 10 * 60000); // (the tab in the background: freed)
  /** Similar videos for "More like this": the related list from that video's page. */
  const similarTo = async (id) => {
    try { return extractVideos((await watchData(id)).data.contents?.twoColumnWatchNextResults?.secondaryResults || {}); }
    catch { return []; }
  };
  // Words that never make a topic on their own (English + Dutch).
  const STOP = new Set(("the a an and or of to in on at for with from by is are was were be this that these those it its my your our their you me we they i " +
    "new best top vs video videos official full hd 4k 1080p live part episode ep season how what why when who which " +
    "de het een en of van in op met voor naar door is zijn was dit dat deze die mijn je jouw ons hun ik wij nieuw beste nieuwe " +
    "ago day days week weeks month months year years hour hours minute minutes today yesterday geleden dag dagen weken maand maanden jaar jaren uur vandaag gisteren").split(" "));
  const words = (t) => String(t || "").toLowerCase().replace(/#/g, " ").replace(/[^\p{L}\p{N}\s'-]/gu, " ").split(/\s+/).filter((w) => w.length > 2 && !STOP.has(w) && !/^\d+$/.test(w));
  /** Suggested topics for a video: its tags that also appear in the title first, then other tags, then title words. */
  // What a video is "about" beyond its tags: the game / show / film YouTube lists on its page, its category and tags.
  const findAll = (node, key, out = [], depth = 0) => {
    if (!node || typeof node !== "object" || depth > 16 || out.length > 12) return out;
    if (Array.isArray(node)) { for (const n of node) findAll(n, key, out, depth + 1); return out; }
    for (const [k, val] of Object.entries(node)) { if (k === key) out.push(val); else findAll(val, key, out, depth + 1); }
    return out;
  };
  const plain = (t) => (t ? t.simpleText || (Array.isArray(t.runs) ? t.runs.map((r) => r.text).join("") : "") : "");
  const themeCache = new Map();
  const themeOf = async (id) => {
    if (themeCache.has(id)) return themeCache.get(id);
    const out = { game: "", category: "", keywords: [], tags: [] };
    try {
      const { data, pr } = await watchData(id);
      const rm = findAll(data, "richMetadataRenderer").map((r) => plain(r && r.title).trim()).find((t) => t && t.length <= 60);
      out.game = rm || "";
      const mf = pr.microformat && pr.microformat.playerMicroformatRenderer;
      out.category = (mf && mf.category) || "";
      const k = pr.videoDetails && pr.videoDetails.keywords;
      out.keywords = Array.isArray(k) ? k.filter((x) => typeof x === "string").slice(0, 30) : [];
      // #hashtags in the description say what a video is about (#cooking, #travel)
      const desc = (pr.videoDetails && pr.videoDetails.shortDescription) || "";
      const GENERIC = new Set(["shorts", "short", "youtube", "subscribe", "like", "follow", "fyp", "viral", "trending", "video", "videos", "new", "live"]);
      out.tags = [...new Set([...desc.matchAll(/(?:^|\s)#([\p{L}\d_]{3,30})/gu)].map((m) => m[1].replace(/_/g, " ").replace(/([a-z\d])([A-Z])/g, "$1 $2").replace(/(\p{L})(\d)/gu, "$1 $2").trim().toLowerCase()).filter((t) => t && !GENERIC.has(t)))].slice(0, 4);
    } catch {}
    themeCache.set(id, out);
    if (themeCache.size > 60) themeCache.delete(themeCache.keys().next().value);
    return out;
  };
  const topicIdeas = (v, keywords, theme = {}) => {
    const lead = [theme.game, ...(theme.tags || []).slice(0, 2)].map((x) => String(x || "").trim()).filter((x) => x && x.length <= 40);
    const rest = topicIdeasFrom(v, keywords);
    const seen = new Set(), out = [];
    for (const t of [...lead, ...rest]) { const k = t.toLowerCase(); if (!seen.has(k)) { seen.add(k); out.push(t); } }
    return out.slice(0, 12);
  };
  const topicIdeasFrom = (v, keywords) => {
    const title = String(v.title || "").toLowerCase();
    const tw = new Set(words(v.title));
    const kws = [...new Set((keywords || []).map((k) => k.trim().toLowerCase()).filter((k) => k && k.length <= 40 && k.split(/\s+/).length <= 3 && !STOP.has(k)))];
    const score = (k) => (title.includes(k) ? 3 : 0) + k.split(/\s+/).filter((w) => tw.has(w)).length;
    const ranked = kws.sort((a, b) => score(b) - score(a));
    // names in the title ("Rocket League", "Formula One"): runs of capitalised words, skipping shouting titles
    const caps = [];
    const toks = String(v.title || "").split(/\s+/);
    let run = [], start = 0;
    const flush = () => {
      while (run.length && /^(of|the|and|de|van|&)$/i.test(run[run.length - 1])) run.pop();
      if (run.length > 1 && /(?:ed|ing)$/i.test(run[0]) && (start === 0 || /^i$/i.test(toks[start - 1] || ""))) run.shift(); // "I Played X" -> X
      const t = run.join(" ");
      if (t.length >= 4 && t.length <= 32 && !/^[A-Z\d\s'’&-]+$/.test(t) && !STOP.has(t.toLowerCase()) && !(start === 0 && run.length === 1)) caps.push(t.toLowerCase());
      run = [];
    };
    toks.forEach((w, idx) => {
      const clean = w.replace(/^[^\p{L}\d]+|[^\p{L}\d'’&-]+$/gu, "");
      if (/^[A-Z]/.test(clean) && clean.length > 1 && !STOP.has(clean.toLowerCase())) { if (!run.length) start = idx; run.push(clean); }
      else if (run.length && /^(of|the|and|de|van|&)$/i.test(clean)) run.push(clean);
      else flush();
    });
    flush();
    const fromTitle = [...tw].slice(0, 6);
    return [...new Set([...ranked.slice(0, 5), ...caps, ...ranked.slice(5), ...fromTitle])].slice(0, 10);
  };
  // (several topics explored together are joined with " + ": a video about any of them counts)
  const matchesTopic = (v, query, strict = false) => {
    if (String(query).includes(" + ")) return String(query).split(" + ").some((q1) => matchesTopic(v, q1, strict));
    const q = words(query); const t = (String(v.title || "") + " " + String(v.channel || "")).toLowerCase();
    if (!q.length) return true;
    // written together or apart both count: "warfare3" finds "Warfare 3", "modern warfare" finds "#ModernWarfare"
    const tc = t.replace(/[^\p{L}\d]+/gu, "");
    if (tc.includes(q.join(""))) return true;
    const hits = q.filter((w) => t.includes(w) || tc.includes(w)).length;
    return strict ? hits >= Math.max(1, Math.ceil(q.length * 0.67)) : hits > 0;
  };

  /** Description fallback when the player doesn't provide it. */
  /** The channel's subscriber count and the video's views, from its watch page (as YouTube writes them). */
  // (what a video's owner line says, kept once known, so it's there at once the next time)
  const ownerKnown = new Map();
  const ownerNow = (id) => ownerKnown.get(id) || null;
  const ownerInfo = async (id) => { const o = await ownerOf(id); if (o) { ownerKnown.set(id, o); if (ownerKnown.size > 80) ownerKnown.delete(ownerKnown.keys().next().value); } return o; };
  const ownerOf = async (id) => {
    try {
      const { data } = await watchData(id);
      const own = SW.yt.findKey(data, "videoOwnerRenderer") || {};
      let subs = SW.yt.text(own.subscriberCountText);
      if (!subs) { const a11y = SW.yt.findKey(own, "accessibilityData"); subs = a11y && typeof a11y.label === "string" && /\d/.test(a11y.label) ? a11y.label : ""; }
      const vc = SW.yt.findKey(data, "videoViewCountRenderer") || {};
      const views = SW.yt.text(vc.shortViewCount) || SW.yt.text(vc.viewCount) || "";
      const be = SW.yt.findKey(own, "browseEndpoint") || {};
      const handle = typeof be.canonicalBaseUrl === "string" && /^\/@/.test(be.canonicalBaseUrl) ? be.canonicalBaseUrl.slice(1) : /^UC[\w-]{20,24}$/.test(be.browseId || "") ? "channel/" + be.browseId : "";
      return { subs: String(subs).slice(0, 60), views: String(views).slice(0, 60), handle };
    } catch { return null; }
  };
  const descriptionOf = async (id) => {
    try { const { pr } = await watchData(id); return (pr && pr.videoDetails && pr.videoDetails.shortDescription) || ""; }
    catch { return ""; }
  };

  // Remember the topic chips on your home page, offered as one-click presets in settings.
  const GENERIC = new Set(["all", "alles", "new to you", "nieuw voor jou", "recently uploaded", "recent geüpload", "onlangs geüpload", "watched", "bekeken", "live", "mixes", "mixen", "music", "muziek", "gaming"]);
  const saveHomeTopics = async () => {
    if (location.pathname !== "/") return;
    const labels = [...document.querySelectorAll("yt-chip-cloud-chip-renderer, ytd-feed-filter-chip-bar-renderer chip-shape, #chips chip-shape")]
      .map((c) => c.textContent.trim()).filter((t) => t && t.length <= 40 && !GENERIC.has(t.toLowerCase()));
    if (!labels.length) return;
    try {
      const { tvTopics = [] } = await chrome.storage.local.get("tvTopics");
      const merged = [...new Set([...labels, ...tvTopics.filter((t) => typeof t === "string")])].slice(0, 40);
      if (merged.join("|") !== tvTopics.join("|")) await chrome.storage.local.set({ tvTopics: merged });
    } catch {}
  };

  // =====================================================================================
  // Session (TV continues on the watch page it opens)
  // =====================================================================================
  const SESSION = "ytv:session";
  const readSession = () => { try { const v = JSON.parse(sessionStorage.getItem(SESSION) || "null"); return v && Array.isArray(v.queue) ? v : null; } catch { return null; } };
  const writeSession = (v) => { try { v ? sessionStorage.setItem(SESSION, JSON.stringify(v)) : sessionStorage.removeItem(SESSION); } catch {} };
  const videoParam = () => new URLSearchParams(location.search).get("v") || "";

  // Typing in one of YTV's own boxes (explore, search, a new channel…): the letters and the space stay in that box.
  // YouTube never sees them (a space would pause the video, K / J / L would play or skip). This listener is added
  // before YouTube's own, so it runs first; the text still lands in the box (only the key's travel is stopped).
  const typingInYtv = (e) => { const t = e.composedPath()[0]; return !!t && t !== document.body && !!t.getRootNode && t.getRootNode().host && t.getRootNode().host.id === "ytv-host" && (/^(INPUT|TEXTAREA)$/.test(t.tagName || "") || t.isContentEditable); };
  for (const type of ["keydown", "keypress", "keyup"]) window.addEventListener(type, (e) => { if (e.key && e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey && typingInYtv(e)) e.stopImmediatePropagation(); }, true);
  // YTV as an app: YouTube in its own window opens straight into YTV. Browsers differ in how an app window says
  // so (Brave's "Create shortcut" windows don't always report it), so YTV looks for several signs: the window's
  // display mode, YouTube's own app address (?feature=ytca) and YTV's app link (?ytvapp, also fine as a bookmark).
  // "?ytvapp=setup" (from settings) is the tab you make the app from: it explains how, and doesn't start YTV.
  const APP_Q = new URLSearchParams(location.search);
  if (APP_Q.get("ytvapp") === "setup") { try { sessionStorage.setItem("ytv:appsetup", "1"); } catch {} history.replaceState(history.state, "", location.pathname + "?ytvapp"); }
  const APP_LINK = APP_Q.has("ytvapp") || APP_Q.get("feature") === "ytca";
  const APP_MQ = "(display-mode: standalone), (display-mode: minimal-ui), (display-mode: window-controls-overlay)";
  const inAppWindow = () => matchMedia(APP_MQ).matches;
  const appSetupTab = () => { try { return sessionStorage.getItem("ytv:appsetup") === "1"; } catch { return false; } };
  const endAppSetup = () => { try { sessionStorage.removeItem("ytv:appsetup"); } catch {} const b = document.getElementById("ytv-appsetup"); if (b) b.remove(); };
  const resumed = location.pathname === "/watch" && readSession();
  // a stream was on over another YouTube page (Twitch needs no video page): a reload brings it back too
  const resumedTw = !resumed && (() => { const ss = readSession(); const v = ss && ss.queue[Math.max(0, ss.pos | 0)]; return v && v.tw ? ss : null; })();
  // no session to carry on (YTV updated, a new tab, the browser restarted): what you'd lined up comes back the first time
  // you tune to that channel again (for up to a day)
  let bootNx = !resumed && !resumedTw ? (() => { const b = lsGet("ytv:upnext", null);
    if (!b || typeof b.col !== "string" || !Array.isArray(b.items) || !(Date.now() - (Number(b.at) || 0) < 24 * 3600 * 1000)) return null;
    const items = b.items.filter((x) => x && typeof x === "object" && ID_RE.test(x.id) && !x.tw).slice(0, 80);
    return items.length ? { col: b.col, items } : null; })() : null;
  if (resumed) {
    SW.tvActive = true;
    document.documentElement.classList.add("ytv");
    document.documentElement.classList.remove("hush-wide");
    document.documentElement.setAttribute("data-ytv", "1");
    // a reload: where the video carries on from is known right now, so YTV's player bridge sets it the moment YouTube's
    // video element knows its length, before anything plays (no second of the start, no jump in sound and playhead)
    try {
      const vp = new URLSearchParams(location.search), id = vp.get("v") || "";
      const q = resumed.queue, at0 = q.find((x) => x && x.id === id) ? id : "";
      if (at0 && !vp.get("t")) {
        const at = Math.max(Number((JSON.parse(localStorage.getItem("ytv:resume") || "{}") || {})[id]) || 0, Number(resumed.t) || 0);
        if (at > 5) document.documentElement.setAttribute("data-ytv-seek", id + ":" + Math.floor(at));
      }
    } catch {}
  }
  const cmd = (c) => document.dispatchEvent(new CustomEvent("ytv-cmd", { detail: JSON.stringify(c) }));

  // =====================================================================================
  // Page styling in TV mode: the player fills the screen, the rest of YouTube is hidden
  // =====================================================================================
  const PAGE_CSS = `
    /* YouTube's own grid of videos in full screen (scroll down / the ∨): as many per row as you set (Settings → Playing) */
    html.ytv[data-ytv-fsg] .ytp-fullscreen-grid-stills-container{grid-template-columns:repeat(var(--ytv-fsg,3),minmax(0,1fr))!important;gap:calc(48px / var(--ytv-fsg,3))!important}
    html.ytv[data-ytv-fsg] .ytp-modern-videowall-still-info-title{font-size:calc(16.5px * var(--ytv-fsgs,1))!important;line-height:1.2!important}
    html.ytv[data-ytv-fsg] .ytp-modern-videowall-still-info-author,html.ytv[data-ytv-fsg] .ytp-modern-videowall-still-view-count-and-date-info{font-size:calc(14.3px * var(--ytv-fsgs,1))!important;line-height:1.3!important}
    html.ytv[data-ytv-fsg] .ytp-modern-videowall-still-info-duration{font-size:calc(13.2px * max(var(--ytv-fsgs,1),.8))!important}
    /* YouTube's own play / pause mark in the middle: gone (YTV shows its own, softer) */
    html.ytv #movie_player .ytp-bezel, html.ytv #movie_player .ytp-bezel-text-wrapper, html.ytv #movie_player > div:has(> .ytp-bezel) { display: none !important; }
    /* skipping ahead or back: YouTube's pill shows just its arrow, not the "+10 seconds" */
    html.ytv #movie_player .ytp-seek-overlay *:not(svg):not(svg *):not(:has(svg)), html.ytv #movie_player .ytp-doubletap-tooltip-label { font-size: 0 !important; line-height: 0 !important; }
    /* YTV's own play bar (Settings → Playing): YouTube's bar is there but not shown (during an ad it's back) */
    html.ytv[data-ytv-bar] #movie_player:not(.ad-showing) .ytp-chrome-bottom, html.ytv[data-ytv-bar] #movie_player:not(.ad-showing) .ytp-gradient-bottom { opacity: 0 !important; visibility: hidden !important; pointer-events: none !important; }
    /* YTV has its own grid (V, or a scroll down on the video): YouTube's full-screen one and its ∨ stay out of the way */
    html.ytv .ytp-fullscreen-grid, html.ytv [class*="fullscreen-grid-expand"] { display: none !important; }
    html.ytv, html.ytv body { overflow: hidden !important; background: #000 !important; margin: 0 !important; scrollbar-width: none !important; }
    html.ytv::-webkit-scrollbar, html.ytv body::-webkit-scrollbar { display: none !important; }
    html.ytv #masthead-container, html.ytv tp-yt-app-drawer#guide, html.ytv ytd-mini-guide-renderer,
    html.ytv ytd-watch-flexy #below, html.ytv ytd-watch-flexy #secondary, html.ytv ytd-watch-flexy #chat,
    html.ytv ytd-watch-flexy #panels, html.ytv ytd-popup-container, html.ytv .ytp-endscreen-content,
    html.ytv .html5-endscreen, html.ytv .ytp-ce-element, html.ytv .ytp-pause-overlay,
    html.ytv .ytp-autonav-endscreen-countdown-overlay, html.ytv .ytp-upnext,
    html.ytv .ytp-chrome-top, html.ytv .ytp-gradient-top, html.ytv .ytp-title,
    html.ytv .ytp-fullerscreen-edu-button, html.ytv .ytp-overlays-container .ytp-title-channel,
    html.ytv #movie_player .ytp-overlay-top-left, html.ytv #movie_player .ytp-overlay-top-right,
    html.ytv #movie_player .ytp-title-fullerscreen-link, html.ytv #movie_player .ytp-fullscreen-metadata,
    html.ytv #movie_player .ytp-player-content.ytp-overlay-top, html.ytv #movie_player .ytp-overlay-top,
    html.ytv #movie_player [class*="OverlayVideoDetails"], html.ytv #movie_player [class*="overlay-video-details"],
    html.ytv #movie_player .ytp-fullscreen-quick-actions, html.ytv #movie_player .ytp-paid-content-overlay,
    html.ytv #movie_player .ytp-chrome-top-buttons,
    html.ytv #movie_player .ytp-autonav-toggle, html.ytv #movie_player .ytp-autonav-toggle-button-container, html.ytv #movie_player button[data-tooltip-target-id="ytp-autonav-toggle-button"] { display: none !important; } /* (and YouTube's autoplay switch: YTV plays the list) */ /* YouTube's own title (also its full-screen one) sits under YTV's */
    html.ytv ytd-app { --ytd-masthead-height: 0px !important; }
    /* full screen, nobody touched anything, yet YouTube put its controls up by itself: they stay away */
    html.ytv.ytv-still .ytp-chrome-bottom, html.ytv.ytv-still .ytp-gradient-bottom { opacity: 0 !important; pointer-events: none !important; }
    html.ytv.ytv-still #movie_player, html.ytv.ytv-still #movie_player * { cursor: none !important; }
    html.ytv.ytv-nocur, html.ytv.ytv-nocur body, html.ytv.ytv-nocur #movie_player, html.ytv.ytv-nocur #movie_player * { cursor: none !important; }
    html.ytv.ytv-nocur.ytv-curb, html.ytv.ytv-nocur.ytv-curb body, html.ytv.ytv-nocur.ytv-curb #movie_player, html.ytv.ytv-nocur.ytv-curb #movie_player * { cursor: url("data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7") 0 0, none !important; }
    html.ytv ytd-page-manager { margin: 0 !important; padding: 0 !important; }
    html.ytv ytd-watch-flexy, html.ytv ytd-watch-flexy #columns, html.ytv ytd-watch-flexy #primary,
    html.ytv ytd-watch-flexy #primary-inner { display: block !important; container-type: normal !important; margin: 0 !important;
      padding: 0 !important; max-width: none !important; width: 100vw !important; }
    html.ytv ytd-watch-flexy #player, html.ytv #player-container-outer { width: 100vw !important; max-width: none !important; min-width: 0 !important; margin: 0 !important; }
    html.ytv #player-container-inner { padding-top: 0 !important; height: 100vh !important; }
    html.ytv #full-bleed-container { height: 100vh !important; max-height: none !important; min-height: 0 !important; }
    /* YouTube moves the player between these two containers (normal view vs. full screen / theater).
       Only the one that holds the player may take up the screen, or an empty block pushes it out of view. */
    html.ytv ytd-watch-flexy #full-bleed-container:not(:has(#movie_player, .html5-video-player)),
    html.ytv ytd-watch-flexy #player:not(:has(#movie_player, .html5-video-player)) { display: none !important; }
  `;
  const pageStyle = () => {
    const old = document.getElementById("ytv-page");
    if (old) { if (old.textContent !== PAGE_CSS) old.textContent = PAGE_CSS; return; } // (left by an earlier version of YTV on this page: brought up to date)
    const st = document.createElement("style"); st.id = "ytv-page"; st.textContent = PAGE_CSS;
    (document.head || document.documentElement).appendChild(st);
  };
  if (resumed) pageStyle();

  // =====================================================================================
  // Overlay
  // =====================================================================================
  // Colours come from your TV theme (settings): --acc (accent) and --pnl (panel).
  const CSS = `
    :host{all:initial}
    .tv.eco{--palpha:95%!important;--talpha:88%!important}
    .tv.eco,.tv.eco *,.tv.eco *::before,.tv.eco *::after{backdrop-filter:none!important;-webkit-backdrop-filter:none!important}
    .tv.eco .eq i{animation:none!important}
    .tv{--acc:#f22a2a;--pnl:#1d1f26;--pbg:color-mix(in srgb,var(--pnl) var(--palpha,80%),transparent);--rowbg:color-mix(in srgb,color-mix(in srgb,var(--pnl) 92%,#000) var(--ralpha,90%),transparent);--pw:min(420px,92vw);--tw:140px;--rowh:90px;--gap:4px;position:fixed;inset:0;z-index:2147483646;color:#e0ebf6;font:15px/1.4 system-ui,-apple-system,"Segoe UI",sans-serif;user-select:none;pointer-events:none}
    .tv > *{pointer-events:auto}
    .tv{zoom:var(--ui,1);width:calc(100vw / var(--ui,1));height:calc(100vh / var(--ui,1));inset:0 auto auto 0}
    button{font:inherit;color:#fff;background:color-mix(in srgb,var(--pnl) 70%,#5a6680);border:1px solid color-mix(in srgb,var(--pnl) 55%,#8a96ad);border-radius:10px;min-height:38px;padding:0 12px;cursor:pointer}
    button:hover{background:color-mix(in srgb,var(--pnl) 55%,#7a86a0)} button:focus-visible{outline:2px solid var(--acc);outline-offset:2px}
    button:disabled{opacity:.45;cursor:default}
    button.acc{background:var(--acc);border-color:var(--acc);color:#fff;font-weight:700}
    .curtain{position:absolute;inset:0;z-index:1;background:#000;display:grid;place-items:center}
    /* YTV's own play bar: the line across, play / next / volume / time on the left, quality and full screen on the right */
    .ypb{position:absolute;left:24px;right:24px;bottom:0;height:104px;z-index:4;display:none;pointer-events:none;transition:opacity .25s}
    .ownbar .ypb{display:block} .on-twitch .ypb,.adon .ypb,.show-guide .ypb,.show-start .ypb,.vgon .ypb{display:none}
    .show-panel .ypb{right:calc(var(--pw) + 24px)}
    .fade .ypb{opacity:0} .fade .ypb *{pointer-events:none!important}
    .pbl{position:absolute;left:0;right:0;bottom:74px;height:22px;cursor:pointer;pointer-events:auto;touch-action:none}
    .pbt{position:absolute;left:0;right:0;top:8px;height:6px;border-radius:3px;background:rgba(255,255,255,.28);overflow:hidden;transition:transform .15s ease;transform-origin:center}
    .pbl:hover .pbt,.ypb.drag .pbt{transform:scaleY(1.5)}
    .pbt i{position:absolute;inset:0;transform-origin:left center;transform:scaleX(0);will-change:transform}
    .pbb{background:rgba(255,255,255,.34)} .pbf{background:var(--acc)}
    .ypb.glide .pbf,.ypb.glide .pbh{transition:transform .28s cubic-bezier(.2,.8,.2,1)}
    .ypb.drag .pbf,.ypb.jump .pbf,.ypb.drag .pbh,.ypb.jump .pbh{transition:none}
    .pbc{position:absolute;top:0;bottom:0;width:2px;margin-left:-1px;background:rgba(0,0,0,.75)}
    .vf{display:inline-block;width:.95em;height:.95em;margin-left:.3em;vertical-align:-.12em;opacity:.75} .vf svg{display:block;width:100%;height:100%;fill:currentColor}
    .pbheat{position:absolute;left:0;right:0;bottom:calc(100% - 8px);height:30px;pointer-events:none;opacity:.32;transition:opacity .2s ease}
    .pbheat svg{display:block;width:100%;height:100%} .pbheat path{fill:rgba(255,255,255,.55)}
    .pbl:hover .pbheat,.ypb.drag .pbheat{opacity:.75}
    .pbpill .pbheat{height:24px}
    .pbh{position:absolute;left:-6px;top:5px;width:12px;height:12px;border-radius:50%;background:#fff;box-shadow:0 0 0 3px color-mix(in srgb,var(--acc) 35%,transparent),0 1px 3px rgba(0,0,0,.5);transform:translateX(0);opacity:0;will-change:transform;pointer-events:none}
    .pbh{transition:opacity .15s}
    .pbl:hover .pbh,.ypb.drag .pbh{opacity:1}
    .pbtip{position:absolute;left:0;bottom:30px;display:flex;flex-direction:column;align-items:center;gap:6px;padding:6px;border-radius:12px;background:var(--pnl);box-shadow:0 6px 24px rgba(0,0,0,.5);opacity:0;pointer-events:none;transition:opacity .16s ease,transform .1s ease-out;will-change:transform}
    .pbl:hover .pbtip,.ypb.drag .pbtip{opacity:1}
    .pbim{border-radius:7px;background:#111 no-repeat;zoom:1.25} .pbim[hidden]{display:none}
    .pbtt{font-size:13px;font-weight:700;font-variant-numeric:tabular-nums} .pbcn{max-width:220px;font-size:12px;color:#b3b8c2;white-space:nowrap;overflow:hidden;text-overflow:ellipsis} .pbcn:empty{display:none}
    .pbg{position:absolute;bottom:16px;display:flex;align-items:center;gap:2px;padding:4px;border-radius:14px;background:color-mix(in srgb,var(--pnl) 88%,transparent);backdrop-filter:blur(6px);pointer-events:auto}
    .pbg.l{left:0} .pbg.r{right:0}
    .pbg .ib{width:40px;height:40px;min-height:0;padding:0;border:0;border-radius:10px;background:none;color:#fff;display:grid;place-items:center;cursor:pointer}
    .pbg .ib:hover{background:rgba(255,255,255,.12)}
    .pbg .ib svg{width:20px;height:20px;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}
    .pbg .ib.solid svg{fill:currentColor;stroke:currentColor;stroke-width:2.2;stroke-linejoin:round;stroke-linecap:round}
    .pbtime{padding:0 12px 0 8px;font-size:13.5px;font-weight:500;font-variant-numeric:tabular-nums;white-space:nowrap} .pbtime i{font-style:normal;color:#b3b8c2}
    .pbq{height:40px;min-height:0;padding:0 12px;border:0;border-radius:10px;background:none;color:#fff;font:inherit;font-size:13px;font-weight:600;cursor:pointer} .pbq:hover{background:rgba(255,255,255,.12)} .pbq:empty{display:none}
    .pbvw{position:relative;display:flex}
    .pbvol{position:absolute;left:50%;bottom:100%;width:40px;height:124px;margin-left:-20px;padding-bottom:10px;box-sizing:border-box;cursor:pointer;touch-action:none;opacity:0;transform:translateY(8px) scale(.96);transform-origin:50% 100%;pointer-events:none;transition:opacity .16s ease,transform .2s cubic-bezier(.2,.8,.2,1)}
    .pbvw:hover .pbvol,.pbvw.wheel .pbvol,.pbvol.drag{opacity:1;transform:none;pointer-events:auto}
    .pbvol b{position:absolute;inset:0 0 10px 0;border-radius:12px;background:var(--pnl);box-shadow:0 6px 24px rgba(0,0,0,.5)}
    .pbvol::after{content:"";position:absolute;left:18px;width:4px;top:12px;bottom:22px;border-radius:2px;background:rgba(255,255,255,.28)}
    .pbvol i{position:absolute;z-index:1;left:18px;width:4px;top:12px;bottom:22px;border-radius:2px;background:#fff;transform-origin:50% 100%;transform:scaleY(1)}
    .ownbar:not(.pbthin) .vgbtn{bottom:26px!important}
    .ownbar .bar{bottom:112px}
    .desc .dts,.desc .dts:hover,.desc .dts:focus-visible,.com .dts,.com .dts:hover,.com .dts:focus-visible{display:inline;min-height:0;padding:0;border:0;border-radius:0;background:none;outline:0;color:#8fbcff;font:inherit;cursor:pointer;transition:color .15s}
    .desc .dts:hover,.desc .dts:focus-visible,.com .dts:hover,.com .dts:focus-visible{color:#c4dcff}
    .vgi{opacity:0;transition:opacity .15s ease} .vgi.in{opacity:1}
    .vgrid.vscroll .vgi{transition:none} /* (while scrolling: a picture that arrives just shows) */
    /* dragging a tile to another place in the ∨ menu */
    .vgghost{position:absolute;z-index:20;margin:0;pointer-events:none;opacity:.96;border-radius:10px;background:#111 center/cover no-repeat;box-shadow:0 14px 34px rgba(0,0,0,.6);will-change:transform}
    .vgt.vslot{opacity:.22}
    .dragging .vgl > .vgt{transition:transform .2s cubic-bezier(.2,.8,.2,1)}
    .vgt.vdrop-b{box-shadow:-6px 0 0 -2px var(--acc)} .vgt.vdrop-a{box-shadow:6px 0 0 -2px var(--acc)}
    /* chapters: a strip of pictures that rises above the line */
    .chz{position:absolute;left:0;right:0;bottom:96px;height:26px;pointer-events:auto;display:none}
    .haschap .chz{display:block} .pbthin .chz{bottom:64px} .pbpill .chz{bottom:86px}
    .chs{position:absolute;left:0;right:0;bottom:118px;display:flex;gap:10px;padding:4px 2px;overflow-x:auto;overflow-y:hidden;scrollbar-width:none;opacity:0;transform:translateY(14px);pointer-events:none;transition:opacity .22s ease,transform .26s cubic-bezier(.2,.8,.2,1);-webkit-mask-image:linear-gradient(90deg,transparent,#000 28px,#000 calc(100% - 28px),transparent);mask-image:linear-gradient(90deg,transparent,#000 28px,#000 calc(100% - 28px),transparent)}
    .chs::-webkit-scrollbar{display:none}
    .chc:first-child{margin-left:auto} .chc:last-child{margin-right:auto}
    .show-panel .ypb .chs,.vgon .ypb .chs{opacity:0!important;transform:translateY(14px)!important;pointer-events:none!important}
    .show-panel .ypb .chz,.vgon .ypb .chz{display:none}
    .pbthin .chs{bottom:86px} .pbpill .chs{bottom:108px}
    .ypb.chon .chs{opacity:1;transform:none;pointer-events:auto} .fade .ypb .chs{pointer-events:none}
    .ypb.chon .chz{height:44px}
    .chc{flex:none;display:flex;flex-direction:column;gap:6px;width:188px;min-height:0;padding:6px;border:1px solid transparent;border-radius:12px;background:color-mix(in srgb,var(--pnl) 92%,transparent);color:#fff;font:inherit;text-align:left;cursor:pointer;transition:background .15s,border-color .15s,transform .15s}
    .chc:hover{background:color-mix(in srgb,var(--pnl) 70%,#5a6478);transform:translateY(-2px)}
    .chc.on{border-color:var(--acc);background:color-mix(in srgb,var(--acc) 30%,var(--pnl))}
    .chi{position:relative;display:block;width:176px;height:99px;border-radius:8px;background:#111 no-repeat;overflow:hidden}
    .cht{position:absolute;right:6px;bottom:6px;padding:2px 6px;border-radius:4px;background:rgba(0,0,0,.78);font-size:11.5px;font-weight:600;font-variant-numeric:tabular-nums}
    .chn{padding:0 2px 2px;font-size:13px;font-weight:500;line-height:1.3;white-space:nowrap;overflow:hidden;text-overflow:ellipsis} .chc.on .chn{font-weight:700}
    .ypb.chon .pbtip{opacity:0!important}
    /* play / pause: a soft mark in the middle */
    .ppi{position:absolute;left:50%;top:50%;z-index:3;display:grid;place-items:center;color:#fff;opacity:0;transform:translate(-50%,-50%) scale(.82);pointer-events:none;will-change:transform,opacity;filter:drop-shadow(0 2px 14px rgba(0,0,0,.55)) drop-shadow(0 0 2px rgba(0,0,0,.35))}
    .show-panel .ppi{left:calc((100% - var(--pw)) / 2)}
    .ppi svg{width:60px;height:60px;fill:currentColor;stroke:currentColor;stroke-width:2.4;stroke-linejoin:round;stroke-linecap:round}
    /* the play bar as one floating pill in the middle (Settings → Playing → Play bar style) */
    .pbpill .pbg.r{display:none}
    .pbpill .pbg.l{left:50%;transform:translateX(-50%);bottom:26px}
    .pbpill .pbl{left:-24px;right:-24px;bottom:0;height:18px}
    .pbpill.show-panel .pbl{right:-24px}
    .pbpill .pbt{top:auto;bottom:0;height:5px;border-radius:0;transform-origin:bottom}
    .pbpill .pbh{top:auto;bottom:-5px}
    .pbpill .pbtip{bottom:92px}
    .pbpill .pbprev,.pbpill .pbgrid{display:grid} .pbprev,.pbgrid{display:none}
    .pbpill.ownbar .vgbtn{display:none}
    /* the play bar as just the line, with the time played and the time left at its ends (Settings → Playing → Play bar style) */
    .pbte{display:none;position:absolute;bottom:20px;padding:5px 10px;border-radius:9px;background:color-mix(in srgb,var(--pnl) 88%,transparent);font-size:13.5px;font-weight:600;font-variant-numeric:tabular-nums;pointer-events:none}
    .pbte.a{left:0} .pbte.b{right:0}
    .pbthin .pbg{display:none} .pbthin .pbte{display:block}
    .pbthin .pbl{left:72px;right:72px;bottom:42px}
    .pbthin .pbt{top:8px;height:4px;border-radius:2px}
    .pbthin .pbh{top:4px}
    .pbthin .pbte{bottom:54px;transform:translateY(50%)}
    .pbthin.ownbar .bar{bottom:84px}
    .pbpill.ownbar .bar{bottom:96px}
    .cards.still .card{animation:none!important}
    .motion .cards.still .card.fresh,.motion .guide .card.fresh{animation:cnew .55s cubic-bezier(.2,.8,.2,1) both!important}
    @keyframes cnew{0%{opacity:0;transform:scale(.86)}60%{opacity:1;transform:scale(1.03)}100%{transform:none}}
    /* a video picked in the ∨ menu: its picture grows from its tile to the whole screen */
    .grow{position:absolute;inset:0;z-index:9;background:#000 center/cover no-repeat;transform-origin:0 0;pointer-events:none;will-change:transform,opacity}
    /* someone you follow went live: a card at the top; click it to watch */
    .lives{position:absolute;top:14px;left:50%;transform:translateX(-50%);z-index:8;display:flex;flex-direction:column;gap:8px;align-items:center;pointer-events:none}
    .show-panel .lives{left:calc((100% - var(--pw)) / 2)}
    .livec{display:flex;align-items:center;gap:10px;min-height:52px;box-sizing:border-box;padding:6px 8px 6px 6px;border-radius:999px;background:var(--pnl);color:#fff;cursor:pointer;pointer-events:auto;box-shadow:0 6px 24px rgba(0,0,0,.45);animation:livein .4s cubic-bezier(.2,.8,.2,1);transition:opacity .25s ease,transform .25s ease,background .15s}
    .livec:hover{background:color-mix(in srgb,var(--acc) 30%,var(--pnl))}
    .livec.out{opacity:0;transform:translateY(-8px)}
    .livec .lav{flex:none;width:40px;height:40px;border-radius:50%;background:#111 center/cover no-repeat;box-shadow:0 0 0 2px var(--acc)}
    .livec .ltx{display:flex;flex-direction:column;gap:1px;min-width:0;max-width:260px}
    .livec .ln{font-size:14px;font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    .livec .lg{font-size:12px;color:#b3b8c2;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    .livec .lw{flex:none;padding:7px 12px;border-radius:999px;background:var(--acc);font-size:12.5px;font-weight:700}
    .livec .lx{flex:none;width:28px;height:28px;min-height:0;padding:0;border:0;border-radius:50%;background:none;color:#b3b8c2;font-size:18px;line-height:1;cursor:pointer}
    .livec .lx:hover{background:rgba(255,255,255,.12);color:#fff}
    @keyframes livein{from{opacity:0;transform:translateY(-14px)}}
    /* between two videos: the next one's picture, soft, until it plays (no black screen) */
    .poster{position:absolute;inset:0;z-index:1;background:#000 center/cover no-repeat;opacity:0;transition:opacity .35s ease;pointer-events:none}
    .poster.on{opacity:1;transition-duration:.18s}
    .noise{position:absolute;inset:-9px 0 0 0;opacity:.16;background:repeating-linear-gradient(0deg,#fff 0 1px,transparent 1px 3px);animation:roll .35s steps(6) infinite}
    @keyframes roll{to{transform:translateY(9px)}}
    @media (prefers-reduced-motion:reduce){.noise{animation:none}}
    .tv:not(.motion) *{animation:none !important}
    .tuning{position:relative;text-align:center;max-width:70vw}
    .tuning b{display:block;font-size:30px;font-weight:800;color:#fff}
    .tuning span{color:#aab3c4}
    /* slim bar over the top of the picture: a soft dark, blurred fade keeps the text readable on any video */
    .top{position:absolute;top:0;left:0;right:0;z-index:4;display:flex;align-items:flex-start;gap:14px;padding:var(--tpady,14px) var(--tpadx,22px) var(--tfade,40px);transition:right .3s cubic-bezier(.4,0,.2,1);pointer-events:none;isolation:isolate}
    /* the fade: blur and colour are two layers, both easing out along the same smooth curve (no visible edge where the blur stops) */
    .top::before,.top-fade .top::after{content:"";position:absolute;inset:0 0 -24px;z-index:-1;pointer-events:none;
      --ease:#000 0%,rgba(0,0,0,.74) 19%,rgba(0,0,0,.54) 34%,rgba(0,0,0,.38) 47%,rgba(0,0,0,.28) 56.5%,rgba(0,0,0,.19) 65%,rgba(0,0,0,.13) 73%,rgba(0,0,0,.075) 80.2%,rgba(0,0,0,.042) 86.1%,rgba(0,0,0,.021) 91%,rgba(0,0,0,.008) 95.2%,rgba(0,0,0,.002) 98.2%,transparent 100%;
      -webkit-mask:linear-gradient(180deg,var(--ease));mask:linear-gradient(180deg,var(--ease))}
    .top::before{backdrop-filter:blur(calc(var(--tblur,14px) * var(--bk,1))) saturate(1.1)}
    .top-fade .top::before{bottom:auto;height:calc((100% + 24px) * var(--treach,1))} /* how far down the blur reaches (Settings → Top bar) */
    .top-fade .top::after{background:color-mix(in srgb,var(--tbg,#06070a) calc(var(--talpha,60%) * 1.6),transparent);background:color-mix(in srgb,color-mix(in srgb,var(--tbg,#06070a) 45%,#000) min(100%,calc(var(--talpha,60%) * 1.6)),transparent)}
    .top > *{pointer-events:auto}
    .now{flex:1;min-width:0;cursor:pointer;border-radius:10px;transition:opacity .15s,transform .15s}
    .now:hover{opacity:.9} .now:active{transform:scale(.99)}
    .now,.now:focus,.now:focus-visible,.explore,.explore:focus,.explore input,.explore input:focus,.explore input:focus-visible,.explore textarea:focus-visible{outline:none!important}
    .explore .sfield input:focus{border-color:color-mix(in srgb,var(--acc) 55%,var(--pnl))}
    .now .t{font-size:var(--tfs,17px);font-weight:700;line-height:1.22;letter-spacing:-.008em;color:#fff;overflow-wrap:anywhere;text-wrap:pretty;text-shadow:0 1px 3px rgba(0,0,0,.55)}
    .now .age{font-weight:400;color:rgba(255,255,255,.72)}
    .now .c{display:flex;align-items:center;gap:8px;margin-top:3px;font-variant-numeric:tabular-nums;font-size:var(--tfs2,13px);color:rgba(255,255,255,.8);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;text-shadow:0 1px 2px rgba(0,0,0,.5)}
    .now .chn{flex:none;padding:1px 7px;border-radius:5px;background:var(--acc);color:#fff;font-size:11px;font-weight:800;letter-spacing:.02em;text-shadow:none}
    /* (the title's coming in is done in showNow: title first, the line under it a beat later) */
    @keyframes fadein{from{opacity:0;transform:translateY(-3px)}}
    .stay{flex:none;display:flex;align-items:center;gap:7px;max-width:32%;height:32px;padding:0 4px 0 11px;border-radius:999px;background:color-mix(in srgb,var(--acc) 82%,#000);font-size:12.5px;font-weight:700;color:#fff;box-shadow:0 4px 14px rgba(0,0,0,.3)}
    .stay[hidden]{display:none}
    .stay svg{width:14px;height:14px;flex:none;fill:none;stroke:currentColor;stroke-width:2.4;stroke-linecap:round;stroke-linejoin:round}
    .stay span{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    .stay button{min-height:0;height:24px;padding:0 10px;border:0;border-radius:999px;background:rgba(0,0,0,.32);font-size:12px;font-weight:700}
    .stay button:hover{background:rgba(0,0,0,.5)}
    .acts{flex:none;display:flex;align-items:center;gap:2px}
    .acts .ab{position:relative;width:36px;height:36px;min-height:0;padding:0;border:0;border-radius:10px;background:transparent;color:rgba(255,255,255,.92);display:flex;align-items:center;justify-content:center;transition:background .15s,color .15s,transform .15s}
    .acts .ab:hover{background:rgba(255,255,255,.16);color:#fff}
    .acts .ab:active{transform:scale(.92)}
    .acts .ab[hidden]{display:none}
    .acts .ab svg{width:20px;height:20px;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round;pointer-events:none;filter:drop-shadow(0 1px 2px rgba(0,0,0,.55))}
    .acts .ab[aria-pressed="true"]{background:var(--acc);color:#fff}
    .acts .ab.on::after{content:"";position:absolute;right:6px;top:6px;width:7px;height:7px;border-radius:50%;background:#17864a;box-shadow:0 0 0 2px rgba(0,0,0,.45)}
    .asep{width:1px;height:20px;margin:0 5px;background:rgba(255,255,255,.22)}
    .now .c .sep,.now .t .sep{opacity:.6;font-weight:400}
    .now [hidden]{display:none}
    /* top bar looks (Settings → Look & feel): rounded blocks (default), one solid bar, or a soft fade */
    .top-card .top,.top-bar .top{padding-bottom:14px}
    .top-card .top{padding:14px 22px}
    .top-card .top::before,.top-bar .top::before{display:none}
    .top-card .now,.top-card .acts,.top-card .stay{background:color-mix(in srgb,var(--tbg,var(--pnl)) var(--talpha,84%),transparent);backdrop-filter:blur(calc(var(--tblur,10px) * var(--bk,1))) saturate(1.1);border-radius:var(--trad,12px);box-shadow:0 6px 20px rgba(0,0,0,.28)}
    .top-card .now{flex:0 1 auto;min-width:0;max-width:100%;padding:var(--tpady,10px) var(--tpadx,14px)}
    .top-card .top{gap:10px}
    .top-card .top::after{content:"";flex:1;order:1}
    .top-card .stay{order:2;height:auto;padding:6px 6px 6px 12px;align-self:stretch;background:color-mix(in srgb,var(--acc) 75%,#000)}
    .top-card .acts{order:3;padding:calc(var(--tpady,10px) * .4);align-self:stretch}
    .top-bar .top{padding:var(--tpady,10px) var(--tpadx,22px)}
    .top-bar .top::after{content:"";position:absolute;inset:0;z-index:-1;background:color-mix(in srgb,var(--tbg,var(--pnl)) var(--talpha,84%),transparent);backdrop-filter:blur(calc(var(--tblur,10px) * var(--bk,1))) saturate(1.1);border-radius:0 0 var(--trad,0) var(--trad,0);border-bottom:1px solid rgba(255,255,255,.06)}
    .top-bar .now,.top-card .now{text-shadow:none}
    .top-bar .now .t,.top-card .now .t,.top-bar .now .c,.top-card .now .c,.top-bar .acts .ab svg,.top-card .acts .ab svg{text-shadow:none;filter:none}
    /* sits above YouTube's own player controls */
    .bar{position:absolute;left:50%;bottom:104px;transform:translateX(-50%);z-index:4;display:flex;gap:6px;padding:8px;border-radius:14px;background:color-mix(in srgb,var(--pnl) 88%,transparent);backdrop-filter:blur(6px);transition:opacity .25s}
    /* hiding fades the content and eases the blur out with it (fading a whole blurred block makes the blur pop) */
    .top > *,.top::before,.top::after{transition:opacity .3s ease,backdrop-filter .3s ease}
    .fade{--bk:0}
    /* the ∨ grid: the open list's videos as a big grid over the video (V, scroll down on the video, or the ∨) */
    .vgrid{position:absolute;inset:0;z-index:6;pointer-events:auto;overflow-y:auto;scroll-padding:calc(var(--vgttop,64px) + var(--vgth,46px) + 56px) 0 64px;will-change:transform;overscroll-behavior:contain;padding:0 max(28px,4vw) 48px;background:none;scrollbar-width:thin}
    /* its bar: always at the very top (also on a short list, so switching tabs never moves it), with a soft blurred fade */
    .vgbar{position:sticky;top:0;z-index:3;margin:0 calc(-1 * max(28px,4vw)) 4px;padding:var(--vgttop,64px) max(28px,4vw) 44px;background:linear-gradient(180deg,rgba(0,0,0,.85),rgba(0,0,0,.55) 45%,rgba(0,0,0,0))} /* (the same soft fade as at the bottom, no blur) */
    .vgact{position:absolute;right:max(28px,4vw);top:calc(var(--vgttop,64px) + (var(--vgth,46px) - 40px) / 2);display:flex;gap:8px}
    .vgref.spin svg{animation:lspin2 .8s linear infinite}
    @keyframes lspin2{to{transform:rotate(360deg)}}
    .vgref[hidden]{display:none}
    /* its background stays full screen and only fades (the grid slides over it) */
    .vgbg{position:absolute;inset:0;z-index:6;pointer-events:none;opacity:0;will-change:opacity;background:linear-gradient(180deg,rgba(0,0,0,.8),rgba(0,0,0,.93) 30%,rgba(0,0,0,.96))}
    .vgbg[hidden]{display:none}
    .vgrid.gmoving{pointer-events:none} .vgrid.gmoving .vgt .vgp,.vgrid.vscroll .vgt .vgp{transition:none} .vgrid.gmoving .vgt .vgp{transform:none!important;box-shadow:none!important;will-change:auto!important}
    .vgfoot{position:absolute;left:0;right:0;bottom:0;height:min(110px,14vh);z-index:6;pointer-events:none;opacity:0;background:linear-gradient(180deg,rgba(0,0,0,0),rgba(0,0,0,.55) 55%,rgba(0,0,0,.85))}
    .tv:not(.vgon) .vgfoot,.tv:not(.vgon) .vgup{display:none}
    .totop.vgup{bottom:22px;z-index:7;width:60px;height:28px;margin-left:-30px;background:rgba(30,32,40,.85);backdrop-filter:blur(8px)}
    .totop.vgup svg{width:19px;height:19px}
    .vgbg.gmove{backdrop-filter:none;background:linear-gradient(180deg,rgba(0,0,0,.8),rgba(0,0,0,.94) 30%,rgba(0,0,0,.97))}
    /* its tabs: the list's own tabs, as chips */
    .vgtabs{display:flex;justify-content:safe center;align-items:center;gap:10px;overflow-x:auto;scrollbar-width:none;padding:2px 64px} /* (room for refresh on the right) */
    .vgtabs .tab.add{min-width:var(--vgth,46px);width:var(--vgth,46px);padding:0;justify-content:center;margin-left:2px}
    .vgtabs::-webkit-scrollbar{display:none}
    .vgtabs[hidden]{display:none}
    .vgtabs .tab{min-height:var(--vgth,46px);max-width:calc(var(--vgth,46px) * 6);padding:0 var(--vgtpad,20px);border-radius:var(--vgtr,23px);background:rgba(255,255,255,.1);color:#e8ebf2;font-size:var(--vgtfs,16px);font-weight:600}
    .vgtabs .tab:not([aria-selected="true"]),.vgrid .vgx{background-color:rgba(34,37,46,.92)} /* (solid: frosting them redid a blur for every pixel the videos scrolled under them) */
    .vgrid.gmoving .vgtabs .tab,.vgrid.gmoving .vgx{backdrop-filter:none;-webkit-backdrop-filter:none} /* (none while it slides: smoother) */
    .vgtabs .tab:hover{background:rgba(255,255,255,.2);color:#fff}
    .vgtabs .tab[aria-selected="true"]{background:#f1f1f1;color:#0f0f0f}
    .vgtabs .tab[aria-selected="true"] .live{background:var(--acc)}
    .vgtabs .tab .car{display:none}
    .vgtabs .tab .tl.sr{position:static;width:auto;height:auto;overflow:hidden;clip-path:none} /* (icon tabs: here with their name too) */
    .vgtabs .tab .tx{margin-right:-6px}
    .vgrid[hidden]{display:none}
    .vgrid.peek{pointer-events:none;overflow:hidden}
    /* (moving: the background's blur is off, nothing to redraw every frame) */
    /* "more": pulling past the end of a list lifts it only a little; a thin ring fills as you get there */
    .lpull{position:absolute;left:0;right:0;bottom:0;height:0;display:flex;align-items:center;justify-content:center;gap:9px;color:#9aa3b5;font-weight:600;font-size:12px;letter-spacing:.02em;overflow:hidden;z-index:4;pointer-events:none;opacity:0;transition:color .2s ease}
    .lpull.vgpull{z-index:7;font-size:13px}
    .pulling > .totop{opacity:0!important;pointer-events:none!important}
    /* the open grid's top hot zone: glows like the screen edge that brings the list out */
    .vgtop{position:absolute;top:0;left:0;right:0;z-index:7;pointer-events:none;opacity:0;transition:opacity .25s ease;background:linear-gradient(180deg,color-mix(in srgb,var(--acc) 30%,transparent),transparent)}
    .vgtop.on{opacity:1}
    .lpull .ring{width:18px;height:18px;flex:none;transform:rotate(-90deg)}
    .lpull .ring circle{fill:none;stroke-width:2.2}
    .lpull .ring .bg{stroke:rgba(255,255,255,.16)}
    .lpull .ring .fg{stroke:#c9d2e6;stroke-linecap:round;stroke-dasharray:44;stroke-dashoffset:44;transition:stroke .2s ease}
    .lpull.ready{color:#fff}
    .lpull.ready .ring .fg{stroke:var(--acc)}
    .lpull.busy .ring{animation:lspin .8s linear infinite}
    .lpull.busy .ring .fg{stroke-dashoffset:30;stroke:#fff}
    @keyframes lspin{from{transform:rotate(-90deg)}to{transform:rotate(270deg)}}
    .vgrid .vgx{margin-left:auto;width:40px;height:40px;min-height:0;padding:0;border:0;border-radius:50%;display:grid;place-items:center;background:rgba(255,255,255,.1);color:#fff}
    .vgrid .vgx:hover{background:rgba(255,255,255,.2)}
    .vgrid .vgx svg{width:20px;height:20px;fill:none;stroke:currentColor;stroke-width:2.4;stroke-linecap:round;stroke-linejoin:round}
    .vgrid .vgl{display:grid;grid-template-columns:repeat(var(--vgc,3),minmax(0,1fr));gap:calc(72px / var(--vgc,3)) calc(60px / var(--vgc,3));max-width:1700px;margin:0 auto}
    .vgt{display:block;min-width:0;cursor:pointer;border-radius:12px;outline:none;color:inherit;text-decoration:none}
    .vgt .vgeye{display:inline-flex;align-items:center;gap:5px}
    .vgt .vgeye svg{width:14px;height:14px;fill:none;stroke:currentColor;stroke-width:2.2;stroke-linecap:round;stroke-linejoin:round}
    .vgt.voff .vgp img{filter:grayscale(1) brightness(.55)}
    .vgt.voff .vgtt,.vgt.voff .vgm{opacity:.6}
    .vgoffs{grid-column:1/-1;margin-top:8px}
    .vgoh{margin:4px 0 12px;color:#8d97ab;font-size:12px;font-weight:800;letter-spacing:.08em;text-transform:uppercase}
    .vgog{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:16px 14px}
    .vgog .vgt .vgp{border-radius:9px}
    .vgog .vgt .vgd{display:none}
    .vgog .vgt .vgtt{margin-top:6px;font-size:12.5px;-webkit-line-clamp:1}
    .vgog .vgt .vgm{font-size:11.5px}
    .vgt.venter{animation:venter .26s cubic-bezier(.4,0,.2,1) both}
    @keyframes venter{from{opacity:0;transform:translateY(12px) scale(.985)}}
    .vgt .vgp{position:relative;aspect-ratio:16/9;border-radius:12px;overflow:hidden;background:#151821;transition:transform .18s ease,box-shadow .18s ease}
    /* swiping a tile sideways: the very same sideways track as a row in the list (bin and plus behind the picture) */
    .vgt .vgp > .sw{position:absolute;inset:0;margin:0;border-radius:0}
    .vgt .vgp .track{height:100%}
    .vgt .vgs{position:relative;height:100%;scroll-snap-align:start;background:#151821;overflow:hidden}
    .vgt .vgp > .sw.gone{overflow:hidden}
    .vgrid{--aico:32px}
    .vgt .vgs.flash{animation:flash .55s ease}
    .vgt .vgok{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);padding:6px 14px;border-radius:999px;background:rgba(0,0,0,.8);color:#fff;font-size:13px;font-weight:800;white-space:nowrap;pointer-events:none;animation:vgok 1.1s ease forwards}
    @keyframes vgok{0%{opacity:0;transform:translate(-50%,-40%)}15%,70%{opacity:1;transform:translate(-50%,-50%)}100%{opacity:0}}
    .vgt img{width:100%;height:100%;object-fit:cover;display:block}
    .vgt:hover .vgp,.vgt:focus-visible .vgp{transform:scale(var(--vggrow,1.03));box-shadow:0 0 0 3px #fff,0 14px 34px rgba(0,0,0,.6);will-change:transform} /* (a layer of its own only while it's the one under the mouse: one per tile made the whole grid heavy to slide in) */
    .dragging .vgt .vgp{transform:none!important;box-shadow:none!important}
    .vgrid.vscroll .vgt:hover .vgp{transform:none;box-shadow:none} /* scrolling: tiles passing under the pointer don't light up one by one */
    .vgrid.vscroll .vgt.vnow:hover .vgp{box-shadow:0 0 0 3px var(--acc)}
    .vgt{outline:none}
    .vgt.vnow .vgp{box-shadow:0 0 0 3px var(--acc)}
    .vgt .vgd{position:absolute;right:8px;bottom:8px;padding:1px 6px;border-radius:5px;background:rgba(0,0,0,.82);color:#fff;font-size:12px;font-weight:700;font-variant-numeric:tabular-nums}
    .vgt .vgm,.item .txt,.chc,.dts,.upn{font-variant-numeric:tabular-nums}
    .vgt .vgn{position:absolute;left:8px;top:8px;padding:2px 8px;border-radius:999px;background:var(--acc);color:#fff;font-size:11px;font-weight:800;letter-spacing:.04em}
    .vgt .vgpg{position:absolute;left:0;bottom:0;height:4px;background:#f03}
    .vgt.vnow .vgs::after{content:"";position:absolute;left:0;right:0;bottom:0;height:4px;background:rgba(255,255,255,.22);z-index:1}
    .vgt.vnow .vgpg{z-index:2;background:var(--acc);transition:width 1s linear;box-shadow:0 0 8px color-mix(in srgb,var(--acc) 70%,transparent)}
    .vgt.vnow .vgpg::after{content:"";position:absolute;right:-4px;top:50%;width:9px;height:9px;border-radius:50%;background:#fff;transform:translateY(-50%);box-shadow:0 0 6px var(--acc)}
    .tv:not(.motion) .vgt.vnow .vgpg,.tv.eco .vgt.vnow .vgpg{transition:none}
    .vgt.vdone .vgp{opacity:var(--wop,.5)}
    .vgt .vgtt{margin-top:10px;font-weight:700;font-size:calc(17px - var(--vgc,3) * .6px);line-height:1.26;letter-spacing:-.006em;text-wrap:pretty;color:#fff;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
    .vgt .vgm{margin-top:3px;color:#aab3c4;font-size:calc(14px - var(--vgc,3) * .4px);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    .vgrid .vgend{grid-column:1/-1;text-align:center;color:#8d97ab;font-size:13px;padding:22px 0}
    /* the ∨ at the bottom of the video: opens the grid (it fades with the rest of YTV's UI) */
    .vgbtn{position:absolute;left:50%;bottom:3px;z-index:4;width:34px;height:18px;min-height:0;margin-left:-17px;padding:0;border:0;border-radius:999px;display:grid;place-items:center;background:rgba(0,0,0,.45);color:#fff;pointer-events:auto;opacity:.85;transition:opacity .3s ease,background .15s}
    .vgbtn:hover{background:var(--acc);opacity:1}
    .vgbtn svg{width:15px;height:15px;fill:none;stroke:currentColor;stroke-width:2.6;stroke-linecap:round;stroke-linejoin:round}
    .fade .vgbtn,.show-guide .vgbtn,.show-start .vgbtn,.vgon .vgbtn{opacity:0;pointer-events:none}
    .nogrid .vgbtn{display:none}
    /* two fingers sideways on the video: a small pill like the ∨ comes in from that side with your swipe, and lights up when it switches */
    .swh{position:absolute;top:50%;z-index:5;width:20px;height:40px;margin-top:-20px;border-radius:999px;display:grid;place-items:center;background:rgba(0,0,0,.45);color:#fff;opacity:0;pointer-events:none;will-change:transform,opacity}
    .swh.r{right:10px} .swh.l{left:10px} .show-panel .swh.r{right:calc(var(--pw) + 10px)}
    .swh svg{width:15px;height:15px;fill:none;stroke:currentColor;stroke-width:2.6;stroke-linecap:round;stroke-linejoin:round}
    .swh.back{transition:opacity .2s ease,transform .2s ease}
    .swh.go{background:var(--acc)}
    .fade .top > *,.fade .top::before,.fade .top::after,.fade .bar,.fade .panel{opacity:0}
    .fade .top,.fade .bar,.fade .panel{pointer-events:none}
    .panel{transition:opacity .3s ease,backdrop-filter .3s ease}
    .fade .top > *,.fade .bar{pointer-events:none}
    .panel{position:absolute;top:0;right:0;bottom:0;width:var(--pw);z-index:5;display:none;flex-direction:column;background:var(--pbg);border-left:1px solid color-mix(in srgb,var(--pnl) 60%,#8a96ad)}
    .panel{backdrop-filter:blur(calc(var(--pblur,16px) * var(--bk,1))) saturate(1.15);top:var(--pgap,0px);right:var(--pgap,0px);bottom:var(--pgap,0px);border-radius:var(--prad,0px);overflow:hidden}
    .grip{border-radius:var(--prad,0px) 0 0 var(--prad,0px)}
    .show-panel .panel{display:flex}
    .motion.show-panel .panel{animation:pin .3s cubic-bezier(.4,0,.2,1)}
    .motion .panel.closing{display:flex;animation:pout .2s ease forwards;pointer-events:none}
    @keyframes pout{to{transform:translateX(28px);opacity:0}}
    @keyframes pin{from{transform:translateX(24px);opacity:0}}
    .show-panel .top{right:calc(var(--pw) + var(--pgap,0px))}
    .show-panel .bar,.show-panel .toast{left:calc((100% - var(--pw)) / 2)}
    .bar[hidden]{display:none}
    .grip{position:absolute;left:-5px;top:0;bottom:0;width:11px;z-index:6;cursor:ew-resize;touch-action:none}
    .grip:hover,.grip.on{background:linear-gradient(90deg,transparent 4px,var(--acc) 4px,var(--acc) 6px,transparent 6px)}
    /* header: underline tabs (Feed · channel ▾ · topic) and the panel's buttons */
    .phead{background:color-mix(in srgb,color-mix(in srgb,var(--pnl) 80%,#000) min(100%,calc(var(--palpha,80%) + 25%)),transparent);padding:6px 8px 0;border-bottom:1px solid color-mix(in srgb,var(--pnl) 70%,#8a96ad)}
    .prow{display:flex;align-items:flex-end;gap:4px;min-width:0}
    .ptabs{position:relative;display:flex;gap:0;flex:1;min-width:0;overflow-x:auto;scrollbar-width:none;-webkit-mask:linear-gradient(90deg,#000 calc(100% - 18px),transparent);mask:linear-gradient(90deg,#000 calc(100% - 18px),transparent)}
    .ptabs::-webkit-scrollbar{display:none}
    .tab{position:relative;flex:none;min-height:32px;max-width:150px;padding:0 8px;border:0;border-radius:8px 8px 0 0;background:none;color:#aab3c4;font-size:12.5px;font-weight:700;display:inline-flex;align-items:center;gap:5px;white-space:nowrap;overflow:hidden;transition:color .18s,background .18s}
    .tab:hover{background:color-mix(in srgb,var(--pnl) 75%,#5a6680);color:#fff}
    .tab[aria-selected="true"]{color:#fff;background:none}
    .tab .tl{overflow:hidden;text-overflow:ellipsis}
    .tab .cnt{min-width:16px;padding:0 5px;border-radius:999px;font-size:11px;font-weight:800;background:rgba(255,255,255,.12);color:#fff;text-align:center;font-variant-numeric:tabular-nums}
    .tab[aria-selected="true"] .cnt{background:var(--acc)}
    .tab .cnt.bump{animation:bump .4s cubic-bezier(.4,0,.2,1)}
    @keyframes bump{40%{transform:scale(1.4)}}
    .tab .car{display:inline-flex;width:18px;height:18px;margin-right:-4px;border-radius:5px;align-items:center;justify-content:center;transition:background .15s,transform .2s}
    .tab .car:hover{background:rgba(255,255,255,.14)}
    .tab .car svg,.tab .si,.tab .tx svg{width:14px;height:14px;fill:none;stroke:currentColor;stroke-width:2.4;stroke-linecap:round;stroke-linejoin:round;flex:none}
    .tab.add{width:36px;padding:0 4px;margin-left:4px;justify-content:center;color:#8d97ab}
    .tab.add svg{width:15px;height:15px;fill:none;stroke:currentColor;stroke-width:2.4;stroke-linecap:round}
    .tab .tx{display:inline-flex;width:18px;height:18px;margin-right:-4px;border-radius:6px;align-items:center;justify-content:center;opacity:.7}
    .tab .tx:hover{opacity:1;background:rgba(255,255,255,.14)}
    .live{width:6px;height:6px;flex:none;border-radius:50%;background:#ff2d2d;box-shadow:0 0 0 3px rgba(255,45,45,.2)}
    /* (the live dot stays still: a never-ending animation over the blurred list cost every frame of the page) */
    .tind{position:absolute;left:0;bottom:0;height:2.5px;width:0;border-radius:2px 2px 0 0;background:var(--acc);pointer-events:none;opacity:0;transition:transform .3s cubic-bezier(.4,0,.2,1),width .3s cubic-bezier(.4,0,.2,1),opacity .2s}
    .phead .pb{flex:none;align-self:center;width:30px;min-height:30px;margin:0;padding:0;border:0;background:none;color:#aab3c4;font-size:13px;display:inline-flex;align-items:center;justify-content:center;gap:6px;border-radius:9px;transition:color .15s,background .15s}
    .phead .pb:hover{color:#fff;background:color-mix(in srgb,var(--pnl) 70%,#5a6680)}
    .phead .pb svg{width:16px;height:16px;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round;pointer-events:none}
    .phead .pb[hidden]{display:none}
    .prow{margin-right:-4px} /* the sorting button (always there) sits flush in the top-right corner, on every tab */
    /* the list filter: a funnel (with how many filters are on), chips under the tabs, and its panel */
    .phead .filtb{position:relative}
    .phead .filtb.on{color:#fff}
    .phead .filtb.open{color:#fff;background:color-mix(in srgb,var(--pnl) 70%,#5a6680)}
    .fdot{position:absolute;top:0;right:-2px;min-width:14px;height:14px;padding:0 3px;border-radius:7px;background:var(--acc);color:#fff;font-size:9.5px;font-weight:800;line-height:14px;text-align:center;pointer-events:none}
    .phead .filtb.paused .fdot{background:#5a6274;color:#c9cfdb}
    .fdot[hidden],.fstrip[hidden],.fpop[hidden]{display:none}
    .fpill{display:inline-flex;align-items:center;gap:2px;height:22px;padding:0 4px 0 2px;border-radius:999px;background:rgba(255,255,255,.1)}
    .fpill .fpw{min-height:0;height:22px;padding:0 4px 0 8px;border:0;background:none;color:#dfe3ec;font-size:11.5px;font-weight:600}
    .fpill .fdotsep{color:#8d97ab}
    .fpill .fclear{margin:0;height:22px}
    /* the ⋯ menu */
    .pop .mi{min-height:36px;gap:10px;padding:0 10px;border-radius:9px}
    .pop .mic{display:inline-flex;width:18px;height:18px;opacity:.85}
    .pop .mic svg{width:18px;height:18px;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}
    .pop .ml{flex:1}
    .pop .msep{height:1px;margin:5px 4px;background:rgba(255,255,255,.12)}
    .pop .ph{padding:4px 10px 6px;color:#8d97ab;font-size:11.5px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:280px}
    .pop .mk{flex:none;margin-left:auto;padding-left:12px;color:#7d8699;font-size:11.5px;font-weight:600;white-space:nowrap}
    .pop .mi .ml{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    .acts .moreb[aria-pressed="true"]{background:rgba(255,255,255,.18)}
    .phead .sortb[aria-pressed="true"]{color:#fff}
    .phead .twsb.open,.phead .histb[aria-pressed="true"]{color:#fff;background:color-mix(in srgb,var(--pnl) 70%,#5a6680)}
    /* History */
    .hpage{padding:6px 6px 12px}
    .histhead{display:flex;align-items:baseline;gap:8px;padding:4px 6px 10px;color:#aab3c4;font-size:12px}
    .histhead b{color:#fff;font-size:14px}
    .hseg{display:flex;gap:2px;padding:2px;border-radius:9px;background:rgba(0,0,0,.3)}
    .hseg button{min-height:0;height:26px;padding:0 11px;border:0;border-radius:7px;background:none;color:#aab3c4;font-size:12px;font-weight:600}
    .hseg button.on{background:var(--acc);color:#fff}
    .hseg button:not(.on):hover{color:#fff;background:rgba(255,255,255,.08)}
    .histhead .hclear{margin-left:auto;min-height:0;height:24px;padding:0 10px;border:0;border-radius:7px;background:rgba(255,255,255,.08);color:#cfd4de;font-size:12px}
    .histhead .hclear:hover{background:rgba(255,255,255,.16);color:#fff}
    .hlist{display:flex;flex-direction:column;gap:var(--gap,2px)}
    .hrow{display:flex;align-items:center;gap:10px;width:100%;min-height:0;padding:6px;border:0;border-radius:var(--rrad,7px);background:var(--rowbg,rgba(255,255,255,.04));color:#e8ebf2;text-align:left;font:inherit}
    .hrow:hover{background:color-mix(in srgb,var(--pnl) 60%,#5a6680)}
    .hrow.hnow{box-shadow:inset 3px 0 0 var(--acc);background:color-mix(in srgb,var(--acc) 22%,var(--pnl))}
    .hrow .thumb{width:calc(var(--tw,140px) * .72);flex:none;position:relative}
    .hpbar{position:absolute;left:0;bottom:0;height:3px;background:var(--acc);border-radius:0 2px 0 0}
    .htx{display:flex;flex-direction:column;gap:3px;min-width:0}
    .htx b{font-size:var(--fs1,13px);font-weight:600;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
    .htx span{font-size:var(--fs2,12px);color:#aab3c4;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    /* Find Twitch streamers */
    .fpop.twpop{top:0;right:0;left:0;bottom:0;width:auto;max-height:none;padding:14px 14px 12px;border:0;border-radius:0;box-shadow:none;background:color-mix(in srgb,var(--pnl) 96%,#000);z-index:12}
    .twpop h4{align-items:center}
    .twpop h4 .fcount{margin-left:auto}
    .twpop .twx{width:28px;height:28px;min-height:0;flex:none;padding:0;border:0;border-radius:8px;background:rgba(255,255,255,.08);color:#cfd4de;display:inline-flex;align-items:center;justify-content:center}
    .twpop .twx:hover{background:rgba(255,255,255,.16);color:#fff}
    .twpop .twx svg{width:14px;height:14px;fill:none;stroke:currentColor;stroke-width:2.4;stroke-linecap:round}
    .twpop .twq{width:100%;min-height:0;height:32px;margin:2px 0 8px;padding:0 10px;border:1px solid color-mix(in srgb,var(--pnl) 55%,#8a96ad);border-radius:8px;background:#0e121b;color:#fff;font:inherit;font-size:13px}
    .twres{display:flex;flex-direction:column;gap:2px}
    .twhit{display:flex;align-items:center;gap:9px;padding:5px 4px;border-radius:8px}
    .twhit:hover{background:rgba(255,255,255,.06)}
    .twav{width:30px;height:30px;flex:none;border-radius:50%;overflow:hidden;background:rgba(255,255,255,.08)}
    .twav img{width:100%;height:100%;object-fit:cover}
    .twhit:not(.tson) .twav{filter:grayscale(1);opacity:.7}
    .twtx{display:flex;flex-direction:column;min-width:0;flex:1}
    .twtx b{font-size:13px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    .twtx span{font-size:11.5px;color:#8d97ab}
    .twhit.tson .twtx span{color:#ff8a8a}
    .twcat{display:flex;align-items:center;gap:10px;width:100%;min-height:0;padding:5px 4px;border:0;border-radius:8px;background:none;color:#e8ebf2;text-align:left;font:inherit}
    .twcat:hover{background:rgba(255,255,255,.06)}
    .twart{width:30px;height:40px;flex:none;border-radius:4px;overflow:hidden;background:rgba(255,255,255,.08)}
    .twart img{width:100%;height:100%;object-fit:cover}
    .twback2{display:flex;align-items:center;gap:8px;width:100%;min-height:0;height:30px;margin:0 0 4px;padding:0 6px;border:0;border-radius:8px;background:rgba(255,255,255,.06);color:#fff;font:inherit;font-size:12.5px;font-weight:700}
    .twback2 svg{width:14px;height:14px;fill:none;stroke:currentColor;stroke-width:2.4;stroke-linecap:round;stroke-linejoin:round}
    .twback2 i{margin-left:auto;font-style:normal;font-weight:600;color:#ff8a8a;font-size:11.5px}
    .twstream{cursor:pointer}
    .twstream .twtx span{color:#aab3c4 !important;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    .twadd{width:28px;height:28px;min-height:0;flex:none;padding:0;border:0;border-radius:50%;background:rgba(255,255,255,.1);color:#fff;display:inline-flex;align-items:center;justify-content:center}
    .twadd svg{width:15px;height:15px;fill:none;stroke:currentColor;stroke-width:2.6;stroke-linecap:round;stroke-linejoin:round;pointer-events:none}
    .twadd:hover{background:var(--acc)}
    .twadd.on{background:color-mix(in srgb,#17864a 70%,var(--pnl))}
    /* Settings over TV */
    .setwrap{position:absolute;inset:0;z-index:30;display:grid;place-items:center;background:rgba(0,0,0,.55);backdrop-filter:blur(calc(6px * var(--bk,1)))}
    .setwrap[hidden]{display:none}
    .setbox{width:100%;height:100%;display:flex;flex-direction:column;overflow:hidden;background:#14161b} /* the whole screen: the settings page lays itself out for its full width */
    .motion .setbox{animation:fpin .2s ease}
    .setbar{display:flex;align-items:center;gap:10px;padding:8px 10px 8px 16px;border-bottom:1px solid color-mix(in srgb,var(--pnl) 60%,#8a96ad);color:#8d97ab;font-size:12px}
    .setbar b{color:#fff;font-size:13.5px}
    .setbar .setx{margin-left:auto;width:32px;min-height:0;height:32px;padding:0;border:0;border-radius:8px;background:rgba(255,255,255,.08);font-size:15px}
    .setbar .setx:hover{background:var(--acc)}
    .setf{flex:1;width:100%;border:0;background:#14161b}
    .fstrip{display:flex;flex-wrap:wrap;align-items:center;gap:5px;padding:4px 0 7px}
    .fchip{display:inline-flex;align-items:center;gap:2px;min-height:0;height:22px;padding:0 3px 0 9px;border:0;border-radius:999px;background:rgba(255,255,255,.1);color:#dfe3ec;font-size:11.5px;font-weight:600}
    .fchip i{font-style:normal;width:16px;text-align:center;opacity:.55}
    .fchip:hover{background:rgba(255,255,255,.16)} .fchip:hover i{opacity:1}
    .fclear{min-height:0;height:22px;margin-left:auto;padding:0 4px;border:0;background:none;color:#8d97ab;font-size:11.5px;text-decoration:underline}
    .fclear:hover{color:#fff;background:none}
    .fpop{position:absolute;z-index:9;top:44px;right:8px;width:min(300px,calc(100% - 16px));max-height:calc(100% - 56px);overflow:auto;padding:12px 12px 10px;border-radius:12px;background:var(--pnl);border:1px solid color-mix(in srgb,var(--pnl) 55%,#8a96ad);box-shadow:0 16px 40px rgba(0,0,0,.55);color:#e8ebf2;font-size:12.5px;line-height:1.35}
    .motion .fpop{animation:fpin .16s ease}
    @keyframes fpin{from{opacity:0;transform:translateY(-4px)}}
    .fpop h4{margin:0 0 8px;font-size:13px;display:flex;justify-content:space-between;align-items:baseline;gap:8px}
    .fpop .fcount{color:#8d97ab;font-weight:600;font-size:11.5px;font-variant-numeric:tabular-nums}
    .fsec{padding:9px 0;border-top:1px solid color-mix(in srgb,var(--pnl) 60%,#8a96ad)}
    .flbl{font-size:11.5px;font-weight:700;color:#aab3c4;margin-bottom:6px}
    .fseg{display:flex;gap:2px;padding:2px;border-radius:8px;background:rgba(0,0,0,.3)}
    .fodir{margin-top:6px}.fodir[hidden]{display:none}
    .fseg button{flex:1;min-height:0;height:26px;padding:0 4px;border:0;border-radius:6px;background:none;color:#aab3c4;font-size:12px;font-weight:600;white-space:nowrap}
    .fseg button.on{background:var(--acc);color:#fff}
    .fseg button:not(.on):hover{color:#fff;background:rgba(255,255,255,.08)}
    .fline{display:flex;align-items:center;gap:6px;margin-top:6px;min-height:26px;color:#cfd4de}
    .fline.off{opacity:.45}
    .ftx{cursor:pointer;user-select:none}
    .fck{width:16px;height:16px;min-height:0;flex:none;padding:0;border:1.5px solid #6b7488;border-radius:4px;background:none;display:inline-flex;align-items:center;justify-content:center}
    .fck.on{background:var(--acc);border-color:var(--acc)}
    .fck.on::after{content:"";width:8px;height:4px;margin-top:-2px;border:2px solid #fff;border-top:0;border-right:0;transform:rotate(-45deg)}
    .fpop .fnum{width:54px;min-height:0;height:26px;padding:0 6px;border:1px solid color-mix(in srgb,var(--pnl) 55%,#8a96ad);border-radius:6px;background:#0e121b;color:#fff;font:inherit;font-size:12.5px;text-align:right}
    .fsel{height:26px;padding:0 4px;border:1px solid color-mix(in srgb,var(--pnl) 55%,#8a96ad);border-radius:6px;background:#0e121b;color:#fff;font:inherit;font-size:12.5px}
    .fnote{margin-top:5px;font-size:11px;color:#8d97ab}
    .fnote:empty{display:none}
    .ffoot{display:flex;justify-content:space-between;align-items:center;gap:8px;padding-top:10px;border-top:1px solid color-mix(in srgb,var(--pnl) 60%,#8a96ad);font-size:11.5px;color:#8d97ab}
    .ffoot button{min-height:0;height:28px;padding:0 12px;border:0;border-radius:7px;background:rgba(255,255,255,.1);color:#fff;font-size:12px;font-weight:600}
    @keyframes spin{to{transform:rotate(360deg)}}
    /* the ▾ channel list */
    .chmenu.ingrid{z-index:9;max-height:50vh}
    .chmenu{position:absolute;z-index:8;width:min(250px,80%);max-height:60%;overflow:auto;padding:6px;border-radius:12px;background:var(--pnl);border:1px solid color-mix(in srgb,var(--pnl) 55%,#8a96ad);box-shadow:0 14px 36px rgba(0,0,0,.5);opacity:0;transform:translateY(-6px) scale(.97);transform-origin:top left;transition:opacity .16s ease,transform .18s cubic-bezier(.4,0,.2,1)}
    .chmenu.on{opacity:1;transform:none}
    .chmenu .cm{display:flex;align-items:center;gap:10px;width:100%;min-height:36px;padding:0 10px;border:0;background:none;text-align:left;font-size:13.5px}
    .chmenu .cm:hover,.chmenu .cm:focus-visible{background:color-mix(in srgb,var(--acc) 28%,var(--pnl));outline:none}
    .chmenu .cm.sel{background:color-mix(in srgb,var(--acc) 18%,var(--pnl))}
    .chmenu .n{min-width:18px;font-weight:800;color:color-mix(in srgb,var(--acc) 60%,#fff);font-variant-numeric:tabular-nums}
    .chmenu .nm{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    .chmenu .sep{height:1px;margin:5px 6px;background:color-mix(in srgb,var(--pnl) 55%,#8a96ad)}
    .chmenu .more .nm{color:#aab3c4}
    .pwrap{position:relative;flex:1;min-height:0;display:flex;flex-direction:column}
    .pbody{position:relative;flex:1;min-height:0;overflow:auto;padding:4px 6px;overscroll-behavior:contain}
    /* the end of a list: load more */
    .endline{margin:10px 0 16px;text-align:center;font-size:12px;color:#8d97ab}
    .endline[hidden]{display:none}
    .more{display:flex;align-items:center;justify-content:center;gap:8px;width:100%;min-height:44px;margin:8px 0 14px;border:1.5px dashed color-mix(in srgb,var(--pnl) 45%,#8a96ad);border-radius:var(--rrad,7px);background:transparent;color:#aab3c4;font-size:13px;font-weight:600;transition:color .2s ease,border-color .2s ease,background .2s ease}
    .more:hover{color:#fff;border-color:var(--acc);background:color-mix(in srgb,var(--acc) 12%,transparent)}
    .more[hidden]{display:none}
    .more svg{width:16px;height:16px;fill:none;stroke:currentColor;stroke-width:2.4;stroke-linecap:round;stroke-linejoin:round}
    /* the slim bar slides in from under the tabs, never over them */
    .pwrap{overflow:hidden}
    /* depth: the list softly fades out at an edge where there is more to scroll */
    .edgefade .pbody.ft{-webkit-mask-image:linear-gradient(180deg,transparent 0,#000 22px);mask-image:linear-gradient(180deg,transparent 0,#000 22px)}
    .edgefade .pbody.fb{-webkit-mask-image:linear-gradient(0deg,transparent 0,#000 28px);mask-image:linear-gradient(0deg,transparent 0,#000 28px)}
    .edgefade .pbody.ft.fb{-webkit-mask-image:linear-gradient(180deg,transparent 0,#000 22px,#000 calc(100% - 28px),transparent 100%);mask-image:linear-gradient(180deg,transparent 0,#000 22px,#000 calc(100% - 28px),transparent 100%)}
    /* back to the top, once you're far down */
    .totop{position:absolute;left:50%;bottom:12px;z-index:3;width:52px;height:24px;min-height:0;margin-left:-26px;padding:0;border:0;border-radius:999px;display:grid;place-items:center;background:rgba(0,0,0,.6);box-shadow:0 6px 16px rgba(0,0,0,.45);color:#fff;opacity:0;transform:translateY(8px);pointer-events:none;transition:opacity .25s ease,transform .25s cubic-bezier(.4,0,.2,1),background .15s ease}
    .totop.on{opacity:1;transform:none;pointer-events:auto}
    .totop::before{content:"";position:absolute;inset:-10px -10px} /* (comfortable to click: bigger than it looks) */
    .totop:hover{background:var(--acc)}
    .totop svg{width:17px;height:17px;fill:none;stroke:currentColor;stroke-width:2.6;stroke-linecap:round;stroke-linejoin:round;transform:rotate(180deg)}

    .ptitle{margin:4px 8px 8px;font-size:11px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:#aab3c4}
    .hintline{margin:6px 8px 8px;font-size:12px;color:#aab3c4}
    .empty{margin:28px 16px;text-align:center;color:#aab3c4;font-size:13.5px;line-height:1.5}
    .empty b{display:block;margin-bottom:4px;color:#fff;font-size:15px}
    .empty:has(.skel){margin:0;text-align:left}
    /* loading: placeholder rows that shimmer */
    .skel{display:flex;flex-direction:column;gap:var(--gap)}
    .srow{display:flex;gap:10px;align-items:center;padding:6px}
    .srow .sth{flex:none;width:min(var(--tw),45%);aspect-ratio:16/9;border-radius:7px}
    .srow .stx{flex:1;height:12px;border-radius:6px;margin-right:30%}
    .srow .sth,.srow .stx{position:relative;overflow:hidden;background:rgba(255,255,255,.06)}
    .motion .srow .sth::after,.motion .srow .stx::after{content:"";position:absolute;inset:0;background:linear-gradient(90deg,transparent,rgba(255,255,255,.09),transparent);transform:translateX(-100%);animation:shim 1.3s ease-in-out infinite}
    @keyframes shim{to{transform:translateX(100%)}}
    /* rows: each is a sideways scroller [left action | video | right action] resting on the video */
    .lbox{display:flex;flex-direction:column}
    .lbox .mid{flex:1}
    .sw{position:relative;margin:0 0 var(--gap);border-radius:var(--rrad,7px);overflow-x:auto;overflow-y:hidden;scroll-snap-type:x mandatory;scrollbar-width:none;overscroll-behavior-x:contain;container-type:inline-size}
    .sw::-webkit-scrollbar{display:none}
    .sw.gone{pointer-events:none;overflow:hidden}
    /* the playing row stays at the top while you scroll down past it (never at the bottom) */
    /* what's playing, as a slim bar over the top of the list once its row scrolls away (scroll-linked, no layout changes) */
    .nowbar{position:absolute;left:6px;right:6px;top:4px;z-index:3;display:flex;align-items:center;gap:9px;min-height:0;height:calc(var(--rowh) * .56);padding:3px 10px 3px 5px;border:1px solid var(--acc);border-radius:var(--rrad,7px);box-sizing:border-box;background:color-mix(in srgb,var(--acc) 34%,var(--pnl));box-shadow:0 8px 18px -6px rgba(0,0,0,.6);text-align:left;opacity:0;transform:translateY(-105%);pointer-events:none;will-change:transform,opacity}
    .nowbar.on{pointer-events:auto}
    .nowbar.ease{transition:opacity .28s ease,transform .3s cubic-bezier(.4,0,.2,1)}
    .nowbar:hover{background:color-mix(in srgb,var(--acc) 44%,var(--pnl))}
    .nowbar .nth{flex:none;height:100%;aspect-ratio:16/9;border-radius:5px;background:#111 center/cover no-repeat}
    .nowbar .nt{flex:1;min-width:0;font-size:var(--fs,13px);font-weight:600;color:#fff;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    .sw.moved .item{background:color-mix(in srgb,#17864a 30%,var(--pnl))}
    .sw.dragslot{opacity:.25}
    .tv.dragging .nowbar,.tv.dragging .totop{pointer-events:none} /* (while you drag, the copy of what's playing never gets in the way of where it lands) */
    .dragghost{position:absolute;z-index:9;margin:0;pointer-events:none;box-shadow:0 14px 34px rgba(0,0,0,.55);border-radius:10px;will-change:transform;opacity:.96}
    .track{display:grid;grid-template-columns:var(--R,200px) 100cqw var(--R,200px)}
    .act{display:flex;align-items:center;color:#fff;scroll-snap-align:start}
    .act.left{justify-content:flex-start}
    .act.right{scroll-snap-align:end;justify-content:flex-end}
    /* the icons stay put at the list's edge while the video slides off them, as if uncovered from behind */
    .act.left svg{position:sticky;left:22px;margin-left:22px} .act.right svg{position:sticky;right:22px;margin-right:22px}
    .act.rm{background:color-mix(in srgb,var(--rmc,#d93a3f) calc(40% + var(--p,0) * 45%),var(--pnl))}
    .act.add{background:color-mix(in srgb,var(--addc,#17864a) calc(40% + var(--p,0) * 45%),var(--pnl))}
    .sw.armed .act.rm{background:var(--rmc,#d93a3f)} .sw.armed .act.add{background:var(--addc,#17864a)}
    .sw.nextup .act.add{background:color-mix(in srgb,var(--nxc,#3d7be0) calc(40% + var(--p,0) * 45%),var(--pnl))} .sw.nextup.armed .act.add{background:var(--nxc,#3d7be0)}
    .sw.no .act{background:color-mix(in srgb,#6b7385 30%,var(--pnl))}
    .act svg{width:var(--aico,24px);height:var(--aico,24px);fill:none;stroke:currentColor;stroke-width:2.3;stroke-linecap:round;stroke-linejoin:round;transform:scale(calc(.65 + var(--p,0) * .35));transition:transform .16s cubic-bezier(.4,0,.2,1)}
    .sw.armed .act svg{transform:scale(1.18)}
    .sw.no .act svg{opacity:.35}
    .item{position:relative;display:flex;gap:10px;align-items:center;min-width:0;min-height:var(--rowh);padding:5px;border:1px solid transparent;border-radius:var(--rrad,7px);background:var(--rowbg);text-align:left;cursor:pointer;scroll-snap-align:start;scroll-initial-target:nearest;transition:background .15s}
    .item:hover{background:color-mix(in srgb,var(--pnl) 70%,#5a6680)}
    .item.cur{background:color-mix(in srgb,var(--acc) 34%,var(--pnl));border-color:var(--acc)}
    .item.done{opacity:var(--wop,.5);position:relative}
    .item.done::after{content:"";position:absolute;inset:0;border-radius:inherit;background:#000;opacity:var(--wdk,0);pointer-events:none} /* (Settings → List → Rows: how watched videos look) */
    .item.flash{animation:flash .55s ease}
    @keyframes flash{25%{background:color-mix(in srgb,#17864a 38%,var(--pnl))}}
    .sw.enter{animation:enter .32s cubic-bezier(.4,0,.2,1) both}
    @keyframes enter{from{opacity:0;transform:translateY(8px)}}
    .thumb{position:relative;flex:none;width:min(var(--tw),55%);aspect-ratio:16/9;border-radius:7px;overflow:hidden;background:#111}
    .thumb img{width:100%;height:100%;object-fit:cover;display:block;opacity:0;transition:opacity .3s ease}
    /* while a picture loads: a soft sweep over its placeholder (only with animations on), then it fades in */
    .motion .sw .thumb.ld::before{content:"";position:absolute;inset:0;background:linear-gradient(100deg,transparent 30%,rgba(255,255,255,.07) 50%,transparent 70%);transform:translateX(-100%);animation:tshim 1.3s ease-in-out 4;pointer-events:none}
    @keyframes tshim{to{transform:translateX(100%)}}
    .thumb img.ok{opacity:1}
    .thumb .pg{position:absolute;left:0;bottom:0;height:3px;background:#f03}
    /* what's playing: three small bars that move while it plays */
    .eq{position:absolute;left:6px;bottom:8px;z-index:2;display:flex;align-items:flex-end;gap:2px;width:13px;height:11px;padding:3px 4px;border-radius:5px;background:rgba(0,0,0,.62);pointer-events:none}
    .eq i{flex:1;height:100%;border-radius:1px;background:#fff;transform-origin:bottom;transform:scaleY(.55);animation:eqa .9s ease-in-out infinite paused}
    .eq i:nth-child(2){animation-name:eqb;animation-duration:.7s} .eq i:nth-child(3){animation-name:eqc;animation-duration:1.1s}
    .isplaying:not(.fade) .eq i,.isplaying.vgon .eq i{animation-play-state:running}
    .eq.still i{animation:none}
    @keyframes eqa{0%,100%{transform:scaleY(.3)}50%{transform:scaleY(1)}}
    @keyframes eqb{0%,100%{transform:scaleY(.9)}50%{transform:scaleY(.35)}}
    @keyframes eqc{0%,100%{transform:scaleY(.5)}40%{transform:scaleY(1)}80%{transform:scaleY(.25)}}
    /* the last seconds of a video: what comes next, small, bottom right */
    .upn{position:absolute;right:24px;bottom:96px;z-index:4;display:flex;align-items:center;gap:10px;width:268px;box-sizing:border-box;padding:8px;border-radius:12px;background:var(--pnl);color:#fff;opacity:0;transform:translateY(10px);transition:opacity .3s ease,transform .35s cubic-bezier(.2,.8,.2,1);pointer-events:none}
    .upn.on{opacity:1;transform:none}
    .show-panel .upn{right:calc(var(--pw) + 24px)}
    .vgon .upn,.show-guide .upn,.show-start .upn,.on-twitch .upn{opacity:0}
    .upn .uth{flex:none;width:96px;aspect-ratio:16/9;border-radius:7px;background:#111 center/cover no-repeat}
    .upn .utx{display:flex;flex-direction:column;gap:3px;min-width:0}
    .upn .ul{font-size:10.5px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:#b3b8c2}
    .upn .ut{font-size:13px;font-weight:600;line-height:1.3;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
    .thumb .pgt{position:absolute;left:0;right:0;bottom:0;height:3px;background:rgba(255,255,255,.35)}
    /* explore and Watch Later: only while the pointer is on the picture */
    .thumb .hb{position:absolute;top:4px;width:var(--hb,22px);height:var(--hb,22px);min-height:0;padding:0;border-radius:calc(var(--hb,22px) * .28);border:0;background:rgba(0,0,0,.72);color:#fff;display:flex;align-items:center;justify-content:center;opacity:0;transition:opacity .14s,background .14s}
    .thumb .hb.exb{left:4px} .thumb .hb.wlb{right:4px}
    .thumb .hb svg{width:calc(var(--hb,22px) * .6);height:calc(var(--hb,22px) * .6);fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round;pointer-events:none}
    .thumb:hover .hb,.thumb .hb:focus-visible,.thumb .hb.on{opacity:1;transform:none}
    .item:not(:hover) .thumb .hb.exb:not(.yts){opacity:0}
    .thumb .hb.yts{opacity:.8;background:rgba(0,0,0,.55)} .thumb:hover .hb.yts{opacity:1}
    .thumb .hb:hover{background:var(--acc)}
    .thumb .hb.on{background:#17864a}
    .thumb .hb.bad{animation:shake .35s}
    @keyframes shake{25%{transform:translateX(-3px)}75%{transform:translateX(3px)}}
    .item .txt{flex:1;min-width:0}
    .item .it{font-size:var(--fs,13px);font-weight:600;line-height:1.28;letter-spacing:-.005em;text-wrap:pretty;color:#fff;display:-webkit-box;-webkit-line-clamp:var(--lines,2);-webkit-box-orient:vertical;overflow:hidden}
    .item .ic{font-size:var(--fs2,12px);color:#aab3c4;margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    /* compact rows: small pictures, one-line titles, a thin gap, an accent bar on what's playing */
    .dense{--gap:1px}
    .dense .item{gap:9px;padding:4px}
    .dense .item .it{-webkit-line-clamp:var(--lines,1)}
    .dense .item.cur{border-color:color-mix(in srgb,var(--acc) 75%,transparent);box-shadow:inset 4px 0 0 var(--acc);background:color-mix(in srgb,var(--acc) 32%,var(--pbg))}
    .item.cur .it{color:#fff}
    .dense .thumb{border-radius:5px}
    .item.drop-before{box-shadow:inset 0 3px 0 var(--acc)} .item.drop-after{box-shadow:inset 0 -3px 0 var(--acc)}
    .withicon{display:inline-flex;align-items:center;gap:6px}
    .withicon svg{width:16px;height:16px;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}
    .explore .sub{margin:14px 0 6px;font-size:11px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:#aab3c4}
    .desc{white-space:pre-wrap;word-break:break-word;font-size:14px;line-height:1.55;color:#e0ebf6;padding:6px 8px 4px;user-select:text}
    .desc h3{margin:0 0 4px;font-size:17px;color:#fff;white-space:normal}
    .xchans{display:flex;flex-wrap:wrap;gap:6px;margin:2px 4px 10px}
    .xch{display:inline-flex;align-items:center;gap:8px;max-width:100%;min-height:0;padding:5px 12px 5px 5px;border:0;border-radius:999px;background:rgba(255,255,255,.07);color:#e8ebf2;text-align:left;cursor:pointer}
    .xch:hover{background:rgba(255,255,255,.14)}
    .xav{width:28px;height:28px;flex:none;border-radius:50%;overflow:hidden;display:grid;place-items:center;background:#2a3040;color:#fff;font-weight:800;font-size:12px}
    .xav img{width:100%;height:100%;object-fit:cover;display:block}
    .xav.big{width:54px;height:54px;font-size:20px}
    .xtx{display:flex;flex-direction:column;min-width:0;line-height:1.2} .xtx b{font-size:12.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis} .xtx span{font-size:11px;color:#9aa3b5}
    .chtop{display:flex;align-items:center;gap:12px;white-space:normal} .chtop h3{margin:0 0 2px}
    .desc .dtx.clamp{display:-webkit-box;-webkit-line-clamp:4;-webkit-box-orient:vertical;overflow:hidden;-webkit-mask-image:linear-gradient(180deg,#000 60%,transparent);mask-image:linear-gradient(180deg,#000 60%,transparent)}
    .desc .dmore{display:grid;place-items:center;width:100%;height:18px;min-height:0;margin:8px 0 0;padding:0;border:0;border-radius:10px;background:rgba(255,255,255,.07);color:#fff;cursor:pointer;transition:background .15s}
    .desc .dmore:hover{background:rgba(255,255,255,.14)}
    .desc .dmore svg{width:15px;height:15px;fill:none;stroke:currentColor;stroke-width:2.6;stroke-linecap:round;stroke-linejoin:round;transition:transform .25s cubic-bezier(.2,.8,.2,1)}
    .desc .dmore.open svg{transform:rotate(180deg)}
    .desc .dmore[hidden]{display:none}
    .desc .ipl{display:inline-flex;align-items:center;gap:7px;margin:8px 0 6px;padding:7px 14px 7px 10px;border:0;border-radius:999px;background:var(--acc);color:#fff;font-weight:700;font-size:13px;cursor:pointer;white-space:nowrap}
    .desc .ipl:hover{filter:brightness(1.12)}
    .desc .ipl .mic svg{width:16px;height:16px;display:block}
    .desc .by{color:#aab3c4;margin-bottom:12px;white-space:normal}
    .desc .subs{margin:-8px 0 12px;min-height:1.4em;color:#aab3c4;font-size:12.5px;white-space:normal;opacity:0;transition:opacity .25s ease}
    .desc .subs.in{opacity:1} .desc .subs.now{transition:none}
    .desc .subs[hidden]{display:none}
    /* the creator's videos under Info */
    .cvbox{margin:14px 0 8px;padding-top:12px;border-top:1px solid color-mix(in srgb,var(--pnl) 60%,#8a96ad)}
    .cvhead{display:flex;align-items:center;gap:10px;padding:0 6px 10px}
    .cvhead .cvt{flex:1;min-width:0;font-size:13.5px;color:#fff;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    .cvseg{display:flex;gap:2px;padding:2px;border-radius:8px;background:rgba(0,0,0,.3)}
    .cvseg button{min-height:0;height:24px;padding:0 10px;border:0;border-radius:6px;background:none;color:#aab3c4;font-size:12px;font-weight:600}
    .cvseg button.on{background:var(--acc);color:#fff}
    .cvseg button:not(.on):hover{color:#fff;background:rgba(255,255,255,.08)}
    .cbit{cursor:pointer;border-radius:4px;transition:color .15s} .cbit:hover{color:#fff;text-decoration:underline;text-underline-offset:3px}
    .cvnote{margin:8px 6px;color:#8d97ab;font-size:12px}.cvnote:empty{display:none}
    .cvload,.vgrid .vgend.ld{display:flex;justify-content:center;padding:18px 0}
    .cvload[hidden]{display:none}
    .cvload::before,.vgrid .vgend.ld::before{content:"";width:22px;height:22px;border-radius:50%;box-sizing:border-box;border:2.5px solid rgba(255,255,255,.14);border-top-color:var(--acc);border-right-color:var(--acc);animation:ring .75s cubic-bezier(.5,.15,.5,.85) infinite}
    .vgrid .vgend.ld{font-size:0}
    .desc .fact{white-space:nowrap}
    .desc .ico{display:inline-block}
    .sect{margin:16px 8px 4px;font-size:11px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:#aab3c4}
    .coms{padding:0 6px 20px;user-select:text}
    .coms .muted{color:#aab3c4}
    .com{padding:10px 6px;border-bottom:1px solid color-mix(in srgb,var(--pnl) 70%,#8a96ad)}
    .com .ch{display:flex;gap:8px;align-items:baseline;flex-wrap:wrap;font-size:13px}
    .com .ch b{color:#fff}
    .com .ch span{color:#8d97ab;font-size:12px}
    .com .ct{margin-top:4px;font-size:14px;line-height:1.5;color:#e0ebf6;white-space:pre-wrap;word-break:break-word}
    .com .cr{margin-top:4px;font-size:12px;color:color-mix(in srgb,var(--acc) 60%,#fff)}
    .coms > button{margin-top:12px;width:100%}
    .com.cin,.cvlist > .sw.cin,.twvods > .twvod.cin{animation:cin .24s cubic-bezier(.2,.7,.2,1) both}
    @keyframes cin{from{opacity:0;transform:translateY(-6px)}}
    .start{position:absolute;inset:0;z-index:6;display:none;place-items:center;background:rgba(0,0,0,.55)}
    .start button{font:700 20px system-ui,sans-serif;background:var(--acc);border:0;border-radius:14px;padding:16px 28px;min-height:0}
    .show-start .start{display:grid}
    .guide{position:absolute;inset:0;z-index:7;display:none;overflow:auto;padding:56px 7vw;background:color-mix(in srgb,var(--pnl) 97%,#000)}
    .show-guide .guide{display:block}
    .guide h2{margin:0 0 6px;font-size:30px;color:#fff}
    .guide p{margin:0 0 24px;color:#aab3c4}
    .guide .gtop{position:absolute;top:20px;right:24px;display:flex;gap:8px}
    .guide .cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(160px,196px));gap:10px}
    .guide .card{display:flex;flex-direction:column;align-items:stretch;gap:8px;min-height:0;padding:12px;text-align:left;border-radius:14px}
    .guide .card.on{border-color:var(--acc);box-shadow:0 0 0 1px var(--acc) inset}
    .guide .chd{display:flex;align-items:center;gap:10px}
    .guide .chd .n{font-size:16px;font-weight:800;color:color-mix(in srgb,var(--acc) 60%,#fff);min-width:22px}
    .guide .chd .nm{flex:1;min-width:0;font-size:13.5px;font-weight:700;color:#fff;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    .guide .chd .live{font-size:0}
    .guide .cb{display:flex;flex-direction:column;gap:4px;min-height:60px}
    .guide .cb img{width:100%;aspect-ratio:16/9;object-fit:cover;border-radius:7px;background:#111}
    .guide .nt{font-size:14px;font-weight:600;color:#fff;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
    .guide .nw{font-size:12px;color:#aab3c4}
    .guide .nx{font-size:12px;color:#cfd6e4;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    .guide .lbl{color:color-mix(in srgb,var(--acc) 60%,#fff);font-weight:700}
    .guide .cs{font-size:11px;color:#8d97ab;margin-top:auto}
    .guide .strip{display:grid;grid-template-columns:repeat(3,1fr);gap:3px;margin-top:2px}
    .guide .strip img{width:100%;aspect-ratio:16/9;object-fit:cover;border-radius:4px;background:#111;opacity:.85;transition:opacity .15s}
    .guide .card:hover .strip img{opacity:1}
    .guide .card{position:relative;cursor:pointer;padding:8px;gap:6px;border-radius:12px;background:transparent;border:1.5px solid color-mix(in srgb,var(--pnl) 45%,#8a96ad);transition:transform .2s cubic-bezier(.4,0,.2,1),border-color .15s,box-shadow .2s,opacity .15s}
    .guide .card:hover{transform:translateY(-2px);border-color:color-mix(in srgb,var(--acc) 60%,#8a96ad);box-shadow:0 8px 22px rgba(0,0,0,.35);background:transparent}
    .motion .guide .card,.motion .guide .newc:not(.still){animation:enter .35s cubic-bezier(.4,0,.2,1) both}
    .guide .card .nt{font-size:12px}
    .guide .card .nx,.guide .card .nw{font-size:11px}
    .guide .card.on{border-color:var(--acc);box-shadow:0 0 0 1px var(--acc) inset}
    .guide .card[draggable="true"]{cursor:grab}
    .guide .card.dragging{opacity:.35}
    .guide .card.drop-before{box-shadow:-4px 0 0 var(--acc)} .guide .card.drop-after{box-shadow:4px 0 0 var(--acc)}
    .guide .chd .nm[contenteditable="true"]{outline:2px solid var(--acc);outline-offset:2px;border-radius:4px;cursor:text;user-select:text}
    .guide .ren{flex:none;width:28px;height:28px;min-height:0;padding:0;border-radius:8px;display:flex;align-items:center;justify-content:center;opacity:0;transition:opacity .12s}
    .guide .ren svg{width:15px;height:15px;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round;pointer-events:none}
    .guide .card:hover .ren,.guide .ren:focus-visible{opacity:1}
    .guide .newc{display:flex;flex-direction:column;gap:8px;padding:12px;border-radius:14px;border:1.5px dashed color-mix(in srgb,var(--pnl) 40%,#8a96ad);background:none}
    .guide .newc b{color:#fff;font-size:15px}
    .guide .newc input{min-height:36px;padding:0 10px;border-radius:9px;border:1px solid color-mix(in srgb,var(--pnl) 55%,#8a96ad);background:#0e121b;color:#fff;font:inherit;font-size:13px}
    .guide .newc .hint{font-size:11.5px;color:#8d97ab}
    .guide .newc .row{display:flex;gap:6px}
    .keys{margin-top:28px;color:#aab3c4;font-size:13px}
    .msg{position:absolute;inset:0;z-index:3;display:none;place-items:center;text-align:center;padding:24px;background:#000}
    .show-msg .msg{display:grid}
    .toast{position:absolute;left:50%;bottom:170px;transform:translateX(-50%);z-index:8;padding:10px 16px;border-radius:12px;background:var(--acc);color:#fff;font-weight:600;opacity:0;transition:opacity .3s;pointer-events:none}
    .toast.on{opacity:1}
    .toast.act{pointer-events:auto}
    .tundo{margin-left:8px;padding:3px 10px;border-radius:8px;border:1px solid rgba(255,255,255,.7);background:rgba(0,0,0,.25);color:#fff;font:inherit;font-weight:700;cursor:pointer}
    .pop{position:absolute;z-index:8;width:min(320px,90vw);max-height:60vh;overflow:auto;padding:8px;border-radius:14px;background:var(--pnl);border:1px solid color-mix(in srgb,var(--pnl) 55%,#8a96ad);box-shadow:0 12px 32px rgba(0,0,0,.5)}
    .pop[hidden]{display:none}
    .pop .ph{padding:6px 8px 8px;font-size:12px;color:#aab3c4}
    .pop button{display:flex;align-items:center;gap:10px;width:100%;min-height:40px;margin:2px 0;text-align:left;border-color:transparent;background:none}
    .pop button:hover{background:color-mix(in srgb,var(--acc) 30%,var(--pnl))}
    .pop .ck{width:18px;color:var(--acc);font-weight:800}
    .pop .row{display:flex;gap:6px;margin-top:6px}
    .pop input,.explore input{flex:1;min-height:38px;padding:0 10px;border-radius:10px;border:1px solid color-mix(in srgb,var(--pnl) 55%,#8a96ad);background:#0e121b;color:#fff;font:inherit}
    .scrim{position:absolute;inset:0;z-index:7;display:none;background:transparent}
    .tv.popon .scrim,.tv.expon .scrim{display:block} /* (classes, not :has() on the whole overlay: that made every change anywhere in it re-check all styles) */
    .tv.expon .scrim{background:rgba(0,0,0,.22);backdrop-filter:blur(calc(8px * var(--bk,1)));animation:scrimin .2s ease both} /* the video softly blurred behind explore and search */
    @keyframes scrimin{from{opacity:0}}
    .explore .ideas button.picked{background:var(--acc);border-color:var(--acc);color:#fff}
    .explore{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);z-index:8;width:min(520px,92vw);padding:20px;border-radius:16px;background:var(--pnl);border:1px solid color-mix(in srgb,var(--pnl) 55%,#8a96ad);box-shadow:0 16px 40px rgba(0,0,0,.5)}
    .explore[hidden]{display:none}
    .explore h3{margin:0 0 4px;font-size:19px;color:#fff}
    .explore p{margin:0 0 12px;color:#aab3c4;font-size:13px}
    .explore .row{display:flex;gap:8px}
    .explore.searchbox{width:min(600px,92vw);padding:14px}
    .explore .sfield{position:relative} .explore .sfield input{width:100%;padding-left:42px;border-radius:12px;min-height:48px;font-size:17px}
    .explore .sfield input::-webkit-search-cancel-button{-webkit-appearance:none;display:none}
    .explore .smag{position:absolute;left:14px;top:50%;transform:translateY(-50%);color:#8d97ab;display:grid;pointer-events:none}
    .explore .smag svg{width:18px;height:18px;fill:none;stroke:currentColor;stroke-width:2.2;stroke-linecap:round}
    .explore.searchbox .sub{margin:14px 2px 0} .explore.searchbox .bulknote{margin:10px 2px 0} .explore .row input{flex:1;min-width:0} .explore .row button{white-space:nowrap}
    .explore input{font-size:16px;min-height:42px}
    .explore textarea{width:100%;box-sizing:border-box;padding:10px;border-radius:10px;border:1px solid color-mix(in srgb,var(--pnl) 55%,#8a96ad);background:#0e121b;color:#fff;font:inherit;font-size:14px;resize:vertical;min-height:120px}
    .explore .bulknote{margin:8px 0 10px;min-height:18px}
    .explore .ideas{display:flex;flex-wrap:wrap;gap:6px;margin-top:12px}
    .explore .ideas button{min-height:30px;padding:0 12px;border-radius:999px;font-size:13px}
    /* picking several videos */
    .sw.picked .item{box-shadow:inset 0 0 0 2px var(--acc);background:color-mix(in srgb,var(--acc) 18%,var(--pnl))}
    .sw.picked .thumb::after{content:"✓";position:absolute;inset:auto 5px 5px auto;width:20px;height:20px;border-radius:50%;display:grid;place-items:center;background:var(--acc);color:#fff;font-size:12px;font-weight:800}
    .pickbar{position:absolute;left:8px;right:8px;bottom:8px;z-index:4;display:flex;align-items:center;gap:6px;padding:6px 6px 6px 12px;border-radius:12px;background:color-mix(in srgb,var(--pnl) 92%,#000);border:1px solid color-mix(in srgb,var(--acc) 50%,transparent);box-shadow:0 10px 28px rgba(0,0,0,.5);opacity:0;transform:translateY(12px);pointer-events:none;transition:opacity .22s ease,transform .22s cubic-bezier(.4,0,.2,1)}
    .pickbar.on{opacity:1;transform:none;pointer-events:auto}
    .pickbar .pn{flex:1;min-width:0;font-size:13px;font-weight:700;color:#fff;white-space:nowrap}
    .pickbar button{min-height:30px;padding:0 10px;font-size:12.5px;font-weight:600}
    .pickbar .pclose{width:30px;padding:0;display:grid;place-items:center;background:none;border:0}
    .pickbar .pclose svg{width:15px;height:15px;fill:none;stroke:currentColor;stroke-width:2.4;stroke-linecap:round}
    /* the title has its own size; the other bits on its line follow the smaller size */
    .now .t .age,.now .t .sep,.now .t .bit{font-size:var(--tfs2,13px);font-weight:400}
    .item .it .bit{font-size:var(--fs2,12px);font-weight:400;color:#c3c9d6}
    /* small icons before the creator, date and length (Settings → Look & feel) */
    .ico{display:none;width:1.05em;height:1.05em;margin-right:.25em;vertical-align:-.15em;opacity:.8}
    .ricons .item .ico,.topicons .now .ico{display:inline-block}
    .ico svg{width:100%;height:100%;fill:none;stroke:currentColor;stroke-width:2.2;stroke-linecap:round;stroke-linejoin:round}
    /* ready-made channels as icons in the tab bar */
    .tab .tico{display:inline-grid;place-items:center;width:17px;height:17px}
    .tab .tico svg{width:16px;height:16px;fill:none;stroke:currentColor;stroke-width:2.1;stroke-linecap:round;stroke-linejoin:round}
    .chmenu .cm .cmi{display:inline-grid;place-items:center;width:16px;height:16px;color:#aab3c4}
    .chmenu .cm .cmi svg{width:15px;height:15px;fill:none;stroke:currentColor;stroke-width:2.1;stroke-linecap:round;stroke-linejoin:round}
    /* the right edge that brings the list out */
    .edge{position:absolute;top:0;right:0;bottom:0;width:var(--edgew,12px);z-index:6;display:none;transition:background .25s ease}
    .edgeon:not(.show-panel) .edge{display:block}
    .edgeglow{position:absolute;top:0;right:0;bottom:0;width:var(--edgew,12px);z-index:6;display:none;pointer-events:none;opacity:0;transition:opacity .25s ease;background:linear-gradient(270deg,color-mix(in srgb,var(--acc) 30%,transparent),transparent)}
    .edgeon:not(.show-panel) .edgeglow{display:block}
    .edge:hover + .edgeglow{opacity:1}
    /* the channel overview takes the panel's look: see-through and blurred */
    /* the overview: your panel colour, darker and more blurred than the list so the cards stand out */
    .guide{background:color-mix(in srgb,color-mix(in srgb,var(--pnl) 70%,#000) min(100%,calc(var(--palpha,80%) + 58%)),transparent);backdrop-filter:blur(calc(max(28px,var(--pblur,16px) * 2.5) * var(--bk,1))) saturate(1.1);scrollbar-width:none}
    .motion.show-guide .guide{animation:gin .26s cubic-bezier(.22,1,.36,1) both}
    .guide-out .guide{display:block;pointer-events:none;animation:gout .2s cubic-bezier(.4,0,1,1) both}
    @keyframes gin{from{opacity:0;transform:scale(.985)}}
    @keyframes gout{to{opacity:0;transform:scale(.99)}}
    /* no browser scrollbars anywhere in YTV (they show up white on some setups) */
    *{scrollbar-width:none}
    *::-webkit-scrollbar{display:none;width:0;height:0}
    /* a soft shadow lifts the list off the video */
    .panel{box-shadow:-10px 0 34px rgba(0,0,0,.28),0 0 1px rgba(0,0,0,.4)}
    .guide .pinb{flex:none;width:26px;height:26px;min-height:0;padding:0;border-radius:50%;display:grid;place-items:center;background:rgba(0,0,0,.35);border:0;color:#fff;transition:background .2s ease}
    .guide .pinb:hover{background:var(--acc)}
    .guide .pinb.on{background:var(--acc)}
    .guide .pinb svg{width:14px;height:14px;fill:none;stroke:currentColor;stroke-width:2.4;stroke-linecap:round;stroke-linejoin:round}
    .tab .tl.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
    /* Twitch: its player over YouTube's */
    .twframe{position:absolute;inset:0;width:100%;height:100%;border:0;z-index:1;background:#000}
    /* Twitch in YTV's own look: a red LIVE pill with a breathing dot, the viewer count like a video's length */
    .thumb .twlive{position:absolute;left:5px;top:5px;display:inline-flex;align-items:center;gap:4px;height:16px;padding:0 6px 0 5px;border-radius:999px;background:var(--acc);color:#fff;font-size:9.5px;font-weight:800;letter-spacing:.06em;box-shadow:0 2px 6px rgba(0,0,0,.35);z-index:1}
    .thumb .twlive i,.twpill i{width:5px;height:5px;border-radius:50%;background:#fff}
    @keyframes livedot{50%{opacity:.35}}
    .thumb .twv{position:absolute;right:5px;bottom:5px;display:inline-flex;align-items:center;gap:3px;padding:1px 5px;border-radius:4px;background:rgba(0,0,0,.72);color:#fff;font-size:10.5px;font-weight:700;font-variant-numeric:tabular-nums;z-index:1}
    .thumb .twv svg{width:11px;height:11px;fill:none;stroke:currentColor;stroke-width:2.4;stroke-linecap:round;stroke-linejoin:round}
    .sw.twoff .item{min-height:0;padding-top:4px;padding-bottom:4px;opacity:.55;transition:opacity .15s}
    .sw.twoff .item:hover{opacity:.85}
    .sw.twoff .thumb{width:44px;height:44px;aspect-ratio:auto;flex:none;margin-left:calc((var(--tw) - 44px) / 2);margin-right:calc((var(--tw) - 44px) / 2);border-radius:50%;overflow:hidden;filter:grayscale(1)}
    .sw.twoff .thumb img{width:100%;height:100%;object-fit:cover;border-radius:50%}
    .sw.twoff .it{font-weight:600}
    .twinfo h3{margin:4px 0 10px}
    .twfacts{display:flex;flex-wrap:wrap;align-items:center;gap:6px 12px;color:#cfd6e4;font-size:13px}
    .twpill{display:inline-flex;align-items:center;gap:5px;height:20px;padding:0 8px 0 7px;border-radius:999px;background:var(--acc);color:#fff;font-size:10.5px;font-weight:800;letter-spacing:.06em}
    /* loading: a small ring that spins smoothly (an arc that grows and shrinks as it turns) */
    .phead .pb.spin svg,.more.go svg{display:none}
    .phead .pb.spin::after,.more.go::before{content:"";width:15px;height:15px;flex:none;border-radius:50%;box-sizing:border-box;
      border:2px solid color-mix(in srgb,currentColor 18%,transparent);border-top-color:var(--acc);border-right-color:var(--acc);
      animation:ring .75s cubic-bezier(.5,.15,.5,.85) infinite}
    @keyframes ring{to{transform:rotate(360deg)}}
    /* middle click closes tabs: no ✕ needed */
    .nox .tab .tx{display:none}
    /* tabs you drag to reorder */
    .ptabs .tab.tdrag{z-index:3;opacity:.9;transition:none;cursor:grabbing;background:color-mix(in srgb,var(--pnl) 70%,#5a6680);border-radius:8px 8px 0 0}
    .ptabs .tab.tshift{transition:transform .18s cubic-bezier(.4,0,.2,1)}
    /* Twitch: a plain list to pick from (no swiping), a see-through layer over the player that keeps the mouse and keys with YTV */
    .sw.still{overflow:hidden;scroll-snap-type:none}
    .sw.still .act{visibility:hidden}
    .acts .tw-only{display:none}
    .on-twitch .acts .tw-only{display:flex}
    .on-twitch .acts .yt-only{display:none}
    .twbio{margin:10px 0;white-space:pre-wrap;color:#cfd6e4;font-size:13px}
    .twopen{display:inline-block;margin-top:8px;color:color-mix(in srgb,var(--acc) 60%,#fff);font-weight:700;text-decoration:none}
    .twopen:hover{text-decoration:underline}
    /* Twitch chat over the video: just the messages on soft dark bars, appearing and fading away */
    .twchatov{position:absolute;left:22px;bottom:96px;z-index:3;width:min(360px,34vw);max-height:46vh;display:flex;flex-direction:column;pointer-events:auto;font-size:var(--cfs,14px);line-height:1.38}
    .twchatov[hidden]{display:none}
    .twchatov.right{left:auto;right:22px}
    .twchatov .lines{flex:1;min-height:0;display:flex;flex-direction:column;justify-content:flex-end;gap:3px;overflow:hidden;-webkit-mask:linear-gradient(180deg,transparent 0,#000 40px);mask:linear-gradient(180deg,transparent 0,#000 40px)}
    .twchatov.right .lines{align-items:flex-end}
    .twchatov .cm,.twchatp .cm{align-self:flex-start;max-width:100%;padding:3px 9px 4px;border-radius:9px;background:rgba(10,11,14,var(--cbg,.55));color:#eef1f6;overflow-wrap:anywhere;text-shadow:0 1px 2px rgba(0,0,0,.6);animation:cmin .18s cubic-bezier(.2,.8,.2,1) both}
    .twchatov.right .cm{align-self:flex-end}
    .twchatov .cm[style*="--life"]{animation:cmin .18s cubic-bezier(.2,.8,.2,1) both,cmout .6s ease var(--life) forwards}
    .twchatov .cm b,.twchatp .cm b{font-weight:700;margin-right:6px}
    .twchatov .cm.me .ct,.twchatp .cm.me .ct{font-style:italic;opacity:.85}
    .twchatov .emo,.twchatp .emo{height:1.75em;width:auto;vertical-align:-.5em;margin:0 1px}
    .twchatov .emo:not(.ok),.twchatp .emo:not(.ok){min-width:1.75em} /* (its room before it has loaded) */
    .twchatov .emoalt,.twchatp .emoalt{font-weight:600}
    /* its handle (while YTV's UI is up): drag to move, the corner to resize */
    .twchatov .chdl{display:flex;align-items:center;gap:2px;height:26px;margin-bottom:4px;padding:0 4px 0 10px;border-radius:9px;background:rgba(10,11,14,.6);color:#cfd6e4;font-size:12px;font-weight:700;cursor:grab;pointer-events:auto;opacity:0;transition:opacity .2s}
    .twchatov:hover .chdl,.twchatov.dragging .chdl{opacity:1} /* the handle only while you point at the chat */
    .twchatov .chdt{flex:1}
    .tv.nocur,.tv.nocur *{cursor:none!important}
    .tv.nocur.curb,.tv.nocur.curb *{cursor:url("data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7") 0 0,none!important}
    .twchatov .chb{width:22px;height:22px;min-height:0;padding:0;border:0;border-radius:6px;background:none;color:#cfd6e4;display:flex;align-items:center;justify-content:center}
    .twchatov .chb:hover{background:rgba(255,255,255,.14);color:#fff}
    .twchatov .chb svg{width:13px;height:13px;fill:none;stroke:currentColor;stroke-width:2.2;stroke-linecap:round;stroke-linejoin:round}
    .twchatov .chgrip{position:absolute;right:-4px;bottom:-4px;width:16px;height:16px;cursor:nwse-resize;pointer-events:auto;background:linear-gradient(135deg,transparent 50%,rgba(255,255,255,.5) 50%,rgba(255,255,255,.5) 60%,transparent 60%,transparent 72%,rgba(255,255,255,.5) 72%,rgba(255,255,255,.5) 82%,transparent 82%);opacity:0;transition:opacity .2s}
    .twchatov:hover .chgrip,.twchatov.dragging .chgrip{opacity:1}
    .twchatov:not(.placed) .chgrip{display:none}
    .twchatov.dragging{transition:none}
    .twchatov.dragging .chdl{cursor:grabbing}
    .twchatov.placed{max-height:none}
    @keyframes cmin{from{opacity:0;transform:translateY(8px)}}
    .twchatov .cm.still,.twchatp .cm.still{animation:none}
    .twchatov .cm.still[style*="--life"]{animation:cmout .6s ease var(--life) forwards}
    .tv:not(.motion) .twchatov .cm,.tv:not(.motion) .twchatp .cm{animation:none}
    .tv:not(.motion) .twchatov .cm[style*="--life"]{animation:cmout .01s linear var(--life) forwards}
    @keyframes cmout{to{opacity:0}}
    .twchatov .emoalt{font-weight:600}
    /* the stream's chat in the list panel: the same bars as over the video */
    .twchatp{display:flex;flex-direction:column;gap:3px;padding:6px 6px 10px;font-size:var(--cfs,14px);line-height:1.42}
    .twchatp .cstat{align-self:center;margin:8px 0;padding:4px 10px;border-radius:999px;background:color-mix(in srgb,var(--pnl) 70%,#000);color:#aab3c4;font-size:12px;font-style:italic}
    .twchatp .cstat[hidden]{display:none}
    .twxd{position:absolute;left:24px;bottom:120px;z-index:9;max-width:560px;padding:10px 34px 10px 12px;border-radius:10px;background:rgba(10,12,16,.88);color:#cfd6e2;font:12px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;pointer-events:auto}
    .twxd b{display:block;margin-bottom:4px;color:#fff} .twxd div{overflow-wrap:anywhere}
    .twxd .twxdc{position:absolute;right:34px;top:6px;height:22px;min-height:0;padding:0 9px;border:0;border-radius:11px;background:rgba(255,255,255,.1);color:#fff;font:600 11px/22px system-ui,sans-serif}
    .twxd b{margin-right:70px}
    .twxd .twxdx{position:absolute;right:6px;top:6px;width:22px;height:22px;min-height:0;padding:0;border:0;border-radius:50%;background:rgba(255,255,255,.1);color:#fff;font-size:14px;line-height:1}
    .twframe{pointer-events:auto} /* the mouse goes to Twitch's player: its own volume, quality and hover pop-ups */
    .twprobe{position:absolute;left:0;top:0;width:640px;height:360px;border:0;opacity:0;pointer-events:none;z-index:-1} /* looking for extensions, out of sight: on the screen but see-through and under everything, because Twitch only brings extensions in for a player you could see */
    .twwarm{position:absolute;left:-10000px;top:0;width:640px;height:360px;border:0;opacity:0;pointer-events:none} /* loading ahead, out of sight */
    /* Twitch: past broadcasts under the stream's details */
    .twvh{margin:18px 0 8px;font-size:12px;font-weight:800;letter-spacing:.06em;text-transform:uppercase;color:#8d97ab}
    .twvods{display:flex;flex-direction:column;gap:4px}
    .twvod{display:flex;gap:10px;align-items:center;width:100%;min-height:0;padding:5px;border:1px solid transparent;border-radius:var(--rrad,7px);background:transparent;text-align:left;cursor:pointer}
    .twvod:hover{background:color-mix(in srgb,var(--pnl) 70%,#5a6680)}
    .twvod.on{border-color:var(--acc);background:color-mix(in srgb,var(--acc) 18%,var(--pnl))}
    .twvod .vth{position:relative;flex:none;width:min(var(--tw),45%);aspect-ratio:16/9;border-radius:6px;overflow:hidden;background:#111}
    .twvod .vth img{width:100%;height:100%;object-fit:cover;display:block}
    .twvod .vlen{position:absolute;right:4px;bottom:4px;padding:0 4px;border-radius:3px;background:rgba(0,0,0,.75);color:#fff;font-size:10.5px;font-weight:700}
    .twvod .vtx{display:flex;flex-direction:column;gap:2px;min-width:0}
    .twvod .vtx b{font-size:13px;color:#fff;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
    .twvod .vtx span{font-size:11.5px;color:#aab3c4}
    .twback{margin-top:10px}
    .twmine{position:absolute;top:10px;right:10px;display:grid;place-items:center;width:26px;height:26px;min-height:0;margin:0;padding:0;border:0;border-radius:7px;background:rgba(255,255,255,.06);color:#9aa3b5;opacity:.7;transition:opacity .15s,background .15s,color .15s}
    .twmine:hover{opacity:1}
    .twmine.big{position:static;display:inline-flex;gap:7px;width:auto;height:32px;margin:10px 0 4px;padding:0 14px 0 11px;border-radius:999px;background:var(--acc);color:#fff;opacity:1;font-size:13px;font-weight:700}
    .twmine.big:hover{filter:brightness(1.12);background:var(--acc)}
    .twmine svg{width:14px;height:14px;fill:none;stroke:currentColor;stroke-width:2.2;stroke-linecap:round;stroke-linejoin:round}
    .twmine:hover{background:rgba(255,255,255,.14);color:#fff}
    .twmine.on:hover{background:color-mix(in srgb,var(--rmc,#d93a3f) 70%,var(--pnl))}
    .twchatov .cstat{align-self:flex-start;padding:3px 9px;border-radius:999px;background:rgba(10,11,14,.6);color:#aab3c4;font-size:12px;font-style:italic}
    /* info and comments read as solidly as the list's rows (the video behind shouldn't wash them out) */
    .desc{margin:4px 2px;padding:12px 12px 10px;border-radius:var(--rrad,7px);background:var(--rowbg)}
    .coms{margin:4px 2px;padding:4px 10px 20px;border-radius:var(--rrad,7px);background:var(--rowbg)}
    .twinfo{white-space:normal;position:relative}
    .twinfo h3{padding-right:34px}
    .dragshield{position:absolute;inset:0;z-index:20;pointer-events:auto;background:transparent}
    .item.twrow .ic > span:first-child{color:#fff;font-weight:600} /* on Twitch, who's streaming matters: in white */
    /* tab size (Settings → Look & feel → Tabs): height, padding, widest, and text / icons scaling together */
    .tab{min-height:var(--tabh,32px);max-width:var(--tabw,150px);padding:0 var(--tabpad,8px);font-size:calc(12.5px * var(--tabs,1))}
    .tab .tico{width:calc(17px * var(--tabs,1));height:calc(17px * var(--tabs,1))}
    .tab .tico svg{width:calc(16px * var(--tabs,1));height:calc(16px * var(--tabs,1))}
    .tab .car svg,.tab .si,.tab .tx svg{width:calc(14px * var(--tabs,1));height:calc(14px * var(--tabs,1))}
    .tab .cnt{font-size:calc(11px * var(--tabs,1))}
    .tab.add{width:calc(36px * var(--tabs,1))}
    .tab.add svg{width:calc(15px * var(--tabs,1));height:calc(15px * var(--tabs,1))}
    .twchatov .cm.still,.twchatp .cm.still{animation:none}
    .twchatov .cm.still[style*="--life"]{animation:cmout .6s ease var(--life) forwards}
    .twchatov .chbt{width:auto;padding:0 5px;font-size:11.5px;font-weight:800}
    /* the chat in the list panel: the panel itself see-through, the messages on their bars; small controls at the top */
    .tv.panchat .panel{background:transparent;backdrop-filter:none;box-shadow:none;border-left-color:transparent}
    .tv.panchat .phead{background:color-mix(in srgb,var(--pnl) 70%,transparent);border-radius:0 0 10px 10px}
    .twchatp .chctl{position:sticky;top:0;align-self:flex-end;display:flex;gap:2px;padding:2px;border-radius:8px;background:rgba(10,11,14,.55);opacity:.35;transition:opacity .2s;z-index:1}
    .twchatp:hover .chctl{opacity:1}
    .twchatp .chb{width:auto;min-height:0;height:22px;padding:0 6px;border:0;border-radius:6px;background:none;color:#cfd6e4;font-size:11.5px;font-weight:800}
    .twchatp .chb:hover{background:rgba(255,255,255,.14);color:#fff}
    /* overview layouts (settings → Look → Channel overview) */
    .guide .ntx{display:flex;flex-direction:column;gap:3px;min-width:0}
    .guide .nxl{display:none;flex-direction:column;gap:2px}
    .guide.gl-cards .cards{grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:14px}
    .guide.gl-cards .card{padding:12px;gap:8px;background:color-mix(in srgb,var(--pnl) 60%,transparent)}
    .guide.gl-cards .card .nt{font-size:13.5px}
    .guide.gl-cards .card .nw,.guide.gl-cards .card .nx{font-size:12px}
    .guide.gl-cards .strip{display:none}
    .guide.gl-guide .cards{grid-template-columns:1fr;gap:6px;max-width:1100px}
    .guide.gl-guide .card{flex-direction:row;align-items:center;gap:14px;padding:8px 12px}
    .guide.gl-guide .card:hover{transform:none}
    .guide.gl-guide .chd{width:190px;flex:none}
    .guide.gl-guide .cb{flex:1;flex-direction:row;align-items:center;gap:14px;min-height:0}
    .guide.gl-guide .cb img{width:128px;flex:none}
    .guide.gl-guide .ntx{flex:0 1 300px;min-width:160px}
    .guide.gl-guide .strip{display:none}
    .guide.gl-guide .cs{display:none}
    .guide.gl-guide .newc{max-width:1400px;flex-direction:row;flex-wrap:wrap;align-items:center}
    .guide.gl-wall .cards{grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:14px}
    .guide.gl-wall .card{padding:0;overflow:hidden;border-width:0;background:#000}
    .guide.gl-wall .chd{position:absolute;top:8px;left:10px;right:10px;z-index:1;text-shadow:0 1px 4px #000}
    .guide.gl-wall .cb{position:relative;gap:0}
    .guide.gl-wall .cb img{border-radius:0;filter:brightness(.8)}
    .guide.gl-wall .ntx{position:absolute;left:0;right:0;bottom:0;padding:26px 12px 10px;background:linear-gradient(transparent,rgba(0,0,0,.85))}
    .guide.gl-wall .card .nt{font-size:15px}
    .guide.gl-wall .strip,.guide.gl-wall .cs{display:none}
    .guide.gl-wall .card.on{box-shadow:0 0 0 3px var(--acc) inset}
    .guide.gl-wall .cb:not(:has(img)){aspect-ratio:16/9;justify-content:flex-end;padding:12px;background:color-mix(in srgb,var(--pnl) 70%,#000)}
    .guide.gl-wall .cb:not(:has(img)) .nx{white-space:normal}
    /* Twitch: who's offline, folded away under one line */
    .tv:not(.twoff-open) .pbody .list > .sw.twoff{display:none}
    .twoffbar{display:flex;align-items:center;gap:8px;width:100%;min-height:34px;margin:6px 0 2px;padding:0 10px;border:0;border-radius:9px;background:rgba(0,0,0,.2);color:#b4bccb;font:inherit;font-size:12.5px;font-weight:700;cursor:pointer;text-align:left}
    .twoffbar:hover{background:rgba(255,255,255,.1);color:#fff}
    .twoffbar svg{width:14px;height:14px;fill:none;stroke:currentColor;stroke-width:2.4;stroke-linecap:round;stroke-linejoin:round;transform:rotate(0deg);transition:transform .18s cubic-bezier(.4,0,.2,1)}
    .twoffbar.open svg{transform:rotate(180deg)}
    .wbar{display:flex;align-items:center;gap:8px;width:100%;min-height:30px;margin:2px 0 4px;padding:0 10px;border:0;border-radius:9px;background:rgba(0,0,0,.2);color:#b4bccb;font:inherit;font-size:12px} /* (a touch darker than the rows' see-through background, so it reads over bright pictures) */
    .wbar:hover{background:rgba(255,255,255,.1);color:#fff}
    .wbar.drop-before{box-shadow:inset 0 3px 0 var(--acc)} .wbar.drop-after{box-shadow:inset 0 -3px 0 var(--acc)} .wbar.dragslot{opacity:.25} .wbar.dragghost{background:var(--pnl);color:#fff}
    .wbar svg{width:14px;height:14px;fill:none;stroke:currentColor;stroke-width:2.4;stroke-linecap:round;stroke-linejoin:round;transform:rotate(180deg);transition:transform .18s cubic-bezier(.4,0,.2,1)}
    .wbar.open svg{transform:rotate(0deg)}
    .tv:not(.wopen) .sw.wfold{display:none}
    .motion.wopen .sw.wfold,.motion.twoff-open .pbody .list > .sw.twoff{animation:foldin .16s ease-out}
    @keyframes foldin{from{opacity:0;transform:translateY(-4px)}}
    .wbar{--pp:0;position:relative;overflow:hidden}
    .wbar::after{content:"";position:absolute;left:0;bottom:0;height:2px;width:100%;background:var(--acc);transform-origin:left center;transform:scaleX(var(--pp));opacity:calc(var(--pp) * 1.5);pointer-events:none}
    .wbar:not(.open) svg{transform:rotate(calc(180deg - var(--pp) * 180deg))}
    .twoffbar i{margin-left:auto;font-style:normal;padding:0 7px;border-radius:999px;background:rgba(255,255,255,.12);color:#fff;font-size:11px}
    .guide .nxv{display:none}
    .guide.gl-guide .nxv{flex:1;min-width:0;display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px}
    .guide .nv{display:flex;align-items:center;gap:8px;min-width:0}
    .guide .nvp{width:72px;flex:none;aspect-ratio:16/9;object-fit:cover;border-radius:4px;background:#111;opacity:.85}
    .guide .nvt{min-width:0;font-size:11.5px;color:#cfd6e4;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
    .guide.gl-guide .cards{max-width:1400px}
    .guide.gl-guide .cb .nvp{width:84px;border-radius:4px}
    .guide.gl-guide .cb > img{width:128px}
    /* back / forward through what you watched: small and quiet */
    .acts .hist{display:flex;gap:0}
    .acts .hist .ab{width:26px;opacity:.55}
    .acts .hist .ab:hover{opacity:1}
    .acts .hist .ab svg{width:16px;height:16px}
  `;

  let ui = null;
  const state = { colId: "", queue: [], pos: 0, history: [], hideTimer: 0, startTimer: 0, toastTimer: 0, lastEvt: "", tuneToken: 0, panel: "", desc: {}, stay: null, xtabs: [], base: null, mem: {}, t: 0 };
  /** Creator name to show: the name, else the @handle (never a raw channel id). */
  const goodName = (n) => (n && !SW.yt.isStat(n) ? n : "");
  const whoOf = (v) => (v && (goodName(v.channel) || (v.creator && v.creator.startsWith("@") ? v.creator : ""))) || "";
  const metaOf = (v) => [whoOf(v), v && v.age, v && v.len].filter(Boolean).join(" · ");
  // A row's two lines, as you set them up (Settings → Swiping & lists → Row text): which bits, on which line, in what order.
  // "3 weeks ago" → "3w" (rows only; English, Dutch, German, French, Spanish)
  const SHORT_UNIT = [[/^(sec|second|seconde|sekunde|segundo)/i, "s"], [/^(min|minute|minuut|minuto)/i, "m"], [/^(hour|uur|stunde|heure|hora)/i, "h"], [/^(day|dag|tag|jour|día|dia)/i, "d"],
    [/^(week|woche|semaine|semana)/i, "w"], [/^(month|maand|monat|mois|mes)/i, "mo"], [/^(year|jaar|jahr|an|año)/i, "y"]];
  const shortAge = (t) => { const m = String(t || "").match(/(\d+)\s*([\p{L}]+)/u); if (!m) return t; for (const [re, u] of SHORT_UNIT) if (re.test(m[2])) return m[1] + u; return t; };
  const FIELDS = { title: (v) => v.title || "Video", creator: (v) => whoOf(v), age: (v) => (!v.tw && cfg && cfg.tv.shortAge ? shortAge(v.age) : v.age), len: (v) => (liveTw(v) ? liveFor(v.since) : v.len), // (a live stream: how long they've been live; how many watch is on its picture)
    watched: (v) => { if (v.tw) return ""; const p = progressOf(v); return p >= 3 && p < 95 ? `${Math.round(p)}% watched` : ""; } };
  // a row's line as nodes: the title as plain text, the other bits smaller, each with its little icon
  const liveTw = (v) => !!(v && v.tw && !v.off && !v.vod && v.since);
  const BIT_ICON = { creator: "user", age: "cal", len: "clock" }, TW_ICON = { creator: "user", age: "game", len: "eye", up: "clock" }; // on Twitch: time live, the game and how many are watching
  // a verified channel: YouTube's little check after the name
  const svgPath = (viewBox, d) => { const NS = "http://www.w3.org/2000/svg", sv = document.createElementNS(NS, "svg"), p = document.createElementNS(NS, "path"); sv.setAttribute("viewBox", viewBox); sv.setAttribute("preserveAspectRatio", "none"); sv.setAttribute("aria-hidden", "true"); p.setAttribute("d", d); sv.append(p); return sv; };
  const vfMark = () => { const m = el("span", "vf"); m.title = "Verified"; const sv = svgPath("0 0 24 24", "M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20Zm-1.6 14.2-4.1-4.1 1.4-1.4 2.7 2.7 6-6 1.4 1.4-7.4 7.4Z"); sv.removeAttribute("preserveAspectRatio"); m.append(sv); return m; };
  const bitNode = (f, t, cls, tw, vf) => { const sp = el("span", f === "creator" && !tw ? ((cls ? cls + " " : "") + "cbit") : cls), k = tw === "off" ? "" : (tw ? TW_ICON : BIT_ICON)[f]; if (k) { const ic = el("span", "ico"); ic.append(icon(k)); sp.append(ic); } sp.append(document.createTextNode(t)); if (vf && f === "creator" && !tw) sp.append(vfMark()); return sp; };
  const fillLine = (node, v, n) => {
    const parts = (cfg ? cfg.tv.rowFields : SW.ROW_FIELDS_DEFAULT).filter(([, l]) => l === n).map(([f]) => [f === "len" && liveTw(v) ? "up" : f, FIELDS[f] && FIELDS[f](v)]).filter(([, t]) => t);
    const sig = parts.map((p) => p.join("\u0001")).join("\u0002") + (v.vf ? "\u0003vf" : "");
    node.hidden = !parts.length;
    if (node._sig === sig) return;
    node._sig = sig;
    const kids = [];
    parts.forEach(([f, t], k) => { if (k) kids.push(document.createTextNode(" · ")); kids.push(f === "title" ? document.createTextNode(t) : bitNode(f, t, n === 1 ? "bit" : null, v.off ? "off" : v.tw, v.vf)); });
    node.replaceChildren(...kids);
  };
  // ready-made channels have icons for the tab bar
  const CHAN_ICON = { __feed: "feed", __cont: "play-half", __home: "home", __watched: "history", __subs: "subs", __wl: "clock", __twitch: "live" };
  const chanIcon = (id, cls) => { if (!CHAN_ICON[id]) return null; const s = el("span", cls); s.append(icon(CHAN_ICON[id])); return s; };
  const el = (tag, cls, txt) => { const e = document.createElement(tag); if (cls) e.className = cls; if (txt != null) e.textContent = txt; return e; };
  const btn = (label, title, fn, cls) => { const b = el("button", cls || null, label); b.type = "button"; b.title = title; b.setAttribute("aria-label", title); b.addEventListener("click", (e) => { fn(e); if (e.detail > 0 && !(e.target && e.target.closest && e.target.closest(".pop"))) b.blur(); }); return b; };
  // small line icons (no emoji): search, plus, check
  const icon = (kind) => {
    const ns = "http://www.w3.org/2000/svg", svg = document.createElementNS(ns, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    const add = (tag, attrs) => { const n = document.createElementNS(ns, tag); for (const [k, val] of Object.entries(attrs)) n.setAttribute(k, val); svg.append(n); };
    if (kind === "search") { add("circle", { cx: 11, cy: 11, r: 7 }); add("path", { d: "M21 21l-4.3-4.3" }); }
    else if (kind === "plus") add("path", { d: "M12 5v14M5 12h14" });
    else if (kind === "trash-2") { add("path", { d: "M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6M10 11v5M14 11v5" }); }
    else if (kind === "refresh-cw") { add("path", { d: "M20 7v5h-5M4 17v-5h5" }); add("path", { d: "M5.6 9A7 7 0 0 1 18 6l2 6M4 12l2 6a7 7 0 0 0 12.4-3" }); }
    else if (kind === "check") add("path", { d: "M5 13l4 4L19 7" });
    else if (kind === "sort" || kind === "sort-off") { add("path", { d: "M3 8l4-4 4 4M7 4v16M21 16l-4 4-4-4M17 20V4" }); if (kind === "sort-off") add("path", { d: "M3 3l18 18" }); }
    else if (kind === "x") add("path", { d: "M6 6l12 12M18 6L6 18" });
    else if (kind === "info") { add("circle", { cx: 12, cy: 12, r: 9 }); add("path", { d: "M12 11v5M12 8h.01" }); }
    else if (kind === "comment") add("path", { d: "M21 12a8 8 0 0 1-8 8H6l-3 3V12a8 8 0 0 1 8-8h2a8 8 0 0 1 8 8z" });
    else if (kind === "chevron") add("path", { d: "M6 9l6 6 6-6" });
    else if (kind === "back") add("path", { d: "M15 5l-7 7 7 7" });
    else if (kind === "arrow-left") add("path", { d: "M19 12H5M11 18l-6-6 6-6" });
    else if (kind === "arrow-right") add("path", { d: "M5 12h14M13 6l6 6-6 6" });
    else if (kind === "more") { add("circle", { cx: 5, cy: 12, r: 1.4 }); add("circle", { cx: 12, cy: 12, r: 1.4 }); add("circle", { cx: 19, cy: 12, r: 1.4 }); }
    else if (kind === "up") add("path", { d: "M12 19V6M6 11l6-6 6 6" });
    else if (kind === "play-half") { add("circle", { cx: 12, cy: 12, r: 9 }); add("path", { d: "M10 8.5v7l5.5-3.5z" }); add("path", { d: "M12 3a9 9 0 0 1 0 18", "stroke-dasharray": "2 3" }); }
    else if (kind === "fwd") add("path", { d: "M9 5l7 7-7 7" });
    else if (kind === "play") add("path", { d: "M8 5v14l11-7z" });
    else if (kind === "link") add("path", { d: "M10 14a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-1 1M14 10a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l1-1" });
    else if (kind === "thumb-down") add("path", { d: "M10 15v4a3 3 0 0 0 3 3l4-9V2H5.7a2 2 0 0 0-2 1.7l-1.4 9A2 2 0 0 0 4.3 15zM17 2h3a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2h-3" });
    else if (kind === "slash") { add("circle", { cx: 12, cy: 12, r: 9 }); add("path", { d: "M5.6 5.6l12.8 12.8" }); }
    else if (kind === "user-plus") { add("circle", { cx: 9, cy: 8, r: 4 }); add("path", { d: "M2 21a7 7 0 0 1 14 0M19 8v6M16 11h6" }); }
    else if (kind === "eye-off") { add("path", { d: "M3 3l18 18M10.6 5.1A10 10 0 0 1 12 5c6 0 10 7 10 7a17 17 0 0 1-3.2 3.9M6.6 6.6A17 17 0 0 0 2 12s4 7 10 7a9.7 9.7 0 0 0 4.4-1" }); add("path", { d: "M9.9 9.9a3 3 0 0 0 4.2 4.2" }); }
    else if (kind === "eye") { add("path", { d: "M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12z" }); add("circle", { cx: 12, cy: 12, r: 3 }); }
    else if (kind === "pause") add("path", { d: "M6 5.5h2.8v13H6zM15.2 5.5H18v13h-2.8z" });
    else if (kind === "skip") add("path", { d: "M5 5v14l10-7zM17 5h2.4v14H17z" });
    else if (kind === "skip-back") add("path", { d: "M19 5v14L9 12zM4.6 5H7v14H4.6z" });
    else if (kind === "vol") { add("path", { d: "M4 9v6h4l5 4V5L8 9z" }); add("path", { d: "M16.5 8.5a5 5 0 0 1 0 7" }); }
    else if (kind === "vol-off") { add("path", { d: "M4 9v6h4l5 4V5L8 9z" }); add("path", { d: "M16 9.5l5 5M21 9.5l-5 5" }); }
    else if (kind === "fs") add("path", { d: "M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" });
    else if (kind === "feed") add("path", { d: "M4 6h16M4 12h16M4 18h10" });
    else if (kind === "home") add("path", { d: "M4 11l8-7 8 7v9h-5v-6H9v6H4z" });
    else if (kind === "subs") { add("path", { d: "M3 6h18v12H3z" }); add("path", { d: "M10 9l5 3-5 3z" }); }
    else if (kind === "live") { add("path", { d: "M8 8a6 6 0 0 0 0 8M16 8a6 6 0 0 1 0 8M5 5a10 10 0 0 0 0 14M19 5a10 10 0 0 1 0 14" }); add("circle", { cx: 12, cy: 12, r: 1.5 }); }
    else if (kind === "user") add("path", { d: "M12 12a4 4 0 1 0 0-8a4 4 0 0 0 0 8M4 21a8 8 0 0 1 16 0" });
    else if (kind === "game") { add("path", { d: "M7 6h10a5 5 0 0 1 4.9 6l-.8 4a2.6 2.6 0 0 1-4.5 1.2L15 15H9l-1.6 2.2A2.6 2.6 0 0 1 2.9 16l-.8-4A5 5 0 0 1 7 6z" }); add("path", { d: "M8 9.5v3M6.5 11h3M15.5 10.5h.01M17.5 12h.01" }); }
    else if (kind === "hand") add("path", { d: "M8 13V5.5a1.5 1.5 0 0 1 3 0V12M11 11.5v-2a1.5 1.5 0 0 1 3 0V12M14 10.5a1.5 1.5 0 0 1 3 0V12M17 11.5a1.5 1.5 0 0 1 3 0V15a6 6 0 0 1-6 6h-2a6 6 0 0 1-5-2.7L4.3 14a1.5 1.5 0 0 1 2.4-1.8L8 14" });
    else if (kind === "gear") { add("circle", { cx: 12, cy: 12, r: 3 }); add("path", { d: "M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z" }); }
    else if (kind === "ext") add("path", { d: "M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5" });
    else if (kind === "cal") add("path", { d: "M4 6h16v14H4zM4 10h16M9 3v4M15 3v4" });
    else if (kind === "grid") add("path", { d: "M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z" });
    else if (kind === "clock-x") { add("path", { d: "M20.9 13A9 9 0 1 1 11 3.1" }); add("path", { d: "M12 7v5l3 2M16 3l5 5M21 3l-5 5" }); }
    else if (kind === "sweep") add("path", { d: "M4 6h11M4 12h8M4 18h6M15 14l2 2 4-4" });
    else if (kind === "clock") { add("circle", { cx: 12, cy: 12, r: 9 }); add("path", { d: "M12 7v5l3 2" }); }
    else if (kind === "history") { add("path", { d: "M3 12a9 9 0 1 0 2.6-6.4L3 8" }); add("path", { d: "M3 3v5h5" }); add("path", { d: "M12 7v5l3 2" }); }
    else if (kind === "filter") add("path", { d: "M3 5h18l-7 8v5l-4 2v-7z" });
    else if (kind === "pencil") add("path", { d: "M4 20h4L19 9l-4-4L4 16v4zM14 6l4 4" });
    else if (kind === "refresh") { add("path", { d: "M20 11a8 8 0 0 0-14.3-4.9L4 8" }); add("path", { d: "M4 3v5h5" }); add("path", { d: "M4 13a8 8 0 0 0 14.3 4.9L20 16" }); add("path", { d: "M20 21v-5h-5" }); }
    return svg;
  };
  const iconBtn = (kind, title, fn, cls = "") => {
    const b = el("button", "ib " + cls); b.type = "button"; b.title = title; b.setAttribute("aria-label", title);
    b.append(icon(kind));
    b.addEventListener("click", (e) => { e.stopPropagation(); fn(e); if (e.detail > 0) b.blur(); });
    return b;
  };
  // something is loading: a soft light sweeps under the tabs
  let busyN = 0;
  const busy = (d) => { busyN = Math.max(0, busyN + d); if (ui) ui.root.classList.toggle("busy", busyN > 0); };
  const liveFor = (t) => { const m = Math.max(0, Math.round((Date.now() - t) / 60000)); return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`; };
  const collections = () => (cfg && cfg.tv.collections) || [];
  // Built-in channels. Feed is your own list (always channel 0); Home plays your home recommendations (as on YouTube, or shuffled);
  // Watched is the "Watched" chip on your home page.
  const CONT_ID = "__cont", FEED_ID = "__feed", HOME_ID = "__home", WL_ID = "__wl", SUBS_ID = "__subs", TWITCH_ID = "__twitch", WATCHED_ID = "__watched";
  const nameOf = (id) => (cfg ? SW.tvName(cfg.tv, id) : SW.TV_BUILTIN_NAMES[id] || "");
  const feedChannel = () => ({ id: FEED_ID, name: nameOf(FEED_ID), subjects: [], channels: [], blocked: [], home: false, feed: true, skipSeen: false, maxAge: "any" });
  const homeChannel = () => ({ id: HOME_ID, name: nameOf(HOME_ID), subjects: [], channels: [], blocked: (cfg && cfg.tv.homeBlocked) || [], home: true, homeFeed: true, shuffle: !!(cfg && cfg.tv.homeOrder === "shuffle"),
    skipSeen: cfg ? cfg.tv.homeSkipSeen : true, maxAge: cfg ? cfg.tv.homeMaxAge : "any" });
  const watchedChannel = () => ({ id: WATCHED_ID, name: nameOf(WATCHED_ID), subjects: [], channels: [], blocked: [], home: false, watchedChip: true, skipSeen: false, maxAge: "any" });
  const contChannel = () => ({ id: CONT_ID, name: nameOf(CONT_ID), subjects: [], channels: [], blocked: [], home: false, cont: true, skipSeen: false, maxAge: "any" });
  const wlChannel = () => ({ id: WL_ID, name: nameOf(WL_ID), subjects: [], channels: [], blocked: [], home: false, watchLater: true,
    skipSeen: cfg ? cfg.tv.watchLater.skipSeen : false, maxAge: "any" });
  const subsChannel = () => ({ id: SUBS_ID, name: nameOf(SUBS_ID), subjects: [], channels: [], blocked: [], home: false, subs: true,
    skipSeen: cfg ? cfg.tv.subs.skipSeen : false, maxAge: "any" });
  const twitchChannel = () => ({ id: TWITCH_ID, name: nameOf(TWITCH_ID), subjects: [], channels: [], blocked: [], home: false, twitch: true, skipSeen: false, maxAge: "any" });
  // Every channel, numbered by position: Feed is 0, the rest follow the order you set in the channel overview.
  // Rebuilt only when the settings change (cfg is replaced on every change).
  let chansFor = null, chansList = [];
  const chans = () => {
    if (!cfg) return [];
    if (chansFor === cfg) return chansList;
    const byId = new Map(collections().map((c) => [c.id, c]));
    if (cfg.tv.homeShuffle) byId.set(HOME_ID, homeChannel());
    if (cfg.tv.subs.enabled) byId.set(SUBS_ID, subsChannel());
    if (cfg.tv.contTab) byId.set(CONT_ID, contChannel());
    if (cfg.tv.watchLater.enabled) byId.set(WL_ID, wlChannel());
    if (cfg.tv.twitch.enabled) byId.set(TWITCH_ID, twitchChannel());
    const list = [feedChannel(), ...SW.tvOrder(cfg.tv).map((id) => byId.get(id)).filter(Boolean)];
    chansList = list.map((c, i) => ({ ...c, num: i }));
    chansFor = cfg;
    return chansList;
  };
  const dropChans = () => { chansFor = null; };
  const currentCol = () => chans().find((c) => c.id === state.colId);
  const chanById = (id) => chans().find((c) => c.id === id);
  const labelOf = (i) => { const c = chans()[i]; return c ? String(c.num) : ""; };
  const onFeed = () => state.colId === FEED_ID;

  // ---- your Feed: a list you fill yourself (swipe a video right in any tab). Kept on this computer.
  const FEED_KEY = "hush:tv:feed";
  const slim = (v) => ({ id: v.id, title: String(v.title || "").slice(0, 200), channel: v.channel || "", creator: v.creator || "", len: v.len || "", age: v.age || "", f: 1,
    ...(v.src && typeof v.src === "object" && /^[\w-]{1,24}$/.test(v.src.c) ? { src: { c: v.src.c, i: Number(v.src.i) | 0 } } : {}) }); // where it came from
  let feedStore = (Array.isArray(lsGet(FEED_KEY, [])) ? lsGet(FEED_KEY, []) : []).filter((v) => v && ID_RE.test(v.id)).slice(0, 400).map(slim);
  let subsCache = null;
  let feedSaveTimer = 0;
  const writeFeed = () => { clearTimeout(feedSaveTimer); feedSaveTimer = setTimeout(() => lsSet(FEED_KEY, feedStore.slice(0, 400).map(slim)), 120); };
  // While the Feed plays, it is what's playing now plus everything after it (watched videos leave it);
  // while exploring from the Feed, it's the video you left plus what was still to come.
  const syncFeed = () => {
    if (!onFeed()) return;
    if (state.stay) feedStore = [...(state.from && state.from.item && state.from.item.f ? [state.from.item] : []), ...(state.base || []).filter((v) => v.f)];
    else feedStore = state.queue.slice(state.pos).filter((v) => v.f);
    writeFeed();
  };
  const current = () => state.queue[state.pos];
  const onWatchTv = () => location.pathname === "/watch" && document.documentElement.classList.contains("ytv");

  const wake = () => { if (ui && state.syncControls) state.syncControls(); };
  const poke = () => {
    if (!ui) return;
    if (!extAlive()) staleCheck();
    state.wakeUntil = performance.now() + 3000;
    const mp = document.getElementById("movie_player"); // YouTube's own controls come back in step
    if (mp) { const r = mp.getBoundingClientRect(); mp.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 })); }
    wake(); setTimeout(wake, 3050);
  };
  const extAlive = () => { try { return !!(chrome.runtime && chrome.runtime.id); } catch { return false; } };
  let staleSaid = 0;
  const staleCheck = () => {
    if (extAlive()) return false;
    if (Date.now() - staleSaid > 8000) { staleSaid = Date.now(); toast("YTV was updated. Reload this page to use it", { label: "Reload", fn: () => location.reload() }); }
    return true;
  };
  const toast = (msg, action = null) => {
    if (!ui) return;
    ui.toast.replaceChildren(document.createTextNode(msg));
    ui.toast.classList.toggle("act", !!action);
    if (action) {
      const b = document.createElement("button"); b.type = "button"; b.className = "tundo"; b.textContent = action.label;
      b.addEventListener("click", (e) => { e.stopPropagation(); action.fn(); ui.toast.classList.remove("on"); });
      ui.toast.append(" ", b);
    }
    ui.toast.classList.add("on");
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => ui && ui.toast.classList.remove("on"), action ? 6000 : 2600);
  };

  const buildUi = () => {
    if (!state.origTitle) state.origTitle = document.title;
    document.documentElement.style.overscrollBehaviorX = "none"; // a two-finger swipe sideways must not go back a page
    if (document.body) document.body.style.overscrollBehaviorX = "none";
    const host = document.createElement("div");
    host.id = "ytv-host";
    const shadow = host.attachShadow({ mode: "open" });
    // (and every other key typed in a YTV box ends there too: Enter, Escape and the arrows don't reach YouTube)
    for (const type of ["keydown", "keypress", "keyup"]) host.addEventListener(type, (e) => { const t = e.composedPath()[0]; if (t && (/^(INPUT|TEXTAREA)$/.test(t.tagName || "") || t.isContentEditable)) e.stopPropagation(); });
    const style = el("style"); style.textContent = CSS;
    const root = el("div", "tv");
    root.setAttribute("role", "dialog");
    root.setAttribute("aria-label", "YTV");
    // tuning curtain
    const curtain = el("div", "curtain");
    const tuning = el("div", "tuning");
    const tTitle = el("b", null, "YTV"); const tSub = el("span", null, "");
    tuning.append(tTitle, tSub);
    curtain.append(el("div", "noise"), tuning);
    // top: one slim bar over the picture: what's playing on the left, its actions as icons on the right
    const top = el("div", "top");
    const now = el("div", "now"); const nT = el("div", "t"); const nC = el("div", "c");
    now.append(nT, nC);
    const stay = el("div", "stay"); stay.hidden = true; // while exploring: the topic, and the way back
    const stayTxt = el("span", null, "");
    const stayBtn = btn("Back", "Back to the channel", () => backToMix());
    stay.append(icon("search"), stayTxt, stayBtn);
    const acts = el("div", "acts");
    const addB = iconBtn("user-plus", "Add this creator to a channel", (e) => openCreatorMenu(e.currentTarget), "ab yt-only");
    const wlRemove = iconBtn("clock-x", "Remove this video from your Watch Later list", () => wlRemoveCurrent(), "ab");
    const wlClear = iconBtn("sweep", "Remove watched videos from your Watch Later list", () => wlRemoveWatched(), "ab");
    const infoB = iconBtn("info", "Info (description)", () => togglePanel("info"), "ab");
    const comB = iconBtn("comment", "Comments", () => commentsOrChat(), "ab");
    // back and forward through everything you watched (Shift+[ and Shift+]): small, at the start
    // three buttons stay; everything else is in the ⋯ menu (addB, wlRemove, wlClear only keep their state for it)
    const moreB = iconBtn("more", "More: back, forward, search, settings…", (e) => openMoreMenu(e.currentTarget), "ab moreb");
    acts.append(comB, moreB); // (Back and Forward are in the ⋯ menu) // (the channel overview is G) // (Info: the title card itself)
    now.title = "Info (I)";
    now.addEventListener("click", (e) => { if (e.target.closest("a, button")) return; e.stopPropagation(); togglePanel("info"); });
    top.append(now, stay, acts);
    // controls (above YouTube's own player bar)
    const bar = el("div", "bar");
    const prevB = btn("◀ Prev", "Previous video", () => prevVideo());
    bar.append(prevB,
      btn("Next ▶", "Next video", () => nextVideo()),
      btn("☰ List", "What's playing and your channels", () => toggleList()),
      btn("ⓘ Info", "Description", () => togglePanel("info")),
      btn("💬 Comments", "Comments", () => togglePanel("comments")));
    // side panel: Up next / Info (description + comments)
    const panel = el("div", "panel");
    const phead = el("div", "phead");
    const prow = el("div", "prow");
    const ptabs = el("div", "ptabs"); ptabs.setAttribute("role", "tablist");
    const pbtn = (kind, label, title, fn) => { const b = btn("", title, fn, "pb"); b.append(icon(kind)); if (label) b.append(document.createTextNode(label)); return b; };
    const clearB = pbtn("trash-2", "", "Clear your Feed (Cmd+Z brings it back)", () => clearFeed());
    const refB = pbtn("refresh", "", "Refresh this tab", async () => {
      if (refB.classList.contains("spin")) return;
      refB.classList.add("spin"); busy(+1);
      try { await refreshTab(); } catch {}
      busy(-1);
      if (ui) { refB.classList.remove("spin"); schedulePanel(); }
    });
    const tabInd = el("span", "tind"); // the underline that slides to the selected tab
    // how the list hides: with YouTube's controls always, only in full screen, or never (also the H key)
    const hideB = pbtn("eye", "", "", () => cycleHide()); hideB.classList.add("hideb");
    // the funnel: a click switches your filter off and on, Shift-click opens its menu (or the other way round, in settings)
    const filtB = pbtn("filter", "", "Filter the list", (e) => { const menu = cfg && cfg.tv.filterClick === "menu"; if (!!(e && e.shiftKey) !== menu) return toggleFilter(); if (!filterCount()) return toggleFilter(); setFilter({ off: !flt().off }); toast(flt().off ? "Filter off" : "Filter on"); }); filtB.classList.add("filtb");
    const fdot = el("span", "fdot"); fdot.hidden = true; filtB.append(fdot);
    const histPB = pbtn("history", "", "History: everything you watched (H)", () => togglePanel("history")); histPB.classList.add("histb");
    const sortB = pbtn("sort", "", "Sorting on (S)", () => toggleSorting()); sortB.classList.add("sortb"); // top right on every tab: shows whether the list sorts
    const twsB = pbtn("search", "", "Find streamers (E) · Shift-click: browse games (Shift+E)", (e) => (e && e.shiftKey ? toggleTwBrowse() : toggleTwSearch())); twsB.classList.add("twsb"); twsB.hidden = true;
    prow.append(ptabs, clearB, twsB, filtB, histPB, refB, sortB); // sorting last: it shows on every tab, so the corner never moves // (no ✕: the list goes with U, or by itself; how it hides is set in settings, or with H)
    const fstrip = el("div", "fstrip"); fstrip.hidden = true; // the filters that are on, as chips (× turns one off)
    phead.append(prow, fstrip);
    const fpop = el("div", "fpop"); fpop.hidden = true; fpop.setAttribute("role", "dialog"); fpop.setAttribute("aria-label", "Filter the list");
    const twpop = el("div", "fpop twpop"); twpop.hidden = true; twpop.setAttribute("role", "dialog"); twpop.setAttribute("aria-label", "Find Twitch streamers");
    const setFrame = el("div", "setwrap"); setFrame.hidden = true; // settings, right here over TV (also in full screen)
    const chmenu = el("div", "chmenu"); chmenu.hidden = true; chmenu.setAttribute("role", "menu");
    const pbody = el("div", "pbody");
    pbodyW = 0; try { new ResizeObserver((es) => { const w = es[0] && es[0].contentRect.width; if (w) pbodyW = w; }).observe(pbody); } catch {}
    // drag the panel's left edge to make it wider or narrower (double-click puts it back); the width is remembered
    const grip = el("div", "grip"); grip.title = "Drag to resize · double-click to reset";
    const PW_KEY = "hush:tv:panelw";
    const clampW = (w) => Math.round(Math.max(300, Math.min(w, window.innerWidth * 0.85, 1200)));
    const setW = (w) => root.style.setProperty("--pw", w + "px");
    const savedW = Number(lsGet(PW_KEY, 0)); if (savedW > 0) setW(Math.round(clampW(savedW) / ((cfg ? cfg.tv.uiScale : 100) / 100)));
    grip.addEventListener("pointerdown", (e) => { if (e.button !== 0) return; e.preventDefault(); e.stopPropagation(); try { grip.setPointerCapture(e.pointerId); } catch {} grip.classList.add("on"); });
    const zoom = () => (cfg ? cfg.tv.uiScale / 100 : 1);
    let gripRaf = 0;
    grip.addEventListener("pointermove", (e) => {
      if (!grip.classList.contains("on")) return;
      if (!(e.buttons & 1)) return gripEnd(e); // the button was let go outside the window
      setW(Math.round(clampW(window.innerWidth - e.clientX) / zoom()));
      if (!gripRaf) gripRaf = requestAnimationFrame(() => { gripRaf = 0; refitRows(); });
    });
    grip.addEventListener("lostpointercapture", (e) => gripEnd(e));
    const gripEnd = (e) => { if (!grip.classList.contains("on")) return; grip.classList.remove("on"); try { grip.releasePointerCapture(e.pointerId); } catch {} lsSet(PW_KEY, Math.round(panel.getBoundingClientRect().width)); refitRows(); };
    grip.addEventListener("pointerup", gripEnd); grip.addEventListener("pointercancel", gripEnd);
    grip.addEventListener("dblclick", () => { root.style.removeProperty("--pw"); lsSet(PW_KEY, 0); });
    const nowbar = el("button", "nowbar"); nowbar.type = "button"; nowbar.title = "Show what’s playing in the list";
    const totop = el("button", "totop"); totop.type = "button"; totop.title = "Back to the top"; totop.setAttribute("aria-label", "Back to the top"); totop.append(icon("chevron"));
    totop.addEventListener("click", () => pbody.scrollTo({ top: 0, behavior: motionOn() ? "smooth" : "auto" }));
    const pickbar = el("div", "pickbar"); // when you've picked several videos
    pickbar.append(el("span", "pn", ""), btn("Play together", "Play the picked videos as their own topic", () => bulk("explore")), btn("Add to Feed", "Add the picked videos to your Feed", () => bulk("add")),
      btn("Remove", "Remove the picked videos", () => bulk("rm")), iconBtn("x", "Let go of them (Esc)", () => clearPicks(), "pclose"));
    const pwrap = el("div", "pwrap"); pwrap.append(pbody, nowbar, totop, pickbar, twpop); // (Twitch search: it fills the list area)
    panel.append(grip, phead, pwrap, chmenu, fpop);
    panel.addEventListener("pointerdown", (e) => { if (!e.composedPath().some((n) => n === chmenu || (n.classList && n.classList.contains("chtab")))) closeChanMenu(); });
    const start = el("div", "start");
    start.append(btn("▶  Start watching", "Start watching", () => { root.classList.remove("show-start"); cmd({ cmd: "play" }); }));
    const msg = el("div", "msg");
    const guide = el("div", "guide");
    const explore = el("div", "explore"); explore.hidden = true;
    explore.setAttribute("role", "dialog"); explore.setAttribute("aria-label", "Search");
    const pop = el("div", "pop"); pop.hidden = true; pop.setAttribute("role", "menu");
    const toastEl = el("div", "toast"); toastEl.setAttribute("role", "status");
    const scrim = el("div", "scrim"); // catches clicks outside an open dialog / menu so they only close it
    scrim.addEventListener("click", (e) => { e.stopPropagation(); closeExplore(); closePop(); });
    const vgB = el("button", "vgbtn"); vgB.type = "button"; vgB.title = "More videos (V)"; vgB.setAttribute("aria-label", "More videos"); vgB.append(icon("chevron"));
    vgB.addEventListener("click", (e) => { e.stopPropagation(); openGrid(); });
    root.append(vgB); root._vgB = vgB;
    root.addEventListener("dragstart", (e) => { if (e.target && e.target.tagName === "IMG" && e.target.closest(".sw, .vgt")) e.preventDefault(); }); // (grabbing a picture drags the row or tile, not the image)
    root.append(curtain, top, bar, buildPlayBar(), panel, start, msg, guide, scrim, explore, pop, setFrame, toastEl);
    shadow.append(style, root);
    document.documentElement.appendChild(host);
    ui = { hideB, host, root, curtain, tTitle, tSub, nT, nC, nowbar, totop, pickbar, stay, stayTxt, stayBtn, prevB, addB, wlRemove, wlClear, pbody, ptabs, tabInd, chmenu, clearB, refB, filtB, sortB, fdot, fstrip, fpop, histPB, twsB, twpop, setFrame, bar, infoB, comB, msg, guide, explore, pop, toast: toastEl };
    applyTheme();
    watchControls();
    syncOwnBar();
    // the scrim behind a menu or Explore follows them (see .popon / .expon)
    const mo = new MutationObserver(() => { if (!ui) return; ui.root.classList.toggle("popon", !ui.pop.hidden); ui.root.classList.toggle("expon", !ui.explore.hidden); });
    mo.observe(pop, { attributes: true, attributeFilter: ["hidden"] }); mo.observe(explore, { attributes: true, attributeFilter: ["hidden"] });
  };
  const applyTheme = () => {
    if (!ui || !cfg) return;
    { const n = cfg.tv.fsGridCols, h = document.documentElement; // YouTube's full-screen grid: videos per row
      if (n && n !== 3) { h.setAttribute("data-ytv-fsg", ""); h.style.setProperty("--ytv-fsg", String(n)); h.style.setProperty("--ytv-fsgs", String(Math.max(0.62, Math.sqrt(3 / n)).toFixed(3))); }
      else { h.removeAttribute("data-ytv-fsg"); h.style.removeProperty("--ytv-fsg"); h.style.removeProperty("--ytv-fsgs"); } }
    ui.root.style.setProperty("--acc", cfg.tv.theme.accent);
    ui.root.style.setProperty("--pnl", cfg.tv.theme.panel);
    const tw = cfg.tv.thumbPx;
    ui.root.style.setProperty("--tw", tw + "px");
    ui.bar.hidden = !!cfg.tv.keysOn && !cfg.tv.showBar; // the keys do the same; buttons only show if you ask for them (or keys are off)
    for (const st of ["card", "bar", "fade"]) ui.root.classList.toggle("top-" + st, cfg.tv.topStyle === st); // how the top bar looks
    // your styling (Settings → Look & feel)
    const L = cfg.tv.look, px = (n) => n + "px", pc = (n) => n + "%";
    for (const [k, v] of Object.entries({ "--trad": px(L.topRadius), "--tpady": px(L.topPadY), "--tpadx": px(L.topPadX), "--tfade": px(L.topFade), "--treach": String(L.topBlurReach / 100), "--tbg": L.topBg || cfg.tv.theme.panel, "--talpha": pc(L.topAlpha), "--tblur": px(L.topBlur),
      "--tfs": px(L.topTitlePx), "--tfs2": px(L.topMetaPx), "--palpha": pc(L.panelAlpha), "--pblur": px(L.panelBlur), "--prad": px(L.panelRadius), "--pgap": px(L.panelGap),
      "--rrad": px(L.rowRadius), "--gap": px(L.rowGap), "--ralpha": pc(L.rowAlpha),
      "--tabh": px(L.tabHeight), "--tabpad": px(L.tabPad), "--tabw": px(L.tabWidth), "--tabs": String(L.tabScale / 100) })) ui.root.style.setProperty(k, v);
    ui.root.classList.toggle("edgefade", L.edgeFade);
    ui.root.classList.toggle("eco", ecoOn());
    { const th = cfg.tv.gridTabPx; // the ∨ menu's tabs (Settings → ∨ menu → Tabs) and how much a video grows under the mouse
      ui.root.style.setProperty("--vgth", th + "px"); ui.root.style.setProperty("--vgtfs", Math.round(th * 0.35 * 10) / 10 + "px");
      ui.root.style.setProperty("--vgtpad", Math.round(th * 0.43) + "px"); ui.root.style.setProperty("--vgttop", cfg.tv.gridTabTop + "px");
      ui.root.style.setProperty("--vgtr", Math.round(th / 2 * cfg.tv.gridTabRound / 100) + "px"); ui.root.style.setProperty("--vggrow", String(1 + cfg.tv.gridGrow / 100)); }
    ui.root.style.setProperty("--addc", cfg.tv.swipeAddColor); ui.root.style.setProperty("--nxc", cfg.tv.swipeNextColor); ui.root.style.setProperty("--wop", String(cfg.tv.watchedOpacity / 100)); ui.root.style.setProperty("--wdk", String(cfg.tv.watchedDark / 100)); ui.root.style.setProperty("--rmc", cfg.tv.swipeRmColor); ui.root.style.setProperty("--aico", cfg.tv.swipeIconPx + "px");
    ui.root.classList.toggle("dense", cfg.tv.density === "compact");
    ui.root.classList.toggle("motion", motionOn());
    const rowh = Math.round(Math.max(cfg.tv.rowPx, tw * 9 / 16 + 10)); // never shorter than its picture
    ui.root.style.setProperty("--lines", String(cfg.tv.titleLines));
    ui.root.style.setProperty("--fs", cfg.tv.textPx + "px");
    ui.root.style.setProperty("--fs2", cfg.tv.metaPx + "px");
    ui.root.style.setProperty("--hb", cfg.tv.hbSize + "px");
    ui.root.style.setProperty("--ui", String(cfg.tv.uiScale / 100));
    ui.root.style.setProperty("--rowh", rowh + "px");
    ui.root.style.setProperty("--edgew", cfg.tv.edgeWidth + "px");
    ui.root.classList.toggle("edgeon", cfg.tv.edgeOpen && cfg.tv.listOn);
    ui.root.classList.toggle("nogrid", !cfg.tv.gridOn); // (the ∨ menu off in settings: no ∨ at the bottom either)
    ui.root.classList.toggle("nox", !cfg.tv.tabCloseX);
    ui.root.classList.toggle("ricons", cfg.tv.rowIcons); ui.root.classList.toggle("topicons", cfg.tv.topIcons);
    setHideBtn();
  };
  const HIDE_MODES = { always: ["eye", "The list hides with the player controls — click: only in full screen (H)"], fullscreen: ["fs", "The list hides only in full screen — click: never (H)"], never: ["eye-off", "The list stays — click: hide it with the player controls (H)"] };
  const setHideBtn = () => {
    if (!ui || !cfg) return;
    const [k, t] = HIDE_MODES[cfg.tv.listHide] || HIDE_MODES.always;
    ui.hideB.replaceChildren(icon(k)); ui.hideB.title = t; ui.hideB.setAttribute("aria-label", t);
  };
  const cycleHide = async () => {
    const order = ["always", "fullscreen", "never"], next = order[(order.indexOf(cfg.tv.listHide) + 1) % 3];
    cfg.tv.listHide = next; setHideBtn(); wake();
    toast(next === "always" ? "The list hides with the player controls" : next === "fullscreen" ? "The list hides only in full screen" : "The list stays");
    await writeCfg();
  };
  // Show and hide together with YouTube's own player controls (they hide after a moment of no mouse movement).
  // YouTube sometimes puts its controls up by itself (a new video, buffering, a "mouse move" from the
  // system that didn't move anything). YTV only counts what you really do: a mouse that moved, a key, a click, a scroll.
  let controlsObs = null;
  const IDLE_MS = 2800;
  // Switching between two invisible pointers makes Chrome set the pointer again. macOS shows it after a desktop switch
  // (three-finger swipe) or Mission Control without telling the page, so while YTV's UI is hidden this happens every
  // 1.2 s (a class on the page: costs next to nothing), and right away when the window comes back.
  const curFlip = () => {
    if (!ui || !document.documentElement.classList.contains("ytv-nocur") || document.hidden) return;
    const on = !document.documentElement.classList.contains("ytv-curb");
    document.documentElement.classList.toggle("ytv-curb", on); ui.root.classList.toggle("curb", on);
    if (ui.root.classList.contains("on-twitch")) twCmd("curnudge");
  };
  let curT = 0;
  let actAt = performance.now(), actPt = null, stillT = 0;
  const realMove = (e) => {
    if (!e.isTrusted) return;
    const pt = [e.screenX, e.screenY];
    if (actPt && Math.abs(pt[0] - actPt[0]) < 3 && Math.abs(pt[1] - actPt[1]) < 3) return; // didn't actually move
    actPt = pt; actAt = performance.now(); unstill();
  };
  const realAct = (e) => { if (e.isTrusted) { actAt = performance.now(); unstill(); } };
  let stillOn = false;
  const unstill = () => { if (stillOn && ui && state.syncControls) state.syncControls(); }; // you moved: everything comes back
  document.addEventListener("mousemove", realMove, { capture: true, passive: true });
  for (const t of ["keydown", "pointerdown", "wheel", "touchstart"]) document.addEventListener(t, realAct, { capture: true, passive: true });
  const watchControls = () => {
    // the ∨ sits halfway between the bottom of the screen and YouTube's progress bar (whatever size YouTube draws
    // its controls at: normal, theater or full screen)
    let vgLast = -1;
    const placeVg = (mp) => {
      const b = ui.root._vgB; if (!b) return;
      let y = 3;
      const own = ui.root.classList.contains("pbthin") && !ui.root.classList.contains("on-twitch") && ui.root.querySelector(".pbl");
      if (own) { // (YTV's line: the ∨ sits halfway between the line and the bottom of the screen)
        const r = own.getBoundingClientRect(), z = (cfg ? cfg.tv.uiScale : 100) / 100;
        if (r.height > 0) { const lineBottom = (r.top + 12 * z), gap = (window.innerHeight - lineBottom) / z; y = Math.max(2, Math.round(gap / 2 - b.offsetHeight / 2)); }
        if (y !== vgLast) { vgLast = y; b.style.bottom = y + "px"; }
        return;
      }
      const pb = mp && !ui.root.classList.contains("on-twitch") && mp.querySelector(".ytp-progress-bar-container");
      if (pb) { const r = pb.getBoundingClientRect(); if (r.height > 0) { const z = (cfg ? cfg.tv.uiScale : 100) / 100, gap = (window.innerHeight - r.bottom) / z; if (gap > 24 && gap < 200) y = Math.round(gap / 2 - b.offsetHeight / 2); } }
      if (y !== vgLast) { vgLast = y; b.style.bottom = y + "px"; }
    };
    const sync = () => {
      if (!ui) return;
      const mp = document.getElementById("movie_player");
      const onTw = ui.root.classList.contains("on-twitch");
      placeVg(mp);
      const hideMs = cfg ? cfg.tv.hideMs : IDLE_MS;
      let ytHidden = onTw ? Date.now() - (state.twIdleAt || 0) > hideMs : mp ? mp.classList.contains("ytp-autohide") : false;
      // YouTube shows its controls though nothing happened (full screen or not): treat them as hidden (and keep them hidden)
      let still = false;
      // While it plays, YTV keeps its own time (Settings → Controls → Hide after), counted from the last real mouse move,
      // click, scroll or key: sooner than YouTube, or later (YouTube's own bar stays hidden under YTV's either way)
      if (!onTw && mp && !mp.classList.contains("paused-mode") && !mp.classList.contains("ad-showing")) {
        const left = hideMs - (performance.now() - actAt);
        if (left <= 0) { if (!ytHidden) still = true; ytHidden = true; }
        else { ytHidden = false; clearTimeout(stillT); stillT = setTimeout(sync, left + 60); }
      }
      if (onTw) { clearTimeout(state.twIdleT); state.twIdleT = setTimeout(sync, Math.max(50, hideMs - (Date.now() - (state.twIdleAt || 0))) + 60); }
      // Never hide while you're pointing at or using YTV's own controls.
      const inUse = !!ui.root.querySelector(".top:hover, .bar:hover, .top:has(:focus-visible), .bar:has(:focus-visible)");
      // the list hides along with them (Settings → Swiping & lists), unless you're pointing at it or using it
      const mode = cfg.tv.listHide, hides = mode === "always" || (mode === "fullscreen" && !!document.fullscreenElement);
      const listStays = isListTab(state.panel) || PAGES.has(state.panel) ? !hides || !!ui.root.querySelector(".panel:hover, .panel:has(:focus-visible), .chmenu.on, .sw.gone, .pickbar.on") : !!state.panel;
      const awake = performance.now() < (state.wakeUntil || 0); // you just pressed a key or clicked: stay up a moment
      // the mouse went off the page (to the browser's tabs or another window): nothing hides until it's back over the video
      const outNow = state.mouseOut && Date.now() - (state.mouseOutAt || 0) < 4000; // a quick overshoot to the browser's tabs keeps it up; a while away and it hides as usual
      if (outNow) { clearTimeout(state.outT); state.outT = setTimeout(sync, 4100); }
      const busy = outNow || awake || listStays || ui.root.classList.contains("show-guide") || !ui.explore.hidden || !ui.pop.hidden || !ui.fpop.hidden || !ui.twpop.hidden || !ui.setFrame.hidden || inUse;
      const fadeNow = ytHidden && !busy;
      if (fadeNow && !ui.root.classList.contains("fade")) setTimeout(pageHidden, 400); // (once it has faded out)
      ui.root.classList.toggle("fade", fadeNow);
      if (onTw && state.twIdleSaid !== fadeNow) { state.twIdleSaid = fadeNow; twCmd("idle", { on: fadeNow }); } // Twitch's own controls and pointer go with YTV's
      stillOn = still; document.documentElement.classList.toggle("ytv-still", still && !busy);
      // the pointer goes with YTV's UI (also over YTV's own parts, where YouTube can't hide it)
      document.documentElement.classList.toggle("ytv-nocur", fadeNow); ui.root.classList.toggle("nocur", fadeNow);

    };
    // Mouse movement over YTV's controls is passed on to YouTube's player, so YouTube's own controls
    // don't think you've gone idle and both stay in step.
    let lastFwd = 0;
    // (only a real move counts: the chat over the stream changes the page under a still pointer all the time, and Chrome
    // sends a "move" for each change, which kept YTV's UI up forever on a stream)
    let twPt = null;
    ui.root.addEventListener("mousemove", (e) => {
      if (!ui.root.classList.contains("on-twitch") || !e.isTrusted) return;
      if (twPt && Math.abs(e.screenX - twPt[0]) < 3 && Math.abs(e.screenY - twPt[1]) < 3) return; twPt = [e.screenX, e.screenY];
      const was = Date.now() - (state.twIdleAt || 0); state.twIdleAt = Date.now(); if (was > 100) sync();
    }, true);
    ui.root.addEventListener("mousemove", (e) => {
      if (e.target === ui.root || Date.now() - lastFwd < 120) return;
      lastFwd = Date.now();
      const mp = document.getElementById("movie_player");
      if (mp) mp.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: e.clientX, clientY: e.clientY }));
      sync();
    });
    // (crossing from one element to the next fires these many times a second: one check per frame is plenty)
    let syncRaf = 0; const syncSoon = () => { if (!syncRaf) syncRaf = requestAnimationFrame(() => { syncRaf = 0; sync(); }); };
    ui.root.addEventListener("mouseover", syncSoon);
    ui.root.addEventListener("mouseout", syncSoon);
    ui.root.addEventListener("focusin", syncSoon);
    ui.root.addEventListener("focusout", syncSoon);
    const mine = ui && ui.root;
    const attach = () => {
      if (!ui || ui.root !== mine) return; // TV was closed (or opened again): this one stops waiting
      const mp = document.getElementById("movie_player");
      if (!mp) return setTimeout(attach, 500);
      controlsObs = new MutationObserver(sync);
      controlsObs.observe(mp, { attributes: true, attributeFilter: ["class"] });
      sync();
    };
    attach();
    state.syncControls = sync;
    const onFs = () => sync();
    document.addEventListener("fullscreenchange", onFs);
    // the right edge: point at it and the list slides out; leave the list and it goes again after a moment
    // the strip you point at only covers the middle (not the top bar's buttons, not YouTube's controls), but its glow
    // runs the full height of the screen edge, so it looks like one edge
    const edge = el("div", "edge"), edgeGlow = el("div", "edgeglow"); ui.root.append(edge, edgeGlow);
    let edgeT = 0, leaveT = 0;
    // (not from the top bar's buttons above it, nor YouTube's player controls below it: only the strip in between)
    const bandTop = () => { const acts = ui.root.querySelector(".top .acts"), ab = acts ? acts.getBoundingClientRect().bottom : 0; return Math.max(ab + 8, 70); };
    const inBand = (y) => y > bandTop() && y < window.innerHeight - 90;
    // the strip itself starts below the top bar's buttons and ends above YouTube's controls: it never covers either
    let edgeTop = -1;
    const placeEdge = () => { if (!ui) return; const z = (cfg ? cfg.tv.uiScale : 100) / 100, t = Math.round(bandTop()); if (t === edgeTop) return; edgeTop = t; edge.style.top = t / z + "px"; edge.style.bottom = 90 / z + "px"; };
    state.placeEdge = placeEdge;
    const edgeAt = (e) => {
      if (!inBand(e.clientY)) { clearTimeout(edgeT); edgeT = 0; return; }
      if (edgeT) return;
      edgeT = setTimeout(() => { edgeT = 0; if (!state.panel && cfg.tv.edgeOpen && cfg.tv.listOn && !(ui.vgrid && !ui.vgrid.hidden)) { showPanel(playingTab()); state.edgeOpened = true; } }, 90);
    };
    const onResize = () => { edgeTop = -1; placeEdge(); };
    placeEdge(); window.addEventListener("resize", onResize);
    edge.addEventListener("mouseenter", edgeAt);
    edge.addEventListener("mousemove", edgeAt);
    edge.addEventListener("mouseleave", () => { clearTimeout(edgeT); edgeT = 0; });
    const pnl = ui.root.querySelector(".panel");
    // it only goes once the mouse is back over the video: overshooting to the browser's tabs doesn't count
    const armLeave = () => {
      if (leaveT || !state.edgeOpened || !cfg.tv.edgeHideMs) return;
      leaveT = setTimeout(() => {
        leaveT = 0;
        if (!ui || !state.edgeOpened || state.mouseOut || ui.root.querySelector(".panel:hover, .edge:hover, .chmenu.on, .pickbar.on, .sw.gone") || !ui.explore.hidden || !ui.pop.hidden) return;
        state.edgeOpened = false; showPanel("");
      }, cfg.tv.edgeHideMs);
    };
    const disarm = () => { clearTimeout(leaveT); leaveT = 0; };
    pnl.addEventListener("mouseenter", disarm);
    let lastMove = 0, edgeMeasured = 0;
    const onMove = (e) => {
      if (state.mouseOut) { state.mouseOut = false; sync(); }
      const t = performance.now(); if (t - lastMove < 80) return; lastMove = t;
      if (!state.panel && t - edgeMeasured > 1000) { edgeMeasured = t; placeEdge(); } // (a layout read: not on every move)
      if (!state.edgeOpened) return;
      const p = e.composedPath ? e.composedPath() : [];
      if (p.includes(pnl) || p.includes(edge) || p.includes(ui.chmenu)) disarm(); else armLeave();
    };
    document.addEventListener("mousemove", onMove, true);
    // left the page itself (to the browser's tabs or another window) — not just into Twitch's player, which also has no "related target"
    const onOut = (e) => { const W = window.innerWidth, H = window.innerHeight; if (!e.relatedTarget && (e.clientX <= 1 || e.clientY <= 1 || e.clientX >= W - 2 || e.clientY >= H - 2)) { state.mouseOut = true; state.mouseOutAt = Date.now(); disarm(); sync(); } };
    document.addEventListener("mouseout", onOut, true);
    // the mouse moving over Twitch's player (its helper tells YTV): it's over the video, so the list may go
    state.overVideo = () => { if (state.mouseOut) { state.mouseOut = false; sync(); } if (state.edgeOpened) armLeave(); };
    state.offPage = () => { window.removeEventListener("resize", onResize); document.removeEventListener("mousemove", onMove, true); document.removeEventListener("mouseout", onOut, true); document.removeEventListener("fullscreenchange", onFs); disarm(); clearTimeout(state.twIdleT); clearTimeout(edgeT); };
    ui.root.addEventListener("pointerdown", () => poke(), true); // a click on any of YTV's buttons keeps it all in view
  };

  // ---------------------------------------------------------------- panels
  // The panel shows one tab at a time: your Feed, the topic you're exploring, or any channel. Lists are drawn
  // once and then updated in place (rows are reused by video id), so swiping, removing and re-ordering never
  // rebuild the list under your fingers.
  // Animations follow YTV's own switch; your computer's "Reduce motion" only counts if you ask for that in settings.
  // Battery saver (Settings → Look & feel): on battery (or always), YTV draws less. No blur behind its panels (blurring
  // the moving video behind them costs the graphics chip every frame), no little playing animation, the play bar's line
  // moves in steps instead of every frame, no stream loaded ahead out of sight, no gliding chat, Twitch's live list
  // asked half as often.
  let onBattery = false;
  try { if (navigator.getBattery) navigator.getBattery().then((b) => { const f = () => { onBattery = !b.charging; if (ui) ui.root.classList.toggle("eco", ecoOn()); }; f(); b.addEventListener("chargingchange", f); }).catch(() => {}); } catch {}
  const ecoOn = () => !!cfg && (cfg.tv.battery === "on" || (cfg.tv.battery === "auto" && onBattery));
  const motionOn = () => !!(cfg && cfg.tv.motion) && !(cfg.tv.motionSystem && matchMedia("(prefers-reduced-motion: reduce)").matches);
  const wlAdded = new Set(); // added to Watch Later from the hover button this session
  // The clock on a picture: saves to your Watch Later, and when it's already there, takes it off again.
  const inWl = (v) => wlAdded.has(v.id) || (currentCol() && currentCol().watchLater && !wlGone.has(v.id) && state.queue.some((x) => x.id === v.id));
  const wlGone = new Set();
  const toggleWl = async (v, b) => {
    const bad = (msg) => { b.classList.remove("bad"); void b.offsetWidth; b.classList.add("bad"); b.title = msg; };
    if (inWl(v)) {
      b.classList.remove("on"); b.title = "Save to Watch Later";
      if (await SW.yt.removeFromWatchLater([v.id], state.wlCtx)) { wlAdded.delete(v.id); wlGone.add(v.id); toast("Removed from Watch Later", { label: "Undo", fn: () => toggleWl(v, b) }); return; }
      b.classList.add("on"); return bad("YouTube didn’t accept that — are you signed in?");
    }
    b.classList.add("on"); b.title = "In your Watch Later — click to remove";
    const ok = (await SW.yt.addToWatchLater([v.id], state.wlCtx)).length > 0;
    if (ok) { wlAdded.add(v.id); wlGone.delete(v.id); return; }
    b.classList.remove("on"); bad("YouTube didn’t accept that — are you signed in?");
  };
  const thumbOf = (v, o = {}) => {
    const box = el("div", "thumb");
    const img = el("img"); img.alt = ""; img.loading = "lazy"; img.decoding = "async";
    img.addEventListener("error", () => { img.style.visibility = "hidden"; img.classList.add("bad"); if (img.parentNode) img.parentNode.classList.remove("ld"); }); // never show a broken-image icon
    img.addEventListener("load", () => { img.classList.add("ok"); if (img.parentNode) img.parentNode.classList.remove("ld"); });
    if (v.tw) { // a Twitch stream: its live preview with a LIVE pill and how many watch; someone offline: their picture
      if (v.thumb) img.src = v.thumb;
      if (!v.off && v.viewers) { const tv0 = el("span", "twv"); tv0.title = `${v.viewers.toLocaleString()} watching`; tv0.append(icon("eye"), document.createTextNode(Intl.NumberFormat(undefined, { notation: "compact" }).format(v.viewers))); box.append(tv0); } // how many watch, with an eye (no LIVE pill: everything up top is live)
    }
    else img.src = `https://i.ytimg.com/vi/${v.id}/mqdefault.jpg`;
    if (img.complete && img.naturalWidth) img.classList.add("ok"); else if (img.getAttribute("src")) box.classList.add("ld"); // (loading: a soft shimmer)
    box.append(img);
    if (o.info) box.append(iconBtn("info", "About this stream, and past broadcasts", o.info, "hb exb")); // Twitch
    if (o.wl && cfg.tv.hbWl) {
      const on = inWl(v);
      const b = iconBtn("clock", on ? "In your Watch Later — click to remove" : "Save to Watch Later", () => toggleWl(v, b), "hb wlb" + (on ? " on" : ""));
      box.append(b);
    }
    const pct = progressOf(v);
    if (pct > 0) { const t = el("div", "pgt"); const b = el("div", "pg"); b.style.width = `${Math.max(3, pct)}%`; box.append(t, b); }
    return box;
  };
  // Cards that don't name their channel get it looked up (a few at a time) and written into the row.
  const setLines = (api) => {
    fillLine(api.it, api.v, 1); fillLine(api.ic, api.v, 2);
  };
  const fillNames = async (pairs) => {
    const todo = pairs.filter(([v]) => !goodName(v.channel)).slice(0, 60);
    const worker = async () => {
      for (let p = todo.shift(); p; p = todo.shift()) {
        const [v, node] = p;
        const name = await SW.yt.channelNameOf(v.id);
        if (!name) continue;
        v.channel = name;
        if (node.wrap.isConnected) setLines(node);
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
  };
  const idsOfHistory = () => state.history.map((i) => (state.queue[i] || {}).id);
  const fixHistory = (ids) => { state.history = ids.map((id) => state.queue.findIndex((x) => x.id === id)).filter((i) => i >= 0); };

  // ---- Undo: Cmd/Ctrl+Z takes back the last removal, re-ordering, add or clear. Quietly: no message.
  // Each step remembers which list it belongs to and is skipped once that list is gone (another channel, a closed topic).
  const scopeOf = (kind) => kind === "group" ? "group" : kind === "live" ? `live|${state.colId}|${state.tuneToken}|${state.stay ? state.stay.query : ""}`
    : kind === "idle" ? (onFeed() ? "-" : "idle") : kind;
  const undoStack = [];
  const pushUndo = (kind, fn) => { undoStack.push({ scope: scopeOf(kind), kind, fn }); if (undoStack.length > 60) undoStack.shift(); };
  // several changes that belong together (adding to the Feed and taking it out of this list) undo as one step
  const groupUndo = (n0) => {
    const parts = undoStack.splice(n0);
    if (parts.length < 2) { undoStack.push(...parts); return; }
    undoStack.push({ scope: "group", kind: "group", fn: () => { for (const u of parts.reverse()) if (u.scope === scopeOf(u.kind)) u.fn(); } });
  };
  const clearUndo = () => { for (let i = undoStack.length - 1; i >= 0; i--) if (undoStack[i].kind === "live") undoStack.splice(i, 1); };
  const undoLast = () => {
    while (undoStack.length) {
      const u = undoStack.pop();
      if (u.scope === scopeOf(u.kind)) { u.fn(); return; }
    }
  };

  // ---- the lists behind the tabs
  // live  = what's playing now (a channel, your Feed, or the topic you're exploring)
  // base  = the channel (or Feed) you'll go back to while you explore
  // idle  = your Feed while something else plays
  // browse = another channel's videos
  const FEED_TAB = "src:" + FEED_ID;
  // xbrowse = a topic you explored earlier and left open in its own tab
  const playingTab = () => (state.stay ? "explore" : "src:" + state.colId);
  const HIST_TAB = "history", CONT_TAB = "src:__cont";
  const isListTab = (t) => t === "explore" || t === HIST_TAB || (typeof t === "string" && (t.startsWith("src:") || t.startsWith("x:")));
  const xtabOf = (t) => (state.xtabs || []).find((x) => "x:" + x.id === t);
  const tabKind = (t) => {
    if (t === HIST_TAB) return "hist";
    if (t === "explore") return state.stay ? "live" : null;
    if (typeof t === "string" && t.startsWith("x:")) return xtabOf(t) ? "xbrowse" : null;
    if (!isListTab(t)) return null;
    const id = t.slice(4);
    if (id === state.colId) return state.stay ? "base" : "live";
    return id === FEED_ID ? "idle" : "browse";
  };
  // Your Feed right now, wherever it lives.
  const feedNow = () => !onFeed() ? feedStore : state.stay ? (state.base || []) : state.queue.slice(state.pos);
  const inFeed = (id) => { // (no copy of the list: this runs for every row and every video that loads)
    const arr = !onFeed() ? feedStore : state.stay ? (state.base || []) : state.queue;
    for (let i = !onFeed() || state.stay ? 0 : state.pos; i < arr.length; i++) if (arr[i] && arr[i].id === id) return true;
    return false;
  };
  const feedLen = () => feedNow().length;
  const afterFeed = () => { if (onFeed()) saveSession(); else writeFeed(); schedulePanel(); };

  // Add a video to the end of your Feed (from any tab). Returns false if it's already there.
  const addToFeed = (v, from = null) => {
    if (!v || inFeed(v.id)) return false;
    const item = slim(from ? { ...v, src: from } : v);
    if (onFeed() && state.stay) state.base.push(item);
    else if (onFeed()) state.queue.push(item);
    else feedStore.push(item);
    removed.delete(v.id);
    afterFeed();
    state.bump = true;
    pushUndo(onFeed() ? "live" : "idle", () => takeFromFeed(v.id));
    return true;
  };
  const takeFromFeed = (id) => {
    if (onFeed() && state.stay) state.base = state.base.filter((x) => x.id !== id);
    else if (onFeed()) { const i = state.queue.findIndex((x, k) => k > state.pos && x.id === id); if (i >= 0) { const h = idsOfHistory(); state.queue.splice(i, 1); fixHistory(h); } }
    else feedStore = feedStore.filter((x) => x.id !== id);
    afterFeed();
  };
  // Empty your Feed (the video playing keeps playing). Cmd+Z brings it all back.
  const clearFeed = () => {
    if (onFeed() && state.stay) {
      const old = state.base; state.base = [];
      pushUndo("live", () => { state.base = [...old, ...state.base.filter((x) => !old.some((o) => o.id === x.id))]; afterFeed(); });
    } else if (onFeed()) {
      const old = state.queue.slice(state.pos + 1);
      state.queue.length = state.pos + 1;
      pushUndo("live", () => { state.queue.push(...old.filter((x) => !state.queue.some((q) => q.id === x.id))); afterFeed(); });
    } else {
      const old = feedStore; feedStore = [];
      pushUndo("idle", () => { feedStore = [...old, ...feedStore.filter((x) => !old.some((o) => o.id === x.id))]; afterFeed(); });
    }
    afterFeed();
  };

  // Put the playing list back in an earlier order (videos added since stay at the end; the playing one keeps playing).
  const restoreOrder = (ids) => {
    const cur = current(), hist = idsOfHistory(), by = new Map(state.queue.map((x) => [x.id, x])), known = new Set(ids);
    state.queue = [...ids.filter((id) => by.has(id)).map((id) => by.get(id)), ...state.queue.filter((x) => !known.has(x.id))];
    state.pos = Math.max(0, cur ? state.queue.findIndex((x) => x.id === cur.id) : 0);
    fixHistory(hist);
    saveSession();
    schedulePanel();
  };
  // Move a video in the playing list (`to` = the gap it goes in).
  // Sorting off: `side` says whether it landed above the Watched bar ("above": it's in Watched, greyed) or below it.
  const wSnap = () => { const m = new Map(state.queue.map((x) => [x.id, !!x.w])); return () => { for (const x of state.queue) if (m.has(x.id)) { if (m.get(x.id)) x.w = 1; else delete x.w; } }; };
  const moveItem = (from, to, side) => {
    if (from < 0 || from >= state.queue.length) return;
    const off = sortOff();
    if (from === to || from + 1 === to) { // same place: maybe just over the Watched bar
      const it = state.queue[from];
      if (!off || !side || (side === "above") === !!it.w) return;
      const back = wSnap(); if (side === "above") it.w = 1; else delete it.w;
      pushUndo("live", () => { back(); saveSession(); schedulePanel(); }); saveSession(); schedulePanel(); return;
    }
    const ids0 = state.queue.map((x) => x.id), wBack = wSnap();
    const hist = idsOfHistory(), cur = state.pos;
    const [it] = state.queue.splice(from, 1);
    const dest = to > from ? to - 1 : to;
    state.queue.splice(dest, 0, it);
    if (from === cur) state.pos = dest;
    else if (from < cur && dest >= cur) state.pos--;
    else if (from > cur && dest <= cur) state.pos++;
    fixHistory(hist);
    if (off) { // sorting off: only the bar decides what's watched
      if (dest > state.pos) { played.delete(it.id); removed.delete(it.id); it.nx = 1; }
      if (side === "above") it.w = 1; else if (side === "below") delete it.w;
    } else {
    if (dest > state.pos) { played.delete(it.id); removed.delete(it.id); it.nx = 1; delete it.w; } // put there by you: it shows and plays, even one you've seen
    // what's playing moved up past some videos: those are back in up next (out of the Watched bar, in their order), so
    // the Watched bar is always right above what's playing. Nothing else moves.
    if (from === cur && dest < from) for (let k = dest + 1; k <= from; k++) { const x = state.queue[k]; if (!x) continue; played.delete(x.id); removed.delete(x.id); delete x.w; if (seen.has(x.id) || progressOf(x) > 0) x.nx = 1; }
    }
    pushUndo("live", () => { wBack(); restoreOrder(ids0); });
    saveSession();
    schedulePanel();
  };
  // Take a video out of the playing list (never the one playing).
  const removeLive = (id) => {
    const i = state.queue.findIndex((x) => x.id === id);
    if (i < 0 || i === state.pos) return;
    const hist = idsOfHistory();
    const [it] = state.queue.splice(i, 1);
    if (i < state.pos) state.pos--;
    removed.add(it.id);
    fixHistory(hist);
    saveSession();
    schedulePanel();
    pushUndo("live", () => {
      removed.delete(it.id);
      if (state.queue.some((x) => x.id === it.id)) return;
      const h2 = idsOfHistory(), at = Math.max(state.pos + 1, Math.min(i, state.queue.length)); // always back into "up next"
      state.queue.splice(at, 0, it);
      fixHistory(h2);
      saveSession();
      schedulePanel();
    });
  };
  // Shift + swipe (the plus side): this video plays next in the list that's playing now, from any tab.
  // Always possible for a YouTube video (from any tab, also one that's further down this list: it moves up, never twice),
  // except for the one that's playing itself, or while a Twitch stream is on (its list only holds streams).
  // While a stream is on, a YouTube video you put up next waits in Home (your main list): "parked". The next time a YouTube
  // channel plays, they're up next there, in the order you added them. What you lined up anywhere comes along when you
  // switch channels (to Twitch and back too).
  const parkChan = () => chanById(HOME_ID) || chans().find((c) => !c.feed && !c.twitch) || null;
  const parked = () => (state.park || (state.park = []));
  const park = (list) => { const P = parked(), have = new Set(P.map((x) => x.id)); for (const x of list || []) if (x && !x.tw && ID_RE.test(x.id) && !have.has(x.id)) { have.add(x.id); P.push({ ...x, nx: 1 }); } if (P.length > 80) P.splice(0, P.length - 80); };
  const unpark = (id) => { const P = parked(), i = P.findIndex((x) => x.id === id); if (i < 0) return false; P.splice(i, 1); saveSession(); schedulePanel(); return true; };
  const canPlayNext = (v) => { const cur = current(); return !!(v && !v.tw && cur && cur.id !== v.id); };
  const isNextUp = (v) => { const nx = state.queue[state.pos + 1]; return !!(nx && v && nx.id === v.id); };
  const playNext = (v) => {
    if (!canPlayNext(v)) return false;
    if (current().tw) { // a stream is on: it goes up next in Home, exactly as a swipe there does (newest first; swiped
      // again, it moves back to the front). Home's tab shows it right away.
      removed.delete(v.id); played.delete(v.id);
      const P = parked(), i = P.findIndex((x) => x.id === v.id), it = i >= 0 ? P.splice(i, 1)[0] : { ...v, nx: 1 };
      P.unshift(it); if (P.length > 80) P.length = 80;
      saveSession(); schedulePanel();
      return true;
    }
    if (isNextUp(v)) return true; // already up next: nothing to do
    const i = state.queue.findIndex((x) => x.id === v.id);
    removed.delete(v.id); played.delete(v.id);
    // (nx: you asked for this one, so it plays even if a filter, a hidden creator or your Feed would leave it out)
    if (i >= 0) { moveItem(i, state.pos + 1); if (state.queue[state.pos + 1]) state.queue[state.pos + 1].nx = 1; saveSession(); schedulePanel(); return true; }
    const hist = idsOfHistory(), item = { ...v, nx: 1 };
    state.queue.splice(state.pos + 1, 0, item);
    fixHistory(hist);
    saveSession(); schedulePanel();
    pushUndo("live", () => { const k = state.queue.findIndex((x, n) => n > state.pos && x.id === v.id); if (k < 0) return; const h2 = idsOfHistory(); state.queue.splice(k, 1); fixHistory(h2); saveSession(); schedulePanel(); });
    return true;
  };
  // The playing video swiped to add: it goes back in line, after everything you've lined up (or right after the next one),
  // where you left it, and the next video plays.
  let requeuedAt = -1e9;
  const requeueCurrent = () => {
    const pos = state.pos, it = state.queue[pos];
    if (!it || it.tw || !state.queue[pos + 1]) return false;
    if (performance.now() - requeuedAt < 1500) return true; // (the tail of the same swipe: once is enough, the next one isn't passed over)
    requeuedAt = performance.now();
    if (state.t > 0 && state.lastEvt) saveResume(it.id, state.t, state.dur || 0);
    const hist = idsOfHistory();
    state.queue.splice(pos, 1);
    let t = pos;
    if (onFeed() && !state.stay) t = state.queue.length; // (your Feed: all of it is your queue)
    else { while (state.queue[t] && state.queue[t].nx) t++; if (t === pos) t = pos + 1; }
    const again = { ...it, nx: 1 }; delete again.w; delete again.bk;
    state.queue.splice(Math.min(t, state.queue.length), 0, again);
    fixHistory(hist); played.delete(it.id); removed.delete(it.id);
    state.lastEvt = ""; state.t = 0;
    goTo(pos, { pushHistory: false });
    saveSession(); schedulePanel();
    return true;
  };
  const isCurRow = (a) => !!(a && a.kind === "live" && current() && a.v && a.v.id === current().id);
  // A video you take off your Feed without having watched it goes back to the list it came from, where it was.
  const backToSource = (v) => {
    const src = v && v.src;
    if (!src || played.has(v.id)) return;
    removed.delete(v.id);
    const back = { ...v, f: 0 }; delete back.src; delete back.f;
    if (src.c === state.colId && !onFeed()) { // the channel that's playing: back into up next
      if (state.queue.some((x) => x.id === v.id)) return;
      const hist = idsOfHistory(); state.queue.splice(Math.max(state.pos + 1, Math.min(src.i, state.queue.length)), 0, back); fixHistory(hist); saveSession();
    } else {
      const e = browse.get(src.c);
      if (e && !e.items.some((x) => x.id === v.id)) e.items.splice(Math.min(src.i, e.items.length), 0, back);
    }
    schedulePanel();
  };
  // Simple lists (Feed while idle, the list you'll go back to, another channel's videos): take out, move, re-order.
  const listOps = (get, save, kind) => ({
    remove(id) {
      const arr = get(); const i = arr ? arr.findIndex((x) => x.id === id) : -1;
      if (i < 0) return;
      const [it] = arr.splice(i, 1);
      if (kind !== "idle") removed.add(id);
      save();
      pushUndo(kind === "idle" ? "idle" : kind === "base" ? "live" : "browse", () => {
        removed.delete(id);
        const a = get(); if (!a || a.some((x) => x.id === id)) return;
        a.splice(Math.min(i, a.length), 0, it); save();
      });
    },
    move(fromId, toId, after) {
      const arr = get(); if (!arr) return;
      const ids0 = arr.map((x) => x.id);
      const from = arr.findIndex((x) => x.id === fromId);
      if (from < 0) return;
      const [it] = arr.splice(from, 1);
      let to = toId == null ? 0 : arr.findIndex((x) => x.id === toId);
      if (to < 0) { arr.splice(from, 0, it); return; }
      if (after) to += 1;
      arr.splice(to, 0, it);
      save();
      pushUndo(kind === "idle" ? "idle" : kind === "base" ? "live" : "browse", () => {
        const a = get(); if (!a) return;
        const by = new Map(a.map((x) => [x.id, x])), known = new Set(ids0);
        const re = [...ids0.filter((id) => by.has(id)).map((id) => by.get(id)), ...a.filter((x) => !known.has(x.id))];
        a.splice(0, a.length, ...re); save();
      });
    },
  });
  const feedOps = listOps(() => feedStore, () => { writeFeed(); schedulePanel(); }, "idle");
  const baseOps = listOps(() => state.base, () => { saveSession(); schedulePanel(); }, "base");
  const browse = new Map(); // channel id -> { items, at, busy }
  const browseOps = (cid) => listOps(() => (browse.get(cid) || {}).items, () => schedulePanel(), "browse");
  const xOps = (xid) => listOps(() => ((state.xtabs || []).find((x) => x.id === xid) || {}).items, () => { saveSession(); schedulePanel(); }, "browse");

  // What a row can do, per list. Swipe one way (trash) takes it out; the other way (plus) adds it to your Feed —
  // or, in your Feed itself, moves it up to play next.
  const actionsFor = (kind, v, c) => {
    if (v.tw) { // Twitch: just a list to pick from. No swiping or removing; dragging sets your order.
      const a = actionsFor0(kind, v, c);
      return { ...a, canRm: () => false, canAdd: () => false, rm: () => {}, add: () => false, feedRow: () => false,
        open: v.off ? () => { state.twInfo = v; showPanel("info"); } : a.open, // offline: what they streamed before
        drop: (fromId, after) => { twitchReorder(fromId, v.id, after); a.drop(fromId, after); } };
    }
    return actionsFor0(kind, v, c);
  };
  const twitchReorder = (fromId, toId, after) => {
    const L = cfg.tv.twitch.logins.slice(), f = fromId.slice(3), t = toId.slice(3);
    if (!L.includes(f) || !L.includes(t) || f === t) return;
    L.splice(L.indexOf(f), 1); L.splice(L.indexOf(t) + (after ? 1 : 0), 0, f);
    cfg.tv.twitch.logins = L; cfg.tv.twitch.sort = "yours"; writeCfg();
  };
  const actionsFor0 = (kind, v, c) => {
    const idx = () => state.queue.findIndex((x) => x.id === v.id);
    if (kind === "live") return {
      feedRow: () => onFeed() && !state.stay,
      canRm: () => idx() >= 0 && idx() !== state.pos, // (what's playing stays: skip it with ] if you want the next one)
      canAdd: () => (idx() === state.pos && !v.tw ? !!state.queue[state.pos + 1] : onFeed() && !state.stay ? idx() > state.pos + 1 : !inFeed(v.id)),
      rm: () => {
        const it = state.queue[idx()], feed = onFeed() && !state.stay;
        if (idx() !== state.pos) { removeLive(v.id); if (feed) backToSource(it); return; }
        (async () => { await nextVideo(); if (state.queue[state.pos] && state.queue[state.pos].id === v.id) return schedulePanel(); removeLive(v.id); if (feed) backToSource(it); })(); // (nothing after it: it stays)
      },
      add: () => { if (idx() === state.pos) return requeueCurrent(); if (onFeed() && !state.stay) { const i = idx(); if (i <= state.pos + 1) return false; moveItem(i, state.pos + 1); return true; } return addToFeed(v, { c: state.colId, i: idx() }); },
      open: () => jumpTo(idx()),
      drop: (fromId, after) => { const f = state.queue.findIndex((x) => x.id === fromId), t = idx(); if (f >= 0 && t >= 0) moveItem(f, t + (after ? 1 : 0), dropSide); },
    };
    if (kind === "hist") return { // History: plus adds to your Feed (it stays here), the bin forgets it, a click plays it again
      keepOnAdd: true, feedRow: () => false,
      canRm: () => true, rm: () => forgetHistory(v.id),
      canAdd: () => !v.tw && !inFeed(v.id), add: () => addToFeed(v),
      open: () => { const i = ghist.list.map((e) => e.v.id).lastIndexOf(v.id); if (i >= 0 && i !== ghist.pos) historyGo(i); },
    };
    if (kind === "base") return {
      feedRow: () => onFeed(),
      canRm: () => true,
      canAdd: () => (onFeed() ? (state.base || [])[0] !== undefined && state.base[0].id !== v.id : !inFeed(v.id)),
      rm: () => { const it = (state.base || []).find((x) => x.id === v.id); baseOps.remove(v.id); if (onFeed()) backToSource(it); },
      add: () => (onFeed() ? (baseOps.move(v.id, null, false), true) : addToFeed(v)),
      open: () => playFromMain(v),
      drop: (fromId, after) => baseOps.move(fromId, v.id, after),
    };
    if (kind === "idle") return {
      feedRow: () => true,
      canRm: () => true,
      canAdd: () => feedStore.length > 0 && feedStore[0].id !== v.id,
      rm: () => { const it = feedStore.find((x) => x.id === v.id); feedOps.remove(v.id); backToSource(it); },
      add: () => (feedOps.move(v.id, null, false), true),
      open: () => playFeedFrom(v),
      drop: (fromId, after) => feedOps.move(fromId, v.id, after),
    };
    if (kind === "xbrowse") return { // a topic you explored earlier
      canRm: () => true,
      canAdd: () => !inFeed(v.id),
      rm: () => xOps(c.id).remove(v.id),
      add: () => addToFeed(v),
      open: () => activateExplore(c.id, v),
      drop: (fromId, after) => xOps(c.id).move(fromId, v.id, after),
    };
    if (kind === "creator") return { // the creator's own videos under Info: a click plays it right now (as next), swipes as anywhere
      canRm: () => true,
      canAdd: () => !inFeed(v.id),
      rm: () => { const L = cvState.list; if (L) L.items = L.items.filter((x) => x.id !== v.id); },
      add: () => addToFeed(v),
      open: () => { if (current() && current().id === v.id) return; if (!current().tw && playNext(v)) goTo(state.pos + 1); else playFromMain(v); },
    };
    return { // browse
      canRm: () => true,
      canAdd: () => !inFeed(v.id),
      rm: () => { if (unpark(v.id)) return; browseOps(c.id).remove(v.id); },
      add: () => addToFeed(v, { c: c.id, i: ((browse.get(c.id) || { items: [] }).items).findIndex((x) => x.id === v.id) }),
      open: () => stayInChannel(c, v),
      drop: (fromId, after) => {
        const e = browse.get(c.id), mm = state.mem[c.id], w0 = mm && mm.queue[mm.pos];
        if (e && w0 && fromId === w0.id) e.wasMoved = w0.id; // (the one you were on: from now where you put it)
        const P = state.park && parkChan() && parkChan().id === c.id ? state.park : null, pi = (id) => (P ? P.findIndex((x) => x.id === id) : -1);
        const f = pi(fromId), t = pi(v.id);
        if (P && (f >= 0 || t >= 0)) { // the queued ones are the top of the list: moving into them queues it, out of them un-queues it
          let it = f >= 0 ? P.splice(f, 1)[0] : null;
          if (!it) { const arr = e ? e.items : []; const k = arr.findIndex((x) => x.id === fromId); if (k < 0) return; it = { ...arr[k], nx: 1 }; arr.splice(k, 1); }
          const t2 = pi(v.id);
          if (t2 >= 0) P.splice(t2 + (after ? 1 : 0), 0, it);
          else { const arr = e ? e.items : null; if (!arr) return; const x = { ...it }; delete x.nx; const k = arr.findIndex((y) => y.id === v.id); arr.splice(k < 0 ? 0 : k + (after ? 1 : 0), 0, x); }
          saveSession(); schedulePanel(); return;
        }
        browseOps(c.id).move(fromId, v.id, after);
      },
    };
  };

  // ---- picking several videos: shift-click picks a range, Cmd/Ctrl-click one at a time; then explore them together,
  // add them all to your Feed, or remove them all (one Cmd+Z undoes it). Esc lets go.
  const sel = { ids: new Set(), anchor: null, tab: "" };
  const rowsInList = () => [...ui.pbody.querySelectorAll(":scope > .lbox > .list > .sw:not(.gone)")];
  const pick = (api, e) => {
    if (sel.tab !== state.panel) { sel.ids.clear(); sel.tab = state.panel; }
    const id = api.v.id;
    if (e.shiftKey && sel.anchor) {
      const ids = rowsInList().map((w) => w.dataset.id), a = ids.indexOf(sel.anchor), b = ids.indexOf(id);
      if (a >= 0 && b >= 0) for (let k = Math.min(a, b); k <= Math.max(a, b); k++) sel.ids.add(ids[k]);
    } else if (sel.ids.has(id)) sel.ids.delete(id);
    else sel.ids.add(id);
    sel.anchor = id;
    drawPicks();
  };
  const clearPicks = () => { if (!sel.ids.size) return false; sel.ids.clear(); sel.anchor = null; drawPicks(); return true; };
  const pickedApis = () => rowsInList().filter((w) => sel.ids.has(w.dataset.id)).map((w) => rowApi.get(w)).filter(Boolean);
  const drawPicks = () => {
    if (!ui) return;
    if (sel.tab !== state.panel) { sel.ids.clear(); sel.anchor = null; }
    for (const w of rowsInList()) w.classList.toggle("picked", sel.ids.has(w.dataset.id));
    const bar = ui.pickbar, n = sel.ids.size;
    bar.classList.toggle("on", n > 0);
    if (n) bar.querySelector(".pn").textContent = `${n} picked`;
  };
  const bulk = (what) => {
    const apis = pickedApis();
    if (!apis.length) return clearPicks();
    if (what === "explore") {
      const items = apis.map((a) => a.v), id = Math.random().toString(36).slice(2, 9);
      state.xtabs = [...(state.xtabs || []), { id, query: `Your pick (${items.length})`, by: "", pick: true, items }];
      clearPicks(); activateExplore(id, items[0]); return;
    }
    const n0 = undoStack.length;
    for (const a of apis) {
      if (what === "add" && isCurRow(a)) { if (a.canAdd()) a.add(); continue; }
      if (what === "add" && a.canAdd() && a.add() !== false && cfg.tv.swipeMove && !isFeedRow(a) && a.canRm()) { a.rm(); leave(a.wrap); }
      if (what === "rm" && a.canRm()) { a.rm(); leave(a.wrap); }
    }
    groupUndo(n0);
    if (what === "add") { state.bump = true; toast(`Added ${apis.length} to your ${nameOf(FEED_ID)}`); }
    clearPicks(); schedulePanel();
  };

  // ---- rows
  // Every row is its own sideways scroller with snap points (Swipe Lab's "Native snap"): [left action | video | right action],
  // resting on the video. The browser moves it with your fingers, knows when you let go and snaps it to an action or
  // back, so YTV never has to guess where a gesture starts or ends. Normally the plus is on the left and the trash on
  // the right; "Reverse swipe direction" swaps them.
  const rowApi = new WeakMap(); // .sw element -> what that row is and can do
  // Reordering: hold a row and move it. A copy follows the pointer every frame (pointer events, not the browser's
  // drag-and-drop, which only updates a few times a second), a line shows where it will land, and the list
  // scrolls smoothly when you hold it near the top or bottom.
  let dragging = false, dropSide; // dropSide: (sorting off) above or below the Watched bar, for the drop being made
  // the Watched bar: before it is the gap after the row above it; after it, the same gap but below the bar
  const barGap = (bar) => {
    let p = bar.previousElementSibling; while (p && !p.classList.contains("sw")) p = p.previousElementSibling;
    let n = bar.nextElementSibling; while (n && !n.classList.contains("sw")) n = n.nextElementSibling;
    const q = (r) => state.queue.findIndex((x) => x.id === r.dataset.id);
    return p ? q(p) + 1 : n ? q(n) : state.queue.length;
  };
  // Dragging the Watched bar while it's closed: it opens while you drag (so you see what's above it and where it lands),
  // and closes again once you let go, with the list kept still around where you dropped.
  let wPeek = false;
  let dragCancel = null; // (a drag going on: Esc calls this)
  const dragRow = (api, e, barEl, fromBar) => {
    if (e.button !== 0 || e.pointerType === "touch" || e.target.closest(".hb") || dragging) return;
    const w = barEl || api.wrap, x0 = e.clientX, y0 = e.clientY, z = (cfg ? cfg.tv.uiScale : 100) / 100;
    let on = false, ghost = null, lastY = y0, raf = 0, target = null, after = false, overEl = null;
    const frame = () => {
      raf = 0;
      if (!on || !ui) return;
      const b = ui.pbody.getBoundingClientRect(), edge = 56;
      let auto = 0;
      if (lastY < b.top + edge) auto = -Math.ceil((b.top + edge - lastY) * 0.35);
      else if (lastY > b.bottom - edge) auto = Math.ceil((lastY - (b.bottom - edge)) * 0.35);
      if (auto) ui.pbody.scrollTop += auto;
      ghost.style.transform = `translate3d(0, ${(lastY - y0) / z}px, 0) scale(1.02)`;
      const n = ui.root.getRootNode().elementFromPoint(x0, lastY), over = n && n.closest ? n.closest(".sw, .wbar") : null;
      clearMarks(); target = null; overEl = null;
      if (over && over !== w && over.parentNode === w.parentNode && !over.classList.contains("gone") && !(barEl && over.classList.contains("wbar"))) {
        const r = over.getBoundingClientRect(); after = lastY > r.top + r.height / 2;
        const isBar = over.classList.contains("wbar");
        target = isBar ? (api && api.drop ? { bar: true } : null) : rowApi.get(over);
        if (target) { overEl = over; (isBar ? over : over.querySelector(".item")).classList.add(after ? "drop-after" : "drop-before"); }
      }
      if (auto) raf = requestAnimationFrame(frame);
    };
    const move = (ev) => {
      lastY = ev.clientY;
      if (!on) {
        if (Math.abs(ev.clientY - y0) < 6 || Math.abs(ev.clientX - x0) > Math.abs(ev.clientY - y0)) return;
        on = dragging = true; ui.root.classList.add("dragging");
        const bar0 = (barEl || fromBar) && !ui.root.classList.contains("wopen") ? w.parentNode && w.parentNode.querySelector(":scope > .wbar") : null;
        if (bar0) { ui.pbody.style.overflowAnchor = "none"; const t0 = bar0.getBoundingClientRect().top; wPeek = true; ui.root.classList.add("wopen"); recenterRows("wfold"); ui.pbody.scrollTop += bar0.getBoundingClientRect().top - t0; }
        const r = w.getBoundingClientRect(), rr = ui.root.getBoundingClientRect();
        ghost = w.cloneNode(true); ghost.classList.add("dragghost"); ghost.classList.remove("enter", "gone");
        Object.assign(ghost.style, { left: (r.left - rr.left) / z + "px", top: (r.top - rr.top) / z + "px", width: r.width / z + "px" });
        ui.root.append(ghost); ghost.scrollLeft = w.scrollLeft;
        w.classList.add("dragslot");
        dragCancel = () => { target = null; up(); }; // (Esc: the drag is off, nothing moves, everything else stays open)
      }
      if (!raf) raf = requestAnimationFrame(frame);
    };
    const up = () => {
      window.removeEventListener("pointermove", move, true); window.removeEventListener("pointerup", up, true); window.removeEventListener("pointercancel", up, true);
      cancelAnimationFrame(raf); raf = 0; dragCancel = null;
      if (!on) return;
      dragging = false; if (ui) ui.root.classList.remove("dragging");
      const eat = (ev) => { ev.stopPropagation(); ev.preventDefault(); }; // the release isn't a click
      window.addEventListener("click", eat, true); setTimeout(() => window.removeEventListener("click", eat, true), 0);
      w.classList.remove("dragslot"); clearMarks();
      if (ghost) ghost.remove();
      const peeked = wPeek;
      try { dropNow(); } finally {
        if (peeked && ui) {
          if (panelRaf) { cancelAnimationFrame(panelRaf); panelRaf = 0; }
          try { renderPanel(false); } catch (err) { logErr("list", err); } // (still open: everything where you dropped it)
          const list = ui.pbody.querySelector(":scope > .lbox > .list"), id = !barEl && api && api.v.id;
          const anc = list && (id ? [...list.querySelectorAll(":scope > .sw:not(.gone)")].find((n) => n.dataset.id === id) : list.querySelector(":scope > .wbar"));
          const t1 = anc ? anc.getBoundingClientRect().top : 0;
          wPeek = false; drawWatched(); // closed again, as you had it, with that spot kept still
          if (anc && anc.isConnected) ui.pbody.scrollTop += anc.getBoundingClientRect().top - t1;
          ui.pbody.style.overflowAnchor = ""; // (the browser's own keeping-still is ours to do here)
        }
      }
    };
    const dropNow = () => {
      if (!target) return;
      const bar = w.parentNode && w.parentNode.querySelector(":scope > .wbar");
      dropSide = sortOff() && bar && !barEl ? (target.bar ? (after ? "below" : "above") : overEl.compareDocumentPosition(bar) & Node.DOCUMENT_POSITION_FOLLOWING ? "above" : "below") : undefined;
      try {
        if (barEl) moveBar(overEl, after);
        else if (target.bar) { const f = state.queue.findIndex((x) => x.id === api.v.id); if (f >= 0) moveItem(f, barGap(overEl), dropSide); }
        else if (target.drop) target.drop(api.v.id, after);
      } finally { dropSide = undefined; }
    };
    window.addEventListener("pointermove", move, true); window.addEventListener("pointerup", up, true); window.addEventListener("pointercancel", up, true);
  };
  const clearMarks = () => { if (ui) for (const r of ui.pbody.querySelectorAll(".drop-before,.drop-after")) r.classList.remove("drop-before", "drop-after"); };
  // sorting off: the Watched bar dragged to a new place: everything above it is watched (greyed, folds away), the rest isn't
  const moveBar = (over, after) => {
    const k = state.queue.findIndex((x) => x.id === over.dataset.id) + (after ? 1 : 0);
    if (k < 0) return;
    const back = wSnap();
    state.queue.forEach((x, j) => { if (j < k) x.w = 1; else delete x.w; });
    pushUndo("live", () => { back(); saveSession(); schedulePanel(); });
    saveSession(); schedulePanel();
  };
  const thr = () => (cfg ? cfg.tv.swipeThreshold : 100);
  // how far a row slides open: twice the threshold, so letting go past the threshold lands on the action
  // the panel changed width: rows keep resting on their video, nothing is rebuilt (so nothing slides in again)
  const refitRows = () => {
    if (!ui) return;
    const list = ui.pbody.querySelector(":scope > .lbox > .list"); if (!list) return;
    const R = restWidth(); list.style.setProperty("--R", R + "px");
    for (const n of list.children) if (!n.classList.contains("gone") && !busyRows.has(n)) { n._R = R; n.scrollLeft = R; }
  };
  let pbodyW = 0; // the list's width, kept up to date by a ResizeObserver
  const restWidth = () => Math.round(Math.min(Math.max(thr() * 2, 80), Math.max(120, (pbodyW || (ui && (pbodyW = ui.pbody.clientWidth)) || 400) * 0.62)));
  const flipped = () => !!(cfg && cfg.tv.swipeFlip);
  const makeRow = (v, kind, c) => {
    const wrap = el("div", "sw" + (v.tw ? " still" : "") + (v.off ? " twoff" : "")); wrap.dataset.id = v.id;
    wrap._flip = flipped();
    const leftAdd = !wrap._flip;
    const track = el("div", "track");
    const la = el("div", "act left " + (leftAdd ? "add" : "rm")), ra = el("div", "act right " + (leftAdd ? "rm" : "add"));
    la.append(icon(leftAdd ? "plus" : "trash-2")); ra.append(icon(leftAdd ? "trash-2" : "plus"));
    const row = el("div", "item" + (v.tw ? " twrow" : ""));
    row.setAttribute("role", "button"); row.tabIndex = 0;
    const it = el("div", "it"), ic = el("div", "ic"), txt = el("div", "txt");
    fillLine(it, v, 1); fillLine(ic, v, 2);
    txt.append(it, ic);
    const chan = kind === "browse" ? c : currentCol();
    const api = { v, kind, c, wrap, row, it, ic, ...actionsFor(kind, v, c) };
    row.append(thumbOf(v, v.tw ? (v.off ? {} : { info: () => { state.twInfo = api.v; showPanel("info"); } }) : { explore: () => openExplore(api.v), wl: !(chan && chan.watchLater) }), txt);
    if (v.tw) { const base = api.canAdd; api.canAdd = () => false; void base; } // live streams don't go on your Feed
    track.append(la, row, ra);
    wrap.append(track);
    rowApi.set(wrap, api);
    row.addEventListener("click", (e) => {
      if (e.target.closest(".hb")) return;
      if (e.target.closest(".cbit") && !api.v.tw && kind !== "creator") { e.stopPropagation(); return openCreatorPage(api.v); } // the creator's name: their page
      if (e.shiftKey || e.metaKey || e.ctrlKey || sel.ids.size) return pick(api, e); // picking several
      api.open();
      if (kind !== "creator" && isListTab(state.panel) && ui && ui.root.classList.contains("show-panel")) showPanel(""); // (picked: the list makes way for it)
    });
    row.addEventListener("keydown", (e) => {
      if (e.key === "Enter") api.open();
      else if ((e.key === "Delete" || e.key === "Backspace") && api.canRm()) { e.preventDefault(); e.stopPropagation(); fire(api, "rm"); }
    });
    if (api.drop) row.addEventListener("pointerdown", (e) => dragRow(api, e));
    if (v.tw && !v.off) { let wt = 0; row.addEventListener("mouseenter", () => { clearTimeout(wt); wt = setTimeout(() => warmTwitch(api.v), 250); }); row.addEventListener("mouseleave", () => clearTimeout(wt)); } // point at it: it starts loading
    return api;
  };
  // A Twitch row kept on screen: the newest preview picture (swapped in once it has loaded, so it never blinks) and
  // how many are watching, every time Twitch is asked again (every 90 seconds)
  const twFreshen = (row, v) => {
    const img = row.querySelector(".thumb > img"); if (!img) return;
    if (v.thumb && img.getAttribute("src") !== v.thumb && img.dataset.next !== v.thumb && /^https:\/\/static-cdn\.jtvnw\.net\//.test(v.thumb)) {
      img.dataset.next = v.thumb; const pre = new Image();
      pre.onload = () => { if (img.dataset.next === v.thumb) { img.src = v.thumb; delete img.dataset.next; } };
      pre.src = v.thumb;
    }
    const tv0 = row.querySelector(".thumb > .twv");
    if (tv0 && v.viewers) { const t = Intl.NumberFormat(undefined, { notation: "compact" }).format(v.viewers); if (tv0.lastChild && tv0.lastChild.textContent !== t) { tv0.lastChild.textContent = t; tv0.title = `${v.viewers.toLocaleString()} watching`; } }
  };
  // What's playing shows it: small moving bars on its picture, and its red line follows the video.
  const setEq = (box) => { const q = box && box.querySelector(":scope > .eq"); if (q) q.remove(); }; // (the playing bars are gone)
  const liveProgress = (v, pct) => {
    if (!ui || !v || !(pct > 0)) return;
    const th = ui.pbody.querySelector(".item.cur .thumb");
    if (th && th.closest(".sw") && th.closest(".sw").dataset.id === v.id) { let b = th.querySelector(".pg"); if (!b) { b = el("div", "pg"); th.append(el("div", "pgt"), b); } b.style.width = `${Math.max(3, Math.min(100, pct))}%`; }
    const t = gridShown() ? grid.tiles.get(v.id) : null, sl = t && t.classList.contains("vnow") ? t.querySelector(".vgs") : null;
    if (sl) { let b = sl.querySelector(".vgpg"); if (!b) { b = el("span", "vgpg"); sl.append(b); } b.style.width = `${Math.min(100, pct)}%`; }
  };
  // The last 10 seconds: a small card with what comes next.
  const upNext = (left, dur) => {
    if (!ui) return;
    const nv = dur >= 60 && left <= 10 && left > 0 ? state.queue[nextIndex()] : null;
    if (!nv || nv.tw) { if (ui.upn) ui.upn.classList.remove("on"); return; }
    if (!ui.upn) { const u = el("div", "upn"), tx = el("div", "utx"); tx.append(el("span", "ul", "Up next"), el("span", "ut")); u.append(el("div", "uth"), tx); ui.root.append(u); ui.upn = u; }
    if (ui.upn.dataset.id !== nv.id) { ui.upn.dataset.id = nv.id; ui.upn.querySelector(".ut").textContent = nv.title || ""; ui.upn.querySelector(".uth").style.backgroundImage = ID_RE.test(nv.id) ? `url(https://i.ytimg.com/vi/${nv.id}/mqdefault.jpg)` : ""; }
    ui.upn.classList.add("on");
  };
  // A key you press shows on its button, briefly.
  const echoKey = (e) => {
    if (!ui || !cfg || !cfg.tv.keysOn || e.shiftKey || !motionOn()) return;
    const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    const b = k === keyOf("info") || k === keyOf("comments") ? null : k === keyOf("grid") ? ui.root._vgB : k === keyOf("settings") ? ui.root.querySelector(".moreb") : null;
    if (!b || !b.animate) return;
    const acc = getComputedStyle(ui.root).getPropertyValue("--acc").trim() || "#f22a2a";
    try { b.animate([{ transform: "scale(1)" }, { transform: "scale(1.18)", backgroundColor: acc, offset: 0.35 }, { transform: "scale(1)" }], { duration: 260, easing: "ease-out" }); } catch {}
  };
  const updateRow = (api) => {
    const { row, v, kind } = api;
    const i = kind === "live" ? (qIdx ? (qIdx.has(v.id) ? qIdx.get(v.id) : -1) : state.queue.findIndex((x) => x.id === v.id)) : -1;
    const cur = kind === "live" ? i === state.pos : kind === "hist" && !!current() && current().id === v.id;
    row.classList.toggle("cur", cur);
    api.wrap.classList.toggle("curw", cur);
    if (v.tw) twFreshen(row, v);
    row.classList.toggle("done", kind === "live" && !cur && !v.tw && (sortOff() ? !!v.w : i < state.pos || played.has(v.id))); // everything above what's playing is behind you (sorting off: what's above the Watched bar)
    setLines(api);
  };
  // Make `list` show `items` (in order), reusing the rows already there. Rows that move glide to their new place.
  let qIdx = null; // id → place in the playing list, only while a list is being redrawn
  let flipping = false;
  const reconcile = (list, items, kind, c, animate) => {
    if (kind === "live") { qIdx = new Map(); state.queue.forEach((x, k) => { if (x && !qIdx.has(x.id)) qIdx.set(x.id, k); }); }
    try { return reconcile0(list, items, kind, c, animate); } finally { qIdx = null; }
  };
  const reconcile0 = (list, items, kind, c, animate) => {
    const old = new Map();
    for (const n of list.children) if (!n.classList.contains("gone") && n.classList.contains("sw")) old.set(n.dataset.id, n); // (rows only: the Watched bar stays)
    const glide = animate && motionOn() && !flipping; // (inside a whole-list glide: that one does it)
    const before = glide ? new Map([...old].map(([id, n]) => [id, n.getBoundingClientRect().top])) : null;
    const want = [], names = [], fresh = [], seenIds = new Set();
    let k = 0;
    for (const v of items) {
      if (!v || seenIds.has(v.id)) continue;
      seenIds.add(v.id);
      let n = old.get(v.id), api = n && rowApi.get(n);
      if (api && api.kind === kind && api.wrap._flip === flipped() && (kind !== "browse" || (api.c && c && api.c.id === c.id))) { old.delete(v.id); api.v = v; }
      else {
        api = makeRow(v, kind, c); n = api.wrap; fresh.push(n); names.push([v, api]);
        if (motionOn() && !state.quiet) {
          n.classList.add("enter"); n.style.animationDelay = animate ? "0ms" : `${Math.min(k, 12) * 18}ms`;
          const done = (e) => { if (e.target === n) { n.classList.remove("enter"); n.style.animationDelay = ""; n.removeEventListener("animationend", done); } };
          n.addEventListener("animationend", done);
        }
      }
      updateRow(api);
      want.push(n);
      k++;
    }
    for (const n of old.values()) n.remove();
    let cursor = list.firstChild;
    const moved = [];
    for (const n of want) {
      while (cursor && cursor !== n && (cursor.classList.contains("gone") || !cursor.classList.contains("sw"))) cursor = cursor.nextSibling;
      if (cursor === n) { cursor = n.nextSibling; continue; }
      if (n.isConnected) moved.push(n);
      list.insertBefore(n, cursor);
    }
    const R = restWidth();
    list.style.setProperty("--R", R + "px");
    for (const n of fresh) { n._R = R; n.scrollLeft = R; }
    for (const n of moved) { n.scrollLeft = n._R; n._user = 0; } // moving an element resets its scroll: put it back on the video
    if (fresh.length) requestAnimationFrame(() => { for (const n of fresh) if (!n._user && n.isConnected && !busyRows.has(n) && Math.abs(n.scrollLeft - n._R) > 1) n.scrollLeft = n._R; });
    if (before) for (const n of want) {
      const top0 = before.get(n.dataset.id);
      if (top0 === undefined) continue;
      const dy = top0 - n.getBoundingClientRect().top;
      if (Math.abs(dy) < 1) continue;
      n.style.transition = "none"; n.style.transform = `translateY(${dy}px)`;
      requestAnimationFrame(() => { n.style.transition = "transform .28s cubic-bezier(.4,0,.2,1)"; n.style.transform = ""; });
      setTimeout(() => { n.style.transition = ""; }, 320);
    }
    if (names.length) fillNames(names);
    return want.length;
  };
  // Rows taken out stay behind, invisible and zero-height, until the pointer moves: the browser keeps sending a
  // trackpad gesture to the element it started on, so the next swipe still lands even if you don't move the mouse.
  const gcGhosts = () => { if (ui) for (const n of ui.pbody.querySelectorAll(".sw.gone")) if (!n._busy) n.remove(); };

  // ---- drawing a tab
  const EMPTY = {
    hist: ["Nothing watched yet", "Everything you watch shows up here, across channels and Twitch."],
    cont: ["Nothing half-watched", "YouTube videos you start and don’t finish show up here, also ones from YouTube itself."],
    idle: ["Your Feed is empty", "Swipe a video in any channel to add it here."],
    live: ["Nothing here yet", "Press ↻ (top right) to look for videos."],
    base: ["Nothing to go back to yet", ""],
    browse: ["Nothing on this channel right now", "Press ↻ (top right) to try again."],
    xbrowse: ["Nothing left in this topic", ""],
  };
  const canPull = (kind) => !!kind && kind !== "idle" && kind !== "xbrowse" && kind !== "hist" && kind !== "cont" && !(onFeed() && (kind === "base" || (kind === "live" && !state.stay)));
  const skeleton = () => { const box = el("div", "skel"); for (let i = 0; i < 7; i++) { const r = el("div", "srow"); r.append(el("div", "sth"), el("div", "stx")); r.style.animationDelay = `${i * 60}ms`; box.append(r); } return box; };
  // What a tab's list shows, in order: everything the list itself would show (also used by the ∨ grid)
  const listItems = (tab) => {
    const kind = tabKind(tab);
    if (!kind) return null;
    const x = kind === "xbrowse" ? xtabOf(tab) : null;
    const c = x || (tab === "explore" ? currentCol() : tab === HIST_TAB ? null : chanById(tab.slice(4)));
    let items = [], wasId = "", wasV = null; // (wasV: the video you were watching on this channel when you left it)
    if (kind === "live") orderQueue();
    if (kind === "live") items = sortOff() ? state.queue.slice() : state.queue.filter((v, i) => i <= state.pos || v.f || v.bk || v.keep || !played.has(v.id)); // up next never shows what you've already watched (sorting off: it's all there)
    else if (kind === "base") items = state.base || [];
    else if (kind === "idle") items = feedStore;
    else if (kind === "xbrowse") items = x.items;
    else if (kind === "hist") items = histItems();
    else {
      let e = browse.get(c.id);
      const m = state.mem[c.id];
      if (!e && m && m.queue.length && !m.stale) { e = { items: m.queue.slice(m.pos), at: Date.now(), busy: null }; browse.set(c.id, e); } // the list you left, as you left it
      if (!e) loadBrowse(c, "open").then(() => (state.panel === tab || (ui && ui.vgrid && !ui.vgrid.hidden && grid.tab === tab)) && schedulePanel()); // (the list panel, or the ∨ menu, showing it)
      e = browse.get(c.id);
      items = e ? e.items : [];
      // (read from what the channel remembers, so it holds however this tab's list was loaded)
      if (m && m.stale) { const mine = m.queue.slice(m.pos + 1).filter((x) => x && (x.nx || x.bk) && !x.tw); if (mine.length) { const ids = new Set(mine.map((x) => x.id)); items = [...mine, ...items.filter((x) => !ids.has(x.id))]; } } // (a fresh list after a while away: what you lined up there stays on top)
      const w0 = m && m.queue[m.pos]; if (w0 && !w0.tw && ID_RE.test(w0.id) && !(e && e.wasMoved === w0.id)) { wasId = w0.id; wasV = items.find((v) => v.id === wasId) || w0; }
      if ((!e || e.busy) && !items.length) return { kind, c, x, items: [], fTotal: 0, fOn: false, loading: true };
    }
    const own = kind === "hist"; // (History shows everything it holds)
    if (kind !== "idle" && kind !== "xbrowse" && !own) items = items.filter((v, i) => (kind === "live" && i <= state.pos) || v.f || v.nx || !isBlocked(c || currentCol() || {}, v));
    const feedTab = tab === FEED_TAB || (kind === "live" && onFeed());
    if (!feedTab && kind !== "idle" && !own) items = items.filter((v, i) => (kind === "live" && i <= state.pos) || v.nx || !inFeed(v.id)); // on your Feed: in no other list
    // what this channel wouldn't play any more (seen since the list loaded, a creator you hid, music…) isn't shown
    // either, so the list is what will really play
    const ucol = kind === "live" || kind === "base" ? currentCol() : kind === "browse" ? c : null;
    if (ucol && !ucol.twitch && !(sortOff() && kind === "live")) {
      const cur = current(), curAt0 = kind === "live" && cur ? items.findIndex((v) => v.id === cur.id) : -1;
      items = items.filter((v, i) => i <= curAt0 || v.f || v.nx || v.bk || v.keep || usable(ucol, v));
    }
    // the filter (funnel above the list): what's playing and what you watched above it always stay
    const fOn = filterLive() && kind !== "idle" && kind !== "hist" && !feedTab && !(c && c.twitch);
    const fTotal = items.length;
    if (fOn) {
      if (flt().subbed !== "any") loadSubs();
      const cur = current(), curAt = kind === "live" && cur ? items.findIndex((v) => v.id === cur.id) : -1;
      items = items.filter((v, i) => i <= curAt || v.nx || passFilter(v));
    }
    // the order you picked: for the playing list it's already the queue's own order (see orderQueue); other tabs are
    // sorted here (what's playing and above it stay put)
    if (fOn && orderOn()) {
      if (kind !== "live") items = ordered(items);
    }
    // what you put up next while a stream is on waits at the top of Home's tab
    if (kind === "browse" && c && state.park && state.park.length && parkChan() && c.id === parkChan().id) { const ids = new Set(state.park.map((x) => x.id)); items = [...state.park, ...items.filter((v) => !ids.has(v.id))]; }
    // the video you were watching when you clicked something in another tab stays at the top of its tab (watched or not),
    // so going back to it is one click
    if (wasV) items = [wasV, ...items.filter((v) => v.id !== wasV.id)]; // (first, also when sorting would put a watched one last; until you drag it elsewhere)
    { const seen = new Set(); items = items.filter((v) => v && !seen.has(v.id) && seen.add(v.id)); } // (each video or stream once, in every list)
    return { kind, c, x, items, fTotal, fOn, feedTab, loading: false };
  };
  const drawList = (tab, fresh) => {
    const kind = tabKind(tab);
    if (!kind) return;
    const x = kind === "xbrowse" ? xtabOf(tab) : null;
    const c = x || (tab === "explore" ? currentCol() : tab === HIST_TAB ? null : chanById(tab.slice(4)));
    let box = ui.pbody.querySelector(":scope > .lbox");
    if (fresh || !box || box.dataset.tab !== tab || box.dataset.kind !== kind) {
      box = el("div", "lbox"); box.dataset.tab = tab; box.dataset.kind = kind;
      const list = el("div", "list"), empty = el("div", "empty"), hint = el("p", "hintline", "");
      empty.hidden = true; hint.hidden = true;
      const more = el("button", "more"); more.type = "button"; more.hidden = true; more.append(icon("chevron"), el("span", null, "Load more"));
      more.addEventListener("click", () => loadMoreClick(more));
      const endl = el("p", "endline"); endl.hidden = true;
      box.append(hint, list, empty, more, endl);
      ui.pbody.replaceChildren(box);
      fresh = true;
    }
    const list = box.querySelector(".list"), empty = box.querySelector(".empty"), hint = box.querySelector(".hintline");
    const L = listItems(tab);
    if (L.loading) { empty.hidden = false; empty.replaceChildren(skeleton()); list.replaceChildren(); if (fresh) ui.pbody.scrollTop = 0; return; }
    let items = L.items; const { fTotal, fOn } = L;
    if (!(c && c.twitch)) notePartial(items);
    state.fShown = { tab, shown: items.length, total: fTotal };
    hint.hidden = kind !== "base" && kind !== "xbrowse";

    if (kind === "base") hint.textContent = `What’s next on ${c ? c.name : "the channel"}. Pick one to close the topic and play it.`;
    if (kind === "xbrowse") hint.textContent = `Pick a video to carry on exploring “${x.query}” from there.`;
    // a search's channels: on top, click one for its page (Info: their Latest and Popular videos)
    { let xc = box.querySelector(":scope > .xchans"); const chs = kind === "xbrowse" && x.chans ? x.chans : [];
      if (!chs.length) { if (xc) xc.remove(); }
      else if (!xc || xc._for !== x.id) { if (xc) xc.remove(); xc = el("div", "xchans"); xc._for = x.id; xc.append(...chs.map(chanChip)); box.insertBefore(xc, list); } }
    // A long list opens at once: the rows you'll see first are made now, the rest a moment later in the background
    let n;
    if (fresh && items.length > 70) {
      const curAt = kind === "live" ? items.findIndex((v) => current() && v.id === current().id) : -1;
      const key0 = tab + "|" + kind + (kind === "live" && !sortOff() ? "|" + ((current() || {}).id || "") : "");
      const m0 = scrollMem.get(key0), aAt = m0 && m0.id ? items.findIndex((v) => v.id === m0.id) : -1;
      const memAt = m0 != null ? Math.max(aAt, Math.ceil(memTop(m0) / 60)) : 0; // (rows are at least ~60px tall)
      const first = Math.min(items.length, Math.max(50, curAt + 30, memAt + 30));
      n = reconcile(list, items.slice(0, first), kind, c, false);
      if (first < items.length) appendLater(box, list, items.slice(first), kind, c);
      n = items.length;
    } else n = reconcile(list, items, kind, c, !fresh);
    empty.hidden = n > 0;
    const wlEnd = !!(c && c.watchLater && kind !== "xbrowse" && !(tab === "explore" && state.stay));
    const canMore = !((!n && !(fOn && fTotal)) || !canPull(kind) || !!(c && (c.twitch || c.cont)) || wlEnd);
    box.dataset.more = canMore ? "1" : ""; // (more can load here: by pulling past the end, or with the button)
    box.querySelector(".more").hidden = !canMore || !!pullK("list"); // (pulling past the end does it: no button too)
    const endl = box.querySelector(".endline"); endl.hidden = !(wlEnd && (n || fTotal)); if (wlEnd && (n || fTotal)) endl.textContent = `End of your ${c.name} · ${fTotal} video${fTotal === 1 ? "" : "s"}${fOn && n !== fTotal ? ` (${n} match your filters)` : ""}`;
    if (fresh && canMore) setTimeout(() => { if (ui && ui.pbody.scrollHeight <= ui.pbody.clientHeight + 40) autoMore(true); }, 400); // too short to scroll: fill it up
    // Twitch: who's offline folds away under one line (open or closed, as you left it)
    // what you already watched on this channel sits folded away right above what's playing, under one "Watched" bar
    // (open or closed, as you left it)
    const curAtW = kind === "live" && !(c && c.twitch) && current() ? items.findIndex((v) => v.id === current().id) : -1;
    const wIds = new Set(!cfg.tv.watchedFold || kind !== "live" ? [] : sortOff() ? items.filter((v) => v.w && !(current() && v.id === current().id)).map((v) => v.id) // (sorting off: what the bar held, where it is)
      : curAtW > 0 ? items.slice(0, curAtW).map((v) => v.id) : []); // (off in settings: they stay in view, greyed)
    const unfolded = []; // (out of the Watched fold just now: back in view, and back on the video)
    for (const w of list.children) if (w.classList.contains("sw")) { const was = w.classList.contains("wfold"); if (w.classList.toggle("wfold", wIds.has(w.dataset.id)) !== was && was) unfolded.push(w); }
    let wb = box._wbar;
    // the bar is always there on a YouTube playing list (also with nothing watched yet: then at the very top)
    if (cfg.tv.watchedFold && kind === "live" && !(c && c.twitch) && (sortOff() || curAtW >= 0)) {
      if (!wb) {
        wb = box._wbar = el("button", "wbar"); wb.type = "button"; wb.addEventListener("click", () => foldToggle("ytv:wopen", "wfold", drawWatched));
        // drag it: sorting off, it moves on its own (what's above it is watched); sorting on, it's stuck to what's playing
        wb.addEventListener("pointerdown", (e) => {
          if (sortOff()) return dragRow(null, e, wb);
          const cw = wb.parentNode && wb.parentNode.querySelector(":scope > .sw.curw"), a = cw && rowApi.get(cw);
          if (a && a.drop) dragRow(a, e, null, true);
        });
      }
      wb.dataset.n = wIds.size;
      // right under the last watched one (with sorting on, that's right above what's playing)
      const rowsNow = [...list.children].filter((n) => n.classList.contains("sw") && !n.classList.contains("gone"));
      let last = null;
      if (sortOff()) { const wset = new Set(items.filter((v) => v.w).map((v) => v.id)); for (const r of rowsNow) if (wset.has(r.dataset.id)) last = r; }
      else for (const r of rowsNow) { if (r.classList.contains("curw")) break; last = r; }
      const want = last ? last.nextSibling : list.firstChild;
      if (want !== wb && !(last ? wb.previousSibling === last && wb.parentNode === list : list.firstChild === wb)) list.insertBefore(wb, want);
      drawWatched();
    } else if (wb) wb.remove();
    for (const w of unfolded) if (w._R != null && !busyRows.has(w) && w.offsetParent && Math.abs(w.scrollLeft - w._R) > 1) { w.scrollLeft = w._R; w._user = 0; w._side = 0; }
    const offN = c && c.twitch ? items.filter((v) => v.off).length : 0;
    let ob = box.querySelector(".twoffbar");
    if (offN) {
      if (!ob) {
        ob = el("button", "twoffbar"); ob.type = "button";
        ob.addEventListener("click", () => foldToggle("ytv:twoff", "twoff", drawOff));
      }
      const firstOff = list.querySelector(":scope > .sw.twoff");
      if (firstOff && ob.nextSibling !== firstOff) list.insertBefore(ob, firstOff); else if (!firstOff && ob.parentNode !== list) list.append(ob);
      ob.hidden = false; ob.dataset.n = offN;
      drawOff();
    } else if (ob) ob.hidden = true;
    if (!n && fOn && fTotal) empty.replaceChildren(el("b", null, "Nothing here matches your filters"), document.createTextNode(`${fTotal} video${fTotal === 1 ? "" : "s"} hidden. Loosen the filter (the funnel above), or load more.`));
    else if (!n) { const [b, t] = EMPTY[kind] || EMPTY.browse; empty.replaceChildren(el("b", null, b), document.createTextNode(t)); }
    if (!fresh && kind === "live" && box.dataset.key) { // sorting switched while you look: carry on remembering under the right name
      const kp = sortOff(), k2 = tab + "|" + kind + (!kp ? "|" + ((current() || {}).id || "") : "");
      if (kp) box.dataset.anchor = "1"; else delete box.dataset.anchor;
      if (k2 !== box.dataset.key) { box.dataset.key = k2; markStuck(); }
    }
    if (fresh) {
      // each tab remembers where you were; the first time, what's playing sits at the very top (what you
      // already watched is just above it, out of view: scroll up to see it)
      // (sorting off: the list stays where you scrolled it, whatever plays)
      const keepPlace = kind === "live" && sortOff();
      const key = tab + "|" + kind + (kind === "live" && !keepPlace ? "|" + ((current() || {}).id || "") : ""); // once something else plays, it's shown at the top again
      ui.pbody.scrollTop = 0;
      if (keepPlace) box.dataset.anchor = "1"; else delete box.dataset.anchor;
      const m = scrollMem.get(key), an = m && m.id ? [...list.children].find((r) => r.dataset.id === m.id && r.offsetHeight) : null;
      if (an) ui.pbody.scrollTop = an.offsetTop + m.d;
      else if (m != null) ui.pbody.scrollTop = memTop(m);
      else if (!keepPlace) { const cur = list.querySelector(".sw.curw:not(.still)"), wbar = list.querySelector(":scope > .wbar"); if (cur) ui.pbody.scrollTop = (wbar || cur).offsetTop; } // Twitch starts at the top
      box.dataset.key = key;
      // the rows come in one after another from the top of what you see (not from the top of the list: the list of
      // what's playing opens scrolled down to it, and its rows would otherwise all come in at once)
      const top = ui.pbody.scrollTop, bottom = top + ui.pbody.clientHeight; let j = 0;
      for (const r of list.children) {
        if (!r.classList.contains("enter")) continue;
        const y = r.offsetTop, h = r.offsetHeight;
        r.style.animationDelay = y + h <= top || y >= bottom ? "0ms" : `${Math.min(j++, 12) * 18}ms`;
      }
    }
    markStuck();
    requestAnimationFrame(markStuck); // once the rows have their final size
    drawPicks();
    updateFilterUi();
  };
  // open or close a folded group (Watched, Offline): its rows fade and slide a touch, quickly, instead of popping
  // Something in the list changes size or place: everything you can see glides from where it was to where it is now.
  const flipList = (change, ms = 300) => {
    const list = ui && ui.pbody.querySelector(":scope > .lbox > .list");
    if (!list || !motionOn()) { change(); return; }
    const pr = ui.pbody.getBoundingClientRect(), z = (cfg ? cfg.tv.uiScale : 100) / 100;
    const seen = (r) => r.height > 0 && r.bottom > pr.top - 40 && r.top < pr.bottom + 40;
    const before = new Map();
    for (const n of list.children) { if (n.classList.contains("gone")) continue; const r = n.getBoundingClientRect(); if (seen(r)) before.set(n, r.top); }
    change();
    for (const n of list.children) {
      if (n.classList.contains("gone")) continue;
      const r = n.getBoundingClientRect(); if (!seen(r)) continue;
      const y0 = before.get(n);
      if (y0 === undefined) { if (n.classList.contains("enter")) continue; n.animate([{ opacity: 0, transform: "translateY(-8px)" }, { opacity: 1, transform: "none" }], { duration: ms, easing: "cubic-bezier(.2,.8,.2,1)" }); continue; } // (just appeared: fades in)
      const dy = (y0 - r.top) / z;
      if (Math.abs(dy) > 0.5) n.animate([{ transform: `translateY(${dy}px)` }, { transform: "none" }], { duration: ms, easing: "cubic-bezier(.2,.8,.2,1)" });
    }
  };
  const foldToggle = (key, rowCls, draw) => {
    const open = !lsGet(key, false);
    if (open || !motionOn() || !ui) { flipList(() => { lsSet(key, open); draw(); }); return; }
    const rows = [...ui.pbody.querySelectorAll(".sw." + rowCls)].filter((r) => r.offsetHeight);
    let left = rows.length;
    if (!left) { flipList(() => { lsSet(key, false); draw(); }); return; }
    const done = () => { if (--left > 0) return; flipList(() => { lsSet(key, false); draw(); }); };
    for (const r of rows) r.animate([{ opacity: 1, transform: "none" }, { opacity: 0, transform: "translateY(-6px)" }], { duration: 140, easing: "ease-in", fill: "forwards" }).onfinish = () => { done(); r.getAnimations().forEach((a) => a.cancel()); };
  };
  // Watched: closed, and opened by pulling down at the very top of the list: the same pull as "more" at the end (it
  // resists, shows how far you are, and slides back if you let go early). See watchedEng further down.
  const watchedCan = () => {
    if (!ui || !cfg || !cfg.tv.watchedFold || !isListTab(state.panel) || ui.root.classList.contains("wopen") || dragging) return null;
    const list = ui.pbody.querySelector(":scope > .lbox > .list"), bar = list && list.querySelector(":scope > .wbar");
    return bar && list.querySelector(":scope > .sw.wfold") ? { list, bar } : null;
  };
  const watchedShut = () => { // scrolled down past it: it folds away again, with nothing on screen moving
    if (!ui || !ui.root.classList.contains("wopen") || wPeek || dragging || !lsGet("ytv:wopen", false)) return;
    const bar = ui.pbody.querySelector(":scope > .lbox > .list > .wbar"); if (!bar) return;
    if (ui.pbody.scrollTop < bar.offsetTop + bar.offsetHeight) return;
    ui.pbody.style.overflowAnchor = "none";
    const t0 = bar.getBoundingClientRect().top;
    lsSet("ytv:wopen", false); drawWatched();
    ui.pbody.scrollTop += bar.getBoundingClientRect().top - t0;
    ui.pbody.style.overflowAnchor = "";
  };
  // A folded row is out of the layout, and the browser forgets how far it was scrolled sideways: shown again, it would
  // rest on its swipe action (the bin or the plus) instead of the video. Put those back on the video.
  const recenterRows = (cls) => {
    if (!ui) return;
    const fix = () => { if (ui) for (const w of ui.pbody.querySelectorAll(".lbox > .list > .sw" + (cls ? "." + cls : "") + ":not(.gone)")) if (w._R != null && !busyRows.has(w) && !userSwiped(w) && w.offsetParent && Math.abs(w.scrollLeft - w._R) > 1) { w.scrollLeft = w._R; w._side = 0; w.classList.remove("armed", "no", "toadd", "nextup"); w.style.setProperty("--p", "0"); } };
    fix(); requestAnimationFrame(fix); // (and once more after the browser has laid them out and snapped them)
  };
  const drawWatched = () => {
    if (!ui) return;
    const open = !!lsGet("ytv:wopen", false), wb = ui.pbody.querySelector(".wbar");
    ui.root.classList.toggle("wopen", open || wPeek);
    recenterRows(""); // (every row in view rests on its video, whatever happened while it was folded away)
    if (wb) { if (!wb.firstChild) wb.append(icon("chevron"), el("span", null, "Watched")); wb.classList.toggle("open", open); wb.title = open ? "Fold away what you watched" : "Show what you watched on this channel"; }
    markStuck();
  };
  const drawOff = () => {
    if (!ui) return;
    const open = !!lsGet("ytv:twoff", false), ob = ui.pbody.querySelector(".twoffbar");
    ui.root.classList.toggle("twoff-open", open);
    if (open) recenterRows("twoff");
    if (ob) { if (!ob.firstChild) ob.append(icon("chevron"), el("span", null, "Offline"), el("i")); ob.lastChild.textContent = ob.dataset.n || ""; ob.title = open ? "Fold away who’s offline" : "Show who’s offline"; ob.classList.toggle("open", open); }
  };
  const appendLater = (box, list, rest, kind, c) => {
    const R = restWidth();
    const step = () => {
      if (!ui || !box.isConnected || !rest.length) return;
      const frag = document.createDocumentFragment(), names = [], made = [];
      const have = new Set([...list.children].map((x) => x.dataset.id));
      if (kind === "live") { qIdx = new Map(); state.queue.forEach((x, k) => { if (x && !qIdx.has(x.id)) qIdx.set(x.id, k); }); }
      try {
        for (const v of rest.splice(0, 40)) { // (small batches: the page stays smooth while a long list fills in)
          if (!v || have.has(v.id)) continue;
          const api = makeRow(v, kind, c); updateRow(api); frag.append(api.wrap); names.push([v, api]); made.push(api.wrap);
        }
      } finally { qIdx = null; }
      list.append(frag);
      for (const w of made) { w._R = R; w.scrollLeft = R; }
      if (names.length) fillNames(names);
      if (rest.length) (window.requestIdleCallback || setTimeout)(step, { timeout: 120 });
    };
    (window.requestIdleCallback || setTimeout)(step, { timeout: 120 });
  };
  // Loading a channel's videos for its tab ("more" adds, "refresh" starts over). Nothing loads by itself after that.
  const loadBrowse = (c, mode) => {
    let e = browse.get(c.id);
    if (e && e.busy) return e.busy;
    if (!e) { e = { items: [], at: 0, busy: null }; browse.set(c.id, e); }
    e.busy = (async () => {
      let got = [];
      if (mode === "more") { // the next pages of this channel's sources: there's always more
        const have = new Set(e.items.map((x) => x.id));
        try { got = await moreLineup(c, PULL_MORE, have); } catch {}
        let add = got.filter((x) => !have.has(x.id));
        if (!add.length) add = await moreFallback(c, e.items[e.items.length - 1], have);
        add = tidy(c, [...new Map(add.map((x) => [x.id, x])).values()], e.items.slice(-6));
        e.items.push(...add); return add.length;
      }
      try { got = await buildLineup(c, () => {}, () => {}, mode !== "open"); } catch {}
      e.items = c.watchLater ? got : got.slice(0, 150);
      return got.length;
    })().finally(() => { e.busy = null; e.at = Date.now(); });
    return e.busy;
  };
  // ↻ or a pull from the top: a fresh list for this tab. Your Feed is yours, so it never changes by itself.
  const refreshTab = async (tab = state.panel) => {
    const kind = tabKind(tab);
    if (!canPull(kind)) return 0;
    const col = currentCol();
    if (kind === "browse") return loadBrowse(chanById(tab.slice(4)), "refresh");
    if (kind === "base") {
      const got = await buildLineup(col, () => {}, () => {}, true);
      if (!state.stay) return 0;
      const fresh = got.filter((x) => !played.has(x.id) && (!state.from || x.id !== state.from.item.id));
      state.base = fresh; saveSession(); schedulePanel();
      return fresh.length;
    }
    // what's playing: keep the video that's on, replace everything after it
    let got = [];
    if (state.stay && state.stay.by) got = await creatorVideos(current());
    else if (state.stay) got = (await Promise.all(SORTS.map((so) => searchTopic(state.stay.query, so)))).flat().filter((x) => matchesTopic(x, state.stay.query, true));
    else got = await buildLineup(col, () => {}, () => {}, true);
    const cur = current();
    // the ones you put up next yourself (Shift-swipe, Play next, dragged there) stay exactly where they are
    const mine = state.queue.map((x, k) => [k - state.pos - 1, x]).filter(([d, x]) => d >= 0 && mineOf(x));
    let fresh = []; const ids = new Set([cur && cur.id, ...mine.map(([, x]) => x.id)]);
    for (const x of got) if (x && !ids.has(x.id) && !played.has(x.id) && usable(col, x)) { ids.add(x.id); fresh.push(x); }
    if (!fresh.length) return 0;
    if (col && col.shuffle) fresh = shuffled(fresh);
    const rest = col && col.watchLater ? fresh : fresh.slice(0, 120);
    for (const [d, x] of mine) rest.splice(Math.min(d, rest.length), 0, x);
    state.queue = [...state.queue.slice(0, state.pos + 1), ...rest];
    liveAt = Date.now();
    saveSession(); schedulePanel();
    return fresh.length;
  };
  // A pull past the end: more videos for this tab.
  const loadMoreTab = async (tab = state.panel) => {
    const kind = tabKind(tab);
    if (!canPull(kind)) return 0;
    if (kind === "live") return topUp(PULL_MORE);
    if (kind === "browse") return loadBrowse(chanById(tab.slice(4)), "more");
    if (kind === "base") {
      const got = await moreLineup(currentCol(), PULL_MORE, new Set([...(state.base || []), ...state.queue].map((x) => x.id)));
      if (!state.stay) return 0;
      const have = new Set(state.base.map((x) => x.id));
      const add = got.filter((x) => !have.has(x.id) && !played.has(x.id));
      state.base.push(...add); saveSession(); schedulePanel();
      return add.length;
    }
    return 0;
  };

  // ---- swiping: YTV only watches where the browser has scrolled a row
  const busyRows = new WeakSet();
  // a row only acts when you moved it: your wheel / touch input was on that row a moment ago
  const userSwiped = (w) => w._user && performance.now() - w._user < 2500;
  const actOf = (w, leftShows) => (leftShows !== !!w._flip ? "add" : "rm"); // which action the revealed side does
  let shiftDown = false; // Shift held while swiping: the plus plays the video next instead
  for (const t of ["keydown", "keyup"]) window.addEventListener(t, (e) => { shiftDown = !!e.shiftKey; }, true);
  window.addEventListener("blur", () => { shiftDown = false; });
  // Plays next: with Shift, or (swapped in settings) without it. Swapped while something can't be queued (a stream
  // is on): the plus simply adds to your Feed.
  const nextMode = () => (cfg && cfg.tv.swipeNextFirst ? !shiftDown && !!current() : shiftDown); // (on a stream too: it waits in Home)
  const can = (api, act) => (act === "rm" ? api.canRm() : isCurRow(api) ? (shiftDown ? !inFeed(api.v.id) && !!state.queue[state.pos + 1] : api.canAdd()) : nextMode() ? canPlayNext(api.v) : api.canAdd()); // (what's playing: always "back in line", whichever way adding goes)
  const isFeedRow = (api) => !!(api.feedRow && api.feedRow());
  const NO_GIVE = 34;
  const onRowScroll = (e) => {
    const w = e.target;
    if (!w.classList || !w.classList.contains("sw") || busyRows.has(w)) return;
    const api = rowApi.get(w);
    if (!api) return;
    if (!userSwiped(w)) { if (Math.abs(w.scrollLeft - w._R) > 1) w.scrollLeft = w._R; return; } // the browser moved it (a layout change), not you: put it back
    let d = w._R - w.scrollLeft;
    // a short stop in the middle: coming back past it from one side halts the row there for a moment, so getting to
    // the other side takes a new, deliberate swipe (Settings → Swiping → Stop in the middle)
    if (Math.abs(d) > 10 && !w._side) w._side = Math.sign(d);
    if (w._side && Math.sign(d) === -w._side && cfg.tv.swipeHoldMs > 0) {
      w._side = 0; w.scrollLeft = w._R; d = 0;
      w.style.overflowX = "hidden";
      clearTimeout(w._ht); w._ht = setTimeout(() => { w.style.overflowX = ""; }, cfg.tv.swipeHoldMs);
      w.classList.remove("armed", "no"); w.style.setProperty("--p", "0");
      return;
    }
    const a = Math.abs(d), act = actOf(w, d > 0), ok = can(api, act);
    if (!ok && a > 4) return refuse(api, act); // (checked first: a very fast swipe can reach the end in one go)
    // fully uncovered: act now, without waiting for the browser's "scroll ended" (which waits out every bit of coasting)
    const max = w.scrollWidth - w.clientWidth;
    if ((w.scrollLeft <= 1 || w.scrollLeft >= max - 1) && a > 4) { fire(api, actOf(w, w.scrollLeft <= 1)); return; }
    // a way this row can't go (the playing video can't be removed; something already in your Feed can't be added
    // again): it gives a little, then the rest of that gesture is ignored and it glides back once, calmly (no fighting
    // the trackpad, so no twitching), with one note saying why
    if (!ok && a > NO_GIVE) return refuse(api, act);
    const instant = cfg.tv.swipeStyle === "instant", line = instant ? thr() : w._R / 2;
    w.style.setProperty("--p", String(Math.min(1, a / line)));
    w.classList.toggle("armed", ok && a >= line);
    w.classList.toggle("no", !ok && a > 4); // that way does nothing here: it stays grey and snaps back
    w.classList.toggle("toadd", act === "add" && !nextMode() && cfg.tv.swipeMove && !isFeedRow(api) && !api.keepOnAdd && api.canRm());
    w.classList.toggle("nextup", act === "add" && nextMode());
    if (instant && ok && a >= thr()) fire(api, act);
  };
  // A row that moves a little on its own (the nudge, the shake): its swipe track stops snapping meanwhile. Otherwise the
  // browser keeps snapping the track after the moving row, and the two fight (a shake on every swipeable row).
  const wobble = (w, r, frames, opts) => {
    w.style.scrollSnapType = "none"; clearTimeout(w._wobT);
    const end = () => { clearTimeout(w._wobT); w._wobT = setTimeout(() => { if (w.isConnected && !busyRows.has(w)) { if (Math.abs(w.scrollLeft - w._R) > 1 && !userSwiped(w)) w.scrollLeft = w._R; } w.style.scrollSnapType = ""; }, 30); };
    try { const an = r.animate(frames, opts); an.onfinish = end; an.oncancel = end; } catch { end(); }
  };
  // Feedback stays on the row: a short flash when it worked, a small shake when that way isn't possible. No notes.
  const rowMark = (api, kind) => {
    const r = api && api.row; if (!r || !r.isConnected || !motionOn()) return;
    if (kind === "no") { wobble(api.wrap, r, [{ transform: "translateX(0)" }, { transform: "translateX(-7px)" }, { transform: "translateX(5px)" }, { transform: "translateX(0)" }], { duration: 260, easing: "ease-out" }); return; }
    r.classList.remove("flash"); void r.offsetWidth; r.classList.add("flash");
  };
  const sayNo = (api) => rowMark(api, "no");
  const whyNot = (api, act) => act === "add" && nextMode() ? (api.v.tw ? "Live streams can’t be queued" : "That’s what’s playing") : act === "add" ? (inFeed(api.v.id) ? `Already in your ${nameOf(FEED_ID)}` : api.v.tw ? "Live streams can’t go on your Feed" : "This one can’t move up")
    : current() && api.v.id === current().id ? "What’s playing stays in the list" : "This one can’t be removed here";
  const nudge = (api, act, dir) => {
    const w = api.wrap;
    if (motionOn() && !(w._nudge && performance.now() - w._nudge < 320)) { /* (never restarted halfway: the last one finishes first) */ w._nudge = performance.now(); wobble(w, api.row, [{ transform: "translateX(0)" }, { transform: `translateX(${dir * 12}px)` }, { transform: "translateX(0)" }], { duration: 280, easing: "cubic-bezier(.3,.7,.4,1)" }); return true; }
    return false;
  };
  const refuse = (api, act) => {
    const w = api.wrap;
    if (busyRows.has(w)) return;
    busyRows.add(w);
    w.style.overflowX = "hidden"; // the rest of this gesture can't move it
    // the rest of this push, and the coasting after it, is swallowed (a scroll cancel): only a new push counts, and nudges
    wg.no = w; wg.peak = 1e9; wg.fell = false; wg.manual = false; clearTimeout(wg.endT); wg.endT = setTimeout(() => { wg.no = null; }, 160);
    w.classList.remove("armed", "toadd", "nextup"); w.classList.add("no"); w.style.setProperty("--p", "0");
    const d0 = w._R - w.scrollLeft; if (Math.abs(d0) > NO_GIVE) w.scrollLeft = w._R - Math.sign(d0) * NO_GIVE; // never further than a little give
    w.scrollTo({ left: w._R, behavior: motionOn() ? "smooth" : "auto" });
    const t0 = performance.now();
    const settle = () => { // free again once your fingers (and the coasting) have stopped
      if (!w.isConnected) { busyRows.delete(w); return; }
      if (performance.now() - (w._user || 0) < 350 && performance.now() - t0 < 3000) { setTimeout(settle, 120); return; }
      w.scrollLeft = w._R; w._user = 0; w._side = 0; w.style.overflowX = ""; w.classList.remove("no"); busyRows.delete(w);
    };
    setTimeout(settle, 300);
  };
  const onRowScrollEnd = (e) => {
    const w = e.target;
    if (!w.classList || !w.classList.contains("sw") || busyRows.has(w)) return;
    const api = rowApi.get(w);
    if (!api) return;
    if (!userSwiped(w)) { if (Math.abs(w.scrollLeft - w._R) > 1) w.scrollLeft = w._R; return; } // not a swipe: just put it back
    const max = w.scrollWidth - w.clientWidth;
    if (w.scrollLeft <= 2) fire(api, actOf(w, true));
    else if (w.scrollLeft >= max - 2) fire(api, actOf(w, false));
    else if (Math.abs(w.scrollLeft - w._R) > 2) w.scrollTo({ left: w._R, behavior: motionOn() ? "smooth" : "auto" });
    else { w.classList.remove("armed", "no", "nextup"); w.style.setProperty("--p", "0"); w._side = 0; }
  };
  // A row leaves the list: it fades (your fade-out time) while the rows below glide up into its place.
  const leave = (w) => {
    if (w._grid) return leaveTile(w);
    const move = motionOn();
    // its "slide in" animation (kept on with fill-mode) would pin the opacity and skip the fade: drop it first
    w.classList.remove("enter"); w.style.animation = "none";
    w.classList.add("gone", "armed"); w._busy = true; w._user = 0;
    // fade where it is, then the gap closes as the rows below move up (Settings → Swiping & lists → Remove animation)
    const total = move ? cfg.tv.swipeFadeMs : 0, fade = Math.round(total * 0.55), collapse = total - fade;
    if (!total) { w.style.opacity = "0"; w.style.height = "0px"; w.style.margin = "0"; w._busy = false; return; }
    const h = w.offsetHeight;
    w.style.overflow = "hidden";
    void h;
    w.animate([{ opacity: 1, transform: "none" }, { opacity: 0, transform: "scale(.98)" }], { duration: fade, easing: "ease", fill: "forwards" }).onfinish = () => {
      // the gap closes at once, and the rows below glide up from where they were (only transforms move: smooth at any length)
      const par = w.parentNode, z = (cfg ? cfg.tv.uiScale : 100) / 100, pr = ui ? ui.pbody.getBoundingClientRect() : null;
      const below = []; if (par) { let n = w.nextElementSibling; while (n && below.length < 40) { if (!n.classList.contains("gone")) { const r = n.getBoundingClientRect(); if (pr && r.top > pr.bottom + 40) break; below.push([n, r.top]); } n = n.nextElementSibling; } }
      w.style.height = "0px"; w.style.marginBottom = "0px"; w.style.marginTop = "0px";
      for (const [n, y0] of below) { const dy = (y0 - n.getBoundingClientRect().top) / z; if (Math.abs(dy) > 0.5) n.animate([{ transform: `translateY(${dy}px)` }, { transform: "none" }], { duration: Math.max(180, collapse + 60), easing: "cubic-bezier(.2,.8,.2,1)" }); }
      w._busy = false;
    };
  };
  // Do a row's action. Trash: it leaves. Plus: it goes to your Feed and (by default) leaves this list the same way;
  // in your Feed itself the plus moves it up to play next.
  const fire = (api, act) => {
    const w = api.wrap;
    if (busyRows.has(w)) return;
    busyRows.add(w);
    w.style.overflowX = "hidden"; // the rest of the gesture can't move it any more
    const move = motionOn();
    // back to rest, and it stays put until your fingers (and the trackpad's coasting) have stopped: the end of the
    // same gesture can't slide it again
    const home = () => {
      w.scrollTo({ left: w._R, behavior: move ? "smooth" : "auto" });
      const t0 = performance.now();
      const settle = () => {
        if (!w.isConnected) { busyRows.delete(w); return; }
        const quiet = performance.now() - (w._user || 0) > 350;
        if (!quiet && performance.now() - t0 < 3000) { setTimeout(settle, 120); return; }
        w.scrollLeft = w._R; w._user = 0; w._side = 0; w.style.overflowX = ""; busyRows.delete(w); w.classList.remove("armed", "no", "toadd", "nextup"); w.style.setProperty("--p", "0");
      };
      setTimeout(settle, move ? 420 : 0);
    };
    if (act === "rm") {
      if (!api.canRm()) return home();
      const rc = api.kind === "browse" ? api.c : currentCol();
      if (rc && rc.cont) { contHide.add(api.v.id); lsSet("ytv:conthide", [...contHide].slice(-500)); }
      api.rm();
      return leave(w);
    }
    if (isCurRow(api) && shiftDown) { // (with Shift: what's playing goes to your Feed, and the next one plays)
      if (!inFeed(api.v.id) && state.queue[state.pos + 1] && addToFeed(api.v, { c: state.colId, i: state.pos }) !== false) { rowMark(api, "ok"); nextVideo(); } else sayNo(api, "add");
      return home();
    }
    if (isCurRow(api)) { if (api.canAdd() && api.add() !== false) rowMark(api, "ok"); else sayNo(api, "add"); return home(); } // (what's playing: back in line, after what you lined up; the next one plays)
    if (nextMode()) { // Shift: plays next in the list that's on now; the row stays where it is
      if (playNext(api.v)) rowMark(api, "next");
      else sayNo(api, "add");
      return home();
    }
    if (!api.canAdd()) { sayNo(api, "add"); return home(); }
    if (cfg.tv.swipeMove && !isFeedRow(api) && !api.keepOnAdd && api.canRm()) { // to the Feed, and out of this list (one Cmd+Z undoes both)
      const n0 = undoStack.length;
      if (api.add() === false) return home();
      api.rm();
      groupUndo(n0);
      w.classList.add("moved"); rowMark(api, "ok");
      return leave(w);
    }
    const done = api.add() !== false;
    if (done) rowMark(api, isFeedRow(api) ? "next" : "ok"); // (the playing video stays where it is: it's still on)
    home();
  };
  // Chrome hands a whole trackpad gesture to whatever it starts on, so a downward scroll that starts a little sideways
  // could slide a row instead of scrolling the list. YTV looks at a gesture's first movement: unless it's clearly
  // sideways (Settings → Sideways detection), YTV scrolls the list itself for that gesture and the rows stay put.
  const AXIS = { strict: 2.2, normal: 1.4, loose: 1 };
  const wg = { manual: false, last: 0, endT: 0, no: null, peak: 0, low: 0, fell: false };
  let lastPt = { x: 0, y: 0 };
  const onWheel = (e) => {
    if (!ui) return;
    lastPt = { x: e.clientX, y: e.clientY };
    const unit = e.deltaMode === 1 ? 16 : 1, dx = e.deltaX * unit, dy = e.deltaY * unit;
    const hit = e.target && e.target.closest && e.target.closest(".sw");
    // (only a push that's really sideways makes a row yours: a trackpad's up/down scroll always wobbles a pixel or two
    // sideways, and a row the list then moves under the pointer, e.g. as more videos load, must not slide open)
    if (hit && dx !== 0 && (Math.abs(dx) * 2.5 >= Math.abs(dy) || Math.abs(hit.scrollLeft - (hit._R || 0)) > 3)) { hit._user = performance.now(); swipeRow = hit; }
    shiftDown = e.shiftKey;
    if (wg.no && hit !== wg.no) wg.no = null; // onto another row: that's a new push there
    const gap = e.timeStamp - wg.last; wg.last = e.timeStamp;
    const start = gap > 100 || (!wg.manual && !wg.no && e.cancelable);
    if (start) {
      wg.manual = false; wg.no = null;
      if (hit && dx !== 0 && Math.abs(dx) <= Math.abs(dy) * (AXIS[cfg.tv.swipeAxis] || 2.2)) wg.manual = true;
      // sideways, from rest, the way this row can't go (what's playing can't be removed…): the row doesn't move at
      // all for the whole gesture, however fast; it just gives a little nudge and says why, once
      else if (hit && dx !== 0 && Math.abs(hit.scrollLeft - hit._R) < 3) { // (also while it's still settling from the last no)
        const api = rowApi.get(hit), act = api && actOf(hit, dx < 0);
        if (api && !can(api, act)) { wg.no = hit; wg.peak = Math.abs(dx); wg.fell = false; nudge(api, act, dx < 0 ? 1 : -1); }
      }
    }
    if (wg.no) {
      if (e.cancelable) e.preventDefault(); clearTimeout(wg.endT); wg.endT = setTimeout(() => { wg.no = null; }, 160);
      // a new swipe while the last one still coasts (a trackpad keeps sending a fading tail for a second or so): the
      // push picks up again instead of fading, so it gives its little nudge again, however quickly you swipe again
      // A new push is clear, not a wobble: the coasting has to fall well below the push's peak first, and then pick up
      // to at least three times its lowest point since (and to a real push, 8+). The jitter in a coast never does that.
      const ax = Math.abs(dx);
      if (!wg.fell) { if (ax > wg.peak) wg.peak = ax; else if (ax < wg.peak * 0.45) { wg.fell = true; wg.low = ax; } }
      else if (ax < wg.low) wg.low = ax;
      else if (ax >= Math.max(8, wg.low * 3) && wg.no.isConnected && Math.abs(wg.no.scrollLeft - wg.no._R) < 3) {
        const api = rowApi.get(wg.no), act = api && actOf(wg.no, dx < 0);
        if (api && !can(api, act) && nudge(api, act, dx < 0 ? 1 : -1)) { wg.fell = false; wg.peak = ax; }
      }
      return;
    }
    if (!wg.manual) return;
    if (e.cancelable) e.preventDefault();
    (e.currentTarget && e.currentTarget.nodeType === 1 ? e.currentTarget : ui.pbody).scrollTop += dy; // (the list, or the ∨ grid)
    clearTimeout(wg.endT); wg.endT = setTimeout(() => { wg.manual = false; }, 140);
  };

  // ---- loading more: scroll near the end of a list and the next page loads by itself (the button still works too).
  // When YouTube has nothing new it waits a little before asking again, so a list at its end doesn't keep asking.
  const autoMoreState = { quietUntil: 0, chain: 0 };
  const autoMore = (fill = false) => { // (fill: a list too short to scroll fills up, also when more comes by pulling)
    if (!ui) return;
    const b = ui.pbody.querySelector(":scope > .lbox > .more"), box = b && b.parentNode;
    if (!b || (b.hidden && !(fill && box.dataset.more === "1")) || b.classList.contains("go") || performance.now() < autoMoreState.quietUntil) return;
    const pb = ui.pbody, left = pb.scrollHeight - pb.scrollTop - pb.clientHeight;
    if (left > Math.max(900, pb.clientHeight * 1.6)) { autoMoreState.chain = 0; return; } // (well before the end: you just keep scrolling)
    loadMoreClick(b, true);
  };
  const loadMoreClick = async (b, auto = false) => {
    if (b.classList.contains("go")) return;
    if (!auto) autoMoreState.quietUntil = 0;
    b.classList.add("go"); b.lastChild.textContent = "Loading"; busy(+1);
    let n = 0;
    try { n = await loadMoreTab(); } catch {}
    busy(-1);
    if (n) schedulePanel(); // (a channel you're looking at, not playing, didn't redraw: the new videos stayed out of sight)
    if (!b.isConnected) return;
    b.classList.remove("go"); b.lastChild.textContent = n ? `${n} more — load more` : "Nothing new for now — try again";
    if (!n) { autoMoreState.quietUntil = performance.now() + 8000; autoMoreState.chain = 0; }
    else if (++autoMoreState.chain < 4) requestAnimationFrame(() => requestAnimationFrame(autoMore)); // still at the end (a short list): the next page too
    else autoMoreState.quietUntil = performance.now() + 1500;
    setTimeout(() => { if (b.isConnected && !b.classList.contains("go")) b.lastChild.textContent = "Load more"; }, 2200);
  };
  // Once the playing row scrolls away over the top, a slim copy of it slides in over the list, in step with your
  // scrolling (only opacity and transform change, so it stays smooth). Scrolling the other way, it slides back out.
  // Never at the bottom.
  const scrollMem = new Map(); // tab → how far down you were
  // (sorting off: remembered as "this row, this far down" rather than pixels, so rows above it changing size, like the
  // playing one moving, can't shift where you were)
  const memAnchor = (box, st) => {
    for (const n of box.querySelectorAll(".list > .sw:not(.gone)")) { const h = n.offsetHeight; if (h && n.offsetTop + h > st) return { st, id: n.dataset.id, d: st - n.offsetTop }; }
    return { st };
  };
  const memTop = (m) => (typeof m === "number" ? m : m.st);
  let stuckRaf = 0;
  const markStuck = () => { if (!stuckRaf) stuckRaf = requestAnimationFrame(updateNowBar); };
  const updateNowBar = () => {
    stuckRaf = 0;
    if (!ui) return;
    const box = ui.pbody.querySelector(":scope > .lbox");
    if (box && box.dataset.key && ui.pbody.clientHeight) scrollMem.set(box.dataset.key, box.dataset.anchor ? memAnchor(box, ui.pbody.scrollTop) : ui.pbody.scrollTop);
    const b = ui.pbody, st = b.scrollTop, more = b.scrollHeight - b.clientHeight - st;
    b.classList.toggle("ft", st > 2); b.classList.toggle("fb", more > 2); // the soft fades at the edges
    ui.totop.classList.toggle("on", st > b.clientHeight * 1.5); // far down: a way back up
    watchedShut();
    const bar = ui.nowbar, cur = ui.pbody.querySelector(".sw.curw:not(.gone):not(.still)"); // (Twitch is a plain list: no copy of what's on at the top)
    let p = 0;
    if (cur) {
      p = Math.max(0, Math.min(1, (st - cur.offsetTop) / Math.max(1, cur.offsetHeight * 0.7))); // 0 = the row is in view, 1 = it has scrolled away (no layout reads while scrolling)
      if (bar._id !== cur.dataset.id) { // what's playing changed: show it
        bar._id = cur.dataset.id;
        const img = cur.querySelector(".thumb img"), t = cur.querySelector(".it");
        const th = el("span", "nth"); if (img && img.src) th.style.backgroundImage = `url("${img.src}")`;
        bar.replaceChildren(th, el("span", "nt", t ? t.textContent : ""));
      }
    }
    if (bar._p !== p) { // only when it changed
      bar._p = p;
      bar.style.opacity = String(p);
      bar.style.transform = `translateY(${(p - 1) * 115}%)`;
      bar.classList.toggle("on", p > 0.5);
    }
  };
  const setupBody = () => {
    if (ui.pbody._hw) return;
    ui.pbody._hw = true;
    ui.nowbar.addEventListener("click", () => { const cur = ui.pbody.querySelector(".sw.curw"); if (cur) ui.pbody.scrollTo({ top: cur.offsetTop, behavior: motionOn() ? "smooth" : "auto" }); });
    ui.pbody.addEventListener("wheel", listWheel, { passive: false }); // (first: pulling past the end for more)
    ui.pbody.addEventListener("wheel", onWheel, { passive: false });
    ui.pbody.addEventListener("contextmenu", (e) => {
      const w = e.target.closest && e.target.closest(".sw"), api = w && rowApi.get(w);
      if (!api || e.shiftKey) return; // (Shift + right-click: the browser's own menu)
      if (openRowMenu(api, e.clientX, e.clientY)) e.preventDefault();
    });
    ui.pbody.addEventListener("scroll", (e) => { if (e.target === ui.pbody) { markStuck(); if (!pullK("list")) autoMore(); cvScroll(); } else onRowScroll(e); }, true); // (more: by pulling past the end; with that off, as you near the end)
    ui.pbody.addEventListener("scrollend", onRowScrollEnd, true);
    let lastMove = 0;
    ui.pbody.addEventListener("pointerdown", (e) => { if (e.pointerType === "touch") { const w = e.target.closest && e.target.closest(".sw"); if (w) w._user = performance.now() + 60000; } });
    ui.pbody.addEventListener("pointerup", (e) => { if (e.pointerType === "touch") { const w = e.target.closest && e.target.closest(".sw"); if (w) w._user = performance.now(); } });
    ui.pbody.addEventListener("pointermove", (e) => {
      lastPt = { x: e.clientX, y: e.clientY };
      if (e.timeStamp - lastMove > 200) { lastMove = e.timeStamp; gcGhosts(); }
    });
  };
  const rowAt = (x, y) => {
    if (!ui.pbody.matches(":hover")) return null; // the pointer isn't over the list: A / D / Delete act on nothing
    const n = ui.root.getRootNode().elementFromPoint(x, y);
    const w = n && n.closest ? n.closest(".sw") : null;
    return w && !w.classList.contains("gone") && ui.pbody.contains(w) ? rowApi.get(w) : null;
  };
  // Delete removes the row under the pointer (found by position, so it's right even after rows moved under it).
  const deleteHovered = () => {
    if (!isListTab(state.panel) && state.panel !== "info") return false; // (Info: the creator's videos under it)
    const api = rowAt(lastPt.x, lastPt.y);
    if (!api || !api.canRm()) return false;
    fire(api, "rm");
    return true;
  };
  // The keyboard version of a swipe, on the row under the pointer: A = the plus (Shift+A: plays next), D = the bin.
  const swipeHovered = (act, shift) => {
    if (!isListTab(state.panel) && state.panel !== "info") return false; // (Info: the creator's videos under it)
    const api = rowAt(lastPt.x, lastPt.y);
    if (!api || busyRows.has(api.wrap)) return false;
    shiftDown = !!shift;
    if (act === "rm" && !api.canRm()) { sayNo(api, "rm"); return true; }
    if (act === "add" && !can(api, "add")) { sayNo(api, "add"); return true; }
    fire(api, act);
    return true;
  };

  // ---- the list filter (the funnel above the list): one set for every YouTube tab, kept in settings and used for
  // everything that loads later too. Never your Feed, never Twitch, and what's playing always stays.
  const F_DEFAULT = { under: false, underMin: 10, over: false, overMin: 8, age: "any", ageN: 2, ageUnit: "weeks", watched: "any", watchedPct: 80, subbed: "any", orderBy: "none", orderDir: "desc" };
  const F_UNIT = { days: 1, weeks: 7, months: 30 };
  const flt = () => (cfg && cfg.tv.filter) || F_DEFAULT;
  const filterLive = () => filterCount() > 0 && !flt().off; // set, and switched on
  const filterCount = () => { const f = flt(); return (f.under ? 1 : 0) + (f.over ? 1 : 0) + (f.age !== "any" ? 1 : 0) + (f.watched !== "any" ? 1 : 0) + (f.subbed !== "any" ? 1 : 0) + (f.orderBy && f.orderBy !== "none" ? 1 : 0); };
  // ---- the order (also in the funnel): newest / oldest, shortest / longest, least / most watched. It decides what
  // plays next too, not just how the list looks. What's playing and what's above it stay; videos you put next yourself
  // stay first; anything YouTube didn't give a date or length for goes to the end, in its own order.
  const ORDER_DIRS = { uploaded: [["desc", "Newest"], ["asc", "Oldest"]], length: [["asc", "Shortest"], ["desc", "Longest"]], watched: [["asc", "Least watched"], ["desc", "Most watched"]] };
  const orderLabel = () => { const f = flt(), d = ORDER_DIRS[f.orderBy]; if (!d) return ""; const x = d.find(([v]) => v === f.orderDir) || d[0]; return x[1] + " first"; };
  const orderKey = (v) => { const by = flt().orderBy; if (!v) return null; if (by === "uploaded") { const d = ageOf(v); return d === null ? null : -d; } if (by === "length") return lenSecs(v.len); if (by === "watched") return progressOf(v); return null; };
  const orderOn = () => { const f = flt(); return !!ORDER_DIRS[f.orderBy]; };
  /** Sorts a list by the order you picked (a stable sort: equal ones keep their place). */
  const ordered = (arr) => {
    if (!orderOn() || arr.length < 2) return arr;
    const dir = flt().orderDir === "asc" ? 1 : -1;
    const keyed = arr.map((v, i) => ({ v, i, k: orderKey(v) }));
    keyed.sort((a, b) => (a.k === null) - (b.k === null) || (a.k !== null && b.k !== null && a.k !== b.k ? (a.k - b.k) * dir : 0) || a.i - b.i);
    return keyed.map((x) => x.v);
  };
  /** The playing list in your order: only what comes after what's playing moves (and what you put next stays first).
   *  Each video remembers where it was in YouTube's order (oi), so "As is" puts them back the way they came. */
  const orderQueue = () => {
    const col = currentCol(), on = orderOn() && filterFor(col);
    const rest = state.queue.slice(state.pos + 1);
    if (!on && !rest.some((v) => v.oi)) return;
    let seq = state.queue.reduce((m, v) => Math.max(m, v.oi || 0), 0);
    if (on) for (const v of state.queue) if (!v.oi) v.oi = ++seq; // (new ones join in YouTube's order)
    const head = state.queue.slice(0, state.pos + 1), mine = rest.filter((v) => v.nx), others = rest.filter((v) => !v.nx);
    const back = (arr) => arr.map((v, i) => ({ v, i })).sort((a, b) => (a.v.oi ? 0 : 1) - (b.v.oi ? 0 : 1) || (a.v.oi && b.v.oi ? a.v.oi - b.v.oi : a.i - b.i)).map((x) => x.v);
    const next = [...head, ...mine, ...(on ? ordered(back(others)) : back(others))];
    if (!on) for (const v of state.queue) delete v.oi;
    if (next.every((v, i) => v === state.queue[i])) return;
    const hist = idsOfHistory(); state.queue = next; fixHistory(hist); saveSession();
  };
  /** "12:34" / "1:02:03" → seconds (null when it isn't a length, e.g. a live stream). */
  const lenSecs = (t) => { const m = String(t || "").trim().match(/^(\d{1,3})(?::(\d{2}))(?::(\d{2}))?$/); if (!m) return null; return [m[1], m[2], m[3]].filter((x) => x != null).map(Number).reduce((a, b) => a * 60 + b, 0); };
  // who you're subscribed to: read from YouTube once a day, only when the Subscribed filter is used
  let subKeys = null, subLoading = null;
  const SUBS_KEY = "ytv:subscribed";
  const loadSubs = () => {
    if (subKeys || subLoading) return subLoading;
    subLoading = (async () => {
      try { const c = (await chrome.storage.local.get(SUBS_KEY))[SUBS_KEY]; if (c && Array.isArray(c.keys) && c.keys.length && Date.now() - c.at < 24 * 3600 * 1000) { subKeys = new Set(c.keys); return; } } catch {}
      const keys = await SW.yt.subscribedChannels();
      subKeys = new Set(keys);
      if (keys.length) try { await chrome.storage.local.set({ [SUBS_KEY]: { at: Date.now(), keys } }); } catch {}
    })().finally(() => { subLoading = null; if (ui) { schedulePanel(); updateFilterUi(); } });
    return subLoading;
  };
  /** true / false, or null while YTV doesn't know who you're subscribed to (then the video stays). */
  const isSubbed = (v) => {
    if (!subKeys || !subKeys.size) return null;
    for (const k of [creatorKey(v.creator), v.channel && !SW.yt.isStat(v.channel) ? creatorKey(v.channel) : ""]) {
      if (!k) continue;
      if (subKeys.has(k)) return true;
      const al = creatorAlias.get(k); if (al) for (const x of al) if (subKeys.has(x)) return true;
    }
    return false;
  };
  /** Does a video get through the filter? Anything YouTube didn't say (no length, no date) gets through. */
  const passFilter = (v) => {
    const f = flt();
    if (!v || v.tw) return true;
    if (f.under || f.over) { const s = lenSecs(v.len); if (s !== null) { if (f.under && s >= f.underMin * 60) return false; if (f.over && s <= f.overMin * 60) return false; } }
    if (f.age !== "any") { const d = ageOf(v); if (d !== null) { const lim = f.ageN * (F_UNIT[f.ageUnit] || 7); if (f.age === "within" ? d > lim : d <= lim) return false; } }
    if (f.watched !== "any") { const w = progressOf(v) >= f.watchedPct; if (f.watched === "yes" ? !w : w) return false; }
    if (f.subbed !== "any") { const s = isSubbed(v); if (s !== null && (f.subbed === "yes" ? !s : s)) return false; }
    return true;
  };
  /** Is the filter on for what this channel plays? (not your Feed, not Twitch) */
  const filterFor = (col) => filterLive() && !!col && !col.twitch && !(col.feed && !state.stay);
  /** Can this tab be filtered? */
  const filterable = (tab) => {
    const kind = tabKind(tab);
    if (!kind || kind === "idle") return false;
    if (kind === "hist") return false;
    if (kind === "xbrowse" || tab === "explore") return true;
    const c = chanById(String(tab).slice(4));
    return !!c && !c.twitch && !c.feed;
  };
  let fSaveT = 0;
  const setFilter = (patch) => {
    if (!cfg) return;
    cfg.tv.filter = { ...flt(), ...("off" in patch ? {} : { off: false }), ...patch }; // (changing a filter switches it on again)
    if (cfg.tv.filter.subbed !== "any") loadSubs();
    updateFilterUi(); schedulePanel();
    clearTimeout(fSaveT); fSaveT = setTimeout(() => writeCfg(), 450);
  };
  const filterChips = () => {
    const f = flt(), out = [];
    if (f.under && f.over) out.push([`${f.overMin}–${f.underMin} min`, { under: false, over: false }]);
    else if (f.under) out.push([`Under ${f.underMin} min`, { under: false }]);
    else if (f.over) out.push([`Over ${f.overMin} min`, { over: false }]);
    if (f.age !== "any") out.push([`${f.age === "within" ? "Past" : "Older than"} ${f.ageN} ${f.ageN === 1 ? f.ageUnit.replace(/s$/, "") : f.ageUnit}`, { age: "any" }]);
    if (f.watched !== "any") out.push([f.watched === "yes" ? `Watched ≥${f.watchedPct}%` : `Not watched (<${f.watchedPct}%)`, { watched: "any" }]);
    if (f.subbed !== "any") out.push([f.subbed === "yes" ? "Subbed" : "Not subbed", { subbed: "any" }]);
    if (orderOn()) out.unshift([orderLabel(), { orderBy: "none" }]);
    return out;
  };
  // the funnel's badge, the chips under the tabs and the counts in the open panel
  const updateFilterUi = () => {
    if (!ui || !ui.filtB) return;
    const n = filterCount(), can = filterable(state.panel);
    ui.filtB.hidden = !can;
    const paused = n > 0 && flt().off, menuFirst = cfg && cfg.tv.filterClick === "menu";
    ui.filtB.classList.toggle("on", n > 0 && !paused); ui.filtB.classList.toggle("paused", paused);
    ui.fdot.hidden = !n; ui.fdot.textContent = n ? String(n) : "";
    ui.filtB.title = (n ? (paused ? `Filter off (${n} set)` : `Filter on (${n})`) : "Filter the list") + (n ? (menuFirst ? " · Shift-click: off / on" : " · click: off / on, Shift-click: change") : "");
    const off = sortOff(), sb = ui.sortB;
    if (sb.dataset.off !== String(off)) {
      sb.dataset.off = String(off); sb.replaceChildren(icon(off ? "sort-off" : "sort"));
      const t = off ? "Sorting off (S)" : "Sorting on (S)"; sb.title = t; sb.setAttribute("aria-label", t); sb.setAttribute("aria-pressed", String(!off));
    }
    ui.fstrip.hidden = !(can && n && !paused);
    if (can && n && !paused) {
      const sig = JSON.stringify(flt());
      if (ui.fstrip.dataset.sig !== sig) {
        ui.fstrip.dataset.sig = sig;
        const chips = filterChips();
        const pill = el("div", "fpill");
        const what = el("button", "fpw", chips.length === 1 ? chips[0][0] : `${chips.length} filters`); what.type = "button"; what.title = chips.map(([l]) => l).join(" · ") + " — change";
        what.addEventListener("click", (e) => { e.stopPropagation(); toggleFilter(); });
        const clr = el("button", "fclear", "Clear"); clr.type = "button"; clr.title = "Turn all filters off";
        clr.addEventListener("click", (e) => { e.stopPropagation(); setFilter({ under: false, over: false, age: "any", watched: "any", subbed: "any", orderBy: "none" }); if (!ui.fpop.hidden) drawFilterPop(); });
        pill.append(what, el("span", "fdotsep", "·"), clr);
        ui.fstrip.replaceChildren(pill);
      }
    }
    if (!can && !ui.fpop.hidden) closeFilter();
    const cnt = ui.fpop.querySelector(".fcount"), sh = state.fShown;
    if (cnt) cnt.textContent = n && sh && sh.tab === state.panel ? `${sh.shown} of ${sh.total} shown` : n ? "" : "Nothing filtered";
    const sn = ui.fpop.querySelector(".fsubnote");
    if (sn) sn.textContent = flt().subbed === "any" ? "" : subLoading ? "Reading your subscriptions…" : subKeys && !subKeys.size ? "Couldn’t read your subscriptions (are you signed in?) — nothing is hidden by this one." : "";
  };
  const fNum = (val, min, max, key) => {
    const i = el("input", "fnum"); i.type = "number"; i.min = String(min); i.max = String(max); i.value = String(val); i.setAttribute("aria-label", key);
    i.addEventListener("input", () => { const n = Math.round(Number(i.value)); if (i.value !== "" && Number.isFinite(n) && n >= min && n <= max) setFilter({ [key]: n }); });
    i.addEventListener("keydown", (e) => { e.stopPropagation(); if (e.key === "Escape") { e.preventDefault(); closeFilter(); } else if (e.key === "Enter") { e.preventDefault(); i.blur(); } });
    i.addEventListener("blur", () => { i.value = String(flt()[key]); });
    return i;
  };
  const fSeg = (opts, key, onPick) => {
    const box = el("div", "fseg"); box.setAttribute("role", "radiogroup");
    for (const [v, label] of opts) {
      const b = el("button", flt()[key] === v ? "on" : null, label); b.type = "button"; b.setAttribute("role", "radio"); b.setAttribute("aria-checked", String(flt()[key] === v));
      b.addEventListener("click", () => { setFilter({ [key]: v }); for (const x of box.children) { x.classList.toggle("on", x === b); x.setAttribute("aria-checked", String(x === b)); } if (onPick) onPick(v); });
      box.append(b);
    }
    return box;
  };
  const fCheck = (key, label, numKey) => {
    const line = el("div", "fline"), b = el("button", "fck" + (flt()[key] ? " on" : "")); b.type = "button"; b.setAttribute("role", "checkbox"); b.setAttribute("aria-checked", String(!!flt()[key])); b.setAttribute("aria-label", label);
    const flip = () => { const on = !flt()[key]; b.classList.toggle("on", on); b.setAttribute("aria-checked", String(on)); setFilter({ [key]: on }); };
    b.addEventListener("click", flip);
    const t = el("span", "ftx", label); t.addEventListener("click", flip);
    line.append(b, t, fNum(flt()[numKey], 1, 600, numKey), el("span", null, "min"));
    return line;
  };
  const drawFilterPop = () => {
    const f = flt(), pop = ui.fpop;
    const head = el("h4"); head.append(el("b", null, "Filter the list"), el("span", "fcount", ""));
    const len = el("div", "fsec"); len.append(el("div", "flbl", "Length"), fCheck("under", "Under", "underMin"), fCheck("over", "Over", "overMin"), el("div", "fnote", "Tick both for a range, e.g. over 8 and under 30."));
    const ageLine = el("div", "fline" + (f.age === "any" ? " off" : ""));
    const unit = el("select", "fsel"); unit.setAttribute("aria-label", "Unit");
    for (const [v, l] of [["days", "days"], ["weeks", "weeks"], ["months", "months"]]) { const o = el("option", null, l); o.value = v; o.selected = f.ageUnit === v; unit.append(o); }
    unit.addEventListener("change", () => setFilter({ ageUnit: unit.value }));
    unit.addEventListener("keydown", (e) => e.stopPropagation());
    ageLine.append(el("span", null, "past"), fNum(f.ageN, 1, 999, "ageN"), unit);
    const age = el("div", "fsec"); age.append(el("div", "flbl", "Uploaded"), fSeg([["any", "Any"], ["within", "Within"], ["older", "Older than"]], "age", (v) => ageLine.classList.toggle("off", v === "any")), ageLine);
    const pctLine = el("div", "fline"); pctLine.append(el("span", null, "Counts as watched from"), fNum(f.watchedPct, 1, 100, "watchedPct"), el("span", null, "%"));
    const wat = el("div", "fsec"); wat.append(el("div", "flbl", "Watched"), fSeg([["any", "Any"], ["yes", "Watched"], ["no", "Not watched"]], "watched"), pctLine);
    const sub = el("div", "fsec"); sub.append(el("div", "flbl", "Subscribed"), fSeg([["any", "Any"], ["yes", "Subbed"], ["no", "Not subbed"]], "subbed"), el("div", "fnote fsubnote", ""));
    // Order: what to sort by, then which way round (its two words follow what you sort by)
    const dirBox = el("div", "fodir");
    const drawDir = () => { const d = ORDER_DIRS[flt().orderBy]; dirBox.hidden = !d; dirBox.replaceChildren(...(d ? [fSeg(d, "orderDir")] : [])); };
    const ord = el("div", "fsec"); ord.append(el("div", "flbl", "Order"), fSeg([["none", "As is"], ["uploaded", "Uploaded"], ["length", "Length"], ["watched", "Watched"]], "orderBy", (v) => { if (ORDER_DIRS[v]) setFilter({ orderDir: ORDER_DIRS[v][0][0] }); drawDir(); }), dirBox);
    drawDir();
    const reset = el("button", null, "Reset"); reset.type = "button"; reset.addEventListener("click", () => { setFilter({ ...F_DEFAULT }); drawFilterPop(); });
    const foot = el("div", "ffoot"); foot.append(el("span", null, "Every YouTube tab · not Feed or Twitch"), reset);
    pop.replaceChildren(head, ord, len, age, wat, sub, foot);
    updateFilterUi();
  };
  const openFilter = () => { if (!ui) return; closeChanMenu(); drawFilterPop(); ui.fpop.hidden = false; ui.filtB.classList.add("open"); wake(); };
  const closeFilter = () => { if (!ui || ui.fpop.hidden) return false; ui.fpop.hidden = true; ui.filtB.classList.remove("open"); wake(); return true; };
  const toggleFilter = () => (ui && !ui.fpop.hidden ? closeFilter() : openFilter());
  // a click anywhere else (also on the video or YouTube's own page) closes it
  window.addEventListener("pointerdown", (e) => {
    if (!ui || !ui.fpop) return;
    const path = e.composedPath();
    if (!ui.fpop.hidden && !path.some((n) => n === ui.fpop || n === ui.filtB)) closeFilter();
    if (!ui.twpop.hidden && !path.some((n) => n === ui.twpop || n === ui.twsB)) closeTwSearch();
  }, true);

  // the list (or info, comments…) is open (with its key, not the screen edge) and you click on the video itself: it just
  // closes, the video keeps playing. Opened from the screen edge, a click on the video pauses it as always.
  // (YouTube's own controls still work as always)
  let eatVid = 0;
  const eatVidEv = (e) => { if (!eatVid) return; e.stopImmediatePropagation(); e.preventDefault(); if (e.type === "click") eatVid = 0; };
  window.addEventListener("pointerdown", (e) => {
    eatVid = 0;
    if (!ui || !state.panel || state.edgeOpened || e.button !== 0 || ui.root.classList.contains("fade") || !ui.root.classList.contains("show-panel")) return;
    const path = e.composedPath();
    if (path.some((n) => n === ui.host || (n.id && n.id.startsWith("ytv")))) return; // on YTV itself
    if (!path.some((n) => n.id === "movie_player")) return; // only the video
    if (path.some((n) => n.classList && (n.classList.contains("ytp-chrome-bottom") || n.classList.contains("ytp-chrome-top") || n.classList.contains("ytp-ce-element") || n.tagName === "BUTTON" || n.tagName === "A"))) return;
    eatVid = 1; eatVidEv(e); showPanel("");
    setTimeout(() => { eatVid = 0; }, 800);
  }, true);
  for (const t of ["mousedown", "mouseup", "pointerup", "click", "dblclick"]) window.addEventListener(t, eatVidEv, true);
  // right-click on the video that's playing: the same menu as in the list (Shift + right-click: YouTube's own menu).
  // Not on Twitch (its player is Twitch's own page, and has no such menu here).
  window.addEventListener("contextmenu", (e) => {
    if (!ui || e.shiftKey || !onWatchTv()) return;
    const v = current(); if (!v || v.tw || ui.root.classList.contains("on-twitch")) return;
    const path = e.composedPath();
    if (path.includes(ui.host) || !path.some((n) => n.id === "movie_player")) return;
    if (openRowMenu(null, e.clientX, e.clientY, v)) { e.preventDefault(); e.stopImmediatePropagation(); }
  }, true);

  // ---- Twitch: find streamers by name (the magnifier above the Twitch list) and add them with +
  let twsLast = { q: "", r: null }, twsTok = 0, twsT = 0;
  const twAddIcon = (b, on) => b.replaceChildren(icon(on ? "check" : "plus")); // drawn, so it sits dead centre in its circle
  const twHit = (u) => {
    const have = () => cfg.tv.twitch.logins.includes(u.login);
    const row = el("div", "twhit" + (u.live ? " tson" : ""));
    const av = el("span", "twav"); if (/^https:\/\/static-cdn\.jtvnw\.net\//.test(u.avatar || "")) { const img = el("img"); img.alt = ""; img.loading = "lazy"; img.src = u.avatar; av.append(img); }
    const meta = [u.live ? `● live · ${Number(u.viewers || 0).toLocaleString()} watching` : "offline", u.followers ? `${Intl.NumberFormat(undefined, { notation: "compact" }).format(u.followers)} followers` : ""].filter(Boolean).join(" · ");
    const tx = el("span", "twtx"); tx.append(el("b", null, u.name || u.login), el("span", null, meta));
    const add = el("button", "twadd" + (have() ? " on" : "")); add.type = "button"; twAddIcon(add, have());
    add.title = have() ? `Take ${u.name || u.login} off your list` : `Add ${u.name || u.login} to Twitch`;
    add.addEventListener("click", async () => {
      const L = cfg.tv.twitch.logins;
      cfg.tv.twitch.logins = have() ? L.filter((x) => x !== u.login) : [...L, u.login];
      add.classList.toggle("on", have()); twAddIcon(add, have());
      toast(have() ? `${u.name || u.login} added to Twitch` : `${u.name || u.login} taken off Twitch`);
      const fc = ui && ui.twpop.querySelector(".fcount"); if (fc) fc.textContent = `${cfg.tv.twitch.logins.length} on your list`;
      await writeCfg();
      twitchCache.at = 0; twitchTick(); if (state.panel === "src:" + TWITCH_ID) { browse.delete(TWITCH_ID); schedulePanel(); }
    });
    row.append(av, tx, add);
    // a click on the row: live, watch them; offline, their page (Info: what they streamed before, and add / remove)
    row.style.cursor = "pointer";
    row.addEventListener("click", (e) => {
      if (e.target.closest && e.target.closest(".twadd")) return;
      const name = String(u.name || u.login).slice(0, 60), avatar = /^https:\/\/static-cdn\.jtvnw\.net\//.test(u.avatar || "") ? u.avatar : "";
      if (u.live) return watchStream(toLiveItem(u));
      closeTwSearch();
      state.twInfo = { id: "tw:" + u.login, tw: true, off: true, login: u.login, channel: name, title: name, creator: "", len: "", age: "", avatar, thumb: avatar };
      if (state.panel === "info") renderPanel(true); else showPanel("info");
    });
    return row;
  };
  const drawTwResults = (out, r) => {
    if (!r) return out.replaceChildren(el("p", "fnote", "No answer from Twitch. Try again in a moment."));
    if (!r.found || !r.found.length) return out.replaceChildren(el("p", "fnote", r.error ? `Twitch didn’t answer as expected (${r.error}).` : "Nobody by that name."));
    out.replaceChildren(...r.found.map(twHit));
  };
  const openTwSearch = () => {
    if (!ui) return;
    closeFilter(); closeChanMenu();
    const pop = ui.twpop, head = el("h4"); head.append(el("b", null, "Find streamers"), el("span", "fcount", `${cfg.tv.twitch.logins.length} on your list`), iconBtn("x", "Close (Esc)", () => closeTwSearch(), "twx"));
    const q = el("input", "twq"); q.type = "search"; q.placeholder = "Twitch name or link"; q.autocomplete = "off"; q.spellcheck = false; q.value = twsLast.q;
    const out = el("div", "twres");
    q.addEventListener("keydown", (e) => { e.stopPropagation(); if (e.key === "Escape") { e.preventDefault(); closeTwSearch(); } });
    q.addEventListener("input", () => {
      clearTimeout(twsT);
      const v = q.value.trim().replace(/^https?:\/\/(www\.)?twitch\.tv\//i, "").replace(/[/?#].*$/, "");
      if (v.length < 2) { twsLast = { q: q.value, r: null }; out.replaceChildren(); return; }
      twsT = setTimeout(async () => {
        const my = ++twsTok; out.replaceChildren(el("p", "fnote", "Searching…"));
        let r = null; try { r = await chrome.runtime.sendMessage({ ytv: "twitchSearch", q: v }); } catch {}
        if (my === twsTok && ui) { twsLast = { q: q.value, r }; drawTwResults(out, r); }
      }, 300);
    });
    pop.dataset.mode = "names";
    pop.replaceChildren(head, q, out);
    if (twsLast.r) drawTwResults(out, twsLast.r);
    pop.hidden = false; ui.twsB.classList.add("open"); wake();
    setTimeout(() => q.focus({ preventScroll: true }), 0);
  };
  const closeTwSearch = () => { if (!ui || !ui.twpop || ui.twpop.hidden) return false; ui.twpop.hidden = true;
    twsLast = { q: "", r: null }; twbLast = { q: "", cats: null, game: null, streams: null }; twsTok++; twbTok++; clearTimeout(twsT); clearTimeout(twbT); /* closed: next time it starts empty */ ui.twsB.classList.remove("open"); wake(); return true; };
  const toggleTwSearch = () => (ui && !ui.twpop.hidden && ui.twpop.dataset.mode === "names" ? closeTwSearch() : openTwSearch());

  // ---- Twitch: browse what's live in a game or category (E on the Twitch tab). Click a stream to watch it, + to add them.
  let twbLast = { q: "", cats: null, game: null, streams: null }, twbTok = 0, twbT = 0;
  const toLiveItem = (x) => ({ id: "tw:" + x.login, tw: true, login: x.login, title: String(x.title || "").slice(0, 200) || `${x.name || x.login} is live`, channel: String(x.name || x.login).slice(0, 60), creator: "",
    len: x.viewers ? `${Intl.NumberFormat(undefined, { notation: "compact" }).format(x.viewers)} watching` : "live", age: String(x.game || "").slice(0, 60),
    viewers: Number(x.viewers) || 0, since: Date.parse(x.since || "") || 0, game: String(x.game || "").slice(0, 60), avatar: /^https:\/\/static-cdn\.jtvnw\.net\//.test(x.avatar || "") ? x.avatar : "",
    thumb: /^https:\/\/static-cdn\.jtvnw\.net\//.test(x.thumb || "") ? x.thumb : "", progress: 0, watched: false });
  const watchStream = (v) => {
    closeTwSearch();
    const col = currentCol();
    if (col && col.twitch) { let i = state.queue.findIndex((x) => x.id === v.id); if (i < 0) { state.queue.splice(state.pos + 1, 0, v); i = state.pos + 1; } return goTo(i); }
    startOnTwitch(v);
  };
  // a picture from Twitch's image server only (anything else: no picture)
  const twPic = (url) => { const safe = String(url || ""); if (!/^https:\/\/static-cdn\.jtvnw\.net\//.test(safe)) return null; const img = el("img"); img.alt = ""; img.loading = "lazy"; img.src = safe; return img; };
  const compact = (n) => Intl.NumberFormat(undefined, { notation: "compact" }).format(n || 0);
  const drawTwBrowse = (out) => {
    const L = twbLast;
    if (L.streams) { // who's live in the game you picked
      const back = el("button", "twback2"); back.type = "button"; back.append(icon("back"), el("span", null, `${L.game}`), el("i", null, L.streams.length ? `${L.streams.length} live` : ""));
      back.addEventListener("click", () => { twbLast = { ...twbLast, game: null, streams: null }; drawTwBrowse(out); });
      const rows = L.streams.map((x) => {
        const v = toLiveItem(x), have = () => cfg.tv.twitch.logins.includes(x.login);
        const row = el("div", "twhit tson twstream"); row.title = `Watch ${x.name || x.login}`;
        const av = el("span", "twav"); const pa = twPic(v.avatar); if (pa) av.append(pa);
        const tx = el("span", "twtx"); tx.append(el("b", null, x.name || x.login), el("span", null, `${compact(x.viewers)} watching · ${String(x.title || "").slice(0, 90)}`));
        const add = el("button", "twadd" + (have() ? " on" : "")); add.type = "button"; twAddIcon(add, have()); add.title = have() ? "On your list" : `Add ${x.name || x.login} to Twitch`;
        add.addEventListener("click", async (e) => { e.stopPropagation(); if (have()) return; cfg.tv.twitch.logins = [...cfg.tv.twitch.logins, x.login]; add.classList.add("on"); twAddIcon(add, true); await writeCfg(); twitchCache.at = 0; twitchTick(); });
        row.addEventListener("click", () => watchStream(v));
        row.append(av, tx, add);
        return row;
      });
      return out.replaceChildren(back, ...(rows.length ? rows : [el("p", "fnote", "Nobody is live in this one right now.")]));
    }
    if (!L.cats) return out.replaceChildren();
    if (!L.cats.length) return out.replaceChildren(el("p", "fnote", L.error ? `Twitch didn’t answer as expected (${L.error}).` : "No game or category by that name."));
    out.replaceChildren(...L.cats.map((g) => {
      const row = el("button", "twcat"); row.type = "button"; row.title = `Who’s live in ${g.title}`;
      const art = el("span", "twart"); const pg = twPic(g.art); if (pg) art.append(pg);
      const tx = el("span", "twtx"); tx.append(el("b", null, g.title), el("span", null, g.viewers ? `${compact(g.viewers)} watching` : ""));
      row.append(art, tx);
      row.addEventListener("click", async () => {
        const my = ++twbTok; out.replaceChildren(el("p", "fnote", `Who’s live in ${g.title}…`));
        let r = null; try { r = await chrome.runtime.sendMessage({ ytv: "twitchGame", name: g.name }); } catch {}
        if (my !== twbTok || !ui) return;
        twbLast = { ...twbLast, game: (r && r.game) || g.title, streams: r && Array.isArray(r.live) ? r.live.filter((x) => x && /^[a-z0-9_]{2,25}$/.test(x.login)) : [] };
        drawTwBrowse(out);
      });
      return row;
    }));
  };
  const openTwBrowse = () => {
    if (!ui) return;
    closeFilter(); closeChanMenu();
    const pop = ui.twpop, head = el("h4"); head.append(el("b", null, "Live on Twitch"), el("span", "fcount", "Shift+E: find streamers"), iconBtn("x", "Close (Esc)", () => closeTwSearch(), "twx"));
    const q = el("input", "twq"); q.type = "search"; q.placeholder = "Game or category"; q.autocomplete = "off"; q.spellcheck = false; q.value = twbLast.q;
    const out = el("div", "twres");
    q.addEventListener("keydown", (e) => { e.stopPropagation(); if (e.key === "Escape") { e.preventDefault(); closeTwSearch(); } });
    q.addEventListener("input", () => {
      clearTimeout(twbT);
      const v = q.value.trim();
      if (v.length < 2) { twbLast = { q: q.value, cats: null, game: null, streams: null }; out.replaceChildren(); return; }
      twbT = setTimeout(async () => {
        const my = ++twbTok; out.replaceChildren(el("p", "fnote", "Searching…"));
        let r = null; try { r = await chrome.runtime.sendMessage({ ytv: "twitchCategories", q: v }); } catch {}
        if (my !== twbTok || !ui) return;
        twbLast = { q: q.value, cats: r && Array.isArray(r.found) ? r.found : [], error: r ? r.error : "no answer", game: null, streams: null };
        drawTwBrowse(out);
      }, 300);
    });
    pop.dataset.mode = "browse";
    pop.replaceChildren(head, q, out);
    drawTwBrowse(out);
    pop.hidden = false; ui.twsB.classList.add("open"); wake();
    setTimeout(() => q.focus({ preventScroll: true }), 0);
  };
  const toggleTwBrowse = () => (ui && !ui.twpop.hidden && ui.twpop.dataset.mode === "browse" ? closeTwSearch() : openTwBrowse());

  // ---- Settings, opened right over TV (no new tab, so full screen stays as it is). Esc or ✕ closes it.
  const openSettings = (hash = "") => { // (no page given: where you left off)
    if (!ui || staleCheck()) return;
    const w = ui.setFrame;
    if (!w.firstChild) {
      const box = el("div", "setbox"), bar = el("div", "setbar");
      bar.append(el("b", null, "YTV settings"), el("span", null, "Changes apply straight away"), btn("✕", "Close settings (Esc)", () => closeSettings(), "setx"));
      const f = document.createElement("iframe"); f.className = "setf"; f.title = "YTV settings";
      f.src = chrome.runtime.getURL("settings.html" + (/^#[\w-]{0,24}$/.test(hash) ? hash : ""));
      box.append(bar, f); w.append(box);
      w.onclick = (e) => { if (e.target === w) closeSettings(); };
    }
    w.hidden = false; ui.root.classList.add("show-set");
    if (ui.root.classList.contains("show-guide")) showGuide(false); // (the overview behind it closes: one thing at a time)
    closeGrid(); wake();
  };
  // Esc inside the settings page (its own frame) closes it too
  window.addEventListener("message", (e) => {
    const ORIGIN = new URL(chrome.runtime.getURL("")).origin; // (YTV's own settings page)
    if (e.origin !== ORIGIN || !ui || !e.data || e.data.ytvSettings !== "close") return;
    const f = ui.setFrame && ui.setFrame.querySelector("iframe"); if (!f || e.source !== f.contentWindow) return;
    closeSettings();
  });
  const closeSettings = () => {
    if (!ui || !ui.setFrame || ui.setFrame.hidden) return false;
    ui.setFrame.hidden = true; ui.setFrame.replaceChildren(); ui.root.classList.remove("show-set"); wake(); // (the page goes, so it costs nothing while closed)
    if (ui.root.classList.contains("show-guide")) showGuide(false); // closed: straight back to the video, not the overview it was opened from
    return true;
  };

  // ---- Info and Comments (no tabs: their keys or the buttons under the channel name open them)
  const comments = new Map(); // video id -> { list, next, cfg, off, failed, loading }
  // Twitch: the stream's title, LIVE, how long and how many watch; and below it, their past broadcasts to watch here
  const vodCache = new Map(); // login → { at, vods }
  const vodsOf = async (login) => {
    const hit = vodCache.get(login);
    if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.vods;
    let r = null; try { r = await chrome.runtime.sendMessage({ ytv: "twitchVods", login }); } catch {}
    const vods = (r && Array.isArray(r.vods) ? r.vods : []).filter((x) => x && /^\d{1,15}$/.test(x.id)).slice(0, 24);
    vodCache.set(login, { at: Date.now(), vods }); if (vodCache.size > 30) vodCache.delete(vodCache.keys().next().value);
    return vods;
  };
  const hms = (s) => { s = Math.max(0, s | 0); const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60); return h ? `${h}:${String(m).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}` : `${m}:${String(s % 60).padStart(2, "0")}`; };
  const whenAgo = (iso) => { const t = Date.parse(iso); if (!t) return ""; const d = Math.round((Date.now() - t) / 86400000); return d <= 0 ? "today" : d === 1 ? "yesterday" : d < 30 ? `${d} days ago` : `${Math.round(d / 30)} month${d < 45 ? "" : "s"} ago`; };
  const renderTwitchInfo = (v) => {
    const box = el("div", "desc twinfo");
    if (v.off) box.append(el("h3", null, v.channel), el("div", "twfacts", "Offline right now"));
    else {
      const live = el("div", "twfacts");
      const pill = el("span", "twpill"); pill.append(el("i"), document.createTextNode("LIVE"));
      live.append(pill, ...iconLine("x", [["clock", v.since ? `for ${liveFor(v.since)}` : ""], ["eye", v.viewers ? `${v.viewers.toLocaleString()} watching` : ""], ["game", v.game || ""]]).querySelectorAll(".fact"));
      box.append(el("h3", null, state.twVod && state.twVod.login === v.login ? `Watching a past broadcast · ${v.channel}` : v.title || ""), live);
      if (state.twVod && state.twVod.login === v.login) { const back = btn("● Back to live", "Back to the live stream", () => playTwitch(v)); back.classList.add("twback"); box.append(back); }
      else if (!(current() && current().login === v.login)) { const go = btn("● Watch live", `Watch ${v.channel} live`, () => { const i = state.queue.findIndex((x) => x.id === v.id); if (currentCol() && currentCol().twitch && i >= 0) goTo(i); else playTwitch(v); }); go.classList.add("twback"); box.append(go); }
    }
    // on your list or not: add them, or take them off (what's playing keeps playing until you switch)
    const onList = () => cfg.tv.twitch.logins.includes(v.login);
    const mb = el("button", "twmine"); mb.type = "button";
    // (a small icon at the top right: rarely needed; what it does is in its tooltip)
    // (not on your list: a clear Add button; once added it turns into a small bin at the top right)
    const drawMine = () => { const on = onList(), t = on ? `Remove ${v.channel} from Twitch` : `Add ${v.channel} to Twitch`; mb.replaceChildren(icon(on ? "trash-2" : "plus")); if (!on) mb.append(el("span", null, "Add to Twitch")); mb.title = t; mb.setAttribute("aria-label", t); mb.classList.toggle("on", on); mb.classList.toggle("big", !on); };
    mb.addEventListener("click", async () => {
      const had = onList();
      cfg.tv.twitch.logins = had ? cfg.tv.twitch.logins.filter((x) => x !== v.login) : [...cfg.tv.twitch.logins, v.login];
      if (had) cfg.tv.twitch.alerts = (cfg.tv.twitch.alerts || []).filter((x) => x !== v.login); // (no go-live notes for someone you took off)
      drawMine(); await writeCfg();
      twitchCache.at = 0; twitchTick(); browse.delete(TWITCH_ID);
    });
    drawMine(); box.append(mb);
    const head = el("div", "twvh", `Past broadcasts${v.off ? "" : " from " + v.channel}`), list = el("div", "twvods");
    list.append(el("p", "muted", "Loading…"));
    box.append(head, list);
    ui.pbody.replaceChildren(box);
    vodsOf(v.login).then((vods) => {
      if (!list.isConnected) return;
      if (!vods.length) { list.replaceChildren(el("p", "muted", "No past broadcasts to watch.")); return; }
      list.replaceChildren(...vods.map((x) => {
        const item = { id: "twv:" + x.id, tw: true, vod: x.id, login: v.login, channel: v.channel, title: x.title || "Past broadcast", thumb: x.thumb, len: hms(x.secs), age: whenAgo(x.at) };
        const row = el("button", "twvod" + (state.twVod && state.twVod.vod === x.id ? " on" : "")); row.type = "button"; row.title = x.title;
        const th = el("span", "vth"); const img = el("img"); img.alt = ""; img.loading = "lazy"; img.addEventListener("error", () => { img.style.visibility = "hidden"; });
        { const v = item; if (/^https:\/\/(static-cdn\.jtvnw\.net|vod-secure\.twitch\.tv|[\w-]+\.cloudfront\.net)\//.test(v.thumb || "")) img.src = v.thumb; } // Twitch's picture servers only
        th.append(img, el("span", "vlen", item.len));
        const tx = el("span", "vtx"); tx.append(el("b", null, item.title), el("span", null, [item.age, x.views ? `${Intl.NumberFormat(undefined, { notation: "compact" }).format(x.views)} views` : ""].filter(Boolean).join(" · ")));
        row.append(th, tx);
        row.addEventListener("click", () => { const base = v.off ? v : current() && current().tw && current().login === v.login ? current() : v; playTwitch(base, item); });
        return row;
      }));
      if (motionOn()) [...list.children].forEach((row, k) => { if (k >= 20) return; row.classList.add("cin"); row.style.animationDelay = `${k * 16}ms`; row.addEventListener("animationend", () => { row.classList.remove("cin"); row.style.animationDelay = ""; }, { once: true }); }); // (they come in one after another, as the comments do)
    });
  };
  // a line of facts, each with its small icon (Info)
  const iconLine = (cls, parts) => {
    const d = el("div", cls);
    parts.filter(([, t]) => t).forEach(([k, t], n) => { if (n) d.append(document.createTextNode(" · ")); const sp = el("span", "fact"), ic = el("span", "ico"); ic.append(icon(k)); sp.append(ic, document.createTextNode(t)); d.append(sp); });
    return d;
  };
  // ---- Continue watching: YouTube videos you started and didn't finish, from YTV or YouTube itself (lists show how far
  // you got on its own pictures). Not Twitch. Kept on this computer, the last 200.
  const PART_KEY = "ytv:partial";
  const partial = (() => { const o = lsGet(PART_KEY, {}); return o && typeof o === "object" ? o : {}; })();
  let partT = 0;
  const notePartial = (items) => {
    let changed = false;
    for (const v of items) {
      if (!v || v.tw || !ID_RE.test(v.id) || partial[v.id]) continue;
      const p = Number(v.progress) || 0;
      if (p >= 3 && p < fullPct()) { partial[v.id] = { v: slimV(v), p, at: Date.now() }; changed = true; }
    }
    if (!changed) return;
    const ids = Object.keys(partial); if (ids.length > 200) ids.sort((x, y) => partial[x].at - partial[y].at).slice(0, ids.length - 200).forEach((k) => delete partial[k]);
    clearTimeout(partT); partT = setTimeout(() => lsSet(PART_KEY, partial), 1500);
  };
  const unfinished = () => {
    const by = new Map();
    ghist.list.forEach((e, n) => { if (e && e.v && !e.v.tw) by.set(e.v.id, { v: e.v, colId: e.colId, at: e.at || n }); });
    for (const [id, x] of Object.entries(partial)) if (!by.has(id)) by.set(id, { v: x.v, colId: "", at: x.at, yp: x.p });
    const out = [];
    for (const x of by.values()) {
      const p = Math.max(progressOf(x.v), x.yp || 0), r = resumeOf(x.v.id);
      if (p >= fullPct() || seen.has(x.v.id) && p === 0 && !r) continue; // finished (or YTV doesn't know how far)
      if (p >= 3 || r > 20) out.push({ ...x, p });
    }
    return out.sort((a, b) => b.at - a.at).slice(0, 100);
  };
  // play any YouTube video right here, from where you were in it (it comes in right after what's playing)
  const playHere = (v, pct = 0) => {
    if (!resumeOf(v.id) && pct > 0) { const d = lenSecs(v.len); if (d) resumeAt[v.id] = Math.floor(d * pct / 100); }
    const col = currentCol();
    if (!col || col.twitch) { const ci = chans().findIndex((c) => !c.feed && !c.twitch); if (ci < 0) return; pendingFirst = { v, t: resumeOf(v.id), similar: false }; return tune(ci); }
    let i = state.queue.findIndex((x) => x.id === v.id);
    if (i < 0) { const hist = idsOfHistory(); state.queue.splice(state.pos + 1, 0, { ...v, nx: 1 }); fixHistory(hist); i = state.pos + 1; }
    played.delete(v.id); goTo(i);
  };
  // History rows: newest first, each video once. Continue watching: what you started and didn't finish (not Twitch).
  const contHide = new Set((lsGet("ytv:conthide", []) || []).filter((x) => typeof x === "string"));
  const histItems = () => { const seenIds = new Set(), out = []; for (let i = ghist.list.length - 1; i >= 0; i--) { const v = ghist.list[i].v; if (v && !seenIds.has(v.id)) { seenIds.add(v.id); out.push(v); } } return out; };
  const contItems = () => unfinished().filter((x) => !contHide.has(x.v.id)).map((x) => ({ ...x.v, progress: x.p }));
  const forgetHistory = (id) => {
    const cur = ghist.list[ghist.pos];
    ghist.list = ghist.list.filter((e) => e.v.id !== id);
    ghist.pos = cur ? ghist.list.lastIndexOf(cur) : ghist.list.length - 1;
    if (ghist.pos < 0) ghist.pos = ghist.list.length - 1;
    saveGhist();
  };
  // Info and Comments open at the top: each time you open them, and for each new video (a redraw of the same one keeps your place)
  const atTopOnOpen = (v) => { const k = state.panel + "|" + (v ? v.id : ""); if (ui.pbody._ik !== k) { ui.pbody._ik = k; ui.pbody.scrollTop = 0; } };
  // Info for a video that isn't playing (right-click → More from …): its creator's videos, with a Play button
  const infoVid = () => state.infoV || current();
  // a channel (from a search): its page in Info, the same way (a stand-in "video" that carries only who it is)
  // a channel's picture, from YouTube's own picture server only (anything else: no picture)
  const ytPic = (url) => { const yurl = String(url || ""); if (!/^https:\/\/yt3\.(ggpht|googleusercontent)\.com\//.test(yurl)) return null; const img = el("img"); img.alt = ""; img.loading = "lazy"; img.src = yurl; return img; };
  // a creator's name in a row: their page in Info (picture, subscribers, their videos), as for a channel from a search
  const openCreatorPage = async (v) => {
    let who = v.creator && /^(@[\p{L}\p{N}._-]{2,100}|channel\/UC[\w-]{20,24})$/u.test(v.creator) ? v.creator : state.ownerHandle[v.id] || "";
    if (!who) { try { const o = await ownerOf(v.id); who = (o && o.handle) || ""; } catch {} }
    if (!who) return toast("Couldn't find this creator's page");
    showChannelInfo({ creator: who, name: whoOf(v) || who, subs: "", avatar: "" });
  };
  const showChannelInfo = (ch) => showInfoFor({ id: "ch:" + ch.creator, isCh: true, creator: ch.creator, channel: ch.name, title: ch.name, subs: ch.subs || "", avatar: ch.avatar || "" }, null);
  const chanChip = (ch) => {
    const b = el("button", "xch"); b.type = "button"; b.title = `${ch.name}: their videos`;
    const av = el("span", "xav"), pic = ytPic(ch.avatar); if (pic) av.append(pic); else av.textContent = (ch.name || "?").slice(0, 1).toUpperCase();
    const tx = el("span", "xtx"); tx.append(el("b", null, ch.name), el("span", null, ch.subs || ""));
    b.append(av, tx); b.addEventListener("click", () => showChannelInfo(ch));
    return b;
  };
  const showInfoFor = (v, api) => {
    const cur = current();
    state.infoV = cur && cur.id === v.id ? null : v; state.infoOpen = api && api.open ? api.open : null;
    if (state.panel === "info") renderPanel(true); else showPanel("info");
  };
  const renderInfo = async () => {
    const v = infoVid();
    state.panelVid = v ? v.id : "";
    if (!v) return ui.pbody.replaceChildren(el("p", "empty", "Nothing playing."));
    if (state.twInfo && state.twInfo.tw) { const w = state.twInfo; return renderTwitchInfo(w); } // an offline streamer you picked
    if (v.tw) return renderTwitchInfo(v);
    setupBody(); // (scrolling and swiping the creator's videos work as in the list)
    if (ui.pbody._infoFor === v.id && ui.pbody.querySelector(":scope > .desc")) { drawCreatorVideos(v); return; } // same video: only its list changes (a swipe)
    ui.pbody._infoFor = v.id;
    if (v.isCh) { // a channel's page: who they are, then their videos
      const box = el("div", "desc chpage"), top = el("div", "chtop"), av = el("span", "xav big");
      const pic = ytPic(v.avatar); if (pic) av.append(pic); else av.textContent = (v.channel || "?").slice(0, 1).toUpperCase();
      const tx = el("div"); tx.append(el("h3", null, v.channel || ""), el("div", "subs", [v.creator.startsWith("@") ? v.creator : "", v.subs].filter(Boolean).join(" · ")));
      top.append(av, tx); box.append(top);
      ui.pbody.replaceChildren(box, creatorBox()); drawCreatorVideos(v); atTopOnOpen(v);
      return;
    }
    const box = el("div", "desc");
    const subsLine = el("div", "subs"); // (its line is there from the start, empty: nothing jumps when it arrives)
    box.append(el("h3", null, v.title || ""), iconLine("by", [["user", whoOf(v)], ["cal", v.age], ["clock", v.len]]), subsLine);
    if (state.infoV && state.infoV === v) { // (not what's playing: one click plays it)
      const go = btn("", "Play this video", () => { const x = state.infoV, open = state.infoOpen; state.infoV = null; state.infoOpen = null; if (open) open(); else playHere(x); }, "ipl");
      const ic = el("span", "mic"); ic.append(icon("play")); go.append(ic, el("span", null, "Play now")); box.append(go);
    }
    const o0 = ownerNow(v.id);
    if (o0) { const parts0 = [["subs", o0.subs], ["eye", o0.views]].filter(([, t]) => t); if (parts0.length) { subsLine.replaceChildren(...iconLine("subs", parts0).childNodes); subsLine.classList.add("in", "now"); } }
    ownerInfo(v.id).then((o) => { if (o && o.handle && !v.creator) { state.ownerHandle[v.id] = o.handle; const ks = Object.keys(state.ownerHandle); if (ks.length > 200) delete state.ownerHandle[ks[0]]; } if (ui && state.panel === "info") drawCreatorVideos(v); if (!ui || !o || !subsLine.isConnected) return; const parts = [["subs", o.subs], ["eye", o.views]].filter(([, t]) => t); if (parts.length) { subsLine.replaceChildren(...iconLine("subs", parts).childNodes); subsLine.classList.add("in"); } });
    // a long description starts folded to a few lines, so the creator's videos below are in view
    const body = el("div", "dtx clamp"); descInto(body, state.desc[v.id] || "Loading description…", v.id);
    // (it opens and folds smoothly: its height glides)
    const moreB = btn("", "Show the whole description", () => {
      const h0 = body.offsetHeight, folding = !body.classList.contains("clamp");
      for (const a of body.getAnimations()) a.cancel();
      body.classList.toggle("clamp", folding); moreB.classList.toggle("open", !folding); moreB.title = folding ? "Show the whole description" : "Fold the description";
      if (!motionOn()) return;
      const h1 = body.offsetHeight, ms = Math.round(Math.min(360, 170 + Math.abs(h1 - h0) * 0.2));
      body.style.overflow = "hidden";
      const an = body.animate([{ height: h0 + "px" }, { height: h1 + "px" }], { duration: ms, easing: "cubic-bezier(.4,0,.2,1)" });
      an.onfinish = an.oncancel = () => { body.style.overflow = ""; };
    }, "dmore"); moreB.hidden = true; moreB.append(icon("chevron")); moreB.setAttribute("aria-label", "Show more");
    const fold = () => requestAnimationFrame(() => { if (!body.isConnected) return; moreB.hidden = !(body.classList.contains("clamp") ? body.scrollHeight > body.clientHeight + 4 : true); });
    box.append(body, moreB); fold();
    ui.pbody.replaceChildren(box, creatorBox()); drawCreatorVideos(v); atTopOnOpen(v); // always opens at the top (the list's own place is kept for when you go back)
    if (state.desc[v.id] === undefined) {
      const d = await descriptionOf(v.id);
      state.desc[v.id] = d || "This video has no description.";
      const ks = Object.keys(state.desc); if (ks.length > 60) for (const k of ks.slice(0, ks.length - 60)) delete state.desc[k]; // keep the last few only
      if (ui && state.panel === "info" && infoVid() && infoVid().id === v.id) { descInto(body, state.desc[v.id], v.id); fold(); }
    }
  };
  // ---- under Info: the creator's own videos, Latest or Popular (as on their channel), loading more as you scroll down
  const cvCache = new Map(); // creator|sort → { items, more, busy, done }
  const cvState = { list: null };
  if (!state.ownerHandle) state.ownerHandle = {};
  const cvSortBy = new Map(); // video → Latest or Popular, as you last had it on that video (Latest the first time)
  const cvSort = () => { const v = infoVid(); return (v && cvSortBy.get(v.id)) || "latest"; };
  const cvCreator = (v) => { const c = SW.normalizeCreator ? SW.normalizeCreator(v.creator || "") : v.creator; return /^(@|channel\/UC)/.test(c || "") ? c : state.ownerHandle[v.id] || ""; };
  const creatorBox = () => {
    const box = el("div", "cvbox");
    const seg = el("div", "cvseg"); seg.setAttribute("role", "tablist");
    for (const [k, label] of [["latest", "Latest"], ["popular", "Popular"]]) {
      const b = el("button", null, label); b.type = "button"; b.dataset.k = k; b.setAttribute("role", "tab");
      b.addEventListener("click", () => { const v = infoVid(); if (!v) return; cvSortBy.set(v.id, k); if (cvSortBy.size > 300) cvSortBy.delete(cvSortBy.keys().next().value); drawCreatorVideos(v); });
      seg.append(b);
    }
    const head = el("div", "cvhead"); head.append(el("b", "cvt", "Videos"), seg);
    const ld = el("div", "cvload"); ld.hidden = true;
    box.append(head, el("div", "list cvlist"), ld, el("p", "cvnote", ""));
    return box;
  };
  const drawCreatorVideos = (v) => {
    const box = ui && ui.pbody.querySelector(":scope > .cvbox"); if (!box || !v || v.tw) return;
    const sort = cvSort(), who = cvCreator(v);
    for (const b of box.querySelectorAll(".cvseg button")) { const on = b.dataset.k === sort; b.classList.toggle("on", on); b.setAttribute("aria-selected", String(on)); }
    box.querySelector(".cvt").textContent = whoOf(v) ? `More from ${whoOf(v)}` : "Videos";
    const note = box.querySelector(".cvnote"), list = box.querySelector(".cvlist");
    if (!who) { note.textContent = "Finding the channel…"; list.replaceChildren(); return; }
    const key = who + "|" + sort;
    let L = cvCache.get(key);
    if (!L) { L = { items: [], more: null, busy: false, done: false, started: false }; cvCache.set(key, L); while (cvCache.size > 12) cvCache.delete(cvCache.keys().next().value); }
    cvState.list = L;
    if (list.dataset.key !== key) { list.dataset.key = key; list.replaceChildren(); }
    if (!L.started) { cvMore(v, L, key); }
    const shown = L.items.filter((x) => !removed.has(x.id));
    reconcile(list, shown, "creator", null, true);
    // (new ones come in one after another, top to bottom, like the comments)
    if (!list._had || list._hadKey !== key) { list._had = new Set(); list._hadKey = key; }
    let k = 0;
    for (const w of list.children) {
      const id = w.dataset.id; if (!id || list._had.has(id)) continue; list._had.add(id);
      if (!motionOn() || k >= 20) continue;
      w.classList.add("cin"); w.style.animationDelay = `${k++ * 16}ms`;
      w.addEventListener("animationend", () => { w.classList.remove("cin"); w.style.animationDelay = ""; }, { once: true });
    }
    for (const w of list.children) w.classList.toggle("curw", w.dataset.id === v.id);
    note.textContent = L.busy ? (shown.length ? "Loading more…" : "Loading…") : !shown.length && L.done ? "Nothing here." : "";
  };
  const cvMore = async (v, L, key) => {
    if (L.busy || L.done) return;
    L.busy = true; L.started = true;
    const who = key.split("|")[0], sort = key.split("|")[1];
    const ld = ui && ui.pbody.querySelector(".cvload"); if (ld && L.items.length) ld.hidden = false; // (more on its way: a loader at the end)
    let pg = { videos: [], more: null };
    try { pg = L.more ? await SW.yt.moreVideos(L.more) : await SW.yt.channelVideos(who, sort); } catch {}
    if (ld) ld.hidden = true;
    if (v.isCh && (pg.avatar || pg.subs) && (!v.avatar || !v.subs)) { // a channel page opened from a row: its picture and subscribers, now known
      if (!v.avatar && pg.avatar) v.avatar = pg.avatar; if (!v.subs && pg.subs) v.subs = pg.subs;
      const top = ui && ui.pbody._infoFor === v.id ? ui.pbody.querySelector(".chpage .chtop") : null;
      if (top) {
        const av = top.querySelector(".xav"), pic = ytPic(v.avatar); if (av && pic && !av.querySelector("img")) { av.textContent = ""; av.append(pic); }
        const sb = top.querySelector(".subs"); if (sb) sb.textContent = [v.creator.startsWith("@") ? v.creator : "", v.subs].filter(Boolean).join(" · ");
      }
    }
    const have = new Set(L.items.map((x) => x.id));
    for (const x of pg.videos || []) if (x && !have.has(x.id)) { have.add(x.id); L.items.push({ ...x, channel: x.channel || v.channel, creator: x.creator || who }); }
    L.more = pg.more || null; L.done = !L.more; L.busy = false;
    const cur = infoVid();
    if (ui && state.panel === "info" && cur && cvCreator(cur) === who && cvSort() === sort) drawCreatorVideos(cur);
  };
  // near the bottom of Info: the next page
  const cvScroll = () => {
    if (!ui || state.panel !== "info" || !cvState.list) return;
    const b = ui.pbody; if (b.scrollHeight - b.scrollTop - b.clientHeight > Math.max(900, b.clientHeight * 1.6)) return;
    const v = infoVid(), L = cvState.list; if (!v || L.busy || L.done) return;
    const list = b.querySelector(".cvlist"); if (list && list.dataset.key) cvMore(v, L, list.dataset.key);
  };
  const renderComments = () => {
    const v = current();
    state.panelVid = v ? v.id : "";
    if (!v) return ui.pbody.replaceChildren(el("p", "empty", "Nothing playing."));
    if (v.tw) return renderTwitchChatPanel(v); // a stream's chat, YTV style
    setupBody(); // (pulling past the end loads more comments, as in the list)
    const comBox = el("div", "coms");
    ui.pbody.replaceChildren(comBox); atTopOnOpen(v); // always opens at the top (the list's own place is kept for when you go back)
    loadComments(v, comBox);
  };
  const fetchComments = (v) => { // also called quietly after ~10 s of watching so the tab opens ready
    let entry = comments.get(v.id);
    if (entry) return entry;
    entry = { list: [], next: "", loading: true };
    comments.set(v.id, entry);
    entry.p = (async () => {
      try {
        const res = await SW.yt.commentsFor(await watchPage(v.id), null);
        Object.assign(entry, { list: res.comments, next: res.next, cfg: res.cfg, off: !!res.off, failed: !!res.failed, loading: false });
      } catch { Object.assign(entry, { failed: true, loading: false }); }
      entry.p = null;
      if (comments.size > 20) comments.delete(comments.keys().next().value);
    })();
    return entry;
  };
  let comPull = null;
  const loadComments = async (v, boxEl) => {
    let entry = comments.get(v.id);
    // (only new comments are added: the ones you see stay put, and the new ones come in one after another, top to bottom)
    const made = [];
    const draw = () => {
      if (!ui || state.panel !== "comments" || !current() || current().id !== v.id || !boxEl.isConnected) return;
      for (const n of [...boxEl.children]) if (!n.classList.contains("com")) n.remove();
      if (!entry || (entry.loading && !entry.list.length)) boxEl.append(el("p", "muted", "Loading comments…"));
      else if (entry.off) boxEl.append(el("p", "muted", "Comments are turned off for this video."));
      else if (!entry.list.length) boxEl.append(el("p", "muted", entry.failed ? "YouTube didn’t send the comments. Try again in a moment." : "No comments yet."));
      const list = entry ? entry.list : [];
      if (made.length > list.length || made.some((n, k) => n._c !== list[k])) { for (const n of made) n.remove(); made.length = 0; }
      let k = 0;
      for (let i = made.length; i < list.length; i++, k++) {
        const c = list[i], item = el("div", "com"); item._c = c;
        const head = el("div", "ch");
        head.append(el("b", null, c.author || "Someone"), el("span", null, [c.age, c.likes && `👍 ${c.likes}`].filter(Boolean).join(" · ")));
        const ct = el("div", "ct"); descInto(ct, c.text || "", v.id); // (times in a comment go there too, as in the description)
        item.append(head, ct);
        if (motionOn() && k < 20) { item.classList.add("cin"); item.style.animationDelay = `${k * 16}ms`; item.addEventListener("animationend", () => { item.classList.remove("cin"); item.style.animationDelay = ""; }, { once: true }); }
        boxEl.append(item); made.push(item);
      }
      if (entry && entry.next && !entry.off && !pullK("list")) { // (pulling past the end loads more; with pulling off, a button)
        const more = btn(entry.loading ? "Loading…" : "Load more comments", "Load more comments", () => loadMore());
        more.disabled = !!entry.loading;
        boxEl.append(more);
      }
    };
    const loadMore = async () => {
      if (!entry || entry.loading) return 0;
      entry.loading = true; draw();
      const res = await SW.yt.commentsFor("", entry);
      entry.loading = false;
      entry.list.push(...res.comments); entry.next = res.next; entry.failed = !!res.failed && !entry.list.length;
      draw();
      return res.comments.length;
    };
    comPull = { id: v.id, can: () => !!(entry && entry.next && !entry.off && !entry.loading), load: loadMore };
    if (entry && entry.failed && !entry.list.length && !entry.loading) { comments.delete(v.id); entry = null; } // opening the tab again retries
    if (!entry) { fetchComments(v); entry = comments.get(v.id); }
    draw();
    if (entry.p) { await entry.p; draw(); }
  };

  // ---- tabs: Feed · channels you pinned · the channel you're looking at (▾ picks any) · topics you're exploring · +
  // An underline slides to the selected tab; a red dot marks what's playing.
  // The main tab is the channel that's playing (or, while your Feed plays, the last one that did); its ▾ lists every
  // channel. A channel you open from there gets its own tab, on the far right, with a ✕ to close it.
  const mainChan = () => {
    const pl = chanById(state.colId);
    const ownTab = pl && (pinned().includes(pl.id) || (state.openChans || []).includes(pl.id));
    if (!cfg.tv.chanMenu) return pl && !pl.feed && !ownTab ? pl : null; // no ▾ tab: just the channel that's on, when it has no tab of its own
    if (ownTab) { // it plays in its own tab: the ▾ tab stays as it was, so no tab jumps
      const lm = chanById(state.lastMain);
      if (lm && lm.id !== pl.id && !lm.feed) return lm;
      const other = chans().find((c) => !c.feed && c.id !== pl.id && !pinned().includes(c.id) && !(state.openChans || []).includes(c.id));
      if (other) { state.lastMain = other.id; return other; }
    }
    if (pl && !pl.feed) { state.lastMain = pl.id; return pl; }
    return chanById(state.lastMain) || chans().find((c) => !c.feed);
  };
  const pinned = () => (cfg ? cfg.tv.pins : []).filter((id) => id !== FEED_ID && chanById(id));
  let tabsSig = "";
  const tabSeq = [].concat(lsGet("ytv:tabseq", [])).filter((k) => typeof k === "string").slice(0, 40); // the order of the tabs: as opened, or as you dragged them
  const moveIndicator = () => {
    if (!ui) return;
    const sel = ui.ptabs.querySelector('.tab[aria-selected="true"]'), ind = ui.tabInd;
    if (!sel) { ind.style.opacity = "0"; return; }
    ind.style.opacity = "1";
    ind.style.width = sel.offsetWidth + "px";
    ind.style.transform = `translateX(${sel.offsetLeft}px)`;
    const box = ui.ptabs, l = sel.offsetLeft, r = l + sel.offsetWidth;
    if (l < box.scrollLeft || r > box.scrollLeft + box.clientWidth) box.scrollTo({ left: l - 24, behavior: motionOn() ? "smooth" : "auto" });
  };
  const setPins = async (ids) => { cfg.tv.pins = ids.slice(0, 8); tabsSig = ""; renderTabs(); await writeCfg(); };
  const closeXtab = (xid) => {
    state.xtabs = (state.xtabs || []).filter((x) => x.id !== xid);
    if (state.panel === "x:" + xid) state.panel = playingTab();
    if (state.panel === "info" && state.infoV && state.infoV.isCh) { state.infoV = null; state.panel = playingTab(); } // (a channel's page from that search: it goes with it)
    saveSession(); tabsSig = ""; renderPanel(true);
  };
  const openChan = (id) => { // a channel gets a tab of its own (unless it has one already)
    const m = mainChan();
    if (!id || id === FEED_ID || (m && m.id === id) || pinned().includes(id)) return;
    state.openChans = [...(state.openChans || []).filter((x) => x !== id), id];
  };
  const closeTab = (id) => { // a ✕: the tab goes; if you were on it, you're back on what's playing
    state.openChans = (state.openChans || []).filter((x) => x !== id);
    if (state.panel === "src:" + id) state.panel = playingTab();
    tabsSig = ""; if (isListTab(state.panel)) renderPanel(true); else renderTabs();
  };
  // Drag a tab sideways to move it: the others make room as you go, and the order is kept.
  const tabDrag = (b, e) => {
    if (e.button !== 0 || !b.dataset.k || b.classList.contains("add") || !b.classList.contains("pin") && !b.classList.contains("xtab")) return;
    const kind = b.dataset.k.startsWith("src:") ? "src" : "x"; // channels move among channels, topics among topics
    const others = () => [...ui.ptabs.querySelectorAll(".tab.pin, .tab.xtab")].filter((t) => (t.dataset.k.startsWith("src:") ? "src" : "x") === kind);
    const x0 = e.clientX, zoom = (cfg.tv.uiScale || 100) / 100;
    let on = false, target = -1;
    const move = (ev) => {
      const dx = (ev.clientX - x0) / zoom;
      if (!on) { if (Math.abs(dx) < 6) return; on = true; b.classList.add("tdrag"); try { b.setPointerCapture(e.pointerId); } catch {} }
      b.style.transform = `translateX(${dx}px)`;
      const list = others(), mid = b.getBoundingClientRect().left + b.getBoundingClientRect().width / 2;
      const from = list.indexOf(b); target = from;
      list.forEach((t, i) => {
        if (t === b) return;
        const r = t.getBoundingClientRect(), c = r.left + r.width / 2, w = b.getBoundingClientRect().width;
        let shift = 0;
        if (i > from && mid > c) { shift = -w; target = Math.max(target, i); }
        if (i < from && mid < c) { shift = w; target = Math.min(target, i); }
        t.classList.add("tshift"); t.style.transform = shift ? `translateX(${shift / zoom}px)` : "";
      });
    };
    const up = () => {
      window.removeEventListener("pointermove", move, true); window.removeEventListener("pointerup", up, true); window.removeEventListener("pointercancel", up, true);
      if (!on) return;
      b._dragged = true; setTimeout(() => { b._dragged = false; }, 0);
      const list = others(), from = list.indexOf(b);
      for (const t of list) { t.classList.remove("tshift", "tdrag"); t.style.transform = ""; }
      if (target >= 0 && target !== from) {
        const keys = list.map((t) => t.dataset.k), [k] = keys.splice(from, 1); keys.splice(target, 0, k);
        for (const kk of keys) { const i = tabSeq.indexOf(kk); if (i >= 0) tabSeq.splice(i, 1); }
        tabSeq.push(...keys); lsSet("ytv:tabseq", tabSeq);
        // channel tabs: their new order becomes the channels' order (the numbers follow, as when you drag in the overview)
        const moved = keys.filter((kk) => kk.startsWith("src:")).map((kk) => kk.slice(4));
        const all = SW.tvOrder(cfg.tv), slots = all.map((id, i) => (moved.includes(id) ? i : -1)).filter((i) => i >= 0);
        if (moved.length > 1 && slots.length === moved.length) { slots.forEach((slot, n) => { all[slot] = moved[n]; }); cfg.tv.order = all; dropChans(); writeCfg(); }
        tabsSig = ""; renderTabs();
      }
    };
    window.addEventListener("pointermove", move, true); window.addEventListener("pointerup", up, true); window.addEventListener("pointercancel", up, true);
  };
  const renderTabs = () => {
    if (!ui || !cfg) return;
    const main = mainChan(), pins = pinned().filter((id) => !main || id !== main.id), n = feedLen(), kind = tabKind(state.panel);
    state.openChans = (state.openChans || []).filter((id) => chanById(id) && !pins.includes(id) && (!main || id !== main.id));
    ui.clearB.hidden = state.panel !== FEED_TAB || !n;
    ui.refB.hidden = !canPull(kind);
    ui.twsB.hidden = state.panel !== "src:" + TWITCH_ID;
    if (ui.twsB.hidden) closeTwSearch();
    updateFilterUi();
    const sig = [state.panel, state.colId, !!state.stay, n, state.stay ? state.stay.query : "", (state.xtabs || []).map((x) => x.id + x.query).join(","),
      pins.join(","), state.openChans.join(","), main ? main.id + main.name : "", chans().map((c) => c.name).join(","), state.bump ? 1 : 0].join("~");
    if (sig !== tabsSig) {
      tabsSig = sig;
      const mk = (id, title, parts, cls = "tab") => {
        const b = el("button", cls); b.type = "button"; b.title = title; b._id = id;
        b.dataset.k = id === "explore" || id.startsWith("x:") ? "q:" + (id === "explore" ? state.stay.query : (xtabOf(id) || {}).query) : id;
        b.setAttribute("role", "tab"); b.setAttribute("aria-selected", String(state.panel === id));
        b.append(...parts);
        // a middle click closes a tab that can close (Settings → Swiping & lists)
        b.addEventListener("mousedown", (e) => { if (e.button === 1 && cfg.tv.tabMiddleClose) e.preventDefault(); }); // no auto-scroll
        b.addEventListener("auxclick", (e) => { if (e.button === 1 && cfg.tv.tabMiddleClose && b._close) { e.preventDefault(); e.stopPropagation(); b._close(); } });
        b.addEventListener("pointerdown", (e) => tabDrag(b, e));
        b.addEventListener("click", (e) => {
          if (b._dragged) { b._dragged = false; return; } // that was a drag, not a click
          if (b.classList.contains("chtab") && cfg.tv.chanMenu && state.panel === id) return toggleChanMenu(b, "view"); // the selected main tab opens the channel list
          if (e.detail > 1) return; // (the second click of a double-click: that's below)
          closeChanMenu(); showPanel(id); if (e.detail > 0) b.blur();
        });
        // a double-click: that tab's first video plays (on Twitch, its first live stream)
        b.addEventListener("dblclick", (e) => { if (e.target.closest && e.target.closest(".tx")) return; e.preventDefault(); e.stopPropagation(); closeChanMenu(); if (state.panel !== id) showPanel(id); playFirstInTab(id); });
        return b;
      };
      const closable = (b, fn) => { b._close = fn; return b; };
      const x = (title, fn) => { const s = el("span", "tx"); s.append(icon("x")); s.title = title; s.setAttribute("role", "button"); s.addEventListener("click", (e) => { e.stopPropagation(); fn(); }); return s; };
      const live = (id) => (id === state.colId && !state.stay ? [el("span", "live")] : []);
      const cnt = el("span", "cnt" + (state.bump ? " bump" : ""), String(n));
      state.bump = false;
      const ti = (id, name) => (cfg.tv.tabIcons && CHAN_ICON[id] ? [chanIcon(id, "tico"), el("span", "tl sr", name)] : [el("span", "tl", name)]); // icon tabs keep their name for the tooltip and screen readers
      const feed = mk(FEED_TAB, `${nameOf(FEED_ID)}: your own list`, [...(onFeed() && !state.stay ? [el("span", "live")] : []), ...ti(FEED_ID, nameOf(FEED_ID))]); void cnt;

      const first = [];
      if (main) {
        const car = el("span", "car"); car.append(icon("chevron"));
        car.addEventListener("click", (e) => { e.stopPropagation(); toggleChanMenu(car.parentNode, "view"); });
        first.push(cfg.tv.chanMenu ? mk("src:" + main.id, `${main.num}  ${main.name} — ▾ opens another channel`, [...live(main.id), ...ti(main.id, main.name), car], "tab chtab")
          : mk("src:" + main.id, `${main.num}  ${main.name}`, [...live(main.id), ...ti(main.id, main.name)], "tab"));
      }
      const rest = [];
      for (const id of pins) {
        const c = chanById(id);
        const close = () => { setPins(cfg.tv.pins.filter((p) => p !== id)); closeTab(id); };
        rest.push(closable(mk("src:" + id, `${c.num}  ${c.name}`, [...live(id), ...ti(id, c.name), x(`Close ${c.name}`, close)], "tab pin"), close));
      }
      for (const id of state.openChans) {
        const c = chanById(id);
        rest.push(closable(mk("src:" + id, `${c.num}  ${c.name}`, [...live(id), ...ti(id, c.name), x(`Close ${c.name}`, () => closeTab(id))], "tab pin"), () => closeTab(id)));
      }
      const xtab = (id, q, isLive, close, title) => { const s = icon("search"); s.classList.add("si"); return closable(mk(id, title, [...(isLive ? [el("span", "live")] : []), s, el("span", "tl", q), x("Close this topic", close)], "tab xtab"), close); };
      if (state.stay) rest.push(xtab("explore", String(state.stay.query || "").slice(0, 40), true, () => endTopic(), `Exploring “${state.stay.query}” (playing)`));
      for (const t of state.xtabs || []) rest.push(xtab("x:" + t.id, String(t.query).slice(0, 40), false, () => closeXtab(t.id), `“${t.query}”: pick a video to carry on exploring it`));
      const plus = el("button", "tab add"); plus.type = "button"; plus.title = "Pin a channel as a tab"; plus.append(icon("plus"));
      plus.addEventListener("click", (e) => { e.stopPropagation(); toggleChanMenu(plus, "pin"); });
      // the other tabs keep the order you opened them in: a new one always appears on the far right
      const keyOf = (b) => b.dataset.k, present = new Set(rest.map(keyOf));
      for (let k = tabSeq.length - 1; k >= 0; k--) if (!present.has(tabSeq[k])) tabSeq.splice(k, 1); // closed tabs forget their place
      for (const b of rest) if (!tabSeq.includes(keyOf(b))) tabSeq.push(keyOf(b));
      lsSet("ytv:tabseq", tabSeq);
      // channels in their channel order (as in the overview, G); topics after them, in the order you opened them
      const num = (b) => { const k = keyOf(b); if (!k.startsWith("src:")) return Infinity; const c = chanById(k.slice(4)); return c ? c.num : Infinity; };
      const chTabs = [...first, ...rest.filter((b) => keyOf(b).startsWith("src:"))].sort((a, b) => num(a) - num(b));
      const topics = rest.filter((b) => !keyOf(b).startsWith("src:")).sort((a, b) => tabSeq.indexOf(keyOf(a)) - tabSeq.indexOf(keyOf(b)));
      ui.ptabs.replaceChildren(feed, ...chTabs, ...topics, plus, ui.tabInd);
    }
    if (ui.vgrid && !ui.vgrid.hidden && isListTab(state.panel) && state.panel !== grid.tab) selectGridTab(state.panel); // (a tab picked in the list panel shows in the grid too)
    syncGridTabs();
    requestAnimationFrame(moveIndicator);
  };
  // The ▾ list of channels: look at one's videos here without changing what's playing. From the +, it pins one as a tab.
  const closeChanMenu = () => { if (ui && ui.chmenu.classList.contains("on")) { ui.chmenu.classList.remove("on"); setTimeout(() => ui && !ui.chmenu.classList.contains("on") && (ui.chmenu.hidden = true), 160); } };
  const toggleChanMenu = (anchor, mode) => {
    const m = ui.chmenu;
    if (m.classList.contains("on") && m.dataset.mode === mode) return closeChanMenu();
    m.dataset.mode = mode;
    const pins = cfg.tv.pins;
    const items = chans().filter((c) => !c.feed).map((c) => {
      const isPin = pins.includes(c.id);
      const b = el("button", "cm" + (mode === "view" && "src:" + c.id === state.panel ? " sel" : "") + (mode === "pin" && isPin ? " sel" : "")); b.type = "button";
      b.append(el("span", "n", String(c.num)), ...(CHAN_ICON[c.id] ? [chanIcon(c.id, "cmi")] : []), el("span", "nm", c.name), ...(c.id === state.colId ? [el("span", "live")] : []), ...(mode === "pin" ? [el("span", "ck", isPin ? "✓" : "")] : []));
      b.addEventListener("click", () => {
        if (mode === "pin") { const g = m.classList.contains("ingrid"); closeChanMenu(); setPins(isPin ? pins.filter((p) => p !== c.id) : [...pins, c.id]); if (!isPin) { if (g) { renderTabs(); selectGridTab("src:" + c.id); } else showPanel("src:" + c.id); } return; }
        closeChanMenu(); openChan(c.id); showPanel("src:" + c.id);
      });
      return b;
    });
    const head = el("div", "mh", mode === "pin" ? "Pin a channel as a tab" : "Look at a channel");
    const ov = el("button", "cm more"); ov.type = "button"; ov.append(el("span", "n", "▦"), el("span", "nm", "Channel overview"));
    ov.addEventListener("click", () => { closeChanMenu(); showGuide(true); });
    m.replaceChildren(head, ...items, el("div", "sep"), ov);
    // (from the ∨ menu's + it opens over the ∨ menu; from the list's tabs, in the list panel)
    const inGrid = !!(ui.vgrid && ui.vgrid.contains(anchor)), host = inGrid ? ui.root : ui.root.querySelector(".panel");
    if (m.parentNode !== host) host.append(m);
    m.classList.toggle("ingrid", inGrid);
    const z = inGrid ? (cfg ? cfg.tv.uiScale : 100) / 100 : 1;
    const r = anchor.getBoundingClientRect(), pr = host.getBoundingClientRect();
    m.style.left = `${Math.max(8, Math.min((r.left - pr.left) / z, pr.width / z - 258))}px`; m.style.top = `${(r.bottom - pr.top) / z + 6}px`;
    m.hidden = false; void m.offsetWidth; m.classList.add("on");
    const sel = m.querySelector(".cm.sel") || m.querySelector(".cm"); sel && sel.focus();
  };
  // A video in another channel's tab: play it there and carry on with that channel.
  // What you lined up to play next (swiped, or A) comes along when you click a video in another tab: it stays next
  // in line after that video, wherever it plays.
  const takeNx = (exceptId) => state.queue.slice(state.pos + 1).filter((x) => x.nx && !x.tw && x.id !== exceptId && !played.has(x.id));
  const putNx = (list, at = state.pos + 1) => {
    const on = state.queue[state.pos]; if (list && on) list = list.filter((x) => x.id !== on.id); // (never twice: not the one that's on)
    if (!list || !list.length) return;
    const ids = new Set(list.map((x) => x.id));
    state.queue = state.queue.filter((x, i) => i <= state.pos || !ids.has(x.id));
    state.queue.splice(Math.min(at, state.queue.length), 0, ...list.map((x) => ({ ...x, nx: 1 })));
  };
  const stayInChannel = (c, v) => {
    if (!c) return;
    const idx = chans().findIndex((x) => x.id === c.id);
    if (idx < 0) return;
    if (c.id === state.colId) {
      if (state.stay) return playFromMain(v);
      removed.delete(v.id); played.delete(v.id);
      const at = state.queue.findIndex((x) => x.id === v.id);
      if (at >= 0) return jumpTo(at);
      state.queue.splice(state.pos + 1, 0, { ...v });
      return goTo(state.pos + 1);
    }
    state.carryNx = c.twitch ? null : takeNx(v.id); // (a stream list can't hold YouTube videos: they stay where they were)
    pendingFirst = { v, t: v.tw ? 0 : resumeOf(v.id), similar: false }; // (where you were in it, if you watched some before)
    const seen = browse.get(c.id);
    pendingLineup = seen && seen.items.length ? { id: c.id, items: seen.items.slice() } : null;
    tune(idx);
  };
  // A video in your Feed while something else plays: the Feed starts with it.
  const playFeedFrom = (v) => {
    if (state.colId !== FEED_ID) state.carryNx = takeNx(v.id);
    feedStore = [v, ...feedStore.filter((x) => x.id !== v.id)];
    writeFeed();
    delete state.mem[FEED_ID];
    tune(0);
  };
  // From the list you left behind: pick a video there and the topic closes, then it plays.
  const playFromMain = (v) => {
    state.pickedId = v && v.id;
    if (!state.stay) return;
    state.from = null;
    const nx = takeNx(v.id).map((x) => ({ ...x, nx: 1 })), nxIds = new Set(nx.map((x) => x.id));
    state.base = [v, ...nx, ...(state.base || []).filter((x) => x.id !== v.id && !nxIds.has(x.id))];
    backToMix();
  };
  const renderPanel = (fresh = false) => {
    if (!ui) return;
    const p = state.panel || "";
    renderTabs();
    if (p === "info") return renderInfo();
    if (p === "comments") return renderComments();
    if (isListTab(p)) {
      setupBody();
      const box = ui.pbody.querySelector(":scope > .lbox");
      // the same list redrawn (a video picked, one moved, watched ones folding away): every row glides to its new place
      if (!fresh && box && box.dataset.tab === p && !state.quiet && !dragging) { flipping = true; try { flipList(() => drawList(p, fresh), 320); } finally { flipping = false; } }
      else drawList(p, fresh);
    }
  };
  // Lists redraw at most once per frame, however many changes come in.
  let panelRaf = 0;
  // (a row or tile you're swiping right now is never redrawn under your fingers: moving it would drop your swipe.
  // The redraw waits until it has settled)
  let swipeRow = null, panelWait = 0;
  const midSwipe = () => !!(swipeRow && swipeRow.isConnected && performance.now() - (swipeRow._user || 0) < 400 && Math.abs(swipeRow.scrollLeft - (swipeRow._R || 0)) > 2 && !busyRows.has(swipeRow));
  const schedulePanel = () => {
    if (!ui || panelRaf) return;
    panelRaf = requestAnimationFrame(() => {
      panelRaf = 0;
      if (!ui) return;
      if (midSwipe()) { clearTimeout(panelWait); panelWait = setTimeout(schedulePanel, 140); return; }
      try { if (isListTab(state.panel)) renderPanel(false); else renderTabs(); } catch (err) { logErr("list", err); }
      try { if (gridShown()) drawGrid(); } catch (err) { logErr("grid", err); } // (the grid shows the same list) // (one bad row never breaks the list for good)
      });
  };
  const refreshList = () => schedulePanel();
  const chs = { sticky: false, on: false, key: "", cur: -1, t: 0, hover: false }; // (the chapters strip, see further down)
  const tabOrder = (id) => (ui ? [...ui.ptabs.children].filter((b) => b._id && !b.classList.contains("add")).map((b) => b._id).indexOf(id) : -1);
  const slideIn = (node, dir) => {
    if (!node || !dir || !motionOn() || ecoOn() || state.quiet) return;
    node.animate([{ transform: `translateX(${dir * 26}px)`, opacity: 0.25 }, { transform: "none", opacity: 1 }], { duration: 170, easing: "cubic-bezier(.2,.8,.2,1)" });
  };
  const showPanel = (which) => {
    if (!ui) return;
    which = which || "";
    const slideDir = state.panel && which && state.panel !== which && isListTab(state.panel) && isListTab(which) ? Math.sign(tabOrder(which) - tabOrder(state.panel)) : 0; // (from a tab on the left: it comes in from the right)
    if (which !== "info") { state.twInfo = null; state.infoV = null; } // (an offline streamer's page, or another video's Info, is only for that one visit)
    ui.root.classList.toggle("panchat", which === "comments" && ui.root.classList.contains("on-twitch")); // the chat in the panel: the panel itself see-through
    if (ui.root.classList.contains("on-twitch")) setTimeout(() => { if (!ui) return; if (which !== "comments" && !cfg.tv.twitch.chat.show) stopChat(); chatBox(); }, 0); // one chat at a time; none showing: no chat connection at all
    if (which === "explore" && !state.stay) which = playingTab();
    if (which && !state.panel && isListTab(which)) setTimeout(autoRefresh, 0); // (opening a list: anything 2 hours old loads fresh)
    if (which.startsWith("src:") && !chanById(which.slice(4))) which = playingTab();
    if (cfg && !cfg.tv.listOn && isListTab(which) && which !== HIST_TAB) { if (gridShown()) selectGridTab(which); which = ""; }
    if (which && gridShown()) closeGrid(); // (one at a time: a panel on the right closes the ∨ menu) // (the list menu is off in settings: its tabs live in the ∨ menu)
    if (which.startsWith("src:")) openChan(which.slice(4)); // any channel you look at has a tab (on the right)
    if (which && chs.on) { chs.sticky = false; showChapters(false); } // (the list opens: the chapters make way)
    if (!which && lsGet("ytv:wopen", false)) lsSet("ytv:wopen", false); // (Watched closes again with the list)
    if (!which && (state.xtabs || []).length) { state.xtabs = []; tabsSig = ""; saveSession(); } // (search results are for that one visit: the panel closed, they're gone)
    const changed = which !== state.panel;
    if (!which || !state.panel) state.edgeOpened = false; // opened with a key or a click: it stays until you close it
    closeChanMenu();
    state.panel = which;
    const pnl = ui.root.querySelector(".panel"), was = ui.root.classList.contains("show-panel");
    if (was && !which && motionOn()) { pnl.classList.add("closing"); clearTimeout(pnl._ct); pnl._ct = setTimeout(() => pnl.classList.remove("closing"), 220); }
    else if (which) pnl.classList.remove("closing");
    ui.root.classList.toggle("show-panel", !!which);
    ui.infoB.setAttribute("aria-pressed", String(which === "info"));
    ui.comB.setAttribute("aria-pressed", String(which === "comments"));
    ui.histPB.setAttribute("aria-pressed", String(which === "history"));
    lsSet("ytv:lastpanel", which && which !== "explore" && !which.startsWith("x:") ? which : ""); // opened again like this next time
    ui.pbody._ik = ""; // (opened again: Info and Comments start at the top)
    if (slideDir) requestAnimationFrame(() => slideIn(ui && ui.pbody, slideDir));
    if (which) renderPanel(changed); else renderTabs();
    wake();
  };
  let lastListTab = "";
  const PAGES = new Set(["info", "comments", HIST_TAB]);
  const togglePanel = (which) => {
    if (state.panel !== which) { // from the list (or from nothing): remember that, so the same key brings you back there
      if (!PAGES.has(state.panel)) lastListTab = isListTab(state.panel) ? state.panel : "";
      return showPanel(which);
    }
    showPanel(lastListTab && isListTab(lastListTab) ? lastListTab : ""); // pressed again: the list you were on, or no panel at all
  };
  // the panel hid by itself (the mouse went away) while Info, Comments or History was open: it comes back as the list
  const pageHidden = () => { if (ui && PAGES.has(state.panel) && ui.root.classList.contains("fade")) showPanel(lastListTab && isListTab(lastListTab) ? lastListTab : playingTab()); };
  // The list key: opens the tab of what's playing (or closes the panel).
  // (with the list menu off in settings, U is the ∨ menu's key too)
  // the list opens again on the tab you closed it on (and where you were in it), not always on what's playing
  let listClosedOn = "";
  const toggleList = () => {
    if (cfg && !cfg.tv.listOn) return cfg.tv.gridOn ? toggleGrid() : null;
    if (isListTab(state.panel)) { listClosedOn = state.panel; return showPanel(""); }
    const t = listClosedOn;
    const ok = !!t && (t === HIST_TAB || (t === "explore" && !!state.stay) || (t.startsWith("x:") && (state.xtabs || []).some((x) => "x:" + x.id === t)) || (t.startsWith("src:") && !!chanById(t.slice(4))));
    const back = ok ? t : playingTab();
    return showPanel(back);
  };

  // ---------------------------------------------------------------- channel overview (guide)
  // A card per channel: what's on now and next. Drag cards to put the channels in your order (the numbers follow),
  // double-click a name (or use the pencil) to rename it, and make a new channel from the last card.
  // Previews are kept for a while, so the pictures don't change every time you open it.
  const previews = new Map(); // channel id -> { at, items }
  const PREV_MS = 10 * 60 * 1000;
  const previewOf = async (c, fetchIt) => {
    if (c.id === state.colId && state.queue.length) return state.queue.slice(state.pos, state.pos + 4);
    if (c.feed) return feedStore.slice(0, 4);
    const m = state.mem[c.id];
    if (m && m.queue.length) return m.queue.slice(m.pos, m.pos + 4);
    const hit = previews.get(c.id);
    if (hit && Date.now() - hit.at < PREV_MS) return hit.items;
    const b = browse.get(c.id);
    if (b && b.items.length) return b.items.slice(0, 4);
    if (!c.watchLater && !c.subs && !c.homeFeed && !c.watchedChip && !c.cont) {
      try {
        const k = cacheKey(c), got = (await chrome.storage.local.get(k))[k];
        if (got && Array.isArray(got.items) && got.items.length) { const items = got.items.filter((v) => usable(c, v)).slice(0, 4); previews.set(c.id, { at: Date.now(), items }); return items; }
      } catch {}
    }
    if (!fetchIt) return undefined;
    let items = [];
    try {
      if (c.watchLater) { const wl = await SW.yt.watchLater(); state.wlCtx = wl.ctx || state.wlCtx; items = wl.videos.filter((v) => usable(c, v)); } // playlist order: the same picture every time
      else items = await buildLineup(c, () => {}, () => {});
    } catch {}
    items = items.slice(0, 4);
    previews.set(c.id, { at: Date.now(), items });
    return items;
  };
  const fillCard = (card, c, items) => {
    const body = card.querySelector(".cb");
    const key = items === null ? "home" : items === undefined ? "?" : items.map((v) => v.id).join(",");
    if (card.dataset.shows === key) return; // nothing changed: leave the picture alone
    card.dataset.shows = key;
    if (items === null) { body.replaceChildren(el("div", "nx", "Random videos from your home page")); return; }
    if (items === undefined) { body.replaceChildren(el("div", "nx", "Tuning in…")); return; }
    if (!items.length) { body.replaceChildren(el("div", "nx", c.feed ? "Empty — swipe videos right in any channel to add them" : "Nothing on right now")); return; }
    const [now, ...next] = items;
    const img = el("img"); img.alt = ""; img.loading = "lazy"; img.decoding = "async";
    img.addEventListener("error", () => { img.style.visibility = "hidden"; });
    img.src = `https://i.ytimg.com/vi/${now.id}/mqdefault.jpg`;
    const t = el("div", "nt"); t.append(el("span", "lbl", "Now "), document.createTextNode(now.title || "Video"));
    // poster wall: what's on now big, then the next ones as a strip of small pictures (their titles on hover)
    const pic = (v, cls) => { const i = el("img", cls); i.alt = ""; i.loading = "lazy"; i.decoding = "async"; i.addEventListener("error", () => { i.style.visibility = "hidden"; }); i.src = v.thumb || `https://i.ytimg.com/vi/${v.id}/mqdefault.jpg`; return i; };
    { const v = now; if (v.thumb) img.src = v.thumb; } // Twitch previews (from Twitch's own image server)
    const strip = el("div", "strip");
    for (const x of next.slice(0, 3)) { const p = pic(x, "sm"); p.title = "Next: " + (x.title || "Video"); strip.append(p); }
    // what's next as text too (the classic cards and the TV guide show it; the poster wall shows the strip)
    const nxl = el("div", "nxl");
    for (const x of next.slice(0, 2)) { const n = el("div", "nx"); n.append(el("span", "lbl", "Next "), document.createTextNode(x.title || "Video")); nxl.append(n); }
    const tx = el("div", "ntx"); tx.append(t, el("div", "nw", metaOf(now)), nxl);
    // the TV guide: the next few side by side, each a small picture with its title
    const nxv = el("div", "nxv");
    for (const x of next.slice(0, 3)) { const b = el("div", "nv"); const tt = el("div", "nvt"); tt.append(el("span", "lbl", "Next "), document.createTextNode(x.title || "Video")); b.append(pic(x, "nvp"), tt); nxv.append(b); }
    body.replaceChildren(img, tx, ...(strip.childNodes.length ? [strip] : []), ...(nxv.childNodes.length ? [nxv] : []));
  };
  const renameChannel = async (id, name) => {
    name = String(name || "").replace(/\s+/g, " ").trim().slice(0, 40);
    if (!name || !cfg) return;
    const real = collections().find((c) => c.id === id);
    if (real) real.name = name;
    else if (SW.TV_BUILTIN_NAMES[id]) cfg.tv.names = { ...cfg.tv.names, [id]: name };
    dropChans(); tabsSig = "";
    await writeCfg();
    if (ui) { showNow(); renderTabs(); }
  };
  const setOrder = async (ids) => { cfg.tv.order = ids; dropChans(); tabsSig = ""; await writeCfg(); if (ui) renderTabs(); };
  // A new channel from a name and a few topics or @creators (comma separated).
  const newChannel = async (name, what) => {
    if (!cfg || collections().length >= SW.MAX_CHANNELS) return null;
    const parts = String(what || "").split(/[,\n]/).map((x) => x.trim()).filter(Boolean);
    const channels = [], subjects = [];
    for (const p of parts) {
      const cr = /^@|youtube\.com\/|^channel\//i.test(p) ? SW.normalizeCreator(p) : "";
      if (cr) channels.push(cr); else subjects.push(p.slice(0, 80));
    }
    let n = collections().length + 1, id;
    do { id = "c" + n++; } while (collections().some((c) => c.id === id));
    cfg.tv.collections.push({ id, name: (String(name || "").trim() || subjects[0] || "New channel").slice(0, 40), subjects: subjects.slice(0, 30), channels: channels.slice(0, 40), blocked: [], home: false, skipSeen: true, maxAge: "any", num: 999 });
    cfg.tv.order = SW.tvOrder(cfg.tv);
    dropChans(); tabsSig = "";
    await writeCfg();
    return id;
  };
  let guideToken = 0, guideSig = "";
  const GSEEN_KEY = "ytv:gseen";
  const renderGuide = (freshId = "", still = false) => {
    const my = ++guideToken;
    const all = chans();
    const x = lsGet(GSEEN_KEY, null), seen = Array.isArray(x) ? new Set(x) : null; // (the first time: nothing counts as new)
    const fresh = new Set(all.filter((c) => (seen && !seen.has(c.id)) || c.id === freshId).map((c) => c.id));
    lsSet(GSEEN_KEY, all.map((c) => c.id));
    guideSig = all.map((c) => c.id + ":" + c.name).join("|");
    const list = el("div", "cards" + (freshId || still ? " still" : ""));
    let dragId = null;
    const clearDrop = () => { for (const n of list.querySelectorAll(".drop-before,.drop-after")) n.classList.remove("drop-before", "drop-after"); };
    const startRename = (nm, card, c) => {
      if (nm.isContentEditable) return;
      const was = nm.textContent;
      nm.contentEditable = "true"; card.draggable = false;
      nm.focus();
      const r = document.createRange(); r.selectNodeContents(nm);
      const sel = ui.root.getRootNode().getSelection ? ui.root.getRootNode().getSelection() : getSelection();
      try { sel.removeAllRanges(); sel.addRange(r); } catch {}
      const done = (keep) => {
        nm.removeEventListener("keydown", onKey); nm.removeEventListener("blur", onBlur);
        nm.contentEditable = "false"; card.draggable = !c.feed;
        const v = nm.textContent.replace(/\s+/g, " ").trim().slice(0, 40);
        if (!keep || !v || v === was) { nm.textContent = was; return; }
        nm.textContent = v;
        renameChannel(c.id, v);
      };
      const onKey = (e) => { e.stopPropagation(); if (e.key === "Enter") { e.preventDefault(); done(true); } else if (e.key === "Escape") { e.preventDefault(); done(false); } };
      const onBlur = () => done(true);
      nm.addEventListener("keydown", onKey); nm.addEventListener("blur", onBlur);
    };
    const cards = all.map((c, i) => {
      const card = el("div", "card" + (c.id === state.colId ? " on" : ""));
      card.style.animationDelay = `${Math.min(i, 16) * 22}ms`;
      card.tabIndex = 0; card.setAttribute("role", "button"); card.dataset.id = c.id;
      if (fresh.has(c.id)) { card.classList.add("fresh"); if (!freshId && !still) card.style.animationDelay = `${Math.min(i, 16) * 22 + 160}ms`; } // (new here: it pops in, after the others)
      const head = el("div", "chd"), nm = el("span", "nm", c.name);
      head.append(el("span", "n", String(c.num)), nm, ...(c.id === state.colId ? [el("span", "live", "● On now")] : []),
        iconBtn("pencil", `Rename ${c.name}`, () => startRename(nm, card, c), "ren"),
        ...(c.feed ? [] : [(() => {
          const on = () => cfg.tv.pins.includes(c.id);
          const b = iconBtn(on() ? "check" : "plus", on() ? `${c.name} is a tab — click to unpin` : `Pin ${c.name} as a tab`, async () => {
            await setPins(on() ? cfg.tv.pins.filter((p) => p !== c.id) : [...cfg.tv.pins, c.id]);
            b.replaceChildren(icon(on() ? "check" : "plus")); b.classList.toggle("on", on()); b.title = on() ? `${c.name} is a tab — click to unpin` : `Pin ${c.name} as a tab`;
            toast(on() ? `${c.name} is now a tab` : `${c.name} isn’t a tab any more`);
          }, "pinb" + (on() ? " on" : ""));
          return b;
        })()]));
      const src = c.feed ? "Your own list — fill it from any channel" : c.watchLater ? "Your Watch Later list" : c.cont ? "What you started and didn’t finish" : c.subs ? "Newest from your subscriptions" : c.watchedChip ? "Videos you watched before" : c.homeFeed ? (c.shuffle ? "Your home feed, shuffled" : "Your home feed")
        : [c.subjects.length && `${c.subjects.length} topic${c.subjects.length > 1 ? "s" : ""}`, c.channels.length && `${c.channels.length} creator${c.channels.length > 1 ? "s" : ""}`, c.home && "home feed"].filter(Boolean).join(" · ") || "Empty — add topics in settings";
      card.append(head, el("div", "cb"), el("div", "cs", src));
      const watch = () => { showGuide(false); tune(i); };
      // a click on the name waits a moment in case it's a double-click (rename); anywhere else tunes in right away
      let clickT = 0;
      card.addEventListener("click", (e) => {
        if (nm.isContentEditable) return;
        if (nm.contains(e.target) && e.detail === 1) { clearTimeout(clickT); clickT = setTimeout(watch, 260); return; }
        if (e.detail <= 1) watch();
      });
      card.addEventListener("keydown", (e) => { if (e.target === card && e.key === "Enter") watch(); if (e.target === card && e.key === "F2") startRename(nm, card, c); });
      nm.addEventListener("dblclick", (e) => { e.stopPropagation(); clearTimeout(clickT); startRename(nm, card, c); });
      nm.addEventListener("click", (e) => { if (nm.isContentEditable) e.stopPropagation(); });
      if (!c.feed) { // Feed is always channel 0; everything else can move
        card.draggable = true;
        card.addEventListener("dragstart", (e) => { dragId = c.id; card.classList.add("dragging"); e.dataTransfer.effectAllowed = "move"; try { e.dataTransfer.setData("text/plain", c.id); } catch {} });
        card.addEventListener("dragend", () => { card.classList.remove("dragging"); clearDrop(); dragId = null; });
        card.addEventListener("dragover", (e) => {
          if (!dragId || dragId === c.id) return;
          e.preventDefault(); e.dataTransfer.dropEffect = "move";
          const r = card.getBoundingClientRect(), after = e.clientX > r.left + r.width / 2;
          clearDrop(); card.classList.add(after ? "drop-after" : "drop-before");
        });
        card.addEventListener("drop", async (e) => {
          if (!dragId || dragId === c.id) return;
          e.preventDefault();
          const after = card.classList.contains("drop-after"), from = dragId;
          dragId = null; clearDrop();
          const ids = all.filter((x) => !x.feed).map((x) => x.id).filter((x) => x !== from);
          ids.splice(ids.indexOf(c.id) + (after ? 1 : 0), 0, from);
          await setOrder(ids);
          renderGuide(from);
        });
      }
      list.append(card);
      return { card, c };
    });
    // make a channel right here
    const nc = el("div", "newc");
    if (!freshId && !still) nc.style.animationDelay = `${Math.min(all.length, 16) * 22 + 60}ms`; else nc.classList.add("still"); // (comes in with the cards, last)
    const nmIn = el("input"); nmIn.type = "text"; nmIn.maxLength = 40; nmIn.placeholder = "Name"; nmIn.setAttribute("aria-label", "New channel name");
    const what = el("input"); what.type = "text"; what.maxLength = 400; what.placeholder = "Topics or @creators, comma separated"; what.setAttribute("aria-label", "Topics or creators");
    const note = el("div", "hint", "e.g. “dashcam, rally, @veritasium”. Fine-tune it later in settings.");
    const make = btn("Create", "Create this channel", async () => {
      if (!nmIn.value.trim() && !what.value.trim()) { nmIn.focus(); return; }
      const id = await newChannel(nmIn.value, what.value);
      if (!id) { note.textContent = `That’s the most channels YTV can have (${SW.MAX_CHANNELS}).`; return; }
      renderGuide(id); // (the new one pops in; the others stay as they are)
      const card = ui.guide.querySelector(`.card[data-id="${id}"]`);
      if (card) { card.scrollIntoView({ block: "center" }); card.focus(); }
    }, "acc");
    for (const inp of [nmIn, what]) inp.addEventListener("keydown", (e) => { e.stopPropagation(); if (e.key === "Enter") { e.preventDefault(); make.click(); } if (e.key === "Escape") { e.preventDefault(); inp.blur(); } });
    const mrow = el("div", "row"); mrow.append(make);
    nc.append(el("b", null, "＋ New channel"), nmIn, what, note, mrow);
    list.append(nc);
    const gtop = el("div", "gtop");
    gtop.append(btn("＋ Add links to Watch Later", "Paste video links (one per line) to add them to your Watch Later list", () => openBulkAdd()),
      btn("⚙ Settings", "Open YTV settings", () => openSettings("")),
      btn("✕ Close", "Close the overview", () => (!state.colId ? closeTv() : showGuide(false))));
    ui.guide.className = "guide gl-" + (cfg.tv.guideLayout || "posters"); // the layout you picked in settings
    ui.guide.replaceChildren(gtop, el("h2", null, "Channels"), el("p", null, "Click to watch · drag to reorder · double-click a name to rename"), list);
    (async () => {
      const missing = [];
      for (const { card, c } of cards) { const items = await previewOf(c, false); if (my !== guideToken) return; fillCard(card, c, items); if (items === undefined) missing.push({ card, c }); }
      for (const { card, c } of missing) { // fill unknown channels one by one (this also makes tuning to them instant)
        if (my !== guideToken || !ui || !ui.root.classList.contains("show-guide")) return;
        const items = await previewOf(c, true);
        if (my !== guideToken) return;
        fillCard(card, c, items);
      }
    })();
  };
  const showGuide = (on) => {
    if (!ui) return;
    if (on && ui.vgrid && !ui.vgrid.hidden) closeGrid(); // (one at a time)
    if (on && state.panel) showPanel("");
    if (on) renderGuide();
    const was = ui.root.classList.contains("show-guide");
    ui.root.classList.toggle("show-guide", on);
    if (!on && was && motionOn()) { // fade out softly instead of vanishing
      ui.root.classList.add("guide-out"); clearTimeout(state.guideOutT);
      state.guideOutT = setTimeout(() => ui && ui.root.classList.remove("guide-out"), 220);
    } else if (on) ui.root.classList.remove("guide-out");
    if (on) { const b = ui.guide.querySelector(".card.on, .card"); b && b.focus(); }
    else guideToken++;
  };

  const message = (title, sub) => {
    const box = el("div"); const t = el("b", null, title);
    t.style.cssText = "display:block;font-size:24px;color:#fff;margin-bottom:6px";
    box.append(t, el("div", null, sub));
    ui.msg.replaceChildren(box);
    ui.root.classList.add("show-msg");
  };

  const showNow = () => {
    const c = currentCol(), v = state.twVod || current(); // (a Twitch past broadcast shows its own title)
    if (v && v.title) document.title = `${v.title} - YouTube`; // the browser tab follows the video
    ui.stay.hidden = true; // (no "Exploring … Back" pill any more: the list tab says it, B goes back)
    if (state.stay) {
      ui.stayTxt.textContent = state.stay.by ? `Only ${state.stay.query}` : state.stay.mode === "explore" ? `Exploring: ${state.stay.query}` : `Only: ${state.stay.title || "this creator"}`;
      ui.stayBtn.title = `Back to ${c ? c.name : "the mix"}`;
    }
    // the two lines of the top bar, as set up in Settings → Look & feel → Top bar text
    const bit = { title: v && v.title, age: v && v.age, creator: whoOf(v), len: v && v.len, channel: c && c.name };
    const line = (n) => {
      const out = [];
      for (const [f] of cfg.tv.topFields.filter(([, l]) => l === n)) {
        const t = bit[f]; if (!t) continue;
        if (out.length && f !== "channel") out.push(el("span", "sep", " · "));
        if (f === "age" && v && v.tw && v.since) { out.push(bitNode("up", liveFor(v.since), n === 1 ? "age" : "bit", true), el("span", "sep", " · ")); } // how long they've been live, before the game
        out.push(f === "channel" ? el("span", "chn", t) : f === "title" ? document.createTextNode(t) : bitNode(f, t, n === 1 ? "age" : "bit", !!(v && v.tw), v && v.vf));
      }
      return out;
    };
    ui.nT.replaceChildren(...line(1)); ui.nC.replaceChildren(...line(2));
    const vk = v ? v.id + (v.tw ? ":tw" : "") : "";
    if (vk !== ui.nT._vk) { ui.nT._vk = vk;
      if (motionOn() && !ecoOn()) {
        ui.nT.animate([{ opacity: 0, transform: "translateY(4px)" }, { opacity: 1, transform: "none" }], { duration: 220, easing: "cubic-bezier(.2,.8,.2,1)" });
        ui.nC.animate([{ opacity: 0, transform: "translateY(3px)" }, { opacity: 1, transform: "none" }], { duration: 240, delay: 140, easing: "cubic-bezier(.2,.8,.2,1)", fill: "backwards" });
      } }
    ui.nT.hidden = !ui.nT.childNodes.length; ui.nC.hidden = !ui.nC.childNodes.length;
    ui.prevB.disabled = !state.history.length;
    refreshCreatorButton();
    if (state.panel === "explore" && !state.stay) state.panel = playingTab(); // the topic was closed
    if (state.panel && isListTab(state.panel)) schedulePanel();
    else if ((state.panel === "info" || state.panel === "comments") && v && state.panelVid !== v.id && !(state.panel === "info" && state.infoV)) renderPanel();
    else renderTabs();
    wake();
  };

  // ---------------------------------------------------------------- playback
  // (the channels you left are remembered, the last 8 of them: the session is saved often, so it stays small)
  const trimMem = () => { const ks = Object.keys(state.mem); if (ks.length > 8) for (const k of ks.sort((a, b) => (state.mem[a].at || 0) - (state.mem[b].at || 0)).slice(0, ks.length - 8)) delete state.mem[k]; };
  // (the window kept is around what's playing, not the first 150: a long evening no longer cuts off what's on and what
  // you lined up after it; anything you put up next further down always comes along)
  const sessWin = () => { const off = Math.max(0, state.pos - 60), q = state.queue.slice(off, state.pos + 150), far = state.queue.slice(state.pos + 150).filter((v) => !!v && !!(v.nx || v.f || v.bk));
    return { queue: q.concat(far), pos: state.pos - off, history: state.history.map((i) => i - off).filter((i) => i >= 0 && i < q.length).slice(-50) }; };
  // What you lined up yourself is also kept in this browser (YouTube's own storage on your computer, nothing leaves it), so
  // it survives what the tab's session doesn't: YTV being updated or reinstalled, the tab closed, the browser restarted.
  const UPNEXT_KEY = "ytv:upnext";
  const saveUpNext = () => { const col = currentCol(); if (!col || col.feed) return;
    const src = col.twitch ? (state.park || []) : state.queue.slice(state.pos + 1).filter((x) => x && (x.nx || x.bk));
    const items = src.filter((x) => x && !x.tw && ID_RE.test(x.id)).slice(0, 80).map((x) => { const y = { ...x }; delete y.w; return y; });
    lsSet(UPNEXT_KEY, { col: col.id, at: Date.now(), items }); };
  const saveSession = () => { syncFeed(); trimMem(); saveUpNext(); const sw = sessWin(); writeSession({ colId: state.colId || "", queue: sw.queue, pos: sw.pos, history: sw.history,
    stay: state.stay, base: state.base ? state.base.slice(0, 120) : null, from: state.from, t: state.t, mem: state.mem, liveAt,
    xtabs: (state.xtabs || []).map((x) => ({ ...x, items: x.items.slice(0, 40) })), park: (state.park || []).slice(0, 80) }); };
  // Each channel remembers its lineup, the video that was on and where you were in it.
  // Lists older than this are loaded again when you come back (what you lined up yourself stays).
  const STALE_MS = 2 * 3600 * 1000;
  const MEM_MS = STALE_MS;
  let liveAt = Date.now(), autoBusy = false; // (when the list that's playing was last built)
  let prewarmT = 0;
  const prewarmTabs = () => {
    clearTimeout(prewarmT);
    prewarmT = setTimeout(async () => {
      if (!ui || !cfg || document.hidden) return;
      const main = mainChan(), ids = [...new Set([...(main ? [main.id] : []), ...pinned()])].filter((id) => id !== state.colId);
      for (const id of ids.slice(0, 6)) {
        const c = chanById(id);
        if (!ui || document.hidden) return;
        if (!c || c.feed || c.twitch || browse.has(c.id) || (state.mem[c.id] && state.mem[c.id].queue.length)) continue;
        try { await loadBrowse(c, "open"); } catch {}
        await new Promise((r) => setTimeout(r, 600));
      }
    }, 4000);
  };
  // (also checked every few minutes while YTV stays on screen, and whenever the list or the ∨ menu opens: before,
  // only coming back to the page did it, so Home stayed hours old on a page that was never left)
  setInterval(() => { if (ui && !document.hidden && !state.panel && !gridOpen()) autoRefresh(); }, 5 * 60000);
  const autoRefresh = async () => {
    if (!ui || autoBusy || !cfg) return;
    const now = Date.now(); let dropped = false;
    for (const [id, e] of browse) if (!e.busy && e.at && now - e.at > STALE_MS) { browse.delete(id); dropped = true; } // the other tabs load again when you look at them
    if (dropped) schedulePanel();
    const col = currentCol();
    if (!col || !state.queue.length || now - liveAt < (col.twitch ? 5 * 60000 : STALE_MS)) return;
    autoBusy = true;
    try {
      const tab = playingTab();
      await refreshTab(tab); // (keeps the video that's on and what you put up next)
      liveAt = Date.now();
      if (ui) { if (state.panel === tab) ui.pbody.scrollTop = 0; if (ui.vgrid && !ui.vgrid.hidden && grid.tab === tab) { ui.vgrid.scrollTop = 0; drawGrid(); } }
    } catch {} finally { autoBusy = false; }
  };
  // Back after an hour or more (the app in the background, or no mouse or key for that long): every list loads fresh.
  // What's on stays on, and everything you lined up stays: put up next, moved back, waiting from a stream, your Feed.
  const AWAY_MS = 60 * 60000;
  let lastHere = Date.now(), allBusy = false;
  const refreshAll = async () => {
    if (!ui || !cfg || allBusy) return; allBusy = true;
    try {
      for (const [id, e] of [...browse]) if (!e.busy) browse.delete(id); // (the other tabs: fresh when you look at them)
      for (const m of Object.values(state.mem)) { m.at = 0; m.stale = true; } // (channels you left: a fresh list there too, with what you lined up)
      liveAt = 0; await autoRefresh(); // (the list that's playing)
      if (cfg.tv.twitch.enabled) twitchTick();
      schedulePanel(); if (gridShown()) drawGrid();
    } catch {} finally { allBusy = false; }
  };
  const hereNow = () => { const now = Date.now(); if (now - lastHere >= AWAY_MS) refreshAll(); lastHere = now; };
  for (const t of ["pointerdown", "keydown", "wheel"]) document.addEventListener(t, (e) => { if (e.isTrusted) hereNow(); }, { capture: true, passive: true });
  { let mt = 0; document.addEventListener("mousemove", (e) => { if (!e.isTrusted || Date.now() - mt < 2000) return; mt = Date.now(); hereNow(); }, { capture: true, passive: true }); }
  document.addEventListener("visibilitychange", () => { if (document.hidden) lastHere = Date.now(); else hereNow(); });
  // what you lined up yourself: put up next, on your Feed, or moved back. A list rebuilt (refresh, or coming back
  // after a while) keeps these, wherever they are in it.
  const mineOf = (v) => !!v && !!(v.nx || v.f || v.bk);
  const snapshot = () => { const off = Math.max(0, state.pos - 10), q = state.queue.slice(off, state.pos + 50), far = state.queue.slice(state.pos + 50).filter(mineOf);
    return { queue: q.concat(far), pos: state.pos - off, history: state.history.map((i) => i - off).filter((i) => i >= 0 && i < q.length), stay: state.stay, base: state.base ? state.base.slice(0, 60) : null, from: state.from, t: state.t, at: Date.now() }; };

  // "Start watching" only appears if the video really isn't playing (a replay, a seek or a resume never trips it).
  const armStart = (ms) => {
    clearTimeout(state.startTimer);
    state.startTimer = setTimeout(() => {
      if (!ui || state.lastEvt === "playing") return;
      const vid = document.querySelector("#movie_player video");
      if (vid && !vid.paused && vid.readyState > 2) return;
      ui.root.classList.add("show-start");
    }, ms);
  };
  const pruneMusic = () => {
    const col = currentCol();
    if (!cfg || !cfg.tv.skipMusic || !col || col.watchLater || col.feed || col.homeFeed || col.watchedChip) return;
    state.queue = state.queue.filter((x, i) => i <= state.pos || !musicLike(x));
    if (state.base) state.base = state.base.filter((x) => !musicLike(x));
  };
  const syncVideoUrl = (id) => {
    if (!onWatchTv() || !ID_RE.test(String(id || ""))) return;
    const next = `/watch?v=${encodeURIComponent(id)}`;
    if (`${location.pathname}${location.search}` !== next) {
      // Replace rather than push: changing videos in YTV shouldn't fill browser history,
      // but refreshing or copying the URL should target the video currently playing.
      history.replaceState(history.state, "", next);
    }
  };
  // Keep only the last few videos you watched on this channel as a trail above what's playing (Settings → Lists).
  const trimTrail = () => {
    if (sortOff()) return; // sorting off: everything stays where it is
    const col = currentCol(); if (col && col.twitch) return; // Twitch is a list you pick from: nothing is "behind" you
    const cut = state.pos - (cfg ? cfg.tv.trail : 5);
    if (cut <= 0) return;
    state.queue = state.queue.slice(cut); state.pos -= cut;
    state.history = state.history.map((n) => n - cut).filter((n) => n >= 0);
  };
  // Twitch: its player sits over YouTube's (paused) one, or over any other YouTube page. The mouse goes to Twitch's
  // player itself (its volume and quality controls, and hover overlays like card pop-ups, work as on Twitch); YTV's
  // helper inside it (src/twitch-frame.js) passes your keys, mouse movement and double-clicks back to YTV.
  const TW_PLAYER = "https://player.twitch.tv/", TW_ORIGIN = "https://player.twitch.tv", TW_SITE = "https://www.twitch.tv", TW_EXT = /^https:\/\/[a-z0-9-]+\.ext-twitch\.tv$/; // (the full site and its extensions: only with Extensions on)
  const TW_LOGIN = /^[a-z0-9_]{2,25}$/, TW_VOD = /^\d{1,15}$/, TW_Q = /^[\w]{1,12}$/;
  const twEvents = []; // what the player said lately (for the health report)
  const tw = { muted: false, vol: 1, playing: false, waitT: 0, warmT: 0 };
  window.addEventListener("message", (e) => {
    const fromExt = TW_EXT.test(e.origin); // (a Twitch extension over the stream: only the mouse, scrolls and keys it passes on)
    if ((e.origin !== TW_ORIGIN && e.origin !== TW_SITE && !fromExt) || !ui) return; // only Twitch's player (or, with Extensions on, its full page and its extensions), nobody else
    const mine = e.data && typeof e.data === "object" && e.data.ytvTw && typeof e.data.ytvTw === "object" ? e.data.ytvTw : null; // from YTV's helper in the player
    if (!mine) return;
    if (typeof mine.ext === "number" && e.origin === TW_SITE) {
      const f = ui.root.querySelector(".twframe"), p = ui.root.querySelector(".twprobe"), v = current();
      if (p && p.contentWindow === e.source && tw.probeLogin) { const who = tw.probeLogin; twProbeStop(); twExtLearn(who, mine.ext > 0); return; } // (the look out of sight)
      if (f && f.contentWindow === e.source && v && v.tw) twExtLearn(v.login, mine.ext > 0);
      return;
    }
    if (typeof mine.vt === "number" && e.origin === TW_ORIGIN) { const f = ui.root.querySelector(".twframe"), v = current(); if (f && f.contentWindow === e.source && v && v.tw && v.vod) vodSave(v.vod, mine.vt, Number(mine.vd) || 0); return; }
    if (mine.xs && typeof mine.xs === "object" && e.origin === TW_SITE) { const p = ui.root.querySelector(".twprobe"), x = mine.xs; const k = `${x.probe ? "check" : "full page"}: ${x.playing ? "playing" : "not playing yet"}, ${x.frames | 0} frames, ${x.ext | 0} extension${(x.ext | 0) === 1 ? "" : "s"}`; if (k !== tw.xsLast) { tw.xsLast = k; xlog(k + (p && p.contentWindow === e.source ? "" : "")); } return; }
    if (fromExt && !(mine.move || mine.dbl || mine.click || typeof mine.key === "string" || typeof mine.wheel === "number" || typeof mine.swipe === "number")) return;
    if (mine.hello) state.twIdleSaid = undefined; // (a new player: tell it where YTV's UI stands)
    if (mine.hello) { const f = ui.root.querySelector(".twframe"); if (f && f.contentWindow === e.source) twFrameCmd(f, { cmd: "go" }); return; } // a player that loaded ahead and is wanted now: go
    if (mine.going) { clearInterval(tw.goT); return; }
    if (typeof mine.key === "string" && mine.key.length <= 12 && state.forwardKey) { state.forwardKey(mine); return; } // a key pressed over the stream
    if (mine.move) { state.twIdleAt = Date.now(); if (state.overVideo) state.overVideo(); if (state.syncControls) state.syncControls(); return; } // the mouse over the stream wakes YTV's UI
    if (mine.dbl) {
      const now = performance.now(); if (now - (tw.dblAt || 0) < 600) return; tw.dblAt = now; // (the extension and Twitch's page can both report the same double-click)
      if (cfg && cfg.tv.twitch.ext) xlog(`double-click from ${fromExt ? "the extension" : e.origin === TW_SITE ? "Twitch's page" : "the player"}: ${document.fullscreenElement ? "leaving" : "going"} full screen`);
      toggleFullscreen(); return;
    }
    if (mine.click) { if (state.panel && !state.edgeOpened && ui.root.classList.contains("show-panel")) showPanel(""); return; } // a click on the stream: the list closes (opened with its key, as on YouTube)
    if (typeof mine.swipe === "number") { sideSwipe({ deltaX: mine.swipe, deltaMode: 0 }, true); return; } // sideways over the stream: next / back
    if (typeof mine.wheel === "number") { if (state.gridWheel) state.gridWheel({ dy: mine.wheel, notch: !!mine.notch }); return; }
    if (typeof mine.muted === "boolean" && !mine.playing) { tw.muted = mine.muted; toast(mine.muted ? "Muted" : "Sound on"); return; }
    if (typeof mine.paused === "boolean") { tw.paused = mine.paused; if (mine.said) toast(mine.paused ? "Paused" : "Playing"); return; }
    if (mine.qualityLocked) { if (!tw.lockedSaid) { tw.lockedSaid = true; toast("Twitch only plays higher quality when you’re logged in to twitch.tv in this browser"); } return; }
    try { twEvents.push(JSON.stringify(mine).slice(0, 120)); if (twEvents.length > 12) twEvents.shift(); } catch {}
    if (mine.playing) { tw.playing = true; if (mine.muted) { tw.muted = true; toast("The browser held the sound back — press M, or use the stream’s volume"); } }
  });
  // While a stream is on, no video of YouTube's page plays behind it (its own player after an ad or a reload, a preview
  // on the page underneath): any that starts is paused at once.
  for (const t of ["play", "playing"]) document.addEventListener(t, (e) => {
    const v = e.target; if (!ui || !v || v.tagName !== "VIDEO" || !ui.root.classList.contains("on-twitch")) return;
    if (ui.host.contains(v) || (ui.root.getRootNode && ui.root.getRootNode().contains && ui.root.getRootNode().contains(v))) return; // (never YTV's own)
    try { v.pause(); } catch {}
  }, true);
  const twFrameCmd = (f, m) => { try { if (f && f.contentWindow) f.contentWindow.postMessage({ ytvTw: m }, f.dataset.full ? TW_SITE : TW_ORIGIN); } catch {} };
  const twCmd = (cmd, extra = {}) => twFrameCmd(ui && ui.root.querySelector(".twframe"), { cmd, ...extra });
  const twKey = (e) => { // Space / K pause and play, M and ↑ ↓ for the stream's sound (a click on the picture never pauses)
    const k = e.key;
    if (k === " " || k === "k" || k === "K") return () => twCmd("toggle"); // (the stream says which it is now: also after Twitch's own button)
    if (k === "m" || k === "M") return () => twCmd("mutetoggle"); // (the stream says which it is now)
    return null;
  };
  // Twitch past broadcasts: where you stopped, kept here on your computer (the last 200, for two months). Watched to the
  // last minute: it starts at the beginning again.
  const VOD_KEY = "ytv:twvod";
  const vodAt = (id) => { const m = lsGet(VOD_KEY, {}) || {}, x = m[id]; return Array.isArray(x) && Date.now() - x[2] < 60 * 86400000 && x[0] >= 30 && !(x[1] > 0 && x[0] > x[1] - 60) ? Math.floor(x[0]) : 0; };
  const vodSave = (id, t, d) => {
    if (!TW_VOD.test(String(id)) || !(t >= 0)) return;
    const m = lsGet(VOD_KEY, {}) || {}; delete m[id];
    if (!(d > 0 && t > d - 60)) m[id] = [Math.round(t), Math.round(d || 0), Date.now()];
    const keys = Object.keys(m); for (const k of keys.slice(0, Math.max(0, keys.length - 200))) delete m[k];
    lsSet(VOD_KEY, m);
  };
  const twSrc = (v, warm) => {
    const q = TW_Q.test(cfg.tv.twitch.quality || "") ? cfg.tv.twitch.quality : "chunked";
    const at = v.vod ? vodAt(v.vod) : 0, tp = at ? `&time=${Math.floor(at / 3600)}h${Math.floor((at % 3600) / 60)}m${at % 60}s` : ""; // (a past broadcast: from where you left it)
    const what = v.vod ? `video=v${v.vod}${tp}` : `channel=${encodeURIComponent(v.login)}`;
    const lv = cfg.tv.twitch.level, loud = lv === "auto" ? "auto" : lv === "boost" ? Math.max(0, Math.min(12, cfg.tv.twitch.loud | 0)) : 0; // (Twitch evens nothing out: YTV's helper in the player levels it)
    const qp = q === "auto" ? "" : `&quality=${q}`; // (Twitch's player also takes the quality from its address, so it starts there instead of at a small one)
    return `${TW_PLAYER}?${what}&parent=www.youtube.com&autoplay=true&muted=${warm ? "true" : "false"}${qp}&ytvq=${q}&ytvloud=${loud}${warm ? "&ytvwarm=1" : ""}`;
  };
  // Extensions (Settings → Twitch): a live stream plays in Twitch's full page, the only place Twitch loads a streamer's
  // extensions (Deck Tracker…). Twitch's pages refuse to be shown inside another site, so for this tab only the
  // background lifts that refusal for Twitch's own frames (you allow it when you switch Extensions on). YTV's helper
  // hides everything on the page but the player.
  const twFullSrc = (v) => `${TW_SITE}/${encodeURIComponent(v.login)}?ytvfull=1&ytvq=${TW_Q.test(cfg.tv.twitch.quality || "") ? cfg.tv.twitch.quality : "chunked"}&ytvloud=${cfg.tv.twitch.level === "auto" ? "auto" : cfg.tv.twitch.level === "boost" ? Math.max(0, Math.min(12, cfg.tv.twitch.loud | 0)) : 0}`;
  // Only streamers that use extensions get the full page. Everyone else plays in the light player; for a streamer YTV
  // hasn't looked at yet (or not for two weeks), Twitch's full page loads out of sight, still and silent, while you
  // watch the light one. If it shows an extension, the stream moves to the full page once; if not, nothing changes.
  const EXT_RECHECK_MS = 14 * 86400000;
  // Extensions status (temporary, while we find out why it stopped working): what YTV decides for each stream and what
  // Twitch's page shows, in a small box at the bottom left. × hides it until the next reload. Only with Extensions on.
  const xlog = (msg) => {
    if (!ui || !cfg || !cfg.tv.twitch.ext || !cfg.tv.twitch.debug || state.xdOff) return; // (Settings → Twitch → Debug)
    const d = new Date(), ts = `${String(d.getMinutes()).padStart(2, "0")}:${String(d.getSeconds()).padStart(2, "0")}`;
    tw.xd = (tw.xd || []).concat(ts + "  " + msg).slice(-12);
    let box = ui.root.querySelector(".twxd"); if (!box) { box = el("div", "twxd"); ui.root.append(box); }
    const copy = btn("Copy", "Copy these lines", async () => { try { await navigator.clipboard.writeText(["YTV " + SW.VERSION + " · Twitch extensions", ...tw.xd].join("\n")); copy.textContent = "Copied"; setTimeout(() => { copy.textContent = "Copy"; }, 1500); } catch { copy.textContent = "Couldn't copy"; } }, "twxdc");
    box.replaceChildren(btn("×", "Close", () => { box.remove(); state.xdOff = true; }, "twxdx"), copy, el("b", null, "Twitch extensions"), ...tw.xd.map((l) => el("div", null, l)));
    try { console.log("[YTV extensions]", msg); } catch {}
  };
  const twExtKnown = (login) => (cfg.tv.twitch.extSeen || {})[login] || null;
  const twFullFor = (login) => { const k = twExtKnown(login); return !!k && k[0] === 1; };
  const twProbeFor = (login) => { const k = twExtKnown(login); return !k || (k[0] === 0 && Date.now() - k[1] > EXT_RECHECK_MS); };
  // (1.88 looked with the stream held still, when Twitch doesn't bring extensions in: its "none" answers are forgotten once)
  const twExtFix = () => { if (!cfg || !cfg.tv.twitch.ext || (cfg.tv.twitch.extSeenV | 0) >= 3) return; const s0 = cfg.tv.twitch.extSeen || {}, s1 = {}; for (const [k, x] of Object.entries(s0)) if (x[0] === 1) s1[k] = x; cfg.tv.twitch.extSeen = s1; cfg.tv.twitch.extSeenV = 3; writeCfg(); }; // (and once more after 1.89, whose look was off the screen)
  const twProbeStop = () => { clearTimeout(tw.probeT); clearTimeout(tw.probeEnd); const p = ui && ui.root.querySelector(".twprobe"); if (p) p.remove(); tw.probeLogin = ""; };
  const twProbe = (v) => {
    twProbeStop();
    if (!cfg.tv.twitch.ext || !v || !v.tw || v.vod || v.off || !TW_LOGIN.test(v.login)) return;
    if (ecoOn()) { xlog(`${v.login}: battery saver is on, the check for extensions waits`); return; } // (a second Twitch page, even a quiet one, costs battery)
    if (!twProbeFor(v.login)) { const k = twExtKnown(v.login); xlog(`${v.login}: no check needed (known: ${k && k[0] ? "has extensions" : "none, checked " + Math.round((Date.now() - (k ? k[1] : 0)) / 86400000) + " d ago"})`); return; }
    xlog(`${v.login}: checking for extensions out of sight in 5 s`);
    tw.probeT = setTimeout(() => { // (once the light stream has settled)
      const cur = current(); if (!ui || !cur || !cur.tw || cur.login !== v.login || document.hidden) { xlog("check skipped (stream changed or tab hidden)"); return; }
      chrome.runtime.sendMessage({ ytv: "twFull", on: true }).then((r) => {
        if (!r || !r.ok || !ui) { xlog(`check: Chrome didn't allow Twitch's page here (${r && r.error ? r.error : "no answer"})`); return; }
        xlog("check: Twitch's page loading out of sight" + (r.note ? ` (${r.note})` : ""));
        const pf = document.createElement("iframe"); pf.className = "twprobe"; pf.tabIndex = -1; pf.setAttribute("aria-hidden", "true");
        pf.setAttribute("sandbox", "allow-scripts allow-same-origin"); pf.allow = "autoplay";
        const full = twFullSrc(v).replace(/ytvq=\w+/, "ytvq=360p30").replace(/ytvloud=\w+/, "ytvloud=0") + "&ytvprobe=1"; pf.src = full;
        tw.probeLogin = v.login; ui.root.append(pf);
        tw.probeEnd = setTimeout(() => { xlog("check: no answer in 60 s, left for next time"); twProbeStop(); }, 60000); // (no answer: leave it for next time)
      }).catch((err) => xlog("check failed: " + String(err && err.message || err).slice(0, 80)));
    }, 5000);
  };
  const twFullWanted = (v, warm) => !!(cfg.tv.twitch.ext && !warm && !v.vod && TW_LOGIN.test(v.login) && twFullFor(v.login));
  const twExtLearn = async (login, has) => {
    if (!TW_LOGIN.test(login || "")) return;
    const seen = { ...(cfg.tv.twitch.extSeen || {}) }; delete seen[login]; seen[login] = [has ? 1 : 0, Date.now()];
    cfg.tv.twitch.extSeen = seen; await writeCfg();
    xlog(`${login}: noted as ${has ? "using extensions" : "without extensions"}`);
    // none on this stream: it goes on in the light player right away (once; next time it starts there)
    const v = current(), f = ui && ui.root.querySelector(".twframe");
    if (!has && f && f.dataset.full && v && v.tw && !v.vod && v.login === login) { f.remove(); playTwitch(v); }
    // found while you watch the light player: the stream moves to the full page, once
    if (has && f && !f.dataset.full && v && v.tw && !v.vod && v.login === login) { xlog(`${login}: moving the stream to the full page`); f.remove(); playTwitch(v); }
  };
  const twKeyOf = (v) => (v.vod ? "v" + v.vod : v.login);
  const newTwFrame = (v, warm) => {
    if (!(v.vod ? TW_VOD.test(v.vod) : TW_LOGIN.test(v.login))) return null;
    const f = document.createElement("iframe"); f.className = warm ? "twwarm" : "twframe"; f.dataset.k = twKeyOf(v);
    f.allow = "autoplay; encrypted-media; picture-in-picture"; f.tabIndex = -1; // (no full screen of its own: Twitch's player went full screen on a double-click too, at the same time as YTV, and the two undid each other; YTV does it)
    if (twFullWanted(v, warm)) {
      f.dataset.full = "1";
      f.setAttribute("sandbox", "allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox allow-forms allow-presentation"); // (it can never take over the YouTube page)
      chrome.runtime.sendMessage({ ytv: "twFull", on: true }).then((r) => {
        if (r && r.ok) { const full = twFullSrc(v); f.src = full; return; }
        delete f.dataset.full; f.removeAttribute("sandbox"); const src = twSrc(v, false); f.src = src;
        xlog(`full page refused by Chrome (${r && r.error ? r.error : "no answer"}): playing the light player`);
        toast("Extensions need the browser’s OK: switch them off and on in settings → Twitch");
      }).catch(() => { delete f.dataset.full; f.removeAttribute("sandbox"); const src = twSrc(v, false); f.src = src; });
    } else { const src = twSrc(v, warm); f.src = src; }
    return f;
  };
  // Point at a live stream in the list a moment and its player starts loading out of sight, so a click plays it at once.
  const warmTwitch = (v) => {
    if (!ui || !v || !v.tw || v.off || v.vod || ecoOn() || (cfg && twFullWanted(v, false))) return; // (battery saver: no second stream playing out of sight; a streamer with extensions: the full page loads when picked)
    const cur = ui.root.querySelector(".twframe");
    if (cur && cur.dataset.k === twKeyOf(v)) return;
    const old = ui.root.querySelector(".twwarm");
    if (old && old.dataset.k === twKeyOf(v)) return;
    if (old) old.remove();
    const f = newTwFrame(v, true); if (!f) return;
    ui.root.append(f);
    clearTimeout(tw.warmT); tw.warmT = setTimeout(() => { if (f.isConnected && f.classList.contains("twwarm")) f.remove(); }, 25000); // not picked: let it go
  };
  const hideTwitch = () => {
    if (!ui) return;
    for (const n of ui.root.querySelectorAll(".twframe, .twwarm")) n.remove();
    ui.root.classList.remove("on-twitch", "panchat"); clearTimeout(tw.warmT); clearInterval(tw.goT); twProbeStop();
    state.twVod = null;
    stopChat();
    ui.comB.title = "Comments"; ui.comB.setAttribute("aria-label", "Comments");
  };
  const playTwitch = (v, vod = null) => {
    if (v.off && !vod) { state.twInfo = v; showPanel("info"); return; } // offline: their past broadcasts
    state.t = 0; saveSession();
    ui.root.classList.remove("show-msg", "show-start");
    // no need for a YouTube video page first: Twitch's player simply goes over whatever page you're on (much faster)
    if (onWatchTv()) cmd({ cmd: "pause" }); pauseYouTube(); // (both: YouTube's player, and any other video on the page)
    state.twVod = vod;
    const what = vod || v;
    let f = ui.root.querySelector(".twframe");
    if (!f || f.dataset.k !== twKeyOf(what)) {
      if (f) f.remove();
      const warm = ui.root.querySelector(".twwarm");
      if (warm && warm.dataset.k === twKeyOf(what)) { // already loading: go (again until it hears it, in case it's still starting up)
        f = warm; f.className = "twframe"; clearTimeout(tw.warmT);
        const fr = f; let n = 0; clearInterval(tw.goT); twFrameCmd(fr, { cmd: "go" });
        tw.goT = setInterval(() => { if (++n > 40 || !fr.isConnected) clearInterval(tw.goT); else twFrameCmd(fr, { cmd: "go" }); }, 150);
      }
      else { if (warm) warm.remove(); f = newTwFrame(what, false); if (!f) return; }
      ui.root.insertBefore(f, ui.root.firstChild.nextSibling);
      tw.playing = false; tw.paused = false;
    }
    ui.root.classList.add("on-twitch");
    ui.comB.title = "Chat (O) · Shift+O: move it between the video and the list"; ui.comB.setAttribute("aria-label", "Chat");
    if (!vod && chatWanted()) startChat(v); else stopChat(); // the chat only runs while you can see it (and starts with what was just said)
    twExtFix();
    if (!vod) xlog(`${v.login}: plays in the ${f.dataset.full ? "full page (with extensions)" : "light player"}`);
    if (!vod && !f.dataset.full) twProbe(v); else twProbeStop(); // (does this streamer use extensions? looked at out of sight)
    ui.curtain.style.display = "none";
    clearTimeout(state.startTimer);
    state.lastEvt = "playing"; state.twIdleAt = Date.now();
    showNow();
    if (state.panel === "info" || state.panel === "comments") renderPanel();
  };
  // While YTV is open: look again every 90 s. New streams join the Twitch channel (in your order) and you hear who went live.
  let twWatchT = 0, twKnown = null;
  const stopTwitchWatch = () => { clearInterval(twWatchT); twWatchT = 0; twKnown = null; };
  let twTickN = 0;
  const twitchTick = async () => {
    if (!ui || !cfg || !cfg.tv.twitch.enabled || !cfg.tv.twitch.logins.length || document.hidden) return;
    if (ecoOn() && twTickN++ % 2) return; // (battery saver: every 3 minutes instead of 1½)
    const items = await twitchLive(true);
    if (!ui) return;
    const ids = new Set(items.filter((v) => !v.off).map((v) => v.id));
    if (twKnown && cfg.tv.twitch.alerts.length) { const fresh = items.filter((v) => !v.off && !twKnown.has(v.id) && cfg.tv.twitch.alerts.includes(v.login)); for (const v of fresh.slice(0, 3)) liveCard(v); }
    twKnown = ids;
    const col = currentCol();
    if (col && col.twitch && !state.stay && items.length) { // refresh the list, keeping what's playing where it is
      const cur = current(), byId = new Map(items.map((v) => [v.id, v]));
      const next = items.slice();
      if (cur && !byId.has(cur.id)) next.splice(Math.min(state.pos, next.length), 0, cur); // it just ended: keep it until you move on
      { const seen = new Set(); for (let i = 0; i < next.length; i++) { if (seen.has(next[i].id)) { next.splice(i, 1); i--; } else seen.add(next[i].id); } } // (never the same stream twice)
      const nowV = cur && cur.tw && !cur.vod ? byId.get(cur.id) : null, endedNow = !!(cur && cur.tw && !cur.vod && (!nowV || nowV.off));
      if (!endedNow) state.twEnd = null;
      else if (!state.twEnd || state.twEnd.id !== cur.id) state.twEnd = { id: cur.id, at: Date.now(), done: false };
      else if (!state.twEnd.done && Date.now() - state.twEnd.at > 150000 && chat.login === cur.login) { state.twEnd.done = true; chatEnded(); }
      state.queue = next; state.pos = Math.max(0, next.findIndex((v) => cur && v.id === cur.id));
      state.history = [];
      saveSession(); refreshList(); showNow();
    }
    if (browse.has(TWITCH_ID)) { browse.delete(TWITCH_ID); if (state.panel === "src:" + TWITCH_ID) schedulePanel(); }
  };
  const startTwitchWatch = () => { if (twWatchT || !cfg || !cfg.tv.twitch.enabled) return; twWatchT = setInterval(twitchTick, 90 * 1000); twitchLive(false).then((items) => { if (!twKnown) twKnown = new Set(items.filter((v) => !v.off).map((v) => v.id)); }); };
  // Everything you watch, across all channels, tabs and Twitch, in order: Shift+[ and Shift+] go back and forth through it.
  // What was on when you last left TV: the channel, the video, where you were in it and what came next.
  // Opening TV again simply carries on there (kept on this computer, across tabs and restarts).
  const LAST_KEY = "ytv:lastplay";
  let lastSaveAt = 0;
  const saveLast = (force = false) => {
    const v = current();
    if (!ui || !v || !state.colId || (!force && performance.now() - lastSaveAt < 5000)) return;
    lastSaveAt = performance.now();
    const done = !v.tw && state.dur > 0 && state.dur - state.t < 15; // as good as finished: next time, what comes after it
    const next = state.stay ? [] : state.queue.slice(state.pos + 1).filter((x) => x && !x.tw && !played.has(x.id)).slice(0, 80).map(slimV);
    lsSet(LAST_KEY, { colId: state.colId, v: slimV(v), t: Math.floor(state.t || 0), done, next, at: Date.now() });
  };
  window.addEventListener("pagehide", () => saveLast(true));
  // (kept for this tab, so a reload or a page change doesn't lose it)
  const GHIST_KEY = "ytv:ghist";
  const ghist = (() => { try { const g = lsGet(GHIST_KEY, null) || JSON.parse(sessionStorage.getItem(GHIST_KEY) || "null"); if (g && Array.isArray(g.list) && Number.isInteger(g.pos)) { const list = g.list.filter((e) => e && e.v && typeof e.v.id === "string").slice(-2000); return { list, pos: Math.min(Math.max(-1, g.pos), list.length - 1) }; } } catch {} return { list: [], pos: -1 }; })();
  let ghistT = 0;
  // (written at most twice a second, never later than that)
  const saveGhist = () => { if (!ghistT) ghistT = setTimeout(() => { ghistT = 0; lsSet(GHIST_KEY, ghist); }, 500); if (ui && (state.panel === "history" || state.panel === "cont")) schedulePanel(); };
  window.addEventListener("pagehide", () => { if (ghistT) lsSet(GHIST_KEY, ghist); });
  const slimV = (v) => { const o = {}; for (const k of ["id", "title", "channel", "creator", "len", "age", "tw", "login", "vod", "off", "thumb"]) if (v[k] !== undefined) o[k] = v[k]; return o; };
  // Whatever plays is where you are in it: the same one as here (you stepped to it) or the next one changes nothing
  // but your place; anything else is added at the end. (Nothing is ever cut off: after stepping back with Shift+[,
  // playing something else used to drop everything newer, like a browser's back and forward. That emptied History)
  const noteWatched = (v) => {
    if (!v) return;
    const here = ghist.list[ghist.pos], next = ghist.list[ghist.pos + 1];
    if (here && here.v.id === v.id) return;
    if (next && next.v.id === v.id) { ghist.pos++; saveGhist(); return; }
    ghist.list.push({ colId: state.colId, v: slimV(v), at: Date.now() });
    const max = cfg ? cfg.tv.histMax : 200; // (Settings → List → History)
    while (ghist.list.length > max) { ghist.list.shift(); ghist.pos--; }
    ghist.pos = ghist.list.length - 1;
    saveGhist();
  };
  const historyStep = (d) => historyGo(ghist.pos + d);
  const historyGo = (to) => {
    if (to < 0) return toast("That’s the first thing you watched");
    if (to >= ghist.list.length) return nextVideo(); // forward past the end: simply what's next
    const e = ghist.list[to], from = ghist.pos;
    const cols = chans(), ci = cols.findIndex((c) => c.id === e.colId);
    if (e.colId === state.colId) {
      let i = state.queue.findIndex((x) => x.id === e.v.id);
      if (i < 0 && state.queue.length) { // no longer in the list (watched ones leave it): it comes back right after what's playing
        const hist = idsOfHistory(); state.queue.splice(state.pos + 1, 0, { ...e.v, nx: 1 }); fixHistory(hist); i = state.pos + 1;
      }
      // (further down the list: it comes up to right after what's playing, so what you lined up in between stays lined up)
      if (i > state.pos + 1 && !sortOff() && !(currentCol() && currentCol().twitch)) { moveItem(i, state.pos + 1); i = state.pos + 1; }
      if (i >= 0) { played.delete(e.v.id); ghist.pos = to; saveGhist(); return goTo(i); }
    }
    const at = ci >= 0 ? ci : cols.findIndex((c) => e.v.tw ? c.twitch : !c.feed && !c.twitch); // its channel is gone: play it on another one
    if (at < 0) { ghist.pos = from; return toast("That channel isn’t there any more"); }
    ghist.pos = to; saveGhist();
    pendingFirst = { v: e.v, t: e.v.tw ? 0 : resumeOf(e.v.id), similar: false }; tune(at);
  };
  const playCurrent = (start = 0, keep = false) => {
    pruneMusic();
    trimTrail();
    const v = current();
    if (!v) return;
    noteWatched(v);
    lastSaveAt = 0; saveLast(true);
    if (v.tw) return playTwitch(v);
    state.twVod = null;
    hideTwitch();
    syncVideoUrl(v.id);
    state.t = start;
    saveSession();
    ui.root.classList.remove("show-msg", "show-start");
    if (!onWatchTv()) { location.assign(`/watch?v=${v.id}${start > 5 ? "&t=" + Math.floor(start) + "s" : ""}`); return; } // TV continues on that page (from where you were in it)
    if (keep) { // TV was switched on over this very video: it simply keeps playing
      state.lastEvt = "playing";
      cmd({ cmd: "announce", q: cfg ? cfg.tv.videoQuality : "premium" });
      ui.curtain.style.display = "none";
      showNow();
      return;
    }
    state.loadAt = Date.now(); state.loadId = v.id;
    cmd({ cmd: "load", id: v.id, start, q: cfg ? cfg.tv.videoQuality : "premium" });
    ui.curtain.style.display = "none";
    clearTimeout(state.startTimer);
    armStart(5000);
    showNow();
  };
  // A streamer you only looked in on (watched from search or a game, never added): once something else plays, they
  // leave the Twitch list again. Added with + while watching: they stay.
  const dropDropIns = () => {
    const col = currentCol(), cur = current();
    if (!col || !col.twitch || !cur || !cfg) return;
    const mine = new Set(cfg.tv.twitch.logins);
    const gone = (x) => x && x.tw && x.login && !x.vod && !mine.has(x.login) && x.id !== cur.id;
    if (!state.queue.some(gone)) return;
    const hist = idsOfHistory();
    state.queue = state.queue.filter((x) => !gone(x));
    state.pos = Math.max(0, state.queue.findIndex((x) => x.id === cur.id));
    fixHistory(hist);
    browse.delete(TWITCH_ID); saveSession(); schedulePanel();
  };
  // ---- YTV's own play bar (Settings → Playing). It drives YouTube's own player: nothing about playback changes,
  // only what you see and click. Everything that moves is a transform or opacity (the compositor does it: 60 fps and up).
  const pb = { el: null, chapters: [], sb: null, forId: "", drag: false, w: 0, dur: 0, hoverT: -1, seekAt: 0 };
  const ownBarOn = () => !!(cfg && cfg.tv.ownBar);
  const vidEl = () => { const mp = document.getElementById("movie_player"); return mp ? mp.querySelector("video") : null; };
  const fmtT = (x) => { x = Math.max(0, Math.floor(x || 0)); const h = Math.floor(x / 3600), m = Math.floor((x % 3600) / 60), q = x % 60; return (h ? h + ":" + String(m).padStart(2, "0") : String(m)) + ":" + String(q).padStart(2, "0"); };
  const QLABEL = { hd2160: "2160p", hd1440: "1440p", hd1080: "1080p", hd720: "720p", large: "480p", medium: "360p", small: "240p", tiny: "144p" };
  // "0:00 Intro" lines in a description are its chapters (as on YouTube: at least three, the first at 0:00, in order)
  const TS_LINE = /^\s*[\[(\-–•*]?\s*(?:(\d{1,2}):)?(\d{1,2}):(\d{2})\s*[\])]?\s*[-–—:|]?\s*(\S.{0,119})$/;
  const parseChapters = (desc) => {
    const out = [];
    for (const line of String(desc || "").split("\n").slice(0, 400)) { const m = TS_LINE.exec(line); if (m) out.push({ t: (+(m[1] || 0)) * 3600 + (+m[2]) * 60 + (+m[3]), title: m[4].trim() }); }
    if (out.length < 3 || out[0].t !== 0) return [];
    for (let i = 1; i < out.length; i++) if (out[i].t <= out[i - 1].t) return [];
    return out;
  };
  const chapterAt = (t) => { let c = null; for (const x of pb.chapters) { if (x.t <= t) c = x; else break; } return c; };
  // YouTube's own small preview pictures for this video (the ones over its progress bar)
  const parseSb = (spec) => {
    const parts = String(spec || "").split("|"), base = parts[0];
    if (!/^https:\/\/i\d?\.ytimg\.com\/sb\//.test(base)) return null;
    let best = null;
    for (let i = 1; i < parts.length; i++) {
      const f = parts[i].split("#"); if (f.length < 8) continue;
      const L = { i: i - 1, w: +f[0], h: +f[1], count: +f[2], cols: +f[3], rows: +f[4], interval: +f[5], name: f[6], sigh: f[7] };
      if (!(L.w > 0 && L.h > 0 && L.count > 0 && L.cols > 0 && L.rows > 0)) continue;
      if (!best || (L.w <= 200 && L.w > best.w) || (best.w > 200 && L.w < best.w)) best = L;
    }
    return best ? { base, ...best } : null;
  };
  const sbFrame = (sb, t, dur) => {
    const idx = Math.min(sb.count - 1, Math.max(0, sb.interval > 0 ? Math.floor((t * 1000) / sb.interval) : Math.floor((t / Math.max(1, dur)) * sb.count)));
    const per = sb.cols * sb.rows, page = Math.floor(idx / per), k = idx % per;
    return { url: sb.base.replace("$L", String(sb.i)).replace("$N", sb.name.replace("$M", String(page))) + "&sigh=" + encodeURIComponent(sb.sigh).replace(/%24/g, "$"), x: (k % sb.cols) * sb.w, y: Math.floor(k / sb.cols) * sb.h };
  };
  // "Most replayed": YouTube's graph of where people watch again, shown above the line all the time (faint; clearer
  // while you point at the bar). From the video's page, which YTV has usually read already for its description.
  const heatOf = (data) => {
    try {
      // (YouTube has kept it in two places over time: newer pages as a list of "markers", older ones as "heat markers")
      for (const e of findAll(data, "macroMarkersListEntity")) {
        const L = e && e.markersList;
        if (L && L.markerType === "MARKER_TYPE_HEATMAP" && Array.isArray(L.markers) && L.markers.length)
          return L.markers.map((x) => [Number(x.startMillis) / 1000, Number(x.durationMillis) / 1000, Number(x.intensityScoreNormalized)]).filter((a) => a.every(Number.isFinite)).slice(0, 400);
      }
      const hr = findAll(data, "heatmapRenderer")[0], old = hr && Array.isArray(hr.heatMarkers) ? hr.heatMarkers.map((m) => m && m.heatMarkerRenderer).filter(Boolean) : [];
      if (old.length) return old.map((x) => [Number(x.timeRangeStartMillis) / 1000, Number(x.markerDurationMillis) / 1000, Number(x.heatMarkerIntensityScoreNormalized)]).filter((a) => a.every(Number.isFinite)).slice(0, 400);
    } catch {}
    return null;
  };
  const pbHeat = (id) => {
    const old = pb.el && pb.el.querySelector(".pbheat"); if (old) old.remove();
    if (!pb.el || !ID_RE.test(id || "")) return;
    watchData(id).then((d) => {
      const mk = heatOf(d.data); if (!mk || mk.length < 4 || pb.forId !== id || !pb.el) return;
      const end = Math.max(...mk.map(([s0, d0]) => s0 + d0)); if (!(end > 0)) return;
      // a smooth outline through the middle of each stretch, filled down to the line
      const pts = mk.map(([s0, d0, k]) => [((s0 + d0 / 2) / end) * 1000, 100 - Math.max(0, Math.min(1, k)) * 92]);
      let dd = `M0 100 L0 ${pts[0][1].toFixed(1)}`;
      for (let i = 0; i < pts.length - 1; i++) { const [x0, y0] = pts[i], [x1, y1] = pts[i + 1], mx = (x0 + x1) / 2; dd += ` Q${x0.toFixed(1)} ${y0.toFixed(1)} ${mx.toFixed(1)} ${((y0 + y1) / 2).toFixed(1)}`; }
      dd += ` L1000 ${pts[pts.length - 1][1].toFixed(1)} L1000 100 Z`;
      const box = el("div", "pbheat"); box.append(svgPath("0 0 1000 100", dd)); // (not "pbh": that's the play head)
      const line = pb.el.querySelector(".pbl"); if (line) line.prepend(box);
    }).catch(() => {});
  };
  const pbMeta = (id, desc, sbSpec) => { // a video started: its chapters and preview pictures
    pb.forId = id; pb.chapters = parseChapters(desc); pb.sb = parseSb(sbSpec); pb.dur = 0;
    { const old = pb.el && pb.el.querySelector(".pbheat"); if (old) old.remove(); }
    clearTimeout(pb.heatT); pb.heatT = setTimeout(() => { if (pb.forId === id && !document.hidden) pbHeat(id); }, 2500); // (a moment after the video starts: the page it comes from is usually being read for the video's details anyway, and is shared)
    if (pb.el) { pb.el.classList.toggle("haschap", pb.chapters.length > 0); chs.sticky = false; showChapters(false); }
    if (pb.el) pb.el.querySelectorAll(".pbc").forEach((n) => n.remove());
  };
  const pbMarks = (dur) => {
    if (!pb.el || !(dur > 0) || pb.dur === dur) return;
    pb.dur = dur;
    const tr = pb.el.querySelector(".pbt"); tr.querySelectorAll(".pbc").forEach((n) => n.remove());
    for (const c of pb.chapters.slice(1)) if (c.t < dur - 1) { const m = el("span", "pbc"); m.style.left = `${(c.t / dur) * 100}%`; tr.append(m); }
  };
  const pbSync = (jump = false) => {
    if (!ui || !pb.el || !ownBarOn()) return;
    const mp = document.getElementById("movie_player"), v = vidEl();
    ui.root.classList.toggle("adon", !!(mp && mp.classList.contains("ad-showing")));
    if (!v || ui.root.classList.contains("on-twitch")) return;
    const dur = Number.isFinite(v.duration) ? v.duration : 0, t = pb.drag ? pb.hoverT : v.currentTime || 0;
    if (dur > 0) pbMarks(dur);
    const f = dur > 0 ? Math.min(1, Math.max(0, t / dur)) : 0;
    // (a jump in the same video: the line and head ease over to the new place instead of snapping there)
    if (!pb.drag && pb.lastF !== undefined && pb.lastDur === dur && Math.abs(f - pb.lastF) * dur > 1.5) { pb.el.classList.add("glide"); clearTimeout(pb.glideT); pb.glideT = setTimeout(() => pb.el && pb.el.classList.remove("glide"), 300); }
    else if (pb.lastDur !== dur) pb.el.classList.remove("glide");
    pb.lastF = f; pb.lastDur = dur; void jump;
    chapterTick(t);
    pb.fill.style.transform = `scaleX(${f})`;
    pb.handle.style.transform = `translateX(${(f * pb.w).toFixed(1)}px)`;
    let bf = 0; try { for (let i = 0; i < v.buffered.length; i++) if (v.buffered.start(i) <= t + 1 && v.buffered.end(i) > bf) bf = v.buffered.end(i); } catch {}
    pb.buf.style.transform = `scaleX(${dur > 0 ? Math.min(1, bf / dur) : 0})`;
    const txt = fmtT(t), d = fmtT(dur);
    if (pb.timeA.textContent !== txt) pb.timeA.textContent = txt;
    if (pb.timeB.textContent !== " / " + d) pb.timeB.textContent = " / " + d;
    if (pb.ta && pb.ta.textContent !== txt) pb.ta.textContent = txt;
    const left = "-" + fmtT(Math.max(0, dur - t)); if (pb.tb && pb.tb.textContent !== left) pb.tb.textContent = left;
    const paused = v.paused;
    if (pb.playB._p !== paused) { pb.playB._p = paused; pb.playB.replaceChildren(icon(paused ? "play" : "pause")); pb.playB.title = paused ? "Play" : "Pause"; pb.playB.setAttribute("aria-label", pb.playB.title); }
    const quiet = v.muted || v.volume === 0;
    if (pb.muteB._m !== quiet) { pb.muteB._m = quiet; pb.muteB.replaceChildren(icon(quiet ? "vol-off" : "vol")); }
    if (!pb.volF.parentNode.classList.contains("drag")) pb.volF.style.transform = `scaleY(${quiet ? 0 : Math.min(1, v.volume)})`;
  };
  const pbMeasure = () => { if (pb.el) { const r = pb.line.getBoundingClientRect(), z = (cfg ? cfg.tv.uiScale : 100) / 100; pb.w = r.width / z; pb.x0 = r.left; pb.wPx = r.width; } };
  const pbHover = (e) => {
    const v = vidEl(), dur = v && Number.isFinite(v.duration) ? v.duration : 0; if (!dur) return;
    if (chs.on && pb.chSync) { chs.hover = true; pb.chSync(e.clientX); } // (the chapters above follow along)
    if (!pb.wPx || !pb.drag) pbMeasure();
    const f = Math.min(1, Math.max(0, (e.clientX - pb.x0) / Math.max(1, pb.wPx))), t = f * dur;
    pb.hoverT = t;
    const tipW = pb.tip.offsetWidth || 180, x = Math.min(pb.w - tipW, Math.max(0, f * pb.w - tipW / 2));
    pb.tip.style.transform = `translateX(${x.toFixed(1)}px)`;
    pb.tipT.textContent = fmtT(t);
    const c = chapterAt(t); pb.tipC.textContent = c ? c.title : "";
    if (pb.sb) { const fr = sbFrame(pb.sb, t, dur); if (pb.im._u !== fr.url) { pb.im._u = fr.url; pb.im.style.backgroundImage = `url("${fr.url}")`; } pb.im.style.width = pb.sb.w + "px"; pb.im.style.height = pb.sb.h + "px"; pb.im.style.backgroundPosition = `-${fr.x}px -${fr.y}px`; pb.im.hidden = false; }
    else pb.im.hidden = true;
    if (pb.drag) { pbSync(); const now = performance.now(); if (now - pb.seekAt > 180) { pb.seekAt = now; cmd({ cmd: "seekto", start: t, done: false }); } }
  };
  const buildPlayBar = () => {
    const box = el("div", "ypb"), line = el("div", "pbl"), tr = el("div", "pbt"), buf = el("i", "pbb"), fill = el("i", "pbf"), handle = el("i", "pbh");
    const tip = el("div", "pbtip"), im = el("div", "pbim"), tipT = el("span", "pbtt"), tipC = el("span", "pbcn"); im.hidden = true;
    tip.append(im, tipC, tipT); tr.append(buf, fill); line.append(tr, handle, tip);
    line.addEventListener("pointermove", pbHover);
    line.addEventListener("pointerdown", (e) => { if (e.button) return; e.preventDefault(); pb.quietAt = Date.now(); pb.drag = true; box.classList.add("drag"); try { line.setPointerCapture(e.pointerId); } catch {} pbMeasure(); pbHover(e); });
    const up = (e) => { if (!pb.drag) return; pb.drag = false; pb.quietAt = Date.now(); box.classList.remove("drag"); try { line.releasePointerCapture(e.pointerId); } catch {} if (pb.hoverT >= 0) cmd({ cmd: "seekto", start: pb.hoverT, done: true }); setTimeout(() => pbSync(true), 60); };
    line.addEventListener("pointerup", up); line.addEventListener("pointercancel", up);
    const L = el("div", "pbg l"), R = el("div", "pbg r");
    const playB = iconBtn("pause", "Pause", () => { const v = vidEl(); if (v) cmd({ cmd: v.paused ? "play" : "pause" }); }, "solid");
    const nextB = iconBtn("skip", "Next video", () => nextVideo(), "solid");
    const muteB = iconBtn("vol", "Mute / unmute", () => cmd({ cmd: "mute" }));
    const vw = el("div", "pbvw"), vol = el("div", "pbvol"), volF = el("i"); vol.append(el("b"), volF); vol.title = "Volume"; vw.append(muteB, vol);
    const setVol = (e) => { const r = volF.getBoundingClientRect(), tr = volF.parentNode.getBoundingClientRect(), z = (cfg ? cfg.tv.uiScale : 100) / 100, top = tr.top + 12 * z, bot = tr.bottom - 22 * z, f = Math.min(1, Math.max(0, (bot - e.clientY) / Math.max(1, bot - top))); volF.style.transform = `scaleY(${f})`; cmd({ cmd: "vol", v: Math.round(f * 100) }); };
    vol.addEventListener("pointerdown", (e) => { if (e.button) return; e.preventDefault(); vol.classList.add("drag"); try { vol.setPointerCapture(e.pointerId); } catch {} setVol(e); });
    vol.addEventListener("pointermove", (e) => { if (vol.classList.contains("drag")) setVol(e); });
    const volUp = (e) => { vol.classList.remove("drag"); try { vol.releasePointerCapture(e.pointerId); } catch {} };
    vol.addEventListener("pointerup", volUp); vol.addEventListener("pointercancel", volUp);
    // the scroll wheel over the speaker or its slider: louder / quieter in steps of 5
    vw.addEventListener("wheel", (e) => {
      const v = vidEl(); if (!v || !e.deltaY) return; e.preventDefault(); e.stopPropagation();
      const now = Math.round((v.muted ? 0 : v.volume) * 100), to = Math.min(100, Math.max(0, Math.round((now + (e.deltaY < 0 ? 5 : -5)) / 5) * 5));
      if (v.muted && to > 0) cmd({ cmd: "mute" });
      volF.style.transform = `scaleY(${to / 100})`; cmd({ cmd: "vol", v: to }); vw.classList.add("wheel"); clearTimeout(vw._wt); vw._wt = setTimeout(() => vw.classList.remove("wheel"), 900); wake();
    }, { passive: false });
    const time = el("span", "pbtime"), timeA = el("span", null, "0:00"), timeB = el("i", null, " / 0:00"); time.append(timeA, timeB);
    const qB = btn("", "Picture quality for this video", () => { if (!ui.pop.hidden) return closePop(); pb.qAnchor = qB; cmd({ cmd: "qlist" }); }, "pbq");
    const fsB = iconBtn("fs", "Full screen", () => toggleFullscreen());
    const ta = el("span", "pbte a", "0:00"), tb = el("span", "pbte b", "-0:00"); box.append(ta, tb); pb.ta = ta; pb.tb = tb;
    const prevB = iconBtn("skip-back", "Previous video", () => prevVideo(), "solid pbprev");
    const gridB = iconBtn("chevron", "Open the menu", () => toggleGrid(), "pbgrid");
    pb.place = () => { // (corners: play group left, picture group right. Pill: everything in one group in the middle)
      const pill = !!(cfg && cfg.tv.barStyle === "pill");
      if (pill) L.replaceChildren(prevB, playB, nextB, time, vw, qB, fsB, gridB); else { L.replaceChildren(playB, nextB, vw, time); R.replaceChildren(qB, fsB); }
    };
    pb.place();
    // chapters: a strip of pictures above the line, and a thin zone just over the line that brings it up
    const strip = el("div", "chs"), zone = el("div", "chz");
    const stay = () => clearTimeout(chs.t), leave = () => { clearTimeout(chs.t); if (!chs.sticky) chs.t = setTimeout(() => showChapters(false), 320); };
    zone.addEventListener("mouseenter", () => { stay(); if (!chs.on) showChapters(true); }); zone.addEventListener("mouseleave", leave);
    strip.addEventListener("mouseenter", stay); strip.addEventListener("mouseleave", (e) => { chs.hover = false; leave(e); });
    // the pointer's place across the strip is the place in the video's chapters: all the way left the first ones, all the
    // way right the last ones (a little room at each end, so the very first and last are easy to reach). It glides there.
    let chRaf = 0, chGoal = 0;
    const chGlide = () => {
      chRaf = 0; const d = chGoal - strip.scrollLeft;
      if (Math.abs(d) < 0.5) { strip.scrollLeft = chGoal; return; }
      strip.scrollLeft += d * 0.22; chRaf = requestAnimationFrame(chGlide);
    };
    // In step with the line below: wherever the pointer is, the chapter that part of the video belongs to sits right
    // under it, and at the exact spot where a chapter starts on the line, that chapter's card starts under the pointer
    // (in between, its card slides along in proportion). Over the strip and over the line alike.
    pb.chSync = (clientX) => {
      if (!pb.chapters.length) return;
      const max = strip.scrollWidth - strip.clientWidth; if (max <= 0) return;
      const v = vidEl(), dur = v && Number.isFinite(v.duration) ? v.duration : 0; if (!(dur > 0)) return;
      const lr = line.getBoundingClientRect(), sr = strip.getBoundingClientRect(); if (!lr.width || !strip.clientWidth) return;
      const z = sr.width / strip.clientWidth || 1; // (YTV's size setting zooms everything)
      const t = Math.min(1, Math.max(0, (clientX - lr.left) / lr.width)) * dur;
      const k = Math.max(0, chapterIndex(t)), c0 = pb.chapters[k], c1 = pb.chapters[k + 1], card = strip.children[k]; if (!c0 || !card) return;
      const nextCard = strip.children[k + 1], step = nextCard ? nextCard.offsetLeft - card.offsetLeft : card.offsetWidth;
      const frac = Math.min(1, Math.max(0, (t - c0.t) / Math.max(0.5, (c1 ? c1.t : dur) - c0.t)));
      chGoal = Math.round(Math.min(max, Math.max(0, card.offsetLeft + frac * step - (clientX - sr.left) / z)));
      if (!motionOn()) { strip.scrollLeft = chGoal; return; }
      if (!chRaf) chRaf = requestAnimationFrame(chGlide);
    };
    strip.addEventListener("pointermove", (e) => { if (e.pointerType === "touch") return; chs.hover = true; pb.chSync(e.clientX); }, { passive: true });
    line.addEventListener("pointerleave", () => { if (!strip.matches(":hover")) chs.hover = false; });
    strip.addEventListener("wheel", (e) => { e.stopPropagation(); if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) e.preventDefault(); }, { passive: false }); // (the pointer's place scrolls it now; the wheel only doesn't reach the page)
    pb.strip = strip;
    box.append(zone, strip, line, L, R);
    Object.assign(pb, { el: box, line, fill, buf, handle, tip, tipT, tipC, im, playB, muteB, volF, timeA, timeB, qB });
    try { new ResizeObserver(() => { pbMeasure(); pbSync(true); }).observe(line); } catch {}
    return box;
  };
  const pbQualityMenu = (d) => { // (the answer to "which qualities does this video have?")
    if (!ui || !pb.qAnchor || !Array.isArray(d.list) || !d.list.length) return;
    const items = d.list.filter((q) => QLABEL[q]).map((q) => {
      const b = btn("", QLABEL[q], () => { closePop(); cmd({ cmd: "setq", q }); pb.qB.textContent = QLABEL[q]; });
      b.setAttribute("role", "menuitemradio"); b.setAttribute("aria-checked", String(q === d.cur));
      b.append(el("span", "ck", q === d.cur ? "✓" : ""), el("span", null, QLABEL[q]));
      return b;
    });
    ui.pop.replaceChildren(el("div", "ph", "Picture quality"), ...items);
    placePop(pb.qAnchor, true); wake();
  };
  // ---- Chapters: a row of pictures that rises above the line (hover just above the line). Click one to go there.
  const chapterIndex = (t) => { let k = -1; for (let i = 0; i < pb.chapters.length; i++) { if (pb.chapters[i].t <= t + 0.25) k = i; else break; } return k; };
  const drawChapters = () => {
    if (!pb.strip) return;
    const v = vidEl(), dur = v && Number.isFinite(v.duration) ? v.duration : 0, key = pb.forId + "|" + pb.chapters.length + "|" + (pb.sb ? 1 : 0) + "|" + Math.round(dur);
    if (chs.key === key) return;
    chs.key = key; chs.cur = -1;
    pb.strip.replaceChildren(...pb.chapters.map((c, i) => {
      const b = el("button", "chc"); b.type = "button"; b.title = `Go to ${fmtT(c.t)} · ${c.title}`;
      const im = el("span", "chi");
      if (pb.sb && dur > 0) { const fr = sbFrame(pb.sb, Math.min(dur - 1, c.t + 2), dur), k = 176 / pb.sb.w; im.style.backgroundImage = `url("${fr.url}")`; im.style.backgroundSize = `${pb.sb.cols * pb.sb.w * k}px ${pb.sb.rows * pb.sb.h * k}px`; im.style.backgroundPosition = `-${fr.x * k}px -${fr.y * k}px`; }
      im.append(el("span", "cht", fmtT(c.t)));
      b.append(im, el("span", "chn", c.title));
      b.addEventListener("click", (e) => { e.stopPropagation(); pb.quietAt = Date.now(); cmd({ cmd: "seekto", start: c.t, done: true }); cmd({ cmd: "play" }); });
      b.dataset.i = String(i);
      return b;
    }));
  };
  const chapterTick = (t) => {
    if (!chs.on || !pb.strip) return;
    const k = chapterIndex(t); if (k === chs.cur) return;
    const first = chs.cur < 0; chs.cur = k;
    for (const n of pb.strip.children) n.classList.toggle("on", Number(n.dataset.i) === k);
    const n = pb.strip.children[k]; if (n && !chs.hover) pb.strip.scrollTo({ left: Math.max(0, n.offsetLeft - (pb.strip.clientWidth - n.offsetWidth) / 2), behavior: first || !motionOn() ? "auto" : "smooth" });
  };
  const showChapters = (on) => {
    if (!pb.el) return;
    on = !!on && pb.chapters.length > 0;
    clearTimeout(chs.t);
    if (on) { drawChapters(); chs.on = true; pb.el.classList.add("chon"); const v = vidEl(); chs.cur = -1; chapterTick(v ? v.currentTime : 0); }
    else { chs.on = false; pb.el.classList.remove("chon"); }
  };
  const toggleChapters = () => {
    if (!ui || !ownBarOn()) return;
    if (!pb.chapters.length) return toast("This video has no chapters");
    chs.sticky = !chs.on || !chs.sticky; showChapters(chs.sticky); wake();
  };
  // ---- play / pause: a small soft mark in the middle (YouTube's own is hidden)
  const ppMark = (paused) => {
    if (!ui || !motionOn() || ui.root.classList.contains("on-twitch")) return;
    if (!ui.ppi) { ui.ppi = el("div", "ppi"); ui.root.append(ui.ppi); }
    ui.ppi.replaceChildren(icon(paused ? "pause" : "play"));
    for (const a of ui.ppi.getAnimations()) a.cancel();
    ui.ppi.animate([{ opacity: 0, transform: "translate(-50%,-50%) scale(.8)" }, { opacity: .95, transform: "translate(-50%,-50%) scale(1)", offset: 0.25 }, { opacity: .95, transform: "translate(-50%,-50%) scale(1.04)", offset: 0.55 }, { opacity: 0, transform: "translate(-50%,-50%) scale(1.3)" }], { duration: 620, easing: "cubic-bezier(.2,.8,.2,1)" });
  };
  const syncOwnBar = () => {
    const on = ownBarOn() && !!ui;
    if (on) document.documentElement.setAttribute("data-ytv-bar", "1"); else document.documentElement.removeAttribute("data-ytv-bar");
    if (ui) { ui.root.classList.toggle("ownbar", on); ui.root.classList.toggle("pbpill", on && cfg.tv.barStyle === "pill"); ui.root.classList.toggle("pbthin", on && cfg.tv.barStyle === "line"); if (pb.place) pb.place(); if (on) { pbMeasure(); pbSync(true); } }
  };
  // (the video element tells when something changes: no polling. Its events don't bubble, so they're caught on the way down.)
  const onMedia = (e) => {
    if (!ui || !pb.el || !ownBarOn() || !e.target || e.target.tagName !== "VIDEO") return;
    if (e.type === "timeupdate" && (ui.root.classList.contains("fade") || document.hidden)) return; // nothing to draw while the bar isn't shown
    pbSync(e.type === "seeked" || e.type === "loadedmetadata" || e.type === "emptied");
    pbRun();
    // you paused or played it (not a video starting, ending, or a jump in it): the mark in the middle
    if ((e.type === "pause" || e.type === "play") && Date.now() - (pb.quietAt || 0) > 1500 && !e.target.seeking && !e.target.ended && e.target.currentTime > 0.6 && e.target.readyState >= 2 && Date.now() - (state.loadAt || 0) > 2500 && !document.hidden && !ui.root.classList.contains("adon")) ppMark(e.type === "pause");
  };
  // While it plays and the bar is in view, the line and its head move every frame (smooth, not in quarter-second steps).
  // Nothing runs while the bar is hidden or the video is paused.
  let pbRaf = 0;
  const pbRun = () => {
    if (pbRaf || ecoOn()) return; // (battery saver: the line moves with the video's own time updates, a few times a second)
    const tick = () => {
      pbRaf = 0;
      const v = vidEl();
      if (!ui || !pb.el || !ownBarOn() || !v || v.paused || document.hidden || ui.root.classList.contains("fade") || ui.root.classList.contains("on-twitch")) return;
      // (only when there's something new to draw: the head moved half a pixel, or the clock a second. A long video
      // moves the line a pixel every few seconds: nothing is recalculated in the frames between)
      const dur = Number.isFinite(v.duration) ? v.duration : 0, t = v.currentTime || 0;
      const key = (dur > 0 ? Math.round((t / dur) * (pb.w || 0) * 2) : 0) + ":" + Math.floor(t) + ":" + dur;
      if (pb.drag || key !== pb.drawn) { pb.drawn = key; pbSync(); }
      // (while you drag: every frame; otherwise about 30 times a second, which is smooth for a line that moves a pixel at
      // a time, and a quarter of the wake-ups on a 120 Hz screen)
      if (pb.drag) pbRaf = requestAnimationFrame(tick); else pbRaf = setTimeout(() => { pbRaf = requestAnimationFrame(tick); }, 30);
    };
    pbRaf = requestAnimationFrame(tick);
  };
  for (const t of ["timeupdate", "play", "pause", "volumechange", "progress", "durationchange", "seeked", "loadedmetadata", "emptied"]) document.addEventListener(t, onMedia, true);
  // (a jump in the video: YouTube's player may pause and play again around it, which isn't you pausing)
  for (const t of ["seeking", "seeked", "waiting"]) document.addEventListener(t, (e) => { if (e.target && e.target.tagName === "VIDEO") pb.quietAt = Date.now(); }, true);
  // Times in a description ("12:34"): click one and the video goes there.
  const TS_ANY = /(?:(\d{1,2}):)?(\d{1,2}):(\d{2})(?!\d)/g;
  const descInto = (node, text, vid) => {
    const cur = current(), live = !!(cur && vid && cur.id === vid && !cur.tw);
    if (!live || !TS_ANY.test(text)) { node.textContent = text; return; }
    TS_ANY.lastIndex = 0;
    const out = []; let at = 0, m;
    while ((m = TS_ANY.exec(text))) {
      if (m.index > 0 && /[\d:]/.test(text[m.index - 1])) continue;
      const t = (+(m[1] || 0)) * 3600 + (+m[2]) * 60 + (+m[3]);
      if (m.index > at) out.push(document.createTextNode(text.slice(at, m.index)));
      const b = el("button", "dts", m[0]); b.type = "button"; b.title = `Go to ${m[0]}`;
      b.addEventListener("click", (e) => { e.stopPropagation(); const c = current(); if (c && c.id === vid) { pb.quietAt = Date.now(); cmd({ cmd: "seekto", start: t, done: true }); cmd({ cmd: "play" }); } });
      out.push(b); at = m.index + m[0].length;
      if (out.length > 600) break;
    }
    if (at < text.length) out.push(document.createTextNode(text.slice(at)));
    node.replaceChildren(...out);
  };
  // Someone you asked to hear about went live: a card at the top. Click it and you're watching.
  const liveCard = (v) => {
    if (!ui || !v) return;
    if (!ui.lives) { ui.lives = el("div", "lives"); ui.root.append(ui.lives); }
    if ([...ui.lives.children].some((c) => c.dataset.id === v.id)) return;
    while (ui.lives.children.length >= 3) ui.lives.firstChild.remove();
    const c = el("div", "livec"); c.dataset.id = v.id; c.tabIndex = 0; c.setAttribute("role", "button"); c.title = `Watch ${v.channel}`;
    const av = el("span", "lav"); if (/^https:\/\/static-cdn\.jtvnw\.net\//.test(v.avatar || "")) av.style.backgroundImage = `url(${v.avatar})`;
    const tx = el("span", "ltx"); tx.append(el("span", "ln", `${v.channel} is live`), el("span", "lg", v.game || "Twitch"));
    const x = el("button", "lx", "×"); x.type = "button"; x.title = "Dismiss"; x.setAttribute("aria-label", "Dismiss");
    const gone = () => { c.classList.add("out"); setTimeout(() => c.remove(), 260); };
    x.addEventListener("click", (e) => { e.stopPropagation(); gone(); });
    const go = () => {
      gone();
      const col = currentCol();
      if (col && col.twitch && state.queue.length) { // already on Twitch: switch stream
        let i = state.queue.findIndex((q) => q.id === v.id);
        if (i < 0) { state.queue.splice(state.pos + 1, 0, v); i = state.pos + 1; }
        return goTo(i);
      }
      startOnTwitch(v);
    };
    c.addEventListener("click", go);
    c.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); e.stopPropagation(); go(); } });
    c.append(av, tx, el("span", "lw", "Watch"), x);
    ui.lives.append(c);
    setTimeout(() => { if (c.isConnected && !c.matches(":hover")) gone(); else if (c.isConnected) setTimeout(gone, 3000); }, 7500); // (half as long as before: 7.5 s, 3 s more while hovered)
  };
  // Between two videos the next one's picture fades in, and fades out into the video when it plays.
  const showPoster = (v) => {
    if (!ui || !v || v.tw || !ID_RE.test(v.id) || !motionOn()) return hidePoster();
    if (!ui.poster) { ui.poster = el("div", "poster"); ui.curtain.after(ui.poster); }
    ui.poster.style.backgroundImage = `url(https://i.ytimg.com/vi/${v.id}/maxresdefault.jpg),url(https://i.ytimg.com/vi/${v.id}/hqdefault.jpg)`; // (sharp, as it is; the small one shows until the big one is in)
    ui.poster.dataset.id = v.id;
    clearTimeout(state.posterT); clearTimeout(state.posterIn);
    state.posterIn = setTimeout(() => { if (ui && ui.poster && ui.poster.dataset.id === v.id) ui.poster.classList.add("on"); }, 200); // (ready at once: no picture at all)
    state.posterT = setTimeout(hidePoster, 4500); // (never stays if the video doesn't start: what YouTube says is in view)
  };
  const warmNext = () => { // (the video itself can't be loaded ahead: YouTube's player plays one at a time. Its picture can.)
    const nv = state.queue[nextIndex()];
    if (!nv || nv.tw || !ID_RE.test(nv.id) || state.warmed === nv.id) return;
    state.warmed = nv.id;
    try { const i = new Image(); i.decoding = "async"; i.src = `https://i.ytimg.com/vi/${nv.id}/hqdefault.jpg`; const j = new Image(); j.decoding = "async"; j.src = `https://i.ytimg.com/vi/${nv.id}/maxresdefault.jpg`; state.warmImg = [i, j]; } catch {}
  };
  const hidePoster = () => { clearTimeout(state.posterT); clearTimeout(state.posterIn); if (ui && ui.poster) ui.poster.classList.remove("on"); dropGrow(); };
  // A video picked in the ∨ menu: its picture grows from its tile to the whole screen, and stays until the video plays.
  const dropGrow = () => {
    const g = state.growEl; if (!g) return;
    state.growEl = null; clearTimeout(state.growT);
    try { const an = g.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 280, easing: "ease", fill: "forwards" }); an.onfinish = an.oncancel = () => g.remove(); } catch { g.remove(); }
  };
  const growFrom = (tile, v) => {
    if (!ui || !motionOn() || !v || v.tw || !ID_RE.test(v.id)) return;
    const cur = current(); if (cur && cur.id === v.id && !ui.root.classList.contains("on-twitch")) return;
    const pic = tile && tile.querySelector(".vgp"); if (!pic) return;
    const r = pic.getBoundingClientRect(), R = ui.root.getBoundingClientRect(), z = (cfg ? cfg.tv.uiScale : 100) / 100;
    if (!(r.width > 0 && R.width > 0)) return;
    dropGrow();
    const g = el("div", "grow"); g.style.backgroundImage = `url(https://i.ytimg.com/vi/${v.id}/maxresdefault.jpg),url(https://i.ytimg.com/vi/${v.id}/hqdefault.jpg)`;
    ui.root.append(g); state.growEl = g;
    try {
      const an = g.animate([{ transform: `translate(${((r.left - R.left) / z).toFixed(1)}px,${((r.top - R.top) / z).toFixed(1)}px) scale(${(r.width / R.width).toFixed(4)},${(r.height / R.height).toFixed(4)})` }, { transform: "none" }], { duration: 420, easing: "cubic-bezier(.2,.8,.2,1)" });
      an.onfinish = () => { g.style.zIndex = "1"; }; // (grown: the title and the list show over it again)
    } catch {}
    state.growT = setTimeout(dropGrow, 7000); // (never stays if the video doesn't start)
  };
  const goTo = (i, { pushHistory = true } = {}) => {
    if (ui && ui.upn) ui.upn.classList.remove("on");
    if (i < 0 || i >= state.queue.length) return;
    const was = current();
    if (was && state.t > 0 && state.lastEvt) { resumeT = 0; saveResume(was.id, state.t, state.dur || 0); } // remember exactly where you left it
    if (pushHistory && i !== state.pos) state.history.push(state.pos);
    state.pos = i;
    if (state.queue[i]) delete state.queue[i].bk;
    state.lastEvt = "";
    dropDropIns(); // (can shift the list: from here on it's state.pos, not i)
    if (was && state.queue[state.pos] && was.id !== state.queue[state.pos].id) showPoster(state.queue[state.pos]);
    playCurrent(resumeOf(state.queue[state.pos].id)); // carries on where you left it
    if (gridShown()) schedulePanel(); // (the ∨ menu follows: what's playing moves up, what's watched goes)
  };
  // Picking a video in Up next plays it now without passing over the ones before it: it moves to
  // right after the current video, and the list carries on from where it was afterwards.
  const jumpTo = (i) => {
    if (i === state.pos || i < 0 || i >= state.queue.length) return;
    state.pickedId = state.queue[i] && state.queue[i].id; // you picked this one: it plays whatever its date
    const col = currentCol(); if ((col && col.twitch) || sortOff()) return goTo(i); // Twitch, or sorting off: nothing moves, you just switch
    const [item] = state.queue.splice(i, 1);
    if (i < state.pos) state.pos -= 1;
    state.queue.splice(state.pos + 1, 0, item);
    goTo(state.pos + 1);
  };
  // Sorting back on: from now on watched videos grey, fold and leave as usual. What you fully watched in the tab you're
  // on goes now (Cmd+Z brings it back, and sorting stays on); what's playing moves to the top, the rest keeps its order.
  // S keeps your place: what's playing (or, if it's out of view, the first row you see) stays where it is on screen
  // (half under the top: it settles at the top), and every row that shifts glides to its new place.
  let sortAt = -1e9;
  const toggleSorting = () => {
    if (!cfg) return;
    sortAt = performance.now();
    const b = ui && isListTab(state.panel) ? ui.pbody : null;
    if (!b || !b.isConnected) return toggleSorting0();
    const bt = b.getBoundingClientRect().top, bh = b.clientHeight;
    const rows = [...b.querySelectorAll(".sw:not(.gone)")];
    const before = new Map(rows.map((n) => [n.dataset.id, n.getBoundingClientRect().top]));
    const inView = (n) => { const q = n.getBoundingClientRect(); return q.height > 0 && q.bottom > bt + 1 && q.top < bt + bh - 1; };
    let anchor = b.querySelector(".sw.curw:not(.gone)");
    if (anchor && !inView(anchor)) anchor = null;
    if (!anchor) anchor = rows.find(inView) || null;
    const id = anchor && anchor.dataset.id;
    let off = anchor ? before.get(id) - bt : 0;
    if (anchor && anchor.classList.contains("curw") && off < 0) off = 0; // half under the top: it settles at the top
    toggleSorting0();
    if (panelRaf) { cancelAnimationFrame(panelRaf); panelRaf = 0; }
    try { renderPanel(false); } catch (err) { logErr("list", err); }
    const a2 = id ? [...b.querySelectorAll(".sw:not(.gone)")].find((n) => n.dataset.id === id) : null;
    if (a2) b.scrollTop += a2.getBoundingClientRect().top - bt - off;
    if (!motionOn()) return;
    ui.nowbar.classList.add("ease"); clearTimeout(ui.nowbar._ease); ui.nowbar._ease = setTimeout(() => ui && ui.nowbar.classList.remove("ease"), 360);
    for (const n of b.querySelectorAll(".sw:not(.gone)")) {
      const t0 = before.get(n.dataset.id);
      if (t0 === undefined) continue;
      const dy = t0 - n.getBoundingClientRect().top;
      if (Math.abs(dy) < 1 || Math.abs(dy) > bh * 1.5) continue; // far off screen: nothing to see
      n.style.transition = "none"; n.style.transform = `translateY(${dy}px)`;
      requestAnimationFrame(() => { n.style.transition = "transform .3s cubic-bezier(.4,0,.2,1)"; n.style.transform = ""; });
      clearTimeout(n._sortT); n._sortT = setTimeout(() => { n.style.transition = ""; }, 380);
    }
  };
  // Sorting never rewrites the past. Off: the list stays exactly as it is (and what's in the Watched bar is remembered as
  // such). Back on: what's playing goes to the top, right under the Watched bar, which holds just what it held before;
  // everything else keeps its place and stays in view. From then on, each video you leave goes into the Watched bar.
  const toggleSorting0 = () => {
    const turningOn = cfg.tv.keepOrder;
    if (!turningOn) {
      state.queue.forEach((x, k) => { if (x && k < state.pos) x.w = 1; }); // (the Watched bar as it is now)
      cfg.tv.keepOrder = true; writeCfg(); saveSession();
      toast("Sorting off"); updateFilterUi(); schedulePanel(); return;
    }
    cfg.tv.keepOrder = false; writeCfg();
    dumbPlayed.clear();
    const tab = isListTab(state.panel) ? state.panel : playingTab(), cur = current();
    if (cur && (tabKind(tab) === "live" || tabKind(playingTab()) === "live")) {
      const hist = idsOfHistory();
      const fold = state.queue.filter((x) => x && x.w && x.id !== cur.id), rest = state.queue.filter((x) => x && !x.w && x.id !== cur.id);
      delete cur.w;
      state.queue = [...fold, cur, ...rest]; state.pos = fold.length; fixHistory(hist);
      for (const x of rest) { played.delete(x.id); if (seen.has(x.id) || progressOf(x) > 0) x.nx = 1; } // played while sorting was off: still in view, as you left it (even where seen videos are skipped)
      saveSession();
    }
    updateFilterUi(); toast("Sorting on"); schedulePanel();
  };
  const remaining = () => state.queue.slice(state.pos + 1).filter((v) => !played.has(v.id)).length;
  // Fetch more videos for what's playing now: on-topic videos while exploring, similar ones while
  // staying on a topic, fresh recommendations on Home, a rebuilt lineup on a normal channel.
  let topping = null;
  const EXPLORE_VARIANTS = ["", "compilation", "best", "new", "2025", "2026", "highlights", "moments"];
  // When YouTube has no next page to give (or only things you've seen): a fresh look at the channel's sources, then
  // videos like what's on. "Load more" always brings something.
  const moreFallback = async (col, v, have = new Set()) => {
    if (!col || col.watchLater || col.watchedChip || col.cont || col.twitch) return []; // (Twitch: who's live is all there is) Watch Later is your list and nothing else: it ends where it ends
    const fresh = (list) => list.filter((x) => x && usable(col, x) && !played.has(x.id) && !have.has(x.id));
    let got = [];
    try { got = fresh(await buildLineup(col, () => {}, () => {}, true)); } catch {}
    // still (almost) nothing new: videos like the last ones in the list, then like what's playing
    for (const from of col.homeFeed ? [] : [v, current()]) { // (Home: YouTube's Home only, never "videos like this one")
      if (got.length >= 6 || !from || from.tw || !ID_RE.test(from.id)) continue;
      try { const add = fresh(await similarTo(from.id)); const ids = new Set(got.map((x) => x.id)); got.push(...add.filter((x) => !ids.has(x.id))); } catch {}
    }
    return got;
  };
  const topUp = (want = 15) => {
    if (topping) return topping;
    topping = (async () => {
      const col = currentCol();
      if (!col || !current() || (col.feed && !state.stay) || ((col.watchLater || col.cont) && !state.stay)) return 0; // (Watch Later and Continue watching are loaded whole)
      let more = [];
      if (state.stay && state.stay.pick) more = await similarTo(current().id); // your own pick: then what's like it
      else if (state.stay && state.stay.by) more = await creatorVideos(current());
      else if (state.stay && state.stay.mode === "explore") {
        const q = state.stay.query;
        for (let tries = 0; tries < 3 && more.filter((v) => !state.queue.some((x) => x.id === v.id)).length < 4; tries++) {
          const variant = EXPLORE_VARIANTS[(state.stay.variant = ((state.stay.variant || 0) + 1) % EXPLORE_VARIANTS.length)];
          more.push(...(await searchTopic(variant ? `${q} ${variant}` : q, tries === 1 ? "CAI%253D" : "")).filter((v) => matchesTopic(v, q, true)));
        }
      } else if (state.stay && state.stay.by) more = await creatorVideos(current());
      else if (state.stay) more = await similarTo(current().id);
      else more = await moreLineup(col, want, new Set(state.queue.map((q) => q.id))); // the next pages: a channel never runs dry
      let fresh = more.filter((v) => usable(col, v) && !played.has(v.id) && !state.queue.some((q) => q.id === v.id)).slice(0, Math.max(40, want));
      if (!fresh.length && !state.stay) { fresh = (await moreFallback(col, state.queue[state.queue.length - 1], new Set(state.queue.map((q) => q.id)))).slice(0, 40); }
      if (fresh.length) { if (!state.stay) fresh = tidy(col, fresh, state.queue.slice(-6)); state.queue.push(...fresh); saveSession(); refreshList(); }
      return fresh.length;
    })().finally(() => { topping = null; });
    return topping;
  };

  /** Index of the next playable video after the current one (never a hidden creator or filtered video). */
  const nextIndex = (allowSeen = false) => {
    orderQueue(); // (in the order you picked in the funnel)
    const col = currentCol(), fOn = filterFor(col);
    for (let i = state.pos + 1; i < state.queue.length; i++) {
      const v = state.queue[i];
      if (sortOff()) { if (v.nx || ((!fOn || passFilter(v)) && (v.f || !col || !isBlocked(col, v)))) return i; continue; } // sorting off: simply the next one in the list
      if (v.nx && !played.has(v.id)) return i; // you put it there yourself
      if (v.bk) return i; // you stepped back over it with [: ] goes through it again
      if ((!col || usable(col, v)) && (!fOn || passFilter(v)) && (allowSeen || v.f || !played.has(v.id))) return i;
    }
    return -1;
  };
  const nextVideo = async () => {
    if (!state.queue.length) return;
    const col = currentCol();
    let i = nextIndex();
    for (let t = 0; i < 0 && t < (filterFor(col) ? 3 : 1); t++) { if (!(await topUp()) && t) break; i = nextIndex(); } // ran dry: wait for more instead of drifting (with filters on, a few pages)
    if (i < 0 && state.stay) {
      toast(state.stay.mode === "explore" ? `That’s all for “${state.stay.query}” for now — back to ${col.name}` : `No more similar videos — back to ${col.name}`);
      return backToMix();
    }
    if (i < 0 && col && (col.watchLater || col.cont)) return toast(`That’s the end of ${col.watchLater ? "your " : ""}${col.name}`); // finite: it stops here
    if (i < 0) i = nextIndex(true); // everything new has been played: allow repeats, still respecting filters
    if (i < 0 && col && col.feed) { toast(`That’s the end of your ${col.name} — swipe videos right in any channel to add more`); return showPanel("src:" + chans()[1 % chans().length].id); }
    if (i < 0 && filterFor(col)) return toast("Nothing more that matches your filters — loosen them with the funnel above the list");
    if (i < 0) return toast(col && (col.skipSeen || col.maxAge !== "any")
      ? `You’ve seen everything new on ${col.name} — loosen its filters in settings for more`
      : "Nothing more to play on this channel right now");
    // videos jumped over (hidden by a filter, on your Feed, a creator you hid…) would otherwise end up above what's
    // playing as if you'd watched them: they leave the list instead
    if (i > state.pos + 1 && !sortOff()) {
      const hist = idsOfHistory(), id = state.queue[i].id;
      const fOn = filterFor(col); // (only hidden by the list filter: they stay, for when you loosen it)
      state.queue = state.queue.filter((x, k) => k <= state.pos || k >= i || played.has(x.id) || (fOn && !passFilter(x) && (!col || usable(col, x))));
      i = state.queue.findIndex((x, k) => k > state.pos && x.id === id);
      fixHistory(hist);
    }
    goTo(i);
  };
  // [ : what you watched before on this channel; else the one above in the list; else what you watched before that, anywhere
  // Back ([): the videos you step back over come back as up next, in the order you watched them, so they stay in the
  // list and ] goes through them again (watched ones would otherwise hide, being below what's playing now)
  const stepBackTo = (j) => {
    const old = state.pos;
    for (let k = j + 1; k <= old && k < state.queue.length; k++) { const x = state.queue[k]; if (x) { played.delete(x.id); x.bk = 1; } }
    try { sessionStorage.setItem("hush:tv:played", JSON.stringify([...played].slice(-300))); } catch {}
    goTo(j, { pushHistory: false });
  };
  const prevVideo = () => {
    if (state.history.length) { const j = state.history.pop(); return j < state.pos ? stepBackTo(j) : goTo(j, { pushHistory: false }); }
    if (state.pos > 0) return stepBackTo(state.pos - 1);
    if (ghist.pos > 0) return historyStep(-1);
    toast("Nothing before this one yet");
  };

  // ---------------------------------------------------------------- more / less / creators
  const writeCfg = async () => { try { await chrome.storage.local.set({ cfg: SW.sanitizeConfig(cfg) }); } catch {} };
  // "More like this": stay on this topic — similar videos keep coming (each leads to the next)
  // until you go back to the channel's mix (B). Pressing it again re-anchors on what's playing.
  // the creator's own uploads: their Videos tab, or (when YouTube didn't say who) a search narrowed to that channel name
  const creatorVideos = async (v) => {
    const who = SW.normalizeCreator(creatorOf(v));
    try {
      if (who && (who.startsWith("@") || who.startsWith("channel/"))) return await readSource({ label: who, path: `/${who}/videos`, creator: who });
      const name = goodName(v.channel);
      if (name) return (await searchTopic(name, "")).filter((x) => creatorKey(x.channel) === creatorKey(name));
    } catch {}
    return [];
  };
  // "Explore topic": a side path that plays only one topic (e.g. "dashcam") until you go back.
  // Lineup = YouTube searches for the topic (by relevance, newest and most viewed), topped up with
  // related videos whose title matches the topic, so it doesn't drift.
  const SORTS = ["", "CAI%253D", "CAM%253D"]; // relevance, upload date, view count
  const searchTopic = async (query, sort) => {
    if (String(query).includes(" + ")) { // several topics: each searched, mixed together
      const lists = await Promise.all(String(query).split(" + ").map((q) => searchTopic(q.trim(), sort)));
      const out = []; for (let i = 0; lists.some((l) => i < l.length); i++) for (const l of lists) if (i < l.length) out.push(l[i]);
      return out;
    }
    return readSource({ path: `/results?search_query=${encodeURIComponent(query)}&sp=${sort || spFor(currentCol())}` });
  };
  const focusExploreTab = () => { if (isListTab(state.panel)) state.panel = "explore"; };
  // Several topics can be open at once: the one playing is "explore", the others wait as tabs with what was left of them.
  const parkStay = (keepId) => {
    if (!state.stay || state.stay.mode !== "explore") return;
    const items = state.queue.slice(state.pos + 1).filter((x) => !played.has(x.id) && x.id !== keepId).slice(0, 40);
    const q = state.stay.query;
    state.xtabs = [{ id: Math.random().toString(36).slice(2, 9), query: q, by: state.stay.by || "", pick: !!state.stay.pick, items },
      ...(state.xtabs || []).filter((x) => x.query !== q)].slice(0, 6);
  };
  const activateExplore = (xid, v) => {
    const x = (state.xtabs || []).find((t) => t.id === xid);
    if (!x || !current()) return;
    const cur = current(), first = v || x.items[0];
    if (!first) return;
    const nx = takeNx(first.id);
    if (state.stay) parkStay(first.id);
    else { state.base = state.queue.slice(state.pos + 1).filter((y) => !played.has(y.id) && y.id !== first.id); state.from = { item: cur, t: state.t }; }
    state.xtabs = (state.xtabs || []).filter((t) => t.id !== xid);
    state.stay = { mode: "explore", query: x.query, by: x.by || "", pick: !!x.pick };
    state.queue = [...state.queue.slice(0, state.pos + 1), first, ...x.items.filter((y) => y.id !== first.id && y.id !== cur.id)];
    putNx(nx, state.pos + 2); // (your lined-up videos stay next, after the one you clicked)
    if (state.base) { const ids = new Set(nx.map((y) => y.id)); state.base = state.base.filter((y) => !ids.has(y.id)); }
    state.panel = "explore"; tabsSig = "";
    saveSession();
    goTo(state.pos + 1);
  };
  const exploreTopic = async (query, anchor = null) => {
    const v = current(); const col = currentCol();
    query = String(query || "").trim().slice(0, 160);
    if (!v || !col || !query) return;
    closeExplore();
    toast(`Finding “${query}” videos…`);
    // Only that topic: YouTube searches (relevance, newest, most viewed), kept to videos that really match it.
    const found = await Promise.all(SORTS.map((s) => searchTopic(query, s)));
    let lists = found.map((l) => l.filter((x) => matchesTopic(x, query, true)));
    if (!lists.some((l) => l.length)) lists = found; // none mention it word for word (a hashtag, a nickname): what YouTube found for it
    const first = anchor && anchor.id !== v.id ? anchor : null;
    const taken = new Set([v.id, first && first.id]), items = [];
    for (let i = 0; lists.some((l) => i < l.length); i++) for (const l of lists) { const x = l[i]; if (x && !taken.has(x.id) && usable(col, x) && !played.has(x.id)) { taken.add(x.id); items.push(x); } }
    if (!items.length && !first) return toast(`Couldn’t find videos about “${query}”`);
    if (!state.stay) { state.base = state.queue.slice(state.pos + 1).filter((x) => !played.has(x.id) && (!first || x.id !== first.id)); state.from = { item: v, t: state.t }; }
    else if (state.stay.query !== query) parkStay(first && first.id);
    state.xtabs = (state.xtabs || []).filter((x) => x.query !== query);
    state.stay = { mode: "explore", query, sortsUsed: SORTS.length };
    state.queue = [...state.queue.slice(0, state.pos + 1), ...(first ? [first] : []), ...items]; // the chosen video starts the chain
    saveSession();
    focusExploreTab();
    showNow();
    if (state.panel !== "explore") showPanel("explore"); // (the list opens on it: what the topic found, right away)
    if (first) goTo(state.pos + 1); // a video picked in the list starts now; otherwise what's playing carries on and the topic follows
  };
  // Explore a creator: only their videos until you go back.
  const exploreCreator = async (anchor = null) => {
    const v = current(); const col = currentCol();
    const src = anchor || v;
    if (!v || !col || !src) return;
    closeExplore();
    const who = SW.normalizeCreator(creatorOf(src));
    const name = goodName(src.channel) || (who && who.startsWith("@") ? who : "this creator");
    toast(`Finding videos from ${name}…`);
    const list = await creatorVideos(src);
    const first = anchor && anchor.id !== v.id ? anchor : null;
    const taken = new Set([v.id, first && first.id]), vids = [];
    for (const x of list) if (x && !taken.has(x.id) && usable(col, x) && !played.has(x.id)) { taken.add(x.id); vids.push(x); }
    if (!vids.length && !first) return toast(`Couldn’t find videos from ${name}`);
    if (!state.stay) { state.base = state.queue.slice(state.pos + 1).filter((x) => !played.has(x.id) && (!first || x.id !== first.id)); state.from = { item: v, t: state.t }; }
    else if (state.stay.query !== name) parkStay(first && first.id);
    state.xtabs = (state.xtabs || []).filter((x) => x.query !== name);
    state.stay = { mode: "explore", query: name, by: who || "" };
    state.queue = [...state.queue.slice(0, state.pos + 1), ...(first ? [first] : []), ...vids.slice(0, 30)];
    saveSession();
    focusExploreTab();
    showNow();
    if (first) goTo(state.pos + 1);
  };
  // Search: a plain search box (E and Shift+E). Type and press Enter: YouTube's results open as a tab in the list (swipe
  // to add, click to watch). Under it, the topics of what's playing (or of the video you right-clicked): click one to
  // play only that topic until you go back (B).
  let lastSearch = "";
  const openSearch = (forVideo) => {
    if (!ui) return;
    const v = forVideo || current();
    const anchor = forVideo && current() && forVideo.id !== current().id ? forVideo : null;
    const box = ui.explore;
    const input = el("input"); input.type = "search"; input.maxLength = 100; input.placeholder = "Search YouTube"; input.setAttribute("aria-label", "Search YouTube"); input.value = forVideo ? "" : lastSearch;
    const note = el("p", "bulknote", ""); note.hidden = true;
    const ideas = el("div", "ideas");
    let busy = false;
    const search = async () => {
      const q = input.value.trim().slice(0, 100);
      if (!q || busy) return;
      busy = true; note.hidden = false; note.textContent = `Searching for “${q}”…`;
      let items = [], chans0 = [];
      const chP = SW.yt.searchChannels(q).catch(() => null); // (channels that match, at the top of the results: click one for its page)
      try {
        const pg = await SW.yt.videosPage(`/results?search_query=${encodeURIComponent(q)}&sp=EgIQAQ%253D%253D`); // videos only
        items = pg.videos.slice();
        if (pg.more && items.length < 40) { const more = await SW.yt.moreVideos(pg.more); items.push(...more.videos); }
      } catch {}
      try { chans0 = ((await chP) || []).filter((c) => c && c.creator && c.name).slice(0, 4); } catch {}
      busy = false;
      if (!ui) return;
      items = [...new Map(items.filter((x) => x && ID_RE.test(x.id)).map((x) => [x.id, x])).values()].slice(0, 80);
      if (!items.length && !chans0.length) { note.textContent = `Nothing found for “${q}”. Try other words.`; return; }
      lastSearch = q;
      const id = Math.random().toString(36).slice(2, 9);
      state.xtabs = [{ id, query: q, by: "", items, chans: chans0 }, ...(state.xtabs || []).filter((x) => x.query !== q)].slice(0, 6);
      saveSession(); closeExplore(); tabsSig = "";
      showPanel("x:" + id);
    };
    input.addEventListener("keydown", (e) => { e.stopPropagation(); if (e.key === "Enter") { e.preventDefault(); search(); } if (e.key === "Escape") { e.preventDefault(); closeExplore(); } });
    const field = el("div", "sfield"); const mag = el("span", "smag"); mag.append(icon("search")); field.append(mag, input);
    const parts = [field, note];
    const topics = false; // (just the search: no topic pills)
    if (topics) parts.push(el("p", "sub", "Play a topic from this video"), ideas);
    box.replaceChildren(...parts);
    box.classList.add("searchbox");
    box.hidden = false;
    if (motionOn()) { box.getAnimations().forEach((a) => a.cancel()); box.animate([{ opacity: 0, transform: "translate(-50%,-50%) translateY(-10px) scale(.96)" }, { opacity: 1, transform: "translate(-50%,-50%)" }], { duration: 240, easing: "cubic-bezier(.2,.9,.3,1.15)" }); }
    input.focus(); input.select();
    wake();
    if (!topics) return;
    const fill = (list, th) => {
      const label = (t) => (th && th.game && t === th.game ? "🎮 " : th && (th.tags || []).includes(t) ? "# " : "") + t;
      ideas.replaceChildren(...(list.length ? list : ["…"]).map((t) => btn(label(t), `Play only “${t}” until you go back (B)`, () => { if (t !== "…") exploreTopic(t, anchor); })));
    };
    fill(topicIdeas(v, v.keywords, {}), {});
    themeOf(v.id).then((th) => {
      if (!ui || box.hidden) return;
      if (th.keywords.length && !(v.keywords && v.keywords.length)) v.keywords = th.keywords;
      fill(topicIdeas(v, v.keywords, th), th);
    });
  };
  const openExplore = (forVideo) => openSearch(forVideo); // (Explore and Search are one box now)
  const closeExplore = () => { if (ui) { ui.explore.hidden = true; ui.explore.classList.remove("searchbox"); wake(); } };

  // Bulk add: paste video links, one per line, and add them all to your YouTube Watch Later list.
  const openBulkAdd = () => {
    if (!ui) return;
    const box = ui.explore;
    const area = el("textarea"); area.rows = 8; area.spellcheck = false; area.setAttribute("aria-label", "Video links, one per line");
    area.placeholder = "https://www.youtube.com/watch?v=…\nhttps://youtu.be/…\n(one link per line)";
    const note = el("p", "bulknote", "");
    const stopKeys = (e) => { e.stopPropagation(); if (e.key === "Escape") { e.preventDefault(); closeExplore(); } };
    area.addEventListener("keydown", stopKeys);
    let busy = false;
    const go = btn("Add to Watch Later", "Add these videos to your YouTube Watch Later list", async () => {
      if (busy) return;
      const { ids, skipped } = SW.parseVideoLinks(area.value);
      if (!ids.length) { note.textContent = skipped.length ? `Couldn’t find a video link in “${skipped[0].slice(0, 60)}”` : "Paste at least one video link first."; return; }
      busy = true; go.disabled = true; note.textContent = `Adding ${ids.length} video${ids.length > 1 ? "s" : ""}…`;
      const added = await SW.yt.addToWatchLater(ids, state.wlCtx);
      busy = false; go.disabled = false;
      const failed = ids.length - added.length;
      if (!added.length) { note.textContent = "YouTube didn’t accept that — are you signed in? Try again in a moment."; return; }
      toast(`Added ${added.length} video${added.length > 1 ? "s" : ""} to Watch Later` + (failed ? ` · ${failed} failed` : "") + (skipped.length ? ` · ${skipped.length} skipped (not video links)` : ""));
      closeExplore();
    }, "acc");
    const row = el("div", "row"); row.append(go, (() => { const c = btn("Cancel", "Close", () => closeExplore()); return c; })());
    box.replaceChildren(el("h3", null, "Add links to Watch Later"), el("p", null, "Paste YouTube video links, one per line. They’re added to your real YouTube Watch Later list."), area, note, row);
    box.hidden = false;
    area.focus();
    wake();
  };

  // Closing the topic's tab: the list goes back to the channel; the video playing now just keeps playing.
  const endTopic = () => {
    if (!state.stay) return;
    const col = currentCol();
    const base = (state.base || []).filter((x) => (x.f || !played.has(x.id)) && (x.f || usable(col, x)));
    state.stay = null; state.base = null; state.from = null;
    state.queue = [...state.queue.slice(0, state.pos + 1), ...base];
    if (remaining() < 3) topUp();
    if (state.panel === "explore") state.panel = playingTab();
    tabsSig = "";
    saveSession();
    showNow();
  };
  const backToMix = async () => {
    if (!state.stay) return;
    const col = currentCol();
    const from = state.from;
    const base = (state.base || []).filter((x) => (x.f || !played.has(x.id)) && (x.f || usable(col, x)) && (!from || x.id !== from.item.id));
    state.stay = null; state.base = null; state.from = null;
    if (from && from.item && current() && current().id === from.item.id) { // still on that video: only the list changes
      state.queue = [...state.queue.slice(0, state.pos + 1), ...base];
      if (remaining() < 3) topUp();
      saveSession();
      showNow();
      return;
    }
    if (from && from.item) { // the same video, at the moment you left it
      state.queue = [...state.queue.slice(0, state.pos + 1), from.item, ...base];
      state.history.push(state.pos);
      state.pos += 1;
      state.lastEvt = "";
      saveSession();
      return playCurrent(from.t || 0);
    }
    state.queue = [...state.queue.slice(0, state.pos + 1), ...base];
    if (remaining() < 3) await topUp();
    saveSession();
    showNow();
    nextVideo();
  };
  const creatorOf = (v) => v && (v.creator || v.channel || "");
  const refreshCreatorButton = () => {
    if (!ui || !ui.addB) return;
    const v = current(), col = currentCol();
    const on = collections().filter((c) => creatorIn(v, c)).map((c) => c.name);
    ui.addB.classList.toggle("on", !!on.length);
    ui.addB.title = on.length ? `On ${on.length === 1 ? on[0] : on.length + " channels"}: add to another channel, or make a new one` : "Add this creator to a channel, or make a new channel with them";
    ui.addB.setAttribute("aria-label", ui.addB.title);
    const wl = !!(col && col.watchLater);
    ui.wlRemove.hidden = !wl; ui.wlClear.hidden = !wl;
  };
  /** Is the playing video's creator on channel c? */
  const creatorIn = (v, c) => {
    if (!v || !c || !c.channels) return false;
    const keys = new Set(c.channels.map(creatorKey));
    return keys.has(creatorKey(SW.normalizeCreator(creatorOf(v)))) || keys.has(creatorKey(v.channel)) || keys.has(creatorKey(v.creator));
  };
  // Creator menu: tick the channels this creator should be on, or make a new channel with them.
  // Twitch quality, from the top bar: the stream starts again in the one you pick (and every stream after it)
  const TW_QUALITIES = [["chunked", "Source (best)"], ["1080p60", "1080p60"], ["720p60", "720p60"], ["720p30", "720p"], ["480p30", "480p"], ["360p30", "360p"], ["auto", "Auto"]];
  // The ⋯ in the top bar: everything that isn't back, info or comments, with its key where it has one.
  const placePop = (anchor, alignRight = true) => {
    const pop = ui.pop, z = (cfg ? cfg.tv.uiScale : 100) / 100;
    pop.style.left = "0px"; pop.style.top = "0px"; pop.hidden = false;
    const r = anchor.getBoundingClientRect(), host = ui.root.getBoundingClientRect();
    const pw = pop.offsetWidth, ph = pop.offsetHeight, W = host.width / z, H = host.height / z;
    const want = alignRight ? (r.right - host.left) / z - pw : (r.left - host.left) / z;
    pop.style.left = `${Math.max(8, Math.min(want, W - pw - 8))}px`;
    const below = (r.bottom - host.top) / z + 6;
    pop.style.top = `${Math.max(8, below + ph > H - 8 ? (r.top - host.top) / z - ph - 6 : below)}px`;
  };
  const openMoreMenu = (anchor) => {
    if (!ui.pop.hidden) return closePop();
    const v = current(), tw = !!(v && v.tw) || ui.root.classList.contains("on-twitch");
    const item = (ic, label, key, fn) => {
      const b = btn("", label, () => { closePop(); setTimeout(() => fn(anchor), 0); });
      b.setAttribute("role", "menuitem"); b.classList.add("mi");
      const i = el("span", "mic"); i.append(icon(ic)); b.append(i, el("span", "ml", label)); if (key) b.append(el("span", "mk", key));
      return b;
    };
    const k = (a) => (keyOf(a) && cfg.tv.keysOn ? keyName(a) : "");
    const items = [item("arrow-left", "Back", cfg.tv.keysOn ? "Shift+[" : "", () => historyStep(-1)), item("arrow-right", "Forward", cfg.tv.keysOn ? "Shift+]" : "", () => historyStep(1)), item("search", "Search", k("explore"), () => openSearch())];
    if (v && !tw) {
      items.push(item("user-plus", ui.addB.classList.contains("on") ? "This creator’s channels" : "Add this creator to a channel", "", (a) => openCreatorMenu(a)));
      items.push(item("eye-off", "Hide this creator on this channel", "", () => hideCreator()));
      if (ui.wlRemove.hidden) items.push(item("clock", inWl(v) ? "Take off Watch Later" : "Save to Watch Later", "", () => toggleWl(v, el("button"))));
      else items.push(item("clock-x", "Remove from Watch Later", "", () => wlRemoveCurrent()));
      if (!ui.wlClear.hidden) items.push(item("sweep", "Remove watched ones from Watch Later", "", () => wlRemoveWatched()));
    }
    if (tw) items.push(item("gear", "Stream quality", "", (a) => openQualityMenu(a)));
    items.push(item("gear", "Settings", k("settings"), () => openSettings("")));
    ui.pop.replaceChildren(...items);
    placePop(anchor, true); anchor.setAttribute("aria-pressed", "true"); wake();
  };
  const openQualityMenu = (anchor) => {
    if (!ui.pop.hidden) return closePop();
    const pop = ui.pop, cur = cfg.tv.twitch.quality;
    const items = TW_QUALITIES.map(([q, label]) => {
      const b = btn("", label, async () => {
        cfg.tv.twitch.quality = q; closePop(); await writeCfg();
        const f = ui && ui.root.querySelector(".twframe"), v = state.twVod || current();
        if (f && v && v.tw) { f.remove(); playTwitch(current(), state.twVod); toast(`Quality: ${label}`); }
      });
      b.setAttribute("role", "menuitemradio"); b.setAttribute("aria-checked", String(q === cur));
      b.append(el("span", "ck", q === cur ? "✓" : ""), el("span", null, label));
      return b;
    });
    pop.replaceChildren(el("div", "ph", "Stream quality"), ...items);
    placePop(anchor, true); wake();
  };
  const openCreatorMenu = (anchor) => {
    if (!ui.pop.hidden) return closePop(); // click the button again to close
    const v = current();
    const who = SW.normalizeCreator(creatorOf(v));
    if (!v || !who) return toast("Don’t know this video’s creator yet");
    const pop = ui.pop;
    const draw = () => {
      const items = collections().map((c) => {
        const b = btn("", `${creatorIn(v, c) ? "Remove from" : "Add to"} ${c.name}`, async () => {
          const real = collections().find((x) => x.id === c.id);
          if (creatorIn(v, real)) { const ks = new Set([creatorKey(who), creatorKey(v.channel), creatorKey(v.creator)].filter(Boolean)); real.channels = real.channels.filter((x) => !ks.has(creatorKey(x))); }
          else { real.channels.push(who); real.blocked = real.blocked.filter((x) => creatorKey(x) !== creatorKey(who)); }
          await writeCfg(); draw(); refreshCreatorButton();
        });
        b.setAttribute("role", "menuitemcheckbox"); b.setAttribute("aria-checked", String(creatorIn(v, c)));
        b.append(el("span", "ck", creatorIn(v, c) ? "✓" : ""), el("span", null, `${(chanById(c.id) || {}).num ?? ""}  ${c.name}`));
        return b;
      });
      const name = el("input"); name.type = "text"; name.maxLength = 40; name.placeholder = "New channel name"; name.value = whoOf(v) || "";
      name.setAttribute("aria-label", "New channel name");
      const make = btn("Create", "Create a new channel with this creator", async () => {
        const nm = name.value.trim() || whoOf(v) || "New channel";
        let n = collections().length + 1, id; do { id = "c" + n++; } while (collections().some((c) => c.id === id));
        cfg.tv.collections.push({ id, name: nm.slice(0, 40), subjects: [], channels: [who], blocked: [], home: false, skipSeen: true, maxAge: "any", num: 999 });
        cfg.tv.order = SW.tvOrder(cfg.tv); dropChans(); tabsSig = "";
        await writeCfg(); draw(); refreshCreatorButton();
      }, "acc");
      name.addEventListener("keydown", (e) => { e.stopPropagation(); if (e.key === "Enter") make.click(); if (e.key === "Escape") closePop(); });
      const row = el("div", "row"); row.append(name, make);
      pop.replaceChildren(el("div", "ph", `${whoOf(v) || who} — on which channels?`), ...items, row);
    };
    draw();
    placePop(anchor, true); wake();
    const first = pop.querySelector("button"); first && first.focus();
  };
  const closePop = () => { if (ui) { ui.pop.hidden = true; const m = ui.root.querySelector(".moreb"); if (m) m.setAttribute("aria-pressed", "false"); wake(); } };
  // Videos clicked on the page itself (e.g. the "More videos" grid in full screen) take over TV and join the list.
  const onPageClick = (e) => {
    if (!ui || !onWatchTv() || e.button) return;
    const path = e.composedPath();
    if (path.includes(ui.host)) return;
    const a = path.find((n) => n && n.tagName === "A" && /\/watch\?(?:[^#]*&)?v=[\w-]{11}/.test(n.getAttribute("href") || ""));
    if (!a) return;
    let id = ""; try { id = new URL(a.getAttribute("href"), location.origin).searchParams.get("v") || ""; } catch {}
    if (!ID_RE.test(id)) return;
    e.preventDefault(); e.stopImmediatePropagation();
    const cur = current();
    if (cur && cur.id === id) return;
    const later = state.queue.findIndex((x, i) => i > state.pos && x.id === id);
    if (later >= 0) return jumpTo(later);
    const t = a.querySelector("#video-title, [class*='title' i]");
    const item = { id, title: ((t && t.textContent) || "").replace(/\s+/g, " ").trim().slice(0, 200), channel: "", creator: "", len: "", age: "", progress: 0, watched: false };
    state.queue.splice(state.pos + 1, 0, item);
    goTo(state.pos + 1);
  };

  // ---- YouTube's own grid of videos in full screen: YouTube shows only about 12. YTV keeps it going with more of
  // YouTube's own suggestions for what's playing (the same "related" list, page after page), as you scroll down.
  // Each extra tile is a copy of one of YouTube's, so it looks the same; a click plays it in TV like any of them.
  const fsg = { vid: "", list: null, busy: false, t: 0 };
  const fsgGrid = () => document.querySelector(".ytp-fullscreen-grid");
  const fsgBox = () => document.querySelector(".ytp-fullscreen-grid-stills-container");
  const fsgOpen = () => { const g = fsgGrid(); return !!(g && document.fullscreenElement && getComputedStyle(g).display !== "none"); };
  const fsgTile = (tpl, v) => {
    const a = tpl.cloneNode(true); a.dataset.ytvMore = "1";
    a.href = `https://www.youtube.com/watch?v=${v.id}`; a.setAttribute("aria-label", `${v.title || ""} ${v.len || ""}`.trim());
    a.setAttribute("data-is-live", "false"); a.setAttribute("data-is-list", "false"); a.setAttribute("data-is-mix", "false");
    const q = (c) => a.querySelector(".ytp-modern-videowall-still-" + c);
    const img = q("image"); if (img) img.style.backgroundImage = `url("https://i.ytimg.com/vi/${v.id}/hqdefault.jpg")`;
    const set = (c, t) => { const n = q(c); if (n) n.textContent = t || ""; };
    set("info-duration", v.len); set("info-title", v.title); set("info-author", whoOf(v) || v.channel || ""); set("view-count-and-date-info", v.age || "");
    return a;
  };
  const fsgMore = async () => {
    if (fsg.busy || !ui || !onWatchTv() || !fsgOpen()) return;
    const v = current(); if (!v || v.tw) return;
    const box = fsgBox(), tpl = box && box.querySelector(".ytp-modern-videowall-still:not([data-ytv-more])");
    if (!tpl) return;
    fsg.busy = true;
    try {
      if (fsg.vid !== v.id || !box.querySelector("[data-ytv-more]")) { fsg.vid = v.id; fsg.list = null; } // (a new video, or YouTube redrew its grid: from the start)
      let pg;
      if (!fsg.list) { pg = SW.yt.relatedFrom(await watchPage(v.id)); fsg.list = { more: pg.more }; }
      else if (fsg.list.more) { pg = await SW.yt.moreVideos(fsg.list.more); fsg.list.more = pg.more; }
      else return;
      if (current() !== v || fsg.vid !== v.id) return;
      const have = new Set([...box.querySelectorAll("a.ytp-modern-videowall-still")].map((x) => { try { return new URL(x.href).searchParams.get("v"); } catch { return ""; } }));
      have.add(v.id);
      const add = (pg.videos || []).filter((x) => x && ID_RE.test(x.id) && !have.has(x.id) && !removed.has(x.id));
      for (const x of add) box.append(fsgTile(tpl, x));
      if (add.length < 6 && fsg.list.more) setTimeout(() => { fsg.busy = false; fsgCheck(); }, 50); // (mostly ones it already showed: the next page)
    } catch {} finally { setTimeout(() => { fsg.busy = false; }, 60); }
  };
  // more when the end of the grid comes near (whichever part of the player scrolls it)
  const fsgCheck = () => {
    if (!fsgOpen()) return;
    const box = fsgBox(); if (!box) return;
    const r = box.getBoundingClientRect();
    const extra = box.querySelectorAll("[data-ytv-more]").length;
    if (!extra || r.bottom < window.innerHeight * 1.8) fsgMore();
  };
  const fsgClear = () => { for (const n of document.querySelectorAll(".ytp-fullscreen-grid-stills-container [data-ytv-more]")) n.remove(); fsg.vid = ""; fsg.list = null; };
  document.addEventListener("scroll", () => { if (document.fullscreenElement) fsgCheck(); }, true);
  document.addEventListener("wheel", () => { if (document.fullscreenElement) { clearTimeout(fsg.t); fsg.t = setTimeout(fsgCheck, 120); } }, { capture: true, passive: true });
  document.addEventListener("fullscreenchange", () => { if (!document.fullscreenElement) fsgClear(); });
  setInterval(() => { if (ui && document.fullscreenElement) { const v = current(); if (v && fsg.vid && v.id !== fsg.vid) fsgClear(); fsgCheck(); } }, 1000); // (opened with the ∨, or a new video)

  // ---------------------------------------------------------------- the ∨ grid
  // The open list (or, with no list open, the list of what's playing) as a big grid of videos over the video, like
  // YouTube's grid in full screen, in and out of full screen. V, a scroll down on the video, or the ∨ at the bottom
  // opens it; V, Esc, the ∧ or a scroll up at its top closes it. A click plays the video, as in the list.
  const grid = { tab: "", tiles: new Map(), at: 0, busy: false, hover: null, closing: false, mems: new Map() };
  // its tabs: the list's own tabs (same order, same live dot, same ✕), as chips. Picking one shows that list here, and
  // in the list panel too when it's open; a tab picked in the list panel shows here as well.
  const syncGridTabs = () => {
    if (!ui || !ui.vgrid || ui.vgrid.hidden) return;
    const row = ui.vgrid.querySelector(".vgtabs"); if (!row) return;
    row.hidden = !cfg.tv.gridTabs;
    if (row.hidden) return;
    const src = [...ui.ptabs.children].filter((b) => b._id && !b.classList.contains("add"));
    const plus = el("button", "tab add"); plus.type = "button"; plus.title = "Pin a channel as a tab"; plus.setAttribute("aria-label", "Pin a channel as a tab"); plus.append(icon("plus"));
    plus.addEventListener("click", (e) => { e.stopPropagation(); toggleChanMenu(plus, "pin"); });
    row.replaceChildren(plus, ...src.map((b) => {
      const c = b.cloneNode(true); c._id = b._id; c.classList.remove("tdrag"); c.removeAttribute("title"); c.title = b.title;
      c.setAttribute("aria-selected", String(b._id === grid.tab));
      c.addEventListener("click", (e) => { e.stopPropagation(); if (e.target.closest && e.target.closest(".tx") && b._close) { b._close(); return; } if (e.detail > 1) return; selectGridTab(b._id); });
      c.addEventListener("dblclick", (e) => { if (e.target.closest && e.target.closest(".tx")) return; e.preventDefault(); e.stopPropagation(); if (grid.tab !== b._id) selectGridTab(b._id); playFirstInGrid(b._id); }); // (its first video plays)
      c.addEventListener("auxclick", (e) => { if (e.button === 1 && cfg.tv.tabMiddleClose && b._close) { e.preventDefault(); b._close(); } });
      return c;
    }));
    row.append(plus);
    const sel = row.querySelector('[aria-selected="true"]'); if (sel) { const r = sel.getBoundingClientRect(), rr = row.getBoundingClientRect(); if (r.left < rr.left || r.right > rr.right) row.scrollLeft += r.left - rr.left - 24; }
  };
  const selectGridTab = (id) => {
    if (!ui || !ui.vgrid || id === grid.tab) return;
    grid.mems.set(grid.tab, ui.vgrid.scrollTop);
    const dir = Math.sign(tabOrder(id) - tabOrder(grid.tab));
    grid.tab = id; grid.fills = 0; grid.capTab = "";
    lastListTab = id; // (the list panel opens on it next time)
    const slide = !!dir && motionOn() && !ecoOn();
    grid.animAll = !slide; grid.noEnter = slide; drawGrid(); grid.noEnter = false; syncGridTabs(); // (sliding in as one, the tiles don't each come in too)
    if (slide) slideIn(ui.vgrid.querySelector(".vgl"), dir);
    ui.vgrid.scrollTop = grid.mems.get(id) || 0;
  };
  const gridOpen = () => !!(ui && ui.vgrid && !ui.vgrid.hidden && !ui.vgrid.classList.contains("peek") && !grid.closing);
  const gridTab = () => (isListTab(state.panel) ? state.panel : playingTab());
  const gridTitle = (tab) => {
    if (tab === HIST_TAB) return "History";
    if (tab === "explore") return state.stay ? state.stay.query || "Topic" : "Up next";
    if (tab.startsWith("x:")) { const x = xtabOf(tab); return x ? x.query : "Topic"; }
    const c = chanById(tab.slice(4)); return c ? c.name : "Up next";
  };
  // (only what changes the picture rebuilds a tile; title, who, age, length and progress are simply updated on it)
  const tileLook = (v) => [v.id, v.tw ? [v.off ? "off" : v.viewers ? "eye" : "live", v.thumb].join("|") : ""].join("\u0001");
  const gridTile = (v, kind, c) => {
    const a = el("div", "vgt"); a.tabIndex = 0; a.dataset.id = v.id; a.setAttribute("role", "button");
    if (v.off) a.classList.add("voff"); // (a streamer who's offline: greyed out, as in the list)
    const pic = el("div", "vgp"), sl = el("div", "vgs"), img = el("img"); img.alt = ""; img.decoding = "async";
    img.addEventListener("error", () => { img.style.visibility = "hidden"; });
    img.className = "vgi"; img.addEventListener("load", () => img.classList.add("in"), { once: true });
    // (the first screens at once; the rest as they come within two screens of view, so they're in before you get there.
    // The browser's own "lazy" waited until a picture was almost on screen, which showed black squares while scrolling)
    const src0 = v.tw ? (/^https:\/\/static-cdn\.jtvnw\.net\//.test(v.thumb || "") ? v.thumb : "") : ID_RE.test(v.id) ? `https://i.ytimg.com/vi/${v.id}/hqdefault.jpg` : "";
    if (src0) soonSrc(img, src0, grid.tiles.size < 40 || !ui ? null : ui.vgrid);
    sl.append(img);
    if (v.tw && !v.off && v.viewers) { // how many watch, with an eye (as in the list)
      const d = el("span", "vgd vgeye"); d.title = `${v.viewers.toLocaleString()} watching`; d.append(icon("eye"), document.createTextNode(Intl.NumberFormat(undefined, { notation: "compact" }).format(v.viewers))); sl.append(d);
    } else { const len = v.tw ? (v.off ? "Offline" : "Live") : v.len; if (len) sl.append(el("span", "vgd", len)); }
    const pr = !v.tw ? progressOf(v) : 0; if (pr > 0) { const b = el("span", "vgpg"); b.style.width = Math.min(100, pr) + "%"; sl.append(b); }
    // the picture sits on the same sideways track as a row in the list: [bin or plus | picture | plus or bin]
    const wrap = el("div", "sw" + (v.tw ? " still" : "")); wrap.dataset.id = v.id; wrap._flip = flipped(); wrap._grid = a;
    const leftAdd = !wrap._flip, track = el("div", "track");
    const la = el("div", "act left " + (leftAdd ? "add" : "rm")), ra = el("div", "act right " + (leftAdd ? "rm" : "add"));
    la.append(icon(leftAdd ? "plus" : "trash-2")); ra.append(icon(leftAdd ? "trash-2" : "plus"));
    track.append(la, sl, ra); wrap.append(track); pic.append(wrap);
    const api = { v, kind, c, wrap, row: sl, tile: a, ...actionsFor(kind, v, c) };
    if (v.tw) api.canAdd = () => false; // (as in the list: streams don't go on your Feed)
    rowApi.set(wrap, api); a._api = api; a._sw = wrap;
    a.addEventListener("mouseenter", () => { grid.hover = a; });
    a.addEventListener("mouseleave", () => { if (grid.hover === a) grid.hover = null; });
    const meta = v.tw ? [v.channel, v.game].filter(Boolean).join(" · ") : [whoOf(v), v.age].filter(Boolean).join(" · ");
    const mm0 = el("div", "vgm"); vgmFill(mm0, v);
    a.append(pic, el("div", "vgtt", v.title || ""), mm0);
    const go = () => { if (wrap.classList.contains("gone") || Math.abs(wrap.scrollLeft - (wrap._R || 0)) > 3) return; growFrom(a, a._api ? a._api.v : v); closeGrid(); try { const act = a._api; if (act && act.open) act.open(); } catch (err) { logErr("grid", err); } };
    a.addEventListener("click", go);
    a.addEventListener("pointerdown", (e) => gridDrag(a, e));
    a.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); e.stopPropagation(); go(); } });
    // (the same video again as a new object, e.g. after its list refreshed, looking the same: this tile simply carries on
    // with it. Nothing is rebuilt, so nothing flickers or jumps under the mouse; only a stream's viewer count is updated)
    a._look = tileLook(v);
    a._re = (v2) => {
      const api2 = { v: v2, kind, c, wrap, row: sl, tile: a, ...actionsFor(kind, v2, c) };
      if (v2.tw) api2.canAdd = () => false;
      rowApi.set(wrap, api2); a._api = api2;
      const tt = a.querySelector(".vgtt"), mm = a.querySelector(".vgm"), meta2 = v2.tw ? [v2.channel, v2.game].filter(Boolean).join(" · ") : [whoOf(v2), v2.age].filter(Boolean).join(" · ");
      if (tt && tt.textContent !== (v2.title || "")) tt.textContent = v2.title || "";
      if (mm && mm._sig !== meta2 + (v2.vf ? "|vf" : "")) vgmFill(mm, v2);
      if (!v2.tw) {
        let d = sl.querySelector(".vgd"); if (v2.len) { if (!d) { d = el("span", "vgd"); sl.append(d); } if (d.textContent !== v2.len) d.textContent = v2.len; } else if (d) d.remove();
        if (!a.classList.contains("vnow")) { const pr2 = progressOf(v2); let b = sl.querySelector(".vgpg"); if (pr2 > 0) { if (!b) { b = el("span", "vgpg"); sl.append(b); } b.style.width = Math.min(100, pr2) + "%"; } else if (b) b.remove(); }
      }
      const eye = sl.querySelector(".vgeye");
      if (eye && v2.viewers) { eye.title = `${v2.viewers.toLocaleString()} watching`; if (eye.lastChild && eye.lastChild.nodeType === 3) eye.lastChild.nodeValue = Intl.NumberFormat(undefined, { notation: "compact" }).format(v2.viewers); }
    };
    return a;
  };
  // Arrow keys in the ∨ menu: move between the videos (Enter plays, A / D as on a hovered one)
  const gridArrow = (key) => {
    if (!ui || !ui.vgrid || !gridOpen()) return false;
    const tiles = [...ui.vgrid.querySelectorAll(".vgt")].filter((t) => !t._leaving && t.offsetParent !== null);
    if (!tiles.length) return false;
    const foc = ui.root.getRootNode().activeElement;
    const cur = tiles.includes(foc) ? foc : tiles.includes(grid.hover) ? grid.hover : tiles.find((t) => t.classList.contains("vnow")) || null;
    let next = null;
    if (!cur) next = tiles[0];
    else if (key === "ArrowLeft" || key === "ArrowRight") next = tiles[tiles.indexOf(cur) + (key === "ArrowRight" ? 1 : -1)] || null;
    else {
      const down = key === "ArrowDown", r0 = cur.getBoundingClientRect(), cx = r0.left + r0.width / 2;
      let best = null, bd = Infinity, bx = Infinity;
      for (const t of tiles) {
        const r = t.getBoundingClientRect(); if (down ? r.top <= r0.top + 5 : r.top >= r0.top - 5) continue;
        const dy = Math.abs(r.top - r0.top), dx = Math.abs(r.left + r.width / 2 - cx);
        if (dy < bd - 5 || (Math.abs(dy - bd) <= 5 && dx < bx)) { best = t; bd = dy; bx = dx; }
      }
      next = best;
    }
    if (!next) return true; // (at the edge: stays put, and the video doesn't seek)
    next.focus({ preventScroll: true }); grid.hover = next;
    next.scrollIntoView({ block: "nearest", inline: "nearest", behavior: motionOn() ? "smooth" : "auto" });
    return true;
  };
  // a tile's line under the title: who (with the verified check) · when
  const vgmFill = (mm, v) => {
    const who = v.tw ? [v.channel, v.game].filter(Boolean).join(" · ") : whoOf(v), rest = v.tw ? "" : v.age || "";
    mm._sig = (v.tw ? who : [who, rest].filter(Boolean).join(" · ")) + (v.vf ? "|vf" : "");
    const kids = [];
    if (who) { kids.push(document.createTextNode(who)); if (v.vf && !v.tw) kids.push(vfMark()); }
    if (rest) kids.push(document.createTextNode((who ? " · " : "") + rest));
    mm.replaceChildren(...kids);
  };
  const gridPage = (dir) => {
    if (!ui || !ui.vgrid || !gridOpen()) return false;
    const tiles = [...ui.vgrid.querySelectorAll(".vgt")].filter((t) => !t._leaving && t.offsetParent !== null); if (!tiles.length) return false;
    const foc = ui.root.getRootNode().activeElement, cur = tiles.includes(foc) ? foc : tiles.includes(grid.hover) ? grid.hover : tiles.find((t) => t.classList.contains("vnow")) || tiles[0];
    const r0 = cur.getBoundingClientRect(), cx = r0.left + r0.width / 2, want = r0.top + dir * ui.vgrid.clientHeight * 0.85;
    let best = null, bd = Infinity;
    for (const t of tiles) { const r = t.getBoundingClientRect(); if (dir > 0 ? r.top <= r0.top + 5 : r.top >= r0.top - 5) continue; const d = Math.abs(r.top - want) + Math.abs(r.left + r.width / 2 - cx) * 0.3; if (d < bd) { bd = d; best = t; } }
    if (!best) { ui.vgrid.scrollBy({ top: dir * ui.vgrid.clientHeight * 0.85, behavior: motionOn() ? "smooth" : "auto" }); return true; }
    best.focus({ preventScroll: true }); grid.hover = best;
    best.scrollIntoView({ block: "nearest", behavior: motionOn() ? "smooth" : "auto" });
    return true;
  };
  const soonIO = new Map();
  // (only pictures from YouTube's and Twitch's image servers)
  const SOON_OK = /^https:\/\/(i\.ytimg\.com\/vi\/|static-cdn\.jtvnw\.net\/)/;
  const soonSrc = (img, src, root) => {
    if (!SOON_OK.test(src)) return;
    if (!root || typeof IntersectionObserver !== "function") { const pic = src; img.src = pic; return; }
    let io = soonIO.get(root);
    if (!io) {
      io = new IntersectionObserver((ents) => { for (const en of ents) if (en.isIntersecting) { const i = en.target; io.unobserve(i); const pic = i.dataset.src || ""; delete i.dataset.src; if (SOON_OK.test(pic)) i.src = pic; } }, { root, rootMargin: "200% 0px 200% 0px" });
      soonIO.set(root, io);
    }
    img.dataset.src = src; io.observe(img);
  };
  const shakeTile = (a) => { if (a._api) rowMark(a._api, "no"); };
  // Drag a tile to another place (mouse): the list's order changes with it, exactly as dragging a row in the list does.
  const gridDrag = (a, e) => {
    const api = a._api;
    if (e.button !== 0 || e.pointerType === "touch" || dragging || !api || !api.drop || a.classList.contains("vnow") || a.classList.contains("voff") || a.classList.contains("vdone")) return;
    const x0 = e.clientX, y0 = e.clientY, z = (cfg ? cfg.tv.uiScale : 100) / 100;
    let on = false, ghost = null, lx = x0, ly = y0, raf = 0, target = null, after = false;
    // the others make room as you move: each tile keeps its place on the grid ("slots", measured once), and the ones
    // between where it was and where it would go slide one slot over. Where it goes is read from those fixed slots, so
    // nothing chases the pointer back and forth.
    let sibs = null, slots = null, sc0 = 0, shown = -2;
    const makeRoom = () => {
      if (!sibs) { sibs = [...a.parentNode.children].filter((n) => n.classList && n.classList.contains("vgt")); slots = sibs.map((n) => n.getBoundingClientRect()); sc0 = ui.vgrid.scrollTop; grid.dragT = sibs; }
      const i = sibs.indexOf(a), dy0 = (ui.vgrid.scrollTop - sc0) * z;
      let q = slots.findIndex((r) => lx >= r.left - 8 && lx <= r.right + 8 && ly + dy0 >= r.top - 8 && ly + dy0 <= r.bottom + 8);
      if (q >= 0 && (sibs[q].classList.contains("vdone") || sibs[q].classList.contains("vnow") || sibs[q].classList.contains("voff"))) q = -1; // (not before what's playing, not among what's watched)
      target = q >= 0 && q !== i ? sibs[q] : null; after = q > i;
      const at = target ? q : i; if (at === shown) return; shown = at;
      const order = sibs.slice(); order.splice(i, 1); order.splice(at, 0, a);
      order.forEach((n, k) => { const o = slots[sibs.indexOf(n)], to = slots[k], dx = (to.left - o.left) / z, dy = (to.top - o.top) / z; n.style.transform = dx || dy ? `translate(${dx.toFixed(1)}px,${dy.toFixed(1)}px)` : ""; });
    };
    const marks = () => { if (ui && ui.vgrid) for (const n of ui.vgrid.querySelectorAll(".vdrop-b,.vdrop-a")) n.classList.remove("vdrop-b", "vdrop-a"); };
    const frame = () => {
      raf = 0;
      if (!on || !ui) return;
      const b = ui.vgrid.getBoundingClientRect(), edge = 70;
      let auto = 0;
      if (ly < b.top + edge) auto = -Math.ceil((b.top + edge - ly) * 0.3); else if (ly > b.bottom - edge) auto = Math.ceil((ly - (b.bottom - edge)) * 0.3);
      if (auto) ui.vgrid.scrollTop += auto;
      ghost.style.transform = `translate3d(${((lx - x0) / z).toFixed(1)}px,${((ly - y0) / z).toFixed(1)}px,0) scale(1.04)`;
      makeRoom();
      if (auto) raf = requestAnimationFrame(frame);
    };
    const move = (ev) => {
      lx = ev.clientX; ly = ev.clientY;
      if (!on) {
        if (Math.hypot(lx - x0, ly - y0) < 9) return;
        on = dragging = true; ui.root.classList.add("dragging");
        const pic = a.querySelector(".vgp") || a, r = pic.getBoundingClientRect(), rr = ui.root.getBoundingClientRect();
        ghost = el("div", "vgghost"); { const im = pic.querySelector("img"); if (im && im.src) ghost.style.backgroundImage = `url("${im.src}")`; } // (just the picture)
        Object.assign(ghost.style, { left: (r.left - rr.left) / z + "px", top: (r.top - rr.top) / z + "px", width: r.width / z + "px", height: r.height / z + "px" });
        ui.root.append(ghost); a.classList.add("vslot");
        dragCancel = () => { target = null; up(); };
      }
      if (!raf) raf = requestAnimationFrame(frame);
    };
    const up = () => {
      window.removeEventListener("pointermove", move, true); window.removeEventListener("pointerup", up, true); window.removeEventListener("pointercancel", up, true);
      cancelAnimationFrame(raf); raf = 0; dragCancel = null;
      if (!on) return;
      dragging = false; if (ui) ui.root.classList.remove("dragging");
      const eat = (ev) => { ev.stopPropagation(); ev.preventDefault(); }; // the release isn't a click
      window.addEventListener("click", eat, true); setTimeout(() => window.removeEventListener("click", eat, true), 0);
      a.classList.remove("vslot"); marks(); try { a.blur(); } catch {}
      if (ghost) ghost.remove();
      if (target && target._api && target._api.drop) { try { target._api.drop(api.v.id, after); } catch (err) { logErr("griddrag", err); } if (gridShown()) drawGrid(); }
      if (grid.dragT) { for (const n of grid.dragT) n.style.transform = ""; grid.dragT = null; } // (nothing moved: they slide back)
    };
    window.addEventListener("pointermove", move, true); window.addEventListener("pointerup", up, true); window.addEventListener("pointercancel", up, true);
  };
  // A / D (Shift+A) and Delete with the grid open: the tile under the pointer
  const gridKey = (act, shift) => {
    if (!gridOpen() || !grid.hover || !grid.hover.isConnected || !grid.hover._api || grid.hover._api.v.tw) return false;
    shiftDown = !!shift;
    const a = grid.hover, api = a._api;
    if (busyRows.has(api.wrap) || api.wrap.classList.contains("gone")) return true;
    if (act === "rm" ? !api.canRm() : !can(api, "add")) { shakeTile(a); return true; }
    fire(api, act); // exactly what A / D do on a row
    return true;
  };
  const gridShown = () => !!(ui && ui.vgrid && !ui.vgrid.hidden);
  const drawGrid = () => {
    if (!gridShown()) return;
    const tab = grid.tab, L = listItems(tab), box = ui.vgrid;
    box.style.setProperty("--vgc", String(cfg.tv.fsGridCols || 3));
    const list = box.querySelector(".vgl");
    box.querySelector(".vgref").hidden = !canPull(tabKind(tab));
    if (!L || L.loading) { if (!list.querySelector(".vgload")) list.replaceChildren(el("div", "vgend vgload", "Loading…")); return; }
    const cur = current();
    // (opened, or another tab picked: every video comes in, also ones kept from last time, e.g. the list that's playing)
    const all = !!grid.animAll && motionOn() && !state.quiet; grid.animAll = false;
    // (what you've already watched isn't shown here: only what's playing and what's still to come)
    const qi = L.kind === "live" ? new Map(state.queue.map((v, i) => [v.id, i])) : null;
    const items = qi ? L.items.filter((v) => { if (cur && v.id === cur.id) return true;  if (v.tw) return true; const i = qi.has(v.id) ? qi.get(v.id) : -1; return !(i >= 0 && i < state.pos) && !v.w && !played.has(v.id); }) : L.items;
    const want = [], comeIn = new Set(), shown = new Set();
    for (const v of items) {
      if (shown.has(v.id)) continue; shown.add(v.id); // (the same video or stream twice in a list: shown once)
      let t = grid.tiles.get(v.id);
      if (t && t._v !== v && !t._sw.classList.contains("gone") && !t._leaving && t._kind === L.kind && t._look === tileLook(v)) { t._re(v); t._v = v; }
      const made = !t || t._v !== v || t._sw.classList.contains("gone") || t._kind !== L.kind || t._c !== L.c; // (from another tab's list: its own actions, so dragging and swiping act on this list)
      if (made) { t = gridTile(v, L.kind, L.c); t._v = v; t._kind = L.kind; t._c = L.c; grid.tiles.set(v.id, t); }
      if ((made || all) && motionOn() && !state.quiet && !t._leaving && !grid.noEnter) comeIn.add(t); // (comes in: see below, once everything is in place)
      const i = qi && qi.has(v.id) ? qi.get(v.id) : -1, now = !!(cur && cur.id === v.id && (L.kind === "live" || L.kind === "hist"));
      t.classList.toggle("vnow", now);
      t.classList.toggle("vdone", L.kind === "live" && !now && !v.tw && (sortOff() ? !!v.w : i >= 0 && i < state.pos));
      let badge = t.querySelector(".vgn"); if (now && !badge) t.querySelector(".vgs").append(el("span", "vgn", "PLAYING")); else if (!now && badge) badge.remove();
      want.push(t);
    }
    // a tile on its way out (swiped away) keeps its place until it has faded
    const old = [...list.children].filter((n) => n.classList.contains("vgt"));
    old.forEach((t, k) => { if (t._leaving && !want.includes(t)) want.splice(Math.min(k, want.length), 0, t); });
    // Twitch: who's offline goes small, in a section of its own at the end (they're not what you came for)
    const offT = want.filter((t) => t.classList.contains("voff")), onT = want.filter((t) => !t.classList.contains("voff"));
    const offNow = !!list.querySelector(":scope > .vgoffs");
    const reorder = onT.length !== old.length || onT.some((t, k) => t !== old[k]) || offNow !== offT.length > 0;
    // (measured only when something moves: a redraw that changes nothing costs no layout work)
    const glide = reorder && motionOn() && old.length ? new Map(old.map((t) => [t, t.getBoundingClientRect()])) : null;
    const end = el("div", "vgend", canPull(L.kind) ? "" : items.length ? "End of the list" : "Nothing here yet");
    let offBox = list.querySelector(":scope > .vgoffs");
    if (offT.length) {
      if (!offBox) { offBox = el("div", "vgoffs"); offBox.append(el("div", "vgoh"), el("div", "vgog")); }
      const g = offBox.lastChild; if (g.children.length !== offT.length || offT.some((t, k) => g.children[k] !== t)) g.replaceChildren(...offT);
      offBox.firstChild.textContent = `Offline · ${offT.length}`;
    }
    // (taking an element out of the page and back resets its sideways scroll to 0, which shows the plus or the bin: every
    // tile is put back where it was afterwards. That's what showed a tile in the "remove" state after Play next)
    const keepX = reorder ? new Map(old.map((t) => [t, t._sw ? t._sw.scrollLeft : 0])) : null;
    if (reorder) list.replaceChildren(...onT, ...(offT.length ? [offBox] : []), end);
    if (reorder && grid.dragT) { for (const n of grid.dragT) { n.style.transition = "none"; n.style.transform = ""; } const ts = grid.dragT; grid.dragT = null; requestAnimationFrame(() => { for (const n of ts) n.style.transition = ""; }); }
    else if (list.lastChild && list.lastChild.className === "vgend") list.lastChild.textContent = end.textContent;
    const wantIds = new Set(want.map((t) => t.dataset.id));
    for (const id of [...grid.tiles.keys()]) if (!wantIds.has(id)) grid.tiles.delete(id);
    // the swipe tracks rest on the picture (as rows rest on the video)
    const w0 = want.length ? want[0].querySelector(".vgp").clientWidth : 0;
    const R = Math.round(Math.max(60, Math.min(Math.max(thr() * 2, 80), (w0 || 400) * 0.9)));
    list.style.setProperty("--R", R + "px");
    if (keepX) for (const t of want) {
      const w = t._sw; if (!w || !keepX.has(t)) continue;
      if (t._leaving || w.classList.contains("gone")) { w.scrollLeft = keepX.get(t); continue; } // (fading out: stays as it was)
      w._R = R; w.scrollLeft = R; // (also one that's still settling after its swipe: it's done, it goes home)
      if (!busyRows.has(w)) { w._user = 0; w._side = 0; w.classList.remove("armed", "no", "toadd", "nextup"); w.style.setProperty("--p", "0"); }
    }
    const rest = () => { for (const t of want) { const w = t._sw; if (!w || w.classList.contains("gone") || busyRows.has(w) || (w._R != null && userSwiped(w))) continue; if (w._R == null) w.classList.remove("armed", "no", "toadd", "nextup"); w._R = R; if (Math.abs(w.scrollLeft - R) > 1) w.scrollLeft = R; } };
    rest(); requestAnimationFrame(rest);
    // the others glide into the gap
    if (glide) for (const t of want) {
      const r0 = glide.get(t); if (!r0) continue;
      const r1 = t.getBoundingClientRect(), dx = r0.left - r1.left, dy = r0.top - r1.top;
      if (Math.abs(dx) < 1 && Math.abs(dy) < 1) continue;
      // (within its row a tile slides; one that changes row fades in at its new place, instead of flying across the others)
      if (Math.abs(dy) < 1) t.animate([{ transform: `translateX(${dx}px)` }, { transform: "none" }], { duration: 320, easing: "cubic-bezier(.22,1,.36,1)" });
      else t.animate([{ opacity: 0, transform: `translateX(${dx > 0 ? 28 : -28}px)` }, { opacity: 1, transform: "none" }], { duration: 300, easing: "cubic-bezier(.22,1,.36,1)" });
    }

    // Tiles coming in: only the ones you can see, in reading order from the top of what you see, quickly one after another.
    // (the ones above or below the screen are simply there: nothing waits on them)
    if (comeIn.size) {
      const vb = box.getBoundingClientRect(); let k = 0;
      for (const t of want) {
        if (!comeIn.has(t)) continue;
        const r = t.getBoundingClientRect();
        if (r.bottom < vb.top || r.top > vb.bottom) continue;
        t.animate([{ opacity: 0, transform: "translateY(10px) scale(.985)" }, { opacity: 1, transform: "none" }], { duration: 320, delay: Math.min(k++, 14) * 22, easing: "cubic-bezier(.2,.8,.2,1)", fill: "backwards" });
      }
    }
    if (!grid.busy && !gridDry(tab) && grid.capTab !== tab) setTimeout(gridFill, 120); // (plenty ready ahead, by itself)
  };
  // a tile swiped away (or A / D): it fades where it is, then the others glide into its place
  const leaveTile = (w) => {
    const t = w._grid; w.classList.add("gone", "armed"); w._busy = true; w._user = 0; t._leaving = true;
    // (it's taken out by the redraw itself, so the others measure from where they were and glide into the gap)
    const done = () => { t._leaving = false; w._busy = false; try { drawGrid(); } catch (err) { logErr("grid", err); } if (t.isConnected && grid.tiles.get(t.dataset.id) !== t) t.remove(); };
    if (!motionOn()) return done();
    t.animate([{ opacity: 1, transform: "none" }, { opacity: 0, transform: "scale(.9)" }], { duration: Math.max(140, Math.round(cfg.tv.swipeFadeMs * 0.6)), easing: "ease", fill: "forwards" }).onfinish = done;
  };
  // The ∨ grid keeps a good few screens of videos ready by itself: with 5 or 6 a row, one page from YouTube is only a
  // few rows, so it keeps loading (in the background, a few pages at most per go) until there are plenty to scroll.
  // "Load more: when I near the end" (no pull): as you scroll the grid within about two screens of its end, the next
  // videos load (a few rows' worth at a time), as in the list
  // ("no more" from YouTube is believed for 15 s: scrolling at the end after that asks again. The background filling has
  // its own limit per opening, which never stops this.)
  const gridDry = (tab) => grid.dryTab === tab && performance.now() - (grid.dryAt || 0) < 15000;
  const markDry = (tab) => { grid.dryTab = tab; grid.dryAt = performance.now(); };
  const gridNearEnd = () => {
    if (!ui || !ui.vgrid || grid.busy || pullK("list") || !gridShown()) return;
    const b = ui.vgrid; if (b.scrollHeight - b.scrollTop - b.clientHeight > b.clientHeight * 2.5) return;
    const tab = grid.tab; if (!canPull(tabKind(tab)) || gridDry(tab)) return;
    grid.busy = true; gridLoading(true);
    (async () => {
      try {
        let n = 0; const want = (cfg.tv.fsGridCols || 3) * 4;
        for (let k = 0; k < 3 && n < want; k++) { const m = await loadMoreTab(tab).catch(() => 0); if (!m) { markDry(tab); break; } n += m; }
        drawGrid();
      } finally { grid.busy = false; gridLoading(false); }
    })();
  };
  const gridLoading = (on) => { const e = ui && ui.vgrid && ui.vgrid.querySelector(".vgl > .vgend"); if (e) e.classList.toggle("ld", on); };
  let gFillGo = 0;
  const gridFill = async () => {
    if (grid.busy || !gridShown()) return;
    const tab = grid.tab, kind = tabKind(tab); if (!canPull(kind) || gridDry(tab) || grid.capTab === tab) return;
    const want = (cfg.tv.fsGridCols || 3) * 8, go = ++gFillGo;
    grid.busy = true; gridLoading(true);
    try {
      for (let k = 0; k < 4 && gFillGo === go && gridShown() && grid.tab === tab; k++) {
        if (ui.vgrid.querySelectorAll(".vgl > .vgt:not(.vdone)").length >= want) break;
        if ((grid.fills = (grid.fills || 0) + 1) > 10) { grid.capTab = tab; break; } // (at most 10 pages by itself per opening: after that, as you scroll near the end)
        const n = await loadMoreTab(tab).catch(() => 0);
        if (!n) { markDry(tab); break; } // (YouTube has no more right now)
        drawGrid(); gridLoading(true);
      }
    } finally { grid.busy = false; gridLoading(false); }
  };
  // ---- pulling: the ∨ grid open and closed, and "more" at the end of a list. The same swipe everywhere (tuned in the
  // Pull Lab): while you scroll it just follows you; it acts when you let go (fast enough, far enough, or enough of it
  // showing) or, for the grid, the moment it's past its %. Otherwise it slides back. A scroll that runs into an edge stops
  // there with one overshoot; the rest of a scroll that did something is dropped, and the next swipe is yours at once.
  const PULL_FEEL = { // Settings → Playing / List: easily, normal (as tuned), firm
    grid: {
      easy: { dist: 130, pct: 30, speed: 0.7, min: 25, give: 260, spring: 240, hold: 110, over: 24, live: 1 },
      normal: { dist: 250, pct: 50, speed: 1.1, min: 45, give: 180, spring: 240, hold: 110, over: 34, live: 1 },
      firm: { dist: 380, pct: 60, speed: 1.6, min: 70, give: 160, spring: 260, hold: 110, over: 28, live: 1 },
    },
    list: {
      easy: { dist: 90, pct: 15, speed: 0.7, min: 25, give: 160, snap: 180, spring: 220, hold: 110, over: 18, live: 0 },
      normal: { dist: 240, pct: 35, speed: 1.6, min: 60, give: 100, snap: 220, spring: 260, hold: 110, over: 24, live: 0 },
      firm: { dist: 320, pct: 45, speed: 2, min: 80, give: 90, snap: 220, spring: 260, hold: 110, over: 24, live: 0 },
    },
  };
  const pullK = (which) => {
    if (!cfg) return null;
    const k = PULL_FEEL[which][which === "grid" ? cfg.tv.gridScroll : cfg.tv.listPull];
    if (!k) return null;
    // how far you have to drag (Settings): the feel's own distances, scaled to it
    if (which === "grid") { const f = cfg.tv.gridPullPct / 50; return { ...k, pct: Math.round(k.pct * f), dist: Math.round(k.dist * f), snap: cfg.tv.gridSnapMs, spring: Math.round(k.spring * 1.2) }; }
    const f = cfg.tv.listPullPx / 240; return { ...k, dist: Math.round(k.dist * f), pct: Math.max(5, Math.round(k.pct * f)) };
  };
  const anims = new Map();
  const easeOut = (u) => 1 - Math.pow(1 - u, 3); // (an overshoot going out: carried by its speed, slowing down)
  const easeG = (u) => (u < 0.5 ? 16 * u ** 5 : 1 - Math.pow(-2 * u + 2, 5) / 2); // the ∨ menu opening / closing: a stronger easy ease (1.36)
  const easeInOut = (u) => (u < 0.5 ? 4 * u * u * u : 1 - Math.pow(-2 * u + 2, 3) / 2); // easy ease: slow in, slow out
  const tween = (key, from, to, ms, set, done, ease = easeInOut) => {
    cancelAnimationFrame(anims.get(key) || 0);
    if (!motionOn() || ms <= 0) { anims.delete(key); set(to); if (done) done(); return; }
    const t0 = performance.now();
    const step = () => { const u = Math.min(1, (performance.now() - t0) / ms); set(from + (to - from) * ease(u)); if (u < 1) anims.set(key, requestAnimationFrame(step)); else { anims.delete(key); set(to); if (done) done(); } };
    anims.set(key, requestAnimationFrame(step));
  };
  const stopTween = (key) => { cancelAnimationFrame(anims.get(key) || 0); anims.delete(key); };
  // One edge: o = { K(), dir (+1: pulled by scrolling down), size() (for the %), ready() (at the edge?), busy(),
  // scrolls (the content itself scrolls toward the edge), show(px, ready, progress), act(px), back(px), bump(px), lockRef }
  const BUMP_MIN = 0.55; // px per ms: slower than this into an edge, and there's no overshoot at all
  const pullEngine = (o) => {
    // killed: everything still coming from the scroll that just did something (it acted, slid back, or hit the edge)
    // is dropped; the next swipe is picked up at once. (The grid's two edges share it.)
    const L = o.lockRef || { killed: false, prevAx: 0, last: 0, dir: 0 };
    const sw = { on: false, raw: 0, ev: [], endT: 0, last: 0, pend: [], pendT: [], recent: [], vPeak: 0, dys: [], gaps: [], peakD: 0, scrollAt: 0, vMax: 0, vAt: 0, shown: 0, lastAx: 0, lastDir: 0 };
    // how far it shows for how far you scrolled: Follow 180 = 1:1 at first, then less and less
    const shownOf = (raw) => { const h = Math.max(1, o.size()), k = o.K().give / 180; return h * (1 - Math.exp(-raw * k / h)); };
    const speedNow = (t) => sw.ev.filter((x) => t - x.t < 64).reduce((a, x) => a + x.d, 0) / 64;
    const pctNow = () => (sw.shown / Math.max(1, o.size())) * 100;
    const lock = () => { L.killed = true; L.strict = !!o.strict; L.peak = sw.lastAx || 0; L.fell = false; L.low = 0; L.prevAx = sw.lastAx || 0; L.dir = sw.lastDir || o.dir; sw.pend = []; };
    const would = () => sw.raw >= o.K().dist || pctNow() >= o.K().pct;
    const letGo = (v) => {
      const K = o.K();
      clearTimeout(sw.endT); sw.on = false; lock();
      if (v >= K.speed && sw.raw >= K.min) return o.act(sw.shown); // a fast swipe
      if (v > -K.speed * 0.6 && (sw.raw >= K.dist || pctNow() >= K.pct)) return o.act(sw.shown); // far enough
      L.strict = false; o.back(sw.shown); // (slid back: the next swipe is yours as usual)
    };
    // the edge was hit: one overshoot, out and straight back (the harder, the further), and the rest of that scroll is dropped
    // (how far it overshoots, and how long it takes to settle, follow how fast the scroll was going when it hit the edge:
    // a slow scroll barely gives and settles at once, a fast one gives the most and settles slowly)
    const kill = (ax) => {
      L.killed = true; L.strict = false; L.prevAx = ax; L.dir = o.dir; sw.pend = [];
      const K = o.K(); if (!K.over || !o.bump) return;
      const t = performance.now(), speed = sw.recent.filter((r) => t - r.t < 90).reduce((a, r) => a + r.ax, 0) / 90; // px per ms
      if (speed < BUMP_MIN) return; // (a calm scroll into the edge just stops there: only a real flick gives)
      const f = Math.max(0, Math.min(1, (speed - BUMP_MIN) / (2.4 - BUMP_MIN)));
      o.bump(Math.max(3, K.over * 0.7 * Math.pow(f, 0.8)), 55 + 55 * f, 110 + 170 * f); // (a little less far and quicker back since 1.36)
    };
    const wheel = (dy, t) => {
      const K = o.K(), ax = Math.abs(dy), gap = t - sw.last, gapL = t - (L.last || 0); sw.last = t; L.last = t; sw.lastAx = ax; sw.lastDir = Math.sign(dy);
      sw.recent.push({ t, ax }); if (sw.recent.length > 10) sw.recent.shift(); // (how fast it's going, for the overshoot at an edge)
      if (L.killed && !o.ready() && Math.sign(dy) === o.dir) L.killed = false; // (there's something to scroll again, e.g. new videos: yours)
      if (L.killed) {
        // dropped until a new swipe: a pause (70 ms; a trackpad sends ~60 a second), a push that grows again, or the other way
        // (strict, after the ∨ menu opened: a hard swipe that opened it is often still pushing, and none of that may scroll
        // the menu that just came up. So the rest of it has to die down first (well under its peak); a push that then
        // grows again is your next swipe, and it's yours at once, as is a pause or the other way)
        let fresh;
        if (L.strict) {
          if (!L.fell) { if (ax > L.peak) L.peak = ax; else if (ax < L.peak * 0.5) { L.fell = true; L.low = ax; } }
          else if (ax < L.low) L.low = ax;
          fresh = gapL >= 70 || Math.sign(dy) !== L.dir || (L.fell && ax >= Math.max(6, L.low * 2.5));
        } else fresh = gapL >= 70 || Math.sign(dy) !== L.dir || (ax > L.prevAx * 2 && ax >= 6);
        L.prevAx = Math.min(L.prevAx || ax, ax);
        if (!fresh) return true;
        L.killed = false; sw.pend = [];
      }
      if (!sw.on) {
        if (o.busy()) { sw.pend = []; return !o.scrollWhileBusy; } // (snapping: nothing scrolls meanwhile; loading more: the list still scrolls)
        if (Math.sign(dy) !== o.dir) { sw.pend = []; if (o.scrolls) sw.scrollAt = t; return false; }
        if (!o.ready()) { sw.pend = []; sw.scrollAt = t; return false; } // the content still scrolls that way
        if (o.scrolls && t - sw.scrollAt < 70) { sw.scrollAt = 0; kill(ax); return true; } // ran into the edge: stops there
        // a new swipe? Its first steps tell: a hand speeds up, the trackpad's coasting (which can come after a short pause,
        // once your fingers are off) only fades. Coasting stops at the edge too, it never pulls.
        if (gap >= 120) sw.pend = [];
        if (!sw.pend.length) sw.pendT = [];
        sw.pend.push(ax); sw.pendT.push(t);
        if (sw.pend.length < 2) return true; // (two steps tell it: it reacts at once)
        const P = sw.pend; sw.pend = [];
        if (P[1] < P[0] * 0.95 && P[0] >= 5) { kill(P[0]); return true; }
        sw.dys = []; sw.gaps = []; sw.peakD = 0; sw.vMax = 0; sw.vPeak = 0;
        sw.on = true; sw.raw = P[0]; sw.ev = [{ t: sw.pendT[0], d: P[0] }]; // (its first step counts too)
      }
      const toward = dy * o.dir;
      sw.raw = Math.max(0, sw.raw + toward);
      sw.ev.push({ t, d: toward }); if (sw.ev.length > 12) sw.ev.shift();
      const v = speedNow(t); sw.vPeak = Math.max(sw.vPeak, v); sw.shown = shownOf(sw.raw);
      o.show(sw.shown, would(), Math.max(sw.raw / K.dist, pctNow() / K.pct));
      const now = () => { clearTimeout(sw.endT); sw.on = false; lock(); o.act(sw.shown); return true; };
      if (K.live && pctNow() >= K.pct) return now(); // past the %: it just goes
      if (K.live && v >= K.speed && sw.raw >= K.min) return now(); // a fast swipe: it just goes too
      // your fingers came off: the trackpad coasts, and only that counts as letting go while things still move (a hand
      // slowing down or speeding up mid-swipe never does): five steps in a row each 82–100% of the last (at least four
      // really smaller), at the trackpad's steady ~60 a second, after the swipe's top
      sw.dys.push(ax); if (sw.dys.length > 5) sw.dys.shift(); sw.gaps.push(gap); if (sw.gaps.length > 4) sw.gaps.shift(); sw.peakD = Math.max(sw.peakD, ax);
      const D = sw.dys, fade = (i) => D[i] <= D[i - 1] && D[i] >= D[i - 1] * 0.82;
      const coasting = D.length === 5 && [1, 2, 3, 4].every(fade) && [1, 2, 3, 4].filter((i) => D[i] < D[i - 1]).length >= 4 && D[0] >= 3 && D[0] <= sw.peakD * 0.97 && sw.gaps.every((g) => g > 6 && g < 30);
      if (coasting) { letGo(Math.max(v, sw.vMax)); return true; }
      sw.vMax = Math.max(v, t - sw.vAt < 120 ? sw.vMax : 0); sw.vAt = t;
      clearTimeout(sw.endT); sw.endT = setTimeout(() => { if (sw.on) letGo(0); }, K.hold); // a slow drag that stopped
      return true;
    };
    return { wheel, active: () => sw.on, reset: () => { clearTimeout(sw.endT); sw.on = false; sw.pend = []; } };
  };
  const wheelDy = (e) => e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1);

  // ---- the ∨ grid: where it's drawn (0 = open, its height = out of sight below)
  let gy = 0, gOpenNow = false;
  const G_TRAVEL = 0.5; // how far it slides, of the screen's height
  // (its height, read once and again only when the window changes: reading it on every frame forces a layout)
  let gHc = 0;
  window.addEventListener("resize", () => { gHc = 0; });
  const gH = () => { if (gHc) return gHc; const h = ui && ui.vgrid && !ui.vgrid.hidden ? ui.vgrid.clientHeight : 0; if (h) gHc = h; return h || window.innerHeight; };
  // where it's drawn for a position: (it only comes from halfway down: half the travel, so it's there sooner; it fades
  // in as it comes up and out as it goes, showing right away as you start pulling)
  const gStyle = (v) => {
    const f = Math.max(0, Math.min(1, v / gH())), d = v * G_TRAVEL;
    return { t: `translate3d(0,${d > 0.5 ? Math.round(d * 10) / 10 : 0}px,0)`, moved: d > 0.5, o: f > 0.001 ? Math.max(0, Math.min(1, (1 - f) * 2.6)) : 1, bg: Math.max(0, Math.min(1, (1 - f) * 2)) };
  };
  // (while it moves, its blur is off: the video behind stays smooth)
  const gput = (v) => {
    gy = v; const box = ui && ui.vgrid; if (!box) return;
    const st = gStyle(v);
    box.style.transform = st.moved ? st.t : "";
    box.style.opacity = st.o < 1 ? String(st.o) : "";
    if (ui.vgfoot) ui.vgfoot.style.opacity = box.hidden ? "0" : String(st.o);
    const bg = ui.vgbg; if (bg) { bg.hidden = box.hidden; bg.style.opacity = String(st.bg); bg.classList.toggle("gmove", v > 0.5); }
  };
  // Snapping open or closed runs on the compositor (Web Animations of transform and opacity only), so it stays smooth at
  // the screen's full frame rate even while the page is busy (the tiles being made, pictures decoding, YouTube's player).
  // The easing is sampled into keyframes: exactly the same curve as before.
  let gA = null;
  const gNow = () => { if (!gA) return gy; const u = Math.min(1, Math.max(0, (performance.now() - gA.t0) / gA.ms)); return gA.from + (gA.to - gA.from) * gA.ease(u); };
  const gStop = () => { if (!gA) return; const v = gNow(), a = gA; gA = null; gput(v); for (const x of a.list) x.cancel(); if (ui && ui.vgrid) ui.vgrid.classList.remove("gmoving"); };
  const gBusy = () => !!gA;
  // (from a key or a click it eases in and out; carrying on from a pull, it's already moving, so it only eases out:
  // easing in again there made a fast swipe stop for a moment, a step, before it went on)
  const gTween = (to, ms, done, ease = easeG) => {
    const from = gNow(); gStop();
    const box = ui && ui.vgrid;
    if (!box || !motionOn() || ms <= 0 || Math.abs(to - from) < 1) { gput(to); if (done) done(); return; }
    gput(from);
    box.classList.add("gmoving"); if (ui.vgbg) ui.vgbg.classList.add("gmove");
    const N = Math.max(12, Math.round(ms / 10)), kb = [], kg = [], kf = [];
    for (let k = 0; k <= N; k++) { const st = gStyle(from + (to - from) * ease(k / N)); kb.push({ transform: st.t, opacity: st.o }); kg.push({ opacity: st.bg }); kf.push({ opacity: st.o }); }
    const opt = { duration: ms, easing: "linear", fill: "forwards" };
    const list = [box.animate(kb, opt)]; if (ui.vgbg) list.push(ui.vgbg.animate(kg, opt)); if (ui.vgfoot) list.push(ui.vgfoot.animate(kf, opt));
    const me = { from, to, ms, t0: performance.now(), list, ease };
    gA = me;
    list[0].ready.then(() => { if (gA === me) me.t0 = performance.now(); }).catch(() => {}); // (its clock starts on the frame it really starts)
    list[0].onfinish = () => { if (gA !== me) return; gA = null; gput(to); for (const x of list) x.cancel(); box.classList.remove("gmoving"); if (done) done(); };
  };
  const gridBox = () => {
    if (ui.vgrid) return ui.vgrid;
    const box = el("div", "vgrid"); box.hidden = true; box.setAttribute("role", "dialog"); box.setAttribute("aria-label", "Videos");
    let vsAt = 0;
    let neRaf = 0; // (near the end? looked at once a frame, not for every scroll step)
    box.addEventListener("scroll", () => { if (!neRaf) neRaf = requestAnimationFrame(() => { neRaf = 0; gridNearEnd(); }); vsAt = performance.now(); if (!box.classList.contains("vscroll")) box.classList.add("vscroll"); }, { passive: true });
    // (the tile under the pointer lights up again only once you move the mouse after scrolling has stopped: a resting
    // trackpad's tiny scrolls no longer switch the highlight off and on, which is what made tiles pulse)
    box.addEventListener("pointermove", (e) => { if (box.classList.contains("vscroll") && performance.now() - vsAt > 140 && (Math.abs(e.movementX) + Math.abs(e.movementY)) > 1) box.classList.remove("vscroll"); }, { passive: true }); // (Load more: when I near the end)
    // its bar, always at the very top: the tabs (and +) in the middle, refresh on the right
    const bar = el("div", "vgbar"), acts = el("div", "vgact");
    const rf = el("button", "vgx vgref"); rf.type = "button"; rf.title = "Refresh this list"; rf.setAttribute("aria-label", "Refresh this list"); rf.append(icon("refresh"));
    rf.addEventListener("click", async (e) => {
      e.stopPropagation(); if (rf.classList.contains("spin")) return;
      rf.classList.add("spin"); busy(+1);
      try { await refreshTab(grid.tab); } catch {} finally { busy(-1); rf.classList.remove("spin"); }
      if (ui && ui.vgrid) { ui.vgrid.scrollTop = 0; drawGrid(); }
    });
    acts.append(rf); // (no ∧ up here: V, Escape, the top edge or pulling down close it)
    const tabs = el("div", "vgtabs"); tabs.setAttribute("role", "tablist");
    bar.append(tabs, acts);
    box.append(bar, el("div", "vgl"));
    box.addEventListener("pointerdown", (e) => { if (!e.composedPath().includes(ui.chmenu)) closeChanMenu(); });
    // a right-click on a video: the same menu as on a row in the list (Shift + right-click: the browser's own)
    box.addEventListener("contextmenu", (e) => {
      const t = e.target.closest && e.target.closest(".vgt"); if (!t || !t._api || e.shiftKey) return;
      const a = { ...t._api, open: () => { closeGrid(); t._api.open(); } }; // (playing one closes the ∨ menu, as a click does)
      if (openRowMenu(a, e.clientX, e.clientY)) e.preventDefault();
    });
    const bg = el("div", "vgbg"); bg.hidden = true; ui.vgbg = bg; ui.root.append(bg);
    // first: a pull at its top (closes it) or at its end (more videos); otherwise the tiles' own swiping and scrolling
    box.addEventListener("wheel", (e) => {
      if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
      const t = performance.now(), dy = wheelDy(e);
      const took = (pullK("grid") && gClose.wheel(dy, t)) || (pullK("list") && gMore.wheel(dy, t));
      if (took) { e.preventDefault(); e.stopImmediatePropagation(); }
    }, { passive: false });
    box.addEventListener("wheel", onWheel, { passive: false }); // sideways: the tiles swipe, exactly as rows do
    box.addEventListener("scroll", (e) => { if (e.target !== box) onRowScroll(e); }, true);
    box.addEventListener("scrollend", onRowScrollEnd, true);
    box.addEventListener("pointermove", (e) => { lastPt = { x: e.clientX, y: e.clientY }; topZone(e); });
    box.addEventListener("pointerleave", () => zoneOff());
    ui.vgrid = box; ui.root.append(box);
    const foot = el("div", "vgfoot"); ui.vgfoot = foot; ui.root.append(foot); // (a soft fade where the videos run off the bottom)
    // ↑ back to the top, once you've scrolled down a bit
    const up = el("button", "totop vgup"); up.type = "button"; up.title = "Back to the top"; up.setAttribute("aria-label", "Back to the top"); up.append(icon("chevron"));
    up.addEventListener("click", (e) => { e.stopPropagation(); box.scrollTo({ top: 0, behavior: motionOn() ? "smooth" : "auto" }); });
    ui.vgup = up; ui.root.append(up);
    let upRaf = 0;
    box.addEventListener("scroll", (e) => { if (e.target !== box || upRaf) return; upRaf = requestAnimationFrame(() => { upRaf = 0; up.classList.toggle("on", !box.hidden && box.scrollTop > Math.min(500, box.clientHeight * 0.6)); }); }, { passive: true });
    return box;
  };
  // a hot zone at the top of the open grid (Settings: how much of the screen): rest the pointer there a moment and it
  // closes. Only closes, never opens.
  // It glows red while you're in it, like the screen edge that brings the list out. Leaving the screen over the top closes
  // it straight away.
  const zoneGlow = (on) => {
    if (!ui) return;
    let g = ui.root.querySelector(":scope > .vgtop");
    if (!g) { g = el("div", "vgtop"); ui.root.append(g); }
    g.style.height = (cfg ? cfg.tv.gridTopZone : 8) + "vh";
    g.classList.toggle("on", !!on);
  };
  const zoneOff = () => { clearTimeout(grid.zoneT); grid.zoneT = 0; zoneGlow(false); };
  const topZone = (e) => {
    const pc = cfg ? cfg.tv.gridTopZone : 0;
    if (!pc || !gridOpen() || e.pointerType === "touch") return zoneOff();
    const p0 = e.composedPath ? e.composedPath() : []; if (p0.some((n) => n.classList && (n.classList.contains("tab") || n.classList.contains("vgx") || n.classList.contains("vgclose")))) return zoneOff(); // (on a tab or the ∧: those are yours to click)
    if (e.clientY > window.innerHeight * pc / 100) return zoneOff();
    zoneGlow(true);
    if (!grid.zoneT) grid.zoneT = setTimeout(() => { grid.zoneT = 0; if (gridOpen() && lastPt.y <= window.innerHeight * cfg.tv.gridTopZone / 100) { zoneOff(); closeGrid(); } }, 220);
  };
  // the pointer left the screen over the top (the window's edge, or full screen's): close
  document.addEventListener("mouseout", (e) => {
    if (e.relatedTarget || !cfg || !cfg.tv.gridTopZone || !gridOpen() || e.clientY > 2) return;
    zoneOff(); closeGrid();
  }, true);
  const showGridBox = () => {
    // one at a time: the ∨ menu closes the list panel and the overview
    if (state.panel) showPanel("");
    if (ui.root.classList.contains("show-guide")) showGuide(false);
    const box = gridBox(); clearTimeout(grid.dropT);
    grid.tab = gridTab(); grid.at = performance.now();
    const wasShut = box.hidden;
    box.hidden = false; if (ui.vgbg) ui.vgbg.hidden = false; ui.root.classList.add("vgon");
    grid.animAll = !wasShut; grid.noEnter = wasShut; drawGrid(); grid.noEnter = false; syncGridTabs(); // (opening: the grid slides in as one; its tiles don't each come in on top of that)
    const mem = grid.mems.get(grid.tab) || 0; // (opened again on the same list: where you left it)
    box.scrollTop = mem; grid.restored = mem > 0;
    return box;
  };
  const settleOpen = () => {
    const box = ui && ui.vgrid; if (!box) return;
    box.classList.remove("peek"); grid.closing = false; gOpenNow = true; gput(0); wake();
    const now = box.querySelector(".vgt.vnow"); if (now && box.scrollTop === 0 && !grid.restored) { const r = now.getBoundingClientRect(); if (r.bottom > box.clientHeight) box.scrollTop += r.top - box.clientHeight / 2 + r.height / 2; }
    if (box.scrollHeight <= box.clientHeight + 40) setTimeout(gridFill, 300); // (too few to scroll: fill it up)
  };
  const snapMs = () => (cfg ? cfg.tv.gridSnapMs : 240);
  const openGrid = () => {
    setTimeout(autoRefresh, 0);
    if (chs.on) { chs.sticky = false; showChapters(false); }
    if (!ui || !cfg || !cfg.tv.gridOn || gridOpen()) return;
    const box = showGridBox(); box.classList.remove("peek"); grid.dryTab = ""; grid.capTab = ""; grid.fills = 0;
    gput(gH()); gTween(0, snapMs(), settleOpen);
  };
  const hideGridBox = () => { if (!ui || !ui.vgrid) return; gStop(); gHc = 0; zoneOff(); if (gOpenNow) grid.mems.set(grid.tab, ui.vgrid.scrollTop); ui.vgrid.hidden = true; if (ui.vgbg) ui.vgbg.hidden = true; if (ui.vgup) ui.vgup.classList.remove("on"); ui.vgrid.classList.remove("peek"); gput(0); ui.root.classList.remove("vgon"); grid.closing = false; gOpenNow = false; gClose.reset(); gMore.reset(); wake();
    // closed for a while: its tiles (and their pictures) are let go; opening it again draws them fresh, in a blink
    clearTimeout(grid.dropT); grid.dropT = setTimeout(() => { if (!ui || !ui.vgrid || !ui.vgrid.hidden || gridOpen()) return; const l = ui.vgrid.querySelector(".vgl"); if (l) l.replaceChildren(); grid.tiles.clear(); grid.hover = null; }, 15 * 60000); };
  const closeGrid = () => {
    if (!gridOpen()) return false;
    grid.closing = true;
    gTween(gH(), snapMs(), hideGridBox);
    return true;
  };
  const toggleGrid = () => (gridOpen() ? closeGrid() : openGrid());
  const gLock = { killed: false, prevAx: 0, last: 0, dir: 0 };
  const gOpen = pullEngine({ lockRef: gLock, strict: true, K: () => pullK("grid"), dir: +1, size: gH, ready: () => !gOpenNow && !grid.closing, busy: gBusy, scrolls: false,
    show: (px) => { const box = ui.vgrid && !ui.vgrid.hidden ? ui.vgrid : showGridBox(); box.classList.add("peek"); gput(gH() - px); },
    act: () => { if (ui.vgrid) ui.vgrid.classList.remove("peek"); gTween(0, snapMs(), settleOpen, easeOut); },
    back: () => gTween(gH(), pullK("grid").spring, hideGridBox, easeOut) });
  const gClose = pullEngine({ lockRef: gLock, K: () => pullK("grid"), dir: -1, size: gH, ready: () => gOpenNow && !grid.closing && ui.vgrid.scrollTop <= 0, busy: gBusy, scrolls: true,
    show: (px) => gput(px),
    act: () => { grid.closing = true; gTween(gH(), snapMs(), hideGridBox, easeOut); },
    back: () => gTween(0, pullK("grid").spring, null, easeOut),
    bump: (px, outMs, backMs) => { if (anims.has("gb")) return; px /= G_TRAVEL; tween("gb", 0, px, outMs, gput, () => tween("gb", px, 0, backMs, gput), easeOut); } });
  // a scroll down over the video itself (not over YTV's list or bars) pulls it up, in and out of full screen
  // (in full screen YouTube's own grid used to open this way: YTV's has the list you're on)
  const overVideo = (path) => {
    if (!ui || (!onWatchTv() && !ui.root.classList.contains("on-twitch")) || ui.root.classList.contains("show-guide") || ui.root.classList.contains("show-start")) return false;
    if (path && path.some((n) => n.classList && (n.classList.contains("panel") || n.classList.contains("chs") || n.classList.contains("guide") || n.classList.contains("explore") || n.classList.contains("pop") || n.classList.contains("setwrap") || n.classList.contains("twchatov") || n.classList.contains("top") || n.classList.contains("bar") || n.classList.contains("ytp-chrome-bottom") || n.classList.contains("vgrid")))) return false;
    return !path || path.some((n) => n.id === "movie_player" || n === ui.host);
  };
  const videoWheel = (dy, path) => {
    if (!cfg || !cfg.tv.gridOn || !pullK("grid") || (gOpenNow && !gOpen.active()) || grid.closing || !overVideo(path)) return false;
    return gOpen.wheel(dy, performance.now());
  };
  // Two fingers sideways on the video: the next video (to the left) or the previous one (to the right). Once per swipe.
  const side = { acc: 0, last: 0, fired: false };
  // (what's under the pointer right now: after a video changes, the browser can keep sending a wheel to what was there
  // before, which isn't on the page any more)
  const pathAt = (e) => {
    const p = e.composedPath(); if (p.length && p[0].isConnected) return p;
    let n = document.elementFromPoint(e.clientX, e.clientY);
    if (n && ui && n === ui.host) n = ui.root.getRootNode().elementFromPoint(e.clientX, e.clientY) || n;
    const out = []; while (n) { out.push(n); n = n.parentNode instanceof ShadowRoot ? n.parentNode.host : n.parentElement; }
    out.push(document, window); return out;
  };
  const sideSwipe = (e, fromTw = false) => {
    if (!ui || !cfg || !cfg.tv.swipeNav || gridOpen()) return false;
    const path = fromTw ? [ui.host] : pathAt(e); // (over a Twitch stream: its frame passes the swipe on)
    if (!overVideo(path)) return false;
    if (path.some((n) => n.classList && (n.classList.contains("ypb") || n.classList.contains("top") || n.classList.contains("bar")))) return false; // (not over YTV's own controls)
    const now = performance.now(), dx = e.deltaX * (e.deltaMode === 1 ? 16 : 1), ax = Math.abs(dx);
    if (ax < 0.5) return true; // (a sideways step of nothing: changes nothing, never ends a swipe)
    // a pause: a new swipe. But not when it's the same glide carrying on after a hiccup (the page busy switching
    // videos can hold its steps back for a moment): those steps are as small as, or smaller than, the last ones
    const glideOn = side.fired && now - side.firedAt < 2500 && ax <= Math.max(3, (side.lastAx || 0) * 1.3) && Math.sign(dx) === side.fireDir;
    if (now - side.last > 220 && !glideOn) { side.acc = 0; side.fired = false; side.low = 0; }
    else if (side.fired) {
      // still the glide after the one that switched: it's ignored, however long it lasts. Only a clear new push counts
      // again: well after the switch, and the push growing to at least three times where the glide had fallen (or a
      // real push the other way). The wobble at the end of a glide never does that.
      const since = now - side.firedAt, same = Math.sign(dx) === side.fireDir;
      if (same) { // (only the glide's own steps count: a wobble the other way, or a zero, says nothing about it)
        if (!side.low || ax < side.low) side.low = ax;
        side.grow = ax > (side.prevAx || 0) + 1 ? (side.grow || 0) + 1 : 0; side.prevAx = ax;
      }
      // a new push: growing three steps in a row, well above where the glide had got to
      if ((same && since > 320 && ax >= 10 && ax > side.low * 3 && side.grow >= 3) || (!same && since > 260 && ax >= 14)) { side.acc = 0; side.fired = false; side.low = 0; side.grow = 0; }
    }
    side.last = now; side.lastAx = ax;
    if (!side.fired) {
      side.acc += dx;
      const next = side.acc > 0, p = Math.min(1, Math.abs(side.acc) / SIDE_PX);
      sideHint(next, p);
      if (p >= 1) { side.fired = true; side.firedAt = now; side.fireDir = Math.sign(side.acc); side.low = 0; side.grow = 0; side.prevAx = ax; sideHint(next, 1, true); poke(); if (next) nextVideo(); else swipeBack(); }
      else { clearTimeout(side.t); side.t = setTimeout(() => { if (!side.fired) sideHint(next, 0); }, 240); } // (let go before it switched: it slides back out)
    }
    return true;
  };
  // the pill that shows the swipe: it follows your fingers in from the side (p: how far, 0 to 1), lights up and flies off when it switches
  const SIDE_PX = 140;
  // back: the video you watched before (as Shift+[), on any channel, YouTube or Twitch; forward: next in the list (as ])
  const swipeBack = () => { if (ghist.pos > 0) historyStep(-1); else prevVideo(); };
  const sideHint = (next, p, fire = false) => {
    if (!ui || !motionOn()) return;
    if (!side.r) { side.r = el("div", "swh r"); side.r.append(icon("fwd")); side.l = el("div", "swh l"); side.l.append(icon("back")); ui.root.append(side.r, side.l); }
    if (!side.r.isConnected) ui.root.append(side.r, side.l);
    const h = next ? side.r : side.l, other = next ? side.l : side.r, dir = next ? 1 : -1;
    other.style.opacity = "0";
    for (const a of h.getAnimations()) a.cancel();
    if (fire) {
      h.classList.remove("back"); h.classList.add("go"); h.style.opacity = "0"; h.style.transform = "none"; // (the animation shows it; nothing is left behind after)
      const an = h.animate([{ transform: "scale(1)", opacity: 1 }, { transform: "scale(1.25)", opacity: 1, offset: 0.3 }, { transform: `translateX(${-dir * 26}px) scale(1.25)`, opacity: 0 }], { duration: 380, easing: "cubic-bezier(.3,0,.2,1)" });
      an.onfinish = an.oncancel = () => { h.classList.remove("go"); h.style.opacity = "0"; };
      return;
    }
    h.classList.toggle("back", p === 0); h.classList.remove("go");
    h.style.opacity = String(p);
    h.style.transform = `translateX(${(dir * (1 - p) * 30).toFixed(1)}px) scale(${(0.8 + 0.2 * p).toFixed(3)})`;
  };
  window.addEventListener("wheel", (e) => {
    if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) { if (sideSwipe(e)) { e.preventDefault(); e.stopImmediatePropagation(); } return; }
    if (videoWheel(wheelDy(e), e.composedPath())) { e.preventDefault(); e.stopImmediatePropagation(); }
  }, { capture: true, passive: false });
  state.gridWheel = (w) => { videoWheel(w.dy, null); }; // (from over a Twitch stream)

  // ---- "more": pull past the end of a list (the list panel, or the ∨ grid) for the next videos. The list lifts only a
  // little (a slim strip with a thin ring that fills as you get there); the pull itself counts in full.
  const STRIP = 52;
  const lift = (px) => STRIP * (1 - Math.exp(-px / STRIP));
  const makeStrip = (host, cls) => {
    const s0 = el("div", "lpull" + (cls ? " " + cls : ""));
    const ns = "http://www.w3.org/2000/svg", ring = document.createElementNS(ns, "svg");
    ring.setAttribute("class", "ring"); ring.setAttribute("viewBox", "0 0 18 18"); ring.setAttribute("aria-hidden", "true");
    for (const c of ["bg", "fg"]) { const n = document.createElementNS(ns, "circle"); n.setAttribute("class", c); n.setAttribute("cx", "9"); n.setAttribute("cy", "9"); n.setAttribute("r", "7"); ring.append(n); }
    s0.append(ring, el("span", null, "Pull for more")); host.append(s0); return s0;
  };
  // one list's "more" pull: scroller (scrolls), content (what lifts), strip host, can (is there more to load?), load
  const moreFor = (get) => {
    let y = 0, loading = false, strip = null;
    const st = () => { const g = get(); if (!g) return null; if (!strip || !strip.isConnected || strip.parentNode !== g.host) strip = makeStrip(g.host, g.cls); return strip; };
    const put = (v, ready, prog) => {
      const g = get(); if (!g) return;
      // the strip sits in the middle of the space between the last video and the bottom (measured before moving anything)
      let extra = 0;
      const last = g.last(), z = (cfg ? cfg.tv.uiScale : 100) / 100;
      if (last && v > 0.3) extra = Math.max(0, (g.scroller.getBoundingClientRect().bottom - last.getBoundingClientRect().bottom) / z - y);
      y = v;
      const c = g.content(); if (c) { c.style.transform = v > 0.3 ? `translate3d(0,${-v}px,0)` : ""; c.style.willChange = v > 0.3 ? "transform" : ""; } // (its own layer while it moves)
      const s1 = st(); if (!s1) return;
      s1.style.height = v + extra + "px"; s1.style.opacity = String(Math.min(1, v / 24));
      g.host.classList.toggle("pulling", v > 0.3); // (the ↑ to the top steps aside meanwhile)
      if (prog !== undefined) s1.querySelector(".fg").style.strokeDashoffset = String(44 * (1 - Math.min(1, prog)));
      if (ready !== undefined && !loading) { s1.classList.toggle("ready", ready); s1.lastChild.textContent = ready ? "Let go for more" : "Pull for more"; }
    };
    const eng = pullEngine({ K: () => pullK("list"), dir: +1, size: () => { const g = get(); return g ? g.scroller.clientHeight : 400; },
      ready: () => { const g = get(); if (!g) return false; const sc = g.scroller; return sc.scrollTop + sc.clientHeight >= sc.scrollHeight - 6 && g.can(); },
      busy: () => loading, scrolls: true, scrollWhileBusy: true,
      show: (px, ready, prog) => { stopTween("m"); put(lift(px), ready, prog); },
      act: async () => {
        const g = get(); if (!g) return;
        loading = true; const s1 = st(); s1.classList.remove("ready"); s1.classList.add("busy"); s1.lastChild.textContent = "Loading";
        tween("m", y, STRIP * 0.8, pullK("list").snap, (v) => put(v)); busy(+1);
        let n = 0; try { n = await g.load(); } catch {}
        busy(-1); stopTween("m");
        const keep = y; put(0); s1.classList.remove("busy");
        if (n) { g.redraw(); g.scroller.scrollTop += keep; } // (no jump: the new videos take the place of the pull)
        else toast("Nothing new for now");
        loading = false; s1.lastChild.textContent = "Pull for more"; s1.querySelector(".fg").style.strokeDashoffset = "44";
      },
      back: () => tween("m", y, 0, pullK("list").spring, (v) => put(v, false)),
      bump: (px, outMs, backMs) => { if (anims.has("mb")) return; px = Math.min(px, STRIP * 0.45); const c = () => get() && get().content(); const set = (v) => { const n = c(); if (n) n.style.transform = v > 0.3 ? `translateY(${-v}px)` : ""; }; tween("mb", 0, px, outMs, set, () => tween("mb", px, 0, backMs, set), easeOut); } });
    return eng;
  };
  // Watched, pulled open at the top of the list
  const wY = { y: 0 };
  const watchedPut = (v, prog) => {
    const g = watchedCan() || (ui && { list: ui.pbody.querySelector(":scope > .lbox > .list"), bar: ui.pbody.querySelector(":scope > .lbox > .list > .wbar") });
    wY.y = v; if (!g || !g.list) return;
    g.list.style.transform = v > 0.3 ? `translate3d(0,${v.toFixed(1)}px,0)` : ""; g.list.style.willChange = v > 0.3 ? "transform" : "";
    if (g.bar) { if (prog !== undefined) g.bar.style.setProperty("--pp", String(Math.min(1, prog).toFixed(3))); if (v <= 0.3) g.bar.style.removeProperty("--pp"); }
  };
  const watchedEng = pullEngine({ K: () => ({ ...PULL_FEEL.list.normal }), dir: -1, size: () => (ui ? ui.pbody.clientHeight : 400),
    ready: () => !!ui && ui.pbody.scrollTop <= 0 && !!watchedCan(), busy: () => false, scrolls: true,
    show: (px, ready, prog) => { stopTween("w"); watchedPut(lift(px) * 1.4, prog); },
    act: () => { stopTween("w"); const from = wY.y; flipList(() => { watchedPut(0); lsSet("ytv:wopen", true); drawWatched(); }, 360); void from; },
    back: () => tween("w", wY.y, 0, PULL_FEEL.list.normal.spring, (v) => watchedPut(v)),
    bump: () => {} });
  // the list panel
  const listMore = moreFor(() => {
    if (!ui) return null;
    const box = ui.pbody.querySelector(":scope > .lbox"), b = box && box.querySelector(":scope > .more");
    return { scroller: ui.pbody, host: ui.pbody.parentNode, content: () => ui.pbody.querySelector(":scope > .lbox"), last: () => { const r = ui.pbody.querySelectorAll(":scope > .lbox > .list > .sw:not(.gone)"); return r[r.length - 1] || null; },
      can: () => !!(box && box.dataset.more === "1" && !(b && b.classList.contains("go"))), load: () => loadMoreTab(), redraw: () => { if (panelRaf) { cancelAnimationFrame(panelRaf); panelRaf = 0; } try { renderPanel(false); } catch (err) { logErr("list", err); } } };
  });
  // the ∨ grid
  const gMore = moreFor(() => {
    if (!ui || !ui.vgrid) return null;
    return { scroller: ui.vgrid, host: ui.root, cls: "vgpull", content: () => ui.vgrid.querySelector(".vgl"), last: () => { const r = ui.vgrid.querySelectorAll(".vgl > .vgt"); return r[r.length - 1] || null; },
      can: () => canPull(tabKind(grid.tab)), load: async () => { let n = 0; const tab = grid.tab, want = (cfg.tv.fsGridCols || 3) * 4; for (let k = 0; k < 3 && n < want; k++) { const m = await loadMoreTab(tab).catch(() => 0); n += m || 0; if (!m) break; } return n; }, redraw: () => drawGrid() };
  });
  // the comments (Info and Comments sit in the same place as the list)
  const comMore = moreFor(() => {
    if (!ui || state.panel !== "comments" || !comPull || !current() || comPull.id !== current().id) return null;
    const box = ui.pbody.querySelector(":scope > .coms"); if (!box) return null;
    return { scroller: ui.pbody, host: ui.pbody.parentNode, content: () => ui.pbody.querySelector(":scope > .coms"), last: () => { const r = ui.pbody.querySelectorAll(":scope > .coms > .com"); return r[r.length - 1] || null; },
      can: () => comPull.can(), load: () => comPull.load(), redraw: () => {} };
  });
  const listWheel = (e) => {
    if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
    if (isListTab(state.panel) && cfg && cfg.tv.watchedFold && watchedEng.wheel(wheelDy(e), performance.now())) { e.preventDefault(); e.stopImmediatePropagation(); return; } // (Watched: pulled open at the top)
    if (!pullK("list")) return;
    if ((state.panel === "comments" ? comMore : listMore).wheel(wheelDy(e), performance.now())) { e.preventDefault(); e.stopImmediatePropagation(); }
  };

  // ---------------------------------------------------------------- Watch Later
  const wlRemoveCurrent = async () => {
    const v = current();
    if (!v || !confirm(`Remove “${v.title || "this video"}” from your YouTube Watch Later list?`)) return;
    const ok = await SW.yt.removeFromWatchLater([v.id], state.wlCtx);
    if (!ok) return toast("YouTube didn’t accept that — try again from YouTube’s own Watch Later page");
    nextVideo();
  };
  const wlRemoveWatched = async () => {
    const wl = await SW.yt.watchLater();
    state.wlCtx = wl.ctx || state.wlCtx;
    const done = wl.videos.filter((v) => progressOf(v) >= fullPct() || seen.has(v.id));
    if (!done.length) return toast("Nothing watched in your Watch Later list");
    if (!confirm(`Remove ${done.length} watched video${done.length > 1 ? "s" : ""} from your YouTube Watch Later list?`)) return;
    const ok = await SW.yt.removeFromWatchLater(done.map((v) => v.id), state.wlCtx);
    if (!ok) return toast("YouTube didn’t accept that — try again from YouTube’s own Watch Later page");
    const gone = new Set(done.map((v) => v.id));
    state.queue = state.queue.filter((v, i) => i <= state.pos || !gone.has(v.id));
    refreshList();
  };

  // Hide the playing video's creator on this channel. YouTube names a creator in more than one way (an @handle, a
  // channel id, a display name), so every name this video carries is saved; otherwise their other videos slip through.
  const hideCreator = async (v = current()) => {
    const col = currentCol(), isCur = !!(v && current() && v.id === current().id);
    const ids = v ? [...new Set([SW.normalizeCreator(v.creator || ""), goodName(v.channel) ? SW.normalizeCreator(v.channel) : ""].filter(Boolean))] : [];
    if (!ids.length || !col) return toast("Don’t know this video’s creator yet");
    let list;
    if (col.homeFeed) list = cfg.tv.homeBlocked;
    else {
      const real = collections().find((x) => x.id === col.id);
      if (!real) return toast(`Hiding creators works on Home and your own channels — not on ${col.name}`);
      list = real.blocked;
      real.channels = real.channels.filter((c) => !ids.some((k) => creatorKey(c) === creatorKey(k)));
    }
    for (const k of ids) if (!list.some((x) => creatorKey(x) === creatorKey(k))) list.push(k);
    const keys = new Set(ids.map(creatorKey));
    const gone = (x) => keys.has(creatorKey(x.creator)) || keys.has(creatorKey(x.channel));
    const hist = idsOfHistory(), curId = current() && current().id;
    state.queue = state.queue.filter((x, i) => i <= state.pos || x.f || !gone(x));
    state.pos = Math.max(0, state.queue.findIndex((x) => x.id === curId)); fixHistory(hist);
    if (state.base) state.base = state.base.filter((x) => x.f || !gone(x));
    const seen = browse.get(col.id); if (seen) seen.items = seen.items.filter((x) => !gone(x));
    dropChans();
    await writeCfg();
    if (isCur) nextVideo(); else { saveSession(); schedulePanel(); toast(`${whoOf(v) || "That creator"} won’t show on ${col.name} any more`); }
  };

  // ---- YouTube's own "up next", where it makes sense: you watched a video to the end on one of your own channels,
  // so YouTube's suggestions after it are likely good. A couple of them join the list (a bit further down, not
  // straight next), only if they fit the channel: one of its creators, or a title that shares a word with its topics.
  const learnt = new Set();
  const learnFrom = async (v) => {
    const col = currentCol();
    if (!cfg || !cfg.tv.ytRelated || !v || v.tw || learnt.has(v.id) || state.stay || !col || col.homeFeed || col.feed || col.watchLater || col.watchedChip || col.cont || col.subs || col.twitch) return;
    if (!(col.subjects || []).length && !(col.channels || []).length) return;
    learnt.add(v.id); if (learnt.size > 500) learnt.delete(learnt.values().next().value);
    let rel = []; try { rel = await similarTo(v.id); } catch { return; }
    const topicW = new Set((col.subjects || []).flatMap(words)), mine = new Set((col.channels || []).map(creatorKey));
    const fits = (x) => mine.has(creatorKey(x.creator)) || mine.has(creatorKey(x.channel)) || words(x.title).some((w) => topicW.has(w));
    const have = new Set(state.queue.map((x) => x.id));
    const pick = rel.filter((x) => x && !have.has(x.id) && !played.has(x.id) && usable(col, x) && fits(x) && progressOf(x) < 50 && whoKey(x) !== whoKey(v)).filter((x, i, a) => a.findIndex((y) => whoKey(y) === whoKey(x)) === i).slice(0, 2);
    if (!pick.length || currentCol() !== col) return;
    const hist = idsOfHistory();
    pick.forEach((x, k) => state.queue.splice(Math.min(state.queue.length, state.pos + 2 + k * 2), 0, { ...x, rel: 1 }));
    fixHistory(hist); saveSession(); schedulePanel();
  };

  // ---- right-click on a video in the list: what you can do with it, plus YouTube's own "Not interested" and
  // "Don't recommend channel" when YouTube offers them for it (on your recommendations, signed in)
  // (api: the row in the list; null for the video that's playing, right-clicked on the video itself)
  const openRowMenu = (api, x, y, vid = null) => {
    const v = api ? api.v : vid; if (!v || v.tw) return false;
    const cur = current(), isCur = !!(cur && cur.id === v.id);
    const item = (ic, label, fn, cls = "") => {
      const b = btn("", label, () => { closePop(); setTimeout(fn, 0); });
      b.setAttribute("role", "menuitem"); b.classList.add("mi"); if (cls) b.classList.add(cls);
      const i = el("span", "mic"); i.append(icon(ic)); b.append(i, el("span", "ml", label));
      return b;
    };
    const items = [];
    if (!isCur && api) items.push(item("play", "Play now", () => api.open()));
    if (!isCur && canPlayNext(v)) items.push(item("fwd", "Play next", () => { playNext(v); if (!current().tw) toast("Plays next"); }));
    if (isCur) items.push(item("fwd", "Next video", () => nextVideo()));
    if (api ? can(api, "add") : !inFeed(v.id)) items.push(item("plus", `Add to ${nameOf(FEED_ID)}`, () => (api ? fire(api, "add") : (addToFeed(v), toast(`Added to ${nameOf(FEED_ID)}`)))));
    items.push(item("clock", inWl(v) ? "Take off Watch Later" : "Save to Watch Later", () => toggleWl(v, el("button"))));
    if (!v.tw && (goodName(v.channel) || v.creator)) items.push(item("user", `More from ${whoOf(v) || "this creator"}`, () => showInfoFor(v, api))); // Info: their Latest and Popular
    items.push(item("search", "Search from this video", () => openExplore(v)));
    if (goodName(v.channel) || v.creator) items.push(item("eye-off", `Hide ${whoOf(v) || "this creator"} on this channel`, () => hideCreator(v)));
    if (api && api.canRm() && !isCur) items.push(item("trash-2", "Remove from the list", () => fire(api, "rm")));
    if (!api) items.push(item("link", "Copy link (at this moment)", async () => {
      const t = Math.floor(state.t || 0), url = `https://www.youtube.com/watch?v=${v.id}${t > 5 ? `&t=${t}s` : ""}`;
      try { await navigator.clipboard.writeText(url); toast("Link copied"); } catch { toast("Couldn’t copy the link"); }
    }));
    const fb = v.fb;
    if (fb && (fb.ni || fb.dr)) {
      items.push(el("div", "msep"));
      const tell = async (tok, what, alsoChannel) => {
        const ok = await SW.yt.sendFeedback(tok);
        if (!ok) return toast("YouTube didn’t take that — are you signed in?");
        toast(what);
        if (alsoChannel) { // its other videos leave this list too (YouTube stops recommending the channel)
          const keys = new Set([creatorKey(v.creator), creatorKey(v.channel)].filter(Boolean));
          const hist = idsOfHistory(), curId = current() && current().id;
          state.queue = state.queue.filter((x, i) => i <= state.pos || x.f || x.id === v.id || !(keys.has(creatorKey(x.creator)) || keys.has(creatorKey(x.channel))));
          state.pos = Math.max(0, state.queue.findIndex((x) => x.id === curId)); fixHistory(hist); saveSession(); schedulePanel();
        }
        if (isCur) nextVideo(); else if (api && api.canRm() && api.wrap.isConnected) fire(api, "rm");
      };
      if (fb.ni) items.push(item("thumb-down", "Not interested", () => tell(fb.ni, "YouTube: not interested", false), "yt"));
      if (fb.dr) items.push(item("slash", "Don’t recommend channel", () => tell(fb.dr, `YouTube won’t recommend ${whoOf(v) || "this channel"} any more`, true), "yt"));
    }
    ui.pop.replaceChildren(el("div", "ph", (v.title || "").slice(0, 60)), ...items);
    const host = ui.root.getBoundingClientRect(), z = cfg.tv.uiScale / 100;
    ui.pop.hidden = false;
    const pw = ui.pop.offsetWidth || 260, ph = ui.pop.offsetHeight || 300;
    ui.pop.style.left = `${Math.max(8, Math.min((x - host.left) / z, host.width / z - pw - 8))}px`;
    ui.pop.style.top = `${Math.max(8, Math.min((y - host.top) / z, host.height / z - ph - 8))}px`;
    wake();
    return true;
  };


  // =====================================================================================
  /* global WebSocket */
  // Twitch chat over the video: read only, clean, with BetterTTV / FrankerFaceZ / 7TV emotes
  // =====================================================================================
  // The connection lives in the background (src/background.js); this side only draws. Emote pictures come from
  // the emote services' own image servers, built from an id the background checked.
  const EMOTE_URL = {
    bttv: (id) => `https://cdn.betterttv.net/emote/${id}/1x`,
    ffz: (id) => `https://cdn.frankerfacez.com/emote/${id}/1`,
    stv: (id) => `https://cdn.7tv.app/emote/${id}/1x.webp`,
    tw: (id) => `https://static-cdn.jtvnw.net/emoticons/v2/${id}/default/dark/1.0`,
  };
  const EMOTE_OK = /^[\w-]{1,40}$/;
  // ◐: the bars behind the messages, a step darker each press (and back to none after black)
  const BAR_STEPS = [0, 30, 55, 80, 100];
  const nextBars = (cur) => BAR_STEPS.find((x) => x > cur) ?? BAR_STEPS[0];
  const barsName = (bg) => "Bars behind the chat: " + (bg === 0 ? "none" : bg <= 30 ? "light" : bg <= 55 ? "medium" : bg < 100 ? "dark" : "black");
  const chat = { port: null, login: "", emotes: new Map(), box: null, pending: [], history: [], raf: 0, ws: null, state: "", why: "", got: 0, fallT: 0, statusT: 0 };
  // a small line at the top of the chat while it connects (and if it can't)
  const chatStatus = (text, sticky = false) => {
    const box = chatBox(); if (!box) return;
    let s = chat.lines.querySelector(".cstat");
    if (!text) { if (s) s.remove(); return; }
    if (!s) { s = el("div", "cstat"); chat.lines.prepend(s); }
    s.textContent = text; clearTimeout(chat.statusT);
    if (!sticky) chat.statusT = setTimeout(() => { if (s.isConnected) s.remove(); }, 4000);
  };
  const setChatState = (st, why = "") => {
    chat.state = st; chat.why = why;
    const pc = panelChat(), ps = pc && pc.querySelector(".cstat"); if (ps) { ps.textContent = chatStateText(); ps.hidden = !ps.textContent; }
    if (st === "connecting") chatStatus("Connecting to chat…", true);
    else if (st === "live") chatStatus(chat.got ? "" : "Connected to chat — waiting for messages");
    else if (st === "error") { chatStatus(`Chat couldn’t connect${why ? ` (${why})` : ""}`, true); logErr("twitch chat", new Error(why || st)); }
  };
  // Plan B: if the background can't reach the chat, this page reads it itself (same anonymous, read-only connection)
  const chatDirect = (login) => {
    if (chat.ws || !ui) return;
    let ws; try { ws = new WebSocket(SW.TWITCH_CHAT_WS); } catch (e) { setChatState("error", String((e && e.message) || e).slice(0, 120)); return; }
    chat.ws = ws; chat.direct = true; setChatState("connecting");
    if (chat.port) try { chat.port.postMessage({ quiet: true }); } catch {}
    ws.onopen = () => { ws.send("CAP REQ :twitch.tv/tags twitch.tv/commands"); ws.send("PASS SCHMOOPIIE"); ws.send("NICK justinfan" + (10000 + Math.floor(Math.random() * 80000))); ws.send("JOIN #" + login); };
    ws.onmessage = (e) => {
      const list = [];
      for (const line of String(e.data).split("\r\n")) {
        if (!line) continue;
        if (line.startsWith("PING")) { try { ws.send("PONG :tmi.twitch.tv"); } catch {} continue; }
        const p = SW.parseIrcLine(line); if (!p) continue;
        if (p.cmd === "JOIN") setChatState("live");
        else if (p.cmd === "ROOMSTATE" && /^\d{1,20}$/.test(p.tags["room-id"] || "")) { setChatState("live"); if (chat.port) try { chat.port.postMessage({ room: p.tags["room-id"] }); } catch {} }
        else if (p.cmd === "PRIVMSG") list.push(SW.chatMsg(p));
        else if (p.cmd === "CLEARMSG") list.push({ del: String(p.tags["target-msg-id"] || "") });
        else if (p.cmd === "CLEARCHAT") list.push({ clearUser: p.text.toLowerCase() });
      }
      if (list.length) onChat({ t: "msgs", list });
    };
    ws.onerror = () => setChatState("error", "this page couldn’t reach Twitch’s chat either");
    ws.onclose = () => { if (chat.ws === ws) chat.ws = null; };
  };
  const NAME_COLORS = ["#ff7a7a", "#ffb36b", "#ffe07a", "#8ee88e", "#6fd6ff", "#9ea7ff", "#d69bff", "#ff8fd1", "#7ff0d0", "#c4e17f"];
  const nameColor = (m) => {
    let c = m.color;
    if (!c) { let h = 0; for (const ch of m.user || m.name) h = (h * 31 + ch.charCodeAt(0)) >>> 0; return NAME_COLORS[h % NAME_COLORS.length]; }
    // too dark to read on video: lift it
    const n = parseInt(c.slice(1), 16), r = n >> 16, g = (n >> 8) & 255, b = n & 255, lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    if (lum < 140) { const t = (140 - lum) / (255 - lum), up = (x) => Math.round(x + (255 - x) * t); c = `rgb(${up(r)},${up(g)},${up(b)})`; } // mix in white until it reads well
    return c;
  };
  const emoteImg = (kind, id, name) => {
    if (!EMOTE_OK.test(id) || !EMOTE_URL[kind]) return document.createTextNode(name);
    const i = el("img", "emo"); i.alt = name; i.title = name; i.decoding = "async"; // (not lazy: in a box that only shows its last lines, lazy pictures arrived late and shifted the text)
    i.addEventListener("load", () => i.classList.add("ok"), { once: true });
    i.addEventListener("error", () => i.replaceWith(el("span", "emoalt", name))); // a picture that doesn't load: its name
    const url = EMOTE_URL[kind](id); i.src = url;
    return i;
  };
  // the message's text, with Twitch's own emotes (by position) and the others (by word) as pictures
  const chatText = (m) => {
    const cps = Array.from(m.text), marks = new Map();
    for (const part of (m.emotes || "").split("/")) {
      const [id, ranges] = part.split(":");
      if (!id || !ranges || !EMOTE_OK.test(id)) continue;
      for (const r of ranges.split(",")) { const [a, b] = r.split("-").map(Number); if (Number.isInteger(a) && Number.isInteger(b) && b >= a && b < cps.length) marks.set(a, [b, id]); }
    }
    const out = []; let word = "";
    const pushWord = () => {
      if (!word) return;
      for (const piece of word.split(/(\s+)/)) {
        const e = piece && chat.emotes.get(piece);
        if (e) out.push(emoteImg(e[0], e[1], piece)); else if (piece) out.push(document.createTextNode(piece));
      }
      word = "";
    };
    for (let i = 0; i < cps.length; i++) {
      const mk = marks.get(i);
      if (mk) { pushWord(); out.push(emoteImg("tw", mk[1], cps.slice(i, mk[0] + 1).join(""))); i = mk[0]; continue; }
      word += cps[i];
    }
    pushWord();
    return out;
  };
  // The chat over the video. While YTV's UI is up it shows a slim handle: drag it anywhere, pull its corner to resize,
  // ⤢ puts it back in its corner, ☰ moves it into the list panel. Only one chat shows at a time.
  // where this streamer's chat goes (and its own text size / bars): each stream looks different
  const myBox = () => (chat.login && cfg.tv.twitch.chat.boxes[chat.login]) || {};
  const placedBox = () => { const b = myBox(); return "x" in b ? b : cfg.tv.twitch.chat.box; };
  const setMyBox = (patch) => {
    const c = cfg.tv.twitch.chat;
    if (!chat.login) { if ("x" in patch) c.box = patch.x === null ? null : patch; return; }
    const b = { ...(c.boxes[chat.login] || {}), ...patch };
    for (const k of Object.keys(patch)) if (patch[k] === null) delete b[k];
    c.boxes = { ...c.boxes, [chat.login]: b };
  };
  const chatBox = () => {
    if (!ui) return null;
    if (!chat.login) { if (chat.box) { chat.box.remove(); chat.box = null; } return null; } // no chat running: nothing on screen
    if (!chat.box || !chat.box.isConnected) {
      chat.box = el("div", "twchatov"); chat.box.setAttribute("aria-live", "off");
      chat.lines = el("div", "lines");
      const bar = el("div", "chdl"), grip = el("div", "chgrip");
      const size = (d) => { const cur = myBox().size || cfg.tv.twitch.chat.size; setMyBox({ size: Math.max(6, Math.min(120, cur + d)) }); chatBox(); writeCfg(); };
      const bgNext = () => { const bg = nextBars(myBox().bg ?? cfg.tv.twitch.chat.bg); setMyBox({ bg }); chatBox(); writeCfg(); toast(barsName(bg)); };
      const txt = (t, title, fn) => btn(t, title, fn, "chb chbt");
      bar.append(el("span", "chdt", "Chat"), txt("A−", "Smaller text (for this streamer)", () => size(-1)), txt("A+", "Bigger text (for this streamer)", () => size(+1)), txt("◐", "Bars behind the messages: none / light / medium / dark (for this streamer)", bgNext));
      chat.box.append(bar, chat.lines, grip);
      chatDrag(bar, "move"); chatDrag(grip, "size");
      chat.box.hidden = true; // (filled below as it shows)
      ui.root.append(chat.box);
    }
    const c = cfg.tv.twitch.chat, b = placedBox(), mine = myBox(), s = chat.box.style;
    chat.box.classList.toggle("right", c.side === "right" && !b);
    chat.box.classList.toggle("placed", !!b);
    if (b) { s.left = b.x * 100 + "%"; s.top = b.y * 100 + "%"; s.width = b.w * 100 + "%"; s.height = b.h * 100 + "%"; s.bottom = "auto"; s.right = "auto"; s.maxHeight = "none"; }
    else for (const k of ["left", "top", "width", "height", "bottom", "right", "maxHeight"]) s[k] = "";
    s.setProperty("--cfs", (mine.size || c.size) + "px"); s.setProperty("--cbg", ((mine.bg ?? c.bg) / 100).toFixed(2));
    const hide = !c.show || (state.panel === "comments" && ui.root.classList.contains("on-twitch")); // the panel's chat is open: just that one
    if (chat.box.hidden && !hide) { // shown (again, or moved here from the panel): what was said so far, not an empty box
      chat.lines.replaceChildren(...[...chat.lines.children].filter((n) => n.classList.contains("cstat")));
      if (chat.history.length) applyBatch(chat.lines, chat.history.slice(-60), b ? 0 : Number(c.life) || 0, b ? 120 : Number(c.max) || 14);
    }
    const appear = chat.box.hidden && !hide;
    chat.box.hidden = hide;
    if (appear) chatFade(chat.box, true);
    return chat.box;
  };
  const chatDrag = (handle, mode) => handle.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || e.target.closest("button")) return;
    e.preventDefault();
    const box = chat.box, r = box.getBoundingClientRect(), W = window.innerWidth, H = window.innerHeight, x0 = e.clientX, y0 = e.clientY;
    box.classList.add("placed", "dragging");
    const at = (ev) => {
      const dx = ev.clientX - x0, dy = ev.clientY - y0;
      const nb = mode === "move" ? { x: (r.left + dx) / W, y: (r.top + dy) / H, w: r.width / W, h: Math.max(r.height, 220) / H } : { x: r.left / W, y: r.top / H, w: Math.max(160, r.width + dx) / W, h: Math.max(90, r.height + dy) / H };
      nb.x = Math.min(0.95, Math.max(0, nb.x)); nb.y = Math.min(0.95, Math.max(0, nb.y)); nb.w = Math.min(1, nb.w); nb.h = Math.min(1, nb.h);
      return nb;
    };
    // a see-through sheet over everything while dragging, so the stream's player can't swallow the movement
    const shield = el("div", "dragshield"); shield.style.cursor = mode === "move" ? "grabbing" : "nwse-resize"; ui.root.append(shield);
    let last = e;
    const move = (ev) => { last = ev; setMyBox(at(ev)); chatBox(); };
    const up = () => { window.removeEventListener("pointermove", move, true); window.removeEventListener("pointerup", up, true); window.removeEventListener("blur", up); shield.remove();
      box.classList.remove("dragging"); setMyBox(at(last)); chatBox(); writeCfg(); };
    window.addEventListener("pointermove", move, true); window.addEventListener("pointerup", up, true); window.addEventListener("blur", up);
  });
  const chatLine = (m, life) => {
    const line = el("div", "cm" + (m.me ? " me" : ""));
    line.dataset.mid = m.id; line.dataset.user = (m.user || "").toLowerCase();
    const nm = el("b", null, m.name || m.user); nm.style.color = nameColor(m);
    const tx = el("span", "ct"); tx.append(...chatText(m));
    line.append(nm, tx);
    if (life) { line.style.setProperty("--life", life + "s"); line.addEventListener("animationend", (e) => { if (e.animationName === "cmout") line.remove(); }); }
    return line;
  };
  // the chat in the list panel (O): the same messages, kept longer, scrolling along unless you scrolled up to read
  const PANEL_MAX = 150;
  const panelChat = () => (ui && state.panel === "comments" ? ui.pbody.querySelector(".twchatp") : null);
  // Put a batch of messages into a chat (deletions first), then trim it once: cheap even when chat flies by.
  // A big batch shows without the slide-in, and only its last part (the rest would be gone the same frame).
  const applyBatch = (box, list, life, max) => {
    const add = [];
    for (const m of list) {
      if (m.del) { const i = add.findIndex((x) => x.id === m.del); if (i >= 0) add.splice(i, 1); else for (const n of box.children) if (n.dataset.mid === m.del) { n.remove(); break; } continue; }
      if (m.clearUser) { for (let i = add.length - 1; i >= 0; i--) if ((add[i].user || "").toLowerCase() === m.clearUser) add.splice(i, 1); for (const n of [...box.children]) if (n.dataset.user === m.clearUser) n.remove(); continue; }
      if (m.text) add.push(m);
    }
    if (!add.length) return;
    const frag = document.createDocumentFragment(), still = add.length > 12, made = [];
    for (const m of add.slice(-max)) { const l = chatLine(m, life); if (still) l.classList.add("still"); frag.append(l); made.push(l); }
    const slide = !still && motionOn() && !ecoOn() && box.classList.contains("lines") && !box.closest("[hidden]");
    box.append(frag);
    if (slide) { // (one measurement for the whole batch; "add" lets quick messages stack into one smooth move)
      const gap = parseFloat(getComputedStyle(box).rowGap) || 0; let dy = 0;
      for (const l of made) dy += l.offsetHeight + gap;
      const kids = box.children, n = kids.length - made.length;
      if (dy > 0 && dy < 600) for (let k = Math.max(0, n - 30); k < n; k++) kids[k].animate([{ transform: `translateY(${dy}px)` }, { transform: "translateY(0)" }], { duration: 170, easing: "cubic-bezier(.2,.8,.2,1)", composite: "add" });
    }
    let extra = box.childElementCount - max - (box.querySelector(":scope > .cstat") ? 1 : 0);
    while (extra-- > 0) { const f = box.firstElementChild; if (!f) break; if (f.classList.contains("cstat")) { const n2 = f.nextElementSibling; if (!n2) break; n2.remove(); } else f.remove(); }
  };
  const drawChat = () => {
    chat.raf = 0;
    if (!chat.login || !ui) { chat.pending = []; return; } // the chat was closed meanwhile: nothing comes back
    const list = chat.pending.splice(0), c = cfg.tv.twitch.chat;
    for (const m of list) { if (m.text) chat.history.push(m); else if (m.del) chat.history = chat.history.filter((x) => x.id !== m.del); else if (m.clearUser) chat.history = chat.history.filter((x) => (x.user || "").toLowerCase() !== m.clearUser); }
    if (chat.history.length > PANEL_MAX) chat.history.splice(0, chat.history.length - PANEL_MAX);
    const box = chatBox();
    // moved somewhere of its own (a pop-out): it keeps the messages, as many as fit; in its corner they fade as set
    const placed = !!placedBox(), max = placed ? 120 : Number(c.max) || 14, life = placed ? 0 : Number(c.life) || 0;
    if (box && c.show) applyBatch(chat.lines, list, life, max);
    const pc = panelChat();
    if (pc) {
      const atEnd = ui.pbody.scrollHeight - ui.pbody.scrollTop - ui.pbody.clientHeight < 40;
      applyBatch(pc, list, 0, PANEL_MAX);
      if (atEnd) ui.pbody.scrollTop = ui.pbody.scrollHeight;
    }
  };
  const chatStateText = () => chat.state === "error" ? `Chat couldn’t connect${chat.why ? ` (${chat.why})` : ""}` : chat.state === "live" || chat.got ? "" : "Connecting to chat…";
  const panelChatLook = () => { const pc = ui && ui.pbody.querySelector(".twchatp"), c = cfg.tv.twitch.chat; if (pc) { pc.style.setProperty("--cfs", c.panelSize + "px"); pc.style.setProperty("--cbg", (c.panelBg / 100).toFixed(2)); } };
  const renderTwitchChatPanel = (v) => {
    startChat(v); // (a different stream: its own chat, from the start)
    const box = el("div", "twchatp"), c = cfg.tv.twitch.chat;
    const ctl = el("div", "chctl"), txt = (t, title, fn) => btn(t, title, fn, "chb chbt");
    const set = async (patch) => { Object.assign(cfg.tv.twitch.chat, patch); panelChatLook(); await writeCfg(); };
    ctl.append(txt("A−", "Smaller text", () => set({ panelSize: Math.max(6, c.panelSize - 1) })), txt("A+", "Bigger text", () => set({ panelSize: Math.min(120, c.panelSize + 1) })),
      txt("◐", "Bars behind the messages: none / light / medium / dark / black", () => { const bg = nextBars(c.panelBg); set({ panelBg: bg }); toast(barsName(bg)); }));
    box.append(ctl);
    const st = el("div", "cstat", chatStateText()); st.hidden = !st.textContent;
    box.append(st);
    for (const m of chat.history) box.append(chatLine(m, 0));
    ui.pbody.replaceChildren(box);
    panelChatLook();
    ui.pbody.scrollTop = ui.pbody.scrollHeight;
  };
  const onChat = (msg) => {
    if (!msg || typeof msg !== "object" || !ui) return;
    if (msg.t === "state" && typeof msg.s === "string") {
      if (chat.direct) return; // the page has its own connection now
      setChatState(msg.s, typeof msg.why === "string" ? msg.why.slice(0, 160) : "");
      if (msg.s === "error" || msg.s === "closed") { clearTimeout(chat.fallT); chat.fallT = setTimeout(() => { if (chat.state !== "live" && chat.login) chatDirect(chat.login); }, msg.s === "error" ? 300 : 2500); }
      return;
    }
    if (msg.t === "emotes" && msg.map && typeof msg.map === "object") {
      chat.emotes = new Map(Object.entries(msg.map).filter(([k, v]) => k.length <= 60 && Array.isArray(v) && EMOTE_URL[v[0]] && EMOTE_OK.test(v[1])));
    } else if (msg.t === "msgs" && Array.isArray(msg.list) && chat.login) {
      if (msg.recent) msg.list = recentOfThisStream(msg.list);
      for (const m of msg.list) if (m && typeof m === "object") chat.pending.push({ id: String(m.id || ""), user: String(m.user || ""), name: String(m.name || ""), color: String(m.color || ""),
        emotes: String(m.emotes || ""), text: String(m.text || ""), me: !!m.me, ts: Number(m.ts) || 0, del: m.del ? String(m.del) : "", clearUser: m.clearUser ? String(m.clearUser) : "" });
      if (chat.pending.length > 300) chat.pending.splice(0, chat.pending.length - 300);
      if (!chat.got && msg.list.length) { chat.got = msg.list.length; chatStatus(""); const pc = panelChat(), ps = pc && pc.querySelector(".cstat"); if (ps) ps.hidden = true; } else chat.got += msg.list.length;
      if (!chat.raf) chat.raf = requestAnimationFrame(drawChat);
    }
  };
  // What was said before you tuned in: only this stream's. Going back from the newest, it stops at a long quiet spell
  // (the streamer was offline) or well before this stream started. A short drop (the streamer's connection went and came
  // back, which starts a new stream on Twitch) keeps its chat: people keep talking through it, so there's no long gap.
  const recentOfThisStream = (list) => {
    const v = current(), since = v && v.tw && Number(v.since) || 0, out = []; let last = 0;
    for (let i = list.length - 1; i >= 0; i--) {
      const m = list[i], ts = m && Number(m.ts) || 0;
      if (ts) {
        if (since) { // in this stream: all of it. Before it: the last minutes, or further back while the chat ran on without a
          // break (a drop and a restart, which Twitch counts as a new stream), but not past a quiet spell
          if (ts < since - 10 * 60000 && !(last && last - ts <= 5 * 60000 && ts >= since - 3 * 3600000)) break;
        } else if (last ? last - ts > 20 * 60000 : Date.now() - ts > 30 * 60000) break; // (start unknown: up to a long quiet spell)
        last = ts;
      }
      out.push(m);
    }
    return out.reverse();
  };
  // The stream ended: its chat clears (once it's still off a couple of minutes later, so a short drop doesn't wipe it)
  const chatEnded = () => {
    chat.history = []; chat.pending = [];
    if (chat.lines) chat.lines.replaceChildren(...[...chat.lines.children].filter((n) => n.classList.contains("cstat")));
    const pc = panelChat(); if (pc) for (const n of [...pc.querySelectorAll(".cm")]) n.remove();
    chatStatus("The stream ended", true);
  };
  const stopChat = () => {
    if (chat.port) { try { chat.port.disconnect(); } catch {} }
    if (chat.ws) { const w = chat.ws; chat.ws = null; w.onclose = null; try { w.close(); } catch {} }
    clearTimeout(chat.fallT); clearTimeout(chat.statusT); cancelAnimationFrame(chat.raf); chat.raf = 0;
    chat.port = null; chat.login = ""; chat.pending = []; chat.history = []; chat.emotes = new Map(); chat.direct = false; chat.got = 0; chat.state = "";
    if (chat.box) { chat.box.remove(); chat.box = null; }
  };
  const startChat = (v) => {
    if (!ui || !v || !v.tw || v.off) return; // (always connected while a stream is on, so the panel's chat has what was said)
    if (chat.port && chat.login === v.login) { chatBox(); return; }
    stopChat();
    chat.login = v.login;
    chatBox(); setChatState("connecting");
    try { chat.port = chrome.runtime.connect({ name: "ytv-twchat" }); } catch { chatDirect(v.login); return; }
    // no word from the background within 6 s: read the chat from this page instead
    chat.fallT = setTimeout(() => { if (chat.state !== "live" && !chat.got && chat.login === v.login) chatDirect(v.login); }, 6000);
    chat.port.onMessage.addListener((m) => { if (chat.direct && m && m.t === "msgs") return; onChat(m); }); // once the page reads the chat itself, only emotes come this way
    const port = chat.port;
    port.onDisconnect.addListener(() => { // the browser restarted YTV's background part: connect again (or read the chat from here)
      if (chat.port !== port) return; chat.port = null;
      if (!chat.login || chat.ws) return;
      const who = chat.login, v2 = current();
      setTimeout(() => { if (ui && chat.login === who && !chat.port && !chat.ws) { if (v2 && v2.tw && v2.login === who) { const keep = chat.history; chat.login = ""; startChat(v2); chat.history = keep; } else chatDirect(who); } }, 1000);
    });
    const c = cfg.tv.twitch.chat;
    chat.port.postMessage({ join: v.login, want: { bttv: c.bttv, ffz: c.ffz, stv: c.stv, recent: c.recent } });
    chatBox();
  };
  const chatWanted = () => !!(cfg && (cfg.tv.twitch.chat.show || state.panel === "comments"));
  // O: a video's comments in the list panel; on a stream, its chat where you keep it (over the video, or in the list panel)
  const commentsOrChat = () => {
    const v = current();
    if (v && v.tw && ui.root.classList.contains("on-twitch") && cfg.tv.twitch.chat.where === "video") return toggleChat();
    togglePanel("comments");
  };
  // Shift+O on a stream: move the chat to the other place (and O toggles it there from then on)
  const moveChat = async () => {
    const c = cfg.tv.twitch.chat, v = current(); if (!v || !v.tw) return;
    c.where = c.where === "video" ? "panel" : "video";
    if (c.where === "panel") { c.show = false; if (state.panel !== "comments") togglePanel("comments"); chatBox(); }
    else { c.show = true; if (state.panel === "comments") showPanel(""); startChat(v); chatBox(); }
    toast(c.where === "video" ? "Chat over the video (O shows and hides it)" : "Chat in the list panel (O shows and hides it)");
    await writeCfg();
  };
  // the chat over the video comes and goes with a short fade and lift (no message: you see it happen)
  const chatFade = (box, show, done) => {
    for (const a of box.getAnimations()) if (a.id === "chatfade") a.cancel();
    if (!motionOn()) { if (done) done(); return; }
    const a = box.animate(show ? [{ opacity: 0, transform: "translateY(10px)" }, { opacity: 1, transform: "none" }] : [{ opacity: 1, transform: "none" }, { opacity: 0, transform: "translateY(10px)" }],
      { duration: show ? 180 : 140, easing: show ? "cubic-bezier(.2,.8,.2,1)" : "cubic-bezier(.4,0,1,1)", fill: show ? "none" : "forwards" });
    a.id = "chatfade"; if (done) a.onfinish = done;
  };
  const toggleChat = async () => {
    const c = cfg.tv.twitch.chat; c.show = !c.show;
    const v = current();
    if (c.show) { const b0 = chat.box && chat.box.isConnected && !chat.box.hidden ? chat.box : null; startChat(v); chatBox(); if (b0 && b0 === chat.box) chatFade(b0, true); }
    else {
      const off = () => { if (cfg.tv.twitch.chat.show) return; if (state.panel !== "comments") stopChat(); chatBox(); };
      if (chat.box && !chat.box.hidden) chatFade(chat.box, false, off); else off();
    }
    await writeCfg();
  };
  // ---------------------------------------------------------------- tuning
  let pendingFirst = null; // { v, t, similar }: a video from the normal page that TV should start with
  let pendingLineup = null; // { id, items }: the list you were looking at in a channel's tab, played as you saw it
  const similarForFirst = async (v) => { // only this creator's videos, then Back returns to the channel
    if (!ui || !current() || current().id !== v.id) return;
    await exploreCreator();
  };
  const tune = async (i) => {
    let carry = state.carryNx; state.carryNx = null; // (your lined-up videos coming along: only for this switch)
    const leaving0 = currentCol();
    if (!carry && leaving0 && !leaving0.twitch && state.queue.length && current() && !current().tw) { const k = takeNx(""); if (k.length) carry = k; } // (switching channel: what you lined up comes with you)
    const cols = chans();
    if (!cols.length) return;
    const leaving = currentCol();
    const nextIdx = ((i % cols.length) + cols.length) % cols.length;
    if (leaving && leaving.id === cols[nextIdx].id && state.queue.length) { showNow(); return; } // already on this channel
    const col = cols[nextIdx];
    if (col.feed && !feedStore.length && !pendingFirst && !(leaving && leaving.feed)) { // nothing in your Feed yet: show where to find videos instead
      toast(`Your ${col.name} is empty — swipe videos to the right in any channel to add them`);
      if (leaving && !isListTab(state.panel)) showPanel("src:" + leaving.id);
      else if (!leaving) { const first = cols.find((c) => !c.feed); if (first) return tune(cols.indexOf(first)); }
      return;
    }
    if (leaving && leaving.feed) syncFeed();
    if (leaving && leaving.twitch) { delete state.mem[leaving.id]; browse.delete(leaving.id); } // who's live changes: Twitch is always looked up fresh
    else if (leaving && state.queue.length) { state.mem[leaving.id] = snapshot(); browse.delete(leaving.id); } // its tab shows the list you left
    if (bootNx && !col.twitch && !col.feed) { const b = bootNx; bootNx = null; const have = new Set((carry || []).map((x) => x.id)); carry = [...(carry || []), ...b.items.filter((x) => !have.has(x.id))]; } // (after a restart: what you'd lined up, on the first YouTube channel)
    let moved = carry; // (what leaves the channel you're leaving, whichever way it goes)
    if (col.twitch) { if (carry && carry.length) park(carry); carry = null; if (bootNx) { park(bootNx.items); bootNx = null; } } // (to a stream: it waits in Home)
    else if (state.park && state.park.length) { const P = state.park.filter((x) => !played.has(x.id)); state.park = []; const have = new Set((carry || []).map((x) => x.id)); carry = [...(carry || []), ...P.filter((x) => !have.has(x.id))]; } // (back on YouTube: up next)
    if (moved && moved.length && leaving && state.mem[leaving.id]) { const ids = new Set(moved.map((x) => x.id)), mm = state.mem[leaving.id]; mm.queue = mm.queue.filter((x, i) => i <= mm.pos || !ids.has(x.id)); }
    const follow = isListTab(state.panel) && (state.panel === playingTab() || state.panel === "src:" + col.id);
    let feedT = 0;
    if (col.feed) { // your Feed may have changed since: always start from it (where you were, if it's the same video)
      const fm = state.mem[FEED_ID];
      if (fm && fm.queue[fm.pos] && feedStore[0] && fm.queue[fm.pos].id === feedStore[0].id && Date.now() - fm.at < MEM_MS) feedT = fm.t || 0;
      delete state.mem[FEED_ID];
    }
    state.colId = col.id;
    clearUndo();
    if (follow) state.panel = "src:" + col.id;
    if (pendingFirst) { // a video of its own first: the rest of the list you left there (with what you put up next yourself) carries on after it
      const m0 = state.mem[col.id];
      if (m0 && !col.twitch && !col.feed && Date.now() - m0.at < MEM_MS && m0.queue.length > m0.pos && !(pendingLineup && pendingLineup.id === col.id)) pendingLineup = { id: col.id, items: m0.queue.slice(m0.pos) };
      // the video you were watching on this channel stays in its list, right after the one you picked (if you'd watched
      // it, it's there to pick again but doesn't play by itself)
      const w0 = m0 && m0.queue[m0.pos];
      if (w0 && !w0.tw && !col.twitch && w0.id !== pendingFirst.v.id) {
        w0.keep = 1;
        if (pendingLineup && pendingLineup.id === col.id) { const L = pendingLineup.items.filter((x) => x.id !== w0.id && x.id !== pendingFirst.v.id); pendingLineup.items = [w0, ...L]; }
      }
      delete state.mem[col.id];
    }
    const m = state.mem[col.id];
    if (m && !(Date.now() - m.at < MEM_MS) && !col.twitch) { // left too long ago: a fresh list, but what you lined up there stays
      const mine = m.queue.filter((x, k) => k > m.pos && mineOf(x)), ids = new Set((carry || []).map((x) => x.id));
      if (mine.length) carry = [...(carry || []), ...mine.filter((x) => !ids.has(x.id))];
      delete state.mem[col.id];
    }
    liveAt = m && Date.now() - m.at < MEM_MS ? m.at : Date.now();
    if (m && Date.now() - m.at < MEM_MS && m.queue.length) { // flip back: same video, same moment
      ++state.tuneToken;
      lsSet("hush:tv:last", col.id);
      state.queue = m.queue; state.pos = m.pos; state.history = m.history || []; state.stay = m.stay; state.base = m.base; state.from = m.from || null;
      putNx(carry);
      ui.root.classList.remove("show-msg", "show-start");
      playCurrent(m.t || (current() && !current().tw ? resumeOf(current().id) : 0));
      return;
    }
    lsSet("hush:tv:last", col.id);
    const token = ++state.tuneToken;
    const live = () => ui && state.tuneToken === token;
    ui.root.classList.remove("show-msg", "show-start");
    const keeping = !!(pendingFirst && pendingFirst.keep);
    ui.curtain.style.display = keeping ? "none" : "";
    if (onWatchTv() && !keeping) cmd({ cmd: "pause" });
    ui.tTitle.textContent = `${col.num}  ${col.name}`;
    state.stay = null; state.base = null; state.from = null;
    ui.tSub.textContent = "Tuning in…";
    showNow();
    let started = false;
    const start = (items, asSeen = false) => {
      if (!live() || started) return;
      let pf = pendingFirst;
      if (pf && col.twitch && !pf.v.tw) { pf = null; pendingFirst = null; } // a YouTube video never goes into the Twitch list
      if (!pf && !items.length) return;
      started = true;
      if (pf && col.twitch) { // Twitch: the list stays as it is; you're just on the one you picked
        pendingFirst = null;
        state.queue = items.some((x) => x.id === pf.v.id) ? items : [pf.v, ...items];
        state.pos = Math.max(0, state.queue.findIndex((x) => x.id === pf.v.id));
      } else if (pf) { // the video you were watching goes first, then this channel carries on
        pendingFirst = null;
        const rest = items.filter((x) => x.id !== pf.v.id);
        state.queue = [pf.v, ...(col.shuffle && !asSeen ? shuffled(rest) : rest)]; state.pos = 0;
      } else {
        state.queue = col.shuffle && !asSeen ? shuffled([...items]) : items;
        let p0 = filterFor(col) ? items.findIndex((v) => !played.has(v.id) && passFilter(v)) : -1; // the first one that gets through your filters
        if (p0 < 0) p0 = items.findIndex((v) => !played.has(v.id));
        state.pos = col.feed || col.twitch ? 0 : Math.max(0, p0);
      }
      state.history = [];
      state.lastEvt = "";
      if (!col.twitch) putNx(carry);
      playCurrent(pf ? pf.t : feedT || (current() && !current().tw ? resumeOf(current().id) : 0), !!(pf && pf.keep));
      if (pf && pf.similar) similarForFirst(pf.v);
    };
    // a list you've already seen in the channel's tab plays exactly as you saw it: nothing is loaded again or reshuffled
    const seenList = (pendingLineup && pendingLineup.id === col.id && pendingLineup.items) || (!col.feed && browse.get(col.id) && browse.get(col.id).items.length ? browse.get(col.id).items.slice() : null);
    pendingLineup = null;
    if (seenList && seenList.length) { browse.delete(col.id); return start(seenList, true); }
    const items = await buildLineup(col, (what) => live() && (ui.tSub.textContent = `Tuning in… ${what}`), start);
    if (!live()) return;
    if (!items.length && pendingFirst) return start([]);
    if (!items.length) {
      ui.curtain.style.display = "none";
      const filtered = col.skipSeen || col.maxAge !== "any";
      message(`Nothing on “${col.name}” right now`, filtered && (sourcesOf(col).length || col.homeFeed)
        ? `Nothing left after your filters (${[col.maxAge !== "any" && "only recent videos", col.skipSeen && "skip videos you’ve seen"].filter(Boolean).join(", ")}). Loosen them for this channel in YTV settings, or add more topics.`
        : col.homeFeed ? "YouTube didn’t return any home recommendations. Make sure you’re signed in, or try again in a moment." : sourcesOf(col).length
        ? "YouTube returned no videos for these topics or creators. Try another spelling, or add more topics in YTV settings."
        : "Add topics or creators to this channel in YTV settings.");
      return;
    }
    if (!started) return start(items);
    if (state.stay || col.feed) return; // already on a topic path (or your own Feed): leave that list alone
    // the rest of the lineup arrived: it joins the end, and what you already see never moves
    // (the first source started it alone; from a few further down the whole mix takes over, so it isn't one creator in a row)
    const keepTo = Math.min(state.queue.length, state.pos + 4);
    const head = state.queue.slice(0, keepTo), later = state.queue.slice(keepTo);
    const pinned = later.map((x, k) => [k, x]).filter(([, x]) => x.nx || x.bk || x.f || x.rel || x.keep);
    const fixed = new Set([...head, ...pinned.map(([, x]) => x)].map((v) => v.id));
    const pool = [...items, ...later].filter((v, i, a) => !fixed.has(v.id) && !played.has(v.id) && a.findIndex((y) => y.id === v.id) === i);
    if (!pool.length) return;
    const rest = tidy(col, pool, head);
    for (const [k, x] of pinned) rest.splice(Math.min(k, rest.length), 0, x);
    const hist = idsOfHistory();
    state.queue = [...head, ...rest];
    fixHistory(hist);
    saveSession();
    refreshList();
  };
  // Channel up / down. An empty Feed is skipped.
  // , and . walk through the list's tabs (only looking); with Shift they switch channel and play it
  // , and . walk through the list's tabs (only looking); with Shift they go there and play its first video
  const stepTab = (d, play = false) => {
    if (gridOpen()) { // the ∨ menu is open: its tabs
      const ids = [...ui.ptabs.children].filter((b) => b._id && !b.classList.contains("add")).map((b) => b._id);
      if (ids.length < 2) return;
      const i = Math.max(0, ids.indexOf(grid.tab)), id = ids[(i + d + ids.length) % ids.length];
      selectGridTab(id);
      if (play) playFirstInGrid(id);
      return;
    }
    if (!state.panel || !isListTab(state.panel)) { showPanel(playingTab()); } // (closed: it opens, and goes to the next tab as well)
    const tabsNow = [...ui.ptabs.querySelectorAll(".tab:not(.add)")];
    if (tabsNow.length < 2) return;
    let i = tabsNow.findIndex((b) => b.getAttribute("aria-selected") === "true");
    if (i < 0) i = 0;
    const b = tabsNow[(i + d + tabsNow.length) % tabsNow.length];
    closeChanMenu(); b.click(); b.blur();
    b.scrollIntoView({ block: "nearest", inline: "nearest" });
    if (play) playFirstInTab(state.panel);
  };
  // the stream you watched last (Twitch's tab plays that one first, when it's live)
  const lastStreamId = () => { for (let i = ghist.list.length - 1; i >= 0; i--) { const v = ghist.list[i] && ghist.list[i].v; if (v && v.tw && !v.vod) return v.id; } const lp = lsGet(LAST_KEY, null); return lp && lp.v && lp.v.tw ? lp.v.id : ""; };
  const isTwitchTab = (tab) => tab === "src:" + TWITCH_ID;
  const playFirstInGrid = async (tab) => {
    for (let k = 0; k < 40; k++) { // (its list may still be loading)
      if (!gridOpen() || grid.tab !== tab) return;
      const all = [...ui.vgrid.querySelectorAll(".vgl > .vgt")], lastTw = isTwitchTab(tab) ? lastStreamId() : "";
      const t = (lastTw && all.find((x) => x._api && x._api.v.id === lastTw && !x._api.v.off)) || all.find((x) => !x.classList.contains("vdone") && x._api && !(x._api.v.off));
      if (t) { closeGrid(); t._api.open(); return; }
      await new Promise((r) => setTimeout(r, 100));
    }
  };
  const playFirstInTab = async (tab) => {
    for (let k = 0; k < 40; k++) { // its list may still be loading
      if (!ui || state.panel !== tab) return;
      const rows = [...ui.pbody.querySelectorAll(":scope > .lbox > .list > .sw:not(.gone)")], lastTw = isTwitchTab(tab) ? lastStreamId() : "";
      const w = (lastTw && rows.find((x) => x.dataset.id === lastTw && !x.classList.contains("twoff"))) || rows.find((x) => !x.querySelector(".item.done") && !x.classList.contains("twoff"));
      const api = w && rowApi.get(w);
      if (api) { api.open(); return; }
      await new Promise((r) => setTimeout(r, 100));
    }
  };

  // Full screen uses YouTube's own full-screen mode, so YouTube enters and leaves it cleanly (including
  // macOS Spaces swipes). The TV overlay moves into YouTube's full-screen view so it stays visible.
  const toggleFullscreen = () => {
    // on a Twitch stream the whole page goes full screen: the stream stays where it is (moving it would load it again,
    // with its sound levelling starting over)
    if (ui && ui.root.classList.contains("on-twitch")) {
      const html = document.documentElement;
      if (document.fullscreenElement) { html.removeAttribute("data-ytv-fs"); document.exitFullscreen().catch(() => {}); }
      else { html.setAttribute("data-ytv-fs", "1"); html.requestFullscreen().catch((err) => { html.removeAttribute("data-ytv-fs"); xlog("full screen refused: " + String(err && err.message || err).slice(0, 120)); }); } // (the mark tells YouTube's page, through YTV's bridge, to leave this full screen alone)
      return;
    }
    const b = document.querySelector("#movie_player .ytp-fullscreen-button");
    if (b) return b.click();
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    else document.documentElement.requestFullscreen().catch(() => {});
  };
  // After full screen changes or the tab comes back, YouTube's player can be left with a stale size, or the
  // browser can drop the video layer (black picture, sound still playing). Make YouTube re-measure, then redraw.
  let repairTimers = [];
  const repairPlayer = () => {
    repairTimers.forEach(clearTimeout);
    repairTimers = [0, 200, 700, 1500].map((ms) => setTimeout(() => {
      if (onWatchTv() && !document.fullscreenElement) { // the page can't scroll in TV: a leftover scroll offset shows black
        window.scrollTo(0, 0);
        if (document.scrollingElement) document.scrollingElement.scrollTop = 0;
      }
      window.dispatchEvent(new Event("resize"));
      if (ms >= 200) cmd({ cmd: "repaint" });
    }, ms));
  };
  const onFullscreenChange = () => {
    if (!document.fullscreenElement) document.documentElement.removeAttribute("data-ytv-fs"); // (left full screen, also with Esc)
    if (!ui) return;
    const fe = document.fullscreenElement;
    const target = fe && fe !== document.documentElement && fe.nodeType === 1 ? fe : document.documentElement;
    // keep the overlay inside the full-screen view (not while a Twitch stream is on and the page itself is full screen:
    // moving the overlay would load the stream again)
    if (ui.host.parentNode !== target && !(target === document.documentElement && ui.host.parentNode === document.documentElement)) target.appendChild(ui.host);
    if (menu && menu.parentNode !== target) target.appendChild(menu);
    repairPlayer();
    wake();
  };
  // back after a while (the lid was closed, another tab…): the player reports what it plays again, so YTV can follow it
  let hiddenAt = 0;
  // macOS shows the pointer again after a three-finger swipe (another desktop, Mission Control) and Chrome doesn't hide it
  // until it moves: switching between two invisible pointers makes Chrome set it again, so it really goes
  const curNudge = () => {
    if (!ui) return;
    for (const ms of [0, 120, 400, 900, 1600]) setTimeout(curFlip, ms);
  };
  for (const t of ["focus", "pageshow", "resize"]) window.addEventListener(t, curNudge);
  document.addEventListener("mouseover", (e) => { if (!e.relatedTarget) curNudge(); }, true); // (the pointer came back over the window)
  document.addEventListener("visibilitychange", () => { if (!document.hidden) curNudge(); });
  document.addEventListener("fullscreenchange", curNudge);
  const onVisible = () => {
    if (!ui) return;
    if (document.visibilityState === "hidden") { hiddenAt = Date.now(); return; }
    staleCheck(); // (the extension was updated while this page was open: say so, instead of half working)
    repairPlayer();
    if (hiddenAt && Date.now() - hiddenAt > 30000) { state.loadAt = 0; cmd({ cmd: "announce", q: cfg ? cfg.tv.videoQuality : "premium" }); showNow(); }
    hiddenAt = 0;
    autoRefresh();
  };

  // ---------------------------------------------------------------- keys
  // Keys come from your settings (YTV settings → Keyboard shortcuts), or can be turned off.
  // YouTube's own player keys (arrows, M, J/K/L, C, 0–9…) are never taken. Escape always closes / turns TV off.
  const keyOf = (action) => (cfg && cfg.tv.keys[action]) || "";
  const keyName = (action) => { const k = keyOf(action); return !k || !cfg.tv.keysOn ? "the button" : k.length === 1 ? k.toUpperCase() : k.replace("Page", "Page "); };
  const ACTIONS = {
    chUp: () => stepTab(+1), chDown: () => stepTab(-1), next: () => nextVideo(), prev: () => prevVideo(),
    list: () => toggleList(), info: () => togglePanel("info"), comments: () => commentsOrChat(), explore: () => exploreKey(),
    captions: () => { const v = current(); if (v && !v.tw) cmd({ cmd: "cc" }); }, back: () => backToMix(), toggle: () => closeTv(), autohide: () => cycleHide(), history: () => togglePanel("history"), grid: () => toggleGrid(), sorting: () => toggleSorting(), overview: () => showGuide(!ui.root.classList.contains("show-guide")), fullscreen: () => toggleFullscreen(), settings: () => (ui.setFrame.hidden ? openSettings("") : closeSettings()),
  };
  // E: on the Twitch tab (or with a stream on and no panel open) it finds streamers; anywhere else it explores YouTube
  const exploreKey = () => {
    const twTab = "src:" + TWITCH_ID, onStream = !!(current() && current().tw) && !state.panel;
    if (cfg.tv.twitch.enabled && (state.panel === twTab || onStream)) {
      if (state.panel !== twTab) { showPanel(twTab); return setTimeout(() => openTwSearch(), 0); } // (E on Twitch: find streamers; Shift+E: what's live in a game)
      return toggleTwSearch();
    }
    return ui.explore.hidden ? openExplore() : closeExplore();
  };
  const escape = () => {
    if (closeGrid()) return;
    if (clearPicks()) return;
    if (closeSettings() || closeFilter() || closeTwSearch()) return;
    if (ui.chmenu.classList.contains("on")) closeChanMenu();
    else if (!ui.pop.hidden) closePop();
    else if (!ui.explore.hidden) closeExplore();
    else if (ui.root.classList.contains("show-guide") && state.colId) showGuide(false);
    else if (state.panel) showPanel("");
    // (Esc never turns TV off: only YTV's own key, or the ✕, does)
  };
  const actionFor = (e) => {
    if (e.key === "Escape") return escape;
    if (e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey && /^[np]$/i.test(e.key)) return e.key.toLowerCase() === "n" ? () => nextVideo() : () => prevVideo();
    if (!cfg || !cfg.tv.keysOn) return null;
    const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    if (e.shiftKey && e.code === "KeyO" && ui.root.classList.contains("on-twitch")) return () => moveChat(); // Shift+O: the chat moves between the video and the list panel
    if (e.shiftKey && (e.code === "BracketLeft" || e.code === "BracketRight")) return () => historyStep(e.code === "BracketLeft" ? -1 : +1); // back / forward through everything you watched
    if (e.shiftKey) { // Shift + the tab keys: switch channel and play (Shift+, types "<", so look at the key itself too)
      const base = e.code === "Comma" ? "," : e.code === "Period" ? "." : e.code === "BracketLeft" ? "[" : e.code === "BracketRight" ? "]" : e.code && e.code.startsWith("Key") ? e.code.slice(3).toLowerCase() : e.code && e.code.startsWith("Digit") ? e.code.slice(5) : k;
      if (keyOf("explore") && base === keyOf("explore")) return () => { // Shift+E: search YouTube; on the Twitch tab, what’s live in a game
        const twTab = "src:" + TWITCH_ID;
        if (cfg.tv.twitch.enabled && (state.panel === twTab || (current() && current().tw && !state.panel))) { if (state.panel !== twTab) { showPanel(twTab); return setTimeout(() => openTwBrowse(), 0); } return toggleTwBrowse(); }
        return openSearch();
      }; // Shift+E: search YouTube for videos
      if (keyOf("chUp") && base === keyOf("chUp")) return () => stepTab(+1, true);
      if (keyOf("chDown") && base === keyOf("chDown")) return () => stepTab(-1, true);
    }
    for (const [action, fn] of Object.entries(ACTIONS)) if (keyOf(action) && keyOf(action) === k) return fn;
    return null;
  };
  // The on / off key (default Y) also works while TV is off: on a video page TV starts over the video that's playing.
  const openKey = (e) => {
    if (ui || !cfg || !cfg.enabled || !cfg.tv.keysOn || e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
    const t = e.composedPath()[0];
    if (t && (/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName || "") || t.isContentEditable)) return;
    const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    if (!keyOf("toggle") || keyOf("toggle") !== k) return;
    e.preventDefault(); e.stopImmediatePropagation();
    if (location.pathname === "/watch" && ID_RE.test(videoParam())) openVideoInTv(false); else openTv("last");
  };
  window.addEventListener("keydown", openKey, true);
  // a key pressed while Twitch's player had the focus, passed on by YTV's helper inside it
  state.forwardKey = (k) => {
    if (!ui) return;
    const fake = { key: k.key, code: k.code || "", shiftKey: !!k.shift, ctrlKey: !!k.ctrl, metaKey: !!k.meta, altKey: !!k.alt, repeat: false,
      composedPath: () => [document.body], preventDefault() {}, stopImmediatePropagation() {}, stopPropagation() {} };
    keyHandler(fake);
  };
  const keyHandler = (e) => { try { keyHandler0(e); } catch (err) { logErr("key", err); } };
  const keyHandler0 = (e) => {
    const t = e.composedPath()[0];
    if (!ui || (t && (/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName || "") || t.isContentEditable))) return;
    if (e.key === "Escape" && dragCancel) { e.preventDefault(); e.stopImmediatePropagation(); dragCancel(); return; } // (a drag going on: only it stops)
    if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && String(e.key).toLowerCase() === "z") { e.preventDefault(); e.stopImmediatePropagation(); undoLast(); return; }
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    // Shift + ↑/↓: a whole screen at a time (in the ∨ menu the selection jumps with it; in the list, it scrolls)
    if (e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
      const dir = e.key === "ArrowDown" ? 1 : -1;
      if (gridOpen()) { if (gridPage(dir)) { e.preventDefault(); e.stopImmediatePropagation(); } return; }
      if (ui && ui.pbody && ui.pbody.offsetParent !== null && ui.pbody.scrollHeight > ui.pbody.clientHeight) { e.preventDefault(); e.stopImmediatePropagation(); ui.pbody.scrollBy({ top: dir * ui.pbody.clientHeight * 0.85, behavior: motionOn() ? "smooth" : "auto" }); return; }
    }
    if (gridOpen() && !e.shiftKey && /^Arrow(Left|Right|Up|Down)$/.test(e.key)) { if (gridArrow(e.key)) { e.preventDefault(); e.stopImmediatePropagation(); } return; }
    if (gridOpen() && (e.key === "Delete" || e.key === "Backspace" || ((e.code === "KeyA" || e.code === "KeyD") && !e.repeat))) { if (gridKey(e.code === "KeyA" ? "add" : "rm", e.shiftKey)) { e.preventDefault(); e.stopImmediatePropagation(); } return; } // the grid is open: its tile, never a row behind it
    if ((e.key === "Delete" || e.key === "Backspace") && deleteHovered()) { e.preventDefault(); e.stopImmediatePropagation(); return; }
    if ((e.code === "KeyA" || e.code === "KeyD") && !e.repeat && swipeHovered(e.code === "KeyA" ? "add" : "rm", e.shiftKey)) { e.preventDefault(); e.stopImmediatePropagation(); return; } // A / D: swipe the hovered row
    const twFn = ui.root.classList.contains("on-twitch") && !e.shiftKey ? twKey(e) : null; // pause, mute and volume for a Twitch stream
    if (twFn && !(e.key === " " && t && t.closest && t.closest("button"))) { e.preventDefault(); e.stopImmediatePropagation(); poke(); twFn(); return; }
    const fn = actionFor(e);
    if (fn) { e.preventDefault(); e.stopImmediatePropagation(); poke(); fn(); echoKey(e); } // (no pulse for I and O)
  };

  // ---------------------------------------------------------------- player events (main-world.js)
  const adoptPlaying = (d) => {
    const i = state.queue.findIndex((x) => x.id === d.id);
    if (i >= 0) { if (i !== state.pos) state.history.push(state.pos); state.pos = i; }
    else {
      const x = { id: d.id, title: String(d.title || "").slice(0, 200), channel: String(d.author || "").slice(0, 100), creator: /^UC[\w-]{20,24}$/.test(d.channelId || "") ? "channel/" + d.channelId : "", len: "", age: "", progress: 0, watched: false };
      state.history.push(state.pos); state.queue.splice(state.pos + 1, 0, x); state.pos += 1;
    }
    state.loadAt = Date.now(); state.loadId = d.id; state.lastEvt = "playing";
    saveSession(); showNow(); refreshList();
  };
  document.addEventListener("ytv-evt", (e) => { try { onPlayerEvt(e); } catch (err) { logErr("player event", err); } });
  const onPlayerEvt = (e) => {
    if (!ui || !onWatchTv()) return;
    let d; try { d = JSON.parse(e.detail); } catch { return; }
    const v = current();
    // a stream is on: YouTube's own player (e.g. the page's video after a reload) stays paused and has no say
    if (ui.root.classList.contains("on-twitch") || (v && v.tw)) { if (d.evt === "playing" || d.evt === "time") cmd({ cmd: "pause" }); return; }
    // YouTube is playing something else than YTV thinks (after the computer slept, YouTube's player may have reloaded
    // or moved on by itself): YTV follows what really plays, so the title and the list are right again
    if ((d.evt === "playing" || d.evt === "time") && v && ID_RE.test(d.id || "") && d.id !== v.id && Date.now() - (state.loadAt || 0) > 6000) { adoptPlaying(d); return; }
    if (d.evt === "time" && v && d.id === v.id && Number.isFinite(d.t)) {
      if (state.seekOnPlay && state.seekOnPlay.id === d.id) { const s0 = state.seekOnPlay; state.seekOnPlay = null; if (d.t < s0.at - 3) { cmd({ cmd: "seek", start: s0.at }); return; } }
      state.t = d.t;
      if ((ui.poster && ui.poster.classList.contains("on")) || state.growEl) hidePoster();
      if (pb.qB && QLABEL[d.q] && pb.qB.textContent !== QLABEL[d.q]) pb.qB.textContent = QLABEL[d.q];
      if (pb.forId !== v.id) pbMeta(v.id, state.desc[v.id] || "", "");
      if (d.t >= 5) warmNext();
      if (d.t >= 10 && !comments.has(v.id)) fetchComments(v);
      if (!played.has(v.id) && (Number(d.d) > 0 ? d.t / d.d >= WATCHED_FRACTION : d.t >= WATCHED_SECONDS)) { countWatched(v.id); refreshList(); }
      if (state.lastEvt !== "playing") { state.lastEvt = "playing"; ui.root.classList.remove("show-start"); ui.curtain.style.display = "none"; } // it's playing, whatever the overlay thought
      if (Number(d.d) > 0) saveProgress(v.id, (d.t / d.d) * 100);
      state.dur = Number(d.d) || 0;
      ui.root.classList.add("isplaying"); clearTimeout(state.playT); state.playT = setTimeout(() => ui && ui.root.classList.remove("isplaying"), 2600); // (paused: the bars stand still)
      if (state.dur > 0) { liveProgress(v, (d.t / state.dur) * 100); upNext(state.dur - d.t, state.dur); }
      saveResume(v.id, d.t, state.dur);
      saveLast();
      return;
    }
    if (d.evt === "qlist") return pbQualityMenu(d);
    if (d.evt === "playing") {
      state.lastEvt = "playing";
      if (v && d.id === v.id) { hidePoster(); pbMeta(d.id, d.desc, d.sb); pbSync(true); if (!ownerNow(v.id)) setTimeout(() => { if (current() && current().id === v.id) ownerInfo(v.id).catch(() => {}); }, 1500); }
      // YouTube labels a video's category on its page: skip music there too (lists don't say).
      const col0 = currentCol();
      if (cfg.tv.skipMusic && d.category === "Music" && v && d.id === v.id && col0 && !col0.watchLater && !col0.homeFeed && !col0.watchedChip && !v.f) {
        for (const k of [creatorKey(v.creator), creatorKey(d.author || v.channel)]) if (k) musicBy.add(k); // and everything else they post
        lsSet("hush:tv:musicby", [...musicBy].slice(-400));
        pruneMusic();
        toast("Skipping music"); skipped.add(v.id); return void nextVideo();
      }
      ui.root.classList.remove("show-start");
      ui.curtain.style.display = "none";
      if (v && d.id === v.id) {
        // Fill in anything the lineup didn't know (e.g. after "resume" on a fresh page).
        if (!v.title && d.title) v.title = String(d.title).slice(0, 200);
        if ((!v.channel || SW.yt.isStat(v.channel)) && d.author) v.channel = String(d.author).slice(0, 100);
        if (typeof d.publishDate === "string" && d.publishDate) { const rel = SW.yt.relativeDate(d.publishDate); if (rel) v.age = rel; if (Number.isFinite(Date.parse(d.publishDate))) v.pub = d.publishDate.slice(0, 40); }
        // the list didn't say how old it was (or said it wrongly): now YouTube does. Outside your date filter, or this
        // channel's "only videos from", and it came up by itself (you didn't pick it)? On to the next one.
        if (v.pub && !v.f && !v.nx && state.pickedId !== v.id) {
          const f0 = flt(), d0 = ageOf(v), lim0 = f0.ageN * (F_UNIT[f0.ageUnit] || 7);
          const outFilter = filterFor(col0) && f0.age !== "any" && d0 !== null && (f0.age === "within" ? d0 > lim0 : d0 <= lim0);
          if (outFilter || (col0 && !col0.feed && tooOld(col0, v))) { toast(outFilter ? "Skipping — outside your date filter" : "Skipping — older than this channel allows"); return void nextVideo(); } // (not remembered as skipped: change the filter and it can play again)
        }
        if (typeof d.desc === "string" && d.desc) state.desc[v.id] = d.desc.slice(0, 20000);
        if (Array.isArray(d.keywords) && d.keywords.length) v.keywords = d.keywords.filter((k) => typeof k === "string").slice(0, 30);
        if (!v.creator && typeof d.channelId === "string" && /^UC[\w-]{20,24}$/.test(d.channelId)) v.creator = "channel/" + d.channelId;
        showNow();
      }
    }
    if (d.evt === "ended" && v && d.id === v.id) { countWatched(v.id); learnFrom(v); }
    if ((d.evt === "ended" || d.evt === "error") && (!d.id || !v || d.id === v.id)) {
      if (d.evt === "error") { hidePoster(); toast("This video can’t play here — skipping"); }
      nextVideo();
    }
  };

  // ---------------------------------------------------------------- open / resume / close
  const pauseYouTube = () => document.querySelectorAll("video").forEach((v) => { try { v.pause(); } catch {} });
  const ensureUi = () => {
    if (ui) return;
    buildUi();
    watchButtons(false);
    window.addEventListener("keydown", keyHandler, true);
    window.addEventListener("click", onPageClick, true);
    document.addEventListener("fullscreenchange", onFullscreenChange);
    if (document.fullscreenElement) onFullscreenChange(); // opened while already in full screen: it shows inside it (and stays full screen)
    startTwitchWatch();
    prewarmTabs(); // (your other pinned tabs, quietly, a few seconds in)
    // Home, ready before you look: its tab and its card in the overview aren't empty (one more try if YouTube sent nothing)
    setTimeout(() => {
      const h = chanById(HOME_ID);
      if (!ui || !h || h.id === state.colId || (browse.get(h.id) || { items: [] }).items.length) return;
      loadBrowse(h, "open").then((n) => { if (!n && ui) setTimeout(() => ui && loadBrowse(h, "open").then(() => schedulePanel()), 3000); else schedulePanel(); });
    }, 2500);
    if (cfg && cfg.tv.twitch.enabled) for (const href of ["https://player.twitch.tv", "https://usher.ttvnw.net", "https://static-cdn.jtvnw.net"]) { // Twitch starts faster when the browser already knows the way
      if (document.head && !document.head.querySelector(`link[rel="preconnect"][href="${href}"]`)) { const l = document.createElement("link"); l.rel = "preconnect"; l.href = href; l.crossOrigin = ""; document.head.append(l); }
    }
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);
    if (!onWatchTv()) document.documentElement.style.overflow = "hidden";
  };

  // On a video page, TV starts right there: no reload, so the video you're watching keeps playing until TV picks something.
  const enterTvHere = () => {
    const h = document.documentElement;
    SW.tvActive = true;
    h.classList.add("ytv"); h.classList.remove("hush-wide"); h.setAttribute("data-ytv", "1");
    pageStyle();
    window.dispatchEvent(new Event("resize"));
  };
  const openTv = (colId) => {
    if (!cfg || !cfg.enabled) return;
    if (!ui && location.pathname === "/watch" && !onWatchTv()) enterTvHere();
    ensureUi();
    if (!onWatchTv()) pauseYouTube();
    const cols = chans();
    let i = cols.findIndex((c) => c.id === colId);
    if (i < 0 && colId === "last") {
      // carry on with the video you left, from where you were, with what came after it (no waiting for YouTube)
      const lp = lsGet(LAST_KEY, null);
      const li = lp && lp.v && typeof lp.v.id === "string" ? cols.findIndex((c) => c.id === lp.colId) : -1;
      if (li >= 0 && !pendingFirst && !(lp.v.tw && cols[li].twitch === false)) {
        i = li;
        const c = cols[li], next = (Array.isArray(lp.next) ? lp.next : []).filter((x) => x && typeof x.id === "string" && (c.feed || !inFeed(x.id)));
        if (!lp.v.tw && !lp.done) pendingFirst = { v: lp.v, t: resumeOf(lp.v.id) || lp.t || 0, similar: false };
        else if (lp.v.tw && c.twitch) pendingFirst = { v: lp.v, t: 0, similar: false };
        if (next.length && !c.twitch && !c.feed && Date.now() - (lp.at || 0) < STALE_MS) pendingLineup = { id: c.id, items: next }; // (longer ago: a fresh list)
      }
      if (i < 0) i = cols.findIndex((c) => c.id === lsGet("hush:tv:last", ""));
    }
    if (i >= 0 && cols[i].twitch && pendingFirst && !pendingFirst.v.tw) i = cols.findIndex((c) => !c.feed && !c.twitch); // a YouTube video plays in a YouTube channel
    if (i < 0 && pendingFirst && cols.length) i = Math.max(0, cols.findIndex((c) => !c.feed));
    if (i >= 0) { tune(i); autoRefresh(); prewarmTabs(); } // (reopened after a long while: the lists load again)
    if (i >= 0 && colId === "last") { // and the panel as you left it (the list, History, Info…)
      const lpn = lsGet("ytv:lastpanel", "");
      if (typeof lpn === "string" && lpn && lpn !== "comments") showPanel(lpn === "cont" ? CONT_TAB : lpn.startsWith("src:") && !chanById(lpn.slice(4)) ? playingTab() : lpn);
    }
    if (i >= 0) return;
    { ui.curtain.style.display = ""; ui.tTitle.textContent = "YTV"; ui.tSub.textContent = ""; showGuide(true); }
  };

  /** Straight to one Twitch stream (from a "went live" note). */
  const startOnTwitch = (v) => { pendingFirst = { v, t: 0, similar: false }; openTv(TWITCH_ID); };
  /** Open TV with the video you're watching now (from where you are in it); optionally followed by YouTube's recommendations for it. */
  const openVideoInTv = (withSimilar) => {
    if (!cfg || !cfg.enabled || location.pathname !== "/watch" || !ID_RE.test(videoParam())) return;
    const id = videoParam();
    const link = document.querySelector("ytd-watch-metadata ytd-channel-name a[href^='/']");
    const video = document.querySelector("#movie_player video, video");
    const v = {
      id, title: ((document.querySelector("ytd-watch-metadata h1") || {}).textContent || document.title.replace(/\s*-\s*YouTube$/, "")).trim().slice(0, 200),
      channel: link ? link.textContent.trim().slice(0, 100) : "",
      creator: link && /^\/(@[^/]+|channel\/UC[\w-]{20,24})/.test(link.getAttribute("href")) ? link.getAttribute("href").slice(1).split("/").slice(0, link.getAttribute("href").startsWith("/channel/") ? 2 : 1).join("/") : "",
      len: "", age: "", progress: 0, watched: false,
    };
    pendingFirst = { v, t: video && Number.isFinite(video.currentTime) ? Math.floor(video.currentTime) : 0, similar: !!withSimilar, keep: true };
    openTv("last");
  };

  const resume = () => {
    const sess = readSession();
    if (!sess) return;
    ensureUi();
    if (location.pathname === "/watch") pageStyle(); // (a stream can be on over any YouTube page)
    const cols = chans();
    state.colId = (cols.find((c) => c.id === sess.colId) || cols.find((c) => !c.feed) || cols[0] || {}).id || "";
    state.stay = sess.stay && typeof sess.stay === "object"
      ? (sess.stay.mode === "explore" ? { mode: "explore", query: String(sess.stay.query || "").slice(0, 80), by: typeof sess.stay.by === "string" ? sess.stay.by.slice(0, 80) : "" } : { mode: "similar", title: String(sess.stay.title || "").slice(0, 120), by: typeof sess.stay.by === "string" ? sess.stay.by.slice(0, 80) : "" })
      : null;
    state.base = Array.isArray(sess.base) ? sess.base.filter((v) => v && isItem(v.id)) : null;
    state.from = sess.from && sess.from.item && ID_RE.test(sess.from.item.id) ? { item: sess.from.item, t: Number(sess.from.t) || 0 } : null;
    state.queue = sess.queue.filter((v) => v && isItem(v.id) && !(currentCol() && currentCol().twitch && !v.tw)); // (the Twitch list only holds streams)
    state.pos = Math.min(Math.max(0, sess.pos | 0), Math.max(0, state.queue.length - 1));
    { const col0 = currentCol(); if (col0) { const keep = state.queue[state.pos]; state.queue = state.queue.filter((v, i) => i <= state.pos || mineOf(v) || !isBlocked(col0, v)); state.pos = Math.max(0, state.queue.indexOf(keep)); } } // creators you hid since
    state.history = (Array.isArray(sess.history) ? sess.history : []).filter((n) => Number.isInteger(n) && n >= 0 && n < state.queue.length);
    state.mem = sess.mem && typeof sess.mem === "object" ? Object.fromEntries(Object.entries(sess.mem).filter(([k, m]) => /^[\w-]{1,24}$/.test(k) && m && Array.isArray(m.queue))
      .map(([k, m]) => [k, { ...m, queue: m.queue.filter((v) => v && isItem(v.id)) }])) : {};
    state.xtabs = (Array.isArray(sess.xtabs) ? sess.xtabs : []).filter((x) => x && /^[\w]{1,12}$/.test(x.id) && typeof x.query === "string" && Array.isArray(x.items))
      .slice(0, 6).map((x) => ({ id: x.id, query: x.query.slice(0, 80), by: typeof x.by === "string" ? x.by.slice(0, 80) : "", items: x.items.filter((v) => v && ID_RE.test(v.id)) }));
    state.park = (Array.isArray(sess.park) ? sess.park : []).filter((x) => x && typeof x === "object" && ID_RE.test(x.id) && !x.tw).slice(0, 80);
    state.t = 0;
    liveAt = Number(sess.liveAt) || Date.now();
    setTimeout(autoRefresh, 4000);
    if (videoParam() && current() && current().id !== videoParam()) {
      const i = state.queue.findIndex((v) => v.id === videoParam());
      if (i >= 0) state.pos = i;
    }
    // a reload (or coming back from a stream on another page): the video carries on where you were, not from the start
    { const c0 = current(); state.seekOnPlay = null;
      if (c0 && !c0.tw) { const at = Math.max(resumeOf(c0.id), c0.id === videoParam() ? Number(sess.t) || 0 : 0); if (at > 5 && !new URLSearchParams(location.search).get("t")) state.seekOnPlay = { id: c0.id, at }; } }
    ui.curtain.style.display = "none";
    showNow();
    clearTimeout(state.startTimer);
    if (current() && current().tw) playTwitch(current()); // a stream was on (or picked from another page): Twitch's player goes back over the page
    else armStart(6000);
    window.dispatchEvent(new Event("resize")); // let YouTube size the player to the full screen
    const col = currentCol();
    if (col && !col.homeFeed && !col.feed && !state.stay && state.queue.length < 15) buildLineup(col, () => {}, () => {}).then((items) => { // finish a lineup cut short by the page change
      if (!ui || !items.length) return;
      const have = new Set(state.queue.map((v) => v.id)), add = items.filter((v) => !have.has(v.id));
      if (!add.length) return;
      state.queue.push(...add); // joins the end; nothing you see moves
      saveSession();
      refreshList();
    });
  };

  const closeTv = () => {
    if (!ui) return;
    saveLast(true);
    syncFeed();
    // (full screen stays: closing YTV leaves you watching YouTube in full screen; Esc or YouTube's own button leaves it)
    window.removeEventListener("keydown", keyHandler, true);
    window.removeEventListener("click", onPageClick, true);
    document.removeEventListener("fullscreenchange", onFullscreenChange);
    document.removeEventListener("visibilitychange", onVisible);
    window.removeEventListener("focus", onVisible);
    repairTimers.forEach(clearTimeout);
    if (controlsObs) { controlsObs.disconnect(); controlsObs = null; }
    clearTimeout(state.hideTimer); clearTimeout(state.startTimer); clearTimeout(state.toastTimer);
    if (state.offPage) { state.offPage(); state.offPage = null; }
    hideTwitch(); // Twitch's player, the chat connection and its timers go too
    stopTwitchWatch(); state.mouseOut = false;
    ui.host.remove();
    ui = null;
    const wasWatch = onWatchTv();
    const id = current() && !current().tw && ID_RE.test(current().id) ? current().id : ""; // (a Twitch stream has no YouTube page to go to: you stay where you are)
    if (wasWatch && !(current() && current().tw) && (!id || id === videoParam())) cmd({ cmd: "play" }); // same video as the page: simply carry on
    const leaveTo = wasWatch && id && id !== videoParam() ? id : "", leaveAt = Math.floor(state.t);
    if (leaveTo) cmd({ cmd: "navigate", id: leaveTo, start: leaveAt }); // the normal page of what's playing, without a reload
    writeSession(null);
    SW.tvActive = false;
    watchButtons(true); setTimeout(syncButtons, 0);
    document.documentElement.classList.remove("ytv", "ytv-still", "ytv-nocur", "ytv-curb"); clearInterval(curT); curT = 0;
    document.documentElement.removeAttribute("data-ytv"); document.documentElement.removeAttribute("data-ytv-bar");
    document.documentElement.style.overflow = "";
    document.documentElement.style.overscrollBehaviorX = ""; if (document.body) document.body.style.overscrollBehaviorX = "";
    const st = document.getElementById("ytv-page"); st && st.remove();
    if (!leaveTo && state.origTitle) document.title = state.origTitle;
    document.dispatchEvent(new Event("ytv-closed")); // lets the normal page layout (wide / theater) come back
    if (leaveTo) setTimeout(() => { // if YouTube didn't take the in-page jump, fall back to a normal page load
      if (!ui && location.pathname === "/watch" && videoParam() !== leaveTo) location.assign(`/watch?v=${leaveTo}${leaveAt > 5 ? "&t=" + leaveAt + "s" : ""}`);
    }, 2200);
    else window.dispatchEvent(new Event("resize"));
    Object.assign(state, { colId: "", queue: [], pos: 0, history: [], panel: "", stay: null, xtabs: [], base: null, mem: {}, t: 0, tuneToken: state.tuneToken + 1 });
    tabsSig = ""; browse.clear();
  };
  SW.openTv = openTv;

  // =====================================================================================
  // Buttons on YouTube: top bar (next to your channel icon, with a channel menu) and sidebar
  // =====================================================================================
  const NS = "http://www.w3.org/2000/svg";
  const tvIcon = (size) => {
    const svg = document.createElementNS(NS, "svg");
    svg.setAttribute("viewBox", "0 0 24 24"); svg.setAttribute("width", size); svg.setAttribute("height", size);
    svg.setAttribute("fill", "none"); svg.setAttribute("aria-hidden", "true");
    // the YTV mark: a TV with a red play button, on a little stand
    const add = (tag, a) => { const n = document.createElementNS(NS, tag); for (const k in a) n.setAttribute(k, a[k]); svg.appendChild(n); };
    add("rect", { x: 2.5, y: 4, width: 19, height: 13, rx: 3, stroke: "currentColor", "stroke-width": 1.9 });
    add("path", { d: "M10 8.2v5.6l4.6-2.8z", fill: "#f22a2a", stroke: "#f22a2a", "stroke-width": 1.2, "stroke-linejoin": "round" });
    add("path", { d: "M8.5 20.5h7", stroke: "currentColor", "stroke-width": 1.9, "stroke-linecap": "round" });
    return svg;
  };
  const makeSideEntry = (mini) => {
    const a = document.createElement("a");
    a.id = mini ? "ytv-mini" : "ytv-entry";
    a.href = "#"; a.setAttribute("role", "button"); a.title = "YTV";
    const label = document.createElement("span"); label.textContent = "YTV";
    a.append(tvIcon(24), label);
    a.style.cssText = mini
      ? "display:flex;flex-direction:column;align-items:center;gap:6px;padding:16px 0 14px;color:var(--yt-spec-text-primary,#f1f1f1);text-decoration:none;font:10px Roboto,Arial,sans-serif;border-radius:10px;width:64px"
      : "display:flex;align-items:center;gap:24px;height:40px;padding:0 12px;margin:0 12px 4px;color:var(--yt-spec-text-primary,#f1f1f1);text-decoration:none;font:14px Roboto,Arial,sans-serif;border-radius:10px;background:var(--yt-spec-badge-chip-background,rgba(255,255,255,.1))";
    a.addEventListener("click", (e) => { e.preventDefault(); openTv("last"); });
    appear(a);
    return a;
  };
  const appear = (n) => { try { n.animate([{ opacity: 0, transform: "scale(.9)" }, { opacity: 1, transform: "none" }], { duration: 220, easing: "cubic-bezier(.4,0,.2,1)" }); } catch {} };
  let menu = null;
  const closeMenu = () => { if (menu) { menu.remove(); menu = null; document.removeEventListener("mousedown", outside, true); } };
  const outside = (e) => { if (menu && !e.composedPath().includes(menu) && !e.composedPath().some((n) => n.id === "ytv-header")) closeMenu(); };
  const openMenu = (anchor) => {
    closeMenu();
    menu = document.createElement("div");
    menu.id = "ytv-menu";
    const shadow = menu.attachShadow({ mode: "open" });
    const r = anchor.getBoundingClientRect();
    const st = el("style");
    st.textContent = `:host{all:initial}
      .m{position:fixed;top:${Math.round(r.bottom + 8)}px;right:${Math.max(8, Math.round(innerWidth - r.right))}px;z-index:2147483647;width:270px;max-height:70vh;overflow:auto;
        padding:8px;border-radius:14px;background:#1d1f26;border:1px solid #3a3d48;box-shadow:0 12px 32px rgba(0,0,0,.45);font:14px/1.4 system-ui,-apple-system,"Segoe UI",sans-serif;color:#e0ebf6}
      .t{padding:8px 10px 6px;font-size:11px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:#aab3c4}
      button{display:flex;align-items:center;gap:12px;width:100%;min-height:44px;padding:0 10px;border:0;border-radius:10px;background:none;color:#fff;font:inherit;font-weight:600;text-align:left;cursor:pointer}
      button:hover,button:focus-visible{background:#5a2328;outline:none}
      .n{min-width:18px;color:#ff8a8a;font-weight:800} button:hover .n{color:#fff}
      .sep{height:1px;margin:6px 4px;background:#3a3d48} .muted{color:#aab3c4;font-weight:400}
      .e{padding:6px 10px 8px;color:#aab3c4;font-size:12px}`;
    const box = el("div", "m"); box.setAttribute("role", "menu");
    box.append(el("div", "t", "YTV"));
    if (!ui && location.pathname === "/watch" && ID_RE.test(videoParam())) { // on a video page: bring it into TV
      for (const [icon, label, topic] of [["▶", "Open this video in TV", false], ["👍", "Open in TV, then only this creator", true]]) {
        const b = el("button"); b.type = "button"; b.setAttribute("role", "menuitem");
        b.append(el("span", "n", icon), el("span", null, label));
        b.addEventListener("click", () => { closeMenu(); openVideoInTv(topic); });
        box.append(b);
      }
      box.append(el("div", "sep"));
    }
    const cols = chans();
    cols.forEach((c, i) => {
      const b = el("button"); b.type = "button"; b.setAttribute("role", "menuitem");
      b.append(el("span", "n", labelOf(i)), el("span", null, c.name));
      b.addEventListener("click", () => { closeMenu(); openTv(c.id); });
      box.append(b);
    });
    if (!cols.length) box.append(el("div", "e", "No channels yet — add some in YTV settings."));
    box.append(el("div", "sep"));
    const g = el("button"); g.type = "button"; g.setAttribute("role", "menuitem");
    g.append(el("span", "n", "▦"), el("span", "muted", "Channel overview"));
    g.addEventListener("click", () => { closeMenu(); openTv(""); });
    box.append(g);
    box.addEventListener("keydown", (e) => { if (e.key === "Escape") { closeMenu(); anchor.focus(); } });
    shadow.append(st, box);
    document.documentElement.appendChild(menu);
    document.addEventListener("mousedown", outside, true);
    const first = box.querySelector("button"); first && first.focus();
  };
  const makeHeaderButton = () => {
    const b = document.createElement("button");
    b.id = "ytv-header"; b.type = "button"; b.title = "YTV";
    b.setAttribute("aria-label", "YTV channels"); b.setAttribute("aria-haspopup", "menu");
    b.append(tvIcon(24));
    b.style.cssText = "display:inline-grid;place-items:center;width:40px;height:40px;margin:0 8px 0 0;padding:0;border:0;border-radius:50%;background:transparent;color:var(--yt-spec-text-primary,#f1f1f1);cursor:pointer;flex:none";
    b.addEventListener("mouseenter", () => (b.style.background = "var(--yt-spec-badge-chip-background,rgba(255,255,255,.1))"));
    b.addEventListener("mouseleave", () => (b.style.background = "transparent"));
    b.addEventListener("click", () => (menu ? closeMenu() : openMenu(b)));
    appear(b);
    return b;
  };
  const btnPrefs = () => cfg ? { on: cfg.enabled, s: cfg.tv.sidebarButton, h: cfg.tv.headerButton } : lsGet("ytv:btns", { on: true, s: true, h: true });
  let watchButtons = () => {};
  // (the player bridge clicks Skip on an ad when this is on: it reads it from <html>)
  const syncSkip = () => { if (cfg && cfg.tv.autoSkip) document.documentElement.setAttribute("data-ytv-skip", "1"); else document.documentElement.removeAttribute("data-ytv-skip"); };
  const syncButtons = () => { syncSkip(); syncOwnBar();
    const pr = btnPrefs(), on = pr.on;
    const wantSide = on && pr.s;
    const full = document.querySelector("ytd-guide-renderer #sections");
    const mini = document.querySelector("ytd-mini-guide-renderer #items");
    const have = document.getElementById("ytv-entry"), haveMini = document.getElementById("ytv-mini");
    if (!wantSide) { have && have.remove(); haveMini && haveMini.remove(); }
    else { if (full && !have) full.prepend(makeSideEntry(false)); if (mini && !haveMini) mini.prepend(makeSideEntry(true)); }
    const wantHead = on && pr.h;
    const hb = document.getElementById("ytv-header");
    if (!wantHead) { hb && hb.remove(); closeMenu(); return; }
    const buttons = document.querySelector("ytd-masthead #buttons");
    if (!buttons) return;
    const avatar = [...buttons.children].find((c) => c.querySelector("#avatar-btn, img, a[href*='ServiceLogin']"));
    if (hb && hb.parentNode === buttons && (!avatar || hb.nextElementSibling === avatar)) return;
    const b = hb || makeHeaderButton();
    avatar ? buttons.insertBefore(b, avatar) : buttons.appendChild(b);
  };
  // every button that should be on the page is (where YouTube has drawn the place for it)
  const buttonsSettled = () => {
    const pr = btnPrefs(); if (!pr.on) return true;
    if (pr.s && document.querySelector("ytd-guide-renderer #sections") && !document.getElementById("ytv-entry")) return false;
    if (pr.s && document.querySelector("ytd-mini-guide-renderer #items") && !document.getElementById("ytv-mini")) return false;
    if (pr.h) { const hb = document.getElementById("ytv-header"); if (!hb || !hb.isConnected || !document.querySelector("ytd-masthead #buttons")) return false; }
    return true;
  };

  // Health check (Settings → Health check): every way YTV reads YouTube, tried for real from this tab, with how long
  // it took and what came back. Nothing is changed on your account (Watch Later is only read).
  const healthCheck = async () => {
    const out = [], t0 = Date.now();
    const run = async (name, fn) => {
      const t = performance.now();
      try { const r = await fn(); out.push({ name, ok: !!r.ok, detail: String(r.detail || "").slice(0, 300), ms: Math.round(performance.now() - t) }); return r; }
      catch (e) { out.push({ name, ok: false, detail: "Error: " + String((e && e.message) || e).slice(0, 300), ms: Math.round(performance.now() - t) }); return {}; }
    };
    const signedIn = /(?:^|;\s*)(?:__Secure-3PAPISID|SAPISID)=/.test(document.cookie);
    await run("Signed in to YouTube", async () => ({ ok: signedIn, detail: signedIn ? "yes" : "no — Home, Subscriptions and Watch Later need you signed in" }));
    const home = await run("Home feed", async () => { const v = await SW.yt.videosAt("/"); return { ok: v.length > 0, detail: `${v.length} videos`, v }; });
    await run("Subscriptions", async () => { const v = await SW.yt.videosAt("/feed/subscriptions"); return { ok: v.length > 0, detail: `${v.length} videos` }; });
    const srch = await run("Search", async () => { const p = await SW.yt.videosPage("/results?search_query=nature%20documentary&sp=EgIQAQ%253D%253D"); return { ok: p.videos.length > 0, detail: `${p.videos.length} videos, ${p.more ? "can load more" : "no next page"}`, p }; });
    await run("Search: load more", async () => { const m = srch.p && srch.p.more ? await SW.yt.moreVideos(srch.p.more) : null; return { ok: !!m && m.videos.length > 0, detail: m ? `${m.videos.length} more videos` : "no next page to ask for" }; });
    const cre = await run("Creator’s videos", async () => { const p = await SW.yt.videosPage("/@YouTube/videos"); return { ok: p.videos.length > 0, detail: `${p.videos.length} videos from “${p.title}”, ${p.more ? "can load more" : "no next page"}`, p }; });
    await run("Creator’s videos: load more", async () => { const m = cre.p && cre.p.more ? await SW.yt.moreVideos(cre.p.more) : null; return { ok: !!m && m.videos.length > 0, detail: m ? `${m.videos.length} more videos` : "no next page to ask for" }; });
    const vid = ((home.v || []).concat((srch.p && srch.p.videos) || []))[0];
    await run("Video page and related videos", async () => { if (!vid) return { ok: false, detail: "no video to try" }; const r = await similarTo(vid.id); return { ok: r.length > 0, detail: `${r.length} related videos for ${vid.id}` }; });
    await run("Comments", async () => { if (!vid) return { ok: false, detail: "no video to try" }; const c = await SW.yt.commentsFor(await watchPage(vid.id)); return { ok: !!c && Array.isArray(c.comments), detail: c ? `${c.comments.length} comments` : "none" }; });
    await run("Channel names", async () => { if (!vid) return { ok: false, detail: "no video to try" }; const n = await SW.yt.channelNameOf(vid.id); return { ok: !!n, detail: n ? "found" : "not found" }; });
    await run("Watch Later (read only)", async () => { const w = await SW.yt.watchLater(); return { ok: !!w.ctx, detail: `${w.videos.length} videos${w.ctx ? "" : ", but no page settings (can’t edit it)"}` }; });
    await run("Your subscriptions (for the Subscribed filter)", async () => { const k = await SW.yt.subscribedChannels(); return { ok: k.length > 0, detail: `${k.length} names for your channels` }; });
    if (cfg && cfg.tv.twitch.enabled) await run("Twitch", async () => { const v = await twitchLive(true); return { ok: !twitchCache.err, detail: twitchCache.err ? "Error: " + twitchCache.err : `${v.filter((x) => !x.off).length} of ${cfg.tv.twitch.logins.length} streamers live` }; });
    if (cfg && cfg.tv.twitch.enabled) await run("Twitch chat (through YTV’s background)", () => new Promise((done) => {
      const who = (twitchCache.items[0] || {}).login || cfg.tv.twitch.logins[0] || "twitch";
      let port, seen = [], n = 0, emotes = -1;
      const end = (ok, detail) => { clearTimeout(t); try { port.disconnect(); } catch {} done({ ok, detail: `${detail} · #${who} · ${seen.join(" → ") || "no answer"}${emotes >= 0 ? ` · ${emotes} extra emotes` : ""}` }); };
      const t = setTimeout(() => end(n > 0 || seen.includes("live"), n ? `${n} messages in 8 s` : "no messages in 8 s"), 8000);
      try { port = chrome.runtime.connect({ name: "ytv-twchat" }); } catch (e) { clearTimeout(t); done({ ok: false, detail: "can’t reach YTV’s background: " + ((e && e.message) || e) }); return; }
      port.onMessage.addListener((m) => { if (!m) return; if (m.t === "state") seen.push(m.s + (m.why ? ` (${m.why})` : "")); if (m.t === "msgs") n += (m.list || []).length; if (m.t === "emotes") emotes = Object.keys(m.map || {}).length; });
      port.onDisconnect.addListener(() => { if (seen.length < 1) end(false, "the background closed the connection"); });
      port.postMessage({ join: who, want: { bttv: true, ffz: true, stv: true } });
    }));
    if (cfg && cfg.tv.twitch.enabled) await run("Twitch player and chat right now", async () => ({ ok: true,
      detail: `chat: ${chat.state || "not open"}${chat.why ? ` (${chat.why})` : ""}${chat.direct ? ", read by the page" : ""}, ${chat.got} messages · player said: ${twEvents.slice(-4).join(" | ") || "nothing"}` }));
    await run("YouTube page parts YTV uses", async () => {
      const parts = { "top bar buttons": "ytd-masthead #buttons", "sidebar": "ytd-guide-renderer #sections, ytd-mini-guide-renderer #items", "player": "#movie_player" };
      const miss = Object.entries(parts).filter(([k, sel]) => !document.querySelector(sel) && !(k === "player" && location.pathname !== "/watch")).map(([k]) => k);
      return { ok: !miss.length, detail: miss.length ? "missing: " + miss.join(", ") : "all found" + (location.pathname !== "/watch" ? " (player not checked: not on a video page)" : "") };
    });
    return { results: out, errors: lsGet("ytv:errors", []), page: location.pathname, ms: Date.now() - t0, ua: navigator.userAgent, lang: document.documentElement.lang || "" };
  };

  SW.ytvHealth = healthCheck; // (the settings page reaches it through the message below)
  // Relays for the settings page (messages from YTV itself only): creator search, and the health check.
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (sender.id !== chrome.runtime.id || !msg) return;
    if (msg.ytv === "health") { healthCheck().then(sendResponse, (e) => sendResponse({ error: String(e) })); return true; }
    if (typeof msg.q !== "string" || msg.q.length > 120) return;
    if (msg.ytv === "searchCreators") { SW.yt.searchChannels(msg.q).then((r) => sendResponse({ results: r || [] })); return true; }
    if (msg.ytv === "relatedCreators") { SW.yt.relatedChannels(msg.q).then((r) => sendResponse({ results: r || [] })); return true; }
  });

  // =====================================================================================
  // Start
  // =====================================================================================
  let pendingOpen = null;
  const checkHash = () => {
    const m = location.hash.match(/#ytv(?:=([\w-]+))?(?:@([a-z0-9_]{2,25}))?/);
    if (!m) return;
    SW.tvOpening = true; document.documentElement.setAttribute("data-ytv-opening", "1"); // tells Hush (if installed) not to redirect this page away, e.g. home → Subscriptions
    history.replaceState(history.state, "", location.pathname + location.search);
    const go = () => { SW.tvOpening = false;
      if (m[2] && cfg && cfg.tv.twitch.enabled) { twitchLive(true).then((items) => { const v = items.find((x) => x.login === m[2]) || { id: "tw:" + m[2], tw: true, login: m[2], title: m[2], channel: m[2], creator: "", len: "", age: "" }; startOnTwitch(v); }); return; } // from a "went live" note
      openTv(m[1] || "last"); setTimeout(() => document.documentElement.removeAttribute("data-ytv-opening"), 3000); };
    cfg ? go() : (pendingOpen = go);
  };
  const load = async () => {
    let fresh = false;
    try { ({ cfg, fresh } = await SW.load()); } catch { return; }
    const imp = lsGet("ytv:import", null); // channels and settings handed over from Hush TV (once)
    if (imp) {
      try { localStorage.removeItem("ytv:import"); } catch {}
      if (fresh && imp.tv && typeof imp.tv === "object") { cfg = SW.sanitizeConfig({ enabled: true, tv: imp.tv }); await writeCfg(); }
    }
    lsSet("ytv:btns", btnPrefs());
    if ((resumed || resumedTw) && cfg.enabled) resume();
    else if (resumed || resumedTw) { writeSession(null); document.documentElement.classList.remove("ytv"); }
    syncButtons();
    if (pendingOpen) { const f = pendingOpen; pendingOpen = null; f(); }
    // YouTube opened as an app (its own window with an icon in the Dock): straight into YTV
    else if (cfg.enabled && !ui && !resumed && !resumedTw) {
      if (appSetupTab() && !inAppWindow()) appSetupBanner();
      else if ((APP_LINK && (cfg.tv.appStart || APP_Q.has("ytvapp"))) || (cfg.tv.appStart && location.pathname === "/" && inAppWindow())) { endAppSetup(); openTv("last"); }
    }
  };
  // The tab you make the app from: how to do it in this browser. Once the tab becomes the app's window, YTV starts.
  const appSetupBanner = () => {
    if (document.getElementById("ytv-appsetup")) return;
    const brave = !!navigator.brave, mac = /Mac/.test(navigator.platform || navigator.userAgent);
    const box = document.createElement("div"); box.id = "ytv-appsetup";
    box.style.cssText = "position:fixed;left:50%;top:72px;transform:translateX(-50%);z-index:2147483647;max-width:560px;width:calc(100% - 32px);box-sizing:border-box;padding:16px 18px;border-radius:14px;background:#1d1f26;color:#e0ebf6;font:14px/1.45 system-ui,-apple-system,'Segoe UI',sans-serif;box-shadow:0 12px 40px rgba(0,0,0,.45);border:1px solid #f22a2a";
    const t = document.createElement("b"); t.textContent = "Make YTV an app"; t.style.cssText = "display:block;font-size:16px;margin-bottom:6px";
    const p = document.createElement("div");
    p.textContent = brave
      ? "In Brave: menu ☰ → Save and share → Install page as app… — or menu ☰ → More tools → Create shortcut…, tick “Open as window”, and click Create. Keep this page’s address as it is (it ends in ?ytvapp)."
      : "In Chrome: menu ⋮ → Cast, save and share → Install page as app… (or Create shortcut… with “Open as window” ticked). Keep this page’s address as it is (it ends in ?ytvapp).";
    const p2 = document.createElement("div"); p2.style.cssText = "margin-top:6px;color:#aab3c4;font-size:12.5px";
    p2.textContent = (mac ? "It lands in your Applications folder and Launchpad; drag it to the Dock. " : "") + "Each time you open it, YTV starts by itself.";
    const x = document.createElement("button"); x.type = "button"; x.textContent = "Close"; x.style.cssText = "margin-top:10px;padding:6px 14px;border:0;border-radius:8px;background:#f22a2a;color:#fff;font:inherit;font-weight:700;cursor:pointer";
    x.addEventListener("click", endAppSetup);
    box.append(t, p, p2, x);
    document.documentElement.append(box);
    const mq = matchMedia(APP_MQ);
    const onApp = () => { if (!mq.matches || !appSetupTab()) return; mq.removeEventListener("change", onApp); endAppSetup(); if (cfg && cfg.enabled && !ui) openTv("last"); };
    mq.addEventListener("change", onApp);
  };
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes.cfg) {
      const next = SW.sanitizeConfig(changes.cfg.newValue);
      // S already redrew the list (keeping your place, with the rows gliding): its own save coming back needs nothing more
      if (performance.now() - sortAt < 3000 && cfg && JSON.stringify(next) === JSON.stringify(cfg)) return;
      cfg = next;
      lsSet("ytv:btns", btnPrefs());
      dropChans(); tabsSig = "";
      syncButtons(); refreshCreatorButton(); applyTheme();
      if (ui) { if (cfg.tv.twitch.enabled) startTwitchWatch(); else stopTwitchWatch(); const v = current(); if (v && v.tw && ui.root.classList.contains("on-twitch")) { if (chatWanted()) startChat(v); else stopChat(); chatBox(); panelChatLook(); } } // chat settings show right away
      if (ui) {
        if (state.panel && state.panel.startsWith("src:") && !chanById(state.panel.slice(4))) state.panel = playingTab();
        state.quiet = true; // a settings change redraws the rows in place, without them sliding in again
        if (isListTab(state.panel)) renderPanel(true); else renderTabs(); // rows follow your swipe settings right away
        if (ui.root.classList.contains("show-guide") && chans().map((c) => c.id + ":" + c.name).join("|") !== guideSig) renderGuide("", true); // (a channel made or renamed elsewhere: shown here, the new one popping in)
        state.quiet = false;
      }
    }
  });
  document.addEventListener("yt-navigate-start", () => { if (ui && onWatchTv()) writeSession(null); });
  document.addEventListener("yt-navigate-finish", () => { syncButtons(); setTimeout(saveHomeTopics, 2500); });
  document.addEventListener("DOMContentLoaded", () => { syncButtons(); setTimeout(saveHomeTopics, 3000); });
  window.addEventListener("hashchange", checkHash);
  // YouTube builds (and sometimes rebuilds) its header and sidebar late: add the buttons the moment those appear.
  // (at most 4 times a second: YouTube's page changes constantly while a video plays, and checking every frame costs battery)
  let syncQ = 0;
  // (not while TV is on: the page is covered, and YouTube's player changes the page all the time)
  // Once everything is in place the watching stops (YouTube changes its page hundreds of times a second while a video
  // plays: no need to hear about every one of them). A page change, or the check every 2 s, starts it again if YouTube
  // redrew its header or sidebar without the buttons.
  let btnWatching = false;
  const btnObs = new MutationObserver(() => { if (!syncQ && !ui) syncQ = setTimeout(() => { syncQ = 0; syncButtons(); if (buttonsSettled()) { btnObs.disconnect(); btnWatching = false; } }, 250); });
  watchButtons = (on) => { if (on) { if (!btnWatching) { btnObs.observe(document.documentElement, { childList: true, subtree: true }); btnWatching = true; } } else { btnObs.disconnect(); btnWatching = false; clearTimeout(syncQ); syncQ = 0; } };
  watchButtons(!ui);
  setInterval(() => { if (ui || document.hidden) return; syncButtons(); if (!buttonsSettled()) watchButtons(true); }, 2000); // a light safety net
  document.addEventListener("yt-navigate-finish", () => { if (!ui) watchButtons(true); });
  checkHash();
  load();
})();
