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
  scoreAndRankListings,
  computeAggregatePayload,
  applyArbitrageFields,
  deduplicateListings,
  getFxRate,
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

// ---------------------------------------------------------------- Greek benchmark
const grSnapshot = (title, priceEur) =>
  car({ marketplace: 'car.gr', country: 'GR', title, priceEur, isSnapshot: true, snapshotAsOf: '2026-10-17' });

test('roadster search: Greek benchmark ignores non-confirmed Greek ads and says why', () => {
  const results = [
    { marketplace: 'car.gr', listings: [grSnapshot('BMW i8', 69000), grSnapshot('BMW i8', 72000)] },
    { marketplace: 'autoscout24.com', listings: [car({ title: 'BMW i8 Roadster', priceEur: 99000 })] },
  ];
  const payload = computeAggregatePayload('bmw i8 roadster', results, Date.now());
  assert.equal(payload.stats.lowestDomesticGrEur, null);
  assert.equal(payload.stats.grBenchmark.source, 'snapshot');
  assert.equal(payload.stats.grBenchmark.snapshotAsOf, '2026-10-17');
  assert.match(payload.stats.grBenchmark.note, /No Greek ad is confirmed/);
  assert.match(payload.stats.grBenchmark.note, /snapshot from 2026-10-17/);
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
    { marketplace: 'car.gr', listings: [grSnapshot('BMW i8 Roadster', 130000), grSnapshot('BMW i8', 69000)] },
    { marketplace: 'autoscout24.com', listings: [car({ title: 'BMW i8 Roadster', priceEur: 99000 })] },
  ];
  const payload = computeAggregatePayload('bmw i8 roadster', results, Date.now());
  assert.equal(payload.stats.lowestDomesticGrEur, 130000);
  assert.equal(payload.stats.grBenchmark.listingsConsidered, 1);
});

test('plain search keeps the old benchmark: floor over all Greek ads', () => {
  const results = [
    { marketplace: 'car.gr', listings: [grSnapshot('BMW i8', 69000), grSnapshot('BMW i8', 72000)] },
    { marketplace: 'autoscout24.com', listings: [car({ title: 'BMW i8', priceEur: 59000 })] },
  ];
  const payload = computeAggregatePayload('bmw i8', results, Date.now());
  assert.equal(payload.stats.lowestDomesticGrEur, 69000);
  assert.equal(payload.stats.grBenchmark.bodyStyleRequested, null);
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

  const greek = scoreAndRankListings([grSnapshot('BMW i8', 69000)], 'bmw i8')[0];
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
  assert.equal(c200.cochesSlug, 'mercedes-benz-clase-c');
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
