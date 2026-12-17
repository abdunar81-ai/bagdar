/* Live conversation (voice mode's second button): the phone talks with Gemini Live directly.
   The microphone streams to Gemini, its voice plays back as it speaks, and a person can cut in.
   Our server only hands out a one-use pass (the key never reaches the phone), counts the cost,
   and keeps the conversation as text in the request's history afterwards.
   Uses app.js: $, api, S, store, speak, beep, buzz, toast, downsample, setVoiceText, poll, Talk. */
const Live = {
  on: false,
  phase: '',
  ws: null,
  lines: [],
  sources: [],
  async start() {
    if (this.on) return;
    if (!window.WebSocket || !navigator.mediaDevices || !window.AudioContext && !window.webkitAudioContext) {
      return Talk.start('Бұл телефонда тікелей сөйлесу жұмыс істемейді. ' + FALLBACK_WORDS);
    }
    Talk.stop(false);
    if (typeof stopSpeech === 'function') stopSpeech(); else if (window.speechSynthesis) speechSynthesis.cancel();
    this.on = true;
    this.lines = [];
    this.secIn = 0; this.secOut = 0; this.billedIn = 0; this.billedOut = 0; this.gotUsage = false;
    this.phase = 'connecting';
    liveUi();
    const AC = window.AudioContext || window.webkitAudioContext;
    // Made inside the tap, or iPhones keep them silent.
    this.out = new AC({ sampleRate: 24000 });
    this.inCtx = new AC();
    this.out.resume();
    this.inCtx.resume();
    beep(660, 80);
    let r;
    try {
      this.mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
      r = await api('POST', '/api/live/start', { req: S.reqId, voice_mode: S.voice });
    } catch (e) {
      if (e && e.name === 'NotAllowedError') return this.stop('Микрофонға рұқсат жоқ.');
      // Live is off (the AI cap), opened too often, or the internet is weak: go on hands-free instead
      const why = e && e.status === 403 ? 'Тікелей сөйлесу қазір қолжетімсіз, хабарламаңызды адам тыңдайды.'
        : e && e.status === 429 ? 'Тікелей сөйлесу тым жиі ашылды.'
        : 'Тікелей байланыс болмады.';
      return this.fallback(why);
    }
    if (!this.on) return;
    if (r.req && r.req !== S.reqId) { S.reqId = r.req; store.set('cc_req', String(r.req)); }
    this.req = r.req;
    this.meter = setInterval(() => this.estimate(), 60000);
    this.limit = setTimeout(() => this.stop('Сөйлесу уақыты бітті. Қажет болса, қайта бастаңыз.'), r.max_seconds * 1000);
    const url = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained?access_token='
      + encodeURIComponent(r.token);
    const ws = (this.ws = new WebSocket(url));
    ws.onopen = () => ws.send(JSON.stringify({ setup: { model: 'models/' + r.model } })); // the real settings are locked in the pass
    ws.onmessage = async (e) => {
      let m;
      try { m = JSON.parse(typeof e.data === 'string' ? e.data : await e.data.text()); } catch { return; }
      this.onServer(m);
    };
    ws.onclose = (e) => {
      if (!this.on || this.ws !== ws) return;
      if (this.phase === 'connecting') return this.fallback('Тікелей байланыс болмады.'); // never started
      this.stop(e.code === 1000 ? '' : 'Байланыс үзілді.');
    };
    ws.onerror = () => {};
  },

  // Live could not start: the conversation goes on hands-free, said aloud, so the person is never left with nothing.
  async fallback(why) {
    await this.stop('');
    Talk.start(`${why} ${FALLBACK_WORDS}`);
  },

  onServer(m) {
    if (m.setupComplete) {
      this.listen();
      this.phase = 'listening';
      liveUi();
      buzz(40);
      return;
    }
    if (m.usageMetadata) this.usage(m.usageMetadata);
    if (m.toolCall) return this.onTool(m.toolCall);
    if (m.goAway) setTimeout(() => this.on && this.stop('Сөйлесу уақыты бітті.'), 2000);
    const sc = m.serverContent;
    if (!sc) return;
    if (sc.interrupted) this.hush(); // the person started talking: stop its voice at once
    if (sc.inputTranscription && sc.inputTranscription.text) this.add('client', sc.inputTranscription.text);
    if (sc.outputTranscription && sc.outputTranscription.text) {
      this.add('ai', sc.outputTranscription.text);
      setVoiceText(this.lines[this.lines.length - 1].text);
    }
    for (const part of (sc.modelTurn && sc.modelTurn.parts) || []) {
      if (part.inlineData && part.inlineData.data) this.play(part.inlineData.data);
    }
    if (sc.turnComplete) { this.split = true; }
  },

  /* show_way: the AI asked to walk the person somewhere. It says «I'm starting the way» first; when that
     has been heard, the conversation ends and the directions open and are read aloud (nav.js). */
  onTool(tc) {
    const calls = tc.functionCalls || [];
    const way = calls.find((c) => c.name === 'show_way');
    const sos = calls.find((c) => c.name === 'call_emergency');
    const info = calls.find((c) => c.name === 'place_info');
    if (info) return this.placeInfo(info);
    try {
      this.ws.send(JSON.stringify({ toolResponse: { functionResponses: calls.map((c) => ({
        id: c.id, name: c.name, response: { result: c.name === 'show_way' ? 'opening the way now' : c.name === 'call_emergency' ? 'opening the call now; the person confirms it on the phone' : 'unknown tool' },
      })) } }));
    } catch { /* closed */ }
    if (sos) { // the conversation ends after its last words, and the SOS window opens on that number
      const n = String((sos.args && sos.args.number) || '112');
      this.add('ai', ` [ШАҚЫРУ: ${n}]`);
      this.goSos = n;
      clearTimeout(this.goTimer);
      this.goTimer = setTimeout(() => this.openWay(), 5000);
      if (!this.sources.length) setTimeout(() => this.openWay(), 1200);
      return;
    }
    if (!way) return;
    const place = String((way.args && way.args.place) || '').trim().slice(0, 200);
    if (!place) return;
    this.add('ai', ` [ЖОЛ: ${place}]`);
    this.goTo = place;
    clearTimeout(this.goTimer);
    this.goTimer = setTimeout(() => this.openWay(), 6000); // in case its last words never end
    if (!this.sources.length) setTimeout(() => this.openWay(), 1500);
  },
  /* place_info: the facts of the place from the map data (never the AI's own memory); Gemini says them.
     The line is marked so the chat shows the place's card once the talk is saved. */
  async placeInfo(call) {
    const q = String((call.args && call.args.place) || '').trim().slice(0, 200);
    let card = null;
    try {
      const at = typeof hereNow === 'function' ? hereNow() : null;
      const r = await api('GET', `/api/place?q=${encodeURIComponent(q)}${at ? `&lat=${at[0]}&lon=${at[1]}` : ''}`);
      card = r && r.place;
    } catch { /* not found */ }
    const facts = card ? {
      found: true, name: card.name, kind: card.kind_kk || card.kind_ru, city: card.city_kk, address: card.address || 'белгісіз',
      phone: card.phone || 'белгісіз', hours: card.hours_kk || 'белгісіз',
      distance_m: card.dist == null ? 'белгісіз (орны анықталмаған)' : card.dist,
    } : { found: false, note: 'Картада табылмады. Мекенжайды ойдан айтпа.' };
    if (card) this.add('ai', ` [ОРЫН: ${q}]`);
    try {
      this.ws.send(JSON.stringify({ toolResponse: { functionResponses: [{ id: call.id, name: call.name, response: facts }] } }));
    } catch { /* closed */ }
  },

  async openWay() {
    const place = this.goTo, sos = this.goSos;
    if (!place && !sos) return;
    this.goTo = null; this.goSos = null;
    clearTimeout(this.goTimer);
    await this.stop();
    if (sos) return openSos(sos);
    if (window.openNav && !(window.navIsOpen && window.navIsOpen())) window.openNav(place);
  },

  // Words come in pieces; pieces from the same side join into one line.
  add(who, text) {
    const last = this.lines[this.lines.length - 1];
    if (last && last.who === who && !(this.split && who === 'ai')) last.text += text;
    else this.lines.push({ who, text });
    if (who === 'ai') this.split = false;
  },

  listen() {
    const src = this.inCtx.createMediaStreamSource(this.mic);
    const proc = (this.proc = this.inCtx.createScriptProcessor(4096, 1, 1));
    const rate = this.inCtx.sampleRate;
    proc.onaudioprocess = (e) => {
      if (!this.ws || this.ws.readyState !== 1) return;
      const pcm = downsample(e.inputBuffer.getChannelData(0), rate, 16000);
      this.secIn += pcm.length / 16000;
      const i16 = new Int16Array(pcm.length);
      for (let i = 0; i < pcm.length; i++) { const s = Math.max(-1, Math.min(1, pcm[i])); i16[i] = s < 0 ? s * 0x8000 : s * 0x7fff; }
      const bytes = new Uint8Array(i16.buffer);
      let bin = '';
      for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
      this.ws.send(JSON.stringify({ realtimeInput: { audio: { data: btoa(bin), mimeType: 'audio/pcm;rate=16000' } } }));
    };
    src.connect(proc);
    proc.connect(this.inCtx.destination);
  },

  // Gemini's voice: 16-bit PCM at 24 kHz, played one piece after another.
  play(b64) {
    const bin = atob(b64);
    const n = bin.length >> 1;
    const buf = this.out.createBuffer(1, n, 24000);
    const ch = buf.getChannelData(0);
    for (let i = 0; i < n; i++) {
      let v = bin.charCodeAt(2 * i) | (bin.charCodeAt(2 * i + 1) << 8);
      if (v >= 0x8000) v -= 0x10000;
      ch[i] = v / 0x8000;
    }
    const s = this.out.createBufferSource();
    s.buffer = buf;
    s.connect(this.out.destination);
    const at = Math.max(this.out.currentTime + 0.05, this.next || 0);
    s.start(at);
    this.next = at + buf.duration;
    this.secOut += buf.duration;
    this.sources.push(s);
    s.onended = () => {
      this.sources = this.sources.filter((x) => x !== s);
      if (!this.sources.length && this.on) {
        if (this.goTo || this.goSos) return setTimeout(() => this.openWay(), 400);
        this.phase = 'listening'; liveUi();
      }
    };
    if (this.phase !== 'speaking') { this.phase = 'speaking'; liveUi(); }
  },
  hush() {
    for (const s of this.sources) { try { s.stop(); } catch { /* done */ } }
    this.sources = [];
    this.next = 0;
  },

  // Cost: Google reports tokens per turn; each report is added to the AI spend on our server.
  usage(u) {
    this.gotUsage = true;
    const audioIn = (u.promptTokensDetails || []).filter((d) => d.modality === 'AUDIO').reduce((n, d) => n + (d.tokenCount || 0), 0);
    const body = { req: this.req, in: u.promptTokenCount || 0, audio: audioIn, out: (u.responseTokenCount || 0) + (u.thoughtsTokenCount || 0) }; // thinking is billed as output
    if (!body.in && !body.out) return;
    api('POST', '/api/live/usage', body)
      .then((d) => { if (d && d.allowed === false) this.stop('Тікелей сөйлесу қазір қолжетімсіз.'); })
      .catch(() => {});
  },

  /* If Google has not reported tokens, count the audio itself (25 tokens a second, Google's rate),
     every minute and at the end, so the spending limit always sees a live conversation. */
  estimate() {
    if (this.gotUsage || !this.req) return;
    const inTok = Math.round(this.secIn * 25) - this.billedIn, outTok = Math.round(this.secOut * 25) - this.billedOut;
    if (inTok <= 0 && outTok <= 0) return;
    this.billedIn += Math.max(0, inTok); this.billedOut += Math.max(0, outTok);
    api('POST', '/api/live/usage', { req: this.req, in: Math.max(0, inTok), audio: Math.max(0, inTok), out: Math.max(0, outTok) })
      .then((d) => { if (d && d.allowed === false) this.stop('Тікелей сөйлесу қазір қолжетімсіз.'); })
      .catch(() => {});
  },

  async stop(message) {
    if (!this.on) return;
    this.on = false;
    clearTimeout(this.limit);
    clearTimeout(this.goTimer);
    clearInterval(this.meter);
    this.estimate();
    const ws = this.ws;
    this.ws = null;
    try { if (ws) ws.close(1000); } catch { /* closed */ }
    try { if (this.proc) this.proc.disconnect(); } catch { /* gone */ }
    if (this.mic) this.mic.getTracks().forEach((t) => t.stop());
    this.hush();
    try { if (this.inCtx) this.inCtx.close(); if (this.out) this.out.close(); } catch { /* closed */ }
    this.mic = this.proc = this.inCtx = this.out = null;
    this.phase = '';
    liveUi();
    beep(440, 80);
    this.endedAt = Date.now();
    const lines = this.lines.filter((l) => l.text.trim());
    this.lines = [];
    if (this.req && lines.length) {
      try { await api('POST', '/api/live/end', { req: this.req, lines }); } catch { /* the words are lost, the conversation was not */ }
      poll();
    }
    if (message) { setVoiceText(message); speak(message, false); }
  },
};

