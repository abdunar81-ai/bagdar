'use strict';
/* Admin page: requests list, conversation, AI takeover, incoming calls. */

const $ = (s) => document.querySelector(s);
const A = { list: [], sel: null, filter: 'all', knownIds: new Set(), first: true, sound: true, callId: null, pc: null, mic: null, started: 0, ringing: new Set() };

async function api(method, url, body) {
  const r = await fetch(url, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  if (r.status === 401) { location.href = '/admin/login.html'; throw new Error('login'); }
  if (!r.ok) { const e = new Error('HTTP ' + r.status); e.status = r.status; throw e; }
  return r.json();
}

const icon = (name, cls = '') => `<svg class="i ${cls}" aria-hidden="true"><use href="/icons.svg#${name}"/></svg>`;
const KIND = { voice: icon('mic'), photo: icon('gallery'), text: icon('message'), call: icon('phone') };
const KIND_WORD = { voice: 'дауыстық', photo: 'сурет', text: 'жазбаша', call: 'қоңырау' };

/* A call in a request's history: '<outcome> [seconds]' from the server. */
function callLine(text) {
  const [outcome, secs] = String(text || '').split(' ');
  const n = Number(secs) || 0;
  if (outcome === 'answered') return { icon: 'phone', text: `Қоңырау болды · ${Math.floor(n / 60)}:${String(n % 60).padStart(2, '0')}` };
  if (outcome === 'missed') return { icon: 'phone-missed', text: 'Жауапсыз қоңырау: 60 секундта ешкім алмады' };
  if (outcome === 'declined') return { icon: 'phone-missed', text: 'Қоңырау қабылданбады' };
  return { icon: 'phone-off', text: 'Клиент жауап күтпей тоқтатты' };
}
const MONTHS = ['қаңтар', 'ақпан', 'наурыз', 'сәуір', 'мамыр', 'маусым', 'шілде', 'тамыз', 'қыркүйек', 'қазан', 'қараша', 'желтоқсан'];
const longDate = (ts) => { const d = new Date(ts * 1000); return `${d.getDate()} ${MONTHS[d.getMonth()]}, ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
const STATUS_WORD = { new: 'Жауапсыз', ai_answered: 'ЖИ жауап берді', admin_answered: 'Сіз жауап бердіңіз' };
const STATUS = { new: icon('clock'), ai_answered: icon('ai'), admin_answered: icon('check-circle') };
const fmt = (ts) => {
  const d = new Date(ts * 1000);
  const today = new Date().toDateString() === d.toDateString();
  return today ? d.toLocaleTimeString('kk-KZ', { hour: '2-digit', minute: '2-digit' })
    : `${d.getDate()} ${['қаң', 'ақп', 'нау', 'сәу', 'мам', 'мау', 'шіл', 'там', 'қыр', 'қаз', 'қар', 'жел'][d.getMonth()]}`;
};

let toastTimer;
function toast(t) { const el = $('#toast'); el.textContent = t; el.hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => { el.hidden = true; }, 2500); }

let ctx;
function tone(freq, ms, delay = 0) {
  if (!A.sound) return;
  try {
    ctx = ctx || new (window.AudioContext || window.webkitAudioContext)();
    const o = ctx.createOscillator(); const g = ctx.createGain();
    const t0 = ctx.currentTime + delay;
    o.frequency.value = freq;
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(0.2, t0 + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + ms / 1000);
    o.connect(g).connect(ctx.destination); o.start(t0); o.stop(t0 + ms / 1000 + 0.05);
  } catch { /* ignore */ }
}

/* ------------------------------------------------------------ list */
async function loadList() {
  try {
    const d = await api('GET', '/admin/api/requests');
    let fresh = false;
    for (const r of d.requests) {
      if (!A.knownIds.has(r.id)) { if (!A.first) fresh = true; A.knownIds.add(r.id); }
    }
    A.first = false;
    if (fresh) { tone(880, 150); tone(1100, 150, 0.18); toast('Жаңа өтініш келді'); }
    const sig = JSON.stringify(d.requests.map((r) => [r.id, r.updated, r.status, r.admin_seen, r.ai_busy]));
    A.list = d.requests;
    if (sig !== A.sig) { A.sig = sig; renderList(); }
  } catch { /* retry next tick */ }
}
function renderList() {
  const q = $('#search').value.trim().toLowerCase();
  const items = A.list.filter((r) => (A.filter === 'all' || r.status === A.filter)
    && (!q || String(r.id).includes(q) || (r.first_text || '').toLowerCase().includes(q) || ((r.last && r.last.text) || '').toLowerCase().includes(q)));
  $('#count').textContent = `${A.list.length}`;
  const ul = $('#list');
  ul.innerHTML = '';
  if (!items.length) { ul.innerHTML = '<li class="empty">Әзірге өтініш жоқ</li>'; return; }
  for (const r of items) {
    const li = document.createElement('li');
    const b = document.createElement('button');
    b.className = 'a-item' + (r.id === A.sel ? ' sel' : '') + (!r.admin_seen && r.id !== A.sel ? ' unseen' : '');
    const lastText = !r.last ? '' : r.last.who === 'call' ? callLine(r.last.text).text
      : (r.last.text || (r.last.voice ? 'Дауыстық хабарлама' : r.last.photo ? 'Сурет' : ''));
    const who = !r.last ? '' : r.last.who === 'ai' ? icon('ai') : r.last.who === 'admin' ? icon('admin') : r.last.who === 'call' ? icon(callLine(r.last.text).icon) : '';
    b.innerHTML = `<span class="kind" aria-hidden="true">${KIND[r.kind]}</span>
      <span class="t">№${r.id} · ${KIND_WORD[r.kind]} ${r.voice_mode ? `<span class="vm">${icon('voice-mode')}<span>дауыстық режим</span></span>` : ''}</span>
      <span class="d" title="${STATUS_WORD[r.status] || ''}">${STATUS[r.status] || ''}<span>${fmt(r.updated)}</span></span>
      <span class="p"></span>`;
    b.querySelector('.p').innerHTML = who;
    const pt = document.createElement('span'); pt.className = 'pt'; pt.textContent = lastText; b.querySelector('.p').append(pt);
    b.onclick = () => openConv(r.id);
    li.append(b);
    ul.append(li);
  }
}

/* ------------------------------------------------------------ conversation */
let convLast = 0;
async function openConv(id) {
  A.sel = id;
  convLast = 0;
  $('#c-msgs').innerHTML = '';
  $('#conv-empty').hidden = true;
  $('#conv').hidden = false;
  document.querySelector('.admin').classList.add('open');
  renderList();
  await loadConv(true);
  $('#reply-text').focus();
}
async function loadConv(scroll) {
  if (!A.sel) return;
  try {
    const d = await api('GET', `/admin/api/requests/${A.sel}`);
    const r = d.request;
    $('#c-title').textContent = `Өтініш №${r.id}`;
    $('#c-sub').textContent = `${longDate(r.created)} · ${STATUS_WORD[r.status] || ''}${r.voice_mode ? ' · дауыстық режим: клиент нашар көруі мүмкін' : ''}${r.ai_busy ? ' · ЖИ жауап жазып жатыр…' : ''}`;
    const on = !!r.ai_enabled;
    $('#ai-toggle').setAttribute('aria-pressed', String(on));
    $('#ai-lbl').textContent = on ? 'ЖИ жауап береді' : 'ЖИ тоқтатылған';
    $('#c-ai-note').hidden = on;
    const box = $('#c-msgs');
    let added = false;
    for (const m of d.messages) {
      if (m.id <= convLast) continue;
      convLast = m.id;
      box.append(renderMsg(m));
      added = true;
    }
    if (added || scroll) box.scrollTop = box.scrollHeight;
    const li = A.list.find((x) => x.id === r.id);
    if (li) li.admin_seen = 1;
  } catch { /* retry */ }
}
function renderMsg(m) {
  if (m.who === 'call') {
    const c = callLine(m.text);
    const el = document.createElement('div');
    el.className = 'msg call';
    el.innerHTML = `<span class="call-line">${icon(c.icon)}<span></span><time>${new Date(m.ts * 1000).toLocaleTimeString('kk-KZ', { hour: '2-digit', minute: '2-digit' })}</time></span>`;
    el.querySelector('.call-line span').textContent = c.text;
    return el;
  }
  const el = document.createElement('div');
  el.className = `msg ${m.who}`;
  const who = document.createElement('div');
  who.className = 'who';
  who.innerHTML = m.who === 'client' ? `${icon('user')}<span>Клиент</span>` : m.who === 'ai' ? `${icon('ai')}<span>ЖИ${m.provider === 'demo' ? ' · сынақ жауап' : ''}</span>` : `${icon('admin')}<span>Сіз</span>`;
  el.append(who);
  const b = document.createElement('div');
  b.className = 'bubble';
  if (m.photo) {
    const img = document.createElement('img');
    img.src = '/media/' + m.photo; img.alt = 'Клиент суреті';
    img.onclick = () => window.open(img.src, '_blank');
    b.append(img);
  }
  if (m.voice) {
    const a = document.createElement('audio');
    a.controls = true; a.preload = 'metadata'; a.src = '/media/' + m.voice;
    b.append(a);
  }
  if (m.text) b.append(document.createTextNode(m.text));
  el.append(b);
  const meta = document.createElement('div');
  meta.className = 'meta';
  meta.textContent = new Date(m.ts * 1000).toLocaleTimeString('kk-KZ', { hour: '2-digit', minute: '2-digit' });
  el.append(meta);
  return el;
}

/* ------------------------------------------------------------ calls */
async function loadCalls() {
  try {
    const d = await api('GET', '/admin/api/calls');
    const box = $('#calls');
    const ringing = d.calls.filter((c) => c.status === 'ringing' && c.id !== A.callId);
    const ids = new Set(ringing.map((c) => c.id));
    for (const c of ringing) {
      if (A.ringing.has(c.id)) continue;
      const div = document.createElement('div');
      div.className = 'call-banner';
      div.dataset.cid = c.id;
      div.innerHTML = `<span class="ico" aria-hidden="true">${icon('phone-ring')}</span>
        <span class="txt">Клиент қоңырау шалып жатыр${c.req ? ' · өтініш №' + c.req : ''}
        <small>${c.voice_mode ? `${icon('voice-mode')}<span>Дауыстық режим: клиент нашар көруі мүмкін</span>` : `${icon('phone')}<span>Сайттан келген қоңырау</span>`}</small></span>
        <button class="btn answer">Жауап беру</button>
        <button class="btn decline">Қабылдамау</button>`;
      div.querySelector('.answer').onclick = () => answerCall(c);
      div.querySelector('.decline').onclick = async () => { await api('POST', `/admin/api/calls/${c.id}/decline`); div.remove(); A.ringing.delete(c.id); };
      box.append(div);
      A.ringing.add(c.id);
      if (c.req) A.knownIds.add(c.req);
    }
    for (const el of [...box.children]) {
      const id = Number(el.dataset.cid);
      if (!ids.has(id)) { el.remove(); A.ringing.delete(id); }
    }
    if (A.ringing.size) { tone(620, 250); tone(780, 250, 0.3); }
    if (A.callId) {
      const mine = d.calls.find((c) => c.id === A.callId);
      if (!mine) finishCall('Клиент қоңырауды аяқтады');
      else if (mine.digits) { $('#incall-digits').hidden = false; $('#incall-digits').textContent = `Клиент басқан пернелер: ${mine.digits}`; }
    }
  } catch { /* retry */ }
}
function waitIce(pc) {
  return new Promise((res) => {
    if (pc.iceGatheringState === 'complete') return res();
    const t = setTimeout(res, 2500);
    pc.addEventListener('icegatheringstatechange', () => { if (pc.iceGatheringState === 'complete') { clearTimeout(t); res(); } });
  });
}
async function answerCall(c) {
  try {
    A.mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
  } catch {
    toast('Микрофонға рұқсат беріңіз: адрес жолындағы құлып белгісін басыңыз');
    return;
  }
  A.pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] });
  A.mic.getTracks().forEach((t) => A.pc.addTrack(t, A.mic));
  A.pc.ontrack = (e) => { $('#a-remote').srcObject = e.streams[0]; if (A.loudWanted) setLoud(true); };
  A.pc.onconnectionstatechange = () => { if (A.pc && A.pc.connectionState === 'failed') finishCall('Байланыс үзілді'); };
  await A.pc.setRemoteDescription({ type: 'offer', sdp: c.offer });
  await A.pc.setLocalDescription(await A.pc.createAnswer());
  await waitIce(A.pc);
  try {
    await api('POST', `/admin/api/calls/${c.id}/answer`, { answer: A.pc.localDescription.sdp });
  } catch {
    toast('Қоңырау үзіліп қалды');
    finishCall();
    return;
  }
  A.callId = c.id;
  A.started = Date.now();
  const banner = document.querySelector(`[data-cid="${c.id}"]`);
  if (banner) banner.remove();
  A.ringing.delete(c.id);
  $('#incall').hidden = false;
  $('#incall-sub').textContent = (c.req ? `Өтініш №${c.req}` : 'Сайттан келген қоңырау') + (c.voice_mode ? ' · дауыстық режим: клиент нашар көруі мүмкін' : '');
  $('#incall-end').focus();
  if (c.req) openConv(c.req);
}
function finishCall(msg) {
  if (A.callId) api('POST', `/admin/api/calls/${A.callId}/end`).catch(() => {});
  if (A.pc) { try { A.pc.close(); } catch { /* ignore */ } }
  if (A.mic) A.mic.getTracks().forEach((t) => t.stop());
  setLoud(false);
  setMuted(false);
  $('#incall-digits').hidden = true;
  $('#incall-digits').textContent = '';
  Object.assign(A, { callId: null, pc: null, mic: null, started: 0 });
  if (A.sel) setTimeout(() => loadConv(false), 800); // the call's line in the history
  $('#incall').hidden = true;
  if (msg) toast(msg);
}
setInterval(() => {
  if (!A.started) return;
  const s = Math.floor((Date.now() - A.started) / 1000);
  $('#incall-time').textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}, 500);

/* ------------------------------------------------------------ events */
$('#search').oninput = renderList;
document.querySelectorAll('.filters .chip').forEach((b) => {
  b.onclick = () => {
    A.filter = b.dataset.f;
    document.querySelectorAll('.filters .chip').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
    renderList();
  };
});
$('#back').onclick = () => { document.querySelector('.admin').classList.remove('open'); A.sel = null; renderList(); };
$('#reply').onsubmit = async (e) => {
  e.preventDefault();
  const t = $('#reply-text').value.trim();
  if (!t || !A.sel) return;
  $('#reply-text').value = '';
  try {
    await api('POST', `/admin/api/requests/${A.sel}/messages`, { text: t });
    await loadConv(true);
    loadList();
  } catch { $('#reply-text').value = t; toast('Жіберілмеді. Қайта жіберіп көріңіз'); }
};
$('#reply-text').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('#reply').requestSubmit(); }
});
$('#ai-toggle').onclick = async () => {
  const on = $('#ai-toggle').getAttribute('aria-pressed') !== 'true';
  await api('POST', `/admin/api/requests/${A.sel}/ai`, { enabled: on });
  toast(on ? 'ЖИ қайта жауап береді' : 'ЖИ тоқтатылды. Енді жауапты өзіңіз жазасыз');
  loadConv();
};
$('#sound').onclick = () => {
  A.sound = !A.sound;
  $('#sound').setAttribute('aria-pressed', String(A.sound));
  $('#sound').innerHTML = A.sound ? `${icon('bell')}<span class="lbl">Дыбыс қосулы</span>` : `${icon('bell-off')}<span class="lbl">Дыбыс өшірулі</span>`;
};
$('#logout').onclick = async () => { await api('POST', '/admin/api/logout'); location.href = '/admin/login.html'; };
/* Phone buttons: mute the microphone; Speaker makes the client louder. */
function setMuted(on) {
  A.muted = on;
  if (A.mic) A.mic.getAudioTracks().forEach((t) => (t.enabled = !on));
  $('#incall-mute').setAttribute('aria-pressed', String(on));
}
function setLoud(on) {
  const el = $('#a-remote');
  if (A.loud) { try { A.loud.src.disconnect(); A.loud.gain.disconnect(); } catch { /* gone */ } A.loud = null; }
  el.muted = false;
  A.loudWanted = on;
  $('#incall-speaker').setAttribute('aria-pressed', String(on));
  if (!on || !el.srcObject) return;
  try {
    ctx = ctx || new (window.AudioContext || window.webkitAudioContext)();
    ctx.resume();
    const src = ctx.createMediaStreamSource(el.srcObject);
    const gain = ctx.createGain();
    gain.gain.value = 3;
    src.connect(gain).connect(ctx.destination);
    el.muted = true;
    A.loud = { src, gain };
  } catch { $('#incall-speaker').setAttribute('aria-pressed', 'false'); }
}
$('#incall-mute').onclick = () => setMuted(!A.muted);
$('#incall-speaker').onclick = () => setLoud(!A.loudWanted);
$('#incall-end').onclick = () => finishCall('Қоңырау аяқталды');

/* The AI's spending cap: spent so far, and until when it may answer. */
async function loadBudget() {
  try {
    const b = await api('GET', '/admin/api/ai-budget');
    const el = $('#ai-budget');
    const until = new Date(b.end * 1000);
    const date = `${until.getDate()} ${MONTHS[until.getMonth()]}`;
    const money = `$${b.spent.toFixed(2)} / $${b.budget.toFixed(0)}`;
    const stopped = { spent: 'ЖИ тоқтады: шек бітті', expired: 'ЖИ тоқтады: мерзімі бітті', not_started: 'ЖИ әлі басталмаған' }[b.reason];
    el.textContent = stopped ? `${stopped} · ${money}` : `ЖИ: ${money} · ${date} дейін`;
    el.classList.toggle('stopped', !!stopped);
    el.hidden = false;
  } catch { /* the list still works without it */ }
}
loadBudget();
setInterval(loadBudget, 60000);

loadList();
loadCalls();
setInterval(loadList, 3000);
setInterval(() => loadConv(false), 2000);
setInterval(loadCalls, 2000);
