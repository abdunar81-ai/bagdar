'use strict';
/* Camera + chat client. The AI answers first; an admin can join any time. */

const $ = (s) => document.querySelector(s);
const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* private mode */ } },
  del(k) { try { localStorage.removeItem(k); } catch { /* ignore */ } },
};

function makeClientId() {
  let id = store.get('cc_client');
  if (!id || !/^[A-Za-z0-9_-]{16,64}$/.test(id)) {
    const a = new Uint8Array(18);
    crypto.getRandomValues(a);
    id = Array.from(a, (b) => b.toString(16).padStart(2, '0')).join('');
    store.set('cc_client', id);
  }
  return id;
}
const CID = makeClientId();

async function api(method, url, body) {
  const r = await fetch(url, {
    method,
    headers: { 'content-type': 'application/json', 'x-client': CID },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!r.ok) { const e = new Error('HTTP ' + r.status); e.status = r.status; throw e; }
  return r.json();
}

const S = {
  reqId: Number(store.get('cc_req')) || null,
  lastId: 0,
  stream: null,
  facing: 'environment',
  attachment: null,
  voice: store.get('cc_voice') === '1',
  sending: 0,
  waitingReply: false,
  aiEnabled: true,
  lastSpoken: '',
  outbox: [],
};

/* ---------------------------------------------------------------- helpers */
const icon = (name, cls = '') => `<svg class="i ${cls}" aria-hidden="true"><use href="/icons.svg#${name}"/></svg>`;
const fmtTime = (ts) => new Date(ts * 1000).toLocaleTimeString('kk-KZ', { hour: '2-digit', minute: '2-digit' });
const MONTHS = ['қаң', 'ақп', 'нау', 'сәу', 'мам', 'мау', 'шіл', 'там', 'қыр', 'қаз', 'қар', 'жел'];
const fmtDate = (ts) => {
  const d = new Date(ts * 1000);
  return `${d.getDate()} ${MONTHS[d.getMonth()]}, ${fmtTime(ts)}`;
};

let toastTimer;
function toast(text) {
  const t = $('#toast');
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 2600);
}
function announce(text) { $('#sr-live').textContent = ''; setTimeout(() => { $('#sr-live').textContent = text; }, 50); }

let audioCtx;
function beep(freq = 660, ms = 120, times = 1) {
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    for (let i = 0; i < times; i++) {
      const o = audioCtx.createOscillator();
      const g = audioCtx.createGain();
      const t0 = audioCtx.currentTime + i * (ms / 1000 + 0.08);
      o.frequency.value = freq;
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.exponentialRampToValueAtTime(0.15, t0 + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + ms / 1000);
      o.connect(g).connect(audioCtx.destination);
      o.start(t0);
      o.stop(t0 + ms / 1000 + 0.02);
    }
  } catch { /* no audio */ }
}
function buzz(p) { try { navigator.vibrate && navigator.vibrate(p); } catch { /* ignore */ } }

/* ---------------------------------------------------------------- speech */
function pickVoice(lang) {
  const voices = (window.speechSynthesis && speechSynthesis.getVoices()) || [];
  return voices.find((v) => v.lang.toLowerCase().startsWith(lang)) || null;
}
/* The phone's own reader has no Kazakh on most phones and reads it in Russian, so answers are read
   by the server's Kazakh voice (Piper, ISSAI «Raya»). The phone's reader is only the fallback. */
function phoneSpeak(text, finish) {
  if (!window.speechSynthesis) { setTimeout(finish, 300); return; }
  speechSynthesis.cancel();
  const kazakh = /[әғқңөұүһі]/i.test(text);
  const u = new SpeechSynthesisUtterance(text);
  const v = (kazakh && pickVoice('kk')) || pickVoice('ru');
  if (v) { u.voice = v; u.lang = v.lang; } else { u.lang = kazakh ? 'kk-KZ' : 'ru-RU'; }
  u.rate = 0.95;
  u.onend = finish;
  u.onerror = finish;
  speechSynthesis.speak(u);
}
const Voice = { audio: new Audio(), seq: 0, clips: new Map(), off: false };
Voice.audio.preload = 'auto';
// iPhones only let sound play later if the same player was started by a tap once: unlock it on the first tap
const SILENCE = 'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQAAAAA=';
document.addEventListener('pointerdown', function unlock() {
  document.removeEventListener('pointerdown', unlock, true);
  if (Voice.audio.src) return;
  Voice.audio.src = SILENCE;
  Voice.audio.play().catch(() => {});
}, true);
async function voiceClip(text) {
  if (Voice.clips.has(text)) return Voice.clips.get(text);
  const r = await fetch('/api/tts', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-client': CID },
    body: JSON.stringify({ text }),
  });
  if (!r.ok) throw new Error('tts ' + r.status);
  const url = URL.createObjectURL(await r.blob());
  Voice.clips.set(text, url);
  if (Voice.clips.size > 40) { const [k, u] = Voice.clips.entries().next().value; URL.revokeObjectURL(u); Voice.clips.delete(k); }
  return url;
}
function stopSpeech() {
  Voice.seq += 1;
  Voice.audio.pause();
  if (window.speechSynthesis) speechSynthesis.cancel();
}
function speak(text, remember = true, onend = null) {
  if (!text) { if (onend) setTimeout(onend, 300); return; }
  stopSpeech();
  const my = Voice.seq;
  let done = false;
  const finish = () => { if (!done) { done = true; if (onend) onend(); } };
  if (onend) setTimeout(finish, 8000 + text.length * 150); // never wait forever for the end
  if (remember) S.lastSpoken = text; // «Қайталау» repeats answers, not what the screen reader read
  const fallback = () => { if (my === Voice.seq) phoneSpeak(text, finish); };
  if (Voice.off) { fallback(); return; }
  voiceClip(text).then((url) => {
    if (my !== Voice.seq) return; // something newer is being read
    const a = Voice.audio;
    a.onended = finish;
    a.onerror = () => { if (my === Voice.seq) { Voice.off = true; fallback(); } };
    a.src = url;
    return a.play();
  }).catch(() => fallback());
}
if (window.speechSynthesis) speechSynthesis.onvoiceschanged = () => {};

/* ---------------------------------------------------------------- camera */
function showCamOff(text) {
  $('#cam-off-text').textContent = text || 'Камера өшірулі';
  $('#cam-off').hidden = false;
}
/* Taken from NurEdu's camera: the sensor's own picture, uncropped and unscaled
   (sharper photos), and a new <video> for every stream, because iOS keeps a reused
   one at its first stream's size and the picture shrank after a flip. */
const camConstraints = () => ({ facingMode: S.facing, width: { ideal: 1920 }, resizeMode: 'none' });
function showStream(stream) {
  for (const id of ['#video-bg', '#video']) { // the picture, and its blurred copy that fills the bands around it
    const old = $(id);
    if (!old) continue;
    const v = old.cloneNode(false);
    old.replaceWith(v);
    v.srcObject = stream;
    v.classList.toggle('mirror', S.facing === 'user'); // the front camera reads like a mirror
    v.play().catch(() => {});
  }
  $('#cam-off').hidden = true;
}
function stopCamera() {
  if (S.stream) S.stream.getTracks().forEach((t) => t.stop());
  S.stream = null;
  for (const id of ['#video', '#video-bg']) { const v = $(id); if (v) v.srcObject = null; }
}
async function startCamera() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    showCamOff('Бұл браузерде камера жұмыс істемейді. Галереядан сурет таңдауға болады.');
    return false;
  }
  try {
    stopCamera();
    S.stream = await navigator.mediaDevices.getUserMedia({ video: camConstraints(), audio: false });
    showStream(S.stream);
    return true;
  } catch (e) {
    showCamOff(e && e.name === 'NotAllowedError'
      ? 'Камераға рұқсат жоқ. Адрес жолындағы құлып белгісінен рұқсат беріңіз.'
      : 'Камера табылмады. Галереядан сурет таңдауға болады.');
    return false;
  }
}

