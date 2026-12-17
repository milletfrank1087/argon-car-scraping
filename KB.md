# Argon EU Car Sourcing & Greek Import Customs — Knowledge Base

**Last Updated:** `2026-12-17`
**Build:** `v4-23-portals-live-ecb-fx`
**Statutory Framework:** `ν. 5222/2025 Άρθ. 135–158 • ν. 5313/2026 Άρθ. 10–11 • ΑΑΔΕ Α.1203/2019–Α.1019/2026 • Ε.2036 & Ε.2039/2026 • ν. 5177/2025`

## 1. Mission & Core Philosophy

Argon is built for **finding clean, high-value, verifiable vehicles across Europe and accurately calculating their landed cost to import into Greece**, benchmarked against live domestic `car.gr` prices.

Priorities:
1. **Legitimate maximum VIN / Plate / Car-Pass extraction** across zero-CAPTCHA European portals — never bypass CAPTCHAs, anti-bot challenges, or `robots.txt` disallows.
2. **Safety & transparency for Greek buyers:** automatically flag **crashed/damaged** listings (excluded from clean market floor KPIs), **US-spec imports** (`usImportWarning`), **VAT-deductible B2B Netto** vs private gross/§25a margin cars, and **Euro 1–3 registration bans**.
3. **Zero stale hardcoding:** live ECB daily reference FX rates, dynamic `clearanceDate` default (`new Date().toISOString().slice(0, 10)`), universal ISO 3779 WMI/VDS/VIS decoding (including modern Chinese/EV WMIs), and dynamic portal list across server & UI.

---

## 2. Active European Portal Matrix (23 Portals)

All 23 portals run in parallel with **Stage 1 fast streaming** (search results immediately via SSE `/search-stream`) followed by **Stage 2 detail enrichment** (18s per-portal hard timeout, 30s client watchdog).

