/* Phones: the camera fills the screen and the chat is a sheet over it.
   Swipe the sheet up or down (by its handle, or on the messages when they are
   scrolled to the top), or tap the handle. Three heights: low (the typing box and
   the last message), half, and almost full. Wider screens keep camera and chat
   side by side and none of this runs. */
(() => {
  const phone = matchMedia('(max-width: 819px)');
  const chat = document.querySelector('.chat');
  const handle = document.getElementById('sheet-handle');
  const msgs = document.getElementById('messages');
  const root = document.documentElement;
  if (!chat || !handle || !msgs) return;

  const ORDER = ['low', 'half', 'full'];
  let state = 'low';

  const vv = window.visualViewport;
  const screenH = () => (vv ? vv.height : window.innerHeight);
  const topbarH = () => (document.querySelector('.topbar')?.offsetHeight || 64);

  function heightOf(s) {
    const h = screenH();
    const max = h - topbarH() - 8;
    const want = { low: Math.max(210, h * 0.32), half: h * 0.56, full: max }[s];
    return Math.round(Math.min(want, max));
  }

  function apply(h) {
    root.style.setProperty('--sheet-h', h + 'px');
  }

  function set(s) {
    state = s;
    if (!phone.matches) return;
    apply(heightOf(s));
    document.body.classList.toggle('sheet-full', s === 'full');
    handle.setAttribute('aria-expanded', String(s !== 'low'));
    handle.setAttribute('aria-label', s === 'low' ? 'Чатты ашу' : 'Чатты жабу');
    // Keep the newest message in sight after the sheet settles.
    setTimeout(() => (msgs.scrollTop = msgs.scrollHeight), 260);
  }

  // The keyboard (iOS and Android): the sheet rides on top of it.
  function onViewport() {
    if (!vv) return;
    const kb = Math.max(0, window.innerHeight - vv.height - vv.offsetTop);
    root.style.setProperty('--kb', kb + 'px');
    if (phone.matches) apply(heightOf(state));
  }
  vv && vv.addEventListener('resize', onViewport);
  vv && vv.addEventListener('scroll', onViewport);
  phone.addEventListener('change', () => set(state));

  /* ---- dragging */
  let drag = null; // { y0, h0, t0, lastY, lastT, fromMsgs, active }

  function start(y, target) {
    if (!phone.matches || document.body.classList.contains('voice')) return;
    if (target.closest('textarea, input, a, audio, .nav-btn, .composer button, .attach, .rec')) return;
    const h0 = chat.getBoundingClientRect().height;
    drag = { y0: y, h0, t0: Date.now(), lastY: y, lastT: Date.now(), fromMsgs: !!target.closest('#messages'), active: false };
  }

  function move(y, ev) {
    if (!drag) return;
    const dy = y - drag.y0;
    if (!drag.active) {
      if (Math.abs(dy) < 8) return;
      // On the messages, a swipe scrolls them unless the sheet should move:
      // up while not yet full, or down when they are already at the top.
      if (drag.fromMsgs && !((dy < 0 && state !== 'full') || (dy > 0 && msgs.scrollTop <= 0))) {
        drag = null;
        return;
      }
      drag.active = true;
      chat.classList.add('dragging');
      document.body.classList.add('sheet-dragging');
    }
    if (ev && ev.cancelable) ev.preventDefault();
    const h = Math.min(heightOf('full'), Math.max(heightOf('low') * 0.85, drag.h0 - dy));
    apply(h);
    drag.lastY = y;
    drag.lastT = Date.now();
  }

  function end() {
    if (!drag) return;
    const d = drag;
    drag = null;
    chat.classList.remove('dragging');
    document.body.classList.remove('sheet-dragging');
    if (!d.active) return;
    const h = chat.getBoundingClientRect().height;
    const speed = (d.y0 - d.lastY) / Math.max(1, d.lastT - d.t0); // px per ms, up is positive
    let next;
    if (Math.abs(speed) > 0.5) {
      // A quick flick goes to the next height past where the finger let go.
      next =
        speed > 0
          ? ORDER.find((s) => heightOf(s) > h + 10) || 'full'
          : [...ORDER].reverse().find((s) => heightOf(s) < h - 10) || 'low';
    } else {
      next = ORDER.reduce((a, b) => (Math.abs(heightOf(b) - h) < Math.abs(heightOf(a) - h) ? b : a));
    }
    set(next);
    handle.dataset.dragged = '1'; // the click that follows a drag is not a tap
    setTimeout(() => delete handle.dataset.dragged, 50);
  }

  chat.addEventListener('touchstart', (e) => start(e.touches[0].clientY, e.target), { passive: true });
  chat.addEventListener('touchmove', (e) => move(e.touches[0].clientY, e), { passive: false });
  chat.addEventListener('touchend', end);
  chat.addEventListener('touchcancel', end);
  // A mouse, on the handle only (testing on a computer).
  handle.addEventListener('mousedown', (e) => {
    start(e.clientY, e.target);
    const mm = (ev) => move(ev.clientY, ev);
    const mu = () => { end(); removeEventListener('mousemove', mm); removeEventListener('mouseup', mu); };
    addEventListener('mousemove', mm);
    addEventListener('mouseup', mu);
  });

  // A tap on the handle: open to half, or close back down.
  handle.addEventListener('click', () => {
    if (handle.dataset.dragged) return;
    set(state === 'low' ? 'half' : 'low');
  });

  // Typing: room to see the conversation above the keyboard.
  document.getElementById('text')?.addEventListener('focus', () => state === 'low' && set('half'));

  // An answer arrives while the sheet is low: show it.
  let asked = false;
  new MutationObserver((list) => {
    const added = list.flatMap((r) => [...r.addedNodes]).filter((n) => n.nodeType === 1 && n.classList.contains('msg'));
    // Only answers to something the person sent now, not the greeting or the history loading.
    if (added.some((n) => n.classList.contains('me'))) asked = true;
    if (asked && added.length === 1 && !added[0].classList.contains('me') && state === 'low') set('half');
  }).observe(msgs, { childList: true });

  // Voice mode needs its big button: the sheet opens fully, and goes back after.
  let voice = document.body.classList.contains('voice');
  new MutationObserver(() => {
    const now = document.body.classList.contains('voice');
    if (now !== voice) set((voice = now) ? 'full' : 'low');
  }).observe(document.body, {
    attributes: true,
    attributeFilter: ['class'],
  });

  // iOS ignores user-scalable=no for pinching; stop the pinch itself.
  document.addEventListener('gesturestart', (e) => e.preventDefault());

  set(voice ? 'full' : 'low');
  onViewport();
})();