/* The camera stays open while the page is hidden: releasing it made the phone ask
   for permission again every time the visitor came back (iOS asks whenever a page
   opens the camera anew). The phone pauses it in the background by itself; on return
   the same stream plays again, and only a stream the phone has ended is reopened. */
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { Talk.stop(false); return; }
  if (!S.stream || $('#app').hidden) return;
  const live = S.stream.getVideoTracks().some((t) => t.readyState === 'live');
  if (live) showStream(S.stream);
  else startCamera();
});

function resizeToDataUrl(source, w, h) {
  const max = 1280;
  const k = Math.min(1, max / Math.max(w, h));
  const c = document.createElement('canvas');
  c.width = Math.round(w * k);
  c.height = Math.round(h * k);
  c.getContext('2d').drawImage(source, 0, 0, c.width, c.height);
  return c.toDataURL('image/jpeg', 0.82);
}
function capturePhoto() {
  const v = $('#video');
  if (!S.stream || !v.videoWidth) return null;
  $('.camera').classList.remove('flash');
  void $('.camera').offsetWidth;
  $('.camera').classList.add('flash');
  beep(1200, 60);
  return resizeToDataUrl(v, v.videoWidth, v.videoHeight);
}
function setAttachment(dataUrl) {
  S.attachment = dataUrl;
  $('#attach').hidden = !dataUrl;
  if (dataUrl) { $('#attach-img').src = dataUrl; $('#text').focus(); }
}
function loadFile(file) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => { resolve(resizeToDataUrl(img, img.naturalWidth, img.naturalHeight)); URL.revokeObjectURL(img.src); };
    img.onerror = reject;
    img.src = URL.createObjectURL(file);
  });
}

/* ---------------------------------------------------------------- voice recording (WAV, works with Gemini) */
const Rec = {
  active: false,
  async start() {
    this.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
    this.ctx = new (window.AudioContext || window.webkitAudioContext)();
    const src = this.ctx.createMediaStreamSource(this.stream);
    this.proc = this.ctx.createScriptProcessor(4096, 1, 1);
    this.chunks = [];
    this.proc.onaudioprocess = (e) => {
      const d = new Float32Array(e.inputBuffer.getChannelData(0));
      this.chunks.push(d);
      if (this.onLevel) {
        let sum = 0;
        for (let i = 0; i < d.length; i++) sum += d[i] * d[i];
        this.onLevel(Math.sqrt(sum / d.length));
      }
    };
    src.connect(this.proc);
    this.proc.connect(this.ctx.destination);
    this.rate = this.ctx.sampleRate;
    this.started = Date.now();
    this.active = true;
  },
  async stop() {
    this.onLevel = null;
    if (!this.active) return null;
    this.active = false;
    this.proc.disconnect();
    this.stream.getTracks().forEach((t) => t.stop());
    await this.ctx.close();
    const seconds = (Date.now() - this.started) / 1000;
    if (seconds < 0.8) return null;
    const len = this.chunks.reduce((n, c) => n + c.length, 0);
    const all = new Float32Array(len);
    let o = 0;
    for (const c of this.chunks) { all.set(c, o); o += c.length; }
    const wav = encodeWav(downsample(all, this.rate, 16000), 16000);
    return { dataUrl: await blobToDataUrl(wav), seconds };
  },
  cancel() {
    this.onLevel = null;
    if (!this.active) return;
    this.active = false;
    try { this.proc.disconnect(); this.stream.getTracks().forEach((t) => t.stop()); this.ctx.close(); } catch { /* ignore */ }
  },
};
function downsample(buf, from, to) {
  if (to >= from) return buf;
  const ratio = from / to;
  const out = new Float32Array(Math.floor(buf.length / ratio));
  for (let i = 0; i < out.length; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.min(buf.length, Math.floor((i + 1) * ratio));
    let sum = 0;
    for (let j = start; j < end; j++) sum += buf[j];
    out[i] = sum / Math.max(1, end - start);
  }
  return out;
}
function encodeWav(samples, rate) {
  const b = new ArrayBuffer(44 + samples.length * 2);
  const v = new DataView(b);
  const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); v.setUint32(4, 36 + samples.length * 2, true); w(8, 'WAVE');
  w(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  w(36, 'data'); v.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    v.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return new Blob([b], { type: 'audio/wav' });
}
function blobToDataUrl(blob) {
  return new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = rej; r.readAsDataURL(blob); });
}

let recTimer;
async function startRecording() {
  try {
    await Rec.start();
  } catch {
    toast('Микрофонға рұқсат жоқ. Адрес жолындағы құлып белгісінен рұқсат беріңіз.');
    if (S.voice) speak('Микрофонға рұқсат жоқ.');
    return false;
  }
  buzz(40);
  beep(880, 90);
  $('#mic').classList.add('recording');
  $('#v-talk').classList.add('recording');
  $('#v-talk-lbl').innerHTML = 'Тыңдап тұрмын…<br>Жіберу үшін басыңыз';
  $('#v-talk').setAttribute('aria-label', 'Жазып жатыр. Жіберу үшін қайта басыңыз');
  if (!S.voice) { $('#rec').hidden = false; $('#composer').hidden = true; }
  const tick = () => {
    const s = Math.floor((Date.now() - Rec.started) / 1000);
    $('#rec-time').textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
    if (s >= 120) finishRecording(true);
  };
  tick();
  recTimer = setInterval(tick, 500);
  return true;
}
function resetRecUi() {
  clearInterval(recTimer);
  $('#mic').classList.remove('recording');
  $('#v-talk').classList.remove('recording');
  $('#v-talk-lbl').innerHTML = 'Басып,<br>сөйлеңіз';
  $('#v-talk').setAttribute('aria-label', 'Сөйлеу үшін басыңыз');
  $('#rec').hidden = true;
  $('#composer').hidden = false;
}
async function finishRecording(sendIt) {
  if (!Rec.active) return;
  resetRecUi();
  if (!sendIt) { Rec.cancel(); return; }
  const r = await Rec.stop();
  beep(520, 90);
  buzz([30, 60, 30]);
  if (!r) { toast('Тым қысқа болды. Тағы бір рет көріңіз.'); if (S.voice) speak('Тым қысқа болды. Тағы бір рет басып, сөйлеңіз.'); return; }
  // a photo taken before recording goes out in the same message as the voice
  send({ voice: r.dataUrl, photo: S.attachment });
  setAttachment(null);
}

/* ---------------------------------------------------------------- hands-free conversation (voice mode)
   It listens; when the person stops talking (about 1.3 s of quiet after speech) the recording is sent
   as a voice message; the answer is read aloud; then it listens again. Each turn costs about as much
   as one voice message. It stops by itself after 20 s with nobody speaking. */