| # | Portal | Country | Currency | VIN / Plate Mechanism | Verified Live Behavior (2026-12-17) |
|---|---|---|---|---|---|
| 1 | `car.gr` | GR | EUR | Live 2-tab `--headless=new` Chrome pool + `carGrActionCache` + 3-min cache | Domestic Greek benchmark; falls back to `cargr-snapshot.json` (`_capturedAt: 2026-12-17`) only if cloud/datacenter IP blocked |
| 2 | `olx.pl` | PL | PLN | Structured `params.vin` in `window.__PRERENDERED_STATE__` + `country_origin` + `condition` | **41–47 real structured VINs per 52-ad page (79–90%)**, zero detail fetches, flags US-spec imports (`Stany Zjednoczone`) & damage |
| 3 | `aaaauto.cz` | CZ | CZK | Structured JSON `body.vin` (pages 1–2, `/ojete-vozy/{make}/{model}`) | **35/35 = 100% VINs per page** (up to 70/query); links point to `#car-id-{aaaid}` (`robots.txt` disallows `/car/`); gracefully skips intermittent Anubis bot checks |
| 4 | `aaaauto.sk` | SK | EUR | Structured JSON `body.vin` (pages 1–2, `/ojazdene-vozidla/{make}/{model}`) | **35/35 = 100% VINs per page** (up to 70/query); `isVATDeduct`, `emissionStandard`, `engineSize`, `performanceKW`, `originCountry` |
| 5 | `aaaauto.pl` | PL | PLN | Structured JSON `body.vin` (pages 1–2, `/pojazdy-uzywane/{make}/{model}`) | **35/35 = 100% VINs per page** (up to 70/query) |
| 6 | `auto.bazos.sk` | SK | EUR | Search HTML + 24-ad detail enrichment | **~80% detail-page plaintext VIN yield** |
| 7 | `auto.bazos.cz` | CZ | CZK | Search HTML + 24-ad detail enrichment (+ `motorky.bazos.cz`) | **~60% detail-page plaintext VIN yield** |
| 8 | `sauto.cz` | CZ | CZK | Paginated pages 1–2 (up to 60 ads) + 48-ad detail enrichment (`concurrency: 10`) | Structured VIN + exact `in_operation_date`, CO₂, cc, `crash_cb`, `first_owner`, `service_book`, `stk_date` |
| 9 | `autobazar.eu` | SK/CZ | EUR | Paginated pages 1–3 (`retries: 1`) | Plaintext VINs in listing/card payloads (~16–17/20 per page) |
| 10 | `motogratka.pl` | PL | PLN | Schema.org JSON-LD (`Offer`/`itemOffered`/`Car`) + 20-ad detail enrichment | Successor to `gratka.pl`; ~5 search-page VINs + **~50% detail VIN yield** |
| 11 | `autotrack.nl` | NL | EUR | AutoScout24-format `__NEXT_DATA__` `jsonLd.licensePlate` → Dutch RDW OpenData | **82–100% Dutch plates right in search JSON** → official Dutch RDW catalog price, BPM, CO₂, Euro class, APK |
| 12 | `autoscout24.com` | EU | EUR | Pages 1–2 + supplemental `cy=NL` (RDW plates) & `cy=B` (Car-Pass VHRs) + 32-ad enrichment (`concurrency: 10`) | Largest pan-EU inventory; strong DE/BE/NL/AT/IT/FR coverage |
| 13 | `marktplaats.nl` | NL | EUR | Adevinta API + 22-ad enrichment (`concurrency: 8`) + RDW lookup | Dutch plates → RDW OpenData enrichment |
| 14 | `2dehands.be` | BE | EUR | Adevinta API + 22-ad enrichment (`concurrency: 8`) + Belgian Car-Pass lookup | Official `public.car-pass.be` odometer chronology |
| 15 | `otomoto.pl` | PL | PLN | Search JSON + 28-ad enrichment (description VINs + cross-portal `olx.pl` twin merge) | Structured `parametersDict.vin` removed/gated by OLX reCAPTCHA; UI tags `VIN Hidden · +Add` |
| 16 | `autovit.ro` | RO | EUR/RON | Search JSON + 28-ad enrichment (description VINs) | OLX Group Motors — structured VIN gated behind CAPTCHA |
| 17 | `standvirtual.com` | PT | EUR | Search JSON + 28-ad enrichment (description VINs) | OLX Group Motors — structured VIN gated behind CAPTCHA |
| 18 | `willhaben.at` | AT | EUR | Search JSON + 20-ad enrichment (`concurrency: 8`) | Austrian market, strong German-border cars |
| 19 | `subito.it` | IT | EUR | Search JSON + 16-ad enrichment (`concurrency: 8`) | Italian market (watch for `INCIDENTATA` — auto-flagged crashed) |
| 20 | `coches.com` | ES | EUR | Search HTML + 16-ad enrichment (`concurrency: 8`) | Spanish market, generally rust-free southern EU cars |
| 21 | `theparking.eu` | EU | EUR | Aggregator fallback | Subject to 403/bot-filtering on some IPs |
| 22 | `mobile.de` | DE | EUR | Direct search / fallback | Akamai/403 often blocks headless/bare fetch; DE inventory still covered by `autoscout24.com` |
| 23 | `autouncle.de` | DE | EUR | Aggregator fallback | Often 403 on bare/headless fetch |

