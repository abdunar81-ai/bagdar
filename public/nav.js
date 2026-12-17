'use strict';
/* Бағдар navigation (design A «Айқын"). Opens only when the person asks for the way in chat. */

// City centres, used when the location is not available (the person picks one, or the question names it)
const CITIES = {
  shymkent: { at: [42.3170, 69.5905], words: /шымкент|чимкент|shymkent|chimkent/i,
              kk: 'Шымкент', ru: 'Шымкента' },
  almaty: { at: [43.2383, 76.9453], words: /алматы|алмата|алма-ата|almaty/i, kk: 'Алматы', ru: 'Алматы' },
};
const T = {
  kk: {
    locating: 'Орныңызды анықтап жатырмын…',
    searching: 'Ең жақын орынды іздеп жатырмын…',
    noGeo: 'Орныңызды анықтау мүмкін болмады. Телефонда геолокацияны қосып, рұқсат беріңіз.',
    retry: 'Қайта көру', useCenter: '{c} орталығынан көрсету',
    missing: 'табылмады. Ең жақындарын көрсетіп тұрмын.',
    nothing: 'Жақын маңнан ештеңе табылмады. Чатқа басқаша жазып көріңіз.',
    nearest: 'ЕҢ ЖАҚЫН', walk: 'жаяу', min: 'мин', go: 'Жолды көрсету', other: 'Келесі жақын орын',
    routing: 'Жолды құрып жатырмын…', routeFail: 'Жол табылмады. Интернетті тексеріп, қайта көріңіз.',
    after: 'кейін', start: 'Бастау', then: 'Содан кейін', left: 'қалды', arriveIn: 'Межеге жетесіз',
    arrived: 'Сіз келдіңіз!', look: 'Нені іздеу керек', call: 'Қоңырау шалу', back: 'Чатқа оралу',
    another: 'Басқа орын іздеу', prev: 'Алдыңғы қадам', nextStep: 'Келесі қадам', close: 'Жабу',
    approx: 'Орныңыз шамамен: {c} орталығы', startNow: 'Жолды бастаймын.',
    ask: 'Суретке түсіріп, жолды сұрау', askSent: 'Сурет жіберілді. Жауабын күтіңіз.', noCam: 'Камера қосылмаған.',
    repeat: 'Қайталау', ahead: 'Алда', open24: 'Тәулік бойы', here: 'Сіз осындасыз',
  },
  ru: {
    locating: 'Определяю, где вы находитесь…',
    searching: 'Ищу ближайшее место…',
    noGeo: 'Не удалось определить место. Включите геолокацию на телефоне и разрешите доступ.',
    retry: 'Попробовать снова', useCenter: 'Показать от центра {c}',
    missing: 'не нашлось. Показываю ближайшие.',
    nothing: 'Рядом ничего не нашлось. Попробуйте написать в чат по-другому.',
    nearest: 'БЛИЖАЙШЕЕ', walk: 'пешком', min: 'мин', go: 'Показать дорогу', other: 'Следующее место рядом',
    routing: 'Строю маршрут…', routeFail: 'Маршрут не найден. Проверьте интернет и попробуйте снова.',
    after: 'через', start: 'Начало', then: 'Затем', left: 'осталось', arriveIn: 'Вы на месте через',
    arrived: 'Вы пришли!', look: 'Что искать', call: 'Позвонить', back: 'Вернуться в чат',
    another: 'Искать другое место', prev: 'Предыдущий шаг', nextStep: 'Следующий шаг', close: 'Закрыть',
    approx: 'Примерно: центр {c}', startNow: 'Начинаю маршрут.',
    ask: 'Сфотографировать и спросить дорогу', askSent: 'Фото отправлено. Дождитесь ответа.', noCam: 'Камера не включена.',
    repeat: 'Повторить', ahead: 'Впереди', open24: 'Круглосуточно', here: 'Вы здесь',
  },
};
const CAT_ICON = [
  [/аурухана|больниц/i, 'hosp', 'c1'], [/емхана|поликлин/i, 'clinic', 'c5'], [/дәріхана|аптек/i, 'pharm', 'c3'],
  [/полиция/i, 'police', 'c2'], [/баспана|приют/i, 'house', 'c4'], [/дүкен|магазин/i, 'shop', 'c6'],
];

const N = {
  lang: 'kk', q: '', here: null, approx: false, city: 'shymkent', places: [], idx: 0, route: null, k: 0,
  watch: null, map: null, layers: null, state: 'idle', lastSpokenK: -1,
};
const t = (k) => T[N.lang][k].replace('{c}', CITIES[N.city][N.lang]);

