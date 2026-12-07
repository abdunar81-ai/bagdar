/* Phones: the camera fills the screen and the chat is a sheet over it, in one of
   two places: closed (only the drag bar and the row with the typing box and the
   microphone) or open (80% of the screen). Drag it and it snaps to the nearer one,
   or flick it; a tap on the bar also opens or closes it. Only the bar moves the sheet:
   a swipe on the messages always scrolls them and never closes the chat. Wider screens keep camera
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
  let drag = null; // { y0, h0, t0, lastY, lastT, pts, active, lo, hi }
  const FLICK = 0.3; // px per ms; faster than this, the sheet goes the way of the swipe

  function start(y) {
    if (!phone.matches || body.classList.contains('voice')) return;
    const t = Date.now();
    drag = {
      y0: y, h0: chat.getBoundingClientRect().height, t0: t, lastY: y, lastT: t, pts: [[t, y]],
      active: false, lo: closedH(), hi: openH(),
    };
  }

  function move(y, ev) {
    if (!drag) return;
    const dy = y - drag.y0;
    if (!drag.active) {
      if (Math.abs(dy) < 6) return;
      drag.active = true;
      chat.classList.add('dragging');
      body.classList.add('sheet-dragging');
      body.classList.remove('sheet-closed'); // the messages show while it moves
    }
    if (ev && ev.cancelable) ev.preventDefault();
    apply(Math.min(drag.hi, Math.max(drag.lo, drag.h0 - dy)));
    track(y);
  }

  function track(y) {
    const t = Date.now();
    drag.lastY = y;
    drag.lastT = t;
    drag.pts.push([t, y]);
    while (drag.pts.length > 2 && t - drag.pts[0][0] > 100) drag.pts.shift();
  }

  function end(y) {
    if (!drag) return;
    if (typeof y === 'number' && y !== drag.lastY) track(y); // where the finger left, if the last move was missed
    const d = drag;
    drag = null;
    chat.classList.remove('dragging');
    body.classList.remove('sheet-dragging');
    const dy = d.y0 - d.lastY; // up is positive
    // A swipe so quick that the phone sent almost no moves still counts.
    const quick = !d.active && Math.abs(dy) > 24 && d.lastT - d.t0 < 300;
    if (!d.active && !quick) return;
    // Speed over the last 100 ms, so a slow start followed by a fast flick is a flick.
    const [t1, y1] = d.pts[0];
    const speed = (y1 - d.lastY) / Math.max(1, d.lastT - t1);
    const h = chat.getBoundingClientRect().height;
    // A flick goes its way; otherwise the nearer of closed and open.
    set(quick || Math.abs(speed) > FLICK ? (quick ? dy > 0 : speed > 0) : h > (d.lo + d.hi) / 2);
    dragged();
  }

  // The click that follows a drag is not a tap.
  let justDragged = false;
  function dragged() {
    justDragged = true;
    setTimeout(() => (justDragged = false), 350);
  }
  handle.addEventListener('click', (e) => {
    if (!justDragged) return;
    e.preventDefault();
    e.stopPropagation();
  }, true);

  // Only the bar: the rest of the chat (messages, typing row) keeps its own scrolling and taps.
  handle.addEventListener('touchstart', (e) => start(e.touches[0].clientY), { passive: true });
  handle.addEventListener('touchmove', (e) => move(e.touches[0].clientY, e), { passive: false });
  handle.addEventListener('touchend', (e) => end(e.changedTouches[0]?.clientY));
  handle.addEventListener('touchcancel', () => end());
  // A mouse (testing on a computer).
  handle.addEventListener('mousedown', (e) => {
    start(e.clientY);
    const mm = (ev) => move(ev.clientY, ev);
    const mu = (ev) => { end(ev.clientY); removeEventListener('mousemove', mm); removeEventListener('mouseup', mu); };
    addEventListener('mousemove', mm);
    addEventListener('mouseup', mu);
  });

  handle.addEventListener('click', () => !justDragged && set(!open));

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