### Confirmed Blockers (Intentionally NOT Bypassed)
- **Cloudflare Turnstile / 403 / 405:** `tipcars.com`, `cars.cz`, `autoplac.pl`, `hasznaltauto.hu`, `polovniautomobili.com`, `autocasion.com`, `autosupermarket.it`, `autowereld.nl`, `publi24.ro`, `milanuncios.com`, `lacentrale.fr`, `autohero.com`, `autoscout24.ch`, `gocar.be`, `autovia.sk`, `mobile.de` (intermittent), `theparking.eu` (intermittent), `autouncle.de` (intermittent).
- **CAPTCHA-gated VIN reveal:** OLX Group Motors (`otomoto.pl`, `autovit.ro`, `standvirtual.com`) `has_vin=1` / reCAPTCHA; `autoesa.cz` `#snippet--showVin` XHR click.
- **Disallowed by `robots.txt`:** `aaaauto.*` `/car/` detail paths (we link only to allowed search page anchors `#car-id-{aaaid}`).
- **Low yield / unavailable:** `mobile.bg` (0/8 detail VINs), `cars.bg` (503), `dataovozidlech.cz` API (401 API key required), `frankfurter.app` (timed out — replaced with ECB XML).

---

## 3. Data Integrity, VIN Hardening & Deduplication

### VIN Validation (`vin-decoder.mjs`)
- **Strict ISO 3779 `cleanVin()`:** rejects `I`/`O`/`Q`, repeating runs `(.)\1{6,}`, zero runs `/0{5,}/`, trailing/leading `X` masks (`X{3,}$`, `^X{4,}`), `<3` digits or `<2` letters, and EU/Polish dealer placeholders (`ZADZW`, `BRAKV`, `PODAM`, `PYTAC`, `TELEF`, `NIEWI`, `WYSLI`, `SKONT`, `SPRAW`, `NIEPO`, `DUMMY`, `FAKEV`, `TESTV`, `NOVIN`, `ASKME`, `CALLM`, `12345678`).
- **Schema.org JSON-LD extraction:** `scanHtmlForVinAndSpecs()` extracts `vehicleIdentificationNumber`, `licensePlate`, `description`, and `vehicleEngine.engineDisplacement.value`.
- **Modern EV / EU / Asian WMIs included:** `LVV` (Chery/Omoda/Jaecoo), `LMG` (XPeng), `LNB` (XPeng/BAIC), `LJ1` (NIO), `LSA` (MG), `LBV` (BMW Brilliance), `MAL` (Hyundai India), `MRH`/`ZDC`/`NLA` (Honda), `MBH` (Suzuki), `7JR` (Volvo USA), `3C4` (Jeep/Dodge Mexico), `KNM` (Renault Korea).
- **No fabricated model years:** `decodeVin()` returns `null` when model year cannot be derived from VIS digit 10 instead of defaulting to `2018`.

### Data Isolation & False-Positive Crash Guards (`vin-decoder.mjs` & `server.mjs`)
- **Single-ad sidebar isolation:** `scanHtmlForVinAndSpecs()` skips Schema.org JSON-LD nodes with `representativeOfPage === false` (Kleinanzeigen recommended ads) and isolates single-ad text on `auto.bazos.*` (`<div class="popisdetail">`, cutting before `Podobné inzeráty`), Kleinanzeigen (`#viewad-description-text`), AutoScout24 (`listingDetails`), Willhaben (`advertDetails`), Coches (`data.classified`), and Subito (`initialState.detail.item`). Sidebar ads never leak wrong VINs or `crashed: true` onto clean cars.
- **12-language negation stripping (`detectDamagedOrSalvage`):** Safely ignores `"nikdy havarované"`, `"non accidentée"`, `"bezwypadkowy"`, `"nieuszkodzony"`, `"ohne Unfall"`, `"nicht beschädigt"`, `"sin accidentes"`, `"non incidentata"`, `"ατρακάριστο"`, `"δεν έχει τρακαριστεί"`, etc. before matching real crash/salvage keywords.
- **`olx.pl` condition guard:** `condition` `"Nieuszkodzony"` (`notdamaged`) is never misread as damaged (`uszkodzon`).
- **`motogratka.pl` JSON-LD & `autotrack.nl` trim slugs:** `searchMotoGratkaPl` reads nested `itemOffered.offers` for price/currency/URL and `searchAutoTrackNl` prioritizes `{model}-{trim}` (e.g. `volkswagen/golf-gti` → 19/19 GTIs with Dutch plates).

