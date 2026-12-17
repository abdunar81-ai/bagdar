/* Screen reader for voice mode (people who cannot see well), the way phone screen readers work:
     one tap        reads what is under the finger and marks it (a thick yellow frame);
     double tap     presses the marked item (anywhere on the screen), so a stray touch never sends anything;
     swipe right    next item, swipe left: previous item;
     two fingers    scroll as usual.
   If the phone's own screen reader (VoiceOver, TalkBack) is on, it takes the touches itself and the
   page only gets its clicks: this layer then stays out of the way. */
(() => {
  const ITEMS = 'button, a[href], input:not([type="file"]):not([type="hidden"]), textarea, select, label:has(input[type="file"]), '
    + '[role="button"], .v-last, h1, h2, h3, .msg .bubble, .msg.call, p, li > span';
  const DOUBLE_MS = 320;
  let cur = null;
  let hints = 0;
  const on = () => document.body.classList.contains('voice');

  const css = document.createElement('style');
  css.textContent = `
    .sr-cur { outline: 5px solid #ffd400 !important; outline-offset: 3px !important;
      box-shadow: 0 0 0 9px rgba(0,0,0,.55) !important; position: relative; z-index: 5; }`;
  document.head.append(css);

  const visible = (el) => {
    if (!el.getClientRects().length) return false;
    if (el.closest('[hidden], [aria-hidden="true"]')) return false;
    const st = getComputedStyle(el);
    return st.visibility !== 'hidden' && st.opacity !== '0';
  };
  // An open window (the call, the list of requests, directions, a photo) is the only thing that can be read.
  function layer() {
    const open = [...document.querySelectorAll('[role="dialog"]:not([hidden]), .viewer')].filter((d) => d.getClientRects().length);
    return open[open.length - 1] || document.body;
  }
  function items() {
    const all = [...layer().querySelectorAll(ITEMS)].filter(visible);
    // A button's own text is read as part of the button, not again on its own.
    return all.filter((el) => !all.some((o) => o !== el && o.contains(el)) && label(el));
  }

  function label(el) {
    const own = (el.getAttribute('aria-label') || '').trim();
    let text = own || (el.innerText || el.value || el.placeholder || el.alt || '').replace(/\s+/g, ' ').trim();
    if (!text && el.querySelector('img')) text = el.querySelector('img').alt || 'Сурет';
    if (!text && el.querySelector('audio')) text = 'Дауыстық хабарлама';
    return text;
  }
  function describe(el) {
    let text = label(el);
    const tag = el.tagName;
    const pressed = el.getAttribute('aria-pressed');
    if (tag === 'TEXTAREA' || (tag === 'INPUT' && el.type !== 'checkbox')) text += '. Жазу өрісі';
    else if (tag === 'BUTTON' || tag === 'LABEL' || el.getAttribute('role') === 'button') {
      text += '. Батырма';
      if (pressed === 'true') text += ', қосулы';
      if (el.disabled) text += ', басылмайды';
    } else if (tag === 'A') text += '. Сілтеме';
    if (isAction(el) && hints < 3) { text += '. Басу үшін екі рет түртіңіз.'; hints++; }
    return text;
  }
  const isAction = (el) => el.matches('button, a[href], input, textarea, select, label, [role="button"]') && !el.disabled;

  function say(text) {
    if (typeof Rec !== 'undefined' && Rec.active) return; // never speak into a recording
    if (typeof Live !== 'undefined' && Live.on) return; // nor into a live conversation
    if (typeof speak === 'function') speak(text, false);
  }
  function mark(el, read = true) {
    if (cur) cur.classList.remove('sr-cur');
    cur = el;
    if (!el) return;
    el.classList.add('sr-cur');
    el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    if (read) say(describe(el));
    if (typeof buzz === 'function') buzz(8);
  }
  function step(dir) {
    const list = items();
    if (!list.length) return;
    let i = cur ? list.indexOf(cur) : -1;
    i = i < 0 ? (dir > 0 ? 0 : list.length - 1) : i + dir;
    if (i < 0 || i >= list.length) { // the end: a low tone, and stay
      if (typeof beep === 'function') beep(220, 90);
      return;
    }
    mark(list[i]);
  }
  function at(x, y) {
    const hit = document.elementFromPoint(x, y);
    if (!hit) return null;
    const list = items();
    return list.find((el) => el === hit || el.contains(hit)) || null;
  }
  function press(el) {
    if (!el || !document.contains(el) || !visible(el)) { say('Ештеңе таңдалмаған. Экранды бір рет түртіңіз.'); return; }
    if (!isAction(el)) { say(describe(el)); return; } // text: read it again
    if (typeof beep === 'function') beep(880, 50);
    if (el.matches('textarea, input, select')) el.focus();
    else el.click();
  }

  // ---- touches
  let t0 = null, tapTimer = null, lastTap = null;
  document.addEventListener('touchstart', (e) => {
    if (!on()) return;
    if (e.touches.length > 1) { t0 = null; return; } // two fingers: scroll, the reader stays out of it
    const p = e.touches[0];
    t0 = { x: p.clientX, y: p.clientY, t: Date.now() };
  }, { capture: true, passive: true });

  document.addEventListener('touchend', (e) => {
    if (!on() || !t0 || e.touches.length) return;
    const p = e.changedTouches[0];
    const dx = p.clientX - t0.x, dy = p.clientY - t0.y, dt = Date.now() - t0.t;
    const start = t0;
    t0 = null;
    if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.5 && dt < 700) { // swipe: next or previous
      e.preventDefault();
      clearTimeout(tapTimer); lastTap = null;
      step(dx > 0 ? 1 : -1);
      return;
    }
    if (Math.abs(dx) > 12 || Math.abs(dy) > 12) return; // a drag or a scroll
    e.preventDefault(); // a tap never presses anything by itself
    const now = Date.now();
    if (lastTap && now - lastTap.t < DOUBLE_MS) { // double tap: press the marked item
      clearTimeout(tapTimer);
      lastTap = null;
      press(cur || at(start.x, start.y));
      return;
    }
    lastTap = { t: now };
    tapTimer = setTimeout(() => {
      lastTap = null;
      const el = at(start.x, start.y);
      if (el) mark(el);
      else if (typeof beep === 'function') beep(220, 60);
    }, DOUBLE_MS);
  }, { capture: true, passive: false });

  // Taps are handled above; stop the browser's own click that may follow a handled tap.
  let lastHandled = 0;
  document.addEventListener('touchend', (e) => { if (on() && e.defaultPrevented) lastHandled = Date.now(); }, { passive: true });
  document.addEventListener('click', (e) => {
    if (on() && e.isTrusted && Date.now() - lastHandled < 600) { e.preventDefault(); e.stopPropagation(); }
  }, true);

  // Voice mode on: start at the big button. A window opens or closes: the frame moves into it,
  // or back out. Voice mode off: no frame left behind.
  let lastLayer = null;
  function settle() {
    if (!on()) { if (cur) mark(null); lastLayer = null; return; }
    const top = layer();
    const moved = lastLayer !== null && top !== lastLayer; // a window opened or closed
    lastLayer = top;
    if (cur && document.contains(cur) && visible(cur) && top.contains(cur)) return;
    const talk = document.getElementById('v-talk');
    const next = top === document.body && talk && visible(talk) ? talk : items()[0];
    mark(next || null, moved && !!next); // read it only when a window opened or closed
  }
  // The page can put the frame on an item (the SOS window on the number asked for) and speak itself.
  window.SR = { mark: (el, read = false) => { if (on()) mark(el, read); } };
  let pending = 0;
  new MutationObserver(() => { cancelAnimationFrame(pending); pending = requestAnimationFrame(settle); })
    .observe(document.body, { subtree: true, attributes: true, attributeFilter: ['hidden', 'class'], childList: true });
})();
