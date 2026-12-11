"""Navigation for Бағдар: nearest place search + walking route with plain
step-by-step directions (Kazakh and Russian) that mention landmarks.

Python standard library only.
- Places: places/shymkent.json (OpenStreetMap data, cut out for Shymkent).
  If DGIS_API_KEY is set, 2GIS search is tried first.
- Routes: free OSRM walking router (routing.openstreetmap.de).
"""
import json
import math
import os
import re
import urllib.parse
import urllib.request

APP = os.path.dirname(os.path.abspath(__file__))
PLACES_FILE = os.path.join(APP, "places", "shymkent.json")
DGIS_KEY = os.environ.get("DGIS_API_KEY", "")
OSRM = os.environ.get("OSRM_URL", "https://routing.openstreetmap.de/routed-foot/route/v1/foot")
UA = "Bagdar/1.0 (help website)"

try:
    with open(PLACES_FILE, encoding="utf-8") as f:
        PLACES = json.load(f)
except FileNotFoundError:
    PLACES = []

# ------------------------------------------------------------- categories
# (keywords in Kazakh/Russian, matching OSM tags, Kazakh label, Russian label)
CATS = [
    (["аурухана", "ауруха", "больниц", "госпитал", "травмпункт", "жедел жәрдем", "скорая", "перзентхана", "роддом"],
     ["amenity=hospital", "healthcare=hospital"], "Аурухана", "Больница"),
    (["емхана", "поликлиник", "клиник", "дәрігер", "врач", "медпункт", "медицин"],
     ["amenity=clinic", "amenity=doctors", "healthcare=clinic", "healthcare=doctor", "healthcare=centre"], "Емхана", "Поликлиника"),
    (["дәріхана", "дәрі", "аптек"], ["amenity=pharmacy", "healthcare=pharmacy", "shop=chemist"], "Дәріхана", "Аптека"),
    (["полиция", "полиц", "милиц", "учаск"], ["amenity=police"], "Полиция", "Полиция"),
    (["баспана", "түнейтін", "түнеу", "приют", "ночлег", "кризис", "шелтер", "жатақхана", "общежит", "панажай"],
     ["amenity=shelter", "amenity=social_facility", "social_facility", "tourism=hostel"], "Баспана", "Приют / жильё"),
    (["хқко", "цон", "халыққа қызмет", "әкімдік", "акимат"],
     ["office=government", "amenity=townhall", "@ЦОН", "@ХҚКО", "@халыққа қызмет"], "ХҚКО / мемлекеттік мекеме", "ЦОН / госучреждение"),
    (["банкомат", "банк", "kaspi", "каспи", "ақша"], ["amenity=atm", "amenity=bank"], "Банк / банкомат", "Банк / банкомат"),
    (["дүкен", "магазин", "азық", "продукт", "супермаркет", "маркет"],
     ["shop=supermarket", "shop=convenience", "shop=grocery", "shop=mall"], "Дүкен", "Магазин"),
    (["мешіт", "мечет", "намаз"], ["amenity=place_of_worship"], "Мешіт", "Мечеть"),
    (["мектеп", "школ"], ["amenity=school"], "Мектеп", "Школа"),
    (["балабақша", "детсад", "детский сад"], ["amenity=kindergarten"], "Балабақша", "Детский сад"),
    (["кафе", "асхана", "столов", "ресторан", "тамақ", "поесть", "еда"],
     ["amenity=cafe", "amenity=restaurant", "amenity=fast_food"], "Кафе / асхана", "Кафе / столовая"),
    (["дәретхана", "туалет", "ажетхана"], ["amenity=toilets"], "Дәретхана", "Туалет"),
    (["пошта", "почт", "казпочт"], ["amenity=post_office"], "Пошта", "Почта"),
    (["жанармай", "азс", "заправк"], ["amenity=fuel"], "Жанармай бекеті", "АЗС"),
    (["қонақүй", "гостиниц", "отель", "хостел"], ["tourism=hotel", "tourism=hostel", "tourism=guest_house"], "Қонақүй", "Гостиница"),
    (["базар", "рынок"], ["amenity=marketplace"], "Базар", "Рынок"),
    (["өрт", "пожар"], ["amenity=fire_station"], "Өрт сөндіру бөлімі", "Пожарная часть"),
    (["вокзал", "автовокзал", "аялдама", "остановк"],
     ["amenity=bus_station", "railway=station", "public_transport=station", "public_transport=platform"], "Вокзал / аялдама", "Вокзал / остановка"),
    (["саябақ", "парк"], ["leisure=park"], "Саябақ", "Парк"),
]

