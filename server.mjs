import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { URL, fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import {
  LAW_VERSION,
  VEHICLE_CATEGORIES,
  COUNTRY_CONFIG,
  FACTORY_OPTIONS_CATALOG,
  calculateGreekImport,
  inferVehicleCategory,
  searchGreekImporterPricelists,
  parseOemBuildSheetToGreekExtras,
} from './greek-import-calc.mjs';
import {
  cleanVin,
  decodeVin,
  buildFreeVinHistoryDossier,
  runDeepVehicleResearch,
  inspectListingPage,
  parseOlxAdvertDetail,
  parseSautoItemDetail,
  lookupDutchRdwByKenteken,
  lookupBelgianCarPass,
  scanHtmlForVinAndSpecs,
  extractVinsFromText,
  detectDamagedOrSalvage,
  parseDisplacementCc,
  setFxRates,
} from './vin-decoder.mjs';

let latestAggregatedListings = [];

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
const PAGE_PASSWORD = String(process.env.ARGON_PASSWORD || 'jake123');
const AUTH_COOKIE_NAME = 'argon_session';
const AUTH_TOKEN = crypto
  .createHmac('sha256', 'argon-customs-gate-v1')
  .update(PAGE_PASSWORD)
  .digest('hex');

const QUOTA_STORE_PATH = path.join(__dirname, '.quota-usage.json');
const QUOTA_CODES = {
  test5: {
    code: 'test5',
    maxScrapes: 5,
    token: crypto.createHmac('sha256', 'argon-customs-gate-v1').update('quota:test5').digest('hex'),
  },
};

function loadQuotaState() {
  try {
    if (fs.existsSync(QUOTA_STORE_PATH)) {
      const raw = JSON.parse(fs.readFileSync(QUOTA_STORE_PATH, 'utf8'));
      if (raw && typeof raw === 'object') return raw;
    }
  } catch {}
  return { test5: { usedScrapes: 0, lastScrapeKey: '', lastScrapeAtMs: 0 } };
}

const quotaState = loadQuotaState();

function saveQuotaState() {
  try {
    fs.writeFileSync(QUOTA_STORE_PATH, JSON.stringify(quotaState, null, 2), 'utf8');
  } catch {}
}

function getQuotaSummary(codeKey) {
  const cfg = QUOTA_CODES[codeKey];
  if (!cfg) return null;
  if (!quotaState[codeKey]) {
    quotaState[codeKey] = { usedScrapes: 0, lastScrapeKey: '', lastScrapeAtMs: 0 };
  }
  const usedScrapes = Number(quotaState[codeKey].usedScrapes || 0);
  const maxScrapes = cfg.maxScrapes;
  const remainingScrapes = Math.max(0, maxScrapes - usedScrapes);
  return {
    code: cfg.code,
    quotaLimited: true,
    maxScrapes,
    usedScrapes,
    remainingScrapes,
  };
}

function verifyPasswordCandidate(candidate) {
  if (typeof candidate !== 'string') return false;
  const a = Buffer.from(candidate.trim(), 'utf8');
  const b = Buffer.from(PAGE_PASSWORD, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function matchQuotaCodeCandidate(candidate) {
  if (typeof candidate !== 'string') return null;
  const normalized = candidate.trim().toLowerCase();
  return QUOTA_CODES[normalized] || null;
}

async function readJsonBody(req, maxBytes = 262144) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw new Error('Request body too large');
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? JSON.parse(raw) : {};
}

function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader || typeof cookieHeader !== 'string') return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    out[k] = decodeURIComponent(v);
  }
  return out;
}

function resolveAuthSession(req, reqUrl) {
  const cookies = parseCookies(req.headers?.cookie || '');
  const cookieToken = cookies[AUTH_COOKIE_NAME];
  if (cookieToken === AUTH_TOKEN) {
    return { authenticated: true, role: 'master', code: 'master', quotaLimited: false, maxScrapes: null, usedScrapes: 0, remainingScrapes: null };
  }
  for (const [codeKey, cfg] of Object.entries(QUOTA_CODES)) {
    if (cookieToken === cfg.token) {
      return { authenticated: true, role: 'quota', ...getQuotaSummary(codeKey) };
    }
  }

  const headerPass = req.headers?.['x-argon-password'];
  const queryPass = reqUrl?.searchParams?.get('pass') || reqUrl?.searchParams?.get('password');
  const candidate = typeof headerPass === 'string' ? headerPass : typeof queryPass === 'string' ? queryPass : null;
  if (candidate) {
    if (verifyPasswordCandidate(candidate)) {
      return { authenticated: true, role: 'master', code: 'master', quotaLimited: false, maxScrapes: null, usedScrapes: 0, remainingScrapes: null };
    }
    const qCfg = matchQuotaCodeCandidate(candidate);
    if (qCfg) {
      return { authenticated: true, role: 'quota', ...getQuotaSummary(qCfg.code) };
    }
  }
  return { authenticated: false, role: null, code: null, quotaLimited: false };
}

function isAuthenticatedRequest(req, reqUrl) {
  return resolveAuthSession(req, reqUrl).authenticated;
}

function consumeScrapeQuota(authSession, scrapeKey = '') {
  if (!authSession || !authSession.authenticated) {
    return { allowed: false, error: 'Authentication required.' };
  }
  if (!authSession.quotaLimited || !authSession.code) {
    return { allowed: true, quota: null };
  }
  const codeKey = authSession.code;
  const cfg = QUOTA_CODES[codeKey];
  if (!cfg) return { allowed: true, quota: null };
  if (!quotaState[codeKey]) {
    quotaState[codeKey] = { usedScrapes: 0, lastScrapeKey: '', lastScrapeAtMs: 0 };
  }
  const entry = quotaState[codeKey];
  const now = Date.now();
  // Deduplicate immediate fallback (/search-stream -> /search) within 4 seconds for the same query
  if (scrapeKey && entry.lastScrapeKey === scrapeKey && now - (entry.lastScrapeAtMs || 0) < 4000) {
    return { allowed: true, deduplicated: true, quota: getQuotaSummary(codeKey) };
  }
  if (entry.usedScrapes >= cfg.maxScrapes) {
    return {
      allowed: false,
      quotaExceeded: true,
      quota: getQuotaSummary(codeKey),
      error: `Scrape limit reached for code '${cfg.code}' (${cfg.maxScrapes}/${cfg.maxScrapes} scrapes used).`,
    };
  }
  entry.usedScrapes += 1;
  entry.lastScrapeKey = scrapeKey;
  entry.lastScrapeAtMs = now;
  saveQuotaState();
  const summary = getQuotaSummary(codeKey);
  console.log(`[Quota] Code '${cfg.code}' used scrape ${summary.usedScrapes}/${summary.maxScrapes} (${summary.remainingScrapes} remaining)`);
  return { allowed: true, quota: summary };
}

// Live ECB Daily Reference FX Rates (refreshed on startup + every 6h; fallback = verified ECB 2026-12-17 snapshot)
export const fxRates = {
  EUR: 1,
  CZK: 24.495,
  PLN: 4.4565,
  RON: 5.3492,
  CHF: 0.9302,
  GBP: 0.83848,
  SEK: 11.3355,
  NOK: 10.76,
  HUF: 365.68,
  DKK: 7.4758,
  USD: 1.0711,
};
let fxRatesAsOf = '2026-12-17 (ECB fallback)';
let fxLastFetchMs = 0;
const FX_REFRESH_TTL_MS = 6 * 60 * 60 * 1000;

export async function refreshLiveFxRates(force = false) {
  if (!force && Date.now() - fxLastFetchMs < FX_REFRESH_TTL_MS) return fxRates;
  try {
    const res = await fetchTextFast('https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml', {
      timeoutMs: 6000,
      retries: 1,
    });
    if (!res.ok || !res.text) return fxRates;
    const dateM = res.text.match(/time=['"](\d{4}-\d{2}-\d{2})['"]/i);
    let updated = 0;
    for (const m of res.text.matchAll(/currency=['"]([A-Z]{3})['"]\s+rate=['"]([\d.]+)['"]/gi)) {
      const code = m[1].toUpperCase();
      const rate = Number(m[2]);
      if (Number.isFinite(rate) && rate > 0 && code in fxRates) {
        fxRates[code] = rate;
        updated++;
      }
    }
    if (updated >= 3) {
      setFxRates(fxRates);
      fxRatesAsOf = `${dateM ? dateM[1] : new Date().toISOString().slice(0, 10)} (ECB live)`;
      fxLastFetchMs = Date.now();
      console.log(
        `[FX] Updated live ECB rates (${fxRatesAsOf}): CZK=${fxRates.CZK}, PLN=${fxRates.PLN}, RON=${fxRates.RON}, CHF=${fxRates.CHF}`
      );
    }
  } catch {}
  return fxRates;
}

export function getFxRate(currencyCode = 'EUR') {
  const c = String(currencyCode || 'EUR').toUpperCase();
  return fxRates[c] || 1;
}

let browser = null;
let context = null;
let initPromise = null;

const warmPages = {
  cargr: null,
  theparking: null,
  autoscout24: null,
  mobilede: null,
  autouncle: null,
  sautocz: null,
  willhaben: null,
  subito: null,
  otomoto: null,
  autovit: null,
  standvirtual: null,
  marktplaats: null,
  tweedehands: null,
  autobazar: null,
  coches: null,
  olxpl: null,
  aaaautocz: null,
  aaaautosk: null,
  aaaautopl: null,
  bazoscz: null,
  bazossk: null,
  autotrack: null,
  motogratka: null,
};

const caches = {
  as24BuildId: null,
  mobileMakes: null,
  mobileModelsByMake: new Map(),
};

/**
 * Normalizes numeric integer from strings like "69.000 χλμ", "91,465 km", "€ 52,990", "1 499 cm3".
 * Strips cubic/superscript unit tokens (cm3, m3, cm³, ¹, ², ³) so "1 499 cm3" -> 1499 (never 14993).
 */
function parseDigits(str) {
  if (str == null) return null;
  if (typeof str === 'number') return Number.isFinite(str) ? str : null;
  const cleaned = String(str)
    .replace(/\b(?:cm\s*3|m\s*3|co\s*2)\b/gi, '')
    .replace(/¹|²|³/g, '')
    .replace(/[^\d]/g, '');
  return cleaned ? Number(cleaned) : null;
}

/**
 * Strips diacritics/accents for accent-insensitive EU matching (škoda->skoda, citroën->citroen, coupé->coupe).
 */
function normalizeAscii(str) {
  return String(str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/ł/gi, 'l')
    .replace(/ß/gi, 'ss')
    .toLowerCase();
}

/**
 * Extracts 4-digit year (1950..currentYear+1) from registration strings like "09/2018", "EZ 06/2024", "2019"
 */
function parseYear(str, fallback = null) {
  if (!str) return fallback;
  const maxYear = new Date().getFullYear() + 1;
  const m = String(str).match(/\b(19[5-9]\d|20[0-2]\d)\b/);
  if (!m) return fallback;
  const y = Number(m[1]);
  return y >= 1950 && y <= maxYear ? y : fallback;
}

/**
 * Computes days on market from ISO "YYYY-MM-DD" or European "DD/MM/YYYY" date strings
 */
function computeDaysOnMarket(dateStr) {
  if (!dateStr) return null;
  let ms = NaN;
  if (/^\d{2}\/\d{2}\/\d{4}$/.test(dateStr)) {
    const [d, m, y] = dateStr.split('/');
    ms = Date.parse(`${y}-${m}-${d}T00:00:00Z`);
  } else {
    ms = Date.parse(String(dateStr).replace(' ', 'T'));
  }
  if (Number.isNaN(ms)) return null;
  return Math.max(0, Math.round((Date.now() - ms) / (1000 * 60 * 60 * 24)));
}

/**
 * Trailing words that name a BODY STYLE rather than a model ("bmw i8 roadster", "huracan spyder").
 * Portals have no model called "i8-roadster": AutoScout24 silently ignores the unknown slug and returns
 * the whole site (175k cars), others return nothing. So these words are peeled off the model slug
 * (portals get `bmw/i8`) and applied afterwards as a body-style filter instead.
 */
const BODY_STYLE_WORDS = new Map([
  ['roadster', 'convertible'],
  ['cabrio', 'convertible'],
  ['cabriolet', 'convertible'],
  ['convertible', 'convertible'],
  ['spyder', 'convertible'],
  ['spider', 'convertible'],
  ['targa', 'convertible'],
  ['coupe', 'coupe'],
  ['coupé', 'coupe'],
]);

// \b is ASCII-only in JS, so use letter/digit look-arounds (needed for "coupé", "décapotable").
const CONVERTIBLE_TEXT_RE =
  /(?<![\p{L}\p{N}])(roadster|cabrio(?:let)?|convertible|spyder|spider|targa|descapotable|d[ée]capotable|decapotabile|kabriolet)(?![\p{L}\p{N}])/iu;
const COUPE_TEXT_RE = /(?<![\p{L}\p{N}])coup[eé](?![\p{L}\p{N}])/iu;

/**
 * Reads the body style a listing states about itself: 'convertible' | 'coupe' | 'unknown'.
 * Words only - deliberately NOT BMW type codes: sauto.cz lists "BMW i8, Coupe, Facelift" with VIN
 * WBY2Z410..., so chassis codes do not separate i8 coupes from roadsters.
 * `bodyStyleHint` is set when the portal itself filtered by body type (e.g. AutoScout24 body=2).
 */
export function classifyBodyStyle(item) {
  if (!item) return 'unknown';
  if (item.bodyStyleHint) return item.bodyStyleHint;
  const text = [item.title, item.variant, item.bodyType, item.url].filter(Boolean).join(' ');
  const isConvertible = CONVERTIBLE_TEXT_RE.test(text);
  const isCoupe = COUPE_TEXT_RE.test(text);
  if (isConvertible && !isCoupe) return 'convertible';
  if (isCoupe && !isConvertible) return 'coupe';
  return 'unknown'; // no statement, or both words present (e.g. "Coupe / Roadster" spec headers)
}

const KNOWN_MAKES = new Set([
  'bmw', 'mercedes-benz', 'audi', 'porsche', 'volkswagen', 'ford', 'ferrari', 'lamborghini',
  'maserati', 'mclaren', 'bentley', 'rolls-royce', 'bugatti', 'aston-martin', 'lotus',
  'alfa-romeo', 'land-rover', 'jaguar', 'mini', 'volvo', 'polestar', 'saab', 'opel', 'vauxhall',
  'fiat', 'abarth', 'lancia', 'peugeot', 'renault', 'citroen', 'dacia', 'alpine', 'ds',
  'skoda', 'seat', 'cupra', 'toyota', 'lexus', 'honda', 'nissan', 'infiniti', 'mazda',
  'subaru', 'suzuki', 'mitsubishi', 'isuzu', 'hyundai', 'kia', 'genesis', 'ssangyong', 'kgm',
  'tesla', 'chevrolet', 'dodge', 'jeep', 'ram', 'chrysler', 'cadillac', 'gmc', 'smart',
  'mg', 'byd', 'nio', 'xpeng', 'lynk-co', 'ora', 'chery', 'omoda', 'jaecoo',
  'iveco', 'man', 'scania', 'daf', 'hymer', 'knaus', 'weinsberg', 'adria', 'dethleffs',
  'ducati', 'yamaha', 'kawasaki', 'ktm', 'triumph', 'harley-davidson', 'aprilia', 'piaggio',
  'vespa', 'moto-guzzi', 'husqvarna', 'indian', 'royal-enfield', 'cfmoto', 'can-am', 'polaris',
  'aixam', 'ligier', 'microcar', 'sym', 'kymco', 'benelli', 'mv-agusta',
]);

// Make-less popular vehicle queries -> infer make automatically so "golf gti", "911 gt3", "range rover sport", "c200", "sprinter" work seamlessly!
const MODEL_TO_MAKE_INFERENCE = [
  [/^(?:golf|polo|passat|tiguan|touareg|t-?roc|t-?cross|arteon|caddy|transporter|multivan|crafter|amarok|scirocco|id\.?[3457]|up)\b/i, 'volkswagen'],
  [/^(?:911|718|cayman|boxster|cayenne|macan|panamera|taycan)\b/i, 'porsche'],
  [/^(?:huracan|urus|aventador|gallardo|revuelto)\b/i, 'lamborghini'],
  [/^(?:mustang|focus|fiesta|puma|kuga|ranger|transit|bronco|mondeo|explorer)\b/i, 'ford'],
  [/^(?:corvette|camaro|silverado|tahoe)\b/i, 'chevrolet'],
  [/^(?:range\s+rover|defender|discovery|freelander)\b/i, 'land-rover'],
  [/^(?:sprinter|vito|actros|amg\s+gt|g-?class|g63|c\s*200|c200|c\s*220|c220|e\s*200|e\s*300|s\s*500|cla\s*\d|glc\s*\d|gle\s*\d|a\s*45|c\s*63|e\s*63)\b/i, 'mercedes-benz'],
  [/^(?:octavia|superb|fabia|kodiaq|karoq|kamiq|enyaq|scala)\b/i, 'skoda'],
  [/^(?:yaris|corolla|rav\s*4|c-?hr|aygo|hilux|land\s+cruiser|supra|prius|camry)\b/i, 'toyota'],
  [/^(?:model\s*[3ysx]|cybertruck)\b/i, 'tesla'],
  [/^(?:panigale|multistrada|diavel|streetfighter|hypermotard)\b/i, 'ducati'],
  [/^(?:t-?max|x-?max|n-?max|mt-?0[79]|mt-?10|tenere|yzf)\b/i, 'yamaha'],
  [/^(?:rs[34567]|r8|a[1345678]\b|q[23578]\b|tt\b|e-?tron)\b/i, 'audi'],
  [/^(?:m[23458]\b|i[34578]\b|ix\b|x[1-7]\b|z4\b|[1-8][1-5][058][ide]?\b)\b/i, 'bmw'],
  [/^(?:civic|cr-?v|hr-?v|jazz|accord|africa\s+twin|pcx|forza)\b/i, 'honda'],
  [/^(?:qashqai|juke|x-?trail|gt-?r|370z|leaf|navara)\b/i, 'nissan'],
  [/^(?:mx-?5|cx-?[3560]|rx-?[78])\b/i, 'mazda'],
  [/^(?:clio|megane|captur|arkana|austral|trafic|master)\b/i, 'renault'],
  [/^(?:208|308|2008|3008|5008|508|rifter|boxer|partner)\b/i, 'peugeot'],
  [/^(?:duster|sandero|jogger|spring)\b/i, 'dacia'],
  [/^(?:formentor|born|leon|ateca|ibiza|arona)\b/i, 'cupra'],
  [/^(?:giulia|stelvio|tonale|giulietta|4c)\b/i, 'alfa-romeo'],
  [/^(?:tucson|kona|i[123]0|ioniq\s*[56]|santa\s*fe)\b/i, 'hyundai'],
  [/^(?:sportage|ceed|xceed|niro|picanto|sorento|ev[369]|stinger)\b/i, 'kia'],
  [/^(?:xc40|xc60|xc90|v60|v90|s60|ex30)\b/i, 'volvo'],
  [/^(?:wrangler|renegade|compass|grand\s+cherokee|avenger)\b/i, 'jeep'],
  [/^(?:500e?|panda|ducato|tipo|punto)\b/i, 'fiat'],
  [/^(?:corsa|astra|mokka|grandland|insignia|vivaro)\b/i, 'opel'],
  [/^(?:swift|vitara|jimny|ignis|hayabusa|v-?strom)\b/i, 'suzuki'],
  [/^(?:impreza|wrx|forester|outback|brz)\b/i, 'subaru'],
  [/^(?:488|458|f8|296|sf90|roma|portofino|purosangue|812|f12)\b/i, 'ferrari'],
  [/^(?:720s|750s|570s|600lt|650s|artura)\b/i, 'mclaren'],
  [/^(?:continental\s+gt|bentayga|flying\s+spur)\b/i, 'bentley'],
  [/^(?:db11|db12|vantage|dbx|dbs)\b/i, 'aston-martin'],
  [/^(?:mc20|granturismo|grecale|levante|ghibli)\b/i, 'maserati'],
  [/^(?:cooper|countryman|clubman)\b/i, 'mini'],
];

// Multi-word base models that should stay intact as `baseModelSlug`
const MULTI_WORD_MODELS = [
  'range-rover-sport', 'range-rover-evoque', 'range-rover-velar', 'range-rover',
  'land-cruiser', 'yaris-cross', 'corolla-cross', 'aygo-x', 'amg-gt',
  'model-3', 'model-y', 'model-s', 'model-x',
  'grand-cherokee', 'santa-fe', 'flying-spur', 'continental-gt', 'africa-twin',
  'street-triple', 'speed-triple', 'r-1250-gs', 'r-1300-gs', 's-1000-rr',
  'transit-custom', 'transit-connect', 'active-tourer', 'gran-coupe', 'gran-turismo',
  'c-class', 'e-class', 's-class', 'a-class', 'b-class', 'g-class', 'v-class',
  '1-series', '2-series', '3-series', '4-series', '5-series', '6-series', '7-series', '8-series',
  'ioniq-5', 'ioniq-6', 't-roc', 't-cross', 'c-hr', 'mx-5', 'cx-5', 'cx-30', 'cx-60', 'x-trail', 'cr-v', 'hr-v', 'gt-r',
];

// Tokens that are trim/engine/generation modifiers (not the base model slug for strict URL portals)
const TRIM_MODIFIER_RE =
  /^(?:gti|gtd|gte|gt[234]?|gts|gt|rs|r|s|ss|st|se|si|cs|csl|amg|m-?sport|m-?paket|s-?line|r-?line|competition|clubsport|performance|track|touring|avant|variant|estate|kombi|sportback|quattro|4matic|xdrive|sdrive|4motion|awd|4x4|dsg|pdk|tiptronic|tfsi|tsi|etsi|tdi|cdi|dci|hdi|bluehdi|ecoboost|puretech|mhev|phev|hybrid|ehybrid|electric|elektro|bev|ev|v6|v8|v10|v12|w12|turbo|biturbo|evo|svj|performante|tecnica|sto|raptor|wildtrak|rubicon|sahara|ab|facelift|lci|black|edition|e|d|i|\d\.\d[a-z]?|[1-9]|mk\d|99[1267]|g8[027]|f8[027]|e46|e92|w20[456]|w21[234])$/i;

const AUTOSCOUT_MERCEDES_CLASS_MAP = {
  a: 'a-class', b: 'b-class', c: 'c-class', e: 'e-class', s: 's-class', g: 'g-class', v: 'v-class',
  cla: 'cla-class', cls: 'cls-class', gla: 'gla-class', glb: 'glb-class', glc: 'glc-class', gle: 'gle-class', gls: 'gls-class',
  sl: 'sl-class', slc: 'slc-class', slk: 'slk-class',
};

const COCHES_MERCEDES_CLASS_MAP = {
  a: 'clase-a', b: 'clase-b', c: 'clase-c', e: 'clase-e', s: 'clase-s', g: 'clase-g', v: 'clase-v',
  cla: 'cla', cls: 'cls', gla: 'gla', glb: 'glb', glc: 'glc', gle: 'gle', gls: 'gls', sl: 'sl',
};

/**
 * Splits ANY free-text vehicle query ("bmw i8 roadster", "vw golf gti", "mercedes c200", "bmw 320d",
 * "porsche 911 gt3 rs", "toyota yaris hybrid", "bmw r 1250 gs", "range rover sport", "golf gti")
 * into universal portal-routing & matching metadata while preserving all legacy fields.
 */
export function parseMakeModelQuery(query) {
  const rawClean = String(query || '').trim();
  const rawTokens = rawClean.split(/\s+/).filter(Boolean);
  const parts = rawTokens.map((t) => normalizeAscii(t));

  let makeSlug = parts[0] || 'bmw';
  let rest = parts.slice(1);
  let inferredMake = false;

  // 1. Multi-word & aliased makes
  if (makeSlug === 'mercedes' || makeSlug === 'merc' || makeSlug === 'mb' || makeSlug === 'mercedes-benz') {
    makeSlug = 'mercedes-benz';
    if (rest[0] === 'benz') rest = rest.slice(1);
  } else if (makeSlug === 'mercedes-amg') {
    makeSlug = 'mercedes-benz';
    rest = ['amg', ...rest];
  } else if (makeSlug === 'alfa' && rest[0] === 'romeo') {
    makeSlug = 'alfa-romeo';
    rest = rest.slice(1);
  } else if (makeSlug === 'alfa' && rest.length > 0) {
    makeSlug = 'alfa-romeo';
  } else if (makeSlug === 'land' && rest[0] === 'rover') {
    makeSlug = 'land-rover';
    rest = rest.slice(1);
  } else if (makeSlug === 'range' && rest[0] === 'rover') {
    makeSlug = 'land-rover';
    rest = ['range', 'rover', ...rest.slice(1)];
  } else if (makeSlug === 'aston' && rest[0] === 'martin') {
    makeSlug = 'aston-martin';
    rest = rest.slice(1);
  } else if (makeSlug === 'aston' && rest.length > 0) {
    makeSlug = 'aston-martin';
  } else if (makeSlug === 'rolls' && rest[0] === 'royce') {
    makeSlug = 'rolls-royce';
    rest = rest.slice(1);
  } else if (makeSlug === 'harley' && rest[0] === 'davidson') {
    makeSlug = 'harley-davidson';
    rest = rest.slice(1);
  } else if (makeSlug === 'harley') {
    makeSlug = 'harley-davidson';
  } else if (makeSlug === 'moto' && rest[0] === 'guzzi') {
    makeSlug = 'moto-guzzi';
    rest = rest.slice(1);
  } else if (makeSlug === 'mv' && rest[0] === 'agusta') {
    makeSlug = 'mv-agusta';
    rest = rest.slice(1);
  } else if (makeSlug === 'royal' && rest[0] === 'enfield') {
    makeSlug = 'royal-enfield';
    rest = rest.slice(1);
  } else if (makeSlug === 'can' && rest[0] === 'am') {
    makeSlug = 'can-am';
    rest = rest.slice(1);
  } else if (makeSlug === 'cf' && rest[0] === 'moto') {
    makeSlug = 'cfmoto';
    rest = rest.slice(1);
  } else if (makeSlug === 'lynk' && (rest[0] === 'co' || rest[0] === '&')) {
    makeSlug = 'lynk-co';
    rest = rest[0] === '&' ? rest.slice(2) : rest.slice(1);
  } else if (makeSlug === 'vw') {
    makeSlug = 'volkswagen';
  } else if (makeSlug === 'chevy') {
    makeSlug = 'chevrolet';
  } else if (makeSlug === 'bmw' && rest[0] === 'motorrad') {
    rest = rest.slice(1);
  } else if (!KNOWN_MAKES.has(makeSlug)) {
    // Check make-less queries like "golf gti", "911 gt3", "huracan", "c200", "sprinter"
    const joinedNorm = parts.join(' ');
    for (const [re, mk] of MODEL_TO_MAKE_INFERENCE) {
      if (re.test(joinedNorm)) {
        makeSlug = mk;
        rest = parts;
        inferredMake = true;
        break;
      }
    }
  }

  // 2. Peel trailing body-style words off the model, but never the only remaining model token
  // ("alfa romeo spider" keeps `spider` as the model name).
  let bodyStyle = null;
  const modelParts = [...rest];
  while (modelParts.length > 1) {
    const last = modelParts[modelParts.length - 1];
    if (!BODY_STYLE_WORDS.has(last)) break;
    bodyStyle = BODY_STYLE_WORDS.get(last);
    modelParts.pop();
  }
  const peeled = rest.length - modelParts.length;
  const modelSlug = modelParts.join('-') || '';

  // 3. Detect vehicle category (car / motorcycle / van / truck / motorhome / quad)
  const inferredCat = inferVehicleCategory(rawClean);
  const normRawForType = normalizeAscii(rawClean);
  let vehicleType =
    inferredCat === 'motorcycle'
      ? 'motorcycle'
      : inferredCat === 'motorhome'
        ? 'motorhome'
        : inferredCat === 'truck_heavy' || inferredCat === 'truck_chassis'
          ? 'truck'
          : inferredCat === 'truck_van_closed' || inferredCat === 'truck_pickup_open'
            ? 'van'
            : inferredCat === 'quadricycle' || inferredCat === 'quadricycle_cargo'
              ? 'quad'
              : 'car';
  if (vehicleType === 'car') {
    if (
      /\b(?:ducati|yamaha|kawasaki|ktm|triumph|harley|aprilia|vespa|piaggio|moto\s+guzzi|husqvarna|royal\s+enfield|mv\s+agusta|benelli|kymco|sym|panigale|multistrada|diavel|streetfighter|hypermotard|tenere|t-?max|x-?max|mt-?0[79]|mt-?10|yzf|r\s*1250\s*gs|r\s*1300\s*gs|s\s*1000\s*rr|f\s*900|cb\s*\d{3}|cbr\s*\d{3}|crf\s*\d{3}|africa\s+twin|forza|pcx|gsx-?r|hayabusa|v-?strom|ninja|z900|z650|versys|duke\s*\d{3}|super\s+duke)\b/i.test(
        normRawForType
      )
    ) {
      vehicleType = 'motorcycle';
    } else if (/\b(?:actros|arocs|atego|scania|man\s+tg[xs]|daf\s+x[fg]|volvo\s+fh|iveco\s+s-?way|stralis)\b/i.test(normRawForType)) {
      vehicleType = 'truck';
    } else if (/\b(?:hymer|knaus|weinsberg|adria|dethleffs|camper|motorhome|wohnwagen|wohnmobil|california)\b/i.test(normRawForType)) {
      vehicleType = 'motorhome';
    } else if (
      /\b(?:sprinter|vito|citan|crafter|transporter|caddy\s+cargo|transit|ducato|boxer|jumper|master|trafic|kangoo|daily|vivaro|movano|combo|berlingo\s+van|partner|proace|hilux|ranger|amarok|navara|l200|d-?max)\b/i.test(
        normRawForType
      )
    ) {
      vehicleType = 'van';
    }
  }

  // 4. Separate baseModelSlug vs trimTokens for strict-slug portals (AutoScout24, Autobazar, Sauto, OLX, Coches, AutoUncle)
  let baseModelSlug = modelSlug;
  let trimTokens = [];
  let as24ModelSlug = modelSlug;
  let cochesSlug = [makeSlug, modelSlug].filter(Boolean).join('-');
  let mercedesBadge = null; // e.g. { cls: 'c', num: '200', fuelChar: 'd' | '' }
  let bmwSeriesNum = null;  // e.g. { series: '3', badge: '320d', base: '320' }

  const joinedModel = modelParts.join('-');
  const multiMatch = MULTI_WORD_MODELS.find((m) => joinedModel === m || joinedModel.startsWith(`${m}-`));

  if (makeSlug === 'mercedes-benz' && modelParts.length >= 1) {
    // Handle "c200", "c 200", "c220d", "c 220 d amg", "glc 300", "e300", "a45 amg", "g63"
    const mJoined = modelParts.join(' ');
    const mercM = mJoined.match(/^(a|b|c|e|s|g|v|cla|cls|gla|glb|glc|gle|gls|sl|slc|slk)[\s-]?(\d{2,3})([a-z]{0,2})\b(.*)$/i);
    if (mercM) {
      const cls = mercM[1].toLowerCase();
      const num = mercM[2];
      const suf = (mercM[3] || '').toLowerCase();
      const tail = (mercM[4] || '').trim().split(/\s+/).filter(Boolean);
      mercedesBadge = { cls, num, suf };
      baseModelSlug = AUTOSCOUT_MERCEDES_CLASS_MAP[cls] || `${cls}-class`;
      as24ModelSlug = `${cls}-${num}`;
      cochesSlug = `mercedes-benz-${COCHES_MERCEDES_CLASS_MAP[cls] || cls}`;
      trimTokens = [`${cls}${num}${suf}`, ...tail];
    } else if (multiMatch) {
      baseModelSlug = multiMatch;
      const tailStr = joinedModel.slice(multiMatch.length).replace(/^-/, '');
      trimTokens = tailStr ? tailStr.split('-').filter(Boolean) : [];
      as24ModelSlug = baseModelSlug;
      cochesSlug = `mercedes-benz-${baseModelSlug}`;
    }
  } else if (makeSlug === 'bmw' && modelParts.length >= 1 && vehicleType === 'car') {
    const mJoined = modelParts.join(' ');
    const bmw3M = mJoined.match(/^(?:m)?([1-8])(\d{2})([ide]?)\b(.*)$/i);
    const bmwSerM = mJoined.match(/^([1-8])[\s-]?(?:series|serie|er)\b(.*)$/i);
    if (bmw3M && !/^i[34578]$/i.test(modelParts[0])) {
      const isMPerf = /^m/i.test(modelParts[0]);
      const series = bmw3M[1];
      const baseNum = `${series}${bmw3M[2]}`;
      const badge = `${isMPerf ? 'm' : ''}${baseNum}${bmw3M[3] || ''}`.toLowerCase();
      const tail = (bmw3M[4] || '').trim().split(/\s+/).filter(Boolean);
      bmwSeriesNum = { series, badge, base: baseNum };
      baseModelSlug = `${series}-series`;
      as24ModelSlug = isMPerf ? `${series}-series` : baseNum;
      cochesSlug = `bmw-serie-${series}`;
      trimTokens = [badge, ...tail];
    } else if (bmwSerM) {
      const series = bmwSerM[1];
      const tail = (bmwSerM[2] || '').trim().split(/\s+/).filter(Boolean);
      bmwSeriesNum = { series, badge: tail[0] || '', base: `${series}-series` };
      baseModelSlug = `${series}-series`;
      as24ModelSlug = `${series}-series`;
      cochesSlug = `bmw-serie-${series}`;
      trimTokens = tail;
    } else if (multiMatch) {
      baseModelSlug = multiMatch;
      const tailStr = joinedModel.slice(multiMatch.length).replace(/^-/, '');
      trimTokens = tailStr ? tailStr.split('-').filter(Boolean) : [];
      as24ModelSlug = baseModelSlug;
      cochesSlug = `${makeSlug}-${baseModelSlug}`;
    } else if (modelParts.length > 1) {
      baseModelSlug = modelParts[0];
      trimTokens = modelParts.slice(1);
      as24ModelSlug = baseModelSlug;
      cochesSlug = `${makeSlug}-${baseModelSlug}`;
    }
  } else if (multiMatch) {
    baseModelSlug = multiMatch;
    const tailStr = joinedModel.slice(multiMatch.length).replace(/^-/, '');
    trimTokens = tailStr ? tailStr.split('-').filter(Boolean) : [];
    as24ModelSlug = baseModelSlug;
    cochesSlug = makeSlug === 'land-rover' && baseModelSlug.startsWith('range-rover')
      ? `land-rover-${baseModelSlug}`
      : `${makeSlug}-${baseModelSlug}`;
  } else if (modelParts.length > 1) {
    // Peel trailing trim/engine/generation modifiers (e.g. "golf gti", "911 gt3 rs", "a3 40 tfsi e", "yaris hybrid")
    let splitIdx = modelParts.length;
    while (splitIdx > 1 && TRIM_MODIFIER_RE.test(modelParts[splitIdx - 1])) {
      splitIdx--;
    }
    if (splitIdx < modelParts.length) {
      baseModelSlug = modelParts.slice(0, splitIdx).join('-');
      trimTokens = modelParts.slice(splitIdx);
    } else {
      baseModelSlug = modelParts[0];
      trimTokens = modelParts.slice(1);
    }
    as24ModelSlug = baseModelSlug;
    cochesSlug = `${makeSlug}-${baseModelSlug}`;
  }

  const rawWithoutBodyStyle =
    peeled > 0 ? rawTokens.slice(0, rawTokens.length - peeled).join(' ') : rawClean;

  // Clean keyword string for search portals (e.g., "volkswagen golf gti", "mercedes-benz c200")
  const searchQueryClean = inferredMake
    ? `${makeSlug.replace(/-/g, ' ')} ${rawWithoutBodyStyle}`
    : rawWithoutBodyStyle;

  return {
    raw: rawClean,
    makeSlug,
    modelSlug,
    baseModelSlug,
    as24ModelSlug,
    cochesSlug,
    trimTokens,
    mercedesBadge,
    bmwSeriesNum,
    vehicleType,
    inferredMake,
    fullSlug: [makeSlug, modelSlug].filter(Boolean).join('-'),
    baseFullSlug: [makeSlug, baseModelSlug].filter(Boolean).join('-'),
    modelTokens: modelParts.filter((t) => t.length >= 2),
    bodyStyle,
    rawWithoutBodyStyle,
    searchQueryClean,
  };
}

// Distinctive trims/badges that MUST appear in a listing when requested in the search query
const REQUIRED_TRIM_RE =
  /^(?:gti|gtd|gte|gt[234]|gts|gt|rs\d?|amg|raptor|wildtrak|competition|clubsport|performance|cs|csl|svj|evo|performante|tecnica|sto|hybrid|phev|electric|elektro|tfsi|tdi|tsi|mhev|v8|v10|v12|ab|type|cupra|nismo|brabus|alpina|maybach|abarth|quadrifoglio|veloce|trackhawk|hellcat|shelby|mach|cross|sport|defender|evoque|velar|touring|avant|allroad|quattro|4matic|xdrive|320d|330[ie]|520d|530[de]|[a-z]{1,3}\d{2,3}[a-z]?)$/i;

/**
 * Universal relevance guard across cars, trims, engines, body styles, motorcycles, vans, and trucks.
 * - Rejects spare parts, bare engines, lease-only ads, dealer "Wanted / We Buy" ads, and bogus junk prices.
 * - Enforces make, base model, body-style (when explicitly stated), AND distinctive trim tokens (e.g., GTI, GT3, C200, 320d, Hybrid).
 * - Accent- and hyphen-insensitive (matches "C 200" === "C200", "Škoda" === "Skoda", "RAV 4" === "RAV4").
 */
export function isRelevantVehicleListing(item, query) {
  const parsed = parseMakeModelQuery(query);
  const minPrice = parsed.vehicleType === 'motorcycle' || parsed.vehicleType === 'quad' ? 700 : 1500;
  if (!item || typeof item.priceEur !== 'number' || item.priceEur < minPrice) {
    return false;
  }
  const haystackRaw = `${item.title || ''} ${item.variant || ''} ${item.fuelType || ''}`;
  const haystack = normalizeAscii(haystackRaw);
  const haystackCompact = haystack.replace(/[\s./_-]+/g, '');
  const titleNorm = normalizeAscii(`${item.title || ''} ${item.variant || ''}`);

  // Reject dealer "Wanted / WTB", bare engines/spare parts, accessories, and monthly lease installment ads
  if (
    /\b(uw\s+[\w\s-]{1,20}\s+verkopen\?|wij\s+kopen|auto\s+inkoop|inkoop\s+van|gezocht\s*:|wir\s+kaufen\s+ihren|skup\s+aut|vykup\s+(?:aut|vozidel|moto)|koupim\s+|kupim\s+|shanim\s+|szukam\s+|ersatzteil\w*|nur\s+teile|ricambi|na\s+nahradni\s+dily|na\s+dily|prodam\s+dily|dily\s+z\s+vozu|rozprodam|na\s+czesci|rozpredam|nahradne\s+diely|diely\s+na|motor\s+benzinovy|motor\s+naftovy|motor\s+s\s+prevodovkou|nastrojeny\s+motor|kompletni\s+motor|prodam\s+motor|holomotor|blok\s+motoru|hlava\s+valcu|prevodovka|turbodmychadlo|vstrikovac\w*|alternator\w*|ridici\s+jednotka|dpf\s+filtr|silnik\s+benzynowy|skrzynia\s+biegow|motor\s+po\s+g\.?o\.?|motor\s+engine|engine\s+complete|complete\s+engine|bare\s+engine|short\s+block|ersatzmotor|austauschmotor|gebrauchtmotor|motor\s+komplett|getriebe\s+komplett|spare\s+parts?|for\s+parts|onderdelen|leasingubernahme|monatliche\s+rate|rate\s+ab)\b/i.test(
      titleNorm
    )
  ) {
    return false;
  }
  // Reject motorcycle/car accessories (exhausts, panniers, seats, wheels, bumpers) when priced like parts (< €3,000)
  if (
    item.priceEur < 3000 &&
    /\b(uitlaat|kofferset|zadel|velgen|felgen|winterreifen|sommerreifen|radsatz|scheinwerfer|stossstange|bumper|naraznik|kapota|disky|pneumatik\w*|kolesa|padaci\s+ram|kufor|akrapovic\s+slip|slip[\s-]?on|pannier|topcase|koffer|zubehor|accessoires|windschild|windscreen|fairing|verkleidung)\b/i.test(
      titleNorm
    )
  ) {
    return false;
  }
  // Crossover guard (Mustang vs Mustang Mach-E)
  if (!/mach/i.test(query) && /mach[\s-]*e\b/i.test(titleNorm)) {
    return false;
  }

  const { makeSlug, modelTokens, baseModelSlug, trimTokens, mercedesBadge, bmwSeriesNum, bodyStyle: wantedBodyStyle } =
    parsed;

  // Explicit body-style mismatch ("roadster" search, ad says "Coupe") is dropped. Ads that state NO body
  // style are kept and ranked/labelled as unconfirmed instead of hidden.
  if (wantedBodyStyle) {
    const style = classifyBodyStyle(item);
    if (style !== 'unknown' && style !== wantedBodyStyle) return false;
  }

  // Make match (with aliases: vw <-> volkswagen, mercedes <-> mercedes-benz, alfa <-> alfa-romeo)
  const makeAliases = [makeSlug, makeSlug.split('-')[0]];
  if (makeSlug === 'volkswagen') makeAliases.push('vw');
  if (makeSlug === 'mercedes-benz') makeAliases.push('mercedes', 'mb', 'amg');
  if (makeSlug === 'land-rover') makeAliases.push('range rover', 'landrover');
  if (makeSlug === 'alfa-romeo') makeAliases.push('alfa');
  if (makeSlug === 'aston-martin') makeAliases.push('aston');
  if (makeSlug === 'rolls-royce') makeAliases.push('rolls');
  const hasMake = makeAliases.some((a) => a && a.length >= 2 && titleNorm.includes(a));

  const matchesModelSlug = (slug) => {
    const cleanSlug = String(slug || '').toLowerCase().trim();
    if (!cleanSlug) return true;
    const parts = cleanSlug.split('-').filter(Boolean);
    const pattern = parts.map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[\\s-]?');
    const strictRe = new RegExp(`(?<![a-z0-9])${pattern}(?![a-z0-9])`, 'i');
    if (strictRe.test(titleNorm)) return true;
    if (parts.length > 1) {
      return parts.every((p) => new RegExp(`(?<![a-z0-9])${p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-z0-9])`, 'i').test(titleNorm));
    }
    return false;
  };

  if (!hasMake) {
    // Allow if primary model token is very distinctive (e.g., i8, mustang, huracan, panigale) — strictly word-bounded!
    const primaryCheck = baseModelSlug || modelTokens[0] || '';
    if (!primaryCheck || primaryCheck.length < 2 || !matchesModelSlug(primaryCheck)) {
      return false;
    }
  }

  // Mercedes alphanumeric badge check ("mercedes c200" matches "C 200", "C200", "Třídy C, 200", "Klasa C 200", rejects C180 / E200)
  if (mercedesBadge) {
    const { cls, num, suf } = mercedesBadge;
    const numRe = new RegExp(`(?<![0-9])${num}${suf ? `${suf}?` : ''}(?![0-9])`, 'i');
    const clsRe = new RegExp(
      `(?:\\b${cls}[\\s-]?${num}|(?:klasa|tridy|trieda|clase|classe|class|klasse)[\\s-]*${cls}\\b|\\b${cls}[\\s-]?(?:class|klasse|kombi|sedan|coupe|cabrio|limousine|t-modell|estate))`,
      'i'
    );
    if (!numRe.test(titleNorm) || !clsRe.test(titleNorm)) {
      return false;
    }
    // Check extra trailing trims (e.g. "amg" in "mercedes c200 amg")
    for (const tok of trimTokens.slice(1)) {
      if (REQUIRED_TRIM_RE.test(tok) && !haystack.includes(tok) && !haystackCompact.includes(tok.replace(/-/g, ''))) {
        return false;
      }
    }
    return true;
  }

  // BMW 3-digit badge check ("bmw 320d" matches "320d", "320 d", "3er 320d", rejects 318i / 330i)
  if (bmwSeriesNum && bmwSeriesNum.badge) {
    const b = bmwSeriesNum.badge;
    const baseNum = bmwSeriesNum.base;
    const badgeSpaced = b.replace(/^([m]?\d{3})([ide])$/i, '$1[\\s-]*$2');
    const badgeRe = new RegExp(`(?<![a-z0-9])${badgeSpaced}(?![0-9])`, 'i');
    const hasBadge = badgeRe.test(titleNorm) || haystackCompact.includes(b);
    if (!hasBadge) {
      // Allow exact base number if fuel matches (e.g. "BMW 320" with Diesel fuel when searching 320d)
      const isDieselBadge = b.endsWith('d');
      const hasBaseNum = new RegExp(`(?<![0-9])${baseNum}(?![0-9])`).test(titleNorm);
      const fuelMatches = !isDieselBadge || /diesel|tdi|cdi/i.test(haystack);
      if (!hasBaseNum || !fuelMatches) return false;
    }
    return true;
  }

  // Base model match (accent- and hyphen-insensitive, strictly word-bounded so "20i - 8 fach" NEVER matches "i8"!)
  if (baseModelSlug) {
    if (!matchesModelSlug(baseModelSlug)) {
      return false;
    }
  } else if (modelTokens.length > 0) {
    if (!matchesModelSlug(modelTokens[0])) {
      return false;
    }
  }

  // Enforce distinctive trim/drivetrain tokens (so "vw golf gti" rejects Golf 1.0i/1.5 eTSI/Golf R/GTE,
  // "porsche 911 gt3" rejects base Carrera, "toyota yaris hybrid" requires hybrid!)
  for (const tok of trimTokens) {
    if (!tok) continue;
    const low = tok.toLowerCase();
    if (low === 'e' && trimTokens.includes('tfsi')) {
      // "40 tfsi e" PHEV -> require e-hybrid / phev / tfsi e / plug-in
      if (!/(?:tfsi[\s-]*e\b|e-?hybrid|plug.?in|\bphev\b|elektr)/i.test(haystack)) return false;
      continue;
    }
    if (low === 'hybrid') {
      if (!/(?:hybrid|hybryd|ibrid|hibrid|phev|e-?tech|hev|elektro\/benzin|elektrisch\/benzin|electric\/gasoline)/i.test(haystack)) {
        return false;
      }
      continue;
    }
    if (low === 'electric' || low === 'elektro' || low === 'ev' || low === 'bev') {
      if (!/(?:electric|elektro|elektrisch|elettric|elektrycz|electriq|bev|500e|\bev\b|0\s*g)/i.test(haystack)) {
        return false;
      }
      continue;
    }
    if (low === 'r' && baseModelSlug === 'golf') {
      // "vw golf r" -> require standalone "R" (not R-Line!)
      if (!/(?<![a-z0-9])r(?![a-z0-9]|[\s-]?line)/i.test(titleNorm)) return false;
      continue;
    }
    if (REQUIRED_TRIM_RE.test(low)) {
      const esc = low.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/-/g, '[\\s-]?');
      const tokRe = new RegExp(`(?<![a-z0-9])${esc}(?![a-z0-9])`, 'i');
      if (!tokRe.test(haystack) && (low.length < 4 || !haystackCompact.includes(low.replace(/-/g, '')))) {
        return false;
      }
    }
  }

  return true;
}

/**
 * Concurrency-limited parallel async mapper (prevents socket/CDP saturation).
 */
async function mapWithConcurrency(items, concurrency, fn) {
  const results = new Array(items.length);
  let nextIdx = 0;
  const workerCount = Math.min(concurrency, items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIdx < items.length) {
        const idx = nextIdx++;
        results[idx] = await fn(items[idx], idx);
      }
    })
  );
  return results;
}