/* ------------------------------------------------------------ helpers */
function navEl() { return document.getElementById('nav'); }
function ui() { return document.getElementById('nav-ui'); }
function esc(s) { return String(s || '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }
function distM(a, b) {
  const R = 6371000, r = Math.PI / 180;
  const dLat = (b[0] - a[0]) * r, dLon = (b[1] - a[1]) * r;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[0] * r) * Math.cos(b[0] * r) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
function fmtDist(m) {
  if (m >= 1000) return (m / 1000).toFixed(1).replace('.', ',') + ' км';
  return Math.max(10, Math.round(m / 10) * 10) + ' м';
}
const fmtMin = (sec) => Math.max(1, Math.round(sec / 60));
function placeName(p) { return N.lang === 'ru' ? (p.name_ru || p.name) : p.name; }
function catOf(p) {
  const c = (p.cat_kk || '') + ' ' + (p.cat_ru || '') + ' ' + N.q;
  for (const [re, ic, cls] of CAT_ICON) if (re.test(c)) return { ic, cls };
  return { ic: 'pin', cls: 'c1' };
}
function arrowFor(mod) {
  if (!mod) return 'straight';
  if (mod.includes('left')) return 'turn-left';
  if (mod.includes('right')) return 'turn-right';
  if (mod === 'uturn') return 'uturn';
  return 'straight';
}
// Voice mode (the person may not see the screen): everything is read aloud and nothing waits for a tap.
const voiceOn = () => typeof S !== 'undefined' && S.voice && typeof speak === 'function';
function say(text, onend) { if (voiceOn()) speak(text, true, onend); }

/* ------------------------------------------------------------ map (Leaflet, loaded only when needed) */
let leafletLoading;
function loadLeaflet() {
  if (window.L) return Promise.resolve();
  if (leafletLoading) return leafletLoading;
  leafletLoading = new Promise((res, rej) => {
    const css = document.createElement('link');
    css.rel = 'stylesheet';
    css.href = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css';
    document.head.append(css);
    const s = document.createElement('script');
    s.src = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js';
    s.onload = res;
    s.onerror = rej;
    document.head.append(s);
  });
  return leafletLoading;
}
function pinIcon(cls) {
  return L.divIcon({ className: '', html: `<div class="map-pin ${cls || ''}"><svg class="i"><use href="/icons.svg#pin"/></svg></div>`, iconSize: [36, 44], iconAnchor: [18, 42] });
}
const meIcon = () => L.divIcon({ className: '', html: '<div class="map-me"></div>', iconSize: [22, 22], iconAnchor: [11, 11] });
async function ensureMap() {
  await loadLeaflet();
  if (!N.map) {
    N.map = L.map('nav-map', { zoomControl: false, attributionControl: true }).setView(N.here || CITIES[N.city].at, 15);
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19, attribution: '&copy; OpenStreetMap',
    }).addTo(N.map);
    N.layers = L.layerGroup().addTo(N.map);
  }
  setTimeout(() => N.map.invalidateSize(), 60);
}
function drawPlace() {
  if (!N.map) return;
  N.layers.clearLayers();
  const p = N.places[N.idx];
  L.marker(N.here, { icon: meIcon() }).addTo(N.layers);
  if (p) {
    L.marker([p.lat, p.lon], { icon: pinIcon('red') }).addTo(N.layers);
    N.map.fitBounds(L.latLngBounds([N.here, [p.lat, p.lon]]), { paddingTopLeft: [40, 90], paddingBottomRight: [40, 330], maxZoom: 17 });
  }
}
function drawRoute() {
  if (!N.map || !N.route) return;
  N.layers.clearLayers();
  L.polyline(N.route.line, { color: '#14181F', weight: 7, opacity: 0.9, lineJoin: 'round' }).addTo(N.layers);
  const p = N.places[N.idx];
  L.marker([p.lat, p.lon], { icon: pinIcon('red') }).addTo(N.layers);
  N.meMarker = L.marker(N.here, { icon: meIcon() }).addTo(N.layers);
  const s = N.route.steps[N.k + 1];
  if (s) L.circleMarker([s.lat, s.lon], { radius: 8, color: '#fff', weight: 3, fillColor: '#E0312B', fillOpacity: 1 }).addTo(N.layers);
}

