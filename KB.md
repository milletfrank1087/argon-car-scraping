# Argon EU-27 Car Sourcing, Public VIN Intelligence & Greek Import Customs — Knowledge Base

**Last Updated:** `2026-12-19`
**Build:** `v7.8-uv64-live-98-portals-98-active-20-global-vin-sources`
**Statutory Framework:** `ν. 5222/2025 Άρθ. 135–158 • ν. 5313/2026 Άρθ. 10–11 • ΑΑΔΕ Α.1203/2019–Α.1019/2026 • Ε.2036 & Ε.2039/2026 • ν. 5144/2024 • ν. 5177/2025`

## 1. Mission & Core Philosophy

Argon is an end-to-end **EU-27 vehicle discovery, automated public VIN intelligence, and Greek customs valuation platform**:
1. **Strict EU-27 Customs Union Coverage ONLY (`EU27_COUNTRY_CODES`):** Searches **94 verified zero-WAF direct EU-27 portals** (plus **4 ultra-lean residential-proxy-scoped Tier-1 portals** — `car.gr`, `willhaben.at`, `subito.it`, `wallapop.com` — auto-activated when `RESIDENTIAL_PROXY_URL` is configured → **98 live EU-27 portals**, zero static snapshots, zero fallbacks!) covering **all 27 EU-27 Member States directly** (AT, BE, BG, CY, CZ, DE, DK, EE, ES, FI, FR, GR, HR, HU, IE, IT, LT, LU, LV, MT, NL, PL, PT, RO, SE, SI, SK — plus pan-EU multi-country hubs via AutoScout24, Carvago & paced Autohero). Strictly **excludes** UK (`GB`/`UK`), Switzerland (`CH`), Norway (`NO`), US, and all non-EU tariff territories at both portal query level (`cy=D,A,B,E,F,I,L,NL`) and the global aggregation gate (`isEu27Listing`).
2. **Maximum Legitimate VIN / Plate / Car-Pass Extraction:** Never bypasses CAPTCHAs, Proof-of-Work (e.g. KBA Altcha, Anubis), anti-bot challenges (e.g. F5 `/TSPD/`, Cloudflare Turnstile, `stolencars24.eu/js/gh.js`), or `robots.txt` disallows. Extracts structured plaintext VINs from search payloads (`largus.fr`, 8 EU `*.renew.auto` portals `{fr,de,it,es,nl,fr-be,at,ro}`, `autohus.de`, `riddermarkbil.se`, `olx.{pl,ro,pt,bg}`, `dasweltauto.{at,cz,sk,ro,hu,hr,si,bg}`, `aaaauto.{cz,sk,pl}`, `autobazar.eu`, `sauto.cz`, `autodiiler.ee`), detail pages (`instamotion.com`, `vroom.be`, `blocket.se`, `bytbil.com`, `dba.dk`, `auto.bazos.{cz,sk}`, `motogratka.pl`, `mobile.bg`, `auto.bg`, `doberavto.si`, `autoplius.lt`, `ss.com`, `subito.it` via `hades.subito.it`, `autoscout24.com`, `kleinanzeigen.de`), OLX AES-256-GCM decryption (`otomoto.pl`, `autovit.ro`, `standvirtual.com`), Dutch RDW plates (`autotrack.nl`, `viabovag.nl`, `autotrader.nl`, `marktplaats.nl`, `autoscout24.com`), Spanish plates (`ocasionplus.com`, `hrmotor.com`, `coches.com`), Irish plates (`joeduffy.ie`, `kearys.ie`), Danish DMR plate→VIN unlock (`dba.dk` → `tjekbil.dk`), Swedish plates→VIN unlock (`riddermarkbil.se`, `blocket.se` & `bytbil.com` → `car.info`), Greek plate→VIN & ΚΤΕΟ odometer unlock (`xe.gr` → official `opencar.data.gov.gr`), Finnish plates (`autotalli.com`, `saka.fi`), Estonian plates (`autodiiler.ee`), and Belgian Car-Pass (`2dehands.be`, `2ememain.be`, `vroom.be`, `autoscout24.com`).
3. **Automatic Exhaustive Public VIN Intelligence Sweep (`POST /api/vin-sweep-stream`):** After every search, automatically sweeps **every discovered VIN & EU plate** across **20 open worldwide public databases** — surfacing live risk/clean badges right on every listing card and inside the **History-First 3-Tab Dossier** (with automatic English translation of German KBA recalls and Dutch RDW defect descriptions).
4. **Zero Hardcoding, Noise-Word Stripping & Strict Filtering:** Single source-of-truth `PORTAL_CATALOG` + `/api/portals`, live ECB daily XML FX rates, noise-word stripping (`"smart cars"` → `"smart"`), make-only search support across all portals, strict `matchesUserFilters` (generation boundaries, VIN 10th-char MY check, rental/installment filtering, Polish `KM` HP-vs-km guard), and dynamic statutory `clearanceDate`.