# Clearly about getting somewhere: enough on their own (a place name may follow).
NAV_WORDS = [
    "қайда", "қалай бар", "қалай жет", "жол көрсет", "жолды көрсет", "ең жақын", "апарыңыз", "апаршы", "қай жерде",
    "где ", "где?", "как пройти", "как дойти", "как добраться", "ближайш", "маршрут", "покажи дорогу", "проведи",
]
# Everyday words ("I'm looking for", "I need"): count only together with a place type,
# so «жұмыс іздеп жүрмін» (looking for a job) does not open the map.
WEAK_WORDS = [
    "жақын", "барғым", "бару керек", "баруым керек", "табу керек", "іздеп жүрмін", "тауып бер", "қалай табам",
    "рядом", "нужно попасть", "мне нужна", "мне нужен", "мне нужно в", "найти", "как найти", "дорогу",
]

STOP = set("мен маған керек қайда жақын ең қалай бар барам жол көрсет көрсетіңіз бар ма бір осы мына "
           "где как мне нужно нужна нужен ближайший ближайшая ближайшее рядом пройти дойти добраться "
           "найти покажи дорогу маршрут до в на к и пожалуйста өтінемін".split())


def low(s):
    return (s or "").lower().replace("ё", "е")


_TR = dict(zip("абвгдеёжзийклмнопрстуфхцчшщъыьэюяәғқңөұүһі",
               ["a", "b", "v", "g", "d", "e", "e", "zh", "z", "i", "i", "k", "l", "m", "n", "o", "p", "r", "s", "t",
                "u", "f", "h", "ts", "ch", "sh", "sh", "", "y", "", "e", "yu", "ya", "a", "g", "q", "n", "o", "u",
                "u", "h", "i"]))


def translit(s):
    """Cyrillic (Kazakh/Russian) to Latin, so «Шымкент Плаза» also finds «Shymkent Plaza»."""
    return "".join(_TR.get(ch, ch) for ch in s)


def nav_intent(text):
    """Return a search query if the person asks for the way somewhere, else None."""
    t = " " + low(text) + " "
    has_cat = category_of(t) is not None
    if any(w in t for w in WEAK_WORDS) and has_cat:
        return text.strip()[:200]
    if not any(w in t for w in NAV_WORDS):
        return None
    if has_cat:
        return text.strip()[:200]
    words = [w for w in re.findall(r"[\wәғқңөұүһі-]{3,}", t) if w not in STOP]
    return text.strip()[:200] if words else None


def category_of(q):
    q = low(q)
    for i, (kws, _, _, _) in enumerate(CATS):
        if any(k in q for k in kws):
            return i
    return None


def tag_match(p, matchers):
    c = p.get("c", "")
    names = low(" ".join(p.get(k, "") for k in ("n", "kk", "ru")))
    for m in matchers:
        if m.startswith("@"):
            if low(m[1:]) in names:
                return True
        elif "=" in m:
            if c == m:
                return True
        elif c.startswith(m + "="):
            return True
    return False


def dist_m(a_lat, a_lon, b_lat, b_lon):
    r = 6371000.0
    p1, p2 = math.radians(a_lat), math.radians(b_lat)
    dp, dl = p2 - p1, math.radians(b_lon - a_lon)
    h = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * r * math.asin(math.sqrt(h))


def bearing(a_lat, a_lon, b_lat, b_lon):
    p1, p2 = math.radians(a_lat), math.radians(b_lat)
    dl = math.radians(b_lon - a_lon)
    x = math.sin(dl) * math.cos(p2)
    y = math.cos(p1) * math.sin(p2) - math.sin(p1) * math.cos(p2) * math.cos(dl)
    return (math.degrees(math.atan2(x, y)) + 360) % 360