/* ------------------------------------------------------------ flow */
async function openNav(q, fixed, lang) {
  N.q = q || '';
  N.fixed = fixed || null; // one known place (the place card's map): no search, the way goes there
  N.lang = lang || (/[а-я]/i.test(N.q) && !/[әғқңөұүһі]/i.test(N.q) ? 'ru' : (window.NAV_LANG || 'kk'));
  if (N.fixed) N.city = Object.keys(CITIES).sort((a, b) => distM([N.fixed.lat, N.fixed.lon], CITIES[a].at) - distM([N.fixed.lat, N.fixed.lon], CITIES[b].at))[0];
  N.places = []; N.idx = 0; N.route = null; N.k = 0; N.lastSpokenK = -1;
  navEl().hidden = false;
  document.body.classList.add('nav-open');
  setLangButtons();
  renderStatus(t('locating'));
  ensureMap().catch(() => {});
  locate();
}
function closeNav() {
  stopWatch();
  navEl().hidden = true;
  document.body.classList.remove('nav-open');
  N.state = 'idle';
  const b = document.querySelector('#text');
  if (b) b.focus();
}
function locate() {
  if (!navigator.geolocation) return renderNoGeo();
  navigator.geolocation.getCurrentPosition(
    (pos) => { N.here = [pos.coords.latitude, pos.coords.longitude]; N.approx = false; shareHere(); search(); },
    () => (N.here && !N.approx ? search() : renderNoGeo()), // the phone lost the signal: the last known place is good enough
    { enableHighAccuracy: true, timeout: 12000, maximumAge: 30000 },
  );
}
// The chat sends the last known location with a message, so answers are about the person's city.
function shareHere() { if (typeof S !== 'undefined' && !N.approx) S.here = { at: N.here.slice(), t: Date.now() }; }
async function search() {
  if (N.fixed) { // the place card's place: no search
    N.places = [{ ...N.fixed, dist: Math.round(distM(N.here, [N.fixed.lat, N.fixed.lon])) }];
    N.missing = null; N.asked = true; N.idx = 0;
    await ensureMap().catch(() => {});
    return renderPlace();
  }
  renderStatus(t('searching'));
  try {
    const r = await fetch(`/api/nearby?q=${encodeURIComponent(N.q)}&lat=${N.here[0]}&lon=${N.here[1]}`, { headers: { 'x-client': CID } });
    const d = await r.json();
    N.places = d.places || [];
    N.missing = d.missing || null; // «№2» was asked for but not found: these are only the nearest
    N.asked = !!d.asked; // the exact place asked for, not the nearest one
  } catch { N.places = []; }
  if (!N.places.length) return renderMsg(t('nothing'));
  N.idx = 0;
  await ensureMap().catch(() => {});
  renderPlace();
}
async function startRoute() {
  const p = N.places[N.idx];
  renderStatus(t('routing'));
  try {
    const r = await fetch('/api/route', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-client': CID },
      body: JSON.stringify({ from: N.here, place: p }),
    });
    if (!r.ok) throw new Error();
    N.route = await r.json();
  } catch { return renderMsg(t('routeFail'), true); }
  N.k = 0;
  N.state = 'go';
  renderStep();
  startWatch();
}
function startWatch() {
  stopWatch();
  if (!navigator.geolocation || N.approx) return;
  N.watch = navigator.geolocation.watchPosition((pos) => {
    if (pos.coords.accuracy > 80) return;
    N.here = [pos.coords.latitude, pos.coords.longitude];
    if (N.meMarker) N.meMarker.setLatLng(N.here);
    progress();
  }, () => {}, { enableHighAccuracy: true, maximumAge: 3000 });
}
function stopWatch() { if (N.watch != null) navigator.geolocation.clearWatch(N.watch); N.watch = null; }
function progress() {
  if (N.state !== 'go') return;
  const steps = N.route.steps;
  const p = N.places[N.idx];
  if (distM(N.here, [p.lat, p.lon]) < 25) return renderDone();
  const nxt = steps[N.k + 1];
  if (nxt && distM(N.here, [nxt.lat, nxt.lon]) < 15) { N.k += 1; }
  renderStep();
  // voice mode: say the turn again about 30 m before it, once per step
  const near = steps[N.k + 1];
  if (voiceOn() && near && N.warnedK !== N.k && N.lastSpokenK === N.k && distM(N.here, [near.lat, near.lon]) < 30) {
    N.warnedK = N.k;
    say(stepWords());
  }
}