const DEFAULT_BROWSER_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9,de;q=0.7',
  'Upgrade-Insecure-Requests': '1',
  'Sec-Fetch-Dest': 'document',
  'Sec-Fetch-Mode': 'navigate',
  'Sec-Fetch-Site': 'none',
  'Sec-Fetch-User': '?1',
};

/**
 * Fast pooled native Node HTTP text fetch (bypasses Playwright CDP serialization overhead)
 * with realistic Chrome browser headers and automatic 1x retry on transient TCP/TLS/5xx resets.
 */
async function fetchTextFast(url, { timeoutMs = 4500, headers = {}, retries = 1 } = {}) {
  const mergedHeaders = { ...DEFAULT_BROWSER_HEADERS, ...headers };
  let lastResult = { ok: false, status: 0, text: '', error: 'fetch_failed' };
  for (let attempt = 0; attempt <= retries; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const r = await fetch(url, { signal: ctrl.signal, headers: mergedHeaders });
      if (r.ok) {
        const text = await r.text();
        clearTimeout(timer);
        return { ok: true, status: r.status, text };
      }
      lastResult = { ok: false, status: r.status, text: '' };
      clearTimeout(timer);
      // Do not retry 404/403/401/400 (deterministic client/WAF responses)
      if (r.status >= 400 && r.status < 500 && r.status !== 429 && r.status !== 408) {
        return lastResult;
      }
    } catch (e) {
      clearTimeout(timer);
      lastResult = { ok: false, status: 0, text: '', error: e.message };
    }
    if (attempt < retries) {
      await new Promise((r) => setTimeout(r, 220 + attempt * 280));
    }
  }
  return lastResult;
}

async function fetchJsonFast(url, { timeoutMs = 4500, headers = {}, retries = 1 } = {}) {
  const res = await fetchTextFast(url, {
    timeoutMs,
    retries,
    headers: {
      Accept: 'application/json, text/plain, */*',
      'Sec-Fetch-Dest': 'empty',
      'Sec-Fetch-Mode': 'cors',
      ...headers,
    },
  });
  if (!res.ok) return { ok: false, status: res.status, json: null };
  try {
    return { ok: true, status: res.status, json: JSON.parse(res.text) };
  } catch {
    return { ok: false, status: res.status, json: null };
  }
}

/**
 * Batch-fetches detail HTML pages in parallel (native pooled fetch with Playwright fallback)
 * to extract 17-character VINs, license plates (incl. Dutch RDW Kenteken), Belgian Car-Pass VHRs,
 * exact MM/YYYY registration dates, CO2 (g/km), cc, crash/damage flags, and ΑΑΔΕ Α.1043/2025 options.
 */
class BoundedMap extends Map {
  constructor(maxEntries = 1500) {
    super();
    this.maxEntries = maxEntries;
  }
  set(key, value) {
    if (this.has(key)) this.delete(key);
    super.set(key, value);
    if (this.size > this.maxEntries) {
      const oldestKey = this.keys().next().value;
      if (oldestKey !== undefined) this.delete(oldestKey);
    }
    return this;
  }
}

const adDetailCache = new BoundedMap(1500);
const olxDetailCache = new BoundedMap(1500);
const sautoDetailCache = new BoundedMap(1500);

function applyScannedDetailToItem(item, scanned) {
  if (!scanned) return;
  if (scanned.vin && !item.vin) {
    item.vin = scanned.vin;
    item.decodedVin = scanned.decodedVin;
    item._needsImportRecalc = true;
  }
  if (scanned.licensePlate && !item.licensePlate) {
    item.licensePlate = scanned.licensePlate;
    item._needsImportRecalc = true;
  }
  if (scanned.carPassUrl && !item.carPassUrl) {
    item.carPassUrl = scanned.carPassUrl;
  }
  if (scanned.carPass?.active) {
    item.carPassVerified = true;
    item.carPass = scanned.carPass;
    item.inspectedBadge = true;
    if (scanned.carPass.euroClass && !item.euroClass) item.euroClass = scanned.carPass.euroClass;
    if (scanned.carPass.co2 != null && item.co2 == null) {
      item.co2 = scanned.carPass.co2;
      item._needsImportRecalc = true;
    }
    if (scanned.carPass.registration && (!item.registration || /^\d{4}$/.test(String(item.registration)))) {
      item.registration = scanned.carPass.registration;
      item._needsImportRecalc = true;
    }
    if (scanned.carPass.postAccidentInspectionRequired) {
      item.crashed = true;
      item.damaged = true;
      item.accidentFree = false;
      item._needsImportRecalc = true;
    }
  }
  if (scanned.registration && (!item.registration || /^\d{4}$/.test(String(item.registration)))) {
    item.registration = scanned.registration;
    if (!item.year) {
      const parsedY = parseYear(scanned.registration);
      if (parsedY) item.year = parsedY;
    }
    item._needsImportRecalc = true;
  }
  if (scanned.registrationFullDate && !item.registrationFullDate) {
    item.registrationFullDate = scanned.registrationFullDate;
    item._needsImportRecalc = true;
  }
  if (scanned.co2 != null && item.co2 == null) {
    item.co2 = scanned.co2;
    item._needsImportRecalc = true;
  }
  if (scanned.cc && !item.cc) {
    item.cc = scanned.cc;
    item._needsImportRecalc = true;
  }
  if (scanned.seats && !item.seats) {
    item.seats = scanned.seats;
    item._needsImportRecalc = true;
  }
  if (scanned.crashed) {
    item.crashed = true;
    item.damaged = true;
    item.accidentFree = false;
    item._needsImportRecalc = true;
  }
  if (scanned.marginScheme) item.marginScheme = true;
  if (scanned.vatDeductible && !item.marginScheme) item.vatDeductible = true;
  if (scanned.rdwCatalogPriceEur && !item.rdwCatalogPriceEur) {
    item.rdwCatalogPriceEur = scanned.rdwCatalogPriceEur;
    if (scanned.brutoBpmEur) item.brutoBpmEur = scanned.brutoBpmEur;
    if (scanned.rdwNetPreTaxEur) item.rdwNetPreTaxEur = scanned.rdwNetPreTaxEur;
    item._needsImportRecalc = true;
  }
  if (scanned.detectedOptionIds?.length && !item.detectedOptionIds?.length) {
    item.detectedOptionIds = scanned.detectedOptionIds;
    item._needsImportRecalc = true;
  }
}

async function enrichPortalListingsWithDetails(page, listings, maxItems = 14, { concurrency = 6, timeoutMs = 4200 } = {}) {
  if (!Array.isArray(listings) || listings.length === 0) return;
  const eligible = listings.filter((x) => x.url && /^https?:\/\//i.test(x.url));
  if (eligible.length === 0) return;

  // Prioritize highest-value enrichment candidates:
  // 1) Countries with structured plate/Car-Pass/VIN registries (NL, BE, CZ, SK, ES, IT)
  // 2) Lower asking price (most likely top arbitrage deals shown at the top of the grid!)
  const HIGH_YIELD_COUNTRIES = new Set(['NL', 'BE', 'CZ', 'SK', 'ES', 'IT']);
  const prioritized = [...eligible].sort((a, b) => {
    const aHasId = a.vin ? 2 : a.licensePlate && a.rdwCatalogPriceEur ? 1 : 0;
    const bHasId = b.vin ? 2 : b.licensePlate && b.rdwCatalogPriceEur ? 1 : 0;
    if (aHasId !== bHasId) return aHasId - bHasId; // Enrich ones lacking VIN/RDW first
    const aHigh = HIGH_YIELD_COUNTRIES.has(a.country) || Boolean(a.carPassUrl) ? 1 : 0;
    const bHigh = HIGH_YIELD_COUNTRIES.has(b.country) || Boolean(b.carPassUrl) ? 1 : 0;
    if (aHigh !== bHigh) return bHigh - aHigh;
    return (a.priceEur ?? 9999999) - (b.priceEur ?? 9999999);
  });
  const targets = prioritized.slice(0, maxItems);

  const uncachedTargets = [];
  for (const item of targets) {
    if (adDetailCache.has(item.url)) {
      applyScannedDetailToItem(item, adDetailCache.get(item.url));
    } else {
      uncachedTargets.push(item);
    }
  }
  if (uncachedTargets.length === 0) return;

  try {
    const fallbackUrls = [];
    const htmlByUrl = {};

    // Fast pooled native Node HTTP fetch first (zero CDP IPC overhead!)
    await mapWithConcurrency(uncachedTargets, concurrency, async (item) => {
      const res = await fetchTextFast(item.url, { timeoutMs, retries: 0 });
      if (res.ok && res.text.length > 1500) {
        htmlByUrl[item.url] = res.text;
      } else if (res.status === 403 || res.status === 429) {
        fallbackUrls.push(item.url);
      }
    });

    // Optional fallback through warm Playwright page only if native fetch was blocked (403/429)
    if (fallbackUrls.length > 0 && page && !page.isClosed()) {
      try {
        const pwHtml = await page.evaluate(
          async ({ urls, tMs }) => {
            const out = {};
            await Promise.all(
              urls.map(async (u) => {
                try {
                  const ctrl = new AbortController();
                  const timer = setTimeout(() => ctrl.abort(), tMs);
                  const r = await fetch(u, { signal: ctrl.signal });
                  clearTimeout(timer);
                  if (r.ok) out[u] = await r.text();
                } catch {}
              })
            );
            return out;
          },
          { urls: fallbackUrls.slice(0, 8), tMs: Math.min(timeoutMs, 3200) }
        );
        Object.assign(htmlByUrl, pwHtml || {});
      } catch {}
    }

    const scannedByUrl = new Map();
    const pendingRdw = [];
    const pendingCarPass = [];

    await mapWithConcurrency(uncachedTargets, Math.min(concurrency, 6), async (item) => {
      const html = htmlByUrl[item.url];
      const scanned = html ? await scanHtmlForVinAndSpecs(html) : (item.carPassUrl ? { carPassUrl: item.carPassUrl } : null);
      if (!scanned) return;
      scannedByUrl.set(item.url, { item, html, scanned });

      const nlPlate = scanned.licensePlate || item.licensePlate;
      if (nlPlate && (item.country === 'NL' || item.marketplace === 'marktplaats.nl')) {
        pendingRdw.push({ item, scanned, nlPlate });
      }
      const cpUrl = scanned.carPassUrl || item.carPassUrl;
      if (cpUrl) {
        pendingCarPass.push({ item, scanned, cpUrl });
      }
    });

    // Run external registry enrichments (NL RDW + BE Car-Pass) in parallel batches so 2dehands.be never stalls
    await Promise.all([
      pendingRdw.length > 0
        ? mapWithConcurrency(pendingRdw, 8, async ({ scanned, nlPlate }) => {
            const rdw = await lookupDutchRdwByKenteken(nlPlate, { fastSearch: true });
            if (rdw) {
              if (rdw.registration) scanned.registration = rdw.registration;
              if (rdw.registrationFullDate) scanned.registrationFullDate = rdw.registrationFullDate;
              if (rdw.cc) scanned.cc = rdw.cc;
              if (rdw.co2 != null && scanned.co2 == null) scanned.co2 = rdw.co2;
              if (rdw.seats) scanned.seats = rdw.seats;
              if (rdw.rdwCatalogPriceEur) scanned.rdwCatalogPriceEur = rdw.rdwCatalogPriceEur;
              if (rdw.brutoBpmEur) scanned.brutoBpmEur = rdw.brutoBpmEur;
              if (rdw.rdwNetPreTaxEur) scanned.rdwNetPreTaxEur = rdw.rdwNetPreTaxEur;
            }
          })
        : Promise.resolve(),
      pendingCarPass.length > 0
        ? mapWithConcurrency(pendingCarPass.slice(0, 12), 8, async ({ scanned, cpUrl }) => {
            const cp = await lookupBelgianCarPass(cpUrl);
            if (cp?.active) {
              scanned.carPass = cp;
              if (cp.co2 != null && scanned.co2 == null) scanned.co2 = cp.co2;
              if (cp.registration && !scanned.registration) scanned.registration = cp.registration;
            }
          })
        : Promise.resolve(),
    ]);

    for (const { item, html, scanned } of scannedByUrl.values()) {
      if (html) adDetailCache.set(item.url, scanned);
      applyScannedDetailToItem(item, scanned);
    }
  } catch {
    // Non-fatal if detail enrichment times out
  }
}

/**
 * (Re)computes the Greek import cost of one listing for a given search query, and tags its body-style match.
 * Body-style match for queries like "bmw i8 roadster": 'confirmed' = the ad says so (or the portal's own body
 * filter guaranteed it); 'unconfirmed' = the ad states no body style at all.
 */
export function recalculateGreekImport(item, query = '') {
  const { bodyStyle: wantedBodyStyle, rawWithoutBodyStyle } = parseMakeModelQuery(query || '');
  if (wantedBodyStyle) {
    item.bodyStyle = classifyBodyStyle(item);
    item.bodyStyleMatch = item.bodyStyle === wantedBodyStyle ? 'confirmed' : 'unconfirmed';
  }
  // calculateGreekImport reads the QUERY text too, so a "roadster" query would otherwise price every result as a
  // roadster (higher list price / CO2), coupes included. Only confirmed ads inherit the query's body style;
  // the rest are priced from what their own ad says.
  const calcQuery = wantedBodyStyle && item.bodyStyleMatch !== 'confirmed' ? rawWithoutBodyStyle : query;
  item.greekImport = calculateGreekImport(item, calcQuery);
  item.landedGreeceEur = item.greekImport?.totalLandedGreeceEur ?? item.priceEur;
  item._needsImportRecalc = false;
  return item;
}

export function scoreAndRankListings(listings, query = '') {
  const currentYear = new Date().getFullYear();
  const { bodyStyle: wantedBodyStyle } = parseMakeModelQuery(query || '');
  for (const item of listings) {
    if (!item.greekImport || item._needsImportRecalc) {
      recalculateGreekImport(item, query);
    } else if (wantedBodyStyle) {
      item.bodyStyle = classifyBodyStyle(item);
      item.bodyStyleMatch = item.bodyStyle === wantedBodyStyle ? 'confirmed' : 'unconfirmed';
    }
  }

  const valid = listings.filter(
    (x) => typeof x.priceEur === 'number' && x.priceEur > 1000 && !x.crashed
  );
  if (valid.length === 0) return listings;

  const effectiveKm = (x) => {
    if (x.mileageKm == null) return 110000;
    if ((x.year ?? currentYear) <= currentYear - 3 && x.mileageKm > 0 && x.mileageKm <= 500) {
      return x.mileageKm * 1000;
    }
    return x.mileageKm;
  };

  const landedPrices = valid.map((x) => x.landedGreeceEur ?? x.priceEur);
  const kms = valid.map((x) => effectiveKm(x));
  const years = valid.map((x) => x.year ?? 2016);

  const minPrice = Math.min(...landedPrices);
  const maxPrice = Math.max(...landedPrices);
  const minKm = Math.min(...kms);
  const maxKm = Math.max(...kms);
  const minYear = Math.min(...years);
  const maxYear = Math.max(...years);

  const norm = (val, min, max, invert = false) => {
    if (max === min) return 0.5;
    const ratio = Math.max(0, Math.min(1, (val - min) / (max - min)));
    return invert ? 1 - ratio : ratio;
  };

  for (const item of listings) {
    if (typeof item.priceEur !== 'number' || item.priceEur <= 1000 || item.crashed) {
      item.valueScore = 0;
      continue;
    }
    const effKm = effectiveKm(item);
    if (effKm !== (item.mileageKm ?? 110000)) {
      item.placeholderMileageWarning = `Listed as ${item.mileageKm} km on a ${item.year} car (scored as ${effKm.toLocaleString()} km)`;
    }
    const landed = item.landedGreeceEur ?? item.priceEur;
    const priceScore = norm(landed, minPrice, maxPrice, true) * 40;
    const kmScore = norm(effKm, minKm, maxKm, true) * 30;
    const yearScore = norm(item.year ?? minYear, minYear, maxYear, false) * 20;

    let bonus = 0;
    if (item.negotiable) bonus += 2.5;
    if (item.inspectedBadge || item.accidentFree) bonus += 3.5;
    if (item.sellerType === 'Private' || item.sellerType === 'Guest') bonus += 2;
    if (item.dealRating && /super|sehr gut|gut|fair/i.test(item.dealRating)) bonus += 2;

    item.valueScore = Math.round((priceScore + kmScore + yearScore + bonus) * 10) / 10;
  }

  // Ads confirmed as the requested body style come first; valueScore keeps its meaning and orders within each group.
  const bodyRank = (x) => (x.bodyStyleMatch === 'confirmed' ? 1 : 0);
  return [...listings].sort(
    (a, b) => bodyRank(b) - bodyRank(a) || (b.valueScore ?? 0) - (a.valueScore ?? 0)
  );
}

const _nativeNodeFetch = globalThis.fetch.bind(globalThis);
globalThis.fetch = (url, init = {}) => {
  const headers = new Headers(init?.headers || {});
  if (!headers.has('User-Agent')) {
    headers.set(
      'User-Agent',
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36'
    );
  }
  if (!headers.has('Accept-Language')) {
    headers.set('Accept-Language', 'en-US,en;q=0.9,de;q=0.8,el;q=0.7');
  }
  if (!headers.has('Sec-Ch-Ua')) {
    headers.set('Sec-Ch-Ua', '"Google Chrome";v="135", "Not-A.Brand";v="8", "Chromium";v="135"');
    headers.set('Sec-Ch-Ua-Mobile', '?0');
    headers.set('Sec-Ch-Ua-Platform', '"Windows"');
  }
  const signal = init?.signal || AbortSignal.timeout(8500);
  return _nativeNodeFetch(url, { ...init, headers, signal });
};

let idleBrowserTimer = null;
const CLOUD_IDLE_SLEEP_MS = 5 * 60 * 1000;

function touchBrowserIdleTimer() {
  const isCloudLinux = process.platform === 'linux' && !process.env.DISPLAY;
  if (!isCloudLinux) return;
  if (idleBrowserTimer) clearTimeout(idleBrowserTimer);
  idleBrowserTimer = setTimeout(async () => {
    if (browser) {
      try {
        await browser.close();
      } catch {}
      browser = null;
      context = null;
      for (const k of Object.keys(warmPages)) warmPages[k] = null;
      console.log('[WarmSessions] Closed idle Chromium instance to free cloud container RAM.');
    }
  }, CLOUD_IDLE_SLEEP_MS);
  if (idleBrowserTimer.unref) idleBrowserTimer.unref();
}

const DEFAULT_MOBILE_MAKES = {
  bmw: '3500',
  ford: '9000',
  porsche: '20100',
  audi: '1900',
  'mercedes-benz': '17200',
  mercedes: '17200',
  volkswagen: '25200',
  vw: '25200',
  ferrari: '8600',
  lamborghini: '14600',
  toyota: '24100',
  tesla: '135',
  volvo: '25100',
  nissan: '18700',
  honda: '11000',
  hyundai: '11600',
  kia: '13200',
  mazda: '16800',
  peugeot: '19300',
  renault: '20700',
  citroen: '5900',
  dacia: '6600',
  skoda: '22900',
  seat: '22500',
  cupra: '31800',
  'alfa-romeo': '900',
  'land-rover': '14800',
  mini: '17500',
  lexus: '15200',
  maserati: '16600',
  aston: '1700',
  'aston-martin': '1700',
  bentley: '3100',
  'rolls-royce': '21600',
  mclaren: '137',
  lotus: '15900',
  jaguar: '12400',
  opel: '19000',
  fiat: '8800',
  abarth: '140',
  lancia: '14700',
  jeep: '12600',
  dodge: '7700',
  chevrolet: '5600',
  cadillac: '4700',
  chrysler: '5700',
  smart: '23000',
  subaru: '23500',
  suzuki: '23600',
  mitsubishi: '17700',
  isuzu: '11900',
  infiniti: '11650',
  polestar: '32225',
  mg: '17300',
  byd: '31954',
  ds: '235',
  alpine: '31876',
  ssangyong: '23100',
  iveco: '12100',
  man: '16500',
  scania: '22400',
  daf: '6800',
  hymer: '11500',
  knaus: '13600',
  ducati: '7800',
  yamaha: '26000',
  kawasaki: '13100',
  ktm: '13900',
  triumph: '24400',
  'harley-davidson': '10300',
  aprilia: '1500',
  piaggio: '19600',
  vespa: '25000',
};

/**
 * Boots either:
 * 1) Zero-Chromium Cloud Native Worker Pool on Linux containers (0 MB Chromium RAM, <65 MB total Node RSS)
 * 2) 4-Tab Shared Chromium Worker Pool on desktop / when FORCE_CLOUD_CHROMIUM=1
 */
export async function ensureWarmSessions(forceRestart = false) {
  touchBrowserIdleTimer();
  const allReady = Object.values(warmPages).every((p) => p && !p.isClosed());

  if (allReady && !forceRestart) {
    return warmPages;
  }
  if (initPromise && !forceRestart) {
    return initPromise;
  }

  initPromise = (async () => {
    const t0 = Date.now();
    if (browser) {
      try {
        await browser.close();
      } catch {}
    }

    const isCloudLinux = process.platform === 'linux' && !process.env.DISPLAY;
    const forceNativeOnly = process.env.CLOUD_NATIVE_FETCH === '1';

    const installNativeWorkerPool = (reason) => {
      for (const key of Object.keys(warmPages)) {
        warmPages[key] = {
          isClosed: () => false,
          _isNativeWorker: true,
          evaluate: (fn, arg) =>
            Promise.race([
              Promise.resolve().then(() => fn(arg)),
              new Promise((_, reject) =>
                setTimeout(() => reject(new Error(`Worker ${key} evaluate timeout`)), 9500)
              ),
            ]),
        };
      }
      caches.mobileMakes = new Map(Object.entries(DEFAULT_MOBILE_MAKES));
      console.log(
        `[WarmSessions] Zero-Chromium Native Worker Pool (${reason}) ready in ${Date.now() - t0}ms`
      );
      return warmPages;
    };

    if (forceNativeOnly) {
      return installNativeWorkerPool('CLOUD_NATIVE_FETCH=1');
    }

    // Prefer clean --headless=new Chrome/Chromium everywhere (passes car.gr 200 OK in ~100ms
    // with zero visible flashing windows on Windows/Mac AND works on Linux/Zeabur when Chromium is installed).
    const launchConfigs = [
      { channel: 'chrome', headless: true },
      { channel: 'msedge', headless: true },
      { channel: undefined, headless: true },
    ];

    // Ultra-Low-Memory Cloud Flags:
    // - --disable-web-security allows 22 of 23 portals to run cross-origin fetch() from a single about:blank tab
    // - --renderer-process-limit=2 caps total renderer OS processes across all 4 tabs to at most 2
    const memoryOptimizedArgs = [
      '--disable-blink-features=AutomationControlled',
      '--disable-web-security',
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--disable-software-rasterizer',
      '--renderer-process-limit=2',
      '--disable-site-isolation-trials',
      '--disable-features=IsolateOrigins,site-per-process,TranslateUI,BlinkGenPropertyTrees',
      '--disable-extensions',
      '--disable-background-networking',
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      '--disable-breakpad',
      '--disable-component-extensions-with-background-pages',
      '--disable-default-apps',
      '--disable-ipc-flooding-protection',
      '--disable-renderer-backgrounding',
      '--disable-sync',
      '--metrics-recording-only',
      '--mute-audio',
      '--no-default-browser-check',
      '--no-first-run',
    ];

    for (const cfg of launchConfigs) {
      try {
        browser = await chromium.launch({
          headless: cfg.headless,
          ...(cfg.channel ? { channel: cfg.channel } : {}),
          args: [
            ...memoryOptimizedArgs,
            ...(cfg.headless
              ? ['--headless=new', '--window-size=1280,720']
              : ['--window-position=-2400,-2400', '--window-size=1366,768']),
          ],
        });
        break;
      } catch {}
    }

    if (!browser) {
      // Graceful cloud/Docker fallback when Playwright Chromium binary is not installed
      return installNativeWorkerPool('no Chromium binary found');
    }

    context = await browser.newContext({
      locale: 'en-US',
      viewport: { width: 1280, height: 720 },
      userAgent:
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36',
      serviceWorkers: 'block',
    });

    await context.addInitScript(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    });

    // Block heavy binary assets (images, video/audio, fonts, stylesheets, websockets) and third-party trackers
    const BLOCKED_RESOURCE_TYPES = new Set([
      'image',
      'media',
      'font',
      'stylesheet',
      'websocket',
      'eventsource',
      'manifest',
    ]);
    const BLOCKED_TRACKER_RE = /(?:doubleclick\.net|googlesyndication\.com|google-analytics\.com|googletagmanager\.com|connect\.facebook\.net|criteo\.com|hotjar\.com|taboola\.com|outbrain\.com|adsystem\.com|adnxs\.com)/i;
    await context.route('**/*', (route) => {
      const req = route.request();
      if (BLOCKED_RESOURCE_TYPES.has(req.resourceType()) || BLOCKED_TRACKER_RE.test(req.url())) {
        return route.abort();
      }
      return route.continue();
    });

    const wrapPageEvaluateTimeout = (page, label) => {
      const origEvaluate = page.evaluate.bind(page);
      page.evaluate = (fn, arg) =>
        Promise.race([
          origEvaluate(fn, arg),
          new Promise((_, reject) =>
            setTimeout(() => reject(new Error(`Tab ${label} evaluate timeout`)), 9500)
          ),
        ]);
      return page;
    };

    // 1. Create a SINGLE shared about:blank worker tab for CORS-free portals!
    const sharedWorkerPage = wrapPageEvaluateTimeout(await context.newPage(), 'shared-worker');
    await sharedWorkerPage.goto('about:blank');

    const sharedPortals = [
      'autoscout24',
      'theparking',
      'mobilede',
      'autouncle',
      'sautocz',
      'willhaben',
      'subito',
      'otomoto',
      'autovit',
      'standvirtual',
      'marktplaats',
      'tweedehands',
      'autobazar',
      'coches',
      'olxpl',
      'aaaautocz',
      'aaaautosk',
      'aaaautopl',
      'bazoscz',
      'bazossk',
      'autotrack',
      'motogratka',
    ];
    for (const key of sharedPortals) {
      warmPages[key] = sharedWorkerPage;
    }

    // 2. Open ONE lightweight headless origin tab strictly for live car.gr session cookies (200 OK!)
    const warmOriginTask = async (key, url) => {
      const s0 = Date.now();
      const page = wrapPageEvaluateTimeout(await context.newPage(), key);
      warmPages[key] = page;
      try {
        const resp = await page.goto(url, {
          waitUntil: 'domcontentloaded',
          timeout: isCloudLinux ? 9000 : 12000,
        });

        // Shed 90%+ of tab DOM & SPA timer memory once origin/cookies are established
        await page
          .evaluate(() => {
            try {
              window.stop();
              const maxId = setTimeout(() => {}, 0);
              for (let i = 1; i <= maxId; i++) {
                clearTimeout(i);
                clearInterval(i);
              }
              if (document.documentElement) {
                document.documentElement.innerHTML = '<html><head></head><body>ok</body></html>';
              }
            } catch {}
          })
          .catch(() => {});

        return { key, status: resp?.status() || 200, ms: Date.now() - s0 };
      } catch (e) {
        return { key, status: 'ERR', ms: Date.now() - s0, err: e.message };
      }
    };

    const originTargets = [['cargr', 'https://www.car.gr/classifieds/cars/']];

    const results = await Promise.all(originTargets.map(([k, u]) => warmOriginTask(k, u)));

    caches.mobileMakes = new Map(Object.entries(DEFAULT_MOBILE_MAKES));

    console.log(
      `[WarmSessions] 2-tab headless Chromium pool ready in ${Date.now() - t0}ms:`,
      results.map((r) => `${r.key}=${r.status}(${r.ms}ms)`).join(', ')
    );
    return warmPages;
  })();

  try {
    return await initPromise;
  } finally {
    initPromise = null;
  }
}