def place_out(p, lat, lon, cat_idx):
    addr = " ".join(x for x in (p.get("st", ""), p.get("hn", "")) if x)
    name = p.get("kk") or p.get("n") or p.get("ru") or ""
    name_ru = p.get("ru") or p.get("n") or p.get("kk") or ""
    ci = cat_idx if cat_idx is not None else category_of_place(p)
    return {
        "name": name, "name_ru": name_ru,
        "cat_kk": CATS[ci][2] if ci is not None else "", "cat_ru": CATS[ci][3] if ci is not None else "",
        "lat": p["lat"], "lon": p["lon"], "address": addr,
        "phone": p.get("ph", ""), "hours": p.get("oh", ""), "levels": p.get("lv", ""),
        "dist": round(dist_m(lat, lon, p["lat"], p["lon"])),
    }


def category_of_place(p):
    for i, (_, matchers, _, _) in enumerate(CATS):
        if tag_match(p, matchers):
            return i
    return None


def search_osm(q, lat, lon, limit):
    ci = category_of(q)
    if ci is not None:
        matchers = CATS[ci][1]
        hits = [p for p in PLACES if tag_match(p, matchers)]
    else:
        words = [w for w in re.findall(r"[\wәғқңөұүһі-]{3,}", low(q)) if w not in STOP]
        if not words:
            return []
        stems = [w[:max(4, len(w) - 2)] for w in words]
        lat_stems = [translit(w) for w in stems]
        hits = []
        for p in PLACES:
            names = low(" ".join(p.get(k, "") for k in ("n", "kk", "ru", "br", "en")))
            if not names:
                continue
            if all(w in names for w in stems) or all(w in names for w in lat_stems):
                hits.append(p)
    hits.sort(key=lambda p: dist_m(lat, lon, p["lat"], p["lon"]))
    out, seen = [], set()
    for p in hits:
        key = (low(p.get("n", "")), round(p["lat"], 3), round(p["lon"], 3))
        if key in seen:
            continue
        seen.add(key)
        out.append(place_out(p, lat, lon, ci))
        if len(out) >= limit:
            break
    return out


def search_2gis(q, lat, lon, limit):
    params = urllib.parse.urlencode({
        "q": q, "point": f"{lon},{lat}", "radius": 20000, "sort": "distance",
        "fields": "items.point,items.address,items.contact_groups,items.schedule,items.rubrics",
        "page_size": limit, "locale": "ru_KZ", "key": DGIS_KEY,
    })
    req = urllib.request.Request("https://catalog.api.2gis.com/3.0/items?" + params, headers={"user-agent": UA})
    with urllib.request.urlopen(req, timeout=10) as r:
        d = json.loads(r.read().decode())
    out = []
    for it in (d.get("result") or {}).get("items", []):
        pt = it.get("point")
        if not pt:
            continue
        p = {"lat": pt["lat"], "lon": pt["lon"], "n": it.get("name", ""), "st": it.get("address_name", "")}
        o = place_out(p, lat, lon, category_of(q))
        out.append(o)
    out.sort(key=lambda x: x["dist"])
    return out[:limit]


def find_places(q, lat, lon, limit=5):
    if DGIS_KEY:
        try:
            r = search_2gis(q, lat, lon, limit)
            if r:
                return r, "2gis"
        except Exception as e:  # fall back to our own data
            print(f"[nav] 2gis search failed: {e}", flush=True)
    return search_osm(q, lat, lon, limit), "osm"


# ------------------------------------------------------------- place photos (Google Places)
# Needs GOOGLE_PLACES_API_KEY (a Google Cloud key with "Places API (New)" enabled).
# Without it, photos are simply not offered. Lookups are cached on disk, and capped per day.
import hashlib, re, threading, time as _time