const FALLBACK_WORDS = 'Қарапайым режимде сөйлесеміз: сөйлеңіз, тоқтаған кезде жіберемін, жауабын оқып беремін.';
function liveUi() {
  talkButtonUi();
  $('#v-chat').disabled = Live.on;
  const talk = $('#v-talk');
  talk.classList.toggle('live', Live.on);
  talk.classList.toggle('speaking', Live.on && Live.phase === 'speaking');
  if (!Live.on) { if (!Talk.on && !Rec.active) $('#v-talk-lbl').innerHTML = 'Басып,<br>сөйлеңіз'; return; }
  $('#v-talk-lbl').innerHTML = Live.phase === 'connecting' ? 'Қосылып<br>жатыр…'
    : Live.phase === 'speaking' ? 'Жауап беріп<br>жатыр' : 'Тыңдап тұрмын.<br>Сөйлей беріңіз';
  talk.setAttribute('aria-label', 'Тікелей сөйлесу жүріп жатыр. Аяқтау үшін басыңыз');
}

$('#v-live').onclick = () => (Live.on ? Live.stop() : Talk.on ? Talk.stop() : Live.start());
// The big button ends a live conversation too.
$('#v-talk').addEventListener('click', (e) => {
  if (!Live.on) return;
  e.stopImmediatePropagation();
  Live.stop();
}, true);
// Leaving voice mode, a call, or the phone locked: the conversation ends.
document.addEventListener('visibilitychange', () => { if (document.hidden) Live.stop(); });
new MutationObserver(() => { if (Live.on && !document.body.classList.contains('voice')) Live.stop(); })
  .observe(document.body, { attributes: true, attributeFilter: ['class'] });
$('#call-btn').addEventListener('click', () => Live.stop(), true);