### Live ECB Daily Reference FX Rates
- Fetched on startup (and cached 6h TTL) from `https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml`.
- Synchronized between `server.mjs` and `vin-decoder.mjs` via `setFxRates()`.
- Fallback (verified `2026-12-17` ECB rates): `CZK: 24.495`, `PLN: 4.4565`, `RON: 5.3492`, `CHF: 0.9302`, `GBP: 0.83848`, `SEK: 11.3355`, `NOK: 10.76`, `HUF: 365.68`, `DKK: 7.4758`, `USD: 1.0711`.
- Surfaced in `/health`, search payload (`fxRatesAsOf`), and the UI topbar tooltip / scan completion line.

### Cross-Portal Deduplication (`deduplicateListings`)
Matches duplicates by:
1. `vin:{VIN}`
2. `as24:{UUID}` (collapses `autoscout24.com` / `.de` twins)
3. `url:{normalizedUrl}`
4. `plate:{country}:{normalizedPlate}`
5. **Physical twin key (safe cross-portal VIN propagation):** `twin:{country}:{year}:{kmBucket}:{priceBucket}:{makeModelTokens}`
   - Exact (non-round) odometer readings match within `100 km` / `€500` bucket (tolerates PLN/CZK/RON→EUR rounding so public `olx.pl` VINs propagate cleanly onto `otomoto.pl` twins!).
   - Round odometer readings (`% 1000 === 0`) tighten price bucket to `€100` to avoid merging distinct listings.
   - **Conflict guard (`canMerge`):** NEVER merges two listings with different non-null VINs or different non-null same-country license plates.
- Merges `vin`, `decodedVin`, `licensePlate`, `rdwCatalogPriceEur`, `brutoBpmEur`, `rdwNetPreTaxEur`, `carPassVerified`, `carPass`, `co2`, `cc`, `registrationFullDate`, `crashed`, `vatDeductible`, `detectedOptionIds`, `usImportWarning`, `originCountryLabel`, `euroClass`, and sets `_needsImportRecalc = true` so Greek taxes recompute immediately.

---

## 4. Greek Import Customs Engine

