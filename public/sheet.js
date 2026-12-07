/* Phones: the camera fills the screen and the chat is a sheet over it, in one of
   two places: closed (only the drag bar and the row with the typing box and the
   microphone) or open (80% of the screen). Drag it and it snaps to the nearer one,
   or flick it; a tap on the bar also opens or closes it. Wider screens keep camera
   and chat side by side and none of this runs. */
(() => {
  const phone = matchMedia('(max-width: 819px)');
  const chat = document.querySelector('.chat');
  const handle = document.getElementById('sheet-handle');
  const msgs = document.getElementById('messages');
  const root = document.documentElement;
  const body = document.body;
  if (!chat || !handle || !msgs) return;

  const OPEN_SHARE = 0.8;
  let open = false;

  const vv = window.visualViewport;
  const screenH = () => (vv ? vv.height : window.innerHeight);
  const topbarH = () => (document.querySelector('.topbar')?.offsetHeight || 64);

  /* Closed: exactly what is shown without the messages (the bar, the typing row, and a photo
     or a recording waiting to be sent). Measured, so it fits whatever is there. */
  function closedH() {
    const had = body.classList.contains('sheet-closed');
    body.classList.add('sheet-closed', 'sheet-measure');
    const h = chat.offsetHeight;
    body.classList.remove('sheet-measure');
    if (!had) body.classList.remove('sheet-closed');
    return h;
  }
  function openH() {
    const h = screenH();
    return Math.round(Math.min(h * OPEN_SHARE, h - topbarH() - 8));
  }

  const apply = (h) => root.style.setProperty('--sheet-h', h + 'px');

  function set(isOpen) {
    open = isOpen;
    if (!phone.matches) return;
    body.classList.toggle('sheet-closed', !open);
    body.classList.toggle('sheet-full', open);
    apply(open ? openH() : closedH());
    handle.setAttribute('aria-expanded', String(open));
    handle.setAttribute('aria-label', open ? 'Чатты жабу' : 'Чатты ашу');
    // Keep the newest message in sight once it is open.
    if (open) setTimeout(() => (msgs.scrollTop = msgs.scrollHeight), 260);
  }

  // The keyboard (iOS and Android): the sheet rides on top of it.
  function onViewport() {
    if (!vv) return;
    const kb = Math.max(0, window.innerHeight - vv.height - vv.offsetTop);
    root.style.setProperty('--kb', kb + 'px');
    if (phone.matches && !drag) apply(open ? openH() : closedH());
  }
  vv && vv.addEventListener('resize', onViewport);
  vv && vv.addEventListener('scroll', onViewport);
  phone.addEventListener('change', () => set(open));

  // A photo or a recording appears or goes away under the typing box: the closed sheet follows.
  new ResizeObserver(() => !open && !drag && phone.matches && apply(closedH())).observe(
    document.getElementById('composer') || chat,
  );
  for (const id of ['attach', 'rec', 'note']) {
    const el = document.getElementById(id);
    el && new MutationObserver(() => !open && !drag && phone.matches && apply(closedH())).observe(el, { attributes: true, attributeFilter: ['hidden'] });
  }

  /* ---- dragging */
  let drag = null; // { y0, h0, t0, lastY, lastT, fromMsgs, active, lo, hi }

  function start(y, target) {
    if (!phone.matches || body.classList.contains('voice')) return;
    if (target.closest('textarea, input, a, audio, .nav-btn, .composer button, .attach, .rec')) return;
    drag = {
      y0: y, h0: chat.getBoundingClientRect().height, t0: Date.now(), lastY: y, lastT: Date.now(),
      fromMsgs: !!target.closest('#messages'), active: false, lo: closedH(), hi: openH(),
    };
  }

  function move(y, ev) {
    if (!drag) return;
    const dy = y - drag.y0;
    if (!drag.active) {
      if (Math.abs(dy) < 8) return;
      // On the messages, a swipe scrolls them; it moves the sheet only downwards, from the top.
      if (drag.fromMsgs && !(dy > 0 && msgs.scrollTop <= 0)) {
        drag = null;
        return;
      }
      drag.active = true;
      chat.classList.add('dragging');
      body.classList.add('sheet-dragging');
      body.classList.remove('sheet-closed'); // the messages show while it moves
    }
    if (ev && ev.cancelable) ev.preventDefault();
    apply(Math.min(drag.hi, Math.max(drag.lo, drag.h0 - dy)));
    drag.lastY = y;
    drag.lastT = Date.now();
  }

  function end() {
    if (!drag) return;
    const d = drag;
    drag = null;
    chat.classList.remove('dragging');
    body.classList.remove('sheet-dragging');
    if (!d.active) return;
    const h = chat.getBoundingClientRect().height;
    const speed = (d.y0 - d.lastY) / Math.max(1, d.lastT - d.t0); // px per ms, up is positive
    // A flick goes its way; otherwise the nearer of closed and open.
    set(Math.abs(speed) > 0.4 ? speed > 0 : h > (d.lo + d.hi) / 2);
    handle.dataset.dragged = '1'; // the click that follows a drag is not a tap
    setTimeout(() => delete handle.dataset.dragged, 50);
  }

  chat.addEventListener('touchstart', (e) => start(e.touches[0].clientY, e.target), { passive: true });
  chat.addEventListener('touchmove', (e) => move(e.touches[0].clientY, e), { passive: false });
  chat.addEventListener('touchend', end);
  chat.addEventListener('touchcancel', end);
  // A mouse, on the bar only (testing on a computer).
  handle.addEventListener('mousedown', (e) => {
    start(e.clientY, e.target);
    const mm = (ev) => move(ev.clientY, ev);
    const mu = () => { end(); removeEventListener('mousemove', mm); removeEventListener('mouseup', mu); };
    addEventListener('mousemove', mm);
    addEventListener('mouseup', mu);
  });

  handle.addEventListener('click', () => {
    if (handle.dataset.dragged) return;
    set(!open);
  });

  // Typing: the conversation opens above the keyboard.
  document.getElementById('text')?.addEventListener('focus', () => !open && set(true));

  // An answer arrives while it is closed: open it to show the answer.
  let asked = false;
  new MutationObserver((list) => {
    const added = list.flatMap((r) => [...r.addedNodes]).filter((n) => n.nodeType === 1 && n.classList.contains('msg'));
    // Only answers to something the person sent now, not the greeting or the history loading.
    if (added.some((n) => n.classList.contains('me'))) asked = true;
    if (asked && added.length === 1 && !added[0].classList.contains('me') && !open) set(true);
  }).observe(msgs, { childList: true });

  // Voice mode needs its big button: the sheet opens, and closes again after.
  let voice = body.classList.contains('voice');
  new MutationObserver(() => {
    const now = body.classList.contains('voice');
    if (now !== voice) set((voice = now));
  }).observe(body, { attributes: true, attributeFilter: ['class'] });

  // iOS ignores user-scalable=no for pinching; stop the pinch itself.
  document.addEventListener('gesturestart', (e) => e.preventDefault());

  // The app starts hidden behind the welcome screen: measure again once it shows.
  const app = document.getElementById('app');
  app && new MutationObserver(() => !app.hidden && set(open)).observe(app, { attributes: true, attributeFilter: ['hidden'] });

  set(voice);
  onViewport();
})();
