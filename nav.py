"""Navigation for Бағдар: nearest place search + walking route with plain
step-by-step directions (Kazakh and Russian) that mention landmarks.

Python standard library only.
- Places: places/<city>.json (OpenStreetMap data, cut out for each city: Shymkent, Almaty).
  The city is the one nearest the person, or the one their words name.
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
DGIS_KEY = os.environ.get("DGIS_API_KEY", "")
OSRM = os.environ.get("OSRM_URL", "https://routing.openstreetmap.de/routed-foot/route/v1/foot")
UA = "Bagdar/1.0 (help website)"

# The cities Бағдар knows. «words»: how people write the city's name (any case, any form).
CITIES = {
    "shymkent": {"center": (42.3417, 69.5901), "kk": "Шымкент", "ru": "Шымкент",
                 "words": ("шымкент", "чимкент", "shymkent", "chimkent")},
    "almaty": {"center": (43.2383, 76.9453), "kk": "Алматы", "ru": "Алматы",
               "words": ("алматы", "алмата", "almaty", "alma-ata", "алма-ата")},
}
PLACES_BY_CITY = {}
for _city in CITIES:
    try:
        with open(os.path.join(APP, "places", f"{_city}.json"), encoding="utf-8") as f:
            PLACES_BY_CITY[_city] = json.load(f)
    except FileNotFoundError:
        PLACES_BY_CITY[_city] = []
PLACES = [p for _c in CITIES for p in PLACES_BY_CITY[_c]]

# ------------------------------------------------------------- categories
# (keywords in Kazakh/Russian, matching OSM tags, Kazakh label, Russian label)
CATS = [
    (["аурухана", "ауруха", "больниц", "госпитал", "травмпункт", "жедел жәрдем", "скорая", "перзентхана", "роддом", "перинаталь", "hospi"],
     ["amenity=hospital", "healthcare=hospital"], "Аурухана", "Больница"),
    (["емхана", "поликлиник", "клиник", "дәрігер", "врач", "медпункт", "медицин", "clinic"],
     ["amenity=clinic", "amenity=doctors", "healthcare=clinic", "healthcare=doctor", "healthcare=centre"], "Емхана", "Поликлиника"),
    (["дәріхана", "дәрі", "аптек", "pharmac"], ["amenity=pharmacy", "healthcare=pharmacy", "shop=chemist"], "Дәріхана", "Аптека"),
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
    "where is", "how to get", "how do i get", "nearest", "directions to", "way to",
]
# Everyday words ("I'm looking for", "I need"): count only together with a place type,
# so «жұмыс іздеп жүрмін» (looking for a job) does not open the map.
WEAK_WORDS = [
    "жақын", "барғым", "бару керек", "баруым керек", "табу керек", "іздеп жүрмін", "тауып бер", "қалай табам",
    "рядом", "нужно попасть", "мне нужна", "мне нужен", "мне нужно в", "найти", "как найти", "дорогу",
]

STOP = set("мен маған керек қайда жақын ең қалай бар барам жол көрсет көрсетіңіз бар ма бір осы мына "
           "где как мне нужно нужна нужен ближайший ближайшая ближайшее рядом пройти дойти добраться "
           "найти покажи дорогу маршрут до в на к и пожалуйста өтінемін "
           # asking about a place, not part of its name
           "туралы айт айтшы айтыңыз айтып айтып берші берші беріңіз беріңізші көрсетші көрсетіңізші білгім келеді "
           "ақпарат мәлімет қандай қай деген расскажи про об о покажи информация информацию что такое где находится".split())


def low(s):
    return (s or "").lower().replace("ё", "е")


_TR = dict(zip("абвгдеёжзийклмнопрстуфхцчшщъыьэюяәғқңөұүһі",
               ["a", "b", "v", "g", "d", "e", "e", "zh", "z", "i", "i", "k", "l", "m", "n", "o", "p", "r", "s", "t",
                "u", "f", "h", "ts", "ch", "sh", "sh", "", "y", "", "e", "yu", "ya", "a", "g", "q", "n", "o", "u",
                "u", "h", "i"]))


_FOLD = str.maketrans("әғқңөұүһі", "агкноууhи", "-‐–— ")


def fold(s):
    """Spelling that Kazakh and Russian names share: «Көктөбе» and «Кок-Тобе» both read «коктобе»."""
    return low(s).translate(_FOLD)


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
    """The kind of place asked for. A keyword counts only at the start of a word: «еда» (food) is not
    in «педагогикалық», «дәрі» is in «дәріхана»."""
    q = low(q)
    for i, (kws, _, _, _) in enumerate(CATS):
        if any(re.search(r"(?<![\wәғқңөұүһі])" + re.escape(k), q) for k in kws):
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


def city_at(lat, lon):
    """The city nearest a point."""
    return min(CITIES, key=lambda c: dist_m(lat, lon, *CITIES[c]["center"]))


def city_in_text(text):
    """The city the words name, or None."""
    t = low(text)
    return next((c for c, v in CITIES.items() if any(w in t for w in v["words"])), None)


def city_places(lat, lon):
    return PLACES_BY_CITY[city_at(lat, lon)]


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
        "tag": p.get("c", ""), "web": p.get("web", ""), "kind_ru": p.get("kind", ""),
        "hours_kk": p.get("hours_kk", ""), "hours_ru": p.get("hours_ru", ""),
    }


def category_of_place(p):
    for i, (_, matchers, _, _) in enumerate(CATS):
        if tag_match(p, matchers):
            return i
    return None


# «№2 емхана», «2-ші аурухана», «больница номер 2», «екінші емхана»: the person means that one, not the nearest.
_ORDINALS = {w: str(i) for i, w in enumerate("first second third fourth fifth sixth seventh eighth ninth tenth".split(), 1)}
_ORDINALS["бизнес"] = "5"  # how «бесінші емхана» is often heard; there is no «business clinic»
for _n, _w in enumerate(["бірінші первая первой первую первый", "екінші вторая второй вторую", "үшінші третья третьей третью третий",
                         "төртінші четвертая четвертой четвертую четвертый", "бесінші пятая пятой пятую пятый",
                         "алтыншы шестая шестой шестую", "жетінші седьмая седьмой седьмую", "сегізінші восьмая восьмой восьмую",
                         "тоғызыншы девятая девятой девятую девятый", "оныншы десятая десятой десятую десятый"], 1):
    for _x in _w.split():
        _ORDINALS[_x] = str(_n)
_NUM_BEFORE = re.compile(r"(?:№|#|\bn|\bno\.?|\bnumber|\bномер\w*|\bнөмір\w*)\s*(\d{1,3})\b")
_NUM_AFTER = re.compile(r"\b(\d{1,3})\s*(?:-\s*)?(?:ші|шы|інші|ыншы|нөмір\w*|номер\w*|я|й|ая|ой|ую|ю|st|nd|rd|th)\b")


def place_number(q, ci):
    """The number of the hospital, clinic, school... asked for («2»), or None. A house number is not one."""
    if ci is None:
        return None
    t = low(q)
    m = _NUM_BEFORE.search(t) or _NUM_AFTER.search(t)
    if m:
        return m.group(1).lstrip("0") or None
    words = re.findall(r"\w+", t)
    kws = CATS[ci][0]
    for i, w in enumerate(words):  # right next to the kind of place: «аурухана 2», «вторая больница»
        n = _ORDINALS.get(w) or (w.lstrip("0") if re.fullmatch(r"\d{1,3}", w) else None)
        near = words[max(0, i - 2):i] + words[i + 1:i + 3] if w in _ORDINALS else words[max(0, i - 1):i] + words[i + 1:i + 2]
        if n and any(k in x for x in near for k in kws):
            return n
    return None


# Kinds inside one category that have numbers of their own: maternity №2 is not hospital №2.
SUBKINDS = [
    (("перзентхана", "роддом", "перинаталь"), ("перинатальн", "роддом", "перзентхана"), "Перзентхана", "Перинатальный центр"),
    (("травмпункт",), ("травмпункт",), "Травмпункт", "Травмпункт"),
]


def subkind(q):
    q = low(q)
    return next((k for k in SUBKINDS if any(w in q for w in k[0])), None)


def number_rank(name, ci, num, sub=None):
    """How well a place's name answers «kind №num»: lowest best, None if it is another place."""
    name = low(name)
    if sub and not any(w in name for w in sub[1]):
        return None
    if not re.search(rf"(?<!\d){num}(?!\d)", name):
        return None
    # the plain word first: «Больница №2» before «Травмпункт №2» or «Перинатальный центр №2»
    main = low(CATS[ci][3].split(" ")[0])[:-1]
    if sub or main in name or low(CATS[ci][2].split(" ")[0]) in name:
        return len(re.findall(r"[^\W\d]{3,}", name))
    return 50 if any(k in name for k in CATS[ci][0]) else None