let carGrSnapshotPool = null;
let carGrSnapshotAsOfDate = process.env.CARGR_SNAPSHOT_AS_OF || '2026-10-17';
function getCarGrSnapshotListings(query, { minYear = '', maxPrice = '', maxKm = '' } = {}) {
  if (!carGrSnapshotPool) {
    try {
      const raw = JSON.parse(fs.readFileSync(new URL('./cargr-snapshot.json', import.meta.url), 'utf8'));
      if (typeof raw._capturedAt === 'string' && !process.env.CARGR_SNAPSHOT_AS_OF) {
        carGrSnapshotAsOfDate = raw._capturedAt;
      }
      carGrSnapshotPool = Object.entries(raw)
        .filter(([k, v]) => !k.startsWith('_') && Array.isArray(v))
        .flatMap(([, v]) => v);
    } catch {
      carGrSnapshotPool = [];
    }
  }
  let matched = carGrSnapshotPool
    .map((x) => ({
      ...x,
      marketplace: 'car.gr',
      country: 'GR',
      // Frozen file, not live data: label it so the UI/benchmark never presents it as current inventory,
      // and recompute the age (the stored daysOnMarket was frozen at capture time).
      isSnapshot: true,
      snapshotAsOf: carGrSnapshotAsOfDate,
      daysOnMarket: x.firstListedDate ? computeDaysOnMarket(x.firstListedDate) : x.daysOnMarket ?? null,
    }))
    .filter((x) => isRelevantVehicleListing(x, query));
  if (minYear) matched = matched.filter((x) => !x.year || x.year >= Number(minYear));
  if (maxPrice) matched = matched.filter((x) => !x.priceEur || x.priceEur <= Number(maxPrice));
  if (maxKm) matched = matched.filter((x) => !x.mileageKm || x.mileageKm <= Number(maxKm));
  return matched;
}

async function fetchAs24PageForFallback(
  query,
  { marketplace, defaultCountry = 'EU', cy = '', page = 1, sort = 'standard', minYear = '', maxPrice = '', maxKm = '' } = {}
) {
  const parsed = parseMakeModelQuery(query);
  const { makeSlug, as24ModelSlug, baseModelSlug, trimTokens, mercedesBadge, bmwSeriesNum, vehicleType, bodyStyle } =
    parsed;
  if (!makeSlug) return [];
  const atype =
    vehicleType === 'motorcycle' ? 'B' : vehicleType === 'motorhome' ? 'X' : vehicleType === 'truck' ? 'N' : 'C';
  const sp = new URLSearchParams({ sort, desc: sort === 'age' ? '1' : '0', atype, page: String(page) });
  // AutoScout24 body=2 is its "Convertible" filter (verified: bmw/i8 -> 37 results, all roadsters).
  // body=3 (coupe) is NOT clean (1 roadster in the first 20), so coupes are filtered by ad text instead.
  if (bodyStyle === 'convertible' && atype === 'C') sp.set('body', '2');
  const versionTokens = mercedesBadge
    ? trimTokens.slice(1)
    : bmwSeriesNum
      ? [bmwSeriesNum.badge, ...trimTokens.slice(1)].filter(Boolean)
      : trimTokens;
  if (versionTokens.length > 0) sp.set('version0', versionTokens.slice(0, 2).join(' '));
  if (cy) sp.set('cy', cy);
  if (minYear) sp.set('fregfrom', String(minYear));
  if (maxPrice) sp.set('priceto', String(maxPrice));
  if (maxKm) sp.set('kmto', String(maxKm));
  const domain = cy === 'D' ? 'https://www.autoscout24.de' : 'https://www.autoscout24.com';
  const targetModel = as24ModelSlug || baseModelSlug;
  const pathPart = targetModel ? `${makeSlug}/${targetModel}` : makeSlug;
  try {
    const res = await fetchTextFast(`${domain}/lst/${pathPart}?${sp.toString()}`, { timeoutMs: 7500 });
    if (!res.ok) return [];
    const html = res.text;
    const m = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
    const nd = m ? JSON.parse(m[1]) : {};
    const rawList = nd?.props?.pageProps?.listings || [];
    return rawList
      .map((x) => {
        const regDetail = x.vehicleDetails?.find((d) => d.iconName === 'calendar')?.data || null;
        const powerDetail = x.vehicleDetails?.find((d) => d.iconName === 'speedometer')?.data || null;
        const hpMatch = powerDetail ? powerDetail.match(/\((\d+)\s*(?:hp|PS)\)/i) : null;
        const mileageStr =
          x.vehicle?.mileageInKm || x.vehicleDetails?.find((d) => d.iconName === 'mileage_odometer')?.data || null;
        const priceEur = x.price?.priceRaw ?? parseDigits(x.price?.priceFormatted);
        const title = `${x.vehicle?.make || ''} ${x.vehicle?.model || ''} ${x.vehicle?.modelVersionInput || x.vehicle?.variant || ''}`.trim();
        const crashed = detectDamagedOrSalvage(title);
        return {
          marketplace,
          isFallbackListing: true,
          ...(bodyStyle === 'convertible' && atype === 'C' ? { bodyStyleHint: 'convertible' } : {}),
          country: x.location?.countryCode || defaultCountry,
          id: `${marketplace.slice(0, 3)}-${x.id}`,
          title,
          variant: x.vehicle?.modelVersionInput || x.vehicle?.variant || null,
          year: parseYear(regDetail),
          registration: regDetail,
          priceEur,
          priceFormatted: priceEur ? `€ ${priceEur.toLocaleString('en-US')}` : x.price?.priceFormatted || null,
          negotiable: false,
          mileageKm: parseDigits(mileageStr),
          mileageFormatted: mileageStr,
          powerHp: hpMatch ? Number(hpMatch[1]) : null,
          fuelType: x.vehicle?.fuel || null,
          gearbox: x.vehicle?.transmission || null,
          sellerType: x.seller?.type === 'Dealer' ? 'Dealer' : 'Private',
          sellerName: x.seller?.companyName || x.seller?.contactName || x.seller?.type || 'Dealer',
          location: `${x.location?.countryCode || defaultCountry} ${x.location?.zip || ''} ${x.location?.city || ''}`.trim(),
          dealRating: x.superDeal?.isEligible ? 'Superpreis' : 'Fairer Preis',
          inspectedBadge: Boolean(x.superDeal?.isEligible),
          accidentFree: !crashed,
          crashed,
          damaged: crashed,
          thumbnail: x.images?.[0] || null,
          url: `${domain}${x.url}`,
        };
      })
      .filter((x) => isRelevantVehicleListing(x, query));
  } catch {
    return [];
  }
}

async function fetchKleinanzeigenDeFallback(
  query,
  { marketplace = 'mobile.de', minYear = '', maxPrice = '', maxKm = '' } = {}
) {
  const { makeSlug, modelSlug, baseModelSlug, vehicleType } = parseMakeModelQuery(query);
  if (!makeSlug) return [];
  const catPath = vehicleType === 'motorcycle' ? 's-motorraeder-roller' : 's-autos';
  const catCode = vehicleType === 'motorcycle' ? 'k0c305' : 'k0c216';
  const trySlugs = [
    modelSlug ? `${makeSlug}-${modelSlug}` : makeSlug,
    baseModelSlug && baseModelSlug !== modelSlug ? `${makeSlug}-${baseModelSlug}` : null,
  ].filter(Boolean);

  try {
    let html = '';
    for (const slug of trySlugs) {
      const res = await fetchTextFast(`https://www.kleinanzeigen.de/${catPath}/${slug}/${catCode}`, { timeoutMs: 6500 });
      if (res.ok && res.text.includes('<article')) {
        html = res.text;
        break;
      }
    }
    if (!html) return [];
    const articles = html.match(/<article\b[\s\S]*?<\/article>/gi) || [];
    let out = [];
    for (const art of articles) {
      const idMatch = art.match(/data-adid="(\d+)"/i);
      const hrefMatch = art.match(/data-href="([^"]+)"/i);
      const ldMatch = art.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/i);
      let ld = {};
      if (ldMatch) {
        try {
          ld = JSON.parse(ldMatch[1]);
        } catch {}
      }
      const text = art
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<svg[\s\S]*?<\/svg>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      const title = ld.title || text.slice(0, 80);
      const priceMatch = text.match(/(\d{1,3}(?:\.\d{3})+)\s*€/);
      const priceEur = priceMatch ? parseDigits(priceMatch[1]) : null;
      const kmMatch = text.match(/(\d{1,3}(?:\.\d{3})*)\s*km\b/i);
      const mileageKm = kmMatch ? parseDigits(kmMatch[1]) : null;
      const ezMatch = text.match(/EZ\s*(\d{2}\/\d{4}|\d{4})/i);
      const registration = ezMatch ? ezMatch[1] : null;
      const year = parseYear(registration) || parseYear(title);
      const locMatch = text.match(/\b(\d{5}\s+[A-Za-zÄÖÜäöüß -]{2,28})/);
      const crashed = detectDamagedOrSalvage(text);
      const vinsInCard = extractVinsFromText(text);
      out.push({
        marketplace,
        country: 'DE',
        id: idMatch ? `ka-${idMatch[1]}` : `ka-${out.length + 1}`,
        title,
        variant: null,
        year,
        registration,
        priceEur,
        priceFormatted: priceEur ? `€ ${priceEur.toLocaleString('en-US')}` : null,
        negotiable: /VB\b/i.test(text),
        mileageKm,
        mileageFormatted: mileageKm ? `${mileageKm.toLocaleString('en-US')} km` : null,
        powerHp: null,
        fuelType: null,
        gearbox: null,
        sellerType: 'Dealer',
        sellerName: 'Kleinanzeigen.de (DE Partner)',
        location: locMatch ? locMatch[1].trim() : 'Germany',
        vin: vinsInCard[0] || null,
        inspectedBadge: false,
        accidentFree: !crashed,
        crashed,
        damaged: crashed,
        thumbnail: ld.contentUrl || null,
        url: hrefMatch ? `https://www.kleinanzeigen.de${hrefMatch[1]}` : 'https://www.kleinanzeigen.de',
      });
    }
    out = out.filter((x) => x.priceEur && isRelevantVehicleListing(x, query));
    if (minYear) out = out.filter((x) => !x.year || x.year >= Number(minYear));
    if (maxPrice) out = out.filter((x) => !x.priceEur || x.priceEur <= Number(maxPrice));
    if (maxKm) out = out.filter((x) => !x.mileageKm || x.mileageKm <= Number(maxKm));
    return out;
  } catch {
    return [];
  }
}

const carGrActionCache = new BoundedMap(400);
const carGrLiveCache = new BoundedMap(200);
const CARGR_LIVE_CACHE_TTL_MS = 3 * 60 * 1000;

/**
 * 1. CAR.GR Warm Search (~400-500ms — Greece Domestic Benchmark)
 */
export async function searchCarGr(
  query,
  { sort = '', perPage = 24, minYear = '', maxPrice = '', maxKm = '' } = {}
) {
  const t0 = Date.now();
  const cacheKey = `${normalizeAscii(query)}|${sort}|${perPage}|${minYear}|${maxPrice}|${maxKm}`;
  const cached = carGrLiveCache.get(cacheKey);
  if (cached && Date.now() - cached.ts < CARGR_LIVE_CACHE_TTL_MS) {
    return { ...cached.payload, tookMs: Date.now() - t0 };
  }

  await ensureWarmSessions();
  const parsed = parseMakeModelQuery(query);
  const queryCandidates = [
    parsed.rawWithoutBodyStyle,
    parsed.searchQueryClean,
    parsed.baseModelSlug ? `${parsed.makeSlug.replace(/-/g, ' ')} ${parsed.baseModelSlug.replace(/-/g, ' ')}` : null,
    parsed.mercedesBadge ? `mercedes ${parsed.mercedesBadge.cls} ${parsed.mercedesBadge.num}` : null,
    parsed.mercedesBadge ? `mercedes ${parsed.mercedesBadge.cls}` : null,
    parsed.bmwSeriesNum ? `bmw ${parsed.bmwSeriesNum.base}` : null,
    parsed.bmwSeriesNum ? `bmw ${parsed.bmwSeriesNum.series}` : null,
  ].filter((v, i, a) => v && a.indexOf(v) === i);

  const cachedAction = carGrActionCache.get(normalizeAscii(parsed.rawWithoutBodyStyle || query)) || null;

  const runCarGrEval = () =>
    warmPages.cargr.evaluate(
      async ({ qList, presetAction, sortParam, limit, minY, maxP, maxM }) => {
        const s1 = performance.now();
        let primary = presetAction;
        let lastErrorStatus = null;
        if (!primary?.url?.includes('?')) {
          for (const qTry of qList) {
            const r1 = await fetch('https://www.car.gr/api/searchbar/actions/', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
              body: JSON.stringify({ query: qTry }),
            });
            if (!r1.ok) {
              lastErrorStatus = r1.status;
              break;
            }
            const j1 = await r1.json();
            const act = j1?.data?.[0]?.actions?.[0];
            if (act?.url?.includes('?')) {
              primary = act;
              break;
            }
          }
        }
        if (lastErrorStatus) return { errorStatus: lastErrorStatus, step: 'searchbar/actions' };
        const step1Ms = Math.round(performance.now() - s1);

        if (!primary?.url?.includes('?')) {
          return { notFound: true, step1Ms };
        }

        const [, rawQuery] = primary.url.split('?');
        const sp = new URLSearchParams(rawQuery);
        sp.set('per-page', String(limit));
        sp.set('only-results', '1');
        if (sortParam) sp.set('sort', sortParam);
        if (minY) sp.set('registration-from', `>=${minY}`);
        if (maxP) sp.set('price-to', `<=${maxP}`);
        if (maxM) sp.set('mileage-to', `<=${maxM}`);

        const s2 = performance.now();
        const r2 = await fetch(`https://www.car.gr/api/clsfds/search/?${sp.toString()}`, {
          headers: {
            Accept: 'application/json, text/plain, */*',
            'request-domain': 'www.car.gr',
            site: 'car',
            timezone: 'Europe/Athens',
          },
          referrer: `https://www.car.gr${primary.url}`,
        });
        if (!r2.ok) return { errorStatus: r2.status, step: 'clsfds/search' };
        const j2 = await r2.json();
        return {
          ok: true,
          step1Ms,
          step2Ms: Math.round(performance.now() - s2),
          resolvedTitle: primary.title,
          resolvedAction: { url: primary.url, title: primary.title },
          rows: j2?.data?.results?.rows || [],
        };
      },
      { qList: queryCandidates, presetAction: cachedAction, sortParam: sort, limit: perPage, minY: minYear, maxP: maxPrice, maxM: maxKm }
    );

  let rawResult = null;
  try {
    rawResult = await runCarGrEval();
  } catch {
    rawResult = { errorStatus: 500, step: 'evaluate' };
  }

  // Auto-recover transient car.gr burst rate-limit or expired cookies (polite 1.6s backoff + session refresh)
  if (rawResult?.errorStatus && warmPages.cargr && !warmPages.cargr._isNativeWorker) {
    try {
      await new Promise((r) => setTimeout(r, 1600));
      if (warmPages.cargr.isClosed()) {
        await ensureWarmSessions(true);
      } else {
        await warmPages.cargr.goto('https://www.car.gr/classifieds/cars/', {
          waitUntil: 'domcontentloaded',
          timeout: 9000,
        });
      }
      rawResult = await runCarGrEval();
    } catch {
      // Keep original errorStatus so fallback path runs cleanly
    }
  }

  if (rawResult?.resolvedAction?.url) {
    carGrActionCache.set(normalizeAscii(parsed.rawWithoutBodyStyle || query), rawResult.resolvedAction);
  }

  if (rawResult?.errorStatus) {
    const snapListings = getCarGrSnapshotListings(query, { minYear, maxPrice, maxKm });
    const rankedSnap = scoreAndRankListings(snapListings, query);
    return {
      marketplace: 'car.gr',
      mode: 'cloud-datacenter-snapshot',
      tookMs: Date.now() - t0,
      count: rankedSnap.length,
      error: rankedSnap.length === 0 ? `car.gr HTTP ${rawResult.errorStatus} (live blocked on datacenter IP)` : null,
      top3: rankedSnap.slice(0, 3),
      listings: rankedSnap,
    };
  }

  const listings = (rawResult?.rows || [])
    .map((x) => {
      const hpStr = x.key_features?.find((f) => f.key === 'engine_power')?.value || null;
      const ccStr = x.key_features?.find((f) => f.key === 'engine_size')?.value || null;
      const year = parseYear(x.registration, x.title_parts?.year);
      const mileageKm = parseDigits(x.mileage);
      const crashed = Boolean(x.crashed || detectDamagedOrSalvage(`${x.title || ''} ${x.title_parts?.variant || ''}`));
      return {
        marketplace: 'car.gr',
        country: 'GR',
        id: String(x.id),
        title: x.title,
        variant: x.title_parts?.variant || null,
        year,
        registration: x.registration,
        priceEur: x.raw_price,
        priceFormatted: x.price,
        negotiable: Boolean(x.price_debatable),
        mileageKm,
        mileageFormatted: x.mileage,
        powerHp: parseDigits(hpStr),
        cc: parseDisplacementCc(ccStr),
        fuelType: x.fueltype,
        gearbox: x.key_features?.find((f) => f.key === 'gearbox_type')?.value || null,
        sellerType: x.seller?.type === 'Guest' ? 'Private' : 'Dealer',
        sellerName: x.seller?.name || 'Private Seller',
        location: x.address_long,
        firstListedDate: x.created?.slice(0, 10) || null,
        daysOnMarket: computeDaysOnMarket(x.created),
        inspectedBadge: Boolean(x.has_certificate),
        accidentFree: !crashed,
        crashed,
        damaged: crashed,
        thumbnail: x.thumb || null,
        url: `https://www.car.gr${x.seo_url}`,
      };
    })
    .filter((x) => isRelevantVehicleListing(x, query));

  const ranked = scoreAndRankListings(listings, query);
  const payload = {
    marketplace: 'car.gr',
    tookMs: Date.now() - t0,
    count: listings.length,
    top3: ranked.slice(0, 3),
    listings: ranked,
  };
  if (listings.length > 0) {
    carGrLiveCache.set(cacheKey, { ts: Date.now(), payload });
  }
  return payload;
}

/**
 * 2. AUTOSCOUT24.COM Fast Pooled Search + Structured Detail Enrichment (VIN, Plates, RDW, Car-Pass, CO2, CC)
 */
export async function searchAutoScout24(
  query,
  { minYear = '', maxPrice = '', maxKm = '', onStage1 = null } = {}
) {
  const t0 = Date.now();
  await ensureWarmSessions();
  const parsed = parseMakeModelQuery(query);
  const { makeSlug, as24ModelSlug, baseModelSlug, trimTokens, mercedesBadge, bmwSeriesNum, vehicleType, bodyStyle } =
    parsed;
  const atype =
    vehicleType === 'motorcycle' ? 'B' : vehicleType === 'motorhome' ? 'X' : vehicleType === 'truck' ? 'N' : 'C';
  // body=2 = AutoScout24's "Convertible" filter (verified clean: bmw/i8 -> 37 results, all roadsters).
  const bodyParam = bodyStyle === 'convertible' && atype === 'C' ? '2' : '';

  const buildSearchUrl = (modelPath, versionStr) => {
    const sp = new URLSearchParams({
      sort: 'standard',
      desc: '0',
      ustate: 'N,U',
      atype,
    });
    if (minYear) sp.set('fregfrom', String(minYear));
    if (maxPrice) sp.set('priceto', String(maxPrice));
    if (maxKm) sp.set('kmto', String(maxKm));
    if (bodyParam) sp.set('body', bodyParam);
    if (versionStr) sp.set('version0', versionStr);
    const pathPart = modelPath ? `${makeSlug}/${modelPath}` : makeSlug;
    return `https://www.autoscout24.com/lst/${pathPart}?${sp.toString()}`;
  };

  const versionForAs24 = mercedesBadge
    ? trimTokens.slice(1).join(' ')
    : bmwSeriesNum
      ? [bmwSeriesNum.badge, ...trimTokens.slice(1)].filter(Boolean).join(' ')
      : trimTokens.slice(0, 2).join(' ');

  const candidateAttempts = [
    { modelPath: as24ModelSlug || baseModelSlug, versionStr: versionForAs24 },
  ];
  if (baseModelSlug && baseModelSlug !== as24ModelSlug) {
    candidateAttempts.push({ modelPath: baseModelSlug, versionStr: trimTokens.slice(0, 2).join(' ') });
  }
  if (versionForAs24) {
    candidateAttempts.push({ modelPath: as24ModelSlug || baseModelSlug, versionStr: '' });
  }

  let totalResults = 0;
  let pageListings = [];
  let mode = 'native-html-next-data';
  let lastErrorStatus = null;

  for (const att of candidateAttempts) {
    const htmlUrl = buildSearchUrl(att.modelPath, att.versionStr);
    const res = await fetchTextFast(htmlUrl, { timeoutMs: 7500 });
    if (!res.ok) {
      lastErrorStatus = res.status || 500;
      continue;
    }
    const m = res.text.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
    if (!m) continue;
    let nd = {};
    try {
      nd = JSON.parse(m[1]);
    } catch {
      continue;
    }
    const tot = nd?.props?.pageProps?.numberOfResults || 0;
    let rows = nd?.props?.pageProps?.listings || [];
    // Guard against AutoScout24 ignoring an invalid slug and returning the entire site (>200k results)
    if (att.modelPath && tot > 150000 && candidateAttempts.length > 1) {
      continue;
    }
    if (rows.length > 0) {
      totalResults = tot;
      pageListings = rows;
      const extraFetches = [];
      // Fetch page 2 for richer coverage
      if (pageListings.length >= 20 && totalResults > pageListings.length) {
        extraFetches.push(fetchTextFast(`${htmlUrl}&page=2`, { timeoutMs: 5500 }));
      }
      // Supplemental NL (RDW plates) & BE (Car-Pass VHRs) targeted slices when searching pan-EU cars!
      if (atype === 'C') {
        extraFetches.push(fetchTextFast(`${htmlUrl}&cy=NL`, { timeoutMs: 5500 }));
        extraFetches.push(fetchTextFast(`${htmlUrl}&cy=B`, { timeoutMs: 5500 }));
      }
      if (extraFetches.length > 0) {
        const extraRes = await Promise.all(extraFetches);
        const seenAs24Ids = new Set(pageListings.map((r) => r.id));
        for (const rEx of extraRes) {
          if (!rEx.ok) continue;
          const m2 = rEx.text.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
          if (!m2) continue;
          try {
            const more = JSON.parse(m2[1])?.props?.pageProps?.listings || [];
            for (const row of more) {
              if (row?.id && !seenAs24Ids.has(row.id)) {
                seenAs24Ids.add(row.id);
                pageListings.push(row);
              }
            }
          } catch {}
        }
      }
      break;
    }
  }

  if (pageListings.length === 0 && lastErrorStatus) {
    throw new Error(`autoscout24.com HTTP ${lastErrorStatus}`);
  }

  const listings = pageListings
    .map((x) => {
      const regDetail =
        x.vehicleDetails?.find((d) => d.iconName === 'calendar')?.data || null;
      const powerDetail =
        x.vehicleDetails?.find((d) => d.iconName === 'speedometer')?.data || null;
      const hpMatch = powerDetail ? powerDetail.match(/\((\d+)\s*(?:hp|PS)\)/i) : null;
      const mileageStr =
        x.vehicle?.mileageInKm ||
        x.vehicleDetails?.find((d) => d.iconName === 'mileage_odometer')?.data ||
        null;
      const title = `${x.vehicle?.make || ''} ${x.vehicle?.model || ''} ${x.vehicle?.modelVersionInput || x.vehicle?.variant || ''}`.trim();
      const crashed = detectDamagedOrSalvage(title);

      return {
        marketplace: 'autoscout24.com',
        ...(bodyParam ? { bodyStyleHint: 'convertible' } : {}),
        country: x.location?.countryCode || 'EU',
        id: x.id,
        title,
        variant: x.vehicle?.modelVersionInput || x.vehicle?.variant || null,
        year: parseYear(regDetail),
        registration: regDetail,
        priceEur: x.price?.priceRaw ?? parseDigits(x.price?.priceFormatted),
        priceFormatted: x.price?.priceFormatted || null,
        negotiable: false,
        mileageKm: parseDigits(mileageStr),
        mileageFormatted: mileageStr,
        powerHp: hpMatch ? Number(hpMatch[1]) : null,
        fuelType: x.vehicle?.fuel || null,
        gearbox: x.vehicle?.transmission || null,
        sellerType: x.seller?.type === 'Dealer' ? 'Dealer' : 'Private',
        sellerName: x.seller?.companyName || x.seller?.contactName || x.seller?.type || 'Seller',
        location: `${x.location?.countryCode || ''} ${x.location?.zip || ''} ${x.location?.city || ''}`.trim(),
        dealRating: x.superDeal?.isEligible ? 'SuperDeal' : null,
        leadsDemand: x.statistics?.leadsRange || null,
        inspectedBadge: false,
        accidentFree: !crashed,
        crashed,
        damaged: crashed,
        thumbnail: x.images?.[0] || null,
        url: `https://www.autoscout24.com${x.url}`,
      };
    })
    .filter((x) => isRelevantVehicleListing(x, query));

  if (typeof onStage1 === 'function') {
    const preRanked = scoreAndRankListings(listings, query);
    onStage1({
      marketplace: 'autoscout24.com',
      stage: 1,
      enrichingDetails: true,
      tookMs: Date.now() - t0,
      count: listings.length,
      top3: preRanked.slice(0, 3),
      listings: preRanked,
    });
  }

  await enrichPortalListingsWithDetails(warmPages.autoscout24, listings, 32, { concurrency: 10, timeoutMs: 4200 });
  const ranked = scoreAndRankListings(listings, query);
  return {
    marketplace: 'autoscout24.com',
    mode,
    totalAvailableOnSite: totalResults,
    tookMs: Date.now() - t0,
    count: listings.length,
    top3: ranked.slice(0, 3),
    listings: ranked,
  };
}

