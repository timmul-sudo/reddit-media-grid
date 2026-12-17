# reddit-media-grid

## Reddit Swipe Viewer

A TikTok-style viewer for subreddit pictures, galleries and videos, with 4-up mode, autoplay, Listen mode and downloads. It runs only on its own page (not on reddit.com):

Viewer: https://timmul-sudo.github.io/reddit-media-grid/

Install the userscript (Tampermonkey): https://timmul-sudo.github.io/reddit-media-grid/reddit-swipe-viewer.user.js

## Reddit Lazy Scroll (separate script)

Thumb-stick scrolling for Reddit on a phone. Hold your thumb still for a moment until the stick appears, then slide: the further from where you pressed, the faster it scrolls (thumb up scrolls down, like dragging; switchable). Let go to stop. A quick swipe still scrolls normally, and a tap still opens posts.

- Let go while it's scrolling and it keeps going at that speed. Touch the screen to stop it (that touch can be held to start a new lazy scroll; a tap to stop doesn't open anything).
- Slide to the right edge of the circle and hold: the post under the stick opens. Hold at the left edge instead to go back (like the back button). Push further out, to the dashed outer ring, for two more: far right goes forward, far left opens a menu for whatever is under the stick (open, copy or share the post or link; save, open, copy or share the picture; play/pause or full-screen a video; copy or select text; and for the page: top, bottom, reload, copy or share its link). A label above the stick shows which one you're about to do. Keep your thumb down and you can carry on scrolling the post straight away (bring your thumb back to the middle before opening another). If Reddit loads the post as a new page, put your thumb back down within a few seconds and the stick starts straight away, without holding.
- Over a gallery, nudge sideways and back: left = next picture, right = previous.

Install: https://timmul-sudo.github.io/reddit-media-grid/reddit-lazy-scroll.user.js

Settings (in Tampermonkey's menu on a Reddit page): on/off, speed (slow / normal / fast), hold time (short / normal / long) and direction.