Files:
- [greek-import-calc.mjs](file:///c:/Users/iakwv/Downloads/argon%20car%20scraping/greek-import-calc.mjs) — Multi-category calculator (passenger, supercar, motorhome, motorcycle, quad/ATV, pickups, panel vans, converted vans, heavy trucks, chassis, buses, taxi, multi-child, ΑμεΑ, repatriation, emergency, historic ≥30y, Μ.Ο.Ι.Κ.).
- [greek-ltpf-catalog.mjs](file:///c:/Users/iakwv/Downloads/argon%20car%20scraping/greek-ltpf-catalog.mjs) — Official Greek importer ΛΤΠΦ catalog + Dutch RDW net ΛΤΠΦ conversion + statutory CO₂ ladders. `getNewCarTaxMultiplier()` defaults `clearanceDate` to today (`new Date().toISOString().slice(0, 10)`) so the **2027-01-01 hybrid exemption cliff** (≤50 g/km dropping from 75% `V34` → flat 50% `V32`) activates automatically.
- [greek-ltpf-auditor.mjs](file:///c:/Users/iakwv/Downloads/argon%20car%20scraping/greek-ltpf-auditor.mjs) — OEM build-sheet parser, statutory cliff auditor, multi-trim Greek schedules.
- [universal-vehicle-specs.mjs](file:///c:/Users/iakwv/Downloads/argon%20car%20scraping/universal-vehicle-specs.mjs) — Text-based displacement/CO₂/fuel/category inference for unknown trims.

Key Greek statutory facts:
- **Primary law:** ν. 5222/2025 (ΦΕΚ Α΄ 134/2025) Άρθ. 135–158 + ν. 5313/2026 Άρθ. 10–11.
- **Extras valuation:** ΑΑΔΕ Α.1203/2019, Α.1016/2025, Α.1043/2025, Α.1019/2026.
- **Margin scheme compliance:** ΑΑΔΕ Α.1108/2025 (bank payment >50% + code `2021`).
- **Environmental penalty (ν. 4710/2020 Άρθ. 5):** Euro 5a/5b `+€1,000`; Euro 4 `+€3,000`; Euro 1–3 banned (except historic ≥30 years Δ.Κ. 97.05).
- **Road tax:** ν. 5177/2025 Βιβλίο 10 Άρθ. 53–56 & ν. 4850/2021 Άρθ. 36.

### Greek Import Buyer Red-Flag Checklist
1. **Crashed/Salvage (`CRASHED`):** Automatically excluded from clean market floor KPIs; default `Hide Crashed` quick toggle available.
2. **US-Spec Import (`US IMPORT`):** Triggered by `olx.pl` `country_origin` (`Stany Zjednoczone`/USA) or US WMI (`1`, `4`, `5`, etc.). Always check EU homologation, rear lights/amber turn signals, customs duty/VAT clearance papers, and Carfax/total-loss salvage history before importing to Greece.
3. **B2B Netto vs Private Gross/§25a:** Use `VIES B2B Netto` filter toggle for Greek companies with intra-EU VAT ID (must pay Greek 24% VAT on import cashflow vs §25a margin scheme).
4. **Dutch RDW & Belgian Car-Pass:** Prioritize `autotrack.nl` / `marktplaats.nl` (official RDW catalog price & BPM) and `2dehands.be` / `autoscout24.com` BE (official Car-Pass mileage log) for the lowest risk of odometer rollback or undervalued ΛΤΠΦ surprises.
5. **AAA Auto & OLX.pl for VIN-verified CEE deals:** Check `euroClass`, `originCountry`, and `US IMPORT` carefully — CEE prices can be great, especially CZ/SK first-owner clean EU-origin cars.

---

## 5. Verification, Runtime & Deployment

### Automated Test Suites
- `node test-search-variants.mjs` — Offline unit & regression tests (query parsing, body style, VIN cleaner, JSON-LD extraction, WMIs, FX rates, dedup twin merging, conflict guards, crashed KPI guards, manual VIN endpoint).
- `node test-greek-accuracy.mjs` — 100 statutory Greek customs accuracy benchmarks (target: 99/100 exact matches).

### Local Development
```powershell
npm start          # runs node server.mjs on http://0.0.0.0:3000
```
- Environment variables:
  - `PORT` (default `3000`)
  - `ARGON_PASSWORD` (default `jake123`; quota code `test5` = 5 scrapes)
- Key endpoints:
  - `GET /health` — build, `portalCount`, `fxRatesAsOf`, `fxRates`, RSS/heap MB, Chromium pool status
  - `GET /search-stream?q=...&source=all&minYear=&maxPrice=&maxKm=` — SSE Stage 1 + Stage 2 streaming
  - `GET /search?...` — JSON aggregate
  - `GET /api/arbitrage-radar?models=...` — Multi-model pan-EU vs `car.gr` watchlist scan

### Docker / Zeabur Deployment
- [Dockerfile](file:///c:/Users/iakwv/Downloads/argon%20car%20scraping/Dockerfile): `node:22-alpine`, `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1`, `EXPOSE 8080`, `CMD ["node", "--max-old-space-size=192", "server.mjs"]` (auto-falls back to zero-Chromium native worker pool when Chromium binary is absent).
- [zbpack.json](file:///c:/Users/iakwv/Downloads/argon%20car%20scraping/zbpack.json): installs Playwright Chromium for full live `car.gr` session support when deploying on Zeabur (note: datacenter IPs may still be blocked by `car.gr`, in which case snapshot fallback engages cleanly).