PLACES_KEY = os.environ.get("GOOGLE_PLACES_API_KEY", "")
PHOTO_DIR = os.path.join(os.environ.get("DATA_DIR", os.path.join(APP, "data")), "placephotos")
PHOTO_DAILY_LIMIT = int(os.environ.get("PLACES_DAILY_LIMIT", "300"))  # Google lookups per day
PHOTO_REF_RE = re.compile(r"^places/[A-Za-z0-9_-]+/photos/[A-Za-z0-9_-]+$")
_photo_lock = threading.Lock()
_photo_count = {"day": "", "n": 0}


def _photo_budget_ok():
    day = _time.strftime("%Y-%m-%d")
    with _photo_lock:
        if _photo_count["day"] != day:
            _photo_count.update(day=day, n=0)
        if _photo_count["n"] >= PHOTO_DAILY_LIMIT:
            return False
        _photo_count["n"] += 1
        return True


def _google(url, body=None, mask=None):
    headers = {"x-goog-api-key": PLACES_KEY, "user-agent": UA}
    data = None
    if body is not None:
        data = json.dumps(body).encode()
        headers["content-type"] = "application/json"
        headers["x-goog-fieldmask"] = mask
    req = urllib.request.Request(url, data=data, headers=headers)
    return urllib.request.urlopen(req, timeout=12)


CITY = (42.3417, 69.5901)  # Shymkent centre


def place_photos(query, limit=6):
    """Photos of the place the AI named (searched around Shymkent). Returns a list of {url}."""
    query = (query or "").strip()
    if not PLACES_KEY or not query:
        return []
    os.makedirs(PHOTO_DIR, exist_ok=True)
    cache = os.path.join(PHOTO_DIR, hashlib.sha1(low(query).encode()).hexdigest() + ".json")
    if os.path.exists(cache) and _time.time() - os.path.getmtime(cache) < 14 * 86400:
        with open(cache, encoding="utf-8") as f:
            return [{"url": photo_url(r)} for r in json.load(f)[:limit]]
    if not _photo_budget_ok():
        return []
    body = {"textQuery": query + " Шымкент", "maxResultCount": 1, "languageCode": "ru",
            "locationBias": {"circle": {"center": {"latitude": CITY[0], "longitude": CITY[1]}, "radius": 30000.0}}}
    with _google("https://places.googleapis.com/v1/places:searchText", body, "places.location,places.photos") as r:
        d = json.loads(r.read().decode())
    refs = []
    for pl in d.get("places", [])[:1]:
        loc = pl.get("location") or {}
        if "latitude" in loc and dist_m(CITY[0], CITY[1], loc["latitude"], loc["longitude"]) > 40000:
            continue  # not in Shymkent
        refs = [ph["name"] for ph in pl.get("photos", [])[:8]]
    with open(cache, "w", encoding="utf-8") as f:
        json.dump(refs, f)
    return [{"url": photo_url(r)} for r in refs[:limit]]


def photo_sig(ref):
    import hmac
    return hmac.new(("bagdar-photo|" + PLACES_KEY).encode(), ref.encode(), "sha256").hexdigest()[:20]


def photo_url(ref):
    return "/api/place-photo?ref=" + urllib.parse.quote(ref, safe="") + "&s=" + photo_sig(ref)


def photo_file(ref, width=900):
    """Path of the cached image for a photo reference, fetching it from Google the first time."""
    if not PLACES_KEY or not PHOTO_REF_RE.match(ref or ""):
        return None
    width = max(200, min(1600, int(width)))
    path = os.path.join(PHOTO_DIR, hashlib.sha1(f"{ref}|{width}".encode()).hexdigest() + ".jpg")
    if os.path.exists(path):
        return path
    os.makedirs(PHOTO_DIR, exist_ok=True)
    with _google(f"https://places.googleapis.com/v1/{ref}/media?maxWidthPx={width}") as r:
        data = r.read()
        if not r.headers.get("content-type", "").startswith("image/"):
            return None
    with open(path, "wb") as f:
        f.write(data)
    return path


