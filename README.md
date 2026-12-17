# reddit-media-grid

## Reddit Swipe Viewer

A TikTok-style viewer for subreddit pictures, galleries and videos, with 4-up mode, autoplay, Listen mode and downloads. It runs only on its own page (not on reddit.com):

Viewer: https://timmul-sudo.github.io/reddit-media-grid/

Install the userscript (Tampermonkey): https://timmul-sudo.github.io/reddit-media-grid/reddit-swipe-viewer.user.js

## Lazy Scroll (separate script)

Thumb-stick scrolling for any website on a phone (it started as a Reddit tool, and Reddit still gets extra help finding posts and galleries). Hold your thumb still for a moment until the stick appears, then slide: the further from where you pressed, the faster it scrolls (thumb up scrolls down, like dragging; switchable). Let go to stop. A quick swipe still scrolls normally, and a tap still opens links. It stays out of the way of text boxes, videos, maps and other canvas apps.

- Let go while it's scrolling and it keeps going at that speed. Touch the screen to stop it (that touch can be held to start a new lazy scroll; a tap to stop doesn't open anything).
- Slide to the right edge of the circle and hold: the post or link under the stick opens (if the stick isn't on a link, the main link of the result or post it's on). Hold at the left edge instead to go back (like the back button). Push further out, to the dashed outer ring, for two more: far right goes forward, far left opens a menu for whatever is under the stick (open, copy or share the post or link; save, open, copy or share the picture; play/pause or full-screen a video; copy or select text; and for the page: top, bottom, reload, copy or share its link). A label above the stick shows which one you're about to do. Keep your thumb down and you can carry on scrolling the post straight away (bring your thumb back to the middle before opening another). If the link would load a whole new page from the same site, it's shown over the current page instead, so the same thumb keeps scrolling it (hold left to close it again); when you let go, the real page takes over at the same place, still cruising if you were. For links to other sites, put your thumb back down within a few seconds and the stick starts straight away, without holding.
- Nudge sideways and back: left = next, right = previous. Over a gallery or carousel that flips the picture; anywhere else it jumps to the next or previous post, search result, article or comment, lining it up with the top of the screen.

Install: https://timmul-sudo.github.io/reddit-media-grid/reddit-lazy-scroll.user.js

Settings (in Tampermonkey's menu): on/off everywhere, on/off for the site you're on, speed (slow / normal / fast), hold time (short / normal / long) and direction.
