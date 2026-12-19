/**
 * Offline regression tests for body-style searches ("bmw i8 roadster"), the Greek benchmark,
 * the OLX "VIN hidden" flag and the manual-VIN endpoint. No network access needed.
 *
 * Run:  node test-search-variants.mjs        (exit code 0 = all passed)
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  parseMakeModelQuery,
  classifyBodyStyle,
  isRelevantVehicleListing,
  matchesUserFilters,
  scoreAndRankListings,
  computeAggregatePayload,
  applyArbitrageFields,
  deduplicateListings,
  getFxRate,
  PORTAL_CATALOG,
  RESIDENTIAL_PROXY_PORTALS,
  getActivePortalCatalog,
  parseResidentialProxyConfig,
  EU27_COUNTRY_CODES,
  isEu27Listing,
  normalizeEuCountryCode,
  getActiveMarketplaceTasks,
} from './server.mjs';
import { calculateGreekImport } from './greek-import-calc.mjs';
import {
  parseOlxAdvertDetail,
  cleanVin,
  decodeVin,
  setFxRates,
  parseDisplacementCc,
  detectDamagedOrSalvage,
  extractVinsFromText,
  scanHtmlForVinAndSpecs,
  parseEuSafetyGateXml,
  lookupSloveniaAvtologByVin,
  lookupRomaniaPoliceStolenByVin,
  lookupEuroNcapRating,
  lookupAustraliaVehicleRecalls,
  lookupGreekOpenCarByPlate,
  lookupCopartGlobalByVin,
  prewarmEuSafetyGate,
  lookupGermanKbaRecalls,
  prewarmGermanKbaRecalls,
} from './vin-decoder.mjs';

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

const car = (over = {}) => ({
  id: String(Math.random()),
  marketplace: 'autoscout24.com',
  country: 'DE',
  title: 'BMW i8',
  year: 2019,
  mileageKm: 30000,
  priceEur: 95000,
  fuelType: 'plugin_hybrid',
  url: `https://example.test/${Math.random().toString(36).slice(2)}`,
  vatDeductible: false,
  ...over,
});

// ---------------------------------------------------------------- query parsing
test('"bmw i8 roadster" is split into model i8 + convertible body style', () => {
  const p = parseMakeModelQuery('bmw i8 roadster');
  assert.equal(p.makeSlug, 'bmw');
  assert.equal(p.modelSlug, 'i8'); // portals must receive make+model, never "i8-roadster"
  assert.equal(p.bodyStyle, 'convertible');
  assert.equal(p.rawWithoutBodyStyle, 'bmw i8');
});

test('plain "bmw i8" has no body style and is unchanged', () => {
  const p = parseMakeModelQuery('bmw i8');
  assert.equal(p.modelSlug, 'i8');
  assert.equal(p.bodyStyle, null);
  assert.equal(p.rawWithoutBodyStyle, 'bmw i8');
});

test('extra spaces and capitals do not matter', () => {
  const p = parseMakeModelQuery('  BMW   I8   Roadster ');
  assert.equal(p.modelSlug, 'i8');
  assert.equal(p.bodyStyle, 'convertible');
});

test('body-style synonyms map correctly', () => {
  assert.equal(parseMakeModelQuery('porsche 911 targa').bodyStyle, 'convertible');
  assert.equal(parseMakeModelQuery('porsche 911 cabrio').bodyStyle, 'convertible');
  assert.equal(parseMakeModelQuery('audi r8 spyder').bodyStyle, 'convertible');
  assert.equal(parseMakeModelQuery('ford mustang convertible').bodyStyle, 'convertible');
  assert.equal(parseMakeModelQuery('bmw i8 coupe').bodyStyle, 'coupe');
  assert.equal(parseMakeModelQuery('mazda mx-5 roadster').modelSlug, 'mx-5');
});

test('a body word that IS the model name is kept ("alfa romeo spider")', () => {
  const p = parseMakeModelQuery('alfa romeo spider');
  assert.equal(p.makeSlug, 'alfa-romeo');
  assert.equal(p.modelSlug, 'spider');
  assert.equal(p.bodyStyle, null);
});

// ---------------------------------------------------------------- body-style classification
test('classifyBodyStyle reads words, never type codes', () => {
  assert.equal(classifyBodyStyle({ title: 'BMW i8 Roadster 1.5 Hybrid' }), 'convertible');
  assert.equal(classifyBodyStyle({ title: 'BMW i8 Cabrio' }), 'convertible');
  assert.equal(classifyBodyStyle({ title: 'Porsche 911 Targa 4S' }), 'convertible');
  assert.equal(classifyBodyStyle({ title: 'BMW i8 Coupé 2016' }), 'coupe');
  assert.equal(classifyBodyStyle({ title: 'BMW i8', bodyType: 'Coupe' }), 'coupe');
  assert.equal(classifyBodyStyle({ title: 'BMW i8', url: 'https://x.test/bmw-i8-roadster-123' }), 'convertible');
  assert.equal(classifyBodyStyle({ title: 'BMW i8 Roadster', bodyStyleHint: 'convertible' }), 'convertible');
});

test('classifyBodyStyle says "unknown" when the ad states nothing or contradicts itself', () => {
  assert.equal(classifyBodyStyle({ title: 'BMW i8' }), 'unknown');
  assert.equal(classifyBodyStyle({ title: 'BMW i8 Roadster or coupe look' }), 'unknown');
  assert.equal(classifyBodyStyle({ title: 'Fiat Spidersport' }), 'unknown'); // word must stand alone
  // A VIN-style type code in the title must NOT be read as a body style.
  assert.equal(classifyBodyStyle({ title: 'BMW i8 2Z41' }), 'unknown');
});

// ---------------------------------------------------------------- relevance filter
test('roadster search drops explicit coupes, keeps roadsters and unstated ads', () => {
  const q = 'bmw i8 roadster';
  assert.equal(isRelevantVehicleListing(car({ title: 'BMW i8 Roadster' }), q), true);
  assert.equal(isRelevantVehicleListing(car({ title: 'BMW i8' }), q), true); // unstated: kept, ranked lower
  assert.equal(isRelevantVehicleListing(car({ title: 'BMW i8 Coupe' }), q), false);
  assert.equal(isRelevantVehicleListing(car({ title: 'BMW i8 Coupé' }), q), false);
});

test('roadster search still rejects other models and makes', () => {
  const q = 'bmw i8 roadster';
  assert.equal(isRelevantVehicleListing(car({ title: 'BMW M8 Roadster' }), q), false);
  assert.equal(isRelevantVehicleListing(car({ title: 'BMW i3' }), q), false);
  assert.equal(isRelevantVehicleListing(car({ title: 'Mini Cooper Roadster' }), q), false);
});

test('plain "bmw i8" search is unaffected: coupes and roadsters both stay, and "20i - 8 fach bereift" is rejected', () => {
  assert.equal(isRelevantVehicleListing(car({ title: 'BMW i8 Coupe' }), 'bmw i8'), true);
  assert.equal(isRelevantVehicleListing(car({ title: 'BMW i8 Roadster' }), 'bmw i8'), true);
  assert.equal(isRelevantVehicleListing(car({ title: 'BMW i8' }), 'bmw i8'), true);
  assert.equal(isRelevantVehicleListing(car({ title: 'BMW X1 xDrive20i - 8 fach bereift', priceEur: 10500 }), 'bmw i8'), false);
  assert.equal(isRelevantVehicleListing(car({ title: 'BMW 118i Sport Line (F20) I 8-fach Bereift', priceEur: 8500 }), 'bmw i8'), false);
});

test('junk-price ads are still rejected (existing guard)', () => {
  assert.equal(isRelevantVehicleListing(car({ title: 'BMW i8 Roadster', priceEur: 900 }), 'bmw i8 roadster'), false);
});

// ---------------------------------------------------------------- ranking and pricing
test('confirmed roadsters rank above unconfirmed ads, and are tagged', () => {
  const unconfirmedCheap = car({ title: 'BMW i8', priceEur: 60000 });
  const confirmed = car({ title: 'BMW i8 Roadster', priceEur: 99000 });
  const ranked = scoreAndRankListings([unconfirmedCheap, confirmed], 'bmw i8 roadster');
  assert.equal(ranked[0], confirmed);
  assert.equal(confirmed.bodyStyleMatch, 'confirmed');
  assert.equal(unconfirmedCheap.bodyStyleMatch, 'unconfirmed');
});

test('an unconfirmed ad is NOT priced as a roadster just because the query said so', () => {
  const plain = car({ title: 'BMW i8', priceEur: 70000 });
  scoreAndRankListings([plain], 'bmw i8 roadster');
  const reference = calculateGreekImport(car({ title: 'BMW i8', priceEur: 70000 }), 'bmw i8');
  assert.equal(plain.greekImport.totalLandedGreeceEur, reference.totalLandedGreeceEur);
});

test('no body-style tags are added for a normal search', () => {
  const a = car({ title: 'BMW i8 Roadster' });
  scoreAndRankListings([a], 'bmw i8');
  assert.equal(a.bodyStyleMatch, undefined);
});

// ---------------------------------------------------------------- Greek benchmark (strictly live, zero snapshots)
const grLive = (title, priceEur) =>
  car({ marketplace: 'car.gr', country: 'GR', title, priceEur });

test('roadster search: Greek benchmark ignores non-confirmed Greek ads and says why', () => {
  const results = [
    { marketplace: 'car.gr', listings: [grLive('BMW i8', 69000), grLive('BMW i8', 72000)] },
    { marketplace: 'autoscout24.com', listings: [car({ title: 'BMW i8 Roadster', priceEur: 99000 })] },
  ];
  const payload = computeAggregatePayload('bmw i8 roadster', results, Date.now());
  assert.equal(payload.stats.lowestDomesticGrEur, null);
  assert.equal(payload.stats.grBenchmark.source, 'live');
  assert.equal(payload.stats.grBenchmark.snapshotAsOf, null);
  assert.match(payload.stats.grBenchmark.note, /No Greek ad is confirmed/);
  const foreign = payload.listings.find((x) => x.marketplace === 'autoscout24.com');
  assert.equal(foreign.savingsVsGrFloorEur, null); // no honest yardstick, so no savings figure
  assert.equal(payload.bodyStyleRequested, 'convertible');
  assert.deepEqual(
    { c: payload.bodyStyleSummary.confirmed, u: payload.bodyStyleSummary.unconfirmed },
    { c: 1, u: 2 }
  );
});

test('roadster search: a Greek ad that says "Roadster" does become the benchmark', () => {
  const results = [
    { marketplace: 'car.gr', listings: [grLive('BMW i8 Roadster', 130000), grLive('BMW i8', 69000)] },
    { marketplace: 'autoscout24.com', listings: [car({ title: 'BMW i8 Roadster', priceEur: 99000 })] },
  ];
  const payload = computeAggregatePayload('bmw i8 roadster', results, Date.now());
  assert.equal(payload.stats.lowestDomesticGrEur, 130000);
  assert.equal(payload.stats.grBenchmark.listingsConsidered, 1);
  assert.equal(payload.stats.grBenchmark.source, 'live');
});

test('plain search keeps the old benchmark: floor over all live Greek ads', () => {
  const results = [
    { marketplace: 'car.gr', listings: [grLive('BMW i8', 69000), grLive('BMW i8', 72000)] },
    { marketplace: 'autoscout24.com', listings: [car({ title: 'BMW i8', priceEur: 59000 })] },
  ];
  const payload = computeAggregatePayload('bmw i8', results, Date.now());
  assert.equal(payload.stats.lowestDomesticGrEur, 69000);
  assert.equal(payload.stats.grBenchmark.bodyStyleRequested, null);
  assert.equal(payload.stats.grBenchmark.source, 'live');
  assert.equal(payload.bodyStyleSummary, null);
});

test('applyArbitrageFields: foreign car gets savings, Greek car gets none, no floor means null', () => {
  const foreign = scoreAndRankListings([car({ priceEur: 59000 })], 'bmw i8')[0];
  applyArbitrageFields(foreign, 90000, 95000, false);
  assert.equal(foreign.savingsVsGrFloorEur, Math.round(90000 - foreign.landedGreeceEur));
  assert.equal(foreign.savingsVsGrMedianEur, Math.round(95000 - foreign.landedGreeceEur));

  const noFloor = scoreAndRankListings([car({ priceEur: 59000 })], 'bmw i8')[0];
  applyArbitrageFields(noFloor, null, null, false);
  assert.equal(noFloor.savingsVsGrFloorEur, null);

  const greek = scoreAndRankListings([grLive('BMW i8', 69000)], 'bmw i8')[0];
  applyArbitrageFields(greek, 90000, 95000, true);
  assert.equal(greek.savingsVsGrFloorEur, null);
});

// ---------------------------------------------------------------- OLX "VIN hidden by portal"
test('OLX advert that advertises a VIN but does not include it is flagged, not silently empty', async () => {
  const advert = { id: 123456, parametersDict: { has_vin: { values: [{ value: '1' }] } }, description: 'Nice car' };
  const d = await parseOlxAdvertDetail(advert);
  assert.equal(d.vin, null);
  assert.equal(d.vinHiddenByPortal, true);
});

test('OLX advert with no VIN flag is not marked hidden', async () => {
  const d = await parseOlxAdvertDetail({ id: 1, parametersDict: {}, description: 'x' });
  assert.equal(d.vinHiddenByPortal, false);
});

test('OLX advert whose description contains a real VIN is resolved and not marked hidden', async () => {
  const advert = {
    id: 99,
    parametersDict: { has_vin: { values: [{ value: '1' }] } },
    description: 'VIN: WBY2Z21040V345865 service history complete',
  };
  const d = await parseOlxAdvertDetail(advert);
  assert.equal(d.vin, 'WBY2Z21040V345865');
  assert.equal(d.vinHiddenByPortal, false);
});

// ---------------------------------------------------------------- HTTP: /api/apply-vin
async function withServer(fn) {
  const port = 43000 + Math.floor(Math.random() * 1000);
  const password = 'test-only-password';
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: fileURLToPath(new URL('.', import.meta.url)), // handles spaces in the folder name
    env: { ...process.env, PORT: String(port), ARGON_PASSWORD: password, CLOUD_NATIVE_FETCH: '1' },
    stdio: 'ignore',
  });
  let spawnError = null;
  child.on('error', (e) => { spawnError = e; });
  try {
    const base = `http://127.0.0.1:${port}`;
    let up = false;
    for (let i = 0; i < 60 && !up && !spawnError; i++) {
      try {
        const r = await fetch(`${base}/health`, { signal: AbortSignal.timeout(1000) });
        up = r.status > 0;
      } catch {
        await new Promise((r) => setTimeout(r, 250));
      }
    }
    assert.ok(!spawnError, `could not start server: ${spawnError?.message}`);
    assert.ok(up, 'server did not start in time');
    await fn(base, password);
  } finally {
    child.kill();
  }
}

test('/api/apply-vin: auth gate, bad input, and a good VIN re-prices the car as verified', async () => {
  await withServer(async (base, password) => {
    const post = (body, headers = {}) =>
      fetch(`${base}/api/apply-vin`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(body),
      });
    const auth = { 'x-argon-password': password };
    const item = scoreAndRankListings([car({ title: 'BMW i8 Roadster', priceEur: 99000 })], 'bmw i8 roadster')[0];

    // 1) no password -> refused
    assert.equal((await post({ item, vin: 'WBY2Z21040V345865' })).status, 401);

    // 2) not a VIN -> 400 with a readable message
    const bad = await post({ item, vin: 'NOTAVIN', query: 'bmw i8 roadster' }, auth);
    assert.equal(bad.status, 400);
    assert.match((await bad.json()).error, /not a valid VIN/);

    // 3) missing listing -> 400
    assert.equal((await post({ vin: 'WBY2Z21040V345865' }, auth)).status, 400);

    // 4) GET is not allowed
    assert.equal((await fetch(`${base}/api/apply-vin`, { headers: auth })).status, 405);

    // 5) good VIN
    const ok = await post({ item, vin: 'wby2z21040v345865', query: 'bmw i8 roadster', grFloorEur: 150000, grMedianEur: 160000 }, auth);
    assert.equal(ok.status, 200);
    const data = await ok.json();
    assert.equal(data.ok, true);
    assert.equal(data.item.vin, 'WBY2Z21040V345865');
    assert.equal(data.item.vinManual, true);
    assert.equal(data.item.vinHiddenByPortal, false);
    assert.equal(data.item.decodedVin?.ok, true);
    assert.equal(data.item.greekImport.isExactValuation, true);
    assert.equal(typeof data.item.savingsVsGrFloorEur, 'number');
    assert.equal(data.item.savingsVsGrFloorEur, Math.round(150000 - data.item.landedGreeceEur));
    assert.equal(data.item.valueScore, item.valueScore); // list-relative score is preserved
    assert.equal(item.vin, undefined); // the request body is not mutated server-side state

    // 6) VIN of a different make than the ad -> still applied, but the user is warned
    const wrongCar = await post({ item: { ...item, title: 'Audi A3 Sportback' }, vin: 'WBY2Z21040V345865', query: 'audi a3' }, auth);
    const wrongData = await wrongCar.json();
    assert.equal(wrongCar.status, 200);
    assert.ok(wrongData.warnings.some((w) => /decodes to/i.test(w)), 'expected a make-mismatch warning');
  });
});

test('cleanVin still rejects placeholders and I/O/Q', () => {
  assert.equal(cleanVin('WBY2Z21040V345865'), 'WBY2Z21040V345865');
  assert.equal(cleanVin('WBY2Z21O40V345865'), null);
  assert.equal(cleanVin('WBY2Z2104XXXXXXXX'), null);
});

// ---------------------------------------------------------------- universal query parsing
test('universal parser handles VW Golf GTI, Mercedes C200, BMW 320d, Porsche 911 GT3 RS', () => {
  const gti = parseMakeModelQuery('vw golf gti');
  assert.equal(gti.makeSlug, 'volkswagen');
  assert.equal(gti.baseModelSlug, 'golf');
  assert.ok(gti.trimTokens.includes('gti'));
  assert.equal(gti.cochesSlug, 'volkswagen-golf');

  const c200 = parseMakeModelQuery('mercedes c200');
  assert.equal(c200.makeSlug, 'mercedes-benz');
  assert.equal(c200.as24ModelSlug, 'c-200');
  assert.equal(c200.cochesSlug, 'mercedes-clase-c');
  assert.deepEqual(c200.mercedesBadge, { cls: 'c', num: '200', suf: '' });

  const c220 = parseMakeModelQuery('mercedes c 220 d amg');
  assert.equal(c220.makeSlug, 'mercedes-benz');
  assert.equal(c220.as24ModelSlug, 'c-220');
  assert.ok(c220.trimTokens.includes('amg'));

  const b320 = parseMakeModelQuery('bmw 320d');
  assert.equal(b320.makeSlug, 'bmw');
  assert.equal(b320.bmwSeriesNum?.series, '3');
  assert.equal(b320.bmwSeriesNum?.badge, '320d');
  assert.equal(b320.cochesSlug, 'bmw-serie-3');

  const gt3 = parseMakeModelQuery('porsche 911 gt3 rs');
  assert.equal(gt3.makeSlug, 'porsche');
  assert.equal(gt3.baseModelSlug, '911');
  assert.ok(gt3.trimTokens.includes('gt3'));
  assert.ok(gt3.trimTokens.includes('rs'));
});

test('universal parser infers make for make-less models, multi-word models, motorcycles, and vans', () => {
  const makeless = parseMakeModelQuery('golf gti');
  assert.equal(makeless.makeSlug, 'volkswagen');
  assert.equal(makeless.baseModelSlug, 'golf');
  assert.ok(makeless.trimTokens.includes('gti'));

  const rr = parseMakeModelQuery('range rover sport');
  assert.equal(rr.makeSlug, 'land-rover');
  assert.equal(rr.baseModelSlug, 'range-rover-sport');

  const moto = parseMakeModelQuery('bmw r 1250 gs');
  assert.equal(moto.makeSlug, 'bmw');
  assert.equal(moto.vehicleType, 'motorcycle');

  const van = parseMakeModelQuery('mercedes sprinter');
  assert.equal(van.makeSlug, 'mercedes-benz');
  assert.equal(van.vehicleType, 'van');
});

// ---------------------------------------------------------------- universal relevance filter
test('trim and badge relevance filters keep exact trims and drop wrong engines/parts', () => {
  assert.equal(isRelevantVehicleListing(car({ title: 'VW Golf VII 2.0 TSI GTI Performance', priceEur: 24500 }), 'vw golf gti'), true);
  assert.equal(isRelevantVehicleListing(car({ title: 'Volkswagen Golf 1.0 TSI Life', priceEur: 17900 }), 'vw golf gti'), false);
  assert.equal(isRelevantVehicleListing(car({ title: 'Volkswagen Golf 1.4 TSI GTE Hybrid', priceEur: 22900 }), 'vw golf gti'), false);
  assert.equal(isRelevantVehicleListing(car({ title: 'VW Golf GTI 2.0 TSI Motor Engine Complete', priceEur: 3900 }), 'vw golf gti'), false);

  assert.equal(isRelevantVehicleListing(car({ title: 'Mercedes-Benz C 200 AMG Line 9G-Tronic', priceEur: 28900 }), 'mercedes c200'), true);
  assert.equal(isRelevantVehicleListing(car({ title: 'Mercedes-Benz Třídy C, C200 4MATIC', priceEur: 29500 }), 'mercedes c200'), true);
  assert.equal(isRelevantVehicleListing(car({ title: 'Mercedes-Benz C 180 Avantgarde', priceEur: 21500 }), 'mercedes c200'), false);
  assert.equal(isRelevantVehicleListing(car({ title: 'Mercedes-Benz E 200 Avantgarde', priceEur: 31000 }), 'mercedes c200'), false);

  assert.equal(isRelevantVehicleListing(car({ title: 'BMW 320d Touring M-Sport', priceEur: 25900 }), 'bmw 320d'), true);
  assert.equal(isRelevantVehicleListing(car({ title: 'BMW 318d Advantage', priceEur: 19900 }), 'bmw 320d'), false);
  assert.equal(isRelevantVehicleListing(car({ title: 'BMW 520d Luxury', priceEur: 28900 }), 'bmw 320d'), false);

  assert.equal(isRelevantVehicleListing(car({ title: 'BMW R 1250 GS Adventure Triple Black', priceEur: 18900 }), 'bmw r 1250 gs'), true);
  assert.equal(isRelevantVehicleListing(car({ title: 'BMW R 1250 GS Akrapovic Uitlaat / Kofferset', priceEur: 750 }), 'bmw r 1250 gs'), false);
  assert.equal(isRelevantVehicleListing(car({ title: 'Honda CB 500 F', priceEur: 1200 }), 'honda cb 500'), true);
});

// ---------------------------------------------------------------- displacement cc, damage detection & VIN extraction
test('parseDisplacementCc handles cm3/ccm/liters and repairs 14993cc corruption', () => {
  assert.equal(parseDisplacementCc('1 499 cm3'), 1499);
  assert.equal(parseDisplacementCc('1 984 cm³'), 1984);
  assert.equal(parseDisplacementCc('2 998 ccm'), 2998);
  assert.equal(parseDisplacementCc('14993'), 1499);
  assert.equal(parseDisplacementCc(19843), 1984);
  assert.equal(parseDisplacementCc('2.0 l'), 2000);
});

test('detectDamagedOrSalvage catches multilingual crash disclosures while ignoring accident-free negations', () => {
  assert.equal(detectDamagedOrSalvage('BMW i8 Roadster INCIDENTATA motore ok'), true);
  assert.equal(detectDamagedOrSalvage('Unfallwagen Frontschaden bedingt fahrbereit'), true);
  assert.equal(detectDamagedOrSalvage('Golf GTI lekko uszkodzony przod'), true);
  assert.equal(detectDamagedOrSalvage('Schadeauto export'), true);
  assert.equal(detectDamagedOrSalvage('Τρακαρισμένο μπροστά πωλείται ως έχει'), true);

  assert.equal(detectDamagedOrSalvage('BMW i8 1. Hand Unfallfrei Scheckheft'), false);
  assert.equal(detectDamagedOrSalvage('VW Golf GTI bezwypadkowy serwis ASO'), false);
  assert.equal(detectDamagedOrSalvage('Mercedes C200 schadevrij Nederlands'), false);
  assert.equal(detectDamagedOrSalvage('Škoda Octavia nehavarované, první majitel'), false);
  assert.equal(detectDamagedOrSalvage('BMW 320d ατρακάριστο άριστο'), false);
  assert.equal(detectDamagedOrSalvage('Alfa Romeo Giulia senza incidenti mai incidentata'), false);
});

test('extractVinsFromText extracts expanded WMI brands, spaced/dashed labeled VINs, and split VINs', () => {
  assert.deepEqual(extractVinsFromText('Toyota Yaris Hybrid JTDKB20U883321456 clean car'), ['JTDKB20U883321456']);
  assert.deepEqual(extractVinsFromText('Hyundai i30 N-Line TMAH351AGJJ012345'), ['TMAH351AGJJ012345']);
  assert.deepEqual(extractVinsFromText('Kia Ceed U5YHN512ADL012345 1st owner'), ['U5YHN512ADL012345']);
  assert.deepEqual(extractVinsFromText('Fahrgestellnummer: WBA 3A510-70F 123456'), ['WBA3A51070F123456']);
  assert.deepEqual(extractVinsFromText('VIN: WBY2Z2104... full history ...040V345865'), ['WBY2Z21040V345865']);
  assert.deepEqual(extractVinsFromText('build hash a1b2c3d4e5f678901 and token ABCDEF12345678901'), []);
});

test('parseOlxAdvertDetail reads Standvirtual first_registration_year/month and clean cc', async () => {
  const d = await parseOlxAdvertDetail({
    id: 777,
    parametersDict: {
      first_registration_year: { values: [{ value: '2018', label: '2018' }] },
      first_registration_month: { values: [{ value: '7', label: 'Julho' }] },
      engine_capacity: { values: [{ value: '1499', label: '1 499 cm3' }] },
    },
    description: 'Carro impecavel sem acidentes',
  });
  assert.equal(d.year, 2018);
  assert.equal(d.registration, '07/2018');
  assert.equal(d.cc, 1499);
  assert.equal(d.crashed, false);
});

test('scanHtmlForVinAndSpecs parses AutoScout24 __NEXT_DATA__ plate, car-pass, co2, cc, and accident flag', async () => {
  const nextData = {
    props: {
      pageProps: {
        listingDetails: {
          vehicle: {
            licensePlate: '1-ABC-234',
            carpassMileageUrl: 'https://public.car-pass.be/vhr/12345678-1234-1234-1234-123456789abc',
            co2emissionInGramPerKmWithFallback: { raw: 42, formatted: '42 g/km' },
            rawDisplacementInCCM: 1499,
            firstRegistrationDateRaw: '2018-05-01',
            hadAccident: true,
            numberOfSeats: 4,
            description: 'Well maintained Belgian car',
          },
        },
      },
    },
  };
  const html = `<html><head><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(nextData)}</script></head><body></body></html>`;
  const parsed = await scanHtmlForVinAndSpecs(html);
  assert.equal(parsed.licensePlate, '1-ABC-234');
  assert.equal(parsed.carPassUrl, 'https://public.car-pass.be/vhr/12345678-1234-1234-1234-123456789abc');
  assert.equal(parsed.co2, 42);
  assert.equal(parsed.cc, 1499);
  assert.equal(parsed.registration, '05/2018');
  assert.equal(parsed.crashed, true);
});

// ---------------------------------------------------------------- dedup & crashed KPI guard
test('deduplicateListings collapses cross-portal AutoScout24 UUID duplicates and merges VIN/Car-Pass', () => {
  const uuid = '11111111-2222-3333-4444-555555555555';
  const a = car({
    marketplace: 'autoscout24.com',
    country: 'BE',
    title: 'BMW i8 Coupe',
    priceEur: 55000,
    url: `https://www.autoscout24.com/offers/bmw-i8-${uuid}`,
    vin: null,
    carPassVerified: false,
  });
  const b = car({
    marketplace: 'mobile.de',
    country: 'BE',
    title: 'BMW i8 Coupe',
    priceEur: 55000,
    url: `https://www.autoscout24.de/angebote/bmw-i8-${uuid}`,
    vin: 'WBY2Z21040V345865',
    carPassVerified: true,
    carPassUrl: 'https://public.car-pass.be/vhr/12345678-1234-1234-1234-123456789abc',
  });
  const { deduped, removedCount } = deduplicateListings([a, b]);
  assert.equal(deduped.length, 1);
  assert.equal(removedCount, 1);
  assert.equal(deduped[0].vin, 'WBY2Z21040V345865');
  assert.equal(deduped[0].carPassVerified, true);
  assert.ok(Array.isArray(deduped[0].alsoSeenOn) && deduped[0].alsoSeenOn.length === 1);
});

test('computeAggregatePayload excludes crashed listings from clean KPI floor and sets lowestLandedItem accurately', () => {
  const results = [
    {
      marketplace: 'subito.it',
      listings: [
        car({ marketplace: 'subito.it', country: 'IT', title: 'BMW i8 INCIDENTATA', priceEur: 35800, crashed: true }),
      ],
    },
    {
      marketplace: 'autoscout24.com',
      listings: [
        car({ marketplace: 'autoscout24.com', country: 'DE', title: 'BMW i8 Clean', priceEur: 52000, crashed: false }),
        car({ marketplace: 'autoscout24.com', country: 'DE', title: 'BMW i8 Expensive', priceEur: 68000, crashed: false }),
      ],
    },
  ];
  const payload = computeAggregatePayload('bmw i8', results, Date.now());
  assert.equal(payload.stats.crashedCount, 1);
  assert.equal(payload.stats.lowestPriceEur, 52000);
  assert.equal(payload.stats.lowestLandedItem.priceEur, 52000);
  assert.equal(payload.stats.lowestLandedGreeceEur, payload.stats.lowestLandedItem.landedGreeceEur);
});

// ---------------------------------------------------------------- VIN hardening, WMIs, JSON-LD, FX & safe twin dedup
test('cleanVin rejects EU/Polish placeholder words, zero masks, X masks and repeating chars', () => {
  assert.equal(cleanVin('ZADZW00000000000N'), null);
  assert.equal(cleanVin('XXXXXXXXXXXXXXXXX'), null);
  assert.equal(cleanVin('BRAKV123456789012'), null);
  assert.equal(cleanVin('PODAM987654321012'), null);
  assert.equal(cleanVin('WVWZZZ1KZ00000123'), null);
  assert.equal(cleanVin('WVWZZZ1KZ11111112'), null);
  assert.equal(cleanVin('FAKEV123456789012'), null);
  assert.equal(cleanVin('WVWZZZAUZKW123456'), 'WVWZZZAUZKW123456');
});

test('decodeVin recognizes modern EV/EU/Asian WMIs and does not fabricate modelYear', async () => {
  const chery = await decodeVin('LVVDB21B9RD000123', null, { fastLocal: true });
  assert.ok(chery && chery.make && /chery|omoda|jaecoo/i.test(chery.make), `Expected Chery/Omoda/Jaecoo, got ${chery?.make}`);
  const xpeng = await decodeVin('LMG123456P1234567', null, { fastLocal: true });
  assert.ok(xpeng && /xpeng/i.test(xpeng.make || ''), `Expected XPeng, got ${xpeng?.make}`);
  const nio = await decodeVin('LJ1123456P1234567', null, { fastLocal: true });
  assert.ok(nio && /nio/i.test(nio.make || ''), `Expected NIO, got ${nio?.make}`);
  const honda = await decodeVin('ZDC123456L1234567', null, { fastLocal: true });
  assert.ok(honda && /honda/i.test(honda.make || ''), `Expected Honda, got ${honda?.make}`);
  const suzuki = await decodeVin('MBH123456M1234567', null, { fastLocal: true });
  assert.ok(suzuki && /suzuki/i.test(suzuki.make || ''), `Expected Suzuki, got ${suzuki?.make}`);
  const volvoUs = await decodeVin('7JR123456R1234567', null, { fastLocal: true });
  assert.ok(volvoUs && /volvo/i.test(volvoUs.make || ''), `Expected Volvo, got ${volvoUs?.make}`);
  const noYear = await decodeVin('WVWZZZAUZ0W123456', null, { fastLocal: true });
  assert.equal(noYear?.modelYear ?? null, null);
});

test('scanHtmlForVinAndSpecs extracts Schema.org JSON-LD VIN, plate and displacement', async () => {
  const html = `
    <html><head>
      <script type="application/ld+json">
        {"@context":"https://schema.org","@type":"Car","name":"VW Golf GTI","vehicleIdentificationNumber":"WVWZZZCDZMW123456","licensePlate":"H-550-BS","vehicleEngine":{"engineDisplacement":{"value":1984}}}
      </script>
    </head><body></body></html>
  `;
  const scanned = await scanHtmlForVinAndSpecs(html);
  assert.equal(scanned.vin, 'WVWZZZCDZMW123456');
  assert.equal(scanned.licensePlate, 'H-550-BS');
  assert.equal(scanned.cc, 1984);
});

test('deduplicateListings merges olx.pl VIN onto otomoto.pl twin with small FX delta and US-import flag', () => {
  const olx = car({
    marketplace: 'olx.pl',
    country: 'PL',
    title: 'Volkswagen Golf GTI 2021',
    year: 2021,
    mileageKm: 54321,
    priceEur: 26120,
    vin: 'WVWZZZCDZMW654321',
    usImportWarning: true,
    originCountryLabel: 'Stany Zjednoczone',
  });
  const otomoto = car({
    marketplace: 'otomoto.pl',
    country: 'PL',
    title: 'Volkswagen Golf GTI DSG',
    year: 2021,
    mileageKm: 54340,
    priceEur: 26240,
    vin: null,
  });
  const { deduped, removedCount } = deduplicateListings([otomoto, olx]);
  assert.equal(deduped.length, 1);
  assert.equal(removedCount, 1);
  assert.equal(deduped[0].vin, 'WVWZZZCDZMW654321');
  assert.equal(deduped[0].usImportWarning, true);
  assert.equal(deduped[0].originCountryLabel, 'Stany Zjednoczone');
  assert.ok(deduped[0].alsoSeenOn?.includes('otomoto.pl'));
});

test('deduplicateListings NEVER merges two distinct cars with conflicting VINs or round-km price gap', () => {
  const carA = car({
    marketplace: 'olx.pl',
    country: 'PL',
    title: 'Volkswagen Golf GTI',
    year: 2021,
    mileageKm: 54321,
    priceEur: 26120,
    vin: 'WVWZZZCDZMW111111',
  });
  const carB = car({
    marketplace: 'motogratka.pl',
    country: 'PL',
    title: 'Volkswagen Golf GTI',
    year: 2021,
    mileageKm: 54330,
    priceEur: 26150,
    vin: 'WVWZZZCDZMW222222',
  });
  const roundA = car({
    marketplace: 'olx.pl',
    country: 'PL',
    title: 'Volkswagen Golf GTI',
    year: 2021,
    mileageKm: 50000,
    priceEur: 24900,
    vin: null,
  });
  const roundB = car({
    marketplace: 'otomoto.pl',
    country: 'PL',
    title: 'Volkswagen Golf GTI',
    year: 2021,
    mileageKm: 50000,
    priceEur: 25200,
    vin: null,
  });
  assert.equal(deduplicateListings([carA, carB]).deduped.length, 2);
  assert.equal(deduplicateListings([roundA, roundB]).deduped.length, 2);
});

test('getFxRate returns live-updated positive FX rates and falls back to 1 for EUR/unknown', () => {
  assert.equal(getFxRate('EUR'), 1);
  assert.ok(getFxRate('CZK') > 20 && getFxRate('CZK') < 30);
  assert.ok(getFxRate('PLN') > 3.5 && getFxRate('PLN') < 5.5);
  assert.ok(getFxRate('RON') > 4.5 && getFxRate('RON') < 6.0);
  setFxRates({ CZK: 24.5 });
  assert.equal(getFxRate('UNKNOWN_ISO'), 1);
});

test('detectDamagedOrSalvage ignores multilingual negations and still flags real damage', () => {
  assert.equal(detectDamagedOrSalvage('PPF ochranné folie, nikdy havarované, top stav'), false);
  assert.equal(detectDamagedOrSalvage('1ère peinture - non accidentée - Etat neuf'), false);
  assert.equal(detectDamagedOrSalvage('VW Golf GTI - bezwypadkowy, nieuszkodzony'), false);
  assert.equal(detectDamagedOrSalvage('Porsche 911 GT3 ohne Unfall, nicht beschädigt'), false);
  assert.equal(detectDamagedOrSalvage('Toyota Yaris sin accidentes, non incidentata'), false);
  assert.equal(detectDamagedOrSalvage('BMW 320d ατρακάριστο, δεν έχει τρακαριστεί'), false);
  assert.equal(detectDamagedOrSalvage('BMW i8 Roadster INCIDENTATA da riparare'), true);
  assert.equal(detectDamagedOrSalvage('Golf 7 GTI Unfallwagen Motorschaden'), true);
  assert.equal(detectDamagedOrSalvage('Skoda Octavia uszkodzony przód po wypadku'), true);
});

test('isRelevantVehicleListing rejects Czech/Slovak bare engine and parts ads', () => {
  assert.equal(
    isRelevantVehicleListing(
      car({ marketplace: 'auto.bazos.cz', country: 'CZ', title: 'Motor benzínový CXCB 2.0TFSI 162KW VW Golf 7 GTI 2018', priceEur: 3470 }),
      'vw golf gti'
    ),
    false
  );
  assert.equal(
    isRelevantVehicleListing(
      car({ marketplace: 'auto.bazos.sk', country: 'SK', title: 'Rozpredám BMW 320d na diely', priceEur: 1800 }),
      'bmw 320d'
    ),
    false
  );
  assert.equal(
    isRelevantVehicleListing(
      car({ marketplace: 'auto.bazos.cz', country: 'CZ', title: 'VW Golf 7 GTI 2.0 TSI 169kW 2018', priceEur: 16900 }),
      'vw golf gti'
    ),
    true
  );
});

test('scanHtmlForVinAndSpecs isolates Kleinanzeigen representativeOfPage:false and Bazos Podobné inzeráty', async () => {
  const kaHtml = `
    <html><head>
      <script type="application/ld+json">
        {"@type":"Car","representativeOfPage":true,"description":"Sauberes Auto, unfallfrei, Top Zustand"}
      </script>
      <script type="application/ld+json">
        {"@type":"Car","representativeOfPage":false,"vehicleIdentificationNumber":"VNKKD3D350A114418","description":"Unfallwagen Motorschaden"}
      </script>
    </head><body>
      <h1 id="viewad-title">Toyota Yaris Hybrid</h1>
      <p id="viewad-description-text">Gepflegtes Fahrzeug ohne Unfall.</p>
    </body></html>
  `;
  const kaRes = await scanHtmlForVinAndSpecs(kaHtml);
  assert.equal(kaRes.vin, null);
  assert.equal(kaRes.crashed, false);

  const bazosHtml = `
    <html><body>
      <h1 class="nadpisdetail">VW Golf 7 GTI</h1>
      <div class="popisdetail">Perfektní stav, nikdy havarované.</div>
      <div>Podobné inzeráty</div>
      <div>Havarované auto VIN WVWZZZAUZLP999999</div>
    </body></html>
  `;
  const bzRes = await scanHtmlForVinAndSpecs(bazosHtml);
  assert.equal(bzRes.vin, null);
  assert.equal(bzRes.crashed, false);
});

test('detectDamagedOrSalvage handles multi-word negations ("není stočené ani bourané", "keine Vorbesitzer und Unfallschäden")', () => {
  assert.equal(detectDamagedOrSalvage('auto bylo dovezené z Nizozemska, není stočené ani bourané – Cebia OK'), false);
  assert.equal(detectDamagedOrSalvage('VOZIDLO NEBYLO V MINULOSTI HAVAROVANÉ, auto nebylo nikdy v minulosti havarované'), false);
  assert.equal(detectDamagedOrSalvage('1. Hand, keine Vorbesitzer und Unfallschäden, unfall- und schadenfrei'), false);
  assert.equal(detectDamagedOrSalvage('Nikdy nebolo búrané, žiadne poškodenie, żadnych uszkodzeń'), false);
  assert.equal(detectDamagedOrSalvage('Pojazdne, lehce bourané na levý bok'), true);
  assert.equal(detectDamagedOrSalvage('Vozidlo je havarované na zadní část'), true);
});

test('isRelevantVehicleListing rejects WTB/parts ads while preserving trim names like Porsche 911 Turbo', () => {
  assert.equal(
    isRelevantVehicleListing(
      car({ marketplace: 'auto.bazos.cz', country: 'CZ', title: 'Koupím VW Golf 7 GTI do 15000 EUR', priceEur: 14000 }),
      'vw golf gti'
    ),
    false
  );
  assert.equal(
    isRelevantVehicleListing(
      car({ marketplace: 'auto.bazos.cz', country: 'CZ', title: 'Motor s převodovkou VW Golf 7 GTI', priceEur: 3200 }),
      'vw golf gti'
    ),
    false
  );
  assert.equal(
    isRelevantVehicleListing(
      car({ marketplace: 'autoscout24.com', country: 'DE', title: 'Porsche 911 Turbo S Coupe PDK', priceEur: 165000 }),
      'porsche 911 turbo'
    ),
    true
  );
});

test('scanHtmlForVinAndSpecs slices Kleinanzeigen sidebar after viewad-similarity and preserves target attributes', async () => {
  const kaHtml = `
    <html><body>
      <h1 id="viewad-title">Toyota Yaris Hybrid</h1>
      <div id="viewad-details"><span>VIN: VNKKD3D350A114418</span></div></div>
      <p id="viewad-description-text">Unfallfrei, top gepflegt.</p>
      <div id="viewad-similarity">
        <div>Similar ad: Unfallwagen Totalschaden WVWZZZCD1PW123456</div>
      </div>
    </body></html>
  `;
  const res = await scanHtmlForVinAndSpecs(kaHtml);
  assert.equal(res.vin, 'VNKKD3D350A114418');
  assert.equal(res.crashed, false);
});

test('PORTAL_CATALOG registers strictly EU-27 zero-WAF live portals covering all 27 Member States (102 direct + 4 proxied = 106 total, zero UK/CH/NO)', () => {
  assert.equal(PORTAL_CATALOG.length, 102);
  const coveredCountries = new Set(PORTAL_CATALOG.map((p) => p.country).filter((c) => c !== 'EU'));
  for (const cc of EU27_COUNTRY_CODES) {
    assert.ok(coveredCountries.has(cc), `EU-27 Member State missing direct portal coverage: ${cc}`);
  }
  for (const [id, country] of [
    ['xe.gr', 'GR'],
    ['automarin.gr', 'GR'],
    ['stock-center.gr', 'GR'],
    ['sfakianakis-epiloges.gr', 'GR'],
    ['autodeal.one', 'GR'],
    ['autobild.de', 'DE'],
    ['pkw.de', 'DE'],
    ['instamotion.com', 'DE'],
    ['kleinanzeigen.de', 'DE'],
    ['autotalli.com', 'FI'],
    ['autoplius.lt', 'LT'],
    ['ss.com', 'LV'],
    ['doberavto.si', 'SI'],
    ['bytbil.com', 'SE'],
    ['autodiiler.ee', 'EE'],
    ['windsor.ie', 'IE'],
    ['joeduffy.ie', 'IE'],
    ['kearys.ie', 'IE'],
    ['luxauto.lu', 'LU'],
    ['mycar.lu', 'LU'],
    ['maltapark.com', 'MT'],
    ['autotrader.com.cy', 'CY'],
    ['cars.bg', 'BG'],
    ['index.hr', 'HR'],
    ['auti.hr', 'HR'],
    ['vroom.be', 'BE'],
    ['automobile.it', 'IT'],
    ['coches.com', 'ES'],
    ['autohus.de', 'DE'],
    ['riddermarkbil.se', 'SE'],
    ['ocasionplus.com', 'ES'],
    ['viabovag.nl', 'NL'],
    ['custojusto.pt', 'PT'],
    ['hrmotor.com', 'ES'],
    ['cardoen.be', 'BE'],
    ['autohero.de', 'DE'],
    ['autohero.fr', 'FR'],
    ['autohero.it', 'IT'],
    ['autohero.es', 'ES'],
    ['autohero.nl', 'NL'],
    ['autohero.be', 'BE'],
    ['autohero.at', 'AT'],
    ['autohero.pl', 'PL'],
    ['autohero.se', 'SE'],
    ['paruvendu.fr', 'FR'],
    ['sprzedajemy.pl', 'PL'],
    ['saka.fi', 'FI'],
    ['autovia.sk', 'SK'],
  ]) {
    assert.ok(PORTAL_CATALOG.some((p) => p.id === id && p.country === country), `Missing live ${country} portal: ${id}`);
  }
  for (const p of PORTAL_CATALOG) {
    assert.ok(p.country === 'EU' || EU27_COUNTRY_CODES.has(p.country), `Non-EU portal country: ${p.id} (${p.country})`);
    assert.ok(!/\.(?:co\.uk|uk|ch|no)$/i.test(p.id), `Non-EU portal domain: ${p.id}`);
  }
  const dwaIds = PORTAL_CATALOG.filter((p) => p.id.startsWith('dasweltauto.')).map((p) => p.id).sort();
  assert.deepEqual(dwaIds, [
    'dasweltauto.at',
    'dasweltauto.bg',
    'dasweltauto.cz',
    'dasweltauto.hr',
    'dasweltauto.hu',
    'dasweltauto.ro',
    'dasweltauto.si',
    'dasweltauto.sk',
  ]);
  const tasks = getActiveMarketplaceTasks('bmw i8');
  assert.equal(tasks.length, getActivePortalCatalog().length);
});

test('RESIDENTIAL_PROXY_PORTALS dynamically expands active catalog from 102 to 106 when RESIDENTIAL_PROXY_URL is set', () => {
  const prev = process.env.RESIDENTIAL_PROXY_URL;
  try {
    delete process.env.RESIDENTIAL_PROXY_URL;
    assert.equal(parseResidentialProxyConfig(), null);
    assert.equal(getActivePortalCatalog().length, 102);
    assert.equal(getActiveMarketplaceTasks('bmw i8').length, 102);

    assert.equal(parseResidentialProxyConfig('invalid-url'), null);
    const parsed = parseResidentialProxyConfig('http://u1:p1_country-gr@proxy.example.com:12321');
    assert.equal(parsed?.host, 'proxy.example.com');
    assert.equal(parsed?.port, '12321');
    assert.equal(parsed?.username, 'u1');

    process.env.RESIDENTIAL_PROXY_URL = 'http://u1:p1@proxy.example.com:12321';
    const active = getActivePortalCatalog();
    assert.equal(active.length, 106);
    assert.equal(active[0].id, 'car.gr');
    for (const id of ['car.gr', 'willhaben.at', 'subito.it', 'wallapop.com']) {
      assert.ok(active.some((p) => p.id === id), `Expected proxied portal ${id}`);
    }
    assert.equal(getActiveMarketplaceTasks('bmw i8').length, 106);
    assert.equal(RESIDENTIAL_PROXY_PORTALS.length, 4);
  } finally {
    if (prev === undefined) delete process.env.RESIDENTIAL_PROXY_URL;
    else process.env.RESIDENTIAL_PROXY_URL = prev;
  }
});

test('isEu27Listing strictly blocks UK, Switzerland, Norway, US and non-EU hosts', () => {
  assert.equal(normalizeEuCountryCode('COUNTRY_GERMANY'), 'DE');
  assert.equal(normalizeEuCountryCode('COUNTRY_SWITZERLAND'), 'CH');
  assert.equal(normalizeEuCountryCode('UK'), 'GB');
  assert.equal(isEu27Listing({ country: 'DE', url: 'https://www.autoscout24.de/offers/1' }), true);
  assert.equal(isEu27Listing({ country: 'SE', url: 'https://www.blocket.se/mobility/item/1' }), true);
  assert.equal(isEu27Listing({ country: 'DK', url: 'https://www.dba.dk/mobility/item/1' }), true);
  assert.equal(isEu27Listing({ country: 'CH', url: 'https://www.autoscout24.com/offers/1' }), false);
  assert.equal(isEu27Listing({ country: 'GB', url: 'https://www.autoscout24.com/offers/1' }), false);
  assert.equal(isEu27Listing({ country: 'NO', url: 'https://www.finn.no/mobility/item/1' }), false);
  assert.equal(isEu27Listing({ country: 'EU', url: 'https://www.autotrader.co.uk/car-details/1' }), false);
  const cyCar = { country: 'CY', url: 'https://www.car.com.cy/1' };
  assert.equal(isEu27Listing(cyCar), true);
  assert.equal(cyCar.isRhdMarket, true);
});

test('matchesUserFilters strictly enforces minYear, maxPrice, maxKm and blocks oldtimer/unknown-year/typo-gen leaks', () => {
  // Rejects explicit older years (e.g. post-Stage-2 Blocket/DBA 1969/2018)
  assert.equal(matchesUserFilters({ title: 'Chevrolet Corvette', year: 1969, priceEur: 37320, mileageKm: 80000 }, 'corvette', { minYear: '2021' }), false);
  assert.equal(matchesUserFilters({ title: 'Chevrolet Corvette', year: 2018, priceEur: 105774, mileageKm: 25000 }, 'corvette', { minYear: '2021' }), false);
  // Rejects unknown-year (year: null) used/oldtimer cars when minYear is active
  assert.equal(matchesUserFilters({ title: 'Chevrolet Corvette C4 5.7', year: null, priceEur: 17990, mileageKm: null }, 'corvette', { minYear: '2021' }), false);
  assert.equal(matchesUserFilters({ title: 'Chevrolet Corvette Stingray', year: null, priceEur: 55000, mileageKm: 45000 }, 'corvette', { minYear: '2021' }), false);
  // Rejects seller re-registration typo year on older generations (C3/C4/C7 with yr=2022/2023/2024)
  assert.equal(matchesUserFilters({ title: 'Chevrolet corvette c3 stingray 427ci v8', year: 2023, priceEur: 60000, mileageKm: 42000 }, 'corvette', { minYear: '2021' }), false);
  assert.equal(matchesUserFilters({ title: 'CHEVROLET CORVETTE C4 Coupé 5.7 V8', year: 2024, priceEur: 21990, mileageKm: 90000 }, 'corvette', { minYear: '2021' }), false);
  assert.equal(matchesUserFilters({ title: 'Chevrolet Corvette VII (C7) Stingray', year: 2021, priceEur: 76293, mileageKm: 30000 }, 'corvette', { minYear: '2021' }), false);
  // Keeps valid 2021+, MY2026 titles, and brand-new unregistered stock (km <= 500)
  assert.equal(matchesUserFilters({ title: 'Chevrolet Corvette C8 Stingray', year: 2022, priceEur: 94990, mileageKm: 10850 }, 'corvette', { minYear: '2021' }), true);
  const my26 = { title: 'Chevrolet Corvette C8 MY2026 COUPE 3LT', year: null, priceEur: 124900, mileageKm: 10 };
  assert.equal(matchesUserFilters(my26, 'corvette', { minYear: '2021' }), true);
  assert.equal(my26.year, 2026);
  const newUnreg = { title: 'Chevrolet Corvette C8 STINGRAY COUPE', year: null, registration: '- (First Registration)', priceEur: 111583, mileageKm: 10 };
  assert.equal(matchesUserFilters(newUnreg, 'corvette', { minYear: '2021' }), true);
  assert.ok(newUnreg.year >= 2025);
  // Strictly enforces maxPrice and maxKm (rejects missing/null too)
  assert.equal(matchesUserFilters({ title: 'Corvette C8', year: 2022, priceEur: 110000, mileageKm: 5000 }, 'corvette', { maxPrice: '100000' }), false);
  assert.equal(matchesUserFilters({ title: 'Corvette C8', year: 2022, priceEur: 95000, mileageKm: null }, 'corvette', { maxKm: '30000' }), false);
  assert.equal(matchesUserFilters({ title: 'Corvette C8', year: 2022, priceEur: 95000, mileageKm: 12000 }, 'corvette', { minYear: '2021', maxPrice: '100000', maxKm: '30000' }), true);
  // Rejects Czech wheel sets under €6,000, Slovak/Czech rentals ("na prenájom"), and installment down payments ("NA SPLÁTKY")
  assert.equal(isRelevantVehicleListing({ title: 'Corvette C8 komplet kola 245/35ZR19 305/30ZR20 originál', priceEur: 2654 }, 'corvette'), false);
  assert.equal(isRelevantVehicleListing({ title: 'Chevrolet Corvette C8 - 6.2 V8 Stingray na prenájom', priceEur: 4960 }, 'corvette'), false);
  assert.equal(isRelevantVehicleListing({ title: 'CORVETTE C8 2021 354 kw NA SPLÁTKY', priceEur: 18330 }, 'corvette'), false);
  // Rejects seller year typo (2025) when verified VIN 10th char proves factory MY2015 (F)
  assert.equal(matchesUserFilters({ title: 'CHEVROLET CORVETTE STINGRAY', year: 2025, vin: '1G1Y92D75F5105214', priceEur: 61990 }, 'corvette', { minYear: '2021' }), false);
  // Central enforcement inside computeAggregatePayload drops leaked <minYear listings
  const agg = computeAggregatePayload(
    'corvette',
    [{ marketplace: 'dba.dk', tookMs: 500, count: 2, listings: [
      { marketplace: 'dba.dk', country: 'DK', id: '1', title: 'Chevrolet Corvette', year: 1969, priceEur: 37320, url: 'https://www.dba.dk/1' },
      { marketplace: 'dba.dk', country: 'DK', id: '2', title: 'Chevrolet Corvette C8', year: 2022, priceEur: 105000, url: 'https://www.dba.dk/2' },
    ] }],
    Date.now(),
    { minYear: '2021' }
  );
  assert.equal(agg.listings.length, 1);
  assert.equal(agg.listings[0].year, 2022);
});

test('parseMakeModelQuery strips generic vehicle noise words ("smart cars" -> "smart", "used porsche" -> "porsche")', () => {
  const sc = parseMakeModelQuery('smart cars');
  assert.equal(sc.makeSlug, 'smart');
  assert.equal(sc.modelSlug, '');
  assert.equal(sc.baseModelSlug, '');
  assert.equal(sc.rawWithoutBodyStyle, 'smart');
  const up = parseMakeModelQuery('used porsche 911');
  assert.equal(up.makeSlug, 'porsche');
  assert.equal(up.baseModelSlug, '911');
});

test('isRelevantVehicleListing enforces generation boundaries on corvette c8 and porsche 911 992', () => {
  assert.equal(
    isRelevantVehicleListing(car({ title: 'Chevrolet Corvette C8 Stingray 6.2 V8', year: 2022, priceEur: 95000 }), 'corvette c8'),
    true
  );
  assert.equal(
    isRelevantVehicleListing(car({ title: 'Chevrolet Corvette Stingray 3LT', year: 2023, priceEur: 102000 }), 'corvette c8'),
    true
  );
  assert.equal(
    isRelevantVehicleListing(car({ title: 'Chevrolet Corvette C7 Stingray 6.2 V8', year: 2016, priceEur: 55000 }), 'corvette c8'),
    false
  );
  assert.equal(
    isRelevantVehicleListing(car({ title: 'Chevrolet Corvette Stingray Coupe', year: 2015, priceEur: 52000 }), 'corvette c8'),
    false
  );
  assert.equal(
    isRelevantVehicleListing(car({ title: 'Porsche 911 Carrera S 991', year: 2014, priceEur: 85000 }), 'porsche 911 992'),
    false
  );
  assert.equal(
    isRelevantVehicleListing(car({ title: 'Porsche 911 Carrera S PDK', year: 2021, priceEur: 125000 }), 'porsche 911 992'),
    true
  );
});

test('parseEuSafetyGateXml extracts Motor vehicles notifications and ignores toys/electronics', () => {
  const xml = `
    <Safety-Gate>
      <notifications>
        <caseNumber>SR/03643/26</caseNumber>
        <publicationDate>08-12-2026</publicationDate>
        <category><![CDATA[Motor vehicles]]></category>
        <product><![CDATA[Passenger car]]></product>
        <brand><![CDATA[Citroën]]></brand>
        <name><![CDATA[C3 V5]]></name>
        <type_numberOfModel><![CDATA[e2*2018/858*00035*10]]></type_numberOfModel>
        <riskType><![CDATA[Injuries]]></riskType>
        <danger><![CDATA[Brake pedal linkage pin defect]]></danger>
        <reference><![CDATA[https://ec.europa.eu/safety-gate-alerts/screen/webReport/alertDetail/10119651]]></reference>
      </notifications>
      <notifications>
        <caseNumber>SR/99999/26</caseNumber>
        <category><![CDATA[Toys]]></category>
        <brand><![CDATA[ToyCar]]></brand>
      </notifications>
    </Safety-Gate>
  `;
  const items = parseEuSafetyGateXml(xml);
  assert.equal(items.length, 1);
  assert.equal(items[0].caseNumber, 'SR/03643/26');
  assert.equal(items[0].publicationDate, '2026-12-08');
  assert.equal(items[0].brand, 'Citroën');
  assert.equal(items[0].typeApproval, 'e2*2018/858*00035*10');
});

test('scanHtmlForVinAndSpecs extracts Nordic <dt>/<dd> VIN + Plate cleanly without throwing', async () => {
  const seHtml = `
    <html><body>
      <h1>BMW i8 Coupé</h1>
      <dl>
        <dt>Chassinummer</dt><dd>WBY2Z21060V345933</dd>
        <dt>Registreringsnummer</dt><dd>GRE63T</dd>
        <dt>Modellår</dt><dd>2015</dd>
        <dt>Säten</dt><dd>4</dd>
      </dl>
    </body></html>
  `;
  const res = await scanHtmlForVinAndSpecs(seHtml);
  assert.equal(res.vin, 'WBY2Z21060V345933');
  assert.equal(res.licensePlate, 'GRE63T');
  assert.equal(res.registration, '2015');
  assert.equal(res.seats, 4);
  // Also verify pages without licensePlate never throw
  const plainHtml = '<html><body><h1>BMW i8</h1><p>Clean car unfallfrei</p></body></html>';
  const res2 = await scanHtmlForVinAndSpecs(plainHtml);
  assert.equal(res2.licensePlate, null);
  assert.equal(res2.crashed, false);
});

test('extractVinsFromText blocks lowercase hex tracking hashes (1c6e09f05d9091300) while preserving real VINs', () => {
  const htmlJunk = 'analytics id 1c6e09f05d9091300 and token 1c6e09f05d9091300 in script';
  assert.deepEqual(extractVinsFromText(htmlJunk), []);
  const realText = 'Mercedes C200 chassis WDD2050041R307671 and Corvette 1G1YB2D40T5100394';
  const found = extractVinsFromText(realText);
  assert.ok(found.includes('WDD2050041R307671'));
  assert.ok(found.includes('1G1YB2D40T5100394'));
});

test('scanHtmlForVinAndSpecs extracts prefixed AutoScout24 offerReference VINs', async () => {
  const as24Html = `<html><body><script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
    props: {
      pageProps: {
        listingDetails: {
          identifier: { offerReference: 'GW-WBY2Z21040V345865' },
          vehicle: { modelVersionInput: 'i8 Coupe eDrive' },
          description: 'Clean German car',
        },
      },
    },
  })}</script></body></html>`;
  const res = await scanHtmlForVinAndSpecs(as24Html);
  assert.equal(res.vin, 'WBY2Z21040V345865');
});

test('decodeVin fastLocal resolves EU VDS patterns (VW Golf, Mercedes C-Class, Chevrolet Corvette)', async () => {
  const golf = await decodeVin('WVWZZZ1KZ7W194232', 2007, { fastLocal: true });
  assert.equal(golf.make, 'Volkswagen');
  assert.equal(golf.model, 'Golf');

  const c200 = await decodeVin('WDD2050041R307671', 2017, { fastLocal: true });
  assert.equal(c200.make, 'Mercedes-Benz');
  assert.equal(c200.model, 'C-Class');

  const c8 = await decodeVin('1G1YB2D40T5100394', 2026, { fastLocal: true });
  assert.equal(c8.make, 'Chevrolet');
  assert.equal(c8.model, 'Corvette');
});

test('worldwide VIN intelligence lookup modules handle invalid/empty inputs cleanly without throwing', async () => {
  assert.equal(typeof prewarmEuSafetyGate, 'function');
  assert.equal(typeof prewarmGermanKbaRecalls, 'function');
  assert.equal(await lookupSloveniaAvtologByVin(''), null);
  assert.equal(await lookupSloveniaAvtologByVin('INVALID'), null);
  assert.equal(await lookupRomaniaPoliceStolenByVin(''), null);
  assert.equal(await lookupRomaniaPoliceStolenByVin('INVALID'), null);
  assert.equal(await lookupEuroNcapRating({ make: '', model: '' }), null);
  assert.deepEqual(await lookupAustraliaVehicleRecalls({ make: '', model: '' }), []);
  assert.deepEqual(await lookupGermanKbaRecalls({ make: '', model: '' }), []);
  assert.equal(await lookupGreekOpenCarByPlate('', { country: 'GR' }), null);
  assert.equal(await lookupGreekOpenCarByPlate('AB1234', { country: 'DE' }), null);
  assert.deepEqual(await lookupCopartGlobalByVin('INVALID'), []);
});

test('Greek import VAT enforces NMT 24% VAT even when EU dealer advertises marginScheme (ν. 5144/2024 Art. 11 §4)', () => {
  const nmtMargin = calculateGreekImport(
    {
      marketplace: 'autoscout24.com',
      country: 'DE',
      title: 'Porsche 911 Carrera',
      year: 2023,
      mileageKm: 3500,
      priceEur: 120000,
      fuelType: 'petrol',
      marginScheme: true,
      vatDeductible: false,
    },
    'porsche 911'
  );
  assert.ok(nmtMargin.vatEur > 25000, `Expected 24% Greek VAT on NMT even with marginScheme, got €${nmtMargin.vatEur}`);
  assert.equal(nmtMargin.scenarios.mid.foreignVatCreditEur, 0);
  assert.match(nmtMargin.vatRegimeLabel, /overrides Margin Scheme.*24% GR VAT/i);
  assert.ok(
    nmtMargin.warnings.some((w) => /overrides Margin Scheme|24% GR VAT/i.test(w)),
    'Expected statutory warning when marginScheme is advertised on NMT'
  );

  const grXe = calculateGreekImport(
    {
      marketplace: 'xe.gr',
      country: 'GR',
      title: 'VW Golf 1.5 TSI',
      year: 2021,
      mileageKm: 45000,
      priceEur: 18500,
    },
    'vw golf'
  );
  assert.equal(grXe.isDomesticGreek, true);
  assert.equal(grXe.registrationTaxEur, 0);
  assert.equal(grXe.totalImportExtrasEur, 0);
});

// ---------------------------------------------------------------- runner
let failed = 0;
for (const t of tests) {
  try {
    await t.fn();
    console.log(`  ok    ${t.name}`);
  } catch (err) {
    failed++;
    console.log(`  FAIL  ${t.name}\n        ${String(err.message).split('\n').join('\n        ')}`);
  }
}
console.log(`\n${tests.length - failed}/${tests.length} passed`);
process.exit(failed ? 1 : 0);
