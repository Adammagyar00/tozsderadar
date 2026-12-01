# Ötletek későbbre

## Keresés Claude-tokenek nélkül (2026-12-01)

**Cél:** a napközbeni és a napi frissítés kevesebb Claude-keretet fogyasszon. A legtöbb token valószínűleg a saját keresésekre megy (óránként 10–15 bővített keresés és hírenként egy ellenőrző keresés).

**Javaslat:** a keresést is a GitHub Action végezze (a `news.yml` és a `tools/fetch_news.py` bővítésével), Claude pedig csak egy előre összeválogatott, tömör listát fordítson és válogasson.

1. **Google News RSS-keresések** (`https://news.google.com/rss/search?q=...`), ugyanazokkal a keresőszavakkal, mint most Claude (Wall Street, MNB, forint, a figyelőlista tételei, „takeover talks”, „reportedly” stb.), magyarul és angolul is. Ingyenes, kulcs nélkül.
2. **Szakmai RSS-csatornák:** Portfolio.hu (magyar gazdaság), CoinDesk és The Block (kripto), CNBC, MarketWatch.
3. **Finnhub** (a `FINNHUB_API_KEY` már repó-titok): cégenkénti hírek a figyelőlista tételeire, és gyorsjelentés-adatok (várt és tényleges EPS), amelyekből a naptár eredményei keresés nélkül kitölthetők.
4. **Ellenőrzés a scriptben:** ha ugyanaz a hír legalább két független forrásban megjelenik, a script megerősítettnek jelöli; Claude csak a fontos, egyetlen forrásból származó híreknél keres rá külön.

**Hátrányok:**
- A Google News RSS nem hivatalos szolgáltatás, bármikor megváltozhat. Ilyenkor vissza kell állni a mostani keresésre.
- Az RSS-ben többnyire csak cím és forrás van; ahol kell, Claude megnyitja a cikket.
- A ritkább, egyedi értesüléseket a fix keresőszavak kevésbé fogják meg.

**Állapot:** a felhasználó kérésére egyelőre minden marad a régiben; ez csak félretett ötlet.