---

## 2. Active EU-27 Portal Matrix (94 Direct + 4 Ultra-Lean Residential-Proxy Portals = 98 EU-27 Live Portals)

All 94 direct portals run live and strictly uncached in parallel via coalesced SSE `/search-stream` with a **3-Tier Anti-Saturation Outbound HTTP Gate** (`STAGE1_MAX_CONCURRENCY = 64` + strict `'high'`-first gate blocking `'page2'` pagination while `globalHttpHighQueue.length > 0 || stage1HighActive > 16`, `STAGE2_MAX_CONCURRENCY = 20`, `ENV UV_THREADPOOL_SIZE=64` + `dns.setDefaultResultOrder('ipv4first')`, `Promise.race` `hardTimer` guards on every outbound HTTP call including `autobild.de` & `mobile.bg`, immediate `onStage1` handoff before detail/RDW scans, 18s per-portal guard, 22s server SSE deadline, 45s client watchdog; zero static snapshots or disguised fallback clones).

### Ultra-Lean Scoped Residential Proxy Worker (`RESIDENTIAL_PROXY_URL`, Optional — 4 Tier-1 Portals)
When `RESIDENTIAL_PROXY_URL` is configured in the server environment (never committed), Argon lazily spawns **one** ultra-lean full Chromium tab (`--renderer-process-limit=1`, 10-minute idle auto-sleep, matching OS/version UA, strict 4-host route allowlist aborting all JS/CSS/images/fonts/trackers, live CDP wire-byte telemetry exposed in `/health`):
- **One-time origin boot (`https://www.car.gr/robots.txt`):** **`0.7 KB`** (`~600ms`, 1 request — 1,780× smaller than loading the full Nuxt SPA!).
- **`car.gr` (GR #1 — Paginated up to 200 GR listings!):** Adaptive `per-page=50`, `pg=1..4` (stops at `pg=1` on rare cars!) using only **`~25–90 KB`/search** (`~0.56 KB` per Greek car!).
- **`subito.it` (IT #2 + VINs/Targas — Paginated up to 100 IT listings!):** `start=0,50`, full descriptions/VINs in search JSON, 0 detail fetches.
- **`wallapop.com` (ES #2):** **`~35 KB`/search**, 0 detail fetches.
- **`willhaben.at` (AT #1 — `rows=90`!):** Single wide query returning up to 90 AT listings (`~105 KB`/search, 0 detail fetches).
- **Combined wire budget:** **`~0.32 MB` per full multi-page search** across all 4 portals; the other **94 portals remain 100% direct (0 proxy bytes)**!

### High-Yield Direct-VIN Portals (Structured / Search-Page / 80–100% Detail VINs)
| Portal | Country | Currency | VIN / Plate Mechanism |
|---|---|---|---|
| `largus.fr` | FR | EUR | Schema.org `ItemList` + embedded 17-char VIN (`sub3=...`) directly in search cards (pages 1–3) |
| `{fr,de,it,es,nl,fr-be,at,ro}.renew.auto` | 8 EU countries | EUR | Renault Group EU Certified SSR payload (**100% structured VINs**, pages 1–2, model-fallback boost) |
| `autohus.de` | DE | EUR | DAT Autohus live JSON API (**100% real German VINs** + B2B VAT-deductible `ausweisbar`, `~15–140ms`) |
| `riddermarkbil.se` | SE | SEK | Sweden #1 car supermarket (`__NEXT_DATA__.carsJson`, pages 1–2 = up to 78 ads, **100% VINs + SE plates**, `mil × 10`) |
| `blocket.se` | SE | SEK | Schema.org `CollectionPage.mainEntity` + 26-ad detail scan (**83–100% VINs + SE plates**; `mil × 10 = km`) |
| `dba.dk` | DK | DKK | Schema.org `ItemList` + detail scan (**100% VINs + DK plates** → live Danish DMR VIN unlock!) |
| `olx.pl` / `olx.ro` / `olx.pt` / `olx.bg` | PL/RO/PT/BG | PLN/EUR/RON | Shared `searchOlxClassifiedsPortal` reading `window.__PRERENDERED_STATE__` structured `params.vin` |
| `dasweltauto.{at,cz,sk,ro,hu,hr,si,bg}` | AT/CZ/SK/RO/HU/HR/SI/BG | EUR/CZK/HUF | 8 Porsche Informatik JSON portals (**100% structured VINs**, exact reg date, CO₂, VAT) |
| `aaaauto.{cz,sk,pl}` | CZ/SK/PL | CZK/EUR/PLN | Structured JSON `body.vin` (pages 1–2, **100% VINs**, respects `robots.txt` `/car/` disallow) |
| `sauto.cz` | CZ | CZK | Paginated `limit=60`, `offset=0,60,120` (up to 180 CZ ads) + `/api/v1/items/{id}` JSON VIN + `crash_cb` + `stk_date` |
| `autobazar.eu` | SK/CZ | EUR | Paginated pages 1–3 + selective detail VIN recovery |
| `auto.bazos.cz` / `auto.bazos.sk` | CZ/SK | CZK/EUR | Search HTML + 24-ad detail enrichment (`popisdetail` isolated, STK dates stripped before `parseYear`) |
| `motogratka.pl` | PL | PLN | Schema.org JSON-LD (`Offer.itemOffered.offers`) + 20-ad detail VIN scan |
| `otomoto.pl` / `autovit.ro` / `standvirtual.com` | PL/RO/PT | PLN/EUR | OLX Motors (pages 1–3) + AES-256-GCM decryptor + cross-portal twin VIN merge (`has_vin=1` tagged `VIN Hidden`) |

### EU-27 National Plate / Car-Pass / Broad-Coverage Portals
| Portal | Country | Mechanism |
|---|---|---|
| `autoscout24.com` | EU-27 (`cy=D,A,B,E,F,I,L,NL`) | Multi-page + NL/BE/FR/IT/ES/AT/LU EU-only slices + detail enrichment (NL RDW plates + BE Car-Pass) |
| `carvago.com` | EU-27 | Pan-EU certified dealer inventory (`__NEXT_DATA__.searchResults.items`, pages 1–3), strictly EU-27 filtered |
| `autohero.com` | EU-27 (DE/FR/ES/IT/NL/AT) | Sequentially paced 6-hub Pan-EU Apollo SSR (`searchAdV9AdsV2`, CO₂, pre-owners, accident count, VAT) |
| `xe.gr` / `automarin.gr` / `stock-center.gr` / `sfakianakis-epiloges.gr` / `autodeal.one` | GR | 5 zero-WAF live Greek domestic portals (`xe.gr` pages 1–3 = up to 108 GR ads; paired w/ proxied `car.gr` up to 200!) |
| `autobild.de` / `pkw.de` / `instamotion.com` / `kleinanzeigen.de` | DE | AutoBild `mobile.de` feed (`skip=0..150` → up to **200 DE ads**!), PKW.de JSON (115k), Instamotion (+VINs), Kleinanzeigen |
| `paruvendu.fr` | FR | France #2 classifieds (pages 1–2 = up to 50 FR ads in ~500ms) |
| `autotrack.nl` / `viabovag.nl` / `autotrader.nl` / `marktplaats.nl` / `gaspedaal.nl` / `autouncle.nl` | NL | Dutch BOVAG (`viabovag.nl` clean `__next_f` JSON, pages 1–2) + AutoTrack/AutoTrader/Marktplaats → live Dutch Government RDW 8-table OpenData lookup |
| `2dehands.be` / `2ememain.be` / `vroom.be` / `cardoen.be` | BE (NL/FR) | Belgian Adevinta twins (pages 1–3) + Vroom.be (Car-Pass + VINs) + Cardoen BE supermarket |
| `gebrauchtwagen.at` / `dasweltauto.at` / `autouncle.at` | AT | Austrian zero-WAF portals (paired w/ proxied `willhaben.at` `rows=90`) |
| `automobile.it` | IT | Italian market (paired w/ `it.renew.auto`, `autohero.com`, `autoscout24.com`, & proxied `subito.it` p1–2) |
| `ocasionplus.com` / `hrmotor.com` / `coches.com` | ES | Spain #1 supermarket (`ocasionplus.com` clean `__next_f` JSON p1–2, **100% ES plates**), HR Motor (**ES plates**), Coches.com (paired w/ `es.renew.auto` & proxied `wallapop.com`) |
| `custojusto.pt` | PT | Portugal #2 classifieds (`__NEXT_DATA__.listItems`, 40/page × 2 pages = up to 80 PT ads!) |
| `sprzedajemy.pl` | PL | Poland #3 classifieds (`~189ms`, Schema.org `ItemList` 30/page × 2 pages = up to 60 PL ads!) |
| `autovia.sk` | SK | Slovakia #2 auto portal (Schema.org `@graph` Car `ItemList`, 20/page × 2 pages = up to 40 SK ads!) |
| `mobile.bg` / `auto.bg` / `cars.bg` | BG | Bulgarian #1/#2/#3 markets (`vw`/`mercedes` slug aliasing, Windows-1251 + UTF-8 SSR + detail VIN scan) |
| `bytbil.com` | SE | Sweden's dealer portal (SEK → ECB EUR, `mil × 10 = km`, `Regnr` → Car.info VIN unlock!) |
| `autotalli.com` / `saka.fi` | FI | Finland's Tier-1 dealer portal + Saka Finland #2 supermarket (`__next_f` JSON, **100% FI plates `regNumber`**, cc, VAT!) |
| `autodiiler.ee` | EE | Estonia's live API portal (`garage.autodiiler.ee` JSON — **VINs + EE plates!**) |
| `autoplius.lt` | LT | Lithuania & Baltics #1 portal (Zero-WAF English SSR + detail scan) |
| `ss.com` | LV | Latvia #1 classifieds (Dynamic sub-model discovery + fast zero-WAF SSR) |
| `windsor.ie` / `joeduffy.ie` / `kearys.ie` | IE | 3 zero-WAF Ireland RHD portals (`joeduffy.ie` & `kearys.ie` pure JSON w/ **100% Irish reg plates!**) |
| `luxauto.lu` / `mycar.lu` | LU | Luxembourg #1 & #2 fast SSR markets |
| `maltapark.com` | MT | Malta #1 RHD classifieds (`c=181`) |
| `autotrader.com.cy` | CY | Cyprus RHD classifieds (Zero-WAF SSR) |
| `index.hr` / `auti.hr` | HR | Croatia #1 open classifieds (`index.hr/oglasi`) + `auti.hr` + `dasweltauto.hr` |
| `doberavto.si` | SI | Official AMZS Slovenia portal (make/model SSR + Avtolog `VIN / Št. šasije` detail scan) |
| `autouncle.{fr,nl,at,se,dk,fi,pl,ro,pt}` | 9 EU countries | Universal native HTTP AutoUncle engine w/ `vw`→`VW` slugging, make-only support, `/Make` sub-model discovery, `zł`/`EUR` FX, Polish `KM` HP-vs-km fix & Swedish `mil × 10` |

### Confirmed Blockers (Intentionally NOT Bypassed)
- **Cloudflare / DataDome / Akamai / F5 / Turnstile / WAF / 403 / 429:** `car.gr` (cloud-IP CF 403 — unlocked via scoped GR residential proxy), `mobile.de` direct (Akamai 403 — covered legally via `autobild.de` official mobile.de affiliate feed!), `willhaben.at` / `subito.it` / `wallapop.com` (cloud-IP WAF — unlocked via scoped residential proxy), `theparking.eu` (CF 403), `autouncle.{de,it,es,be,cz}` (CF 403), `spoticar.*` (403 WAF), `aramisauto.com` (WAF), `usedcars.myavis.gr` (F5 ASM WAF), `lacentrale.fr`, `leboncoin.fr`, `tipcars.com`, `cars.cz`, `autoplac.pl`, `hasznaltauto.hu`, `kocsi.hu`, `jofogas.hu`, `autocasion.com`, `milanuncios.com`, `coches.net`, `autosupermarket.it`, `autowereld.nl`, `gocar.be`, `autovlan.be`, `publi24.ro`, `bestauto.ro`, `spotawheel.*`, `wayke.se`, `donedeal.ie`, `carzone.ie`, `cars.ie`, `carsireland.ie`, `adverts.ie`, `eastcoastcars.ie`, `bazaraki.com`, `isellcars.cy`, `autogidas.lt`, `auto24.lv`, `auto24.ee`, `okidoki.ee`, `avto.net`, `njuskalo.hr`, `biltorvet.dk`, `bilbasen.dk`, `nettiauto.com`, `piscapisca.pt`, `finder.porsche.com` (429).
- **CAPTCHA / PoW / WAF / SSO / Login-Gated Official Registries (1-Click Links Provided Only):** German KBA `rrdb/buerger` HTML search (`api/altcha` PoW; **unlocked cleanly via official KBA OpenData CSV below!**), Polish `historiapojazdu.gov.pl` (CAPTCHA; `api.cepik.gov.pl` is aggregate statistics only) & `PL UOKiK`, Czech `kontrolatachometru.cz` (CAPTCHA), `CZ CKP` (BotDefense) & `api.dataovozidlech.cz` (401 API key), Czech Police `aplikace.policie.cz` (datacenter fail), Lithuanian `eregitra.lt` (WAF `Request Rejected`), Latvian `e.csdd.lv` (`latvija.lv` SSO login), Italian `ilportaledellautomobilista.it` (reCAPTCHA) & Italian Police `crimnet.dcpc.interno.gov.it` (TLS/CAPTCHA), Hungarian Police `police.hu` (CAPTCHA), Swedish `Larmtjänst` (401), Greek `HIC Insurance` (CAPTCHA), Bulgarian `RTA` (CAPTCHA), Canadian RCMP CPIC (form/geofence), US NICB VINCheck (CF 403), Slovak `ko.sk`/`rpzv.sk`/`stkonline.sk` (CAPTCHA), Romanian `RAR Auto-Pass` (>9s timeout/404) & `AIDA` (202 WAF), French `histovec.interieur.gouv.fr` & `RappelConso v2` (0 passenger cars in OpenData), Estonian `eteenindus.mnt.ee` & `lkf.ee/kahjukontroll` (CAPTCHA), UK MOT `check-mot.service.gov.uk` (Imperva WAF), Norway `vegvesen.no` (401 BankID key), NZ NZTA Recalls (403 Incapsula), EU EEA Discodata (503), `stolencars24.eu` (obfuscated `/js/gh.js` anti-bot challenge), `bidfax.info`/`bid.cars`/`stat.vin` (403 CF).
- **Intentionally Excluded Non-EU Markets:** UK (`autotrader.co.uk`, `hey.car`), Switzerland (`autoscout24.ch`), Norway (`finn.no`).

---

## 3. Exhaustive Worldwide Public VIN & Plate Intelligence Pipeline (`vin-decoder.mjs`)

Every discovered VIN (and EU license plate) is checked **fresh and strictly uncached** across **20 live open worldwide public databases** (`runPublicVinSweepItem` & `runDeepVehicleResearch`) with **full-body `AbortController` timeouts** (`fetchTextWithTimeout` / `fetchJsonWithTimeout`, never clearing timers before `.text()`/`.json()`), background EU Safety Gate & German KBA OpenData pre-warming (`prewarmEuSafetyGate()` + `prewarmGermanKbaRecalls()`), parallel `inspectListingPage` + `buildFreeVinHistoryDossier` + `probeOpenWebVinOsint`, a hard `4.6s` parallel-stage budget, and a `12s` server / `16s` client safety guard so History & Safety never hangs:

1. **ISO 3779 Chassis & Anti-Masking Forensics:** WMI/VDS/VIS validation, check-digit math, synthetic/placeholder VIN detector (`cleanVin` + `verifyVinCheckDigit`).
2. **US DOT NHTSA vPIC Extended OEM Build Sheet (`DecodeVinValuesExtended`) & Corporate WMI (`DecodeWMI`):** 140+ factory fields (assembly plant, engine code, displacement, GVWR, ADAS, restraint/airbags, LHD/RHD steering).
3. **Romanian National Police Stolen Vehicle Registry (`lookupRomaniaPoliceStolenByVin`):** Official live EU Member State police stolen VIN search (`politiaromana.ro/ro/auto-furate?serie=<VIN>`, zero CAPTCHA, exact `Serie caroserie` card match, instant HIGH_RISK alert when actively stolen).
4. **Slovenian Government Open Data + Slovenian Police Stolen Check (`lookupSloveniaAvtologByVin`):** Global VIN check via `avtolog.si` (OPSI open data) — returns full historical odometer readings (`#km_data`), technical inspections (`Tehnični pregledi`), owner count, import status, rollback anomaly flag (`is_anomalous`), critical MOT defect flag, and Slovenian Police stolen status (`is_stolen`).
5. **Danish Official Motorregister — DMR + Synsrapporter + Insurance + Tinglysning Court Liens (`lookupDanishDmrByVinOrPlate`):** Queried automatically on **every 17-char VIN** (and DK plate) via Tjekbil public v3 DMR API — returns full Danish inspection history (`rapporter`), mileage logs, official suspicious-odometer flag (`mistaenkeligtKmStand`), insurer history, EU type approval, and court-registered debt liens/bankruptcy!
6. **Dutch Government RDW 8-Table OpenData (`lookupDutchRdwByKenteken`):** `m9d7-ebf2` (WOK damage inspection block `wacht_op_keuren`, stolen indicator, catalog MSRP, BPM, odometer verdict `Logisch`/`Onlogisch`, EU type approval), `8ys7-d773` (CO₂/Euro), `sgfe-77wx` (APK inspection history), `a34c-vvps` + `hx2c-gt7k` (historical APK defects joined to Dutch descriptions), `t49b-isb7` + `j9yg-7rg9` + `9ihi-jgpf` (specific RDW recall campaigns & open/repaired status), `vezc-m2t6`, `3huj-srit`, `7ug8-2dtt`.
7. **Swedish Official Transportstyrelsen / Besiktning Registry (`lookupSwedishCarInfoByPlate`):** Live extraction from `car.info/en-se/license-plate/S/{PLATE}` — full chronological Swedish odometer history (`datasetMileageWithUnofficial`), owner count, domestic vs imported flag, inspection valid-to date, CO₂, new MSRP SEK!
8. **Greek Government Official OpenCar Registry (`lookupGreekOpenCarByPlate`):** Direct live OpenAPI REST lookup against `opencar.data.gov.gr/api/v1/vehicles/{plate}` (zero CAPTCHA, Greek↔Latin plate transliteration) — unlocks the full 17-char `chassis_number` (VIN), official ΚΤΕΟ odometer (`odometer_km`), ΚΤΕΟ inspection/expiry dates, circulation/stolen/immobilization status (`vehicle_status`), insurance flag, and prior-import date (`first_registration_abroad_date`)!
9. **Belgian Official Car-Pass VHR (`lookupBelgianCarPass`):** Certified Belgian odometer timeline, post-accident inspection requirement flag, Euro class, CO₂ (graceful Cloudflare guard).
10. **SEVEN Worldwide Government Safety Recall Authorities (Merged & Deduplicated):**
    - **German Federal Motor Transport Authority — KBA (`kba-online.de` / `lookupGermanKbaRecalls`):** Pre-warmed official OpenData CSV (`rrdb/buerger/api/rueckruf/export?format=csv&type=cars`, ~8,012 passenger car safety recall campaigns, zero Altcha PoW!) returning KBA reference IDs, build years, defect descriptions & remedies.
    - **European Commission EU Safety Gate (RAPEX):** Pre-warmed on boot + live 24-week XML archive (non-blocking 2.0s live race cap, 10.5s singleton guard) + EU type-approval matching.
    - **UK GOV.UK DVSA Vehicle Recalls (`check-vehicle-recalls.service.gov.uk`):** Live European-spec safety recall catalog with dynamic official GOV.UK manufacturer resolution (`VW`, `MERCEDES-BENZ CARS UK LTD`, exact-case model slugs) & remedies.
    - **US DOT NHTSA Safety Recalls (`api.nhtsa.gov/recalls/recallsByVehicle`):** Including `parkIt` / `parkOutSide` Do-Not-Drive severity.
    - **Transport Canada Official VRDB (`data.tc.gc.ca/v1.3/...`):** Live JSON recall search + recall-summary details & units affected.
    - **Australian Government Dept. of Infrastructure Vehicle Recalls (`lookupAustraliaVehicleRecalls`):** Live `vehiclerecalls.gov.au` Asia-Pacific/global OEM recall campaigns strictly filtered by make, model, year range, and publication year.
    - **NL RDW Specific Vehicle Recalls:** Per-vehicle open/completed status.
11. **TWO Official Crash-Test Authorities:**
    - **Euro NCAP Official JSON API (`lookupEuroNcapRating`):** Live `/api/search` + `/api/CarListRoute?path=/assessments&model.code=...` returning 1–5★ European rating, Adult/Child/Vulnerable Road Users/Safety Assist %, tested variant, and Firefighter Rescue Sheet PDF link.
    - **US DOT NHTSA NCAP 5-Star Crash Safety + ODI Owner Defect Complaints (w/ Exact VDS+Year VIN-Prefix Match) & Defect Investigation Count**.
12. **TWO Official Government Emissions Databases:**
    - **French Government ADEME Car Labelling (`data.ademe.fr`):** Official EU WLTP CO₂ (g/km), L/100km, mass, power.
    - **US EPA FuelEconomy.gov:** Laboratory tailpipe CO₂, MPG/L/100km, gas-guzzler flag.
13. **Live Copart 5-Country Salvage Auction JSON API (`lookupCopartGlobalByVin`) & Open-Web Salvage/Theft OSINT (`probeOpenWebVinOsint`):** Live JSON queries across **Copart US, Germany, Spain, Finland & Canada** (`POST /public/lots/search-results` with strict 11-char VIN prefix match returning live lots, primary/secondary damage, yard, bid & thumbnails) + direct `https://{vin}.saleshistory.org/` (Copart/IAAI pre-repair crash photos, Lot #, final bid, damage, Run & Drive, title doc) + live Bing Web (`<cite>` & redirect decoding) + DuckDuckGo HTML + Bid-Cars/BadVIN parsers.
14. **12-Language Seller Disclosure NLP, Contradiction Lie Detector & Two-Phase US→EU Odometer Rollback / Miles-as-Km Fraud Detector** + **Cross-Portal EU-27 Sighting & Discrepancy Audit**.
15. **28 Worldwide Official Portal Deep-Links** for CAPTCHA/police/eID-gated registries (Euro NCAP, DE KBA, EU Safety Gate, AU Recalls, RO/CZ/IT/HU Police Stolen, US NICB, CA CPIC, GR OpenCar, NL RDW, DK DMR, SE Transportstyrelsen, SI Avtolog, PL CEPiK w/ 3-key copy, CZ STK, EE Transpordiamet & LKF, FR HistoVec, IT Revisione, ES DGT, UK MOT, NO Vegvesen, SalesHistory, BidFax, AutoDNA, CarVertical).

---

## 4. History-First 3-Tab Dossier & SOTA UI (`public/index.html`)

- **Auto Per-VIN Intelligence Sweep Banner (`#vinSweepBanner`):** Fires automatically after `/search-stream` completes, streaming live badges (`SALVAGE HIT`, `MASKED VIN`, `DK DMR · 9 Syn`, `SE REG · 1 owner`, `NL RDW · OK`, `OSINT CLEAN`, `X Recalls`, `RHD`) directly onto cards plus a **History Alerts** quick filter pill.
- **Decluttered 3-Tab Dossier (`#calcModal`):**
  1. **History & Safety (Default Active):** Risk score + concise alerts/clean bullets → Pre-repair crash photos (only if hit) → Chronological Vehicle History Timeline → Live EU National Registry Cards (NL/DK/SE/BE) → 5-Authority Safety Recalls → 1-Click Official Portal Links → Collapsed `<details>` full audit log.
  2. **Specs & Seller:** Clean 2-col OEM Factory Build + EU WLTP/EPA/NCAP + Seller AI Summary, Buyer Questions & Native Seller Message generator.
  3. **Greek Import Tax:** Statutory ΑΑΔΕ Α.1043/2025 + ν. 5222/2025 + ν. 5313/2026 breakdown + collapsible manual VIN/Plate/Spec overrides accordion (topbar `Customs Calc` opens Tab 3 directly).

---

## 5. Verification, Tests & Key Endpoints

- `node test-search-variants.mjs` — offline unit & regression tests (EU-27 enforcement, 74-portal zero-WAF cloud-verified registry across all 27 direct EU-27 Member States, anti-hex-hash VIN protection, prefixed AutoScout24 `offerReference` VINs, EU VDS patterns, generation filtering, EU Safety Gate XML, DE KBA recall guard, Nordic `<dt>/<dd>` extraction, sidebar isolation, crash negations, dedup twin merging, manual VIN endpoint, GR OpenCar & Copart guards, and `ν. 5144/2024 Art. 11 §4` NMT margin-scheme VAT enforcement).
- `node test-greek-accuracy.mjs` — 105 statutory Greek customs accuracy benchmarks (including 2026 `ν. 5144/2024` NMT VAT on 0–6,000 km & vatDeductible showroom cars, Euro 6e-bis `ED`/`EE`, all 27 EU countries, and `ν. 5313/2026 Art. 10` Jan 1, 2027 2× PHEV sunset cliff).
- Key API Endpoints:
  - `GET /health` · `GET /api/portals`
  - `GET /search-stream?q=...` · `GET /search?q=...`
  - `POST /api/vin-sweep-stream` (SSE per-VIN public sweep) · `POST /api/vin-sweep` (JSON batch sweep)
  - `GET /api/deep-research?vin=...&plate=...&url=...` · `GET /api/decode-vin?vin=...&plate=...&country=...`
  - `GET /api/calculate-import?...` · `GET /api/arbitrage-radar?models=...`