const Talk = {
  on: false,
  phase: '',
  timer: null,
  async start(intro) {
    if (this.on) return;
    this.on = true;
    talkUi();
    speak(intro || 'Қолсыз сөйлесу қосулы. Сөйлей беріңіз, тоқтаған кезде жіберемін. Жауапты оқығаннан кейін қайта тыңдаймын.', false, () => this.listen());
  },
  stop(say = true) {
    if (!this.on) return;
    this.on = false;
    clearTimeout(this.timer);
    if (Rec.active) { resetRecUi(); Rec.cancel(); }
    this.phase = '';
    talkUi();
    if (say) speak('Қолсыз сөйлесу тоқтатылды.', false);
  },
  async listen() {
    if (!this.on || !S.voice) return this.stop(false);
    if (Call.id) return this.stop(false);
    const ok = await startRecording();
    if (!ok) return this.stop(false);
    this.phase = 'listening';
    talkUi();
    // Voice activity: the first half second sets the room's noise level; speech is clearly louder.
    let floor = null, heard = false, loudAt = 0;
    const t0 = Date.now();
    Rec.onLevel = (rms) => {
      const now = Date.now();
      if (now - t0 < 500) { floor = floor === null ? rms : floor * 0.8 + rms * 0.2; return; }
      const loud = rms > Math.max(0.02, (floor || 0.01) * 3);
      if (loud) { heard = true; loudAt = now; }
      if (heard && now - loudAt > 1300) { Rec.onLevel = null; this.send(); }
      else if (!heard && now - t0 > 20000) { Rec.onLevel = null; this.stop(true); }
    };
  },
  async send() {
    this.phase = 'waiting';
    talkUi();
    await finishRecording(true);
    talkUi(); // finishing reset the big button's words
    // No answer in 30 s: listen again rather than wait forever.
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.on && this.phase === 'waiting' && this.listen(), 30000);
  },
  answered(text) {
    clearTimeout(this.timer);
    this.phase = 'speaking';
    talkUi();
    speak(text, true, () => { if (this.on) setTimeout(() => this.listen(), 250); });
  },
};
// The one «Сөйлесу» button stands for both ways of talking (live, or hands-free when live cannot start).
function talkButtonUi() {
  const b = $('#v-live');
  if (!b) return;
  const on = Talk.on || (typeof Live !== 'undefined' && Live.on);
  b.setAttribute('aria-pressed', String(on));
  $('#v-live-lbl').textContent = on ? 'Сөйлесуді аяқтау' : 'Сөйлесу';
}
function talkUi() {
  const b = $('#v-chat');
  b.setAttribute('aria-pressed', String(Talk.on));
  $('#v-chat-lbl').textContent = Talk.on ? 'Сөйлесуді тоқтату' : 'Қолсыз сөйлесу';
  talkButtonUi();
  const talk = $('#v-talk');
  talk.classList.toggle('waiting', Talk.on && Talk.phase === 'waiting');
  talk.classList.toggle('speaking', Talk.on && Talk.phase === 'speaking');
  if (Talk.on && Talk.phase === 'waiting') $('#v-talk-lbl').innerHTML = 'Жауап<br>күтілуде…';
  if (Talk.on && Talk.phase === 'speaking') $('#v-talk-lbl').innerHTML = 'Жауапты<br>оқып жатырмын';
  if (Talk.on && Talk.phase === 'listening') $('#v-talk-lbl').innerHTML = 'Тыңдап тұрмын…<br>Сөйлей беріңіз';
}

/* ---------------------------------------------------------------- messages */
const GREETING = 'Сәлеметсіз бе! Не болғанын жазыңыз, суретке түсіріңіз немесе микрофонды басып айтыңыз. ИИ көмекші бірден жауап береді, қажет болса адам қосылады. Бір жерге бару керек болса, мысалы «ең жақын дәріхана қайда?» деп жазыңыз.';

function clearMessages() {
  $('#messages').innerHTML = '';
  S.lastId = 0;
  addBubble({ who: 'ai', text: GREETING, local: true });
}

/* A call in the history: '<outcome> [seconds]' from the server. */
function callLine(text) {
  const [outcome, secs] = String(text || '').split(' ');
  const n = Number(secs) || 0;
  if (outcome === 'answered') return { icon: 'phone', text: `Қоңырау · ${Math.floor(n / 60)}:${String(n % 60).padStart(2, '0')}` };
  if (outcome === 'missed') return { icon: 'phone-missed', text: 'Қоңырауға ешкім жауап бермеді' };
  if (outcome === 'declined') return { icon: 'phone-missed', text: 'Әкімші бос емес еді' };
  return { icon: 'phone-off', text: 'Қоңырау тоқтатылды' };
}

function addBubble(m) {
  const box = $('#messages');
  if (m.id && box.querySelector(`[data-mid="${m.id}"]`)) return null;
  if (m.who === 'call') {
    const c = callLine(m.text);
    const el = document.createElement('div');
    el.className = 'msg call';
    el.dataset.mid = m.id;
    el.innerHTML = `<span class="call-line">${icon(c.icon)}<span></span><time>${m.ts ? fmtTime(m.ts) : ''}</time></span>`;
    el.querySelector('.call-line span').textContent = c.text;
    box.append(el);
    box.scrollTop = box.scrollHeight;
    return el;
  }
  const mine = m.who === 'client';
  const el = document.createElement('div');
  el.className = `msg ${mine ? 'me' : 'them'} ${m.who === 'admin' ? 'admin' : ''}`;
  if (m.id) el.dataset.mid = m.id;
  if (!mine) {
    const who = document.createElement('div');
    who.className = 'who';
    who.innerHTML = m.who === 'admin' ? `${icon('admin')}Әкімші` : `${icon('ai')}ИИ көмекші`;
    el.append(who);
  }
  const b = document.createElement('div');
  b.className = 'bubble';
  if (m.photo) {
    const img = document.createElement('img');
    img.src = m.photo.startsWith('data:') ? m.photo : '/media/' + m.photo;
    img.alt = 'Жіберілген сурет';
    img.onclick = () => window.viewImage(img.src, img.alt);
    b.append(img);
  }
  if (m.voice) {
    const a = document.createElement('audio');
    a.controls = true;
    a.preload = 'none';
    a.src = m.voice.startsWith('data:') ? m.voice : '/media/' + m.voice;
    a.setAttribute('aria-label', 'Дауыстық хабарлама');
    b.append(a);
  }
  if (m.text) b.append(document.createTextNode(m.text));
  // pictures of the place first, then the words, then the buttons
  let pics = null;
  if (m.photos && !mine) {
    try { pics = typeof m.photos === 'string' ? JSON.parse(m.photos) : m.photos; } catch { /* ignore */ }
    if (Array.isArray(pics)) pics = { items: pics.map((u) => ({ url: u })) }; // how older messages kept them
  }
  const card = pics && pics.place;
  if (card) { // the place card shows the place's own picture: no separate strip or street frame
    el.append(b);
    placeCard(el, m, card, pics);
    b.dataset.done = '1';
  }
  if (!card && pics && pics.items && pics.items.length) {
    const strip = document.createElement('div');
    strip.className = 'place-photos';
    pics.items.forEach((x, i) => {
      const own = x.url.startsWith('/api/');
      const im = document.createElement('img');
      im.src = own ? x.url + '&w=500' : x.url;
      im.referrerPolicy = 'no-referrer';
      im.alt = `Орынның суреті ${i + 1}${x.credit ? '. ' + x.credit : ''}`;
      im.onerror = () => im.remove();
      im.onclick = () => window.viewImage(own ? x.url + '&w=1400' : (x.full || x.url), im.alt);
      if (x.name) { // a tour of sights names each one
        const fig = document.createElement('figure');
        fig.append(im);
        const c = document.createElement('figcaption'); c.textContent = x.name; fig.append(c);
        strip.append(fig);
      } else strip.append(im);
    });
    el.append(strip);
    const credits = [...new Set(pics.items.map((x) => x.credit).filter(Boolean))];
    if (credits.length) {
      const cr = document.createElement('div');
      cr.className = 'photo-credit';
      cr.textContent = credits.join(' · ');
      el.append(cr);
    }
  }
  if (!card && pics && pics.street && STREET_URL.test(pics.street.url)) {
    const f = document.createElement('iframe'); // the building as seen from the street
    f.className = 'place-street';
    f.src = pics.street.url;
    f.title = pics.street.title || '';
    f.allowFullscreen = true;
    f.referrerPolicy = 'no-referrer-when-downgrade';
    const cr = document.createElement('div');
    cr.className = 'photo-credit';
    cr.textContent = pics.street.title || '';
    el.append(f, cr);
  }
  if (!b.dataset.done) el.append(b);
  const sos = !mine && m.who !== 'call' ? sosButtons(m.text, pics && pics.sos) : null;
  if (sos) el.append(sos);
  if (m.nav && !mine) {
    const ru = /[а-я]/i.test(m.text || '') && !/[әғқңөұүһі]/i.test(m.text || '');
    const nb = document.createElement('button');
    nb.className = 'nav-btn';
    nb.innerHTML = `${icon('route')}<span>${ru ? 'Показать дорогу' : 'Жол көрсету'}</span>${icon('next')}`;
    nb.onclick = () => window.openNav && window.openNav(m.nav);
    el.append(nb);
  }
  const meta = document.createElement('div');
  meta.className = 'meta';
  meta.textContent = m.ts ? fmtTime(m.ts) : '';
  el.append(meta);
  box.append(el);
  box.scrollTop = box.scrollHeight;
  return el;
}