# ------------------------------------------------------------- directions
TURN = {
    "left": ("солға бұрылыңыз", "поверните налево"),
    "right": ("оңға бұрылыңыз", "поверните направо"),
    "slight left": ("сәл солға қарай жүріңіз", "держитесь левее"),
    "slight right": ("сәл оңға қарай жүріңіз", "держитесь правее"),
    "sharp left": ("күрт солға бұрылыңыз", "резко поверните налево"),
    "sharp right": ("күрт оңға бұрылыңыз", "резко поверните направо"),
    "straight": ("тура жүре беріңіз", "идите прямо"),
    "uturn": ("кері бұрылыңыз", "развернитесь"),
}
COMPASS_KK = ["солтүстікке", "солтүстік-шығысқа", "шығысқа", "оңтүстік-шығысқа", "оңтүстікке", "оңтүстік-батысқа", "батысқа", "солтүстік-батысқа"]
COMPASS_RU = ["на север", "на северо-восток", "на восток", "на юго-восток", "на юг", "на юго-запад", "на запад", "на северо-запад"]


def fmt_dist(m, lang):
    m = int(round(m))
    if m >= 1000:
        km = f"{m / 1000:.1f}".replace(".", ",")
        return f"{km} км"
    m = max(10, int(round(m / 10.0)) * 10)
    return f"{m} м"


def landmark_near(lat, lon, heading, exclude=None, radius=55):
    """Nearest named place to a point, with which side it is on."""
    best, bd = None, radius
    for p in PLACES:
        if abs(p["lat"] - lat) > 0.0006 or abs(p["lon"] - lon) > 0.0008:
            continue
        if not (p.get("n") or p.get("kk")):
            continue
        if exclude and p is exclude:
            continue
        c = p.get("c", "")
        if c.startswith("place=") or c.startswith("public_transport=platform"):
            continue
        d = dist_m(lat, lon, p["lat"], p["lon"])
        # prefer well-known things: shops, amenities, named buildings
        score = d - (10 if c.startswith(("shop=", "amenity=", "building=")) else 0)
        if score < bd:
            best, bd = p, score
    if not best:
        return None
    side = None
    if heading is not None:
        rel = (bearing(lat, lon, best["lat"], best["lon"]) - heading + 360) % 360
        side = "right" if 20 < rel < 160 else ("left" if 200 < rel < 340 else None)
    return {"name": best.get("kk") or best.get("n"), "name_ru": best.get("ru") or best.get("n"), "side": side}


def landmark_text(lm):
    if not lm:
        return "", ""
    side_kk = {"left": "сол жақта ", "right": "оң жақта "}.get(lm["side"], "")
    side_ru = {"left": " (слева)", "right": " (справа)"}.get(lm["side"], "")
    return (f"Белгі: {side_kk}«{lm['name']}»", f"Ориентир: «{lm['name_ru']}»{side_ru}")


def street_part(name, lang):
    if not name:
        return ""
    return f" — {name}" if lang == "kk" else f" на {name}"


def osrm_route(a, b):
    url = f"{OSRM}/{a[1]:.6f},{a[0]:.6f};{b[1]:.6f},{b[0]:.6f}?steps=true&overview=full&geometries=geojson"
    req = urllib.request.Request(url, headers={"user-agent": UA})
    with urllib.request.urlopen(req, timeout=15) as r:
        d = json.loads(r.read().decode())
    if d.get("code") != "Ok" or not d.get("routes"):
        raise RuntimeError("no route")
    return d["routes"][0]


