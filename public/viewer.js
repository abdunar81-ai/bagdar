/* Full-screen photo viewer, for the client app and the admin page.
   A tap shows the photo over everything; a tap again closes it. Zoom with two fingers,
   a double tap, or the mouse wheel; drag to look around while zoomed.
   window.viewImage(src, alt) opens it. */
(() => {
  const css = `
  .viewer { position: fixed; inset: 0; z-index: 1000; background: #000; display: flex;
    align-items: center; justify-content: center; touch-action: none; overscroll-behavior: none;
    animation: viewer-in .16s ease-out; user-select: none; -webkit-user-select: none; }
  .viewer img { max-width: 100vw; max-height: 100vh; max-height: 100dvh; object-fit: contain;
    transform-origin: center center; will-change: transform; -webkit-user-drag: none; pointer-events: none; }
  .viewer.anim img { transition: transform .2s ease-out; }
  .viewer button { position: absolute; top: calc(12px + env(safe-area-inset-top, 0px)); right: 12px;
    width: 44px; height: 44px; border-radius: 50%; border: none; background: rgba(255,255,255,.16);
    color: #fff; display: flex; align-items: center; justify-content: center; cursor: pointer; }
  .viewer button svg { width: 22px; height: 22px; fill: none; stroke: currentColor; stroke-width: 1.8;
    stroke-linecap: round; stroke-linejoin: round; }
  @keyframes viewer-in { from { opacity: 0; } to { opacity: 1; } }`;
  const style = document.createElement('style');
  style.textContent = css;
  document.head.append(style);

  const MAX = 5;
  let box = null, img = null, s = 1, x = 0, y = 0, lastFocus = null;

  const show = (anim) => {
    box.classList.toggle('anim', !!anim);
    img.style.transform = `translate(${x}px, ${y}px) scale(${s})`;
  };
  // Keep the zoomed photo from being dragged off the screen.
  function clamp() {
    if (s <= 1) { s = 1; x = 0; y = 0; return; }
    const w = img.offsetWidth * s, h = img.offsetHeight * s;
    const mx = Math.max(0, (w - innerWidth) / 2), my = Math.max(0, (h - innerHeight) / 2);
    x = Math.min(mx, Math.max(-mx, x));
    y = Math.min(my, Math.max(-my, y));
  }
  // Zoom to `to`, keeping the screen point (px, py) under the finger.
  function zoomAt(to, px, py) {
    to = Math.min(MAX, Math.max(1, to));
    const cx = px - innerWidth / 2, cy = py - innerHeight / 2;
    x = cx - (cx - x) * (to / s);
    y = cy - (cy - y) * (to / s);
    s = to;
  }

  function close() {
    if (!box) return;
    box.remove();
    box = img = null;
    removeEventListener('keydown', onKey);
    if (lastFocus && lastFocus.focus) lastFocus.focus();
  }
  function onKey(e) { if (e.key === 'Escape') close(); }

  function open(src, alt) {
    close();
    lastFocus = document.activeElement;
    s = 1; x = 0; y = 0;
    box = document.createElement('div');
    box.className = 'viewer';
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-modal', 'true');
    box.setAttribute('aria-label', alt || 'Сурет');
    img = document.createElement('img');
    img.src = src;
    img.alt = alt || '';
    const x0 = document.createElement('button');
    x0.type = 'button';
    x0.setAttribute('aria-label', 'Жабу');
    x0.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/></svg>';
    x0.onclick = (e) => { e.stopPropagation(); close(); };
    box.append(img, x0);
    document.body.append(box);
    addEventListener('keydown', onKey);
    x0.focus();
    wire(box);
  }

  function wire(el) {
    let pinch = null, pan = null, moved = false, tapTimer = null, lastTap = 0;

    el.addEventListener('touchstart', (e) => {
      if (e.target.closest('button')) return;
      moved = false;
      if (e.touches.length === 2) {
        const [a, b] = e.touches;
        pinch = { d: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY), s, x, y,
          mx: (a.clientX + b.clientX) / 2, my: (a.clientY + b.clientY) / 2 };
        pan = null;
        moved = true;
      } else if (e.touches.length === 1) {
        pan = { px: e.touches[0].clientX, py: e.touches[0].clientY, x, y };
      }
    }, { passive: false });

    el.addEventListener('touchmove', (e) => {
      e.preventDefault();
      if (pinch && e.touches.length === 2) {
        const [a, b] = e.touches;
        const d = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
        const mx = (a.clientX + b.clientX) / 2, my = (a.clientY + b.clientY) / 2;
        s = pinch.s; x = pinch.x; y = pinch.y;
        zoomAt(pinch.s * (d / pinch.d), pinch.mx, pinch.my);
        x += mx - pinch.mx; y += my - pinch.my; // the two fingers can also move the photo
        show(false);
      } else if (pan && e.touches.length === 1) {
        const dx = e.touches[0].clientX - pan.px, dy = e.touches[0].clientY - pan.py;
        if (Math.abs(dx) + Math.abs(dy) > 6) moved = true;
        if (s > 1) { x = pan.x + dx; y = pan.y + dy; show(false); }
      }
    }, { passive: false });

    el.addEventListener('touchend', (e) => {
      if (e.target.closest('button')) return;
      e.preventDefault(); // no mouse click after a touch
      if (e.touches.length === 1) { // one finger left after a pinch: carry on dragging
        pinch = null;
        pan = { px: e.touches[0].clientX, py: e.touches[0].clientY, x, y };
        return;
      }
      if (e.touches.length) return;
      const wasPinch = !!pinch;
      pinch = pan = null;
      clamp();
      show(true);
      if (moved || wasPinch) return;
      // A tap: a second one soon after zooms, otherwise it closes.
      const t = e.changedTouches[0], now = Date.now();
      if (now - lastTap < 280) {
        clearTimeout(tapTimer);
        lastTap = 0;
        if (s > 1) { s = 1; x = 0; y = 0; } else zoomAt(2.5, t.clientX, t.clientY);
        clamp();
        show(true);
        return;
      }
      lastTap = now;
      tapTimer = setTimeout(close, 280);
    }, { passive: false });

    // Mouse (the admin page on a computer): click closes, double-click or the wheel zooms, drag moves.
    let drag = null, clickTimer = null;
    el.addEventListener('mousedown', (e) => {
      if (e.target.closest('button')) return;
      drag = { px: e.clientX, py: e.clientY, x, y, moved: false };
    });
    el.addEventListener('mousemove', (e) => { // the viewer covers the whole screen
      if (!drag) return;
      const dx = e.clientX - drag.px, dy = e.clientY - drag.py;
      if (Math.abs(dx) + Math.abs(dy) > 4) drag.moved = true;
      if (s > 1) { x = drag.x + dx; y = drag.y + dy; clamp(); show(false); }
    });
    el.addEventListener('click', (e) => {
      if (e.target.closest('button')) return;
      const wasDrag = drag && drag.moved;
      drag = null;
      if (wasDrag) return;
      clearTimeout(clickTimer);
      clickTimer = setTimeout(close, 250);
    });
    el.addEventListener('dblclick', (e) => {
      clearTimeout(clickTimer);
      if (s > 1) { s = 1; x = 0; y = 0; } else zoomAt(2.5, e.clientX, e.clientY);
      clamp();
      show(true);
    });
    el.addEventListener('wheel', (e) => {
      e.preventDefault();
      zoomAt(s * Math.exp(-e.deltaY / 300), e.clientX, e.clientY);
      clamp();
      show(false);
    }, { passive: false });
  }

  window.viewImage = open;
})();