/* ---------------------------------------------------------------- place card
   Like a search answer: the AI's line, then the place (its picture, name, address, phone, hours,
   website), the AI's follow-up question, and a small map; tapping the map opens the full map with
   the way there. The facts come from the map data on the server, never from the AI. */
const STREET_URL = /^https:\/\/www\.google\.com\/maps(\/embed\?pb=|\?q=[\d.,-]+&t=k&)/;
const escH = (x) => String(x || '').replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));
const isRu = (t) => /[а-я]/i.test(t || '') && !/[әғқңөұүһі]/i.test(t || '');
function walkText(d, ru) {
  if (d == null) return '';
  const far = d >= 1000 ? (d / 1000).toFixed(1).replace('.', ',') + ' км' : Math.max(10, Math.round(d / 10) * 10) + ' м';
  const min = Math.max(1, Math.round(d / 1.25 / 60));
  return d > 5000 ? far : `${far}, ${ru ? 'пешком' : 'жаяу'} ${min} ${ru ? 'мин' : 'мин'}`;
}
function placeCard(el, m, c, pics) {
  const ru = isRu(m.text);
  const L1 = ru ? { addr: 'Адрес', phone: 'Телефон', hours: 'Часы работы', web: 'Официальный сайт', far: 'Расстояние', map: 'Открыть на карте' }
    : { addr: 'Мекенжайы', phone: 'Телефон', hours: 'Жұмыс уақыты', web: 'Ресми сайты', far: 'Қашықтығы', map: 'Картада ашу' };
  const name = ru ? c.name_ru : c.name;
  const kind = [ru ? c.kind_ru : c.kind_kk, ru ? c.city_ru : c.city_kk].filter(Boolean).join(' · ');
  const hours = ru ? c.hours_ru : c.hours_kk;
  const box = document.createElement('div');
  box.className = 'place-card';
  const ph = document.createElement('div');
  ph.className = 'pc-photo';
  const first = pics.items && pics.items[0];
  if (first) {
    const own = first.url.startsWith('/api/');
    const im = document.createElement('img');
    im.src = own ? first.url + '&w=500' : first.url;
    im.referrerPolicy = 'no-referrer';
    im.alt = `${name}${first.credit ? '. ' + first.credit : ''}`;
    im.onerror = () => { im.remove(); ph.innerHTML = icon('building'); };
    im.onclick = () => window.viewImage(own ? first.url + '&w=1400' : (first.full || first.url), im.alt);
    ph.append(im);
  } else if (pics.street && STREET_URL.test(pics.street.url)) {
    const f = document.createElement('iframe'); // the building as seen from the street
    f.src = pics.street.url;
    f.title = pics.street.title || name;
    f.loading = 'lazy';
    f.referrerPolicy = 'no-referrer-when-downgrade';
    ph.append(f);
  } else {
    ph.classList.add('none');
    ph.innerHTML = icon('building');
  }
  const info = document.createElement('div');
  info.className = 'pc-info';
  const rows = [];
  if (c.address) rows.push(`<li><b>${L1.addr}:</b> ${escH(c.address)}</li>`);
  if (c.phone) rows.push(`<li><b>${L1.phone}:</b> <a href="tel:${escH(c.phone.replace(/[^+\d]/g, ''))}">${escH(c.phone)}</a></li>`);
  if (hours) rows.push(`<li><b>${L1.hours}:</b> ${escH(hours)}</li>`);
  if (c.dist != null) rows.push(`<li><b>${L1.far}:</b> ${escH(walkText(c.dist, ru))}</li>`);
  if (/^https?:\/\//.test(c.web || '')) rows.push(`<li><a href="${escH(c.web)}" target="_blank" rel="noopener noreferrer">${L1.web}</a></li>`);
  info.innerHTML = `<div class="pc-name">${escH(name)}</div>${kind ? `<div class="pc-kind">${escH(kind)}</div>` : ''}<ul>${rows.join('')}</ul>`;
  box.append(ph, info);
  el.append(box);
  if (pics.items && pics.items.length && pics.items.some((x) => x.credit)) {
    const cr = document.createElement('div');
    cr.className = 'photo-credit';
    cr.textContent = [...new Set(pics.items.map((x) => x.credit).filter(Boolean))].join(' · ');
    el.append(cr);
  }
  if (c.after) {
    const a = document.createElement('div');
    a.className = 'bubble pc-after';
    a.textContent = c.after;
    el.append(a);
  }
  // the small map: tapping it opens the full map, with the way to this place
  const mapBox = document.createElement('button');
  mapBox.type = 'button';
  mapBox.className = 'pc-map';
  mapBox.setAttribute('aria-label', `${L1.map}: ${name}`);
  mapBox.innerHTML = `<div class="pc-map-tiles"></div><span class="pc-map-hint">${icon('route')}${L1.map}</span><span class="pc-map-osm">© OpenStreetMap</span>`;
  mapBox.onclick = () => window.openNav && window.openNav(name, {
    name: c.name, name_ru: c.name_ru, lat: c.lat, lon: c.lon, address: c.address, phone: c.phone,
    hours: ru ? c.hours_ru : c.hours_kk, levels: c.levels, cat_kk: c.kind_kk, cat_ru: c.kind_ru,
  }, ru ? 'ru' : 'kk');
  el.append(mapBox);
  // drawn when it is on screen: a map made while the chat is closed has no size and stays blank
  if ('IntersectionObserver' in window) {
    const seen = new IntersectionObserver((es) => { if (es.some((e) => e.isIntersecting)) miniMap(mapBox.firstElementChild, c); });
    seen.observe(mapBox);
  } else requestAnimationFrame(() => miniMap(mapBox.firstElementChild, c));
}
function miniMap(div, c) {
  if (!window.loadLeaflet) return;
  window.loadLeaflet().then(() => {
    if (div._map) return div._map.invalidateSize();
    if (!div.isConnected || !div.offsetWidth) return;
    const map = L.map(div, { zoomControl: false, attributionControl: false, dragging: false, touchZoom: false, doubleClickZoom: false,
      scrollWheelZoom: false, boxZoom: false, keyboard: false, tap: false }).setView([c.lat, c.lon], 16);
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19 }).addTo(map);
    L.marker([c.lat, c.lon], { interactive: false, keyboard: false, icon: L.divIcon({ className: '', html: `<div class="map-pin">${icon('pin')}</div>`, iconSize: [36, 44], iconAnchor: [18, 42] }) }).addTo(map);
    div._map = map;
  }).catch(() => { div.parentElement.classList.add('nomap'); });
}
// What voice mode reads for an answer with a place card: the line, the place, then the question.
function spokenText(m) {
  let pics = null;
  try { pics = typeof m.photos === 'string' ? JSON.parse(m.photos) : m.photos; } catch { /* none */ }
  const c = pics && pics.place;
  if (!c) return m.text || '';
  const ru = isRu(m.text);
  const parts = [m.text || '', ru ? c.name_ru : c.name];
  if (c.address) parts.push(`${ru ? 'Адрес' : 'Мекенжайы'}: ${c.address}`);
  const h = ru ? c.hours_ru : c.hours_kk;
  if (h) parts.push(`${ru ? 'Часы работы' : 'Жұмыс уақыты'}: ${h}`);
  if (c.dist != null) parts.push(walkText(c.dist, ru));
  if (c.after) parts.push(c.after);
  return parts.filter(Boolean).map((x) => { x = x.trim(); return /[.?!]$/.test(x) ? x : x + '.'; }).join(' ');
}
// The location the phone already knows (from the map, or allowed before): sent with a message.
function hereNow() { return S.here && Date.now() - S.here.t < 15 * 60000 ? S.here.at : undefined; }
if (navigator.permissions && navigator.geolocation) {
  navigator.permissions.query({ name: 'geolocation' }).then((p) => {
    if (p.state !== 'granted') return; // never ask here: only the map asks for the location
    navigator.geolocation.getCurrentPosition((pos) => { S.here = { at: [pos.coords.latitude, pos.coords.longitude], t: Date.now() }; },
      () => {}, { maximumAge: 600000, timeout: 10000 });
  }).catch(() => {});
}