/* ------------------------------------------------------------ screens */
function setLangButtons() {
  document.querySelectorAll('#nav-lang button').forEach((b) => b.classList.toggle('on', b.dataset.lang === N.lang));
  document.getElementById('nav-x').setAttribute('aria-label', t('close'));
}
function renderStatus(text) {
  N.state = 'status';
  navEl().dataset.view = 'sheet';
  ui().innerHTML = `<div class="n-sheet"><div class="n-loading"><span class="n-spin" aria-hidden="true"></span><span>${esc(text)}</span></div></div>`;
}
function renderMsg(text, retryRoute) {
  N.state = 'msg';
  navEl().dataset.view = 'sheet';
  ui().innerHTML = `<div class="n-sheet"><p class="n-msg">${esc(text)}</p>
    <button class="n-btn dark" id="n-retry">${t('retry')}</button>
    <button class="n-btn" id="n-back">${t('back')}</button></div>`;
  document.getElementById('n-retry').onclick = retryRoute ? startRoute : () => (N.here ? search() : locate());
  document.getElementById('n-back').onclick = closeNav;
  say(text);
}
function renderNoGeo() {
  N.state = 'nogeo';
  navEl().dataset.view = 'sheet';
  const named = N.fixed ? [N.city] : Object.keys(CITIES).filter((c) => CITIES[c].words.test(N.q));
  const cities = named.length ? named : Object.keys(CITIES);
  ui().innerHTML = `<div class="n-sheet"><p class="n-msg">${esc(t('noGeo'))}</p>
    <button class="n-btn dark" id="n-retry">${t('retry')}</button>
    ${cities.map((c) => `<button class="n-btn" data-city="${c}">${esc(T[N.lang].useCenter.replace('{c}', CITIES[c][N.lang]))}</button>`).join('')}</div>`;
  document.getElementById('n-retry').onclick = () => { renderStatus(t('locating')); locate(); };
  ui().querySelectorAll('[data-city]').forEach((b) => {
    b.onclick = () => { N.city = b.dataset.city; N.here = CITIES[N.city].at.slice(); N.approx = true; search(); };
  });
  say(t('noGeo'));
  if (N.fixed) { // from a place card: show the place itself while the location is unknown
    const f = N.fixed;
    ensureMap().then(() => {
      N.layers.clearLayers();
      L.marker([f.lat, f.lon], { icon: pinIcon('red') }).addTo(N.layers);
      N.map.setView([f.lat, f.lon], 16);
    }).catch(() => {});
  }
}
function renderPlace() {
  N.state = 'place';
  navEl().dataset.view = 'place';
  const p = N.places[N.idx];
  const c = catOf(p);
  const cat = (N.lang === 'ru' ? p.cat_ru : p.cat_kk) || '';
  const pill = N.asked ? cat.toUpperCase() : `${t('nearest')}${cat ? ' · ' + cat.toUpperCase() : ''}`;
  const gone = N.missing && `${N.missing[N.lang === 'ru' ? 'ru' : 'kk']}: ${t('missing')}`;
  const meta = [p.address, p.hours === '24/7' ? t('open24') : p.hours].filter(Boolean).join(' · ');
  const walkMin = fmtMin(p.dist / 1.25);
  ui().innerHTML = `<div class="n-sheet">
    ${N.approx ? `<p class="n-approx">${esc(t('approx'))}</p>` : ''}
    ${gone ? `<p class="n-approx">${esc(gone)}</p>` : ''}
    <span class="n-pill ${c.cls}"><svg class="i"><use href="/icons.svg#${c.ic}"/></svg>${esc(N.idx === 0 ? pill : cat.toUpperCase() || pill)}</span>
    <div class="n-name">${esc(placeName(p))}</div>
    ${meta ? `<div class="n-meta">${esc(meta)}</div>` : ''}
    <div class="n-big">${fmtDist(p.dist)} <span>· ${t('walk')} ${walkMin} ${t('min')}</span></div>
    <button class="n-btn dark" id="n-go"><svg class="i"><use href="/icons.svg#walk"/></svg>${t('go')}</button>
    ${N.places.length > 1 ? `<button class="n-btn" id="n-other">${t('other')} <small>${N.idx + 1}/${N.places.length}</small></button>` : ''}
  </div>`;
  document.getElementById('n-go').onclick = startRoute;
  const o = document.getElementById('n-other');
  if (o) o.onclick = () => { N.idx = (N.idx + 1) % N.places.length; renderPlace(); };
  drawPlace();
  const intro = `${gone && N.idx === 0 ? gone + ' ' : ''}${placeName(p)}. ${fmtDist(p.dist)}, ${t('walk')} ${walkMin} ${t('min')}.`;
  if (voiceOn()) {
    const at = N.idx;
    say(`${intro} ${t('startNow')}`, () => { if (N.state === 'place' && N.idx === at && !navEl().hidden) startRoute(); });
  }
}
function remaining() {
  const steps = N.route.steps;
  const p = N.places[N.idx];
  let m = 0;
  const nxt = steps[N.k + 1];
  if (nxt) {
    m += N.approx ? steps[N.k].dist : distM(N.here, [nxt.lat, nxt.lon]);
    for (let i = N.k + 1; i < steps.length; i++) m += steps[i].dist;
  } else {
    m = N.approx ? steps[N.k].dist : distM(N.here, [p.lat, p.lon]);
  }
  return m;
}
function renderStep() {
  N.state = 'go';
  navEl().dataset.view = 'go';
  const steps = N.route.steps;
  const k = Math.min(N.k, steps.length - 1);
  const cur = steps[k];
  const nxt = steps[k + 1];
  const L2 = N.lang;
  // With GPS: real distance to the next turn. Without it: the length of this stretch.
  const target = nxt ? [nxt.lat, nxt.lon] : [N.places[N.idx].lat, N.places[N.idx].lon];
  const shown = N.approx || !N.watch ? cur.dist : distM(N.here, target);
  const text = nxt ? nxt[L2] : t('arriveIn');
  const lm = nxt ? nxt['lm_' + L2] : '';
  const arrow = nxt ? arrowFor(nxt.mod) : 'pin';
  const after = steps[k + 2];
  const rem = remaining();
  ui().innerHTML = `
    <div class="n-dir">
      ${k === 0 ? `<div class="n-startline"><b>${t('start')}:</b> ${esc(cur[L2])}</div>` : ''}
      <div class="n-dirrow">
        <svg class="i n-arrow" aria-hidden="true"><use href="/icons.svg#${arrow}"/></svg>
        <div><div class="n-dist">${fmtDist(shown)}</div><div class="n-after">${t('after')}</div></div>
      </div>
      <div class="n-instr" aria-live="polite">${esc(text)}</div>
      ${lm ? `<div class="n-lm"><svg class="i"><use href="/icons.svg#landmark"/></svg><span>${esc(lm)}</span></div>` : ''}
      ${voiceOn() ? `<div class="n-voiceacts">
        <button class="n-btn red" id="n-ask"><svg class="i"><use href="/icons.svg#camera"/></svg>${t('ask')}</button>
        <button class="n-btn" id="n-repeat">${t('repeat')}</button></div>` : ''}
    </div>
    <div class="n-nextcard">
      <svg class="i" aria-hidden="true"><use href="/icons.svg#${after ? arrowFor(after.mod) : 'pin'}"/></svg>
      <div class="n-nexttext"><b>${t('then')}</b> ${esc(after ? after[L2] : t('arrived'))}</div>
      <div class="n-rem"><b>${fmtMin(rem / 1.25)} ${t('min')}</b><span>${fmtDist(rem)}</span></div>
    </div>
    <div class="n-stepnav">
      <button class="round small" id="n-prev" aria-label="${t('prev')}" ${k === 0 ? 'disabled' : ''}><svg class="i"><use href="/icons.svg#back"/></svg></button>
      <span>${k + 1} / ${steps.length}</span>
      <button class="round small" id="n-nextstep" aria-label="${t('nextStep')}"><svg class="i"><use href="/icons.svg#next"/></svg></button>
    </div>`;
  const ask = document.getElementById('n-ask');
  if (ask) ask.onclick = askAboutRoute;
  const rpt = document.getElementById('n-repeat');
  if (rpt) rpt.onclick = () => say(stepWords());
  document.getElementById('n-prev').onclick = () => { if (N.k > 0) { N.k -= 1; renderStep(); } };
  document.getElementById('n-nextstep').onclick = () => {
    if (N.k + 1 >= steps.length) return renderDone();
    N.k += 1;
    const s = steps[N.k];
    if (N.approx || !N.watch) N.here = [s.lat, s.lon];
    renderStep();
  };
  drawRoute();
  if (N.map) {
    const focus = nxt ? [nxt.lat, nxt.lon] : [N.places[N.idx].lat, N.places[N.idx].lon];
    N.map.fitBounds(L.latLngBounds([N.here, focus]), { paddingTopLeft: [40, 290], paddingBottomRight: [40, 150], maxZoom: 18 });
  }
  if (N.lastSpokenK !== k) {
    N.lastSpokenK = k;
    say(stepWords());
  }
}
// The current step in words: «70 м кейін Келесі қиылыста оңға бұрылыңыз. Белгі: ...»
function stepWords() {
  const steps = N.route.steps;
  const k = Math.min(N.k, steps.length - 1);
  const nxt = steps[k + 1];
  const target = nxt ? [nxt.lat, nxt.lon] : [N.places[N.idx].lat, N.places[N.idx].lon];
  const d = N.approx || !N.watch ? steps[k].dist : distM(N.here, target);
  return `${fmtDist(d)} ${t('after')} ${nxt ? nxt[N.lang] : t('arriveIn')}. ${nxt ? nxt['lm_' + N.lang] : ''}`.trim();
}
/* A photo of what is ahead, sent to the AI with where the person is on the route, so it can say
   where to turn and how far, matched with what the camera sees. The answer is read aloud (app.js). */