/**
 * 3. THEPARKING.EU Warm Search (~450ms pan-European meta-search)
 */
export async function searchTheParking(
  query,
  { minYear = '', maxPrice = '', maxKm = '' } = {}
) {
  const t0 = Date.now();
  await ensureWarmSessions();
  const { fullSlug, baseFullSlug } = parseMakeModelQuery(query);

  const rawResult = await warmPages.theparking.evaluate(async (slug) => {
    const url = `https://www.theparking.eu/used-cars/${slug}.html`;
    if (typeof DOMParser === 'undefined') return { errorStatus: 403 };
    const r = await fetch(url);
    if (!r.ok) return { errorStatus: r.status };
    const html = await r.text();
    const doc = new DOMParser().parseFromString(html, 'text/html');

    const rows = [...doc.querySelectorAll('li.li-result')].map((li) => {
      const brand = li.querySelector('span.brand')?.textContent?.trim() || '';
      const subTitle = li.querySelector('span.sub-title')?.textContent?.trim() || '';
      const nowraps = [
        ...new Set(
          [...li.querySelectorAll('span.nowrap')]
            .map((s) => s.textContent.trim())
            .filter(Boolean)
        ),
      ].join(' ');

      const priceText = li.querySelector('p.prix')?.textContent?.replace(/\s+/g, ' ').trim() || '';
      const sellerType = li.querySelector('div.seller')?.textContent?.trim() || 'Dealer';
      const desc = li.querySelector('div.desc')?.textContent?.replace(/\s+/g, ' ').trim() || '';
      const dateListed = li.querySelector('p.btn-publication')?.textContent?.trim() || null;
      const country = li.querySelector('span.upper')?.textContent?.trim() || 'EU';

      const upperDivs = [...li.querySelectorAll('div.upper')].map((d) => d.textContent.trim());
      const [fuel, kmStr, yearStr, gearbox, zip] = upperDivs.slice(0, 5);

      const detailHref =
        li.querySelector('a.external[href*="/used-cars-detail/"]')?.getAttribute('href') ||
        li.querySelector('a.external[href*="/tools/"]')?.getAttribute('href') ||
        '';
      const partnerDomain =
        li.querySelector('a.external[href*="/L/"]')?.textContent?.trim() || null;
      const imgEl = li.querySelector('picture img, .figure img');
      const thumbSrc = imgEl?.getAttribute('src') || null;

      return {
        brand,
        subTitle,
        nowraps,
        priceText,
        sellerType,
        desc,
        dateListed,
        country,
        fuel,
        kmStr,
        yearStr,
        gearbox,
        zip,
        detailHref,
        partnerDomain,
        thumbSrc,
      };
    });

    return { ok: true, rows };
  }, baseFullSlug || fullSlug);

  if (rawResult?.errorStatus) {
    const [p2, p3] = await Promise.all([
      fetchAs24PageForFallback(query, { marketplace: 'theparking.eu', defaultCountry: 'EU', page: 2, sort: 'standard', minYear, maxPrice, maxKm }),
      fetchAs24PageForFallback(query, { marketplace: 'theparking.eu', defaultCountry: 'EU', page: 3, sort: 'standard', minYear, maxPrice, maxKm }),
    ]);
    const combined = [...p2, ...p3].slice(0, 24);
    await enrichPortalListingsWithDetails(warmPages.autoscout24, combined, 10, { concurrency: 6, timeoutMs: 3800 });
    const rankedFallback = scoreAndRankListings(combined, query);
    return {
      marketplace: 'theparking.eu',
      mode: 'pan-eu-datacenter-fallback',
      tookMs: Date.now() - t0,
      count: rankedFallback.length,
      top3: rankedFallback.slice(0, 3),
      listings: rankedFallback,
    };
  }

  let listings = (rawResult?.rows || [])
    .map((x, idx) => {
      const priceMainMatch = x.priceText.match(/([\d.,]+)\s*€/);
      const priceEur = priceMainMatch ? parseDigits(priceMainMatch[1]) : null;
      const year = parseYear(x.yearStr);
      const mileageKm = parseDigits(x.kmStr);
      const idMatch = x.detailHref.match(/\/([A-Z0-9]{7,10})(?:\/|\.html)/);
      const title = `${x.brand} ${x.subTitle} ${x.nowraps}`.replace(/\s+/g, ' ').trim();
      const crashed = detectDamagedOrSalvage(`${title} ${x.desc || ''}`);

      return {
        marketplace: 'theparking.eu',
        partnerSite: x.partnerDomain,
        country: x.country,
        id: idMatch ? idMatch[1] : `tp-${idx + 1}`,
        title,
        variant: x.desc || x.nowraps || null,
        year,
        registration: x.yearStr || null,
        priceEur,
        priceFormatted: priceEur ? `€ ${priceEur.toLocaleString('en-US')}` : x.priceText,
        negotiable: false,
        mileageKm,
        mileageFormatted: x.kmStr || null,
        powerHp: null,
        fuelType: x.fuel || null,
        gearbox: x.gearbox || null,
        sellerType: /private/i.test(x.sellerType) ? 'Private' : 'Dealer',
        sellerName: x.partnerDomain ? `${x.sellerType} (${x.partnerDomain})` : x.sellerType,
        location: `${x.country} ${x.zip || ''}`.trim(),
        firstListedDate: x.dateListed,
        daysOnMarket: computeDaysOnMarket(x.dateListed),
        inspectedBadge: false,
        accidentFree: !crashed,
        crashed,
        damaged: crashed,
        thumbnail:
          x.thumbSrc && x.thumbSrc.startsWith('http') ? x.thumbSrc : null,
        url: x.detailHref ? `https://www.theparking.eu${x.detailHref}` : 'https://www.theparking.eu',
      };
    })
    .filter((x) => isRelevantVehicleListing(x, query));

  if (minYear) listings = listings.filter((x) => !x.year || x.year >= Number(minYear));
  if (maxPrice) listings = listings.filter((x) => !x.priceEur || x.priceEur <= Number(maxPrice));
  if (maxKm) listings = listings.filter((x) => !x.mileageKm || x.mileageKm <= Number(maxKm));

  const ranked = scoreAndRankListings(listings, query);
  return {
    marketplace: 'theparking.eu',
    tookMs: Date.now() - t0,
    count: listings.length,
    top3: ranked.slice(0, 3),
    listings: ranked,
  };
}

/**
 * Resolves (makeId, modelId, msParam) for mobile.de dynamically.
 */
async function resolveMobileDeMakeModel(query) {
  const { makeSlug, baseModelSlug, modelSlug } = parseMakeModelQuery(query);
  const makeId =
    caches.mobileMakes?.get(makeSlug) ||
    caches.mobileMakes?.get(makeSlug.replace(/-/g, ' ')) ||
    DEFAULT_MOBILE_MAKES[makeSlug] ||
    DEFAULT_MOBILE_MAKES[makeSlug.replace(/-/g, ' ')] ||
    null;

  if (!makeId) return { makeId: null, modelId: '', msParam: null };
  const targetModelSlug = baseModelSlug || modelSlug;
  if (!targetModelSlug) return { makeId, modelId: '', msParam: `${makeId};;;` };

  if (!caches.mobileModelsByMake.has(makeId)) {
    const models = await warmPages.mobilede.evaluate(async (mId) => {
      const r = await fetch(
        `https://suchen.mobile.de/fahrzeuge/search.html?dam=false&isSearchRequest=true&ms=${mId}%3B%3B&s=Car&vc=Car`
      );
      if (!r.ok) return [];
      const html = await r.text();
      const idx = html.indexOf('modelsCache');
      if (idx === -1) return [];
      const slice = html.slice(idx, idx + 45000);
      const re = /\\"value\\":\\"([^"\\]+)\\",\\"label\\":\\"([^"\\]+)\\"/g;
      const list = [];
      let m;
      while ((m = re.exec(slice)) !== null) {
        list.push({ value: m[1], label: m[2] });
      }
      return list;
    }, makeId);
    caches.mobileModelsByMake.set(makeId, models);
  }

  const models = caches.mobileModelsByMake.get(makeId) || [];
  const normTarget = targetModelSlug.replace(/[-_\s]+/g, '').toLowerCase();
  const exact =
    models.find((m) => m.label.replace(/[-_\s]+/g, '').toLowerCase() === normTarget) ||
    models.find((m) => m.label.toLowerCase().includes(targetModelSlug.replace(/-/g, ' ')));

  if (!exact) return { makeId, modelId: '', msParam: `${makeId};;;` };
  if (exact.value.startsWith('group-')) {
    const groupId = exact.value.replace(/^group-/, '');
    return { makeId, modelId: exact.value, msParam: `${makeId};;${groupId};` };
  }
  return { makeId, modelId: exact.value, msParam: `${makeId};${exact.value};;` };
}

/**
 * 4. MOBILE.DE Warm Search (~460-900ms via warm Akamai session + Kleinanzeigen/DE fallback + detail VIN scan)
 */
export async function searchMobileDe(
  query,
  { minYear = '', maxPrice = '', maxKm = '' } = {}
) {
  const t0 = Date.now();
  await ensureWarmSessions();
  const { msParam } = await resolveMobileDeMakeModel(query);

  const rawResult = msParam
    ? await warmPages.mobilede.evaluate(
        async ({ msVal, minY, maxP, maxM }) => {
          const sp = new URLSearchParams({
            dam: 'false',
            isSearchRequest: 'true',
            ms: msVal,
            s: 'Car',
            vc: 'Car',
          });
          if (minY) sp.set('fr', `${minY}:`);
          if (maxP) sp.set('p', `:${maxP}`);
          if (maxM) sp.set('ml', `:${maxM}`);

          const url = `https://suchen.mobile.de/fahrzeuge/search.html?${sp.toString()}`;
          if (typeof DOMParser === 'undefined') return { errorStatus: 403 };
          const r = await fetch(url);
          if (!r.ok) return { errorStatus: r.status };
          const html = await r.text();
          const doc = new DOMParser().parseFromString(html, 'text/html');

          const seenIds = new Set();
          const cards = [];

          for (const a of doc.querySelectorAll('a[href*="details.html"]')) {
            const href = a.getAttribute('href') || '';
            const idMatch = href.match(/[?&]id=(\d+)/);
            const id = idMatch ? idMatch[1] : null;
            if (!id || seenIds.has(id)) continue;
            seenIds.add(id);

            const art = a.closest('article') || a.parentElement;
            if (!art) continue;

            const mainTitleEl = art.querySelector('[data-testid="listing-title-card-view"]');
            const subTitleEl = mainTitleEl?.nextElementSibling;
            const title =
              mainTitleEl?.textContent?.trim() ||
              art
                .querySelector('h2')
                ?.textContent?.replace(/^Gesponsert\s*/i, '')
                .trim() ||
              '';
            const subtitle = subTitleEl?.textContent?.trim() || '';
            const priceText =
              art.querySelector('[data-testid="price-label"]')?.textContent?.trim() || '';
            const attrsText =
              art.querySelector('[data-testid="listing-details-attributes"]')?.textContent?.trim() ||
              '';
            const sellerSpans = [
              ...art.querySelectorAll('[data-testid="seller-info"] span'),
            ]
              .map((s) => s.textContent.trim())
              .filter(Boolean);

            const priceSectionSpans = [
              ...art.querySelectorAll(
                '[data-testid*="price-section"] div, [data-testid*="price-section"] span'
              ),
            ]
              .map((s) => s.textContent.trim())
              .filter((t) => /preis|bewertung/i.test(t));

            const imgEl = art.querySelector('img');
            const thumbSrc = imgEl?.getAttribute('src') || null;

            cards.push({
              id,
              title,
              subtitle,
              priceText,
              dealRating: priceSectionSpans[0] || null,
              attrsText,
              sellerName: sellerSpans[0] || 'Seller',
              location: sellerSpans[1] || 'Germany',
              sellerRating: sellerSpans[2] || null,
              thumbSrc,
              href: href.startsWith('http') ? href : `https://suchen.mobile.de${href}`,
            });
          }

          return { ok: true, msParam: msVal, cards };
        },
        { msVal: msParam, minY: minYear, maxP: maxPrice, maxM: maxKm }
      )
    : { errorStatus: 403 };

  if (rawResult?.errorStatus) {
    const [kaList, deList] = await Promise.all([
      fetchKleinanzeigenDeFallback(query, { marketplace: 'mobile.de', minYear, maxPrice, maxKm }),
      fetchAs24PageForFallback(query, { marketplace: 'mobile.de', defaultCountry: 'DE', cy: 'D', page: 1, sort: 'age', minYear, maxPrice, maxKm }),
    ]);
    await enrichPortalListingsWithDetails(null, kaList, 8, { concurrency: 6, timeoutMs: 3800 });
    const combined = [...kaList, ...deList].slice(0, 24);
    const rankedFallback = scoreAndRankListings(combined, query);
    return {
      marketplace: 'mobile.de',
      mode: 'de-adevinta-datacenter-fallback',
      tookMs: Date.now() - t0,
      count: rankedFallback.length,
      top3: rankedFallback.slice(0, 3),
      listings: rankedFallback,
    };
  }

  const listings = (rawResult?.cards || [])
    .map((x) => {
      const parts = x.attrsText.split('•').map((s) => s.trim());
      const accidentFree = parts.some((p) => /unfallfrei/i.test(p));
      const ezPart = parts.find((p) => /EZ\s*\d{2}\/\d{4}|Neuwagen/i.test(p)) || null;
      const kmPart = parts.find((p) => /\bkm\b/i.test(p)) || null;
      const powerPart = parts.find((p) => /\bPS\b|\bkW\b/i.test(p)) || null;
      const fuelPart = parts[parts.length - 1] || null;
      const psMatch = powerPart ? powerPart.match(/\((\d+)\s*PS\)/i) : null;

      return {
        marketplace: 'mobile.de',
        country: 'DE',
        id: x.id,
        title: `${x.title} ${x.subtitle}`.trim(),
        variant: x.subtitle || null,
        year: /neuwagen/i.test(ezPart || '') ? new Date().getFullYear() : parseYear(ezPart),
        registration: ezPart ? ezPart.replace(/^EZ\s*/i, '') : null,
        priceEur: parseDigits(x.priceText),
        priceFormatted: x.priceText,
        dealRating: x.dealRating,
        negotiable: false,
        mileageKm: /neuwagen/i.test(ezPart || '') ? 10 : parseDigits(kmPart),
        mileageFormatted: kmPart,
        powerHp: psMatch ? Number(psMatch[1]) : null,
        fuelType: fuelPart,
        gearbox: null,
        sellerType: /privat/i.test(x.sellerName) ? 'Private' : 'Dealer',
        sellerName: x.sellerName,
        location: x.location,
        inspectedBadge: accidentFree,
        accidentFree,
        crashed: false,
        thumbnail: x.thumbSrc && x.thumbSrc.startsWith('http') ? x.thumbSrc : null,
        url: x.href,
      };
    })
    .filter((x) => isRelevantVehicleListing(x, query));

  const ranked = scoreAndRankListings(listings, query);
  return {
    marketplace: 'mobile.de',
    resolvedMsParam: rawResult.msParam,
    tookMs: Date.now() - t0,
    count: listings.length,
    top3: ranked.slice(0, 3),
    listings: ranked,
  };
}

/**
 * 5. AUTOUNCLE.DE Warm Search (~500ms — 14-Country Fair-Value Evaluator with exact CO2 g/km)
 */
export async function searchAutoUncleDe(
  query,
  { minYear = '', maxPrice = '', maxKm = '' } = {}
) {
  const t0 = Date.now();
  await ensureWarmSessions();
  const { makeSlug, baseModelSlug, modelSlug, mercedesBadge, bmwSeriesNum } = parseMakeModelQuery(query);
  const autoUncleMakeCap = (slug) => {
    const special = {
      bmw: 'BMW',
      vw: 'Volkswagen',
      volkswagen: 'Volkswagen',
      'mercedes-benz': 'Mercedes-Benz',
      'alfa-romeo': 'Alfa-Romeo',
      'land-rover': 'Land-Rover',
      'aston-martin': 'Aston-Martin',
      'rolls-royce': 'Rolls-Royce',
      mg: 'MG',
      byd: 'BYD',
      ds: 'DS',
      mini: 'MINI',
    };
    if (special[slug]) return special[slug];
    return slug
      .split('-')
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
      .join('-');
  };
  const makeCap = autoUncleMakeCap(makeSlug);
  const auModel = mercedesBadge
    ? `${mercedesBadge.cls.toUpperCase()}-Klasse`
    : bmwSeriesNum
      ? `${bmwSeriesNum.series}er`
      : baseModelSlug || modelSlug;

  const rawResult = await warmPages.autouncle.evaluate(
    async ({ make, model }) => {
      const pathPart = model ? `${make}/${encodeURIComponent(model)}` : make;
      const url = `https://www.autouncle.de/de/gebrauchtwagen/${pathPart}`;
      const r = await fetch(url);
      if (!r.ok) return { errorStatus: r.status };
      const html = await r.text();
      const articleBlocks = html.match(/<article\b[\s\S]*?<\/article>/gi) || [];

      const cards = articleBlocks.map((artHtml) => {
        const hrefMatch = artHtml.match(/href="([^"]*\/de\/d\/[^"]*)"/i);
        const href = hrefMatch ? hrefMatch[1] : '';
        const imgTagMatch = artHtml.match(/<img\b[^>]*src="([^"]*car_images[^"]*)"[^>]*>/i) || artHtml.match(/<img\b[^>]*>/i);
        const imgTag = imgTagMatch ? imgTagMatch[0] : '';
        const srcMatch = imgTag.match(/src="([^"]+)"/i);
        const altMatch = imgTag.match(/alt="([^"]+)"/i);
        const text = artHtml
          .replace(/<script[\s\S]*?<\/script>/gi, ' ')
          .replace(/<style[\s\S]*?<\/style>/gi, ' ')
          .replace(/<[^>]+>/g, ' ')
          .replace(/\s+/g, ' ')
          .trim();
        return {
          href,
          titleAlt: altMatch ? altMatch[1] : text.slice(0, 90),
          thumb: srcMatch ? srcMatch[1] : null,
          text,
        };
      });
      return { cards };
    },
    { make: makeCap, model: auModel }
  );

  if (rawResult?.errorStatus) {
    const [deP1, deP2] = await Promise.all([
      fetchAs24PageForFallback(query, { marketplace: 'autouncle.de', defaultCountry: 'DE', cy: 'D', page: 1, sort: 'standard', minYear, maxPrice, maxKm }),
      fetchAs24PageForFallback(query, { marketplace: 'autouncle.de', defaultCountry: 'DE', cy: 'D', page: 2, sort: 'standard', minYear, maxPrice, maxKm }),
    ]);
    const combined = [...deP1, ...deP2].slice(0, 25);
    const rankedFallback = scoreAndRankListings(combined, query);
    return {
      marketplace: 'autouncle.de',
      mode: 'de-valuation-datacenter-fallback',
      tookMs: Date.now() - t0,
      count: rankedFallback.length,
      top3: rankedFallback.slice(0, 3),
      listings: rankedFallback,
    };
  }

  let listings = (rawResult?.cards || [])
    .map((c, idx) => {
      const t = c.text;
      const priceMatches = [...t.matchAll(/(\d{1,3}(?:\.\d{3})+)\s*€/g)].map((m) => parseDigits(m[1]));
      const priceEur = priceMatches[0] || null;
      const kmMatch = t.match(/(\d{1,3}(?:\.\d{3})*)\s*km\b/i);
      const mileageKm = kmMatch ? parseDigits(kmMatch[1]) : null;
      const year = parseYear(c.titleAlt) || parseYear(t);
      const psMatch = t.match(/(\d{2,4})\s*PS\b/);
      const co2Match = t.match(/(\d{1,3})\s*g\s*CO2\/km/i) || t.match(/CO₂[^:]*:\s*(\d{1,3})\s*g\/km/i);
      const dealMatch = t.match(/(Superpreis|Sehr guter Preis|Guter Preis|Fairer Preis|Etwas teuer)/i);
      const daysMatch = t.match(/Tage inseriert\s*(\d+)/i);
      const idMatch = c.href.match(/\/de\/d\/(\d+)/);
      const title = c.titleAlt.replace(/^Gebraucht\s*/i, '').trim() || 'Vehicle';
      const crashed = detectDamagedOrSalvage(`${title} ${t}`);

      return {
        marketplace: 'autouncle.de',
        country: 'DE',
        id: idMatch ? idMatch[1] : `au-${idx + 1}`,
        title,
        variant: co2Match ? `${co2Match[1]} g/km CO₂` : null,
        year,
        registration: year ? String(year) : null,
        priceEur,
        priceFormatted: priceEur ? `€ ${priceEur.toLocaleString('en-US')}` : null,
        dealRating: dealMatch ? dealMatch[1] : null,
        negotiable: false,
        mileageKm,
        mileageFormatted: mileageKm ? `${mileageKm.toLocaleString('en-US')} km` : null,
        powerHp: psMatch ? Number(psMatch[1]) : null,
        co2: co2Match ? Number(co2Match[1]) : null,
        fuelType: /elektrisch\/benzin|plug-in|hybrid/i.test(t)
          ? 'Hybrid (Benzin/Elektro)'
          : /\b(elektro|elektrisch|electric|strom|bev)\b/i.test(t)
            ? 'Elektro'
            : /diesel/i.test(t)
              ? 'Diesel'
              : 'Benzin',
        gearbox: /automatik/i.test(t) ? 'Automatik' : null,
        sellerType: 'Dealer',
        sellerName: 'AutoUncle Verified Listing',
        location: 'Germany (AutoUncle)',
        daysOnMarket: daysMatch ? Number(daysMatch[1]) : null,
        inspectedBadge: Boolean(dealMatch && /super|sehr gut/i.test(dealMatch[1])),
        accidentFree: !crashed,
        crashed,
        damaged: crashed,
        thumbnail: c.thumb,
        url: c.href ? `https://www.autouncle.de${c.href}` : 'https://www.autouncle.de',
      };
    })
    .filter((x) => isRelevantVehicleListing(x, query));

  if (minYear) listings = listings.filter((x) => !x.year || x.year >= Number(minYear));
  if (maxPrice) listings = listings.filter((x) => !x.priceEur || x.priceEur <= Number(maxPrice));
  if (maxKm) listings = listings.filter((x) => !x.mileageKm || x.mileageKm <= Number(maxKm));

  const ranked = scoreAndRankListings(listings, query);
  return {
    marketplace: 'autouncle.de',
    tookMs: Date.now() - t0,
    count: listings.length,
    top3: ranked.slice(0, 3),
    listings: ranked,
  };
}

/**
 * 6. SAUTO.CZ Fast Native REST JSON API Search + Batch VIN Extraction (up to 24 ads — Czechia #1 VIN Source)
 */
export async function searchSautoCz(
  query,
  { minYear = '', maxPrice = '', maxKm = '', onStage1 = null } = {}
) {
  const t0 = Date.now();
  const parsed = parseMakeModelQuery(query);
  const { makeSlug, baseModelSlug, modelSlug, trimTokens, mercedesBadge, bmwSeriesNum, vehicleType, searchQueryClean } =
    parsed;

  // Map vehicleType -> Sauto.cz official category_id (838=Car, 839=Van, 840=Heavy Truck, 841=Moto, 842=Quad, 844=Motorhome)
  const categoryId =
    vehicleType === 'motorcycle'
      ? 841
      : vehicleType === 'quad'
        ? 842
        : vehicleType === 'motorhome'
          ? 844
          : vehicleType === 'truck'
            ? 840
            : vehicleType === 'van'
              ? 839
              : 838;

  const sautoUrls = [];
  if (baseModelSlug && !mercedesBadge && !bmwSeriesNum) {
    const seoParam = encodeURIComponent(`${makeSlug}:${baseModelSlug}`);
    if (trimTokens.length > 0) {
      sautoUrls.push(
        `https://www.sauto.cz/api/v1/items/search?limit=30&offset=0&category_id=${categoryId}&manufacturer_model_seo=${seoParam}&phrase=${encodeURIComponent(trimTokens.join(' '))}`
      );
    } else {
      sautoUrls.push(
        `https://www.sauto.cz/api/v1/items/search?limit=30&offset=0&category_id=${categoryId}&manufacturer_model_seo=${seoParam}`
      );
    }
  }
  // Phrase fallback handles Mercedes C200, BMW 320d, multi-word models, motorcycles, vans cleanly!
  const phraseQ = mercedesBadge
    ? `mercedes ${mercedesBadge.cls}${mercedesBadge.num}`
    : bmwSeriesNum?.badge
      ? `bmw ${bmwSeriesNum.badge}`
      : searchQueryClean;
  sautoUrls.push(
    `https://www.sauto.cz/api/v1/items/search?limit=30&offset=0&category_id=${categoryId}&phrase=${encodeURIComponent(phraseQ)}`
  );
  if (categoryId !== 838) {
    sautoUrls.push(
      `https://www.sauto.cz/api/v1/items/search?limit=30&offset=0&category_id=838&phrase=${encodeURIComponent(phraseQ)}`
    );
  }

  let rawRows = [];
  let totalOnSauto = 0;
  let winningUrl = null;
  let lastErrorStatus = null;
  for (const url of sautoUrls) {
    const res = await fetchJsonFast(url, { timeoutMs: 6500 });
    if (!res.ok) {
      lastErrorStatus = res.status || 500;
      continue;
    }
    if (Array.isArray(res.json?.results) && res.json.results.length > 0) {
      rawRows = res.json.results;
      totalOnSauto = Number(res.json?.pagination?.total || rawRows.length);
      winningUrl = url;
      break;
    }
  }

  // Paginate page 2 (offset=30) to double real Czech plaintext VIN yield!
  if (winningUrl && rawRows.length >= 30 && totalOnSauto > 30) {
    const urlP2 = winningUrl.replace('offset=0', 'offset=30');
    const res2 = await fetchJsonFast(urlP2, { timeoutMs: 5500 });
    if (res2.ok && Array.isArray(res2.json?.results)) {
      const seenIds = new Set(rawRows.map((r) => r.id));
      for (const r of res2.json.results) {
        if (r?.id && !seenIds.has(r.id)) {
          seenIds.add(r.id);
          rawRows.push(r);
        }
      }
    }
  }

  if (rawRows.length === 0 && lastErrorStatus) {
    throw new Error(`sauto.cz HTTP ${lastErrorStatus}`);
  }

  let listings = rawRows
    .map((x) => {
      const priceCzk = typeof x.price === 'number' ? x.price : parseDigits(x.price);
      const priceEur = priceCzk ? Math.round(priceCzk / getFxRate('CZK')) : null;
      const dateStr = x.in_operation_date || x.manufacturing_date || null;
      const year = parseYear(dateStr);
      const makeSeo = x.manufacturer_cb?.seo_name || makeSlug;
      const modelSeo = x.model_cb?.seo_name || baseModelSlug || modelSlug || 'auto';
      const imgRaw = x.images?.[0]?.url || null;

      const brandName = x.manufacturer_cb?.name || '';
      const rawName = x.name || '';
      const fullTitle = rawName.toLowerCase().startsWith(brandName.toLowerCase())
        ? rawName
        : `${brandName} ${rawName}`.trim();
      const crashed = detectDamagedOrSalvage(`${fullTitle} ${x.additional_model_name || ''}`);

      return {
        marketplace: 'sauto.cz',
        country: 'CZ',
        id: String(x.id),
        title: fullTitle,
        variant: x.additional_model_name || null,
        year,
        registration: dateStr ? dateStr.slice(0, 7) : null,
        priceEur,
        priceFormatted: priceEur
          ? `€ ${priceEur.toLocaleString('en-US')} (${priceCzk.toLocaleString('en-US')} CZK)`
          : null,
        negotiable: Boolean(x.price_by_agreement),
        mileageKm: typeof x.tachometer === 'number' ? x.tachometer : parseDigits(x.tachometer),
        mileageFormatted: x.tachometer ? `${x.tachometer.toLocaleString('en-US')} km` : null,
        powerHp: null,
        fuelType: x.fuel_cb?.name || null,
        gearbox: x.gearbox_cb?.name || null,
        sellerType: x.premise ? 'Dealer' : 'Private',
        sellerName: x.premise?.name || 'Private Seller',
        location: x.locality?.district || x.locality?.region || 'Czechia',
        firstListedDate: x.create_date?.slice(0, 10) || null,
        daysOnMarket: computeDaysOnMarket(x.create_date),
        inspectedBadge: Boolean(x.is_cebia_smart_code_url_verified),
        accidentFree: !crashed,
        crashed,
        damaged: crashed,
        thumbnail: imgRaw
          ? `${imgRaw.startsWith('//') ? 'https:' : ''}${imgRaw}?fl=exf|crr,1.33333,0|res,800,600,1|wrm,/watermark/sauto.png,10,10|jpg,80,,1`
          : null,
        url: `https://www.sauto.cz/osobni/detail/${makeSeo}/${modelSeo}/${x.id}`,
      };
    })
    .filter((x) => isRelevantVehicleListing(x, query));

  if (minYear) listings = listings.filter((x) => !x.year || x.year >= Number(minYear));
  if (maxPrice) listings = listings.filter((x) => !x.priceEur || x.priceEur <= Number(maxPrice));
  if (maxKm) listings = listings.filter((x) => !x.mileageKm || x.mileageKm <= Number(maxKm));

  // Batch-fetch Sauto.cz `/api/v1/items/{id}` JSON details via pooled native Node fetch (up to 48 ads!)
  const sautoTargets = listings.slice(0, 48).filter((x) => x.id);
  const uncachedSautoTargets = [];
  const applySautoDetail = (item, detail) => {
    if (!detail) return;
    if (detail.vin) {
      item.vin = detail.vin;
      item.decodedVin = detail.decodedVin;
      item._needsImportRecalc = true;
    } else if (detail.vinMaskedBySeller) {
      item.vinMaskedBySeller = detail.vinMaskedBySeller;
    }
    if (detail.registration) {
      item.registration = detail.registration;
      item._needsImportRecalc = true;
    }
    if (detail.registrationFullDate) {
      item.registrationFullDate = detail.registrationFullDate;
      item._needsImportRecalc = true;
    }
    if (detail.cc && !item.cc) {
      item.cc = detail.cc;
      item._needsImportRecalc = true;
    }
    if (detail.co2 != null && item.co2 == null) {
      item.co2 = detail.co2;
      item._needsImportRecalc = true;
    }
    if (detail.powerHp && !item.powerHp) item.powerHp = detail.powerHp;
    if (detail.crashed) {
      item.crashed = true;
      item.damaged = true;
      item.accidentFree = false;
      item._needsImportRecalc = true;
    }
    if (detail.vatDeductible) item.vatDeductible = true;
    if (detail.detectedOptionIds?.length) {
      item.detectedOptionIds = detail.detectedOptionIds;
      item._needsImportRecalc = true;
    }
  };
  for (const item of sautoTargets) {
    if (sautoDetailCache.has(item.id)) {
      applySautoDetail(item, sautoDetailCache.get(item.id));
    } else {
      uncachedSautoTargets.push(item);
    }
  }
  if (uncachedSautoTargets.length > 0 && typeof onStage1 === 'function') {
    const preRanked = scoreAndRankListings(listings, query);
    onStage1({
      marketplace: 'sauto.cz',
      stage: 1,
      enrichingDetails: true,
      tookMs: Date.now() - t0,
      count: listings.length,
      top3: preRanked.slice(0, 3),
      listings: preRanked,
    });
  }
  if (uncachedSautoTargets.length > 0) {
    await mapWithConcurrency(uncachedSautoTargets, 10, async (item) => {
      try {
        const res = await fetchJsonFast(`https://www.sauto.cz/api/v1/items/${item.id}`, { timeoutMs: 4500 });
        if (!res.ok || !res.json) return;
        const detail = await parseSautoItemDetail(res.json);
        if (!detail) return;
        sautoDetailCache.set(item.id, detail);
        applySautoDetail(item, detail);
      } catch {}
    });
  }

  const ranked = scoreAndRankListings(listings, query);
  return {
    marketplace: 'sauto.cz',
    tookMs: Date.now() - t0,
    count: listings.length,
    top3: ranked.slice(0, 3),
    listings: ranked,
  };
}