function setTyping(show, text) {
  $('#typing').hidden = !show;
  if (text) $('#typing-text').textContent = text;
}

function setVoiceText(text) {
  $('#v-last').textContent = text;
}

/* ---------------------------------------------------------------- sending */
async function send({ text, photo, voice }) {
  text = (text || '').trim();
  if (!text && !photo && !voice) return;
  const el = addBubble({ who: 'client', text, photo, voice });
  el.classList.add('pending');
  el.querySelector('.meta').textContent = 'Жіберіліп жатыр…';
  const item = { body: { text, photo, voice, voice_mode: S.voice, at: hereNow() }, el };
  await deliver(item);
}

async function deliver(item) {
  S.sending++;
  try {
    let res;
    if (!S.reqId) {
      res = await api('POST', '/api/requests', item.body);
      S.reqId = res.id;
      store.set('cc_req', String(res.id));
    } else {
      try {
        res = await api('POST', `/api/requests/${S.reqId}/messages`, item.body);
      } catch (e) {
        if (e.status !== 404) throw e;
        res = await api('POST', '/api/requests', item.body);
        S.reqId = res.id;
        store.set('cc_req', String(res.id));
      }
    }
    item.el.dataset.mid = res.message_id;
    item.el.classList.remove('pending', 'failed');
    item.el.querySelector('.meta').innerHTML = `${icon('check')}Жіберілді`;
    S.outbox = S.outbox.filter((x) => x !== item);
    if (!S.outbox.length) $('#note').hidden = true;
    S.waitingReply = true;
    if (S.aiEnabled) setTyping(true, 'ИИ жазып жатыр…');
    if (S.voice) { setVoiceText('Жіберілді. Жауап дайындалып жатыр…'); announce('Жіберілді'); }
  } catch {
    item.el.classList.add('failed');
    item.el.querySelector('.meta').textContent = 'Жіберілмеді, қайта жібереміз…';
    if (!S.outbox.includes(item)) S.outbox.push(item);
    $('#note').innerHTML = icon('offline') + 'Интернет жоқ сияқты. Хабарламаңыз сақталды, байланыс болғанда өзі жіберіледі.';
    $('#note').hidden = false;
    if (S.voice) speak('Интернет жоқ сияқты. Хабарламаңыз сақталды, қайта жібереміз.');
  } finally {
    S.sending--;
  }
  poll();
}
setInterval(() => {
  if (S.outbox.length && !S.sending) deliver(S.outbox[0]);
}, 5000);

/* ---------------------------------------------------------------- polling */
let polling = false;
async function poll() {
  if (!S.reqId || polling || S.sending) return;
  polling = true;
  try {
    const d = await api('GET', `/api/requests/${S.reqId}?after=${S.lastId}`);
    S.aiEnabled = !!d.request.ai_enabled;
    let replied = null;
    const opened = S.lastId === 0; // the first look at this request: what is already there is not new
    for (const m of d.messages) {
      S.lastId = Math.max(S.lastId, m.id);
      if (addBubble(m) && m.who !== 'client' && m.who !== 'call') replied = m;
    }
    if (replied) {
      S.waitingReply = false;
      beep(740, 110, 2);
      buzz(60);
      // a live conversation that just ended was already heard: its saved lines are not read again
      if (S.voice && !(typeof Live !== 'undefined' && Date.now() - (Live.endedAt || 0) < 8000)) {
        const words = spokenText(replied);
        setVoiceText(words);
        // The way was asked for: no button to press here; it opens by itself after the answer and is read aloud.
        const sosN = !opened && (() => { try { return JSON.parse(replied.photos || '{}').sos; } catch { return null; } })();
        const navQ = replied.nav && !opened && window.openNav && !(window.navIsOpen && window.navIsOpen()) ? replied.nav : null;
        if (sosN) { // «жедел жәрдем шақыр»: the answer, then the SOS window on that number
          if (Talk.on) Talk.stop(false);
          speak(words, true, () => { if (S.voice) openSos(sosN); });
        } else if (navQ) {
          if (Talk.on) Talk.stop(false);
          speak(words, true, () => { if (S.voice && !window.navIsOpen()) window.openNav(navQ); });
        } else if (Talk.on) Talk.answered(words);
        else speak(words);
      }
    }
    const last = d.messages.length ? d.messages[d.messages.length - 1] : null;
    if (last) S.waitingReply = last.who === 'client';
    if (d.request.ai_busy) setTyping(true, 'ИИ жазып жатыр…');
    else if (S.waitingReply && !S.aiEnabled) setTyping(true, 'Әкімші жақын арада жауап береді…');
    else if (S.waitingReply) setTyping(true, 'ИИ жазып жатыр…');
    else setTyping(false);
  } catch (e) {
    if (e.status === 404) { S.reqId = null; store.del('cc_req'); clearMessages(); }
  } finally {
    polling = false;
  }
}
setInterval(poll, 2000);

