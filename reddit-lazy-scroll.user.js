// ==UserScript==
// @name         Reddit Lazy Scroll
// @namespace    https://github.com/timmul-sudo/reddit-media-grid
// @version      1.5.1
// @description  Thumb-stick scrolling for Reddit on a phone: hold your thumb still for a moment, then slide up or down; the further you slide, the faster it scrolls. Hold at the right of the circle to open the post, at the left to go back; nudge sideways and back to flip through a gallery.
// @match        https://*.reddit.com/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @run-at       document-start
// @updateURL    https://timmul-sudo.github.io/reddit-media-grid/reddit-lazy-scroll.user.js
// @downloadURL  https://timmul-sudo.github.io/reddit-media-grid/reddit-lazy-scroll.user.js
// ==/UserScript==

(function () {
  'use strict';

  /* ---------------- settings ---------------- */
  const SPEEDS = { slow: 0.6, normal: 1, fast: 1.7 };
  const HOLDS = { short: 300, normal: 400, long: 600 };
  const S = Object.assign({ on: true, speed: 'normal', hold: 'normal', reversed: true }, (() => {
    try { return JSON.parse(GM_getValue('rls_settings', '{}')); } catch (e) { return {}; }
  })());
  const save = () => GM_setValue('rls_settings', JSON.stringify(S));
  const cycle = (obj, cur) => { const k = Object.keys(obj); return k[(k.indexOf(cur) + 1) % k.length]; };
  function menus() {
    GM_registerMenuCommand(`Lazy scroll: ${S.on ? 'ON' : 'OFF'} (tap to switch)`, () => { S.on = !S.on; save(); toast('Lazy scroll ' + (S.on ? 'on' : 'off')); });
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
  let stopTouch = null; // the touch that stopped cruising
  // after the stick opens a post: the next touch starts it again at once, no hold needed
  const ARM_MS = 6000;
  let armedUntil = 0;
  try {
    const c = +GM_getValue('rls_carry', 0);
    if (c && Date.now() - c < 8000) { armedUntil = Date.now() + ARM_MS; GM_setValue('rls_carry', 0); }
  } catch (e) { /* ignore */ }
  function arm() {
    armedUntil = Date.now() + ARM_MS;
    try { GM_setValue('rls_carry', Date.now()); } catch (e) { /* ignore */ }
  }

  // things the long press must not take over
  const excluded = el => !!(el && el.closest && el.closest(
    'input, textarea, select, [contenteditable=""], [contenteditable="true"], #rsv-host, #rsv-launcher, video, iframe'));

  // what to scroll: the nearest scrollable box under the thumb, else the page
  function scrollerFor(el) {
    for (let n = el; n && n !== document.body && n !== document.documentElement; n = n.parentElement || (n.getRootNode && n.getRootNode().host)) {
      if (!(n instanceof Element)) continue;
      const cs = getComputedStyle(n);
      if (/(auto|scroll)/.test(cs.overflowY) && n.scrollHeight > n.clientHeight + 20) return n;
    }
    return document.scrollingElement || document.documentElement;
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
      .zone{position:fixed;width:${DEAD_ZONE * 2}px;height:${DEAD_ZONE * 2}px;margin:-${DEAD_ZONE}px 0 0 -${DEAD_ZONE}px;border-radius:50%;background:#fff3}
      .line{position:fixed;width:3px;margin-left:-1.5px;background:linear-gradient(#ff4500,#ff4500cc);border-radius:2px}
      .knob{position:fixed;width:44px;height:44px;margin:-22px 0 0 -22px;border-radius:50%;background:#ff4500;box-shadow:0 2px 10px #0008;display:grid;place-items:center;color:#fff;font:700 18px system-ui,sans-serif}
      .cruise .base,.cruise .zone,.cruise .line{display:none}
      .cruise .knob{opacity:.75;width:36px;height:36px;margin:-18px 0 0 -18px;font-size:15px}
      .knob.edge{color:#c23000;text-shadow:0 0 3px #fff;background:conic-gradient(#fff calc(var(--p) * 1%), #ff4500 0);box-shadow:0 0 0 3px #ff4500,0 2px 10px #0008}
    </style><div class="base"></div><div class="zone"></div><div class="line"></div><div class="knob"></div></div>`;
    (document.body || document.documentElement).appendChild(host);
    return { host, wrap: sh.querySelector('.w'), base: sh.querySelector('.base'), zone: sh.querySelector('.zone'), line: sh.querySelector('.line'), knob: sh.querySelector('.knob') };
  }
  function drawUi() {
    if (!ui || !ui.host.isConnected) ui = buildUi();
    const { x0, y0, y } = active;
    const dx = active.x - x0;
    const side = Math.abs(dx) > DEAD_ZONE && Math.abs(dx) > Math.abs(y - y0);
    const kx = side ? x0 + Math.max(-48, Math.min(48, dx)) : x0;
    ui.host.style.display = 'block';
    for (const e of [ui.base, ui.zone]) { e.style.left = x0 + 'px'; e.style.top = y0 + 'px'; }
    ui.knob.style.left = kx + 'px'; ui.knob.style.top = (side ? y0 : y) + 'px';
    // the arrow shows which way the page is going
    const goingDown = (y > y0 + DEAD_ZONE) !== !!S.reversed;
    ui.knob.textContent = side ? (active.edgeT ? (dx < 0 ? '\u21A9' : '') : dx < 0 ? '\u25C0' : '\u25B6') : Math.abs(y - y0) <= DEAD_ZONE ? '' : goingDown ? '\u25BC' : '\u25B2';
    ui.knob.classList.toggle('edge', !!active.edgeT);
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
    const v = active.cruise ? active.cv : currentSpeed(active);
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
    if (out >= (dx > 0 ? EDGE_OPEN : EDGE) && !a.opened) {
      if (!a.edgeT) {
        a.edgeT = setTimeout(() => {
          if (active !== a) return;
          a.side && (a.side.fired = true);
          if (a.x < a.x0) goBack(a); else openUnderStick(a);  // left = back, right = open
        }, EDGE_HOLD);
        a.edgeAt = Date.now();
      }
    } else if (a.edgeT) { clearTimeout(a.edgeT); a.edgeT = 0; a.edgeAt = 0; }
    // back in the middle: that was a nudge
    if (a.side && Math.abs(dx) < DEAD_ZONE) {
      const sd = a.side;
      a.side = null;
      if (!sd.fired && Date.now() - sd.at < NUDGE_TIME) flipGallery(a, sd.dir);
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

  // open the post under the stick, as if you'd tapped it
  function openUnderStick(a) {
    const el = underStick(a);
    clearTimeout(a.edgeT); a.edgeT = 0;
    a.opened = true;          // no second open until your thumb is back in the middle
    a.openedAt = Date.now();
    a.side = null;
    if (!el) return;
    let target = el;
    const post = closestAcross(el, 'shreddit-post, article, .thing, [data-testid="post-container"]');
    if (post) {
      target = post.querySelector('a[slot="full-post-link"]') ||
        post.querySelector('a[href*="/comments/"]') ||
        post.querySelector('a.title') || el;
    } else {
      target = closestAcross(el, 'a[href]') || el;
    }
    try { if (navigator.vibrate) navigator.vibrate([10, 40, 10]); } catch (e) { /* ignore */ }
    swallowClickUntil = 0;
    arm();
    target.click();
    // the post's page may scroll in a different box: look again as it appears
    rescan(a);
  }
  // hold at the left edge: same as the browser's back button
  function goBack(a) {
    clearTimeout(a.edgeT); a.edgeT = 0;
    a.opened = true;          // nothing more until your thumb is back in the middle
    a.openedAt = Date.now();
    a.side = null;
    try { if (navigator.vibrate) navigator.vibrate([10, 40, 10]); } catch (e) { /* ignore */ }
    arm();
    history.back();
    rescan(a);
  }
  function rescan(a) {
    let n = 0;
    const look = () => {
      if (active !== a) return;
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
    if (!el) return;
    // Reddit's gallery: press its own next / previous button
    const gal = closestAcross(el, 'gallery-carousel, shreddit-gallery-carousel, [class*="gallery"], [data-testid*="gallery"]');
    if (gal) {
      const roots = [gal, gal.shadowRoot].filter(Boolean);
      const want = next ? /next/i : /prev/i;
      for (const r of roots) {
        const b = [...r.querySelectorAll('button, [role="button"]')].find(x => want.test((x.getAttribute('aria-label') || '') + ' ' + (x.getAttribute('slot') || '') + ' ' + (x.className || '')));
        if (b) { b.click(); pulse(); return; }
      }
    }
    // anything else that scrolls sideways (a carousel): move it by one picture
    for (let n = el; n; n = up(n)) {
      if (!(n instanceof Element)) continue;
      const cs = getComputedStyle(n);
      if (/(auto|scroll)/.test(cs.overflowX) && n.scrollWidth > n.clientWidth + 20) {
        n.scrollBy({ left: (next ? 1 : -1) * n.clientWidth, behavior: 'smooth' });
        pulse();
        return;
      }
    }
  }
  function pulse() { try { if (navigator.vibrate) navigator.vibrate(8); } catch (e) { /* ignore */ } }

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
    drawUi();
    active.raf = requestAnimationFrame(tick);
  }
  function stop() {
    if (!active) return;
    const wasOpened = !!active.opened;
    cancelAnimationFrame(active.raf);
    clearTimeout(active.edgeT);
    const tg = active.target;
    if (tg) { tg.removeEventListener('touchmove', onMove); tg.removeEventListener('touchend', end); tg.removeEventListener('touchcancel', end); }
    active = null;
    hideUi();
    document.documentElement.style.removeProperty('user-select');
    document.documentElement.style.removeProperty('-webkit-user-select');
    try { window.getSelection().removeAllRanges(); } catch (e) { /* ignore */ }
    swallowClickUntil = Date.now() + 500; // letting go mustn't open the post under your thumb
    if (!wasOpened) { armedUntil = 0; try { GM_setValue('rls_carry', 0); } catch (e) { /* ignore */ } }
  }

  const touchOf = (e, id) => { for (const t of e.changedTouches) if (t.identifier === id) return t; return null; };

  window.addEventListener('touchstart', e => {
    if (!S.on) return;
    // the thumb that opened a post lost its touch (new page): this touch carries on straight away
    if (active && active.opened && !active.cruise) stop();
    if (!active && armedUntil > Date.now() && e.touches.length === 1 && !excluded(e.target)) {
      armedUntil = 0;
      try { GM_setValue('rls_carry', 0); } catch (er) { /* ignore */ }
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
    if (active && !active.cruise) {
      const t = touchOf(e, active.id);
      if (!t) return;
      e.preventDefault();                          // the page doesn't pan itself while you steer
      e.stopPropagation();
      active.x = t.clientX;
      active.y = t.clientY;
      // still hearing this thumb well after a post opened: the page didn't reload, no need for the quick restart
      if (active.openedAt && Date.now() - active.openedAt > 1200 && armedUntil) {
        armedUntil = 0; active.openedAt = 0;
        try { GM_setValue('rls_carry', 0); } catch (er) { /* ignore */ }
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

  function end(e) {
    if (e.__rls) return;
    e.__rls = true;
    if (press) { clearTimeout(press.timer); press = null; }
    if (stopTouch !== null && e.changedTouches && touchOf(e, stopTouch)) { stopTouch = null; if (!active) swallowClickUntil = Date.now() + 500; }
    if (active && !active.cruise && (!e.changedTouches || touchOf(e, active.id))) {
      e.preventDefault();
      const v = e.type === 'touchend' ? currentSpeed(active) : 0;
      if (v) cruise(v); else stop();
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
  window.addEventListener('contextmenu', e => { if (active || (press && S.on)) { e.preventDefault(); e.stopPropagation(); } }, true);
  window.addEventListener('selectstart', e => { if (active) e.preventDefault(); }, true);
  window.addEventListener('click', e => {
    if (Date.now() < swallowClickUntil) { e.preventDefault(); e.stopPropagation(); swallowClickUntil = 0; }
  }, true);
  document.addEventListener('visibilitychange', () => { if (document.hidden) stop(); });
  window.addEventListener('blur', stop);
})();