# Words of official names said in Kazakh and written in Russian in the map data (stems, folded)
NAME_SYN = {
    "кызд": ("женск", "кызд"), "айел": ("женск", "айел"), "улт": ("национальн", "улт"), "мемлекет": ("государствен", "мемлекет"),
    "педагогика": ("педагогич", "педагогика"), "калалык": ("городск", "калалык"), "облыстык": ("областн", "облыстык"),
    "балал": ("детск", "балал"), "орталык": ("централь", "центр", "орталык"), "мураж": ("музе", "мураж"),
    "саябак": ("парк", "саябак"), "алан": ("площад", "алан"), "мектеб": ("школ", "мектеб"), "мектеп": ("школ", "мектеп"),
    "емхан": ("поликлиник", "емхан"), "аурухан": ("больниц", "аурухан"), "университ": ("университет",),
    "казак": ("казах", "казак"), "техникалык": ("техническ", "техникалык"), "медициналык": ("медицинск", "медициналык"),
}


def name_hits(places, words):
    """Places whose names hold every word (its stem), in Kazakh, Russian or Latin spelling.
    Common words of official names also match their Russian form («қыздар» = «женский»)."""
    stems = [fold(w[:max(4, len(w) - 2)]) for w in words]
    alts = [next((v for k, v in NAME_SYN.items() if w.startswith(k)), (w,)) for w in stems]
    lat_stems = [translit(w) for w in stems]
    hits = []
    for p in places:
        names = fold(" ".join(p.get(k, "") for k in ("n", "kk", "ru", "br", "en")))
        if names and (all(any(a in names for a in alt) for alt in alts) or all(w in names for w in lat_stems)):
            hits.append(p)
    return hits