async function openRequest(id) {
  S.reqId = id;
  if (id) store.set('cc_req', String(id)); else store.del('cc_req');
  clearMessages();
  setTyping(false);
  S.waitingReply = false;
  await poll();
}

/* ---------------------------------------------------------------- history drawer */
const STATUS_ICON = { new: 'clock', ai_answered: 'ai', admin_answered: 'check-circle' };
const STATUS = {
  new: 'Жауап күтілуде',
  ai_answered: 'ИИ жауап берді',
  admin_answered: 'Әкімші жауап берді',
};
async function openDrawer() {
  $('#drawer').hidden = false;
  $('#drawer-bg').hidden = false;
  const list = $('#req-list');
  list.innerHTML = '<li class="empty">Жүктеліп жатыр…</li>';
  $('#drawer-x').focus();
  try {
    const d = await api('GET', '/api/requests');
    list.innerHTML = '';
    if (!d.requests.length) {
      list.innerHTML = '<li class="empty">Әзірге өтініш жоқ. Бірінші хабарламаңызды жіберіңіз.</li>';
      if (S.voice) speak('Әзірге өтініш жоқ.');
      return;
    }
    for (const r of d.requests) {
      const li = document.createElement('li');
      const b = document.createElement('button');
      if (r.id === S.reqId) b.className = 'current';
      const preview = r.first_text || (r.kind === 'voice' ? 'Дауыстық хабарлама' : r.kind === 'photo' ? 'Сурет' : r.kind === 'call' ? callLine(r.last && r.last.text).text : '');
      b.innerHTML = `<span class="req-top"><span>Өтініш №${r.id}</span><span class="req-date">${fmtDate(r.created)}</span></span>
        <span class="req-text"></span><span class="badge ${r.status}">${icon(STATUS_ICON[r.status] || 'clock')}${STATUS[r.status] || r.status}</span>`;
      b.querySelector('.req-text').textContent = preview;
      b.setAttribute('aria-label', `Өтініш нөмір ${r.id}. ${STATUS[r.status] || ''}. ${preview}`);
      b.onclick = () => { closeDrawer(); openRequest(r.id); if (S.voice) speak(`Өтініш нөмір ${r.id} ашылды.`); };
      li.append(b);
      list.append(li);
    }
    if (S.voice) speak(`${d.requests.length} өтініш бар. ${d.requests.slice(0, 3).map((r) => `Нөмір ${r.id}: ${(STATUS[r.status] || '')}`).join('. ')}`);
  } catch {
    list.innerHTML = '<li class="empty">Жүктелмеді. Интернетті тексеріп, қайта ашыңыз.</li>';
  }
}
function closeDrawer() { $('#drawer').hidden = true; $('#drawer-bg').hidden = true; $('#history-btn').focus(); }

/* ---------------------------------------------------------------- voice mode */
function setVoiceMode(on, intro) {
  if (!on) Talk.stop(false);
  S.voice = on;
  store.set('cc_voice', on ? '1' : '0');
  document.body.classList.toggle('voice', on);
  $('#voice-panel').hidden = !on;
  $('#mode-btn').setAttribute('aria-pressed', String(on));
  $('#mode-lbl').textContent = on ? 'Мәтін' : 'Дауыс';
  $('#mode-btn').setAttribute('aria-label', on ? 'Қалыпты режимге оралу' : 'Дауыстық режим');
  if (on && intro) {
    const t = 'Дауыстық режим қосулы. Экранды бір рет түртсеңіз, не екенін оқимын. Екі рет түртсеңіз, басылады. '
      + 'Оңға не солға сырғытсаңыз, келесі батырмаға өтемін. Сөйлеу үшін ортадағы үлкен батырманы екі рет түртіңіз, '
      + 'біткен соң тағы екі рет түртіңіз, хабарлама жіберіледі. Жауапты дауыстап оқимын.';
    setVoiceText(t);
    speak(t);
    $('#v-talk').focus();
  } else if (!on) {
    stopSpeech();
  }
}

/* ---------------------------------------------------------------- call (WebRTC) */
const Call = { pc: null, id: null, timer: null, ring: null, started: 0, mic: null, muted: false, loud: null };

/* Phone buttons. Mute switches the microphone off. Speaker makes the other side louder
   (a browser cannot choose between the ear speaker and the loudspeaker, so it raises the
   volume instead). The keypad plays the key tones and shows the keys to the admin. */
function setMuted(on) {
  Call.muted = on;
  if (Call.mic) Call.mic.getAudioTracks().forEach((t) => (t.enabled = !on));
  $('#call-mute').setAttribute('aria-pressed', String(on));
}
function setLoud(on) {
  const el = $('#remote');
  if (Call.loud) { try { Call.loud.src.disconnect(); Call.loud.gain.disconnect(); } catch { /* gone */ } Call.loud = null; }
  el.muted = false;
  $('#call-speaker').setAttribute('aria-pressed', String(on));
  if (!on || !el.srcObject) { $('#call-speaker').dataset.want = on ? '1' : ''; return; }
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    audioCtx.resume();
    const src = audioCtx.createMediaStreamSource(el.srcObject);
    const gain = audioCtx.createGain();
    gain.gain.value = 3;
    src.connect(gain).connect(audioCtx.destination);
    el.muted = true; // the louder copy plays instead
    Call.loud = { src, gain };
    $('#call-speaker').dataset.want = '1';
  } catch { $('#call-speaker').setAttribute('aria-pressed', 'false'); }
}
const DTMF = { 1: [697, 1209], 2: [697, 1336], 3: [697, 1477], 4: [770, 1209], 5: [770, 1336], 6: [770, 1477],
  7: [852, 1209], 8: [852, 1336], 9: [852, 1477], '*': [941, 1209], 0: [941, 1336], '#': [941, 1477] };
function keyTone(k) {
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    const t0 = audioCtx.currentTime;
    const g = audioCtx.createGain();
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(0.12, t0 + 0.01);
    g.gain.setValueAtTime(0.12, t0 + 0.14);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.18);
    g.connect(audioCtx.destination);
    for (const f of DTMF[k]) { const o = audioCtx.createOscillator(); o.frequency.value = f; o.connect(g); o.start(t0); o.stop(t0 + 0.2); }
  } catch { /* no sound */ }
}
function pressKey(k) {
  keyTone(k);
  buzz(15);
  const d = $('#call-digits');
  d.textContent = (d.textContent + k).slice(-24);
  if (Call.id) api('POST', `/api/calls/${Call.id}/key`, { key: k }).catch(() => {});
}
function resetCallTools() {
  setMuted(false);
  setLoud(false);
  $('#call-pad').hidden = true;
  $('#call-keys').setAttribute('aria-pressed', 'false');
  $('#call-digits').textContent = '';
}