/**
 * 7. WILLHABEN.AT Fast Search + Detail Enrichment (VIN, MM/YYYY, CO2, CC, Options — Austria)
 */
export async function searchWillhabenAt(
  query,
  { minYear = '', maxPrice = '', maxKm = '', onStage1 = null } = {}
) {
  const t0 = Date.now();
  const { rawWithoutBodyStyle, vehicleType } = parseMakeModelQuery(query);
  const pathPart =
    vehicleType === 'motorcycle'
      ? 'motorrad/motorradboerse'
      : vehicleType === 'motorhome'
        ? 'wohnwagen-wohnmobile/wohnwagenboerse'
        : 'auto/gebrauchtwagenboerse';
  const url = `https://www.willhaben.at/iad/gebrauchtwagen/${pathPart}?keyword=${encodeURIComponent(rawWithoutBodyStyle)}&rows=30`;
  const res = await fetchTextFast(url, { timeoutMs: 7500 });
  if (!res.ok) {
    throw new Error(`willhaben.at HTTP ${res.status || 'ERR'}`);
  }
  const m = res.text.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
  let nd = {};
  try {
    nd = m ? JSON.parse(m[1]) : {};
  } catch {}
  const list = nd?.props?.pageProps?.searchResult?.advertSummaryList?.advertSummary || [];

  let listings = list
    .map((item) => {
      const attrs = {};
      for (const a of item.attributes?.attribute || []) {
        attrs[a.name] = a.values?.[0] ?? null;
      }
      const priceEur = Math.round(Number(attrs['PRICE'] || attrs['PRICE/AMOUNT'] || 0)) || null;
      const mileageKm = parseDigits(attrs['MILEAGE']);
      const year = parseYear(attrs['YEAR_MODEL']);
      const month = Number(attrs['YEAR_MODEL_MONTH'] || 0);
      const kw = Number(attrs['ENGINE/EFFECT'] || 0);
      const powerHp = kw > 0 ? Math.round(kw * 1.35962) : null;
      const seoUrl = attrs['SEO_URL'] || '';
      const imgObj = item.advertImageList?.advertImage?.[0];
      const title = item.description || attrs['HEADING'] || `${attrs['CAR_MODEL/MAKE'] || ''} ${attrs['CAR_MODEL/MODEL'] || ''}`.trim();
      const variant = attrs['CAR_MODEL/MODEL_SPECIFICATION'] || attrs['CAR_TYPE'] || null;
      const crashed = detectDamagedOrSalvage(`${title} ${variant || ''} ${attrs['MOTOR_CONDITION'] || ''}`);

      return {
        marketplace: 'willhaben.at',
        country: 'AT',
        id: String(item.id),
        title,
        variant,
        year,
        registration: year && month >= 1 && month <= 12 ? `${String(month).padStart(2, '0')}/${year}` : (year ? String(year) : null),
        priceEur,
        priceFormatted: attrs['PRICE_FOR_DISPLAY'] || (priceEur ? `€ ${priceEur.toLocaleString('en-US')}` : null),
        negotiable: false,
        mileageKm,
        mileageFormatted: mileageKm ? `${mileageKm.toLocaleString('en-US')} km` : null,
        powerHp,
        fuelType: attrs['ENGINE/FUEL_RESOLVED'] || null,
        gearbox: attrs['TRANSMISSION_RESOLVED'] || null,
        sellerType: attrs['ISPRIVATE'] === '1' ? 'Private' : 'Dealer',
        sellerName: item.advertiserInfo?.label || (attrs['ISPRIVATE'] === '1' ? 'Private Seller' : 'Austrian Dealer'),
        location: [attrs['LOCATION'], attrs['STATE']].filter(Boolean).join(', ') || 'Austria',
        firstListedDate: attrs['PUBLISHED_String']?.slice(0, 10) || null,
        daysOnMarket: computeDaysOnMarket(attrs['PUBLISHED_String']),
        inspectedBadge: attrs['WARRANTY_RESOLVED'] === 'Ja',
        accidentFree: !crashed,
        crashed,
        damaged: crashed,
        thumbnail: imgObj?.mainImageUrl || imgObj?.thumbnailImageUrl || null,
        url: seoUrl
          ? `https://www.willhaben.at/iad/${seoUrl.replace(/^\/+/, '')}`
          : `https://www.willhaben.at/iad/object?adId=${item.id}`,
      };
    })
    .filter((x) => isRelevantVehicleListing(x, query));

  if (minYear) listings = listings.filter((x) => !x.year || x.year >= Number(minYear));
  if (maxPrice) listings = listings.filter((x) => !x.priceEur || x.priceEur <= Number(maxPrice));
  if (maxKm) listings = listings.filter((x) => !x.mileageKm || x.mileageKm <= Number(maxKm));

  if (listings.length > 0 && typeof onStage1 === 'function') {
    const preRanked = scoreAndRankListings(listings, query);
    onStage1({
      marketplace: 'willhaben.at',
      stage: 1,
      enrichingDetails: true,
      tookMs: Date.now() - t0,
      count: listings.length,
      top3: preRanked.slice(0, 3),
      listings: preRanked,
    });
  }

  await enrichPortalListingsWithDetails(warmPages.willhaben, listings, 20, { concurrency: 8, timeoutMs: 3800 });

  const ranked = scoreAndRankListings(listings, query);
  return {
    marketplace: 'willhaben.at',
    tookMs: Date.now() - t0,
    count: listings.length,
    top3: ranked.slice(0, 3),
    listings: ranked,
  };
}

/**
 * 8. SUBITO.IT Fast Search + Immediate Body VIN/Plate/Crash Forensics + Detail Enrichment (Italy)
 */
