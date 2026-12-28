"""Az adatbázis mentett listáiból elkészíti a data.json-t.

Használat: python3 tools/build_data.py <fájl vagy mappa> [<fájl> ...]
- fájl: a db_list (as_file) mentése, soronként egy dokumentum ({"id": ..., "data": ...}). A sorrend mindegy,
  a gyűjteményt a mezőkből ismeri fel. Ha egy lista több lapból áll, minden lap fájlja kell.
- mappa: a régi export, digests/, watchlist/ és calendar/ almappákkal, dokumentumonként egy JSON-fájllal.
"""
import datetime
import glob
import json
import os
import sys

root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
docs = {"digests": {}, "watchlist": {}, "calendar": {}}  # gyűjtemény -> azonosító -> adat


def kind(d):
    if "event" in d:
        return "calendar"
    if "symbol" in d:
        return "watchlist"
    if "items" in d and "date" in d:
        return "digests"
    return None


if len(sys.argv) < 2:
    sys.exit(__doc__)
for path in sys.argv[1:]:
    if os.path.isdir(path):
        for coll, found in docs.items():
            for p in sorted(glob.glob(os.path.join(path, coll, "*.json"))):
                d = json.load(open(p, encoding="utf-8"))
                found[os.path.splitext(os.path.basename(p))[0]] = d["data"] if "data" in d else d
        continue
    for n, line in enumerate(open(path, encoding="utf-8"), 1):
        if not line.strip():
            continue
        try:
            o = json.loads(line)
            doc_id, d = o["id"], o["data"]
        except (ValueError, KeyError, TypeError):
            # inkább álljon meg, mint hogy csendben kimaradjon egy nap
            sys.exit(f"Hibás sor: {path}, {n}. sor. A data.json nem módosult.")
        k = kind(d)
        if k:
            docs[k][doc_id] = d
        else:
            print(f"Kihagyva, ismeretlen dokumentum: {doc_id}")

digests = sorted(docs["digests"].values(), key=lambda d: d["date"], reverse=True)[:60]
# runLog: a frissítések belső naplója (melyik futás mikor volt, a fogyasztás méréséhez); az oldalra nem kerül ki
for d in digests:
    d.pop("runLog", None)
watchlist = sorted(({**w, "id": i} for i, w in docs["watchlist"].items()), key=lambda w: w.get("order", 0))
calendar = sorted(({**e, "id": i} for i, e in docs["calendar"].items()),
                  key=lambda e: (e.get("date", ""), e.get("time") or "99:99"))

if not digests or not watchlist:
    sys.exit("Hiányzó adat: a digests vagy a watchlist üres, a data.json nem módosult.")

# a repóban lévő data.json az utolsó mentés: annál régebbi kiadással sosem végződhet a friss export
out = os.path.join(root, "data.json")
try:
    last = max(d["date"] for d in json.load(open(out, encoding="utf-8"))["digests"])
except (OSError, ValueError, KeyError):
    last = ""
if digests[0]["date"] < last:
    sys.exit(f"Hiányzó lap: a fájlokban a legfrissebb kiadás {digests[0]['date']}, de {last} már volt. "
             "A digests lista következő lapja (nextCursor) is kell. A data.json nem módosult.")

# builtAt: a feltöltés ideje; ebből látja az oldal és a Worker, ha a frissítési lánc elakadt
built = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
with open(out, "w", encoding="utf-8") as f:
    json.dump({"builtAt": built, "digests": digests, "watchlist": watchlist, "calendar": calendar}, f, ensure_ascii=False, indent=1)
print(f"data.json kész: {len(digests)} kiadás, {len(watchlist)} tétel, {len(calendar)} naptáresemény, legfrissebb kiadás: {digests[0]['date']}")
if digests[0]["date"] < built[:10]:
    print(f"FIGYELEM: a mai ({built[:10]}) kiadás nincs a fájlokban. Ha a digests listának volt még nextCursor-a, a következő lap fájlja is kell.")