function waitIce(pc) {
  return new Promise((res) => {
    if (pc.iceGatheringState === 'complete') return res();
    const t = setTimeout(res, 2500);
    pc.addEventListener('icegatheringstatechange', () => {
      if (pc.iceGatheringState === 'complete') { clearTimeout(t); res(); }
    });
  });
}
function callUi(title, sub) {
  $('#call').hidden = false;
  $('#call-title').textContent = title;
  $('#call-sub').textContent = sub || '';
  announce(title + '. ' + (sub || ''));
}
async function startCall() {
  Talk.stop(false);
  if (!window.RTCPeerConnection || !navigator.mediaDevices) {
    toast('Бұл браузерден қоңырау шалу мүмкін емес. Чатқа жазыңыз.');
    return;
  }
  callUi('Қоңырау шалынып жатыр…', 'Әкімші жауап бергенше күтіңіз');
  $('#call-time').hidden = true;
  resetCallTools();
  $('#call').classList.remove('over');
  $('#call-end').focus();
  try {
    Call.mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
    Call.pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] });
    Call.mic.getTracks().forEach((t) => Call.pc.addTrack(t, Call.mic));
    if (Call.muted) setMuted(true); // pressed while the microphone was still opening
    Call.pc.ontrack = (e) => {
      $('#remote').srcObject = e.streams[0];
      if ($('#call-speaker').dataset.want) setLoud(true);
    };
    Call.pc.onconnectionstatechange = () => {
      if (['failed', 'disconnected'].includes(Call.pc && Call.pc.connectionState)) {
        endCall('Байланыс үзілді', 'Интернет әлсіз болуы мүмкін. Қайта қоңырау шалып көріңіз немесе чатқа жазыңыз.');
      }
    };
    await Call.pc.setLocalDescription(await Call.pc.createOffer());
    await waitIce(Call.pc);
    const r = await api('POST', '/api/calls', { offer: Call.pc.localDescription.sdp, req: S.reqId, voice_mode: S.voice });
    Call.id = r.id;
    // The call is kept in a request's history; a call before any message starts one.
    if (r.req && r.req !== S.reqId) {
      S.reqId = r.req;
      store.set('cc_req', String(r.req));
      clearMessages();
    }
    Call.ring = setInterval(() => beep(440, 400), 2500);
    beep(440, 400);
    Call.timer = setInterval(pollCall, 1500);
  } catch (e) {
    const denied = e && e.name === 'NotAllowedError';
    endCall('Қоңырау шалынбады', denied ? 'Микрофонға рұқсат беріңіз (адрес жолындағы құлып белгісі).' : 'Интернетті тексеріп, қайта көріңіз.');
  }
}
async function pollCall() {
  if (!Call.id) return;
  try {
    const d = await api('GET', `/api/calls/${Call.id}`);
    if (d.status === 'active' && d.answer && Call.pc && !Call.pc.currentRemoteDescription) {
      clearInterval(Call.ring);
      await Call.pc.setRemoteDescription({ type: 'answer', sdp: d.answer });
      Call.started = Date.now();
      callUi('Сөйлесіп жатырсыз', 'Әкімші қосылды');
      $('#call-time').hidden = false;
      buzz(80);
    } else if (d.status === 'declined' || d.status === 'missed') {
      endCall('Қазір ешкім бос емес', 'ИИ көмекші чатта жауап береді, әкімші кейін хабарласады.');
    } else if (d.status === 'ended') {
      endCall('Қоңырау аяқталды', 'Рақмет! Чатта жазысуды жалғастыра аласыз.');
    }
    if (Call.started) {
      const s = Math.floor((Date.now() - Call.started) / 1000);
      $('#call-time').textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
    }
  } catch { /* keep trying */ }
}
function endCall(title, sub) {
  clearInterval(Call.timer);
  clearInterval(Call.ring);
  if (Call.id) api('POST', `/api/calls/${Call.id}/end`).catch(() => {});
  if (Call.pc) { try { Call.pc.close(); } catch { /* ignore */ } }
  if (Call.mic) Call.mic.getTracks().forEach((t) => t.stop());
  setLoud(false);
  Object.assign(Call, { pc: null, id: null, started: 0, mic: null });
  $('#call').classList.add('over');
  setTimeout(poll, 600); // the call's line in the history
  if (title) {
    callUi(title, sub);
    $('#call-time').hidden = true;
    if (S.voice) speak(title + '. ' + (sub || ''));
    setTimeout(() => { $('#call').hidden = true; }, 3500);
  } else {
    $('#call').hidden = true;
  }
}

/* ---------------------------------------------------------------- start */
async function enterApp(cameraOk) {
  store.set('cc_started', '1');
  $('#welcome').hidden = true;
  $('#denied').hidden = true;
  $('#app').hidden = false;
  if (!cameraOk) showCamOff();
  clearMessages();
  if (S.reqId) await poll();
}

async function askPermissions() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    await enterApp(false);
    showCamOff('Бұл браузерде камера жұмыс істемейді. Галереядан сурет таңдауға болады.');
    return;
  }
  try {
    const s = await navigator.mediaDevices.getUserMedia({ video: camConstraints(), audio: true });
    s.getAudioTracks().forEach((t) => t.stop());
    S.stream = new MediaStream(s.getVideoTracks());
    showStream(S.stream);
    await enterApp(true);
  } catch (e) {
    if (e && e.name === 'NotFoundError') {
      await enterApp(false);
      showCamOff('Камера табылмады. Галереядан сурет таңдауға болады.');
    } else {
      $('#welcome').hidden = true;
      $('#denied').hidden = false;
      $('#retry').focus();
    }
  }
}

async function init() {
  setVoiceMode(S.voice, false);
  if (store.get('cc_started') === '1') {
    $('#welcome').hidden = true;
    let state = 'prompt';
    try { state = (await navigator.permissions.query({ name: 'camera' })).state; } catch { /* not supported */ }
    await enterApp(false);
    if (state === 'granted') await startCamera();
    else showCamOff(state === 'denied'
      ? 'Камераға рұқсат жоқ. Адрес жолындағы құлып белгісінен рұқсат беріңіз.'
      : 'Камера өшірулі');
  }
}

/* ---------------------------------------------------------------- events */
$('#allow').onclick = askPermissions;
$('#retry').onclick = askPermissions;
$('#skip').onclick = () => enterApp(false);
$('#continue').onclick = () => enterApp(false);
$('#voice-start').onclick = async () => { setVoiceMode(true, false); await askPermissions(); setVoiceMode(true, true); };
$('#cam-retry').onclick = startCamera;

$('#shutter').onclick = () => {
  const p = capturePhoto();
  if (p) { setAttachment(p); toast('Сурет дайын. Мәтін қосып, жіберіңіз'); }
  else toast('Камера қосылмаған. Галереядан таңдаңыз');
};
// A flip still opening: a second tap would open a second camera and leave it on.
let flipping = false;
$('#flip').onclick = async () => {
  if (flipping) return;
  flipping = true;
  S.facing = S.facing === 'environment' ? 'user' : 'environment';
  try { await startCamera(); } finally { flipping = false; }
};
$('#file').onchange = async (e) => {
  const f = e.target.files[0];
  e.target.value = '';
  if (!f) return;
  try {
    const p = await loadFile(f);
    if (S.voice) { send({ photo: p, text: 'Суретте не бар? Сипаттап беріңізші.' }); speak('Сурет жіберілді.'); }
    else setAttachment(p);
  } catch { toast('Бұл суретті ашу мүмкін болмады'); }
};
$('#attach-x').onclick = () => setAttachment(null);