function askAboutRoute() {
  const photo = typeof capturePhoto === 'function' ? capturePhoto() : null;
  if (!photo) { say(t('noCam')); if (typeof startCamera === 'function') startCamera(); return; }
  const steps = N.route.steps;
  const k = Math.min(N.k, steps.length - 1);
  const after = steps[k + 2];
  const p = N.places[N.idx];
  const ru = N.lang === 'ru';
  const where = `[Жолдамын: ${ru ? 'иду к' : 'бара жатқан жерім:'} «${placeName(p)}», ${ru ? 'осталось' : 'қалғаны'} ${fmtDist(remaining())}. `
    + `${ru ? 'Сейчас' : 'Қазір'}: ${stepWords()}${after ? `. ${t('then')}: ${after[N.lang]}` : ''}.`
    + `${N.approx ? (ru ? ' Место определено примерно.' : ' Орным шамамен анықталған.') : ''}]`;
  const q = ru ? 'Посмотри на фото: куда мне идти, где повернуть и сколько метров?' : 'Суретке қара: қалай жүрейін, қай жерден бұрылам, неше метр қалды?';
  send({ photo, text: `${q}\n${where}` });
  say(t('askSent'));
}
function renderDone() {
  stopWatch();
  N.state = 'done';
  navEl().dataset.view = 'done';
  const p = N.places[N.idx];
  const look = N.route ? N.route.arrive[N.lang] : '';
  const phone = (p.phone || '').split(/[;,]/)[0].trim();
  ui().innerHTML = `<div class="n-done">
    <div class="n-check"><svg class="i"><use href="/icons.svg#check"/></svg></div>
    <div class="n-donetitle">${t('arrived')}</div>
    <div class="n-donename">${esc(placeName(p))}</div>
    <div class="n-look"><b>${t('look')}</b>${esc(look)}</div>
    <div class="n-doneacts">
      ${phone ? `<a class="n-btn red" href="tel:${esc(phone.replace(/[^+\d]/g, ''))}"><svg class="i"><use href="/icons.svg#phone"/></svg>${t('call')}</a>` : ''}
      <button class="n-btn" id="n-again">${t('another')}</button>
      <button class="n-btn dark" id="n-back">${t('back')}</button>
    </div></div>`;
  document.getElementById('n-back').onclick = closeNav;
  document.getElementById('n-again').onclick = () => { N.route = null; N.idx = (N.idx + 1) % N.places.length; renderPlace(); };
  if (typeof beep === 'function') beep(880, 140, 2);
  say(`${t('arrived')} ${look}`);
}
function rerender() {
  setLangButtons();
  if (N.state === 'place') renderPlace();
  else if (N.state === 'go') renderStep();
  else if (N.state === 'done') renderDone();
  else if (N.state === 'nogeo') renderNoGeo();
}

/* ------------------------------------------------------------ wiring */
document.getElementById('nav-x').onclick = closeNav;
document.querySelectorAll('#nav-lang button').forEach((b) => {
  b.onclick = () => { N.lang = b.dataset.lang; window.NAV_LANG = N.lang; rerender(); };
});
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !navEl().hidden) closeNav(); });
window.openNav = openNav;
window.loadLeaflet = loadLeaflet;
window.navIsOpen = () => !navEl().hidden;
