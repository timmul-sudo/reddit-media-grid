// ==UserScript==
// @name         Reddit Swipe Viewer
// @namespace    reddit-swipe-viewer
// @version      3.1.0
// @homepageURL  https://github.com/timmul-sudo/reddit-media-grid
// @updateURL    https://timmul-sudo.github.io/reddit-media-grid/reddit-swipe-viewer.user.js
// @downloadURL  https://timmul-sudo.github.io/reddit-media-grid/reddit-swipe-viewer.user.js
// @description  Swipe through images, galleries and videos from any subreddit on your own viewer page. Sort, autoplay, 4-up, full screen, rotation and downloads.
// @match        https://*.github.io/*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_download
// @grant        GM_registerMenuCommand
// @connect      reddit.com
// @connect      redd.it
// @connect      imgur.com
// @connect      redgifs.com
// @run-at       document-idle
// @noframes
// ==/UserScript==

(function () {
  'use strict';
  if (window.top !== window.self) return;
  // Runs only on your own viewer page (a page carrying <meta name="rsv-host">), where Reddit's
  // page restrictions don't apply (so e.g. RedGifs sound works). It no longer runs on reddit.com.
  const ON_REDDIT = false;
  const IS_HOST = !!document.querySelector('meta[name="rsv-host"]');
  if (!IS_HOST) return; // any other github.io page: do nothing

  /* ------------------------------------------------------------------ *
   * Settings
   * ------------------------------------------------------------------ */
  const DEFAULTS = {
    sub: '', sort: 'new', t: 'week', filter: 'all',
    muted: false, fit: 'contain', autoplay: true, startMulti: true, slideSecs: 5, autoRotate: false, hideNsfw: false, autoOpenApp: true, tv: 'auto', soundFollow: true,
    recent: [],
  };
  const S = Object.assign({}, DEFAULTS);
  try { Object.assign(S, JSON.parse(GM_getValue('rsv_settings', '{}'))); } catch (e) { /* defaults */ }
  if (S.autoAdvance) { S.autoplay = true; delete S.autoAdvance; } // from v1.0.x
  const save = () => { try { GM_setValue('rsv_settings', JSON.stringify(S)); } catch (e) { /* ignore */ } };
  if (!S.soundOn2) { S.muted = false; S.soundOn2 = true; save(); }  // sound used to start off by default
  if (!S.defaults3) { S.autoplay = true; S.startMulti = true; S.defaults3 = true; save(); } // new defaults: autoplay on, open in 4-up
  let rotation = 0; // manual rotation, applies to everything until changed

  const SORTS = [['best', 'Best'], ['hot', 'Hot'], ['new', 'New'], ['rising', 'Rising'], ['top', 'Top'], ['controversial', 'Controversial']];
  const TIMES = [['hour', 'Hour'], ['day', 'Today'], ['week', 'Week'], ['month', 'Month'], ['year', 'Year'], ['all', 'All time']];
  const FILTERS = [['all', 'Images + videos'], ['image', 'Images only'], ['video', 'Videos only'], ['sound', 'Videos with sound']];
  const timed = s => s === 'top' || s === 'controversial';

  // Trusted Types safety (in case the page enforces it)
  let tt = null;
  try { if (window.trustedTypes && trustedTypes.createPolicy) tt = trustedTypes.createPolicy('rsv-swipe', { createHTML: s => s }); } catch (e) { tt = null; }
  const H = s => (tt ? tt.createHTML(s) : s);
  const setHTML = (el, s) => { el.innerHTML = H(s); };

  const DURATIONS = [3, 5, 8, 10, 15, 30];
  const EMBED_SECS = 60; // embedded players can't report when they end

  // TV detection: a TV browser's name, or a device with no touch and no mouse
  const TV_UA = /\b(Android ?TV|Google ?TV|GoogleTV|BRAVIA|AFT[A-Z]\w*|SMART-?TV|SmartTV|Tizen|Web0S|webOS|HbbTV|CrKey|Large Screen|TV Safari|Leanback)\b/i;
  const detectTV = () => {
    if (TV_UA.test(navigator.userAgent)) return true;
    try { return matchMedia('(any-pointer: none)').matches && !navigator.maxTouchPoints; } catch (e) { return false; }
  };
  const isTV = () => (S.tv === 'on' ? true : S.tv === 'off' ? false : detectTV());

  /* ------------------------------------------------------------------ *
   * Networking
   * ------------------------------------------------------------------ */
  function gmGet(url, type, extra) {
    return new Promise((resolve, reject) => {
      const opts = {
        method: 'GET', url, timeout: 30000,
        ...(extra || {}),
        onload: r => (r.status >= 200 && r.status < 300)
          ? resolve(type ? r.response : r.responseText)
          : reject(new Error('HTTP ' + r.status)),
        onerror: () => reject(new Error('network error')),
        ontimeout: () => reject(new Error('timed out')),
      };
      if (type) opts.responseType = type;
      GM_xmlhttpRequest(opts);
    });
  }

  // '@home' = your own home feed (posts from subreddits you've joined)
  const HOME = '@home';
  // '@random' = a mix of 5 random communities you've joined (a new 5 each time it runs out)
  const RANDOM = '@random';
  const cleanSub = s => {
    const t = (s || '').trim();
    if (/^(@?home( ?feed)?|front ?page|my feed)$/i.test(t)) return HOME;
    if (/^@?random( ?mix)?$/i.test(t)) return RANDOM;
    return t.replace(/^https?:\/\/[^/]+/i, '').replace(/^\/?r\//i, '').replace(/\/.*$/, '').replace(/\s+/g, '');
  };
  const validSub = s => s === HOME || s === RANDOM || /^[A-Za-z0-9_]+(\+[A-Za-z0-9_]+)*$/.test(s);
  const isHome = () => cleanSub(S.sub) === HOME;
  const feedName = sub => (sub === HOME ? 'Home feed' : sub === RANDOM ? 'Random mix' : 'r/' + sub);
  // 'Best' only exists on the home feed
  const sortFor = home => (!home && S.sort === 'best' ? 'hot' : S.sort);

  // Which data route worked last: 'same' (this tab's session), 'gm' (www.reddit.com JSON), 'html' (old.reddit.com page)
  let source = null;

  async function fetchPage(after) {
    const sub = cleanSub(S.sub);
    if (sub === RANDOM && !st.mix) st.mix = pickMix(await loadMySubs(false));
    const path = sub === HOME ? `/${sortFor(true)}` : `/r/${sub === RANDOM ? st.mix.join('+') : sub}/${sortFor(false)}`;
    const qs = new URLSearchParams({ limit: '50', raw_json: '1' });
    if (after) qs.set('after', after);
    if (timed(S.sort)) qs.set('t', S.t);
    const order = source ? [source] : ON_REDDIT ? ['same', 'gm', 'html'] : ['gm', 'html'];
    let err;
    for (const src of order) {
      try { const res = await fetchVia(src, path, qs); source = src; return res; } catch (e) { err = e; }
    }
    if (order.length === 1) { source = null; return fetchPage(after); }
    throw err;
  }

  async function fetchVia(src, path, qs) {
    if (src === 'same') {
      const r = await fetch(`${location.origin}${path}.json?${qs}`, { credentials: 'include', headers: { Accept: 'application/json' } });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return parseListing(await r.json());
    }
    if (src === 'gm') return parseListing(JSON.parse(await gmGet(`https://www.reddit.com${path}.json?${qs}`)));
    return parseOldHtml(await gmGet(`https://old.reddit.com${path}/?${qs}`));
  }

  /* ------------------------------------------------------------------ *
   * Parsing posts into media items
   * ------------------------------------------------------------------ */
  function parseListing(j) {
    const d = j && j.data;
    if (!d || !Array.isArray(d.children)) throw new Error('unexpected response');
    const items = [];
    for (const c of d.children) {
      if (c.kind !== 't3' || c.data.stickied) continue;
      const it = makeItem(c.data);
      if (it) items.push(it);
    }
    return { items, after: d.after || null };
  }

  function makeItem(p0, media) {
    const p = (p0.crosspost_parent_list && p0.crosspost_parent_list[0]) || p0;
    media = media || mediaFromPost(p);
    if (!media || !media.length) return null;
    const link = p0.permalink || '';
    const pimg = p.preview && p.preview.images && p.preview.images[0] && p.preview.images[0].source;
    return {
      pw: pimg && pimg.width, ph: pimg && pimg.height,
      thumb: (pimg && pimg.url) || (/^https?:/.test(p0.thumbnail || '') ? p0.thumbnail : null),
      id: p0.id, title: p0.title || '', sub: p0.subreddit || '', author: p0.author || '',
      score: p0.score || 0, comments: p0.num_comments || 0, created: p0.created_utc || 0, nsfw: !!p0.over_18,
      permalink: /^https?:/.test(link) ? link : 'https://www.reddit.com' + link,
      media, kind: kindOf(media),
    };
  }
  const kindOf = media => (media.some(m => m.type === 'video' || m.type === 'embed') ? 'video' : 'image');

  const vid = s => ((s || '').match(/v\.redd\.it\/([A-Za-z0-9]+)/) || [])[1];
  function vreddit(id, rv) {
    return {
      type: 'video', vreddit: true, id,
      hls: (rv && rv.hls_url) || `https://v.redd.it/${id}/HLSPlaylist.m3u8`,
      src: (rv && rv.fallback_url) || null,
      dash: (rv && rv.dash_url) || `https://v.redd.it/${id}/DASHPlaylist.mpd`,
      hasAudio: !rv || rv.has_audio !== false,
      loop: !!(rv && rv.is_gif),
      w: rv && rv.width, h: rv && rv.height,
    };
  }

  const IMG_RE = /\.(jpe?g|png|webp|gif|avif)(\?|$)/i;
  function mediaFromPost(p) {
    const rv = (p.secure_media && p.secure_media.reddit_video) || (p.media && p.media.reddit_video);
    if (rv) {
      const pv = p.preview && p.preview.reddit_video_preview;
      return [Object.assign(vreddit(vid(rv.fallback_url) || vid(p.url), rv), { previewSrc: (pv && pv.fallback_url) || null })];
    }
    if (p.is_gallery && p.media_metadata) return galleryMedia(p);
    const url = p.url_overridden_by_dest || p.url || '';
    if (vid(url)) return [vreddit(vid(url))];
    if (/imgur\.com\/.+\.gifv$/i.test(url)) return [{ type: 'video', src: url.replace(/\.gifv$/i, '.mp4'), loop: true }];
    if (/imgur\.com\/.+\.mp4$/i.test(url)) return [{ type: 'video', src: url, loop: true }];
    if (IMG_RE.test(url)) return [{ type: 'image', src: url }];
    let m;
    const rvp = p.preview && p.preview.reddit_video_preview;
    if ((m = url.match(/redgifs\.com\/(?:watch|ifr|i)\/([A-Za-z]+)/))) {
      const prev = p.preview && p.preview.reddit_video_preview;
      return [{ type: 'video', rg: m[1].toLowerCase(), src: (prev && prev.fallback_url) || null, link: url }];
    }
    if (rvp && rvp.fallback_url) return [{ type: 'video', src: rvp.fallback_url, loop: true }];
    if ((m = url.match(/(?:youtube\.com\/(?:watch\?(?:.*&)?v=|shorts\/)|youtu\.be\/)([\w-]{11})/))) {
      return [{ type: 'embed', yt: true, src: `https://www.youtube-nocookie.com/embed/${m[1]}?playsinline=1&autoplay=1&mute=1&rel=0&enablejsapi=1&origin=${encodeURIComponent(location.origin)}`, link: url }];
    }
    const img = p.preview && p.preview.images && p.preview.images[0];
    if (p.post_hint === 'image' && img && img.source) return [{ type: 'image', src: img.source.url }];
    return [];
  }

  function galleryMedia(p) {
    const order = (p.gallery_data && p.gallery_data.items) || Object.keys(p.media_metadata).map(k => ({ media_id: k }));
    const out = [];
    for (const g of order) {
      const m = p.media_metadata[g.media_id];
      if (!m || m.status !== 'valid') continue;
      if (m.e === 'RedditVideo') { out.push(vreddit(m.id || g.media_id)); continue; }
      if (!m.s) continue;
      if (m.e === 'AnimatedImage') {
        if (m.s.mp4) out.push({ type: 'video', src: m.s.mp4, loop: true, w: m.s.x, h: m.s.y });
        else if (m.s.gif) out.push({ type: 'image', src: m.s.gif });
        continue;
      }
      const ext = ((m.m || 'image/jpg').split('/')[1] || 'jpg').replace('jpeg', 'jpg');
      const prev = (m.p || []).filter(x => x.x <= 1080).pop();
      out.push({ type: 'image', src: (prev && prev.u) || m.s.u, full: `https://i.redd.it/${g.media_id}.${ext}`, w: m.s.x, h: m.s.y });
    }
    return out;
  }

  function parseOldHtml(html) {
    const doc = new DOMParser().parseFromString(H(html), 'text/html');
    const table = doc.querySelector('#siteTable');
    if (!table) throw new Error("couldn't read the listing");
    const things = [...table.querySelectorAll(':scope > .thing.link')];
    const items = [];
    for (const t of things) {
      if (t.classList.contains('promoted') || t.classList.contains('stickied')) continue;
      const a = n => t.getAttribute('data-' + n) || '';
      const id = a('fullname').replace(/^t3_/, '');
      const p = {
        id, title: (t.querySelector('a.title') || {}).textContent || '', subreddit: a('subreddit'), author: a('author'),
        score: +a('score') || 0, num_comments: +a('comments-count') || 0, created_utc: (+a('timestamp') || 0) / 1000,
        over_18: a('nsfw') === 'true', permalink: a('permalink'), url: a('url'),
      };
      const media = /reddit\.com\/gallery\//.test(p.url) ? [{ type: 'lazygallery', id }] : null;
      const it = makeItem(p, media);
      if (it) items.push(it);
    }
    const last = things[things.length - 1];
    return { items, after: doc.querySelector('.next-button a') && last ? last.getAttribute('data-fullname') : null };
  }

  async function resolveGallery(id) {
    let j;
    try {
      if (!ON_REDDIT) throw new Error('not on reddit');
      const r = await fetch(`${location.origin}/comments/${id}.json?raw_json=1`, { credentials: 'include' });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      j = await r.json();
    } catch (e) {
      j = JSON.parse(await gmGet(`https://www.reddit.com/comments/${id}.json?raw_json=1`));
    }
    const p = j[0].data.children[0].data;
    return mediaFromPost((p.crosspost_parent_list && p.crosspost_parent_list[0]) || p);
  }

  // Reddit videos: find the best video-only file and the separate audio file
  async function resolveDash(m) {
    if (m._dash) return m._dash;
    const mpdUrl = m.dash || `https://v.redd.it/${m.id}/DASHPlaylist.mpd`;
    const xml = await gmGet(mpdUrl);
    const doc = new DOMParser().parseFromString(xml, 'application/xml');
    const base = mpdUrl.replace(/[^/]*(\?.*)?$/, '');
    let bestV = null, bestA = null;
    for (const as of doc.getElementsByTagName('AdaptationSet')) {
      const ct = (as.getAttribute('contentType') || '') + (as.getAttribute('mimeType') || '');
      for (const r of as.getElementsByTagName('Representation')) {
        const b = r.getElementsByTagName('BaseURL')[0];
        if (!b) continue;
        const url = new URL(b.textContent.trim(), base).href;
        const mime = ct + (r.getAttribute('mimeType') || '');
        const bw = +r.getAttribute('bandwidth') || 0, h = +r.getAttribute('height') || 0;
        if (/audio/i.test(mime) || /audio/i.test(url)) { if (!bestA || bw > bestA.bw) bestA = { url, bw }; }
        else if (!bestV || h > bestV.h || (h === bestV.h && bw > bestV.bw)) bestV = { url, bw, h };
      }
    }
    m._dash = { video: bestV && bestV.url, audio: bestA && bestA.url };
    return m._dash;
  }

  /* ------------------------------------------------------------------ *
   * UI helpers
   * ------------------------------------------------------------------ */
  const ICONS = {
    close: '<path d="M6 6l12 12M18 6L6 18"/>',
    fs: '<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>',
    fsx: '<path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5"/>',
    rotl: '<path d="M4 13a8 8 0 1 0 2.5-6.3"/><path d="M4 4v5h5"/>',
    rotr: '<path d="M20 13a8 8 0 1 1-2.5-6.3"/><path d="M20 4v5h-5"/>',
    land: '<rect x="3" y="7" width="18" height="10" rx="2"/><path d="M8 20l-3-3 3-3" transform="translate(0 -1)"/>',
    fit: '<path d="M4 8V4h4M20 8V4h-4M4 16v4h4M20 16v4h-4"/><rect x="8" y="8" width="8" height="8" rx="1"/>',
    muted: '<path d="M4 9h4l5-4v14l-5-4H4z"/><path d="M17 9l4 6M21 9l-4 6"/>',
    sound: '<path d="M4 9h4l5-4v14l-5-4H4z"/><path d="M17 8.5a5 5 0 0 1 0 7M19.5 6a8.5 8.5 0 0 1 0 12"/>',
    dl: '<path d="M12 4v11M7 10l5 5 5-5M5 20h14"/>',
    open: '<path d="M14 4h6v6M20 4l-9 9M18 14v6H4V6h6"/>',
    eye: '<path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
    tune: '<path d="M4 7h9M17 7h3M4 17h3M11 17h9"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="17" r="2"/>',
    play: '<path d="M8 5l11 7-11 7z" fill="currentColor"/>',
    dice: '<rect x="4" y="4" width="16" height="16" rx="3"/><circle cx="8.5" cy="8.5" r="1.2" fill="currentColor"/><circle cx="15.5" cy="8.5" r="1.2" fill="currentColor"/><circle cx="12" cy="12" r="1.2" fill="currentColor"/><circle cx="8.5" cy="15.5" r="1.2" fill="currentColor"/><circle cx="15.5" cy="15.5" r="1.2" fill="currentColor"/>',
    listen: '<path d="M4 15v-3a8 8 0 0 1 16 0v3"/><rect x="3" y="14" width="4" height="6" rx="1"/><rect x="17" y="14" width="4" height="6" rx="1"/>',
    prev: '<path d="M19 5l-9 7 9 7z" fill="currentColor"/><path d="M6 5v14"/>',
    next: '<path d="M5 5l9 7-9 7z" fill="currentColor"/><path d="M18 5v14"/>',
    grid: '<rect x="4" y="4" width="7" height="7" rx="1"/><rect x="13" y="4" width="7" height="7" rx="1"/><rect x="4" y="13" width="7" height="7" rx="1"/><rect x="13" y="13" width="7" height="7" rx="1"/>',
    auto: '<circle cx="12" cy="12" r="9"/><path d="M10 8.5l5 3.5-5 3.5z" fill="currentColor"/>',
    pause: '<path d="M8 5v14M16 5v14"/>',
    dots: '<circle cx="5" cy="12" r="1.6" fill="currentColor"/><circle cx="12" cy="12" r="1.6" fill="currentColor"/><circle cx="19" cy="12" r="1.6" fill="currentColor"/>',
  };
  const svg = k => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${ICONS[k]}</svg>`;
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const fmt = n => (n >= 1e6 ? (n / 1e6).toFixed(1).replace(/\.0$/, '') + 'm' : n >= 1e3 ? (n / 1e3).toFixed(1).replace(/\.0$/, '') + 'k' : String(n));
  function ago(sec) {
    if (!sec) return '';
    const d = Date.now() / 1000 - sec;
    if (d < 3600) return Math.max(1, Math.round(d / 60)) + 'm';
    if (d < 86400) return Math.round(d / 3600) + 'h';
    if (d < 2592000) return Math.round(d / 86400) + 'd';
    if (d < 31536000) return Math.round(d / 2592000) + 'mo';
    return Math.round(d / 31536000) + 'y';
  }
  const mmss = t => (isFinite(t) ? `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}` : '0:00');

  const CSS = `
  :host{all:initial}
  *{box-sizing:border-box;-webkit-tap-highlight-color:transparent}
  .root{position:fixed;inset:0;background:#000;color:#fff;font:14px/1.35 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;overflow:hidden;--fit:contain;user-select:none;-webkit-user-select:none}
  .swipecard{position:absolute;inset:0;overflow:hidden;background:#000;pointer-events:none;box-shadow:0 18px 50px #000c;
    transition:transform .48s cubic-bezier(.5,0,.75,.2),opacity .48s ease-in;transform-origin:50% 100%}
  .swipecard.away{transform:translateY(-108%) rotate(-4deg) scale(.94);opacity:.85}
  .scroller{position:absolute;inset:0;overflow-y:scroll;scroll-snap-type:y mandatory;overscroll-behavior:contain;scrollbar-width:none}
  .scroller::-webkit-scrollbar{display:none}
  .slide{position:relative;height:100%;width:100%;scroll-snap-align:start;scroll-snap-stop:always;overflow:hidden}
  .gal{position:absolute;inset:0;display:flex;overflow-x:scroll;overflow-y:hidden;scroll-snap-type:x mandatory;overscroll-behavior-x:contain;scrollbar-width:none}
  .gal::-webkit-scrollbar{display:none}
  .cell{position:relative;flex:0 0 100%;width:100%;height:100%;scroll-snap-align:start;overflow:hidden}
  .cell.solo{position:absolute;inset:0}
  .m{position:absolute;left:50%;top:50%;width:var(--cw,100vw);height:var(--ch,100vh);max-width:none;max-height:none;margin:0;
     transform:translate(calc(-50% + var(--sx,0px)),-50%) rotate(var(--r,0deg));object-fit:var(--fit);transition:transform .25s ease;display:block;background:transparent}
  .m.side{width:var(--ch,100vh);height:var(--cw,100vw)}
  iframe.emb{position:absolute;left:0;top:64px;width:100%;height:calc(100% - 240px);border:0;background:#111}
  .ph{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:14px;color:#aaa;text-align:center;padding:24px}
  .ph a,.ph button{color:#fff;background:#ffffff22;border:0;padding:9px 16px;border-radius:999px;text-decoration:none;font:inherit}
  .ui{transition:opacity .2s}
  .root.clean .ui,.root.idle .ui{opacity:0}
  .root.clean .ui,.root.clean .ui *,.root.idle .ui,.root.idle .ui *{pointer-events:none!important}
  .top{position:absolute;left:0;right:0;top:0;display:flex;align-items:center;gap:8px;padding:10px;padding-top:max(10px,env(safe-area-inset-top));padding-bottom:28px;background:linear-gradient(#000a,#0000);pointer-events:none}
  .top>*{pointer-events:auto}
  .top .sp{flex:1;pointer-events:none}
  .btn{flex:none;width:44px;height:44px;border-radius:50%;border:0;background:#0007;color:#fff;display:grid;place-items:center;padding:0;cursor:pointer;-webkit-backdrop-filter:blur(6px);backdrop-filter:blur(6px)}
  .btn svg{width:22px;height:22px}
  .btn.on{background:#ff4500}
  .chip{display:flex;align-items:center;gap:8px;min-width:0;height:40px;padding:0 14px;border-radius:999px;border:0;background:#0007;color:#fff;font:600 14px/1 system-ui,sans-serif;cursor:pointer;-webkit-backdrop-filter:blur(6px);backdrop-filter:blur(6px)}
  .chip span{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .chip svg{width:18px;height:18px;flex:none}
  .rail{position:absolute;right:8px;top:72px;bottom:150px;display:flex;flex-direction:column;flex-wrap:wrap-reverse;justify-content:flex-end;align-content:flex-start;gap:10px;pointer-events:none}
  .rail .btn{pointer-events:auto;width:42px;height:42px;background:#d11a2aa6}
  .rail .btn svg{width:20px;height:20px}
  .rail .btn.on{background:#e8202f;box-shadow:0 0 0 2px #fff}
  .rail{transition:opacity .4s}
  .root.dim:not(.idle):not(.clean) .rail,.root.dim:not(.idle):not(.clean) .top{opacity:.3}
  .tray{position:absolute;left:8px;right:60px;bottom:max(16px,env(safe-area-inset-bottom));display:none;grid-template-columns:repeat(4,1fr);gap:6px;padding:12px 8px;border-radius:20px;background:#161617f0;box-shadow:0 8px 30px #000a;z-index:8;max-width:480px;margin:0 auto}
  .tray.show{display:grid}
  .tb{display:flex;flex-direction:column;align-items:center;gap:6px;border:0;background:none;color:#ddd;font:12px system-ui,sans-serif;padding:6px 2px;border-radius:12px;cursor:pointer;-webkit-touch-callout:none;user-select:none}
  .tb svg{width:24px;height:24px;padding:10px;border-radius:50%;background:#d11a2a99;box-sizing:content-box}
  .tb.on svg{background:#e8202f;box-shadow:0 0 0 2px #fff}
  .tb:active{background:#ffffff10}
  .root.tv .tray{display:none!important}
  .info{position:absolute;left:0;right:0;bottom:0;padding:40px 64px 14px 14px;padding-bottom:max(14px,env(safe-area-inset-bottom));background:linear-gradient(#0000,#000c);pointer-events:none}
  .meta{opacity:.8;font-size:12.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .title{font-size:15px;font-weight:600;margin:4px 0;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;text-shadow:0 1px 2px #000}
  .stats{opacity:.85;font-size:12.5px}
  .bar{display:none;align-items:center;gap:10px;margin-top:8px;pointer-events:auto;font-size:12px;font-variant-numeric:tabular-nums}
  .bar.show{display:flex}
  .bar input{flex:1;accent-color:#ff4500;height:24px;margin:0}
  .flash{position:absolute;left:50%;top:50%;width:76px;height:76px;margin:-38px 0 0 -38px;border-radius:50%;background:#0008;display:grid;place-items:center;opacity:0;transition:opacity .3s;pointer-events:none}
  .flash.show{opacity:1;transition:none}
  .flash svg{width:36px;height:36px}
  .status{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);width:min(86%,420px);text-align:center;color:#ccc;display:none;flex-direction:column;align-items:center;gap:14px}
  .status.show{display:flex}
  .status.small{top:auto;bottom:130px;transform:translateX(-50%);width:auto;max-width:90%;background:#000b;padding:8px 14px;border-radius:999px;font-size:12.5px;flex-direction:row}
  .status button{color:#fff;background:#ff4500;border:0;padding:9px 16px;border-radius:999px;font:600 13px system-ui,sans-serif}
  .status button.alt{background:#ffffff22}
  .toast{position:absolute;left:50%;top:76px;transform:translateX(-50%);background:#000d;padding:9px 16px;border-radius:999px;opacity:0;transition:opacity .25s;pointer-events:none;z-index:6;font-size:13px;max-width:90%;text-align:center}
  .toast.show{opacity:1}
  .tline{position:absolute;left:0;right:0;top:0;height:2px;background:transparent;display:none;z-index:4}
  .tline.show{display:block}
  .tline div{height:100%;width:0;background:rgba(255,255,255,.22)}
  .note{position:absolute;left:50%;bottom:140px;transform:translateX(-50%);width:max-content;max-width:92%;background:#000e;border-radius:16px;padding:10px 12px;display:none;align-items:center;gap:10px;flex-wrap:wrap;justify-content:center;z-index:6;font-size:13px;text-align:center}
  .note.show{display:flex}
  .note button{color:#fff;background:#ff4500;border:0;padding:8px 12px;border-radius:999px;font:600 13px system-ui,sans-serif}
  .note button.alt{background:#ffffff26}
  .tapsound{position:absolute;left:50%;top:72px;transform:translateX(-50%);display:none;align-items:center;gap:8px;padding:11px 18px;border:0;border-radius:999px;background:#ff4500;color:#fff;font:600 15px system-ui,sans-serif;z-index:6;box-shadow:0 4px 16px #0008}
  .tapsound.show{display:flex}
  .tapsound svg{width:20px;height:20px}
  .loginbar{position:absolute;left:50%;top:128px;transform:translateX(-50%);display:none;align-items:center;gap:10px;padding:8px 8px 8px 16px;border-radius:999px;background:#1a1a1b;border:1px solid #444;color:#ddd;font:14px system-ui,sans-serif;z-index:7;box-shadow:0 4px 16px #0008;max-width:94%;white-space:nowrap}
  .loginbar.show{display:flex}
  .loginbar span{overflow:hidden;text-overflow:ellipsis}
  .loginbar button{border:0;border-radius:999px;padding:8px 14px;font:600 14px system-ui,sans-serif;cursor:pointer}
  .loginbar .li{background:#ff4500;color:#fff}
  .loginbar .lx{background:transparent;color:#aaa;padding:8px 10px}
  .root.tv .loginbar{top:180px;font-size:20px}
  .acct{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin:4px 0 8px;font-size:14px;color:#ccc}
  .root.tv .tapsound{top:110px;font-size:22px;padding:16px 26px}
  .diag{position:absolute;left:8px;right:8px;top:60px;max-height:70%;overflow:auto;background:#000e;border:1px solid #fff4;border-radius:12px;padding:12px;z-index:7;display:none;font:11.5px/1.45 ui-monospace,Menlo,monospace;color:#eee;white-space:pre-wrap;overflow-wrap:anywhere;word-break:break-word;overflow-x:hidden;user-select:text}
  .diag.show{display:block}
  .diag button{float:right;color:#fff;background:#ff4500;border:0;border-radius:999px;padding:6px 12px;font:600 12px system-ui,sans-serif}
  .listen{position:absolute;inset:0;display:none;flex-direction:column;align-items:center;justify-content:center;gap:14px;padding:30px;background:#0b0b0c;z-index:4;text-align:center}
  .root.listening .listen{display:flex}
  .root.listening .scroller,.root.listening .grid,.root.listening .info,.root.listening .tline,.root.listening .rail{display:none!important}
  .l-art{width:min(62vw,300px);aspect-ratio:1;border-radius:18px;background:#222 center/cover no-repeat;box-shadow:0 10px 40px #000a}
  .l-sub{color:#ff6a33;font-weight:600;font-size:14px;margin-top:6px}
  .l-title{font-size:18px;font-weight:700;max-width:520px;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}
  .l-bar{width:min(80vw,420px);height:3px;background:#ffffff22;border-radius:2px;overflow:hidden}
  .l-bar div{height:100%;width:0;background:#fff8}
  .l-ctl{display:flex;gap:26px;align-items:center;margin-top:4px}
  .l-ctl button{width:56px;height:56px;border-radius:50%;border:0;background:#ffffff1a;color:#fff;display:grid;place-items:center}
  .l-ctl button svg{width:26px;height:26px}
  .l-ctl .l-main{width:72px;height:72px;background:#ff4500}
  .l-ctl .l-main svg{width:32px;height:32px}
  .l-hint{color:#888;font-size:13px;max-width:300px}
  .l-stop{margin-top:6px;color:#ddd;background:#ffffff1a;border:0;border-radius:999px;padding:10px 18px;font:600 14px system-ui,sans-serif}
  .sheet-wrap{position:absolute;inset:0;background:#0009;display:none;align-items:flex-end;justify-content:center;z-index:5}
  .sheet-wrap.show{display:flex}
  .sheet{width:100%;max-width:540px;max-height:92%;overflow:auto;background:#1a1a1b;border-radius:18px 18px 0 0;padding:18px 16px;padding-bottom:max(18px,env(safe-area-inset-bottom));user-select:text}
  .sh-head{display:flex;align-items:center;gap:10px;margin:0 0 12px}
  .sh-title{font-size:18px;font-weight:700;flex:1}
  .sh-x{flex:none;width:40px;height:40px;border:0;border-radius:50%;background:#ffffff14;color:#ddd;display:grid;place-items:center;cursor:pointer;padding:0}
  .sh-x svg{width:20px;height:20px}
  .sh-note{font-size:12.5px;color:#999;margin:-4px 0 6px}
  .field{display:flex;align-items:center;background:#272729;border:1px solid #3a3a3c;border-radius:12px;padding:0 12px}
  .field b{color:#888;font-weight:600}
  .field input{flex:1;min-width:0;background:transparent;border:0;outline:0;color:#fff;font:16px system-ui,sans-serif;padding:12px 4px}
  .lbl{font-size:12px;text-transform:uppercase;letter-spacing:.06em;color:#999;margin:16px 0 8px}
  .chips{display:flex;flex-wrap:wrap;gap:7px}
  .chips button{border:1px solid #444;background:#272729;color:#ddd;border-radius:999px;padding:8px 13px;font:14px system-ui,sans-serif;cursor:pointer}
  .chips button.sel{background:#ff4500;border-color:#ff4500;color:#fff}
  .sublist{max-height:190px;overflow-y:auto;padding:2px 0;margin-top:2px;-webkit-overflow-scrolling:touch}
  .subfind{width:100%;margin:10px 0 6px;background:#272729;border:1px solid #3a3a3c;border-radius:10px;color:#fff;font:15px system-ui,sans-serif;padding:10px 12px;outline:0}
  .submsg{color:#999;font-size:14px;margin-top:8px}
  .root.tv .sublist{max-height:260px}
  .tg{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:9px 0;color:#ddd}
  .tg input{width:22px;height:22px;accent-color:#ff4500;flex:none}
  .actions{display:flex;gap:10px;margin-top:18px}
  .actions button{flex:1;border:0;border-radius:999px;padding:13px;font:700 15px system-ui,sans-serif;cursor:pointer}
  .actions .go{background:#ff4500;color:#fff}
  .actions .cancel{background:#333;color:#ddd;flex:0 0 34%}
  /* ---- 4-up mode ---- */
  .grid{position:absolute;inset:0;z-index:0;display:none;background:#000;touch-action:none;overflow:hidden}
  .root.multi .grid{display:block}
  .root.multi .scroller,.root.multi .info,.root.multi .tline{display:none}
  .tile{position:absolute;overflow:hidden;background:#000}
  .ghost{position:absolute;inset:0;z-index:3;pointer-events:none;transition:opacity .45s ease}
  .gc{position:absolute;left:6px;top:8px;z-index:2;pointer-events:none;font:600 11px system-ui,sans-serif;color:#fff;background:#0008;padding:2px 7px;border-radius:999px;display:none}
  .gc.show{display:block}
  .ghost .gc{display:none}
  .ghost.out{opacity:0}
  .ghost .cap,.ghost .tl,.ghost .snd{display:none}
  .tile .tl.bottom{top:auto;bottom:0}
  .tile.lift{z-index:3}
  .tcard{position:absolute;inset:0;z-index:1;background:#000;pointer-events:none;transition:transform .42s cubic-bezier(.5,0,.75,.2),opacity .42s ease-in}
  .tcard.fly-up{transform:translateY(-105%) rotate(-3deg);opacity:.85}
  .tcard.fly-left{transform:translateX(-105%) rotate(-4deg);opacity:.85}
  .tcard.fly-right{transform:translateX(105%) rotate(4deg);opacity:.85}
  .tcard.fly-down{transform:translateY(105%) rotate(3deg);opacity:.85}
  .tile,.tile *{-webkit-touch-callout:none;-webkit-user-select:none;user-select:none}
  .tile.zooming{transition:left .34s cubic-bezier(.2,.8,.2,1),top .34s cubic-bezier(.2,.8,.2,1),width .34s cubic-bezier(.2,.8,.2,1),height .34s cubic-bezier(.2,.8,.2,1)}
  .tile.zooming .m{width:100%!important;height:100%!important}
  .tile.zoomed::after{opacity:0!important}
  .tile::after{content:"";position:absolute;inset:0;box-shadow:inset 0 0 36px 4px rgba(255,255,255,.07),inset 0 0 0 1px rgba(255,255,255,.18);pointer-events:none;z-index:2;opacity:0;transition:opacity .4s ease}
  .tile.sel::after{opacity:1}
  .tile .cap{position:absolute;left:0;right:0;bottom:0;padding:20px 10px 8px;font-size:12px;line-height:1.3;background:linear-gradient(#0000,#000c);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;pointer-events:none;z-index:1}
  .tile .tl{position:absolute;left:0;top:0;height:2px;width:0;background:rgba(255,255,255,.22);z-index:1}
  .tile .snd{position:absolute;left:8px;bottom:36px;width:30px;height:30px;border-radius:50%;background:#000a;color:#fff;display:none;place-items:center;z-index:3;pointer-events:none}
  .tile .snd svg{width:17px;height:17px}
  .tile .snd.has{display:none}
  .tile.sel .snd.has.live{background:#ff4500}
  .root.tv .tile .snd{width:44px;height:44px;left:14px;bottom:64px}
  .root.tv .tile .snd svg{width:26px;height:26px}
  .tile .ph{font-size:13px}
  .tile iframe.tframe{position:absolute;left:0;top:26px;width:100%;height:calc(100% - 70px);border:0;background:#000}
  .root.tv .tile .cap{font-size:18px;padding:30px 16px 12px}
  .root.tv .tile .tl{height:3px}
  /* ---- TV mode ---- */
  .root.tv{font-size:20px}
  .root.tv .rail,.root.tv .top .btn{display:none}
  .root.tv .top{padding:24px 40px}
  .root.tv .chip{height:48px;font-size:20px;padding:0 20px}
  .root.tv .info{padding:60px 48px 32px}
  .root.tv .meta,.root.tv .stats{font-size:18px}
  .root.tv .title{font-size:28px;-webkit-line-clamp:2}
  .root.tv .bar{font-size:16px}
  .root.tv .toast{top:110px;font-size:20px;padding:12px 24px}
  .root.tv .note{bottom:200px;font-size:18px}
  .root.tv iframe.emb{top:90px;height:calc(100% - 300px)}
  .tvbar{position:absolute;left:0;right:0;bottom:0;display:none;justify-content:center;flex-wrap:wrap;gap:14px;padding:28px 40px 40px;background:linear-gradient(#0000,#000e 35%);z-index:4}
  .tvbar.show{display:flex}
  .root.baropen .info{visibility:hidden}
  .tvbar button{display:flex;flex-direction:column;align-items:center;gap:8px;min-width:120px;padding:16px 14px;border:0;border-radius:16px;background:#ffffff1f;color:#fff;font:600 17px system-ui,sans-serif;outline:none;transition:transform .12s}
  .tvbar button svg{width:34px;height:34px}
  .tvbar button.on{background:#ff4500aa}
  .tvbar button:focus{background:#fff;color:#000;transform:scale(1.08)}
  .root.tv .sheet{max-width:820px;font-size:20px;padding:32px}
  .root.tv .sh-title{font-size:28px}
  .root.tv .lbl{font-size:16px}
  .root.tv .chips button{font-size:20px;padding:12px 20px}
  .root.tv .field input{font-size:22px}
  .root.tv .tg{font-size:20px}
  .root.tv .actions button{font-size:22px;padding:18px}
  .root.tv .sheet button:focus,.root.tv .sheet input:focus{outline:4px solid #fff;outline-offset:3px}
  .root.tv .tg:focus-within{outline:4px solid #fff;outline-offset:2px;border-radius:10px}
  @media (max-height:520px){
    .btn{width:38px;height:38px}.btn svg{width:19px;height:19px}
    .rail{top:58px;bottom:96px;gap:6px}.rail .btn{width:38px;height:38px}
    .info{padding-top:24px}.title{-webkit-line-clamp:1}
    iframe.emb{top:52px;height:calc(100% - 150px)}
  }`;

  /* ------------------------------------------------------------------ *
   * Viewer state
   * ------------------------------------------------------------------ */
  const st = { items: [], seen: new Set(), after: null, loading: false, done: false, active: -1, open: false, gen: 0, cur: null, landLocked: false };
  let host, shadow, root, scroller, ui = {}, nearObs, actObs, idleTimer, toastTimer, flashTimer, prevOverflow = '';

  function build() {
    host = document.createElement('div');
    host.id = 'rsv-host';
    host.style.cssText = 'position:fixed;inset:0;z-index:2147483646;display:none;';
    shadow = host.attachShadow({ mode: 'open' });
    try {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(CSS);
      shadow.adoptedStyleSheets = [sheet];
    } catch (e) {
      const s = document.createElement('style'); s.textContent = CSS; shadow.appendChild(s);
    }
    root = el('div', 'root');
    setHTML(root, `
      <div class="scroller"></div>
      <div class="grid"></div>
      <div class="flash"></div>
      <div class="top ui">
        <button class="btn" data-a="close" title="Close (Esc)">${svg('close')}</button>
        <span class="sp"></span>
        <button class="chip" data-a="settings" title="Subreddit &amp; sort"><span class="feed"></span>${svg('tune')}</button>
      </div>
      <div class="rail ui">
        <button class="btn" data-a="fs" title="Full screen (F)">${svg('fs')}</button>
        <button class="btn" data-a="mute" title="Sound (M)">${svg('muted')}</button>
        <button class="btn" data-a="auto" title="Autoplay (A)">${svg('auto')}</button>
        <button class="btn" data-a="grid" title="4-up mode (G)">${svg('grid')}</button>
        <button class="btn" data-a="randsub" title="Random community from your list (X)">${svg('dice')}</button>
        <button class="btn" data-a="menu" title="More">${svg('dots')}</button>
      </div>
      <div class="tray">
        <button class="tb" data-a="rotr" title="Tap: rotate right \u00b7 hold: rotate left">${svg('rotr')}<span>Rotate</span></button>
        <button class="tb" data-a="land" title="Lock to landscape">${svg('land')}<span>Landscape</span></button>
        <button class="tb" data-a="fit" title="Fit / fill screen">${svg('fit')}<span>Fit / fill</span></button>
        <button class="tb" data-a="dl" title="Download (D)">${svg('dl')}<span>Download</span></button>
        <button class="tb" data-a="open" title="Open post">${svg('open')}<span>Open post</span></button>
        <button class="tb" data-a="listen" title="Listen mode: sound only, works with the screen off (L)">${svg('listen')}<span>Listen</span></button>
        <button class="tb" data-a="clean" title="Hide buttons">${svg('eye')}<span>Hide buttons</span></button>
      </div>
      <div class="info ui">
        <div class="meta"></div><div class="title"></div><div class="stats"></div>
        <div class="bar"><span class="t0">0:00</span><input type="range" min="0" max="1000" value="0"><span class="t1">0:00</span></div>
      </div>
      <div class="status"></div>
      <div class="tline ui"><div></div></div>
      <div class="tvbar">
        <button data-a="settings">${svg('tune')}<span>Feed</span></button>
        <button data-a="auto">${svg('auto')}<span>Autoplay</span></button>
        <button data-a="mute">${svg('sound')}<span>Sound</span></button>
        <button data-a="fs">${svg('fs')}<span>Full screen</span></button>
        <button data-a="grid">${svg('grid')}<span>4-up</span></button>
        <button data-a="randsub">${svg('dice')}<span>Random sub</span></button>
        <button data-a="rotr">${svg('rotr')}<span>Rotate</span></button>
        <button data-a="fit">${svg('fit')}<span>Fit / fill</span></button>
        <button data-a="open">${svg('open')}<span>Open post</span></button>
        <button data-a="close">${svg('close')}<span>Exit viewer</span></button>
      </div>
      <div class="loginbar"><span>Not logged in to Reddit</span><button class="li">Log in</button><button class="lx" aria-label="Not now">\u2715</button></div>
      <button class="tapsound" data-a="unlock">${svg('sound')}<span>Tap for sound</span></button>
      <div class="diag"></div>
      <div class="listen">
        <div class="l-art"></div>
        <div class="l-sub"></div>
        <div class="l-title"></div>
        <div class="l-bar"><div></div></div>
        <div class="l-ctl">
          <button data-a="l-prev" title="Previous">${svg('prev')}</button>
          <button data-a="l-toggle" class="l-main" title="Play / pause">${svg('pause')}</button>
          <button data-a="l-next" title="Next">${svg('next')}</button>
        </div>
        <div class="l-hint">You can turn the screen off. Skip from your lock screen or notifications.</div>
        <button class="l-stop" data-a="l-stop">Back to the viewer</button>
      </div>
      <div class="note"></div>
      <div class="toast"></div>
      <div class="sheet-wrap"><div class="sheet"></div></div>`);
    shadow.appendChild(root);
    document.documentElement.appendChild(host);

    const q = s => root.querySelector(s);
    scroller = q('.scroller');
    ui = {
      feed: q('.feed'), meta: q('.meta'), title: q('.title'), stats: q('.stats'), bar: q('.bar'), range: q('.bar input'),
      t0: q('.t0'), t1: q('.t1'), status: q('.status'), toast: q('.toast'), sheetWrap: q('.sheet-wrap'), sheet: q('.sheet'),
      flash: q('.flash'), tray: q('.tray'), menu: q('[data-a="menu"]'), fs: q('[data-a="fs"]'), auto: q('[data-a="auto"]'), tbar: q('.tline div'), note: q('.note'), tvbar: q('.tvbar'), grid: q('.grid'), tapsound: q('.tapsound'), loginbar: q('.loginbar'), diag: q('.diag'), mute: q('[data-a="mute"]'), land: q('[data-a="land"]'), fit: q('[data-a="fit"]'),
    };

    nearObs = new IntersectionObserver(es => es.forEach(e => (e.isIntersecting ? mount(e.target) : unmount(e.target))),
      { root: scroller, rootMargin: '200% 0px' });
    actObs = new IntersectionObserver(es => es.forEach(e => { if (e.isIntersecting) setActive(+e.target.dataset.i); }),
      { root: scroller, threshold: 0.6 });

    // after an automatic open, the first tap switches to full screen (browsers need a tap for that)
    root.addEventListener('click', e => {
      if (!st.fsOnTap) return;
      st.fsOnTap = false;
      if (fsEl() || e.target.closest('[data-a], .sheet-wrap, .loginbar')) return;
      e.stopPropagation();
      requestFs().catch(() => {});
    }, true);
    ['click', 'touchend', 'keydown'].forEach(ev => root.addEventListener(ev, unlockSound, true));
    document.addEventListener('keydown', () => { if (st.open) unlockSound(); }, true);
    root.addEventListener('click', onClick);
    // Track each touch so a swipe (vertical or gallery) is never mistaken for a tap
    root.addEventListener('pointerdown', e => {
      const g = e.target.closest && e.target.closest('.gal');
      st.tap = { x: e.clientX, y: e.clientY, t: Date.now(), top: scroller.scrollTop, g, left: g ? g.scrollLeft : 0, moved: false, tile: e.target.closest && e.target.closest('.tile') };
      st.tapWasHidden = root.classList.contains('clean') || root.classList.contains('idle');
      if (!st.tapWasHidden) poke();
    }, true);
    root.addEventListener('pointermove', e => {
      const p = st.tap;
      if (p && !p.moved && Math.hypot(e.clientX - p.x, e.clientY - p.y) > 10) p.moved = true;
    }, true);
    root.addEventListener('pointercancel', () => { if (st.tap) st.tap.moved = true; clearTimeout(st.lpTimer); }, true);
    // 4-up: long-press a tile to zoom it in or out
    root.addEventListener('pointerdown', e => {
      clearTimeout(st.lpTimer);
      const p = st.tap;
      const cellEl = !st.multi && e.target.closest && e.target.closest('.cell');
      if (cellEl && scroller.contains(cellEl) && !e.target.closest('[data-a], a, .ph button')) {
        // normal view: hold to go (back) to 4-up
        st.lpTimer = setTimeout(() => {
          if (st.multi || st.tap !== p || p.moved || S.filter === 'sound') return;
          p.long = true;
          try { if (navigator.vibrate) navigator.vibrate(12); } catch (er) { /* ignore */ }
          enterMulti();
        }, 450);
        return;
      }
      const tileEl = st.multi && e.target.closest && e.target.closest('.tile');
      if (!tileEl) return;
      st.lpTimer = setTimeout(() => {
        if (!st.multi || st.tap !== p || p.moved) return;
        const t = multi.tiles[+tileEl.dataset.t];
        if (!t) return;
        p.long = true;
        clearTimeout(st.tapTimer); st.lastTap = null;
        clearTimeout(multi.tapTimer);
        multi.lastTap = null;
        openSingle(t);
        try { if (navigator.vibrate) navigator.vibrate(12); } catch (er) { /* ignore */ }
      }, 450);
    }, true);
    root.addEventListener('pointerup', () => clearTimeout(st.lpTimer), true);
    // More tray: hold Rotate to turn left instead of right
    {
      const rb = ui.tray.querySelector('[data-a="rotr"]');
      let rt = null;
      rb.addEventListener('pointerdown', () => {
        st.rotHeld = false;
        clearTimeout(rt);
        rt = setTimeout(() => { st.rotHeld = true; rotate(-90); try { if (navigator.vibrate) navigator.vibrate(12); } catch (er) { /* ignore */ } }, 450);
      });
      ['pointerup', 'pointercancel', 'pointerleave'].forEach(ev => rb.addEventListener(ev, () => clearTimeout(rt)));
      rb.addEventListener('contextmenu', e => e.preventDefault());
    }
    // 4-up swipes also through touch events: some browsers (Firefox) cancel pointer events mid-swipe
    root.addEventListener('touchstart', e => {
      const tl = st.multi && e.touches.length === 1 && e.target.closest && e.target.closest('.tile');
      st.tswipe = tl ? { x: e.touches[0].clientX, y: e.touches[0].clientY, tile: tl } : null;
    }, { capture: true, passive: true });
    // stop the browser's own gestures (pull-to-refresh etc.) from swallowing tile swipes
    root.addEventListener('touchmove', e => { if (st.multi && st.tswipe) e.preventDefault(); }, { capture: true, passive: false });
    root.addEventListener('touchend', e => {
      const s0 = st.tswipe;
      st.tswipe = null;
      if (!s0 || !st.multi || !e.changedTouches.length) return;
      const c = e.changedTouches[0];
      if (tileSwipe(s0.tile, c.clientX - s0.x, c.clientY - s0.y)) st.tap = null;
    }, { capture: true, passive: true });
    root.addEventListener('contextmenu', e => { if (e.target.closest && e.target.closest('.tile, .cell')) e.preventDefault(); }, true);
    // 4-up: swipe sideways on a tile to skip it
    root.addEventListener('pointerup', e => {
      const p = st.tap;
      if (!st.multi || !p) return;
      const dx = e.clientX - p.x, dy = e.clientY - p.y;
      if (p.tile && tileSwipe(p.tile, dx, dy)) st.tap = null;
    }, true);
    ui.sheetWrap.addEventListener('click', e => { if (e.target === ui.sheetWrap && st.items.length) hideSheet(); });
    ui.range.addEventListener('input', () => {
      const v = st.cur;
      if (v && isFinite(v.duration)) v.currentTime = (ui.range.value / 1000) * v.duration;
    });
    window.addEventListener('resize', onResize);
    document.addEventListener('fullscreenchange', onFsChange);
    document.addEventListener('webkitfullscreenchange', onFsChange);
    document.addEventListener('keydown', onKey, true);
    // Back button: close the top-most thing first (control row, settings), then the viewer
    window.addEventListener('popstate', () => {
      if (!st.open) return;
      if (tvBarOpen() || ui.sheetWrap.classList.contains('show')) {
        if (tvBarOpen()) hideTvBar(); else if (st.items.length) hideSheet(); else { closeViewer(true); return; }
        try { history.pushState({ rsv: 1 }, ''); } catch (e) { /* ignore */ }
        return;
      }
      closeViewer(true);
    });
    document.addEventListener('keyup', onKeyUp, true);
    applyTv();
    root.style.setProperty('--fit', S.fit);
    updateMuteIcon(); updateFitIcon();
    ui.auto.classList.toggle('on', !!S.autoplay);
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) pauseTimer(); else resumeTimer();
      // back from logging in (in another tab): check again
      if (!document.hidden && st.loginPending) { st.loginPending = false; checkLogin(true); }
    });
    ui.loginbar.addEventListener('click', e => e.stopPropagation());
    ui.loginbar.querySelector('.li').addEventListener('click', () => { ui.loginbar.classList.remove('show'); openLogin(); });
    ui.loginbar.querySelector('.lx').addEventListener('click', () => { ui.loginbar.classList.remove('show'); st.loginDismissed = true; });
  }

  /* ------------------------------------------------------------------ *
   * Reddit account: are you logged in, log in, switch account
   * ------------------------------------------------------------------ */
  // Resolves to { name, modhash } when logged in, null when not, undefined if it couldn't tell
  async function whoAmI() {
    try {
      let j;
      if (ON_REDDIT) {
        const r = await fetch(`${location.origin}/api/me.json?raw_json=1`, { credentials: 'include' });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        j = await r.json();
      } else j = JSON.parse(await gmGet('https://www.reddit.com/api/me.json?raw_json=1'));
      const d = j && (j.data || j);
      return d && d.name ? { name: d.name, modhash: d.modhash || '' } : null;
    } catch (e) { return /HTTP 40[13]/.test(e.message) ? null : undefined; }
  }
  async function checkLogin(force) {
    if (st.meChecking) return st.meChecking;
    if (!force && st.me !== undefined) return st.me;
    st.meChecking = whoAmI().then(me => {
      st.meChecking = null;
      if (me === undefined) return st.me; // couldn't tell (network problem): don't nag
      const was = S.meName || '';
      st.me = me;
      const now = me ? me.name : '';
      if (now !== was) {
        // different account (or logged out): its communities list no longer applies
        S.meName = now; S.mySubs = []; S.mySubsAt = 0; save();
        if (was && now) toast('Logged in as u/' + now);
      }
      if (ui.loginbar) ui.loginbar.classList.toggle('show', !me && !st.loginDismissed && st.open && !ui.sheetWrap.classList.contains('show'));
      if (st.sheetAcct) st.sheetAcct();
      return me;
    });
    return st.meChecking;
  }
  const loginUrl = () => 'https://www.reddit.com/login/?dest=' +
    encodeURIComponent(ON_REDDIT ? location.origin + location.pathname : 'https://www.reddit.com/');
  function openLogin() {
    if (ON_REDDIT) {
      // log in in this tab, then come straight back to this page
      try { exitFs(); } catch (e) { /* ignore */ }
      location.href = loginUrl();
      return;
    }
    // the viewer page: log in in a new tab, and check again when you come back here
    st.loginPending = true;
    window.open(loginUrl(), '_blank', 'noopener');
  }
  // Log out of Reddit (old.reddit's logout form), so you can log in as someone else
  function logOut(me) {
    return new Promise(resolve => {
      if (!me || !me.modhash) return resolve(false);
      GM_xmlhttpRequest({
        method: 'POST', url: 'https://old.reddit.com/logout', timeout: 20000,
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        data: 'uh=' + encodeURIComponent(me.modhash) + '&top=off',
        onload: () => resolve(true), onerror: () => resolve(false), ontimeout: () => resolve(false),
      });
    });
  }
  async function switchAccount() {
    toast('Logging out\u2026');
    const me = await whoAmI();
    if (me) await logOut(me);
    const after = await whoAmI();
    if (after) {
      // Reddit didn't let the script log out: do it on Reddit's own page instead
      toast("Tap 'logout' at the top right, then log in with the other account");
      st.loginPending = true;
      if (ON_REDDIT) setTimeout(() => { location.href = 'https://old.reddit.com/'; }, 1500);
      else window.open('https://old.reddit.com/', '_blank', 'noopener');
      return;
    }
    st.me = null; S.meName = ''; S.mySubs = []; S.mySubsAt = 0; save();
    openLogin();
  }

  /* ------------------------------------------------------------------ *
   * Open / close / feed loading
   * ------------------------------------------------------------------ */
  function openViewer(auto) {
    if (auto && auto.type) auto = false; // called from a click
    if (!auto) setTimeout(unlockSound, 0);
    if (!host) build();
    if (st.open) return;
    st.open = true;
    host.style.display = 'block';
    pausePageMedia();
    setNoReferrer(true);
    clearInterval(st.pageMediaTimer);
    st.pageMediaTimer = setInterval(pausePageMedia, 2500); // Reddit may restart its player
    prevOverflow = document.documentElement.style.overflow;
    document.documentElement.style.overflow = 'hidden';
    try { history.pushState({ rsv: 1 }, ''); } catch (e) { /* ignore */ }
    sizeVars();
    const m = ON_REDDIT && location.pathname.match(/^\/r\/([A-Za-z0-9_+]+)/i);
    // on the Reddit front page, swipe your home feed (but an app launch keeps the last feed)
    const onHome = ON_REDDIT && /^\/(best|hot|new|top|rising)?\/?$/i.test(location.pathname);
    const fromUrl = (m && m[1]) || (onHome && (!auto || /^#swipe\b/i.test(location.hash)) ? HOME : null);
    checkLogin(false);
    // open in 4-up (split) mode if that's the setting (not in sound-only mode, which is one at a time)
    st.wantMulti = !!S.startMulti && S.filter !== 'sound';
    if (fromUrl && fromUrl.toLowerCase() !== cleanSub(S.sub).toLowerCase()) { S.sub = fromUrl; remember(fromUrl); save(); reset(); }
    else if (!st.items.length) { if (validSub(cleanSub(S.sub))) reset(); else showSheet(true); }
    else if (st.wantMulti) { st.wantMulti = false; enterMulti(); }
    else { const s = scroller.children[st.active]; if (s) activate(s); }
  }

  // Pause any video/audio on the Reddit page itself (its player sits inside page components)
  function pausePageMedia() {
    const walk = node => {
      node.querySelectorAll('video, audio').forEach(m => { if (!m.paused) { m.pause(); m._rsvPaused = true; } });
      node.querySelectorAll('*').forEach(e => { if (e.shadowRoot && e !== host && e !== launcher) walk(e.shadowRoot); });
    };
    try { walk(document); } catch (e) { /* ignore */ }
  }

  // Some video sites refuse files requested from another site's page. While the viewer is open,
  // ask the browser not to say which page a request comes from (restored on close).
  function setNoReferrer(on) {
    let mt = document.getElementById('rsv-referrer');
    if (on && !mt) {
      mt = document.createElement('meta');
      mt.id = 'rsv-referrer'; mt.name = 'referrer'; mt.content = 'no-referrer';
      (document.head || document.documentElement).appendChild(mt);
    } else if (!on && mt) mt.remove();
  }
  // 2) notice when Reddit's page itself blocks a file (the browser reports this to the page)
  const pageBlocked = new Map();
  document.addEventListener('securitypolicyviolation', e => {
    if (e.blockedURI) pageBlocked.set(e.blockedURI.split('?')[0], e.effectiveDirective || e.violatedDirective || 'blocked');
  });
  const blockedByPage = url => !!url && [...pageBlocked.keys()].some(k => k && url.split('?')[0].indexOf(k) === 0);

  function closeViewer(fromPop) {
    setNoReferrer(false);
    clearInterval(st.pageMediaTimer);
    if (!st.open) return;
    st.open = false;
    stopAuto();
    stopListening(true);
    exitMulti(true);
    if (fsEl()) exitFs();
    unlockLand();
    scroller.querySelectorAll('video').forEach(v => { v._wantPlay = false; v.pause(); });
    scroller.querySelectorAll('.cell').forEach(c => c._m && c._m.type === 'embed' && embedOff(c, c._m));
    host.style.display = 'none';
    if (ui.loginbar) ui.loginbar.classList.remove('show');
    if (ui.tray) { ui.tray.classList.remove('show'); ui.menu.classList.remove('on'); }
    document.documentElement.style.overflow = prevOverflow;
    if (!fromPop && history.state && history.state.rsv) { try { history.back(); } catch (e) { /* ignore */ } }
  }

  function reset() {
    st.gen++;
    Object.assign(st, { items: [], seen: new Set(), after: null, done: false, loading: false, active: -1, cur: null, mix: null });
    [...scroller.children].forEach(unmount);
    scroller.textContent = '';
    scroller.scrollTop = 0;
    updateFeedLabel(); updateInfo();
    loadMore();
    if (st.multi && S.filter === 'sound') exitMulti(true); // sound-only is one at a time
    if (st.multi) { multi.next = 0; multi.queue = []; cancelPrep(); newScene(); }
  }

  function passes(it) {
    if (S.hideNsfw && it.nsfw) return false;
    if (S.filter === 'image') return it.kind === 'image';
    if (S.filter === 'video') return it.kind === 'video';
    // sound only: Reddit videos that say they have sound, and RedGifs (checked when shown)
    if (S.filter === 'sound') return it.media.some(m => (m.vreddit && m.hasAudio) || (m.rg && m.rgAudio !== false));
    return true;
  }
  // in sound-only mode, move past a video that turns out to be silent
  function skipIfSilent(v) {
    if (S.filter !== 'sound' || st.multi || v !== st.cur || soundState(v) !== false || v._silentSkip) return;
    v._silentSkip = true;
    toast('No sound \u00b7 skipped');
    setTimeout(() => { if (v === st.cur) goTo(st.active + 1); }, 400);
  }

  async function loadMore() {
    if (st.loading || st.done) return;
    st.loading = true;
    const gen = st.gen;
    if (st.items.length) status('Loading more\u2026', true); else status('Loading ' + feedName(cleanSub(S.sub)) + '\u2026');
    try {
      let added = 0, pages = 0;
      while (!added && pages < (S.filter === 'sound' ? 12 : 6)) {
        const res = await fetchPage(st.after);
        if (gen !== st.gen) return;
        pages++;
        st.after = res.after;
        for (const it of res.items) {
          if (st.seen.has(it.id) || !passes(it)) continue;
          st.seen.add(it.id); addSlide(it); added++;
        }
        if (!st.after) {
          if (cleanSub(S.sub) === RANDOM) { st.mix = null; continue; } // random mix: pick 5 more communities
          st.done = true; break;
        }
      }
      if (!st.items.length) {
        status(st.done ? 'No matching images or videos in this listing.' : 'No matching media in the first few hundred posts.',
          false, st.done ? [['Change feed', 'settings']] : [['Keep looking', 'more'], ['Change feed', 'settings', 1]]);
      } else if (!added && !st.done) {
        status('No more matches yet', true, [['Keep looking', 'more']]);
      } else {
        status('');
        if (st.done && st.active === st.items.length - 1) toast('End of feed');
      }
      if (st.active < 0 && st.items.length && !st.multi) {
        if (st.wantMulti) { st.wantMulti = false; enterMulti(); } else setActive(0);
      }
      if (st.wantNext && added) { const sw = st.wantNext === 'swipe'; st.wantNext = false; setTimeout(() => goTo(st.active + 1, sw), 50); }
      else if (st.wantNext && st.done) { st.wantNext = false; toast('End of feed'); }
    } catch (e) {
      if (gen !== st.gen) return;
      status(`Couldn't load ${feedName(cleanSub(S.sub))} (${e.message}). Check the name, and that you're logged in to Reddit in this browser.`,
        false, [['Retry', 'more'], ['Change feed', 'settings', 1]]);
    } finally {
      if (gen === st.gen) st.loading = false;
    }
  }

  function addSlide(it) {
    const i = st.items.push(it) - 1;
    const s = el('div', 'slide');
    s.dataset.i = i;
    scroller.appendChild(s);
    nearObs.observe(s);
    actObs.observe(s);
  }

  /* ------------------------------------------------------------------ *
   * Slides: mount / unmount / activate
   * ------------------------------------------------------------------ */
  function mount(s) {
    if (s._mounted) return;
    s._mounted = true;
    const it = st.items[+s.dataset.i];
    s._gi = s._gi || 0;
    if (it.media[0].type === 'lazygallery') {
      s.appendChild(placeholder('Loading gallery\u2026'));
      resolveGallery(it.media[0].id).then(media => {
        if (!media.length) throw new Error('empty');
        it.media = media; it.kind = kindOf(media);
        if (s._mounted) { clearSlide(s); s._mounted = false; mount(s); if (+s.dataset.i === st.active) activate(s); }
      }).catch(() => {
        if (s._mounted) { clearSlide(s); s.appendChild(placeholder("Couldn't load this gallery.", it.permalink)); }
      });
      return;
    }
    if (it.media.length === 1) {
      const c = cell(it.media[0]); c.classList.add('solo'); s.appendChild(c);
    } else {
      const g = el('div', 'gal');
      it.media.forEach(m => g.appendChild(cell(m)));
      let t;
      g.addEventListener('scroll', () => {
        clearTimeout(t);
        t = setTimeout(() => {
          const gi = Math.round(g.scrollLeft / g.clientWidth);
          if (gi !== s._gi) { s._gi = gi; if (+s.dataset.i === st.active) activate(s); }
        }, 90);
      }, { passive: true });
      s.appendChild(g);
      if (s._gi) requestAnimationFrame(() => { g.scrollLeft = s._gi * g.clientWidth; });
    }
  }

  function unmount(s) {
    if (!s._mounted) return;
    s._mounted = false;
    clearSlide(s);
  }

  function clearSlide(s) {
    s.querySelectorAll('video').forEach(v => {
      v._wantPlay = false; v.pause();
      releaseAudio(v);
      v.removeAttribute('src'); try { v.load(); } catch (e) { /* ignore */ }
      if (st.cur === v) st.cur = null;
    });
    s.querySelectorAll('img').forEach(i => { if (i.src.startsWith('blob:')) URL.revokeObjectURL(i.src); });
    s.textContent = '';
  }

  function placeholder(text, link) {
    const p = el('div', 'ph');
    p.appendChild(el('div', null, text));
    if (link) { const a = el('a', null, 'Open on Reddit'); a.href = link; a.target = '_blank'; a.rel = 'noopener'; p.appendChild(a); }
    return p;
  }

  function cell(m) {
    const c = el('div', 'cell');
    c._m = m;
    if (m.type === 'embed') { c.appendChild(embedPh(m)); return c; }
    let e;
    if (m.type === 'image') {
      e = document.createElement('img');
      e.decoding = 'async';
      e.referrerPolicy = 'no-referrer';
      e.alt = '';
      e.addEventListener('load', () => { e._land = e.naturalWidth > e.naturalHeight * 1.15; applyRot(e); });
      e.addEventListener('error', () => blobRetry(e, m.src, c));
      e.src = m.src;
    } else {
      e = makeVideo(m, c);
    }
    e.classList.add('m');
    applyRot(e);
    c.appendChild(e);
    return c;
  }

  function blobRetry(e, url, c) {
    if (e._retried) { c.textContent = ''; c.appendChild(placeholder("Couldn't load this file.", url)); mediaFailed(c); return; }
    e._retried = true;
    gmGet(url, 'blob').then(b => { e.src = URL.createObjectURL(b); if (e._wantPlay) playV(e); })
      .catch(() => { c.textContent = ''; c.appendChild(placeholder("Couldn't load this file.", url)); mediaFailed(c); });
  }

  // Does this video have sound? true / false / null (not known yet)
  function soundState(v) {
    const m = v && v._m;
    if (!m) return false;
    if (m.vreddit || m.rg) {
      if (m.vreddit ? !m.hasAudio : m.rgAudio === false) return false;
      if (v._audioOk) return true;
      if (v._audioFailed) return false;
      return null;
    }
    if (v.readyState < 1) return null;
    if (typeof v.mozHasAudio === 'boolean') return v.mozHasAudio;            // Firefox
    if (v.audioTracks) return v.audioTracks.length > 0;                       // Safari
    if (typeof v.webkitAudioDecodedByteCount === 'number') {                   // Chrome
      if (v.webkitAudioDecodedByteCount > 0) return true;
      return v.currentTime > 1.5 ? false : null;
    }
    return null;
  }
  // re-check a video's sound status as it loads, then call back
  function watchSound(v, cb) {
    const check = () => {
      const s = soundState(v);
      if (s === true && !v._separate && v._m && !v._m.vreddit && !v._m.rg) separateSound(v);
      if (s !== v._snd) { v._snd = s; cb(); }
    };
    ['loadedmetadata', 'rsvsound', 'playing'].forEach(ev => v.addEventListener(ev, check));
    v.addEventListener('timeupdate', () => { if (v._snd == null) check(); });
    v._snd = undefined;
    check();
  }

  /* RedGifs: ask its public API for the original video file (Reddit's copy has no sound) */
  let rgToken = null;
  const rgCache = new Map();
  async function rgApi(path, retry) {
    if (!rgToken || retry) rgToken = JSON.parse(await gmGet('https://api.redgifs.com/v2/auth/temporary')).token;
    try {
      return JSON.parse(await gmGet('https://api.redgifs.com/v2/' + path, null, { headers: { Authorization: 'Bearer ' + rgToken } }));
    } catch (e) {
      if (!retry && /HTTP 40[13]/.test(e.message)) return rgApi(path, true);
      throw e;
    }
  }
  function redgifsInfo(id) {
    if (!rgCache.has(id)) {
      const p = rgApi('gifs/' + id).then(j => {
        const g = j.gif || {}, u = g.urls || {};
        if (!u.hd && !u.sd) throw new Error('no video');
        return { url: u.hd || u.sd, hasAudio: g.hasAudio !== false, w: g.width, h: g.height };
      });
      rgCache.set(id, p);
      p.catch(() => rgCache.delete(id));
    }
    return rgCache.get(id);
  }
  // If RedGifs' original files keep failing to play here, stop trying them for this visit
  const rgState = { fails: 0, blocked: false };
  function useRedgifs(v, m, onFail, preferPlayer) {
    const why = err => (err && err.message ? 'RedGifs: ' + err.message : 'RedGifs video unavailable');
    const backup = err => {
      if (err && err.type === 'error' && ++rgState.fails >= 2) rgState.blocked = true;
      if (m.rgUrl && blockedByPage(m.rgUrl)) rgState.pageBlocks = true;
      // normal view: RedGifs' own player (has sound) beats Reddit's silent copy
      if (preferPlayer) { onFail(why(err)); return; }
      m.rgAudio = false;
      releaseAudio(v); v._separate = false; v.muted = !!v._sm;
      v.dispatchEvent(new Event('rsvsound'));
      if (m.src && v.getAttribute('src') !== m.src) {
        // Reddit's preview copy (no sound); if that fails too, give up on the file
        v.addEventListener('error', () => onFail(why(err)), { once: true });
        v.src = m.src;
        if (v._wantPlay) v.play().catch(() => {});
      } else onFail(why(err));
    };
    if (rgState.blocked) { backup(new Error('original files are not playable here')); return; }
    redgifsInfo(m.rg).then(info => {
      m.rgAudio = info.hasAudio;
      v.addEventListener('error', backup, { once: true });
      v.addEventListener('playing', () => { rgState.fails = 0; }, { once: true });
      m.rgUrl = info.url;
      v.src = info.url;
      if (info.hasAudio) separateSound(v, info.url);
      if (v._wantPlay) v.play().catch(() => {});
    }).catch(backup);
  }

  // Last resort for RedGifs: their own embedded player, the same one Reddit's page uses
  function redgifsToEmbed(v, m, c) {
    m.embedTried = true;
    releaseAudio(v);
    v.pause(); v.removeAttribute('src');
    Object.assign(m, { type: 'embed', src: `https://www.redgifs.com/ifr/${m.rg}` });
    c.textContent = '';
    c.appendChild(embedPh(m));
    const sl = c.closest('.slide');
    if (sl && +sl.dataset.i === st.active) activate(sl);
  }

  /* Sound for videos with their own sound track (RedGifs, Imgur...) also goes through the
     reusable players, so the browser doesn't block it. The video itself stays muted. */
  const soundMuted = v => (v._separate ? !!v._sm : v.muted);
  function separateSound(v, url) {
    if (v._separate) return;
    v._sm = v.muted;
    v._separate = true;
    v.muted = true;
    attachAudio(v, [url || v.currentSrc || v.src]);
  }
  function setSound(v, muted) {
    if (!v._separate) { v.muted = muted; return; }
    v._sm = muted;
    v.muted = true;
    const a = v._audio;
    if (a && a._owner === v) {
      a.muted = muted;
      if (!muted && !v.paused && a.paused) { try { a.currentTime = v.currentTime; } catch (e) { /* ignore */ } playAudio(a); }
    }
  }

  function makeVideo(m, c) {
    const v = document.createElement('video');
    v.playsInline = true; v.setAttribute('playsinline', ''); v.setAttribute('webkit-playsinline', '');
    setSound(v, S.muted); v.preload = 'metadata';
    v.loop = !S.autoplay;
    v._m = m;
    v.addEventListener('loadedmetadata', () => { v._land = v.videoWidth > v.videoHeight * 1.15; applyRot(v); if (v === st.cur) updateProgress(); });
    v.addEventListener('timeupdate', () => { if (v === st.cur) updateProgress(); });
    v.addEventListener('ended', () => onVideoEnded(v));
    v._m = m;
    watchSound(v, () => { if (v === st.cur) { updateInfo(); if (soundState(v)) mutedHint(); skipIfSilent(v); } });
    if (m.vreddit) {
      useReddit(v, m);
    } else if (m.rg) {
      useRedgifs(v, m, why => (m.rg && !m.embedTried ? redgifsToEmbed(v, m, c) : failVideo(v, m, why)), true);
    } else {
      v.src = m.src;
      v.addEventListener('error', () => blobRetry(v, m.src, c), { once: true });
    }
    return v;
  }

  // Reddit keeps picture and sound in separate files. Play the picture in the <video>
  // and the sound in a hidden <audio> that follows it.
  const vGuesses = id => ['CMAF_720.mp4', 'DASH_720.mp4', 'CMAF_1080.mp4', 'DASH_1080.mp4', 'CMAF_480.mp4', 'DASH_480.mp4',
    'CMAF_360.mp4', 'DASH_360.mp4', 'CMAF_270.mp4', 'DASH_270.mp4', 'CMAF_240.mp4', 'DASH_240.mp4', 'CMAF_220.mp4', 'DASH_220.mp4',
    'DASH_96.mp4', 'DASH_720', 'DASH_480', 'DASH_360', 'DASH_240']
    .map(f => `https://v.redd.it/${id}/${f}`);
  const aGuesses = id => ['CMAF_AUDIO_128.mp4', 'CMAF_AUDIO_64.mp4', 'DASH_AUDIO_128.mp4', 'DASH_AUDIO_64.mp4', 'DASH_audio.mp4', 'audio']
    .map(f => `https://v.redd.it/${id}/${f}`);

  // Ask the server for the first two bytes of a file, just to see what it answers
  function probe(url) {
    return new Promise(res => {
      try {
        GM_xmlhttpRequest({ method: 'GET', url, headers: { Range: 'bytes=0-1' }, timeout: 10000,
          onload: r => res(r.status), onerror: () => res(0), ontimeout: () => res(0) });
      } catch (e) { res(0); }
    });
  }
  const whyFailed = st => (!st ? 'no answer from the server'
    : st === 200 || st === 206 ? 'the file is there but the browser couldn\u2019t play it'
    : `the server answered ${st}${st === 403 ? ' (refused)' : st === 404 ? ' (not found)' : st === 429 ? ' (too many requests, try again shortly)' : ''}`);

  // Give up on a video: say why, link to the post, and let autoplay / 4-up move on
  function failVideo(v, m, why) {
    const c = v.closest('.cell');
    if (c) {
      const sl = c.closest('.slide'), it = sl && st.items[+sl.dataset.i];
      c.textContent = '';
      c.appendChild(placeholder(`Couldn't load this video${why ? ': ' + why : ''}.`, it ? it.permalink : m.link));
      mediaFailed(c);
    }
    v.dispatchEvent(new Event('rsvfail'));
  }

  function useReddit(v, m) {
    v._sm = v.muted; v._separate = true; v.muted = true;
    let list = [], vi = -1, started = false;
    const tryNext = () => {
      if (++vi < list.length) { v.src = list[vi]; if (v._wantPlay) playV(v); return; }
      // last resort: Reddit's own lower-quality preview copy (same timing, so the sound still lines up)
      if (m.previewSrc && !v._triedPreview) { v._triedPreview = true; v.src = m.previewSrc; if (v._wantPlay) playV(v); return; }
      probe(list[0] || m.previewSrc || `https://v.redd.it/${m.id}/DASHPlaylist.mpd`).then(code => failVideo(v, m, whyFailed(code)));
    };
    v.addEventListener('error', () => { if (v.getAttribute('src')) tryNext(); });
    // Start with Reddit's own address for the file; without one, read the video's file list first
    const start = fromList => {
      if (started) return;
      started = true;
      list = [...new Set([m.src, fromList, ...vGuesses(m.id)].filter(Boolean))];
      tryNext();
    };
    const dash = resolveDash(m).catch(() => ({}));
    if (m.src) start();
    else { dash.then(d => start(d.video)); setTimeout(() => start(), 5000); }
    if (!m.hasAudio) return;
    dash.then(d => (d.audio ? [d.audio, ...aGuesses(m.id)] : aGuesses(m.id)))
      .then(lst => { if (v.getAttribute('src') !== null || v.isConnected) attachAudio(v, [...new Set(lst)]); });
  }

  // Reusable sound players. Firefox only lets sound start right after a tap, but once a
  // player has been allowed it stays allowed, so we keep and reuse the same few players.
  const audioPool = [];
  function newPlayer() { const a = new Audio(); a.preload = 'auto'; audioPool.push(a); return a; }
  function takeAudio(v) {
    const a = audioPool.find(x => !x._owner) || newPlayer();
    a._owner = v; a._want = false;
    return a;
  }
  function releaseAudio(v) {
    const a = v && v._audio;
    if (!a) return;
    v._audio = null;
    if (a._owner !== v) return;
    a._owner = null; a._want = false;
    a.onerror = a.onloadedmetadata = null;
    a.pause();
    a.removeAttribute('src');
    try { a.load(); } catch (e) { /* ignore */ }
  }
  function playAudio(a) {
    a._want = true;
    const p = a.play();
    if (p && p.catch) p.catch(err => { if (err && err.name === 'NotAllowedError' && !a.muted && a._owner) soundBlocked(true); });
  }
  function soundBlocked(on) {
    st.soundBlocked = on;
    if (!ui.tapsound) return;
    if (on) { if (!S.muted) ui.tapsound.classList.add('show'); return; }
    // hide a moment later, so the tap that hit the button doesn't land on the video underneath
    setTimeout(() => { if (!st.soundBlocked) ui.tapsound.classList.remove('show'); }, 450);
  }
  // Called on every tap/key press in the viewer: (re)start any sound that was blocked,
  // and get a few spare players allowed for later videos.
  function unlockSound() {
    // is this really a tap? (if the browser can't say, try again on every tap)
    const ua = navigator.userActivation;
    const sure = !!(ua && ua.isActive);
    const prime = a => {
      // a quick silent start/stop during the tap is enough for the browser to allow this player
      if (a._primed) return;
      if (sure) a._primed = true;
      const wasMuted = a.muted;
      a.muted = true;
      const p = a.play();
      a.pause();
      if (p && p.catch) p.catch(() => {});
      a.muted = wasMuted;
    };
    audioPool.forEach(a => {
      if (a._owner && a._want && a.paused && !a.muted) {
        if (sure) a._primed = true;
        try { a.currentTime = a._owner.currentTime; } catch (e) { /* ignore */ }
        a.play().catch(() => {});
      } else if (!(a._owner && !a.paused)) prime(a);
    });
    while (audioPool.length < 6) prime(newPlayer());
    if (listen.on && listen.el && listen.el.paused && listen.el.getAttribute('src')) listen.el.play().catch(() => {});
    // videos that were muted because their sound was blocked: unmute during this tap
    if (root) root.querySelectorAll('video').forEach(v => {
      if (!v._blockedSound) return;
      v._blockedSound = false;
      const t = v.closest('.tile');
      const want = t ? tileMuted(multi.tiles[+t.dataset.t]) : S.muted;
      if (!want) setSound(v, false);
    });
    soundBlocked(false);
  }

  function attachAudio(v, urls) {
    if (v._audio) return;
    const a = takeAudio(v);
    const mine = () => a._owner === v;
    a.muted = soundMuted(v);
    let ai = 0;
    a.onerror = () => {
      if (!mine() || !a.getAttribute('src')) return;
      if (++ai < urls.length) { a.src = urls[ai]; if (!v.paused) go(); }
      else { v._audioFailed = true; v.dispatchEvent(new Event('rsvsound')); }
    };
    a.onloadedmetadata = () => { if (mine()) { v._audioOk = true; v.dispatchEvent(new Event('rsvsound')); } };
    a.src = urls[0];
    v._audio = a;
    const sync = () => { if (mine() && Math.abs(a.currentTime - v.currentTime) > 0.3) { try { a.currentTime = v.currentTime; } catch (e) { /* ignore */ } } };
    function go() { if (!mine()) return; sync(); a.muted = soundMuted(v); playAudio(a); }
    v.addEventListener('play', go);
    v.addEventListener('playing', go);
    v.addEventListener('pause', () => { if (mine()) { a._want = false; a.pause(); } });
    v.addEventListener('waiting', () => { if (mine()) a.pause(); });
    v.addEventListener('seeked', sync);
    v.addEventListener('timeupdate', () => {
      if (!mine() || v.paused) return;
      sync();
      if (a.paused && !a.ended && !(st.soundBlocked && !a.muted)) playAudio(a);
    });
    v.addEventListener('volumechange', () => { if (mine()) a.volume = v.volume; });
    if (!v.paused) go();
  }

  function embedPh(m) {
    const p = placeholder('Embedded video');
    const a = el('a', null, 'Open source'); a.href = m.link || m.src; a.target = '_blank'; a.rel = 'noopener';
    p.appendChild(a);
    return p;
  }
  function embedOn(c, m) {
    if (c.querySelector('iframe')) return;
    c.textContent = '';
    const f = document.createElement('iframe');
    f.className = 'emb';
    f.allow = 'autoplay; fullscreen; encrypted-media; picture-in-picture';
    f.allowFullscreen = true;
    // YouTube refuses to play embeds that hide the page address
    f.referrerPolicy = m.yt ? 'strict-origin-when-cross-origin' : 'no-referrer';
    f.src = m.src;
    c.appendChild(f);
    if (m.yt) {
      const ce = st.curEmbed = { f, m, played: 0, dur: 0, live: false, ended: false, tries: 0 };
      // ask the YouTube player to report its state to us
      ce.hs = setInterval(() => {
        if (ce.live || ++ce.tries > 40 || !f.isConnected) { clearInterval(ce.hs); return; }
        try { f.contentWindow.postMessage(JSON.stringify({ event: 'listening', id: 1, channel: 'widget' }), '*'); } catch (e) { /* ignore */ }
      }, 250);
    }
    if (!st.embedHint) { st.embedHint = true; toast('Swipe above or below embedded players to move on'); }
  }
  function embedOff(c, m) {
    const f = c.querySelector('iframe');
    if (!f) return;
    if (st.curEmbed && st.curEmbed.f === f) { clearInterval(st.curEmbed.hs); st.curEmbed = null; }
    c.textContent = '';
    c.appendChild(embedPh(m));
  }

  const ytCmd = (f, func, args) => {
    try { f.contentWindow.postMessage(JSON.stringify({ event: 'command', func, args: args || [] }), '*'); } catch (e) { /* ignore */ }
  };
  window.addEventListener('message', e => {
    const ce = st.curEmbed;
    if (!ce || e.source !== ce.f.contentWindow || !/^https:\/\/www\.youtube(-nocookie)?\.com$/.test(e.origin)) return;
    let d;
    try { d = typeof e.data === 'string' ? JSON.parse(e.data) : e.data; } catch (err) { return; }
    if (!d || !d.event) return;
    if (!ce.live) {
      ce.live = true;
      clearInterval(ce.hs);
      stopAuto(); // the player will tell us when it ends, so drop the 60s fallback
      if (!S.muted) ytCmd(ce.f, 'unMute');
    }
    const info = d.info && typeof d.info === 'object' ? d.info : {};
    if (info.duration > 0) ce.dur = info.duration;
    const state = d.event === 'onStateChange' ? d.info : info.playerState;
    if (state === 1) ce.ended = false;
    if (state === 0 && !ce.ended) { ce.ended = true; onEmbedEnded(ce); }
  });
  function onEmbedEnded(ce) {
    if (!S.autoplay || !st.open) return;
    ce.played += ce.dur || 0;
    if (!ce.dur || ce.played + 0.05 >= S.slideSecs) advance();
    else { ytCmd(ce.f, 'seekTo', [0, true]); ytCmd(ce.f, 'playVideo'); }
  }

  function setActive(i) {
    if (st.multi || i === st.active || !st.items[i]) return;
    const prev = scroller.children[st.active];
    if (prev) deactivate(prev);
    st.active = i;
    const s = scroller.children[i];
    mount(s);
    activate(s);
    if (!st.done && i >= st.items.length - 6) loadMore();
    else if (st.done && i === st.items.length - 1) toast('End of feed');
  }

  function deactivate(s) {
    s.querySelectorAll('video').forEach(v => { v._wantPlay = false; v.pause(); });
    s.querySelectorAll('.cell').forEach(c => c._m && c._m.type === 'embed' && embedOff(c, c._m));
  }

  function activate(s) {
    if (st.multi) return;
    const gi = s._gi || 0;
    let curV = null;
    s.querySelectorAll('.cell').forEach((c, k) => {
      const v = c.querySelector('video');
      const m = c._m;
      if (k === gi) {
        if (v) { curV = v; setSound(v, S.muted); v._wantPlay = true; playV(v); }
        if (m && m.type === 'embed') embedOn(c, m);
      } else {
        if (v) { v._wantPlay = false; v.pause(); }
        if (m && m.type === 'embed') embedOff(c, m);
      }
    });
    st.cur = curV;
    if (curV) skipIfSilent(curV);
    stopAuto();
    if (S.autoplay && st.open) {
      const m = (s.querySelectorAll('.cell')[gi] || {})._m;
      if (curV) { curV._played = 0; curV.loop = false; }
      else if (m && m.type === 'embed') {
        // YouTube reports its own end; others (and YouTube if it never answers) get a fixed time
        if (!(m.yt && st.curEmbed && st.curEmbed.live)) startTimer(Math.max(EMBED_SECS, S.slideSecs));
      }
      else startTimer(S.slideSecs);
    }
    updateProgress();
    updateInfo();
    if (curV && soundState(curV)) mutedHint();
  }

  function playV(v) {
    const p = v.play();
    if (p && p.catch) {
      p.catch(err => {
        if (err && err.name === 'NotAllowedError' && !v.muted) {
          v.muted = true; v._blockedSound = true; soundBlocked(true);
          v.play().catch(() => {});
        }
      });
    }
  }

  function goTo(i, swipe) {
    if (i < 0) return;
    if (i >= st.items.length) {
      if (!st.done) { st.wantNext = swipe ? 'swipe' : true; loadMore(); } else toast('End of feed');
      return;
    }
    if (swipe && i === st.active + 1 && cardSwipe(i)) return;
    scroller.scrollTo({ top: i * scroller.clientHeight, behavior: 'smooth' });
  }

  // Autoplay's move to the next post: the finished post lifts off as a card and slides away,
  // revealing the next one already playing underneath.
  function cardSwipe(i) {
    const old = scroller.children[st.active];
    if (!old || !old.firstChild || !scroller.children[i] || st.swiping) return false;
    st.swiping = true;
    deactivate(old);
    const card = el('div', 'swipecard');
    const content = [...old.childNodes];
    content.forEach(n => card.appendChild(n)); // move (not copy) so the last frame stays on screen
    scroller.after(card);
    // jump to the next post underneath (it starts playing straight away)
    scroller.scrollTo({ top: i * scroller.clientHeight, behavior: 'instant' });
    setActive(i);
    requestAnimationFrame(() => requestAnimationFrame(() => card.classList.add('away')));
    setTimeout(() => {
      // put the old post back if it's still loaded, otherwise tidy it away
      if (old._mounted && !old.firstChild) content.forEach(n => old.appendChild(n));
      else card.querySelectorAll('video').forEach(v => { v.pause(); releaseAudio(v); v.removeAttribute('src'); try { v.load(); } catch (e) { /* ignore */ } });
      card.remove();
      st.swiping = false;
    }, 520);
    return true;
  }

  /* ------------------------------------------------------------------ *
   * Autoplay: pictures stay for S.slideSecs; videos play to the end and
   * loop until they've played for at least S.slideSecs, then move on.
   * ------------------------------------------------------------------ */
  const auto = { timer: 0, deadline: 0, dur: 0, left: 0 };

  function onVideoEnded(v) {
    if (v !== st.cur) return;
    if (!S.autoplay) { v.currentTime = 0; playV(v); return; }
    const d = isFinite(v.duration) && v.duration > 0 ? v.duration : 0;
    v._played = (v._played || 0) + d;
    if (!d || v._played + 0.05 >= S.slideSecs) advance();
    else { v.currentTime = 0; playV(v); }
  }

  // next picture in a gallery, otherwise next post
  function advance() {
    stopAuto();
    const { s, it, gi } = cur();
    if (!it) return;
    const g = s.querySelector('.gal');
    if (g && gi < it.media.length - 1) { g.scrollTo({ left: (gi + 1) * g.clientWidth, behavior: 'smooth' }); return; }
    goTo(st.active + 1, true);
  }

  function startTimer(secs) {
    stopAuto();
    st.imgPaused = false;
    auto.dur = auto.left = secs * 1000;
    resumeTimer();
  }
  function resumeTimer() {
    if (st.multi && st.open) multi.tiles.forEach(tResume);
    if (!auto.left || auto.timer || !st.open || st.imgPaused) return;
    auto.deadline = Date.now() + auto.left;
    auto.timer = setTimeout(() => { auto.timer = 0; auto.left = 0; advance(); }, auto.left);
    const b = ui.tbar;
    b.style.transition = 'none';
    b.style.width = ((1 - auto.left / auto.dur) * 100) + '%';
    void b.offsetWidth;
    b.style.transition = `width ${auto.left}ms linear`;
    b.style.width = '100%';
    b.parentNode.classList.add('show');
  }
  function pauseTimer() {
    if (st.multi) multi.tiles.forEach(tPause);
    if (!auto.timer) return;
    clearTimeout(auto.timer);
    auto.timer = 0;
    auto.left = Math.max(0, auto.deadline - Date.now());
    ui.tbar.style.transition = 'none';
    ui.tbar.style.width = ((1 - auto.left / auto.dur) * 100) + '%';
  }
  function stopAuto() {
    clearTimeout(auto.timer);
    auto.timer = 0; auto.left = 0;
    if (ui.tbar) ui.tbar.parentNode.classList.remove('show');
  }
  // a picture/video that failed to load shouldn't stall autoplay
  function mediaFailed(c) {
    const s = c.closest('.slide');
    if (S.autoplay && s && +s.dataset.i === st.active && (s._gi || 0) === [...s.querySelectorAll('.cell')].indexOf(c)) startTimer(Math.min(S.slideSecs, 3));
  }

  function setAutoplay(on) {
    S.autoplay = on; save();
    ui.auto.classList.toggle('on', on);
    scroller.querySelectorAll('video').forEach(v => { v.loop = !on; });
    const s = scroller.children[st.active];
    if (s) activate(s);
    if (!on) stopAuto();
    toast(on ? `Autoplay on: pictures ${S.slideSecs}s, short videos loop to ${S.slideSecs}s` : 'Autoplay off');
  }

  function cur() {
    if (st.multi) {
      const t = multi.tiles[multi.sel];
      return t && t.item ? { s: null, it: t.item, gi: t.mi, m: t.list[t.mi] } : {};
    }
    const s = scroller && scroller.children[st.active];
    const it = st.items[st.active];
    if (!s || !it) return {};
    const gi = Math.min(s._gi || 0, it.media.length - 1);
    return { s, it, gi, m: it.media[gi] };
  }

  /* ------------------------------------------------------------------ *
   * Info, progress, status, toasts
   * ------------------------------------------------------------------ */
  function updateFeedLabel() {
    const sort = (SORTS.find(x => x[0] === sortFor(isHome())) || ['', S.sort])[1];
    const time = timed(S.sort) ? ' \u00b7 ' + (TIMES.find(x => x[0] === S.t) || ['', S.t])[1] : '';
    const f = S.filter === 'image' ? ' \u00b7 Images' : S.filter === 'video' ? ' \u00b7 Videos' : S.filter === 'sound' ? ' \u00b7 Sound only' : '';
    ui.feed.textContent = `${cleanSub(S.sub) ? feedName(cleanSub(S.sub)) : 'r/\u2026'} \u00b7 ${sort}${time}${f}`;
  }

  function updateInfo() {
    const { it, gi } = cur();
    root.querySelector('.info').style.visibility = it ? '' : 'hidden';
    if (!it) return;
    ui.meta.textContent = [`r/${it.sub}`, it.author && `u/${it.author}`, ago(it.created), it.nsfw && 'NSFW'].filter(Boolean).join(' \u00b7 ');
    ui.title.textContent = it.title;
    const parts = [`\u25b2 ${fmt(it.score)}`, `${fmt(it.comments)} comments`];
    if (it.media.length > 1) parts.push(`${gi + 1} / ${it.media.length} in gallery`);
    if (st.cur) { const snd = soundState(st.cur); if (snd != null) parts.push(snd ? 'has sound' : 'no sound'); }
    parts.push(`#${st.active + 1}`);
    ui.stats.textContent = parts.join('  \u00b7  ');
  }

  function updateProgress() {
    const v = st.cur;
    const show = !!(v && isFinite(v.duration) && v.duration > 0);
    ui.bar.classList.toggle('show', show);
    if (!show) return;
    ui.range.value = Math.round((v.currentTime / v.duration) * 1000);
    ui.t0.textContent = mmss(v.currentTime);
    ui.t1.textContent = mmss(v.duration);
  }

  function status(text, small, buttons) {
    const s = ui.status;
    s.textContent = '';
    s.classList.toggle('show', !!text);
    s.classList.toggle('small', !!small);
    if (!text) return;
    s.appendChild(el('div', null, text));
    (buttons || []).forEach(([label, action, alt]) => {
      const b = el('button', alt ? 'alt' : null, label); b.dataset.a = action; s.appendChild(b);
    });
  }

  function toast(text) {
    if (!ui.toast) return;
    ui.toast.textContent = text;
    ui.toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => ui.toast.classList.remove('show'), 1800);
  }

  function flash(icon) {
    setHTML(ui.flash, svg(icon));
    ui.flash.classList.add('show');
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => ui.flash.classList.remove('show'), 350);
  }

  /* ------------------------------------------------------------------ *
   * Rotation, fit, sound, full screen
   * ------------------------------------------------------------------ */
  function applyRot(e) {
    const box = e.closest('.tile') || root;
    const portrait = box.clientHeight > box.clientWidth;
    const auto = S.autoRotate && e._land && portrait ? 90 : 0;
    const r = (((rotation + auto) % 360) + 360) % 360;
    e.style.setProperty('--r', r + 'deg');
    e.classList.toggle('side', r % 180 !== 0);
  }
  const rotateAll = () => root.querySelectorAll('.m').forEach(applyRot);

  function rotate(delta) {
    rotation = (((rotation + delta) % 360) + 360) % 360;
    rotateAll();
    toast(rotation ? `Rotated ${rotation}\u00b0` : 'Rotation reset');
  }

  function sizeVars() {
    root.style.setProperty('--cw', root.clientWidth + 'px');
    root.style.setProperty('--ch', root.clientHeight + 'px');
  }

  function onResize() {
    if (!st.open) return;
    sizeVars();
    if (st.multi) sizeTiles(true);
    rotateAll();
    requestAnimationFrame(() => { if (st.active >= 0 && !st.multi) scroller.scrollTop = st.active * scroller.clientHeight; });
  }

  function updateMuteIcon() { setHTML(ui.mute, svg(S.muted ? 'muted' : 'sound')); ui.mute.classList.toggle('on', !S.muted); }
  function updateFitIcon() { ui.fit.classList.toggle('on', S.fit === 'cover'); }

  const fsEl = () => document.fullscreenElement || document.webkitFullscreenElement;
  function requestFs() {
    const fn = host.requestFullscreen || host.webkitRequestFullscreen;
    if (!fn) return Promise.reject(new Error('unsupported'));
    try { return Promise.resolve(fn.call(host, { navigationUI: 'hide' })); } catch (e) { return Promise.reject(e); }
  }
  function exitFs() { const fn = document.exitFullscreen || document.webkitExitFullscreen; if (fn) { try { fn.call(document); } catch (e) { /* ignore */ } } }
  function toggleFs() {
    if (fsEl()) exitFs();
    else requestFs().catch(() => toast('Full screen not available in this browser'));
  }
  function onFsChange() {
    if (!host) return;
    const on = !!fsEl();
    setHTML(ui.fs, svg(on ? 'fsx' : 'fs'));
    if (!on) { unlockLand(); root.classList.remove('idle'); clearTimeout(idleTimer); }
    else poke();
    setTimeout(onResize, 120);
  }

  async function toggleLand() {
    if (st.landLocked) { unlockLand(); toast('Screen rotation unlocked'); return; }
    try {
      if (!fsEl()) await requestFs();
      await screen.orientation.lock('landscape');
      st.landLocked = true;
      ui.land.classList.add('on');
      toast('Locked to landscape');
    } catch (e) {
      toast('Landscape lock not supported here. Use the rotate buttons');
    }
  }
  function unlockLand() {
    if (!st.landLocked) return;
    st.landLocked = false;
    if (ui.land) ui.land.classList.remove('on');
    try { screen.orientation.unlock(); } catch (e) { /* ignore */ }
  }

  // In full screen, buttons fade out after 3s without touches
  let dimTimer;
  function poke() {
    root.classList.remove('idle', 'dim');
    clearTimeout(idleTimer);
    clearTimeout(dimTimer);
    const busy = () => ui.sheetWrap.classList.contains('show') || tvBarOpen() || trayOpen() || !st.open;
    if (root.classList.contains('tv')) {
      if (!busy()) idleTimer = setTimeout(() => { if (!busy()) root.classList.add('idle'); }, 4000);
    } else {
      // buttons go faint after 3s, then disappear after 6s; a tap on the screen brings them back
      dimTimer = setTimeout(() => { if (!busy()) root.classList.add('dim'); }, 3000);
      idleTimer = setTimeout(() => { if (!busy()) root.classList.add('idle'); }, 6000);
    }
  }

  function setMuted(m) {
    S.muted = m; save(); updateMuteIcon();
    if (m) soundBlocked(false);
    scroller.querySelectorAll('video').forEach(v => setSound(v, m));
    if (st.cur && !m) {
      if (st.cur.paused) playV(st.cur);
      // start the sound inside this tap so the browser allows it
      else if (st.cur._audio) { try { st.cur._audio.currentTime = st.cur.currentTime; } catch (e) { /* ignore */ } playAudio(st.cur._audio); }
    }
    if (st.curEmbed && st.curEmbed.live) ytCmd(st.curEmbed.f, m ? 'mute' : 'unMute');
    if (st.multi) { updateTileSound(); multi.tiles.forEach(tileBadge); }
    toast(m ? 'Sound off' : 'Sound on');
  }

  /* ------------------------------------------------------------------ *
   * Downloads
   * ------------------------------------------------------------------ */
  const safeName = s => s.replace(/[^\w.-]+/g, '_').slice(0, 120);
  function extOf(url, type) {
    if (type === 'video') return 'mp4';
    const m = (url || '').split('?')[0].match(/\.([a-z0-9]{3,4})$/i);
    return m ? m[1].toLowerCase().replace('jpeg', 'jpg') : 'jpg';
  }

  // Fetch the file ourselves and hand the browser a local copy to save.
  async function fetchBytes(url, label) {
    const buf = await gmGet(url, 'arraybuffer', {
      timeout: 0,
      onprogress: e => { if (e.lengthComputable && e.total) toast(`${label} ${Math.round((e.loaded / e.total) * 100)}%`); },
    });
    return new Uint8Array(buf); // copy into this page's memory
  }

  function saveBytes(bytes, name, type) {
    const blob = new Blob([bytes], { type });
    const u = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = u; a.download = name; a.rel = 'noopener'; a.style.display = 'none';
    (document.body || document.documentElement).appendChild(a);
    a.click();
    setTimeout(() => { a.remove(); URL.revokeObjectURL(u); }, 120000);
  }

  function gmDownload(url, name) {
    return new Promise((resolve, reject) => {
      if (typeof GM_download !== 'function') { reject(new Error('not available')); return; }
      try { GM_download({ url, name, saveAs: false, onload: resolve, onerror: e => reject(new Error((e && e.error) || 'failed')), ontimeout: () => reject(new Error('timed out')) }); }
      catch (e) { reject(e); }
    });
  }

  // Message with buttons; stays up for a while because downloads can be slow
  let noteTimer;
  function note(text, buttons, ms) {
    const n = ui.note;
    n.textContent = '';
    n.appendChild(el('span', null, text));
    (buttons || []).forEach(([label, fn, alt]) => {
      const b = el('button', alt ? 'alt' : null, label);
      b.addEventListener('click', ev => { ev.stopPropagation(); hideNote(); fn(); });
      n.appendChild(b);
    });
    n.classList.add('show');
    clearTimeout(noteTimer);
    noteTimer = setTimeout(hideNote, ms || 9000);
  }
  function hideNote() { ui.note.classList.remove('show'); }

  // Fallbacks the user can pick if the main way didn't produce a file
  function offerFallbacks(url, name, msg) {
    note(msg || 'Nothing in Downloads?', [
      ['Try other method', () => gmDownload(url, name).then(() => toast('Saved'), e => {
        note(`That failed too (${e.message}).`, [['Open file', () => window.open(url, '_blank')]], 12000);
      })],
      ['Open file', () => window.open(url, '_blank'), 1],
    ], 12000);
  }

  async function pickWorking(urls, label) {
    let err;
    for (const u of urls) {
      try { return { url: u, bytes: await fetchBytes(u, label) }; } catch (e) { err = e; }
    }
    throw err || new Error('not found');
  }

  async function download() {
    const { it, gi, m } = cur();
    if (!m) return;
    if (m.type === 'embed' && !m.rg) { window.open(m.link || m.src, '_blank'); toast('Embedded video: opened the source page'); return; }
    if (m.type === 'lazygallery') { toast('Gallery still loading'); return; }
    if (st.downloading) { toast('Already downloading\u2026'); return; }
    st.downloading = true;
    const base = safeName(`${it.sub}_${it.id}${it.media.length > 1 ? '_' + (gi + 1) : ''}`);
    let url = m.full || m.src, name = `${base}.${extOf(url, m.type)}`;
    if (m.rg) {
      const keep = m.type === 'embed' ? null : url; // an embedded player's address is a web page, not a video
      try { url = (await redgifsInfo(m.rg)).url; } catch (e) { url = keep; }
    }
    try {
      if (m.vreddit) {
        toast('Preparing video\u2026');
        let d = {};
        try { d = await resolveDash(m); } catch (e) { /* use guesses */ }
        const vid = await pickWorking([d.video, m.src, ...vGuesses(m.id)].filter(Boolean), 'Video');
        url = vid.url; name = base + '.mp4';
        let out = vid.bytes;
        if (m.hasAudio) {
          let aud = null;
          try { aud = await pickWorking([...new Set([d.audio, ...aGuesses(m.id)].filter(Boolean))], 'Audio'); } catch (e) { /* silent video */ }
          if (aud) {
            try { out = MP4.merge(vid.bytes, aud.bytes); }
            catch (e) {
              saveBytes(aud.bytes, base + '_audio.m4a', 'audio/mp4');
              toast("Couldn't combine sound and picture, so saved them as two files");
            }
          }
        }
        saveBytes(out, name, 'video/mp4');
      } else {
        const r = await pickWorking([url, m.type === 'embed' ? null : m.src].filter((x, i, a) => x && a.indexOf(x) === i), 'Downloading');
        if (m.rg) name = base + '.mp4';
        url = r.url;
        saveBytes(r.bytes, name, m.type === 'video' || m.rg ? 'video/mp4' : 'image/' + (extOf(url, m.type) === 'jpg' ? 'jpeg' : extOf(url, m.type)));
      }
      note('Saved to Downloads.', [['Not there?', () => offerFallbacks(url, name, 'Try another way:'), 1]], 7000);
    } catch (e) {
      offerFallbacks(url, name, `Download failed (${e.message}).`);
    } finally {
      st.downloading = false;
    }
  }

  /* ------------------------------------------------------------------ *
   * MP4 merge: put Reddit's separate video and audio files into one .mp4
   * (handles both fragmented/DASH files and ordinary MP4s)
   * ------------------------------------------------------------------ */
  /*MUX-START*/
  const MP4 = (() => {
    const CONTAINERS = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'mvex', 'moof', 'traf', 'edts', 'dinf']);
    const dv = u => new DataView(u.buffer, u.byteOffset, u.byteLength);
    const typeAt = (u, p) => String.fromCharCode(u[p + 4], u[p + 5], u[p + 6], u[p + 7]);

    function parse(u, start, end) {
      const d = dv(u), out = [];
      let p = start == null ? 0 : start;
      end = end == null ? u.length : end;
      while (p + 8 <= end) {
        let size = d.getUint32(p), hdr = 8;
        if (size === 1) { size = Number(d.getBigUint64(p + 8)); hdr = 16; } else if (size === 0) size = end - p;
        if (size < hdr || p + size > end) throw new Error('bad mp4');
        out.push({ type: typeAt(u, p), start: p, end: p + size, hdr });
        p += size;
      }
      return out;
    }
    const kids = (u, b) => parse(u, b.start + b.hdr, b.end);
    const one = (list, type) => list.find(b => b.type === type);
    const path = (u, b, ...types) => { for (const t of types) { b = b && one(kids(u, b), t); } return b; };

    function box(type, parts) {
      let len = 8;
      parts.forEach(x => { len += x.length; });
      const out = new Uint8Array(len);
      dv(out).setUint32(0, len);
      for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
      let o = 8;
      parts.forEach(x => { out.set(x, o); o += x.length; });
      return out;
    }
    function concat(parts) {
      let len = 0;
      parts.forEach(x => { len += x.length; });
      const out = new Uint8Array(len);
      let o = 0;
      parts.forEach(x => { out.set(x, o); o += x.length; });
      return out;
    }
    const copy = (u, b) => u.slice(b.start, b.end);

    function trackInfo(u, moov) {
      const trak = one(kids(u, moov), 'trak');
      const tkhd = one(kids(u, trak), 'tkhd');
      const mdhd = path(u, trak, 'mdia', 'mdhd');
      return {
        id: dv(u).getUint32(tkhd.start + (u[tkhd.start + 8] ? 28 : 20)),
        ts: dv(u).getUint32(mdhd.start + (u[mdhd.start + 8] ? 28 : 20)),
      };
    }

    // change one track number to another everywhere it appears
    function renumber(u, list, from, to) {
      const d = dv(u);
      for (const b of list) {
        if (CONTAINERS.has(b.type)) renumber(u, kids(u, b), from, to);
        let off = -1;
        if (b.type === 'tkhd') off = b.start + (u[b.start + 8] ? 28 : 20);
        else if (b.type === 'trex' || b.type === 'tfhd') off = b.start + 12;
        if (off >= 0 && d.getUint32(off) === from) d.setUint32(off, to);
      }
    }

    function movieHeader(a, moovA, b, moovB, nextId) {
      const mA = one(kids(a, moovA), 'mvhd'), mB = one(kids(b, moovB), 'mvhd');
      const c = copy(a, mA), d = dv(c), v1 = c[8] === 1;
      const dB = dv(b), bv1 = b[mB.start + 8] === 1;
      const tsA = d.getUint32(v1 ? 28 : 20), durA = v1 ? Number(d.getBigUint64(32)) : d.getUint32(24);
      const tsB = dB.getUint32(mB.start + (bv1 ? 28 : 20));
      const durB = bv1 ? Number(dB.getBigUint64(mB.start + 32)) : dB.getUint32(mB.start + 24);
      const dur = Math.max(durA, Math.round((durB * tsA) / (tsB || 1)));
      if (v1) d.setBigUint64(32, BigInt(dur)); else d.setUint32(24, Math.min(dur, 0xffffffff));
      d.setUint32(c.length - 4, nextId);
      return c;
    }

    function fragments(u, ts, list) {
      const out = [];
      for (let i = 0; i < list.length; i++) {
        if (list[i].type !== 'moof') continue;
        const moof = list[i], mdat = list[i + 1];
        if (!mdat || mdat.type !== 'mdat') throw new Error('unexpected layout');
        const traf = one(kids(u, moof), 'traf');
        const tfhd = one(kids(u, traf), 'tfhd'), tfdt = one(kids(u, traf), 'tfdt');
        if (u[tfhd.start + 11] & 1) throw new Error('absolute offsets');
        let t = 0;
        if (tfdt) t = u[tfdt.start + 8] ? Number(dv(u).getBigUint64(tfdt.start + 12)) : dv(u).getUint32(tfdt.start + 12);
        out.push({ moof: copy(u, moof), mdat: u.subarray(mdat.start, mdat.end), t: t / ts });
      }
      return out;
    }

    function merge(a, b) {
      b = b.slice();
      const A = parse(a), B = parse(b);
      const ftyp = one(A, 'ftyp'), moovA = one(A, 'moov'), moovB = one(B, 'moov');
      if (!moovA || !moovB) throw new Error('not mp4');
      const ia = trackInfo(a, moovA), ib = trackInfo(b, moovB);
      const idB = ib.id === ia.id ? ia.id + 1 : ib.id;
      if (idB !== ib.id) renumber(b, B, ib.id, idB);
      const nextId = Math.max(ia.id, idB) + 1;
      const kA = kids(a, moovA), kB = kids(b, moovB);
      const trakA = kA.filter(x => x.type === 'trak'), trakB = kB.filter(x => x.type === 'trak');
      if (trakA.length !== 1 || trakB.length !== 1) throw new Error('unexpected tracks');
      const others = kA.filter(x => !['mvhd', 'trak', 'mvex'].includes(x.type)).map(x => copy(a, x));
      const head = ftyp ? [copy(a, ftyp)] : [];
      const fragA = A.some(x => x.type === 'moof'), fragB = B.some(x => x.type === 'moof');
      if (fragA !== fragB) throw new Error('mixed formats');

      if (fragA) {
        const mvexA = one(kA, 'mvex'), mvexB = one(kB, 'mvex');
        if (!mvexA || !mvexB) throw new Error('missing mvex');
        const mvex = box('mvex', [
          ...kids(a, mvexA).filter(x => x.type === 'trex').map(x => copy(a, x)),
          ...kids(b, mvexB).filter(x => x.type === 'trex').map(x => copy(b, x)),
        ]);
        const moov = box('moov', [movieHeader(a, moovA, b, moovB, nextId), copy(a, trakA[0]), copy(b, trakB[0]), mvex, ...others]);
        const frags = [...fragments(a, ia.ts, A), ...fragments(b, ib.ts, B)].sort((x, y) => x.t - y.t);
        const parts = [...head, moov];
        frags.forEach((f, i) => {
          const mfhd = one(kids(f.moof, { start: 0, end: f.moof.length, hdr: 8 }), 'mfhd');
          if (mfhd) dv(f.moof).setUint32(mfhd.start + 12, i + 1);
          parts.push(f.moof, f.mdat);
        });
        return concat(parts);
      }

      // ordinary MP4: copy each file's media data after a new moov, then fix the chunk offsets
      const restA = A.filter(x => !['ftyp', 'moov'].includes(x.type));
      const restB = B.filter(x => !['ftyp', 'moov'].includes(x.type));
      let moov = box('moov', [movieHeader(a, moovA, b, moovB, nextId), copy(a, trakA[0]), copy(b, trakB[0]), ...others]);
      let pos = head.reduce((n, x) => n + x.length, 0) + moov.length;
      const mapFor = rest => rest.map(x => { const r = { s: x.start, e: x.end, d: pos }; pos += x.end - x.start; return r; });
      const mapA = mapFor(restA), mapB = mapFor(restB);
      const fix = (map, off) => {
        const r = map.find(x => off >= x.s && off < x.e);
        if (!r) throw new Error('offset outside media');
        return r.d + (off - r.s);
      };
      const traks = kids(moov, { start: 0, end: moov.length, hdr: 8 }).filter(x => x.type === 'trak');
      traks.forEach((t, k) => {
        const map = k === 0 ? mapA : mapB;
        const stbl = path(moov, t, 'mdia', 'minf', 'stbl');
        const co = one(kids(moov, stbl), 'stco') || one(kids(moov, stbl), 'co64');
        if (!co) throw new Error('no chunk table');
        const d = dv(moov), n = d.getUint32(co.start + 12);
        for (let i = 0; i < n; i++) {
          if (co.type === 'stco') {
            const o = co.start + 16 + i * 4, v = fix(map, d.getUint32(o));
            if (v > 0xffffffff) throw new Error('file too large');
            d.setUint32(o, v);
          } else {
            const o = co.start + 16 + i * 8;
            d.setBigUint64(o, BigInt(fix(map, Number(d.getBigUint64(o)))));
          }
        }
      });
      return concat([...head, moov, ...restA.map(x => a.subarray(x.start, x.end)), ...restB.map(x => b.subarray(x.start, x.end))]);
    }

    return { merge };
  })();
  /*MUX-END*/

  /* ------------------------------------------------------------------ *
   * Settings sheet
   * ------------------------------------------------------------------ */
  /* ------------------------------------------------------------------ *
   * Communities you've joined (needs you logged in to Reddit in this browser)
   * Saved for 6 hours; "Refresh" reloads it.
   * ------------------------------------------------------------------ */
  async function loadMySubs(force) {
    if (!force && S.mySubs && S.mySubs.length && Date.now() - (S.mySubsAt || 0) < 6 * 3600e3) return S.mySubs;
    const names = new Set();
    let err = null;
    try {
      let after = '', pages = 0;
      do {
        const qs = `limit=100&raw_json=1${after ? '&after=' + after : ''}`;
        let j;
        if (ON_REDDIT) {
          const r = await fetch(`${location.origin}/subreddits/mine/subscriber.json?${qs}`, { credentials: 'include' });
          if (!r.ok) throw new Error('HTTP ' + r.status);
          j = await r.json();
        } else j = JSON.parse(await gmGet(`https://www.reddit.com/subreddits/mine/subscriber.json?${qs}`));
        (j.data.children || []).forEach(c => { if (c.data && c.data.display_name) names.add(c.data.display_name); });
        after = j.data.after;
        pages++;
      } while (after && pages < 20);
    } catch (e) { err = e; }
    if (!names.size) {
      // backup: read the list from old.reddit.com's page
      try {
        let after = '', pages = 0;
        do {
          const html = await gmGet(`https://old.reddit.com/subreddits/mine/subscriber/?limit=100${after ? '&after=' + after : ''}`);
          const doc = new DOMParser().parseFromString(H(html), 'text/html');
          const things = [...doc.querySelectorAll('#siteTable > .thing')];
          things.forEach(t => {
            const a = t.querySelector('a.title');
            const m = a && (a.getAttribute('href') || '').match(/\/r\/([A-Za-z0-9_]+)/);
            if (m) names.add(m[1]);
          });
          const last = things[things.length - 1];
          after = doc.querySelector('.next-button a') && last ? last.getAttribute('data-fullname') : null;
          pages++;
        } while (after && pages < 20);
      } catch (e) { err = err || e; }
    }
    if (!names.size) throw new Error(err ? err.message : 'none found. Are you logged in to Reddit in this browser?');
    S.mySubs = [...names].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
    S.mySubsAt = Date.now();
    save();
    return S.mySubs;
  }
  // Jump to a random community from your list (never the one you're on)
  async function randomSub() {
    let list;
    try { list = await loadMySubs(false); } catch (e) { toast("Couldn't load your communities: " + e.message); return; }
    const now = cleanSub(S.sub).toLowerCase();
    const options = list.filter(n => n.toLowerCase() !== now);
    if (!options.length) { toast('No other communities in your list'); return; }
    const pick = options[Math.floor(Math.random() * options.length)];
    S.sub = pick;
    remember(pick);
    save();
    toast('\ud83c\udfb2 r/' + pick);
    if (listen.on) { listen.gen++; reset(); playFrom(0, 1); } // keep listening, in the new community
    else reset();
  }

  function pickMix(list, n) {
    const a = (list || []).slice();
    for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
    return a.slice(0, n || 5);
  }

  function remember(sub) {
    S.recent = [sub, ...(S.recent || []).filter(x => x.toLowerCase() !== sub.toLowerCase())].slice(0, 8);
  }

  function showSheet(first) {
    const sh = ui.sheet;
    sh.textContent = '';
    const draft = Object.assign({}, S);

    {
      const head = el('div', 'sh-head');
      head.appendChild(el('div', 'sh-title', first ? 'Which feed?' : 'Feed settings'));
      const x = el('button', 'sh-x');
      x.title = 'Close';
      setHTML(x, svg('close'));
      // with nothing loaded yet there's nothing to go back to, so close the viewer
      x.addEventListener('click', () => { if (st.items.length) hideSheet(); else { hideSheet(); closeViewer(); } });
      head.appendChild(x);
      sh.appendChild(head);
    }
    const field = el('div', 'field');
    const prefix = el('b', null, 'r/');
    field.appendChild(prefix);
    const inp = document.createElement('input');
    const shown = sub => (sub === HOME ? 'home' : sub === RANDOM ? 'random mix' : sub);
    Object.assign(inp, { type: 'text', value: shown(cleanSub(draft.sub)), placeholder: 'subreddit, e.g. aww or aww+pics' });
    const onInput = () => {
      const home = cleanSub(inp.value) === HOME;
      prefix.style.display = home || cleanSub(inp.value) === RANDOM ? 'none' : '';
      if (bestBtn) bestBtn.style.display = home ? '' : 'none';
    };
    inp.addEventListener('input', onInput);
    let bestBtn = null;
    inp.setAttribute('autocapitalize', 'off'); inp.setAttribute('autocorrect', 'off'); inp.spellcheck = false;
    inp.setAttribute('enterkeyhint', 'go');
    inp.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); apply(); } });
    field.appendChild(inp);
    sh.appendChild(field);

    const picks = [HOME, 'popular', 'all'];
    const recents = (S.recent || []).filter(r => !picks.includes(r));
    sh.appendChild(el('div', 'lbl', recents.length ? 'Quick picks & recent' : 'Quick picks'));
    const row = el('div', 'chips');
    [...picks, ...recents].forEach(r => {
      const b = el('button', null, feedName(r));
      b.addEventListener('click', () => { inp.value = shown(r); apply(); });
      row.appendChild(b);
    });
    sh.appendChild(row);

    // Your communities: random picks, search, and the full list
    sh.appendChild(el('div', 'lbl', 'Your communities'));
    const comm = el('div');
    sh.appendChild(comm);
    const renderComm = (list, msg) => {
      comm.textContent = '';
      const top = el('div', 'chips');
      const rnd = el('button', null, '\ud83c\udfb2 Random sub');
      rnd.addEventListener('click', () => { if (list.length) { inp.value = list[Math.floor(Math.random() * list.length)]; apply(); } });
      const mix = el('button', null, '\ud83c\udfb2 Random mix');
      mix.addEventListener('click', () => { inp.value = 'random mix'; apply(); });
      const ref = el('button', null, '\u21bb Refresh list');
      ref.addEventListener('click', () => {
        renderComm([], 'Loading your communities\u2026');
        loadMySubs(true).then(l => renderComm(l), e => renderComm([], "Couldn't load your communities: " + e.message));
      });
      if (list.length) top.append(rnd, mix);
      top.append(ref);
      comm.appendChild(top);
      if (msg) { comm.appendChild(el('div', 'submsg', msg)); return; }
      const find = document.createElement('input');
      Object.assign(find, { type: 'text', className: 'subfind', placeholder: `Search your ${list.length} communities` });
      find.setAttribute('autocapitalize', 'off'); find.spellcheck = false;
      const box = el('div', 'chips sublist');
      const draw = () => {
        box.textContent = '';
        const q = find.value.trim().toLowerCase();
        list.filter(n => !q || n.toLowerCase().includes(q)).forEach(n => {
          const b = el('button', null, 'r/' + n);
          b.addEventListener('click', () => { inp.value = n; apply(); });
          box.appendChild(b);
        });
      };
      find.addEventListener('input', draw);
      draw();
      comm.append(find, box);
    };
    renderComm(S.mySubs || [], (S.mySubs || []).length ? null : 'Loading your communities\u2026');
    loadMySubs(false).then(l => { if (sh.contains(comm)) renderComm(l); },
      e => { if (sh.contains(comm) && !(S.mySubs || []).length) renderComm([], "Couldn't load your communities: " + e.message); });

    // options (not the feed itself) take effect as soon as they're changed
    const setOption = (key, val) => {
      draft[key] = val;
      if (S[key] === val) return;
      S[key] = val;
      save();
      if (key === 'autoplay') { scroller.querySelectorAll('video').forEach(v => { v.loop = !S.autoplay; }); ui.auto.classList.toggle('on', !!S.autoplay); st.sheetReactivate = true; }
      if (key === 'slideSecs') st.sheetReactivate = true;
      if (key === 'autoRotate') rotateAll();
      if (key === 'tv') applyTv(true);
      if (key === 'hideNsfw') st.sheetReload = true;
      toast('Saved');
    };
    const group = (label, opts, key, onPick, instant) => {
      const wrap = el('div');
      wrap.appendChild(el('div', 'lbl', label));
      const row = el('div', 'chips');
      opts.forEach(([v, text]) => {
        const b = el('button', draft[key] === v ? 'sel' : null, text);
        b.addEventListener('click', () => {
          if (instant) setOption(key, v); else draft[key] = v;
          row.querySelectorAll('button').forEach(x => x.classList.toggle('sel', x === b));
          if (onPick) onPick();
        });
        row.appendChild(b);
      });
      wrap.appendChild(row);
      sh.appendChild(wrap);
      return wrap;
    };
    let timeRow;
    const sortRow = group('Sort by', SORTS, 'sort', () => { timeRow.style.display = timed(draft.sort) ? '' : 'none'; });
    bestBtn = sortRow.querySelector('button');
    onInput();
    timeRow = group('Time range', TIMES, 't');
    timeRow.style.display = timed(draft.sort) ? '' : 'none';
    group('Show', FILTERS, 'filter');

    // Reddit account
    sh.appendChild(el('div', 'lbl', 'Reddit account'));
    const acct = el('div', 'acct');
    sh.appendChild(acct);
    const drawAcct = () => {
      acct.textContent = '';
      const row = el('div', 'chips');
      if (st.me) {
        acct.appendChild(el('span', null, 'Logged in as u/' + st.me.name));
        const sw = el('button', null, 'Switch account');
        sw.addEventListener('click', () => { hideSheet(); switchAccount(); });
        row.appendChild(sw);
      } else if (st.me === null) {
        acct.appendChild(el('span', null, 'Not logged in. Your communities and home feed need you logged in.'));
        const li = el('button', 'sel', 'Log in to Reddit');
        li.addEventListener('click', () => { hideSheet(); openLogin(); });
        row.appendChild(li);
      } else {
        acct.appendChild(el('span', null, 'Checking\u2026'));
      }
      acct.appendChild(row);
    };
    st.sheetAcct = () => { if (sh.contains(acct)) drawAcct(); };
    drawAcct();
    checkLogin(false);
    if (ui.loginbar) ui.loginbar.classList.remove('show');

    sh.appendChild(el('div', 'lbl', 'Options'));
    sh.appendChild(el('div', 'sh-note', 'Options save as soon as you change them'));
    const toggle = (key, text) => {
      const row = el('label', 'tg');
      row.appendChild(el('span', null, text));
      const cb = document.createElement('input');
      cb.type = 'checkbox'; cb.checked = !!draft[key];
      cb.addEventListener('change', () => setOption(key, cb.checked));
      row.appendChild(cb);
      sh.appendChild(row);
    };
    toggle('autoplay', 'Autoplay: move on automatically');
    group('Picture time (and minimum time for short videos)', DURATIONS.map(n => [n, n + 's']), 'slideSecs', null, true);
    toggle('autoRotate', 'Turn landscape media sideways to fill a portrait screen');
    toggle('hideNsfw', 'Hide NSFW posts');
    toggle('soundFollow', '4-up: when a video with sound ends, move the sound to the newest tile with sound');
    toggle('startMulti', 'Open in 4-up (split) mode');
    {
      const b = el('button', null, 'Sound check (for troubleshooting)');
      b.addEventListener('click', () => { hideSheet(); showDiag(); });
      const row = el('div', 'chips'); row.style.marginTop = '14px'; row.appendChild(b); sh.appendChild(row);
    }
    group('TV remote mode', [['auto', detectTV() ? 'Automatic (TV found)' : 'Automatic'], ['on', 'On'], ['off', 'Off']], 'tv', null, true);

    const actions = el('div', 'actions');
    if (st.items.length) {
      const c = el('button', 'cancel', 'Cancel');
      c.addEventListener('click', hideSheet);
      actions.appendChild(c);
    }
    const go = el('button', 'go', 'Show feed');
    go.addEventListener('click', apply);
    actions.appendChild(go);
    sh.appendChild(actions);

    function apply() {
      const sub = cleanSub(inp.value);
      if (!validSub(sub)) { toast('Enter a subreddit name like "aww", or "home" for your home feed'); inp.focus(); return; }
      draft.sub = sub;
      if (sub !== HOME && draft.sort === 'best') draft.sort = 'hot';
      const feedChanged = ['sub', 'sort', 't', 'filter', 'hideNsfw'].some(k => String(draft[k]).toLowerCase() !== String(S[k]).toLowerCase())
        || (timed(draft.sort) && draft.t !== S.t);
      const reload = feedChanged || st.sheetReload;
      const autoChanged = !!st.sheetReactivate;
      st.sheetReload = st.sheetReactivate = false;
      Object.assign(S, draft);
      remember(sub);
      save();
      hideSheet();
      if (reload || !st.items.length) reset();
      else { updateFeedLabel(); if (autoChanged) { const s = scroller.children[st.active]; if (s) activate(s); } }
    }

    ui.sheetWrap.classList.add('show');
    pauseTimer();
    root.classList.remove('idle', 'clean');
    clearTimeout(idleTimer);
    if (root.classList.contains('tv')) setTimeout(() => { const b = sh.querySelector('.chips button'); if (b) b.focus(); }, 50);
    else if (first) setTimeout(() => inp.focus(), 50);
  }

  function hideSheet() {
    ui.sheetWrap.classList.remove('show');
    st.sheetAcct = null;
    // options changed in the sheet (they're already saved): reload / restart what they affect
    const reload = st.sheetReload, react = st.sheetReactivate;
    st.sheetReload = st.sheetReactivate = false;
    if (reload && st.items.length) reset();
    else if (react && !st.multi) { const sl = scroller.children[st.active]; if (sl) activate(sl); }
    resumeTimer();
    poke();
  }

  /* ------------------------------------------------------------------ *
   * Input
   * ------------------------------------------------------------------ */
  function trayOpen() { return !!(ui.tray && ui.tray.classList.contains('show')); }
  function showTray(on) {
    ui.tray.classList.toggle('show', on);
    ui.menu.classList.toggle('on', on);
    poke();
  }
  function onClick(e) {
    // the More tray: a tap anywhere outside it closes it (and does nothing else)
    if (trayOpen() && !e.target.closest('.tray, [data-a="menu"]')) { showTray(false); st.tap = null; return; }
    const btn = e.target.closest('[data-a]');
    if (btn) {
      if (btn.closest('.tray')) {
        if (st.rotHeld) { st.rotHeld = false; return; } // that was a hold (rotate left)
        // one-off actions close the tray; rotate / landscape / fit keep it open so you can adjust
        if (!/^(rotr|land|fit)$/.test(btn.dataset.a)) showTray(false);
      }
      switch (btn.dataset.a) {
        case 'menu': showTray(!trayOpen()); break;
        case 'close': closeViewer(); break;
        case 'settings': showSheet(false); break;
        case 'fs': toggleFs(); break;
        case 'rotl': rotate(-90); break;
        case 'rotr': rotate(90); break;
        case 'land': toggleLand(); break;
        case 'fit':
          S.fit = S.fit === 'cover' ? 'contain' : 'cover'; save();
          root.style.setProperty('--fit', S.fit); updateFitIcon();
          toast(S.fit === 'cover' ? 'Fill screen (crops edges)' : 'Fit whole picture');
          break;
        case 'mute': setMuted(!S.muted); break;
        case 'dl': download(); break;
        case 'open': { const { it } = cur(); if (it) window.open(it.permalink, '_blank'); break; }
        case 'auto': setAutoplay(!S.autoplay); break;
        case 'unlock': break; // the tap itself starts the sound
        case 'grid': if (st.multi) exitMulti(); else enterMulti(); break;
        case 'listen': if (listen.on) stopListening(); else startListening(); break;
        case 'randsub': randomSub(); break;
        case 'l-prev': listenSkip(-1); break;
        case 'l-next': listenSkip(1); break;
        case 'l-toggle': if (listen.el) { if (listen.el.paused) listen.el.play().catch(() => {}); else listen.el.pause(); } break;
        case 'l-stop': stopListening(); break;
        case 'clean': root.classList.add('clean'); toast('Tap the screen to bring the buttons back'); break;
        case 'more': st.done = false; status(''); loadMore(); break;
        default: break;
      }
      return;
    }
    const tileEl = e.target.closest('.tile');
    const cellEl = !tileEl && e.target.closest('.cell');
    if (!(tileEl && st.multi) && !(cellEl && scroller.contains(cellEl))) return;
    if (st.tap && st.tap.long) { st.tap = null; return; } // that was a long press, not a tap
    if (Date.now() - (st.lastSwipe || 0) < 500) return; // that was a swipe, not a tap
    if (!isRealTap()) return;
    const target = tileEl || cellEl;
    const wasHidden = st.tapWasHidden;
    const now = Date.now();
    // second tap on the same spot within 300ms = double tap: pause / resume
    if (st.lastTap && st.lastTap.el === target && now - st.lastTap.at < 300) {
      clearTimeout(st.tapTimer);
      st.lastTap = null;
      if (tileEl) pauseTile(multi.tiles[+tileEl.dataset.t]);
      else pauseSingle(cellEl);
      return;
    }
    st.lastTap = { el: target, at: now };
    clearTimeout(st.tapTimer);
    st.tapTimer = setTimeout(() => {
      st.lastTap = null;
      if (tileEl && st.multi) {
        const t = multi.tiles[+tileEl.dataset.t];
        // a tap on a different tile moves the sound there; a tap on the sound tile shows / hides the buttons
        if (t && multi.sel !== t.i) { multi.waitSound = false; selectTile(t.i, true); if (wasHidden) showButtons(); return; }
      }
      if (wasHidden) showButtons(); else hideButtons();
    }, 300);
  }
  function showButtons() { root.classList.remove('clean', 'idle'); poke(); }
  function hideButtons() { root.classList.add('clean'); root.classList.remove('dim'); clearTimeout(idleTimer); clearTimeout(dimTimer); }
  // normal view: double tap pauses / resumes the video, or holds a picture on screen
  function pauseSingle(cellEl) {
    const v = cellEl.querySelector('video');
    if (v) {
      if (v.paused) { v._wantPlay = true; playV(v); flash('play'); } else { v._wantPlay = false; v.pause(); flash('pause'); }
      return;
    }
    if (st.imgPaused) { st.imgPaused = false; resumeTimer(); flash('play'); }
    else { pauseTimer(); st.imgPaused = true; flash('pause'); }
  }

  // A tap = finger barely moved, lifted quickly, and nothing scrolled underneath it
  function isRealTap() {
    const p = st.tap;
    if (!p) return true; // keyboard / programmatic click
    st.tap = null;
    if (p.moved || Date.now() - p.t > 600) return false;
    if (Math.abs(scroller.scrollTop - p.top) > 4) return false;
    if (p.g && Math.abs(p.g.scrollLeft - p.left) > 4) return false;
    return true;
  }

  /* ------------------------------------------------------------------ *
   * 4-up mode: rounds of four posts, laid out to fill the screen.
   * Each round picks the screen split that best fits the four posts'
   * shapes (wide posts get wide spaces, tall ones tall spaces, no gaps).
   * Videos always play to the end (short ones loop up to S.slideSecs).
   * Tiles without a running video show pictures that best fit their space
   * until the round's last video ends; then the next round is laid out.
   * ------------------------------------------------------------------ */
  const multi = { tiles: [], sel: 0, next: 0, queue: [], scene: 0, layout: null, prep: null, prepTok: 0, ghosts: [] };

  function enterMulti() {
    if (S.filter === 'sound') { toast('Sound-only shows one video at a time. Switch "Show" in the feed settings to use 4-up'); return; }
    if (st.multi || !st.items.length) { if (!st.items.length) toast('Load a feed first'); return; }
    stopAuto();
    const s = scroller.children[st.active];
    if (s) deactivate(s);
    st.cur = null;
    st.multi = true;
    root.classList.add('multi');
    multi.next = Math.max(0, st.active);
    multi.queue = [];
    cancelPrep();
    multi.sel = 0;
    multi.tiles = [];
    ui.grid.textContent = '';
    root.querySelectorAll('[data-a="grid"]').forEach(b => b.classList.add('on'));
    toast(root.classList.contains('tv') ? 'Arrows pick a tile \u00b7 OK skips it' : 'Tap a tile to hear it \u00b7 double-tap pauses \u00b7 hold opens it');
    newScene();
    poke();
  }

  function exitMulti(quiet) {
    if (!st.multi) return;
    multi.scene++; // cancels anything still being prepared
    cancelPrep();
    killGhosts();
    multi.zoom = null;
    const t = multi.tiles[multi.sel];
    const idx = Math.max(0, t && t.item ? st.items.indexOf(t.item) : st.active);
    multi.tiles.forEach(clearTile);
    multi.tiles = [];
    ui.grid.textContent = '';
    st.multi = false;
    root.classList.remove('multi');
    root.querySelectorAll('[data-a="grid"]').forEach(b => b.classList.remove('on'));
    st.active = -1;
    root.classList.remove('dim'); clearTimeout(dimTimer);
    if (quiet) return;
    requestAnimationFrame(() => {
      scroller.scrollTop = idx * scroller.clientHeight;
      setActive(idx);
    });
  }

  function makeTile(i) {
    const t = { i, el: el('div', 'tile'), gen: 0, timer: null };
    t.el.dataset.t = i;
    t.tl = el('div', 'tl');
    t.cap = el('div', 'cap ui');
    t.snd = el('div', 'snd');
    setHTML(t.snd, svg('sound'));
    t.gc = el('div', 'gc');
    t.el.append(t.tl, t.cap, t.snd, t.gc);
    ui.grid.appendChild(t.el);
    return t;
  }

  /* ---- layout: try every way of splitting the screen into the tiles ---- */
  // shape of a group: side by side ('h') adds widths, stacked ('v') adds heights
  const treeAspect = (n, a) => (n.leaf !== undefined ? a[n.leaf]
    : n.o === 'h' ? treeAspect(n.L, a) + treeAspect(n.R, a)
    : 1 / (1 / treeAspect(n.L, a) + 1 / treeAspect(n.R, a)));
  function treesOver(ids) {
    if (ids.length === 1) return [{ leaf: ids[0] }];
    const out = [];
    for (let k = 1; k < ids.length; k++) {
      for (const L of treesOver(ids.slice(0, k))) for (const R of treesOver(ids.slice(k))) {
        out.push({ o: 'h', L, R });
        out.push({ o: 'v', L, R });
      }
    }
    return out;
  }
  function permutations(arr) {
    if (arr.length <= 1) return [arr];
    const out = [];
    arr.forEach((x, i) => permutations(arr.slice(0, i).concat(arr.slice(i + 1))).forEach(p => out.push([x, ...p])));
    return out;
  }
  function placeTree(n, a, x, y, w, h, out) {
    if (n.leaf !== undefined) { out.push({ slot: n.leaf, x, y, w, h }); return; }
    const aL = treeAspect(n.L, a), aR = treeAspect(n.R, a);
    if (n.o === 'h') { const wL = w * aL / (aL + aR); placeTree(n.L, a, x, y, wL, h, out); placeTree(n.R, a, x + wL, y, w - wL, h, out); }
    else { const hL = h * (1 / aL) / (1 / aL + 1 / aR); placeTree(n.L, a, x, y, w, hL, out); placeTree(n.R, a, x, y + hL, w, h - hL, out); }
  }
  function bestLayout(aspects, isVideo, W, H) {
    const A = W / H;
    let best = null;
    for (const perm of permutations(aspects.map((_, i) => i))) {
      for (const tree of treesOver(perm)) {
        const fitErr = Math.abs(Math.log(treeAspect(tree, aspects) / A)); // 0 = fills the screen exactly
        const r = [];
        placeTree(tree, aspects, 0, 0, 1, 1, r);
        const minArea = Math.min(...r.map(q => q.w * q.h));
        const videoArea = r.reduce((sum, q) => sum + (isVideo[q.slot] ? q.w * q.h : 0), 0);
        const score = fitErr + Math.max(0, 0.07 - minArea) * 8 - videoArea * 0.15;
        if (!best || score < best.score) best = { score, tree, stretch: A / treeAspect(tree, aspects) };
      }
    }
    return best;
  }
  // position the tiles (also after rotating the phone)
  function sizeTiles(relayout) {
    if (!multi.tiles.length) return;
    const W = ui.grid.clientWidth, H = ui.grid.clientHeight;
    const aspects = multi.tiles.map(t => t.slotAspect || 1);
    if (relayout || !multi.layout) multi.layout = bestLayout(aspects, multi.tiles.map(t => t.slotVideo), W, H);
    const rects = [];
    placeTree(multi.layout.tree, aspects, 0, 0, W, H, rects);
    rects.forEach(({ slot, x, y, w, h }) => {
      const t = multi.tiles[slot];
      // whole pixels with no gaps between neighbours
      const L = Math.round(x), T = Math.round(y), R = Math.round(x + w), B = Math.round(y + h);
      t.box = { L, T, W: R - L, H: B - T };
      t.tl.classList.toggle('bottom', y + h / 2 > H / 2 + 1); // lower tiles: progress line at the bottom
      setTileBox(t, multi.zoom === t ? { L: 0, T: 0, W, H } : t.box);
    });
  }
  function setTileBox(t, b) {
    Object.assign(t.el.style, { left: b.L + 'px', top: b.T + 'px', width: b.W + 'px', height: b.H + 'px' });
    t.el.style.setProperty('--cw', b.W + 'px');
    t.el.style.setProperty('--ch', b.H + 'px');
    t.rect = { w: b.W, h: b.H };
    fitTile(t);
  }

  // Hold a tile: it grows to fill the screen and becomes the normal (one at a time) view of that post
  function openSingle(t) {
    if (!t || !t.item || !st.multi) return;
    const v = t.media && t.media.tagName === 'VIDEO' ? t.media : null;
    st.resumeAt = v && v.currentTime > 0.5 ? { item: t.item, time: v.currentTime } : null;
    if (multi.sel !== t.i) selectTile(t.i);
    if (multi.zoom !== t) zoomTile(t, true);
    const gi = t.list && t.list.length > 1 ? t.item.media.indexOf(t.list[t.mi]) : 0;
    setTimeout(() => {
      if (!st.multi) return;
      exitMulti();
      if (gi > 0) {
        // the normal view settles on the post a frame later: show the same picture of it
        const sl = scroller.children[st.items.indexOf(t.item)];
        if (sl) {
          sl._gi = gi;
          const go = (n) => { const g = sl.querySelector('.gal'); if (g && g.clientWidth) g.scrollLeft = gi * g.clientWidth; else if (n < 20) setTimeout(() => go(n + 1), 50); };
          requestAnimationFrame(() => go(0));
        }
      }
      resumeSingle();
    }, 320);
  }
  // pick the video up where the tile left off
  function resumeSingle() {
    const r = st.resumeAt;
    if (!r) return;
    let tries = 0;
    const look = () => {
      const sl = scroller.children[st.active];
      const v = sl && sl.querySelector('video');
      if (!v || st.items[st.active] !== r.item) { if (++tries < 30 && st.resumeAt === r) setTimeout(look, 100); return; }
      st.resumeAt = null;
      const seek = () => { try { if (v.duration && r.time < v.duration - 0.5) v.currentTime = r.time; } catch (e) { /* ignore */ } };
      if (v.readyState >= 1) seek(); else v.addEventListener('loadedmetadata', seek, { once: true });
    };
    look();
  }
  // Double-tap: a tile zooms to fill the screen (until its video ends, or another double-tap)
  function zoomTile(t, on) {
    if (!t || !t.box || !st.multi) return;
    if (on && multi.zoom && multi.zoom !== t) zoomTile(multi.zoom, false);
    if (!on && multi.zoom !== t) return;
    multi.zoom = on ? t : null;
    const el = t.el;
    clearTimeout(t.zoomTimer);
    // smooth resize: the picture fills the tile while it grows, then settles at the exact size
    el.classList.add('zooming', 'lift');
    el.classList.toggle('zoomed', on);
    const b = on ? { L: 0, T: 0, W: ui.grid.clientWidth, H: ui.grid.clientHeight } : t.box;
    Object.assign(el.style, { left: b.L + 'px', top: b.T + 'px', width: b.W + 'px', height: b.H + 'px' });
    t.rect = { w: b.W, h: b.H };
    fitTile(t); // choose crop/whole-picture for the final size now, so nothing jumps at the end
    t.zoomTimer = setTimeout(() => {
      el.classList.remove('zooming');
      if (!on) el.classList.remove('lift');
      setTileBox(t, multi.zoom === t ? { L: 0, T: 0, W: ui.grid.clientWidth, H: ui.grid.clientHeight } : t.box);
    }, 360);
    if (on) {
      if (multi.sel !== t.i) { multi.waitSound = false; selectTile(t.i); }
      tPause(t); // a zoomed picture stays until you double-tap again
    } else tResume(t);
  }
  // fill the tile (slight cropping) unless the picture's shape is far off; then show it whole
  function fitTile(t) {
    const e = t.media;
    if (!e || !t.rect || e.tagName === 'IFRAME') return;
    const own = e.naturalWidth ? e.naturalWidth / e.naturalHeight : e.videoWidth ? e.videoWidth / e.videoHeight : 0;
    const mediaA = own || (t.entry && t.entry.a) || 1, rectA = t.rect.w / t.rect.h;
    // pictures may be cropped more than videos to fill their space
    const limit = t.kind === 'image' ? 1.7 : 1.35;
    e.style.objectFit = S.fit === 'cover' || Math.abs(Math.log(rectA / mediaA)) < Math.log(limit) ? 'cover' : 'contain';
    applyRot(e);
  }

  /* ---- what's coming up: one entry per picture or video ---- */
  const knownAspect = (m, it) => (m.w && m.h ? m.w / m.h : it.pw && it.ph && !(it.media.length > 1) ? it.pw / it.ph : null);
  function refillQueue(limit) {
    while (multi.queue.length < limit && multi.next < st.items.length) {
      const it = st.items[multi.next++];
      const list = it.media.filter(m => m.type === 'image' || m.type === 'video');
      if (list.length > 1) {
        // several pictures / gifs in one post: they share one tile and slide through in turn
        multi.queue.push({ it, m: list[0], list, kind: list.some(m => m.type === 'video') ? 'video' : 'image', a: knownAspect(list[0], it) });
      } else if (list.length) multi.queue.push({ it, m: list[0], kind: list[0].type, a: knownAspect(list[0], it) });
    }
  }
  async function takeEntries(n, pred, sc, limit) {
    const got = [];
    for (let guard = 0; guard < 25 && got.length < n; guard++) {
      refillQueue(limit || 24);
      for (let i = 0; i < multi.queue.length && got.length < n;) {
        if (pred(multi.queue[i])) got.push(multi.queue.splice(i, 1)[0]); else i++;
      }
      if (got.length >= n || (typeof sc === 'function' ? !sc() : sc !== multi.scene) || !st.multi) break;
      if (multi.next < st.items.length) continue;
      if (!st.done) { await moreItems(); continue; }
      // feed finished: start again from the top
      const playable = st.items.filter(it => it.media.some(m => m.type === 'image' || m.type === 'video')).length;
      if (playable > 4) { multi.next = 0; toast('End of feed \u00b7 starting again'); continue; }
      break;
    }
    return got;
  }
  // find out a post's shape if the feed didn't say (wait at most ~3.5s)
  function ensureAspect(e) {
    if (e.a) return Promise.resolve();
    return new Promise(res => {
      let fin = false;
      const done = a => { if (fin) return; fin = true; e.a = a && isFinite(a) && a > 0 ? a : 1; res(); };
      setTimeout(() => done(1), 3500);
      const m = e.m;
      if (e.kind === 'image') {
        const im = new Image();
        im.referrerPolicy = 'no-referrer';
        im.onload = () => done(im.naturalWidth / im.naturalHeight);
        im.onerror = () => done(1);
        im.src = m.src;
      } else if (m.rg) {
        redgifsInfo(m.rg).then(i => done(i.w && i.h ? i.w / i.h : 1), () => done(1));
      } else if (m.src) {
        const v = document.createElement('video');
        v.muted = true; v.preload = 'metadata';
        v.onloadedmetadata = () => { done(v.videoWidth / v.videoHeight); v.removeAttribute('src'); try { v.load(); } catch (er) { /* ignore */ } };
        v.onerror = () => done(1);
        v.src = m.src;
      } else done(1);
    });
  }
  // the upcoming picture that best fits a space (among the next few)
  // goodOnly: return nothing rather than a picture that would need black bars
  async function pickFiller(rectA, sc, goodOnly) {
    refillQueue(40);
    const cands = multi.queue.filter(x => x.kind === 'image').slice(0, 10);
    if (!cands.length) return goodOnly ? null : (await takeEntries(1, x => x.kind === 'image', sc, 40))[0] || null;
    const miss = x => Math.abs(Math.log((x.a || 1) / rectA));
    cands.sort((p, q) => miss(p) - miss(q));
    if (goodOnly && miss(cands[0]) > Math.log(1.7)) return null;
    multi.queue.splice(multi.queue.indexOf(cands[0]), 1);
    return cands[0];
  }

  /* ---- rounds ---- */
  async function newScene() {
    const sc = ++multi.scene;
    const old = multi.tiles;
    multi.tiles = [];
    multi.layout = null;
    multi.zoom = null;
    // keep the finished round on screen (frozen and silent) until the next one has loaded underneath
    const showing = old.filter(t => t.media && t.media.tagName !== 'IFRAME');
    old.filter(t => !showing.includes(t)).forEach(t => { clearTile(t); t.el.remove(); });
    const ghost = showing.length ? freezeRound(showing) : null;
    if (!ghost) tilePhGrid('Loading\u2026');
    const entries = await takePrepared(sc);
    if (sc !== multi.scene || !st.multi) { if (ghost) killGhost(ghost); return; }
    if (!entries.length) { if (ghost) killGhost(ghost); tilePhGrid('End of feed'); return; }
    [...ui.grid.children].forEach(c => { if (!c.classList.contains('ghost')) c.remove(); });
    multi.tiles = entries.map((e, i) => {
      const t = makeTile(i);
      t.slotAspect = e.a;
      t.slotVideo = e.kind === 'video';
      t.entry = e;
      return t;
    });
    sizeTiles(true);
    // start with the biggest tile selected; the first video with sound takes the sound
    const big = multi.tiles.reduce((b, t) => (t.rect.w * t.rect.h > b.rect.w * b.rect.h ? t : b), multi.tiles[0]);
    multi.waitSound = !!S.soundFollow;
    selectTile(big.i);
    multi.tiles.forEach(t => showEntry(t, t.entry));
    if (ghost) revealWhenReady(ghost, multi.tiles);
    prepareNext();
  }
  // the old round's tiles move into an overlay: timers stopped, sound off, last frame kept
  function freezeRound(tiles) {
    const g = el('div', 'ghost');
    tiles.forEach(t => {
      t.gen++;
      if (t.timer) { clearTimeout(t.timer.id); t.timer = null; }
      clearTimeout(t.watch);
      const e = t.media;
      if (e && e.tagName === 'VIDEO') { e._wantPlay = false; e.pause(); releaseAudio(e); }
      t.el.querySelectorAll('iframe').forEach(f => f.remove());
      t.el.classList.remove('sel', 'zoomed', 'zooming', 'lift');
      g.appendChild(t.el);
    });
    ui.grid.appendChild(g);
    multi.ghosts.push(g);
    return g;
  }
  function killGhost(g) {
    multi.ghosts = multi.ghosts.filter(x => x !== g);
    g.querySelectorAll('video').forEach(v => {
      v.pause();
      v.removeAttribute('src');
      try { v.load(); } catch (er) { /* ignore */ }
    });
    g.querySelectorAll('img, video').forEach(m => { if (m.src && m.src.startsWith('blob:')) URL.revokeObjectURL(m.src); });
    g.remove();
  }
  function killGhosts() { multi.ghosts.slice().forEach(killGhost); }
  // fade the old round away once the new tiles have something to show (or after 2.5s at most)
  function revealWhenReady(g, tiles) {
    const ready = t => new Promise(res => {
      const e = t.media;
      if (!e) return res();
      if (e.tagName === 'IMG') {
        if (e.complete && e.naturalWidth) return res();
        e.addEventListener('load', res, { once: true });
        e.addEventListener('error', res, { once: true });
      } else if (e.tagName === 'VIDEO') {
        if (e.readyState >= 2) return res();
        e.addEventListener('loadeddata', res, { once: true });
        e.addEventListener('rsvfail', res, { once: true });
      } else res();
    });
    Promise.race([Promise.all(tiles.map(ready)), new Promise(r => setTimeout(r, 2500))]).then(() => {
      g.classList.add('out');
      setTimeout(() => killGhost(g), 500);
    });
  }
  // pick (and size up) the next round in the background while this one plays
  function cancelPrep() { multi.prepTok++; multi.prep = null; }
  function prepareNext() {
    const tok = ++multi.prepTok;
    multi.prep = null;
    setTimeout(() => {
      if (tok !== multi.prepTok || !st.multi) return;
      const alive = () => tok === multi.prepTok && st.multi;
      multi.prep = (async () => {
        const got = await takeEntries(4, () => true, alive);
        await Promise.all(got.map(ensureAspect));
        // warm up the pictures so they appear straight away
        got.forEach(e => { if (e.kind === 'image' && e.m.src) { const im = new Image(); im.referrerPolicy = 'no-referrer'; im.src = e.m.src; } });
        return got;
      })().catch(() => []);
    }, 1500);
  }
  async function takePrepared(sc) {
    const p = multi.prep;
    let got = p ? await p : [];
    cancelPrep();
    if (sc !== multi.scene || !st.multi) return [];
    if (got.length < 4) got = got.concat(await takeEntries(4 - got.length, () => true, sc));
    await Promise.all(got.map(ensureAspect));
    return got;
  }
  function tilePhGrid(text) {
    ui.grid.textContent = '';
    ui.grid.appendChild(placeholder(text));
  }
  const sceneFinished = () => multi.tiles.every(x => x.kind !== 'video' || x.done);

  function videoDone(t, gen) {
    if (gen !== t.gen || t.done) return;
    t.done = true;
    if (multi.zoom === t) zoomTile(t, false);
    handOver(t);
    if (sceneFinished() && !multi.zoom) { newScene(); return; } // (a zoomed picture holds the round)
    fillWithPicture(t); // keep the space busy until the round's other videos finish
  }
  function imageDone(t, gen) {
    if (gen !== t.gen) return;
    if (sceneFinished() && !multi.zoom) { newScene(); return; } // a round of pictures only: move on
    fillWithPicture(t);
  }
  async function fillWithPicture(t) {
    const sc = multi.scene, gen = t.gen;
    // a well-fitting picture already showing can simply stay longer
    const keepable = t.kind === 'image' && t.media && t.media.style.objectFit === 'cover';
    const e = await pickFiller(t.rect.w / t.rect.h, sc, keepable);
    if (sc !== multi.scene || gen !== t.gen) return;
    if (!e && keepable) {
      t.timer = { dur: S.slideSecs * 1000, left: S.slideSecs * 1000, id: 0, done: () => imageDone(t, gen) };
      if (st.open && !ui.sheetWrap.classList.contains('show')) tResume(t);
      return;
    }
    if (e) {
      await ensureAspect(e);
      if (sc !== multi.scene || gen !== t.gen) return;
      showEntry(t, e);
    } else if (t.media && t.media.tagName === 'VIDEO') {
      t.media.currentTime = 0; t.media.play().catch(() => {}); // nothing else to show: replay
    }
  }
  // A swipe on a tile (from pointer or touch events; whichever arrives first counts)
  function tileSwipe(tileEl, dx, dy) {
    const across = Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.5;
    const vert = Math.abs(dy) > 50 && Math.abs(dy) > Math.abs(dx) * 1.5;
    if (!across && !vert) return false;
    if (Date.now() - (st.lastSwipe || 0) < 450) return true; // already handled this swipe
    const t = multi.tiles[+tileEl.dataset.t];
    if (!t) return false;
    st.lastSwipe = Date.now();
    clearTimeout(st.lpTimer);
    const dir = vert ? (dy < 0 ? 'up' : 'down') : (dx < 0 ? 'left' : 'right');
    // up / left: next \u00b7 down / right: back to what this tile showed before
    if (dir === 'up' || dir === 'left') skipTile(t, dir); else backTile(t, dir);
    return true;
  }

  // You skipped a tile (swipe up/left/right, or S): its post flies off that way and the
  // next video that fits the space comes in (a picture only if no video is coming up).
  function skipTile(t, dir) {
    if (!t) return;
    // swipe left on a post with several items: next item of the same post
    if (dir === 'left' && t.list && t.mi < t.list.length - 1 && slideItem(t, t.mi + 1)) return;
    if (multi.zoom === t) zoomTile(t, false);
    flyAway(t, dir || 'up');
    if (t.kind === 'video' && !t.done) { t.done = true; handOver(t); }
    t.gen++; // cancels this tile's timers and pending loads
    if (t.fwd && t.fwd.length) { showEntry(t, t.fwd.pop(), 'fwd'); return; } // after going back: forward again
    nextForSkip(t); // only this tile changes; the new video joins the current round
  }
  // swipe down / right: the tile goes back to what it showed before (this round)
  function backTile(t, dir) {
    if (!t) return;
    // swipe right on a post with several items: previous item of the same post
    if (dir === 'right' && t.list && t.mi > 0 && slideItem(t, t.mi - 1)) return;
    if (!t.hist || !t.hist.length) { toast('Nothing earlier in this tile'); return; }
    if (multi.zoom === t) zoomTile(t, false);
    flyAway(t, dir);
    if (t.kind === 'video' && !t.done) { t.done = true; handOver(t); }
    t.gen++;
    showEntry(t, t.hist.pop(), 'back');
  }
  function flyAway(t, dir) {
    const m = t.media;
    if (!m) return;
    if (m.tagName === 'VIDEO') { m._wantPlay = false; m.pause(); }
    if (t.timer) { clearTimeout(t.timer.id); t.timer = null; }
    clearTimeout(t.watch);
    const card = el('div', 'tcard');
    card.appendChild(m); // the last frame flies away
    t.el.insertBefore(card, t.tl);
    t.media = null;
    requestAnimationFrame(() => requestAnimationFrame(() => card.classList.add('fly-' + dir)));
    setTimeout(() => {
      if (m.tagName === 'VIDEO') { releaseAudio(m); m.removeAttribute('src'); try { m.load(); } catch (e) { /* ignore */ } }
      card.remove();
    }, 460);
  }
  async function nextForSkip(t) {
    const sc = multi.scene, gen = t.gen, rectA = t.rect.w / t.rect.h;
    refillQueue(40);
    const near = multi.queue.slice(0, 12);
    const vids = near.filter(x => x.kind === 'video');
    const pool = vids.length ? vids : near.filter(x => x.kind === 'image');
    let e = null;
    if (pool.length) {
      await Promise.all(pool.slice(0, 6).map(ensureAspect));
      if (sc !== multi.scene || gen !== t.gen) return;
      const miss = x => Math.abs(Math.log((x.a || 1) / rectA));
      e = pool.slice().sort((p, q) => miss(p) - miss(q))[0];
      multi.queue.splice(multi.queue.indexOf(e), 1);
    } else {
      e = (await takeEntries(1, x => x.kind === 'video', sc, 40))[0] || (await takeEntries(1, () => true, sc, 40))[0];
      if (e) await ensureAspect(e);
    }
    if (sc !== multi.scene || gen !== t.gen) return;
    if (!e) { if (sceneFinished() && !multi.zoom) newScene(); return; }
    showEntry(t, e);
  }

  const tileMuted = t => S.muted || multi.tiles[multi.sel] !== t;
  function updateTileSound() {
    multi.tiles.forEach(t => {
      const v = t.media && t.media.tagName === 'VIDEO' ? t.media : null;
      if (!v) return;
      setSound(v, tileMuted(t));
    });
  }
  function mutedHint() {
    if (!S.muted || st.mutedHint) return;
    st.mutedHint = true;
    note('This video has sound, but the viewer\'s sound is off.', [['Turn sound on', () => setMuted(false)]], 8000);
  }
  function tileBadge(t) {
    const v = t.media && t.media.tagName === 'VIDEO' ? t.media : null;
    const has = !!(v && soundState(v));
    if (has && multi.tiles[multi.sel] === t) mutedHint();
    t.snd.classList.toggle('has', has);
    t.snd.classList.toggle('live', has && !S.muted);
    // waiting for sound: the first tile that gets a video with sound takes over
    if (has && multi.waitSound) {
      multi.waitSound = false;
      if (multi.tiles[multi.sel] !== t && !tileHasSound(multi.tiles[multi.sel])) selectTile(t.i);
    }
  }
  function selectTile(i, announce) {
    multi.sel = i;
    multi.tiles.forEach(t => { t.el.classList.toggle('sel', t.i === i); tileBadge(t); });
    updateTileSound();
  }

  function clearTile(t) {
    t.gen++;
    if (t.timer) { clearTimeout(t.timer.id); t.timer = null; }
    clearTimeout(t.watch);
    t.userPaused = false;
    t.tl.style.transition = 'none';
    t.tl.style.width = '0';
    const e = t.media;
    if (e) {
      if (e.tagName === 'VIDEO') {
        e.pause();
        releaseAudio(e);
        e.removeAttribute('src');
        try { e.load(); } catch (err) { /* ignore */ }
      }
      if (e.src && e.src.startsWith('blob:')) URL.revokeObjectURL(e.src);
      e.remove();
    }
    t.media = null;
    if (t.gc) t.gc.classList.remove('show');
    if (t.ph) { t.ph.remove(); t.ph = null; }
    const fr = t.el.querySelector('iframe.tframe');
    if (fr) fr.remove();
    if (t.snd) t.snd.classList.remove('has', 'live');
  }

  function tilePh(t, text) {
    if (t.ph) t.ph.remove();
    t.ph = placeholder(text);
    t.el.insertBefore(t.ph, t.tl);
  }

  // wait for the feed to load more posts
  function moreItems() {
    const before = st.items.length;
    return new Promise(res => {
      if (!st.loading) loadMore();
      const iv = setInterval(() => {
        if (st.loading) return;
        clearInterval(iv);
        if (st.items.length === before && !st.done) setTimeout(res, 5000); else res();
      }, 250);
    });
  }

  // When the selected tile's video with sound finishes, pass the sound to the other
  // tile that most recently started something with sound. If none has sound yet,
  // the next tile to start a video with sound takes over.
  const tileHasSound = t => !!(t && t.media && t.media.tagName === 'VIDEO' && soundState(t.media));
  function handOver(t) {
    if (!S.soundFollow || multi.tiles[multi.sel] !== t || !tileHasSound(t)) return;
    const others = multi.tiles.filter(o => o !== t && tileHasSound(o)).sort((a, b) => b.openedAt - a.openedAt);
    if (others.length) { multi.waitSound = false; selectTile(others[0].i); }
    else multi.waitSound = true;
  }
  function pauseTile(t) {
    const v = t && t.media && t.media.tagName === 'VIDEO' ? t.media : null;
    if (v) {
      if (v.paused) { t.userPaused = false; v.play().catch(() => {}); flash('play'); }
      else { t.userPaused = true; v.pause(); flash('pause'); }
    } else if (t && t.timer) {
      if (t.timer.id) { tPause(t); t.userPaused = true; flash('pause'); } else { t.userPaused = false; tResume(t); flash('play'); }
    }
  }

  function tResume(t) {
    const T = t.timer;
    if (!T || T.id || !T.left || t.userPaused || multi.zoom === t) return;
    T.deadline = Date.now() + T.left;
    T.id = setTimeout(() => { T.id = 0; T.left = 0; T.done(); }, T.left);
    t.tl.style.transition = 'none';
    t.tl.style.width = ((1 - T.left / T.dur) * 100) + '%';
    void t.tl.offsetWidth;
    t.tl.style.transition = `width ${T.left}ms linear`;
    t.tl.style.width = '100%';
  }
  function tPause(t) {
    const T = t.timer;
    if (!T || !T.id) return;
    clearTimeout(T.id);
    T.id = 0;
    T.left = Math.max(0, T.deadline - Date.now());
    t.tl.style.transition = 'none';
    t.tl.style.width = ((1 - T.left / T.dur) * 100) + '%';
  }

  function showEntry(t, entry, nav) {
    // history for swiping back: what this tile showed before (and what you went back past)
    t.hist = t.hist || []; t.fwd = t.fwd || [];
    if (t.entry && t.entry !== entry) {
      if (nav === 'back') t.fwd.push(t.entry);
      else { t.hist.push(t.entry); if (t.hist.length > 20) t.hist.shift(); }
    }
    if (!nav) t.fwd = [];
    clearTile(t);
    const gen = t.gen;
    Object.assign(t, { entry, item: entry.it, list: entry.list || [entry.m], mi: 0, kind: entry.kind, done: false, played: 0, openedAt: Date.now() });
    t.cap.textContent = `r/${entry.it.sub} \u00b7 ${entry.it.title}`;
    const e = mountItem(t, gen);
    t.el.insertBefore(e, t.tl);
    t.media = e;
    galleryCount(t);
    fitTile(t);
  }
  function galleryCount(t) {
    const n = t.list ? t.list.length : 1;
    t.gc.classList.toggle('show', n > 1);
    if (n > 1) t.gc.textContent = `${t.mi + 1}/${n}`;
  }
  // one item of the tile's post finished: slide to the next one, or the post is done
  function itemDone(t, gen) {
    if (gen !== t.gen) return;
    if (t.list && t.mi < t.list.length - 1) { slideItem(t, t.mi + 1); return; }
    if (t.kind === 'video') videoDone(t, gen); else imageDone(t, gen);
  }
  // sideways slide to another item of the same post (dir: +1 = next, -1 = previous)
  function slideItem(t, idx) {
    if (!t.list || idx < 0 || idx >= t.list.length || !t.media) return false;
    const dir = idx > t.mi ? 1 : -1;
    const old = t.media;
    // stop the old item's timers and listeners
    t.gen++;
    if (t.timer) { clearTimeout(t.timer.id); t.timer = null; }
    clearTimeout(t.watch);
    t.userPaused = false;
    t.tl.style.transition = 'none';
    t.tl.style.width = '0';
    if (old.tagName === 'VIDEO') { old._wantPlay = false; old.pause(); releaseAudio(old); }
    t.mi = idx;
    t.played = 0;
    const gen = t.gen;
    const W = t.el.clientWidth || 300;
    const e = mountItem(t, gen);
    e.style.transition = 'none';
    e.style.setProperty('--sx', dir * W + 'px');
    t.el.insertBefore(e, t.tl);
    t.media = e;
    galleryCount(t);
    fitTile(t);
    void e.offsetWidth;
    const tr = 'transform .42s cubic-bezier(.25,.8,.25,1)';
    e.style.transition = tr;
    old.style.transition = tr;
    e.style.setProperty('--sx', '0px');
    old.style.setProperty('--sx', -dir * W + 'px');
    setTimeout(() => {
      if (old.tagName === 'VIDEO') { old.removeAttribute('src'); try { old.load(); } catch (er) { /* ignore */ } }
      if (old.src && old.src.startsWith('blob:')) URL.revokeObjectURL(old.src);
      old.remove();
      e.style.transition = '';
    }, 460);
    return true;
  }
  // make the element for the tile's current item (t.list[t.mi])
  function mountItem(t, gen) {
    const m = t.list[t.mi], entry = t.entry;
    const last = t.mi >= t.list.length - 1;
    const finish = () => itemDone(t, gen);
    let e;
    if (m.type === 'image') {
      e = document.createElement('img');
      e.referrerPolicy = 'no-referrer';
      e.decoding = 'async';
      e.alt = '';
      e.draggable = false;
      e.addEventListener('load', () => {
        if (gen !== t.gen) return;
        e._land = e.naturalWidth > e.naturalHeight * 1.15;
        fitTile(t);
        if (!t.timer) { t.timer = { dur: S.slideSecs * 1000, left: S.slideSecs * 1000, id: 0, done: finish }; if (st.open && !ui.sheetWrap.classList.contains('show')) tResume(t); }
      });
      e.addEventListener('error', () => {
        if (gen !== t.gen) return;
        if (e._retried) { setTimeout(finish, 300); return; }
        e._retried = true;
        gmGet(m.src, 'blob').then(bl => { if (gen === t.gen) e.src = URL.createObjectURL(bl); }).catch(() => setTimeout(finish, 300));
      });
      e.src = m.src;
    } else {
      e = document.createElement('video');
      e.playsInline = true; e.setAttribute('playsinline', '');
      e.preload = 'auto'; e.loop = false; e._wantPlay = true;
      setSound(e, tileMuted(t));
      e._m = m;
      e.addEventListener('loadedmetadata', () => {
        if (!entry.a && e.videoWidth) entry.a = e.videoWidth / e.videoHeight;
        e._land = e.videoWidth > e.videoHeight * 1.15;
        fitTile(t);
      });
      e.addEventListener('playing', () => clearTimeout(t.watch));
      e.addEventListener('rsvfail', () => { if (gen === t.gen) finish(); });
      watchSound(e, () => { if (gen === t.gen) tileBadge(t); });
      e.addEventListener('timeupdate', () => { if (gen === t.gen && e.duration) { t.tl.style.transition = 'none'; t.tl.style.width = (e.currentTime / e.duration) * 100 + '%'; } });
      e.addEventListener('ended', () => {
        if (gen !== t.gen) return;
        const d = isFinite(e.duration) && e.duration > 0 ? e.duration : 0;
        t.played += d;
        // a short gif in the middle of a post just plays once; a short one on its own loops up to the picture time
        if (!last || !d || t.played + 0.05 >= S.slideSecs) finish();
        else { e.currentTime = 0; e.play().catch(() => {}); }
      });
      if (m.vreddit) useReddit(e, m);
      else if (m.rg) useRedgifs(e, m, () => { if (gen === t.gen) finish(); });
      else {
        e.src = m.src;
        e.addEventListener('error', () => {
          if (gen !== t.gen) return;
          if (e._retried) { finish(); return; }
          e._retried = true;
          gmGet(m.src, 'blob').then(bl => { if (gen === t.gen) { e.src = URL.createObjectURL(bl); e.play().catch(() => {}); } }).catch(finish);
        });
      }
      // give up on a video that never starts
      t.watch = setTimeout(() => { if (gen === t.gen && e.readyState < 2 && !t.userPaused) finish(); }, 15000);
      e.play().catch(err => {
        if (err && err.name === 'NotAllowedError' && !e.muted) { e.muted = true; e._blockedSound = true; soundBlocked(true); }
        e.play().catch(() => {});
      });
    }
    e.classList.add('m');
    return e;
  }

  /* ------------------------------------------------------------------ *
   * Sound check: what each visible video is and what its sound is doing
   * ------------------------------------------------------------------ */
  const rgProbe = {};
  function describe(v, m) {
    if (!m) return 'nothing';
    if (m.type === 'image') return 'picture';
    let kind = m.vreddit ? 'Reddit video' : m.rg ? 'RedGifs' : 'video';
    if (m.rg) {
      if (m.type === 'embed') kind += " \u2192 RedGifs' player (tap its speaker)";
      else if (v && m.src && (v.currentSrc || '').indexOf(m.src.split('?')[0]) === 0) kind += ' \u2192 Reddit copy (no sound)';
      else kind += ' original';
      if (m.rgUrl) {
        if (!(m.rgUrl in rgProbe)) { rgProbe[m.rgUrl] = '\u2026'; probe(m.rgUrl).then(c => { rgProbe[m.rgUrl] = c; }); }
        kind += `\n    RedGifs file server answered: ${rgProbe[m.rgUrl] || 'no answer'}${blockedByPage(m.rgUrl) ? ' \u2014 but Reddit\u2019s page BLOCKED it' : ''}`;
      }
    }
    if (!v || v.tagName !== 'VIDEO') return kind;
    const snd = soundState(v);
    const a = v._audio;
    let player = 'no sound player';
    if (a) {
      player = a.error ? `sound file error ${a.error.code}`
        : a.readyState < 1 ? 'sound file not loaded yet'
        : a.paused ? (a._want ? 'sound BLOCKED or stalled' : 'sound paused')
        : a.muted ? 'sound playing (muted)' : 'sound playing AUDIBLY';
    }
    return `${kind}\n    video ${v.error ? 'error ' + v.error.code : v.paused ? 'paused' : 'playing'}, has sound: ${snd == null ? 'unknown yet' : snd ? 'yes' : 'no'}, ${player}`;
  }
  function soundReport() {
    const lines = [`viewer sound: ${S.muted ? 'OFF' : 'on'}   blocked-by-browser flag: ${st.soundBlocked ? 'yes' : 'no'}`,
      `RedGifs originals: ${rgState.blocked ? 'gave up (failed twice)' : rgState.fails + ' failures so far'}`,
      `Reddit's page blocking RedGifs files: ${rgState.pageBlocks ? 'YES' : 'not seen'}`,
      `Files the page blocked: ${pageBlocked.size ? [...pageBlocked].slice(-3).map(([u, d]) => d + ' ' + u.replace(/^https?:\/\//, '').slice(0, 40)).join(', ') : 'none'}`, ''];
    if (st.multi) {
      multi.tiles.forEach((t, i) => {
        const m = t.list && t.list[t.mi];
        lines.push(`Tile ${i + 1}${multi.sel === i ? ' (selected)' : ''}: ${describe(t.media, t.media ? m : null)}`);
      });
    } else {
      const { m } = cur();
      lines.push('Current post: ' + describe(st.cur, m));
    }
    return lines.join('\n');
  }
  let diagTimer;
  function showDiag() {
    const d = ui.diag;
    const render = () => {
      d.textContent = '';
      const b = el('button', null, 'Close');
      b.addEventListener('click', ev => { ev.stopPropagation(); hideDiag(); });
      d.appendChild(b);
      d.appendChild(document.createTextNode('Sound check (screenshot this)\n\n' + soundReport()));
    };
    render();
    d.classList.add('show');
    clearInterval(diagTimer);
    diagTimer = setInterval(render, 1000);
  }
  function hideDiag() { clearInterval(diagTimer); ui.diag.classList.remove('show'); }

  /* ------------------------------------------------------------------ *
   * Listen mode: just the sound of each post with sound, one after another.
   * One dedicated sound player (allowed once by the tap that starts it),
   * no video behind it, so it keeps going with the screen off. The phone's
   * lock screen / notification shows what's playing, with skip buttons.
   * ------------------------------------------------------------------ */
  const listen = { on: false, el: null, idx: -1, urls: [], ui: 0, gen: 0 };
  const itemHasSound = it => it.media.some(m => (m.vreddit && m.hasAudio) || (m.rg && m.rgAudio !== false));

  async function audioUrlsFor(it) {
    const m = it.media.find(x => (x.vreddit && x.hasAudio) || (x.rg && x.rgAudio !== false));
    if (!m) return [];
    if (m.vreddit) {
      let d = {};
      try { d = await resolveDash(m); } catch (e) { /* use name guesses */ }
      return [...new Set([d.audio, ...aGuesses(m.id)].filter(Boolean))];
    }
    const info = await redgifsInfo(m.rg); // RedGifs: the original file carries the sound
    m.rgAudio = info.hasAudio;
    return info.hasAudio ? [info.url] : [];
  }

  function startListening() {
    if (listen.on) return;
    if (st.multi) exitMulti(true);
    listen.on = true;
    root.classList.add('listening');
    root.querySelector('[data-a="listen"]').classList.add('on');
    stopAuto();
    scroller.querySelectorAll('video').forEach(v => { v._wantPlay = false; v.pause(); });
    if (!listen.el) {
      const a = listen.el = new Audio();
      a.preload = 'auto';
      a.addEventListener('ended', () => listenSkip(1));
      a.addEventListener('error', () => {
        if (!listen.on || !a.getAttribute('src')) return;
        if (++listen.ui < listen.urls.length) { a.src = listen.urls[listen.ui]; a.play().catch(() => {}); }
        else listenSkip(1);
      });
      const icon = () => setHTML(root.querySelector('[data-a="l-toggle"]'), svg(a.paused ? 'play' : 'pause'));
      a.addEventListener('play', icon);
      a.addEventListener('pause', icon);
      a.addEventListener('timeupdate', () => {
        if (a.duration) root.querySelector('.l-bar div').style.width = (a.currentTime / a.duration) * 100 + '%';
        if (navigator.mediaSession && navigator.mediaSession.setPositionState && isFinite(a.duration)) {
          try { navigator.mediaSession.setPositionState({ duration: a.duration, position: Math.min(a.currentTime, a.duration), playbackRate: 1 }); } catch (e) { /* ignore */ }
        }
      });
    }
    // start the player during this tap, so the browser lets it keep playing later
    listen.el.muted = false;
    const p = listen.el.play();
    if (p && p.catch) p.catch(() => {});
    mediaSessionOn();
    playFrom(Math.max(0, st.active), 1);
  }

  async function playFrom(i, dir) {
    const g = ++listen.gen;
    for (let guard = 0; guard < 80; guard++) {
      if (i < 0) { i = 0; dir = 1; }
      if (i >= st.items.length) {
        if (st.done) { toast('End of feed'); return; }
        await moreItems();
        if (g !== listen.gen || !listen.on) return;
        if (i >= st.items.length) { if (st.done) { toast('End of feed'); return; } continue; }
      }
      const it = st.items[i];
      if (itemHasSound(it)) {
        let urls = [];
        try { urls = await audioUrlsFor(it); } catch (e) { urls = []; }
        if (g !== listen.gen || !listen.on) return;
        if (urls.length) {
          listen.idx = i; listen.urls = urls; listen.ui = 0;
          showNowPlaying(it);
          listen.el.src = urls[0];
          listen.el.play().catch(err => { if (err && err.name === 'NotAllowedError') soundBlocked(true); });
          if (!st.done && i >= st.items.length - 5) loadMore();
          return;
        }
      }
      i += dir;
    }
  }
  function listenSkip(dir) { if (listen.on) playFrom(listen.idx + dir, dir); }

  function showNowPlaying(it) {
    root.querySelector('.l-sub').textContent = 'r/' + it.sub;
    root.querySelector('.l-title').textContent = it.title;
    root.querySelector('.l-art').style.backgroundImage = it.thumb ? `url("${it.thumb.replace(/"/g, '%22')}")` : '';
    root.querySelector('.l-bar div').style.width = '0';
    if (navigator.mediaSession && typeof MediaMetadata !== 'undefined') {
      try {
        navigator.mediaSession.metadata = new MediaMetadata({
          title: it.title, artist: 'r/' + it.sub, album: 'Swipe Viewer',
          artwork: it.thumb ? [{ src: it.thumb, sizes: '512x512' }] : [],
        });
      } catch (e) { /* ignore */ }
    }
  }
  function mediaSessionOn() {
    const ms = navigator.mediaSession;
    if (!ms) return;
    const h = (action, fn) => { try { ms.setActionHandler(action, fn); } catch (e) { /* not supported */ } };
    h('play', () => listen.el.play().catch(() => {}));
    h('pause', () => listen.el.pause());
    h('nexttrack', () => listenSkip(1));
    h('previoustrack', () => listenSkip(-1));
    h('stop', () => stopListening());
    h('seekto', d => { if (d && isFinite(d.seekTime)) listen.el.currentTime = d.seekTime; });
  }
  function stopListening(quiet) {
    if (!listen.on) return;
    listen.on = false;
    listen.gen++;
    if (listen.el) { listen.el.pause(); listen.el.removeAttribute('src'); try { listen.el.load(); } catch (e) { /* ignore */ } }
    root.classList.remove('listening');
    root.querySelector('[data-a="listen"]').classList.remove('on');
    const ms = navigator.mediaSession;
    if (ms) {
      try { ms.metadata = null; } catch (e) { /* ignore */ }
      ['play', 'pause', 'nexttrack', 'previoustrack', 'stop', 'seekto'].forEach(a => { try { ms.setActionHandler(a, null); } catch (e) { /* ignore */ } });
    }
    if (quiet) return;
    // back to the viewer at the post that was playing
    const i = listen.idx;
    st.active = -1;
    requestAnimationFrame(() => {
      if (i >= 0 && st.items[i]) { scroller.scrollTop = i * scroller.clientHeight; setActive(i); }
    });
  }

  /* ------------------------------------------------------------------ *
   * TV mode: remote control
   * ------------------------------------------------------------------ */
  function applyTv(announce) {
    const on = isTV();
    root.classList.toggle('tv', on);
    if (!on) hideTvBar();
    if (announce) toast(on ? 'TV mode on' : 'TV mode off');
    else if (on && !st.tvHint) { st.tvHint = true; setTimeout(() => toast('Hold OK or press Menu for controls'), 1500); }
    poke();
  }
  const tvBarOpen = () => !!(ui.tvbar && ui.tvbar.classList.contains('show'));
  function showTvBar() {
    ui.tvbar.querySelector('[data-a="auto"]').classList.toggle('on', !!S.autoplay);
    ui.tvbar.querySelector('[data-a="mute"]').classList.toggle('on', !S.muted);
    ui.tvbar.querySelector('[data-a="fs"]').classList.toggle('on', !!fsEl());
    ui.tvbar.classList.add('show');
    root.classList.add('baropen');
    root.classList.remove('idle', 'clean');
    clearTimeout(idleTimer);
    (st.tvFocus && st.tvFocus.isConnected ? st.tvFocus : ui.tvbar.querySelector('button')).focus();
  }
  function hideTvBar() {
    if (!ui.tvbar || !tvBarOpen()) return;
    const f = shadow.activeElement;
    if (f && ui.tvbar.contains(f)) { st.tvFocus = f; f.blur(); }
    ui.tvbar.classList.remove('show');
    root.classList.remove('baropen');
    poke();
  }

  // Move focus to the nearest control in the arrow's direction
  function spatialMove(container, dir) {
    const items = [...container.querySelectorAll('button, input')].filter(x => x.offsetParent !== null && !x.disabled);
    if (!items.length) return;
    const curEl = shadow.activeElement;
    if (!curEl || !items.includes(curEl)) { items[0].focus(); return; }
    const r = curEl.getBoundingClientRect();
    const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    let best = null, bestScore = Infinity;
    for (const it of items) {
      if (it === curEl) continue;
      const q = it.getBoundingClientRect();
      const x = q.left + q.width / 2, y = q.top + q.height / 2;
      const dx = x - cx, dy = y - cy;
      const along = dir === 'right' ? dx : dir === 'left' ? -dx : dir === 'down' ? dy : -dy;
      const across = dir === 'left' || dir === 'right' ? Math.abs(dy) : Math.abs(dx);
      if (along <= 2) continue;
      const score = along + across * 2.5;
      if (score < bestScore) { bestScore = score; best = it; }
    }
    if (best) { best.focus(); best.scrollIntoView({ block: 'nearest' }); }
  }

  function togglePlay() {
    if (st.multi) { const t = multi.tiles[multi.sel]; if (t) skipTile(t); return; }
    const v = st.cur;
    if (!v) { root.classList.toggle('clean'); return; }
    if (v.paused) { v._wantPlay = true; playV(v); flash('play'); } else { v._wantPlay = false; v.pause(); flash('pause'); }
  }
  function seek(sec) {
    const v = st.cur;
    if (!v || !isFinite(v.duration)) return;
    v.currentTime = Math.max(0, Math.min(v.duration - 0.1, v.currentTime + sec));
    toast(`${sec > 0 ? '+' : ''}${sec}s`);
  }

  const DIRS = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' };
  const isOK = e => e.key === 'Enter' || e.key === 'NumpadEnter' || e.key === 'Select' || e.keyCode === 23;
  const isBack = e => ['GoBack', 'BrowserBack', 'Escape', 'Backspace'].includes(e.key) || e.keyCode === 4 || e.keyCode === 10009;
  const isMenu = e => ['ContextMenu', 'Menu', 'Info', 'Guide'].includes(e.key) || e.keyCode === 82 || e.keyCode === 93;

  function onKeyUp(e) {
    if (!st.open || !isOK(e) || !st.okDown) return;
    const wasLong = st.okLong;
    clearTimeout(st.okTimer);
    st.okDown = false; st.okLong = false;
    e.preventDefault(); e.stopPropagation();
    if (!wasLong) togglePlay();
  }

  function onKey(e) {
    if (!st.open) return;
    const path = e.composedPath ? e.composedPath() : [];
    const target = path[0];
    const tv = root.classList.contains('tv');
    const handled = () => { e.preventDefault(); e.stopPropagation(); };
    const sheetOpen = ui.sheetWrap.classList.contains('show');
    if (st.fsOnTap && !fsEl()) { st.fsOnTap = false; requestFs().catch(() => {}); }
    poke();

    // --- settings sheet open ---
    if (sheetOpen) {
      const inInput = target && target.tagName === 'INPUT' && target.type === 'text';
      if (isBack(e) && !(inInput && e.key === 'Backspace')) { handled(); if (st.items.length) hideSheet(); return; }
      if (!tv) { e.stopPropagation(); return; }
      const dir = DIRS[e.key];
      if (dir && !(inInput && (dir === 'left' || dir === 'right'))) { handled(); spatialMove(ui.sheet, dir); return; }
      if (isOK(e) && target && target.tagName === 'INPUT' && target.type === 'checkbox') { handled(); target.click(); return; }
      e.stopPropagation();
      return;
    }

    // --- TV control row open ---
    if (tvBarOpen()) {
      handled();
      const dir = DIRS[e.key];
      if (dir === 'left' || dir === 'right') spatialMove(ui.tvbar, dir);
      else if (dir === 'up' || isBack(e) || isMenu(e)) hideTvBar();
      else if (isOK(e) && !e.repeat) {
        const b = shadow.activeElement;
        if (b && ui.tvbar.contains(b)) {
          const a = b.dataset.a;
          b.click();
          if (a === 'settings' || a === 'close' || a === 'open') hideTvBar(); else showTvBar();
        }
      }
      return;
    }

    if (target && /^(INPUT|TEXTAREA)$/.test(target.tagName)) { e.stopPropagation(); return; }
    const k = e.key;

    // OK / Enter: short press = play/pause, hold = controls
    if (isOK(e)) {
      handled();
      if (e.repeat) { if (!st.okLong && st.okDown) { st.okLong = true; clearTimeout(st.okTimer); showTvBar(); } return; }
      if (!tv) { togglePlay(); return; }
      st.okDown = true; st.okLong = false;
      clearTimeout(st.okTimer);
      st.okTimer = setTimeout(() => { if (st.okDown) { st.okLong = true; showTvBar(); } }, 600);
      return;
    }
    if (isMenu(e)) { handled(); showTvBar(); return; }
    if (st.multi) {
      const dir = DIRS[k], sl = multi.sel;
      if (dir) {
        handled();
        const c = t => { const r = t.el.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; };
        const from = multi.tiles[sl];
        if (from) {
          const [fx, fy] = c(from);
          let best = null, bs = Infinity;
          multi.tiles.forEach(t => {
            if (t === from) return;
            const [x, y] = c(t), dx = x - fx, dy = y - fy;
            const along = dir === 'right' ? dx : dir === 'left' ? -dx : dir === 'down' ? dy : -dy;
            const across = dir === 'left' || dir === 'right' ? Math.abs(dy) : Math.abs(dx);
            if (along > 2 && along + across * 2 < bs) { bs = along + across * 2; best = t; }
          });
          if (best) selectTile(best.i, true);
        }
        return;
      }
      if (k === ' ' || k === 'MediaPlayPause') { handled(); pauseTile(multi.tiles[sl]); return; }
      if (k === 's' || k === 'MediaTrackNext' || k === 'MediaFastForward') { handled(); skipTile(multi.tiles[sl]); return; }
      if (k === 'z') { handled(); const t = multi.tiles[sl]; if (t) zoomTile(t, multi.zoom !== t); return; }
    }
    if (k === 'x') { handled(); randomSub(); return; }
    if (k === 'l') { handled(); if (listen.on) stopListening(); else startListening(); return; }
    if (listen.on && (k === 'ArrowRight' || k === 'MediaTrackNext')) { handled(); listenSkip(1); return; }
    if (listen.on && (k === 'ArrowLeft' || k === 'MediaTrackPrevious')) { handled(); listenSkip(-1); return; }
    if (listen.on && (k === ' ' || k === 'MediaPlayPause')) { handled(); if (listen.el.paused) listen.el.play().catch(() => {}); else listen.el.pause(); return; }
    if (k === 'g') { handled(); if (st.multi) exitMulti(); else enterMulti(); return; }
    if (k === 'ArrowDown' || k === 'j' || k === 'PageDown' || k === 'MediaTrackNext' || k === 'ChannelDown') { handled(); goTo(st.active + 1); }
    else if (k === 'ArrowUp' || k === 'k' || k === 'PageUp' || k === 'MediaTrackPrevious' || k === 'ChannelUp') { handled(); goTo(st.active - 1); }
    else if (k === 'ArrowRight' || k === 'ArrowLeft') {
      handled();
      const { s, it, gi } = cur();
      const g = s && s.querySelector('.gal');
      const right = k === 'ArrowRight';
      // in a gallery, move between pictures; on a video, skip 10s
      if (g && (right ? gi < it.media.length - 1 : gi > 0)) g.scrollBy({ left: (right ? 1 : -1) * g.clientWidth, behavior: 'smooth' });
      else if (st.cur) seek(right ? 10 : -10);
    }
    else if (k === 'MediaFastForward') { handled(); seek(10); }
    else if (k === 'MediaRewind') { handled(); seek(-10); }
    else if (k === ' ' || k === 'MediaPlayPause') { handled(); togglePlay(); }
    else if (k === 'MediaPlay') { handled(); if (st.cur && st.cur.paused) togglePlay(); }
    else if (k === 'MediaPause') { handled(); if (st.cur && !st.cur.paused) togglePlay(); }
    else if (k === 'f') { handled(); toggleFs(); }
    else if (k === 'r') { handled(); rotate(90); }
    else if (k === 'R') { handled(); rotate(-90); }
    else if (k === 'm') { handled(); setMuted(!S.muted); }
    else if (k === 'd') { handled(); download(); }
    else if (k === 'a') { handled(); setAutoplay(!S.autoplay); }
    else if (k === 't') { handled(); S.tv = root.classList.contains('tv') ? 'off' : 'on'; save(); applyTv(true); }
    else if ((k === 'Escape' || (tv && isBack(e))) && !fsEl()) { handled(); closeViewer(); }
  }

  /* ------------------------------------------------------------------ *
   * Launcher button on Reddit pages
   * ------------------------------------------------------------------ */
  /* ------------------------------------------------------------------ *
   * Your own viewer page: open straight away, full page
   * Address extras: #home (home feed) or #r/aww (a subreddit)
   * ------------------------------------------------------------------ */
  function hostStart() {
    const msg = document.getElementById('msg');
    if (msg) msg.style.display = 'none';
    const h = decodeURIComponent(location.hash.replace(/^#/, ''));
    let m;
    if (/^home$/i.test(h)) { S.sub = HOME; save(); }
    else if ((m = h.match(/^r\/([A-Za-z0-9_+]+)/i))) { S.sub = m[1]; remember(m[1]); save(); }
    // shown if the viewer is closed
    const again = document.createElement('button');
    again.textContent = '\u25b6 Open Swipe Viewer';
    again.style.cssText = 'all:initial;position:fixed;left:50%;top:50%;transform:translate(-50%,-50%);cursor:pointer;font:700 20px system-ui,sans-serif;color:#fff;background:#ff4500;padding:18px 28px;border-radius:999px;';
    again.addEventListener('click', () => openViewer());
    document.body.appendChild(again);
    openViewer(true);
    st.fsOnTap = true;
    toast('Tap anywhere for full screen');
  }

  let launcher;
  hostStart();
})();