const ta = $('#text');
ta.addEventListener('input', () => { ta.style.height = 'auto'; ta.style.height = Math.min(ta.scrollHeight, 140) + 'px'; });
ta.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && window.matchMedia('(min-width: 820px)').matches) {
    e.preventDefault();
    $('#composer').requestSubmit();
  }
});
$('#composer').onsubmit = (e) => {
  e.preventDefault();
  const text = ta.value;
  if (!text.trim() && !S.attachment) { ta.focus(); return; }
  send({ text, photo: S.attachment });
  ta.value = '';
  ta.style.height = 'auto';
  setAttachment(null);
};

$('#mic').onclick = () => (Rec.active ? finishRecording(true) : startRecording());
$('#rec-send').onclick = () => finishRecording(true);
$('#rec-cancel').onclick = () => finishRecording(false);

$('#v-talk').onclick = () => {
  if (window.speechSynthesis) speechSynthesis.cancel();
  if (Talk.on) { // hands-free: the big button sends now, or cuts the answer short and listens
    if (Rec.active) return Talk.send();
    if (Talk.phase === 'speaking') return Talk.listen();
    return;
  }
  return Rec.active ? finishRecording(true) : startRecording();
};
$('#v-photo').onclick = () => {
  const p = capturePhoto();
  if (!p) { speak('Камера қосылмаған. Алдымен камераға рұқсат беріңіз.'); startCamera(); return; }
  send({ photo: p, text: 'Суретте не бар? Сипаттап беріңізші.' });
  speak('Сурет жіберілді. Сипаттамасын күтіңіз.');
};
$('#v-chat').onclick = () => (Talk.on ? Talk.stop() : Talk.start());
$('#v-repeat').onclick = () => speak(S.lastSpoken || $('#v-last').textContent);
$('#mode-btn').onclick = () => setVoiceMode(!S.voice, !S.voice);

$('#history-btn').onclick = openDrawer;

/* ---------------------------------------------------------------- emergency numbers */
const SOS = {
  '112': ['Бірыңғай құтқару қызметі', 'Служба спасения'], '103': ['Жедел жәрдем', 'Скорая помощь'],
  '102': ['Полиция', 'Полиция'], '101': ['Өрт сөндіру', 'Пожарная'], '104': ['Газ қызметі', 'Газовая служба'],
};
const SOS_WORDS = { '112': 'Жүз он екі', '103': 'Жүз үш', '102': 'Жүз екі', '101': 'Жүз бір', '104': 'Жүз төрт' };
const isIOS = !/Android/i.test(navigator.userAgent)
  && (/iPhone|iPad|iPod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1));
// Where the phone's own «Call» button is, once the app hands the number over (the page cannot read that window).
const PHONE_HINT = isIOS
  ? 'Телефон «Қоңырау шалу керек пе» деп сұрайды: экранның ортасындағы терезенің оң жақ батырмасын басыңыз.'
  : 'Телефонның теру терезесі ашылады: экранның ең төменгі ортасындағы жасыл батырманы басыңыз.';
/* The SOS window. `num`: the number asked for («жедел жәрдем шақыр»): the frame is put on it, and one
   double tap anywhere calls it. In voice mode everything is said aloud. */
function openSos(num) {
  $('#sos').hidden = false;
  $('#sos-bg').hidden = false;
  const target = (num && $(`#sos [data-num="${num}"]`)) || $('#sos .sos-call');
  target.focus();
  if (!S.voice) return;
  if (window.SR) window.SR.mark(target, false); // the frame on it; what to say is said here
  const first = !store.get('cc_sos_heard');
  store.set('cc_sos_heard', '1');
  const words = num && SOS[num]
    ? `${SOS_WORDS[num]}, ${SOS[num][0]}. Қоңырау шалу үшін экранды екі рет түртіңіз.`
    : 'Жедел көмек. Жүз он екі: құтқару қызметі. Жүз үш: жедел жәрдем. Жүз екі: полиция. Жүз бір: өрт сөндіру. '
      + 'Саусағыңызды оңға сырғытсаңыз, келесі нөмірге өтемін. Екі рет түртсеңіз, қоңырау шалынады.';
  speak(words + (first ? ' ' + PHONE_HINT : ''), false);
}
// A number pressed in voice mode: say the call out loud first, then hand it to the phone. Short, so the
// phone still counts it as the person's own tap (it opens the dialler only within a few seconds of one).
document.addEventListener('click', (e) => {
  const a = e.target.closest && e.target.closest('a[href^="tel:"]');
  if (!a || !S.voice) return;
  e.preventDefault();
  const num = a.getAttribute('href').slice(4);
  const href = a.href;
  let gone = false;
  const go = () => { if (!gone) { gone = true; location.href = href; } };
  beep(660, 80);
  speak(`${SOS_WORDS[num] || num}. Қоңырау шалып жатырмын.`, false, go);
  setTimeout(go, 2600);
}, true);
function closeSos() { $('#sos').hidden = true; $('#sos-bg').hidden = true; $('#sos-btn').focus(); }
$('#sos-btn').onclick = openSos;
$('#v-sos').onclick = openSos;
$('#sos-x').onclick = closeSos;
$('#sos-bg').onclick = closeSos;
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('#sos').hidden) closeSos(); });
// An answer that tells to call 103 or 112 gets buttons that call them.
function sosButtons(text, asked) {
  const nums = [...new Set([asked, ...((text || '').match(/(?<![\d+])(?:101|102|103|104|112)(?!\d)/g) || [])].filter((n) => SOS[n]))];
  if (!nums.length) return null;
  const ru = /[а-я]/i.test(text) && !/[әғқңөұүһі]/i.test(text);
  const row = document.createElement('div');
  row.className = 'sos-inline';
  row.innerHTML = nums.map((n) => `<a href="tel:${n}" aria-label="${n}, ${SOS[n][ru ? 1 : 0]}: ${ru ? 'позвонить' : 'қоңырау шалу'}">${icon('phone')}${n} · ${SOS[n][ru ? 1 : 0]}</a>`).join('');
  return row;
}
$('#drawer-x').onclick = closeDrawer;
$('#drawer-bg').onclick = closeDrawer;
$('#new-req').onclick = () => {
  closeDrawer();
  openRequest(null);
  toast('Жаңа өтініш. Не болғанын жазыңыз');
  if (S.voice) speak('Жаңа өтініш. Батырманы басып, сөйлеңіз.');
};
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('#drawer').hidden) closeDrawer(); });

$('#call-btn').onclick = startCall;
$('#call-mute').onclick = () => setMuted(!Call.muted);
$('#call-speaker').onclick = () => setLoud($('#call-speaker').getAttribute('aria-pressed') !== 'true');
$('#call-keys').onclick = () => {
  const show = $('#call-pad').hidden;
  $('#call-pad').hidden = !show;
  $('#call-keys').setAttribute('aria-pressed', String(show));
};
for (const b of document.querySelectorAll('#call-pad [data-key]')) b.onclick = () => pressKey(b.dataset.key);
$('#call-end').onclick = () => endCall('Қоңырау аяқталды', 'Чатта жазысуды жалғастыра аласыз.');

window.addEventListener('online', () => { if (S.outbox.length) deliver(S.outbox[0]); });

init();