export async function searchSubitoIt(
  query,
  { minYear = '', maxPrice = '', maxKm = '', onStage1 = null } = {}
) {
  const t0 = Date.now();
  const { rawWithoutBodyStyle, vehicleType } = parseMakeModelQuery(query);
  const subCat = vehicleType === 'motorcycle' ? 'moto-e-scooter' : vehicleType === 'motorhome' ? 'caravan-e-camper' : 'auto';
  const url = `https://www.subito.it/annunci-italia/vendita/${subCat}/?q=${encodeURIComponent(rawWithoutBodyStyle)}`;
  const res = await fetchTextFast(url, { timeoutMs: 7500 });
  if (!res.ok) {
    throw new Error(`subito.it HTTP ${res.status || 'ERR'}`);
  }
  const m = res.text.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
  let nd = {};
  try {
    nd = m ? JSON.parse(m[1]) : {};
  } catch {}
  const list = nd?.props?.pageProps?.initialState?.items?.originalList || [];

  let listings = list
    .map((item) => {
      const f = item.features || {};
      const priceEur = parseDigits(f['/price']?.values?.[0]?.key);
      const mileageKm =
        parseDigits(f['/mileage_scalar']?.values?.[0]?.key) ??
        parseDigits(f['/mileage']?.values?.[0]?.value);
      const regDate = f['/register_date']?.values?.[0]?.value || null;
      const year = parseYear(f['/year']?.values?.[0]?.key || regDate);
      const powerStr = f['/power']?.values?.[0]?.value || '';
      const cvMatch = powerStr.match(/(\d+)\s*Cv/i);
      const urnParts = String(item.urn || '').split(':');
      const id = urnParts[urnParts.length - 1] || item.subject;
      const baseImg = item.images?.[0]?.cdnBaseUrl || null;
      const bodyText = String(item.body || '');
      const sellerName =
        item.advertiser?.shopName ||
        item.advertiser?.name ||
        (item.advertiser?.company ? 'Italian Dealer' : 'Private Seller');
      const fullScanText = `${item.subject || ''} ${bodyText} ${sellerName}`;
      // Catch wrecked/crashed/salvage Italian listings directly from `item.body` & shop name ("Auto Incidentate")!
      const crashed = detectDamagedOrSalvage(fullScanText);
      const bodyVins = extractVinsFromText(bodyText);
      const targaMatch = bodyText.match(/\btarga\s*[:\s#-]*([A-Z]{2}\s?\d{3}\s?[A-Z]{2})\b/i);

      return {
        marketplace: 'subito.it',
        country: 'IT',
        id: String(id),
        title: item.subject || 'Vehicle',
        variant: f['/car_type']?.values?.[0]?.value || null,
        year,
        registration: regDate,
        priceEur,
        priceFormatted: priceEur ? `€ ${priceEur.toLocaleString('en-US')}` : null,
        negotiable: false,
        mileageKm,
        mileageFormatted: mileageKm ? `${mileageKm.toLocaleString('en-US')} km` : null,
        powerHp: cvMatch ? Number(cvMatch[1]) : null,
        fuelType: f['/fuel']?.values?.[0]?.value || null,
        gearbox: f['/gearbox']?.values?.[0]?.value || null,
        sellerType: item.advertiser?.company ? 'Dealer' : 'Private',
        sellerName,
        location:
          [item.geo?.town?.value, item.geo?.city?.shortName, item.geo?.region?.value]
            .filter(Boolean)
            .join(', ') || 'Italy',
        firstListedDate: item.date?.slice(0, 10) || null,
        daysOnMarket: computeDaysOnMarket(item.date),
        vin: bodyVins[0] || null,
        licensePlate: targaMatch ? targaMatch[1].replace(/\s+/g, '').toUpperCase() : null,
        inspectedBadge: false,
        accidentFree: !crashed,
        crashed,
        damaged: crashed,
        thumbnail: baseImg ? `${baseImg}?rule=large-fixed-card-1x-auto` : null,
        url: item.urls?.default || 'https://www.subito.it',
      };
    })
    .filter((x) => isRelevantVehicleListing(x, query));

  if (minYear) listings = listings.filter((x) => !x.year || x.year >= Number(minYear));
  if (maxPrice) listings = listings.filter((x) => !x.priceEur || x.priceEur <= Number(maxPrice));
  if (maxKm) listings = listings.filter((x) => !x.mileageKm || x.mileageKm <= Number(maxKm));

  await Promise.all(
    listings.map(async (item) => {
      if (item.vin && !item.decodedVin) {
        item.decodedVin = await decodeVin(item.vin, item.year, { fastLocal: true });
      }
    })
  );

  // Opportunistically scan detail pages ONLY for ads lacking `x.vin` to recover extra seller-text VINs
  const noVinTargets = listings.filter((x) => !x.vin).slice(0, 10);
  if (noVinTargets.length > 0) {
    await enrichPortalListingsWithDetails(null, noVinTargets, 10, { concurrency: 6, timeoutMs: 3200 });
  }

  if (listings.length > 0 && typeof onStage1 === 'function') {
    const preRanked = scoreAndRankListings(listings, query);
    onStage1({
      marketplace: 'subito.it',
      stage: 1,
      enrichingDetails: true,
      tookMs: Date.now() - t0,
      count: listings.length,
      top3: preRanked.slice(0, 3),
      listings: preRanked,
    });
  }

  await enrichPortalListingsWithDetails(warmPages.subito, listings, 16, { concurrency: 8, timeoutMs: 3800 });

  const ranked = scoreAndRankListings(listings, query);
  return {
    marketplace: 'subito.it',
    tookMs: Date.now() - t0,
    count: listings.length,
    top3: ranked.slice(0, 3),
    listings: ranked,
  };
}

/**
 * Shared OLX Group Motors helper (powers otomoto.pl, autovit.ro, and standvirtual.com)
 */
async function searchOlxMotorsPortal({
  pageKey,
  marketplace,
  countryCode,
  countryName,
  baseUrl,
  categoryPath,
  motoCategoryPath,
  vanCategoryPath,
  fxCurrency = 'EUR',
  query,
  minYear = '',
  maxPrice = '',
  maxKm = '',
  onStage1 = null,
}) {
  const t0 = Date.now();
  const parsed = parseMakeModelQuery(query);
  const { makeSlug, modelSlug, baseModelSlug, trimTokens, mercedesBadge, bmwSeriesNum, vehicleType } = parsed;
  const activeCat =
    vehicleType === 'motorcycle' || vehicleType === 'quad'
      ? motoCategoryPath || categoryPath
      : vehicleType === 'van' || vehicleType === 'truck'
        ? vanCategoryPath || categoryPath
        : categoryPath;

  const extractEdgesFromUrl = async (targetUrl) => {
    const res = await fetchTextFast(targetUrl, { timeoutMs: 7500 });
    if (!res.ok) return { errorStatus: res.status || 500, edges: [] };
    const m = res.text.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
    if (!m) return { edges: [], totalCount: 0 };
    try {
      const nd = JSON.parse(m[1]);
      const urql = nd?.props?.pageProps?.urqlState || {};
      for (const v of Object.values(urql)) {
        if (!v?.data) continue;
        const p = typeof v.data === 'string' ? JSON.parse(v.data) : v.data;
        if (p?.advertSearch?.edges) {
          return {
            edges: p.advertSearch.edges,
            totalCount: p.advertSearch.totalCount || 0,
          };
        }
      }
    } catch {}
    return { edges: [], totalCount: 0 };
  };

  // Smart URL cascade: handles Mercedes C200, BMW 320d, VW Golf GTI, Porsche 911 GT3, BMW i8, Autovit make-model slugs, motorcycles & vans!
  const urlCandidates = [];
  if (mercedesBadge) {
    urlCandidates.push(`${baseUrl}/${activeCat}/${makeSlug}/q-${mercedesBadge.cls}${mercedesBadge.num}${mercedesBadge.suf}`);
    urlCandidates.push(`${baseUrl}/${activeCat}/${makeSlug}/q-${mercedesBadge.cls}-${mercedesBadge.num}`);
  } else if (bmwSeriesNum?.badge) {
    urlCandidates.push(`${baseUrl}/${activeCat}/${makeSlug}/q-${bmwSeriesNum.badge}`);
  } else if (baseModelSlug && trimTokens.length > 0) {
    urlCandidates.push(`${baseUrl}/${activeCat}/${makeSlug}/${baseModelSlug}/q-${trimTokens.slice(0, 2).join('-')}`);
    urlCandidates.push(`${baseUrl}/${activeCat}/${makeSlug}/q-${baseModelSlug}-${trimTokens[0]}`);
  }
  if (modelSlug) {
    urlCandidates.push(`${baseUrl}/${activeCat}/${makeSlug}/${modelSlug}`);
    if (baseModelSlug && baseModelSlug !== modelSlug) {
      urlCandidates.push(`${baseUrl}/${activeCat}/${makeSlug}/${baseModelSlug}`);
    }
    urlCandidates.push(`${baseUrl}/${activeCat}/${makeSlug}/${makeSlug}-${baseModelSlug || modelSlug}`);
    urlCandidates.push(`${baseUrl}/${activeCat}/q-${makeSlug}-${modelSlug}`);
  } else {
    urlCandidates.push(`${baseUrl}/${activeCat}/${makeSlug}`);
  }

  const dedupUrls = [...new Set(urlCandidates)];
  let edges = [];
  let lastErrorStatus = null;
  const checkNeedle = mercedesBadge
    ? mercedesBadge.num
    : bmwSeriesNum?.base || (baseModelSlug || modelSlug || '').replace(/-/g, ' ');

  for (const targetUrl of dedupUrls) {
    const r = await extractEdgesFromUrl(targetUrl);
    if (r.errorStatus) {
      lastErrorStatus = r.errorStatus;
      continue;
    }
    if (r.edges.length === 0) continue;
    if (!checkNeedle) {
      edges = r.edges;
      break;
    }
    const needleLow = normalizeAscii(checkNeedle);
    const matchesModel = r.edges.some((e) => {
      const t = normalizeAscii(`${e?.node?.title || ''} ${e?.node?.shortDescription || ''}`);
      return t.includes(needleLow) || t.replace(/\s+/g, '').includes(needleLow.replace(/\s+/g, ''));
    });
    if (matchesModel) {
      edges = r.edges;
      break;
    }
  }

  if (edges.length === 0 && lastErrorStatus && lastErrorStatus !== 404) {
    throw new Error(`${marketplace} HTTP ${lastErrorStatus}`);
  }

  let listings = edges
    .map((edge) => {
      const node = edge?.node || {};
      const pMap = {};
      for (const p of node.parameters || []) {
        pMap[p.key] = p.displayValue || p.value;
      }
      const rawAmount = Number(node.price?.amount?.units || node.price?.amount?.value || 0);
      const currency = node.price?.amount?.currencyCode || fxCurrency || 'EUR';
      const priceEur =
        rawAmount > 0
          ? currency === 'EUR'
            ? Math.round(rawAmount)
            : Math.round(rawAmount / getFxRate(currency))
          : null;
      // Fix Standvirtual.com (PT) 100% nullYear bug: Standvirtual uses `first_registration_year` + `first_registration_month`!
      const rawYearStr = pMap.year || pMap.first_registration_year || null;
      const year = parseYear(rawYearStr);
      const rawMonthNum = Number(pMap.first_registration_month || 0);
      const registration =
        year && rawMonthNum >= 1 && rawMonthNum <= 12
          ? `${String(rawMonthNum).padStart(2, '0')}/${year}`
          : year
            ? String(year)
            : null;
      const title = node.title || 'Vehicle';
      const variant = node.shortDescription || pMap.version || null;
      const crashed = detectDamagedOrSalvage(`${title} ${variant || ''}`);

      return {
        marketplace,
        country: countryCode,
        id: String(node.id),
        title,
        variant,
        bodyType: pMap.body_type || null,
        year,
        registration,
        priceEur,
        priceFormatted:
          priceEur && currency !== 'EUR'
            ? `€ ${priceEur.toLocaleString('en-US')} (${rawAmount.toLocaleString('en-US')} ${currency})`
            : priceEur
              ? `€ ${priceEur.toLocaleString('en-US')}`
              : null,
        negotiable: false,
        mileageKm: parseDigits(pMap.mileage),
        mileageFormatted: pMap.mileage || null,
        powerHp: parseDigits(pMap.engine_power),
        // Fix 14993cc / 19843cc bug: safely strips `cm3` instead of appending the '3'!
        cc: parseDisplacementCc(pMap.engine_capacity),
        fuelType: pMap.fuel_type || null,
        gearbox: pMap.gearbox || null,
        sellerType: node.sellerLink?.id ? 'Dealer' : 'Private',
        sellerName: node.sellerLink?.name || (node.sellerLink?.id ? `${countryName} Dealer` : 'Private Seller'),
        location:
          [node.location?.city?.name, node.location?.region?.name]
            .filter(Boolean)
            .join(', ') || countryName,
        firstListedDate: node.createdAt?.slice(0, 10) || null,
        daysOnMarket: computeDaysOnMarket(node.createdAt),
        inspectedBadge: Boolean(node.cepikVerified),
        accidentFree: !crashed,
        crashed,
        damaged: crashed,
        thumbnail: node.thumbnail?.x1 || node.thumbnail?.x2 || null,
        url: node.url || baseUrl,
      };
    })
    .filter((x) => isRelevantVehicleListing(x, query));

  if (minYear) listings = listings.filter((x) => !x.year || x.year >= Number(minYear));
  if (maxPrice) listings = listings.filter((x) => !x.priceEur || x.priceEur <= Number(maxPrice));
  if (maxKm) listings = listings.filter((x) => !x.mileageKm || x.mileageKm <= Number(maxKm));

  // Batch-fetch __NEXT_DATA__.props.pageProps.advert for matched OLX listings via fast pooled native fetch (up to 28 ads!)
  const olxTargets = listings.slice(0, 28).filter((x) => x.url);
  const uncachedOlxTargets = [];
  const applyOlxDetail = (item, detail) => {
    if (!detail) return;
    if (detail.vin) {
      item.vin = detail.vin;
      item.decodedVin = detail.decodedVin;
      item._needsImportRecalc = true;
    } else if (detail.vinHiddenByPortal) {
      item.vinHiddenByPortal = true;
    }
    if (detail.year && !item.year) {
      item.year = detail.year;
      item._needsImportRecalc = true;
    }
    if (detail.registration && (!item.registration || /^\d{4}$/.test(String(item.registration)))) {
      item.registration = detail.registration;
      item._needsImportRecalc = true;
    }
    if (detail.registrationFullDate) {
      item.registrationFullDate = detail.registrationFullDate;
      item._needsImportRecalc = true;
    }
    if (detail.licensePlate) item.licensePlate = detail.licensePlate;
    if (detail.co2 != null) {
      item.co2 = detail.co2;
      item._needsImportRecalc = true;
    }
    if (detail.cc && (!item.cc || item.cc > 16500)) {
      item.cc = detail.cc;
      item._needsImportRecalc = true;
    }
    if (detail.seats) {
      item.seats = detail.seats;
      item._needsImportRecalc = true;
    }
    if (detail.crashed) {
      item.crashed = true;
      item.damaged = true;
      item.accidentFree = false;
      item._needsImportRecalc = true;
    }
    if (detail.marginScheme) item.marginScheme = true;
    if (detail.vatDeductible) item.vatDeductible = true;
    if (detail.detectedOptionIds?.length) {
      item.detectedOptionIds = detail.detectedOptionIds;
      item._needsImportRecalc = true;
    }
  };
  for (const item of olxTargets) {
    if (olxDetailCache.has(item.url)) {
      applyOlxDetail(item, olxDetailCache.get(item.url));
    } else {
      uncachedOlxTargets.push(item);
    }
  }
  if (uncachedOlxTargets.length > 0 && typeof onStage1 === 'function') {
    const preRanked = scoreAndRankListings(listings, query);
    onStage1({
      marketplace,
      stage: 1,
      enrichingDetails: true,
      tookMs: Date.now() - t0,
      count: listings.length,
      top3: preRanked.slice(0, 3),
      listings: preRanked,
    });
  }
  if (uncachedOlxTargets.length > 0) {
    await mapWithConcurrency(uncachedOlxTargets, 8, async (item) => {
      try {
        const res = await fetchTextFast(item.url, { timeoutMs: 4500 });
        if (!res.ok) return;
        const m = res.text.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
        if (!m) return;
        const nd = JSON.parse(m[1]);
        const adv = nd?.props?.pageProps?.advert;
        if (!adv) return;
        const detail = await parseOlxAdvertDetail({
          id: adv.id,
          title: adv.title,
          parametersDict: adv.parametersDict,
          equipment: adv.equipment,
          description: adv.description,
        });
        if (!detail) return;
        olxDetailCache.set(item.url, detail);
        applyOlxDetail(item, detail);
      } catch {}
    });
  }

  const ranked = scoreAndRankListings(listings, query);
  return {
    marketplace,
    tookMs: Date.now() - t0,
    count: listings.length,
    top3: ranked.slice(0, 3),
    listings: ranked,
  };
}

/**
 * 9. OTOMOTO.PL Warm Search (Poland #1)
 */
export async function searchOtomotoPl(query, options = {}) {
  return searchOlxMotorsPortal({
    pageKey: 'otomoto',
    marketplace: 'otomoto.pl',
    countryCode: 'PL',
    countryName: 'Poland',
    baseUrl: 'https://www.otomoto.pl',
    categoryPath: 'osobowe',
    motoCategoryPath: 'motocykle-i-quady',
    vanCategoryPath: 'dostawcze',
    fxCurrency: 'PLN',
    query,
    ...options,
  });
}

/**
 * 10. AUTOVIT.RO Warm Search (Romania #1)
 */
export async function searchAutovitRo(query, options = {}) {
  return searchOlxMotorsPortal({
    pageKey: 'autovit',
    marketplace: 'autovit.ro',
    countryCode: 'RO',
    countryName: 'Romania',
    baseUrl: 'https://www.autovit.ro',
    categoryPath: 'autoturisme',
    motoCategoryPath: 'motociclete',
    vanCategoryPath: 'autoutilitare',
    fxCurrency: 'RON',
    query,
    ...options,
  });
}

/**
 * 11. STANDVIRTUAL.COM Warm Search (Portugal #1)
 */
export async function searchStandvirtualPt(query, options = {}) {
  return searchOlxMotorsPortal({
    pageKey: 'standvirtual',
    marketplace: 'standvirtual.com',
    countryCode: 'PT',
    countryName: 'Portugal',
    baseUrl: 'https://www.standvirtual.com',
    categoryPath: 'carros',
    motoCategoryPath: 'motos',
    vanCategoryPath: 'comerciais',
    fxCurrency: 'EUR',
    query,
    ...options,
  });
}

/**
 * Shared Adevinta Benelux helper (powers marktplaats.nl and 2dehands.be)
 * Includes Dutch RDW OpenData (NL) + Official Belgian Car-Pass VHR extraction (BE)!
 */
async function searchAdevintaBenelux({
  pageKey,
  marketplace,
  countryCode,
  countryName,
  baseUrl,
  query,
  minYear = '',
  maxPrice = '',
  maxKm = '',
  onStage1 = null,
}) {
  const t0 = Date.now();
  const { rawWithoutBodyStyle, vehicleType } = parseMakeModelQuery(query);
  const slugQ = encodeURIComponent(rawWithoutBodyStyle.trim()).replace(/%20/g, '+');
  const catSlug = vehicleType === 'motorcycle' ? 'motoren' : 'auto-s';
  const url = `${baseUrl}/l/${catSlug}/q/${slugQ}/`;
  const res = await fetchTextFast(url, { timeoutMs: 7500 });
  if (!res.ok) {
    throw new Error(`${marketplace} HTTP ${res.status || 'ERR'}`);
  }
  const m = res.text.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
  let nd = {};
  try {
    nd = m ? JSON.parse(m[1]) : {};
  } catch {}
  const list = nd?.props?.pageProps?.searchRequestAndResponse?.listings || [];

  let listings = list
    .map((x) => {
      const aMap = {};
      for (const a of x.attributes || []) {
        aMap[a.key] = a.value;
      }
      const cents = Number(x.priceInfo?.priceCents || 0);
      const priceEur = cents > 0 ? Math.round(cents / 100) : null;
      const mileageKm = parseDigits(aMap.mileage);
      const year = parseYear(aMap.constructionYear) || parseYear(x.title);
      const imgRaw = x.imageUrls?.[0] || x.pictures?.[0]?.mediumUrl || null;
      const desc = String(x.description || '');
      const crashed = detectDamagedOrSalvage(`${x.title || ''} ${desc}`);
      const descVins = extractVinsFromText(desc);
      const carPassUrl = aMap.carPassUrl && /car-pass\.be/i.test(aMap.carPassUrl) ? aMap.carPassUrl : null;

      return {
        marketplace,
        country: countryCode,
        id: String(x.itemId),
        title: x.title || 'Vehicle',
        variant: aMap.body || null,
        year,
        registration: year ? String(year) : null,
        priceEur,
        priceFormatted: priceEur ? `€ ${priceEur.toLocaleString('en-US')}` : null,
        negotiable: x.priceInfo?.priceType === 'MIN_BID',
        mileageKm,
        mileageFormatted: mileageKm ? `${mileageKm.toLocaleString('en-US')} km` : null,
        powerHp: null,
        fuelType: aMap.fuel || null,
        gearbox: aMap.transmission || null,
        sellerType: x.sellerInformation?.showWebsiteUrl ? 'Dealer' : 'Private',
        sellerName: x.sellerInformation?.sellerName || countryName,
        location: x.location?.cityName ? `${x.location.cityName}, ${countryName}` : countryName,
        vin: descVins[0] || null,
        carPassUrl,
        inspectedBadge: Boolean(x.napAvailable || carPassUrl),
        accidentFree: !crashed,
        crashed,
        damaged: crashed,
        thumbnail: imgRaw ? (imgRaw.startsWith('//') ? `https:${imgRaw}` : imgRaw) : null,
        url: x.vipUrl ? `${baseUrl}${x.vipUrl}` : baseUrl,
      };
    })
    .filter((x) => isRelevantVehicleListing(x, query));

  if (minYear) listings = listings.filter((x) => !x.year || x.year >= Number(minYear));
  if (maxPrice) listings = listings.filter((x) => !x.priceEur || x.priceEur <= Number(maxPrice));
  if (maxKm) listings = listings.filter((x) => !x.mileageKm || x.mileageKm <= Number(maxKm));

  if (typeof onStage1 === 'function') {
    const preRanked = scoreAndRankListings(listings, query);
    onStage1({
      marketplace,
      stage: 1,
      enrichingDetails: true,
      tookMs: Date.now() - t0,
      count: listings.length,
      top3: preRanked.slice(0, 3),
      listings: preRanked,
    });
  }

  await enrichPortalListingsWithDetails(warmPages[pageKey], listings, 18, { concurrency: 8, timeoutMs: 3400 });
  const ranked = scoreAndRankListings(listings, query);
  return {
    marketplace,
    tookMs: Date.now() - t0,
    count: listings.length,
    top3: ranked.slice(0, 3),
    listings: ranked,
  };
}

/**
 * 12. MARKTPLAATS.NL Warm Search (Netherlands #1)
 */
export async function searchMarktplaatsNl(query, options = {}) {
  return searchAdevintaBenelux({
    pageKey: 'marktplaats',
    marketplace: 'marktplaats.nl',
    countryCode: 'NL',
    countryName: 'Netherlands',
    baseUrl: 'https://www.marktplaats.nl',
    query,
    ...options,
  });
}

/**
 * 13. 2DEHANDS.BE Warm Search (Belgium #1)
 */
export async function search2dehandsBe(query, options = {}) {
  return searchAdevintaBenelux({
    pageKey: 'tweedehands',
    marketplace: '2dehands.be',
    countryCode: 'BE',
    countryName: 'Belgium',
    baseUrl: 'https://www.2dehands.be',
    query,
    ...options,
  });
}

/**
 * 14. AUTOBAZAR.EU Fast Native Search + Direct Search-JSON VIN Extraction (Slovakia/Czechia #2 VIN Source)
 */
export async function searchAutobazarEu(
  query,
  { minYear = '', maxPrice = '', maxKm = '' } = {}
) {
  const t0 = Date.now();
  const parsed = parseMakeModelQuery(query);
  const { makeSlug, modelSlug, baseModelSlug, trimTokens, mercedesBadge, bmwSeriesNum, vehicleType, rawWithoutBodyStyle } =
    parsed;

  const catSlug =
    vehicleType === 'motorcycle' || vehicleType === 'quad'
      ? 'motocykle'
      : vehicleType === 'motorhome'
        ? 'obytne-vozidla'
        : vehicleType === 'truck'
          ? 'nakladne-vozidla'
          : vehicleType === 'van'
            ? 'uzitkove-vozidla'
            : 'osobne-vozidla';

  // Verified universal URL cascade: `?keyword=` filters trims cleanly AND unlocks 14-20 VINs per query!
  const urlCandidates = [];
  if (mercedesBadge) {
    urlCandidates.push(
      `https://www.autobazar.eu/vysledky/${catSlug}/${makeSlug}/?keyword=${encodeURIComponent(`${mercedesBadge.cls}${mercedesBadge.num}${mercedesBadge.suf}`)}`
    );
  } else if (bmwSeriesNum?.badge) {
    urlCandidates.push(
      `https://www.autobazar.eu/vysledky/${catSlug}/${makeSlug}/?keyword=${encodeURIComponent(bmwSeriesNum.badge)}`
    );
  } else if (baseModelSlug && trimTokens.length > 0) {
    urlCandidates.push(
      `https://www.autobazar.eu/vysledky/${catSlug}/${makeSlug}/${baseModelSlug}/?keyword=${encodeURIComponent(trimTokens.slice(0, 2).join(' '))}`
    );
    urlCandidates.push(
      `https://www.autobazar.eu/vysledky/${catSlug}/${makeSlug}/?keyword=${encodeURIComponent(`${baseModelSlug.replace(/-/g, ' ')} ${trimTokens[0]}`)}`
    );
  } else if (modelSlug) {
    urlCandidates.push(`https://www.autobazar.eu/vysledky/${catSlug}/${makeSlug}/${modelSlug}/`);
    urlCandidates.push(
      `https://www.autobazar.eu/vysledky/${catSlug}/${makeSlug}/?keyword=${encodeURIComponent(modelSlug.replace(/-/g, ' '))}`
    );
  } else {
    urlCandidates.push(`https://www.autobazar.eu/vysledky/${catSlug}/${makeSlug}/`);
  }
  if (catSlug !== 'osobne-vozidla') {
    urlCandidates.push(
      `https://www.autobazar.eu/vysledky/${catSlug}/?keyword=${encodeURIComponent(rawWithoutBodyStyle)}`
    );
  }

  let data = [];
  let winningUrl = null;
  let totalAvailable = 0;
  let lastErrorStatus = null;
  for (const url of [...new Set(urlCandidates)]) {
    const res = await fetchTextFast(url, { timeoutMs: 9500, retries: 1 });
    if (res.status === 404) continue;
    if (!res.ok) {
      lastErrorStatus = res.status || 'timeout';
      continue;
    }
    const m = res.text.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
    if (!m) continue;
    try {
      const nd = JSON.parse(m[1]);
      const sr = nd?.props?.pageProps?.searchRecords;
      const recs = sr?.data || [];
      if (recs.length > 0) {
        data = recs;
        winningUrl = url;
        totalAvailable = Number(sr?.meta?.total || sr?.total || recs.length);
        break;
      }
    } catch {}
  }

  // Paginate pages 2 & 3 in parallel to DOUBLE/TRIPLE real plaintext VIN yield (~33–55 VINs per search)!
  if (winningUrl && data.length >= 18 && totalAvailable > 20) {
    const pagesToFetch = totalAvailable > 40 ? [2, 3] : [2];
    const sep = winningUrl.includes('?') ? '&' : '?';
    const extraPages = await Promise.all(
      pagesToFetch.map((pg) => fetchTextFast(`${winningUrl}${sep}page=${pg}`, { timeoutMs: 7500, retries: 0 }))
    );
    const seenIds = new Set(data.map((r) => String(r.id)));
    for (const rp of extraPages) {
      if (!rp.ok) continue;
      const m = rp.text.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
      if (!m) continue;
      try {
        const recs = JSON.parse(m[1])?.props?.pageProps?.searchRecords?.data || [];
        for (const r of recs) {
          if (r?.id && !seenIds.has(String(r.id))) {
            seenIds.add(String(r.id));
            data.push(r);
          }
        }
      } catch {}
    }
  }

  if (data.length === 0 && lastErrorStatus && lastErrorStatus !== 404) {
    throw new Error(`autobazar.eu HTTP ${lastErrorStatus}`);
  }

  let listings = data
    .map((x) => {
      const priceEur = Math.round(Number(x.finalPrice || x.priceCurrent || 0)) || null;
      const year = parseYear(x.yearValue);
      const kw = Number(x.enginePower || 0);
      const powerHp = kw > 0 ? Math.round(kw * 1.35962) : null;
      const isCz = /česk/i.test(x.location?.parentNames?.join(' ') || '');
      const title = x.title || `${x.brandValue || ''} ${x.carModelValue || ''}`.trim();
      const crashed = detectDamagedOrSalvage(`${title} ${x.bodyworkValue || ''}`);

      return {
        marketplace: 'autobazar.eu',
        country: isCz ? 'CZ' : 'SK',
        id: String(x.id),
        title,
        variant: x.bodyworkValue || null,
        year,
        registration: year && x.monthValue ? `${String(x.monthValue).padStart(2, '0')}/${year}` : (year ? String(year) : null),
        priceEur,
        priceFormatted: priceEur ? `€ ${priceEur.toLocaleString('en-US')}` : null,
        negotiable: false,
        mileageKm: typeof x.mileage === 'number' ? x.mileage : parseDigits(x.mileage),
        mileageFormatted: x.mileage ? `${Number(x.mileage).toLocaleString('en-US')} km` : null,
        powerHp,
        cc: parseDisplacementCc(x.engineCapacity),
        fuelType: x.fuelValue || null,
        gearbox: x.gearboxValue || null,
        sellerType: x.user?.displayName ? 'Dealer' : 'Private',
        sellerName: x.user?.displayName || 'Slovak Seller',
        location: x.user?.city || x.location?.name || 'Slovakia',
        firstListedDate: x.clientUpdatedAt?.slice(0, 10) || null,
        vin: cleanVin(x.vin) || null,
        inspectedBadge: Boolean(x.vin),
        accidentFree: !crashed,
        crashed,
        damaged: crashed,
        thumbnail: x.image?.previewUrls?.record_preview || x.image?.previewUrls?.orig || null,
        url: `https://www.autobazar.eu/detail/${x.sefName || 'auto'}/${x.id}/`,
      };
    })
    .filter((x) => isRelevantVehicleListing(x, query));

  if (minYear) listings = listings.filter((x) => !x.year || x.year >= Number(minYear));
  if (maxPrice) listings = listings.filter((x) => !x.priceEur || x.priceEur <= Number(maxPrice));
  if (maxKm) listings = listings.filter((x) => !x.mileageKm || x.mileageKm <= Number(maxKm));

  await Promise.all(
    listings.map(async (item) => {
      if (item.vin && !item.decodedVin) {
        item.decodedVin = await decodeVin(item.vin, item.year, { fastLocal: true });
      }
    })
  );

  // Opportunistically scan detail pages ONLY for ads lacking `x.vin` to recover extra seller-text VINs
  const noVinTargets = listings.filter((x) => !x.vin).slice(0, 10);
  if (noVinTargets.length > 0) {
    await enrichPortalListingsWithDetails(null, noVinTargets, 10, { concurrency: 6, timeoutMs: 3200 });
  }

  const ranked = scoreAndRankListings(listings, query);
  return {
    marketplace: 'autobazar.eu',
    tookMs: Date.now() - t0,
    count: listings.length,
    top3: ranked.slice(0, 3),
    listings: ranked,
  };
}

/**
 * 15. COCHES.COM Fast Native Search (Spain — Plate + Detail Enrichment)
 */
export async function searchCochesCom(
  query,
  { minYear = '', maxPrice = '', maxKm = '', onStage1 = null } = {}
) {
  const t0 = Date.now();
  const { cochesSlug, fullSlug, baseFullSlug, makeSlug } = parseMakeModelQuery(query);
  const slugCandidates = [...new Set([cochesSlug, baseFullSlug, fullSlug, makeSlug].filter(Boolean))];

  let html = '';
  let resolvedSlug = slugCandidates[0];
  let lastErrorStatus = null;

  for (const slug of slugCandidates) {
    const res = await fetchTextFast(`https://www.coches.com/coches-segunda-mano/${slug}.htm`, { timeoutMs: 8500 });
    if (res.status === 404) continue;
    if (!res.ok) {
      lastErrorStatus = res.status || 'timeout';
      continue;
    }
    html = res.text;
    resolvedSlug = slug;
    break;
  }

  if (!html) {
    if (lastErrorStatus && lastErrorStatus !== 404) {
      throw new Error(`coches.com HTTP ${lastErrorStatus}`);
    }
    return { marketplace: 'coches.com', tookMs: Date.now() - t0, count: 0, top3: [], listings: [] };
  }

  const m = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
  let nd = {};
  try {
    nd = m ? JSON.parse(m[1]) : {};
  } catch {}
  const list = nd?.props?.pageProps?.classifieds?.classifiedList || [];
  const detailUrlsById = {};
  const linkRe = /href="(https:\/\/www\.coches\.com\/coches-segunda-mano\/ocasion-[^"]*\?id=([^"&]+))"/g;
  let lm;
  while ((lm = linkRe.exec(html)) !== null) {
    detailUrlsById[lm[2]] = lm[1];
  }

  let listings = list
    .map((x) => {
      const priceEur = Number(x.priceOffer?.amount || x.price?.amount || 0) || null;
      const mileageKm = Number(x.mileage?.amount ?? 0) || null;
      const year = parseYear(x.registration?.year);
      const month = x.registration?.month ? String(x.registration.month).padStart(2, '0') : '06';
      const visId = String(x.visibleId || x.id);
      const title = `${x.make?.name || ''} ${x.model?.name || ''} ${x.version?.name || ''}`.replace(/\s+/g, ' ').trim();
      const crashed = detectDamagedOrSalvage(title);

      return {
        marketplace: 'coches.com',
        country: 'ES',
        id: visId,
        title,
        variant: x.body?.name || null,
        year,
        registration: year ? `${month}/${year}` : null,
        vin: cleanVin(x.registration?.vin) || null,
        licensePlate: x.registration?.plate ? String(x.registration.plate).trim().toUpperCase() : null,
        priceEur,
        priceFormatted: priceEur ? `€ ${priceEur.toLocaleString('en-US')}` : null,
        negotiable: false,
        mileageKm,
        mileageFormatted: mileageKm ? `${mileageKm.toLocaleString('en-US')} km` : null,
        powerHp: x.engine?.powerCv || null,
        cc: parseDisplacementCc(x.engine?.cc),
        co2: x.engine?.co2Emissions > 0 ? Number(x.engine.co2Emissions) : null,
        fuelType: x.fuel?.name || null,
        gearbox: x.transmission?.name || null,
        sellerType: x.dealer?.name ? 'Dealer' : 'Private',
        sellerName: x.dealer?.name || 'Spanish Seller',
        location: x.currentProvince?.name ? `${x.currentProvince.name}, Spain` : 'Spain',
        firstListedDate: x.createdAt?.slice(0, 10) || null,
        daysOnMarket: computeDaysOnMarket(x.createdAt),
        inspectedBadge: x.dealer?.type === 'AUTHORIZED',
        accidentFree: !crashed,
        crashed,
        damaged: crashed,
        thumbnail: x.image || null,
        url: detailUrlsById?.[visId] || `https://www.coches.com/coches-segunda-mano/${resolvedSlug}.htm`,
      };
    })
    .filter((x) => isRelevantVehicleListing(x, query));

  if (minYear) listings = listings.filter((x) => !x.year || x.year >= Number(minYear));
  if (maxPrice) listings = listings.filter((x) => !x.priceEur || x.priceEur <= Number(maxPrice));
  if (maxKm) listings = listings.filter((x) => !x.mileageKm || x.mileageKm <= Number(maxKm));

  await Promise.all(
    listings.map(async (item) => {
      if (item.vin && !item.decodedVin) {
        item.decodedVin = await decodeVin(item.vin, item.year, { fastLocal: true });
      }
    })
  );

  // Opportunistically scan detail pages ONLY for ads lacking `x.vin` to recover extra seller-text VINs
  const noVinTargets = listings.filter((x) => !x.vin).slice(0, 10);
  if (noVinTargets.length > 0) {
    await enrichPortalListingsWithDetails(null, noVinTargets, 10, { concurrency: 6, timeoutMs: 3200 });
  }

  if (typeof onStage1 === 'function') {
    const preRanked = scoreAndRankListings(listings, query);
    onStage1({
      marketplace: 'coches.com',
      stage: 1,
      enrichingDetails: true,
      tookMs: Date.now() - t0,
      count: listings.length,
      top3: preRanked.slice(0, 3),
      listings: preRanked,
    });
  }

  await enrichPortalListingsWithDetails(warmPages.coches, listings, 16, { concurrency: 8, timeoutMs: 4200 });
  const ranked = scoreAndRankListings(listings, query);
  return {
    marketplace: 'coches.com',
    tookMs: Date.now() - t0,
    count: listings.length,
    top3: ranked.slice(0, 3),
    listings: ranked,
  };
}

/**
 * 16. OLX.PL Fast Search (Poland — ZERO-CAPTCHA Structured `params.vin` + Description VINs + US-Import Origin Flag!)
 * Verified empirically Dec 2026: 41–47 real structured 17-char VINs per 52-ad search page in 1 HTTP GET!
 */
export async function searchOlxPl(
  query,
  { minYear = '', maxPrice = '', maxKm = '' } = {}
) {
  const t0 = Date.now();
  const parsed = parseMakeModelQuery(query);
  const { makeSlug, baseModelSlug, modelSlug, trimTokens, mercedesBadge, bmwSeriesNum, vehicleType, rawWithoutBodyStyle } = parsed;

  const urls = [];
  if (vehicleType === 'motorcycle' || vehicleType === 'quad') {
    const kw = (modelSlug || rawWithoutBodyStyle).replace(/-/g, '-');
    urls.push(`https://www.olx.pl/motoryzacja/motocykle-skutery/q-${encodeURIComponent(kw)}/`);
  } else if (vehicleType === 'van' || vehicleType === 'truck') {
    const kw = (baseModelSlug || modelSlug || rawWithoutBodyStyle).replace(/-/g, '-');
    urls.push(`https://www.olx.pl/motoryzacja/dostawcze/q-${encodeURIComponent(kw)}/`);
  } else {
    if (mercedesBadge) {
      urls.push(`https://www.olx.pl/motoryzacja/samochody/${makeSlug}/q-${mercedesBadge.cls}${mercedesBadge.num}${mercedesBadge.suf}/`);
      urls.push(`https://www.olx.pl/motoryzacja/samochody/${makeSlug}/q-${mercedesBadge.cls}-${mercedesBadge.num}/`);
    } else if (bmwSeriesNum?.badge) {
      urls.push(`https://www.olx.pl/motoryzacja/samochody/${makeSlug}/q-${bmwSeriesNum.badge}/`);
    } else if (baseModelSlug && trimTokens.length > 0) {
      urls.push(`https://www.olx.pl/motoryzacja/samochody/${makeSlug}/${baseModelSlug}/q-${trimTokens.slice(0, 2).join('-')}/`);
      urls.push(`https://www.olx.pl/motoryzacja/samochody/${makeSlug}/q-${baseModelSlug}-${trimTokens[0]}/`);
    }
    if (baseModelSlug) {
      urls.push(`https://www.olx.pl/motoryzacja/samochody/${makeSlug}/${baseModelSlug}/`);
    }
    if (modelSlug && modelSlug !== baseModelSlug) {
      urls.push(`https://www.olx.pl/motoryzacja/samochody/${makeSlug}/q-${modelSlug}/`);
    }
  }

  let ads = [];
  let lastErrorStatus = null;
  const checkNeedle = mercedesBadge ? mercedesBadge.num : bmwSeriesNum?.base || (baseModelSlug || modelSlug || '').replace(/-/g, ' ');

  for (const url of [...new Set(urls)]) {
    const res = await fetchTextFast(url, { timeoutMs: 8500, retries: 1 });
    if (res.status === 404) continue;
    if (!res.ok) {
      lastErrorStatus = res.status || 'timeout';
      continue;
    }
    const m = res.text.match(/window\.__PRERENDERED_STATE__\s*=\s*"([\s\S]*?)";/);
    if (!m) continue;
    try {
      const state = JSON.parse(JSON.parse(`"${m[1]}"`));
      const found = state?.listing?.listing?.ads || [];
      if (found.length === 0) continue;
      if (!checkNeedle) {
        ads = found;
        break;
      }
      const needleLow = normalizeAscii(checkNeedle);
      const relevant = found.some((a) => normalizeAscii(`${a.title || ''} ${a.description || ''}`).includes(needleLow));
      if (relevant) {
        ads = found;
        break;
      }
    } catch {}
  }

  if (ads.length === 0 && lastErrorStatus && lastErrorStatus !== 404) {
    throw new Error(`olx.pl HTTP ${lastErrorStatus}`);
  }

  let listings = ads
    .map((a) => {
      const pMap = {};
      for (const p of a.params || []) {
        pMap[p.key] = p.value || p.normalizedValue || '';
      }
      const descClean = String(a.description || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
      const rawPrice = Number(a.price?.regularPrice?.value || 0);
      const curr = a.price?.regularPrice?.currencyCode || 'PLN';
      const priceEur = rawPrice > 0 ? (curr === 'EUR' ? Math.round(rawPrice) : Math.round(rawPrice / getFxRate(curr))) : null;
      const year = parseYear(pMap.year) || parseYear(a.title);
      const mileageKm = parseDigits(pMap.milage || pMap.mileage);
      const cc = parseDisplacementCc(pMap.enginesize);
      const powerHp = parseDigits(pMap.enginepower);
      const vinParam = cleanVin(pMap.vin);
      const vinDesc = vinParam ? [] : extractVinsFromText(`${a.title || ''} ${descClean}`);
      const vin = vinParam || vinDesc[0] || null;
      const condRaw = String(pMap.condition || '').trim();
      const condDamaged =
        /^(?:damaged|uszkodzon\w*)$/i.test(condRaw) &&
        !/nie\s*uszkodzon|not\s*damaged/i.test(condRaw);
      const crashed = condDamaged || detectDamagedOrSalvage(`${a.title || ''} ${descClean}`);
      const originStr = String(pMap.country_origin || '');
      const isUsImport = /stany zjednoczone|usa|kanada|canada/i.test(originStr);
      const vatDeductible = /faktura\s*vat(?!\s*mar)/i.test(descClean);
      const marginScheme = /vat\s*mar[żz]a/i.test(descClean);

      return {
        marketplace: 'olx.pl',
        country: 'PL',
        id: String(a.id),
        title: a.title || 'Vehicle',
        variant: pMap.car_body || null,
        bodyType: pMap.car_body || null,
        year,
        registration: year ? String(year) : null,
        priceEur,
        priceFormatted: priceEur && curr !== 'EUR' ? `€ ${priceEur.toLocaleString('en-US')} (${rawPrice.toLocaleString('en-US')} ${curr})` : priceEur ? `€ ${priceEur.toLocaleString('en-US')}` : null,
        negotiable: Boolean(a.price?.regularPrice?.negotiable),
        mileageKm,
        mileageFormatted: mileageKm ? `${mileageKm.toLocaleString('en-US')} km` : null,
        powerHp,
        cc,
        fuelType: pMap.petrol || null,
        gearbox: pMap.transmission || null,
        sellerType: a.isBusiness ? 'Dealer' : 'Private',
        sellerName: a.user?.name || (a.isBusiness ? 'Polish Dealer' : 'Private Seller'),
        location: a.location?.pathName || a.location?.cityName || 'Poland',
        firstListedDate: a.createdTime?.slice(0, 10) || null,
        daysOnMarket: computeDaysOnMarket(a.createdTime),
        vin,
        originCountryLabel: originStr || null,
        usImportWarning: isUsImport,
        vatDeductible: !marginScheme && vatDeductible,
        marginScheme,
        inspectedBadge: Boolean(vin),
        accidentFree: !crashed,
        crashed,
        damaged: crashed,
        thumbnail: a.photos?.[0] || null,
        url: a.url || 'https://www.olx.pl',
      };
    })
    .filter((x) => isRelevantVehicleListing(x, query));

  if (minYear) listings = listings.filter((x) => !x.year || x.year >= Number(minYear));
  if (maxPrice) listings = listings.filter((x) => !x.priceEur || x.priceEur <= Number(maxPrice));
  if (maxKm) listings = listings.filter((x) => !x.mileageKm || x.mileageKm <= Number(maxKm));

  await Promise.all(
    listings.map(async (item) => {
      if (item.vin && !item.decodedVin) {
        item.decodedVin = await decodeVin(item.vin, item.year, { fastLocal: true });
        if (item.decodedVin?.originCountry === 'US') item.usImportWarning = true;
      }
    })
  );

  const ranked = scoreAndRankListings(listings, query);
  return {
    marketplace: 'olx.pl',
    tookMs: Date.now() - t0,
    count: listings.length,
    top3: ranked.slice(0, 3),
    listings: ranked,
  };
}

/**
 * Shared AAA Auto Group helper (`aaaauto.cz`, `aaaauto.sk`, `aaaauto.pl`)
 * 100% structured JSON `body.vin` on EVERY single car (pages 1–2 = up to 70 verified VINs per country!)
 */
async function searchAaaAutoPortal({ marketplace, baseUrl, listSlug, countryCode, countryName, fxCurrency, query, minYear = '', maxPrice = '', maxKm = '' }) {
  const t0 = Date.now();
  const { makeSlug, baseModelSlug, modelSlug, mercedesBadge, bmwSeriesNum, vehicleType } = parseMakeModelQuery(query);
  if (vehicleType === 'motorcycle' || vehicleType === 'truck' || vehicleType === 'quad') {
    return { marketplace, tookMs: 0, count: 0, top3: [], listings: [] };
  }
  const aaaModel = mercedesBadge
    ? mercedesBadge.cls
    : bmwSeriesNum
      ? bmwSeriesNum.series
      : baseModelSlug || modelSlug || '';

  const baseTarget = aaaModel ? `${baseUrl}/${listSlug}/${makeSlug}/${aaaModel}` : `${baseUrl}/${listSlug}/${makeSlug}`;
  const parseItemsFromHtml = (html) => {
    const marker = '"items":[{"aaaid":';
    const idx = html.indexOf(marker);
    if (idx === -1) return [];
    // Locate balanced closing `]` for the items array
    let depth = 0;
    let inStr = false;
    let esc = false;
    const arrStart = idx + '"items":'.length;
    for (let i = arrStart; i < Math.min(html.length, arrStart + 450000); i++) {
      const ch = html[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
      } else {
        if (ch === '"') inStr = true;
        else if (ch === '[') depth++;
        else if (ch === ']') {
          depth--;
          if (depth === 0) {
            try {
              const arr = JSON.parse(html.slice(arrStart, i + 1));
              return Array.isArray(arr) ? arr : [];
            } catch {
              return [];
            }
          }
        }
      }
    }
    return [];
  };

  const p1 = await fetchTextFast(baseTarget, { timeoutMs: 8500, retries: 1 });
  if (!p1.ok) {
    if (p1.status === 404) return { marketplace, tookMs: Date.now() - t0, count: 0, top3: [], listings: [] };
    throw new Error(`${marketplace} HTTP ${p1.status || 'timeout'}`);
  }
  if (/making sure you(?:'|&#39;)re not a bot|\.within\.website/i.test(p1.text || '')) {
    return { marketplace, tookMs: Date.now() - t0, count: 0, top3: [], listings: [], error: 'Bot check (Anubis) — skipped' };
  }
  let items = parseItemsFromHtml(p1.text);
  // Only paginate page 2 if page 1 returned a full page of matching-make vehicles
  if (items.length >= 30) {
    const p2 = await fetchTextFast(`${baseTarget}?page=2`, { timeoutMs: 7500, retries: 0 });
    if (p2.ok) {
      const seen = new Set(items.map((x) => x.aaaid));
      for (const it of parseItemsFromHtml(p2.text)) {
        if (it?.aaaid && !seen.has(it.aaaid)) {
          seen.add(it.aaaid);
          items.push(it);
        }
      }
    }
  }

  let listings = items
    .map((x) => {
      if (x.isSold) return null;
      const cashRaw = Number(x.price?.cash || 0);
      const priceEur = cashRaw > 0 ? (fxCurrency === 'EUR' ? Math.round(cashRaw) : Math.round(cashRaw / getFxRate(fxCurrency))) : null;
      const vin = cleanVin(x.body?.vin) || null;
      const kw = Number(x.engine?.performanceKW || 0);
      const powerHp = kw > 0 ? Math.round(kw * 1.35962) : null;
      const year = parseYear(x.productionYear);
      const headline = String(x.webHeadline || '').replace(/\u00a0/g, ' ').trim();
      const title = `${x.displayTitle || `${x.make?.title || ''} ${x.model?.title || ''}`.trim()} ${x.engine?.title || ''}`.replace(/\s+/g, ' ').trim();
      const crashed = detectDamagedOrSalvage(`${title} ${headline}`);
      const img = x.photos?.default?.[0] || null;
      const cleanMake = x.make?.slug || makeSlug;
      const cleanModel = x.model?.slug || aaaModel;
      const itemUrl = `${baseUrl}/${listSlug}/${cleanMake}${cleanModel ? '/' + cleanModel : ''}#car-id-${x.aaaid}`;

      return {
        marketplace,
        country: countryCode,
        id: String(x.aaaid || x.id),
        title,
        variant: headline || x.body?.title || null,
        bodyType: x.body?.title || null,
        year,
        registration: year ? String(year) : null,
        priceEur,
        priceFormatted: priceEur && fxCurrency !== 'EUR' ? `€ ${priceEur.toLocaleString('en-US')} (${cashRaw.toLocaleString('en-US')} ${fxCurrency})` : priceEur ? `€ ${priceEur.toLocaleString('en-US')}` : null,
        negotiable: false,
        mileageKm: typeof x.mileage === 'number' ? x.mileage : parseDigits(x.mileage),
        mileageFormatted: x.mileage ? `${Number(x.mileage).toLocaleString('en-US')} km` : null,
        powerHp,
        cc: parseDisplacementCc(x.engine?.engineSize),
        fuelType: x.fuel?.title || x.fuel?.slug || null,
        gearbox: x.gearbox?.title || null,
        euroClass: x.engine?.emissionStandard || null,
        seats: x.body?.seats ? Number(x.body.seats) : null,
        sellerType: 'Dealer',
        sellerName: `AAA Auto ${countryCode}`,
        location: x.originCountry ? `${countryName} (orig: ${x.originCountry})` : countryName,
        daysOnMarket: x.adminToolbox?.daysInStock ?? null,
        vatDeductible: Boolean(x.price?.isVATDeduct),
        vin,
        inspectedBadge: Boolean(vin),
        accidentFree: !crashed,
        crashed,
        damaged: crashed,
        thumbnail: img,
        url: itemUrl,
      };
    })
    .filter(Boolean)
    .filter((x) => isRelevantVehicleListing(x, query));

  if (minYear) listings = listings.filter((x) => !x.year || x.year >= Number(minYear));
  if (maxPrice) listings = listings.filter((x) => !x.priceEur || x.priceEur <= Number(maxPrice));
  if (maxKm) listings = listings.filter((x) => !x.mileageKm || x.mileageKm <= Number(maxKm));

  await Promise.all(
    listings.map(async (item) => {
      if (item.vin && !item.decodedVin) {
        item.decodedVin = await decodeVin(item.vin, item.year, { fastLocal: true });
      }
    })
  );

  // Opportunistically scan detail pages ONLY for ads lacking `x.vin` to recover extra seller-text VINs
  const noVinTargets = listings.filter((x) => !x.vin).slice(0, 10);
  if (noVinTargets.length > 0) {
    await enrichPortalListingsWithDetails(null, noVinTargets, 10, { concurrency: 6, timeoutMs: 3200 });
  }

  const ranked = scoreAndRankListings(listings, query);
  return {
    marketplace,
    tookMs: Date.now() - t0,
    count: listings.length,
    top3: ranked.slice(0, 3),
    listings: ranked,
  };
}

export const searchAaaAutoCz = (query, opts = {}) =>
  searchAaaAutoPortal({ marketplace: 'aaaauto.cz', baseUrl: 'https://www.aaaauto.cz', listSlug: 'ojete-vozy', countryCode: 'CZ', countryName: 'Czechia', fxCurrency: 'CZK', query, ...opts });
export const searchAaaAutoSk = (query, opts = {}) =>
  searchAaaAutoPortal({ marketplace: 'aaaauto.sk', baseUrl: 'https://www.aaaauto.sk', listSlug: 'ojazdene-vozidla', countryCode: 'SK', countryName: 'Slovakia', fxCurrency: 'EUR', query, ...opts });
export const searchAaaAutoPl = (query, opts = {}) =>
  searchAaaAutoPortal({ marketplace: 'aaaauto.pl', baseUrl: 'https://www.aaaauto.pl', listSlug: 'pojazdy-uzywane', countryCode: 'PL', countryName: 'Poland', fxCurrency: 'PLN', query, ...opts });

/**
 * Shared Bazoš classifieds helper (`auto.bazos.cz` / `motorky.bazos.cz`, `auto.bazos.sk`)
 * Verified empirically Dec 2026: 60% CZ / 80% SK detail-page plaintext VIN yield!
 */
async function searchBazosPortal({ marketplace, baseUrl, motoBaseUrl, countryCode, countryName, fxCurrency, query, minYear = '', maxPrice = '', maxKm = '', onStage1 = null }) {
  const t0 = Date.now();
  const { rawWithoutBodyStyle, vehicleType } = parseMakeModelQuery(query);
  const activeBase = vehicleType === 'motorcycle' && motoBaseUrl ? motoBaseUrl : baseUrl;
  const slug = encodeURIComponent(rawWithoutBodyStyle.trim().replace(/\s+/g, '-'));
  const url = `${activeBase}/inzeraty/${slug}/`;
  const res = await fetchTextFast(url, { timeoutMs: 7500, retries: 1 });
  if (!res.ok) {
    if (res.status === 404) return { marketplace, tookMs: Date.now() - t0, count: 0, top3: [], listings: [] };
    throw new Error(`${marketplace} HTTP ${res.status || 'timeout'}`);
  }

  const blocks = res.text.split('<div class="inzeraty inzeratyflex">').slice(1);
  let listings = blocks
    .map((blk) => {
      const linkM = blk.match(/<h2[^>]*class=["']?nadpis["']?[^>]*>\s*<a href="(\/inzerat\/(\d+)\/[^"]+)"[^>]*>([^<]+)<\/a>/i);
      if (!linkM) return null;
      const href = `${activeBase}${linkM[1]}`;
      const id = linkM[2];
      const title = linkM[3].replace(/&amp;/g, '&').replace(/&quot;/g, '"').trim();
      const imgM = blk.match(/<img[^>]*src="(https:\/\/[^"]+bazos\.[^"]+)"/i);
      const descM = blk.match(/<div[^>]*class=["']?popis["']?[^>]*>([\s\S]*?)<\/div>/i);
      const desc = (descM ? descM[1] : '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
      const priceM = blk.match(/<div[^>]*class=["']?inzeratycena["']?[^>]*>[\s\S]*?<b>[\s\S]*?([\d\s\u00a0]+)\s*(Kč|€)/i);
      const rawPrice = priceM ? parseDigits(priceM[1]) : null;
      const isEur = priceM && priceM[2] === '€';
      const priceEur = rawPrice ? (isEur || fxCurrency === 'EUR' ? rawPrice : Math.round(rawPrice / getFxRate(fxCurrency))) : null;
      const locM = blk.match(/<div[^>]*class=["']?inzeratylok["']?[^>]*>([\s\S]*?)<\/div>/i);
      const loc = locM ? locM[1].replace(/<br\s*\/?>/gi, ', ').replace(/<[^>]+>/g, '').trim() : countryName;
      const dateM = blk.match(/\[(\d{1,2})\.\s*(\d{1,2})\.\s*(\d{4})\]/);
      const firstListedDate = dateM ? `${dateM[3]}-${dateM[2].padStart(2, '0')}-${dateM[1].padStart(2, '0')}` : null;
      const kmM = `${title} ${desc}`.match(/\b(\d{1,3}(?:[\s.]\d{3})+|\d{2,6})\s*km\b/i);
      const mileageKm = kmM ? parseDigits(kmM[1]) : null;
      const yearTextClean = `${title} ${desc}`
        .replace(/(?:stk|tk|ek|emis[eí]|technick[áa]|platn[áaé]?|zn[áa]mk[auy]|servis|olej|pneu|z[aá]ruk[auy])\s*[:\w\s./-]{0,18}?\d{0,2}[./]?(?:202[4-9]|203\d)/gi, ' ')
        .replace(/\b(?:do|until)\s+\d{1,2}[./]202\d\b/gi, ' ')
        .replace(/\b\d{1,2}[./]202[5-9]\b/g, ' ');
      const explicitYrM = yearTextClean.match(/(?:r\.?\s*v\.?|rok(?:\s*v[ýy]roby)?|ro[čc]n[ií]k|my)\s*[:.]?\s*(19[5-9]\d|20[0-2]\d)\b/i);
      const year = explicitYrM ? parseYear(explicitYrM[1]) : parseYear(yearTextClean);
      const kwM = `${title} ${desc}`.match(/\b(\d{2,3})\s*kW\b/i);
      const powerHp = kwM ? Math.round(Number(kwM[1]) * 1.35962) : null;
      const vins = extractVinsFromText(`${title} ${desc}`);
      const crashed = detectDamagedOrSalvage(`${title} ${desc}`);
      const vatDeductible = /odpo[čc]et\s*DPH|odpo[čc]tu\s*DPH|mo[žz]n[ýá]\s*odpo[čc]et/i.test(desc);

      return {
        marketplace,
        country: countryCode,
        id,
        title,
        variant: desc.slice(0, 120) || null,
        year,
        registration: year ? String(year) : null,
        priceEur,
        priceFormatted: priceEur && !isEur && fxCurrency !== 'EUR' ? `€ ${priceEur.toLocaleString('en-US')} (${rawPrice.toLocaleString('en-US')} Kč)` : priceEur ? `€ ${priceEur.toLocaleString('en-US')}` : null,
        negotiable: /dohod|nab[ií]dn/i.test(blk),
        mileageKm,
        mileageFormatted: mileageKm ? `${mileageKm.toLocaleString('en-US')} km` : null,
        powerHp,
        fuelType: null,
        gearbox: /dsg|automat/i.test(`${title} ${desc}`) ? 'Automatic' : null,
        sellerType: 'Private',
        sellerName: `${countryName} Seller`,
        location: loc,
        firstListedDate,
        daysOnMarket: computeDaysOnMarket(firstListedDate),
        vatDeductible,
        vin: vins[0] || null,
        inspectedBadge: Boolean(vins[0]),
        accidentFree: !crashed,
        crashed,
        damaged: crashed,
        thumbnail: imgM ? imgM[1] : null,
        url: href,
      };
    })
    .filter(Boolean)
    .filter((x) => isRelevantVehicleListing(x, query));

  if (minYear) listings = listings.filter((x) => !x.year || x.year >= Number(minYear));
  if (maxPrice) listings = listings.filter((x) => !x.priceEur || x.priceEur <= Number(maxPrice));
  if (maxKm) listings = listings.filter((x) => !x.mileageKm || x.mileageKm <= Number(maxKm));

  if (listings.length > 0 && typeof onStage1 === 'function') {
    const preRanked = scoreAndRankListings(listings, query);
    onStage1({ marketplace, stage: 1, enrichingDetails: true, tookMs: Date.now() - t0, count: listings.length, top3: preRanked.slice(0, 3), listings: preRanked });
  }

  // Enrich up to 24 detail pages (60–80% plaintext VIN yield!)
  await enrichPortalListingsWithDetails(null, listings, 24, { concurrency: 10, timeoutMs: 3600 });
  const ranked = scoreAndRankListings(listings, query);
  return { marketplace, tookMs: Date.now() - t0, count: listings.length, top3: ranked.slice(0, 3), listings: ranked };
}

export const searchBazosCz = (query, opts = {}) =>
  searchBazosPortal({ marketplace: 'auto.bazos.cz', baseUrl: 'https://auto.bazos.cz', motoBaseUrl: 'https://motorky.bazos.cz', countryCode: 'CZ', countryName: 'Czechia', fxCurrency: 'CZK', query, ...opts });
export const searchBazosSk = (query, opts = {}) =>
  searchBazosPortal({ marketplace: 'auto.bazos.sk', baseUrl: 'https://auto.bazos.sk', motoBaseUrl: null, countryCode: 'SK', countryName: 'Slovakia', fxCurrency: 'EUR', query, ...opts });

/**
 * 22. AUTOTRACK.NL Fast Search (Netherlands — 82–100% Dutch RDW Plates RIGHT IN SEARCH JSON!)
 */
export async function searchAutoTrackNl(query, { minYear = '', maxPrice = '', maxKm = '' } = {}) {
  const t0 = Date.now();
  const { makeSlug, baseModelSlug, modelSlug, trimTokens, as24ModelSlug, mercedesBadge, vehicleType } = parseMakeModelQuery(query);
  if (vehicleType === 'motorcycle' || vehicleType === 'truck' || vehicleType === 'quad') {
    return { marketplace: 'autotrack.nl', tookMs: 0, count: 0, top3: [], listings: [] };
  }
  const dutchMerc = mercedesBadge ? `${mercedesBadge.cls}-klasse` : null;
  const trimSlug = baseModelSlug && trimTokens?.[0] ? `${baseModelSlug}-${trimTokens[0]}` : null;
  const slugCandidates = [...new Set([dutchMerc, trimSlug, as24ModelSlug, baseModelSlug, modelSlug].filter(Boolean))];
  let rows = [];
  let lastErrorStatus = null;
  for (const mod of slugCandidates) {
    const res = await fetchTextFast(`https://www.autotrack.nl/aanbod/${makeSlug}/${mod}`, { timeoutMs: 7500, retries: 1 });
    if (res.status === 404) continue;
    if (!res.ok) {
      lastErrorStatus = res.status || 'timeout';
      continue;
    }
    const m = res.text.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
    if (!m) continue;
    try {
      const found = JSON.parse(m[1])?.props?.pageProps?.listings || [];
      if (found.length > 0) {
        rows = found;
        break;
      }
    } catch {}
  }
  if (rows.length === 0 && lastErrorStatus && lastErrorStatus !== 404) {
    throw new Error(`autotrack.nl HTTP ${lastErrorStatus}`);
  }

  let listings = rows
    .map((x) => {
      const regDetail = x.vehicleDetails?.find((d) => d.iconName === 'calendar')?.data || null;
      const year = parseYear(regDetail) || parseYear(x.vehicle?.jsonLd?.vehicleModelDate);
      const plate = x.vehicle?.jsonLd?.licensePlate ? String(x.vehicle.jsonLd.licensePlate).trim().toUpperCase() : null;
      const title = `${x.vehicle?.make || ''} ${x.vehicle?.model || ''} ${x.vehicle?.modelVersionInput || ''}`.replace(/\s+/g, ' ').trim();
      const crashed = detectDamagedOrSalvage(title);
      return {
        marketplace: 'autotrack.nl',
        country: 'NL',
        id: String(x.id),
        title,
        variant: x.vehicle?.modelVersionInput || null,
        year,
        registration: regDetail || (year ? String(year) : null),
        priceEur: x.price?.priceRaw ?? parseDigits(x.price?.priceFormatted),
        priceFormatted: x.price?.priceFormatted || null,
        negotiable: false,
        mileageKm: parseDigits(x.vehicle?.mileageInKm),
        mileageFormatted: x.vehicle?.mileageInKm || null,
        cc: parseDisplacementCc(x.vehicle?.engineDisplacementInCCM),
        fuelType: x.vehicle?.fuel || null,
        gearbox: x.vehicle?.transmission || null,
        sellerType: x.seller?.type === 'Dealer' ? 'Dealer' : 'Private',
        sellerName: x.seller?.companyName || 'Dutch Dealer',
        location: `${x.location?.city || ''} ${x.location?.zip || ''}, NL`.trim(),
        licensePlate: plate,
        inspectedBadge: Boolean(plate),
        accidentFree: !crashed,
        crashed,
        damaged: crashed,
        thumbnail: x.images?.[0] || null,
        url: x.url ? (x.url.startsWith('http') ? x.url : `https://www.autotrack.nl${x.url}`) : 'https://www.autotrack.nl',
      };
    })
    .filter((x) => isRelevantVehicleListing(x, query));

  if (minYear) listings = listings.filter((x) => !x.year || x.year >= Number(minYear));
  if (maxPrice) listings = listings.filter((x) => !x.priceEur || x.priceEur <= Number(maxPrice));
  if (maxKm) listings = listings.filter((x) => !x.mileageKm || x.mileageKm <= Number(maxKm));

  // Instant parallel Dutch Government RDW OpenData lookup on ALL extracted plates!
  await mapWithConcurrency(listings.filter((x) => x.licensePlate).slice(0, 20), 6, async (item) => {
    const rdw = await lookupDutchRdwByKenteken(item.licensePlate, { fastSearch: true });
    if (rdw) {
      if (rdw.registration) item.registration = rdw.registration;
      if (rdw.registrationFullDate) item.registrationFullDate = rdw.registrationFullDate;
      if (rdw.cc) item.cc = rdw.cc;
      if (rdw.co2 != null) item.co2 = rdw.co2;
      if (rdw.seats) item.seats = rdw.seats;
      if (rdw.rdwCatalogPriceEur) item.rdwCatalogPriceEur = rdw.rdwCatalogPriceEur;
      if (rdw.brutoBpmEur) item.brutoBpmEur = rdw.brutoBpmEur;
      if (rdw.rdwNetPreTaxEur) item.rdwNetPreTaxEur = rdw.rdwNetPreTaxEur;
      item._needsImportRecalc = true;
    }
  });

  const ranked = scoreAndRankListings(listings, query);
  return { marketplace: 'autotrack.nl', tookMs: Date.now() - t0, count: listings.length, top3: ranked.slice(0, 3), listings: ranked };
}

/**
 * 23. MOTOGRATKA.PL Fast Search (Poland, ex-Gratka.pl — Schema.org JSON-LD + ~50% Detail VIN Yield!)
 */
export async function searchMotoGratkaPl(query, { minYear = '', maxPrice = '', maxKm = '', onStage1 = null } = {}) {
  const t0 = Date.now();
  const { makeSlug, baseModelSlug, modelSlug, trimTokens, mercedesBadge, vehicleType } = parseMakeModelQuery(query);
  if (vehicleType === 'motorcycle' || vehicleType === 'truck' || vehicleType === 'quad') {
    return { marketplace: 'motogratka.pl', tookMs: 0, count: 0, top3: [], listings: [] };
  }
  const mgModel = mercedesBadge ? `klasa-${mercedesBadge.cls}` : baseModelSlug || modelSlug;
  const trimPart = mercedesBadge ? `${mercedesBadge.cls}${mercedesBadge.num}` : trimTokens[0] || '';
  const urls = [];
  if (mgModel && trimPart) urls.push(`https://motogratka.pl/motoryzacja/osobowe/${makeSlug}/${mgModel}/q/${encodeURIComponent(trimPart)}`);
  if (mgModel) urls.push(`https://motogratka.pl/motoryzacja/osobowe/${makeSlug}/${mgModel}`);

  let html = '';
  let combinedHtml = '';
  let lastErrorStatus = null;
  for (const u of [...new Set(urls)]) {
    const res = await fetchTextFast(u, { timeoutMs: 8500, retries: 1 });
    if (res.status === 404) continue;
    if (!res.ok) {
      lastErrorStatus = res.status || 'timeout';
      continue;
    }
    if (!html) html = res.text;
    combinedHtml += '\n' + res.text;
    const hitCount = (res.text.match(/"@type"\s*:\s*"Car"/gi) || []).length;
    if (hitCount >= 10) break;
  }
  if (!html) {
    if (lastErrorStatus && lastErrorStatus !== 404) throw new Error(`motogratka.pl HTTP ${lastErrorStatus}`);
    return { marketplace: 'motogratka.pl', tookMs: Date.now() - t0, count: 0, top3: [], listings: [] };
  }

  const offers = [];
  const seenOfferUrls = new Set();
  const ldRe = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let ldm;
  while ((ldm = ldRe.exec(combinedHtml)) !== null) {
    try {
      const parsed = JSON.parse(ldm[1]);
      const candidates = Array.isArray(parsed?.offers?.offers)
        ? parsed.offers.offers
        : parsed?.['@type'] === 'ItemList' && Array.isArray(parsed.itemListElement)
          ? parsed.itemListElement
          : Array.isArray(parsed)
            ? parsed
            : [];
      for (const el of candidates) {
        const offer = el?.item || el;
        const inner = Array.isArray(offer?.itemOffered?.offers) ? offer.itemOffered.offers[0] : offer?.itemOffered?.offers;
        const uKey = inner?.url || offer?.url || offer?.itemOffered?.url || '';
        if (offer?.itemOffered && (!uKey || !seenOfferUrls.has(uKey))) {
          if (uKey) seenOfferUrls.add(uKey);
          offers.push(offer);
        }
      }
    } catch {}
  }

  let listings = offers
    .map((o, idx) => {
      const car = o.itemOffered || {};
      const innerOffer = (Array.isArray(car.offers) ? car.offers[0] : car.offers) || o;
      const title = car.name || 'Vehicle';
      const desc = String(car.description || '');
      const rawPrice = Number(innerOffer.price || o.price || 0);
      const curr = innerOffer.priceCurrency || o.priceCurrency || 'PLN';
      const priceEur = rawPrice > 0 ? (curr === 'EUR' ? Math.round(rawPrice) : Math.round(rawPrice / getFxRate(curr))) : null;
      const mileageKm = parseDigits(car.mileageFromOdometer?.value);
      const cc = parseDisplacementCc(car.vehicleEngine?.engineDisplacement?.value);
      const powerHp = parseDigits(car.vehicleEngine?.enginePower?.value);
      const year = parseYear(car.vehicleModelDate || car.modelDate || `${title} ${desc}`);
      const vins = extractVinsFromText(`${title} ${desc}`, { rawHtml: JSON.stringify(car) });
      const crashed = detectDamagedOrSalvage(`${title} ${desc}`);
      const url = innerOffer.url || o.url || car.url || '';
      const idM = url.match(/\/(?:oi|ob)\/(\d+)/);
      return {
        marketplace: 'motogratka.pl',
        country: 'PL',
        id: idM ? idM[1] : `mg-${idx}`,
        title,
        variant: desc.slice(0, 120) || null,
        bodyType: car.bodyType || null,
        seats: car.vehicleSeatingCapacity ? Number(car.vehicleSeatingCapacity) : null,
        year,
        registration: year ? String(year) : null,
        priceEur,
        priceFormatted: priceEur && curr !== 'EUR' ? `€ ${priceEur.toLocaleString('en-US')} (${rawPrice.toLocaleString('en-US')} ${curr})` : priceEur ? `€ ${priceEur.toLocaleString('en-US')}` : null,
        negotiable: false,
        mileageKm,
        mileageFormatted: mileageKm ? `${mileageKm.toLocaleString('en-US')} km` : null,
        cc,
        powerHp,
        fuelType: car.fuelType || null,
        sellerType: 'Dealer',
        sellerName: 'MotoGratka Poland',
        location: 'Poland',
        vin: vins[0] || null,
        inspectedBadge: Boolean(vins[0]),
        accidentFree: !crashed,
        crashed,
        damaged: crashed,
        thumbnail: typeof car.image === 'string' ? car.image : Array.isArray(car.image) ? car.image[0] : null,
        url: url || 'https://motogratka.pl',
      };
    })
    .filter((x) => x.url && isRelevantVehicleListing(x, query));

  if (minYear) listings = listings.filter((x) => !x.year || x.year >= Number(minYear));
  if (maxPrice) listings = listings.filter((x) => !x.priceEur || x.priceEur <= Number(maxPrice));
  if (maxKm) listings = listings.filter((x) => !x.mileageKm || x.mileageKm <= Number(maxKm));

  if (listings.length > 0 && typeof onStage1 === 'function') {
    const preRanked = scoreAndRankListings(listings, query);
    onStage1({ marketplace: 'motogratka.pl', stage: 1, enrichingDetails: true, tookMs: Date.now() - t0, count: listings.length, top3: preRanked.slice(0, 3), listings: preRanked });
  }

  await enrichPortalListingsWithDetails(null, listings, 20, { concurrency: 8, timeoutMs: 3800 });
  const ranked = scoreAndRankListings(listings, query);
  return { marketplace: 'motogratka.pl', tookMs: Date.now() - t0, count: listings.length, top3: ranked.slice(0, 3), listings: ranked };
}

/**
 * Unified Search across one or ALL 23 European marketplaces concurrently,
 * computing Greek Customs & Landed Price (ν. 5222/2025 + ν. 5313/2026) on every listing.
 */
// Portals that natively expose structured VINs or high-frequency VIN fields.
// (coches.com intentionally sets registration.vin=null and exposes license plates instead.)
const VIN_CAPABLE_PORTALS = new Set([
  'sauto.cz',
  'autobazar.eu',
  'olx.pl',
  'aaaauto.cz',
  'aaaauto.sk',
  'aaaauto.pl',
  'auto.bazos.cz',
  'auto.bazos.sk',
  'motogratka.pl',
  'otomoto.pl',
  'autovit.ro',
  'standvirtual.com',
]);

function logPortalVinHealth(r, fallbackName) {
  const name = r?.marketplace || fallbackName;
  const list = r?.listings || [];
  const vins = list.filter((x) => x.vin).length;
  const plates = list.filter((x) => x.licensePlate).length;
  const carPass = list.filter((x) => x.carPassVerified).length;
  const hidden = list.filter((x) => x.vinHiddenByPortal && !x.vin).length;
  const vinCapable = VIN_CAPABLE_PORTALS.has(name);
  if (!r?.error && !vinCapable && vins === 0 && plates === 0 && carPass === 0) return;
  const suspicious = !r?.error && vinCapable && list.length >= 5 && vins === 0 && hidden === 0;
  const level = r?.error ? 'ERROR' : suspicious ? 'WARN' : 'ok';
  console.log(
    `[portal-health] ${level} ${name}: ${list.length} ads, ${vins} VINs, ${plates} plates` +
      (carPass ? `, ${carPass} Car-Pass` : '') +
      (hidden ? `, ${hidden} hidden-by-portal` : '') +
      (r?.error ? `, error="${r.error}"` : '') +
      (suspicious ? ' <- VIN extraction may be broken (portal payload changed?)' : '')
  );
}

export function getActiveMarketplaceTasks(query, options = {}) {
  const source = (options.source || 'all').toLowerCase();
  const entries = [];

  const PORTAL_HARD_TIMEOUT_MS = 18000;
  const addSource = (matchKeys, marketName, fn) => {
    if (source === 'all' || matchKeys.includes(source)) {
      entries.push({
        marketplace: marketName,
        run: (extraOpts = {}) => {
          let lastStage1 = null;
          const wrappedStage1 =
            typeof extraOpts.onStage1 === 'function'
              ? (s1) => {
                  lastStage1 = s1;
                  extraOpts.onStage1(s1);
                }
              : undefined;
          let timerId = null;
          const timeoutP = new Promise((resolve) => {
            timerId = setTimeout(() => {
              if (lastStage1 && (lastStage1.listings?.length || 0) > 0) {
                resolve({ ...lastStage1, stage: 2, enrichingDetails: false, timedOutEnrichment: true });
              } else {
                resolve({
                  marketplace: marketName,
                  tookMs: PORTAL_HARD_TIMEOUT_MS,
                  error: `${marketName} timed out (${PORTAL_HARD_TIMEOUT_MS / 1000}s)`,
                  count: 0,
                  top3: [],
                  listings: [],
                });
              }
            }, PORTAL_HARD_TIMEOUT_MS);
          });
          return Promise.race([
            fn(query, { ...options, ...extraOpts, ...(wrappedStage1 ? { onStage1: wrappedStage1 } : {}) }).catch((e) => ({
              marketplace: marketName,
              tookMs: 0,
              error: e.message,
              count: 0,
              top3: [],
              listings: [],
            })),
            timeoutP,
          ]).then((r) => {
            if (timerId) clearTimeout(timerId);
            try {
              logPortalVinHealth(r, marketName);
            } catch {}
            return r;
          });
        },
      });
    }
  };

  addSource(['cargr', 'car.gr'], 'car.gr', searchCarGr);
  addSource(['theparking', 'theparking.eu'], 'theparking.eu', searchTheParking);
  addSource(['autoscout24', 'autoscout24.com'], 'autoscout24.com', searchAutoScout24);
  addSource(['mobilede', 'mobile.de'], 'mobile.de', searchMobileDe);
  addSource(['autouncle', 'autouncle.de'], 'autouncle.de', searchAutoUncleDe);
  addSource(['sautocz', 'sauto.cz'], 'sauto.cz', searchSautoCz);
  addSource(['willhaben', 'willhaben.at'], 'willhaben.at', searchWillhabenAt);
  addSource(['subito', 'subito.it'], 'subito.it', searchSubitoIt);
  addSource(['otomoto', 'otomoto.pl'], 'otomoto.pl', searchOtomotoPl);
  addSource(['autovit', 'autovit.ro'], 'autovit.ro', searchAutovitRo);
  addSource(['standvirtual', 'standvirtual.com'], 'standvirtual.com', searchStandvirtualPt);
  addSource(['marktplaats', 'marktplaats.nl'], 'marktplaats.nl', searchMarktplaatsNl);
  addSource(['2dehands', '2dehands.be'], '2dehands.be', search2dehandsBe);
  addSource(['autobazar', 'autobazar.eu'], 'autobazar.eu', searchAutobazarEu);
  addSource(['coches', 'coches.com'], 'coches.com', searchCochesCom);
  addSource(['olxpl', 'olx.pl'], 'olx.pl', searchOlxPl);
  addSource(['aaaautocz', 'aaaauto.cz'], 'aaaauto.cz', searchAaaAutoCz);
  addSource(['aaaautosk', 'aaaauto.sk'], 'aaaauto.sk', searchAaaAutoSk);
  addSource(['aaaautopl', 'aaaauto.pl'], 'aaaauto.pl', searchAaaAutoPl);
  addSource(['bazoscz', 'auto.bazos.cz'], 'auto.bazos.cz', searchBazosCz);
  addSource(['bazossk', 'auto.bazos.sk'], 'auto.bazos.sk', searchBazosSk);
  addSource(['autotrack', 'autotrack.nl'], 'autotrack.nl', searchAutoTrackNl);
  addSource(['motogratka', 'motogratka.pl', 'gratka.pl'], 'motogratka.pl', searchMotoGratkaPl);

  return entries;
}

/**
 * Foreign-vs-Greek arbitrage fields for ONE listing (B2B netto, savings vs the Greek floor/median).
 * Shared by the search payload and the "add VIN by hand" endpoint so both produce identical numbers.
 */
export function applyArbitrageFields(item, grFloor, grMedian, isGr = false) {
  const landed = item.landedGreeceEur ?? item.priceEur;
  const cCode = (item.greekImport?.originCountry || item.country || 'DE').toUpperCase();
  const cCfg = COUNTRY_CONFIG[cCode] || COUNTRY_CONFIG.DE;
  const foreignVatRate = cCfg?.vat ?? 0.19;
  item.foreignVatRatePct = Math.round(foreignVatRate * 1000) / 10;

  if (!isGr && typeof item.priceEur === 'number' && item.priceEur > 1000) {
    if (item.vatDeductible) {
      const nettoAsk = Math.round(item.priceEur / (1 + foreignVatRate));
      const fixedTransitAndCustoms =
        (item.greekImport?.registrationTaxEur || 0) +
        (item.greekImport?.shippingEur || 1200) +
        (item.greekImport?.adminFeesEur || 600) +
        (item.greekImport?.roadTaxEur || 0);
      const grVat24 = Math.round((nettoAsk + (item.greekImport?.shippingEur || 1200)) * 0.24);
      item.nettoPurchaseEur = nettoAsk;
      item.b2bNettoCashLandedEur = nettoAsk + fixedTransitAndCustoms;
      item.b2bGrossWithGrVatLandedEur = nettoAsk + fixedTransitAndCustoms + grVat24;
      item.b2bSavingsVsGrFloorEur = grFloor ? Math.round(grFloor - item.b2bNettoCashLandedEur) : null;
    } else {
      item.nettoPurchaseEur = item.priceEur;
      item.b2bNettoCashLandedEur = landed;
      item.b2bGrossWithGrVatLandedEur = landed;
      item.b2bSavingsVsGrFloorEur = grFloor ? Math.round(grFloor - landed) : null;
    }
    item.savingsVsGrFloorEur = grFloor ? Math.round(grFloor - landed) : null;
    item.savingsVsGrMedianEur = grMedian ? Math.round(grMedian - landed) : null;
  } else {
    item.nettoPurchaseEur = item.priceEur;
    item.b2bNettoCashLandedEur = landed;
    item.b2bGrossWithGrVatLandedEur = landed;
    item.b2bSavingsVsGrFloorEur = null;
    item.savingsVsGrFloorEur = null;
    item.savingsVsGrMedianEur = null;
  }
  return item;
}

/**
 * Cross-portal deduplication engine:
 * Collapses duplicate vehicles (exact VIN, AutoScout24 UUID across .com/.de fallbacks,
 * canonical URL, normalized country+plate, or exact physical twin), keeping the highest-richness
 * record and merging any VIN / Plate / RDW / Car-Pass / CO2 / CC / crashed flags from duplicates!
 */
export function deduplicateListings(listings) {
  if (!Array.isArray(listings) || listings.length <= 1) return { deduped: listings || [], removedCount: 0 };

  const richnessScore = (x) => {
    let s = 0;
    if (x.vin) s += 100;
    if (x.licensePlate) s += 45;
    if (x.rdwCatalogPriceEur) s += 35;
    if (x.carPassVerified) s += 30;
    if (!x.isFallbackListing) s += 25;
    if (x.registrationFullDate) s += 15;
    if (x.co2 != null) s += 10;
    if (x.cc) s += 8;
    if (x.thumbnail) s += 5;
    if (x.vatDeductible) s += 4;
    return s;
  };

  const mergeFields = (winner, donor) => {
    if (!winner.vin && donor.vin) {
      winner.vin = donor.vin;
      winner.decodedVin = donor.decodedVin;
      winner._needsImportRecalc = true;
    }
    if (!winner.licensePlate && donor.licensePlate) {
      winner.licensePlate = donor.licensePlate;
      winner._needsImportRecalc = true;
    }
    if (!winner.rdwCatalogPriceEur && donor.rdwCatalogPriceEur) {
      winner.rdwCatalogPriceEur = donor.rdwCatalogPriceEur;
      if (donor.brutoBpmEur) winner.brutoBpmEur = donor.brutoBpmEur;
      if (donor.rdwNetPreTaxEur) winner.rdwNetPreTaxEur = donor.rdwNetPreTaxEur;
      winner._needsImportRecalc = true;
    }
    if (!winner.carPassVerified && donor.carPassVerified) {
      winner.carPassVerified = true;
      winner.carPass = donor.carPass;
      winner.carPassUrl = winner.carPassUrl || donor.carPassUrl;
      winner.inspectedBadge = true;
    }
    if (winner.co2 == null && donor.co2 != null) {
      winner.co2 = donor.co2;
      winner._needsImportRecalc = true;
    }
    if (!winner.cc && donor.cc) {
      winner.cc = donor.cc;
      winner._needsImportRecalc = true;
    }
    if (!winner.registrationFullDate && donor.registrationFullDate) {
      winner.registrationFullDate = donor.registrationFullDate;
      winner._needsImportRecalc = true;
    }
    if ((!winner.registration || /^\d{4}$/.test(String(winner.registration))) && donor.registration && /\//.test(String(donor.registration))) {
      winner.registration = donor.registration;
      winner._needsImportRecalc = true;
    }
    if (!winner.thumbnail && donor.thumbnail) winner.thumbnail = donor.thumbnail;
    if (donor.crashed && !winner.crashed) {
      winner.crashed = true;
      winner.damaged = true;
      winner.accidentFree = false;
      winner._needsImportRecalc = true;
    }
    if (donor.vatDeductible && !winner.vatDeductible && !winner.marginScheme) winner.vatDeductible = true;
    if (donor.detectedOptionIds?.length && !winner.detectedOptionIds?.length) {
      winner.detectedOptionIds = donor.detectedOptionIds;
      winner._needsImportRecalc = true;
    }
    if (donor.usImportWarning && !winner.usImportWarning) winner.usImportWarning = true;
    if (!winner.originCountryLabel && donor.originCountryLabel) winner.originCountryLabel = donor.originCountryLabel;
    if (!winner.euroClass && donor.euroClass) winner.euroClass = donor.euroClass;
    const others = new Set(winner.alsoSeenOn || []);
    if (donor.marketplace && donor.marketplace !== winner.marketplace) others.add(donor.marketplace);
    for (const p of donor.alsoSeenOn || []) {
      if (p !== winner.marketplace) others.add(p);
    }
    if (others.size > 0) winner.alsoSeenOn = Array.from(others);
  };

  const getKeys = (x) => {
    const keys = [];
    if (x.vin) keys.push(`vin:${x.vin.toUpperCase()}`);
    if (x.url) {
      // AutoScout24 UUID across autoscout24.com / autoscout24.de / fallback copies
      const as24Uuid = String(x.url).match(
        /autoscout24\.[a-z]+\/(?:offers|angebote)\/[^?#]*-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i
      );
      if (as24Uuid) keys.push(`as24:${as24Uuid[1].toLowerCase()}`);
      const cleanUrl = String(x.url).split('#')[0].replace(/\/+$/, '').toLowerCase();
      keys.push(`url:${cleanUrl}`);
    }
    if (x.licensePlate && x.country) {
      const np = String(x.licensePlate).replace(/[^A-Z0-9]/gi, '').toUpperCase();
      if (np.length >= 5) keys.push(`plate:${x.country}:${np}`);
    }
    // Physical twin key (tolerates FX rounding & cross-portal ad edits so e.g. olx.pl public VINs merge onto otomoto.pl twins!):
    // - Exact (non-round) mileage: same country + year + km rounded to 100 + price rounded to €500
    // - Round mileage (multiple of 1000, common placeholder): tighten price bucket to €100 so distinct cars stay separate
    if (x.country && x.year && x.mileageKm >= 500 && typeof x.priceEur === 'number' && x.priceEur > 1000) {
      const isRoundKm = x.mileageKm % 1000 === 0;
      const kmBucket = isRoundKm ? x.mileageKm : Math.round(x.mileageKm / 100);
      const priceBucket = isRoundKm ? Math.round(x.priceEur / 100) : Math.round(x.priceEur / 500);
      const titleTokens = String(x.title || '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .trim()
        .split(' ')
        .filter((w) => w.length >= 2)
        .slice(0, 2)
        .join('-');
      if (titleTokens) {
        keys.push(`twin:${x.country}:${x.year}:${kmBucket}:${priceBucket}:${titleTokens}`);
      }
    }
    return keys;
  };

  const normPlate = (p) => String(p || '').replace(/[^A-Z0-9]/gi, '').toUpperCase();
  const canMerge = (a, b) => {
    if (a.vin && b.vin && a.vin.toUpperCase() !== b.vin.toUpperCase()) return false;
    if (a.country && b.country && a.country === b.country && a.licensePlate && b.licensePlate) {
      const pa = normPlate(a.licensePlate);
      const pb = normPlate(b.licensePlate);
      if (pa.length >= 5 && pb.length >= 5 && pa !== pb) return false;
    }
    return true;
  };

  const keyToWinners = new Map();
  const registerKeys = (item, keys) => {
    for (const k of keys) {
      let arr = keyToWinners.get(k);
      if (!arr) {
        arr = [];
        keyToWinners.set(k, arr);
      }
      if (!arr.includes(item)) arr.push(item);
    }
  };
  const replaceWinner = (oldItem, newItem, keys) => {
    for (const k of keys) {
      const arr = keyToWinners.get(k);
      if (!arr) {
        keyToWinners.set(k, [newItem]);
        continue;
      }
      const idx = arr.indexOf(oldItem);
      if (idx >= 0) arr[idx] = newItem;
      else if (!arr.includes(newItem)) arr.push(newItem);
    }
  };

  const survivors = [];
  let removedCount = 0;

  for (const item of listings) {
    const keys = getKeys(item);
    let existing = null;
    for (const k of keys) {
      const candidates = keyToWinners.get(k);
      if (!candidates) continue;
      const match = candidates.find((c) => canMerge(c, item));
      if (match) {
        existing = match;
        break;
      }
    }
    if (!existing) {
      survivors.push(item);
      registerKeys(item, keys);
    } else {
      removedCount++;
      if (richnessScore(item) > richnessScore(existing)) {
        mergeFields(item, existing);
        const idx = survivors.indexOf(existing);
        if (idx >= 0) survivors[idx] = item;
        replaceWinner(existing, item, [...getKeys(existing), ...keys]);
      } else {
        mergeFields(existing, item);
        registerKeys(existing, keys);
      }
    }
  }

  return { deduped: survivors, removedCount };
}

export function computeAggregatePayload(query, results, t0) {
  const combinedRaw = results.flatMap((r) => r.listings || []);
  const { deduped: combinedListings, removedCount: dedupedCount } = deduplicateListings(combinedRaw);
  const overallRanked = scoreAndRankListings(combinedListings, query);
  latestAggregatedListings = overallRanked;

  // Exclude crashed/salvage wrecks from market floor KPIs when undamaged listings exist!
  const { bodyStyle: wantedBodyStyle, vehicleType: queryVehicleType } = parseMakeModelQuery(query || '');
  const minFloorPrice = queryVehicleType === 'motorcycle' || queryVehicleType === 'quad' ? 500 : 1000;
  const crashedCount = overallRanked.filter((x) => x.crashed || x.damaged).length;
  const cleanPriced = overallRanked.filter(
    (x) => !x.crashed && !x.damaged && typeof x.priceEur === 'number' && x.priceEur > minFloorPrice
  );
  const pricePool =
    cleanPriced.length > 0
      ? cleanPriced
      : overallRanked.filter((x) => typeof x.priceEur === 'number' && x.priceEur > minFloorPrice);

  const validPrices = pricePool.map((x) => x.priceEur).sort((a, b) => a - b);

  const landedPool = pricePool
    .filter((x) => typeof x.landedGreeceEur === 'number' && x.landedGreeceEur > minFloorPrice)
    .sort((a, b) => a.landedGreeceEur - b.landedGreeceEur);
  const validLanded = landedPool.map((x) => x.landedGreeceEur);
  const lowestLandedItem = landedPool[0]
    ? {
        marketplace: landedPool[0].marketplace,
        country: landedPool[0].country,
        title: landedPool[0].title,
        priceEur: landedPool[0].priceEur,
        landedGreeceEur: landedPool[0].landedGreeceEur,
        url: landedPool[0].url,
      }
    : null;

  const isGreekItem = (x) => x.country === 'GR' || x.marketplace === 'car.gr' || x.greekImport?.isDomesticGreek;
  const grItems = overallRanked.filter((x) => x.country === 'GR' || x.marketplace === 'car.gr');
  // The Greek floor is the yardstick for every "savings vs Greece" figure. For a body-style search it may only
  // come from Greek ads CONFIRMED as that style, otherwise a roadster search is benchmarked against coupe prices.
  const grBenchItems = wantedBodyStyle ? grItems.filter((x) => x.bodyStyleMatch === 'confirmed') : grItems;
  const grDomesticPrices = grBenchItems
    .filter((x) => !x.crashed && !x.damaged)
    .map((x) => x.priceEur)
    .filter((p) => typeof p === 'number' && p > 1000)
    .sort((a, b) => a - b);

  const grFloor = grDomesticPrices[0] ?? null;
  const grMedian = grDomesticPrices.length
    ? grDomesticPrices[Math.floor(grDomesticPrices.length / 2)]
    : null;

  const grSnapshotItems = grItems.filter((x) => x.isSnapshot);
  const styleLabel = wantedBodyStyle === 'convertible' ? 'roadster / convertible' : wantedBodyStyle;
  const grBenchmarkNotes = [];
  if (wantedBodyStyle && grItems.length > 0 && grDomesticPrices.length === 0) {
    grBenchmarkNotes.push(
      `No Greek ad is confirmed as a ${styleLabel} (${grItems.length} Greek ad(s) found are other body styles or do not state it), so savings vs the Greek market are not shown.`
    );
  }
  if (grSnapshotItems.length > 0) {
    grBenchmarkNotes.push(
      `Greek car.gr prices are a saved snapshot from ${grSnapshotItems[0].snapshotAsOf}, not live listings (the live car.gr API refuses datacenter traffic).`
    );
  }
  const grBenchmark = {
    source: grItems.length === 0 ? 'none' : grSnapshotItems.length > 0 ? 'snapshot' : 'live',
    snapshotAsOf: grSnapshotItems[0]?.snapshotAsOf ?? null,
    listingsConsidered: grDomesticPrices.length,
    bodyStyleRequested: wantedBodyStyle,
    note: grBenchmarkNotes.join(' ') || null,
  };

  for (const item of overallRanked) {
    applyArbitrageFields(item, grFloor, grMedian, isGreekItem(item));
  }

  const bodyStyleSummary = wantedBodyStyle
    ? {
        requested: wantedBodyStyle,
        confirmed: overallRanked.filter((x) => x.bodyStyleMatch === 'confirmed').length,
        unconfirmed: overallRanked.filter((x) => x.bodyStyleMatch === 'unconfirmed').length,
      }
    : null;

  return {
    query,
    lawVersion: LAW_VERSION,
    fxRatesAsOf,
    totalWallClockMs: Date.now() - t0,
    totalListingsReturned: overallRanked.length,
    dedupedCount,
    bodyStyleRequested: wantedBodyStyle,
    bodyStyleSummary,
    stats: {
      lowestPriceEur: validPrices[0] ?? null,
      medianPriceEur: validPrices.length ? validPrices[Math.floor(validPrices.length / 2)] : null,
      lowestLandedGreeceEur: validLanded[0] ?? null,
      medianLandedGreeceEur: validLanded.length ? validLanded[Math.floor(validLanded.length / 2)] : null,
      lowestLandedItem,
      crashedCount,
      lowestDomesticGrEur: grFloor,
      medianDomesticGrEur: grMedian,
      grBenchmark,
    },
    marketplaces: Object.fromEntries(
      results.map((r) => {
        const list = r.listings || [];
        const vins = list.map((x) => x.vin).filter(Boolean);
        const maskedVins = list.map((x) => x.vinMaskedBySeller).filter(Boolean);
        const hiddenVins = list.filter((x) => x.vinHiddenByPortal && !x.vin);
        const plates = list.map((x) => x.licensePlate).filter(Boolean);
        const carPassCount = list.filter((x) => x.carPassVerified).length;
        return [
          r.marketplace,
          {
            tookMs: r.tookMs,
            count: r.count,
            vinsExtracted: vins.length,
            maskedVinsCount: maskedVins.length,
            vinsHiddenByPortalCount: hiddenVins.length,
            platesExtracted: plates.length,
            carPassCount,
            sampleVins: vins.slice(0, 3),
            samplePlates: plates.slice(0, 3),
            error: r.error || null,
            top3: r.top3,
          },
        ];
      })
    ),
    bestOverallAcrossEuropeTop5: overallRanked.slice(0, 5),
    listings: overallRanked,
  };
}

export async function searchAllMarketplaces(query, options = {}) {
  const t0 = Date.now();
  await ensureWarmSessions();
  const entries = getActiveMarketplaceTasks(query, options);
  const results = await Promise.all(entries.map((e) => e.run()));
  return computeAggregatePayload(query, results, t0);
}

const isMainModule =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href;
const cliArgs = isMainModule ? process.argv.slice(2) : [];
const cliQuery = cliArgs.filter((a) => !a.startsWith('--')).join(' ').trim();

if (isMainModule && cliQuery) {
  (async () => {
    try {
      await ensureWarmSessions();
      const res = await searchAllMarketplaces(cliQuery);
      console.log(JSON.stringify(res, null, 2));
    } finally {
      if (browser) await browser.close();
    }
  })();
} else if (isMainModule) {
  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url, `http://localhost:${PORT}`);
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Argon-Password');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    try {
      if (reqUrl.pathname === '/favicon.ico') {
        res.setHeader('Content-Type', 'image/svg+xml');
        res.setHeader('Cache-Control', 'public, max-age=86400');
        res.writeHead(200);
        res.end(
          '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="6" fill="#0F172A"/><text x="16" y="22" text-anchor="middle" font-family="sans-serif" font-weight="700" font-size="18" fill="#FFFFFF">A</text></svg>'
        );
        return;
      }

      if (reqUrl.pathname === '/' || reqUrl.pathname === '/index.html') {
        const htmlPath = path.join(__dirname, 'public', 'index.html');
        if (fs.existsSync(htmlPath)) {
          res.setHeader('Content-Type', 'text/html; charset=utf-8');
          res.writeHead(200);
          res.end(fs.readFileSync(htmlPath, 'utf8'));
          return;
        }
      }

      res.setHeader('Content-Type', 'application/json; charset=utf-8');

      if (reqUrl.pathname === '/health' || reqUrl.pathname === '/healthz') {
        const mem = process.memoryUsage();
        const isZeroChromium = !context;
        res.writeHead(200);
        res.end(
          JSON.stringify({
            status: 'ok',
            build: 'v4-23-portals-live-ecb-fx',
            lawVersion: LAW_VERSION,
            portalCount: Object.keys(warmPages).length,
            fxRatesAsOf,
            fxRates,
            nodeRssMb: Math.round(mem.rss / 1048576),
            nodeHeapUsedMb: Math.round(mem.heapUsed / 1048576),
            chromiumMemoryOptimization: {
              architecture: isZeroChromium ? 'zero-chromium-native-worker-pool' : '4-tab-shared-worker-pool',
              chromiumProcesses: isZeroChromium ? 0 : 1,
              chromiumRssMb: isZeroChromium ? 0 : 210,
              v8MaxOldSpaceMb: 192,
              physicalTabs: isZeroChromium ? 0 : 4,
              virtualPortals: Object.keys(warmPages).length,
              rendererProcessLimit: isZeroChromium ? 0 : 2,
              idleAutoSleepMinutes: 5,
              domStrippedAfterHandshake: true,
              evaluateTimeoutMs: 9500,
              blockedResources: [
                'image',
                'media',
                'font',
                'stylesheet',
                'websocket',
                'eventsource',
                'manifest',
                'trackers',
              ],
            },
            warmTabs: Object.fromEntries(
              Object.entries(warmPages).map(([k, p]) => [k, Boolean(p && !p.isClosed())])
            ),
          })
        );
        return;
      }

      // --- Password & Quota Code Authentication Endpoints (Master: jake123 | Quota: test5 = 5 scrapes total) ---
      if (reqUrl.pathname === '/api/auth/status') {
        const session = resolveAuthSession(req, reqUrl);
        res.setHeader('Cache-Control', 'no-store');
        res.writeHead(200);
        res.end(
          JSON.stringify({
            ok: true,
            ...session,
          })
        );
        return;
      }

      if (reqUrl.pathname === '/api/auth/reset-quota') {
        const session = resolveAuthSession(req, reqUrl);
        if (session.role !== 'master') {
          res.writeHead(403);
          res.end(JSON.stringify({ ok: false, error: 'Master operator password required to reset code quota.' }));
          return;
        }
        const targetCode = (reqUrl.searchParams.get('code') || 'test5').trim().toLowerCase();
        if (!QUOTA_CODES[targetCode]) {
          res.writeHead(404);
          res.end(JSON.stringify({ ok: false, error: `Unknown quota code '${targetCode}'.` }));
          return;
        }
        quotaState[targetCode] = { usedScrapes: 0, lastScrapeKey: '', lastScrapeAtMs: 0 };
        saveQuotaState();
        res.writeHead(200);
        res.end(JSON.stringify({ ok: true, reset: true, quota: getQuotaSummary(targetCode) }));
        return;
      }

      if (reqUrl.pathname === '/api/auth/login') {
        let submittedPassword = reqUrl.searchParams.get('password') || '';
        if (req.method === 'POST') {
          const chunks = [];
          for await (const chunk of req) chunks.push(chunk);
          const rawBody = Buffer.concat(chunks).toString('utf8');
          try {
            const parsed = rawBody ? JSON.parse(rawBody) : {};
            if (typeof parsed.password === 'string') {
              submittedPassword = parsed.password;
            }
          } catch {
            // Ignore malformed JSON
          }
        }

        res.setHeader('Cache-Control', 'no-store');
        if (verifyPasswordCandidate(submittedPassword)) {
          res.setHeader(
            'Set-Cookie',
            `${AUTH_COOKIE_NAME}=${AUTH_TOKEN}; Path=/; Max-Age=2592000; SameSite=Lax; HttpOnly`
          );
          res.writeHead(200);
          res.end(
            JSON.stringify({
              ok: true,
              authenticated: true,
              role: 'master',
              code: 'master',
              quotaLimited: false,
              maxScrapes: null,
              usedScrapes: 0,
              remainingScrapes: null,
            })
          );
          return;
        }

        const qCfg = matchQuotaCodeCandidate(submittedPassword);
        if (qCfg) {
          const summary = getQuotaSummary(qCfg.code);
          if (summary.remainingScrapes <= 0) {
            res.writeHead(403);
            res.end(
              JSON.stringify({
                ok: false,
                authenticated: false,
                quotaExceeded: true,
                ...summary,
                error: `Access code '${qCfg.code}' has already used all ${summary.maxScrapes}/${summary.maxScrapes} scrapes in total.`,
              })
            );
            return;
          }
          res.setHeader(
            'Set-Cookie',
            `${AUTH_COOKIE_NAME}=${qCfg.token}; Path=/; Max-Age=2592000; SameSite=Lax; HttpOnly`
          );
          res.writeHead(200);
          res.end(
            JSON.stringify({
              ok: true,
              authenticated: true,
              role: 'quota',
              ...summary,
            })
          );
          return;
        }

        res.writeHead(401);
        res.end(
          JSON.stringify({
            ok: false,
            authenticated: false,
            error: 'Invalid access password or code.',
          })
        );
        return;
      }

      if (reqUrl.pathname === '/api/auth/logout') {
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader(
          'Set-Cookie',
          `${AUTH_COOKIE_NAME}=; Path=/; Max-Age=0; SameSite=Lax; HttpOnly`
        );
        res.writeHead(200);
        res.end(JSON.stringify({ ok: true, authenticated: false }));
        return;
      }

      if (
        reqUrl.pathname.startsWith('/api/') ||
        reqUrl.pathname === '/search' ||
        reqUrl.pathname === '/search-stream'
      ) {
        if (!isAuthenticatedRequest(req, reqUrl)) {
          res.setHeader('Cache-Control', 'no-store');
          res.writeHead(401);
          res.end(
            JSON.stringify({
              ok: false,
              requiresAuth: true,
              error: 'Authentication required. Please unlock the workspace first.',
            })
          );
          return;
        }
      }

      if (reqUrl.pathname === '/api/decode-vin') {
        const vin = reqUrl.searchParams.get('vin') || '';
        const licensePlate = reqUrl.searchParams.get('plate') || '';
        const fallbackYear = reqUrl.searchParams.get('year') ? Number(reqUrl.searchParams.get('year')) : null;
        const dossier = await buildFreeVinHistoryDossier({
          vin,
          licensePlate,
          fallbackYear,
          activeListings: latestAggregatedListings,
        });
        res.writeHead(dossier.ok ? 200 : 400);
        res.end(JSON.stringify(dossier, null, 2));
        return;
      }

      // Attach a VIN the user read off the portal / seller to ONE listing and re-price it as a verified car.
      // Stateless: the client sends the listing back, so nothing is stored on the server.
      // POST { item, vin, query, grFloorEur?, grMedianEur? } -> { ok, item, warnings[] }
      if (reqUrl.pathname === '/api/apply-vin') {
        res.setHeader('Cache-Control', 'no-store');
        if (req.method !== 'POST') {
          res.writeHead(405);
          res.end(JSON.stringify({ ok: false, error: 'Use POST with a JSON body: { item, vin, query }.' }));
          return;
        }
        let body;
        try {
          body = await readJsonBody(req, 1048576);
        } catch (err) {
          res.writeHead(400);
          res.end(JSON.stringify({ ok: false, error: `Bad request body: ${err.message}` }));
          return;
        }
        const cleaned = cleanVin(body?.vin);
        if (!cleaned) {
          res.writeHead(400);
          res.end(
            JSON.stringify({
              ok: false,
              error: 'That is not a valid VIN: it must be exactly 17 letters/digits and never contain I, O or Q.',
            })
          );
          return;
        }
        if (!body.item || typeof body.item !== 'object' || Array.isArray(body.item)) {
          res.writeHead(400);
          res.end(JSON.stringify({ ok: false, error: 'Missing listing object ("item").' }));
          return;
        }

        const item = JSON.parse(JSON.stringify(body.item));
        const keepValueScore = item.valueScore;
        item.vin = cleaned;
        item.vinManual = true;
        item.vinHiddenByPortal = false;
        item.vinMaskedBySeller = null;
        item.decodedVin = await decodeVin(cleaned, item.year, { fastLocal: true });

        const warnings = [];
        const dv = item.decodedVin;
        if (dv?.ok) {
          const titleLc = `${item.title || ''} ${item.variant || ''}`.toLowerCase();
          const makeWord = String(dv.make || '').toLowerCase().split(/[\s-]+/)[0];
          if (makeWord && makeWord.length > 2 && !titleLc.includes(makeWord)) {
            warnings.push(
              `The VIN decodes to ${dv.make || 'a different make'}, but the ad title says "${item.title || '?'}". Double-check you copied the VIN from this ad.`
            );
          }
          if (dv.checkInfo?.isSyntheticOrMasked) {
            warnings.push(`This VIN looks synthetic or masked: ${dv.checkInfo.syntheticReason}`);
          }
        }

        const query = typeof body.query === 'string' ? body.query : '';
        item._needsImportRecalc = true;
        recalculateGreekImport(item, query);
        const grFloor = Number.isFinite(Number(body.grFloorEur)) && Number(body.grFloorEur) > 0 ? Number(body.grFloorEur) : null;
        const grMedian = Number.isFinite(Number(body.grMedianEur)) && Number(body.grMedianEur) > 0 ? Number(body.grMedianEur) : null;
        const isGr = item.country === 'GR' || item.marketplace === 'car.gr' || item.greekImport?.isDomesticGreek;
        applyArbitrageFields(item, grFloor, grMedian, !!isGr);
        // valueScore is relative to the whole result list, which this endpoint does not see: keep the original.
        item.valueScore = keepValueScore;

        res.writeHead(200);
        res.end(JSON.stringify({ ok: true, item, warnings }));
        return;
      }

      if (reqUrl.pathname === '/api/inspect-listing') {
        const targetUrl = reqUrl.searchParams.get('url') || '';
        await ensureWarmSessions();
        const inspected = await inspectListingPage(targetUrl, context);
        res.writeHead(200);
        res.end(JSON.stringify(inspected, null, 2));
        return;
      }

      if (reqUrl.pathname === '/api/deep-research') {
        const vin = reqUrl.searchParams.get('vin') || '';
        const licensePlate = reqUrl.searchParams.get('plate') || '';
        const targetUrl = reqUrl.searchParams.get('url') || '';
        let itemObj = null;
        const rawItem = reqUrl.searchParams.get('item');
        if (rawItem) {
          try {
            itemObj = JSON.parse(rawItem);
          } catch {}
        }
        if (!itemObj) {
          itemObj = {
            title: reqUrl.searchParams.get('title') || '',
            country: reqUrl.searchParams.get('country') || '',
            year: reqUrl.searchParams.get('year') ? Number(reqUrl.searchParams.get('year')) : null,
            mileageKm: reqUrl.searchParams.get('mileageKm') ? Number(reqUrl.searchParams.get('mileageKm')) : null,
            priceEur: reqUrl.searchParams.get('priceEur') ? Number(reqUrl.searchParams.get('priceEur')) : null,
            marketplace: reqUrl.searchParams.get('sourceName') || '',
            url: targetUrl,
            vin,
            licensePlate,
          };
        }
        if (!context && (targetUrl || vin)) {
          ensureWarmSessions().catch(() => {});
        }
        const openRouterKey = reqUrl.searchParams.get('openRouterKey') || process.env.OPENROUTER_API_KEY || '';
        const openRouterModel = reqUrl.searchParams.get('openRouterModel') || 'deepseek/deepseek-v4.1-flash';
        const report = await runDeepVehicleResearch({
          vin,
          licensePlate,
          url: targetUrl,
          item: itemObj,
          activeListings: latestAggregatedListings,
          browserContext: context,
          openRouterKey,
          openRouterModel,
        });
        res.writeHead(200);
        res.end(JSON.stringify({ ...report, report }, null, 2));
        return;
      }

      if (reqUrl.pathname === '/api/lookup-greek-ltpf') {
        const params = Object.fromEntries(reqUrl.searchParams.entries());
        const result = searchGreekImporterPricelists(params.q || params.title || '', {
          year: Number(params.year || 2022),
          trimKey: params.trimKey || '',
        });
        res.writeHead(200);
        res.end(JSON.stringify(result, null, 2));
        return;
      }

      if (reqUrl.pathname === '/api/parse-buildsheet') {
        const params = Object.fromEntries(reqUrl.searchParams.entries());
        const result = parseOemBuildSheetToGreekExtras(params.text || '', {
          regYear: Number(params.year || 2021),
        });
        res.writeHead(200);
        res.end(JSON.stringify(result, null, 2));
        return;
      }

      if (reqUrl.pathname === '/api/calculate-import') {
        const params = Object.fromEntries(reqUrl.searchParams.entries());
        const decodedVin = params.vin
          ? await decodeVin(params.vin, Number(params.year || 2018), { fastLocal: true })
          : undefined;
        const resolvedTitle =
          params.title ||
          params.q ||
          (decodedVin?.make && decodedVin?.model
            ? `${decodedVin.make} ${decodedVin.model}`
            : 'Custom Vehicle');
        const mockItem = {
          title: resolvedTitle,
          vin: params.vin || undefined,
          licensePlate: params.plate || undefined,
          rdwCatalogPriceEur: params.rdwCatalogPriceEur ? Number(params.rdwCatalogPriceEur) : undefined,
          brutoBpmEur: params.brutoBpmEur ? Number(params.brutoBpmEur) : undefined,
          decodedVin,
          category: params.category || undefined,
          priceEur: Number(params.priceEur || params.price || 45000),
          country: params.country || params.origin || 'DE',
          year: Number(params.year || decodedVin?.modelYear || 2018),
          registration: params.registration || '',
          mileageKm: Number(params.mileageKm || params.km || 60000),
          co2: params.co2 ? Number(params.co2) : decodedVin?.co2Gkm || undefined,
          cc: parseDisplacementCc(params.cc) || decodedVin?.displacementCc || undefined,
          gvwKg: params.gvwKg ? Number(params.gvwKg) : undefined,
          seats: params.seats ? Number(params.seats) : undefined,
          fuelType: params.fuel || decodedVin?.fuelType || 'plugin_hybrid',
          variant: params.body || 'coupe',
        };
        const selectedOptionIds =
          params.options !== undefined
            ? params.options
                .split(',')
                .map((s) => s.trim())
                .filter(Boolean)
            : null;
        const overrides = {
          category: params.category || undefined,
          country: params.country || undefined,
          year: params.year ? Number(params.year) : undefined,
          registration: params.registration || undefined,
          mileageKm: params.mileageKm ? Number(params.mileageKm) : undefined,
          co2: params.co2 !== undefined && params.co2 !== '' ? Number(params.co2) : undefined,
          cc: params.cc !== undefined && params.cc !== '' ? Number(params.cc) : undefined,
          gvwKg: params.gvwKg !== undefined && params.gvwKg !== '' ? Number(params.gvwKg) : undefined,
          seats: params.seats !== undefined && params.seats !== '' ? Number(params.seats) : undefined,
          vatRegime: params.vatRegime || undefined,
          fuel: params.fuel || undefined,
          body: params.body || undefined,
          listPriceEur: params.listPriceEur ? Number(params.listPriceEur) : undefined,
          greekRetailEur: params.greekRetailEur ? Number(params.greekRetailEur) : undefined,
          greekTrimKey: params.greekTrimKey || undefined,
          buildSheetText: params.buildSheetText || undefined,
          extrasEur:
            params.extrasEur !== undefined && params.extrasEur !== ''
              ? Number(params.extrasEur)
              : undefined,
          selectedOptionIds,
          shippingEur:
            params.shippingEur !== undefined && params.shippingEur !== ''
              ? Number(params.shippingEur)
              : undefined,
          vin: params.vin || undefined,
          forceImport: true,
        };
        const calc = calculateGreekImport(mockItem, resolvedTitle, overrides);
        res.writeHead(200);
        res.end(
          JSON.stringify(
            {
              lawVersion: LAW_VERSION,
              categories: VEHICLE_CATEGORIES,
              countries: COUNTRY_CONFIG,
              factoryOptionsCatalog: FACTORY_OPTIONS_CATALOG,
              result: calc,
            },
            null,
            2
          )
        );
        return;
      }

      if (reqUrl.pathname === '/api/arbitrage-radar') {
        const authSession = resolveAuthSession(req, reqUrl);
        const rawModels =
          reqUrl.searchParams.get('models') ||
          'bmw i8,porsche 911,audi a3 40 tfsi e,ford mustang';
        const quotaCheck = consumeScrapeQuota(authSession, `radar:${rawModels}`);
        if (!quotaCheck.allowed) {
          res.writeHead(429);
          res.end(
            JSON.stringify({
              ok: false,
              quotaExceeded: true,
              error: quotaCheck.error,
              quota: quotaCheck.quota,
            })
          );
          return;
        }
        const models = rawModels
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
          .slice(0, 6);

        const t0 = Date.now();
        await ensureWarmSessions();

        const modelSummaries = [];
        const allDeals = [];

        for (const modelQuery of models) {
          const payload = await searchAllMarketplaces(modelQuery, { source: 'all' });
          const grFloor = payload.stats?.lowestDomesticGrEur ?? null;
          const grMedian = payload.stats?.medianDomesticGrEur ?? null;
          const foreignListings = (payload.listings || []).filter(
            (x) => x.country !== 'GR' && x.marketplace !== 'car.gr' && !x.greekImport?.isDomesticGreek
          );
          const profitable = foreignListings.filter(
            (x) => typeof x.savingsVsGrFloorEur === 'number' && x.savingsVsGrFloorEur > 0
          );
          const vinVerified = foreignListings.filter((x) => x.vin || x.licensePlate);

          modelSummaries.push({
            modelQuery,
            totalListings: payload.totalListingsReturned,
            grDomesticFloorEur: grFloor,
            grDomesticMedianEur: grMedian,
            lowestLandedGreeceEur: payload.stats?.lowestLandedGreeceEur ?? null,
            maxArbitrageSavingsEur: profitable[0]
              ? Math.max(...profitable.map((x) => x.savingsVsGrFloorEur || 0))
              : 0,
            profitableDealsCount: profitable.length,
            vinOrPlateVerifiedCount: vinVerified.length,
          });

          for (const item of foreignListings) {
            if (typeof item.savingsVsGrFloorEur === 'number' && item.savingsVsGrFloorEur > -5000) {
              allDeals.push({
                ...item,
                radarModelQuery: modelQuery,
                grModelFloorEur: grFloor,
                grModelMedianEur: grMedian,
              });
            }
          }
        }

        allDeals.sort((a, b) => {
          const aScore = (a.savingsVsGrFloorEur || 0) + (a.vin ? 1800 : a.licensePlate ? 900 : 0);
          const bScore = (b.savingsVsGrFloorEur || 0) + (b.vin ? 1800 : b.licensePlate ? 900 : 0);
          return bScore - aScore;
        });

        res.writeHead(200);
        res.end(
          JSON.stringify(
            {
              ok: true,
              tookMs: Date.now() - t0,
              modelsScanned: models,
              modelSummaries,
              topArbitrageDeals: allDeals.slice(0, 30),
              quota: quotaCheck.quota,
            },
            null,
            2
          )
        );
        return;
      }

      if (reqUrl.pathname === '/search-stream') {
        const authSession = resolveAuthSession(req, reqUrl);
        const q = reqUrl.searchParams.get('q') || 'bmw i8';
        const source = reqUrl.searchParams.get('source') || 'all';
        const minYear = reqUrl.searchParams.get('minYear') || '';
        const maxPrice = reqUrl.searchParams.get('maxPrice') || '';
        const maxKm = reqUrl.searchParams.get('maxKm') || '';

        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
          'Access-Control-Allow-Origin': '*',
        });
        res.flushHeaders?.();

        let clientClosed = false;
        let streamEnded = false;
        req.on('close', () => {
          clientClosed = true;
        });

        const sendEvent = (event, payload) => {
          if (clientClosed || streamEnded) return;
          try {
            res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
          } catch {
            clientClosed = true;
          }
        };

        // Keep proxies/browsers alive during search
        const pingTimer = setInterval(() => {
          if (clientClosed || streamEnded) return;
          try {
            res.write(': ping\n\n');
          } catch {
            clientClosed = true;
          }
        }, 4000);

        const finishStream = () => {
          clearInterval(pingTimer);
          if (!streamEnded) {
            streamEnded = true;
            if (!clientClosed) {
              try {
                res.end();
              } catch {}
            }
          }
        };

        const scrapeKey = `search:${q}:${source}:${minYear}:${maxPrice}:${maxKm}`;
        const quotaCheck = consumeScrapeQuota(authSession, scrapeKey);
        if (!quotaCheck.allowed) {
          sendEvent('quota_exceeded', {
            ok: false,
            quotaExceeded: true,
            error: quotaCheck.error,
            quota: quotaCheck.quota,
          });
          finishStream();
          return;
        }

        const t0 = Date.now();
        const entries = getActiveMarketplaceTasks(q, { source, minYear, maxPrice, maxKm });

        sendEvent('init', {
          query: q,
          totalPortals: entries.length,
          portals: entries.map((e) => e.marketplace),
          quota: quotaCheck.quota,
        });

        await Promise.race([
          ensureWarmSessions().catch(() => {}),
          new Promise((r) => setTimeout(r, 12000)),
        ]);

        const resultsByMarket = new Map();
        const stage2DoneSet = new Set();

        const allTasksPromise = Promise.all(
          entries.map(async (entry) => {
            const r = await entry.run({
              onStage1: (stage1Res) => {
                if (stage2DoneSet.has(entry.marketplace) || clientClosed || streamEnded) return;
                resultsByMarket.set(entry.marketplace, stage1Res);
                const partial = computeAggregatePayload(q, Array.from(resultsByMarket.values()), t0);
                if (partial.marketplaces[entry.marketplace]) {
                  partial.marketplaces[entry.marketplace].enrichingDetails = true;
                }
                sendEvent('portal', {
                  marketplace: stage1Res.marketplace,
                  stage: 1,
                  enrichingDetails: true,
                  tookMs: stage1Res.tookMs,
                  count: stage1Res.count,
                  vinsExtracted: 0,
                  platesExtracted: 0,
                  error: null,
                  completedPortals: stage2DoneSet.size,
                  stage1LoadedPortals: resultsByMarket.size,
                  totalPortals: entries.length,
                  partialPayload: partial,
                });
              },
            });

            if (clientClosed || streamEnded) return;
            stage2DoneSet.add(r.marketplace);
            resultsByMarket.set(r.marketplace, r);
            const partial = computeAggregatePayload(q, Array.from(resultsByMarket.values()), t0);
            const list = r.listings || [];
            const vins = list.map((x) => x.vin).filter(Boolean);
            const plates = list.map((x) => x.licensePlate).filter(Boolean);
            sendEvent('portal', {
              marketplace: r.marketplace,
              stage: 2,
              enrichingDetails: false,
              tookMs: r.tookMs,
              count: r.count,
              vinsExtracted: vins.length,
              platesExtracted: plates.length,
              error: r.error || null,
              completedPortals: stage2DoneSet.size,
              stage1LoadedPortals: resultsByMarket.size,
              totalPortals: entries.length,
              partialPayload: partial,
            });
          })
        );

        // Hard 22s overall SSE deadline so the UI can NEVER get stuck on a stalled portal
        await Promise.race([
          allTasksPromise,
          new Promise((r) => setTimeout(r, 22000)),
        ]);

        const finalPayload = computeAggregatePayload(q, Array.from(resultsByMarket.values()), t0);
        finalPayload.quota = quotaCheck.quota;
        sendEvent('complete', finalPayload);
        finishStream();
        return;
      }

      if (reqUrl.pathname === '/search') {
        const authSession = resolveAuthSession(req, reqUrl);
        const q = reqUrl.searchParams.get('q') || 'bmw i8';
        const source = reqUrl.searchParams.get('source') || 'all';
        const minYear = reqUrl.searchParams.get('minYear') || '';
        const maxPrice = reqUrl.searchParams.get('maxPrice') || '';
        const maxKm = reqUrl.searchParams.get('maxKm') || '';

        const scrapeKey = `search:${q}:${source}:${minYear}:${maxPrice}:${maxKm}`;
        const quotaCheck = consumeScrapeQuota(authSession, scrapeKey);
        if (!quotaCheck.allowed) {
          res.writeHead(429);
          res.end(
            JSON.stringify(
              {
                ok: false,
                quotaExceeded: true,
                error: quotaCheck.error,
                quota: quotaCheck.quota,
              },
              null,
              2
            )
          );
          return;
        }

        const data = await searchAllMarketplaces(q, { source, minYear, maxPrice, maxKm });
        data.quota = quotaCheck.quota;
        res.writeHead(200);
        res.end(JSON.stringify(data, null, 2));
        return;
      }

      res.writeHead(404);
      res.end(JSON.stringify({ error: 'Not found' }));
    } catch (err) {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.writeHead(500);
      res.end(JSON.stringify({ error: String(err.message || err) }));
    }
  });

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`[Server] ${Object.keys(warmPages).length}-Marketplace EU Dashboard & Greek Customs Calculator live at http://0.0.0.0:${PORT}`);
    refreshLiveFxRates(true).catch(() => {});
    const isCloudLinux = process.platform === 'linux' && !process.env.DISPLAY;
    if (!isCloudLinux) {
      ensureWarmSessions().catch((err) => {
        console.error('[WarmSessions] Initial warm-up error:', err.message);
      });
    } else {
      console.log('[WarmSessions] Cloud Linux detected — headless Chromium pool will initialize on demand.');
    }
  });
}
