#!/usr/bin/env python3
"""Бағдар: camera + chat help requests with walking directions on request.

Python standard library only. SQLite for data, files on disk for photos and
voice notes. The AI answers every client message first (Gemini, then Claude
as fallback); an admin can take over at any time.
"""
import base64
import hashlib
import hmac
import json
import math
import mimetypes
import os
import re
import secrets
import sqlite3
import threading
import subprocess
import time
import traceback
import urllib.error
import urllib.request
import uuid
from datetime import datetime, timedelta, timezone

import nav
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

APP = os.path.dirname(os.path.abspath(__file__))
PUBLIC = os.path.join(APP, "public")


def load_env():
    path = os.path.join(APP, ".env")
    if not os.path.exists(path):
        return
    with open(path, encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = line.split("=", 1)
            os.environ.setdefault(k.strip(), v.strip().strip('"').strip("'"))


load_env()

DATA = os.environ.get("DATA_DIR", os.path.join(APP, "data"))
MEDIA = os.path.join(DATA, "media")
os.makedirs(MEDIA, exist_ok=True)
DB_PATH = os.path.join(DATA, "app.db")
HOST = os.environ.get("HOST", "127.0.0.1")
PORT = int(os.environ.get("PORT", "8793"))

GEMINI_KEY = os.environ.get("GEMINI_API_KEY", "")
GEMINI_MODEL = os.environ.get("GEMINI_MODEL", "gemini-2.5-flash")
CLAUDE_KEY = os.environ.get("ANTHROPIC_API_KEY", "")
CLAUDE_MODEL = os.environ.get("CLAUDE_MODEL", "claude-haiku-5-5")
AI_PRIMARY = os.environ.get("AI_PRIMARY", "gemini").lower()

# AI spending cap: the AI answers only between AI_BUDGET_START and AI_BUDGET_START + AI_BUDGET_DAYS,
# and only until AI_BUDGET_USD is spent; then it stops (people get the "a person will answer" reply)
# even if money is left. Cost is counted from each answer's token usage, at these prices (USD per
# 1M tokens). Gemini 2.5 Flash paid tier: input 0.30 (audio 1.00), output 2.50.
AI_BUDGET_USD = float(os.environ.get("AI_BUDGET_USD", "5"))
AI_BUDGET_START = os.environ.get("AI_BUDGET_START", "")  # YYYY-MM-DD, Kazakhstan time; empty = first use
AI_BUDGET_DAYS = int(os.environ.get("AI_BUDGET_DAYS", "30"))
PRICES = {
    "gemini": {"in": float(os.environ.get("GEMINI_PRICE_IN", "0.30")),
               "audio": float(os.environ.get("GEMINI_PRICE_AUDIO_IN", "1.00")),
               "out": float(os.environ.get("GEMINI_PRICE_OUT", "2.50"))},
    "claude": {"in": float(os.environ.get("CLAUDE_PRICE_IN", "1.00")),
               "audio": 0.0,
               "out": float(os.environ.get("CLAUDE_PRICE_OUT", "5.00"))},
}
# Live conversation (voice mode's second button): Gemini Live speaks and listens directly.
LIVE_MODEL = os.environ.get("GEMINI_LIVE_MODEL", "gemini-4-live")
LIVE_VOICE = os.environ.get("GEMINI_LIVE_VOICE", "Kore")
LIVE_MINUTES = int(os.environ.get("LIVE_MAX_MINUTES", "10"))  # one conversation at most this long
PRICES["gemini-live"] = {"in": float(os.environ.get("LIVE_PRICE_IN", "0.75")),
                         "audio": float(os.environ.get("LIVE_PRICE_AUDIO_IN", "3.00")),
                         "out": float(os.environ.get("LIVE_PRICE_OUT", "12.00"))}
LIVE_STARTS = {}  # client or '*' -> recent start times, to stop anyone opening conversations in a loop
KZ = timezone(timedelta(hours=5))

ADMIN_PASSWORD = os.environ.get("ADMIN_PASSWORD", "")
if not ADMIN_PASSWORD:
    pw_file = os.path.join(DATA, "admin-password.txt")
    if os.path.exists(pw_file):
        with open(pw_file, encoding="utf-8") as f:
            ADMIN_PASSWORD = f.read().strip()
    else:
        ADMIN_PASSWORD = secrets.token_urlsafe(9)
        with open(pw_file, "w", encoding="utf-8") as f:
            f.write(ADMIN_PASSWORD)
SECRET = hashlib.sha256(("cookie:" + ADMIN_PASSWORD).encode()).digest()
COOKIE = "bg_admin"
COOKIE_DAYS = 30

MAX_BODY = 12 * 1024 * 1024
MAX_TEXT = 4000
PHOTO_TYPES = {"image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp"}
VOICE_TYPES = {"audio/wav": ".wav", "audio/x-wav": ".wav"}
CALL_RING_SECONDS = 60
CLIENT_RE = re.compile(r"^[A-Za-z0-9_-]{16,64}$")


# ---------------------------------------------------------------- database

def db():
    c = sqlite3.connect(DB_PATH, timeout=15)
    c.row_factory = sqlite3.Row
    return c


def init_db():
    with db() as c:
        c.executescript(
            """
            PRAGMA journal_mode=WAL;
            CREATE TABLE IF NOT EXISTS requests(
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              client TEXT NOT NULL,
              created REAL NOT NULL,
              updated REAL NOT NULL,
              status TEXT NOT NULL DEFAULT 'new',
              ai_enabled INTEGER NOT NULL DEFAULT 1,
              ai_busy INTEGER NOT NULL DEFAULT 0,
              voice_mode INTEGER NOT NULL DEFAULT 0,
              admin_seen INTEGER NOT NULL DEFAULT 0
            );
            CREATE INDEX IF NOT EXISTS req_client ON requests(client);
            CREATE TABLE IF NOT EXISTS messages(
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              req INTEGER NOT NULL,
              who TEXT NOT NULL,
              text TEXT,
              photo TEXT,
              voice TEXT,
              provider TEXT,
              ts REAL NOT NULL
            );
            CREATE INDEX IF NOT EXISTS msg_req ON messages(req);
            CREATE TABLE IF NOT EXISTS calls(
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              client TEXT NOT NULL,
              req INTEGER,
              created REAL NOT NULL,
              status TEXT NOT NULL,
              offer TEXT,
              answer TEXT,
              voice_mode INTEGER NOT NULL DEFAULT 0
            );
            CREATE TABLE IF NOT EXISTS ai_usage(
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              ts REAL NOT NULL,
              req INTEGER,
              provider TEXT NOT NULL,
              model TEXT,
              in_tokens INTEGER NOT NULL DEFAULT 0,
              audio_tokens INTEGER NOT NULL DEFAULT 0,
              out_tokens INTEGER NOT NULL DEFAULT 0,
              cost REAL NOT NULL DEFAULT 0
            );
            CREATE TABLE IF NOT EXISTS settings(k TEXT PRIMARY KEY, v TEXT);
            """
        )


def migrate():
    with db() as c:
        cols = [x["name"] for x in c.execute("PRAGMA table_info(messages)").fetchall()]
        if "nav" not in cols:
            c.execute("ALTER TABLE messages ADD COLUMN nav TEXT")
        if "photos" not in cols:
            c.execute("ALTER TABLE messages ADD COLUMN photos TEXT")  # JSON list of place-photo URLs
        if "note" not in cols:  # short words for a photo/voice, so the AI remembers it later
            c.execute("ALTER TABLE messages ADD COLUMN note TEXT")
        # Calls: when the admin picked up (for the length), and the keys the client pressed.
        ccols = [x["name"] for x in c.execute("PRAGMA table_info(calls)").fetchall()]
        if "answered" not in ccols:
            c.execute("ALTER TABLE calls ADD COLUMN answered REAL")
        if "digits" not in ccols:
            c.execute("ALTER TABLE calls ADD COLUMN digits TEXT NOT NULL DEFAULT ''")


def row(r):
    return dict(r) if r else None


# ------------------------------------------------------------------- media

def save_data_url(data_url, allowed):
    """Save a data: URL to MEDIA. Returns the stored file name or None."""
    if not data_url:
        return None
    m = re.match(r"^data:([\w/+.-]+)(?:;[^,]*)?;base64,(.+)$", data_url, re.S)
    if not m:
        raise ValueError("bad media")
    mime = m.group(1).lower()
    if mime not in allowed:
        raise ValueError("media type not allowed")
    raw = base64.b64decode(m.group(2), validate=False)
    if len(raw) < 100:
        raise ValueError("media too small")
    name = uuid.uuid4().hex + allowed[mime]
    with open(os.path.join(MEDIA, name), "wb") as f:
        f.write(raw)
    return name


def media_b64(name):
    path = os.path.join(MEDIA, name)
    mime = mimetypes.guess_type(path)[0] or "application/octet-stream"
    if mime == "audio/x-wav":
        mime = "audio/wav"
    with open(path, "rb") as f:
        return mime, base64.b64encode(f.read()).decode()


def prepare_message(b):
    """Validate and store a client message's text and media. Raises ValueError."""
    text = (b.get("text") or "").strip()[:MAX_TEXT] or None
    if not (text or b.get("photo") or b.get("voice")):
        raise ValueError("empty message")
    photo = save_data_url(b.get("photo"), PHOTO_TYPES)
    voice = save_data_url(b.get("voice"), VOICE_TYPES)
    return text, photo, voice


# ---------------------------------------------------------------------- AI

def load_prompt():
    path = os.path.join(APP, "prompt.txt")
    with open(path, encoding="utf-8") as f:
        prompt = f.read().strip()
    return prompt


def build_turns(req_id):
    """Conversation as alternating user/assistant turns for the AI.

    Media is attached only for the last 3 messages that carry media,
    to keep cost down; older media is described in words.
    """
    with db() as c:
        msgs = c.execute("SELECT * FROM messages WHERE req=? ORDER BY id", (req_id,)).fetchall()
    media_ids = [m["id"] for m in msgs if m["photo"] or m["voice"]][-3:]
    turns = []
    last_kind = "text"
    for m in msgs[-30:]:
        if m["who"] == "call":
            continue  # a call in the history is not part of the written conversation
        role = "user" if m["who"] == "client" else "assistant"
        items = []
        if m["who"] == "admin" and m["text"]:
            items.append(("text", "[Әкімші жазды] " + m["text"]))
        elif m["text"]:
            items.append(("text", m["text"]))
        for kind in ("photo", "voice"):
            name = m[kind]
            if not name:
                continue
            if m["id"] in media_ids and os.path.exists(os.path.join(MEDIA, name)):
                mime, data = media_b64(name)
                items.append(("image" if kind == "photo" else "audio", mime, data))
                # the note too: asked later, the AI misses details (a name) it would have to hear again
                if m["note"] and kind == ("voice" if m["voice"] else "photo"):
                    items.append(("text", f"[жазба: {m['note']}]"))
            else:
                label = "ескі сурет" if kind == "photo" else "ескі дауыстық хабарлама"
                note = m["note"]
                items.append(("text", f"[{label}: {note}]" if note else f"[{label}]"))
        if not items:
            continue
        if role == "user":
            last_kind = "voice" if m["voice"] else ("photo" if m["photo"] else "text")
        if turns and turns[-1]["role"] == role:
            turns[-1]["items"].extend(items)
        else:
            turns.append({"role": role, "items": items})
    while turns and turns[0]["role"] != "user":
        turns.pop(0)
    return turns, last_kind


def post_json(url, body, headers, timeout=45):
    data = json.dumps(body).encode()
    req = urllib.request.Request(url, data=data, method="POST")
    req.add_header("content-type", "application/json")
    for k, v in headers.items():
        req.add_header(k, v)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return json.loads(r.read().decode())
    except urllib.error.HTTPError as e:
        detail = e.read().decode(errors="replace")[:500]
        raise RuntimeError(f"HTTP {e.code}: {detail}") from None


# ---------------------------------------------------------------- AI spending cap

def budget_window():
    """(start, end) as timestamps. The start is AI_BUDGET_START, or else the first time the AI was
    allowed to answer (kept in the database, so a restart does not move it)."""
    if AI_BUDGET_START:
        start = datetime.strptime(AI_BUDGET_START, "%Y-%m-%d").replace(tzinfo=KZ).timestamp()
    else:
        with db() as c:
            row = c.execute("SELECT v FROM settings WHERE k='ai_budget_start'").fetchone()
            if row:
                start = float(row["v"])
            else:
                start = time.time()
                c.execute("INSERT INTO settings(k, v) VALUES('ai_budget_start', ?)", (str(start),))
    return start, start + AI_BUDGET_DAYS * 86400


def ai_budget():
    """What has been spent in the window, and whether the AI may still answer."""
    start, end = budget_window()
    with db() as c:
        spent = c.execute("SELECT COALESCE(SUM(cost), 0) AS s FROM ai_usage WHERE ts >= ?", (start,)).fetchone()["s"]
    now = time.time()
    if now < start:
        reason = "not_started"
    elif now >= end:
        reason = "expired"
    elif spent >= AI_BUDGET_USD:
        reason = "spent"
    else:
        reason = None
    return {"spent": round(spent, 4), "budget": AI_BUDGET_USD, "start": start, "end": end,
            "allowed": reason is None, "reason": reason}


# The owner's private AI usage page. The server keeps only the SHA-256 of its key
# (AI_USAGE_KEY_SHA256 in /etc/bagdar/env); the key itself lives only in the owner's link,
# after a '#', so it is never sent in a page request and never lands in any log.
USAGE_KEY_SHA256 = os.environ.get("AI_USAGE_KEY_SHA256", "").strip().lower()


def usage_key_ok(key):
    if not USAGE_KEY_SHA256 or not isinstance(key, str) or not 30 <= len(key) <= 200:
        return False
    return hmac.compare_digest(hashlib.sha256(key.encode()).hexdigest(), USAGE_KEY_SHA256)


def usage_report():
    """Everything spent on the AI: the cap, totals, per day, per model and the latest answers."""
    b = ai_budget()
    with db() as c:
        rows = c.execute(
            "SELECT ts, req, provider, model, in_tokens, audio_tokens, out_tokens, cost FROM ai_usage ORDER BY ts"
        ).fetchall()
    days, models = {}, {}
    total = {"answers": 0, "in": 0, "audio": 0, "out": 0, "cost": 0.0}
    for r in rows:
        day = datetime.fromtimestamp(r["ts"], KZ).strftime("%Y-%m-%d")
        name = f'{r["provider"]} · {r["model"] or ""}'.strip(" ·")
        for bucket in (total, days.setdefault(day, {"day": day, "answers": 0, "in": 0, "audio": 0, "out": 0, "cost": 0.0}),
                       models.setdefault(name, {"model": name, "answers": 0, "in": 0, "audio": 0, "out": 0, "cost": 0.0})):
            bucket["answers"] += 1
            bucket["in"] += r["in_tokens"]
            bucket["audio"] += r["audio_tokens"]
            bucket["out"] += r["out_tokens"]
            bucket["cost"] += r["cost"]
    latest = [dict(r) for r in rows[-25:]][::-1]
    return {"budget": b, "total": total, "days": sorted(days.values(), key=lambda d: d["day"], reverse=True),
            "models": sorted(models.values(), key=lambda m: -m["cost"]), "latest": latest, "now": time.time()}


def live_prompt():
    """The usual instructions, without the written [ЖОЛ: ...] mark: in a live conversation it would be read aloud."""
    # without the written marks ([ЖОЛ: ...], [СҰРАҚ: ...]) and the place-card part: there is no card in a call
    text = re.sub(r"\nОрын туралы карточка:.*?(?=\n\n)", "", load_prompt(), flags=re.S)
    lines = [l for l in text.splitlines() if "ЖОЛ" not in l and "СҰРАҚ" not in l and "ШАҚЫРУ" not in l]
    return "\n".join(lines) + (
        "\n\nСен адаммен дауыспен, тікелей сөйлесіп тұрсың. Қысқа, түсінікті сөйлемдермен жауап бер, тізімсіз. "
        "Адам қай тілде сөйлесе, сол тілде жауап бер (қазақша немесе орысша). "
        "Адам бір жерге баруды, жолды немесе ең жақын орынды сұраса, show_way құралын шақыр (place: не іздеу керек, "
        "нөмірі айтылса нөмірімен, мысалы «№2 емхана» немесе «дәріхана»). Сонда сөйлесу аяқталып, жол өзі ашылады да, "
        "қадамма-қадам дауыстап айтылады. Батырма туралы айтпа: адам экранды көрмеуі мүмкін. "
        "Құралды шақырмас бұрын бір қысқа сөйлеммен «Қазір жолды бастаймын» де. "
        "Адам белгілі бір үлкен орын туралы сұраса (аурухана, емхана, ХҚКО, университет, сауда орталығы, саябақ, вокзал), "
        "place_info құралын шақыр да, оның жауабындағы мәліметті қысқа айт: аты, мекенжайы, жұмыс уақыты, қашықтығы. "
        "Құрал ештеңе таппаса, соны айт; мекенжай мен телефонды өзіңнен ойлап шығарма. Сосын жол көрсету керек пе деп сұра. "
        "Адам жедел қызметті шақыруды сұраса (жедел жәрдем, полиция, өрт, газ, 112) немесе өміріне қауіп болса, "
        "call_emergency құралын керек нөмірмен шақыр. Алдында бір сөйлеммен «Жүз үшке қоңырау батырмасын ашамын, қоңырауды телефоннан өзіңіз растайсыз» де. "
        "Сен өзің қоңырау шала алмайсың: «шақырдым», «көмек келеді» деп ЕШҚАШАН айтпа."
    )


LIVE_TOOLS = [{"functionDeclarations": [{
    "name": "place_info",
    "description": "Facts about one big place the person asks about (hospital, clinic, ЦОН, university, mall, park, station, sight): "
                   "name, address, phone, opening hours, distance, from the map data. Use them; never invent an address or a phone.",
    "parameters": {"type": "OBJECT", "properties": {"place": {"type": "STRING", "description": "The place's full name with the number and the city if said, e.g. «№2 емхана», «Шымкент Плаза»."}},
                   "required": ["place"]},
}, {
    "name": "call_emergency",
    "description": "The person asks to call an emergency service: open the phone's call to that number (they confirm it on the phone).",
    "parameters": {"type": "OBJECT", "properties": {"number": {"type": "STRING", "enum": ["112", "103", "102", "101", "104"],
                   "description": "103 ambulance, 102 police, 101 fire, 104 gas, 112 any danger"}}, "required": ["number"]},
}, {
    "name": "show_way",
    "description": "Open walking directions to the nearest place of this kind (or the named place) and read them aloud step by step.",
    "parameters": {"type": "OBJECT", "properties": {"place": {"type": "STRING", "description": "What to look for, e.g. «дәріхана», «№2 емхана», «Мега»."}},
                   "required": ["place"]},
}]}]


def live_allowed(cid):
    now = time.time()
    for k, limit in ((cid, 8), ("*", 60)):  # per person and for everyone, per hour
        recent = [t for t in LIVE_STARTS.get(k, []) if now - t < 3600]
        if len(recent) >= limit:
            return False
        LIVE_STARTS[k] = recent
    for k in (cid, "*"):
        LIVE_STARTS[k].append(now)
    return True


def live_token():
    """A one-use pass for one live conversation. The key stays here; the settings and
    instructions are locked into the pass, so the phone cannot change them."""
    now = datetime.now(timezone.utc)
    iso = lambda d: d.strftime("%Y-%m-%dT%H:%M:%SZ")
    body = {
        "uses": 1,
        "expireTime": iso(now + timedelta(minutes=LIVE_MINUTES)),
        "newSessionExpireTime": iso(now + timedelta(minutes=1)),
        "bidiGenerateContentSetup": {
            "model": "models/" + LIVE_MODEL,
            "generationConfig": {
                "responseModalities": ["AUDIO"],
                "speechConfig": {"voiceConfig": {"prebuiltVoiceConfig": {"voiceName": LIVE_VOICE}}},
            },
            "systemInstruction": {"parts": [{"text": live_prompt()}]},
            "tools": LIVE_TOOLS,
            "inputAudioTranscription": {},
            "outputAudioTranscription": {},
            "contextWindowCompression": {"slidingWindow": {}},
        },
    }
    req = urllib.request.Request(
        "https://generativelanguage.googleapis.com/v1beta/auth_tokens",
        data=json.dumps(body).encode(),
        headers={"x-goog-api-key": GEMINI_KEY, "content-type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=20) as r:
        return json.loads(r.read().decode())["name"]


def record_usage(req_id, provider, model, in_tokens, audio_tokens, out_tokens):
    p = PRICES[provider]
    cost = ((in_tokens - audio_tokens) * p["in"] + audio_tokens * p["audio"] + out_tokens * p["out"]) / 1_000_000
    with db() as c:
        c.execute(
            "INSERT INTO ai_usage(ts, req, provider, model, in_tokens, audio_tokens, out_tokens, cost) VALUES(?,?,?,?,?,?,?,?)",
            (time.time(), req_id, provider, model, in_tokens, audio_tokens, out_tokens, cost),
        )


def call_gemini(turns, system, req_id=None):
    contents = []
    for t in turns:
        parts = []
        for it in t["items"]:
            if it[0] == "text":
                parts.append({"text": it[1]})
            else:
                parts.append({"inline_data": {"mime_type": it[1], "data": it[2]}})
        contents.append({"role": "user" if t["role"] == "user" else "model", "parts": parts})
    gen = {"maxOutputTokens": 800, "temperature": 0.6}
    if "2.5-flash" in GEMINI_MODEL:
        gen["thinkingConfig"] = {"thinkingBudget": 0}
    body = {
        "system_instruction": {"parts": [{"text": system}]},
        "contents": contents,
        "generationConfig": gen,
    }
    url = f"https://generativelanguage.googleapis.com/v1beta/models/{GEMINI_MODEL}:generateContent"
    r = post_json(url, body, {"x-goog-api-key": GEMINI_KEY})
    u = r.get("usageMetadata") or {}
    audio = sum(d.get("tokenCount", 0) for d in u.get("promptTokensDetails", []) if d.get("modality") == "AUDIO")
    record_usage(req_id, "gemini", GEMINI_MODEL, u.get("promptTokenCount", 0), audio,
                 u.get("candidatesTokenCount", 0) + u.get("thoughtsTokenCount", 0))
    parts = r["candidates"][0]["content"].get("parts", [])
    return "".join(p.get("text", "") for p in parts).strip()


def call_claude(turns, system, req_id=None):
    msgs = []
    for t in turns:
        content = []
        for it in t["items"]:
            if it[0] == "text":
                content.append({"type": "text", "text": it[1]})
            elif it[0] == "image":
                content.append({"type": "image", "source": {"type": "base64", "media_type": it[1], "data": it[2]}})
            else:
                content.append({"type": "text", "text": "[Дауыстық хабарлама жіберілді]"})
        msgs.append({"role": t["role"], "content": content})
    body = {"model": CLAUDE_MODEL, "max_tokens": 600, "system": system, "messages": msgs}
    r = post_json(
        "https://api.anthropic.com/v1/messages",
        body,
        {"x-api-key": CLAUDE_KEY, "anthropic-version": "2023-06-01"},
    )
    u = r.get("usage") or {}
    record_usage(req_id, "claude", CLAUDE_MODEL, u.get("input_tokens", 0), 0, u.get("output_tokens", 0))
    return "".join(b.get("text", "") for b in r.get("content", []) if b.get("type") == "text").strip()


def fallback_reply(last_kind):
    if last_kind == "voice":
        return ("Дауыстық хабарламаңызды алдық, рақмет! Әкімшіміз тыңдап, жақын арада жауап береді. "
                "Асығыс болса, жоғарыдағы «Қоңырау» батырмасын басыңыз.")
    if last_kind == "photo":
        return "Суретіңізді алдық, рақмет! Не болғанын бір-екі сөзбен жазып жіберсеңіз, тезірек көмектесеміз."
    return ("Хабарламаңызды алдық, рақмет! Қазір көмектесеміз. "
            "Бір жерге бару керек болса, мысалы «ең жақын аурухана қайда?» деп жазыңыз — жол көрсетемін.")


PHOTO_MARK = re.compile(r"\[(?:ФОТО|PHOTO)\s*:\s*([^\]]{2,200})\]", re.I)
# ------------------------------------------------------------- Kazakh voice (text to speech)
# Voice mode reads answers with Piper and the ISSAI «Raya» voice (kk_KZ-raya-x_low), chosen by the
# owner on 2026-12-08. It runs on this server, free, no internet. Phones' own readers have no Kazakh
# and read it in Russian, so the app asks here first and falls back to the phone only if this fails.
TTS_DIR = os.environ.get("TTS_DIR", os.path.join(APP, "tts"))
TTS_MODEL = os.environ.get("TTS_MODEL", os.path.join(TTS_DIR, "kk_KZ-raya-x_low.onnx"))
TTS_CACHE = os.path.join(DATA, "tts-cache")
TTS_MAX = 600              # characters read per request
TTS_KEEP = 3000            # cached clips kept (oldest removed first)
TTS_LOCK = threading.Lock()
TTS_PROC = None            # long-running tts_worker.py: the voice stays loaded (~3 s to load, ~0.3 s a sentence)


def tts_python():
    for c in (os.path.join(TTS_DIR, "venv", "bin", "python"),
              os.path.join(TTS_DIR, "venv", "Scripts", "python.exe")):
        if os.path.isfile(c):
            return c
    return None


def tts_render(text, out):
    """Read `text` into the WAV file `out` with the resident worker. Call with TTS_LOCK held."""
    global TTS_PROC
    for attempt in (1, 2):
        if TTS_PROC is None or TTS_PROC.poll() is not None:
            py = tts_python()
            if not py:
                return False
            TTS_PROC = subprocess.Popen(
                [py, "-X", "utf8", os.path.join(APP, "tts_worker.py"), TTS_MODEL],
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                text=True, encoding="utf-8", bufsize=1)
            if not json.loads(TTS_PROC.stdout.readline() or "{}").get("ready"):
                TTS_PROC.kill()
                TTS_PROC = None
                continue
        try:
            TTS_PROC.stdin.write(json.dumps({"text": text, "out": out}, ensure_ascii=False) + "\n")
            TTS_PROC.stdin.flush()
            reply = json.loads(TTS_PROC.stdout.readline() or "{}")
            if not reply.get("ok"):
                print(f"[tts] {reply.get('error', 'worker stopped')}", flush=True)
            return bool(reply.get("ok"))
        except (OSError, ValueError) as e:
            print(f"[tts] worker restart: {e}", flush=True)
            try:
                TTS_PROC.kill()
            except Exception:
                pass
            TTS_PROC = None
    return False


def tts_wav(text):
    """Path of a WAV reading `text` in Kazakh, or None if the voice is not installed or fails."""
    text = " ".join(str(text or "").split())[:TTS_MAX]
    if not text or not os.path.isfile(TTS_MODEL):
        return None
    path = os.path.join(TTS_CACHE, hashlib.sha1(("raya1:" + text).encode()).hexdigest() + ".wav")
    if os.path.isfile(path):
        os.utime(path)
        return path
    os.makedirs(TTS_CACHE, exist_ok=True)
    tmp = path + f".{uuid.uuid4().hex}.tmp"
    try:
        with TTS_LOCK:
            ok = tts_render(text, tmp)
        if not ok or not os.path.isfile(tmp) or os.path.getsize(tmp) < 100:
            return None
        os.replace(tmp, path)
    except Exception as e:
        print(f"[tts] {e}", flush=True)
        return None
    finally:
        if os.path.exists(tmp):
            os.remove(tmp)
    clips = [os.path.join(TTS_CACHE, f) for f in os.listdir(TTS_CACHE) if f.endswith(".wav")]
    if len(clips) > TTS_KEEP:
        clips.sort(key=os.path.getmtime)
        for f in clips[: len(clips) - TTS_KEEP]:
            try:
                os.remove(f)
            except OSError:
                pass
    return path


# The AI writes [ЖАЗБА: …] (what a photo shows / what a voice message said); the server keeps it
# as the message's note and removes it from the reply, so later answers still know what was sent.
# Any length, and also when the answer was cut off before the closing bracket: it must never be shown.
NOTE_MARK = re.compile(r"\[(?:ЖАЗБА|NOTE|ЗАПИСЬ)\s*:\s*([^\]]*)(?:\]|\Z)", re.I)
NOTE_MAX = 1500
def lang_of(text):
    """'kk', 'ru' or 'en', as far as the letters show; None when there is nothing to judge by."""
    t = (text or "").lower()
    if re.search("[әғқңөұүһі]", t):
        return "kk"
    if re.search(r"\b(маған|керек|қайда|кайда|бар ма|суретин|корсет|салем|сәлем|емхана|мектеп)", t):
        return "kk"  # Kazakh typed on a Russian keyboard
    if re.search("[а-я]", t):
        return "ru" if re.search("[а-я]{3}", t) else None
    return "en" if len(re.findall("[a-z]{2,}", t)) >= 2 else None


SIGHTS_TEXT = {"kk": "Шымкенттің көрікті жерлері: {}. Қайсысына баратын жолды көрсетейін?",
               "ru": "Достопримечательности Шымкента: {}. К какому месту показать дорогу?",
               "en": "Sights of Shymkent: {}. Which one shall I show you the way to?"}
PHOTO_ASK = re.compile(r"сурет|фото|photo|picture|image", re.I)
NAV_MARK = re.compile(r"\[(?:ЖОЛ|NAV|ПУТЬ)\s*:\s*([^\]]{2,200})\]", re.I)


def is_russian(text):
    t = (text or "").lower()
    return bool(re.search(r"[а-я]", t)) and not re.search(r"[әғқңөұүһі]", t)


def nav_reply(text, voice=False):
    if voice:  # voice mode: the way opens by itself and is read aloud, there is nothing to press
        if is_russian(text):
            return "Хорошо, сейчас найду ближайшее место и поведу вас шаг за шагом, голосом."
        return "Жақсы, қазір ең жақын орынды тауып, жолды қадамма-қадам дауыстап айтамын."
    if is_russian(text):
        return "Хорошо, покажу дорогу. Нажмите кнопку ниже: найду ближайшее место и проведу шаг за шагом."
    return "Жақсы, жол көрсетемін. Төмендегі батырманы басыңыз: ең жақын орынды тауып, қадамма-қадам апарамын."


# A photo taken while walking in voice mode carries where the person is on the route (see nav.js askAboutRoute)
ON_ROUTE = "[Жолдамын:"

# «Call the ambulance»: the AI marks which emergency number, [ШАҚЫРУ: 103]; the phone opens the SOS window on it
SOS_MARK = re.compile(r"\[(?:ШАҚЫРУ|ВЫЗОВ|CALL)\s*:\s*(101|102|103|104|112)\s*\]", re.I)
SOS_WANT = re.compile(r"шақыр|шакыр|вызов|вызва|вызови|позвон|звон|қоңырау шал|call", re.I)
SOS_WHO = [("103", r"жедел жәрдем|жедел жардем|скор|ambulance|дәрігер шақыр"), ("102", r"полиц|police"),
           ("101", r"өрт|орт сөнд|пожар|fire"), ("104", r"газ"), ("112", r"112|құтқару|спасат|спасен|rescue|sos")]


def sos_wanted(text):
    """The emergency number a person asks to call («жедел жәрдем шақыр», «вызови полицию»), or None."""
    t = (text or "").lower()
    if not SOS_WANT.search(t):
        return None
    return next((n for n, w in SOS_WHO if re.search(w, t)), None)


# A place looked up in a live conversation (place_info), kept in its saved line: [ОРЫН: №2 емхана]
PLACE_MARK = re.compile(r"\s*\[ОРЫН\s*:\s*([^\]]{2,200})\]", re.I)

# The AI's follow-up question, shown after the place card: «Көз дәрігері туралы білгіңіз келе ме?»
AFTER_MARK = re.compile(r"\[(?:СҰРАҚ|ВОПРОС|ASK)\s*:\s*([^\]]{2,300})\]", re.I)

# Where each person last was (the phone sends it with a message when it already knows it), so a place
# card is about their city and «the nearest hospital» can be found. Kept in memory only, for 2 hours.
LAST_AT = {}


def remember_at(req_id, at):
    try:
        lat, lon = float(at[0]), float(at[1])
    except (TypeError, ValueError, IndexError, KeyError):
        return
    if 40 < lat < 56 and 46 < lon < 88:  # Kazakhstan
        LAST_AT[req_id] = (lat, lon, time.time())


def last_at(req_id):
    v = LAST_AT.get(req_id)
    return (v[0], v[1]) if v and time.time() - v[2] < 7200 else None


AI_STATE = {}  # req_id -> "running" | "again"
AI_LOCK = threading.Lock()


def schedule_ai(req_id):
    with AI_LOCK:
        state = AI_STATE.get(req_id)
        if state:
            AI_STATE[req_id] = "again"
            return
        AI_STATE[req_id] = "running"
    threading.Thread(target=ai_loop, args=(req_id,), daemon=True).start()


def ai_loop(req_id):
    while True:
        try:
            ai_reply(req_id)
        except Exception:
            traceback.print_exc()
        with AI_LOCK:
            if AI_STATE.get(req_id) == "again":
                AI_STATE[req_id] = "running"
                continue
            AI_STATE.pop(req_id, None)
            return


def ai_reply(req_id):
    with db() as c:
        r = c.execute("SELECT * FROM requests WHERE id=?", (req_id,)).fetchone()
        if not r or not r["ai_enabled"]:
            return
        c.execute("UPDATE requests SET ai_busy=1 WHERE id=?", (req_id,))
    try:
        turns, last_kind = build_turns(req_id)
        if not turns:
            return
        system = load_prompt()
        at = last_at(req_id)
        if at:
            city = nav.CITIES[nav.city_at(*at)]["kk"]
            system += f"\n\nАдам қазір {city} қаласында (телефонының орны бойынша). Қала айтылмаса, сол қаланы айт."
        if r["voice_mode"]:
            system += ("\n\nБұл адам дауыстық режимді қолданады (көзі нашар көруі мүмкін). "
                       "Жауапты дауыстап оқуға ыңғайлы етіп жаз: қысқа сөйлемдер, тізімсіз, эмодзисіз. "
                       "Сурет жіберсе, ондағы маңызды нәрсені анық сипатта.\n"
                       "Бұл режимде жол батырмасыз, өзі ашылады да, дауыстап айтылады. Сондықтан «батырманы басыңыз» деп ЕШҚАШАН айтпа, "
                       "оның орнына «Қазір жолды бастаймын» де ([ЖОЛ: ...] белгісі бұрынғыдай керек).\n"
                       "Хабарламада «[Жолдамын: ...]» болса, адам қазір сол жолмен жаяу келе жатыр, ал сурет оның алдындағы көрініс. "
                       "Суретке қарап, жолды нақты түсіндір: алда не көрінеді, қай жаққа және неше метрден кейін бұрылу керек, "
                       "қандай белгіге (дүкен, банк, ғимарат) қарау керек, алда қауіп бар ма (көлік жолы, баспалдақ, шұңқыр, бағдаршам). "
                       "Метр мен бағытты тек «[Жолдамын: ...]» ішіндегі мәліметтен ал, өзің ойдан шығарма. Суретте белгі көрінбесе, соны айт. "
                       "2–3 қысқа сөйлем. Бұл жағдайда [ЖОЛ: ...] және [ФОТО: ...] жазба.")
        with db() as c:
            unnoted = c.execute(
                "SELECT id FROM messages WHERE req=? AND who='client' AND (photo IS NOT NULL OR voice IS NOT NULL) "
                "AND note IS NULL ORDER BY id DESC LIMIT 3", (req_id,)
            ).fetchall()
        with db() as c:
            asked = c.execute("SELECT text, voice FROM messages WHERE req=? AND who='client' ORDER BY id DESC LIMIT 1", (req_id,)).fetchone()
        lang = None if not asked or asked["voice"] else lang_of(asked["text"])
        if lang == "ru":
            turns[-1]["items"].append(("text", "[Ответь на русском языке.]"))
        elif lang == "en":
            turns[-1]["items"].append(("text", "[Reply in English.]"))
        elif asked and asked["voice"]:
            system += ("\n\nДауыстық хабарлама қай тілде айтылса, сол тілде жауап бер: орысша айтылса — ОТВЕТЬ ПО-РУССКИ, "
                       "ағылшынша айтылса — REPLY IN ENGLISH, қазақша айтылса — қазақша.")
        if unnoted:
            system += ("\n\nСоңғы хабарламада сурет немесе дауыстық хабарлама бар. Жауабыңның ең соңына "
                       "[ЖАЗБА: ...] деп жаз. Дауыстық хабарлама болса: айтылғанын сөзбе-сөз, айтылған тілінде, "
                       "қысқартпай жаз, есім, сан, мекенжай қалмасын. Сурет болса: не көрінетінін бір-екі сөйлеммен жаз. Бұл жазбаны адам көрмейді, тек келесі жауаптарда есте сақтау үшін.")
        order = ["claude", "gemini"] if AI_PRIMARY == "claude" else ["gemini", "claude"]
        if last_kind == "voice":
            order = ["gemini"]  # only Gemini can listen to audio
        text, provider = None, "demo"
        budget = ai_budget()
        if not budget["allowed"]:
            # Over the cap or past its end date: no AI call; the usual "we got it" reply goes out.
            print(f"[ai] budget closed ({budget['reason']}, ${budget['spent']:.2f} of ${budget['budget']:.2f})", flush=True)
            order = []
        for p in order:
            key = GEMINI_KEY if p == "gemini" else CLAUDE_KEY
            if not key:
                continue
            try:
                call = call_gemini if p == "gemini" else call_claude
                text = call(turns, system, req_id)
                if text and unnoted:  # sometimes it only writes down the voice message: ask again for an answer
                    said = " ".join(NOTE_MARK.findall(text)).strip(" .!?\n").lower()
                    body = NOTE_MARK.sub("", text).strip(" .!?\n").lower()
                    if not body or (said and body == said):
                        again = call(turns, system + "\n\nХабарламаны қайталама: оған ЖАУАП бер.", req_id)
                        if again and NOTE_MARK.sub("", again).strip(" .!?\n").lower() not in ("", said):
                            text = again if NOTE_MARK.search(again) else f"{again}\n[ЖАЗБА: {said}]"
                if text:
                    provider = p
                    break
            except Exception as e:
                print(f"[ai] {p} failed for request {req_id}: {e}", flush=True)
        with db() as c:
            last_client = c.execute(
                "SELECT text FROM messages WHERE req=? AND who='client' ORDER BY id DESC LIMIT 1", (req_id,)
            ).fetchone()
        client_text = (last_client["text"] if last_client else "") or ""
        nav_q = None
        if text:
            notes = [x.strip() for x in NOTE_MARK.findall(text) if x.strip()]
            text = NOTE_MARK.sub("", text).strip()
            if notes and unnoted:
                with db() as c:
                    for u in unnoted:
                        c.execute("UPDATE messages SET note=? WHERE id=?", (" ".join(notes)[:NOTE_MAX], u["id"]))
            m = NAV_MARK.search(text)
            if m:
                nav_q = m.group(1).strip()
                text = NAV_MARK.sub("", text).strip()
        photos = None
        sm = SOS_MARK.search(text or "")
        sos_num = sm.group(1) if sm else sos_wanted(client_text)
        text = SOS_MARK.sub("", text or "").strip() or text
        if text:
            am = AFTER_MARK.search(text)
            after = am.group(1).strip() if am else ""
            text = AFTER_MARK.sub("", text).strip()
            pm = PHOTO_MARK.search(text)
            said = client_text or " ".join(notes)
            pq = pm.group(1).strip() if pm else ""
            text = PHOTO_MARK.sub("", text).strip()
            items, street = [], None
            try:  # what the person said first: the AI sometimes drops the number
                if ON_ROUTE not in said:  # a photo of the road while walking: no place pictures
                    if "шымкент қаласы" not in said.lower():
                        items = nav.landmark_photos(said)
                    items = items or nav.sights(said) or nav.landmark_photos(pq) or nav.sights(pq)
                    if not items:
                        street = nav.street_view(said) or nav.street_view(pq)
                    if not items and not street and pq:
                        items = nav.place_photos(pq)
                    if not items and not street and PHOTO_ASK.search(said + " " + pq * bool(pm)):
                        above = nav.aerial_view(said) if nav.place_number(said, nav.category_of(said)) else None
                        above = above or (nav.aerial_view(pq) if pq else None)
                        street = above
            except Exception as e:
                print(f"[ai] place photos failed for request {req_id}: {e}", flush=True)
            if items and items[0].get("name"):  # the tour of sights: name exactly what is shown
                text = SIGHTS_TEXT[lang_of(said) or "kk"].format(", ".join(x["name"] for x in items))
                nav_q = None
            elif street and street.get("instead"):  # «hospital №5»: there is only a clinic with that number
                text = {"kk": "№{0} аурухана табылмады, сондықтан №{0} емхананы көрсетіп тұрмын.",
                        "ru": "Больница №{0} не нашлась, поэтому показываю поликлинику №{0}.",
                        "en": "I could not find hospital №{0}, so this is clinic №{0}."}[lang_of(said) or "kk"].format(street["instead"])
                nav_q = f"№{street['instead']} поликлиника" if nav_q else None
            elif (items or street) and not text:  # the AI only asked for the pictures
                name = nav.landmark_name(said if nav.landmark(said) else pq) if items else street["title"]
                text = f"{name}. " + {"kk": "Сол жаққа жол көрсетейін бе?", "ru": "Показать туда дорогу?",
                                      "en": "Shall I show you the way there?"}[lang_of(said) or "kk"]
            # the place card: facts about the one big place asked about, from the map data
            card = None
            if ON_ROUTE not in said and not (items and items[0].get("name")):
                for q in dict.fromkeys(x for x in (pq, nav_q, said) if x):
                    try:
                        card = nav.place_card(q, last_at(req_id))
                    except Exception as e:
                        print(f"[ai] place card failed for request {req_id}: {e}", flush=True)
                    if card:
                        break
            if card and not items:
                # the picture must be of this very place: a street view or satellite picture found by the
                # words alone may be of the same-numbered clinic in another city
                at_ = (street or {}).get("at")
                aerial = "&t=k&" in (street or {}).get("url", "")
                if not street or aerial or (at_ and nav.dist_m(at_[0], at_[1], card["lat"], card["lon"]) > 300):
                    street = {"title": ", ".join(x for x in (card["name_ru"], card["address"]) if x),
                              "url": f"https://www.google.com/maps?q={card['lat']:.6f},{card['lon']:.6f}&t=k&z=18&hl=ru&output=embed"}
            # the card is shown or not by the site: the AI never promises one
            text = " ".join(x for x in re.split(r"(?<=[.!?])\s+", text) if not re.search(r"карточк|card", x, re.I)) or text
            if card and after:
                card["after"] = after[:300]
            elif after:
                text = f"{text} {after}".strip()
            if items or street or card:
                photos = json.dumps({"items": items, "street": street, "place": card}, ensure_ascii=False)
            elif PHOTO_ASK.search(said) and ON_ROUTE not in said:
                # nothing to show: drop the AI's «here are the pictures» and say so plainly
                kept = [x for x in re.split(r"(?<=[.!?])\s+", text) if not PHOTO_ASK.search(x)]
                sorry = ("Unfortunately, there is no picture of this place yet." if re.search("[a-z]{3}", said, re.I) and not re.search("[а-яәғқңөұүһі]", said, re.I)
                         else "Өкінішке қарай, бұл орынның суреті әзірге жоқ." if re.search("[әғқңөұүһі]", text, re.I)
                         else "К сожалению, фотографии этого места пока нет.")
                text = " ".join([sorry] + kept)
            # «press the button below» must never be said without a button
            if not nav_q and re.search(r"батырма|кнопк|button", text, re.I):
                nav_q = pq or nav.nav_intent(said)
                if not nav_q:
                    text = " ".join(x for x in re.split(r"(?<=[.!?])\s+", text) if not re.search(r"батырма|кнопк|button", x, re.I)) or text
        if sos_num:
            # The app cannot call by itself: the person confirms the call on the phone. Never let the answer say
            # «I am calling», «help is coming»: the truth first, then the AI's own advice (what to do meanwhile).
            false_claim = re.compile(r"шақырып жатырмын|шақырдым|шақырамын|қоңырау шалып жатырмын|қоңырау шалдым|көмек келеді|келе жатыр|"
                                     r"вызываю|вызвал|вызову|звоню|позвонил|приедет|едет|выехал|i am calling|i called|on the way|is coming", re.I)
            kept = [x for x in re.split(r"(?<=[.!?])\s+", text or "") if x and not false_claim.search(x)]
            ru = is_russian(client_text)
            truth = ({"103": "Вызов скорой — 103", "102": "Вызов полиции — 102", "101": "Пожарная — 101", "104": "Газовая служба — 104", "112": "Служба спасения — 112"}[sos_num]
                     + ". Подтвердите звонок на своём телефоне: сам я позвонить не могу.") if ru else (
                     {"103": "Жедел жәрдем — 103", "102": "Полиция — 102", "101": "Өрт сөндіру — 101", "104": "Газ қызметі — 104", "112": "Құтқару қызметі — 112"}[sos_num]
                     + ". Қоңырауды телефоныңыздан өзіңіз растаңыз: мен өзім қоңырау шала алмаймын.")
            text = " ".join([truth] + kept)
        if sos_num:  # the phone opens the SOS window on this number (in voice mode), or shows its call button
            extra = json.loads(photos) if photos else {}
            extra["sos"] = sos_num
            photos = json.dumps(extra, ensure_ascii=False)
            nav_q = None
        tour = bool(photos) and '"name"' in photos
        if not nav_q and not tour:
            nav_q = nav.nav_intent(client_text)
        if ON_ROUTE in client_text:
            nav_q = None  # already on the way: the photo is about this route
        if r["voice_mode"] and text and re.search(r"батырма|кнопк|button", text, re.I):
            text = " ".join(x for x in re.split(r"(?<=[.!?])\s+", text) if not re.search(r"батырма|кнопк|button", x, re.I))
        if not text:
            text = nav_reply(client_text, bool(r["voice_mode"])) if nav_q else fallback_reply(last_kind)
        now = time.time()
        with db() as c:
            cur = c.execute("SELECT ai_enabled, status FROM requests WHERE id=?", (req_id,)).fetchone()
            if not cur or not cur["ai_enabled"]:
                return  # an admin took over while the AI was thinking
            c.execute(
                "INSERT INTO messages(req, who, text, provider, ts, nav, photos) VALUES(?,?,?,?,?,?,?)",
                (req_id, "ai", text[:MAX_TEXT], provider, now, nav_q, photos),
            )
            status = "ai_answered" if cur["status"] == "new" else cur["status"]
            c.execute("UPDATE requests SET status=?, updated=? WHERE id=?", (status, now, req_id))
    finally:
        with db() as c:
            c.execute("UPDATE requests SET ai_busy=0 WHERE id=?", (req_id,))


# ------------------------------------------------------------- admin auth

def make_cookie():
    exp = str(int(time.time()) + COOKIE_DAYS * 86400)
    sig = hmac.new(SECRET, exp.encode(), hashlib.sha256).hexdigest()
    return f"{exp}.{sig}"


def cookie_ok(value):
    try:
        exp, sig = value.split(".", 1)
        good = hmac.new(SECRET, exp.encode(), hashlib.sha256).hexdigest()
        return hmac.compare_digest(sig, good) and int(exp) > time.time()
    except Exception:
        return False


# ---------------------------------------------------------------- helpers

def summarize(r, c):
    last = c.execute("SELECT * FROM messages WHERE req=? ORDER BY id DESC LIMIT 1", (r["id"],)).fetchone()
    first = c.execute(
        "SELECT * FROM messages WHERE req=? AND who='client' ORDER BY id LIMIT 1", (r["id"],)
    ).fetchone()
    kinds = c.execute(
        "SELECT MAX(photo IS NOT NULL) p, MAX(voice IS NOT NULL) v FROM messages WHERE req=? AND who='client'",
        (r["id"],),
    ).fetchone()
    d = row(r)
    d["kind"] = "voice" if kinds["v"] else ("photo" if kinds["p"] else "text")
    if not first and last and last["who"] == "call":
        d["kind"] = "call"  # only a call so far
    d["first_text"] = (first["text"] or "") if first else ""
    d["last"] = row(last)
    return d


def close_call(c, call, status):
    """End a ringing or active call once, and write it into its request's history as a
    message with who='call' and text '<outcome> [seconds]':
    answered (with its length), missed, declined, cancelled (the client hung up first)."""
    if not call or call["status"] not in ("ringing", "active"):
        return
    now = time.time()
    if status == "ended" and call["answered"]:
        outcome = f"answered {int(now - call['answered'])}"
    elif status == "ended":
        outcome = "cancelled"
    else:
        outcome = status  # missed or declined
    c.execute("UPDATE calls SET status=? WHERE id=?", (status, call["id"]))
    if not call["req"]:
        return
    c.execute("INSERT INTO messages(req, who, text, ts) VALUES(?,?,?,?)", (call["req"], "call", outcome, now))
    if outcome.startswith("answered"):
        c.execute(
            "UPDATE requests SET updated=?, status=CASE WHEN status='new' OR status='ai_answered' "
            "THEN 'admin_answered' ELSE status END WHERE id=?", (now, call["req"]))
    else:
        c.execute("UPDATE requests SET updated=?, admin_seen=0 WHERE id=?", (now, call["req"]))


def expire_calls(c):
    for call in c.execute(
        "SELECT * FROM calls WHERE status='ringing' AND created < ?", (time.time() - CALL_RING_SECONDS,)
    ).fetchall():
        close_call(c, call, "missed")


def coord(v):
    try:
        x = float((v or [None])[0])
        return x if math.isfinite(x) and -180 <= x <= 180 else None
    except (TypeError, ValueError):
        return None


# ---------------------------------------------------------------- handler

class Handler(BaseHTTPRequestHandler):
    server_version = "Bagdar/1.0"

    def log_message(self, fmt, *args):
        if os.environ.get("QUIET") != "1":
            super().log_message(fmt, *args)

    # -- responses
    def send_json(self, obj, code=200, headers=None):
        body = json.dumps(obj, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header("content-type", "application/json; charset=utf-8")
        self.send_header("cache-control", "no-store")
        self.send_header("content-length", str(len(body)))
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)

    def err(self, code, msg):
        self.send_json({"error": msg}, code)

    def redirect(self, to):
        self.send_response(302)
        self.send_header("location", to)
        self.send_header("content-length", "0")
        self.end_headers()

    def send_file(self, path, cache=False):
        if not os.path.isfile(path):
            return self.err(404, "not found")
        ctype = mimetypes.guess_type(path)[0] or "application/octet-stream"
        if ctype.startswith("text/") or ctype in ("application/javascript",):
            ctype += "; charset=utf-8"
        with open(path, "rb") as f:
            data = f.read()
        self.send_response(200)
        self.send_header("content-type", ctype)
        self.send_header("content-length", str(len(data)))
        self.send_header("cache-control", "private, max-age=86400" if cache else "no-cache")
        self.send_header("x-content-type-options", "nosniff")
        self.end_headers()
        self.wfile.write(data)

    # -- request parsing
    def body(self):
        n = int(self.headers.get("content-length") or 0)
        if n > MAX_BODY:
            raise ValueError("too large")
        raw = self.rfile.read(n) if n else b"{}"
        return json.loads(raw.decode() or "{}")

    def client_id(self):
        cid = self.headers.get("x-client", "")
        return cid if CLIENT_RE.match(cid) else None

    def is_admin(self):
        for part in (self.headers.get("cookie") or "").split(";"):
            k, _, v = part.strip().partition("=")
            if k == COOKIE and cookie_ok(v):
                return True
        return False

    # -- routing
    def do_GET(self):
        self.route("GET")

    def do_POST(self):
        self.route("POST")

    def route(self, method):
        u = urlparse(self.path)
        p = u.path
        q = parse_qs(u.query)
        try:
            if p == "/u/data" and method == "POST":
                if not usage_key_ok(self.body().get("k")):
                    time.sleep(0.4)
                    return self.err(404, "not found")
                return self.send_json(usage_report())
            if p == "/api/place-photo" and method == "GET":  # <img> cannot send headers: the URL is signed instead
                ref, sig = (q.get("ref") or [""])[0], (q.get("s") or [""])[0]
                if not hmac.compare_digest(sig, nav.photo_sig(ref)):
                    return self.err(403, "bad signature")
                try:
                    path = nav.photo_file(ref, (q.get("w") or ["900"])[0])
                except Exception as e:
                    print(f"[nav] place photo failed: {e}", flush=True)
                    path = None
                return self.send_file(path, cache=True) if path else self.err(404, "no photo")
            if p == "/api/tts" and method == "POST":
                wav = tts_wav(self.body().get("text"))
                if not wav:
                    return self.err(503, "voice not available")
                return self.send_file(wav, cache=True)
            if p.startswith("/api/"):
                return self.client_api(method, p, q)
            if p.startswith("/admin/api/"):
                return self.admin_api(method, p, q)
            if p.startswith("/media/") and method == "GET":
                name = p[len("/media/"):]
                if not re.match(r"^[0-9a-f]{32}\.(jpg|png|webp|wav)$", name):
                    return self.err(404, "not found")
                return self.send_file(os.path.join(MEDIA, name), cache=True)
            if method != "GET":
                return self.err(405, "method not allowed")
            if p in ("/admin", "/admin/"):
                if not self.is_admin():
                    return self.redirect("/admin/login.html")
                return self.send_file(os.path.join(PUBLIC, "admin", "index.html"))
            if p == "/docs" or p.startswith("/docs/"):
                # design + workflow page: private, admin login only
                if not self.is_admin():
                    return self.redirect("/admin/login.html?next=/docs/")
                if p in ("/docs", "/docs/"):
                    return self.send_file(os.path.join(PUBLIC, "docs", "index.html"))
            if p == "/u":
                return self.send_file(os.path.join(PUBLIC, "u.html"))
            if p == "/":
                return self.send_file(os.path.join(PUBLIC, "index.html"))
            full = os.path.normpath(os.path.join(PUBLIC, p.lstrip("/")))
            if not full.startswith(PUBLIC + os.sep):
                return self.err(404, "not found")
            return self.send_file(full)
        except ValueError as e:
            return self.err(400, str(e))
        except Exception:
            traceback.print_exc()
            return self.err(500, "server error")

    # -- client API
    def client_api(self, method, p, q):
        cid = self.client_id()
        if not cid:
            return self.err(400, "missing client id")

        if p == "/api/nearby" and method == "GET":
            qq = ((q.get("q") or [""])[0] or "").strip()[:200]
            lat, lon = coord(q.get("lat")), coord(q.get("lon"))
            if not qq or lat is None or lon is None:
                return self.err(400, "q, lat, lon required")
            places, source, missing = nav.find_places_or_near(qq, lat, lon, 5)
            return self.send_json({"places": places, "source": source, "missing": missing,
                                   "asked": bool(nav.place_number(qq, nav.category_of(qq)) and not missing)})

        if p == "/api/place" and method == "GET":
            # The live conversation's place_info: the facts of one big place, from the map data
            qq = ((q.get("q") or [""])[0] or "").strip()[:200]
            lat, lon = coord(q.get("lat")), coord(q.get("lon"))
            if not qq:
                return self.err(400, "q required")
            try:
                card = nav.place_card(qq, (lat, lon) if lat is not None and lon is not None else None)
            except Exception as e:
                print(f"[live] place_info failed: {e}", flush=True)
                card = None
            return self.send_json({"place": card})

        if p == "/api/route" and method == "POST":
            b = self.body()
            a, dest = b.get("from") or [], b.get("place") or {}
            lat, lon = coord([a[0]] if len(a) == 2 else None), coord([a[1]] if len(a) == 2 else None)
            dlat, dlon = coord([dest.get("lat")]), coord([dest.get("lon")])
            if None in (lat, lon, dlat, dlon):
                return self.err(400, "bad coordinates")
            if nav.dist_m(lat, lon, dlat, dlon) > 60000:
                return self.err(400, "too far")
            clean = {k: str(dest.get(k, ""))[:200] for k in ("name", "name_ru", "address", "levels")}
            try:
                return self.send_json(nav.build_route((lat, lon), (dlat, dlon), clean))
            except Exception as e:
                print(f"[nav] route failed: {e}", flush=True)
                return self.err(502, "route service unavailable")

        if p == "/api/live/start" and method == "POST":
            b = self.body()
            if not GEMINI_KEY:
                return self.err(503, "live off")
            if not ai_budget()["allowed"]:
                return self.err(403, "ai off")
            if not live_allowed(cid):
                return self.err(429, "too many")
            req_id = b.get("req")
            with db() as c:
                ok = req_id and c.execute("SELECT 1 FROM requests WHERE id=? AND client=?", (req_id, cid)).fetchone()
                if not ok:
                    now = time.time()
                    req_id = c.execute(
                        "INSERT INTO requests(client, created, updated, voice_mode) VALUES(?,?,?,?)",
                        (cid, now, now, 1 if b.get("voice_mode") else 0),
                    ).lastrowid
            try:
                token = live_token()
            except Exception as e:
                print(f"[live] token failed: {e}", flush=True)
                return self.err(502, "live unavailable")
            return self.send_json({"token": token, "model": LIVE_MODEL, "req": req_id, "max_seconds": LIVE_MINUTES * 60})

        if p == "/api/live/usage" and method == "POST":
            # What Google reported for the conversation (new tokens since the last report).
            b = self.body()
            nums = [b.get(k, 0) for k in ("in", "audio", "out")]
            if not all(isinstance(n, int) and 0 <= n <= 2_000_000 for n in nums):
                return self.err(400, "bad usage")
            with db() as c:
                ok = c.execute("SELECT 1 FROM requests WHERE id=? AND client=?", (b.get("req"), cid)).fetchone()
            if not ok:
                return self.err(404, "not found")
            if any(nums):
                record_usage(b["req"], "gemini-live", LIVE_MODEL, max(nums[0], nums[1]), nums[1], nums[2])
            return self.send_json({"ok": True, "allowed": ai_budget()["allowed"]})

        if p == "/api/live/end" and method == "POST":
            # The conversation, as words, into the request's history (so the admin can read it).
            b = self.body()
            lines = b.get("lines") or []
            if not isinstance(lines, list) or len(lines) > 400:
                return self.err(400, "bad lines")
            req_id = b.get("req")
            with db() as c:
                r = c.execute("SELECT * FROM requests WHERE id=? AND client=?", (req_id, cid)).fetchone()
                if not r:
                    return self.err(404, "not found")
                now = time.time()
                last_client = ""
                for i, ln in enumerate(lines):
                    who = ln.get("who") if isinstance(ln, dict) else None
                    text = str(ln.get("text") or "").strip()[:MAX_TEXT] if isinstance(ln, dict) else ""
                    if who not in ("client", "ai") or not text:
                        continue
                    nav_q = nav.nav_intent(last_client) if who == "ai" and last_client else None
                    sm = SOS_MARK.search(text) if who == "ai" else None
                    extra = {"sos": sm.group(1)} if sm else {}
                    if sm:
                        text = SOS_MARK.sub("", text).strip() or "Жедел қызметке қоңырау"
                    pm_ = PLACE_MARK.search(text) if who == "ai" else None
                    if pm_:  # the place looked up during the talk: its card in the chat afterwards
                        text = PLACE_MARK.sub("", text).strip() or pm_.group(1)
                        try:
                            card = nav.place_card(pm_.group(1), last_at(req_id))
                        except Exception:
                            card = None
                        if card:
                            extra["place"] = card
                            extra["street"] = {"title": ", ".join(x for x in (card["name_ru"], card["address"]) if x),
                                               "url": f"https://www.google.com/maps?q={card['lat']:.6f},{card['lon']:.6f}&t=k&z=18&hl=ru&output=embed"}
                    sos_photos = json.dumps(extra, ensure_ascii=False) if extra else None
                    m = NAV_MARK.search(text) if who == "ai" else None
                    if m:  # the AI opened the way (show_way): keep it as the chat's «Жол көрсету» button
                        nav_q = m.group(1).strip()
                        text = NAV_MARK.sub("", text).strip() or nav_reply(nav_q, True)
                    if who == "client":
                        last_client = text
                    c.execute(
                        "INSERT INTO messages(req, who, text, provider, ts, nav, photos) VALUES(?,?,?,?,?,?,?)",
                        (req_id, who, text, "live" if who == "ai" else None, now + i * 0.001, nav_q, sos_photos),
                    )
                c.execute(
                    "UPDATE requests SET updated=?, admin_seen=0, status=CASE WHEN status='new' THEN 'ai_answered' ELSE status END WHERE id=?",
                    (now, req_id),
                )
            return self.send_json({"ok": True})

        if p == "/api/requests" and method == "GET":
            with db() as c:
                rs = c.execute(
                    "SELECT * FROM requests r WHERE client=? AND EXISTS(SELECT 1 FROM messages m WHERE m.req=r.id) "
                    "ORDER BY updated DESC LIMIT 50", (cid,)
                ).fetchall()
                return self.send_json({"requests": [summarize(r, c) for r in rs]})

        if p == "/api/requests" and method == "POST":
            b = self.body()
            msg = prepare_message(b)  # validate before creating the request
            now = time.time()
            with db() as c:
                cur = c.execute(
                    "INSERT INTO requests(client, created, updated, voice_mode) VALUES(?,?,?,?)",
                    (cid, now, now, 1 if b.get("voice_mode") else 0),
                )
                req_id = cur.lastrowid
            remember_at(req_id, b.get("at"))
            msg_id = self.add_client_message(req_id, msg)
            return self.send_json({"id": req_id, "message_id": msg_id})

        m = re.match(r"^/api/requests/(\d+)(/messages)?$", p)
        if m:
            req_id = int(m.group(1))
            with db() as c:
                r = c.execute("SELECT * FROM requests WHERE id=? AND client=?", (req_id, cid)).fetchone()
            if not r:
                return self.err(404, "not found")
            if m.group(2) and method == "POST":
                b = self.body()
                if b.get("voice_mode") is not None:
                    with db() as c:
                        c.execute("UPDATE requests SET voice_mode=? WHERE id=?", (1 if b["voice_mode"] else 0, req_id))
                remember_at(req_id, b.get("at"))
                msg_id = self.add_client_message(req_id, prepare_message(b))
                return self.send_json({"ok": True, "message_id": msg_id})
            if not m.group(2) and method == "GET":
                after = int((q.get("after") or ["0"])[0] or 0)
                with db() as c:
                    msgs = c.execute(
                        "SELECT id, who, text, photo, voice, ts, nav, photos FROM messages WHERE req=? AND id>? ORDER BY id",
                        (req_id, after),
                    ).fetchall()
                    r = c.execute("SELECT * FROM requests WHERE id=?", (req_id,)).fetchone()
                return self.send_json({"request": row(r), "messages": [row(x) for x in msgs]})

        if p == "/api/calls" and method == "POST":
            b = self.body()
            offer = b.get("offer")
            if not isinstance(offer, str) or len(offer) > 20000:
                return self.err(400, "bad offer")
            req_id = b.get("req")
            voice_mode = 1 if b.get("voice_mode") else 0
            with db() as c:
                if req_id:
                    ok = c.execute("SELECT 1 FROM requests WHERE id=? AND client=?", (req_id, cid)).fetchone()
                    req_id = req_id if ok else None
                if not req_id:
                    # A call before any message: it starts a request, so it shows in the history.
                    now = time.time()
                    req_id = c.execute(
                        "INSERT INTO requests(client, created, updated, voice_mode) VALUES(?,?,?,?)",
                        (cid, now, now, voice_mode),
                    ).lastrowid
                for old in c.execute(
                    "SELECT * FROM calls WHERE client=? AND status IN ('ringing','active')", (cid,)
                ).fetchall():
                    close_call(c, old, "ended")
                cur = c.execute(
                    "INSERT INTO calls(client, req, created, status, offer, voice_mode) VALUES(?,?,?,?,?,?)",
                    (cid, req_id, time.time(), "ringing", offer, voice_mode),
                )
                return self.send_json({"id": cur.lastrowid, "req": req_id})

        m = re.match(r"^/api/calls/(\d+)(/end|/key)?$", p)
        if m:
            call_id = int(m.group(1))
            with db() as c:
                expire_calls(c)
                call = c.execute("SELECT * FROM calls WHERE id=? AND client=?", (call_id, cid)).fetchone()
                if not call:
                    return self.err(404, "not found")
                if m.group(2) == "/end" and method == "POST":
                    close_call(c, call, "ended")
                    return self.send_json({"ok": True})
                if m.group(2) == "/key" and method == "POST":
                    # The phone keypad: the keys are shown to the admin during the call.
                    key = str(self.body().get("key", ""))
                    if len(key) != 1 or key not in "0123456789*#":
                        return self.err(400, "bad key")
                    if call["status"] in ("ringing", "active"):
                        c.execute("UPDATE calls SET digits=substr(digits || ?, -40) WHERE id=?", (key, call_id))
                    return self.send_json({"ok": True})
                return self.send_json({"status": call["status"], "answer": call["answer"]})

        return self.err(404, "not found")

    def add_client_message(self, req_id, msg):
        text, photo, voice = msg
        now = time.time()
        with db() as c:
            cur = c.execute(
                "INSERT INTO messages(req, who, text, photo, voice, ts) VALUES(?,?,?,?,?,?)",
                (req_id, "client", text, photo, voice, now),
            )
            c.execute("UPDATE requests SET updated=?, admin_seen=0 WHERE id=?", (now, req_id))
            msg_id = cur.lastrowid
        schedule_ai(req_id)
        return msg_id

    # -- admin API
    def admin_api(self, method, p, q):
        if p == "/admin/api/login" and method == "POST":
            b = self.body()
            time.sleep(0.4)  # slow down guessing
            if hmac.compare_digest(str(b.get("password", "")), ADMIN_PASSWORD):
                secure = "; Secure" if self.headers.get("x-forwarded-proto") == "https" else ""
                return self.send_json(
                    {"ok": True},
                    headers={"set-cookie": f"{COOKIE}={make_cookie()}; Path=/; HttpOnly; SameSite=Strict; "
                                           f"Max-Age={COOKIE_DAYS * 86400}{secure}"},
                )
            return self.err(401, "wrong password")
        if p == "/admin/api/logout" and method == "POST":
            return self.send_json({"ok": True}, headers={"set-cookie": f"{COOKIE}=; Path=/; Max-Age=0"})

        if not self.is_admin():
            return self.err(401, "login required")

        if p == "/admin/api/requests" and method == "GET":
            with db() as c:
                rs = c.execute(
                    "SELECT * FROM requests r WHERE EXISTS(SELECT 1 FROM messages m WHERE m.req=r.id) "
                    "ORDER BY updated DESC LIMIT 300"
                ).fetchall()
                return self.send_json({"requests": [summarize(r, c) for r in rs]})

        m = re.match(r"^/admin/api/requests/(\d+)(/messages|/ai|/seen)?$", p)
        if m:
            req_id = int(m.group(1))
            action = m.group(2)
            with db() as c:
                r = c.execute("SELECT * FROM requests WHERE id=?", (req_id,)).fetchone()
            if not r:
                return self.err(404, "not found")
            if action is None and method == "GET":
                with db() as c:
                    msgs = c.execute("SELECT * FROM messages WHERE req=? ORDER BY id", (req_id,)).fetchall()
                    c.execute("UPDATE requests SET admin_seen=1 WHERE id=?", (req_id,))
                return self.send_json({"request": row(r), "messages": [row(x) for x in msgs]})
            if action == "/messages" and method == "POST":
                text = (self.body().get("text") or "").strip()[:MAX_TEXT]
                if not text:
                    return self.err(400, "empty message")
                now = time.time()
                with db() as c:
                    c.execute(
                        "INSERT INTO messages(req, who, text, ts) VALUES(?,?,?,?)", (req_id, "admin", text, now)
                    )
                    # A person has stepped in: the AI stops on this request.
                    c.execute(
                        "UPDATE requests SET status='admin_answered', ai_enabled=0, updated=?, admin_seen=1 WHERE id=?",
                        (now, req_id),
                    )
                return self.send_json({"ok": True})
            if action == "/ai" and method == "POST":
                on = 1 if self.body().get("enabled") else 0
                with db() as c:
                    c.execute("UPDATE requests SET ai_enabled=? WHERE id=?", (on, req_id))
                return self.send_json({"ok": True, "ai_enabled": on})

        if p == "/admin/api/calls" and method == "GET":
            with db() as c:
                expire_calls(c)
                calls = c.execute(
                    "SELECT id, client, req, created, status, offer, voice_mode, digits FROM calls "
                    "WHERE status IN ('ringing','active') ORDER BY id"
                ).fetchall()
                return self.send_json({"calls": [row(x) for x in calls], "now": time.time()})

        m = re.match(r"^/admin/api/calls/(\d+)/(answer|decline|end)$", p)
        if m and method == "POST":
            call_id, action = int(m.group(1)), m.group(2)
            with db() as c:
                call = c.execute("SELECT * FROM calls WHERE id=?", (call_id,)).fetchone()
                if not call:
                    return self.err(404, "not found")
                if action == "answer":
                    answer = self.body().get("answer")
                    if call["status"] != "ringing":
                        return self.err(409, "call is no longer ringing")
                    if not isinstance(answer, str) or len(answer) > 20000:
                        return self.err(400, "bad answer")
                    c.execute(
                        "UPDATE calls SET status='active', answer=?, answered=? WHERE id=?", (answer, time.time(), call_id)
                    )
                else:
                    close_call(c, call, "declined" if action == "decline" else "ended")
            return self.send_json({"ok": True})

        m = re.match(r"^/admin/api/calls/(\d+)$", p)
        if m and method == "GET":
            with db() as c:
                call = c.execute("SELECT id, status FROM calls WHERE id=?", (int(m.group(1)),)).fetchone()
            return self.send_json(row(call) or {"status": "ended"})

        return self.err(404, "not found")


def main():
    init_db()
    migrate()
    with db() as c:
        c.execute("UPDATE requests SET ai_busy=0")
    ai = []
    if GEMINI_KEY:
        ai.append(f"Gemini ({GEMINI_MODEL})")
    if CLAUDE_KEY:
        ai.append(f"Claude ({CLAUDE_MODEL})")
    print(f"Bagdar on http://{HOST}:{PORT}  admin: /admin/  places: {len(nav.PLACES)}", flush=True)
    print("AI: " + (", ".join(ai) if ai else "no keys set, demo replies"), flush=True)
    # load the Kazakh voice now, so the first person in voice mode does not wait ~3 s
    threading.Thread(target=tts_wav, args=("Сәлеметсіз бе!",), daemon=True).start()
    ThreadingHTTPServer((HOST, PORT), Handler).serve_forever()


if __name__ == "__main__":
    main()