def search_osm(q, lat, lon, limit):
    ci = category_of(q)
    num, sub = place_number(q, ci), subkind(q)
    city = city_at(lat, lon)
    here = PLACES_BY_CITY[city]
    if num:
        ranked = []
        extra = [{"lat": x["lat"], "lon": x["lon"], "n": x["name"], "st": x["address"]} for x in STREETS] if city == "shymkent" else []
        for p in here + extra:
            if p.get("c", "").startswith(("public_transport", "highway")):
                continue  # a bus stop named after it
            r = min((x for x in (number_rank(p.get(k, ""), ci, num, sub) for k in ("n", "kk", "ru")) if x is not None), default=None)
            if r is not None:
                ranked.append((r, dist_m(lat, lon, p["lat"], p["lon"]), p))
        ranked.sort(key=lambda x: x[:2])
        return [place_out(p, lat, lon, ci) for _, _, p in ranked[:limit]]
    if ci is not None:
        matchers = CATS[ci][1]
        hits = [p for p in here if tag_match(p, matchers)]
    else:
        words = [w for w in re.findall(r"[\wәғқңөұүһі-]{3,}", low(q)) if w not in STOP]
        if not words:
            return []
        hits = name_hits(here, words)
        # «Көктөбе, Алматы»: the city's name is usually not part of the place's name («Mega Alma-Ata» is)
        bare = [w for w in words if not any(fold(c) in fold(w) for c in CITIES[city]["words"])]
        if not hits and bare and bare != words:
            hits = name_hits(here, bare)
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
    ci = category_of(q)
    num, sub = place_number(q, ci), subkind(q)
    if num:  # its names are in Russian: ask for exactly «Больница №2», best match first
        q, limit = f"{sub[3] if sub else CATS[ci][3].split(' ')[0]} №{num} {CITIES[city_at(lat, lon)]['ru']}", max(limit, 10)
    params = urllib.parse.urlencode({
        "q": q, "point": f"{lon},{lat}", "radius": 30000 if num else 20000, "sort": "relevance" if num else "distance",
        "fields": "items.point,items.address,items.contact_groups,items.schedule,items.rubrics,items.links",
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
        p.update(dgis_details(it))
        o = place_out(p, lat, lon, ci)
        if num:
            r = number_rank(p["n"], ci, num, sub)
            if r is None:
                continue
            o["_r"] = r
        out.append(o)
    out.sort(key=lambda x: (x.pop("_r", 0), x["dist"]))
    return out[:limit]


def dgis_details(it):
    """Phone, website, opening hours and the kind of place, as far as 2GIS gives them
    (its demo key gives hours and kinds, not phones or websites)."""
    out = {}
    for g in it.get("contact_groups") or []:
        for c in g.get("contacts") or []:
            if c.get("type") == "phone" and not out.get("ph"):
                out["ph"] = c.get("text") or c.get("value") or ""
            elif c.get("type") == "website" and not out.get("web"):
                out["web"] = c.get("url") or c.get("value") or ""
    kinds = [r.get("name", "") for r in it.get("rubrics") or [] if r.get("kind") == "primary"]
    if kinds:
        out["kind"] = kinds[0]
    if it.get("schedule"):
        out["hours_kk"], out["hours_ru"] = fmt_schedule(it["schedule"])
    return out


_DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]
_DAY_KK = ["дүйсенбі", "сейсенбі", "сәрсенбі", "бейсенбі", "жұма", "сенбі", "жексенбі"]
_DAY_RU = ["пн", "вт", "ср", "чт", "пт", "сб", "вс"]


def fmt_schedule(sched):
    """2GIS hours as «дүйсенбі–жұма 08:00–20:00; сенбі 09:00–13:00» (Kazakh, Russian)."""
    if sched.get("is_24x7"):
        return "Тәулік бойы", "Круглосуточно"
    def day(d):
        w = (sched.get(d) or {}).get("working_hours") or []
        if not w:
            return None
        if len(w) == 1 and w[0].get("from") == "00:00" and w[0].get("to") in ("24:00", "00:00"):
            return "24"
        return f"{w[0]['from']}–{w[-1]['to']}"  # a lunch break does not change when it opens and closes
    runs = []  # (first day, last day, hours)
    for i, d in enumerate(_DAYS):
        h = day(d)
        if h and runs and runs[-1][2] == h and runs[-1][1] == i - 1:
            runs[-1][1] = i
        elif h:
            runs.append([i, i, h])
    if len(runs) == 1 and runs[0][:2] == [0, 6] and runs[0][2] == "24":
        return "Тәулік бойы", "Круглосуточно"
    def say(names, run):
        a, b, h = run
        days = names[a] if a == b else f"{names[a]}–{names[b]}"
        return f"{days} {'тәулік бойы' if h == '24' and names is _DAY_KK else 'круглосуточно' if h == '24' else h}"
    return "; ".join(say(_DAY_KK, r) for r in runs), "; ".join(say(_DAY_RU, r) for r in runs)


_OSM_KK = {"Mo": "дс", "Tu": "сс", "We": "ср", "Th": "бс", "Fr": "жм", "Sa": "сб", "Su": "жс"}
_OSM_RU = {"Mo": "пн", "Tu": "вт", "We": "ср", "Th": "чт", "Fr": "пт", "Sa": "сб", "Su": "вс"}


def fmt_osm_hours(oh):
    """OpenStreetMap's «Mo-Fr 08:00-20:00» in plain words."""
    if not oh:
        return "", ""
    if oh.strip() == "24/7":
        return "Тәулік бойы", "Круглосуточно"
    kk, ru = oh, oh
    for k, v in _OSM_KK.items():
        kk = kk.replace(k, v)
    for k, v in _OSM_RU.items():
        ru = ru.replace(k, v)
    return kk.replace("-", "–"), ru.replace("-", "–")


# Places big enough for a card: hospitals, clinics, police, shelters, ЦОН, mosques, schools, post,
# markets, fire stations, stations, parks; malls and sights by name. Not shops, cafés or pharmacies.
BIG_CATS = {0, 1, 3, 4, 5, 8, 9, 13, 16, 17, 18, 19}
BIG_TAGS = ("shop=mall", "shop=department_store", "amenity=university", "amenity=college", "amenity=theatre",
            "amenity=cinema", "amenity=arts_centre", "amenity=courthouse", "tourism=museum", "tourism=attraction",
            "tourism=zoo", "historic=", "leisure=stadium", "leisure=sports_centre", "leisure=water_park",
            "building=university", "building=hospital", "building=public", "building=government", "building=train_station")
SMALL_KINDS = re.compile(r"аптек|магазин|продукт|кафе|ресторан|фастфуд|банкомат|кофе|бар\b|салон|парикмах|автомойк|азс|шиномонтаж", re.I)


SMALL_AMENITY = ("cafe", "restaurant", "fast_food", "bar", "pub", "pharmacy", "atm", "bank", "toilets", "fuel",
                 "car_wash", "charging_station", "parking", "vending_machine", "bureau_de_change", "dentist", "doctors")


def big_tag(tag):
    return any(tag == t or (t.endswith("=") and tag.startswith(t)) for t in BIG_TAGS)


def is_big(p, ci):
    """A place worth a card. Asked by kind («№2 емхана»): that kind must be a big one. Asked by name
    («Көктөбе», «Мега»): anything but a shop, a café, a pharmacy, a bus stop and the like."""
    if ci is not None:
        return ci in BIG_CATS
    if p.get("kind_ru"):  # 2GIS
        return not SMALL_KINDS.search(p["kind_ru"])
    tag = p.get("tag", "")
    if big_tag(tag):
        return True
    k, _, v = tag.partition("=")
    if k in ("shop", "public_transport", "highway", "craft") or (k == "amenity" and v in SMALL_AMENITY):
        return False
    return True


# How a card names the kind of place, when it is not one of the CATS kinds
TAG_KIND = [("shop=mall", "Сауда орталығы", "Торговый центр"), ("shop=department_store", "Сауда орталығы", "Торговый центр"),
            ("amenity=university", "Университет", "Университет"), ("amenity=college", "Колледж", "Колледж"),
            ("amenity=theatre", "Театр", "Театр"), ("amenity=cinema", "Кинотеатр", "Кинотеатр"),
            ("tourism=museum", "Мұражай", "Музей"), ("tourism=zoo", "Хайуанаттар бағы", "Зоопарк"),
            ("tourism=attraction", "Көрікті жер", "Достопримечательность"), ("historic=", "Тарихи орын", "Историческое место"),
            ("leisure=stadium", "Стадион", "Стадион"), ("leisure=sports_centre", "Спорт орталығы", "Спортивный центр")]


def kind_of(p, ci):
    tag = p.get("tag", "")
    for t, kk, ru in TAG_KIND:
        if tag == t or (t.endswith("=") and tag.startswith(t)):
            return kk, ru
    if ci is not None or category_of_place({"c": tag}) is not None:
        return p.get("cat_kk", ""), p.get("cat_ru", "")
    return "", p.get("kind_ru", "")


def place_card(query, at=None):
    """Facts about the one big place a question is about (a clinic, a hospital, ЦОН, a mall, a sight),
    from the map data, never from the AI: name, kind, address, phone, hours, website, where it is.
    None for shops and cafés, for «a hospital» with no location to say which, and when nothing is found."""
    query = (query or "").strip()
    if not query:
        return None
    ci = category_of(query)
    if ci is not None and ci not in BIG_CATS:
        return None
    num = place_number(query, ci)
    named = city_in_text(query)
    if at:
        lat, lon = at
        if named and city_at(lat, lon) != named:  # asked about another city: look there
            lat, lon = CITIES[named]["center"]
    else:
        if ci is not None and not num:
            return None  # «the nearest hospital» needs to know where the person is
        lat, lon = CITIES[named or "shymkent"]["center"]
    lm = landmark(query) if ci is None else None  # a known sight: look it up by its full name first
    places, source, missing = find_places_or_near(lm["name"], lat, lon, 5) if lm else ([], "", None)
    if lm and not places:
        return None  # a guess by a word of its name could be another place («Мега» → a hotel «Megapolis»)
    if not places:
        places, source, missing = find_places_or_near(query, lat, lon, 1 if num else 5)
    if not places or missing:
        return None
    # by name: the first that is a place of its own, not a bus stop named after it
    own_kind = [x for x in places if not x.get("tag", "").startswith(("public_transport", "highway"))]
    if not re.search(r"кітапхана|библиотек|library", low(query)):  # a university's library is not the university
        own_kind = [x for x in own_kind if x.get("tag") != "amenity=library" and "библиотек" not in low(x.get("name_ru", ""))]
    p = next((x for x in own_kind if big_tag(x.get("tag", ""))), None) or (own_kind[0] if own_kind else None)  # the university before its library
    if p and source == "2gis" and not p.get("address") and not p.get("kind_ru"):
        # 2GIS gave a bare point (a building or an area, not the organisation): our own data says more
        own = search_osm(lm["name"] if lm else query, lat, lon, 5)
        own = next((x for x in own if not x.get("tag", "").startswith(("public_transport", "highway"))), None)
        if own and dist_m(own["lat"], own["lon"], p["lat"], p["lon"]) < 500:
            p, source = own, "osm"
    if not p or not is_big(p, ci) or p["dist"] > 40000:
        return None
    city = city_at(p["lat"], p["lon"])
    hk, hr = (p.get("hours_kk"), p.get("hours_ru")) if p.get("hours_kk") else fmt_osm_hours(p.get("hours", ""))
    kind_kk, kind_ru = kind_of(p, ci)
    return {
        "name": p["name"] or p["name_ru"], "name_ru": p["name_ru"] or p["name"],
        "kind_kk": kind_kk, "kind_ru": kind_ru,
        "city_kk": CITIES[city]["kk"], "city_ru": CITIES[city]["ru"],
        "address": p.get("address", ""), "phone": (p.get("phone") or "").split(";")[0].strip(),
        "hours_kk": hk, "hours_ru": hr, "web": p.get("web", ""),
        "lat": p["lat"], "lon": p["lon"], "levels": p.get("levels", ""),
        "dist": p["dist"] if at else None, "source": source,
    }


def find_places(q, lat, lon, limit=5):
    if DGIS_KEY:
        try:
            r = search_2gis(q, lat, lon, limit)
            if r:
                return r, "2gis"
        except Exception as e:  # fall back to our own data
            print(f"[nav] 2gis search failed: {e}", flush=True)
    return search_osm(q, lat, lon, limit), "osm"


def find_places_or_near(q, lat, lon, limit=5):
    """(places, source, missing). `missing`: the numbered place asked for («Аурухана №2») was not
    found, and the places are only the nearest ones of that kind; the app must say so."""
    places, source = find_places(q, lat, lon, limit)
    ci = category_of(q)
    num = place_number(q, ci)
    if places and num:
        # a clinic has branches, and bus stops carry its name: first the building whose picture is
        # shown in the chat, then those with an address, so the picture and the way always agree
        shown = (street_view(q) or {}).get("at")
        places.sort(key=lambda p: (not (shown and p["address"] and dist_m(shown[0], shown[1], p["lat"], p["lon"]) < 80), not p["address"]))
    if places or not num:
        return places, source, None
    places, source = find_places(CATS[ci][3].split(" ")[0], lat, lon, limit)
    sub = subkind(q)
    return places, source, {"kk": f"{sub[2] if sub else CATS[ci][2]} №{num}", "ru": f"{sub[3] if sub else CATS[ci][3]} №{num}"}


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


CITY = CITIES["shymkent"]["center"]  # the first city: where a place named without a city is looked for first


def place_photos(query, limit=6):
    """Photos of the place the AI named: in the city it names, else in Shymkent, then Almaty. A list of {url}."""
    query = (query or "").strip()
    if not PLACES_KEY or not query:
        return []
    os.makedirs(PHOTO_DIR, exist_ok=True)
    cache = os.path.join(PHOTO_DIR, hashlib.sha1(low(query).encode()).hexdigest() + ".json")
    if os.path.exists(cache) and _time.time() - os.path.getmtime(cache) < 14 * 86400:
        with open(cache, encoding="utf-8") as f:
            return [{"url": photo_url(r)} for r in json.load(f)[:limit]]
    named = city_in_text(query)
    refs = []
    for city in [named] if named else list(CITIES):
        if not _photo_budget_ok():
            return []
        center = CITIES[city]["center"]
        body = {"textQuery": query if named else f"{query} {CITIES[city]['ru']}", "maxResultCount": 1, "languageCode": "ru",
                "locationBias": {"circle": {"center": {"latitude": center[0], "longitude": center[1]}, "radius": 30000.0}}}
        with _google("https://places.googleapis.com/v1/places:searchText", body, "places.location,places.photos") as r:
            d = json.loads(r.read().decode())
        for pl in d.get("places", [])[:1]:
            loc = pl.get("location") or {}
            if "latitude" in loc and dist_m(center[0], center[1], loc["latitude"], loc["longitude"]) > 40000:
                continue  # not in this city
            refs = [ph["name"] for ph in pl.get("photos", [])[:8]]
        if refs:
            break
    with open(cache, "w", encoding="utf-8") as f:
        json.dump(refs, f)
    return [{"url": photo_url(r)} for r in refs[:limit]]


# ------------------------------------------------------------- free photos (Wikimedia Commons)
# places/photos.json: links (not files) to checked pictures of Shymkent landmarks, each with its
# author and licence. No key, no cost, no search while people wait. Clinics and shops are not on
# Wikimedia, so every photo question also gets a button to the place in Google Maps.
try:
    with open(os.path.join(APP, "places", "photos.json"), encoding="utf-8") as f:
        LANDMARKS = json.load(f)
except FileNotFoundError:
    LANDMARKS = []


def landmark(query):
    """The known landmark the question names, or None."""
    q = low(query)
    if city_in_text(q) not in (None, "shymkent"):  # the pictures below are of Shymkent
        return None
    if category_of(q) in range(5) or "автовокзал" in q:  # «теміржол ауруханасы» is a hospital, not the station
        return None
    for lm in LANDMARKS:
        if any(all(re.search(r"(?<!\w)" + re.escape(low(w)) + (r"(?!по)" if w in ("мега", "mega") else ""), q)
                   for w in words.split("+")) for words in lm["words"]):
            return lm
    return None


def landmark_photos(query):
    """[{url, credit}] when the question names a known landmark, else []."""
    return (landmark(query) or {}).get("photos", [])


def landmark_name(query):
    return (landmark(query) or {}).get("name", query)


SIGHTS = ("Ордабасы алаңы", "Абай саябағы", "Тәуелсіздік саябағы", "Шымкент қамалы", "Қызғалдақ субұрқағы", "Дендросаябақ")


def sights(query):
    """One picture of each main sight, when the question is about the city's sights in general."""
    q = low(query)
    if city_in_text(q) not in (None, "shymkent"):
        return []
    if not re.search(r"көрікті|көрнекті|достопримечат|красив\w+ мест|landmark|sights|sightsee|places to (?:see|visit)", q):
        return []
    byname = {x["name"]: x["photos"][0] for x in LANDMARKS}
    return [dict(byname[n], name=n) for n in SIGHTS if n in byname]


def aerial_view(query):
    """Google's satellite map (free embed, no key) on the one place the question names: for those with no photo from the street."""
    ci = category_of(query)
    num = place_number(query, ci)
    if ci is not None and not num:
        return None  # «a hospital» names no building
    named = city_in_text(query)
    for city in [named] if named else list(CITIES):
        places, _, missing = find_places_or_near(query, *CITIES[city]["center"], 1)
        if places and not missing and places[0]["dist"] < 40000:
            break
    else:
        return None
    p = places[0]
    where = ", ".join(x for x in (p["name_ru"], p["address"]) if x)
    return {"title": where, "url": f"https://www.google.com/maps?q={p['lat']:.6f},{p['lon']:.6f}&t=k&z=18&hl=ru&output=embed"}


# places/streets.json: hospitals, clinics and ЦОН with a checked Google street view (Google's own
# free «embed a map» frame, no key). Others there would show a black «no panorama» frame.
try:
    with open(os.path.join(APP, "places", "streets.json"), encoding="utf-8") as f:
        STREETS = json.load(f)
except FileNotFoundError:
    STREETS = []
_SPECIAL = [(("облыстық", "областн"), "областн"), (("перинатал", "перзентхана", "роддом"), "перинатальн")]


def street_view(query):
    """{url, title} showing the building the question names, or None."""
    q = low(query)
    ci = category_of(q)
    if ci not in (0, 1, 5) or city_in_text(q) not in (None, "shymkent"):  # these views are of Shymkent
        return None
    num, sub, best = place_number(q, ci), subkind(q), None
    for s in STREETS:
        name = low(s["name"])
        if ci == 5:
            # one of several offices: only when a picture is asked for, not for «the nearest ЦОН»
            r = 0 if name.startswith("цон") and re.search("сурет|фото", q) and any(w in q for w in ("цон", "хқко", "халыққа қызмет")) else None
        elif num:
            r = number_rank(name, ci, num, sub)
        else:  # no number: only a name that says which one («облыстық аурухана»)
            want = [w for keys, w in _SPECIAL if any(k in q for k in keys)]
            kind = any(k in name for k in CATS[ci][0]) or "перинатальн" in want
            r = 0 if want and kind and all(w in name for w in want) else None
        if r is not None and (best is None or r < best[0]):
            best = (r, s)
    if not best and ci == 0 and num and not sub:  # no such hospital: people often mean the clinic with that number
        clinic = street_view(f"поликлиника №{num}")
        return dict(clinic, instead=num) if clinic else None
    if not best:
        return None
    s = best[1]
    return {"title": f"{s['name']}, {s['address']}", "at": [s["lat"], s["lon"]],
            "url": "https://www.google.com/maps/embed?pb=!4v1!6m7!1m6!2m2"
                   f"!1d{s['lat']:.6f}!2d{s['lon']:.6f}!3f{s['heading']}!4f3!5f0.8"}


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
    for p in city_places(lat, lon):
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
    for p in city_places(lat, lon):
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
