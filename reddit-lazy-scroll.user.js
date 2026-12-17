// ==UserScript==
// @name         Lazy Scroll
// @namespace    https://github.com/timmul-sudo/reddit-media-grid
// @version      2.4.0
// @description  Thumb-stick scrolling for any website on a phone: hold your thumb still for a moment, then slide up or down; the further you slide, the faster it scrolls. Hold at the right of the circle to open what's under it (further right: forward), at the left to go back (further left: a menu for the link, picture, video or text under the stick); nudge sideways and back for the next or previous picture or post.
// @match        *://*/*
// @noframes
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @grant        GM_download
// @run-at       document-start
// @updateURL    https://timmul-sudo.github.io/reddit-media-grid/reddit-lazy-scroll.user.js
// @downloadURL  https://timmul-sudo.github.io/reddit-media-grid/reddit-lazy-scroll.user.js
// ==/UserScript==

(function () {
  'use strict';

  /* ---------------- settings ---------------- */
  const SPEEDS = { slow: 0.6, normal: 1, fast: 1.7 };
  const HOLDS = { short: 450, normal: 600, long: 800 };
  const S = Object.assign({ on: true, speed: 'normal', hold: 'normal', reversed: true }, (() => {
    try { return JSON.parse(GM_getValue('rls_settings', '{}')); } catch (e) { return {}; }
  })());
  if (!Array.isArray(S.offSites)) S.offSites = [];
  const save = () => GM_setValue('rls_settings', JSON.stringify(S));
  const SITE = location.hostname.replace(/^www\./, '');
  const offHere = () => S.offSites.includes(SITE);
  const enabled = () => S.on && !offHere();
  const cycle = (obj, cur) => { const k = Object.keys(obj); return k[(k.indexOf(cur) + 1) % k.length]; };
  function menus() {
    GM_registerMenuCommand(`Lazy scroll: ${S.on ? 'ON' : 'OFF'} (tap to switch)`, () => { S.on = !S.on; save(); toast('Lazy scroll ' + (S.on ? 'on' : 'off')); });
    GM_registerMenuCommand(`Lazy scroll on ${SITE}: ${offHere() ? 'OFF' : 'ON'} (tap to switch)`, () => {
      if (offHere()) S.offSites = S.offSites.filter(h => h !== SITE); else S.offSites.push(SITE);
      save(); stop(); toast(`Lazy scroll ${offHere() ? 'off' : 'on'} for ${SITE}`);
    });
    GM_registerMenuCommand(`Lazy scroll speed: ${S.speed} (tap to change)`, () => { S.speed = cycle(SPEEDS, S.speed); save(); toast('Lazy scroll speed: ' + S.speed); });
    GM_registerMenuCommand(`Lazy scroll hold time: ${S.hold} (tap to change)`, () => { S.hold = cycle(HOLDS, S.hold); save(); toast('Hold time: ' + S.hold); });
    GM_registerMenuCommand(`Lazy scroll direction: ${S.reversed ? 'drag (thumb up = scroll down)' : 'stick (thumb up = scroll up)'} (tap to switch)`, () => { S.reversed = !S.reversed; save(); toast(S.reversed ? 'Thumb up scrolls down' : 'Thumb up scrolls up'); });
  }
  try { menus(); } catch (e) { /* menu not available */ }

  /* ---------------- tuning ---------------- */
  const MOVE_SLOP = 10;    // px your thumb may wander while holding before it counts as a normal swipe
  const DEAD_ZONE = 14;    // px around the press point where nothing scrolls
  const MAX_SPEED = 7000;  // px per second
  const EDGE = 36;         // px left that counts as "at the edge of the circle" (go back)
  const EDGE_OPEN = 28;    // px right that counts as "at the edge" (open the post), a slightly shorter drag
  const EDGE_HOLD = 550;   // ms to hold at the edge before the post opens
  const FAR = 56;          // px sideways for the outer ring: right = forward, left = menu
  const ZONES = {
    open: { icon: '\u2197', label: 'Open' },
    back: { icon: '\u21A9', label: 'Back' },
    fwd:  { icon: '\u21AA', label: 'Forward' },
    menu: { icon: '\u2630', label: 'Menu' },
  };
  const zoneFor = (dx, out) => !out ? null
    : dx > 0 ? (out >= FAR ? 'fwd' : out >= EDGE_OPEN ? 'open' : null)
    : (out >= FAR ? 'menu' : out >= EDGE ? 'back' : null);
  const NUDGE = 22;        // px sideways (and back) that flips a gallery
  const NUDGE_TIME = 600;  // ms the nudge may take
  // speed grows faster than distance, so small moves give fine control and big ones fly
  const speedFor = d => {
    const a = Math.abs(d) - DEAD_ZONE;
    if (a <= 0) return 0;
    return Math.sign(d) * Math.min(MAX_SPEED, 0.9 * Math.pow(a, 1.68) * SPEEDS[S.speed]);
  };

  /* ---------------- state ---------------- */
  let press = null;     // { x, y, id, target, timer }
  let active = null;    // { x0, y0, y, scroller, raf, last }
  let swallowClickUntil = 0;
  let lastClickAt = 0;
  let stopTouch = null; // the touch that stopped cruising
  // after the stick opens a post: the next touch starts it again at once, no hold needed
  const ARM_MS = 6000;
  let armedUntil = 0;
  let carried = null;   // where the stick was on the last page: { x0, y0 }
  // the hand-over is written two ways: the tab's own storage (instant, same site) and
  // Tampermonkey's (works across sites, but may not be saved if the page leaves quickly)
  const readCarry = () => {
    const out = [];
    try { out.push(JSON.parse(sessionStorage.getItem('rls_carry') || 'null')); } catch (e) { /* ignore */ }
    try { const raw = GM_getValue('rls_carry', 0); out.push(typeof raw === 'string' ? JSON.parse(raw) : { t: +raw }); } catch (e) { /* ignore */ }
    return out.filter(c => c && c.t && Date.now() - c.t < 10000).sort((p, q) => q.t - p.t)[0] || null;
  };
  const clearCarry = () => {
    try { sessionStorage.removeItem('rls_carry'); } catch (e) { /* ignore */ }
    try { GM_setValue('rls_carry', 0); } catch (e) { /* ignore */ }
  };
  {
    const c = readCarry();
    if (c) {
      armedUntil = Date.now() + ARM_MS;
      if (c.x0 != null) carried = { x0: c.x0, y0: c.y0 };
      clearCarry();
      if (c.scrollY) restoreScroll(c.scrollY);
      if (c.cv) { armedUntil = 0; carried = null; whenReady(() => { setTimeout(() => cruiseFrom(c), 0); }); }
      const tell = () => { if (armedUntil > Date.now() && !active) toast('Touch to keep scrolling'); };
      setTimeout(() => { if (document.body) tell(); else document.addEventListener('DOMContentLoaded', tell, { once: true }); }, 0);
    }
  }
  function whenReady(fn) { if (document.body) fn(); else document.addEventListener('DOMContentLoaded', fn, { once: true }); }
  // put the new page where the preview was scrolled to (again after it finishes loading, as pages jump about)
  function restoreScroll(y) {
    const go = () => { if (window.scrollY < y - 2) window.scrollTo(0, y); };
    whenReady(go);
    window.addEventListener('load', () => { go(); setTimeout(go, 300); }, { once: true });
  }
  // keep cruising on the new page at the speed you let go at
  function cruiseFrom(c) {
    if (active || !enabled()) return;
    active = { x0: c.x0, y0: c.y0, x: c.x0, y: c.y0, id: null, scroller: scrollerFor(document.body), carry: 0, last: 0, side: null, edgeT: 0, target: null };
    drawUi();
    cruise(c.cv);
    active.raf = requestAnimationFrame(tick);
  }
  function arm(a) {
    armedUntil = Date.now() + ARM_MS;
    const v = JSON.stringify({ t: Date.now(), x0: a.x0, y0: a.y0 });
    try { sessionStorage.setItem('rls_carry', v); } catch (e) { /* ignore */ }
    try { GM_setValue('rls_carry', v); } catch (e) { /* ignore */ }
  }
  // a new page has loaded but the thumb that opened it never left the screen: if the browser
  // still tells this page about that thumb moving, pick it up with the stick where it was
  function adopt(x, y, target, id) {
    if (active || press || !carried || armedUntil < Date.now() || !enabled()) return false;
    armedUntil = 0;
    clearCarry();
    press = { x: carried.x0, y: carried.y0, id, target };
    carried = null;
    start();
    active.x = x; active.y = y;
    active.opened = true;     // the thumb is probably still at the edge: don't open something else
    active.maxD = 99;
    drawUi();
    return true;
  }

  // things the long press must not take over
  const excluded = el => !!(el && el.closest && el.closest(
    'input, textarea, select, [contenteditable=""], [contenteditable="true"], #rsv-host, #rsv-launcher, #rls-menu, video, iframe, canvas, [role="application"]'));

  // what to scroll: the nearest scrollable box under the thumb, else the page
  function scrollerFor(el) {
    const d = (el && el.ownerDocument) || document;
    for (let n = el; n && n !== d.body && n !== d.documentElement; n = n.parentElement || (n.getRootNode && n.getRootNode().host)) {
      if (!n.tagName) continue;
      const cs = (d.defaultView || window).getComputedStyle(n);
      if (/(auto|scroll)/.test(cs.overflowY) && n.scrollHeight > n.clientHeight + 20) return n;
    }
    return d.scrollingElement || d.documentElement;
  }

  /* ---------------- on-screen stick ---------------- */
  let ui = null;
  function buildUi() {
    const host = document.createElement('div');
    host.id = 'rls-host';
    host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483646;display:none';
    const sh = host.attachShadow({ mode: 'open' });
    sh.innerHTML = `<div class="w"><style>
      .base{position:fixed;width:84px;height:84px;margin:-42px 0 0 -42px;border-radius:50%;border:2px solid #fff8;background:#0004;box-shadow:0 0 0 1px #0003}
      .far{position:fixed;width:${FAR * 2}px;height:${FAR * 2}px;margin:-${FAR}px 0 0 -${FAR}px;border-radius:50%;border:2px dashed #fff6}
      .label{position:fixed;transform:translate(-50%,-100%);margin-top:-${FAR + 8}px;background:#1a1a1be6;color:#fff;padding:4px 12px;border-radius:999px;font:600 14px system-ui,sans-serif;white-space:nowrap;display:none}
      .zone{position:fixed;width:${DEAD_ZONE * 2}px;height:${DEAD_ZONE * 2}px;margin:-${DEAD_ZONE}px 0 0 -${DEAD_ZONE}px;border-radius:50%;background:#fff3}
      .line{position:fixed;width:3px;margin-left:-1.5px;background:linear-gradient(#ff4500,#ff4500cc);border-radius:2px}
      .knob{position:fixed;width:44px;height:44px;margin:-22px 0 0 -22px;border-radius:50%;background:#ff4500;box-shadow:0 2px 10px #0008;display:grid;place-items:center;color:#fff;font:700 18px system-ui,sans-serif}
      .cruise .base,.cruise .zone,.cruise .line,.cruise .far,.cruise .label{display:none}
      .cruise .knob{opacity:.75;width:36px;height:36px;margin:-18px 0 0 -18px;font-size:15px}
      .knob.edge{color:#c23000;text-shadow:0 0 3px #fff;background:conic-gradient(#fff calc(var(--p) * 1%), #ff4500 0);box-shadow:0 0 0 3px #ff4500,0 2px 10px #0008}
    </style><div class="far"></div><div class="base"></div><div class="zone"></div><div class="label"></div><div class="line"></div><div class="knob"></div></div>`;
    (document.body || document.documentElement).appendChild(host);
    return { host, wrap: sh.querySelector('.w'), base: sh.querySelector('.base'), zone: sh.querySelector('.zone'), far: sh.querySelector('.far'), label: sh.querySelector('.label'), line: sh.querySelector('.line'), knob: sh.querySelector('.knob') };
  }
  function drawUi() {
    if (!ui || !ui.host.isConnected) ui = buildUi();
    const { x0, y0, y } = active;
    const dx = active.x - x0;
    const side = Math.abs(dx) > DEAD_ZONE && Math.abs(dx) > Math.abs(y - y0);
    const kx = side ? x0 + Math.max(-FAR - 8, Math.min(FAR + 8, dx)) : x0;
    ui.host.style.display = 'block';
    for (const e of [ui.base, ui.zone, ui.far, ui.label]) { e.style.left = x0 + 'px'; e.style.top = y0 + 'px'; }
    ui.knob.style.left = kx + 'px'; ui.knob.style.top = (side ? y0 : y) + 'px';
    // the arrow shows which way the page is going
    const goingDown = (y > y0 + DEAD_ZONE) !== !!S.reversed;
    const z = active.edgeT && ZONES[active.edgeZone];
    ui.knob.textContent = side ? (z ? z.icon : dx < 0 ? '\u25C0' : '\u25B6') : Math.abs(y - y0) <= DEAD_ZONE ? '' : goingDown ? '\u25BC' : '\u25B2';
    ui.knob.classList.toggle('edge', !!z);
    const loading = active.frame && !active.frameReady;
    ui.label.style.display = z || loading ? 'block' : 'none';
    if (z) ui.label.textContent = z.label; else if (loading) ui.label.textContent = 'Loading\u2026';
    ui.line.style.display = side ? 'none' : 'block';
    ui.line.style.left = x0 + 'px';
    ui.line.style.top = Math.min(y0, y) + 'px';
    ui.line.style.height = Math.abs(y - y0) + 'px';
  }
  function hideUi() { if (ui) { ui.host.style.display = 'none'; ui.wrap.classList.remove('cruise'); } }

  let toastEl = null, toastT = 0;
  function toast(msg) {
    if (!toastEl) {
      toastEl = document.createElement('div');
      toastEl.style.cssText = 'position:fixed;left:50%;bottom:90px;transform:translateX(-50%);background:#1a1a1b;color:#fff;padding:10px 16px;border-radius:999px;font:14px system-ui,sans-serif;z-index:2147483647;pointer-events:none;transition:opacity .3s';
      (document.body || document.documentElement).appendChild(toastEl);
    }
    toastEl.textContent = msg; toastEl.style.opacity = '1';
    clearTimeout(toastT); toastT = setTimeout(() => { toastEl.style.opacity = '0'; }, 1600);
  }

  /* ---------------- scrolling loop ---------------- */
  function currentSpeed(a) {
    const dx = a.x - a.x0, dy = a.y - a.y0;
    const sideways = Math.abs(dx) > DEAD_ZONE && Math.abs(dx) > Math.abs(dy);
    return sideways ? 0 : speedFor(dy) * (S.reversed ? -1 : 1);
  }
  function tick(now) {
    if (!active) return;
    const dt = Math.min(0.05, (now - (active.last || now)) / 1000);
    active.last = now;
    const v = active.frame && !active.frameReady ? 0 : active.cruise ? active.cv : currentSpeed(active);
    if (v) {
      active.carry += v * dt;
      const step = Math.trunc(active.carry);
      if (step) {
        active.carry -= step;
        if (!active.scroller || !active.scroller.isConnected) active.scroller = scrollerFor(underStick(active) || document.body);
        const sc = active.scroller;
        const page = sc === document.scrollingElement || sc === document.documentElement;
        const before = page ? window.scrollY : sc.scrollTop;
        if (page) window.scrollBy(0, step); else sc.scrollTop += step;
        // cruising and the page can't go any further (top or bottom): stop
        if (active.cruise) {
          if ((page ? window.scrollY : sc.scrollTop) === before) { if (++active.stuck > 8) { stop(); return; } }
          else active.stuck = 0;
        }
      }
    }
    if (active.edgeT && ui) { ui.knob.style.setProperty('--p', Math.min(100, (now - (active.edgeAtPerf || (active.edgeAtPerf = now))) / EDGE_HOLD * 100)); }
    else if (active.edgeAtPerf) active.edgeAtPerf = 0;
    active.raf = requestAnimationFrame(tick);
  }

  /* ---------------- sideways: hold at the edge = open, nudge and back = gallery ---------------- */
  function sideMoves() {
    const a = active;
    const dx = a.x - a.x0, dy = a.y - a.y0;
    const out = Math.abs(dx) > Math.abs(dy) ? Math.abs(dx) : 0;
    // going out sideways
    if (out >= NUDGE && !a.side && !a.opened) a.side = { dir: Math.sign(dx), at: Date.now(), fired: false };
    // at the edge: start (or keep) the hold-to-open countdown
    if (a.opened && Math.abs(dx) < DEAD_ZONE) a.opened = false;
    // which ring the thumb is in; moving to another ring starts its countdown again
    let zone = a.opened ? null : zoneFor(dx, out);
    if (a.frame && zone !== 'back') zone = null;   // previewing a page: only "back" (close the preview)
    if (zone) {
      if (zone !== a.edgeZone) {
        clearTimeout(a.edgeT);
        a.edgeZone = zone;
        a.edgeAtPerf = 0;
        a.edgeT = setTimeout(() => {
          if (active !== a) return;
          a.side && (a.side.fired = true);
          if (zone === 'open') openUnderStick(a);
          else if (zone === 'back') { if (a.frame) closePreview(a); else goHistory(a, -1); }
          else if (zone === 'fwd') goHistory(a, 1);
          else openMenu(a);
        }, EDGE_HOLD);
      }
    } else if (a.edgeT) { clearTimeout(a.edgeT); a.edgeT = 0; a.edgeZone = null; }
    // back in the middle: that was a nudge
    if (a.side && Math.abs(dx) < DEAD_ZONE) {
      const sd = a.side;
      a.side = null;
      if (!a.frame && !sd.fired && Date.now() - sd.at < NUDGE_TIME && !flipGallery(a, sd.dir)) stepItem(a, S.reversed ? sd.dir < 0 : sd.dir > 0);
    }
  }

  // the thing under the middle of the stick (ignoring the stick itself)
  function underStick(a) {
    if (ui) ui.host.style.display = 'none';
    let el = document.elementFromPoint(a.x0, a.y0);
    while (el && el.shadowRoot) {
      const inner = el.shadowRoot.elementFromPoint(a.x0, a.y0);
      if (!inner || inner === el) break;
      el = inner;
    }
    if (ui && active) ui.host.style.display = 'block';
    return el;
  }
  const up = n => n.parentElement || (n.getRootNode && n.getRootNode().host) || null;
  function closestAcross(el, sel) {
    for (let n = el; n; n = up(n)) if (n.matches && n.matches(sel)) return n;
    return null;
  }

  /* ---------------- items: the posts / results / comments a page is made of ---------------- */
  const IS_REDDIT = /(^|\.)reddit\.com$/.test(location.hostname);
  const REDDIT_POST = 'shreddit-post, .thing.link, [data-testid="post-container"]';
  const wide = r => r.width >= innerWidth * 0.5 && r.height >= 40 && r.height <= innerHeight * 3;
  const sig = n => {
    const c = n.classList && [...n.classList].find(x => !/^(is-|has-|active|selected|hover|focus)/.test(x));
    return n.tagName.toLowerCase() + (c ? '.' + CSS.escape(c) : '');
  };
  // how many of an element's siblings look like it
  function twins(n) {
    const p = n.parentElement;
    if (!p) return 0;
    const me = sig(n);
    let k = 0;
    for (const c of p.children) if (c !== n && sig(c) === me) k++;
    return k;
  }
  // the item under the stick: Reddit's post, else an <article>, else the lowest wide block
  // that repeats (two or more look-alike siblings), like a search result or a tweet
  function itemFor(el) {
    if (!el) return null;
    if (IS_REDDIT) { const p = closestAcross(el, REDDIT_POST); if (p) return p; }
    const art = closestAcross(el, 'article, [role="article"]');
    if (art && wide(art.getBoundingClientRect())) return art;
    for (let n = el; n && n !== document.body && n !== document.documentElement; n = up(n)) {
      if (!(n instanceof Element)) continue;
      if (wide(n.getBoundingClientRect()) && twins(n) >= 2) return n;
    }
    return null;
  }
  // all the items like this one on the page, top to bottom
  function itemsLike(item) {
    let sel = sig(item);
    if (item.matches('article')) sel = 'article';
    else if (item.matches('[role="article"]')) sel = '[role="article"]';
    else if (IS_REDDIT && item.matches(REDDIT_POST)) sel = REDDIT_POST;
    const root = item.getRootNode && item.getRootNode().querySelectorAll ? item.getRootNode() : document;
    return [...root.querySelectorAll(sel)]
      .filter(n => !n.parentElement || !n.parentElement.closest(sel) || n === item || sel === sig(item)) // outermost ones, except look-alike blocks
      .map(n => ({ n, r: n.getBoundingClientRect() }))
      .filter(o => o.r.width >= innerWidth * 0.4 && o.r.height >= 20)
      .sort((p, q) => p.r.top - q.r.top);
  }
  // height of a header stuck to the top of the screen, so items don't snap underneath it
  function topCover() {
    let n = document.elementFromPoint(innerWidth / 2, 2);
    for (; n && n !== document.body && n !== document.documentElement; n = n.parentElement) {
      const pos = getComputedStyle(n).position;
      if (pos === 'fixed' || pos === 'sticky') {
        const r = n.getBoundingClientRect();
        return r.top <= 2 && r.bottom < innerHeight * 0.3 ? r.bottom : 0;
      }
    }
    return 0;
  }
  // snap the next / previous item to the top of the screen
  function stepItem(a, next) {
    const item = itemFor(underStick(a));
    if (!item) return false;
    const list = itemsLike(item);
    if (list.length < 2) return false;
    const line = topCover() + 6;
    let target;
    if (next) target = list.find(o => o.r.top > line + 24);  // skip one that is already (nearly) at the top
    else {
      const cur = list.find(o => o.r.bottom > line);
      // halfway through an item: back to its top first
      target = cur && cur.r.top < line - 20 ? cur : [...list].reverse().find(o => o.r.top < line - 4);
    }
    if (!target) return false;
    const by = target.r.top - line + 2;
    const sc = scrollerFor(target.n);
    if (sc === document.scrollingElement || sc === document.documentElement) window.scrollBy({ top: by, behavior: 'smooth' });
    else sc.scrollBy({ top: by, behavior: 'smooth' });
    pulse();
    return true;
  }

  // the link to open for what's under the stick
  function linkFor(el) {
    if (IS_REDDIT) {
      const post = closestAcross(el, REDDIT_POST + ', article');
      if (post) {
        const a = post.querySelector('a[slot="full-post-link"]') || post.querySelector('a[href*="/comments/"]') || post.querySelector('a.title');
        if (a) return { a, post: true };
      }
    }
    const a = closestAcross(el, 'a[href]');
    if (a) return { a, post: false };
    // not on a link: the item's main link (the one in its heading, else its first proper one)
    const item = itemFor(el);
    if (item) {
      const m = item.querySelector('h1 a[href], h2 a[href], h3 a[href], h4 a[href], a[href] h1, a[href] h2, a[href] h3') ||
        [...item.querySelectorAll('a[href]')].find(x => (x.textContent || '').trim().length >= 12 && !/^(javascript:|#)/.test(x.getAttribute('href')));
      if (m) return { a: m.closest('a[href]') || m, post: true };
    }
    return null;
  }

  // open the post under the stick, as if you'd tapped it
  function openUnderStick(a) {
    const el = underStick(a);
    clearTimeout(a.edgeT); a.edgeT = 0; a.edgeZone = null;
    a.opened = true;          // no second open until your thumb is back in the middle
    a.openedAt = Date.now();
    a.side = null;
    if (!el) return;
    const target = (linkFor(el) || {}).a || el;
    try { if (navigator.vibrate) navigator.vibrate([10, 40, 10]); } catch (e) { /* ignore */ }
    swallowClickUntil = 0;
    arm(a);
    // if the site doesn't handle the click itself (it would load a whole new page and your thumb
    // would be lost), show that page in a preview over this one instead, so the same thumb keeps steering
    const href = target.href && String(target.href);
    let watch = null;
    if (href && canPreview(target, href)) {
      watch = e => {
        window.removeEventListener('click', watch, false);
        if (e.defaultPrevented || e.target !== target && !(e.composedPath && e.composedPath().includes(target))) return;
        e.preventDefault();
        openPreview(a, href);
      };
      window.addEventListener('click', watch, false);
    }
    target.click();
    if (watch) window.removeEventListener('click', watch, false);
    // the post's page may scroll in a different box: look again as it appears
    if (!a.frame) rescan(a);
  }

  /* ---------------- preview: a new page shown over this one while the thumb is still down ---------------- */
  function canPreview(link, href) {
    try {
      const u = new URL(href, location.href);
      if (u.origin !== location.origin || !/^https?:$/.test(u.protocol)) return false;   // other sites can't be steered inside a frame
      if (u.pathname === location.pathname && u.search === location.search && u.hash) return false; // a jump within this page
    } catch (e) { return false; }
    const t = (link.getAttribute('target') || '').toLowerCase();
    return !(t && t !== '_self' && t !== '_top') && !link.hasAttribute('download');
  }
  function openPreview(a, url) {
    const f = document.createElement('iframe');
    f.id = 'rls-preview';
    f.style.cssText = 'position:fixed;inset:0;width:100vw;height:100vh;border:0;margin:0;z-index:2147483645;background:#fff;pointer-events:none';
    f.src = url;
    a.frame = f; a.frameUrl = url; a.frameReady = false;
    (document.body || document.documentElement).appendChild(f);
    const fail = () => {
      if (a.frame !== f) return;
      document.removeEventListener('securitypolicyviolation', onCsp);
      a.frameFailed = true;
      if (active === a) location.href = url;   // just go there the normal way
    };
    // the site's own security policy may not allow showing its pages inside a frame: give up at once
    const onCsp = e => { if (/^(frame|child|default)-src/.test(e.effectiveDirective || e.violatedDirective || '')) fail(); };
    document.addEventListener('securitypolicyviolation', onCsp);
    // the page has to load inside the frame and be readable by us; if the site refuses (or it
    // redirects to another site), just go there the normal way
    const check = () => {
      if (a.frame !== f) return;
      let d = null;
      try { d = f.contentDocument; } catch (e) { return fail(); }
      if (!d || (d.URL !== 'about:blank' && !d.URL.startsWith(location.origin + '/'))) return fail();
      // ready once the real page (not a blank or error page) has something to show
      if (d.URL.startsWith(location.origin + '/') && d.body && (d.readyState !== 'loading' || d.body.children.length > 2)) {
        a.frameReady = true;
        document.removeEventListener('securitypolicyviolation', onCsp);
        f.addEventListener('load', () => { if (a.frame === f) a.scroller = scrollerFor(d.elementFromPoint(a.x0, a.y0) || d.body); }, { once: true });
        a.scroller = scrollerFor(d.elementFromPoint(a.x0, a.y0) || d.body);
        if (ui) drawUi();
        return;
      }
      setTimeout(check, 100);
    };
    f.addEventListener('load', () => { if (!a.frameReady) { let d = null; try { d = f.contentDocument; } catch (e) { /* refused */ } if (!d || !d.URL.startsWith(location.origin + '/')) fail(); else check(); } });
    setTimeout(check, 150);
    setTimeout(() => { if (a.frame === f && !a.frameReady) fail(); }, 6000);
    drawUi();
  }
  function closePreview(a) {
    clearTimeout(a.edgeT); a.edgeT = 0; a.edgeZone = null;
    a.opened = true; a.side = null;
    if (a.frame) a.frame.remove();
    a.frame = null; a.frameReady = false;
    a.scroller = scrollerFor(underStick(a) || document.body);
    try { if (navigator.vibrate) navigator.vibrate([10, 40, 10]); } catch (e) { /* ignore */ }
    clearCarry(); armedUntil = 0;
  }
  // thumb lifted while previewing: go to the real page, at the same place, still cruising if you were
  function commitPreview(a, v) {
    const f = a.frame;
    let url = a.frameUrl, y = 0;
    try {
      const d = f.contentDocument;
      if (d && d.URL.startsWith(location.origin + '/')) { url = d.URL; if (a.scroller === d.scrollingElement) y = Math.round(d.scrollingElement.scrollTop); }
    } catch (e) { /* ignore */ }
    const c = JSON.stringify({ t: Date.now(), x0: a.x0, y0: a.y0, scrollY: y, cv: v || 0 });
    try { sessionStorage.setItem('rls_carry', c); } catch (e) { /* ignore */ }
    try { GM_setValue('rls_carry', c); } catch (e) { /* ignore */ }
    a.frame = null;           // leave the preview showing until the real page replaces it
    a.committed = true;
    location.href = url;
  }
  // hold at the left edge: back; at the far right: forward (the browser's own buttons)
  function goHistory(a, dir) {
    clearTimeout(a.edgeT); a.edgeT = 0; a.edgeZone = null;
    a.opened = true;          // nothing more until your thumb is back in the middle
    a.openedAt = Date.now();
    a.side = null;
    try { if (navigator.vibrate) navigator.vibrate([10, 40, 10]); } catch (e) { /* ignore */ }
    arm(a);
    if (dir < 0) history.back(); else history.forward();
    rescan(a);
  }
  function rescan(a) {
    let n = 0;
    const look = () => {
      if (active !== a || a.frame) return;
      const el = underStick(a);
      if (el) a.scroller = scrollerFor(el);
      if (++n < 12) setTimeout(look, 250);
    };
    setTimeout(look, 150);
  }

  // a nudge left / right over a gallery: next / previous picture
  function flipGallery(a, dir) {
    // like swiping: nudge left = next picture (with the reversed direction setting), right = previous
    const next = S.reversed ? dir < 0 : dir > 0;
    const el = underStick(a);
    if (!el) return false;
    // Reddit's gallery: press its own next / previous button
    const gal = closestAcross(el, 'gallery-carousel, shreddit-gallery-carousel, [class*="gallery"], [data-testid*="gallery"]');
    if (gal) {
      const roots = [gal, gal.shadowRoot].filter(Boolean);
      const want = next ? /next/i : /prev/i;
      for (const r of roots) {
        const b = [...r.querySelectorAll('button, [role="button"]')].find(x => want.test((x.getAttribute('aria-label') || '') + ' ' + (x.getAttribute('slot') || '') + ' ' + (x.className || '')));
        if (b) { b.click(); pulse(); return true; }
      }
    }
    // anything else that scrolls sideways (a carousel): move it by one picture
    for (let n = el; n && n !== document.body && n !== document.documentElement; n = up(n)) {
      if (!(n instanceof Element)) continue;
      const cs = getComputedStyle(n);
      if (/(auto|scroll)/.test(cs.overflowX) && n.scrollWidth > n.clientWidth + 20) {
        n.scrollBy({ left: (next ? 1 : -1) * n.clientWidth, behavior: 'smooth' });
        pulse();
        return true;
      }
    }
    return false;
  }
  function pulse() { try { if (navigator.vibrate) navigator.vibrate(8); } catch (e) { /* ignore */ } }

  /* ---------------- far left: a menu for what's under the stick ---------------- */
  let menuHost = null;
  function closeMenu() { if (menuHost) { menuHost.remove(); menuHost = null; } }
  // everything under the middle of the stick, inside shadow roots too
  function stackUnder(a) {
    if (ui) ui.host.style.display = 'none';
    const out = [];
    const walk = root => {
      for (const n of root.elementsFromPoint(a.x0, a.y0)) {
        if (out.includes(n)) continue;
        out.push(n);
        if (n.shadowRoot && n.shadowRoot !== root) walk(n.shadowRoot);
      }
    };
    try { walk(document); } catch (e) { /* ignore */ }
    if (ui && active) ui.host.style.display = 'block';
    return out;
  }
  function copy(text) {
    const fallback = () => {
      const t = document.createElement('textarea');
      t.value = text; t.style.cssText = 'position:fixed;opacity:0';
      document.body.appendChild(t); t.select();
      let ok = false;
      try { ok = document.execCommand('copy'); } catch (e) { /* ignore */ }
      t.remove();
      toast(ok ? 'Copied' : 'Could not copy');
    };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(() => toast('Copied'), fallback);
    else fallback();
  }
  function share(url, title) {
    if (navigator.share) navigator.share({ url, title }).catch(() => { /* closed */ });
    else copy(url);
  }
  function saveImage(url) {
    const openIt = () => { toast('Long-press the picture to save it'); location.href = url; };
    if (typeof GM_download !== 'function') return openIt();
    const name = decodeURIComponent(url.split(/[?#]/)[0].split('/').pop() || 'image.jpg');
    try { GM_download({ url, name, onload: () => toast('Saved ' + name), onerror: openIt }); toast('Saving\u2026'); }
    catch (e) { openIt(); }
  }
  function scrollEnd(sc, toBottom) {
    const page = !sc || sc === document.scrollingElement || sc === document.documentElement;
    if (page) window.scrollTo({ top: toBottom ? document.documentElement.scrollHeight : 0 });
    else sc.scrollTop = toBottom ? sc.scrollHeight : 0;
  }
  function openMenu(a) {
    clearTimeout(a.edgeT); a.edgeT = 0; a.edgeZone = null;
    a.opened = true;          // nothing more until your thumb is back in the middle
    a.side = null;
    const el = underStick(a);
    const stack = stackUnder(a);
    const sc = a.scroller;
    const sections = [];
    const link = el && linkFor(el);
    if (link) {
      const href = link.a.href;
      sections.push([link.post ? 'Post' : 'Link', [
        ['Open', () => link.a.click()],
        ['Copy link', () => copy(href)],
        ['Share link', () => share(href)],
      ]]);
    }
    const img = stack.find(n => n.tagName === 'IMG' && (n.currentSrc || n.src)) || (el && closestAcross(el, 'img'));
    if (img) {
      const src = img.currentSrc || img.src;
      sections.push(['Picture', [
        ['Save picture', () => saveImage(src)],
        ['Open picture', () => { location.href = src; }],
        ['Copy picture link', () => copy(src)],
        ['Share picture', () => share(src)],
      ]]);
    }
    let vid = stack.find(n => n.tagName === 'VIDEO');
    if (!vid && el) { const pl = closestAcross(el, 'shreddit-player, shreddit-player-2'); vid = pl && ((pl.shadowRoot && pl.shadowRoot.querySelector('video')) || pl.querySelector('video')); }
    if (vid) {
      sections.push(['Video', [
        [vid.paused ? 'Play' : 'Pause', () => { if (vid.paused) vid.play(); else vid.pause(); }],
        ['Full screen', () => (vid.requestFullscreen || vid.webkitEnterFullscreen).call(vid)],
      ]]);
    }
    const para = el && closestAcross(el, 'p, li, blockquote, pre, h1, h2, h3, h4, h5, h6, td');
    if (para && para.innerText.trim()) {
      sections.push(['Text', [
        ['Copy text', () => copy(para.innerText.trim())],
        ['Select text', () => { const r = document.createRange(); r.selectNodeContents(para); const s = window.getSelection(); s.removeAllRanges(); s.addRange(r); }],
      ]]);
    }
    sections.push(['Page', [
      ['Top of page', () => scrollEnd(sc, false)],
      ['Bottom of page', () => scrollEnd(sc, true)],
      ['Reload', () => location.reload()],
      ['Copy page link', () => copy(location.href)],
      ['Share page', () => share(location.href, document.title)],
    ]]);
    try { if (navigator.vibrate) navigator.vibrate([10, 40, 10]); } catch (e) { /* ignore */ }
    showMenu(sections, a.x0, a.y0);
  }
  function showMenu(sections, x, y) {
    closeMenu();
    const host = document.createElement('div');
    host.id = 'rls-menu';
    host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647';
    const sh = host.attachShadow({ mode: 'open' });
    sh.innerHTML = `<style>
      .m{position:fixed;pointer-events:auto;min-width:210px;max-width:85vw;max-height:70vh;overflow:auto;overscroll-behavior:contain;background:#1a1a1b;color:#fff;border-radius:14px;box-shadow:0 6px 30px #000b;font:15px system-ui,sans-serif;padding:4px 0}
      .h{padding:10px 16px 2px;font-size:11px;letter-spacing:.06em;text-transform:uppercase;color:#999}
      button{display:block;width:100%;text-align:left;background:none;border:0;color:inherit;font:inherit;padding:11px 16px}
      button:active{background:#ffffff22}
    </style><div class="m"></div>`;
    const m = sh.querySelector('.m');
    for (const [title, items] of sections) {
      const h = document.createElement('div');
      h.className = 'h'; h.textContent = title;
      m.appendChild(h);
      for (const [label, fn] of items) {
        const b = document.createElement('button');
        b.textContent = label;
        b.addEventListener('click', e => {
          e.stopPropagation();
          closeMenu();
          try { fn(); } catch (er) { toast('That didn\u2019t work here'); }
        });
        m.appendChild(b);
      }
    }
    (document.body || document.documentElement).appendChild(host);
    menuHost = host;
    // next to the stick, kept on screen
    const r = m.getBoundingClientRect();
    const left = Math.min(Math.max(8, x - r.width / 2), innerWidth - r.width - 8);
    let top = y - r.height - FAR - 12;
    if (top < 8) top = Math.min(innerHeight - r.height - 8, y + FAR + 12);
    m.style.left = left + 'px';
    m.style.top = Math.max(8, top) + 'px';
  }
  const inMenu = e => !!(menuHost && e.composedPath && e.composedPath().includes(menuHost));

  /* ---------------- touch handling ---------------- */
  function start() {
    const p = press;
    press = null;
    if (!p) return;
    active = { x0: p.x, y0: p.y, x: p.x, y: p.y, id: p.id, scroller: scrollerFor(p.target), carry: 0, last: 0, side: null, edgeT: 0, target: p.target };
    // touch events keep going to the element the thumb first landed on, even after Reddit
    // swaps the page and removes it, so listen there too (not only on the window)
    p.target.addEventListener('touchmove', onMove, { passive: false });
    p.target.addEventListener('touchend', end, { passive: false });
    p.target.addEventListener('touchcancel', end, { passive: false });
    // no text selection or long-press menu while the stick is in use
    document.documentElement.style.setProperty('user-select', 'none', 'important');
    document.documentElement.style.setProperty('-webkit-user-select', 'none', 'important');
    try { window.getSelection().removeAllRanges(); } catch (e) { /* ignore */ }
    try { if (navigator.vibrate) navigator.vibrate(15); } catch (e) { /* ignore */ }
    active.startedAt = Date.now();
    drawUi();
    active.raf = requestAnimationFrame(tick);
  }
  function stop() {
    if (!active) return;
    if (active.frame) {        // still previewing when the stick ends: go to that page for real
      if (active.frameReady) commitPreview(active, 0);
      else { const u = active.frameUrl; active.frame = null; if (!active.frameFailed) location.href = u; }
    }
    const wasOpened = !!(active.opened || active.committed || active.frameFailed);
    const moved = (active.maxD || 0) > DEAD_ZONE;
    cancelAnimationFrame(active.raf);
    clearTimeout(active.edgeT);
    const tg = active.target;
    if (tg) { tg.removeEventListener('touchmove', onMove); tg.removeEventListener('touchend', end); tg.removeEventListener('touchcancel', end); }
    active = null;
    hideUi();
    document.documentElement.style.removeProperty('user-select');
    document.documentElement.style.removeProperty('-webkit-user-select');
    try { window.getSelection().removeAllRanges(); } catch (e) { /* ignore */ }
    // letting go after steering mustn't open the post under your thumb; if the stick appeared but
    // you never moved, it was probably meant as a tap, so let that through
    if (moved) swallowClickUntil = Date.now() + 500;
    if (!wasOpened) { armedUntil = 0; clearCarry(); }
  }

  const touchOf = (e, id) => { for (const t of e.changedTouches) if (t.identifier === id) return t; return null; };

  window.addEventListener('touchstart', e => {
    // the menu is open: a touch on it is for the menu, anywhere else just closes it
    if (menuHost && !active) {
      if (inMenu(e)) return;
      closeMenu();
      swallowClickUntil = Date.now() + 800;
      return;
    }
    if (!enabled()) return;
    // the thumb that opened a post lost its touch (new page): this touch carries on straight away
    if (active && active.opened && !active.cruise) stop();
    if (!active && armedUntil > Date.now() && e.touches.length === 1 && !excluded(e.target)) {
      armedUntil = 0; carried = null;
      clearCarry();
      const t = e.touches[0];
      clearTimeout(press && press.timer);
      press = { x: t.clientX, y: t.clientY, id: t.identifier, target: e.target };
      start();
      return;
    }
    if (active && active.cruise) {
      stop();
      stopTouch = e.changedTouches[0] && e.changedTouches[0].identifier; // a tap to stop doesn't open what's under it
      swallowClickUntil = 0;
    } else if (active) { stop(); return; }       // a second finger ends it
    if (e.touches.length !== 1) { clearTimeout(press && press.timer); press = null; return; }
    if (excluded(e.target) || document.fullscreenElement) return;
    const t = e.touches[0];
    clearTimeout(press && press.timer);
    press = { x: t.clientX, y: t.clientY, id: t.identifier, target: e.target };
    press.timer = setTimeout(start, HOLDS[S.hold]);
  }, { capture: true, passive: true });

  function onMove(e) {
    if (e.__rls) return;      // already handled (heard on both the element and the window)
    e.__rls = true;
    if (!active && !press && carried && e.changedTouches && e.changedTouches[0]) {
      const t = e.changedTouches[0];
      adopt(t.clientX, t.clientY, e.target, t.identifier);
    }
    if (active && !active.cruise) {
      const t = touchOf(e, active.id);
      if (!t) return;
      e.preventDefault();                          // the page doesn't pan itself while you steer
      e.stopPropagation();
      if (menuHost) return;                        // the menu just opened: the stick waits for you to let go
      active.x = t.clientX;
      active.y = t.clientY;
      active.maxD = Math.max(active.maxD || 0, Math.hypot(active.x - active.x0, active.y - active.y0));
      // still hearing this thumb well after a post opened: the page didn't reload, no need for the quick restart
      if (active.openedAt && Date.now() - active.openedAt > 1200 && armedUntil) {
        armedUntil = 0; active.openedAt = 0;
        clearCarry();
      }
      sideMoves();
      drawUi();
      return;
    }
    if (press) {
      const t = touchOf(e, press.id);
      if (t && Math.hypot(t.clientX - press.x, t.clientY - press.y) > MOVE_SLOP) { clearTimeout(press.timer); press = null; } // normal swipe
    }
  }
  window.addEventListener('touchmove', onMove, { capture: true, passive: false });
  // some browsers only report the carried-over thumb as pointer events
  window.addEventListener('pointermove', e => {
    if (e.pointerType !== 'touch') return;
    if (!active && carried && adopt(e.clientX, e.clientY, e.target, 'p' + e.pointerId)) active.viaPointer = true;
    if (active && active.viaPointer && !active.cruise && !menuHost) {
      active.x = e.clientX; active.y = e.clientY;
      active.maxD = Math.max(active.maxD || 0, Math.hypot(active.x - active.x0, active.y - active.y0));
      sideMoves(); drawUi();
    }
  }, true);
  const pointerEnd = e => {
    if (!active || !active.viaPointer || active.cruise || e.pointerType !== 'touch') return;
    const v = e.type === 'pointerup' ? currentSpeed(active) : 0;
    if (active.frame && active.frameReady) { commitPreview(active, v); stop(); return; }
    if (v) cruise(v); else stop();
  };
  window.addEventListener('pointerup', pointerEnd, true);
  window.addEventListener('pointercancel', pointerEnd, true);

  function end(e) {
    if (e.__rls) return;
    e.__rls = true;
    if (press) { clearTimeout(press.timer); press = null; }
    if (stopTouch !== null && e.changedTouches && touchOf(e, stopTouch)) { stopTouch = null; if (!active) swallowClickUntil = Date.now() + 500; }
    if (active && !active.cruise && (!e.changedTouches || touchOf(e, active.id))) {
      e.preventDefault();
      const v = e.type === 'touchend' ? currentSpeed(active) : 0;
      if (active.frame && active.frameReady) { commitPreview(active, v); stop(); return; }
      if (v) { cruise(v); return; }
      // the stick came up but you never moved and let go soon: treat it as the tap you meant
      const tapLike = e.type === 'touchend' && (active.maxD || 0) <= DEAD_ZONE && !active.opened && Date.now() - (active.startedAt || 0) < 1500;
      const tg = active.target, at = Date.now();
      stop();
      if (tapLike && tg && !excluded(tg)) setTimeout(() => { if (lastClickAt < at && tg.isConnected) tg.click(); }, 150);
    }
  }
  // let go while scrolling: carry on at the same speed until the next touch
  function cruise(v) {
    active.cruise = true;
    active.cv = v;
    active.stuck = 0;
    clearTimeout(active.edgeT); active.edgeT = 0;
    swallowClickUntil = Date.now() + 500;
    document.documentElement.style.removeProperty('user-select');
    document.documentElement.style.removeProperty('-webkit-user-select');
    if (ui) {
      ui.wrap.classList.add('cruise');
      ui.knob.style.left = active.x0 + 'px';
      ui.knob.textContent = v > 0 ? '\u25BC' : '\u25B2';
      ui.knob.classList.remove('edge');
    }
  }
  window.addEventListener('touchend', end, { capture: true, passive: false });
  window.addEventListener('touchcancel', end, { capture: true, passive: false });

  // stop the long-press menu / text selection, and the tap that letting go would cause
  window.addEventListener('contextmenu', e => { if (active || (press && enabled())) { e.preventDefault(); e.stopPropagation(); } }, true);
  window.addEventListener('selectstart', e => { if (active) e.preventDefault(); }, true);
  window.addEventListener('click', e => {
    lastClickAt = Date.now();
    if (inMenu(e)) return;
    if (Date.now() < swallowClickUntil) { e.preventDefault(); e.stopPropagation(); swallowClickUntil = 0; }
  }, true);
  document.addEventListener('visibilitychange', () => { if (document.hidden) { stop(); closeMenu(); } });
  window.addEventListener('blur', stop);
})();