def build_route(a, b, dest=None):
    """a, b: (lat, lon). dest: place dict from find_places (optional)."""
    r = osrm_route(a, b)
    raw = r["legs"][0]["steps"]
    steps = []
    # first instruction: which way to start walking
    first = raw[0]
    b0 = first["maneuver"].get("bearing_after", 0)
    ci = int(((b0 + 22.5) % 360) // 45)
    lm = landmark_near(first["maneuver"]["location"][1], first["maneuver"]["location"][0], b0)
    lk, lr = landmark_text(lm)
    steps.append({
        "lat": first["maneuver"]["location"][1], "lon": first["maneuver"]["location"][0],
        "type": "depart", "mod": "straight", "dist": round(first["distance"]),
        "kk": f"{COMPASS_KK[ci].capitalize()} қарай жүріңіз{street_part(first.get('name'), 'kk')}",
        "ru": f"Идите {COMPASS_RU[ci]}{street_part(first.get('name'), 'ru')}",
        "lm_kk": lk, "lm_ru": lr,
    })
    last_lm = lm["name"] if lm else None
    for i in range(1, len(raw)):
        s = raw[i]
        m = s["maneuver"]
        if m["type"] == "arrive":
            break
        mod = m.get("modifier", "straight")
        if mod in ("straight", "slight left", "slight right"):
            # nothing to decide for the walker: part of the same straight stretch
            steps[-1]["dist"] += round(s["distance"])
            continue
        kk, ru = TURN.get(mod, TURN["straight"])
        street_kk, street_ru = street_part(s.get("name"), "kk"), street_part(s.get("name"), "ru")
        if steps[-1]["dist"] < 15 and len(steps) > 1:
            # two turns a few steps apart: say them together
            prev = steps[-1]
            prev["kk"] += f", сосын бірден {kk}{street_kk}"
            prev["ru"] += f", затем сразу {ru[0].lower() + ru[1:]}{street_ru}"
            prev["dist"] = round(s["distance"])
            prev["mod2"] = mod
            continue
        lat, lon = m["location"][1], m["location"][0]
        lm = landmark_near(lat, lon, m.get("bearing_before"))
        if lm and lm["name"] == last_lm:
            lm = None
        if lm:
            last_lm = lm["name"]
        lk, lr = landmark_text(lm)
        steps.append({
            "lat": lat, "lon": lon, "type": m["type"], "mod": mod, "dist": round(s["distance"]),
            "kk": f"Келесі қиылыста {kk}{street_kk}",
            "ru": f"На следующем перекрёстке {ru[0].lower() + ru[1:]}{street_ru}",
            "lm_kk": lk, "lm_ru": lr,
        })
    # the distance shown with each turn is the walk before reaching it
    for i in range(1, len(steps)):
        steps[i]["before"] = steps[i - 1]["dist"]
    last = raw[-1]["maneuver"]
    side = last.get("modifier", "")
    return {
        "distance": round(r["distance"]),
        "duration": round(r["distance"] / 1.25),  # ~4.5 km/h walking
        "line": [[c[1], c[0]] for c in r["geometry"]["coordinates"]],
        "steps": steps,
        "arrive": arrival_text(b, dest, side),
    }


def arrival_text(b, dest, side):
    lat, lon = b
    bld = None
    bd = 45
    for p in PLACES:
        if abs(p["lat"] - lat) > 0.0005 or abs(p["lon"] - lon) > 0.0007:
            continue
        if not p.get("lv"):
            continue
        d = dist_m(lat, lon, p["lat"], p["lon"])
        if d < bd:
            bld, bd = p, d
    levels = (dest or {}).get("levels") or (bld or {}).get("lv") or ""
    try:
        levels = str(int(float(str(levels).split(";")[0])))
    except ValueError:
        levels = ""
    name = (dest or {}).get("name", "")
    name_ru = (dest or {}).get("name_ru", name)
    side_kk = {"left": "Ғимарат сол жағыңызда.", "right": "Ғимарат оң жағыңызда."}.get(side, "")
    side_ru = {"left": "Здание слева от вас.", "right": "Здание справа от вас."}.get(side, "")
    if levels:
        kk = f"{levels} қабатты ғимаратты іздеңіз"
        ru = f"Ищите {levels}-этажное здание"
    else:
        kk, ru = "Ғимаратты іздеңіз", "Ищите здание"
    if name:
        kk += f", «{name}» жазуы болуы мүмкін."
        ru += f" с вывеской «{name_ru}»."
    else:
        kk += "."
        ru += "."
    addr = (dest or {}).get("address", "")
    if addr:
        kk += f" Мекенжайы: {addr}."
        ru += f" Адрес: {addr}."
    return {"kk": (kk + " " + side_kk).strip(), "ru": (ru + " " + side_ru).strip()}
