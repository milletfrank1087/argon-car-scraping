import { execFileSync } from 'node:child_process';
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
  runPublicVinSweepItem,
  inspectListingPage,
  parseOlxAdvertDetail,
  parseSautoItemDetail,
  lookupDutchRdwByKenteken,
  lookupBelgianCarPass,
  lookupDanishDmrByVinOrPlate,
  lookupSwedishCarInfoByPlate,
  lookupGreekOpenCarByPlate,
  prewarmEuSafetyGate,
  prewarmGermanKbaRecalls,
  scanHtmlForVinAndSpecs,
  extractVinsFromText,
  detectDamagedOrSalvage,
  parseDisplacementCc,
  setFxRates,
} from './vin-decoder.mjs';

/**
 * STRICT EUROPEAN UNION (EU-27) MEMBER STATE REGISTRY
 * Explicitly EXCLUDES UK (GB/UK), Switzerland (CH), Norway (NO), Iceland (IS),
 * Turkey (TR), Serbia (RS), Ukraine (UA), US, etc. (non-EU customs tariff zones).
 */
export const EU27_COUNTRY_CODES = new Set([
  'AT', 'BE', 'BG', 'HR', 'CY', 'CZ', 'DK', 'EE', 'FI',
  'FR', 'DE', 'GR', 'HU', 'IE', 'IT', 'LV', 'LT', 'LU',
  'MT', 'NL', 'PL', 'PT', 'RO', 'SK', 'SI', 'ES', 'SE',
]);
export const RHD_EU27_COUNTRIES = new Set(['CY', 'MT', 'IE']);

const COUNTRY_NAME_OR_ALIAS_TO_ISO2 = {
  D: 'DE', DEU: 'DE', GERMANY: 'DE', DEUTSCHLAND: 'DE', ALLEMAGNE: 'DE', GERMANIA: 'DE', COUNTRY_GERMANY: 'DE',
  A: 'AT', AUT: 'AT', AUSTRIA: 'AT', OSTERREICH: 'AT', AUTRICHE: 'AT', COUNTRY_AUSTRIA: 'AT',
  B: 'BE', BEL: 'BE', BELGIUM: 'BE', BELGIEN: 'BE', BELGIQUE: 'BE', BELGIE: 'BE', COUNTRY_BELGIUM: 'BE',
  BG: 'BG', BGR: 'BG', BULGARIA: 'BG', BULGARIEN: 'BG', COUNTRY_BULGARIA: 'BG',
  HR: 'HR', HRV: 'HR', CROATIA: 'HR', KROATIEN: 'HR', HRVATSKA: 'HR', COUNTRY_CROATIA: 'HR',
  CY: 'CY', CYP: 'CY', CYPRUS: 'CY', ZYPERN: 'CY', COUNTRY_CYPRUS: 'CY',
  CZ: 'CZ', CZE: 'CZ', CZECHIA: 'CZ', 'CZECH REPUBLIC': 'CZ', TSCHECHIEN: 'CZ', COUNTRY_CZECHIA: 'CZ', COUNTRY_CZECH_REPUBLIC: 'CZ',
  DK: 'DK', DNK: 'DK', DENMARK: 'DK', DANEMARK: 'DK', DANMARK: 'DK', COUNTRY_DENMARK: 'DK',
  EE: 'EE', EST: 'EE', ESTONIA: 'EE', ESTLAND: 'EE', COUNTRY_ESTONIA: 'EE',
  FI: 'FI', FIN: 'FI', FINLAND: 'FI', FINNLAND: 'FI', SUOMI: 'FI', COUNTRY_FINLAND: 'FI',
  F: 'FR', FRA: 'FR', FRANCE: 'FR', FRANKREICH: 'FR', FRANCIA: 'FR', COUNTRY_FRANCE: 'FR',
  GR: 'GR', GRC: 'GR', GREECE: 'GR', GRIECHENLAND: 'GR', GRECE: 'GR', COUNTRY_GREECE: 'GR',
  HU: 'HU', HUN: 'HU', HUNGARY: 'HU', UNGARN: 'HU', MAGYARORSZAG: 'HU', COUNTRY_HUNGARY: 'HU',
  IE: 'IE', IRL: 'IE', IRELAND: 'IE', IRLAND: 'IE', COUNTRY_IRELAND: 'IE',
  I: 'IT', ITA: 'IT', ITALY: 'IT', ITALIEN: 'IT', ITALIA: 'IT', ITALIE: 'IT', COUNTRY_ITALY: 'IT',
  LV: 'LV', LVA: 'LV', LATVIA: 'LV', LETTLAND: 'LV', COUNTRY_LATVIA: 'LV',
  LT: 'LT', LTU: 'LT', LITHUANIA: 'LT', LITAUEN: 'LT', COUNTRY_LITHUANIA: 'LT',
  L: 'LU', LUX: 'LU', LUXEMBOURG: 'LU', LUXEMBURG: 'LU', COUNTRY_LUXEMBOURG: 'LU',
  MT: 'MT', MLT: 'MT', MALTA: 'MT', COUNTRY_MALTA: 'MT',
  NL: 'NL', NLD: 'NL', NETHERLANDS: 'NL', 'THE NETHERLANDS': 'NL', NIEDERLANDE: 'NL', NEDERLAND: 'NL', 'PAYS-BAS': 'NL', COUNTRY_NETHERLANDS: 'NL',
  PL: 'PL', POL: 'PL', POLAND: 'PL', POLEN: 'PL', POLOGNE: 'PL', POLSKA: 'PL', COUNTRY_POLAND: 'PL',
  P: 'PT', PRT: 'PT', PORTUGAL: 'PT', COUNTRY_PORTUGAL: 'PT',
  RO: 'RO', ROU: 'RO', ROMANIA: 'RO', RUMANIEN: 'RO', ROUMANIE: 'RO', COUNTRY_ROMANIA: 'RO',
  SK: 'SK', SVK: 'SK', SLOVAKIA: 'SK', SLOWAKEI: 'SK', SLOVENSKO: 'SK', COUNTRY_SLOVAKIA: 'SK',
  SI: 'SI', SVN: 'SI', SLOVENIA: 'SI', SLOWENIEN: 'SI', SLOVENIJA: 'SI', COUNTRY_SLOVENIA: 'SI',
  E: 'ES', ESP: 'ES', SPAIN: 'ES', SPANIEN: 'ES', ESPANA: 'ES', ESPAGNE: 'ES', COUNTRY_SPAIN: 'ES',
  S: 'SE', SWE: 'SE', SWEDEN: 'SE', SCHWEDEN: 'SE', SVERIGE: 'SE', SUEDE: 'SE', COUNTRY_SWEDEN: 'SE',
  // Explicit non-EU countries mapped cleanly so they are always rejected!
  UK: 'GB', GB: 'GB', GBR: 'GB', 'UNITED KINGDOM': 'GB', 'GREAT BRITAIN': 'GB', ENGLAND: 'GB', COUNTRY_UNITED_KINGDOM: 'GB',
  CH: 'CH', CHE: 'CH', SWITZERLAND: 'CH', SCHWEIZ: 'CH', SUISSE: 'CH', SVIZZERA: 'CH', COUNTRY_SWITZERLAND: 'CH',
  NO: 'NO', NOR: 'NO', NORWAY: 'NO', NORWEGEN: 'NO', NORGE: 'NO', COUNTRY_NORWAY: 'NO',
  US: 'US', USA: 'US', 'UNITED STATES': 'US', COUNTRY_USA: 'US',
  CA: 'CA', CANADA: 'CA', JP: 'JP', JAPAN: 'JP', TR: 'TR', TURKEY: 'TR', RU: 'RU', RUSSIA: 'RU',
  UA: 'UA', UKRAINE: 'UA', RS: 'RS', SERBIA: 'RS', IS: 'IS', ICELAND: 'IS', LI: 'LI', LIECHTENSTEIN: 'LI',
  AD: 'AD', ANDORRA: 'AD', MC: 'MC', MONACO: 'MC', SM: 'SM', AE: 'AE', UAE: 'AE', AU: 'AU', AUSTRALIA: 'AU',
};

export function normalizeEuCountryCode(raw = '') {
  const s = String(raw || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toUpperCase()
    .replace(/\s+/g, ' ');
  if (!s) return '';
  if (EU27_COUNTRY_CODES.has(s)) return s;
  if (COUNTRY_NAME_OR_ALIAS_TO_ISO2[s]) return COUNTRY_NAME_OR_ALIAS_TO_ISO2[s];
  if (s === 'EU') return 'EU';
  return s;
}

const NON_EU_HOST_RE = /\.(?:co\.uk|uk|ch|no|us|ca|jp|ru|ua|tr|rs|ba|al|mk|me|is|li|au|ae)(?:\/|$)/i;

export function isEu27Listing(item) {
  if (!item) return false;
  if (item.url && NON_EU_HOST_RE.test(String(item.url))) return false;
  const cc = normalizeEuCountryCode(item.country || '');
  if (cc && cc !== 'EU') {
    if (!EU27_COUNTRY_CODES.has(cc)) return false;
    item.country = cc;
    if (RHD_EU27_COUNTRIES.has(cc)) item.isRhdMarket = true;
    return true;
  }
  // If country is generic 'EU' (e.g. un-tagged pan-EU item), ensure location text doesn't indicate CH/UK/NO/US
  const loc = String(item.location || '').toUpperCase();
  if (/\b(?:CH|SWITZERLAND|SCHWEIZ|SUISSE|UK|GB|UNITED KINGDOM|ENGLAND|LONDON|NO|NORWAY|NORGE|OSLO|USA|UNITED STATES)\b/.test(loc)) {
    return false;
  }
  return true;
}

const MODEL_GENERATION_RULES = {
  corvette: {
    c8: { minYear: 2020, maxYear: 2030, conflicts: ['c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7'] },
    c7: { minYear: 2014, maxYear: 2019, conflicts: ['c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c8'] },
    c6: { minYear: 2005, maxYear: 2013, conflicts: ['c1', 'c2', 'c3', 'c4', 'c5', 'c7', 'c8'] },
    c5: { minYear: 1997, maxYear: 2004, conflicts: ['c1', 'c2', 'c3', 'c4', 'c6', 'c7', 'c8'] },
    c4: { minYear: 1984, maxYear: 1996, conflicts: ['c1', 'c2', 'c3', 'c5', 'c6', 'c7', 'c8'] },
    c3: { minYear: 1968, maxYear: 1982, conflicts: ['c1', 'c2', 'c4', 'c5', 'c6', 'c7', 'c8'] },
    c2: { minYear: 1963, maxYear: 1967, conflicts: ['c1', 'c3', 'c4', 'c5', 'c6', 'c7', 'c8'] },
    c1: { minYear: 1953, maxYear: 1962, conflicts: ['c2', 'c3', 'c4', 'c5', 'c6', 'c7', 'c8'] },
  },
  911: {
    992: { minYear: 2019, maxYear: 2030, conflicts: ['964', '993', '996', '997', '991'] },
    991: { minYear: 2012, maxYear: 2020, conflicts: ['964', '993', '996', '997', '992'] },
    997: { minYear: 2005, maxYear: 2013, conflicts: ['964', '993', '996', '991', '992'] },
    996: { minYear: 1998, maxYear: 2005, conflicts: ['964', '993', '997', '991', '992'] },
    993: { minYear: 1994, maxYear: 1998, conflicts: ['964', '996', '997', '991', '992'] },
    964: { minYear: 1989, maxYear: 1994, conflicts: ['993', '996', '997', '991', '992'] },
  },
  golf: {
    mk8: { minYear: 2020, maxYear: 2030, conflicts: ['mk4', 'mk5', 'mk6', 'mk7', 'vii', 'vi'] },
    mk7: { minYear: 2013, maxYear: 2020, conflicts: ['mk4', 'mk5', 'mk6', 'mk8', 'viii'] },
    mk6: { minYear: 2008, maxYear: 2013, conflicts: ['mk4', 'mk5', 'mk7', 'mk8', 'viii'] },
    mk5: { minYear: 2003, maxYear: 2009, conflicts: ['mk4', 'mk6', 'mk7', 'mk8', 'viii'] },
    mk4: { minYear: 1997, maxYear: 2004, conflicts: ['mk5', 'mk6', 'mk7', 'mk8', 'viii'] },
    '8': { minYear: 2020, maxYear: 2030, conflicts: ['mk5', 'mk6', 'mk7', 'vii', 'vi'] },
    '7': { minYear: 2013, maxYear: 2020, conflicts: ['mk5', 'mk6', 'mk8', 'viii'] },
  },
  m3: {
    g80: { minYear: 2021, maxYear: 2030, conflicts: ['e30', 'e36', 'e46', 'e90', 'e92', 'f80'] },
    f80: { minYear: 2014, maxYear: 2019, conflicts: ['e30', 'e36', 'e46', 'e90', 'e92', 'g80'] },
    e92: { minYear: 2007, maxYear: 2013, conflicts: ['e30', 'e36', 'e46', 'f80', 'g80'] },
    e90: { minYear: 2007, maxYear: 2013, conflicts: ['e30', 'e36', 'e46', 'f80', 'g80'] },
    e46: { minYear: 2000, maxYear: 2006, conflicts: ['e30', 'e36', 'e90', 'e92', 'f80', 'g80'] },
    e36: { minYear: 1992, maxYear: 1999, conflicts: ['e30', 'e46', 'e90', 'e92', 'f80', 'g80'] },
    e30: { minYear: 1986, maxYear: 1991, conflicts: ['e36', 'e46', 'e90', 'e92', 'f80', 'g80'] },
  },
  m4: {
    g82: { minYear: 2021, maxYear: 2030, conflicts: ['f82', 'f83'] },
    f82: { minYear: 2014, maxYear: 2020, conflicts: ['g82', 'g83'] },
  },
};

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
  dwaBrands: new Map(),
  dwaModels: new Map(),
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
 * Extracts 4-digit year (1950..currentYear+1) from registration/title strings like "09/2018", "EZ 06/2024", "MY2026", "2019"
 */
function parseYear(str, fallback = null) {
  if (!str) return fallback;
  const maxYear = new Date().getFullYear() + 1;
  const s = String(str);
  const m = s.match(/(?:\b(?:MY|MJ|EZ|BJ)\s*[-/:]?\s*|\b)(19[5-9]\d|20[0-2]\d)\b/i);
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

const QUERY_NOISE_WORDS = new Set([
  'car', 'cars', 'auto', 'autos', 'voiture', 'voitures', 'wagen', 'pkw', 'kfz',
  'vehicle', 'vehicles', 'used', 'gebraucht', 'occasion', 'occasions', 'secondhand',
  'autokinita', 'autokinito',
]);

/**
 * Splits ANY free-text vehicle query ("bmw i8 roadster", "vw golf gti", "mercedes c200", "bmw 320d",
 * "porsche 911 gt3 rs", "toyota yaris hybrid", "bmw r 1250 gs", "range rover sport", "golf gti", "smart cars")
 * into universal portal-routing & matching metadata while preserving all legacy fields.
 */
export function parseMakeModelQuery(query) {
  const rawInput = String(query || '').trim();
  const rawTokensAll = rawInput.split(/\s+/).filter(Boolean);
  // Strip generic vehicle noise tokens ("smart cars" -> "smart", "used porsche" -> "porsche") when real tokens remain
  const filteredTokens = rawTokensAll.filter((t) => {
    const n = normalizeAscii(t);
    return !QUERY_NOISE_WORDS.has(n) && n !== 'αυτοκινητα' && n !== 'αυτοκινητο';
  });
  const rawTokens = filteredTokens.length > 0 ? filteredTokens : rawTokensAll;
  const rawClean = rawTokens.join(' ');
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
      cochesSlug = `mercedes-${COCHES_MERCEDES_CLASS_MAP[cls] || cls}`;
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

  // Detect known generation modifier (e.g., "corvette c8" -> minYear 2020, rejects C7/C6/C5!)
  let generationRule = null;
  const modelGenTable = MODEL_GENERATION_RULES[baseModelSlug];
  if (modelGenTable) {
    for (const tok of trimTokens) {
      const rule = modelGenTable[String(tok || '').toLowerCase()];
      if (rule) {
        generationRule = { token: String(tok).toLowerCase(), ...rule };
        break;
      }
    }
  }

  return {
    raw: rawClean,
    makeSlug,
    modelSlug,
    baseModelSlug,
    as24ModelSlug,
    cochesSlug,
    trimTokens,
    generationRule,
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

  // Reject dealer "Wanted / WTB", bare engines/spare parts, accessories, car rentals, and monthly lease/installment down-payment ads
  if (
    /\b(uw\s+[\w\s-]{1,20}\s+verkopen\?|wij\s+kopen|auto\s+inkoop|inkoop\s+van|gezocht\s*:|wir\s+kaufen\s+ihren|skup\s+aut|vykup\s+(?:aut|vozidel|moto)|koupim\s+|kupim\s+|shanim\s+|szukam\s+|ersatzteil\w*|nur\s+teile|ricambi|na\s+nahradni\s+dily|na\s+dily|prodam\s+dily|dily\s+z\s+vozu|rozprodam|na\s+czesci|rozpredam|nahradne\s+diely|diely\s+na|motor\s+benzinovy|motor\s+naftovy|motor\s+s\s+prevodovkou|nastrojeny\s+motor|kompletni\s+motor|prodam\s+motor|holomotor|blok\s+motoru|hlava\s+valcu|prevodovka|turbodmychadlo|vstrikovac\w*|alternator\w*|ridici\s+jednotka|dpf\s+filtr|silnik\s+benzynowy|skrzynia\s+biegow|motor\s+po\s+g\.?o\.?|motor\s+engine|engine\s+complete|complete\s+engine|bare\s+engine|short\s+block|ersatzmotor|austauschmotor|gebrauchtmotor|motor\s+komplett|getriebe\s+komplett|spare\s+parts?|for\s+parts|onderdelen|leasingubernahme|monatliche\s+rate|rate\s+ab|na\s+prenajom|k\s+pronajmu|pronajem\s+vozu|na\s+splatky|prevzeti\s+leasingu|postoupeni\s+leasingu|odstupne|akontace|na\s+raty|wynajem\s+dlugoterminowy|vermietung|zu\s+vermieten)\b/i.test(
      titleNorm
    )
  ) {
    return false;
  }
  // Reject motorcycle/car accessories (exhausts, panniers, seats, wheels, bumpers) when priced like parts
  if (
    item.priceEur < 6000 &&
    /\b(komplet\s+kola|alu\s+kola|zimni\s+kola|letni\s+kola|sada\s+kol|komplettradsatz|komplettrader|felgensatz|wheel\s+set|set\s+of\s+(?:4\s+)?(?:wheels|rims|tires)|cerchi\s+in\s+lega|jantes\s+alu)\b/i.test(
      titleNorm
    )
  ) {
    return false;
  }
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

  // Enforce generation boundaries (e.g. "corvette c8" rejects 2016 C7 & 2008 C6 while keeping 2022 Corvette Stingray!)
  if (parsed.generationRule) {
    const { token: genTok, minYear: genMinY, maxYear: genMaxY, conflicts = [] } = parsed.generationRule;
    for (const cTok of conflicts) {
      const cRe = new RegExp(`(?<![a-z0-9])${cTok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-z0-9])`, 'i');
      if (cRe.test(titleNorm)) return false;
    }
    const itemYear = Number(item.year || parseYear(item.registration) || 0);
    const hasGenTok = new RegExp(`(?<![a-z0-9])${genTok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-z0-9])`, 'i').test(titleNorm);
    if (itemYear >= 1950) {
      if (genMinY && itemYear < genMinY && !hasGenTok) return false;
      if (genMaxY && itemYear > genMaxY && !hasGenTok) return false;
      // Even if title says C8, a 2014 car cannot be a C8 (typo/spam)
      if (genMinY && itemYear < genMinY - 1) return false;
    } else if (!hasGenTok) {
      return false;
    }
  }

  // Enforce distinctive trim/drivetrain tokens (so "vw golf gti" rejects Golf 1.0i/1.5 eTSI/Golf R/GTE,
  // "porsche 911 gt3" rejects base Carrera, "toyota yaris hybrid" requires hybrid!)
  for (const tok of trimTokens) {
    if (!tok) continue;
    const low = tok.toLowerCase();
    if (parsed.generationRule && low === parsed.generationRule.token) continue;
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

// 3-Tier Priority Outbound HTTP Gate (v7.6 Anti-Saturation Scheduler for 106 Portals):
// - Stage 1 ('high' = Page 1, 'page2' = Pagination Pages 2-4) is capped at 44 sockets so Contabo VPS
//   smoothly runs 2-3 fast waves with zero DNS/TLS SYN saturation during 106-portal fan-outs.
// - Strict 'high'-First Gate: 'page2' requests NEVER acquire a socket while ANY 'high' request is
//   queued OR while stage1HighActive > 14 — guaranteeing all ~106 portals' Page-1 fetches finish
//   cleanly before multi-page pagination floods the freed sockets.
// - Stage 2 ('medium' / 'low' detail VIN/plate enrichment) is capped at 18 sockets.
// - Deadline-aware queue acquisition + Promise.race hard timeout + finally release make slot leaks
//   or >deadlineMs hangs mathematically impossible.
const STAGE1_MAX_CONCURRENCY = 44;
const STAGE2_MAX_CONCURRENCY = 18;
const PAGE2_HIGH_GATE_THRESHOLD = 14;
let stage1HighActive = 0;
let stage1Page2Active = 0;
let stage2Active = 0;
const globalHttpHighQueue = [];
const globalHttpPage2Queue = [];
const globalHttpMediumQueue = [];
const globalHttpLowQueue = [];

function drainStage1Queues() {
  while (stage1HighActive + stage1Page2Active < STAGE1_MAX_CONCURRENCY && globalHttpHighQueue.length > 0) {
    const entry = globalHttpHighQueue.shift();
    stage1HighActive++;
    if (!entry.grant()) stage1HighActive = Math.max(0, stage1HighActive - 1);
  }
  while (
    stage1HighActive + stage1Page2Active < STAGE1_MAX_CONCURRENCY &&
    globalHttpHighQueue.length === 0 &&
    stage1HighActive <= PAGE2_HIGH_GATE_THRESHOLD &&
    globalHttpPage2Queue.length > 0
  ) {
    const entry = globalHttpPage2Queue.shift();
    stage1Page2Active++;
    if (!entry.grant()) stage1Page2Active = Math.max(0, stage1Page2Active - 1);
  }
}

function acquireGlobalHttpSlot(priority = 'high', deadlineMs = 0) {
  if (priority === 'high') {
    if (stage1HighActive + stage1Page2Active < STAGE1_MAX_CONCURRENCY) {
      stage1HighActive++;
      return Promise.resolve(true);
    }
  } else if (priority === 'page2') {
    if (
      stage1HighActive + stage1Page2Active < STAGE1_MAX_CONCURRENCY &&
      globalHttpHighQueue.length === 0 &&
      stage1HighActive <= PAGE2_HIGH_GATE_THRESHOLD
    ) {
      stage1Page2Active++;
      return Promise.resolve(true);
    }
  } else if (stage2Active < STAGE2_MAX_CONCURRENCY) {
    stage2Active++;
    return Promise.resolve(true);
  }
  const rem = deadlineMs ? deadlineMs - Date.now() - 350 : 0;
  if (deadlineMs && rem <= 0) return Promise.resolve(false);
  return new Promise((resolve) => {
    const q =
      priority === 'high'
        ? globalHttpHighQueue
        : priority === 'page2'
          ? globalHttpPage2Queue
          : priority === 'medium'
            ? globalHttpMediumQueue
            : globalHttpLowQueue;
    let settled = false;
    const entry = {
      grant: () => {
        if (settled) return false;
        settled = true;
        if (entry.timer) clearTimeout(entry.timer);
        resolve(true);
        return true;
      },
      timer: null,
    };
    if (deadlineMs) {
      entry.timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        const idx = q.indexOf(entry);
        if (idx !== -1) q.splice(idx, 1);
        resolve(false);
      }, rem);
    }
    q.push(entry);
  });
}

function releaseGlobalHttpSlot(priority = 'high') {
  if (priority === 'high') {
    stage1HighActive = Math.max(0, stage1HighActive - 1);
    drainStage1Queues();
  } else if (priority === 'page2') {
    stage1Page2Active = Math.max(0, stage1Page2Active - 1);
    drainStage1Queues();
  } else {
    while (globalHttpMediumQueue.length > 0) {
      if (globalHttpMediumQueue.shift().grant()) return;
    }
    while (globalHttpLowQueue.length > 0) {
      if (globalHttpLowQueue.shift().grant()) return;
    }
    stage2Active = Math.max(0, stage2Active - 1);
  }
}

/**
 * Fast pooled native Node HTTP text fetch (bypasses Playwright CDP serialization overhead)
 * with realistic Chrome browser headers, dual-pool priority gate, hard Promise.race deadline guard, and zero slot leaks.
 */
async function fetchTextFast(url, { timeoutMs = 4500, headers = {}, retries = 0, priority = 'high', deadlineMs = 0 } = {}) {
  const mergedHeaders = { ...DEFAULT_BROWSER_HEADERS, ...headers };
  let lastResult = { ok: false, status: 0, text: '', error: 'fetch_failed' };
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (deadlineMs && deadlineMs - Date.now() < 450) {
      return { ok: false, status: 0, text: '', error: 'deadline_exceeded' };
    }
    const acquired = await acquireGlobalHttpSlot(priority, deadlineMs);
    if (!acquired) {
      return { ok: false, status: 0, text: '', error: 'deadline_exceeded' };
    }
    const effectiveTimeout = deadlineMs ? Math.max(300, Math.min(timeoutMs, deadlineMs - Date.now() - 120)) : timeoutMs;
    const ctrl = new AbortController();
    let timer = null;
    let hardTimer = null;
    try {
      timer = setTimeout(() => ctrl.abort(), effectiveTimeout);
      const outcome = await Promise.race([
        (async () => {
          const r = await fetch(url, { signal: ctrl.signal, headers: mergedHeaders });
          if (r.ok) {
            const text = await r.text();
            return { ok: true, status: r.status, text };
          }
          try { r.body?.cancel?.(); } catch {}
          return { ok: false, status: r.status, text: '' };
        })(),
        new Promise((resolve) => {
          hardTimer = setTimeout(() => {
            try { ctrl.abort(); } catch {}
            resolve({ ok: false, status: 0, text: '', error: 'hard_timeout' });
          }, effectiveTimeout + 280);
        }),
      ]);
      if (outcome.ok) return outcome;
      lastResult = outcome;
      // Do not retry 404/403/401/400 (deterministic client/WAF responses)
      if (outcome.status >= 400 && outcome.status < 500 && outcome.status !== 429 && outcome.status !== 408) {
        return lastResult;
      }
    } catch (e) {
      lastResult = { ok: false, status: 0, text: '', error: e.message };
    } finally {
      if (timer) clearTimeout(timer);
      if (hardTimer) clearTimeout(hardTimer);
      releaseGlobalHttpSlot(priority);
    }
    if (attempt < retries && (!deadlineMs || deadlineMs - Date.now() > 1200)) {
      await new Promise((r) => setTimeout(r, 220 + attempt * 280));
    }
  }
  return lastResult;
}

async function fetchJsonFast(url, { timeoutMs = 4500, headers = {}, retries = 0, priority = 'high', deadlineMs = 0 } = {}) {
  const res = await fetchTextFast(url, {
    timeoutMs,
    retries,
    priority,
    deadlineMs,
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

// Strictly uncached: every search fetches fresh listing detail pages so prices, VINs & availability are never stale.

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
  if (scanned.mileageKm && (!item.mileageKm || item.country === 'SE')) {
    // Swedish Blocket/Bytbil detail pages provide exact Miltal * 10 km
    if (!item.mileageKm || (item.country === 'SE' && scanned.mileageKm > item.mileageKm * 5)) {
      item.mileageKm = scanned.mileageKm;
      item.mileageFormatted = `${scanned.mileageKm.toLocaleString('en-US')} km`;
      item._needsImportRecalc = true;
    }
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

async function enrichPortalListingsWithDetails(page, listings, maxItems = 14, { concurrency = 6, timeoutMs = 4200, deadlineMs = Date.now() + 9500, priority = 'low' } = {}) {
  if (!Array.isArray(listings) || listings.length === 0) return;
  if (deadlineMs - Date.now() < 600) return;
  const eligible = listings.filter((x) => x.url && /^https?:\/\//i.test(x.url));
  if (eligible.length === 0) return;

  // Prioritize highest-value enrichment candidates:
  // 1) Countries with structured plate/Car-Pass/VIN registries (NL, BE, CZ, SK, ES, IT)
  // 2) Lower asking price (most likely top arbitrage deals shown at the top of the grid!)
  const HIGH_YIELD_COUNTRIES = new Set(['NL', 'BE', 'CZ', 'SK', 'ES', 'IT', 'SE', 'DK']);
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

  const uncachedTargets = targets;
  if (uncachedTargets.length === 0) return;

  try {
    const fallbackUrls = [];
    const htmlByUrl = {};

    // Fast pooled native Node HTTP fetch first (priority='low' so Stage 1 search pages never starve,
    // strictly time-budgeted by deadlineMs so enrichment NEVER triggers the 15s portal hard timeout!)
    await mapWithConcurrency(uncachedTargets, concurrency, async (item) => {
      const rem = deadlineMs - Date.now();
      if (rem < 650) return;
      const res = await fetchTextFast(item.url, { timeoutMs: Math.min(timeoutMs, rem - 250), retries: 0, priority, deadlineMs });
      if (res.ok && res.text.length > 1500) {
        htmlByUrl[item.url] = res.text;
      } else if (res.status === 403 || res.status === 429) {
        fallbackUrls.push(item.url);
      }
    });

    // Optional fallback through warm Playwright page only if native fetch was blocked (403/429) and budget remains
    if (fallbackUrls.length > 0 && deadlineMs - Date.now() > 1600 && page && !page.isClosed()) {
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
    const pendingDkDmr = [];
    const pendingSeCarInfo = [];
    const pendingGrOpenCar = [];

    await mapWithConcurrency(uncachedTargets, Math.min(concurrency, 6), async (item) => {
      const html = htmlByUrl[item.url];
      const scanned = html ? await scanHtmlForVinAndSpecs(html) : (item.carPassUrl ? { carPassUrl: item.carPassUrl } : null);
      if (!scanned) return;
      // Swedish Miltal -> km & Regnr extraction (bytbil.com / blocket.se)
      if (html && item.country === 'SE') {
        const milM = html.match(/Miltal<\/dt>\s*<dd[^>]*>([\d\s\u00a0.]+)\s*mil/i);
        if (milM) {
          const mils = Number(milM[1].replace(/[^\d]/g, ''));
          if (mils > 0 && mils < 90000) scanned.mileageKm = mils * 10;
        }
        if (!scanned.licensePlate) {
          const seRegM = html.match(/Regnr<\/dt>\s*<dd[^>]*>\s*([A-Z]{3}\s*\d{2}[A-Z0-9])\s*<\/dd>/i);
          if (seRegM) scanned.licensePlate = seRegM[1].replace(/\s+/g, '').toUpperCase();
        }
      }
      // Finnish Rekisterinumero extraction (autotalli.com)
      if (html && item.country === 'FI' && !scanned.licensePlate) {
        const fiRegM = html.match(/Rekisterinumero<\/div>\s*<div[^>]*>\s*([A-Z]{2,3}-\d{1,3})\s*<\/div>/i);
        if (fiRegM) scanned.licensePlate = fiRegM[1].trim().toUpperCase();
      }
      // Autoplius.lt masks last 9 chars of VIN behind an interactive button; flag honestly without bypassing
      if (html && item.marketplace === 'autoplius.lt' && !scanned.vin && /js-show-vin/i.test(html)) {
        scanned.vinHiddenByPortal = true;
      }
      scannedByUrl.set(item.url, { item, html, scanned });

      const plate = scanned.licensePlate || item.licensePlate;
      if (plate && (item.country === 'NL' || item.marketplace === 'marktplaats.nl' || item.marketplace === 'autotrader.nl' || item.marketplace === 'autotrack.nl' || item.marketplace === 'gaspedaal.nl')) {
        pendingRdw.push({ item, scanned, nlPlate: plate });
      }
      if (plate && item.country === 'DK' && !(scanned.vin || item.vin)) {
        pendingDkDmr.push({ item, scanned, dkPlate: plate });
      }
      if (plate && item.country === 'SE' && !(scanned.vin || item.vin)) {
        pendingSeCarInfo.push({ item, scanned, sePlate: plate });
      }
      if (plate && item.country === 'GR' && !(scanned.vin || item.vin)) {
        pendingGrOpenCar.push({ item, scanned, grPlate: plate });
      }
      const cpUrl = scanned.carPassUrl || item.carPassUrl;
      if (cpUrl) {
        pendingCarPass.push({ item, scanned, cpUrl });
      }
    });

    // Run external registry enrichments (NL RDW + BE Car-Pass + DK DMR + SE Car.info + GR OpenCar VIN Unlock) within remaining time budget
    if (deadlineMs - Date.now() > 700) {
      await Promise.all([
        pendingRdw.length > 0
          ? mapWithConcurrency(pendingRdw, 8, async ({ scanned, nlPlate }) => {
              if (deadlineMs - Date.now() < 500) return;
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
        pendingDkDmr.length > 0
          ? mapWithConcurrency(pendingDkDmr.slice(0, 26), 8, async ({ item, scanned, dkPlate }) => {
              if (deadlineMs - Date.now() < 500) return;
              const dmr = await lookupDanishDmrByVinOrPlate({ licensePlate: dkPlate, country: 'DK' });
              if (dmr) {
                if (dmr.vin && !scanned.vin) {
                  scanned.vin = dmr.vin;
                  scanned.decodedVin = await decodeVin(dmr.vin, item.year, { fastLocal: true });
                }
                if (dmr.firstRegDate && !scanned.registrationFullDate) scanned.registrationFullDate = dmr.firstRegDate;
              }
            })
          : Promise.resolve(),
        pendingSeCarInfo.length > 0
          ? mapWithConcurrency(pendingSeCarInfo.slice(0, 12), 4, async ({ item, scanned, sePlate }) => {
              if (deadlineMs - Date.now() < 600) return;
              const ci = await lookupSwedishCarInfoByPlate(sePlate);
              if (ci) {
                if (ci.vin && !scanned.vin) {
                  scanned.vin = ci.vin;
                  scanned.decodedVin = await decodeVin(ci.vin, item.year, { fastLocal: true });
                }
              }
            })
          : Promise.resolve(),
        pendingGrOpenCar.length > 0
          ? mapWithConcurrency(pendingGrOpenCar.slice(0, 2), 1, async ({ item, scanned, grPlate }) => {
              if (deadlineMs - Date.now() < 600) return;
              const gr = await lookupGreekOpenCarByPlate(grPlate, { country: 'GR' });
              if (gr) {
                if (gr.vin && !scanned.vin) {
                  scanned.vin = gr.vin;
                  scanned.decodedVin = await decodeVin(gr.vin, item.year, { fastLocal: true });
                }
                if (gr.odometerKm != null && scanned.mileageKm == null) scanned.mileageKm = gr.odometerKm;
                if (gr.engineCc && !scanned.cc) scanned.cc = gr.engineCc;
              }
            })
          : Promise.resolve(),
        pendingCarPass.length > 0
          ? mapWithConcurrency(pendingCarPass.slice(0, 12), 8, async ({ scanned, cpUrl }) => {
              if (deadlineMs - Date.now() < 500) return;
              const cp = await lookupBelgianCarPass(cpUrl);
              if (cp?.active) {
                scanned.carPass = cp;
                if (cp.co2 != null && scanned.co2 == null) scanned.co2 = cp.co2;
                if (cp.registration && !scanned.registration) scanned.registration = cp.registration;
              }
            })
          : Promise.resolve(),
      ]);
    }

    for (const { item, scanned } of scannedByUrl.values()) {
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
const CLOUD_IDLE_SLEEP_MS = 30 * 60 * 1000;

// ============================================================================
// ULTRA-LEAN RESIDENTIAL PROXY WORKER (Strictly scoped to 4 datacenter-blocked portals)
// - Activated ONLY when RESIDENTIAL_PROXY_URL env var is set.
// - All 74 zero-WAF EU-27 portals remain 100% direct (0 proxy bytes spent!).
// - Boots a single Chromium tab on https://www.car.gr/robots.txt (0.7 KB!) with
//   a strict 4-host allowlist (car.gr/api, hades.subito.it, api.wallapop.com,
//   www.willhaben.at) and live CDP compressed wire-byte accounting.
// ============================================================================
let proxyBrowser = null;
let proxyContext = null;
let proxyPage = null;
let proxyCdp = null;
let proxyInitPromise = null;
let proxyIdleTimer = null;
let proxyLastRotationAt = 0;
let proxyCarGrOriginReady = false;
let proxySessionDiagnostic = 'disabled (RESIDENTIAL_PROXY_URL not set)';
const PROXY_IDLE_SLEEP_MS = 10 * 60 * 1000;

const proxyBandwidthStats = {
  bootCount: 0,
  sessionRotations: 0,
  totalRequests: 0,
  totalWireBytes: 0,
  lastError: null,
  byPortal: {
    'car.gr': { reqs: 0, wireBytes: 0 },
    'subito.it': { reqs: 0, wireBytes: 0 },
    'wallapop.com': { reqs: 0, wireBytes: 0 },
    'willhaben.at': { reqs: 0, wireBytes: 0 },
  },
};

const PROXY_ALLOWED_API_RE =
  /^https:\/\/(?:www\.car\.gr\/api\/|hades\.subito\.it\/|api\.wallapop\.com\/|www\.willhaben\.at\/)/i;

function portalKeyForProxyUrl(url) {
  const s = String(url || '').toLowerCase();
  if (s.includes('car.gr')) return 'car.gr';
  if (s.includes('subito.it')) return 'subito.it';
  if (s.includes('wallapop.com')) return 'wallapop.com';
  if (s.includes('willhaben.at')) return 'willhaben.at';
  return null;
}

export function parseResidentialProxyConfig(rawUrl = process.env.RESIDENTIAL_PROXY_URL) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return null;
  try {
    const normalized = /^[a-z0-9+.-]+:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
    const u = new URL(normalized);
    if (!u.hostname || !u.port) return null;
    return {
      protocol: u.protocol.replace(/:$/, '').toLowerCase(),
      host: u.hostname,
      port: u.port,
      server: `${u.protocol}//${u.hostname}:${u.port}`,
      username: decodeURIComponent(u.username || ''),
      password: decodeURIComponent(u.password || ''),
    };
  } catch {
    return null;
  }
}

export function isResidentialProxyEnabled() {
  return Boolean(parseResidentialProxyConfig());
}

function buildStickyProxyCredentials(cfg) {
  let password = cfg.password || '';
  if (/iproyal\.com$/i.test(cfg.host)) {
    const defaultCountry = String(process.env.RESIDENTIAL_PROXY_COUNTRY || 'gr').trim().toLowerCase();
    // Strip any prior _session-.../_lifetime-... so rotation gets a clean new residential IP
    const cleanPwd = password.replace(/_session-[^_]+/gi, '').replace(/_lifetime-[^_]+/gi, '');
    const withCountry = /_country-[a-z]{2}\b/i.test(cleanPwd)
      ? cleanPwd
      : defaultCountry
        ? `${cleanPwd}_country-${defaultCountry}`
        : cleanPwd;
    const sessId = crypto.randomBytes(4).toString('hex');
    password = `${withCountry}_session-${sessId}_lifetime-30m`;
  }
  return {
    server: cfg.server,
    ...(cfg.username ? { username: cfg.username } : {}),
    ...(password ? { password } : {}),
  };
}

export function getResidentialProxyStatus() {
  const cfg = parseResidentialProxyConfig();
  const diag =
    cfg && proxySessionDiagnostic.startsWith('disabled')
      ? `ready-lazy (0KB until first search via ${cfg.host}:${cfg.port})`
      : proxySessionDiagnostic;
  return {
    enabled: Boolean(cfg),
    endpoint: cfg ? `${cfg.host}:${cfg.port}` : null,
    active: Boolean(proxyPage && !proxyPage.isClosed()),
    carGrOriginReady: proxyCarGrOriginReady,
    diagnostic: diag,
    idleAutoSleepMinutes: Math.round(PROXY_IDLE_SLEEP_MS / 60000),
    bootCount: proxyBandwidthStats.bootCount,
    sessionRotations: proxyBandwidthStats.sessionRotations,
    totalRequests: proxyBandwidthStats.totalRequests,
    totalWireKb: Math.round((proxyBandwidthStats.totalWireBytes / 1024) * 10) / 10,
    totalWireMb: Math.round((proxyBandwidthStats.totalWireBytes / 1048576) * 1000) / 1000,
    lastError: proxyBandwidthStats.lastError,
    byPortal: Object.fromEntries(
      Object.entries(proxyBandwidthStats.byPortal).map(([k, v]) => [
        k,
        { reqs: v.reqs, wireKb: Math.round((v.wireBytes / 1024) * 10) / 10 },
      ])
    ),
  };
}

async function closeResidentialProxyBrowser(reason = 'shutdown') {
  if (proxyIdleTimer) {
    clearTimeout(proxyIdleTimer);
    proxyIdleTimer = null;
  }
  const b = proxyBrowser;
  proxyBrowser = null;
  proxyContext = null;
  proxyPage = null;
  proxyCdp = null;
  proxyCarGrOriginReady = false;
  if (b) {
    try {
      await b.close();
    } catch {}
    console.log(`[ResidentialProxy] Closed Chromium worker (${reason}).`);
  }
}

function touchProxyIdleTimer() {
  if (proxyIdleTimer) clearTimeout(proxyIdleTimer);
  proxyIdleTimer = setTimeout(() => {
    closeResidentialProxyBrowser('10m-idle-sleep').catch(() => {});
  }, PROXY_IDLE_SLEEP_MS);
  if (proxyIdleTimer.unref) proxyIdleTimer.unref();
}

async function ensureResidentialProxyPage(forceRotate = false) {
  const cfg = parseResidentialProxyConfig();
  if (!cfg) return null;
  touchProxyIdleTimer();

  if (proxyPage && !proxyPage.isClosed() && !forceRotate) {
    return proxyPage;
  }
  // Serialize ALL concurrent boot/rotate calls so parallel portals never launch duplicate browsers or kill each other!
  if (proxyInitPromise) {
    return proxyInitPromise;
  }
  if (forceRotate && Date.now() - proxyLastRotationAt < 12000 && proxyPage && !proxyPage.isClosed()) {
    return proxyPage;
  }

  proxyInitPromise = (async () => {
    const t0 = Date.now();
    // Keep any previous browser alive briefly so in-flight requests on sibling portals finish undisturbed!
    const retiringBrowser = proxyBrowser;
    if (forceRotate) {
      proxyLastRotationAt = Date.now();
      proxyBandwidthStats.sessionRotations += 1;
    } else if (retiringBrowser) {
      await closeResidentialProxyBrowser('reinit');
    }
    const scheduleRetireOld = (oldB) => {
      if (!oldB || oldB === proxyBrowser) return;
      const t = setTimeout(async () => {
        try { await oldB.close(); } catch {}
      }, 6500);
      if (t.unref) t.unref();
    };

    const launchArgs = [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--disable-software-rasterizer',
      '--disable-blink-features=AutomationControlled',
      '--disable-web-security',
      '--renderer-process-limit=1',
      '--disable-extensions',
      '--disable-background-networking',
      '--disable-sync',
      '--metrics-recording-only',
      '--mute-audio',
      '--no-first-run',
      '--window-size=1280,720',
    ];

    const isLinux = process.platform === 'linux';
    const launchCandidates = isLinux
      ? [
          { channel: 'chromium', headless: true },
          ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH && fs.existsSync(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH)
            ? [{ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, headless: true, extraArgs: ['--headless=new'] }]
            : []),
          { headless: true, extraArgs: ['--headless=new'] },
        ]
      : [
          { channel: 'chrome', headless: true, extraArgs: ['--headless=new'] },
          { channel: 'msedge', headless: true, extraArgs: ['--headless=new'] },
          { channel: 'chromium', headless: true },
          { headless: true, extraArgs: ['--headless=new'] },
        ];

    const maxBootAttempts = 2;
    let lastBootErr = null;
    for (let attempt = 0; attempt < maxBootAttempts; attempt++) {
      const proxyAuth = buildStickyProxyCredentials(cfg);
      let launched = null;
      let launchedKind = '';
      for (const cand of launchCandidates) {
        try {
          launched = await chromium.launch({
            headless: cand.headless,
            ...(cand.channel ? { channel: cand.channel } : {}),
            ...(cand.executablePath ? { executablePath: cand.executablePath } : {}),
            args: [...launchArgs, ...(cand.extraArgs || [])],
            proxy: proxyAuth,
          });
          launchedKind = cand.channel || cand.executablePath || 'bundled';
          break;
        } catch (e) {
          lastBootErr = String(e.message || e).slice(0, 120);
        }
      }
      if (!launched) {
        proxySessionDiagnostic = `launch-failed (${lastBootErr || 'no chromium'})`;
        proxyBandwidthStats.lastError = proxySessionDiagnostic;
        return null;
      }

      const ver = launched.version();
      const osToken = isLinux ? 'X11; Linux x86_64' : process.platform === 'darwin' ? 'Macintosh; Intel Mac OS X 10_15_7' : 'Windows NT 10.0; Win64; x64';
      const cleanUa = `Mozilla/5.0 (${osToken}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${ver} Safari/537.36`;

      const ctx = await launched.newContext({
        userAgent: cleanUa,
        locale: 'en-US',
        viewport: { width: 1280, height: 720 },
        serviceWorkers: 'block',
      });
      await ctx.addInitScript(() => {
        Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
      });

      // STRICT 4-HOST ALLOWLIST: zero images, CSS, JS bundles, fonts, or trackers ever cross the paid proxy!
      await ctx.route('**/*', (route) => {
        const req = route.request();
        const rt = req.resourceType();
        const url = req.url();
        if (rt === 'document' && (url === 'https://www.car.gr/robots.txt' || url === 'about:blank')) {
          return route.continue();
        }
        if ((rt === 'fetch' || rt === 'xhr') && PROXY_ALLOWED_API_RE.test(url)) {
          return route.continue();
        }
        return route.abort();
      });

      const page = await ctx.newPage();
      const cdp = await ctx.newCDPSession(page);
      await cdp.send('Network.enable');
      const reqPortalMap = new Map();
      cdp.on('Network.requestWillBeSent', (ev) => {
        const pk = portalKeyForProxyUrl(ev?.request?.url);
        if (pk) reqPortalMap.set(ev.requestId, pk);
        if (reqPortalMap.size > 500) {
          const first = reqPortalMap.keys().next().value;
          reqPortalMap.delete(first);
        }
      });
      cdp.on('Network.loadingFinished', (ev) => {
        const b = Number(ev?.encodedDataLength || 0);
        const pk = reqPortalMap.get(ev.requestId);
        reqPortalMap.delete(ev.requestId);
        if (b > 0) {
          proxyBandwidthStats.totalRequests += 1;
          proxyBandwidthStats.totalWireBytes += b;
          if (pk && proxyBandwidthStats.byPortal[pk]) {
            proxyBandwidthStats.byPortal[pk].reqs += 1;
            proxyBandwidthStats.byPortal[pk].wireBytes += b;
          }
        }
      });
      cdp.on('Network.loadingFailed', (ev) => {
        reqPortalMap.delete(ev.requestId);
      });

      let bootStatus = 0;
      try {
        const resp = await page.goto('https://www.car.gr/robots.txt', {
          waitUntil: 'domcontentloaded',
          timeout: 11000,
        });
        bootStatus = resp?.status() || 0;
      } catch (e) {
        lastBootErr = String(e.message || e).slice(0, 100);
      }

      if (bootStatus === 200) {
        const oldB = proxyBrowser;
        proxyBrowser = launched;
        proxyContext = ctx;
        proxyPage = page;
        proxyCdp = cdp;
        proxyCarGrOriginReady = true;
        proxyBandwidthStats.bootCount += 1;
        proxyBandwidthStats.lastError = null;
        proxySessionDiagnostic = `ok (${launchedKind} Chrome/${ver} via ${cfg.host}:${cfg.port}, boot=${Date.now() - t0}ms)`;
        console.log(`[ResidentialProxy] Ultra-lean Chrome/${ver} ready in ${Date.now() - t0}ms (0.7KB /robots.txt via ${cfg.host}:${cfg.port})`);
        scheduleRetireOld(oldB);
        return proxyPage;
      }

      // If first attempt hit a burned exit (403/502/timeout), rotate sticky session once
      if (attempt + 1 < maxBootAttempts) {
        proxyBandwidthStats.sessionRotations += 1;
        try { await launched.close(); } catch {}
        continue;
      }

      // Keep tab open on about:blank so subito/wallapop/willhaben still work even if car.gr transiently 403s
      try {
        await page.goto('about:blank', { timeout: 3000 });
      } catch {}
      const oldB = proxyBrowser;
      proxyBrowser = launched;
      proxyContext = ctx;
      proxyPage = page;
      proxyCdp = cdp;
      proxyCarGrOriginReady = false;
      proxyBandwidthStats.bootCount += 1;
      proxyBandwidthStats.lastError = `car.gr boot HTTP ${bootStatus || 'ERR'}${lastBootErr ? ` (${lastBootErr})` : ''}`;
      proxySessionDiagnostic = `degraded (${proxyBandwidthStats.lastError}, about:blank ready)`;
      console.warn(`[ResidentialProxy] ${proxySessionDiagnostic}`);
      scheduleRetireOld(oldB);
      return proxyPage;
    }
    return null;
  })();

  try {
    return await proxyInitPromise;
  } finally {
    proxyInitPromise = null;
  }
}

async function proxyFetchViaBrowser(url, { method = 'GET', headers = {}, body = null, referrer = '', timeoutMs = 8500, parseJson = false } = {}) {
  const execOnce = async (page) => {
    if (!page || page.isClosed()) return { ok: false, status: 0, text: '', json: null, error: 'proxy-page-closed' };
    return Promise.race([
      page.evaluate(
        async ({ targetUrl, reqMethod, reqHeaders, reqBody, reqReferrer, reqTimeout, wantJson }) => {
          const ctrl = new AbortController();
          const timer = setTimeout(() => ctrl.abort(), reqTimeout);
          try {
            const init = {
              method: reqMethod,
              headers: reqHeaders,
              signal: ctrl.signal,
            };
            if (reqBody != null) init.body = reqBody;
            if (reqReferrer) init.referrer = reqReferrer;
            const r = await fetch(targetUrl, init);
            const text = await r.text();
            let json = null;
            if (wantJson && r.ok) {
              try { json = JSON.parse(text); } catch {}
            }
            return { ok: r.ok, status: r.status, text, json };
          } catch (e) {
            return { ok: false, status: 0, text: '', json: null, error: String(e?.message || e) };
          } finally {
            clearTimeout(timer);
          }
        },
        { targetUrl: url, reqMethod: method, reqHeaders: headers, reqBody: body, reqReferrer: referrer, reqTimeout: timeoutMs, wantJson: parseJson }
      ),
      new Promise((resolve) =>
        setTimeout(() => resolve({ ok: false, status: 0, text: '', json: null, error: 'proxy-eval-timeout' }), timeoutMs + 1200)
      ),
    ]);
  };

  let page = await ensureResidentialProxyPage(false);
  if (!page) return { ok: false, status: 0, text: '', json: null, error: 'proxy-unavailable' };
  let res = await execOnce(page);

  // Single clean sticky-session rotation on burned/dropped residential peer (atomic swap — never aborts sibling in-flight portals!)
  const retryable = !res.ok && (res.status === 0 || res.status === 403 || res.status === 407 || res.status === 410 || res.status === 429 || res.status === 502 || res.status === 503);
  if (retryable && Date.now() - proxyLastRotationAt >= 12000) {
    page = await ensureResidentialProxyPage(true);
    if (page) {
      res = await execOnce(page);
    }
  }
  if (!res.ok) {
    proxyBandwidthStats.lastError = `${portalKeyForProxyUrl(url) || 'proxy'} HTTP ${res.status || 'ERR'}${res.error ? ` (${res.error.slice(0, 60)})` : ''}`;
  }
  return res;
}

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
let chromiumInitDiagnostic = 'not-initialized';
let carGrLastLiveStatus = 'not-checked';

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
      chromiumInitDiagnostic = `native-worker (${reason})`;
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

    // Prefer system Alpine/Linux/Nixpacks Chromium if configured or on $PATH, then Chrome/Edge/Playwright bundled Chromium.
    const pathCandidates = [];
    if (process.platform === 'linux') {
      for (const bin of ['chromium', 'chromium-browser', 'google-chrome', 'google-chrome-stable']) {
        try {
          const found = execFileSync('which', [bin], { encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
          if (found) pathCandidates.push(found);
        } catch {}
      }
    }
    const sysChromiumPaths = [
      process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
      ...pathCandidates,
      '/usr/bin/chromium-browser',
      '/usr/bin/chromium',
      '/usr/lib/chromium/chromium',
      '/usr/bin/google-chrome',
      '/snap/bin/chromium',
    ].filter((p, idx, arr) => p && arr.indexOf(p) === idx && fs.existsSync(p));

    const launchConfigs = [
      ...sysChromiumPaths.flatMap((executablePath) => [
        { executablePath, headless: true, newHeadless: true },
        { executablePath, headless: true, newHeadless: false },
      ]),
      { channel: 'chrome', headless: true, newHeadless: true },
      { channel: 'msedge', headless: true, newHeadless: true },
      { channel: undefined, headless: true, newHeadless: true },
      { channel: undefined, headless: true, newHeadless: false },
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

    const launchErrors = [];
    for (const cfg of launchConfigs) {
      try {
        const extraArgs = cfg.headless
          ? cfg.newHeadless !== false
            ? ['--headless=new', '--window-size=1280,720']
            : ['--window-size=1280,720']
          : ['--window-position=-2400,-2400', '--window-size=1366,768'];
        browser = await chromium.launch({
          headless: cfg.headless,
          ...(cfg.executablePath ? { executablePath: cfg.executablePath } : {}),
          ...(cfg.channel ? { channel: cfg.channel } : {}),
          args: [...memoryOptimizedArgs, ...extraArgs],
        });
        chromiumInitDiagnostic = `chromium-ok (${cfg.executablePath || cfg.channel || 'playwright-bundled'}${cfg.newHeadless === false ? ', standard-headless' : ''})`;
        console.log(`[WarmSessions] Launched headless Chromium (${chromiumInitDiagnostic})`);
        break;
      } catch (e) {
        const msg = String(e.message || e).replace(/\s+/g, ' ').slice(0, 140);
        if (cfg.executablePath) {
          launchErrors.push(`${cfg.executablePath}(new=${cfg.newHeadless}): ${msg}`);
          console.warn(`[WarmSessions] Failed to launch ${cfg.executablePath}: ${msg}`);
        }
      }
    }

    if (!browser) {
      // Graceful cloud/Docker fallback when Playwright Chromium binary is not installed
      const detail = launchErrors.length
        ? launchErrors[0]
        : `no Chromium binary found (checked env=${process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || 'unset'})`;
      return installNativeWorkerPool(detail);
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

/**
 * Germany #2 Live Classifieds — kleinanzeigen.de (former eBay Kleinanzeigen):
 * Live German ads + detail-page VIN extraction (isolated to #viewad-details, zero fake fallbacks).
 */
export async function searchKleinanzeigenDe(
  query,
  { minYear = '', maxPrice = '', maxKm = '', onStage1 = null } = {}
) {
  const t0 = Date.now();
  const { makeSlug, modelSlug, baseModelSlug, vehicleType } = parseMakeModelQuery(query);
  if (!makeSlug) return { marketplace: 'kleinanzeigen.de', tookMs: Date.now() - t0, count: 0, top3: [], listings: [] };
  const catPath = vehicleType === 'motorcycle' ? 's-motorraeder-roller' : 's-autos';
  const catCode = vehicleType === 'motorcycle' ? 'k0c305' : 'k0c216';
  const trySlugs = [
    modelSlug ? `${makeSlug}-${modelSlug}` : makeSlug,
    baseModelSlug && baseModelSlug !== modelSlug ? `${makeSlug}-${baseModelSlug}` : null,
  ].filter(Boolean);

  try {
    let html = '';
    const stage1Deadline = t0 + 8000;
    for (const slug of trySlugs) {
      if (Date.now() > stage1Deadline - 700) break;
      const res = await fetchTextFast(`https://www.kleinanzeigen.de/${catPath}/${slug}/${catCode}`, { timeoutMs: 5800, retries: 0, priority: 'high', deadlineMs: stage1Deadline });
      if (res.ok && res.text.includes('<article')) {
        html = res.text;
        break;
      }
    }
    if (!html) return { marketplace: 'kleinanzeigen.de', tookMs: Date.now() - t0, count: 0, top3: [], listings: [] };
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
        marketplace: 'kleinanzeigen.de',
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
        sellerType: 'Private',
        sellerName: 'Kleinanzeigen.de',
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
    if (typeof onStage1 === 'function' && out.length > 0) {
      const s1Ranked = scoreAndRankListings(out.map((x) => ({ ...x })), query);
      onStage1({ marketplace: 'kleinanzeigen.de', stage: 1, enrichingDetails: true, tookMs: Date.now() - t0, count: s1Ranked.length, top3: s1Ranked.slice(0, 3), listings: s1Ranked });
    }
    await enrichPortalListingsWithDetails(null, out, 10, { concurrency: 6, timeoutMs: 3600, deadlineMs: t0 + 10800 });
    const ranked = scoreAndRankListings(out, query);
    return { marketplace: 'kleinanzeigen.de', tookMs: Date.now() - t0, count: ranked.length, top3: ranked.slice(0, 3), listings: ranked };
  } catch (e) {
    return { marketplace: 'kleinanzeigen.de', tookMs: Date.now() - t0, count: 0, top3: [], listings: [] };
  }
}

const carGrActionCache = new BoundedMap(400);

/**
 * 1. CAR.GR Warm Search (~400-500ms — Greece Domestic Benchmark, strictly fresh uncached)
 */
export async function searchCarGr(
  query,
  { sort = '', perPage = 50, maxPages = 4, minYear = '', maxPrice = '', maxKm = '' } = {}
) {
  const t0 = Date.now();
  const useResProxy = isResidentialProxyEnabled();
  const parsed = parseMakeModelQuery(query);
  const expandCarGrAlias = (s) =>
    String(s || '')
      .replace(/\bvw\b/gi, 'volkswagen')
      .replace(/\bmb\b/gi, 'mercedes')
      .replace(/\bchevy\b/gi, 'chevrolet')
      .replace(/\s+/g, ' ')
      .trim();
  const canonicalRaw = expandCarGrAlias(parsed.rawWithoutBodyStyle || query);
  const queryCandidates = [
    canonicalRaw,
    parsed.makeSlug === 'chevrolet' && /\bcorvette\b/i.test(canonicalRaw)
      ? canonicalRaw.replace(/\bchevrolet\s+/i, '').trim()
      : null,
    parsed.rawWithoutBodyStyle,
    parsed.searchQueryClean,
    parsed.baseModelSlug
      ? expandCarGrAlias(`${parsed.makeSlug.replace(/-/g, ' ')} ${parsed.baseModelSlug.replace(/-/g, ' ')}`)
      : null,
    parsed.mercedesBadge ? `mercedes ${parsed.mercedesBadge.cls} ${parsed.mercedesBadge.num}` : null,
    parsed.mercedesBadge ? `mercedes ${parsed.mercedesBadge.cls}` : null,
    parsed.bmwSeriesNum ? `bmw ${parsed.bmwSeriesNum.base}` : null,
    parsed.bmwSeriesNum ? `bmw ${parsed.bmwSeriesNum.series}` : null,
  ].filter((v, i, a) => v && a.indexOf(v) === i);

  const vType = parsed.vehicleType || 'car';
  const cacheKey = `${vType}:${normalizeAscii(canonicalRaw || query)}`;
  const cachedAction = carGrActionCache.get(cacheKey) || null;

  const pickCarGrAction = (j1) => {
    const allActions = (j1?.data || []).flatMap((g) => g?.actions || []);
    const wantPathRe =
      vType === 'motorcycle' || vType === 'quad'
        ? /\/(?:used-bikes|classifieds\/bikes)\//i
        : vType === 'van' || vType === 'truck'
          ? /\/(?:used-vans|used-trucks|classifieds\/vans)\//i
          : vType === 'motorhome'
            ? /\/(?:used-campers|classifieds\/campers)\//i
            : /\/(?:used-cars|classifieds\/cars)\//i;
    return (
      allActions.find((a) => a?.url?.includes('?') && wantPathRe.test(a.url) && !/distance=/.test(a.url)) ||
      allActions.find((a) => a?.url?.includes('?') && wantPathRe.test(a.url)) ||
      (vType === 'car'
        ? allActions.find((a) => a?.url?.includes('category=15001') && !/distance=/.test(a.url)) ||
          allActions.find((a) => a?.url?.includes('category=15001'))
        : null) ||
      null
    );
  };

  let rawResult = null;
  if (useResProxy) {
    // Ultra-lean residential proxy path (0.7 KB /robots.txt boot + ~5-16 KB per search, 0 Nuxt JS bundles!)
    let primary = cachedAction;
    let lastErrorStatus = null;
    if (!primary?.url?.includes('?')) {
      for (const qTry of queryCandidates) {
        const r1 = await proxyFetchViaBrowser('https://www.car.gr/api/searchbar/actions/', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ query: qTry }),
          timeoutMs: 7500,
          parseJson: true,
        });
        if (!r1.ok) {
          lastErrorStatus = r1.status || 502;
          break;
        }
        const act = pickCarGrAction(r1.json);
        if (act?.url?.includes('?')) {
          primary = act;
          break;
        }
      }
    }
    if (lastErrorStatus) {
      rawResult = { errorStatus: lastErrorStatus, step: 'searchbar/actions' };
    } else if (!primary?.url?.includes('?')) {
      rawResult = { notFound: true };
    } else {
      const [, rawQuery] = primary.url.split('?');
      const buildCarGrPageUrl = (pg) => {
        const sp = new URLSearchParams(rawQuery);
        sp.set('per-page', String(perPage));
        sp.set('only-results', '1');
        sp.set('pg', String(pg));
        if (sort) sp.set('sort', sort);
        if (minYear) sp.set('registration-from', `>=${minYear}`);
        if (maxPrice) sp.set('price-to', `<=${maxPrice}`);
        if (maxKm) sp.set('mileage-to', `<=${maxKm}`);
        return `https://www.car.gr/api/clsfds/search/?${sp.toString()}`;
      };
      const carGrHeaders = {
        Accept: 'application/json, text/plain, */*',
        'request-domain': 'www.car.gr',
        site: 'car',
        timezone: 'Europe/Athens',
      };
      const r2 = await proxyFetchViaBrowser(buildCarGrPageUrl(1), {
        method: 'GET',
        headers: carGrHeaders,
        referrer: `https://www.car.gr${primary.url}`,
        timeoutMs: 8500,
        parseJson: true,
      });
      if (!r2.ok) {
        rawResult = { errorStatus: r2.status || 502, step: 'clsfds/search' };
      } else {
        const p1Rows = r2.json?.data?.results?.rows || [];
        const pag = r2.json?.data?.results?.pagination || {};
        const seenIds = new Set(p1Rows.map((x) => String(x?.id || '')));
        const allRows = [...p1Rows];
        // Adaptive pagination: ONLY fetch pg=2..maxPages when pg=1 returned a full page (~50 ads) and more pages exist!
        // Rare cars (bmw i8 = 21, corvette c8 = 5) stop at pg=1 (zero extra proxy bytes!).
        const hasMore = pag.is_last_page === false || (pag.is_last_page == null && p1Rows.length >= Math.min(perPage - 5, 45));
        const extraPages = hasMore && maxPages > 1 ? Array.from({ length: maxPages - 1 }, (_, i) => i + 2) : [];
        if (extraPages.length > 0 && Date.now() - t0 < 10500) {
          const extraResults = await Promise.all(
            extraPages.map((pg) =>
              proxyFetchViaBrowser(buildCarGrPageUrl(pg), {
                method: 'GET',
                headers: carGrHeaders,
                referrer: `https://www.car.gr${primary.url}`,
                timeoutMs: 7500,
                parseJson: true,
              }).catch(() => ({ ok: false }))
            )
          );
          for (const er of extraResults) {
            if (!er?.ok) continue;
            for (const row of er.json?.data?.results?.rows || []) {
              const idKey = String(row?.id || '');
              if (idKey && !seenIds.has(idKey)) {
                seenIds.add(idKey);
                allRows.push(row);
              }
            }
          }
        }
        rawResult = {
          ok: true,
          resolvedTitle: primary.title,
          resolvedAction: { url: primary.url, title: primary.title },
          rows: allRows,
        };
      }
    }
  } else {
    // Local direct-IP Chromium path
    if (!context && !warmPages.cargr) {
      await new Promise((r) => setTimeout(r, 1800));
    }
    await ensureWarmSessions();

    const runCarGrEval = () =>
      warmPages.cargr.evaluate(
        async ({ qList, presetAction, sortParam, limit, minY, maxP, maxM, vehicleTypeArg }) => {
          const s1 = performance.now();
          let primary = presetAction;
          let lastErrorStatus = null;
          const wantRe =
            vehicleTypeArg === 'motorcycle' || vehicleTypeArg === 'quad'
              ? /\/(?:used-bikes|classifieds\/bikes)\//i
              : vehicleTypeArg === 'van' || vehicleTypeArg === 'truck'
                ? /\/(?:used-vans|used-trucks|classifieds\/vans)\//i
                : vehicleTypeArg === 'motorhome'
                  ? /\/(?:used-campers|classifieds\/campers)\//i
                  : /\/(?:used-cars|classifieds\/cars)\//i;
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
              const acts = (j1?.data || []).flatMap((g) => g?.actions || []);
              const act =
                acts.find((a) => a?.url?.includes('?') && wantRe.test(a.url) && !/distance=/.test(a.url)) ||
                acts.find((a) => a?.url?.includes('?') && wantRe.test(a.url)) ||
                (vehicleTypeArg === 'car'
                  ? acts.find((a) => a?.url?.includes('category=15001') && !/distance=/.test(a.url))
                  : null);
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
        { qList: queryCandidates, presetAction: cachedAction, sortParam: sort, limit: perPage, minY: minYear, maxP: maxPrice, maxM: maxKm, vehicleTypeArg: vType }
      );

    try {
      rawResult = await runCarGrEval();
    } catch {
      rawResult = { errorStatus: 500, step: 'evaluate' };
    }

    if (rawResult?.errorStatus && warmPages.cargr && !warmPages.cargr._isNativeWorker) {
      try {
        await new Promise((r) => setTimeout(r, 1600));
        if (warmPages.cargr.isClosed()) {
          await ensureWarmSessions(true);
        } else {
          await warmPages.cargr.goto('https://www.car.gr/robots.txt', {
            waitUntil: 'domcontentloaded',
            timeout: 9000,
          });
        }
        rawResult = await runCarGrEval();
      } catch {}
    }
  }

  if (rawResult?.resolvedAction?.url) {
    carGrActionCache.set(cacheKey, rawResult.resolvedAction);
  }

  if (rawResult?.errorStatus) {
    const workerTag = useResProxy ? 'residential-proxy' : warmPages.cargr?._isNativeWorker ? 'native' : 'chromium';
    carGrLastLiveStatus = `unavailable HTTP ${rawResult.errorStatus} (${rawResult.step || 'fetch'}, worker=${workerTag})`;
    console.warn(`[car.gr] ${carGrLastLiveStatus}`);
    return {
      marketplace: 'car.gr',
      tookMs: Date.now() - t0,
      count: 0,
      top3: [],
      listings: [],
    };
  }

  const workerTag = useResProxy ? 'residential-proxy' : warmPages.cargr?._isNativeWorker ? 'native' : 'chromium';
  carGrLastLiveStatus = `live HTTP 200 (${(rawResult?.rows || []).length} rows, worker=${workerTag})`;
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
  return {
    marketplace: 'car.gr',
    tookMs: Date.now() - t0,
    count: listings.length,
    top3: ranked.slice(0, 3),
    listings: ranked,
  };
}

/**
 * 2. AUTOSCOUT24.COM Fast Pooled Search + Structured Detail Enrichment (VIN, Plates, RDW, Car-Pass, CO2, CC)
 */
export async function searchAutoScout24(
  query,
  { minYear = '', maxPrice = '', maxKm = '', onStage1 = null } = {}
) {
  const t0 = Date.now();
  const parsed = parseMakeModelQuery(query);
  const { makeSlug, as24ModelSlug, baseModelSlug, trimTokens, generationRule, mercedesBadge, bmwSeriesNum, vehicleType, bodyStyle } =
    parsed;
  const atype =
    vehicleType === 'motorcycle' ? 'B' : vehicleType === 'motorhome' ? 'X' : vehicleType === 'truck' ? 'N' : 'C';
  const bodyParam = bodyStyle === 'convertible' && atype === 'C' ? '2' : '';
  const effectiveMinYear = Math.max(Number(minYear || 0), Number(generationRule?.minYear || 0)) || '';
  const effectiveMaxYear = generationRule?.maxYear && generationRule.maxYear < 2029 ? generationRule.maxYear : '';

  const buildSearchUrl = (modelPath, versionStr, cyParam = 'D,A,B,E,F,I,L,NL') => {
    const sp = new URLSearchParams({
      sort: 'standard',
      desc: '0',
      ustate: 'N,U',
      atype,
      cy: cyParam,
    });
    if (effectiveMinYear) sp.set('fregfrom', String(effectiveMinYear));
    if (effectiveMaxYear) sp.set('fregto', String(effectiveMaxYear));
    if (maxPrice) sp.set('priceto', String(maxPrice));
    if (maxKm) sp.set('kmto', String(maxKm));
    if (bodyParam) sp.set('body', bodyParam);
    if (versionStr) sp.set('version0', versionStr);
    const pathPart = modelPath ? `${makeSlug}/${modelPath}` : makeSlug;
    return `https://www.autoscout24.com/lst/${pathPart}?${sp.toString()}`;
  };

  const versionTokensClean = (
    mercedesBadge
      ? trimTokens.slice(1)
      : bmwSeriesNum
        ? [bmwSeriesNum.badge, ...trimTokens.slice(1)].filter(Boolean)
        : trimTokens.filter((t) => !generationRule || t.toLowerCase() !== generationRule.token)
  );
  const versionForAs24 = versionTokensClean.slice(0, 2).join(' ');

  const candidateAttempts = [
    { modelPath: as24ModelSlug || baseModelSlug, versionStr: versionForAs24 },
  ];
  if (baseModelSlug && baseModelSlug !== as24ModelSlug) {
    candidateAttempts.push({ modelPath: baseModelSlug, versionStr: versionForAs24 });
  }
  if (versionForAs24) {
    candidateAttempts.push({ modelPath: as24ModelSlug || baseModelSlug, versionStr: '' });
  }

  let totalResults = 0;
  let pageListings = [];
  let mode = 'native-eu27-next-data';
  const stage1Deadline = t0 + 10200;

  for (const att of candidateAttempts) {
    if (Date.now() > stage1Deadline - 700) break;
    const htmlUrl = buildSearchUrl(att.modelPath, att.versionStr, 'D,A,B,E,F,I,L,NL');
    const res = await fetchTextFast(htmlUrl, { timeoutMs: 6500, retries: 0, priority: 'high', deadlineMs: stage1Deadline });
    if (!res.ok) continue;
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
    if (att.modelPath && tot > 150000 && candidateAttempts.length > 1) {
      continue;
    }
    if (rows.length > 0) {
      totalResults = tot;
      pageListings = rows;
      const sliceDeadline = Math.min(t0 + 10800, Date.now() + 5000);
      const extraFetches = [];
      if (Date.now() < sliceDeadline - 800) {
        if (pageListings.length >= 20 && totalResults > pageListings.length) {
          extraFetches.push(fetchTextFast(`${htmlUrl}&page=2`, { timeoutMs: 4800, retries: 0, priority: 'page2', deadlineMs: sliceDeadline }));
          if (totalResults > 40) extraFetches.push(fetchTextFast(`${htmlUrl}&page=3`, { timeoutMs: 4800, retries: 0, priority: 'page2', deadlineMs: sliceDeadline }));
          if (totalResults > 60) extraFetches.push(fetchTextFast(`${htmlUrl}&page=4`, { timeoutMs: 4800, retries: 0, priority: 'page2', deadlineMs: sliceDeadline }));
        }
        // Targeted EU-27 country slices (DE, NL RDW plates, BE Car-Pass, FR, IT, ES, AT, LU)
        if (atype === 'C') {
          for (const cyCode of ['D', 'NL', 'B', 'F', 'I', 'E', 'A', 'L']) {
            extraFetches.push(fetchTextFast(buildSearchUrl(att.modelPath, att.versionStr, cyCode), { timeoutMs: 4800, retries: 0, priority: 'page2', deadlineMs: sliceDeadline }));
          }
        }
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

  if (pageListings.length === 0) {
    return { marketplace: 'autoscout24.com', mode, tookMs: Date.now() - t0, count: 0, top3: [], listings: [] };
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
      const normCc = normalizeEuCountryCode(x.location?.countryCode || '') || 'EU';

      return {
        marketplace: 'autoscout24.com',
        ...(bodyParam ? { bodyStyleHint: 'convertible' } : {}),
        country: normCc,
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
        location: `${normCc} ${x.location?.zip || ''} ${x.location?.city || ''}`.trim(),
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
    .filter((x) => isEu27Listing(x) && isRelevantVehicleListing(x, query));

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

  await enrichPortalListingsWithDetails(warmPages.autoscout24, listings, 24, { concurrency: 8, timeoutMs: 3600, deadlineMs: t0 + 11200, priority: 'low' });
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
 * 3. THEPARKING.EU Native Search (Strictly EU-27 filtered — zero fake clones)
 */
export async function searchTheParking(
  query,
  { minYear = '', maxPrice = '', maxKm = '' } = {}
) {
  const t0 = Date.now();
  const { fullSlug, baseFullSlug } = parseMakeModelQuery(query);
  const slug = baseFullSlug || fullSlug;
  const res = await fetchTextFast(`https://www.theparking.eu/used-cars/${slug}.html`, { timeoutMs: 7000, retries: 0 });
  if (!res.ok || !res.text.includes('li-result')) {
    return { marketplace: 'theparking.eu', tookMs: Date.now() - t0, count: 0, top3: [], listings: [] };
  }

  const html = res.text;
  const liBlocks = html.split(/<li[^>]+class="[^"]*\bli-result\b[^"]*"[^>]*>/i).slice(1);
  let listings = liBlocks
    .slice(0, 50)
    .map((chunk, idx) => {
      const endLi = chunk.indexOf('</li>');
      const blk = endLi > 0 ? chunk.slice(0, endLi) : chunk.slice(0, 4000);
      const getText = (re) => {
        const m = blk.match(re);
        return m ? m[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() : '';
      };
      const brand = getText(/<span[^>]+class="[^"]*\bbrand\b[^"]*"[^>]*>([\s\S]*?)<\/span>/i);
      const subTitle = getText(/<span[^>]+class="[^"]*\bsub-title\b[^"]*"[^>]*>([\s\S]*?)<\/span>/i);
      const priceText = getText(/<p[^>]+class="[^"]*\bprix\b[^"]*"[^>]*>([\s\S]*?)<\/p>/i);
      const countryRaw = getText(/<span[^>]+class="[^"]*\bupper\b[^"]*"[^>]*>([\s\S]*?)<\/span>/i);
      const country = normalizeEuCountryCode(countryRaw) || countryRaw;
      const upperDivs = [...blk.matchAll(/<div[^>]+class="[^"]*\bupper\b[^"]*"[^>]*>([\s\S]*?)<\/div>/gi)].map((m) =>
        m[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
      );
      const [fuel, kmStr, yearStr, gearbox, zip] = upperDivs.slice(0, 5);
      const detailHref =
        blk.match(/href="([^"]*\/used-cars-detail\/[^"]*)"/i)?.[1] ||
        blk.match(/href="([^"]*\/tools\/[^"]*)"/i)?.[1] ||
        '';
      const partnerDomain = getText(/<a[^>]+href="[^"]*\/L\/[^"]*"[^>]*>([\s\S]*?)<\/a>/i) || null;
      const thumbSrc = blk.match(/<img[^>]+src="(https?:\/\/[^"]+)"/i)?.[1] || null;
      const priceMainMatch = priceText.match(/([\d.,\s]+)\s*€/);
      const priceEur = priceMainMatch ? parseDigits(priceMainMatch[1]) : null;
      const year = parseYear(yearStr);
      const mileageKm = parseDigits(kmStr);
      const idMatch = detailHref.match(/\/([A-Z0-9]{7,10})(?:\/|\.html)/);
      const title = `${brand} ${subTitle}`.replace(/\s+/g, ' ').trim();
      const crashed = detectDamagedOrSalvage(title);

      return {
        marketplace: 'theparking.eu',
        partnerSite: partnerDomain,
        country,
        id: idMatch ? idMatch[1] : `tp-${idx + 1}`,
        title,
        variant: null,
        year,
        registration: yearStr || null,
        priceEur,
        priceFormatted: priceEur ? `€ ${priceEur.toLocaleString('en-US')}` : priceText,
        negotiable: false,
        mileageKm,
        mileageFormatted: kmStr || null,
        powerHp: null,
        fuelType: fuel || null,
        gearbox: gearbox || null,
        sellerType: 'Dealer',
        sellerName: partnerDomain ? `Dealer (${partnerDomain})` : 'Dealer',
        location: `${country} ${zip || ''}`.trim(),
        inspectedBadge: false,
        accidentFree: !crashed,
        crashed,
        damaged: crashed,
        thumbnail: thumbSrc,
        url: detailHref ? (detailHref.startsWith('http') ? detailHref : `https://www.theparking.eu${detailHref}`) : 'https://www.theparking.eu',
      };
    })
    .filter((x) => isEu27Listing(x) && isRelevantVehicleListing(x, query));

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
  if (!context && !warmPages.mobilede) {
    await new Promise((r) => setTimeout(r, 1800));
  }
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
    return {
      marketplace: 'mobile.de',
      mode: 'live-only',
      tookMs: Date.now() - t0,
      count: 0,
      error: `mobile.de HTTP ${rawResult.errorStatus}`,
      top3: [],
      listings: [],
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
 * 5. UNIVERSAL AUTOUNCLE EU-27 PORTAL ENGINE
 * Direct native HTTP search (zero Playwright CORS issues, zero fake fallbacks!) powering 9 EU-27 markets:
 * DE, FR, AT, SE, DK, FI, PL, RO, PT — with live ECB FX & Swedish mil*10 conversion!
 */
async function searchAutoUnclePortal({
  marketplace,
  host,
  pathPrefix,
  countryCode,
  countryName,
  fxCurrency = 'EUR',
  query,
  minYear = '',
  maxPrice = '',
  maxKm = '',
}) {
  const t0 = Date.now();
  const parsed = parseMakeModelQuery(query);
  const { makeSlug, baseModelSlug, modelSlug, mercedesBadge, bmwSeriesNum, vehicleType } = parsed;
  if (vehicleType === 'motorcycle' || vehicleType === 'truck' || vehicleType === 'quad') {
    return { marketplace, tookMs: 0, count: 0, top3: [], listings: [] };
  }

  const autoUncleMakeCap = (slug) => {
    const special = {
      bmw: 'BMW', vw: 'VW', volkswagen: 'VW', 'mercedes-benz': 'Mercedes-Benz',
      'alfa-romeo': 'Alfa-Romeo', 'land-rover': 'Land-Rover', 'aston-martin': 'Aston-Martin',
      'rolls-royce': 'Rolls-Royce', mg: 'MG', byd: 'BYD', ds: 'DS', mini: 'MINI', seat: 'SEAT',
    };
    if (special[slug]) return special[slug];
    return slug.split('-').map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join('-');
  };
  const makeCap = autoUncleMakeCap(makeSlug);
  const modelCandidates = [];
  if (mercedesBadge) {
    modelCandidates.push(`${mercedesBadge.cls.toUpperCase()}-Klasse`, `${mercedesBadge.cls.toUpperCase()}-Class`, `${mercedesBadge.cls.toUpperCase()} ${mercedesBadge.num}`);
  } else if (bmwSeriesNum) {
    modelCandidates.push(`${bmwSeriesNum.series}er`, `${bmwSeriesNum.series}-Series`, bmwSeriesNum.badge, bmwSeriesNum.base);
  } else {
    // AutoUncle uses space-separated model+trim paths (e.g. "/VW/Golf%20VII")
    if (modelSlug && modelSlug !== baseModelSlug) {
      const titledTrim = modelSlug
        .split('-')
        .map((w) => (/^(?:gti|gtd|gte|gt\d?|rs\d?|amg|r|cs|svj|c\d)$/i.test(w) ? w.toUpperCase() : w.charAt(0).toUpperCase() + w.slice(1)))
        .join(' ');
      modelCandidates.push(titledTrim, modelSlug);
    }
    if (baseModelSlug) {
      modelCandidates.push(baseModelSlug.charAt(0).toUpperCase() + baseModelSlug.slice(1), baseModelSlug);
    }
  }

  let htmlChunks = [];
  let thinFallbackHtml = '';
  let winningBaseUrl = '';
  const auDeadline = t0 + 10500;
  const candidateUrls = [...new Set(modelCandidates.filter(Boolean))].map(
    (mod) => `https://${host}/${pathPrefix}/${encodeURIComponent(makeCap)}/${encodeURIComponent(mod)}`
  );
  // Make-only searches (e.g. "smart", "porsche", "tesla") query /<pathPrefix>/<Make> directly!
  if (candidateUrls.length === 0 && makeCap) {
    candidateUrls.push(`https://${host}/${pathPrefix}/${encodeURIComponent(makeCap)}`);
  }
  for (const url of candidateUrls) {
    if (Date.now() > auDeadline - 900) break;
    const res = await fetchTextFast(url, { timeoutMs: 6000, retries: 0, priority: 'high', deadlineMs: auDeadline });
    if (!res.ok) {
      // If Cloudflare/WAF returned 403 immediately, stop without extra wasted hops
      if (res.status === 403) break;
      continue;
    }
    const dMatchCnt = (res.text.match(/<article\b[\s\S]*?\/[a-z]{2}(?:-[a-z]{2})?\/d\/\d+/gi) || []).length;
    if (dMatchCnt >= 3 || (!baseModelSlug && dMatchCnt > 0)) {
      htmlChunks.push(res.text);
      winningBaseUrl = url;
      if (dMatchCnt >= 20 && Date.now() < auDeadline - 1800) {
        const p2Res = await fetchTextFast(`${url}?page=2`, { timeoutMs: 4800, retries: 0, priority: 'page2', deadlineMs: auDeadline });
        if (p2Res.ok && p2Res.text) htmlChunks.push(p2Res.text);
      }
      break;
    }
    if (dMatchCnt > 0 && !thinFallbackHtml) thinFallbackHtml = res.text;
  }

  // Dynamic Make-index discovery fallback: AutoUncle splits flagship lines like VW Golf into generations
  // ("/VW/Golf%20VIII", "/VW/Golf%20VII", "/VW/Golf%20VI", "/VW/e-Golf") so `/VW/Golf` has 0 or <3 cars!
  if (htmlChunks.length === 0 && baseModelSlug && Date.now() < auDeadline - 2200) {
    const makeUrl = `https://${host}/${pathPrefix}/${encodeURIComponent(makeCap)}`;
    const makeRes = await fetchTextFast(makeUrl, { timeoutMs: 4200, retries: 0, priority: 'high', deadlineMs: auDeadline });
    if (makeRes.ok && makeRes.text) {
      const modHrefRe = new RegExp(`href="(/[^"]+/${makeCap.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/([^"/?#]+))"`, 'gi');
      const discovered = new Map();
      for (const m of makeRes.text.matchAll(modHrefRe)) {
        const subSlugRaw = m[2];
        if (!subSlugRaw || subSlugRaw.startsWith('b-')) continue; // skip body-style categories like b-coupe
        const decodedSlug = decodeURIComponent(subSlugRaw).toLowerCase();
        const modTarget = baseModelSlug.toLowerCase();
        const tokens = [modTarget, modTarget.replace(/-/g, '')];
        if (bmwSeriesNum) tokens.push(bmwSeriesNum.base, `${bmwSeriesNum.series}er`, bmwSeriesNum.series);
        if (mercedesBadge) tokens.push(`${mercedesBadge.cls}-klasse`, `${mercedesBadge.cls} ${mercedesBadge.num}`);
        let sc = 0;
        if (tokens.some((tk) => tk.length >= 2 && (decodedSlug === tk || decodedSlug.startsWith(`${tk} `) || decodedSlug.startsWith(`${tk}-`) || decodedSlug.includes(` ${tk}`)))) {
          sc = 50;
          if (/viii|\b8\b|vii|\b7\b|\b6\b|\bvi\b/i.test(decodedSlug)) sc += 20;
          if (/e-?golf/i.test(decodedSlug)) sc += 10;
        }
        if (sc > 0 && !discovered.has(m[1])) discovered.set(m[1], sc);
      }
      const topPaths = [...discovered.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 2)
        .map(([p]) => `https://${host}${p}`);
      if (topPaths.length > 0 && Date.now() < auDeadline - 900) {
        const subRes = await Promise.all(topPaths.map((u) => fetchTextFast(u, { timeoutMs: 4000, retries: 0, priority: 'high', deadlineMs: auDeadline })));
        for (const sr of subRes) {
          if (sr.ok && sr.text && /\/[a-z]{2}(?:-[a-z]{2})?\/d\/\d+/i.test(sr.text)) htmlChunks.push(sr.text);
        }
      } else if (/<article\b[\s\S]*?\/[a-z]{2}(?:-[a-z]{2})?\/d\/\d+/i.test(makeRes.text)) {
        htmlChunks.push(makeRes.text);
      }
    }
  }
  if (htmlChunks.length === 0 && thinFallbackHtml) {
    htmlChunks.push(thinFallbackHtml);
  }
  if (htmlChunks.length === 0) {
    return { marketplace, tookMs: Date.now() - t0, count: 0, top3: [], listings: [] };
  }

  const seenArticles = new Set();
  const articleBlocks = [];
  for (const ch of htmlChunks) {
    for (const blk of ch.match(/<article\b[\s\S]*?<\/article>/gi) || []) {
      const idM = blk.match(/\/d\/(\d+)/);
      const k = idM ? idM[1] : blk.slice(0, 80);
      if (!seenArticles.has(k)) {
        seenArticles.add(k);
        articleBlocks.push(blk);
      }
    }
  }
  let listings = articleBlocks
    .map((artHtml, idx) => {
      const hrefMatch = artHtml.match(/href="([^"]*\/[a-z]{2}(?:-[a-z]{2})?\/d\/[^"]*)"/i);
      const href = hrefMatch ? hrefMatch[1] : '';
      const imgTagMatch = artHtml.match(/<img\b[^>]*src="([^"]*car_images[^"]*)"[^>]*>/i) || artHtml.match(/<img\b[^>]*>/i);
      const imgTag = imgTagMatch ? imgTagMatch[0] : '';
      const srcMatch = imgTag.match(/src="([^"]+)"/i);
      const altMatch = imgTag.match(/alt="([^"]+)"/i);
      const t = artHtml
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;|\u00a0|\u202f/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();

      let rawPrice = null;
      let curr = fxCurrency;
      const eurM = t.match(/(\d{1,3}(?:[\s.]\d{3})+)\s*(?:€|EUR\b)/i) || t.match(/€\s*(\d{1,3}(?:[\s.,]\d{3})+)/);
      const krM = t.match(/(\d{1,3}(?:[\s.]\d{3})+)\s*kr\b/i);
      const plnM = t.match(/(\d{1,3}(?:[\s.]\d{3})+)\s*(?:zł|PLN\b)/i);
      const ronM = t.match(/(\d{1,3}(?:[\s.]\d{3})+)\s*(?:lei|RON\b)/i);
      if (eurM) {
        rawPrice = parseDigits(eurM[1]);
        curr = 'EUR';
      } else if (krM && (fxCurrency === 'SEK' || fxCurrency === 'DKK')) {
        rawPrice = parseDigits(krM[1]);
        curr = fxCurrency;
      } else if (plnM) {
        rawPrice = parseDigits(plnM[1]);
        curr = 'PLN';
      } else if (ronM) {
        rawPrice = parseDigits(ronM[1]);
        curr = 'RON';
      }
      const priceEur = rawPrice > 0 ? (curr === 'EUR' ? Math.round(rawPrice) : Math.round(rawPrice / getFxRate(curr))) : null;

      let mileageKm = null;
      if (countryCode === 'SE') {
        const milM = t.match(/(\d{1,3}(?:[\s.]\d{3})*)\s*mil\b/i);
        if (milM) mileageKm = parseDigits(milM[1]) * 10;
      }
      if (!mileageKm) {
        // In Polish ("482 KM (354 kW)"), uppercase KM means horsepower (Konie Mechaniczne), NOT kilometers!
        const kmRe = countryCode === 'PL'
          ? /(\d{1,3}(?:[\s.]\d{3})*)\s*km\b(?!\s*\(\d+\s*kW\))/
          : /(\d{1,3}(?:[\s.]\d{3})*)\s*km\b(?!\s*\(\d+\s*kW\))/i;
        const kmM = t.match(kmRe);
        if (kmM) mileageKm = parseDigits(kmM[1]);
      }

      const year = parseYear(altMatch ? altMatch[1] : '') || parseYear(t);
      const hpM = t.match(/(\d{2,4})\s*(?:PS|ch|hk|KM|hp|cv)\b/i);
      const co2M = t.match(/(\d{1,3})\s*g\s*(?:CO2)?\/km/i);
      const dealM = t.match(/(Superpreis|Sehr guter Preis|Guter Preis|Fairer Preis|Super prix|Très bon prix|Super price|Great price|Good price|Bra pris|God pris|Super cena)/i);
      const idM = href.match(/\/d\/(\d+)/);
      const title = (altMatch ? altMatch[1] : t.slice(0, 90))
        .replace(/^(?:Gebraucht|Occasion|Begagnad|Brugt|Używany|Käytetty|Second-hand|Usado)\s+/i, '')
        .trim() || 'Vehicle';
      const crashed = detectDamagedOrSalvage(`${title} ${t}`);

      return {
        marketplace,
        country: countryCode,
        id: idM ? `${countryCode.toLowerCase()}-au-${idM[1]}` : `${countryCode.toLowerCase()}-au-${idx + 1}`,
        title,
        variant: co2M ? `${co2M[1]} g/km CO₂` : null,
        year,
        registration: year ? String(year) : null,
        priceEur,
        priceFormatted: priceEur && curr !== 'EUR' ? `€ ${priceEur.toLocaleString('en-US')} (${rawPrice.toLocaleString('en-US')} ${curr})` : priceEur ? `€ ${priceEur.toLocaleString('en-US')}` : null,
        dealRating: dealM ? dealM[1] : null,
        negotiable: false,
        mileageKm,
        mileageFormatted: mileageKm ? `${mileageKm.toLocaleString('en-US')} km` : null,
        powerHp: hpM ? Number(hpM[1]) : null,
        co2: co2M ? Number(co2M[1]) : null,
        fuelType: /elektrisch\/benzin|plug-in|hybrid|électrique\/essence|el\/bensin|hybryd/i.test(t)
          ? 'Hybrid'
          : /\b(elektro|elektrisch|electric|électrique|elbil|bev)\b/i.test(t)
            ? 'Electric'
            : /diesel/i.test(t)
              ? 'Diesel'
              : 'Petrol',
        gearbox: /automatik|automat|automatique|automatyczna/i.test(t) ? 'Automatic' : null,
        sellerType: 'Dealer',
        sellerName: `${countryName} Dealer (AutoUncle)`,
        location: countryName,
        inspectedBadge: Boolean(dealM),
        accidentFree: !crashed,
        crashed,
        damaged: crashed,
        thumbnail: srcMatch ? srcMatch[1] : null,
        url: href ? (href.startsWith('http') ? href : `https://${host}${href}`) : `https://${host}`,
      };
    })
    .filter((x) => isRelevantVehicleListing(x, query));

  if (minYear) listings = listings.filter((x) => !x.year || x.year >= Number(minYear));
  if (maxPrice) listings = listings.filter((x) => !x.priceEur || x.priceEur <= Number(maxPrice));
  if (maxKm) listings = listings.filter((x) => !x.mileageKm || x.mileageKm <= Number(maxKm));

  const ranked = scoreAndRankListings(listings, query);
  return {
    marketplace,
    tookMs: Date.now() - t0,
    count: listings.length,
    top3: ranked.slice(0, 3),
    listings: ranked,
  };
}

export const searchAutoUncleDe = (q, opts = {}) => searchAutoUnclePortal({ marketplace: 'autouncle.de', host: 'www.autouncle.de', pathPrefix: 'de/gebrauchtwagen', countryCode: 'DE', countryName: 'Germany', fxCurrency: 'EUR', query: q, ...opts });
export const searchAutoUncleFr = (q, opts = {}) => searchAutoUnclePortal({ marketplace: 'autouncle.fr', host: 'www.autouncle.fr', pathPrefix: 'fr/voitures-occasion', countryCode: 'FR', countryName: 'France', fxCurrency: 'EUR', query: q, ...opts });
export const searchAutoUncleAt = (q, opts = {}) => searchAutoUnclePortal({ marketplace: 'autouncle.at', host: 'www.autouncle.at', pathPrefix: 'de-at/gebrauchtwagen', countryCode: 'AT', countryName: 'Austria', fxCurrency: 'EUR', query: q, ...opts });
export const searchAutoUncleSe = (q, opts = {}) => searchAutoUnclePortal({ marketplace: 'autouncle.se', host: 'www.autouncle.se', pathPrefix: 'se/begagnade-bilar', countryCode: 'SE', countryName: 'Sweden', fxCurrency: 'SEK', query: q, ...opts });
export const searchAutoUncleDk = (q, opts = {}) => searchAutoUnclePortal({ marketplace: 'autouncle.dk', host: 'www.autouncle.dk', pathPrefix: 'da/brugte-biler', countryCode: 'DK', countryName: 'Denmark', fxCurrency: 'DKK', query: q, ...opts });
export const searchAutoUncleFi = (q, opts = {}) => searchAutoUnclePortal({ marketplace: 'autouncle.fi', host: 'www.autouncle.fi', pathPrefix: 'fi/kaytetyt-autot', countryCode: 'FI', countryName: 'Finland', fxCurrency: 'EUR', query: q, ...opts });
export const searchAutoUnclePl = (q, opts = {}) => searchAutoUnclePortal({ marketplace: 'autouncle.pl', host: 'www.autouncle.pl', pathPrefix: 'pl/samochody-uzywane', countryCode: 'PL', countryName: 'Poland', fxCurrency: 'PLN', query: q, ...opts });
export const searchAutoUncleRo = (q, opts = {}) => searchAutoUnclePortal({ marketplace: 'autouncle.ro', host: 'www.autouncle.ro', pathPrefix: 'ro/masini-second-hand', countryCode: 'RO', countryName: 'Romania', fxCurrency: 'EUR', query: q, ...opts });
export const searchAutoUnclePt = (q, opts = {}) => searchAutoUnclePortal({ marketplace: 'autouncle.pt', host: 'www.autouncle.pt', pathPrefix: 'pt/carros-usados', countryCode: 'PT', countryName: 'Portugal', fxCurrency: 'EUR', query: q, ...opts });
export const searchAutoUncleNl = (q, opts = {}) => searchAutoUnclePortal({ marketplace: 'autouncle.nl', host: 'www.autouncle.nl', pathPrefix: 'nl-nl/gebruikte-auto', countryCode: 'NL', countryName: 'Netherlands', fxCurrency: 'EUR', query: q, ...opts });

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
        `https://www.sauto.cz/api/v1/items/search?limit=60&offset=0&category_id=${categoryId}&manufacturer_model_seo=${seoParam}&phrase=${encodeURIComponent(trimTokens.join(' '))}`
      );
    } else {
      sautoUrls.push(
        `https://www.sauto.cz/api/v1/items/search?limit=60&offset=0&category_id=${categoryId}&manufacturer_model_seo=${seoParam}`
      );
    }
  }
  // Phrase fallback handles make-only ("smart"), Mercedes C200, BMW 320d, multi-word models, motorcycles, vans cleanly!
  const phraseQ = mercedesBadge
    ? `mercedes ${mercedesBadge.cls}${mercedesBadge.num}`
    : bmwSeriesNum?.badge
      ? `bmw ${bmwSeriesNum.badge}`
      : searchQueryClean;
  sautoUrls.push(
    `https://www.sauto.cz/api/v1/items/search?limit=60&offset=0&category_id=${categoryId}&phrase=${encodeURIComponent(phraseQ)}`
  );
  if (categoryId !== 838) {
    sautoUrls.push(
      `https://www.sauto.cz/api/v1/items/search?limit=60&offset=0&category_id=838&phrase=${encodeURIComponent(phraseQ)}`
    );
  }

  let rawRows = [];
  let totalOnSauto = 0;
  let winningUrl = null;
  const stage1Deadline = t0 + 10200;
  for (const url of sautoUrls) {
    if (Date.now() > stage1Deadline - 700) break;
    const res = await fetchJsonFast(url, { timeoutMs: 5800, retries: 0, priority: 'high', deadlineMs: stage1Deadline });
    if (!res.ok) continue;
    if (Array.isArray(res.json?.results) && res.json.results.length > 0) {
      rawRows = res.json.results;
      totalOnSauto = Number(res.json?.pagination?.total || rawRows.length);
      winningUrl = url;
      break;
    }
  }

  // Paginate offset=60 & offset=120 in parallel (up to 180 Czech VIN-rich listings!)
  if (winningUrl && rawRows.length >= 55 && totalOnSauto > 60 && Date.now() < stage1Deadline - 1400) {
    const extraOffsets = totalOnSauto > 120 ? [60, 120] : [60];
    const extraRes = await Promise.all(
      extraOffsets.map((off) =>
        fetchJsonFast(winningUrl.replace('offset=0', `offset=${off}`), { timeoutMs: 4500, retries: 0, priority: 'page2', deadlineMs: stage1Deadline })
      )
    );
    const seenIds = new Set(rawRows.map((r) => r.id));
    for (const res2 of extraRes) {
      if (res2.ok && Array.isArray(res2.json?.results)) {
        for (const r of res2.json.results) {
          if (r?.id && !seenIds.has(r.id)) {
            seenIds.add(r.id);
            rawRows.push(r);
          }
        }
      }
    }
  }

  if (rawRows.length === 0) {
    return { marketplace: 'sauto.cz', tookMs: Date.now() - t0, count: 0, top3: [], listings: [] };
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

  // Batch-fetch Sauto.cz `/api/v1/items/{id}` JSON details fresh via pooled native Node fetch (up to 48 ads!)
  const sautoTargets = listings.slice(0, 48).filter((x) => x.id);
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
  if (sautoTargets.length > 0 && typeof onStage1 === 'function') {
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
  if (sautoTargets.length > 0) {
    const sautoDeadline = t0 + 11000;
    await mapWithConcurrency(sautoTargets, 10, async (item) => {
      if (sautoDeadline - Date.now() < 550) return;
      try {
        const res = await fetchJsonFast(`https://www.sauto.cz/api/v1/items/${item.id}`, { timeoutMs: 4200, priority: 'medium', deadlineMs: sautoDeadline });
        if (!res.ok || !res.json) return;
        const detail = await parseSautoItemDetail(res.json);
        if (!detail) return;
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
  const useResProxy = isResidentialProxyEnabled();
  const url = `https://www.willhaben.at/iad/gebrauchtwagen/${pathPart}?keyword=${encodeURIComponent(rawWithoutBodyStyle)}&rows=90`;
  const res = useResProxy
    ? await proxyFetchViaBrowser(url, {
        method: 'GET',
        headers: { Accept: 'text/html' },
        timeoutMs: 8500,
      })
    : await fetchTextFast(url, { timeoutMs: 7500 });
  if (!res.ok || !res.text) {
    return { marketplace: 'willhaben.at', tookMs: Date.now() - t0, count: 0, top3: [], listings: [] };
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

  // Skip 20-page detail scrape when running over paid residential proxy (~1.3 MB saved per search!)
  if (!useResProxy) {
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
    await enrichPortalListingsWithDetails(warmPages.willhaben, listings, 20, { concurrency: 8, timeoutMs: 3600, deadlineMs: t0 + 10800 });
  }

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
 * 8. SUBITO.IT Official Public REST API (`hades.subito.it/v1/search/items` — Italy, ZERO-WAF JSON + Full Body VINs & Targas!)
 */
export async function searchSubitoIt(
  query,
  { minYear = '', maxPrice = '', maxKm = '' } = {}
) {
  const t0 = Date.now();
  const { rawWithoutBodyStyle, vehicleType } = parseMakeModelQuery(query);
  // Expand `vw` -> `volkswagen` & `mb` -> `mercedes` for 5.3x wider Subito search recall!
  const cleanQ = String(rawWithoutBodyStyle || query || '')
    .trim()
    .replace(/\bvw\b/gi, 'volkswagen')
    .replace(/\bmb\b/gi, 'mercedes');
  if (!cleanQ) return { marketplace: 'subito.it', tookMs: 0, count: 0, top3: [], listings: [] };
  // Verified Hades motor category IDs: c=2 Auto, c=3 Moto, c=4 Vans/Commerciali, c=34 Caravan & Camper (NOT c=22 Nautica!)
  const catId =
    vehicleType === 'motorcycle' || vehicleType === 'quad'
      ? 3
      : vehicleType === 'motorhome'
        ? 34
        : vehicleType === 'van' || vehicleType === 'truck'
          ? 4
          : 2;
  const buildSubitoUrl = (start) =>
    `https://hades.subito.it/v1/search/items?c=${catId}&q=${encodeURIComponent(cleanQ)}&t=s&sort=datedesc&lim=50&start=${start}`;
  const fetchSubitoPage = (start) =>
    isResidentialProxyEnabled()
      ? proxyFetchViaBrowser(buildSubitoUrl(start), {
          method: 'GET',
          headers: { Accept: 'application/json' },
          timeoutMs: 8000,
          parseJson: true,
        })
      : fetchJsonFast(buildSubitoUrl(start), {
          timeoutMs: 6500,
          retries: 0,
          priority: start === 0 ? 'high' : 'page2',
          deadlineMs: t0 + 9500,
          headers: { Accept: 'application/json', Origin: 'https://www.subito.it', Referer: 'https://www.subito.it/' },
        });
  const res = await fetchSubitoPage(0);
  if (!res.ok || !Array.isArray(res.json?.ads)) {
    return { marketplace: 'subito.it', tookMs: Date.now() - t0, count: 0, top3: [], listings: [] };
  }
  const allSubitoAds = [...res.json.ads];
  const subitoTotal = Number(res.json?.count_all || allSubitoAds.length);
  if (allSubitoAds.length >= 45 && subitoTotal > 50 && Date.now() - t0 < 8500) {
    const res2 = await fetchSubitoPage(50).catch(() => ({ ok: false }));
    if (res2?.ok && Array.isArray(res2.json?.ads)) {
      const seenUrns = new Set(allSubitoAds.map((a) => a?.urn));
      for (const a of res2.json.ads) {
        if (a?.urn && !seenUrns.has(a.urn)) {
          seenUrns.add(a.urn);
          allSubitoAds.push(a);
        }
      }
    }
  }

  let listings = allSubitoAds
    .map((item) => {
      const fMap = {};
      for (const feat of item.features || []) {
        if (feat?.uri) fMap[feat.uri] = feat;
      }
      const priceEur = parseDigits(fMap['/price']?.values?.[0]?.key || fMap['/price']?.values?.[0]?.value);
      const mileageKm =
        parseDigits(fMap['/mileage_scalar']?.values?.[0]?.key) ??
        parseDigits(fMap['/mileage']?.values?.[0]?.value);
      const regDate = fMap['/register_date']?.values?.[0]?.value || null;
      const year = parseYear(fMap['/year']?.values?.[0]?.key || regDate);
      const powerVal = fMap['/power']?.values?.[0]?.value || '';
      const powerKey = fMap['/power']?.values?.[0]?.key || '';
      const cvMatch = powerVal.match(/(\d+)\s*Cv/i) || powerKey.match(/\/(\d+)$/);
      const urnParts = String(item.urn || '').split(':');
      const id = urnParts[urnParts.length - 1] || item.subject;
      const baseImg = item.images?.[0]?.cdn_base_url || item.images?.[0]?.base_url || null;
      const bodyText = String(item.body || '');
      const sellerName =
        item.advertiser?.shop_name ||
        item.advertiser?.name ||
        (item.advertiser?.company ? 'Italian Dealer' : 'Private Seller');
      const fullScanText = `${item.subject || ''} ${bodyText} ${sellerName}`;
      const crashed = detectDamagedOrSalvage(fullScanText);
      const bodyVins = extractVinsFromText(bodyText);
      const targaMatch = bodyText.match(/\btarga\s*[:\s#-]*([A-Z]{2}\s?\d{3}\s?[A-Z]{2})\b/i);
      const vatDeductible = fMap['/vat_deductible']?.values?.[0]?.key === '1';
      const displayDate = item.dates?.display || item.dates?.display_iso8601 || null;

      return {
        marketplace: 'subito.it',
        country: 'IT',
        id: String(id),
        title: item.subject || 'Vehicle',
        variant: fMap['/car_type']?.values?.[0]?.value || null,
        year,
        registration: regDate,
        priceEur,
        priceFormatted: priceEur ? `€ ${priceEur.toLocaleString('en-US')}` : null,
        vatDeductible,
        negotiable: false,
        mileageKm,
        mileageFormatted: mileageKm != null ? `${mileageKm.toLocaleString('en-US')} km` : null,
        powerHp: cvMatch ? Number(cvMatch[1]) : null,
        fuelType: fMap['/fuel']?.values?.[0]?.value || null,
        gearbox: fMap['/gearbox']?.values?.[0]?.value || null,
        sellerType: item.advertiser?.company ? 'Dealer' : 'Private',
        sellerName,
        location:
          [item.geo?.town?.value, item.geo?.city?.short_name, item.geo?.region?.value]
            .filter(Boolean)
            .join(', ') || 'Italy',
        firstListedDate: displayDate ? String(displayDate).slice(0, 10) : null,
        daysOnMarket: computeDaysOnMarket(displayDate),
        vin: bodyVins[0] || null,
        licensePlate: targaMatch ? targaMatch[1].replace(/\s+/g, '').toUpperCase() : null,
        inspectedBadge: Boolean(bodyVins[0]),
        accidentFree: !crashed,
        crashed,
        damaged: crashed,
        thumbnail: baseImg ? (baseImg.includes('images.sbito.it') ? `${baseImg}?rule=large-fixed-card-1x-auto` : baseImg) : null,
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

  const stage1Deadline = t0 + 10500;
  const extractEdgesFromUrl = async (targetUrl, priority = 'high') => {
    const res = await fetchTextFast(targetUrl, { timeoutMs: 5800, retries: 0, priority, deadlineMs: stage1Deadline });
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
  let winningUrl = null;
  let totalCount = 0;
  let lastErrorStatus = null;
  const checkNeedle = mercedesBadge
    ? mercedesBadge.num
    : bmwSeriesNum?.base || (baseModelSlug || modelSlug || '').replace(/-/g, ' ');

  for (const targetUrl of dedupUrls) {
    if (Date.now() > stage1Deadline - 700) break;
    const r = await extractEdgesFromUrl(targetUrl, 'high');
    if (r.errorStatus) {
      lastErrorStatus = r.errorStatus;
      continue;
    }
    if (r.edges.length === 0) continue;
    if (!checkNeedle) {
      edges = r.edges;
      winningUrl = targetUrl;
      totalCount = r.totalCount || r.edges.length;
      break;
    }
    const needleLow = normalizeAscii(checkNeedle);
    const matchesModel = r.edges.some((e) => {
      const t = normalizeAscii(`${e?.node?.title || ''} ${e?.node?.shortDescription || ''}`);
      return t.includes(needleLow) || t.replace(/\s+/g, '').includes(needleLow.replace(/\s+/g, ''));
    });
    if (matchesModel) {
      edges = r.edges;
      winningUrl = targetUrl;
      totalCount = r.totalCount || r.edges.length;
      break;
    }
  }

  // Adaptive pagination: fetch pages 2 & 3 in parallel via 'page2' lane when page 1 is full (up to ~96 OLX Motors ads!)
  if (winningUrl && edges.length >= 28 && totalCount > edges.length && Date.now() < stage1Deadline - 1800) {
    const pagesToFetch = totalCount > 64 ? [2, 3] : [2];
    const sep = winningUrl.includes('?') ? '&' : '?';
    const extraRes = await Promise.all(
      pagesToFetch.map((pg) => extractEdgesFromUrl(`${winningUrl}${sep}page=${pg}`, 'page2').catch(() => ({ edges: [] })))
    );
    const seenIds = new Set(edges.map((e) => String(e?.node?.id || '')));
    for (const er of extraRes) {
      for (const e of er.edges || []) {
        const id = String(e?.node?.id || '');
        if (id && !seenIds.has(id)) {
          seenIds.add(id);
          edges.push(e);
        }
      }
    }
  }

  if (edges.length === 0) {
    return { marketplace, tookMs: Date.now() - t0, count: 0, top3: [], listings: [] };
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

  // Batch-fetch __NEXT_DATA__.props.pageProps.advert fresh for top OLX Group ads (capped at 12 at 'low' priority
  // since OLX Group captcha-gates VINs; still captures seller-text VINs/CO2/options without starving high-yield portals!)
  const olxTargets = listings.slice(0, 12).filter((x) => x.url);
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
  if (olxTargets.length > 0 && typeof onStage1 === 'function') {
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
  if (olxTargets.length > 0) {
    const olxDeadline = t0 + 11200;
    await mapWithConcurrency(olxTargets, 8, async (item) => {
      const rem = olxDeadline - Date.now();
      if (rem < 700) return;
      try {
        const res = await fetchTextFast(item.url, { timeoutMs: Math.min(3600, rem - 200), retries: 0, priority: 'low', deadlineMs: olxDeadline });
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
  const catSlug =
    marketplace === '2ememain.be'
      ? vehicleType === 'motorcycle'
        ? 'motos'
        : 'autos'
      : vehicleType === 'motorcycle'
        ? 'motoren'
        : 'auto-s';
  const url = `${baseUrl}/l/${catSlug}/q/${slugQ}/`;
  const stage1Deadline = t0 + 10200;
  const parseAdevintaListings = (htmlStr) => {
    const m = htmlStr.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
    if (!m) return { listings: [], total: 0 };
    try {
      const sr = JSON.parse(m[1])?.props?.pageProps?.searchRequestAndResponse || {};
      return { listings: sr.listings || [], total: Number(sr.totalResultCount || 0) };
    } catch {
      return { listings: [], total: 0 };
    }
  };
  const res = await fetchTextFast(url, { timeoutMs: 6500, retries: 0, priority: 'high', deadlineMs: stage1Deadline });
  if (!res.ok) {
    return { marketplace, tookMs: Date.now() - t0, count: 0, top3: [], listings: [] };
  }
  const p1 = parseAdevintaListings(res.text);
  const list = [...p1.listings];
  if (list.length >= 25 && (p1.total === 0 || p1.total > list.length) && Date.now() < stage1Deadline - 1800) {
    const extraPages = p1.total > 60 || p1.total === 0 ? [2, 3] : [2];
    const extraRes = await Promise.all(
      extraPages.map((pg) =>
        fetchTextFast(`${baseUrl}/l/${catSlug}/q/${slugQ}/p/${pg}/`, {
          timeoutMs: 4800,
          retries: 0,
          priority: 'page2',
          deadlineMs: stage1Deadline,
        })
      )
    );
    const seenIds = new Set(list.map((x) => String(x?.itemId || '')));
    for (const er of extraRes) {
      if (!er.ok || !er.text) continue;
      for (const x of parseAdevintaListings(er.text).listings) {
        const id = String(x?.itemId || '');
        if (id && !seenIds.has(id)) {
          seenIds.add(id);
          list.push(x);
        }
      }
    }
  }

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
      const rawPlate = aMap.licensePlate || aMap.kenteken || aMap.numberPlate || null;
      const licensePlate = rawPlate ? String(rawPlate).replace(/\s+/g, '').toUpperCase() : null;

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
        licensePlate,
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

  if (countryCode === 'NL') {
    // Marktplaats.nl detail pages unlock 55-70% Dutch Kenteken plates -> 8-table official RDW OpenData!
    // Polite concurrency=4 avoids per-IP burst 429 rate-limits on 25+ listing queries while finishing in ~4-6s.
    await enrichPortalListingsWithDetails(warmPages[pageKey], listings, 20, { concurrency: 4, timeoutMs: 3600, deadlineMs: t0 + 11400, priority: 'medium' });
  } else {
    // 2dehands.be / 2ememain.be already expose carPassUrl in Stage 1! Verify those Car-Pass VHRs directly
    // and only fetch heavy detail HTML for ads without a Car-Pass URL (saves 20+ HTTP slots!).
    const hasCp = listings.filter((x) => x.carPassUrl).slice(0, 12);
    const needHtml = listings.filter((x) => !x.carPassUrl).slice(0, 8);
    await Promise.all([
      hasCp.length > 0
        ? mapWithConcurrency(hasCp, 6, async (item) => {
            if (t0 + 10800 - Date.now() < 600) return;
            const cp = await lookupBelgianCarPass(item.carPassUrl);
            if (cp?.active) applyScannedDetailToItem(item, { carPassUrl: item.carPassUrl, carPass: cp });
          })
        : Promise.resolve(),
      needHtml.length > 0
        ? enrichPortalListingsWithDetails(warmPages[pageKey], needHtml, 8, { concurrency: 5, timeoutMs: 3200, deadlineMs: t0 + 10800, priority: 'low' })
        : Promise.resolve(),
    ]);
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

export async function search2ememainBe(query, options = {}) {
  return searchAdevintaBenelux({
    pageKey: 'tweedehands',
    marketplace: '2ememain.be',
    countryCode: 'BE',
    countryName: 'Belgium',
    baseUrl: 'https://www.2ememain.be',
    query,
    ...options,
  });
}

/**
 * 14. AUTOBAZAR.EU Fast Native Search + Direct Search-JSON VIN Extraction (Slovakia/Czechia #2 VIN Source)
 */
export async function searchAutobazarEu(
  query,
  { minYear = '', maxPrice = '', maxKm = '', onStage1 = null } = {}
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
  const stage1Deadline = t0 + 8000;
  for (const url of [...new Set(urlCandidates)]) {
    if (Date.now() > stage1Deadline - 700) break;
    const res = await fetchTextFast(url, { timeoutMs: 5200, retries: 0, priority: 'high', deadlineMs: stage1Deadline });
    if (res.status === 404 || !res.ok) continue;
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
  if (winningUrl && data.length >= 18 && totalAvailable > 20 && Date.now() < stage1Deadline - 1200) {
    const pagesToFetch = totalAvailable > 40 ? [2, 3] : [2];
    const sep = winningUrl.includes('?') ? '&' : '?';
    const extraPages = await Promise.all(
      pagesToFetch.map((pg) => fetchTextFast(`${winningUrl}${sep}page=${pg}`, { timeoutMs: 4200, retries: 0, priority: 'high', deadlineMs: stage1Deadline }))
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

  if (data.length === 0) {
    return { marketplace: 'autobazar.eu', tookMs: Date.now() - t0, count: 0, top3: [], listings: [] };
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

  if (listings.length > 0 && typeof onStage1 === 'function') {
    const preRanked = scoreAndRankListings(listings, query);
    onStage1({ marketplace: 'autobazar.eu', stage: 1, enrichingDetails: true, tookMs: Date.now() - t0, count: listings.length, top3: preRanked.slice(0, 3), listings: preRanked });
  }

  // Opportunistically scan detail pages ONLY for ads lacking `x.vin` to recover extra seller-text VINs
  const noVinTargets = listings.filter((x) => !x.vin).slice(0, 10);
  if (noVinTargets.length > 0) {
    await enrichPortalListingsWithDetails(null, noVinTargets, 10, { concurrency: 6, timeoutMs: 3200, deadlineMs: t0 + 10800 });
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
  const stage1Deadline = t0 + 8000;

  for (const slug of slugCandidates) {
    if (Date.now() > stage1Deadline - 700) break;
    const res = await fetchTextFast(`https://www.coches.com/coches-segunda-mano/${slug}.htm`, { timeoutMs: 5500, retries: 0, priority: 'high', deadlineMs: stage1Deadline });
    if (res.status === 404 || !res.ok) continue;
    html = res.text;
    resolvedSlug = slug;
    break;
  }

  if (!html) {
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

  // Single high-priority detail pass for ES plates, CO2, and seller-text VINs
  await enrichPortalListingsWithDetails(warmPages.coches, listings, 16, { concurrency: 8, timeoutMs: 3600, deadlineMs: t0 + 11000, priority: 'medium' });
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
/**
 * UNIVERSAL OLX EU-27 CLASSIFIEDS ENGINE (`olx.pl`, `olx.ro`, `olx.pt`, `olx.bg`)
 * Extracts structured 17-char VINs right out of `window.__PRERENDERED_STATE__` in 1 HTTP GET!
 */
async function searchOlxClassifiedsPortal({
  marketplace,
  host,
  countryCode,
  countryName,
  defaultCurrency = 'EUR',
  carPath,
  motoPath,
  vanPath,
  supportsMakeSubpath = false,
  query,
  minYear = '',
  maxPrice = '',
  maxKm = '',
}) {
  const t0 = Date.now();
  const parsed = parseMakeModelQuery(query);
  const { makeSlug, baseModelSlug, modelSlug, trimTokens, mercedesBadge, bmwSeriesNum, vehicleType, rawWithoutBodyStyle } = parsed;
  const kwFull = normalizeAscii(rawWithoutBodyStyle).replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  const kwMakeModel = [makeSlug, baseModelSlug].filter(Boolean).join('-');

  const urls = [];
  if ((vehicleType === 'motorcycle' || vehicleType === 'quad') && motoPath) {
    const kw = (modelSlug || kwFull).replace(/-/g, '-');
    urls.push(`https://${host}/${motoPath}/q-${encodeURIComponent(kw)}/`);
  } else if ((vehicleType === 'van' || vehicleType === 'truck') && vanPath) {
    const kw = (baseModelSlug || modelSlug || kwFull).replace(/-/g, '-');
    urls.push(`https://${host}/${vanPath}/q-${encodeURIComponent(kw)}/`);
  } else if (supportsMakeSubpath) {
    if (mercedesBadge) {
      urls.push(`https://${host}/${carPath}/${makeSlug}/q-${mercedesBadge.cls}${mercedesBadge.num}${mercedesBadge.suf}/`);
      urls.push(`https://${host}/${carPath}/${makeSlug}/q-${mercedesBadge.cls}-${mercedesBadge.num}/`);
    } else if (bmwSeriesNum?.badge) {
      urls.push(`https://${host}/${carPath}/${makeSlug}/q-${bmwSeriesNum.badge}/`);
    } else if (baseModelSlug && trimTokens.length > 0) {
      urls.push(`https://${host}/${carPath}/${makeSlug}/${baseModelSlug}/q-${trimTokens.slice(0, 2).join('-')}/`);
      urls.push(`https://${host}/${carPath}/${makeSlug}/q-${baseModelSlug}-${trimTokens[0]}/`);
    }
    if (baseModelSlug) urls.push(`https://${host}/${carPath}/${makeSlug}/${baseModelSlug}/`);
    if (modelSlug && modelSlug !== baseModelSlug) urls.push(`https://${host}/${carPath}/${makeSlug}/q-${modelSlug}/`);
    // Make-only fallback (e.g. "smart", "porsche")
    if (!baseModelSlug && !modelSlug && makeSlug) urls.push(`https://${host}/${carPath}/${makeSlug}/`);
  } else {
    if (kwFull) urls.push(`https://${host}/${carPath}/q-${encodeURIComponent(kwFull)}/`);
    if (kwMakeModel && kwMakeModel !== kwFull) urls.push(`https://${host}/${carPath}/q-${encodeURIComponent(kwMakeModel)}/`);
  }

  let ads = [];
  let winningUrl = null;
  const stage1Deadline = t0 + 10200;
  const checkNeedle = mercedesBadge ? mercedesBadge.num : bmwSeriesNum?.base || (baseModelSlug || modelSlug || '').replace(/-/g, ' ');

  const parseOlxStateAds = (txt) => {
    const m = txt.match(/window\.__PRERENDERED_STATE__\s*=\s*"([\s\S]*?)";/);
    if (!m) return [];
    try {
      const state = JSON.parse(JSON.parse(`"${m[1]}"`));
      return state?.listing?.listing?.ads || [];
    } catch {
      return [];
    }
  };

  for (const url of [...new Set(urls)]) {
    if (Date.now() > stage1Deadline - 800) break;
    const res = await fetchTextFast(url, { timeoutMs: 5800, retries: 0, priority: 'high', deadlineMs: stage1Deadline });
    if (res.status === 404 || !res.ok) continue;
    const found = parseOlxStateAds(res.text);
    if (found.length === 0) continue;
    if (!checkNeedle) {
      ads = found;
      winningUrl = url;
      break;
    }
    const needleLow = normalizeAscii(checkNeedle);
    const relevant = found.some((a) => normalizeAscii(`${a.title || ''} ${a.description || ''}`).includes(needleLow));
    if (relevant) {
      ads = found;
      winningUrl = url;
      break;
    }
  }

  // OLX pages are ~4.5 MB HTML each — skip Page-2 download to keep Contabo NIC saturated only with lean JSON/HTML portals.
  if (ads.length === 0) {
    return { marketplace, tookMs: Date.now() - t0, count: 0, top3: [], listings: [] };
  }

  let listings = ads
    .map((a) => {
      const pMap = {};
      for (const p of a.params || []) {
        pMap[p.key] = p.value || p.normalizedValue || '';
      }
      const descClean = String(a.description || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
      const rawPrice = Number(a.price?.regularPrice?.value || 0);
      const disp = String(a.price?.displayValue || '');
      let curr = a.price?.regularPrice?.currencyCode || defaultCurrency;
      if (/€|EUR/i.test(disp)) curr = 'EUR';
      else if (/lei|RON/i.test(disp)) curr = 'RON';
      else if (/zł|PLN/i.test(disp)) curr = 'PLN';
      else if (/лв|BGN/i.test(disp)) curr = 'BGN';
      const priceEur = rawPrice > 0 ? (curr === 'EUR' ? Math.round(rawPrice) : Math.round(rawPrice / getFxRate(curr))) : null;
      const year = parseYear(pMap.year) || parseYear(a.title);
      const mileageKm = parseDigits(pMap.milage || pMap.mileage || pMap.rulaj || pMap.quilometros);
      const cc = parseDisplacementCc(pMap.enginesize || pMap.capacitate_cilindrica || pMap.cilindrada);
      const powerHp = parseDigits(pMap.enginepower || pMap.putere || pMap.potencia);
      const vinParam = cleanVin(pMap.vin || pMap.car_vin);
      const vinDesc = vinParam ? [] : extractVinsFromText(`${a.title || ''} ${descClean}`);
      const vin = vinParam || vinDesc[0] || null;
      const condRaw = String(pMap.condition || '').trim();
      const condDamaged =
        /^(?:damaged|uszkodzon\w*|avariat\w*|danificad\w*)$/i.test(condRaw) &&
        !/nie\s*uszkodzon|not\s*damaged|fara\s*accident/i.test(condRaw);
      const crashed = condDamaged || detectDamagedOrSalvage(`${a.title || ''} ${descClean}`);
      const originStr = String(pMap.country_origin || '');
      const isUsImport = /stany zjednoczone|usa|kanada|canada|statele unite/i.test(originStr);
      const vatDeductible = /faktura\s*vat(?!\s*mar)|tva\s*deductibil|iva\s*dedutivel/i.test(descClean);
      const marginScheme = /vat\s*mar[żz]a/i.test(descClean);

      return {
        marketplace,
        country: countryCode,
        id: `${countryCode.toLowerCase()}-olx-${a.id}`,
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
        fuelType: pMap.petrol || pMap.combustibil || pMap.combustivel || null,
        gearbox: pMap.transmission || pMap.cutie_de_viteze || null,
        sellerType: a.isBusiness ? 'Dealer' : 'Private',
        sellerName: a.user?.name || (a.isBusiness ? `${countryName} Dealer` : 'Private Seller'),
        location: a.location?.pathName || a.location?.cityName || countryName,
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
        url: a.url || `https://${host}`,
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
    marketplace,
    tookMs: Date.now() - t0,
    count: listings.length,
    top3: ranked.slice(0, 3),
    listings: ranked,
  };
}

export const searchOlxPl = (q, opts = {}) => searchOlxClassifiedsPortal({ marketplace: 'olx.pl', host: 'www.olx.pl', countryCode: 'PL', countryName: 'Poland', defaultCurrency: 'PLN', carPath: 'motoryzacja/samochody', motoPath: 'motoryzacja/motocykle-skutery', vanPath: 'motoryzacja/dostawcze', supportsMakeSubpath: true, query: q, ...opts });
export const searchOlxRo = (q, opts = {}) => searchOlxClassifiedsPortal({ marketplace: 'olx.ro', host: 'www.olx.ro', countryCode: 'RO', countryName: 'Romania', defaultCurrency: 'EUR', carPath: 'auto-masini-moto-ambarcatiuni/autoturisme', motoPath: 'auto-masini-moto-ambarcatiuni/motociclete-scutere-atv', vanPath: 'auto-masini-moto-ambarcatiuni/autoutilitare', supportsMakeSubpath: false, query: q, ...opts });
export const searchOlxPt = (q, opts = {}) => searchOlxClassifiedsPortal({ marketplace: 'olx.pt', host: 'www.olx.pt', countryCode: 'PT', countryName: 'Portugal', defaultCurrency: 'EUR', carPath: 'carros-motos-e-barcos/carros', motoPath: 'carros-motos-e-barcos/motociclos-scooters', vanPath: 'carros-motos-e-barcos/comerciais-carrinhas', supportsMakeSubpath: false, query: q, ...opts });
export const searchOlxBg = (q, opts = {}) => searchOlxClassifiedsPortal({ marketplace: 'olx.bg', host: 'www.olx.bg', countryCode: 'BG', countryName: 'Bulgaria', defaultCurrency: 'EUR', carPath: 'avtomobili-karavani-lodki/avtomobili', motoPath: 'avtomobili-karavani-lodki/mototsikleti-i-motopedi', vanPath: 'avtomobili-karavani-lodki/busove-i-avtobusi', supportsMakeSubpath: false, query: q, ...opts });

/**
 * Shared AAA Auto Group helper (`aaaauto.cz`, `aaaauto.sk`, `aaaauto.pl`)
 * 100% structured JSON `body.vin` on EVERY single car (pages 1–2 = up to 70 verified VINs per country!)
 */
async function searchAaaAutoPortal({ marketplace, baseUrl, listSlug, countryCode, countryName, fxCurrency, query, minYear = '', maxPrice = '', maxKm = '', onStage1 = null }) {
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

  const p1 = await fetchTextFast(baseTarget, { timeoutMs: 6000, retries: 0, priority: 'high', deadlineMs: t0 + 7500 });
  if (!p1.ok) {
    return { marketplace, tookMs: Date.now() - t0, count: 0, top3: [], listings: [] };
  }
  if (/making sure you(?:'|&#39;)re not a bot|\.within\.website/i.test(p1.text || '')) {
    return { marketplace, tookMs: Date.now() - t0, count: 0, top3: [], listings: [] };
  }
  let items = parseItemsFromHtml(p1.text);
  // Only paginate page 2 if page 1 returned a full page of matching-make vehicles and ample budget remains
  if (items.length >= 30 && Date.now() - t0 < 5600) {
    const p2 = await fetchTextFast(`${baseTarget}?page=2`, { timeoutMs: 4200, retries: 0, priority: 'high', deadlineMs: t0 + 9800 });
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
  const res = await fetchTextFast(url, { timeoutMs: 6500, retries: 0, priority: 'high', deadlineMs: t0 + 7500 });
  if (!res.ok) {
    return { marketplace, tookMs: Date.now() - t0, count: 0, top3: [], listings: [] };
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

  // Enrich up to 22 detail pages at 'medium' priority (60–80% plaintext VIN yield!)
  await enrichPortalListingsWithDetails(null, listings, 22, { concurrency: 8, timeoutMs: 3600, deadlineMs: t0 + 11000, priority: 'medium' });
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
export async function searchAutoTrackNl(query, { minYear = '', maxPrice = '', maxKm = '', onStage1 = null } = {}) {
  const t0 = Date.now();
  const { makeSlug, baseModelSlug, modelSlug, trimTokens, as24ModelSlug, mercedesBadge, vehicleType } = parseMakeModelQuery(query);
  if (vehicleType === 'motorcycle' || vehicleType === 'truck' || vehicleType === 'quad') {
    return { marketplace: 'autotrack.nl', tookMs: 0, count: 0, top3: [], listings: [] };
  }
  const dutchMerc = mercedesBadge ? `${mercedesBadge.cls}-klasse` : null;
  const trimSlug = baseModelSlug && trimTokens?.[0] ? `${baseModelSlug}-${trimTokens[0]}` : null;
  const slugCandidates = [...new Set([dutchMerc, trimSlug, as24ModelSlug, baseModelSlug, modelSlug].filter(Boolean))];
  const urlCandidates = slugCandidates.map((mod) => `https://www.autotrack.nl/aanbod/${makeSlug}/${mod}`);
  if (urlCandidates.length === 0 && makeSlug) {
    urlCandidates.push(`https://www.autotrack.nl/tweedehands/${encodeURIComponent(makeSlug)}`, `https://www.autotrack.nl/aanbod/${encodeURIComponent(makeSlug)}`);
  }
  const parseAtListings = (txt) => {
    const m = txt.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
    if (!m) return [];
    try { return JSON.parse(m[1])?.props?.pageProps?.listings || []; } catch { return []; }
  };
  let rows = [];
  let winningUrl = null;
  const stage1Deadline = t0 + 10200;
  for (const u of urlCandidates) {
    if (Date.now() > stage1Deadline - 700) break;
    const res = await fetchTextFast(u, { timeoutMs: 5800, retries: 0, priority: 'high', deadlineMs: stage1Deadline });
    if (res.status === 404 || !res.ok) continue;
    const found = parseAtListings(res.text);
    if (found.length > 0) {
      rows = found;
      winningUrl = u;
      break;
    }
  }
  if (winningUrl && rows.length >= 14 && Date.now() < stage1Deadline - 2200) {
    const er = await fetchTextFast(`${winningUrl}?paginanummer=2`, { timeoutMs: 4500, retries: 0, priority: 'page2', deadlineMs: stage1Deadline });
    if (er.ok && er.text) {
      const seen = new Set(rows.map((x) => String(x?.id || '')));
      for (const x of parseAtListings(er.text)) {
        const id = String(x?.id || '');
        if (id && !seen.has(id)) { seen.add(id); rows.push(x); }
      }
    }
  }
  if (rows.length === 0) {
    return { marketplace: 'autotrack.nl', tookMs: Date.now() - t0, count: 0, top3: [], listings: [] };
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

  if (listings.length > 0 && typeof onStage1 === 'function') {
    const preRanked = scoreAndRankListings(listings, query);
    onStage1({ marketplace: 'autotrack.nl', stage: 1, enrichingDetails: true, tookMs: Date.now() - t0, count: listings.length, top3: preRanked.slice(0, 3), listings: preRanked });
  }

  // Instant parallel Dutch Government RDW OpenData lookup on ALL extracted plates (bounded by deadline)!
  const rdwDeadline = t0 + 10800;
  await mapWithConcurrency(listings.filter((x) => x.licensePlate).slice(0, 18), 6, async (item) => {
    if (Date.now() > rdwDeadline - 500) return;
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
  if (!mgModel && makeSlug) urls.push(`https://motogratka.pl/motoryzacja/osobowe/${makeSlug}`);

  let html = '';
  let combinedHtml = '';
  let winningUrl = null;
  const stage1Deadline = t0 + 10200;
  for (const u of [...new Set(urls)]) {
    if (Date.now() > stage1Deadline - 700) break;
    const res = await fetchTextFast(u, { timeoutMs: 5800, retries: 0, priority: 'high', deadlineMs: stage1Deadline });
    if (res.status === 404 || !res.ok) continue;
    if (!html) html = res.text;
    combinedHtml += '\n' + res.text;
    const hitCount = (res.text.match(/"@type"\s*:\s*"Car"/gi) || []).length;
    if (hitCount >= 10) {
      winningUrl = u;
      break;
    }
  }
  if (winningUrl && Date.now() < stage1Deadline - 1800) {
    const sep = winningUrl.includes('?') ? '&' : '?';
    const r2 = await fetchTextFast(`${winningUrl}${sep}page=2`, { timeoutMs: 4800, retries: 0, priority: 'page2', deadlineMs: stage1Deadline });
    if (r2.ok && r2.text) combinedHtml += '\n' + r2.text;
  }
  if (!html) {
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

  await enrichPortalListingsWithDetails(null, listings, 18, { concurrency: 8, timeoutMs: 3600, deadlineMs: t0 + 11000, priority: 'medium' });
  const ranked = scoreAndRankListings(listings, query);
  return { marketplace: 'motogratka.pl', tookMs: Date.now() - t0, count: listings.length, top3: ranked.slice(0, 3), listings: ranked };
}

/**
 * 24–30. Shared DasWeltAuto Group Helper (AT, CZ, SK, RO, HU, HR, SI)
 * Dynamic make/model discovery + 100% structured plaintext VINs + OEM `newSalesListPrice` + exact CO2 & YYYY-MM-DD registration!
 */
async function searchDasWeltAutoPortal({
  marketplace,
  host,
  locale,
  countryCode,
  countryName,
  fxCurrency,
  query,
  minYear = '',
  maxPrice = '',
  maxKm = '',
}) {
  const t0 = Date.now();
  const parsed = parseMakeModelQuery(query);
  const { makeSlug, modelSlug, baseModelSlug, trimTokens, mercedesBadge, bmwSeriesNum, vehicleType } = parsed;
  if (vehicleType === 'motorcycle' || vehicleType === 'quad' || vehicleType === 'truck') {
    return { marketplace, tookMs: 0, count: 0, top3: [], listings: [] };
  }

  const normalizeKey = (s) => normalizeAscii(String(s || '')).replace(/[^a-z0-9]+/g, ' ').trim();
  const makeCandidates = [makeSlug, makeSlug.split('-')[0]];
  if (makeSlug === 'volkswagen') {
    makeCandidates.unshift(vehicleType === 'van' ? 'lnf' : 'vw', 'volkswagen');
  } else if (makeSlug === 'mercedes-benz') {
    makeCandidates.unshift('mercedes');
  }
  const makeNormSet = new Set(makeCandidates.map((x) => normalizeKey(x)));

  const matchBrandFromList = (brandsFlat) =>
    brandsFlat.find(
      (b) =>
        b &&
        b.value &&
        b.value !== 'spacer' &&
        b.count > 0 &&
        (makeNormSet.has(normalizeKey(b.value)) || makeNormSet.has(normalizeKey(b.label)))
    ) || null;

  const guessBrand = makeCandidates[0] || makeSlug;
  let resolvedBrandVal = null;
  let rawBrandContent = null;
  let modelsFlat = [];

  // Strictly uncached brand/model inventory lookup so newly listed stock is never missed
  const stage1Deadline = t0 + 8200;
  const initUrl = `https://${host}/api/locales/${locale}/vehicles/search?brands=${encodeURIComponent(guessBrand)}&pageSize=36`;
  const initRes = await fetchJsonFast(initUrl, { timeoutMs: 5200, retries: 0, priority: 'high', deadlineMs: stage1Deadline });
  if (!initRes.ok || !initRes.json) {
    return { marketplace, tookMs: Date.now() - t0, count: 0, top3: [], listings: [] };
  }
  const brandsFlat = (initRes.json.searchItems?.brands || []).flat().filter(Boolean);
  const matchedB = matchBrandFromList(brandsFlat);
  if (!matchedB) {
    return { marketplace, tookMs: Date.now() - t0, count: 0, top3: [], listings: [] };
  }
  resolvedBrandVal = matchedB.value;
  if (resolvedBrandVal === guessBrand) {
    modelsFlat = (initRes.json.searchItems?.models || []).flat().filter((m) => m && m.value && m.count > 0);
    rawBrandContent = (initRes.json.count ?? 1) > 0 ? (initRes.json.resultListPage?.content || null) : null;
  } else if (Date.now() < stage1Deadline - 900) {
    const mRes = await fetchJsonFast(
      `https://${host}/api/locales/${locale}/vehicles/search?brands=${encodeURIComponent(resolvedBrandVal)}&pageSize=36`,
      { timeoutMs: 4800, retries: 0, priority: 'high', deadlineMs: stage1Deadline }
    );
    if (mRes.ok && mRes.json) {
      modelsFlat = (mRes.json.searchItems?.models || []).flat().filter((m) => m && m.value && m.count > 0);
      rawBrandContent = (mRes.json.count ?? 1) > 0 ? (mRes.json.resultListPage?.content || null) : null;
    }
  }
  let matchedModels = [];
  if (mercedesBadge) {
    const cls = mercedesBadge.cls.toLowerCase();
    matchedModels = modelsFlat.filter((m) => {
      const lbl = normalizeKey(m.label);
      const val = String(m.value || '').toLowerCase();
      return lbl === cls || val === `mercedes-${cls}` || val.startsWith(`mercedes-${cls}-t`);
    });
  } else if (bmwSeriesNum) {
    const s = bmwSeriesNum.series.toLowerCase();
    matchedModels = modelsFlat.filter((m) => {
      const lbl = normalizeKey(m.label);
      return new RegExp(`^(?:bmw\\s*)?${s}(?:er|\\b)`).test(lbl) || String(m.value || '').toLowerCase().includes(`bmw-${s}`);
    });
  } else if (baseModelSlug || modelSlug) {
    const targetM = normalizeKey(baseModelSlug || modelSlug);
    const fullM = normalizeKey(modelSlug || '');
    matchedModels = modelsFlat.filter((m) => {
      const lbl = normalizeKey(m.label);
      const val = normalizeKey(m.value);
      return (
        lbl === targetM ||
        lbl === fullM ||
        lbl.startsWith(`${targetM} `) ||
        val.endsWith(` ${targetM}`) ||
        val.includes(` ${targetM} `)
      );
    });
  }

  if ((baseModelSlug || modelSlug || mercedesBadge || bmwSeriesNum) && modelsFlat.length > 0 && matchedModels.length === 0) {
    return { marketplace, tookMs: Date.now() - t0, count: 0, top3: [], listings: [] };
  }

  // Sort models prioritizing trim-specific matches first (e.g. Golf GTI), then base model by inventory count
  const trimFirst = trimTokens[0] ? normalizeKey(trimTokens[0]) : '';
  matchedModels.sort((a, b) => {
    const aTrim = trimFirst && normalizeKey(a.label).includes(trimFirst) ? 1 : 0;
    const bTrim = trimFirst && normalizeKey(b.label).includes(trimFirst) ? 1 : 0;
    if (aTrim !== bTrim) return bTrim - aTrim;
    return (b.count || 0) - (a.count || 0);
  });
  const selectedModelVals = matchedModels.slice(0, 4).map((m) => m.value);

  let rows = [];
  if (selectedModelVals.length > 0 && Date.now() < stage1Deadline - 700) {
    const sp = new URLSearchParams({
      brands: resolvedBrandVal,
      models: selectedModelVals.join(','),
      pageSize: '48',
    });
    if (minYear) sp.set('fromInitialRegistrationYear', String(minYear));
    if (maxKm) sp.set('maxMileage', String(maxKm));
    const searchUrl = `https://${host}/api/locales/${locale}/vehicles/search?${sp.toString()}`;
    const res = await fetchJsonFast(searchUrl, { timeoutMs: 5200, retries: 0, priority: 'high', deadlineMs: stage1Deadline });
    if (res.ok && res.json) {
      // DasWeltAuto returns 12 fallback recommendation cars even when count === 0 — strictly guard count > 0!
      rows = (res.json.count ?? 1) > 0 ? (res.json.resultListPage?.content || []) : [];
    } else if (rawBrandContent) {
      rows = rawBrandContent;
    }
  } else if (rawBrandContent) {
    rows = rawBrandContent;
  }

  let listings = rows
    .map((x) => {
      const rawPrice = Number(x.price || 0);
      if (!(rawPrice > 0)) return null;
      const priceEur = fxCurrency === 'EUR' ? Math.round(rawPrice) : Math.round(rawPrice / getFxRate(fxCurrency));
      const vin = cleanVin(x.vin) || null;
      const rawReg = typeof x.registration === 'string' ? x.registration.slice(0, 10) : '';
      const year = parseYear(rawReg);
      const regFmt =
        /^\d{4}-\d{2}/.test(rawReg) ? `${rawReg.slice(5, 7)}/${rawReg.slice(0, 4)}` : year ? String(year) : null;
      const kw = Number(x.powerKw || 0);
      const powerHp = Number(x.powerPs || 0) || (kw > 0 ? Math.round(kw * 1.35962) : null);
      const co2Val = Number(x.ldJsonExtra?.co2?.value ?? 0);
      const co2 = co2Val > 0 && co2Val <= 600 ? co2Val : null;
      const mileageKm = typeof x.mileage === 'number' ? x.mileage : parseDigits(x.mileage);
      const title =
        String(x.modelVariant || '').trim() ||
        `${x.brand || ''} ${x.nameLabel || ''} ${x.variantLabel || ''}`.replace(/\s+/g, ' ').trim();
      const crashed = detectDamagedOrSalvage(`${title} ${x.variantLabel || ''}`);
      const vatDeductible = Boolean(x.entrepreneurPrice && rawPrice && Number(x.entrepreneurPrice) < rawPrice);
      const rawNewList = Number(x.newSalesListPrice || 0);
      const listPriceEur =
        rawNewList > 5000
          ? fxCurrency === 'EUR'
            ? Math.round(rawNewList)
            : Math.round(rawNewList / getFxRate(fxCurrency))
          : null;
      const dealerLoc = [x.dealer?.city, x.dealer?.postalCode].filter(Boolean).join(', ');
      const adUrl =
        x.id?.fiveDigitsDealerId && x.id?.fiveDigitsVehicleId
          ? `https://${host}/vehicle/${x.id.fiveDigitsDealerId}${x.id.fiveDigitsVehicleId}`
          : `https://${host}/s/${resolvedBrandVal}`;

      return {
        marketplace,
        country: countryCode,
        id: String(
          x.id?.fiveDigitsDealerId && x.id?.fiveDigitsVehicleId
            ? `${x.id.fiveDigitsDealerId}${x.id.fiveDigitsVehicleId}`
            : vin || x.crossId || title
        ),
        title,
        variant: x.variantLabel || x.bodyType || null,
        bodyType: x.bodyType || null,
        year,
        registration: regFmt,
        ...(rawReg.length === 10 && /^\d{4}-\d{2}-\d{2}$/.test(rawReg) ? { registrationFullDate: rawReg } : {}),
        priceEur,
        priceFormatted:
          fxCurrency !== 'EUR'
            ? `€ ${priceEur.toLocaleString('en-US')} (${rawPrice.toLocaleString('en-US')} ${fxCurrency})`
            : `€ ${priceEur.toLocaleString('en-US')}`,
        ...(listPriceEur ? { listPriceEur } : {}),
        negotiable: false,
        mileageKm,
        mileageFormatted: mileageKm != null ? `${mileageKm.toLocaleString('en-US')} km` : null,
        powerHp,
        co2,
        seats: x.seatingCapacity ? Number(x.seatingCapacity) : null,
        fuelType: x.fuelText || x.ldJsonExtra?.fuelType || null,
        gearbox: x.gearTypeText || x.transmission || null,
        sellerType: 'Dealer',
        sellerName: x.dealer?.name ? `${x.dealer.name} (DasWeltAuto ${countryCode})` : `DasWeltAuto ${countryCode}`,
        location: dealerLoc ? `${dealerLoc}, ${countryName}` : countryName,
        vatDeductible,
        vin,
        inspectedBadge: Boolean(vin || x.warranty),
        accidentFree: !crashed,
        crashed,
        damaged: crashed,
        thumbnail: x.imageUrls?.[0] || null,
        url: adUrl,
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

  const ranked = scoreAndRankListings(listings, query);
  return {
    marketplace,
    tookMs: Date.now() - t0,
    count: listings.length,
    top3: ranked.slice(0, 3),
    listings: ranked,
  };
}

export const searchDasWeltAutoAt = (q, opts = {}) => searchDasWeltAutoPortal({ marketplace: 'dasweltauto.at', host: 'www.dasweltauto.at', locale: 'de_AT', countryCode: 'AT', countryName: 'Austria', fxCurrency: 'EUR', query: q, ...opts });
export const searchDasWeltAutoCz = (q, opts = {}) => searchDasWeltAutoPortal({ marketplace: 'dasweltauto.cz', host: 'www.dasweltauto.cz', locale: 'cs_CZ', countryCode: 'CZ', countryName: 'Czechia', fxCurrency: 'CZK', query: q, ...opts });
export const searchDasWeltAutoSk = (q, opts = {}) => searchDasWeltAutoPortal({ marketplace: 'dasweltauto.sk', host: 'www.dasweltauto.sk', locale: 'sk_SK', countryCode: 'SK', countryName: 'Slovakia', fxCurrency: 'EUR', query: q, ...opts });
export const searchDasWeltAutoRo = (q, opts = {}) => searchDasWeltAutoPortal({ marketplace: 'dasweltauto.ro', host: 'www.dasweltauto.ro', locale: 'ro_RO', countryCode: 'RO', countryName: 'Romania', fxCurrency: 'EUR', query: q, ...opts });
export const searchDasWeltAutoHu = (q, opts = {}) => searchDasWeltAutoPortal({ marketplace: 'dasweltauto.hu', host: 'www.dasweltauto.hu', locale: 'hu_HU', countryCode: 'HU', countryName: 'Hungary', fxCurrency: 'HUF', query: q, ...opts });
export const searchDasWeltAutoHr = (q, opts = {}) => searchDasWeltAutoPortal({ marketplace: 'dasweltauto.hr', host: 'www.dasweltauto.hr', locale: 'hr_HR', countryCode: 'HR', countryName: 'Croatia', fxCurrency: 'EUR', query: q, ...opts });
export const searchDasWeltAutoSi = (q, opts = {}) => searchDasWeltAutoPortal({ marketplace: 'dasweltauto.si', host: 'www.dasweltauto.si', locale: 'sl_SI', countryCode: 'SI', countryName: 'Slovenia', fxCurrency: 'EUR', query: q, ...opts });
export const searchDasWeltAutoBg = (q, opts = {}) => searchDasWeltAutoPortal({ marketplace: 'dasweltauto.bg', host: 'www.dasweltauto.bg', locale: 'bg_BG', countryCode: 'BG', countryName: 'Bulgaria', fxCurrency: 'EUR', query: q, ...opts });

/**
 * L'ARGUS.FR (France #1 Valuation & Classifieds — 100% REAL 17-CHAR VINs RIGHT ON SEARCH PAGE!)
 * Extracts Schema.org ItemList + per-card prices/km/year + embedded `sub3=<17-char VIN>` from carvertical-block!
 */
export async function searchLArgusFr(query, { minYear = '', maxPrice = '', maxKm = '', onStage1 = null } = {}) {
  const t0 = Date.now();
  const { makeSlug, baseModelSlug, modelSlug, mercedesBadge, bmwSeriesNum, vehicleType } = parseMakeModelQuery(query);
  if (vehicleType === 'motorcycle' || vehicleType === 'truck' || vehicleType === 'quad') {
    return { marketplace: 'largus.fr', tookMs: 0, count: 0, top3: [], listings: [] };
  }
  const frClassSlug = mercedesBadge ? `classe-${mercedesBadge.cls}` : bmwSeriesNum ? `serie-${bmwSeriesNum.series}` : null;
  const modSlugs = [...new Set([frClassSlug, baseModelSlug, modelSlug].filter(Boolean))];
  const urlCandidates = modSlugs.map((mod) => `https://occasion.largus.fr/auto/${encodeURIComponent(makeSlug)}/${encodeURIComponent(mod)}/`);
  if (urlCandidates.length === 0 && makeSlug) {
    urlCandidates.push(`https://occasion.largus.fr/auto/${encodeURIComponent(makeSlug)}/`);
  }
  let html = '';
  let winningUrl = null;
  const stage1Deadline = t0 + 10200;
  for (const u of urlCandidates) {
    if (Date.now() > stage1Deadline - 700) break;
    const res = await fetchTextFast(u, { timeoutMs: 5800, retries: 0, priority: 'high', deadlineMs: stage1Deadline });
    if (res.ok && res.text.includes('annonce-')) {
      html = res.text;
      winningUrl = u;
      break;
    }
  }
  if (!html) return { marketplace: 'largus.fr', tookMs: Date.now() - t0, count: 0, top3: [], listings: [] };

  // Adaptive pagination: L'Argus has 100% search-page VINs — fetch pages 2 & 3 when page 1 is full (~72 FR VIN ads!)
  const p1AnnonceCount = (html.match(/\/auto\/annonce-[0-9a-f-]{12,}/gi) || []).length;
  if (winningUrl && p1AnnonceCount >= 35 && Date.now() < stage1Deadline - 1800) {
    const extraRes = await Promise.all(
      [2, 3].map((pg) => fetchTextFast(`${winningUrl}?page=${pg}`, { timeoutMs: 4800, retries: 0, priority: 'page2', deadlineMs: stage1Deadline }))
    );
    for (const er of extraRes) {
      if (er.ok && er.text && er.text.includes('annonce-')) html += '\n' + er.text;
    }
  }

  // Build lookup maps from HTML card blocks keyed by annonce UUID
  const metaByUrl = new Map();
  const cardChunks = html.split(/(?=\/auto\/annonce-[0-9a-f-]{12,})/i);
  for (const chunk of cardChunks.slice(1)) {
    const urlM = chunk.match(/^(\/auto\/annonce-[a-z0-9-]+)/i);
    if (!urlM) continue;
    const relUrl = urlM[1];
    const windowStr = chunk.slice(0, 4800);
    const priceM = windowStr.match(/(\d[\d\s\u00a0\u202f]{2,9})\s*(?:€|&euro;)/i);
    const vinM = windowStr.match(/sub3=([A-HJ-NPR-Z0-9]{17})/i);
    const kmM = windowStr.match(/(\d[\d\s\u00a0\u202f]{1,8})\s*km\b/i);
    const yrM = relUrl.match(/-((?:19|20)\d{2})-(\d+)km/i);
    const prev = metaByUrl.get(relUrl) || {};
    metaByUrl.set(relUrl, {
      priceEur: prev.priceEur || (priceM ? parseDigits(priceM[1]) : null),
      vin: prev.vin || (vinM ? cleanVin(vinM[1]) : null),
      mileageKm: prev.mileageKm || (yrM ? Number(yrM[2]) : kmM ? parseDigits(kmM[1]) : null),
      year: prev.year || (yrM ? Number(yrM[1]) : null),
    });
  }

  // Parse Schema.org ItemList for authoritative titles, images, and canonical URLs
  const ldItems = [];
  const ldMatches = [...html.matchAll(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)];
  for (const m of ldMatches) {
    try {
      const parsed = JSON.parse(m[1]);
      const arr = Array.isArray(parsed) ? parsed : [parsed];
      for (const obj of arr) {
        if (obj?.['@type'] === 'ItemList' && Array.isArray(obj.itemListElement)) {
          ldItems.push(...obj.itemListElement);
        }
      }
    } catch {}
  }

  let listings = ldItems
    .map((el, idx) => {
      const fullUrl = el.url || '';
      const relUrl = fullUrl.replace(/^https?:\/\/[^/]+/i, '');
      const meta = metaByUrl.get(relUrl) || {};
      const urlYrKm = relUrl.match(/-((?:19|20)\d{2})-(\d+)km/i);
      const year = meta.year || (urlYrKm ? Number(urlYrKm[1]) : parseYear(el.name));
      const mileageKm = meta.mileageKm || (urlYrKm ? Number(urlYrKm[2]) : null);
      const title = String(el.name || '').trim() || 'Vehicle';
      const crashed = detectDamagedOrSalvage(title);
      return {
        marketplace: 'largus.fr',
        country: 'FR',
        id: `fr-lg-${idx + 1}-${relUrl.slice(14, 24)}`,
        title,
        variant: null,
        year,
        registration: year ? String(year) : null,
        priceEur: meta.priceEur || null,
        priceFormatted: meta.priceEur ? `€ ${meta.priceEur.toLocaleString('en-US')}` : null,
        negotiable: false,
        mileageKm,
        mileageFormatted: mileageKm ? `${mileageKm.toLocaleString('en-US')} km` : null,
        sellerType: 'Dealer',
        sellerName: "L'Argus France Dealer",
        location: 'France',
        vin: meta.vin || null,
        inspectedBadge: Boolean(meta.vin),
        accidentFree: !crashed,
        crashed,
        damaged: crashed,
        thumbnail: el.image || null,
        url: fullUrl || `https://occasion.largus.fr${relUrl}`,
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
  if (listings.length > 0 && typeof onStage1 === 'function') {
    const preRanked = scoreAndRankListings(listings, query);
    onStage1({ marketplace: 'largus.fr', stage: 1, enrichingDetails: true, tookMs: Date.now() - t0, count: listings.length, top3: preRanked.slice(0, 3), listings: preRanked });
  }
  const missingVinLg = listings.filter((x) => !x.vin).slice(0, 12);
  if (missingVinLg.length > 0) {
    await enrichPortalListingsWithDetails(null, missingVinLg, 12, { concurrency: 6, timeoutMs: 3600, deadlineMs: t0 + 10800, priority: 'medium' });
  }

  const ranked = scoreAndRankListings(listings, query);
  return { marketplace: 'largus.fr', tookMs: Date.now() - t0, count: listings.length, top3: ranked.slice(0, 3), listings: ranked };
}

/**
 * PAN-EU RENAULT GROUP `*.RENEW.AUTO` ENGINE (FR, DE, IT, ES, NL, BE, AT, RO — 100% STRUCTURED VINs + Page 1 & 2!)
 */
async function searchRenewAutoPortal({
  marketplace,
  host,
  searchPath,
  detailPath,
  countryCode,
  countryName,
  fxCurrency = 'EUR',
  query,
  minYear = '',
  maxPrice = '',
  maxKm = '',
}) {
  const t0 = Date.now();
  const { makeSlug, rawWithoutBodyStyle, baseModelSlug, mercedesBadge, bmwSeriesNum, vehicleType } = parseMakeModelQuery(query);
  if (vehicleType === 'motorcycle' || vehicleType === 'truck' || vehicleType === 'quad') {
    return { marketplace, tookMs: 0, count: 0, top3: [], listings: [] };
  }
  const expandedQ = rawWithoutBodyStyle
    .replace(/\bvw\b/gi, 'volkswagen')
    .replace(/\bmb\b/gi, 'mercedes')
    .replace(/\s+/g, ' ')
    .trim();
  const makeModelQ = [makeSlug?.replace(/-/g, ' '), baseModelSlug?.replace(/-/g, ' ')].filter(Boolean).join(' ').trim();
  const classQ =
    mercedesBadge
      ? countryCode === 'DE' || countryCode === 'AT' || countryCode === 'NL'
        ? `mercedes ${mercedesBadge.cls} klasse`
        : `mercedes classe ${mercedesBadge.cls}`
      : bmwSeriesNum
        ? countryCode === 'DE' || countryCode === 'AT'
          ? `bmw ${bmwSeriesNum.series}er`
          : `bmw serie ${bmwSeriesNum.series}`
        : null;
  const qCandidates = [...new Set([expandedQ, makeModelQ, rawWithoutBodyStyle, classQ, baseModelSlug?.replace(/-/g, ' ')].filter((s) => s && s.length >= 2))];
  let combinedText = '';
  let winningCand = null;
  let bestVinCount = 0;
  const stage1Deadline = t0 + 10800;
  for (const cand of qCandidates) {
    if (Date.now() > stage1Deadline - 700) break;
    const res = await fetchTextFast(`https://${host}${searchPath}?query=${encodeURIComponent(cand)}`, {
      timeoutMs: 6000,
      retries: 0,
      priority: 'high',
      deadlineMs: stage1Deadline,
    });
    if (res.ok && res.text) {
      const normalized = res.text.replace(/\\"/g, '"').replace(/\\u002F/g, '/');
      const vCount = new Set([...normalized.matchAll(/"vin":"([A-HJ-NPR-Z0-9]{17})"/g)].map((m) => m[1])).size;
      if (vCount > bestVinCount) {
        bestVinCount = vCount;
        combinedText = normalized;
        winningCand = cand;
      }
      // Fast exit when we already got strong yield (>= 6 VINs); otherwise check model-only candidate
      // (fixes e.g. de/nl/be.renew.auto indexing "VW Golf" where "volkswagen golf" returns 1 VIN vs "golf" returning 24!)
      if (bestVinCount >= 6) break;
    }
  }
  if (!combinedText) return { marketplace, tookMs: Date.now() - t0, count: 0, top3: [], listings: [] };

  // Adaptive page 2 (up to ~48 100%-VIN certified cars per country!)
  const p1Vins = (combinedText.match(/"vin":"[A-HJ-NPR-Z0-9]{17}"/g) || []).length;
  if (winningCand && p1Vins >= 20 && Date.now() < stage1Deadline - 1800) {
    const r2 = await fetchTextFast(`https://${host}${searchPath}?query=${encodeURIComponent(winningCand)}&page=2`, {
      timeoutMs: 4800,
      retries: 0,
      priority: 'page2',
      deadlineMs: stage1Deadline,
    });
    if (r2.ok && r2.text) {
      const norm2 = r2.text.replace(/\\"/g, '"').replace(/\\u002F/g, '/');
      if (/"vin":"[A-HJ-NPR-Z0-9]{17}"/.test(norm2)) combinedText += '\n' + norm2;
    }
  }

  const seenVins = new Set();
  let listings = [];
  const vinMatches = [...combinedText.matchAll(/"vin":"([A-HJ-NPR-Z0-9]{17})"/g)];
  const fxRate = fxCurrency === 'EUR' ? 1 : getFxRate(fxCurrency);
  const minRawPrice = fxCurrency === 'RON' ? 4000 : 1000;
  for (let i = 0; i < vinMatches.length && listings.length < 60; i++) {
    const m = vinMatches[i];
    const vin = cleanVin(m[1]);
    if (!vin || seenVins.has(vin)) continue;
    seenVins.add(vin);
    const prevEnd = i > 0 ? vinMatches[i - 1].index + 20 : Math.max(0, m.index - 3000);
    const nextStart = i + 1 < vinMatches.length ? vinMatches[i + 1].index : m.index + 14000;
    const preSlice = combinedText.slice(Math.max(prevEnd, m.index - 2400), m.index);
    const postSlice = combinedText.slice(m.index, Math.min(nextStart, m.index + 14000));

    const brand = postSlice.match(/"brand":\{[^}]{0,120}"label":"([^"]+)"/)?.[1] || '';
    const model = postSlice.match(/"model":\{[^}]{0,160}"label":"([^"]+)"/)?.[1] || '';
    const version = postSlice.match(/"version":\{[^}]{0,180}"label":"([^"]+)"/)?.[1]?.trim() || '';
    const allPrices = [...postSlice.matchAll(/"priceWithTaxes":(\d+(?:\.\d+)?)/g)]
      .map((p) => Number(p[1]))
      .filter((n) => n >= minRawPrice && n < 10000000);
    const rawPrice = allPrices.length >= 2 ? allPrices[allPrices.length - 1] : allPrices[0] || null;
    const priceEur = rawPrice ? Math.round(rawPrice / fxRate) : null;
    const mileageKm = Number(postSlice.match(/"mileage":(\d+)/)?.[1] || 0) || null;
    const firstRegFull = postSlice.match(/"firstRegistrationDate":"(\d{4}-\d{2}-\d{2})"/)?.[1] || null;
    const year = Number(postSlice.match(/"modelYear":(\d{4})/)?.[1] || 0) || parseYear(firstRegFull);
    const co2Raw = Number(postSlice.match(/"co2":"?(\d{1,3})"?/)?.[1] || 0);
    const co2 = co2Raw > 0 && co2Raw <= 600 ? co2Raw : null;
    const powerHp = Number(postSlice.match(/"powerOutputHp":(\d{2,4})/)?.[1] || 0) || null;
    const fuelType = postSlice.match(/"energy":\{[^}]{0,220}"label":"([^"]+)"/)?.[1] || null;
    const gearbox = preSlice.match(/"transmission":\{[^}]{0,120}"label":"([^"]+)"/)?.[1] || null;
    const locality = postSlice.match(/"locality":"([^"]+)"/)?.[1] || null;
    const dealerName = postSlice.match(/"vehicleExhibitionSite":\{[\s\S]{0,400}?"name":"([^"]+)"/)?.[1] || `Renew Certified ${countryCode}`;
    const productId = postSlice.match(/"productId":"([^"]+)"/)?.[1] || postSlice.match(/"identifier":"([^"]+)"/)?.[1] || null;
    const imgMatch = preSlice.match(/"url":"(https:\/\/[^"]+_(?:medium|large)\.(?:jpg|jpeg|webp|png))"/i) || preSlice.match(/"(https:\/\/[^"]+\.(?:jpg|jpeg|webp|png))"/i);
    const title = [brand, version && version.toLowerCase().includes(model.toLowerCase()) ? version : `${model} ${version}`.trim()].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
    if (!title || !priceEur) continue;
    const crashed = detectDamagedOrSalvage(title);
    const regDisplay = firstRegFull ? `${firstRegFull.slice(5, 7)}/${firstRegFull.slice(0, 4)}` : (year ? String(year) : null);
    listings.push({
      marketplace,
      country: countryCode,
      id: `${countryCode.toLowerCase()}-rn-${vin}`,
      title,
      variant: version || null,
      year,
      registration: regDisplay,
      ...(firstRegFull ? { registrationFullDate: firstRegFull } : {}),
      priceEur,
      priceFormatted: fxCurrency === 'EUR' ? `€ ${priceEur.toLocaleString('en-US')}` : `€ ${priceEur.toLocaleString('en-US')} (${Math.round(rawPrice).toLocaleString('en-US')} ${fxCurrency})`,
      negotiable: false,
      mileageKm,
      mileageFormatted: mileageKm ? `${mileageKm.toLocaleString('en-US')} km` : null,
      powerHp,
      co2,
      fuelType,
      gearbox,
      sellerType: 'Dealer',
      sellerName: dealerName,
      location: locality ? `${locality}, ${countryName}` : countryName,
      vin,
      inspectedBadge: true,
      accidentFree: !crashed,
      crashed,
      damaged: crashed,
      thumbnail: imgMatch ? imgMatch[1] : null,
      url: productId ? `https://${host}${detailPath}?productId=${encodeURIComponent(productId)}` : `https://${host}${searchPath}`,
    });
  }

  listings = listings.filter((x) => isRelevantVehicleListing(x, query));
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

  const ranked = scoreAndRankListings(listings, query);
  return { marketplace, tookMs: Date.now() - t0, count: listings.length, top3: ranked.slice(0, 3), listings: ranked };
}

export const searchRenewAutoFr = (q, opts = {}) => searchRenewAutoPortal({ marketplace: 'fr.renew.auto', host: 'fr.renew.auto', searchPath: '/achat-vehicules-occasions.html', detailPath: '/achat-vehicules-occasions/detail.html', countryCode: 'FR', countryName: 'France', fxCurrency: 'EUR', query: q, ...opts });
export const searchRenewAutoDe = (q, opts = {}) => searchRenewAutoPortal({ marketplace: 'de.renew.auto', host: 'de.renew.auto', searchPath: '/suche.html', detailPath: '/suche/fahrzeugangaben.html', countryCode: 'DE', countryName: 'Germany', fxCurrency: 'EUR', query: q, ...opts });
export const searchRenewAutoIt = (q, opts = {}) => searchRenewAutoPortal({ marketplace: 'it.renew.auto', host: 'it.renew.auto', searchPath: '/acquista-auto-usate.html', detailPath: '/acquista-auto-usate/dettagli.html', countryCode: 'IT', countryName: 'Italy', fxCurrency: 'EUR', query: q, ...opts });
export const searchRenewAutoEs = (q, opts = {}) => searchRenewAutoPortal({ marketplace: 'es.renew.auto', host: 'es.renew.auto', searchPath: '/vehiculos.html', detailPath: '/vehiculos/detalle.html', countryCode: 'ES', countryName: 'Spain', fxCurrency: 'EUR', query: q, ...opts });
export const searchRenewAutoNl = (q, opts = {}) => searchRenewAutoPortal({ marketplace: 'nl.renew.auto', host: 'nl.renew.auto', searchPath: '/occasion-kopen.html', detailPath: '/occasion-kopen/details.html', countryCode: 'NL', countryName: 'Netherlands', fxCurrency: 'EUR', query: q, ...opts });
export const searchRenewAutoBe = (q, opts = {}) => searchRenewAutoPortal({ marketplace: 'fr-be.renew.auto', host: 'fr-be.renew.auto', searchPath: '/achat-vehicules-occasions.html', detailPath: '/achat-vehicules-occasions/details.html', countryCode: 'BE', countryName: 'Belgium', fxCurrency: 'EUR', query: q, ...opts });
export const searchRenewAutoAt = (q, opts = {}) => searchRenewAutoPortal({ marketplace: 'at.renew.auto', host: 'at.renew.auto', searchPath: '/gebrauchtwagen.html', detailPath: '/gebrauchtwagen/fahrzeugdetails.html', countryCode: 'AT', countryName: 'Austria', fxCurrency: 'EUR', query: q, ...opts });
export const searchRenewAutoRo = (q, opts = {}) => searchRenewAutoPortal({ marketplace: 'ro.renew.auto', host: 'ro.renew.auto', searchPath: '/vehicule-de-ocazie.html', detailPath: '/vehicule-de-ocazie/detalii.html', countryCode: 'RO', countryName: 'Romania', fxCurrency: 'EUR', query: q, ...opts });

/**
 * CARVAGO.COM (Pan-EU Certified Dealer Aggregator — STRICTLY EU-27 FILTERED!)
 */
export async function searchCarvagoEu(query, { minYear = '', maxPrice = '', maxKm = '' } = {}) {
  const t0 = Date.now();
  const { makeSlug, baseModelSlug, modelSlug, as24ModelSlug, mercedesBadge, bmwSeriesNum, vehicleType } = parseMakeModelQuery(query);
  if (vehicleType === 'motorcycle' || vehicleType === 'truck' || vehicleType === 'quad') {
    return { marketplace: 'carvago.com', tookMs: 0, count: 0, top3: [], listings: [] };
  }
  const classSlug = mercedesBadge ? `${mercedesBadge.cls}-class` : bmwSeriesNum ? `${bmwSeriesNum.series}-series` : null;
  const modSlugs = [...new Set([as24ModelSlug, baseModelSlug, modelSlug, classSlug].filter(Boolean))];
  const urlCandidates = modSlugs.map((mod) => `https://carvago.com/cars/${encodeURIComponent(makeSlug)}/${encodeURIComponent(mod)}`);
  if (urlCandidates.length === 0 && makeSlug) {
    urlCandidates.push(`https://carvago.com/cars/${encodeURIComponent(makeSlug)}`);
  }
  const parseCarvagoItems = (txt) => {
    const m = txt.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
    if (!m) return [];
    try { return JSON.parse(m[1])?.props?.pageProps?.searchResults?.items || []; } catch { return []; }
  };
  let items = [];
  let winningUrl = null;
  const stage1Deadline = t0 + 10200;
  for (const u of urlCandidates) {
    if (Date.now() > stage1Deadline - 700) break;
    const res = await fetchTextFast(u, { timeoutMs: 5800, retries: 0, priority: 'high', deadlineMs: stage1Deadline });
    if (!res.ok) continue;
    const found = parseCarvagoItems(res.text);
    if (found.length > 0) {
      items = found;
      winningUrl = u;
      break;
    }
  }
  if (winningUrl && items.length >= 18 && Date.now() < stage1Deadline - 1800) {
    const extraRes = await Promise.all(
      [2, 3].map((pg) => fetchTextFast(`${winningUrl}?page=${pg}`, { timeoutMs: 4800, retries: 0, priority: 'page2', deadlineMs: stage1Deadline }))
    );
    const seen = new Set(items.map((x) => String(x?.id || '')));
    for (const er of extraRes) {
      if (!er.ok || !er.text) continue;
      for (const x of parseCarvagoItems(er.text)) {
        const id = String(x?.id || '');
        if (id && !seen.has(id)) { seen.add(id); items.push(x); }
      }
    }
  }

  let listings = items
    .map((x) => {
      const cc = normalizeEuCountryCode(x.location_country || '');
      const priceEur = Number(x.price_information?.nice_price_data?.price || 0) || null;
      const year = parseYear(x.registration_date);
      const mileageKm = Number(x.mileage || 0) || null;
      const title = x.title || `${x.make || ''} ${x.model || ''}`.trim();
      const crashed = detectDamagedOrSalvage(title);
      return {
        marketplace: 'carvago.com',
        country: cc || 'EU',
        id: `cv-${x.id}`,
        title,
        variant: x.power_hp ? `${x.power_hp} hp` : null,
        year,
        registration: x.registration_date ? String(x.registration_date).slice(0, 7).replace(/^(\d{4})-(\d{2})$/, '$2/$1') : (year ? String(year) : null),
        registrationFullDate: x.registration_date || null,
        priceEur: priceEur ? Math.round(priceEur) : null,
        priceFormatted: priceEur ? `€ ${Math.round(priceEur).toLocaleString('en-US')}` : null,
        negotiable: false,
        mileageKm,
        mileageFormatted: mileageKm ? `${mileageKm.toLocaleString('en-US')} km` : null,
        powerHp: x.power_hp || null,
        co2: x.emission?.co2 ?? null,
        seats: x.number_of_seats || null,
        vatDeductible: Boolean(x.vat_reclaimable),
        sellerType: 'Dealer',
        sellerName: 'Carvago EU Certified Partner',
        location: cc || 'EU',
        inspectedBadge: true,
        accidentFree: !crashed,
        crashed,
        damaged: crashed,
        thumbnail: x.images?.[0] || null,
        url: x.id && x.slug ? `https://carvago.com/car/${x.id}/${x.slug}` : 'https://carvago.com',
      };
    })
    .filter((x) => isEu27Listing(x) && isRelevantVehicleListing(x, query));

  if (minYear) listings = listings.filter((x) => !x.year || x.year >= Number(minYear));
  if (maxPrice) listings = listings.filter((x) => !x.priceEur || x.priceEur <= Number(maxPrice));
  if (maxKm) listings = listings.filter((x) => !x.mileageKm || x.mileageKm <= Number(maxKm));

  const ranked = scoreAndRankListings(listings, query);
  return { marketplace: 'carvago.com', tookMs: Date.now() - t0, count: listings.length, top3: ranked.slice(0, 3), listings: ranked };
}

/**
 * GASPEDAAL.NL (Netherlands #1 All-Portal Aggregator — Schema.org ItemList!)
 */
export async function searchGaspedaalNl(query, { minYear = '', maxPrice = '', maxKm = '' } = {}) {
  const t0 = Date.now();
  const { makeSlug, baseModelSlug, modelSlug, mercedesBadge, bmwSeriesNum, vehicleType } = parseMakeModelQuery(query);
  if (vehicleType === 'motorcycle' || vehicleType === 'truck' || vehicleType === 'quad') {
    return { marketplace: 'gaspedaal.nl', tookMs: 0, count: 0, top3: [], listings: [] };
  }
  const nlClassSlug = mercedesBadge ? `${mercedesBadge.cls}-klasse` : bmwSeriesNum ? `${bmwSeriesNum.series}-serie` : null;
  const modSlugs = [...new Set([nlClassSlug, baseModelSlug, modelSlug].filter(Boolean))];
  const urlCandidates = modSlugs.map((mod) => `https://www.gaspedaal.nl/${encodeURIComponent(makeSlug)}/${encodeURIComponent(mod)}`);
  if (urlCandidates.length === 0 && makeSlug) {
    urlCandidates.push(`https://www.gaspedaal.nl/${encodeURIComponent(makeSlug)}`);
  }
  const parseGpLd = (txt) => {
    const matches = [...txt.matchAll(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)];
    for (const m of matches) {
      try {
        const parsed = JSON.parse(m[1]);
        const nodes = Array.isArray(parsed) ? parsed : [parsed];
        for (const obj of nodes) {
          if (obj?.['@type'] === 'ItemList' && Array.isArray(obj.itemListElement) && obj.itemListElement.length > 0) {
            return obj.itemListElement;
          }
        }
      } catch {}
    }
    return [];
  };
  let ldItems = [];
  let winningUrl = null;
  const stage1Deadline = t0 + 10200;
  for (const u of urlCandidates) {
    if (Date.now() > stage1Deadline - 700) break;
    const res = await fetchTextFast(u, { timeoutMs: 5800, retries: 0, priority: 'high', deadlineMs: stage1Deadline });
    if (!res.ok) continue;
    const found = parseGpLd(res.text);
    if (found.length > 0) {
      ldItems = found;
      winningUrl = u;
      break;
    }
  }
  // Gaspedaal pages are ~2 MB HTML each — keep Page 1 lean (24-30 results) to protect VPS bandwidth.
  let listings = ldItems
    .map((el, idx) => {
      const it = el.item || el;
      const priceEur = Number(it.offers?.price || 0) || null;
      const year = parseYear(it.vehicleModelDate || it.productionDate);
      const mileageKm = Number(it.mileageFromOdometer?.value || 0) || null;
      const cfg = String(it.vehicleConfiguration || '');
      const cc = parseDisplacementCc(cfg);
      const kwM = cfg.match(/(\d{2,4})\s*kW/i);
      const title = String(it.name || `${it.brand || ''} ${it.model || ''}`).trim();
      const crashed = detectDamagedOrSalvage(`${title} ${cfg}`);
      return {
        marketplace: 'gaspedaal.nl',
        country: 'NL',
        id: `nl-gp-${it['@id']?.split('#')[1] || idx + 1}`,
        title,
        variant: cfg || null,
        year,
        registration: year ? String(year) : null,
        priceEur: priceEur ? Math.round(priceEur) : null,
        priceFormatted: priceEur ? `€ ${Math.round(priceEur).toLocaleString('en-US')}` : null,
        negotiable: false,
        mileageKm,
        mileageFormatted: mileageKm ? `${mileageKm.toLocaleString('en-US')} km` : null,
        powerHp: kwM ? Math.round(Number(kwM[1]) * 1.35962) : null,
        cc: cc || null,
        fuelType: it.fuelType || null,
        gearbox: /automaat/i.test(cfg) ? 'Automatic' : /handgeschakeld/i.test(cfg) ? 'Manual' : null,
        sellerType: 'Dealer',
        sellerName: it.offers?.seller?.name || 'Dutch Dealer',
        location: it.offers?.seller?.address?.addressLocality ? `${it.offers.seller.address.addressLocality}, NL` : 'Netherlands',
        inspectedBadge: false,
        accidentFree: !crashed,
        crashed,
        damaged: crashed,
        thumbnail: it.image || null,
        url: it.url || it['@id'] || 'https://www.gaspedaal.nl',
      };
    })
    .filter((x) => isRelevantVehicleListing(x, query));

  if (minYear) listings = listings.filter((x) => !x.year || x.year >= Number(minYear));
  if (maxPrice) listings = listings.filter((x) => !x.priceEur || x.priceEur <= Number(maxPrice));
  if (maxKm) listings = listings.filter((x) => !x.mileageKm || x.mileageKm <= Number(maxKm));

  const ranked = scoreAndRankListings(listings, query);
  return { marketplace: 'gaspedaal.nl', tookMs: Date.now() - t0, count: listings.length, top3: ranked.slice(0, 3), listings: ranked };
}

/**
 * AUTOTRADER.NL (Netherlands — __NEXT_DATA__ + Dutch RDW Plates!) & GEBRAUCHTWAGEN.AT (Austria — __NEXT_DATA__!)
 */
async function searchAutoScoutSisterPortal({ marketplace, host, pathRoot, countryCode, countryName, query, minYear = '', maxPrice = '', maxKm = '', onStage1 = null }) {
  const t0 = Date.now();
  const { makeSlug, baseModelSlug, modelSlug, as24ModelSlug, mercedesBadge, vehicleType } = parseMakeModelQuery(query);
  if (vehicleType === 'motorcycle' || vehicleType === 'truck' || vehicleType === 'quad') {
    return { marketplace, tookMs: 0, count: 0, top3: [], listings: [] };
  }
  const mercSlug = mercedesBadge ? `${mercedesBadge.cls}-klasse` : null;
  const slugCandidates = [...new Set([mercSlug, as24ModelSlug, baseModelSlug, modelSlug].filter(Boolean))];
  const urlCandidates = slugCandidates.map((mod) => `https://${host}/${pathRoot}/${encodeURIComponent(makeSlug)}/${encodeURIComponent(mod)}/`);
  if (urlCandidates.length === 0 && makeSlug) {
    urlCandidates.push(`https://${host}/${pathRoot}/${encodeURIComponent(makeSlug)}/`);
  }
  const parseSisterRows = (txt) => {
    const m = txt.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
    if (!m) return [];
    try { return JSON.parse(m[1])?.props?.pageProps?.listings || []; } catch { return []; }
  };
  let rows = [];
  let winningUrl = null;
  const stage1Deadline = t0 + 10200;
  for (const u of urlCandidates) {
    if (Date.now() > stage1Deadline - 700) break;
    const res = await fetchTextFast(u, { timeoutMs: 5800, retries: 0, priority: 'high', deadlineMs: stage1Deadline });
    if (!res.ok) continue;
    const found = parseSisterRows(res.text);
    if (found.length > 0) {
      rows = found;
      winningUrl = u;
      break;
    }
  }
  if (winningUrl && rows.length >= 14 && Date.now() < stage1Deadline - 1800) {
    const r2 = await fetchTextFast(`${winningUrl}?page=2`, { timeoutMs: 4800, retries: 0, priority: 'page2', deadlineMs: stage1Deadline });
    if (r2.ok && r2.text) {
      const seen = new Set(rows.map((x) => String(x?.id || '')));
      for (const x of parseSisterRows(r2.text)) {
        const id = String(x?.id || '');
        if (id && !seen.has(id)) { seen.add(id); rows.push(x); }
      }
    }
  }

  let listings = rows
    .map((x) => {
      const regDetail = x.vehicleDetails?.find((d) => d.iconName === 'calendar')?.data || null;
      const year = parseYear(regDetail) || parseYear(x.vehicle?.jsonLd?.vehicleModelDate);
      const plate = x.vehicle?.jsonLd?.licensePlate ? String(x.vehicle.jsonLd.licensePlate).trim().toUpperCase() : null;
      const title = `${x.vehicle?.make || ''} ${x.vehicle?.model || ''} ${x.vehicle?.modelVersionInput || x.vehicle?.variant || ''}`.replace(/\s+/g, ' ').trim();
      const crashed = detectDamagedOrSalvage(title);
      return {
        marketplace,
        country: countryCode,
        id: `${countryCode.toLowerCase()}-as-${x.id}`,
        title,
        variant: x.vehicle?.modelVersionInput || x.vehicle?.variant || null,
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
        sellerName: x.seller?.companyName || `${countryName} Dealer`,
        location: `${x.location?.city || ''} ${x.location?.zip || ''}, ${countryCode}`.trim(),
        licensePlate: plate,
        inspectedBadge: Boolean(plate),
        accidentFree: !crashed,
        crashed,
        damaged: crashed,
        thumbnail: x.images?.[0] || null,
        url: x.url ? (x.url.startsWith('http') ? x.url : `https://${host}${x.url}`) : `https://${host}`,
      };
    })
    .filter((x) => isRelevantVehicleListing(x, query));

  if (minYear) listings = listings.filter((x) => !x.year || x.year >= Number(minYear));
  if (maxPrice) listings = listings.filter((x) => !x.priceEur || x.priceEur <= Number(maxPrice));
  if (maxKm) listings = listings.filter((x) => !x.mileageKm || x.mileageKm <= Number(maxKm));

  if (listings.length > 0 && typeof onStage1 === 'function') {
    const preRanked = scoreAndRankListings(listings, query);
    onStage1({ marketplace, stage: 1, enrichingDetails: true, tookMs: Date.now() - t0, count: listings.length, top3: preRanked.slice(0, 3), listings: preRanked });
  }

  if (countryCode === 'NL') {
    const rdwDeadline = t0 + 10200;
    await mapWithConcurrency(listings.filter((x) => x.licensePlate).slice(0, 14), 6, async (item) => {
      if (Date.now() > rdwDeadline - 500) return;
      const rdw = await lookupDutchRdwByKenteken(item.licensePlate, { fastSearch: true });
      if (rdw) {
        if (rdw.registration) item.registration = rdw.registration;
        if (rdw.registrationFullDate) item.registrationFullDate = rdw.registrationFullDate;
        if (rdw.cc) item.cc = rdw.cc;
        if (rdw.co2 != null) item.co2 = rdw.co2;
        if (rdw.rdwCatalogPriceEur) item.rdwCatalogPriceEur = rdw.rdwCatalogPriceEur;
        if (rdw.rdwNetPreTaxEur) item.rdwNetPreTaxEur = rdw.rdwNetPreTaxEur;
        item._needsImportRecalc = true;
      }
    });
    const noPlateNl = listings.filter((x) => !x.licensePlate).slice(0, 12);
    if (noPlateNl.length > 0 && Date.now() < t0 + 10200) {
      await enrichPortalListingsWithDetails(null, noPlateNl, 12, { concurrency: 6, timeoutMs: 3600, deadlineMs: t0 + 10800, priority: 'medium' });
    }
  } else {
    await enrichPortalListingsWithDetails(null, listings, 8, { concurrency: 6, timeoutMs: 3400, deadlineMs: t0 + 10400, priority: 'low' });
  }

  const ranked = scoreAndRankListings(listings, query);
  return { marketplace, tookMs: Date.now() - t0, count: listings.length, top3: ranked.slice(0, 3), listings: ranked };
}

export const searchAutoTraderNl = (q, opts = {}) => searchAutoScoutSisterPortal({ marketplace: 'autotrader.nl', host: 'www.autotrader.nl', pathRoot: 'auto', countryCode: 'NL', countryName: 'Netherlands', query: q, ...opts });
export const searchGebrauchtwagenAt = (q, opts = {}) => searchAutoScoutSisterPortal({ marketplace: 'gebrauchtwagen.at', host: 'www.gebrauchtwagen.at', pathRoot: 'angebote', countryCode: 'AT', countryName: 'Austria', query: q, ...opts });

/**
 * AUTOMOBILE.IT (Italy — __NEXT_DATA__.props.pageProps.apiResults.result.resultList)
 */
export async function searchAutomobileIt(query, { minYear = '', maxPrice = '', maxKm = '', onStage1 = null } = {}) {
  const t0 = Date.now();
  const { makeSlug, baseModelSlug, modelSlug, vehicleType } = parseMakeModelQuery(query);
  if (vehicleType === 'motorcycle' || vehicleType === 'truck' || vehicleType === 'quad') {
    return { marketplace: 'automobile.it', tookMs: 0, count: 0, top3: [], listings: [] };
  }
  const slugs = [...new Set([`${makeSlug}-${baseModelSlug}`, `${makeSlug}-${modelSlug}`].filter((s) => !s.endsWith('-')))];
  if (slugs.length === 0 && makeSlug) slugs.push(makeSlug);
  const parseAmRows = (txt) => {
    const m = txt.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
    if (!m) return [];
    try { return JSON.parse(m[1])?.props?.pageProps?.apiResults?.result?.resultList || []; } catch { return []; }
  };
  let rows = [];
  let winningSlug = null;
  const stage1Deadline = t0 + 10200;
  for (const s of slugs) {
    if (Date.now() > stage1Deadline - 700) break;
    const res = await fetchTextFast(`https://www.automobile.it/${encodeURIComponent(s)}`, { timeoutMs: 5800, retries: 0, priority: 'high', deadlineMs: stage1Deadline });
    if (!res.ok) continue;
    const found = parseAmRows(res.text);
    if (found.length > 0) {
      rows = found;
      winningSlug = s;
      break;
    }
  }
  if (winningSlug && rows.length >= 18 && Date.now() < stage1Deadline - 1800) {
    const r2 = await fetchTextFast(`https://www.automobile.it/${encodeURIComponent(winningSlug)}?page=2`, { timeoutMs: 4800, retries: 0, priority: 'page2', deadlineMs: stage1Deadline });
    if (r2.ok && r2.text) {
      const seen = new Set(rows.map((x) => String(x?.id || x?.url || '')));
      for (const x of parseAmRows(r2.text)) {
        const k = String(x?.id || x?.url || '');
        if (k && !seen.has(k)) { seen.add(k); rows.push(x); }
      }
    }
  }

  let listings = rows
    .map((x, idx) => {
      const detailsTxt = Array.isArray(x.details) ? x.details.join(' · ') : '';
      const priceEur = parseDigits(x.formattedPrice || x.price);
      const kmM = detailsTxt.match(/(\d[\d.,]*)\s*km/i);
      const mileageKm = kmM ? parseDigits(kmM[1]) : null;
      const year = parseYear(detailsTxt) || parseYear(x.title);
      const title = String(x.title || '').trim();
      const crashed = detectDamagedOrSalvage(`${title} ${detailsTxt}`);
      return {
        marketplace: 'automobile.it',
        country: 'IT',
        id: `it-am-${x.id || idx + 1}`,
        title,
        variant: detailsTxt || null,
        year,
        registration: year ? String(year) : null,
        priceEur,
        priceFormatted: priceEur ? `€ ${priceEur.toLocaleString('en-US')}` : x.formattedPrice || null,
        negotiable: false,
        mileageKm,
        mileageFormatted: mileageKm ? `${mileageKm.toLocaleString('en-US')} km` : null,
        sellerType: x.dealerName ? 'Dealer' : 'Private',
        sellerName: x.dealerName || 'Italian Seller',
        location: x.location ? `${x.location}, IT` : 'Italy',
        inspectedBadge: false,
        accidentFree: !crashed,
        crashed,
        damaged: crashed,
        thumbnail: x.images?.[0] || x.imageUrl || null,
        url: x.url ? (x.url.startsWith('http') ? x.url : `https://www.automobile.it${x.url}`) : 'https://www.automobile.it',
      };
    })
    .filter((x) => isRelevantVehicleListing(x, query));

  if (minYear) listings = listings.filter((x) => !x.year || x.year >= Number(minYear));
  if (maxPrice) listings = listings.filter((x) => !x.priceEur || x.priceEur <= Number(maxPrice));
  if (maxKm) listings = listings.filter((x) => !x.mileageKm || x.mileageKm <= Number(maxKm));

  if (listings.length > 0 && typeof onStage1 === 'function') {
    const preRanked = scoreAndRankListings(listings, query);
    onStage1({ marketplace: 'automobile.it', stage: 1, enrichingDetails: true, tookMs: Date.now() - t0, count: listings.length, top3: preRanked.slice(0, 3), listings: preRanked });
  }
  await enrichPortalListingsWithDetails(null, listings, 10, { concurrency: 5, timeoutMs: 3400, deadlineMs: t0 + 10400 });
  const ranked = scoreAndRankListings(listings, query);
  return { marketplace: 'automobile.it', tookMs: Date.now() - t0, count: listings.length, top3: ranked.slice(0, 3), listings: ranked };
}

/**
 * SCHIBSTED EU-27 NORDIC ENGINE (`blocket.se` SE & `dba.dk` DK — strictly EU-27, NO `finn.no`!)
 * Detail enrichment yields 83–100% REAL VINs + SE/DK License Plates (and DK DMR unlocks VINs from DK plates!).
 */
async function searchSchibstedEuNordicPortal({ marketplace, host, countryCode, countryName, fxCurrency, query, minYear = '', maxPrice = '', maxKm = '', onStage1 = null }) {
  const t0 = Date.now();
  const { searchQueryClean, vehicleType } = parseMakeModelQuery(query);
  const seg = vehicleType === 'motorcycle' || vehicleType === 'quad' ? 'mc' : 'car';
  const res = await fetchTextFast(`https://${host}/mobility/search/${seg}?q=${encodeURIComponent(searchQueryClean)}`, { timeoutMs: 6500, retries: 0, priority: 'high', deadlineMs: t0 + 7500 });
  if (!res.ok) return { marketplace, tookMs: Date.now() - t0, count: 0, top3: [], listings: [] };

  const ldMatches = [...res.text.matchAll(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)];
  let ldItems = [];
  for (const m of ldMatches) {
    try {
      const obj = JSON.parse(m[1]);
      const arr = Array.isArray(obj) ? obj : [obj];
      for (const o of arr) {
        const listNode =
          o?.['@type'] === 'ItemList'
            ? o
            : o?.mainEntity?.['@type'] === 'ItemList'
              ? o.mainEntity
              : null;
        if (listNode && Array.isArray(listNode.itemListElement)) {
          ldItems.push(...listNode.itemListElement);
        }
      }
    } catch {}
  }

  let listings = ldItems
    .slice(0, 32)
    .map((el, idx) => {
      const it = el.item || el;
      const rawPrice = Number(it.offers?.price || 0) || null;
      const curr = String(it.offers?.priceCurrency || fxCurrency || 'EUR').toUpperCase();
      const priceEur = rawPrice > 0 ? (curr === 'EUR' ? Math.round(rawPrice) : Math.round(rawPrice / getFxRate(curr))) : null;
      const desc = String(it.description || '');
      const title = String(it.name || '').trim();
      const year = parseYear(title) || parseYear(desc);
      let mileageKm = null;
      if (countryCode === 'SE') {
        const milM = `${title} ${desc}`.match(/(\d[\d\s.]*)\s*mil\b/i);
        if (milM) mileageKm = parseDigits(milM[1]) * 10;
      }
      if (!mileageKm) {
        const kmM = `${title} ${desc}`.match(/(\d[\d\s.]*)\s*km\b/i);
        if (kmM) mileageKm = parseDigits(kmM[1]);
      }
      const crashed = detectDamagedOrSalvage(`${title} ${desc}`);
      const fullUrl = it.url || el.url || `https://${host}`;
      const idM = fullUrl.match(/\/item\/(\d+)/);
      return {
        marketplace,
        country: countryCode,
        id: `${countryCode.toLowerCase()}-sc-${idM ? idM[1] : idx + 1}`,
        title,
        variant: desc ? desc.slice(0, 120) : null,
        year,
        registration: year ? String(year) : null,
        priceEur,
        priceFormatted: priceEur && curr !== 'EUR' ? `€ ${priceEur.toLocaleString('en-US')} (${rawPrice.toLocaleString('en-US')} ${curr})` : priceEur ? `€ ${priceEur.toLocaleString('en-US')}` : null,
        negotiable: false,
        mileageKm,
        mileageFormatted: mileageKm ? `${mileageKm.toLocaleString('en-US')} km` : null,
        sellerType: 'Dealer',
        sellerName: `${countryName} Seller`,
        location: countryName,
        inspectedBadge: false,
        accidentFree: !crashed,
        crashed,
        damaged: crashed,
        thumbnail: Array.isArray(it.image) ? it.image[0] : it.image || null,
        url: fullUrl,
      };
    })
    .filter((x) => isRelevantVehicleListing(x, query));

  if (minYear) listings = listings.filter((x) => !x.year || x.year >= Number(minYear));
  if (maxPrice) listings = listings.filter((x) => !x.priceEur || x.priceEur <= Number(maxPrice));
  if (maxKm) listings = listings.filter((x) => !x.mileageKm || x.mileageKm <= Number(maxKm));

  if (listings.length > 0 && typeof onStage1 === 'function') {
    const preRanked = scoreAndRankListings(listings, query);
    onStage1({ marketplace, stage: 1, enrichingDetails: true, tookMs: Date.now() - t0, count: listings.length, top3: preRanked.slice(0, 3), listings: preRanked });
  }
  // Polite concurrency=4 on blocket.se prevents burst 429s; dba.dk handles concurrency=6 cleanly (80%+ VIN+plate yield!)
  const nordicConc = countryCode === 'SE' ? 4 : 6;
  await enrichPortalListingsWithDetails(null, listings, 26, { concurrency: nordicConc, timeoutMs: 3600, deadlineMs: t0 + 11400, priority: 'medium' });
  const ranked = scoreAndRankListings(listings, query);
  return { marketplace, tookMs: Date.now() - t0, count: listings.length, top3: ranked.slice(0, 3), listings: ranked };
}

export const searchBlocketSe = (q, opts = {}) => searchSchibstedEuNordicPortal({ marketplace: 'blocket.se', host: 'www.blocket.se', countryCode: 'SE', countryName: 'Sweden', fxCurrency: 'SEK', query: q, ...opts });
export const searchDbaDk = (q, opts = {}) => searchSchibstedEuNordicPortal({ marketplace: 'dba.dk', host: 'www.dba.dk', countryCode: 'DK', countryName: 'Denmark', fxCurrency: 'DKK', query: q, ...opts });

/**
 * MOBILE.BG (Bulgaria #1 Car Portal — Windows-1251 decoded + detail VIN scan!)
 */
export async function searchMobileBg(query, { minYear = '', maxPrice = '', maxKm = '', onStage1 = null } = {}) {
  const t0 = Date.now();
  const { makeSlug, baseModelSlug, modelSlug, mercedesBadge, bmwSeriesNum, vehicleType } = parseMakeModelQuery(query);
  if (vehicleType === 'motorcycle' || vehicleType === 'truck' || vehicleType === 'quad') {
    return { marketplace: 'mobile.bg', tookMs: 0, count: 0, top3: [], listings: [] };
  }
  const bgMakes = makeSlug === 'volkswagen' ? ['vw', 'volkswagen'] : makeSlug === 'mercedes-benz' ? ['mercedes', 'mercedes-benz'] : [makeSlug];
  const bgMercSlugs = mercedesBadge ? [`${mercedesBadge.cls}-klasa`, `${mercedesBadge.cls}-${mercedesBadge.num}`] : bmwSeriesNum ? [`${bmwSeriesNum.series}-seriya`] : [];
  const modSlugs = [...new Set([...bgMercSlugs, baseModelSlug, modelSlug].filter(Boolean))];
  const bgUrls = [];
  for (const bgMake of bgMakes) {
    if (modSlugs.length > 0) {
      for (const mod of modSlugs) bgUrls.push(`https://www.mobile.bg/obiavi/avtomobili-dzhipove/${encodeURIComponent(bgMake)}/${encodeURIComponent(mod)}`);
    } else {
      bgUrls.push(`https://www.mobile.bg/obiavi/avtomobili-dzhipove/${encodeURIComponent(bgMake)}/namira-se-v-balgariya`);
    }
  }
  const fetchBg1251 = async (url, priority = 'high') => {
    const acquired = await acquireGlobalHttpSlot(priority, t0 + 9800);
    if (!acquired) return '';
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 5500);
    try {
      const r = await fetch(url, {
        signal: ctrl.signal,
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36' },
      });
      if (!r.ok) return '';
      const buf = await r.arrayBuffer();
      return new TextDecoder('windows-1251').decode(buf);
    } catch {
      return '';
    } finally {
      clearTimeout(timer);
      releaseGlobalHttpSlot(priority);
    }
  };
  let html = '';
  let winningUrl = null;
  for (const u of bgUrls) {
    if (Date.now() - t0 > 7500) break;
    const decoded = await fetchBg1251(u, 'high');
    if (decoded.includes('obiava-')) {
      html = decoded;
      winningUrl = u;
      break;
    }
  }
  if (!html) return { marketplace: 'mobile.bg', tookMs: Date.now() - t0, count: 0, top3: [], listings: [] };
  if (winningUrl && Date.now() - t0 < 7800) {
    const p2 = await fetchBg1251(`${winningUrl}/p-2`, 'page2');
    if (p2.includes('obiava-')) html += '\n' + p2;
  }

  const blocks = html.split(/<div[^>]+class="[^"]*\bitem\b[^"]*"[^>]*id="ida_?/i).slice(1);
  let listings = blocks
    .slice(0, 70)
    .map((blk, idx) => {
      const hrefM = blk.match(/href="(\/\/www\.mobile\.bg\/obiava-\d+[^"]+)"/i);
      const titleM = blk.match(/class="title[^"]*"[^>]*>([\s\S]*?)<\/a>/i);
      const priceM = blk.match(/class="price[^"]*"[^>]*>[\s\S]*?<div>([\s\S]*?)<\/div>/i);
      const imgM = blk.match(/<img[^>]+src="(\/\/[^"]+\.(?:webp|jpg|jpeg))"/i);
      const cleanTxt = blk.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
      const title = titleM ? titleM[1].replace(/<[^>]+>/g, '').trim() : 'Vehicle';
      const priceRawStr = priceM ? priceM[1].replace(/<[^>]+>/g, '').trim() : '';
      const rawNum = parseDigits(priceRawStr);
      const isBgn = /лв|BGN/i.test(priceRawStr);
      const priceEur = rawNum > 0 ? (isBgn ? Math.round(rawNum / 1.95583) : rawNum) : null;
      const year = parseYear(cleanTxt) || parseYear(title);
      const kmM = cleanTxt.match(/(\d[\d\s]*)\s*(?:км|km)/i);
      const mileageKm = kmM ? parseDigits(kmM[1]) : null;
      const crashed = detectDamagedOrSalvage(`${title} ${cleanTxt}`);
      return {
        marketplace: 'mobile.bg',
        country: 'BG',
        id: `bg-mb-${idx + 1}-${hrefM?.[1]?.match(/obiava-(\d+)/)?.[1] || idx}`,
        title,
        variant: null,
        year,
        registration: year ? String(year) : null,
        priceEur,
        priceFormatted: priceEur ? `€ ${priceEur.toLocaleString('en-US')}` : null,
        negotiable: false,
        mileageKm,
        mileageFormatted: mileageKm ? `${mileageKm.toLocaleString('en-US')} km` : null,
        sellerType: 'Dealer',
        sellerName: 'Bulgarian Seller (mobile.bg)',
        location: 'Bulgaria',
        inspectedBadge: false,
        accidentFree: !crashed,
        crashed,
        damaged: crashed,
        thumbnail: imgM ? `https:${imgM[1]}` : null,
        url: hrefM ? `https:${hrefM[1]}` : 'https://www.mobile.bg',
      };
    })
    .filter((x) => isRelevantVehicleListing(x, query));

  if (minYear) listings = listings.filter((x) => !x.year || x.year >= Number(minYear));
  if (maxPrice) listings = listings.filter((x) => !x.priceEur || x.priceEur <= Number(maxPrice));
  if (maxKm) listings = listings.filter((x) => !x.mileageKm || x.mileageKm <= Number(maxKm));

  if (listings.length > 0 && typeof onStage1 === 'function') {
    const preRanked = scoreAndRankListings(listings, query);
    onStage1({ marketplace: 'mobile.bg', stage: 1, enrichingDetails: true, tookMs: Date.now() - t0, count: listings.length, top3: preRanked.slice(0, 3), listings: preRanked });
  }
  await enrichPortalListingsWithDetails(null, listings, 10, { concurrency: 5, timeoutMs: 3400, deadlineMs: t0 + 10400 });
  const ranked = scoreAndRankListings(listings, query);
  return { marketplace: 'mobile.bg', tookMs: Date.now() - t0, count: listings.length, top3: ranked.slice(0, 3), listings: ranked };
}

/**
 * AUTO.BG (Bulgaria #2 Car Portal — Clean UTF-8 SSR + detail VIN scan!)
 */
export async function searchAutoBg(query, { minYear = '', maxPrice = '', maxKm = '', onStage1 = null } = {}) {
  const t0 = Date.now();
  const { makeSlug, baseModelSlug, modelSlug, mercedesBadge, bmwSeriesNum, vehicleType } = parseMakeModelQuery(query);
  if (vehicleType === 'motorcycle' || vehicleType === 'truck' || vehicleType === 'quad') {
    return { marketplace: 'auto.bg', tookMs: 0, count: 0, top3: [], listings: [] };
  }
  const bgMakes = makeSlug === 'volkswagen' ? ['vw', 'volkswagen'] : makeSlug === 'mercedes-benz' ? ['mercedes', 'mercedes-benz'] : [makeSlug];
  const bgAutoSlugs = mercedesBadge ? [`${mercedesBadge.cls}-${mercedesBadge.num}`, `${mercedesBadge.cls}-klasa`] : bmwSeriesNum ? [`${bmwSeriesNum.series}-seriya`] : [];
  const modSlugs = [...new Set([...bgAutoSlugs, baseModelSlug, modelSlug].filter(Boolean))];
  const bgUrls = [];
  for (const bgMake of bgMakes) {
    if (modSlugs.length > 0) {
      for (const mod of modSlugs) bgUrls.push(`https://www.auto.bg/obiavi/avtomobili-dzhipove/${encodeURIComponent(bgMake)}/${encodeURIComponent(mod)}`);
    } else {
      bgUrls.push(`https://www.auto.bg/obiavi/avtomobili-dzhipove/${encodeURIComponent(bgMake)}`);
    }
  }
  let html = '';
  let winningUrl = null;
  const stage1Deadline = t0 + 10200;
  for (const u of bgUrls) {
    if (Date.now() > stage1Deadline - 800) break;
    const res = await fetchTextFast(u, { timeoutMs: 5600, retries: 0, priority: 'high', deadlineMs: stage1Deadline });
    if (res.ok && res.text.includes('/obiava/')) {
      html = res.text;
      winningUrl = u;
      break;
    }
  }
  if (!html) return { marketplace: 'auto.bg', tookMs: Date.now() - t0, count: 0, top3: [], listings: [] };
  if (winningUrl && Date.now() < stage1Deadline - 1800) {
    const r2 = await fetchTextFast(`${winningUrl}/page/2`, { timeoutMs: 4800, retries: 0, priority: 'page2', deadlineMs: stage1Deadline });
    if (r2.ok && r2.text && r2.text.includes('/obiava/')) html += '\n' + r2.text;
  }

  const cards = html.split(/<app-advert-l\b/i).slice(1);
  let listings = cards
    .slice(0, 70)
    .map((c, idx) => {
      const hrefM = c.match(/href="(\/obiava\/\d+[^"]*)"/i);
      const alts = [...c.matchAll(/alt="([^"]{4,})"/gi)]
        .map((m) => m[1].trim())
        .filter((a) => !/^(?:топ\s*обява|vip|промо|нова|top|badge)/i.test(a));
      const slugTitle = hrefM?.[1]
        ? hrefM[1]
            .replace(/^\/obiava\/\d+\//i, '')
            .replace(/[-_]+/g, ' ')
            .replace(/\b\w/g, (ch) => ch.toUpperCase())
            .trim()
        : '';
      const imgMatches = [...c.matchAll(/src="((?:https?:)?\/\/[^"]+\.(?:webp|jpg|jpeg))"/gi)]
        .map((m) => m[1])
        .filter((u) => !/top|vip|badge|icon|logo/i.test(u));
      const imgSrc = imgMatches[0] || c.match(/src="((?:https?:)?\/\/[^"]+\.(?:webp|jpg|jpeg))"/i)?.[1] || null;
      const txt = c.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
      const eurM = txt.match(/(\d[\d\s]{2,8})\s*(?:€|EUR)/i);
      const bgnM = txt.match(/(\d[\d\s]{2,8})\s*(?:лв|BGN)/i);
      const priceEur = eurM ? parseDigits(eurM[1]) : bgnM ? Math.round(parseDigits(bgnM[1]) / 1.95583) : null;
      const year = parseYear(txt) || parseYear(alts[0] || slugTitle);
      const kmM = txt.match(/(\d[\d\s]{1,8})\s*(?:км|km)/i);
      const mileageKm = kmM ? parseDigits(kmM[1]) : null;
      const title = (alts[0] || slugTitle || txt.slice(0, 60)).trim();
      const crashed = detectDamagedOrSalvage(`${title} ${txt}`);
      return {
        marketplace: 'auto.bg',
        country: 'BG',
        id: `bg-au-${hrefM?.[1]?.match(/\/obiava\/(\d+)/)?.[1] || idx + 1}`,
        title,
        variant: null,
        year,
        registration: year ? String(year) : null,
        priceEur,
        priceFormatted: priceEur ? `€ ${priceEur.toLocaleString('en-US')}` : null,
        negotiable: false,
        mileageKm,
        mileageFormatted: mileageKm ? `${mileageKm.toLocaleString('en-US')} km` : null,
        sellerType: 'Dealer',
        sellerName: 'Bulgarian Seller (auto.bg)',
        location: 'Bulgaria',
        inspectedBadge: false,
        accidentFree: !crashed,
        crashed,
        damaged: crashed,
        thumbnail: imgSrc ? (imgSrc.startsWith('http') ? imgSrc : `https:${imgSrc}`) : null,
        url: hrefM ? `https://www.auto.bg${hrefM[1]}` : 'https://www.auto.bg',
      };
    })
    .filter((x) => isRelevantVehicleListing(x, query));

  if (minYear) listings = listings.filter((x) => !x.year || x.year >= Number(minYear));
  if (maxPrice) listings = listings.filter((x) => !x.priceEur || x.priceEur <= Number(maxPrice));
  if (maxKm) listings = listings.filter((x) => !x.mileageKm || x.mileageKm <= Number(maxKm));

  if (listings.length > 0 && typeof onStage1 === 'function') {
    const preRanked = scoreAndRankListings(listings, query);
    onStage1({ marketplace: 'auto.bg', stage: 1, enrichingDetails: true, tookMs: Date.now() - t0, count: listings.length, top3: preRanked.slice(0, 3), listings: preRanked });
  }
  await enrichPortalListingsWithDetails(null, listings, 10, { concurrency: 5, timeoutMs: 3400, deadlineMs: t0 + 10400 });
  const ranked = scoreAndRankListings(listings, query);
  return { marketplace: 'auto.bg', tookMs: Date.now() - t0, count: listings.length, top3: ranked.slice(0, 3), listings: ranked };
}

/**
 * Greece #2 Classifieds — xe.gr (Χρυσή Ευκαιρία):
 * Pure HTTP 200 SSR embedded JSON (`data-json-data`), ZERO Cloudflare — provides live Greek listings
 * even from cloud datacenter IPs!
 */
export async function searchXeGr(query, { minYear = '', maxPrice = '', maxKm = '' } = {}) {
  const t0 = Date.now();
  const parsed = parseMakeModelQuery(query);
  const rawQ = (parsed.rawWithoutBodyStyle || parsed.searchQueryClean || query || '').trim();
  // xe.gr indexes full manufacturer names ("volkswagen", "mercedes"), not abbreviations ("vw", "mb")!
  const cleanQ = rawQ.replace(/^vw\b/i, 'volkswagen').replace(/^mb\b/i, 'mercedes').replace(/^chevy\b/i, 'chevrolet');
  if (!cleanQ) return { marketplace: 'xe.gr', tookMs: Date.now() - t0, count: 0, top3: [], listings: [] };

  const sp = new URLSearchParams({
    transaction_name: 'buy',
    item_type: 'auto',
    free_text: cleanQ,
  });
  if (minYear) sp.set('minimum_registration_year', String(minYear));
  if (maxPrice) sp.set('maximum_price', String(maxPrice));
  if (maxKm) sp.set('maximum_mileage_km', String(maxKm));

  const parseXeRows = (txt) => {
    const dataAttrM = txt.match(/data-json-data="([^"]{40,})"/i);
    if (!dataAttrM) return [];
    try {
      const decoded = dataAttrM[1]
        .replace(/&quot;/g, '"')
        .replace(/&amp;/g, '&')
        .replace(/&#39;/g, "'")
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>');
      const parsedJson = JSON.parse(decoded);
      return Array.isArray(parsedJson?.results) ? parsedJson.results : [];
    } catch {
      return [];
    }
  };

  const url = `https://www.xe.gr/automoto/results?${sp.toString()}`;
  const stage1Deadline = t0 + 10200;
  const res = await fetchTextFast(url, { timeoutMs: 6500, retries: 0, priority: 'high', deadlineMs: stage1Deadline });
  if (!res.ok || !res.text) {
    return { marketplace: 'xe.gr', tookMs: Date.now() - t0, count: 0, top3: [], listings: [] };
  }

  let rows = parseXeRows(res.text);
  if (rows.length >= 30 && Date.now() < stage1Deadline - 1800) {
    const extraRes = await Promise.all(
      [2, 3].map((pg) => {
        const spPg = new URLSearchParams(sp);
        spPg.set('page', String(pg));
        return fetchTextFast(`https://www.xe.gr/automoto/results?${spPg.toString()}`, {
          timeoutMs: 4800,
          retries: 0,
          priority: 'page2',
          deadlineMs: stage1Deadline,
        });
      })
    );
    const seenIds = new Set(rows.map((x) => String(x?.id || x?.url || '')));
    for (const er of extraRes) {
      if (!er.ok || !er.text) continue;
      for (const x of parseXeRows(er.text)) {
        const k = String(x?.id || x?.url || '');
        if (k && !seenIds.has(k)) { seenIds.add(k); rows.push(x); }
      }
    }
  }

  const minPriceGuard = parsed.vehicleType === 'motorcycle' || parsed.vehicleType === 'quad' ? 400 : 1200;
  const parsedRows = rows
    .map((x) => {
      const priceEur = parseDigits(x.price);
      if (!priceEur || priceEur < minPriceGuard) return null;
      const year = x.registration_year ? Number(x.registration_year) : parseYear(x.title);
      const mileageKm = parseDigits(x.mileage_km);
      const cc = parseDisplacementCc(x.engine_displacement_in_cc);
      const powerHp = parseDigits(x.horsepower);
      const title = String(x.title || '').trim();
      if (!title) return null;
      const adUrl = x.url ? (String(x.url).startsWith('http') ? x.url : `https://www.xe.gr${x.url}`) : url;
      const rawImg = x.image_gallery?.[0];
      const thumb =
        (typeof rawImg === 'string' ? rawImg : rawImg?.url || rawImg?.src) ||
        x.main_photo?.url ||
        x.photos?.[0]?.url ||
        (typeof x.image_url === 'string' ? x.image_url : null);
      const crashed = detectDamagedOrSalvage(`${title} ${x.summary || ''}`);
      return {
        marketplace: 'xe.gr',
        country: 'GR',
        id: String(x.id || adUrl),
        title,
        variant: x.summary || null,
        year: year && year >= 1960 && year <= 2027 ? year : null,
        registration: year ? String(year) : null,
        priceEur,
        priceFormatted: `€ ${priceEur.toLocaleString('en-US')}`,
        negotiable: false,
        mileageKm,
        mileageFormatted: mileageKm != null ? `${mileageKm.toLocaleString('en-US')} km` : null,
        cc: cc || null,
        powerHp: powerHp || null,
        fuelType: x.fuel_type || null,
        gearbox: x.transmission_type || null,
        sellerType: x.is_commercial ? 'Dealer' : 'Private',
        sellerName: x.company_title || null,
        location: x.address || x.legacy_area_name || 'Greece',
        crashed,
        damaged: crashed,
        isSnapshot: false,
        thumbnail: thumb,
        url: adUrl,
      };
    })
    .filter(Boolean);

  let listings = parsedRows.filter((x) => isRelevantVehicleListing(x, query));
  // xe.gr puts generic model names in title ("Mercedes-benz Class C") while matching trim/badge ("c200")
  // in the ad description. Verify up to 6 detail pages when server-side search matched rows!
  if (listings.length === 0 && parsedRows.length > 0 && Date.now() - t0 < 8500) {
    const candidates = parsedRows.slice(0, 8);
    await mapWithConcurrency(candidates, 4, async (item) => {
      if (Date.now() - t0 > 10200) return;
      const dr = await fetchTextFast(item.url, { timeoutMs: 3600, retries: 0, priority: 'medium', deadlineMs: t0 + 10800 });
      if (!dr.ok || !dr.text) return;
      const decodedDet = dr.text.replace(/&quot;/g, '"').replace(/&amp;/g, '&');
      const editionM = decodedDet.match(/"text":"Έκδοση"[^}]{0,120}"value":"([^"]+)"/i);
      if (editionM) {
        const ed = editionM[1].trim();
        item.variant = ed;
        const makeWord = item.title.split(/\s+/)[0] || '';
        item.title = ed.toLowerCase().includes(makeWord.toLowerCase())
          ? ed
          : `${makeWord} ${ed}`.replace(/\s+/g, ' ').trim();
      }
      // Scan ONLY visible ad text (strip <script>/<style>/HTML tags!) so analytics/UUID hex hashes never leak as fake VINs!
      const visibleDet = decodedDet
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ');
      const vins = extractVinsFromText(visibleDet);
      if (vins[0]) item.vin = vins[0];
    });
    listings = candidates.filter((x) => isRelevantVehicleListing(x, query));
  }

  if (minYear) listings = listings.filter((x) => !x.year || x.year >= Number(minYear));
  if (maxPrice) listings = listings.filter((x) => !x.priceEur || x.priceEur <= Number(maxPrice));
  if (maxKm) listings = listings.filter((x) => !x.mileageKm || x.mileageKm <= Number(maxKm));

  const ranked = scoreAndRankListings(listings, query);
  return { marketplace: 'xe.gr', tookMs: Date.now() - t0, count: ranked.length, top3: ranked.slice(0, 3), listings: ranked };
}

/**
 * FINLAND — Autotalli.com (Tier-1 Finnish Dealer Portal: Clean Schema.org JSON-LD + FI License Plates!)
 */
export async function searchAutotalliFi(query, { minYear = '', maxPrice = '', maxKm = '', onStage1 = null } = {}) {
  const t0 = Date.now();
  const { makeSlug, baseModelSlug, modelSlug, mercedesBadge, bmwSeriesNum, vehicleType } = parseMakeModelQuery(query);
  if (vehicleType === 'motorcycle' || vehicleType === 'truck' || vehicleType === 'quad') {
    return { marketplace: 'autotalli.com', tookMs: 0, count: 0, top3: [], listings: [] };
  }
  const fiModelSlugs = [];
  if (mercedesBadge) fiModelSlugs.push(`${mercedesBadge.cls}-sarja`, `${mercedesBadge.cls}-${mercedesBadge.num}`);
  if (bmwSeriesNum) fiModelSlugs.push(`${bmwSeriesNum.series}-sarja`, bmwSeriesNum.badge);
  if (baseModelSlug) fiModelSlugs.push(baseModelSlug);
  if (modelSlug && modelSlug !== baseModelSlug) fiModelSlugs.push(modelSlug);
  const candidateUrls = [
    ...[...new Set(fiModelSlugs.filter(Boolean))].map(
      (m) => `https://www.autotalli.com/vaihtoautot/listaa/${encodeURIComponent(makeSlug)}/${encodeURIComponent(m)}`
    ),
    `https://www.autotalli.com/vaihtoautot/listaa/${encodeURIComponent(makeSlug)}`,
  ];

  let ldItems = [];
  for (const url of candidateUrls) {
    if (Date.now() - t0 > 6500) break;
    const res = await fetchTextFast(url, { timeoutMs: 5500, retries: 0, priority: 'high', deadlineMs: t0 + 7500 });
    if (!res.ok || !res.text) continue;
    const scripts = [...res.text.matchAll(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)];
    for (const m of scripts) {
      try {
        const parsed = JSON.parse(m[1]);
        const nodes = Array.isArray(parsed) ? parsed : [parsed];
        for (const node of nodes) {
          const list = node?.mainEntity?.itemListElement || node?.itemListElement;
          if (Array.isArray(list) && list.length > 0) {
            ldItems = list;
            break;
          }
        }
        if (ldItems.length > 0) break;
      } catch {}
    }
    if (ldItems.length > 0) break;
  }

  if (ldItems.length === 0) {
    return { marketplace: 'autotalli.com', tookMs: Date.now() - t0, count: 0, top3: [], listings: [] };
  }

  let listings = ldItems
    .slice(0, 32)
    .map((el, idx) => {
      const it = el?.item || el;
      if (!it || typeof it !== 'object') return null;
      const title = String(it.name || '').trim();
      const adUrl = String(it.url || '').trim();
      if (!title || !adUrl) return null;
      const priceEur = Number(it.offers?.price || 0) || null;
      if (!priceEur || priceEur < 300) return null;
      const yearFromUrl = adUrl.match(/\/(\d{4})\//)?.[1];
      const year = (yearFromUrl ? Number(yearFromUrl) : null) || parseYear(title);
      const kmVal = Number(it.mileageFromOdometer?.value ?? NaN);
      const mileageKm = Number.isFinite(kmVal) && kmVal >= 0 ? Math.round(kmVal) : null;
      const imgUrl = typeof it.image === 'string' && !/no_image/i.test(it.image) ? it.image : null;
      // Autotalli CDN paths frequently embed the official Finnish license plate (e.g. .../XVS-413/...)
      const plateFromImg = imgUrl?.match(/\/([A-Z]{2,3}-\d{1,3})\//)?.[1] || null;
      const idM = adUrl.match(/\/vaihtoauto\/(\d+)\//);
      const sellerName = it.offers?.seller?.name ? String(it.offers.seller.name).trim() : 'Finnish Dealer (autotalli.com)';
      const locSlug = adUrl.split('/').filter(Boolean).pop() || '';
      const location = locSlug && !/^\d+$/.test(locSlug) ? `${locSlug.charAt(0).toUpperCase()}${locSlug.slice(1)}, Finland` : 'Finland';
      const crashed = detectDamagedOrSalvage(title);
      return {
        marketplace: 'autotalli.com',
        country: 'FI',
        id: `fi-at-${idM ? idM[1] : idx + 1}`,
        title,
        variant: it.bodyType || null,
        year: year && year >= 1960 && year <= 2027 ? year : null,
        registration: year && year >= 1960 && year <= 2027 ? String(year) : null,
        priceEur: Math.round(priceEur),
        priceFormatted: `€ ${Math.round(priceEur).toLocaleString('en-US')}`,
        negotiable: false,
        mileageKm,
        mileageFormatted: mileageKm != null ? `${mileageKm.toLocaleString('en-US')} km` : null,
        fuelType: it.fuelType || null,
        gearbox: it.vehicleTransmission || null,
        licensePlate: plateFromImg,
        sellerType: 'Dealer',
        sellerName,
        location,
        inspectedBadge: false,
        accidentFree: !crashed,
        crashed,
        damaged: crashed,
        thumbnail: imgUrl,
        url: adUrl,
      };
    })
    .filter(Boolean)
    .filter((x) => isRelevantVehicleListing(x, query));

  if (minYear) listings = listings.filter((x) => !x.year || x.year >= Number(minYear));
  if (maxPrice) listings = listings.filter((x) => !x.priceEur || x.priceEur <= Number(maxPrice));
  if (maxKm) listings = listings.filter((x) => !x.mileageKm || x.mileageKm <= Number(maxKm));

  if (listings.length > 0 && typeof onStage1 === 'function') {
    const preRanked = scoreAndRankListings(listings, query);
    onStage1({ marketplace: 'autotalli.com', stage: 1, enrichingDetails: true, tookMs: Date.now() - t0, count: listings.length, top3: preRanked.slice(0, 3), listings: preRanked });
  }
  await enrichPortalListingsWithDetails(null, listings, 12, { concurrency: 5, timeoutMs: 3600, deadlineMs: t0 + 10600, priority: 'medium' });
  const ranked = scoreAndRankListings(listings, query);
  return { marketplace: 'autotalli.com', tookMs: Date.now() - t0, count: ranked.length, top3: ranked.slice(0, 3), listings: ranked };
}

/**
 * LITHUANIA — Autoplius.lt (Baltics #1 Car Portal: Zero-WAF English SSR + Detail Scan!)
 */
export async function searchAutopliusLt(query, { minYear = '', maxPrice = '', maxKm = '', onStage1 = null } = {}) {
  const t0 = Date.now();
  const { vehicleType } = parseMakeModelQuery(query);
  if (vehicleType === 'motorcycle' || vehicleType === 'truck' || vehicleType === 'quad') {
    return { marketplace: 'autoplius.lt', tookMs: 0, count: 0, top3: [], listings: [] };
  }
  const cleanQ = String(query || '')
    .trim()
    .replace(/\bvw\b/gi, 'volkswagen')
    .replace(/\b(?:merc|mb)\b/gi, 'mercedes');
  if (!cleanQ) return { marketplace: 'autoplius.lt', tookMs: 0, count: 0, top3: [], listings: [] };

  const searchUrl = `https://en.autoplius.lt/ads/used-cars?qt=${encodeURIComponent(cleanQ)}`;
  const res = await fetchTextFast(searchUrl, { timeoutMs: 6500, retries: 0, priority: 'high', deadlineMs: t0 + 7500 });
  if (!res.ok || !res.text) {
    return { marketplace: 'autoplius.lt', tookMs: Date.now() - t0, count: 0, top3: [], listings: [] };
  }

  const cards = [...res.text.matchAll(/<a[^>]+class="[^"]*announcement-item[^"]*"[\s\S]*?<\/a>/gi)];
  let listings = cards
    .slice(0, 30)
    .map((m, idx) => {
      const card = m[0];
      const hrefM = card.match(/href="(https:\/\/en\.autoplius\.lt\/ads\/[^"]+\.html)"/i);
      if (!hrefM) return null;
      const adUrl = hrefM[1];
      const idM = adUrl.match(/-(\d+)\.html$/);
      const titleRaw = card.match(/<div class="announcement-title"[^>]*>([\s\S]*?)<\/div>/i)?.[1] || '';
      const title = titleRaw.replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, ' ').trim();
      if (!title) return null;

      const priceRaw = card.match(/<div class="announcement-pricing-info"[^>]*>[\s\S]*?<strong[^>]*>([\s\S]*?)<\/strong>/i)?.[1] || '';
      const priceEur = parseDigits(priceRaw.replace(/&euro;|€|EUR/gi, ''));
      if (!priceEur || priceEur < 300) return null;

      const titleParamsHtml = card.match(/<div class="announcement-title-parameters"[^>]*>([\s\S]*?)<\/div>\s*<\/div>/i)?.[1] || '';
      const regM = titleParamsHtml.match(/\b((?:19|20)\d{2})(?:-(\d{2}))?\b/);
      const year = regM ? Number(regM[1]) : parseYear(adUrl);
      const registration = regM ? (regM[2] ? `${regM[2]}/${regM[1]}` : regM[1]) : year ? String(year) : null;

      const paramsBlock = card.match(/<div class="announcement-parameters-block"[^>]*>([\s\S]*?)<\/div>\s*<div class="announcement-owner/i)?.[1] || card;
      const spans = [...paramsBlock.matchAll(/<span[^>]*>([\s\S]*?)<\/span>/gi)]
        .map((s) => s[1].replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim())
        .filter(Boolean);

      let mileageKm = null;
      let fuelType = null;
      let gearbox = null;
      let cc = null;
      let powerHp = null;
      let location = 'Lithuania';
      for (const sp of spans) {
        if (/\bkm\b/i.test(sp) && mileageKm == null) {
          mileageKm = parseDigits(sp);
        } else if (/\b(?:petrol|diesel|electric|hybrid|lpg|cng|gas)\b/i.test(sp) && !fuelType) {
          fuelType = sp;
        } else if (/\b(?:automatic|manual)\b/i.test(sp) && !gearbox) {
          gearbox = sp;
        } else if (/\bl\.|\bkW\b/i.test(sp)) {
          const lM = sp.match(/(\d+(?:\.\d+)?)\s*l\./i);
          if (lM) cc = Math.round(Number(lM[1]) * 1000);
          const kwM = sp.match(/(\d+)\s*kW/i);
          if (kwM) powerHp = Math.round(Number(kwM[1]) * 1.35962);
        } else if (!/^\d{4}|mpv|sedan|wagon|hatchback|suv|coupe|cabrio|van|report|updated|hide/i.test(sp) && sp.length >= 3 && sp.length <= 32 && /^[A-ZĄČĘĖĮŠŲŪŽ]/.test(sp)) {
          location = `${sp}, Lithuania`;
        }
      }

      const imgM = card.match(/src="(https:\/\/autoplius-img\.[^"]+\.(?:jpg|jpeg|webp))"/i);
      const crashed = detectDamagedOrSalvage(`${title} ${spans.join(' ')}`);
      return {
        marketplace: 'autoplius.lt',
        country: 'LT',
        id: `lt-ap-${idM ? idM[1] : idx + 1}`,
        title,
        variant: spans.slice(0, 3).join(' · ') || null,
        year: year && year >= 1960 && year <= 2027 ? year : null,
        registration,
        priceEur,
        priceFormatted: `€ ${priceEur.toLocaleString('en-US')}`,
        negotiable: false,
        mileageKm,
        mileageFormatted: mileageKm != null ? `${mileageKm.toLocaleString('en-US')} km` : null,
        cc: cc || null,
        powerHp: powerHp || null,
        fuelType,
        gearbox,
        sellerType: 'Dealer',
        sellerName: 'Lithuanian Seller (autoplius.lt)',
        location,
        inspectedBadge: /autoistorija/i.test(card),
        accidentFree: !crashed,
        crashed,
        damaged: crashed,
        thumbnail: imgM ? imgM[1] : null,
        url: adUrl,
      };
    })
    .filter(Boolean)
    .filter((x) => isRelevantVehicleListing(x, query));

  if (minYear) listings = listings.filter((x) => !x.year || x.year >= Number(minYear));
  if (maxPrice) listings = listings.filter((x) => !x.priceEur || x.priceEur <= Number(maxPrice));
  if (maxKm) listings = listings.filter((x) => !x.mileageKm || x.mileageKm <= Number(maxKm));

  if (listings.length > 0 && typeof onStage1 === 'function') {
    const preRanked = scoreAndRankListings(listings, query);
    onStage1({ marketplace: 'autoplius.lt', stage: 1, enrichingDetails: true, tookMs: Date.now() - t0, count: listings.length, top3: preRanked.slice(0, 3), listings: preRanked });
  }
  await enrichPortalListingsWithDetails(null, listings, 10, { concurrency: 5, timeoutMs: 3500, deadlineMs: t0 + 10600, priority: 'low' });
  const ranked = scoreAndRankListings(listings, query);
  return { marketplace: 'autoplius.lt', tookMs: Date.now() - t0, count: ranked.length, top3: ranked.slice(0, 3), listings: ranked };
}

/**
 * LATVIA — SS.com (Latvia #1 Classifieds: Dynamic Sub-Model Discovery + Fast Zero-WAF SSR!)
 */
export async function searchSsComLv(query, { minYear = '', maxPrice = '', maxKm = '', onStage1 = null } = {}) {
  const t0 = Date.now();
  const { makeSlug, baseModelSlug, modelSlug, mercedesBadge, bmwSeriesNum, vehicleType } = parseMakeModelQuery(query);
  if (vehicleType === 'motorcycle' || vehicleType === 'truck' || vehicleType === 'quad') {
    return { marketplace: 'ss.com', tookMs: 0, count: 0, top3: [], listings: [] };
  }
  const ssMake = makeSlug === 'mercedes-benz' ? 'mercedes' : makeSlug;
  const targetModel = (baseModelSlug || modelSlug || '').toLowerCase();
  const rowRe = /<tr[^>]*id=["']?tr_(\d+)["']?[\s\S]*?<\/tr>/gi;

  const collectedHtmls = [];
  if (targetModel) {
    const directRes = await fetchTextFast(`https://www.ss.com/en/transport/cars/${encodeURIComponent(ssMake)}/${encodeURIComponent(targetModel)}/`, {
      timeoutMs: 5000,
      retries: 0,
      priority: 'high',
      deadlineMs: t0 + 6500,
    });
    if (directRes.ok && directRes.text && /id=["']?tr_\d+/i.test(directRes.text)) {
      collectedHtmls.push(directRes.text);
    }
  }

  // If direct model slug didn't match (e.g. ss.com splits VW Golf into golf-8 / golf-7 / golf-6 or BMW i8 under i-series),
  // fetch the make index page and dynamically discover matching sub-model pages!
  if (collectedHtmls.length === 0 && Date.now() - t0 < 6000) {
    const makeRes = await fetchTextFast(`https://www.ss.com/en/transport/cars/${encodeURIComponent(ssMake)}/`, {
      timeoutMs: 5000,
      retries: 0,
      priority: 'high',
      deadlineMs: t0 + 7000,
    });
    if (makeRes.ok && makeRes.text) {
      const subLinkRe = new RegExp(`href="(/en/transport/cars/${ssMake.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/([a-z0-9-]+)/)"`, 'gi');
      const allSubs = [...new Set([...makeRes.text.matchAll(subLinkRe)].map((m) => ({ path: m[1], slug: m[2].toLowerCase() })))];
      const uniqBySlug = new Map();
      for (const s of allSubs) {
        if (!['filter', 'sell', 'buy', 'exchange', 'all', 'other'].includes(s.slug)) uniqBySlug.set(s.slug, s.path);
      }

      const matchedPaths = [];
      if (targetModel) {
        const matchTokens = new Set([targetModel, targetModel.replace(/-/g, '')]);
        if (bmwSeriesNum) {
          matchTokens.add(bmwSeriesNum.badge);
          matchTokens.add(bmwSeriesNum.base);
          matchTokens.add(`${bmwSeriesNum.series}-series`);
        }
        if (mercedesBadge) {
          matchTokens.add(`${mercedesBadge.cls}-class`);
          matchTokens.add(`${mercedesBadge.cls}${mercedesBadge.num}`);
        }
        if (ssMake === 'bmw' && /^i\d$/.test(targetModel)) matchTokens.add('i-series');

        const scoredSubs = [];
        for (const [slug, subPath] of uniqBySlug.entries()) {
          let score = 0;
          if (matchTokens.has(slug)) score = 100;
          else if (slug.startsWith(`${targetModel}-`) || slug.startsWith(targetModel)) score = 80;
          else if ([...matchTokens].some((tk) => tk.length >= 2 && (slug === tk || slug.startsWith(`${tk}-`)))) score = 60;
          if (score > 0) {
            const genNum = Number(slug.match(/(\d+)$/)?.[1] || 0);
            scoredSubs.push({ subPath, score: score + genNum });
          }
        }
        scoredSubs.sort((a, b) => b.score - a.score);
        for (const s of scoredSubs.slice(0, 3)) matchedPaths.push(s.subPath);
      }

      if (matchedPaths.length > 0) {
        const subPages = await Promise.all(
          matchedPaths.map((p) =>
            fetchTextFast(`https://www.ss.com${p}`, { timeoutMs: 4500, retries: 0, priority: 'medium', deadlineMs: t0 + 8500 })
          )
        );
        for (const sp of subPages) {
          if (sp.ok && sp.text && /id=["']?tr_\d+/i.test(sp.text)) collectedHtmls.push(sp.text);
        }
      }
      if (collectedHtmls.length === 0 && /id=["']?tr_\d+/i.test(makeRes.text)) {
        collectedHtmls.push(makeRes.text);
      }
    }
  }

  if (collectedHtmls.length === 0) {
    return { marketplace: 'ss.com', tookMs: Date.now() - t0, count: 0, top3: [], listings: [] };
  }

  const seenRowIds = new Set();
  const parsed = [];
  for (const html of collectedHtmls) {
    for (const m of html.matchAll(rowRe)) {
      const rowId = m[1];
      if (seenRowIds.has(rowId)) continue;
      seenRowIds.add(rowId);
      const row = m[0];
      const hrefM = row.match(/href="(\/msg\/en\/transport\/cars\/[^"]+\.html)"/i);
      if (!hrefM) continue;
      const adUrl = `https://www.ss.com${hrefM[1]}`;
      const imgM = row.match(/<img[^>]+src="(https:\/\/i\.ss\.com\/[^"]+)"/i);
      const snippetRaw = row.match(/<a[^>]+class="am"[^>]*>([\s\S]*?)<\/a>/i)?.[1] || '';
      const snippet = snippetRaw.replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/\s+/g, ' ').trim();
      const tds = [...row.matchAll(/<td[^>]*class="msga2-[or][^"]*"[^>]*>([\s\S]*?)<\/td>/gi)].map((t) =>
        t[1].replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim()
      );

      let modelCol = '';
      let year = null;
      let cc = null;
      let fuelType = null;
      let mileageKm = null;
      let priceEur = null;
      for (const cell of tds) {
        if (/€/.test(cell) && priceEur == null) {
          const p = parseDigits(cell);
          if (p >= 300) priceEur = p;
        } else if (/^\d{4}$/.test(cell) && Number(cell) >= 1960 && Number(cell) <= 2027 && !year) {
          year = Number(cell);
        } else if (/thd\.?/i.test(cell) && mileageKm == null) {
          const thd = parseDigits(cell);
          if (thd > 0 && thd < 2000) mileageKm = thd * 1000;
        } else if (/^\d\.\d[DHBE]?$/i.test(cell) || cell === 'E') {
          const lit = cell.match(/^(\d\.\d)/);
          if (lit) cc = Math.round(Number(lit[1]) * 1000);
          if (/D$/i.test(cell)) fuelType = 'Diesel';
          else if (/H$/i.test(cell)) fuelType = 'Hybrid';
          else if (/^E$/i.test(cell)) fuelType = 'Electric';
          else fuelType = 'Petrol';
        } else if (!modelCol && cell && !/^\d+$/.test(cell)) {
          modelCol = cell;
        }
      }
      if (!priceEur) continue;
      const makeTitle = ssMake === 'mercedes' ? 'Mercedes-Benz' : ssMake.toUpperCase() === 'BMW' ? 'BMW' : `${ssMake.charAt(0).toUpperCase()}${ssMake.slice(1)}`;
      const baseTitle = modelCol ? `${makeTitle} ${modelCol}` : makeTitle;
      const title = snippet && snippet.toLowerCase().includes(ssMake.slice(0, 3)) ? snippet.slice(0, 88) : `${baseTitle}${snippet ? ` — ${snippet.slice(0, 64)}` : ''}`;
      const crashed = detectDamagedOrSalvage(`${title} ${snippet}`);
      parsed.push({
        marketplace: 'ss.com',
        country: 'LV',
        id: `lv-ss-${rowId}`,
        title,
        variant: snippet || null,
        year,
        registration: year ? String(year) : null,
        priceEur,
        priceFormatted: `€ ${priceEur.toLocaleString('en-US')}`,
        negotiable: false,
        mileageKm,
        mileageFormatted: mileageKm != null ? `${mileageKm.toLocaleString('en-US')} km` : null,
        cc: cc || null,
        fuelType,
        sellerType: 'Private',
        sellerName: 'Latvian Seller (ss.com)',
        location: 'Latvia',
        inspectedBadge: false,
        accidentFree: !crashed,
        crashed,
        damaged: crashed,
        thumbnail: imgM ? imgM[1] : null,
        url: adUrl,
      });
      if (parsed.length >= 45) break;
    }
    if (parsed.length >= 45) break;
  }

  let listings = parsed.filter((x) => isRelevantVehicleListing(x, query));
  if (minYear) listings = listings.filter((x) => !x.year || x.year >= Number(minYear));
  if (maxPrice) listings = listings.filter((x) => !x.priceEur || x.priceEur <= Number(maxPrice));
  if (maxKm) listings = listings.filter((x) => !x.mileageKm || x.mileageKm <= Number(maxKm));

  if (listings.length > 0 && typeof onStage1 === 'function') {
    const preRanked = scoreAndRankListings(listings, query);
    onStage1({ marketplace: 'ss.com', stage: 1, enrichingDetails: true, tookMs: Date.now() - t0, count: listings.length, top3: preRanked.slice(0, 3), listings: preRanked });
  }
  await enrichPortalListingsWithDetails(null, listings, 8, { concurrency: 4, timeoutMs: 3200, deadlineMs: t0 + 10400, priority: 'low' });
  const ranked = scoreAndRankListings(listings, query);
  return { marketplace: 'ss.com', tookMs: Date.now() - t0, count: ranked.length, top3: ranked.slice(0, 3), listings: ranked };
}

/**
 * SLOVENIA — DoberAvto.si (Official AMZS Slovenia Portal + Avtolog VIN Check!)
 */
export async function searchDoberAvtoSi(query, { minYear = '', maxPrice = '', maxKm = '', onStage1 = null } = {}) {
  const t0 = Date.now();
  const { makeSlug, baseModelSlug, modelSlug, mercedesBadge, bmwSeriesNum, vehicleType } = parseMakeModelQuery(query);
  if (vehicleType === 'motorcycle' || vehicleType === 'truck' || vehicleType === 'quad') {
    return { marketplace: 'doberavto.si', tookMs: 0, count: 0, top3: [], listings: [] };
  }
  const siModels = [];
  if (mercedesBadge) siModels.push(`${mercedesBadge.cls}-razred`, `${mercedesBadge.cls}-${mercedesBadge.num}`);
  if (bmwSeriesNum) siModels.push(`serija-${bmwSeriesNum.series}`, bmwSeriesNum.badge);
  if (baseModelSlug) siModels.push(baseModelSlug);
  if (modelSlug && modelSlug !== baseModelSlug) siModels.push(modelSlug);
  const candidateUrls = [...new Set(siModels.filter(Boolean))].map(
    (m) => `https://www.doberavto.si/iskanje/${encodeURIComponent(makeSlug)}/${encodeURIComponent(m)}`
  );
  if (candidateUrls.length === 0) {
    candidateUrls.push(`https://www.doberavto.si/iskanje/${encodeURIComponent(makeSlug)}`);
  }

  let html = '';
  for (const url of candidateUrls) {
    if (Date.now() - t0 > 6500) break;
    const res = await fetchTextFast(url, { timeoutMs: 6000, retries: 0, priority: 'high', deadlineMs: t0 + 7500 });
    if (res.ok && res.text && res.text.includes('/oglas/')) {
      html = res.text;
      break;
    }
  }
  if (!html) return { marketplace: 'doberavto.si', tookMs: Date.now() - t0, count: 0, top3: [], listings: [] };

  // Extract posting images in page order (fit:1024 photos correspond to each card; skip 80x80 dealer logos)
  const cardChunks = html.split(/<div class="relative flex min-h-136\.5/i).slice(1);
  const seenUrls = new Set();
  let listings = cardChunks
    .slice(0, 30)
    .map((chunk, idx) => {
      const hrefM = chunk.match(/href="(\/oglas\/[^"]+)"/i);
      if (!hrefM) return null;
      const adUrl = `https://www.doberavto.si${hrefM[1]}`;
      if (seenUrls.has(adUrl)) return null;
      seenUrls.add(adUrl);

      const h2 = chunk.match(/<h2[^>]*>([\s\S]*?)<\/h2>/i)?.[1]?.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() || '';
      const subP = chunk.match(/<p[^>]*class="[^"]*order-1[^"]*"[^>]*>([\s\S]*?)<\/p>/i)?.[1]?.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() || '';
      const title = [h2, subP].filter(Boolean).join(' ').replace(/&#39;/g, "'").replace(/&amp;/g, '&').trim();
      if (!title) return null;

      // Always grab the cash price BEFORE monthly leasing ("že od 155 € / mesec")
      const beforeLease = chunk.split(/že\s+od/i)[0] || chunk;
      const priceMatches = [...beforeLease.matchAll(/(\d{1,3}(?:\.\d{3})+|\d{4,7})\s*€/g)];
      const priceEur = priceMatches.length > 0 ? parseDigits(priceMatches[priceMatches.length - 1][1]) : null;
      if (!priceEur || priceEur < 500) return null;

      const yearM = chunk.match(/i-posting:calendar[\s\S]{0,160}?<span>(\d{4})<\/span>/i);
      const year = yearM ? Number(yearM[1]) : parseYear(adUrl);
      const kmM = chunk.match(/i-posting:road[\s\S]{0,160}?<span>([\d.\s]+)\s*km<\/span>/i);
      const mileageKm = kmM ? parseDigits(kmM[1]) : null;
      const fuelM = chunk.match(/i-posting:fuel[\s\S]{0,160}?<span>([^<]+)<\/span>/i);
      const gearM = chunk.match(/i-posting:(?:auto-)?transmission[\s\S]{0,160}?<span>([^<]+)<\/span>/i);
      const powerM = chunk.match(/i-posting:zap[\s\S]{0,160}?<span>([^<]+)<\/span>/i);
      const hpM = powerM?.[1]?.match(/(\d+)\s*(?:KM|HP|PS)/i);
      const kwM = powerM?.[1]?.match(/(\d+)\s*KW/i);
      const powerHp = hpM ? Number(hpM[1]) : kwM ? Math.round(Number(kwM[1]) * 1.35962) : null;
      const imgM = chunk.match(/src="(https:\/\/img\.doberavto\.si\/unsafe\/rs:fit:1024[^"]+)"/i);
      const dealerM = chunk.match(/href="\/trgovec\/[^"]+"[\s\S]{0,400}?font-bold">([^<]+)<\/div>/i);
      const idSlug = hrefM[1].split('/').filter(Boolean).pop() || String(idx + 1);
      const crashed = detectDamagedOrSalvage(title);

      return {
        marketplace: 'doberavto.si',
        country: 'SI',
        id: `si-da-${idSlug}`,
        title,
        variant: subP || null,
        year: year && year >= 1960 && year <= 2027 ? year : null,
        registration: year && year >= 1960 && year <= 2027 ? String(year) : null,
        priceEur,
        priceFormatted: `€ ${priceEur.toLocaleString('en-US')}`,
        negotiable: false,
        mileageKm,
        mileageFormatted: mileageKm != null ? `${mileageKm.toLocaleString('en-US')} km` : null,
        powerHp: powerHp || null,
        fuelType: fuelM ? fuelM[1].trim() : null,
        gearbox: gearM ? gearM[1].trim() : null,
        sellerType: dealerM ? 'Dealer' : 'Private',
        sellerName: dealerM ? dealerM[1].trim() : 'Slovenian Seller (doberavto.si)',
        location: 'Slovenia',
        inspectedBadge: /AMZS|Preverjeno|Avtolog/i.test(chunk),
        accidentFree: !crashed,
        crashed,
        damaged: crashed,
        thumbnail: imgM ? imgM[1] : null,
        url: adUrl,
      };
    })
    .filter(Boolean)
    .filter((x) => isRelevantVehicleListing(x, query));

  if (minYear) listings = listings.filter((x) => !x.year || x.year >= Number(minYear));
  if (maxPrice) listings = listings.filter((x) => !x.priceEur || x.priceEur <= Number(maxPrice));
  if (maxKm) listings = listings.filter((x) => !x.mileageKm || x.mileageKm <= Number(maxKm));

  if (listings.length > 0 && typeof onStage1 === 'function') {
    const preRanked = scoreAndRankListings(listings, query);
    onStage1({ marketplace: 'doberavto.si', stage: 1, enrichingDetails: true, tookMs: Date.now() - t0, count: listings.length, top3: preRanked.slice(0, 3), listings: preRanked });
  }
  await enrichPortalListingsWithDetails(null, listings, 10, { concurrency: 5, timeoutMs: 3600, deadlineMs: t0 + 10800, priority: 'medium' });
  const ranked = scoreAndRankListings(listings, query);
  return { marketplace: 'doberavto.si', tookMs: Date.now() - t0, count: ranked.length, top3: ranked.slice(0, 3), listings: ranked };
}

/**
 * SWEDEN — Bytbil.com (Sweden #1 Dealer Portal: SEK -> ECB EUR + Regnr Plate -> Swedish Car.info VIN Unlock!)
 */
export async function searchBytbilSe(query, { minYear = '', maxPrice = '', maxKm = '', onStage1 = null } = {}) {
  const t0 = Date.now();
  const { vehicleType } = parseMakeModelQuery(query);
  if (vehicleType === 'motorcycle' || vehicleType === 'truck' || vehicleType === 'quad') {
    return { marketplace: 'bytbil.com', tookMs: 0, count: 0, top3: [], listings: [] };
  }
  const cleanQ = String(query || '')
    .trim()
    .replace(/\bvw\b/gi, 'volkswagen')
    .replace(/\b(?:merc|mb)\b/gi, 'mercedes-benz');
  if (!cleanQ) return { marketplace: 'bytbil.com', tookMs: 0, count: 0, top3: [], listings: [] };

  const searchUrl = `https://www.bytbil.com/bil?FreeText=${encodeURIComponent(cleanQ)}`;
  const res = await fetchTextFast(searchUrl, { timeoutMs: 6500, retries: 0, priority: 'high', deadlineMs: t0 + 7500 });
  if (!res.ok || !res.text) {
    return { marketplace: 'bytbil.com', tookMs: Date.now() - t0, count: 0, top3: [], listings: [] };
  }

  const decodeEntities = (s) =>
    String(s || '')
      .replace(/&#xA0;|&nbsp;/gi, ' ')
      .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
      .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
      .replace(/&amp;/g, '&')
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'");

  const sekRate = getFxRate('SEK');
  const cards = [...res.text.matchAll(/<li class="result-list-item[\s\S]*?<\/li>/gi)];
  let listings = cards
    .slice(0, 28)
    .map((m, idx) => {
      const li = m[0];
      const hrefM = li.match(/href="(\/[a-z0-9-]+-lan\/[^"]+)"/i);
      if (!hrefM) return null;
      const adUrl = `https://www.bytbil.com${hrefM[1]}`;
      const idM = li.match(/data-model-id="(\d+)"/i) || hrefM[1].match(/-(\d+)$/);
      const titleRaw = li.match(/<h3[^>]*car-list-header[^>]*>[\s\S]*?<a[^>]*>([\s\S]*?)<\/a>/i)?.[1] || '';
      const title = decodeEntities(titleRaw.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
      if (!title) return null;

      // Skip monthly leasing ads ("Privatleasing" / "kr/mån") — only include cash purchase offers
      const priceBlock = li.match(/<span class="price-container"[\s\S]{0,400}/i)?.[0] || '';
      const priceBlockText = decodeEntities(priceBlock.replace(/<[^>]+>/g, ' '));
      if (/privatleasing|kr\s*\/\s*m[åa]n/i.test(priceBlockText)) return null;

      const priceRaw = li.match(/<span class="car-price-main"[^>]*>([\s\S]*?)<\/span>/i)?.[1] || '';
      const rawSek = parseDigits(decodeEntities(priceRaw));
      const priceEur = rawSek > 5000 ? Math.round(rawSek / sekRate) : null;
      if (!priceEur || priceEur < 400) return null;

      const metaLine = li.match(/<p class="uk-text-truncate">\s*([\s\S]*?)<\/p>/i)?.[1] || '';
      const metaText = decodeEntities(metaLine.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
      const yearM = metaText.match(/\b((?:19|20)\d{2})\b/);
      const year = yearM ? Number(yearM[1]) : parseYear(title);
      const milM = metaText.match(/([\d\s]+)\s*mil\b/i);
      const mileageKm = milM ? parseDigits(milM[1]) * 10 : null;
      const parts = metaText.split('|').map((s) => s.trim()).filter(Boolean);
      const city = parts.length >= 3 ? parts[2] : parts[parts.length - 1];
      const location = city && !/\d/.test(city) ? `${city}, Sweden` : 'Sweden';

      const imgM = li.match(/background-image:\s*url\((https?:\/\/[^)]+)\)/i);
      const hpM = title.match(/\b(\d{2,4})\s*(?:hk|hp|ps)\b/i);
      const crashed = detectDamagedOrSalvage(title);

      return {
        marketplace: 'bytbil.com',
        country: 'SE',
        id: `se-bb-${idM ? idM[1] : idx + 1}`,
        title,
        variant: null,
        year: year && year >= 1960 && year <= 2027 ? year : null,
        registration: year && year >= 1960 && year <= 2027 ? String(year) : null,
        priceEur,
        priceFormatted: `€ ${priceEur.toLocaleString('en-US')} (${rawSek.toLocaleString('en-US')} SEK)`,
        negotiable: false,
        mileageKm,
        mileageFormatted: mileageKm != null ? `${mileageKm.toLocaleString('en-US')} km` : null,
        powerHp: hpM ? Number(hpM[1]) : null,
        sellerType: 'Dealer',
        sellerName: 'Swedish Dealer (bytbil.com)',
        location,
        inspectedBadge: false,
        accidentFree: !crashed,
        crashed,
        damaged: crashed,
        thumbnail: imgM ? imgM[1].replace(/['"]/g, '') : null,
        url: adUrl,
      };
    })
    .filter(Boolean)
    .filter((x) => isRelevantVehicleListing(x, query));

  if (minYear) listings = listings.filter((x) => !x.year || x.year >= Number(minYear));
  if (maxPrice) listings = listings.filter((x) => !x.priceEur || x.priceEur <= Number(maxPrice));
  if (maxKm) listings = listings.filter((x) => !x.mileageKm || x.mileageKm <= Number(maxKm));

  if (listings.length > 0 && typeof onStage1 === 'function') {
    const preRanked = scoreAndRankListings(listings, query);
    onStage1({ marketplace: 'bytbil.com', stage: 1, enrichingDetails: true, tookMs: Date.now() - t0, count: listings.length, top3: preRanked.slice(0, 3), listings: preRanked });
  }
  await enrichPortalListingsWithDetails(null, listings, 14, { concurrency: 5, timeoutMs: 3600, deadlineMs: t0 + 11000, priority: 'medium' });
  const ranked = scoreAndRankListings(listings, query);
  return { marketplace: 'bytbil.com', tookMs: Date.now() - t0, count: ranked.length, top3: ranked.slice(0, 3), listings: ranked };
}

/**
 * ESTONIA — Autodiiler.ee (`https://garage.autodiiler.ee/api/v1/vehicles` public JSON REST + EE VIN/Plates/CO2!)
 */
export async function searchAutodiilerEe(query, { minYear = '', maxPrice = '', maxKm = '', onStage1 = null } = {}) {
  const t0 = Date.now();
  const { makeSlug, baseModelSlug, modelSlug, mercedesBadge, bmwSeriesNum, vehicleType } = parseMakeModelQuery(query);
  if (vehicleType === 'motorcycle' || vehicleType === 'truck' || vehicleType === 'quad') {
    return { marketplace: 'autodiiler.ee', tookMs: 0, count: 0, top3: [], listings: [] };
  }
  const vt = 1; // passenger cars
  const eeDeadline = t0 + 8200;
  const brandsRes = await fetchJsonFast(`https://garage.autodiiler.ee/api/v1/vehicles/misc/brands?locale=en&vehicle_type_id=${vt}`, { timeoutMs: 4200, retries: 0, priority: 'high', deadlineMs: eeDeadline });
  const brands = Array.isArray(brandsRes.json?.data) ? brandsRes.json.data : [];
  const makeNorm = normalizeAscii(makeSlug).replace(/\bvw\b/g, 'volkswagen');
  const brandObj =
    brands.find((b) => normalizeAscii(b.name) === makeNorm || normalizeAscii(b.slug || '') === makeSlug) ||
    brands.find((b) => normalizeAscii(b.name).startsWith(makeNorm.split('-')[0]));
  if (!brandObj?.id) {
    return { marketplace: 'autodiiler.ee', tookMs: Date.now() - t0, count: 0, top3: [], listings: [] };
  }

  let matchedModelIds = [];
  if (baseModelSlug) {
    const modRes = await fetchJsonFast(
      `https://garage.autodiiler.ee/api/v1/vehicles/misc/brands/${brandObj.id}/models?locale=en&vehicle_type_id=${vt}`,
      { timeoutMs: 3800, retries: 0, priority: 'high', deadlineMs: eeDeadline }
    );
    const flatMods = (Array.isArray(modRes.json?.data) ? modRes.json.data : []).flatMap((g) => [
      ...(Array.isArray(g.options) ? g.options : []),
      ...(Array.isArray(g.models) ? g.models : []),
      ...(g.value ? [g] : []),
    ]);
    const targetTokens = new Set([normalizeAscii(baseModelSlug), normalizeAscii(modelSlug)]);
    if (bmwSeriesNum) {
      targetTokens.add(bmwSeriesNum.badge.toLowerCase());
      targetTokens.add(bmwSeriesNum.base.toLowerCase());
      targetTokens.add(`${bmwSeriesNum.series} series`);
      targetTokens.add(`${bmwSeriesNum.series}`);
    }
    if (mercedesBadge) {
      targetTokens.add(`${mercedesBadge.cls} ${mercedesBadge.num}`);
      targetTokens.add(`${mercedesBadge.cls}-class`);
      targetTokens.add(`${mercedesBadge.cls}${mercedesBadge.num}`);
    }
    matchedModelIds = flatMods
      .filter((o) => {
        const lbl = normalizeAscii(o.label || o.name || '');
        if (!lbl) return false;
        return [...targetTokens].some((tk) => tk.length >= 2 && (lbl === tk || lbl.startsWith(`${tk} `) || lbl.includes(` ${tk}`)));
      })
      .map((o) => o.value ?? o.id)
      .filter(Boolean)
      .slice(0, 6);
  }

  if (baseModelSlug && matchedModelIds.length === 0) {
    return { marketplace: 'autodiiler.ee', tookMs: Date.now() - t0, count: 0, top3: [], listings: [] };
  }

  const filterObj = { vt, ba: brandObj.id, ...(matchedModelIds.length > 0 ? { bm: matchedModelIds } : {}) };
  const filtersB64 = Buffer.from(JSON.stringify(filterObj)).toString('base64');
  const srpRes = await fetchJsonFast(
    `https://garage.autodiiler.ee/api/v1/vehicles?locale=en&filters=${encodeURIComponent(filtersB64)}`,
    { timeoutMs: 5000, retries: 0, priority: 'high', deadlineMs: eeDeadline }
  );
  const rawRows = Array.isArray(srpRes.json?.data) ? srpRes.json.data : [];
  if (rawRows.length === 0) {
    return { marketplace: 'autodiiler.ee', tookMs: Date.now() - t0, count: 0, top3: [], listings: [] };
  }

  let listings = rawRows
    .slice(0, 24)
    .map((x) => {
      const priceEur = Number(x.price || 0) > 300 ? Math.round(Number(x.price)) : null;
      if (!priceEur) return null;
      const year = parseYear(x.registered_date);
      const regFull = x.registered_date ? String(x.registered_date).slice(0, 10) : null;
      const mileageKm = typeof x.mileage === 'number' && x.mileage >= 0 ? Math.round(x.mileage) : null;
      const kw = Number(x.engine_power || 0) || null;
      const title = String(x.name || '').trim();
      const crashed = detectDamagedOrSalvage(title);
      const thumb = Array.isArray(x.images) ? x.images[0]?.url || x.images[0] : x.image || x.seo?.image || null;
      return {
        marketplace: 'autodiiler.ee',
        country: 'EE',
        id: `ee-ad-${x.id}`,
        _rawAdId: x.id,
        title,
        variant: x.seo?.description || null,
        year,
        registration: regFull ? `${regFull.slice(5, 7)}/${regFull.slice(0, 4)}` : year ? String(year) : null,
        registrationFullDate: regFull,
        priceEur,
        priceFormatted: `€ ${priceEur.toLocaleString('en-US')}`,
        vatDeductible: Boolean(x.is_including_vat),
        negotiable: false,
        mileageKm,
        mileageFormatted: mileageKm != null ? `${mileageKm.toLocaleString('en-US')} km` : null,
        powerHp: kw ? Math.round(kw * 1.35962) : null,
        fuelType: x.fuel_type?.label || x.fuel_type?.value || null,
        gearbox: x.transmission_type?.label || x.transmission_type?.value || null,
        sellerType: 'Dealer',
        sellerName: x.seller_name || 'Estonian Seller (autodiiler.ee)',
        location: x.location_name ? `${x.location_name}, Estonia` : 'Estonia',
        inspectedBadge: false,
        accidentFree: !crashed,
        crashed,
        damaged: crashed,
        thumbnail: typeof thumb === 'string' ? thumb : null,
        url: `https://autodiiler.ee/en/vehicles/${x.id}`,
      };
    })
    .filter(Boolean)
    .filter((x) => isRelevantVehicleListing(x, query));

  if (minYear) listings = listings.filter((x) => !x.year || x.year >= Number(minYear));
  if (maxPrice) listings = listings.filter((x) => !x.priceEur || x.priceEur <= Number(maxPrice));
  if (maxKm) listings = listings.filter((x) => !x.mileageKm || x.mileageKm <= Number(maxKm));

  if (listings.length > 0 && typeof onStage1 === 'function') {
    const preRanked = scoreAndRankListings(listings, query);
    onStage1({ marketplace: 'autodiiler.ee', stage: 1, enrichingDetails: true, tookMs: Date.now() - t0, count: listings.length, top3: preRanked.slice(0, 3), listings: preRanked });
  }

  // Enrich top 12 Estonian ads directly from structured garage JSON (extracts full plaintext vin_code, reg_number, CO2, CC!)
  await mapWithConcurrency(listings.slice(0, 12), 6, async (item) => {
    if (Date.now() - t0 > 10500 || !item._rawAdId) return;
    const detRes = await fetchJsonFast(`https://garage.autodiiler.ee/api/v1/vehicles/${item._rawAdId}?locale=en`, {
      timeoutMs: 3200,
      retries: 0,
      priority: 'medium',
      deadlineMs: t0 + 11000,
    });
    const d = detRes.json?.data;
    if (!d) return;
    const cleaned = cleanVin(d.vin_code || '');
    if (cleaned) {
      item.vin = cleaned;
      item.decodedVin = await decodeVin(cleaned, item.year, { fastLocal: true });
      item._needsImportRecalc = true;
    }
    if (d.reg_number && !item.licensePlate) item.licensePlate = String(d.reg_number).trim().toUpperCase();
    const vd = d.vehicle_data || {};
    if (vd.engine_size && !item.cc) item.cc = Math.round(Number(vd.engine_size));
    const co2 = Number(vd.engine_co2_wltp || 0) || Number(vd.engine_co2 || 0) || null;
    if (co2 && !item.co2) {
      item.co2 = Math.round(co2);
      item._needsImportRecalc = true;
    }
    if (vd.condition_wrecked || d.historical_data?.condition_wrecked) {
      item.crashed = true;
      item.damaged = true;
      item.accidentFree = false;
    }
    if (d.historical_data?.inspection_date) item.inspectedBadge = true;
  });

  const ranked = scoreAndRankListings(listings, query);
  return { marketplace: 'autodiiler.ee', tookMs: Date.now() - t0, count: ranked.length, top3: ranked.slice(0, 3), listings: ranked };
}

/**
 * IRELAND — Windsor.ie (Ireland Nationwide Multi-Brand Portal — EUR, RHD EU-27!)
 */
export async function searchWindsorIe(query, { minYear = '', maxPrice = '', maxKm = '', onStage1 = null } = {}) {
  const t0 = Date.now();
  const { makeSlug, baseModelSlug, modelSlug, vehicleType } = parseMakeModelQuery(query);
  if (vehicleType === 'motorcycle' || vehicleType === 'truck' || vehicleType === 'quad') {
    return { marketplace: 'windsor.ie', tookMs: 0, count: 0, top3: [], listings: [] };
  }
  const modTry = [...new Set([baseModelSlug, modelSlug].filter(Boolean))];
  let html = '';
  for (const mod of modTry.length ? modTry : ['']) {
    if (Date.now() - t0 > 6500) break;
    const sp = new URLSearchParams({ make: makeSlug });
    if (mod) sp.set('model', mod);
    const res = await fetchTextFast(`https://www.windsor.ie/used-cars?${sp.toString()}`, { timeoutMs: 6500, retries: 0, priority: 'high', deadlineMs: t0 + 7500 });
    if (res.ok && res.text && res.text.includes('vehicleCard__inner')) {
      html = res.text;
      break;
    }
  }
  if (!html) return { marketplace: 'windsor.ie', tookMs: Date.now() - t0, count: 0, top3: [], listings: [] };

  const body = html.split('</head>')[1] || html;
  const blocks = body.split(/<div[^>]+class="[^"]*\bvehicleCard__inner\b/i).slice(1);
  let listings = blocks
    .slice(0, 32)
    .map((blk, idx) => {
      const hrefM = blk.match(/href="(\/vehicle-details\/[^"]+)"/i);
      if (!hrefM) return null;
      const adUrl = `https://www.windsor.ie${hrefM[1]}`;
      const idM = hrefM[1].match(/\/(\d+)-/);
      const titleH = blk.match(/class="[^"]*vehicleCard__title[^"]*"[^>]*>([\s\S]*?)<\/h2>/i)?.[1] || '';
      const subH = blk.match(/class="[^"]*vehicleCard__subtitle[^"]*"[^>]*>([\s\S]*?)<\/h3>/i)?.[1] || '';
      const cleanT = `${titleH} ${subH}`.replace(/<!--[\s\S]*?-->/g, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
      if (!cleanT) return null;

      // Always match Cash price (never weekly HP price)
      const cashBlock = blk.match(/vehicleCard__priceItemValue--cash[\s\S]{0,260}?<span class="price"[^>]*>([\s\S]*?)<\/span>/i)?.[1] || '';
      const priceEur = parseDigits(cashBlock.replace(/<!--[\s\S]*?-->/g, ' '));
      if (!priceEur || priceEur < 500) return null;

      const year = parseYear(blk.match(/vehicleCard__keyMetricsItem--year[^>]*>([\s\S]*?)<\/li>/i)?.[1] || cleanT);
      const kmRaw = blk.match(/vehicleCard__keyMetricsItem--mileage[^>]*>([\s\S]*?)<\/li>/i)?.[1] || '';
      const mileageKm = parseDigits(kmRaw.replace(/<!--[\s\S]*?-->/g, ' '));
      const fuelType = blk.match(/vehicleCard__keyMetricsItem--fuelType[^>]*>([\s\S]*?)<\/li>/i)?.[1]?.replace(/<!--[\s\S]*?-->/g, '').replace(/<[^>]+>/g, '').trim() || null;
      const gearbox = blk.match(/vehicleCard__keyMetricsItem--transmission[^>]*>([\s\S]*?)<\/li>/i)?.[1]?.replace(/<!--[\s\S]*?-->/g, '').replace(/<[^>]+>/g, '').trim() || null;
      const imgM = blk.match(/src="(https?:\/\/[^"]+\.(?:webp|jpg|jpeg))"/i);
      const crashed = detectDamagedOrSalvage(cleanT);

      return {
        marketplace: 'windsor.ie',
        country: 'IE',
        isRhdMarket: true,
        id: `ie-wn-${idM ? idM[1] : idx + 1}`,
        title: cleanT,
        variant: subH.replace(/<!--[\s\S]*?-->/g, '').replace(/<[^>]+>/g, '').trim() || null,
        year,
        registration: year ? String(year) : null,
        priceEur,
        priceFormatted: `€ ${priceEur.toLocaleString('en-US')}`,
        negotiable: false,
        mileageKm,
        mileageFormatted: mileageKm != null ? `${mileageKm.toLocaleString('en-US')} km` : null,
        fuelType,
        gearbox,
        sellerType: 'Dealer',
        sellerName: 'Windsor Motors Ireland',
        location: 'Ireland',
        inspectedBadge: false,
        accidentFree: !crashed,
        crashed,
        damaged: crashed,
        thumbnail: imgM ? imgM[1] : null,
        url: adUrl,
      };
    })
    .filter(Boolean)
    .filter((x) => isRelevantVehicleListing(x, query));

  if (minYear) listings = listings.filter((x) => !x.year || x.year >= Number(minYear));
  if (maxPrice) listings = listings.filter((x) => !x.priceEur || x.priceEur <= Number(maxPrice));
  if (maxKm) listings = listings.filter((x) => !x.mileageKm || x.mileageKm <= Number(maxKm));

  if (listings.length > 0 && typeof onStage1 === 'function') {
    const preRanked = scoreAndRankListings(listings, query);
    onStage1({ marketplace: 'windsor.ie', stage: 1, enrichingDetails: true, tookMs: Date.now() - t0, count: listings.length, top3: preRanked.slice(0, 3), listings: preRanked });
  }
  await enrichPortalListingsWithDetails(null, listings, 8, { concurrency: 4, timeoutMs: 3200, deadlineMs: t0 + 10200, priority: 'low' });
  const ranked = scoreAndRankListings(listings, query);
  return { marketplace: 'windsor.ie', tookMs: Date.now() - t0, count: ranked.length, top3: ranked.slice(0, 3), listings: ranked };
}

/**
 * LUXEMBOURG — Auto.lu (Dedicated Luxembourg National Car Classifieds!)
 */
export async function searchAutoLu(query, { minYear = '', maxPrice = '', maxKm = '', onStage1 = null } = {}) {
  const t0 = Date.now();
  const { vehicleType, rawWithoutBodyStyle, baseModelSlug } = parseMakeModelQuery(query);
  if (vehicleType === 'motorcycle' || vehicleType === 'truck' || vehicleType === 'quad') {
    return { marketplace: 'auto.lu', tookMs: 0, count: 0, top3: [], listings: [] };
  }
  const cleanQ = (rawWithoutBodyStyle || query || '').replace(/\bvolkswagen\b/gi, 'VW').trim();
  const qTries = [...new Set([cleanQ, baseModelSlug].filter(Boolean))];
  let html = '';
  for (const qt of qTries) {
    if (Date.now() - t0 > 6500) break;
    const res = await fetchTextFast(`https://www.auto.lu/Scripts/sql.exe?SqlDB=auto&Sql=Recherche.phs&_name=${encodeURIComponent(qt)}`, {
      timeoutMs: 6000,
      retries: 0,
      priority: 'high',
      deadlineMs: t0 + 7500,
    });
    if (res.ok && res.text && res.text.includes('search-result-entry')) {
      html = res.text;
      break;
    }
  }
  if (!html) return { marketplace: 'auto.lu', tookMs: Date.now() - t0, count: 0, top3: [], listings: [] };

  const cards = html.split(/<div class="search-result-entry">/i).slice(1);
  let listings = cards
    .slice(0, 32)
    .map((c, idx) => {
      const hrefM = c.match(/href="(sql\.exe\?SqlDB=auto&Sql=Voiture\.phs[^"]+)"/i);
      if (!hrefM) return null;
      const adUrl = `https://www.auto.lu/Scripts/${hrefM[1].replace(/&amp;/g, '&')}`;
      const idM = adUrl.match(/item=(\d+)/i);
      const brand = c.match(/<span class="brand">([^<]+)<\/span>/i)?.[1]?.trim() || '';
      const model = c.match(/<span class="model">([^<]+)<\/span>/i)?.[1]?.trim() || '';
      const engin = c.match(/<div class="engin">([^<]+)<\/div>/i)?.[1]?.trim() || '';
      const title = `${brand} ${model} ${engin}`.replace(/\s+/g, ' ').trim();
      if (!title) return null;

      const priceRaw = c.match(/<div class="price">([\s\S]*?)<\/div>/i)?.[1] || '';
      const priceEur = parseDigits(priceRaw.replace(/&nbsp;/g, ' '));
      if (!priceEur || priceEur < 400) return null;

      const yearRaw = c.match(/<div class="year">([\s\S]*?)<\/div>/i)?.[1]?.trim() || '';
      const ymM = yearRaw.match(/(\d{2})\.(\d{4})/);
      const year = ymM ? Number(ymM[2]) : parseYear(yearRaw);
      const registration = ymM ? `${ymM[1]}/${ymM[2]}` : year ? String(year) : null;
      const kmRaw = c.match(/<div class="km">([\s\S]*?)<\/div>/i)?.[1] || '';
      const mileageKm = parseDigits(kmRaw.replace(/&nbsp;/g, ' '));
      const fuelType = c.match(/<div class="fuel-type">([^<]+)<\/div>/i)?.[1]?.trim() || null;
      const sellerTypeRaw = c.match(/<div class="seller-type">([^<]+)<\/div>/i)?.[1]?.trim() || '';
      const imgM = c.match(/<img[^>]+src="(\/BazarImg\/[^"]+)"/i);
      const crashed = detectDamagedOrSalvage(title);

      return {
        marketplace: 'auto.lu',
        country: 'LU',
        id: `lu-al-${idM ? idM[1] : idx + 1}`,
        title,
        variant: engin || null,
        year,
        registration,
        priceEur,
        priceFormatted: `€ ${priceEur.toLocaleString('en-US')}`,
        negotiable: /discuter/i.test(priceRaw),
        mileageKm,
        mileageFormatted: mileageKm != null ? `${mileageKm.toLocaleString('en-US')} km` : null,
        fuelType,
        sellerType: /priv[ée]/i.test(sellerTypeRaw) ? 'Private' : 'Dealer',
        sellerName: /priv[ée]/i.test(sellerTypeRaw) ? 'Private Seller (Luxembourg)' : 'Luxembourg Dealer (auto.lu)',
        location: 'Luxembourg',
        inspectedBadge: false,
        accidentFree: !crashed,
        crashed,
        damaged: crashed,
        thumbnail: imgM ? `https://www.auto.lu${imgM[1]}` : null,
        url: adUrl,
      };
    })
    .filter(Boolean)
    .filter((x) => isRelevantVehicleListing(x, query));

  if (minYear) listings = listings.filter((x) => !x.year || x.year >= Number(minYear));
  if (maxPrice) listings = listings.filter((x) => !x.priceEur || x.priceEur <= Number(maxPrice));
  if (maxKm) listings = listings.filter((x) => !x.mileageKm || x.mileageKm <= Number(maxKm));

  if (listings.length > 0 && typeof onStage1 === 'function') {
    const preRanked = scoreAndRankListings(listings, query);
    onStage1({ marketplace: 'auto.lu', stage: 1, enrichingDetails: true, tookMs: Date.now() - t0, count: listings.length, top3: preRanked.slice(0, 3), listings: preRanked });
  }
  await enrichPortalListingsWithDetails(null, listings, 8, { concurrency: 4, timeoutMs: 3200, deadlineMs: t0 + 10200, priority: 'low' });
  const ranked = scoreAndRankListings(listings, query);
  return { marketplace: 'auto.lu', tookMs: Date.now() - t0, count: ranked.length, top3: ranked.slice(0, 3), listings: ranked };
}

/**
 * MALTA — Cars.com.mt (Malta #1 Car Marketplace — EUR, RHD EU-27!)
 */
export async function searchCarsComMt(query, { minYear = '', maxPrice = '', maxKm = '' } = {}) {
  const t0 = Date.now();
  const { makeSlug, baseModelSlug, vehicleType } = parseMakeModelQuery(query);
  if (vehicleType === 'motorcycle' || vehicleType === 'truck' || vehicleType === 'quad') {
    return { marketplace: 'cars.com.mt', tookMs: 0, count: 0, top3: [], listings: [] };
  }
  const mtMake = makeSlug === 'vw' ? 'volkswagen' : makeSlug;
  const sp = new URLSearchParams({ browse: '1', make: mtMake });
  if (baseModelSlug) sp.set('q', baseModelSlug.replace(/-/g, ' '));
  const res = await fetchTextFast(`https://cars.com.mt/?${sp.toString()}`, { timeoutMs: 7000, retries: 0, priority: 'high', deadlineMs: t0 + 8000 });
  if (!res.ok || !res.text) {
    return { marketplace: 'cars.com.mt', tookMs: Date.now() - t0, count: 0, top3: [], listings: [] };
  }

  const cards = [...res.text.matchAll(/<article class="cmx-card"[\s\S]*?<\/article>/gi)];
  let listings = cards
    .slice(0, 30)
    .map((m, idx) => {
      const card = m[0];
      const hrefM = card.match(/<h3><a[^>]+href="(https:\/\/cars\.com\.mt\/listings\/[^"]+)"[^>]*>([\s\S]*?)<\/a><\/h3>/i);
      if (!hrefM) return null;
      const adUrl = hrefM[1];
      const title = hrefM[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
      const priceM = card.match(/<p class="cmx-price"[^>]*>([\s\S]*?)<\/p>/i)?.[1] || '';
      const priceEur = parseDigits(priceM);
      if (!priceEur || priceEur < 400) return null;
      const sub = card.match(/<p class="cmx-sub"[^>]*>([\s\S]*?)<\/p>/i)?.[1]?.replace(/<[^>]+>/g, ' ').trim() || '';
      const year = parseYear(sub) || parseYear(title);
      const kmM = sub.match(/([\d,]+)\s*km/i);
      const mileageKm = kmM ? parseDigits(kmM[1]) : null;
      const specs = card.match(/<p class="cmx-specs"[^>]*>([\s\S]*?)<\/p>/i)?.[1]?.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() || '';
      const imgM = card.match(/<img[^>]+src="(https:\/\/cars\.com\.mt\/[^"]+)"/i);
      const idM = card.match(/data-car="(\d+)"/i);
      const crashed = detectDamagedOrSalvage(`${title} ${sub} ${specs}`);
      return {
        marketplace: 'cars.com.mt',
        country: 'MT',
        isRhdMarket: true,
        id: `mt-cm-${idM ? idM[1] : idx + 1}`,
        title,
        variant: specs || null,
        year,
        registration: year ? String(year) : null,
        priceEur,
        priceFormatted: `€ ${priceEur.toLocaleString('en-US')}`,
        negotiable: false,
        mileageKm,
        mileageFormatted: mileageKm != null ? `${mileageKm.toLocaleString('en-US')} km` : null,
        gearbox: /automatic/i.test(specs) ? 'Automatic' : /manual/i.test(specs) ? 'Manual' : null,
        fuelType: /diesel/i.test(title + ' ' + specs) ? 'Diesel' : /hybrid/i.test(title + ' ' + specs) ? 'Hybrid' : /electric/i.test(title + ' ' + specs) ? 'Electric' : 'Petrol',
        sellerType: 'Dealer',
        sellerName: 'Maltese Seller (cars.com.mt)',
        location: 'Malta',
        inspectedBadge: false,
        accidentFree: !crashed,
        crashed,
        damaged: crashed,
        thumbnail: imgM ? imgM[1] : null,
        url: adUrl,
      };
    })
    .filter(Boolean)
    .filter((x) => isRelevantVehicleListing(x, query));

  if (minYear) listings = listings.filter((x) => !x.year || x.year >= Number(minYear));
  if (maxPrice) listings = listings.filter((x) => !x.priceEur || x.priceEur <= Number(maxPrice));
  if (maxKm) listings = listings.filter((x) => !x.mileageKm || x.mileageKm <= Number(maxKm));
  const ranked = scoreAndRankListings(listings, query);
  return { marketplace: 'cars.com.mt', tookMs: Date.now() - t0, count: ranked.length, top3: ranked.slice(0, 3), listings: ranked };
}

/**
 * CYPRUS — Autotrader.com.cy (Cyprus Free Ads Portal — Zero WAF, EUR, RHD EU-27!)
 */
export async function searchAutotraderCy(query, { minYear = '', maxPrice = '', maxKm = '' } = {}) {
  const t0 = Date.now();
  const { makeSlug, baseModelSlug, mercedesBadge, bmwSeriesNum, vehicleType } = parseMakeModelQuery(query);
  if (vehicleType === 'motorcycle' || vehicleType === 'truck' || vehicleType === 'quad') {
    return { marketplace: 'autotrader.com.cy', tookMs: 0, count: 0, top3: [], listings: [] };
  }
  const cyMake = makeSlug === 'vw' ? 'volkswagen' : makeSlug;
  const makeUrl = `https://www.autotrader.com.cy/cars/${encodeURIComponent(cyMake)}/`;
  const makeRes = await fetchTextFast(makeUrl, { timeoutMs: 6500, retries: 0, priority: 'high', deadlineMs: t0 + 7500 });
  if (!makeRes.ok || !makeRes.text) {
    return { marketplace: 'autotrader.com.cy', tookMs: Date.now() - t0, count: 0, top3: [], listings: [] };
  }

  let html = makeRes.text;
  if (baseModelSlug || bmwSeriesNum || mercedesBadge) {
    const subRe = new RegExp(`href="(https://www\\.autotrader\\.com\\.cy/cars/${cyMake}/([a-z0-9-]+(?:/[a-z0-9-]+)?)/)"`, 'gi');
    const tokens = [baseModelSlug, baseModelSlug?.replace(/-/g, '')].filter(Boolean);
    if (bmwSeriesNum) tokens.push(bmwSeriesNum.badge, `${bmwSeriesNum.series}-series`, `bmw${bmwSeriesNum.series}series`, bmwSeriesNum.base);
    if (mercedesBadge) tokens.push(`${mercedesBadge.cls}-class`, `${mercedesBadge.cls}${mercedesBadge.num}`);
    const matchHref = [...makeRes.text.matchAll(subRe)]
      .map((m) => ({ url: m[1], sub: m[2].toLowerCase() }))
      .find((x) => tokens.some((tk) => tk.length >= 2 && (x.sub === tk || x.sub.includes(tk))));
    if (matchHref) {
      const subRes = await fetchTextFast(matchHref.url, { timeoutMs: 5500, retries: 0, priority: 'medium', deadlineMs: t0 + 9000 });
      if (subRes.ok && subRes.text && subRes.text.includes('card-info')) html = subRes.text;
    }
  }

  const cards = html.split(/<div class="main-column clearfix">/i).slice(1);
  let listings = cards
    .slice(0, 30)
    .map((c, idx) => {
      const hrefM = c.match(/<li class="title">[\s\S]*?<a[^>]+href="(https:\/\/www\.autotrader\.com\.cy\/cars\/[^"]+\.html)"[^>]*>([\s\S]*?)<\/a>/i);
      if (!hrefM) return null;
      const adUrl = hrefM[1];
      const title = hrefM[2].replace(/<[^>]+>/g, ' ').replace(/,/g, ' ').replace(/\s+/g, ' ').trim();
      const priceM = c.match(/<span class="price-tag"[^>]*>([\s\S]*?)<\/span>\s*<\/li>/i)?.[1] || c.match(/€\s*([\d,]+)/)?.[0] || '';
      const priceEur = parseDigits(priceM);
      if (!priceEur || priceEur < 400) return null;
      const fieldsHtml = c.match(/<li class="fields">([\s\S]*?)<\/li>/i)?.[1] || '';
      const spans = [...fieldsHtml.matchAll(/<span[^>]*>([^<]+)<\/span>/gi)].map((m) => m[1].trim());
      const year = parseYear(title) || parseYear(adUrl);
      const cc = parseDisplacementCc(spans.join(' '));
      const gearbox = spans.find((s) => /automatic|manual/i.test(s)) || null;
      const fuelType = spans.find((s) => /petrol|diesel|hybrid|electric/i.test(s)) || null;
      const imgM = c.match(/<img[^>]+src="(https:\/\/www\.autotrader\.com\.cy\/files\/[^"]+)"/i);
      const idM = adUrl.match(/-(\d+)\.html$/);
      const crashed = detectDamagedOrSalvage(`${title} ${spans.join(' ')}`);
      return {
        marketplace: 'autotrader.com.cy',
        country: 'CY',
        isRhdMarket: true,
        id: `cy-at-${idM ? idM[1] : idx + 1}`,
        title,
        variant: spans.join(' · ') || null,
        year,
        registration: year ? String(year) : null,
        priceEur,
        priceFormatted: `€ ${priceEur.toLocaleString('en-US')}`,
        negotiable: false,
        cc: cc || null,
        fuelType,
        gearbox,
        sellerType: 'Private',
        sellerName: 'Cyprus Seller (autotrader.com.cy)',
        location: 'Cyprus',
        inspectedBadge: false,
        accidentFree: !crashed,
        crashed,
        damaged: crashed,
        thumbnail: imgM ? imgM[1] : null,
        url: adUrl,
      };
    })
    .filter(Boolean)
    .filter((x) => isRelevantVehicleListing(x, query));

  if (minYear) listings = listings.filter((x) => !x.year || x.year >= Number(minYear));
  if (maxPrice) listings = listings.filter((x) => !x.priceEur || x.priceEur <= Number(maxPrice));
  if (maxKm) listings = listings.filter((x) => !x.mileageKm || x.mileageKm <= Number(maxKm));
  const ranked = scoreAndRankListings(listings, query);
  return { marketplace: 'autotrader.com.cy', tookMs: Date.now() - t0, count: ranked.length, top3: ranked.slice(0, 3), listings: ranked };
}

/**
 * BULGARIA — Cars.bg (Dynamic Brand & Model Resolution — Zero Hardcoding!)
 */
export async function searchCarsBg(query, { minYear = '', maxPrice = '', maxKm = '', onStage1 = null } = {}) {
  const t0 = Date.now();
  const { makeSlug, baseModelSlug, mercedesBadge, bmwSeriesNum, vehicleType } = parseMakeModelQuery(query);
  if (vehicleType === 'motorcycle' || vehicleType === 'truck' || vehicleType === 'quad') {
    return { marketplace: 'cars.bg', tookMs: 0, count: 0, top3: [], listings: [] };
  }
  const homeRes = await fetchTextFast('https://www.cars.bg/', { timeoutMs: 5000, retries: 0, priority: 'high', deadlineMs: t0 + 6000 });
  if (!homeRes.ok || !homeRes.text) {
    return { marketplace: 'cars.bg', tookMs: Date.now() - t0, count: 0, top3: [], listings: [] };
  }
  const makeTargets = makeSlug === 'volkswagen' ? ['vw', 'volkswagen'] : makeSlug === 'mercedes-benz' ? ['mercedes-benz', 'mercedes'] : [makeSlug.replace(/-/g, ' ')];
  const brandMatches = [...homeRes.text.matchAll(/<label[^>]*for="brandId_(\d+)"[^>]*>\s*([^<\n]+)\s*<\/label>/gi)];
  const brandHit = brandMatches.find((m) => makeTargets.includes(m[2].trim().toLowerCase()));
  if (!brandHit) return { marketplace: 'cars.bg', tookMs: Date.now() - t0, count: 0, top3: [], listings: [] };

  const brandId = brandHit[1];
  const brandUrl = `https://www.cars.bg/carslist.php?subm=1&add_search=1&typeoffer=1&brandId=${brandId}`;
  const brandRes = await fetchTextFast(brandUrl, { timeoutMs: 5000, retries: 0, priority: 'high', deadlineMs: t0 + 7500 });
  if (!brandRes.ok || !brandRes.text) return { marketplace: 'cars.bg', tookMs: Date.now() - t0, count: 0, top3: [], listings: [] };

  let html = brandRes.text;
  const targetModel = mercedesBadge ? `${mercedesBadge.cls} ${mercedesBadge.num}` : bmwSeriesNum ? bmwSeriesNum.base : (baseModelSlug || '').replace(/-/g, ' ');
  if (targetModel) {
    const modelMatches = [...brandRes.text.matchAll(/<label[^>]*for="modelId_(\d+)"[^>]*>\s*([^<\n]+)\s*<\/label>/gi)];
    const exactModel = modelMatches.find((m) => m[2].trim().toLowerCase() === targetModel.toLowerCase()) ||
      modelMatches.find((m) => m[2].trim().toLowerCase().startsWith(targetModel.toLowerCase()));
    if (exactModel) {
      const mRes = await fetchTextFast(`${brandUrl}&models%5B%5D=${exactModel[1]}`, { timeoutMs: 5000, retries: 0, priority: 'medium', deadlineMs: t0 + 9000 });
      if (mRes.ok && mRes.text && mRes.text.includes('/offer/')) html = mRes.text;
    }
  }

  const blocks = html.split(/list-link="https:\/\/www\.cars\.bg\/offer\//i).slice(1);
  let listings = blocks
    .slice(0, 32)
    .map((blk, idx) => {
      const idM = blk.match(/^([a-z0-9]+)"/i);
      if (!idM) return null;
      const adUrl = `https://www.cars.bg/offer/${idM[1]}`;
      const priceM = blk.match(/<!--\s*([\d,\s]+)\s*EUR\s*-->/i);
      const priceEur = priceM ? parseDigits(priceM[1]) : null;
      if (!priceEur || priceEur < 400) return null;
      const title = blk.match(/<h5[^>]*observable[^>]*>([\s\S]*?)<\/h5>/i)?.[1]?.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() || '';
      if (!title) return null;
      const cleanTxt = blk.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
      const year = parseYear(cleanTxt) || parseYear(title);
      const kmM = cleanTxt.match(/(\d[\d\s]{1,8})\s*(?:км|km)/i);
      const mileageKm = kmM ? parseDigits(kmM[1]) : null;
      const imgM = blk.match(/url\((?:&quot;|["'])?(https:\/\/[^"'\s)&]+)/i);
      const crashed = detectDamagedOrSalvage(`${title} ${cleanTxt}`);
      return {
        marketplace: 'cars.bg',
        country: 'BG',
        id: `bg-cb-${idM[1] || idx + 1}`,
        title,
        variant: null,
        year,
        registration: year ? String(year) : null,
        priceEur,
        priceFormatted: `€ ${priceEur.toLocaleString('en-US')}`,
        negotiable: false,
        mileageKm,
        mileageFormatted: mileageKm != null ? `${mileageKm.toLocaleString('en-US')} km` : null,
        sellerType: 'Dealer',
        sellerName: 'Bulgarian Seller (cars.bg)',
        location: 'Bulgaria',
        inspectedBadge: false,
        accidentFree: !crashed,
        crashed,
        damaged: crashed,
        thumbnail: imgM ? imgM[1] : null,
        url: adUrl,
      };
    })
    .filter(Boolean)
    .filter((x) => isRelevantVehicleListing(x, query));

  if (minYear) listings = listings.filter((x) => !x.year || x.year >= Number(minYear));
  if (maxPrice) listings = listings.filter((x) => !x.priceEur || x.priceEur <= Number(maxPrice));
  if (maxKm) listings = listings.filter((x) => !x.mileageKm || x.mileageKm <= Number(maxKm));
  if (listings.length > 0 && typeof onStage1 === 'function') {
    const preRanked = scoreAndRankListings(listings, query);
    onStage1({ marketplace: 'cars.bg', stage: 1, enrichingDetails: true, tookMs: Date.now() - t0, count: listings.length, top3: preRanked.slice(0, 3), listings: preRanked });
  }
  await enrichPortalListingsWithDetails(null, listings, 8, { concurrency: 4, timeoutMs: 3200, deadlineMs: t0 + 10600, priority: 'low' });
  const ranked = scoreAndRankListings(listings, query);
  return { marketplace: 'cars.bg', tookMs: Date.now() - t0, count: ranked.length, top3: ranked.slice(0, 3), listings: ranked };
}

/**
 * CROATIA — Auti.hr (Zero-WAF Croatian Classifieds!)
 */
export async function searchAutiHr(query, { minYear = '', maxPrice = '', maxKm = '', onStage1 = null } = {}) {
  const t0 = Date.now();
  const { rawWithoutBodyStyle, vehicleType } = parseMakeModelQuery(query);
  if (vehicleType === 'motorcycle' || vehicleType === 'truck' || vehicleType === 'quad') {
    return { marketplace: 'auti.hr', tookMs: 0, count: 0, top3: [], listings: [] };
  }
  const cleanQ = (rawWithoutBodyStyle || query || '').replace(/\bvw\b/gi, 'volkswagen').trim();
  const url = `https://www.auti.hr/trazi/izraz/${encodeURIComponent(cleanQ)}/`;
  const res = await fetchTextFast(url, { timeoutMs: 7000, retries: 0, priority: 'high', deadlineMs: t0 + 8000 });
  if (!res.ok || !res.text) {
    return { marketplace: 'auti.hr', tookMs: Date.now() - t0, count: 0, top3: [], listings: [] };
  }

  const cards = res.text.split(/class="listing-list-loop/i).slice(1);
  let listings = cards
    .slice(0, 30)
    .map((c, idx) => {
      const hrefM = c.match(/<div class="title[^>]*>\s*<a[^>]+href="(https:\/\/www\.auti\.hr\/[^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
      if (!hrefM) return null;
      const adUrl = hrefM[1];
      const title = hrefM[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
      const priceM = c.match(/<div class="regular-price">([\s\S]*?)<\/div>/i)?.[1] || '';
      const priceEur = parseDigits(priceM);
      if (!priceEur || priceEur < 400) return null;
      const yearM = c.match(/Godi[šs]te vozila[\s\S]{0,120}?<div class="value">(\d{4})<\/div>/i);
      const year = yearM ? Number(yearM[1]) : parseYear(title);
      const kmM = c.match(/<div class="name">km<\/div>\s*<\/div>\s*<div class="value">([\d.\s]+)<\/div>/i);
      const mileageKm = kmM ? parseDigits(kmM[1]) : null;
      const fuelType = c.match(/Vrsta goriva[\s\S]{0,120}?<div class="value">([^<]+)<\/div>/i)?.[1]?.trim() || null;
      const imgM = c.match(/<img[^>]+src="(https:\/\/www\.auti\.hr\/[^"]+)"/i);
      const idM = adUrl.match(/\/(\d+)$/);
      const crashed = detectDamagedOrSalvage(title);
      return {
        marketplace: 'auti.hr',
        country: 'HR',
        id: `hr-at-${idM ? idM[1] : idx + 1}`,
        title,
        variant: null,
        year,
        registration: year ? String(year) : null,
        priceEur,
        priceFormatted: `€ ${priceEur.toLocaleString('en-US')}`,
        negotiable: false,
        mileageKm,
        mileageFormatted: mileageKm != null ? `${mileageKm.toLocaleString('en-US')} km` : null,
        fuelType,
        sellerType: 'Private',
        sellerName: 'Croatian Seller (auti.hr)',
        location: 'Croatia',
        inspectedBadge: false,
        accidentFree: !crashed,
        crashed,
        damaged: crashed,
        thumbnail: imgM ? imgM[1] : null,
        url: adUrl,
      };
    })
    .filter(Boolean)
    .filter((x) => isRelevantVehicleListing(x, query));

  if (minYear) listings = listings.filter((x) => !x.year || x.year >= Number(minYear));
  if (maxPrice) listings = listings.filter((x) => !x.priceEur || x.priceEur <= Number(maxPrice));
  if (maxKm) listings = listings.filter((x) => !x.mileageKm || x.mileageKm <= Number(maxKm));
  if (listings.length > 0 && typeof onStage1 === 'function') {
    const preRanked = scoreAndRankListings(listings, query);
    onStage1({ marketplace: 'auti.hr', stage: 1, enrichingDetails: true, tookMs: Date.now() - t0, count: listings.length, top3: preRanked.slice(0, 3), listings: preRanked });
  }
  await enrichPortalListingsWithDetails(null, listings, 8, { concurrency: 4, timeoutMs: 3200, deadlineMs: t0 + 10400, priority: 'low' });
  const ranked = scoreAndRankListings(listings, query);
  return { marketplace: 'auti.hr', tookMs: Date.now() - t0, count: ranked.length, top3: ranked.slice(0, 3), listings: ranked };
}

/**
 * GERMANY — AutoBild Gebrauchtwagen (`gebrauchtwagen.autobild.de` — Official mobile.de Affiliate Public JSON Feed: 961k DE Cars!)
 */
export async function searchAutoBildDe(query, { minYear = '', maxPrice = '', maxKm = '' } = {}) {
  const t0 = Date.now();
  const { makeSlug, baseModelSlug, modelSlug, mercedesBadge, bmwSeriesNum, vehicleType } = parseMakeModelQuery(query);
  if (vehicleType === 'motorcycle' || vehicleType === 'truck' || vehicleType === 'quad') {
    return { marketplace: 'autobild.de', tookMs: 0, count: 0, top3: [], listings: [] };
  }
  const abBrand = makeSlug === 'volkswagen' ? 'vw' : makeSlug;
  const modTries = [];
  if (makeSlug === 'porsche' && baseModelSlug === '911') modTries.push('L911', '911');
  else if (mercedesBadge) modTries.push(`L${mercedesBadge.cls}-klasse`, `${mercedesBadge.cls}-${mercedesBadge.num}`);
  else if (bmwSeriesNum) modTries.push(`L${bmwSeriesNum.series}er`, bmwSeriesNum.badge, bmwSeriesNum.base);
  else {
    if (baseModelSlug) modTries.push(baseModelSlug, `L${baseModelSlug}`);
    if (modelSlug && modelSlug !== baseModelSlug) modTries.push(modelSlug);
  }
  const uniqueMods = [...new Set(modTries.filter(Boolean))];
  if (uniqueMods.length === 0) uniqueMods.push('');

  let offers = [];
  let winningMod = null;
  const stage1Deadline = t0 + 10200;
  const fetchAutoBildPage = async (mod, skip, priority = 'high') => {
    const qs = new URLSearchParams({ brand: abBrand, take: '50', skip: String(skip) });
    if (mod) qs.set('model', mod);
    const url = `https://gebrauchtwagen.autobild.de/api/offers?${qs.toString()}`;
    const acquired = await acquireGlobalHttpSlot(priority, stage1Deadline);
    if (!acquired) return null;
    const ctrl = new AbortController();
    const rem = Math.min(5500, Math.max(600, stage1Deadline - Date.now() - 150));
    const timer = setTimeout(() => ctrl.abort(), rem);
    try {
      const r = await fetch(url, {
        method: 'POST',
        signal: ctrl.signal,
        headers: { ...DEFAULT_BROWSER_HEADERS, Accept: 'application/json' },
      });
      if (r.ok) {
        const j = await r.json().catch(() => null);
        if (Array.isArray(j?.offers) && j.offers.length > 0) return j.offers;
      }
    } catch {} finally {
      clearTimeout(timer);
      releaseGlobalHttpSlot(priority);
    }
    return null;
  };
  for (const mod of uniqueMods) {
    if (Date.now() > stage1Deadline - 700) break;
    const foundOffers = await fetchAutoBildPage(mod, 0, 'high');
    if (foundOffers) {
      offers = foundOffers;
      winningMod = mod;
      break;
    }
  }
  // Paginate up to 200 live German mobile.de affiliate offers when page 1 is full!
  if (offers.length >= 45 && winningMod !== null && Date.now() < stage1Deadline - 1800) {
    const extraPages = await Promise.all([50, 100, 150].map((sk) => fetchAutoBildPage(winningMod, sk, 'page2')));
    const seenIds = new Set(offers.map((o) => String(o?.id || '')));
    for (const batch of extraPages) {
      if (!Array.isArray(batch)) continue;
      for (const o of batch) {
        const id = String(o?.id || '');
        if (id && !seenIds.has(id)) { seenIds.add(id); offers.push(o); }
      }
    }
  }
  if (offers.length === 0) return { marketplace: 'autobild.de', tookMs: Date.now() - t0, count: 0, top3: [], listings: [] };

  let listings = offers
    .map((o, idx) => {
      const priceEur = Number(o.price || 0) || null;
      if (!priceEur || priceEur < 400) return null;
      const title = String(o.title || `${o.brand || ''} ${o.model || ''} ${o.modelVersionName || ''}`).replace(/\s+/g, ' ').trim();
      const rawReg = typeof o.initialRegistration === 'string' ? o.initialRegistration.slice(0, 10) : '';
      const year = parseYear(rawReg) || parseYear(title);
      const regFmt = /^\d{4}-\d{2}/.test(rawReg) ? `${rawReg.slice(5, 7)}/${rawReg.slice(0, 4)}` : year ? String(year) : null;
      const kmVal = Number(o.kilometers ?? o.mileage ?? NaN);
      const mileageKm = Number.isFinite(kmVal) && kmVal >= 0 ? Math.round(kmVal) : null;
      const powerHp = Number(o.horsepower || 0) || (Number(o.kilowatt || 0) > 0 ? Math.round(Number(o.kilowatt) * 1.35962) : null);
      const rawImg = o.image || o.images?.[0] || null;
      const thumbnail = rawImg
        ? rawImg.startsWith('/mobile/')
          ? `https://img.classistatic.de${rawImg.slice(7)}`
          : rawImg.startsWith('http')
            ? rawImg
            : `https://gebrauchtwagen.autobild.de${rawImg}`
        : null;
      const crashed = detectDamagedOrSalvage(title);
      return {
        marketplace: 'autobild.de',
        country: 'DE',
        id: `de-ab-${String(o.id || idx + 1).replace(/^core-/, '')}`,
        title,
        variant: o.modelVersionName || null,
        year,
        registration: regFmt,
        priceEur: Math.round(priceEur),
        priceFormatted: `€ ${Math.round(priceEur).toLocaleString('en-US')}`,
        negotiable: false,
        mileageKm,
        mileageFormatted: mileageKm != null ? `${mileageKm.toLocaleString('en-US')} km` : null,
        powerHp,
        co2: Number(o.emission || 0) > 0 && Number(o.emission) <= 600 ? Math.round(Number(o.emission)) : null,
        fuelType: o.fuel?.type || null,
        gearbox: o.gearType || null,
        sellerType: o.vendor?.companyName ? 'Dealer' : 'Private',
        sellerName: o.vendor?.companyName || 'German Seller (mobile.de via AutoBild)',
        location: [o.vendor?.zip, o.vendor?.city, 'DE'].filter(Boolean).join(' ') || 'Germany',
        inspectedBadge: false,
        accidentFree: !crashed,
        crashed,
        damaged: crashed,
        thumbnail,
        url: o.urlDetailsPage || 'https://gebrauchtwagen.autobild.de',
      };
    })
    .filter(Boolean)
    .filter((x) => isRelevantVehicleListing(x, query));

  if (minYear) listings = listings.filter((x) => !x.year || x.year >= Number(minYear));
  if (maxPrice) listings = listings.filter((x) => !x.priceEur || x.priceEur <= Number(maxPrice));
  if (maxKm) listings = listings.filter((x) => !x.mileageKm || x.mileageKm <= Number(maxKm));
  const ranked = scoreAndRankListings(listings, query);
  return { marketplace: 'autobild.de', tookMs: Date.now() - t0, count: ranked.length, top3: ranked.slice(0, 3), listings: ranked };
}

/**
 * GERMANY — PKW.de (`pkw.de` — BunnyCDN Zero-WAF Open JSON REST API: 115k DE Cars!)
 */
let pkwBrandsDictPromise = null;
async function getPkwBrandsDict() {
  if (!pkwBrandsDictPromise) {
    pkwBrandsDictPromise = fetchJsonFast('https://www.pkw.de/api/v1/brands/models', { timeoutMs: 5500, retries: 0, priority: 'high' })
      .then((r) => (r.ok && r.json ? r.json : null))
      .catch(() => null);
  }
  const d = await pkwBrandsDictPromise;
  if (!d) pkwBrandsDictPromise = null;
  return d;
}

export async function searchPkwDe(query, { minYear = '', maxPrice = '', maxKm = '' } = {}) {
  const t0 = Date.now();
  const { makeSlug, baseModelSlug, modelSlug, mercedesBadge, bmwSeriesNum, vehicleType } = parseMakeModelQuery(query);
  if (vehicleType === 'motorcycle' || vehicleType === 'truck' || vehicleType === 'quad') {
    return { marketplace: 'pkw.de', tookMs: 0, count: 0, top3: [], listings: [] };
  }
  const dict = await getPkwBrandsDict();
  if (!dict) return { marketplace: 'pkw.de', tookMs: Date.now() - t0, count: 0, top3: [], listings: [] };

  const brandsArr = Array.isArray(dict) ? dict : Object.values(dict);
  const makeTargets = new Set([normalizeAscii(makeSlug), makeSlug === 'volkswagen' ? 'vw' : '', makeSlug === 'mercedes-benz' ? 'mercedes-benz' : ''].filter(Boolean));
  const brandObj = brandsArr.find((b) => b?.name && (makeTargets.has(normalizeAscii(b.name)) || makeTargets.has(normalizeAscii(b.name).replace(/\s+/g, '-'))));
  if (!brandObj?.id) return { marketplace: 'pkw.de', tookMs: Date.now() - t0, count: 0, top3: [], listings: [] };

  const mods = Array.isArray(brandObj.models) ? brandObj.models : Object.values(brandObj.models || {});
  const modTargets = new Set([
    normalizeAscii(baseModelSlug || ''),
    normalizeAscii(modelSlug || ''),
    mercedesBadge ? `${mercedesBadge.cls}-klasse` : '',
    bmwSeriesNum ? `${bmwSeriesNum.series}er` : '',
    bmwSeriesNum ? bmwSeriesNum.badge : '',
  ].filter(Boolean));
  const matchedMod = mods.find((m) => m?.name && (modTargets.has(normalizeAscii(m.name)) || modTargets.has(normalizeAscii(m.name).replace(/\s+/g, '-'))))
    || mods.find((m) => m?.name && baseModelSlug && normalizeAscii(m.name).startsWith(normalizeAscii(baseModelSlug)));

  const bmParam = matchedMod?.id ? `${brandObj.id}_${matchedMod.id}` : String(brandObj.id);
  const res = await fetchJsonFast(`https://www.pkw.de/api/v1/cars/search/basic?brand_model=${encodeURIComponent(bmParam)}&page=1`, {
    timeoutMs: 5500,
    retries: 0,
    priority: 'high',
    deadlineMs: t0 + 7800,
  });
  const rows = Array.isArray(res.json?.results) ? res.json.results : [];
  if (rows.length === 0) return { marketplace: 'pkw.de', tookMs: Date.now() - t0, count: 0, top3: [], listings: [] };

  let listings = rows
    .map((x, idx) => {
      const priceEur = Math.round(Number(x.price?.customer || x.price?.initial_price || 0)) || null;
      if (!priceEur || priceEur < 400) return null;
      const title = String(x.name || `${x.brand?.name || ''} ${x.model?.name || ''} ${x.text_variant || ''}`).replace(/\s+/g, ' ').trim();
      const rawReg = typeof x.initial_registration === 'string' ? x.initial_registration.slice(0, 10) : '';
      const year = parseYear(rawReg) || parseYear(title);
      const regFmt = /^\d{4}-\d{2}/.test(rawReg) ? `${rawReg.slice(5, 7)}/${rawReg.slice(0, 4)}` : year ? String(year) : null;
      const kmVal = Number(x.mileage ?? NaN);
      const mileageKm = Number.isFinite(kmVal) && kmVal >= 0 ? Math.round(kmVal) : null;
      const co2Raw = Number(x.emission?.wltp?.wltp_emission_combined ?? x.emission?.co2_emission ?? 0);
      const crashed = detectDamagedOrSalvage(title);
      return {
        marketplace: 'pkw.de',
        country: 'DE',
        id: `de-pkw-${x.id || idx + 1}`,
        title,
        variant: x.text_variant || null,
        year,
        registration: regFmt,
        priceEur,
        priceFormatted: `€ ${priceEur.toLocaleString('en-US')}`,
        vatDeductible: Boolean(x.vatable),
        negotiable: false,
        mileageKm,
        mileageFormatted: mileageKm != null ? `${mileageKm.toLocaleString('en-US')} km` : null,
        powerHp: Number(x.power?.hp || 0) || null,
        co2: co2Raw > 0 && co2Raw <= 600 ? Math.round(co2Raw) : null,
        fuelType: x.fueltype?.name || null,
        gearbox: x.geartype?.name || null,
        sellerType: x.owner?.type === 'dealer' ? 'Dealer' : 'Private',
        sellerName: x.owner?.name || 'German Dealer (pkw.de)',
        location: [x.location?.zip, x.location?.city, 'DE'].filter(Boolean).join(' ') || 'Germany',
        inspectedBadge: false,
        accidentFree: !crashed,
        crashed,
        damaged: crashed,
        thumbnail: x.main_image?.full || x.main_image?.thumb || null,
        url: x.url || `https://suche.pkw.de/fahrzeuge/details/${x.id}`,
      };
    })
    .filter(Boolean)
    .filter((x) => isRelevantVehicleListing(x, query));

  if (minYear) listings = listings.filter((x) => !x.year || x.year >= Number(minYear));
  if (maxPrice) listings = listings.filter((x) => !x.priceEur || x.priceEur <= Number(maxPrice));
  if (maxKm) listings = listings.filter((x) => !x.mileageKm || x.mileageKm <= Number(maxKm));
  const ranked = scoreAndRankListings(listings, query);
  return { marketplace: 'pkw.de', tookMs: Date.now() - t0, count: ranked.length, top3: ranked.slice(0, 3), listings: ranked };
}

/**
 * GERMANY — Instamotion.com (`instamotion.com` — CloudFront Zero-WAF DE Certified Dealers + 100% Detail VINs!)
 */
export async function searchInstamotionDe(query, { minYear = '', maxPrice = '', maxKm = '', onStage1 = null } = {}) {
  const t0 = Date.now();
  const { makeSlug, baseModelSlug, modelSlug, vehicleType } = parseMakeModelQuery(query);
  if (vehicleType === 'motorcycle' || vehicleType === 'truck' || vehicleType === 'quad') {
    return { marketplace: 'instamotion.com', tookMs: 0, count: 0, top3: [], listings: [] };
  }
  const imMake = makeSlug === 'vw' ? 'volkswagen' : makeSlug;
  const modTries = [];
  if (imMake === 'porsche' && baseModelSlug === '911') modTries.push('992', '991');
  else if (baseModelSlug) modTries.push(baseModelSlug);
  if (modelSlug && modelSlug !== baseModelSlug) modTries.push(modelSlug);
  const urls = [...new Set(modTries.filter(Boolean))].map((m) => `https://www.instamotion.com/de/autos/${encodeURIComponent(imMake)}/${encodeURIComponent(m)}`);
  if (urls.length === 0) urls.push(`https://www.instamotion.com/de/autos/${encodeURIComponent(imMake)}`);

  let items = [];
  const stage1Deadline = t0 + 7800;
  for (const url of urls) {
    if (Date.now() > stage1Deadline - 700) break;
    const res = await fetchTextFast(url, { timeoutMs: 5500, retries: 0, priority: 'high', deadlineMs: stage1Deadline });
    if (!res.ok) continue;
    const m = res.text.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
    if (!m) continue;
    try {
      const sr = JSON.parse(m[1])?.props?.pageProps?.searchResults;
      const found = Array.isArray(sr?.items) ? sr.items : [];
      // Guard against silent redirect to unfiltered 35k catalog
      if (found.length > 0 && Number(sr?.total || 0) < 25000) {
        items = found;
        break;
      }
    } catch {}
  }
  if (items.length === 0) return { marketplace: 'instamotion.com', tookMs: Date.now() - t0, count: 0, top3: [], listings: [] };

  let listings = items
    .map((x) => {
      const priceEur = Math.round(Number(x.price_information?.nice_price_data?.price || 0)) || null;
      if (!priceEur || priceEur < 400) return null;
      const title = x.title || `${x.make || ''} ${x.model || ''}`.trim();
      const year = parseYear(x.registration_date);
      const mileageKm = Number(x.mileage ?? NaN);
      const kmClean = Number.isFinite(mileageKm) && mileageKm >= 0 ? Math.round(mileageKm) : null;
      const crashed = detectDamagedOrSalvage(title);
      return {
        marketplace: 'instamotion.com',
        country: 'DE',
        id: `de-im-${x.id}`,
        title,
        variant: x.power_hp ? `${x.power_hp} hp` : null,
        year,
        registration: x.registration_date ? String(x.registration_date).slice(0, 7).replace(/^(\d{4})-(\d{2})$/, '$2/$1') : (year ? String(year) : null),
        registrationFullDate: x.registration_date || null,
        priceEur,
        priceFormatted: `€ ${priceEur.toLocaleString('en-US')}`,
        vatDeductible: Boolean(x.vat_reclaimable),
        negotiable: false,
        mileageKm: kmClean,
        mileageFormatted: kmClean != null ? `${kmClean.toLocaleString('en-US')} km` : null,
        powerHp: x.power_hp || null,
        co2: x.emission?.co2 ?? null,
        seats: x.number_of_seats || null,
        sellerType: 'Dealer',
        sellerName: 'Instamotion Certified DE Dealer',
        location: 'Germany',
        inspectedBadge: true,
        accidentFree: !crashed,
        crashed,
        damaged: crashed,
        thumbnail: x.images?.[0] || null,
        url: x.id && x.slug ? `https://www.instamotion.com/de/auto/${x.id}/${x.slug}` : 'https://www.instamotion.com',
      };
    })
    .filter(Boolean)
    .filter((x) => isRelevantVehicleListing(x, query));

  if (minYear) listings = listings.filter((x) => !x.year || x.year >= Number(minYear));
  if (maxPrice) listings = listings.filter((x) => !x.priceEur || x.priceEur <= Number(maxPrice));
  if (maxKm) listings = listings.filter((x) => !x.mileageKm || x.mileageKm <= Number(maxKm));

  if (listings.length > 0 && typeof onStage1 === 'function') {
    const preRanked = scoreAndRankListings(listings, query);
    onStage1({ marketplace: 'instamotion.com', stage: 1, enrichingDetails: true, tookMs: Date.now() - t0, count: listings.length, top3: preRanked.slice(0, 3), listings: preRanked });
  }
  // Extract clear-text VINs (`carData.vin`) from top 8 detail pages within strict deadline
  const vinDeadline = t0 + 10500;
  await mapWithConcurrency(listings.slice(0, 8), 4, async (item) => {
    const rem = vinDeadline - Date.now();
    if (rem < 800) return;
    const dr = await fetchTextFast(item.url, { timeoutMs: Math.min(3400, rem - 200), retries: 0, priority: 'medium', deadlineMs: vinDeadline });
    if (!dr.ok || !dr.text) return;
    const nm = dr.text.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
    if (nm) {
      try {
        const cd = JSON.parse(nm[1])?.props?.pageProps?.carData;
        const v = cleanVin(cd?.vin);
        if (v) {
          item.vin = v;
          item.decodedVin = await decodeVin(v, item.year, { fastLocal: true });
          item._needsImportRecalc = true;
        }
        if (cd?.cubic_capacity && !item.cc) item.cc = Number(cd.cubic_capacity);
        if (cd?.seller?.name) item.sellerName = cd.seller.name;
        if (cd?.location_city) item.location = `${cd.location_post_code || ''} ${cd.location_city}, DE`.trim();
      } catch {}
    }
  });

  const ranked = scoreAndRankListings(listings, query);
  return { marketplace: 'instamotion.com', tookMs: Date.now() - t0, count: ranked.length, top3: ranked.slice(0, 3), listings: ranked };
}

/**
 * GREECE — Automarin.gr (Live Greek Multi-Brand Dealership Network: 1,387+ GR Cars, Schema.org JSON-LD, Zero-WAF!)
 */
export async function searchAutomarinGr(query, { minYear = '', maxPrice = '', maxKm = '' } = {}) {
  const t0 = Date.now();
  const { makeSlug, baseModelSlug, vehicleType } = parseMakeModelQuery(query);
  if (vehicleType === 'motorcycle' || vehicleType === 'quad') {
    return { marketplace: 'automarin.gr', tookMs: 0, count: 0, top3: [], listings: [] };
  }
  const grMake = makeSlug === 'vw' ? 'volkswagen' : makeSlug;
  const cat = vehicleType === 'van' || vehicleType === 'truck' ? 'business' : 'passenger';
  const urls = [];
  if (grMake && baseModelSlug) urls.push(`https://www.automarin.gr/used/${cat}/${encodeURIComponent(grMake)}/${encodeURIComponent(baseModelSlug)}`);
  if (grMake) urls.push(`https://www.automarin.gr/used/${cat}/${encodeURIComponent(grMake)}`);

  let ldItems = [];
  const stage1Deadline = t0 + 7500;
  for (const u of [...new Set(urls)]) {
    if (Date.now() > stage1Deadline - 700) break;
    const res = await fetchTextFast(u, { timeoutMs: 5200, retries: 0, priority: 'high', deadlineMs: stage1Deadline });
    if (!res.ok || !res.text) continue;
    for (const m of res.text.matchAll(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
      try {
        const j = JSON.parse(m[1]);
        if (j?.['@type'] === 'ItemList' && Array.isArray(j.itemListElement) && j.itemListElement.length > 0) {
          ldItems = j.itemListElement;
          break;
        }
      } catch {}
    }
    if (ldItems.length > 0) break;
  }
  if (ldItems.length === 0) return { marketplace: 'automarin.gr', tookMs: Date.now() - t0, count: 0, top3: [], listings: [] };

  let listings = ldItems
    .map((el, idx) => {
      const it = el?.item || el;
      const priceEur = Math.round(Number(it?.offers?.price || 0)) || null;
      if (!priceEur || priceEur < 500) return null;
      const title = String(it.name || '').trim();
      if (!title) return null;
      const year = parseYear(it.vehicleModelDate || title);
      const kmVal = Number(it.mileageFromOdometer?.value ?? NaN);
      const mileageKm = Number.isFinite(kmVal) && kmVal >= 0 ? Math.round(kmVal) : null;
      const img = Array.isArray(it.image) ? it.image[0] : it.image || null;
      const crashed = detectDamagedOrSalvage(title);
      return {
        marketplace: 'automarin.gr',
        country: 'GR',
        id: `gr-am-${String(it.url || idx).match(/\/(\d+)\/?$/)?.[1] || idx + 1}`,
        title,
        variant: null,
        year,
        registration: year ? String(year) : null,
        priceEur,
        priceFormatted: `€ ${priceEur.toLocaleString('en-US')}`,
        negotiable: false,
        mileageKm,
        mileageFormatted: mileageKm != null ? `${mileageKm.toLocaleString('en-US')} km` : null,
        fuelType: it.fuelType || null,
        gearbox: it.vehicleTransmission || null,
        sellerType: 'Dealer',
        sellerName: it.offers?.seller?.name || 'Automarin Greece',
        location: 'Greece',
        inspectedBadge: true,
        accidentFree: !crashed,
        crashed,
        damaged: crashed,
        thumbnail: img,
        url: it.url || 'https://www.automarin.gr/used',
      };
    })
    .filter(Boolean)
    .filter((x) => isRelevantVehicleListing(x, query));

  if (minYear) listings = listings.filter((x) => !x.year || x.year >= Number(minYear));
  if (maxPrice) listings = listings.filter((x) => !x.priceEur || x.priceEur <= Number(maxPrice));
  if (maxKm) listings = listings.filter((x) => !x.mileageKm || x.mileageKm <= Number(maxKm));
  const ranked = scoreAndRankListings(listings, query);
  return { marketplace: 'automarin.gr', tookMs: Date.now() - t0, count: ranked.length, top3: ranked.slice(0, 3), listings: ranked };
}

/**
 * GREECE — Stock-Center.gr (Autohellas / Hertz Greece Official Used Network: ~1,310 Live GR Cars, Zero-WAF!)
 */
export async function searchStockCenterGr(query, { minYear = '', maxPrice = '', maxKm = '' } = {}) {
  const t0 = Date.now();
  const { rawWithoutBodyStyle, vehicleType } = parseMakeModelQuery(query);
  if (vehicleType === 'motorcycle' || vehicleType === 'quad') {
    return { marketplace: 'stock-center.gr', tookMs: 0, count: 0, top3: [], listings: [] };
  }
  const cleanQ = String(rawWithoutBodyStyle || query || '').replace(/\bvw\b/gi, 'volkswagen').replace(/\bmb\b/gi, 'mercedes').trim();
  const res = await fetchTextFast(`https://www.stock-center.gr/search?s=${encodeURIComponent(cleanQ)}`, {
    timeoutMs: 6000,
    retries: 0,
    priority: 'high',
    deadlineMs: t0 + 7500,
  });
  if (!res.ok || !res.text) return { marketplace: 'stock-center.gr', tookMs: Date.now() - t0, count: 0, top3: [], listings: [] };

  const blocks = res.text.split(/<div[^>]+class="[^"]*views-col[^"]*"[^>]*>/i).slice(1);
  let listings = blocks
    .slice(0, 27)
    .map((blk, idx) => {
      const aM = blk.match(/<h4[^>]*>\s*<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i) || blk.match(/<a[^>]+href="(\/metaxeirismena\/[^"]+)"[^>]*>/i);
      if (!aM) return null;
      const relUrl = aM[1].trim();
      const title = (aM[2] ? aM[2].replace(/<[^>]+>/g, '').trim() : relUrl.replace(/^\/metaxeirismena\//, '').replace(/-/g, ' ')).trim();
      const priceM = blk.match(/views-field-field-price[\s\S]*?€\s*([\d.,]+)/i) || blk.match(/€\s*([\d.]{4,8})/);
      const priceEur = priceM ? parseDigits(priceM[1]) : null;
      if (!priceEur || priceEur < 500) return null;
      const specHtml = blk.match(/views-field-nothing-2[\s\S]*?<\/div>\s*<\/div>/i)?.[0] || blk;
      const ccM = specHtml.match(/([\d.]+)\s*cc/i);
      const kmM = specHtml.match(/([\d.]+)\s*km/i);
      const yrM = specHtml.match(/\b(20[0-2]\d|19[89]\d)\b/);
      const gbM = specHtml.match(/(Αυτόματο|Χειροκίνητο|Automatic|Manual)/i);
      const imgM = blk.match(/<img[^>]+src="([^"]*\/sites\/default\/files\/[^"]+)"/i);
      const crashed = detectDamagedOrSalvage(title);
      return {
        marketplace: 'stock-center.gr',
        country: 'GR',
        id: `gr-sc-${idx + 1}-${relUrl.slice(-16).replace(/[^a-z0-9]/gi, '')}`,
        title,
        variant: null,
        year: yrM ? Number(yrM[1]) : parseYear(relUrl),
        registration: yrM ? yrM[1] : null,
        priceEur,
        priceFormatted: `€ ${priceEur.toLocaleString('en-US')}`,
        negotiable: false,
        mileageKm: kmM ? parseDigits(kmM[1]) : null,
        mileageFormatted: kmM ? `${parseDigits(kmM[1]).toLocaleString('en-US')} km` : null,
        cc: ccM ? parseDigits(ccM[1]) : null,
        gearbox: gbM ? gbM[1] : null,
        sellerType: 'Dealer',
        sellerName: 'Stock Center (Autohellas / Hertz GR)',
        location: 'Greece',
        inspectedBadge: true,
        accidentFree: !crashed,
        crashed,
        damaged: crashed,
        thumbnail: imgM ? (imgM[1].startsWith('http') ? imgM[1] : `https://www.stock-center.gr${imgM[1]}`) : null,
        url: relUrl.startsWith('http') ? relUrl : `https://www.stock-center.gr${relUrl}`,
      };
    })
    .filter(Boolean)
    .filter((x) => isRelevantVehicleListing(x, query));

  if (minYear) listings = listings.filter((x) => !x.year || x.year >= Number(minYear));
  if (maxPrice) listings = listings.filter((x) => !x.priceEur || x.priceEur <= Number(maxPrice));
  if (maxKm) listings = listings.filter((x) => !x.mileageKm || x.mileageKm <= Number(maxKm));
  const ranked = scoreAndRankListings(listings, query);
  return { marketplace: 'stock-center.gr', tookMs: Date.now() - t0, count: ranked.length, top3: ranked.slice(0, 3), listings: ranked };
}

/**
 * GREECE — Sfakianakis Epiloges (`sfakianakis-epiloges.gr` — 376 Live Greek Dealer Cars, Zero-WAF!)
 */
let sfakMakeMapPromise = null;
async function getSfakianakisMakeMap() {
  if (!sfakMakeMapPromise) {
    sfakMakeMapPromise = fetchTextFast('https://sfakianakis-epiloges.gr/', { timeoutMs: 5500, retries: 0, priority: 'high' })
      .then((r) => {
        if (!r.ok || !r.text) return null;
        const sel = r.text.match(/<select[^>]*make_id[^>]*>([\s\S]*?)<\/select>/i)?.[1] || '';
        const map = new Map();
        for (const m of sel.matchAll(/<option[^>]+value="(\d+)"[^>]*>([^<]+)<\/option>/gi)) {
          map.set(normalizeAscii(m[2].trim()), m[1]);
        }
        return map.size > 0 ? map : null;
      })
      .catch(() => null);
  }
  const m = await sfakMakeMapPromise;
  if (!m) sfakMakeMapPromise = null;
  return m;
}

export async function searchSfakianakisGr(query, { minYear = '', maxPrice = '', maxKm = '' } = {}) {
  const t0 = Date.now();
  const { makeSlug, vehicleType } = parseMakeModelQuery(query);
  if (vehicleType === 'motorcycle' || vehicleType === 'quad') {
    return { marketplace: 'sfakianakis-epiloges.gr', tookMs: 0, count: 0, top3: [], listings: [] };
  }
  const makeMap = await getSfakianakisMakeMap();
  if (!makeMap) return { marketplace: 'sfakianakis-epiloges.gr', tookMs: Date.now() - t0, count: 0, top3: [], listings: [] };
  const targetMake = normalizeAscii(makeSlug === 'vw' ? 'volkswagen' : makeSlug);
  const makeId = makeMap.get(targetMake) || [...makeMap.entries()].find(([k]) => k.startsWith(targetMake.split('-')[0]))?.[1];
  if (!makeId) return { marketplace: 'sfakianakis-epiloges.gr', tookMs: Date.now() - t0, count: 0, top3: [], listings: [] };

  const res = await fetchTextFast(`https://sfakianakis-epiloges.gr/used/cars?make_id=${encodeURIComponent(makeId)}&page=1`, {
    timeoutMs: 5500,
    retries: 0,
    priority: 'high',
    deadlineMs: t0 + 7800,
  });
  if (!res.ok || !res.text) return { marketplace: 'sfakianakis-epiloges.gr', tookMs: Date.now() - t0, count: 0, top3: [], listings: [] };

  const cards = res.text.split(/class="[^"]*vs-results-facet-card[^"]*"/i).slice(1);
  let listings = cards
    .slice(0, 24)
    .map((c, idx) => {
      const linkMatches = [...c.matchAll(/<a[^>]+href="(https?:\/\/sfakianakis-epiloges\.gr\/used\/cars\/[^"]+|\/used\/cars\/[^"]+)"[^>]*>([\s\S]*?)<\/a>/gi)];
      const titleLink = linkMatches.find((m) => {
        const t = m[2].replace(/<[^>]+>/g, '').trim();
        return t.length >= 6 && !/^προβολ[ήη]|^σύγκριση/i.test(t);
      }) || linkMatches[0];
      if (!titleLink) return null;
      const adUrl = titleLink[1].startsWith('http') ? titleLink[1] : `https://sfakianakis-epiloges.gr${titleLink[1]}`;
      const title = titleLink[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
      if (!title) return null;
      const txt = c.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
      const priceM = txt.match(/€\s*([\d.]{4,8})|([\d.]{4,8})\s*€/);
      const priceEur = priceM ? parseDigits(priceM[1] || priceM[2]) : null;
      if (!priceEur || priceEur < 500) return null;
      const kmM = txt.match(/Χιλιόμετρα:\s*([\d.]+)/i) || txt.match(/([\d.]+)\s*(?:km|χλμ)/i);
      const ccM = txt.match(/Κυβικά:\s*([\d.]+)/i) || txt.match(/([\d.]+)\s*(?:cc|κ\.εκ)/i);
      const hpM = txt.match(/Ίπποι:\s*(\d+)/i);
      const fuelM = txt.match(/Καύσιμο:\s*([^\s]+)/i);
      const gbM = txt.match(/Κιβώτιο:\s*([^\s]+)/i);
      const yrM = title.match(/\b(20[0-2]\d|19[89]\d)\b/) || txt.match(/\b(20[0-2]\d|19[89]\d)\b/);
      const imgM = c.match(/<img[^>]+src="([^"]+)"/i);
      const crashed = detectDamagedOrSalvage(title);
      return {
        marketplace: 'sfakianakis-epiloges.gr',
        country: 'GR',
        id: `gr-sf-${adUrl.match(/-(\d+)\/?$/)?.[1] || idx + 1}`,
        title,
        variant: null,
        year: yrM ? Number(yrM[1]) : parseYear(title),
        registration: yrM ? yrM[1] : null,
        priceEur,
        priceFormatted: `€ ${priceEur.toLocaleString('en-US')}`,
        negotiable: false,
        mileageKm: kmM ? parseDigits(kmM[1]) : null,
        mileageFormatted: kmM ? `${parseDigits(kmM[1]).toLocaleString('en-US')} km` : null,
        cc: ccM ? parseDigits(ccM[1]) : null,
        powerHp: hpM ? Number(hpM[1]) : null,
        fuelType: fuelM ? fuelM[1] : null,
        gearbox: gbM ? gbM[1] : null,
        sellerType: 'Dealer',
        sellerName: 'Sfakianakis Epiloges Greece',
        location: 'Greece',
        inspectedBadge: true,
        accidentFree: !crashed,
        crashed,
        damaged: crashed,
        thumbnail: imgM ? (imgM[1].startsWith('http') ? imgM[1] : `https://sfakianakis-epiloges.gr${imgM[1]}`) : null,
        url: adUrl,
      };
    })
    .filter(Boolean)
    .filter((x) => isRelevantVehicleListing(x, query));

  if (minYear) listings = listings.filter((x) => !x.year || x.year >= Number(minYear));
  if (maxPrice) listings = listings.filter((x) => !x.priceEur || x.priceEur <= Number(maxPrice));
  if (maxKm) listings = listings.filter((x) => !x.mileageKm || x.mileageKm <= Number(maxKm));
  const ranked = scoreAndRankListings(listings, query);
  return { marketplace: 'sfakianakis-epiloges.gr', tookMs: Date.now() - t0, count: ranked.length, top3: ranked.slice(0, 3), listings: ranked };
}

/**
 * GREECE — Autodeal.one (Live Greek Dealership Portal: Public Vehica JSON REST API, Zero-WAF!)
 */
export async function searchAutodealGr(query, { minYear = '', maxPrice = '', maxKm = '' } = {}) {
  const t0 = Date.now();
  const { rawWithoutBodyStyle, baseModelSlug, vehicleType } = parseMakeModelQuery(query);
  if (vehicleType === 'motorcycle' || vehicleType === 'quad') {
    return { marketplace: 'autodeal.one', tookMs: 0, count: 0, top3: [], listings: [] };
  }
  const kw = String(baseModelSlug || rawWithoutBodyStyle || query || '').replace(/\bvw\b/gi, 'volkswagen').trim();
  if (!kw) return { marketplace: 'autodeal.one', tookMs: 0, count: 0, top3: [], listings: [] };

  const res = await fetchJsonFast(`https://autodeal.one/wp-json/vehica/v1/cars?keyword=${encodeURIComponent(kw)}`, {
    timeoutMs: 5800,
    retries: 0,
    priority: 'high',
    deadlineMs: t0 + 7500,
  });
  const rows = Array.isArray(res.json?.results) ? res.json.results : [];
  if (rows.length === 0) return { marketplace: 'autodeal.one', tookMs: Date.now() - t0, count: 0, top3: [], listings: [] };

  let listings = rows
    .slice(0, 30)
    .map((x) => {
      const aMap = {};
      for (const a of x.attributes || []) {
        if (!a?.name) continue;
        const rawDv = a.displayValue ?? a.value;
        let val = '';
        if (Array.isArray(rawDv)) val = rawDv.map((v) => v?.name || v).filter(Boolean).join(', ');
        else if (rawDv && typeof rawDv === 'object') val = Object.values(rawDv).find(Boolean) || '';
        else val = String(rawDv ?? '');
        aMap[a.name] = val;
      }
      const priceEur = parseDigits(aMap['Τιμή'] || aMap['Price'] || x.price);
      if (!priceEur || priceEur < 500) return null;
      const title = String(x.name || '').trim();
      const year = parseYear(aMap['Έτος'] || title);
      const mileageKm = parseDigits(aMap['Χιλιόμετρα']);
      const cc = parseDigits(aMap['Κυβικά']);
      const hp = parseDigits(aMap['Iπποδύναμη'] || aMap['Ιπποδύναμη']);
      const gal = x.attributes?.find((a) => /gallery|εικόν/i.test(a.name || ''))?.value;
      const thumb = Array.isArray(gal) && gal[0]?.url ? gal[0].url : (x.image || null);
      const crashed = detectDamagedOrSalvage(title);
      return {
        marketplace: 'autodeal.one',
        country: 'GR',
        id: `gr-ad1-${x.id}`,
        title,
        variant: null,
        year,
        registration: year ? String(year) : null,
        priceEur,
        priceFormatted: `€ ${priceEur.toLocaleString('en-US')}`,
        negotiable: false,
        mileageKm,
        mileageFormatted: mileageKm != null ? `${mileageKm.toLocaleString('en-US')} km` : null,
        cc,
        powerHp: hp,
        fuelType: aMap['Καύσιμο'] || null,
        gearbox: aMap['Κιβώτιο'] || null,
        sellerType: 'Dealer',
        sellerName: 'Autodeal Greece',
        location: aMap['Τοποθεσία'] || 'Greece',
        inspectedBadge: false,
        accidentFree: !crashed,
        crashed,
        damaged: crashed,
        thumbnail: thumb,
        url: x.url || 'https://autodeal.one',
      };
    })
    .filter(Boolean)
    .filter((x) => isRelevantVehicleListing(x, query));

  if (minYear) listings = listings.filter((x) => !x.year || x.year >= Number(minYear));
  if (maxPrice) listings = listings.filter((x) => !x.priceEur || x.priceEur <= Number(maxPrice));
  if (maxKm) listings = listings.filter((x) => !x.mileageKm || x.mileageKm <= Number(maxKm));
  const ranked = scoreAndRankListings(listings, query);
  return { marketplace: 'autodeal.one', tookMs: Date.now() - t0, count: ranked.length, top3: ranked.slice(0, 3), listings: ranked };
}

/**
 * GREECE — Avis Car Sales (`usedcars.myavis.gr` — 133 Live Greek Fleet Cars w/ 100% Real Plates -> OpenCar VIN + ΚΤΕΟ!)
 */
export async function searchAvisGr(query, { minYear = '', maxPrice = '', maxKm = '', onStage1 = null } = {}) {
  const t0 = Date.now();
  const { makeSlug, rawWithoutBodyStyle, vehicleType } = parseMakeModelQuery(query);
  if (vehicleType === 'motorcycle' || vehicleType === 'quad') {
    return { marketplace: 'usedcars.myavis.gr', tookMs: 0, count: 0, top3: [], listings: [] };
  }
  const avisMake = makeSlug === 'volkswagen' ? 'vw' : makeSlug === 'mercedes-benz' ? 'mercedes' : makeSlug;
  const url = avisMake
    ? `https://usedcars.myavis.gr/used-car-${encodeURIComponent(avisMake)}`
    : `https://usedcars.myavis.gr/used-car?keyword=${encodeURIComponent(rawWithoutBodyStyle || query)}`;
  const res = await fetchTextFast(url, { timeoutMs: 6000, retries: 0, priority: 'high', deadlineMs: t0 + 7500 });
  if (!res.ok || !res.text) return { marketplace: 'usedcars.myavis.gr', tookMs: Date.now() - t0, count: 0, top3: [], listings: [] };

  const cards = res.text.split(/class="[^"]*ok-spcrl-carListBox[^"]*"/i).slice(1);
  let listings = cards
    .slice(0, 24)
    .map((c, idx) => {
      const hrefM = c.match(/href="(\/car-detail\/[^"]+)"/i);
      const titleM = c.match(/ok-spcrlclb-carTitle[^>]*>([\s\S]*?)<\/(?:h\d|div|a|span)/i);
      const imgM = c.match(/(?:data-src|src)="([^"]*SharedMedia\/media\/vehicle\/[^"]+\.(?:jpg|jpeg|webp|png))"/i);
      const plateM = imgM?.[1]?.match(/\/1-([A-Z]{3}\d{4})_/i);
      const txt = c.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
      const priceM = txt.match(/€\s*([\d.,]{4,8})|([\d.,]{4,8})\s*€/);
      const priceEur = priceM ? parseDigits(priceM[1] || priceM[2]) : null;
      if (!priceEur || priceEur < 500) return null;
      const title = (titleM ? titleM[1].replace(/<[^>]+>/g, '').trim() : hrefM?.[1]?.replace(/^\/car-detail\//, '').replace(/-/g, ' ') || '').trim();
      const kmM = txt.match(/([\d.,]+)\s*(?:km|χλμ)/i);
      const yrM = txt.match(/\b(20[12]\d)\b/);
      const ccM = txt.match(/([\d.]+)\s*(?:cc|κ\.εκ)/i);
      const crashed = detectDamagedOrSalvage(title);
      return {
        marketplace: 'usedcars.myavis.gr',
        country: 'GR',
        id: `gr-av-${idx + 1}-${plateM?.[1] || idx}`,
        title,
        variant: null,
        year: yrM ? Number(yrM[1]) : parseYear(title),
        registration: yrM ? yrM[1] : null,
        priceEur,
        priceFormatted: `€ ${priceEur.toLocaleString('en-US')}`,
        negotiable: false,
        mileageKm: kmM ? parseDigits(kmM[1]) : null,
        mileageFormatted: kmM ? `${parseDigits(kmM[1]).toLocaleString('en-US')} km` : null,
        cc: ccM ? parseDigits(ccM[1]) : null,
        licensePlate: plateM ? plateM[1].toUpperCase() : null,
        sellerType: 'Dealer',
        sellerName: 'Avis Car Sales Greece',
        location: 'Greece',
        inspectedBadge: true,
        accidentFree: !crashed,
        crashed,
        damaged: crashed,
        thumbnail: imgM ? (imgM[1].startsWith('http') ? imgM[1] : `https://usedcars.myavis.gr/${imgM[1].replace(/^\/+/, '')}`) : null,
        url: hrefM ? `https://usedcars.myavis.gr${hrefM[1]}` : 'https://usedcars.myavis.gr/used-car',
      };
    })
    .filter(Boolean)
    .filter((x) => isRelevantVehicleListing(x, query));

  if (minYear) listings = listings.filter((x) => !x.year || x.year >= Number(minYear));
  if (maxPrice) listings = listings.filter((x) => !x.priceEur || x.priceEur <= Number(maxPrice));
  if (maxKm) listings = listings.filter((x) => !x.mileageKm || x.mileageKm <= Number(maxKm));

  if (listings.length > 0 && typeof onStage1 === 'function') {
    const preRanked = scoreAndRankListings(listings, query);
    onStage1({ marketplace: 'usedcars.myavis.gr', stage: 1, enrichingDetails: true, tookMs: Date.now() - t0, count: listings.length, top3: preRanked.slice(0, 3), listings: preRanked });
  }
  // Auto-unlock full 17-char VIN & ΚΤΕΟ odometer via official Greek Government OpenCar API!
  const ocDeadline = t0 + 10200;
  await mapWithConcurrency(listings.filter((x) => x.licensePlate).slice(0, 6), 3, async (item) => {
    if (Date.now() > ocDeadline - 500) return;
    const gr = await lookupGreekOpenCarByPlate(item.licensePlate, { country: 'GR' }).catch(() => null);
    if (gr?.vin) {
      item.vin = gr.vin;
      item.decodedVin = await decodeVin(gr.vin, item.year, { fastLocal: true });
    }
    if (gr?.odometerKm && !item.mileageKm) item.mileageKm = gr.odometerKm;
  });

  const ranked = scoreAndRankListings(listings, query);
  return { marketplace: 'usedcars.myavis.gr', tookMs: Date.now() - t0, count: ranked.length, top3: ranked.slice(0, 3), listings: ranked };
}

/**
 * LUXEMBOURG — Luxauto.lu (71–293ms Zero-WAF Next.js SSR, 487 Golfs, 1 i8 — replaces slow legacy auto.lu!)
 */
export async function searchLuxAutoLu(query, { minYear = '', maxPrice = '', maxKm = '' } = {}) {
  const t0 = Date.now();
  const { makeSlug, baseModelSlug, modelSlug, mercedesBadge, bmwSeriesNum, vehicleType } = parseMakeModelQuery(query);
  if (vehicleType === 'motorcycle' || vehicleType === 'truck' || vehicleType === 'quad') {
    return { marketplace: 'luxauto.lu', tookMs: 0, count: 0, top3: [], listings: [] };
  }
  const luxMake = makeSlug === 'volkswagen' ? 'vw' : makeSlug;
  const luxMod = mercedesBadge ? `classe-${mercedesBadge.cls}` : bmwSeriesNum ? `serie-${bmwSeriesNum.series}` : baseModelSlug || modelSlug || '';
  const url = luxMod
    ? `https://www.luxauto.lu/fr/vente/voiture/${encodeURIComponent(luxMake)}/${encodeURIComponent(luxMod)}?page=1`
    : `https://www.luxauto.lu/fr/vente/voiture/${encodeURIComponent(luxMake)}?page=1`;
  const res = await fetchTextFast(url, { timeoutMs: 5500, retries: 0, priority: 'high', deadlineMs: t0 + 7000 });
  if (!res.ok || !res.text) return { marketplace: 'luxauto.lu', tookMs: Date.now() - t0, count: 0, top3: [], listings: [] };

  // Extract structured pairs from Next.js App Router SSR payload & DOM
  const raw = res.text.replace(/\\"/g, '"');
  const seen = new Map();
  for (const m of raw.matchAll(/href="(\/fr\/voiture\/([a-z0-9-]+-(\d{5,9})))"/gi)) {
    const rel = m[1];
    const id = m[3];
    if (!seen.has(id)) seen.set(id, { id, rel, title: '', priceEur: null, year: null, mileageKm: null, thumb: null });
    const entry = seen.get(id);
    const slice = raw.slice(m.index, Math.min(raw.length, m.index + 1600));
    if (!entry.title) {
      const altM = slice.match(/alt="([^"]{6,120}) - Photo/i);
      if (altM) entry.title = altM[1].trim();
    }
    if (!entry.priceEur) {
      const pM = slice.match(/"children":"(\d[\d\s\u00a0\u202f]{2,8})\s*€"/) || slice.match(/>(\d[\d\s\u00a0\u202f]{2,8})\s*€</);
      if (pM) entry.priceEur = parseDigits(pM[1]);
    }
    if (!entry.mileageKm) {
      const kM = slice.match(/(\d[\d\s\u00a0\u202f]{1,7})\s*km\b/i);
      if (kM) entry.mileageKm = parseDigits(kM[1]);
    }
    if (!entry.thumb) {
      const iM = slice.match(/src="(https:\/\/[^"]*luxauto[^"]+\.(?:jpg|jpeg|webp))"/i);
      if (iM) entry.thumb = iM[1];
    }
  }

  let listings = [...seen.values()]
    .map((e) => {
      if (!e.priceEur || e.priceEur < 400) return null;
      const fallbackTitle = e.rel.replace(/^\/fr\/voiture\//, '').replace(/-\d+$/, '').replace(/-/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
      const title = e.title || fallbackTitle;
      const year = parseYear(title) || parseYear(e.rel);
      const crashed = detectDamagedOrSalvage(title);
      return {
        marketplace: 'luxauto.lu',
        country: 'LU',
        id: `lu-lx-${e.id}`,
        title,
        variant: null,
        year,
        registration: year ? String(year) : null,
        priceEur: e.priceEur,
        priceFormatted: `€ ${e.priceEur.toLocaleString('en-US')}`,
        negotiable: false,
        mileageKm: e.mileageKm,
        mileageFormatted: e.mileageKm != null ? `${e.mileageKm.toLocaleString('en-US')} km` : null,
        sellerType: 'Dealer',
        sellerName: 'Luxembourg Seller (luxauto.lu)',
        location: 'Luxembourg',
        inspectedBadge: false,
        accidentFree: !crashed,
        crashed,
        damaged: crashed,
        thumbnail: e.thumb,
        url: `https://www.luxauto.lu${e.rel}`,
      };
    })
    .filter(Boolean)
    .filter((x) => isRelevantVehicleListing(x, query));

  if (minYear) listings = listings.filter((x) => !x.year || x.year >= Number(minYear));
  if (maxPrice) listings = listings.filter((x) => !x.priceEur || x.priceEur <= Number(maxPrice));
  if (maxKm) listings = listings.filter((x) => !x.mileageKm || x.mileageKm <= Number(maxKm));
  const ranked = scoreAndRankListings(listings, query);
  return { marketplace: 'luxauto.lu', tookMs: Date.now() - t0, count: ranked.length, top3: ranked.slice(0, 3), listings: ranked };
}

/**
 * LUXEMBOURG — MyCar.lu (401ms Zero-WAF SSR: 547 Golfs, 1 i8!)
 */
export async function searchMyCarLu(query, { minYear = '', maxPrice = '', maxKm = '' } = {}) {
  const t0 = Date.now();
  const { makeSlug, baseModelSlug, modelSlug, mercedesBadge, bmwSeriesNum, vehicleType } = parseMakeModelQuery(query);
  if (vehicleType === 'motorcycle' || vehicleType === 'truck' || vehicleType === 'quad') {
    return { marketplace: 'mycar.lu', tookMs: 0, count: 0, top3: [], listings: [] };
  }
  const mcMake = makeSlug === 'vw' ? 'volkswagen' : makeSlug;
  const mcMod = mercedesBadge ? `classe-${mercedesBadge.cls}` : bmwSeriesNum ? `serie-${bmwSeriesNum.series}` : baseModelSlug || modelSlug || '';
  const url = mcMod
    ? `https://www.mycar.lu/fr/voitures/${encodeURIComponent(mcMake)}/${encodeURIComponent(mcMod)}?page=1`
    : `https://www.mycar.lu/fr/voitures/${encodeURIComponent(mcMake)}?page=1`;
  const res = await fetchTextFast(url, { timeoutMs: 5500, retries: 0, priority: 'high', deadlineMs: t0 + 7000 });
  if (!res.ok || !res.text) return { marketplace: 'mycar.lu', tookMs: Date.now() - t0, count: 0, top3: [], listings: [] };

  const html = res.text;
  const byId = new Map();
  for (const m of html.matchAll(/'item_name'\s*:\s*"([^"]+)"[\s\S]{0,120}?'item_id'\s*:\s*"(\d+)"[\s\S]{0,120}?'price'\s*:\s*'([\d.]+)'/gi)) {
    const id = m[2];
    const priceEur = Math.round(Number(m[3] || 0)) || null;
    if (priceEur && priceEur >= 400 && !byId.has(id)) {
      byId.set(id, { id, title: m[1].replace(/\b\w/g, (c) => c.toUpperCase()).trim(), priceEur });
    }
  }
  let listings = [...byId.values()]
    .map((e) => {
      const linkM = html.match(new RegExp(`href="(\\/fr\\/[a-z0-9-]+_id${e.id})"`, 'i')) || html.match(new RegExp(`(\\/fr\\/[a-z0-9-]+_id${e.id})`, 'i'));
      const pos = linkM ? html.indexOf(linkM[0]) : -1;
      const slice = pos > 0 ? html.slice(pos, Math.min(html.length, pos + 2400)) : '';
      const txt = slice.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
      const imgM = slice.match(/(https:\/\/static\.mycar\.lu\/ad\/[^"'\s)]+\.(?:jpg|jpeg|webp))/i);
      const kmM = txt.match(/(\d[\d\s.]{1,7})\s*km\b/i);
      const yrM = txt.match(/\b(\d{2}\/(?:19|20)\d{2}|(?:19|20)\d{2})\b/);
      const year = yrM ? parseYear(yrM[1]) : parseYear(e.title);
      const crashed = detectDamagedOrSalvage(e.title);
      return {
        marketplace: 'mycar.lu',
        country: 'LU',
        id: `lu-mc-${e.id}`,
        title: e.title,
        variant: null,
        year,
        registration: yrM ? yrM[1] : year ? String(year) : null,
        priceEur: e.priceEur,
        priceFormatted: `€ ${e.priceEur.toLocaleString('en-US')}`,
        negotiable: false,
        mileageKm: kmM ? parseDigits(kmM[1]) : null,
        mileageFormatted: kmM ? `${parseDigits(kmM[1]).toLocaleString('en-US')} km` : null,
        sellerType: 'Dealer',
        sellerName: 'Luxembourg Dealer (mycar.lu)',
        location: 'Luxembourg',
        inspectedBadge: false,
        accidentFree: !crashed,
        crashed,
        damaged: crashed,
        thumbnail: imgM ? imgM[1] : null,
        url: linkM ? `https://www.mycar.lu${linkM[1]}` : `https://www.mycar.lu/fr/voitures/${mcMake}/${mcMod}`,
      };
    })
    .filter((x) => isRelevantVehicleListing(x, query));

  if (minYear) listings = listings.filter((x) => !x.year || x.year >= Number(minYear));
  if (maxPrice) listings = listings.filter((x) => !x.priceEur || x.priceEur <= Number(maxPrice));
  if (maxKm) listings = listings.filter((x) => !x.mileageKm || x.mileageKm <= Number(maxKm));
  const ranked = scoreAndRankListings(listings, query);
  return { marketplace: 'mycar.lu', tookMs: Date.now() - t0, count: ranked.length, top3: ranked.slice(0, 3), listings: ranked };
}

/**
 * IRELAND (RHD) — Shared Zero-WAF Irish Dealer JSON API (`joeduffy.ie` & `kearys.ie` — 100% Irish Reg Plates!)
 */
async function searchIrishDealerApi({ marketplace, host, dealerLabel, query, minYear = '', maxPrice = '', maxKm = '' }) {
  const t0 = Date.now();
  const { makeSlug, baseModelSlug, vehicleType } = parseMakeModelQuery(query);
  if (vehicleType === 'motorcycle' || vehicleType === 'truck' || vehicleType === 'quad') {
    return { marketplace, tookMs: 0, count: 0, top3: [], listings: [] };
  }
  const capMake = (s) => {
    const map = { vw: 'Volkswagen', volkswagen: 'Volkswagen', bmw: 'BMW', 'mercedes-benz': 'Mercedes-Benz', mini: 'MINI', mg: 'MG', byd: 'BYD', seat: 'SEAT', 'land-rover': 'Land Rover', 'alfa-romeo': 'Alfa Romeo' };
    return map[s] || s.split('-').map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
  };
  const sp = new URLSearchParams({ make: capMake(makeSlug), page: '1' });
  if (baseModelSlug) sp.set('model', baseModelSlug.charAt(0).toUpperCase() + baseModelSlug.slice(1));
  const res = await fetchJsonFast(`https://${host}/api/vehicle-search?${sp.toString()}`, {
    timeoutMs: 5500,
    retries: 0,
    priority: 'high',
    deadlineMs: t0 + 7000,
  });
  const rows = Array.isArray(res.json?.results) ? res.json.results : [];
  if (rows.length === 0) return { marketplace, tookMs: Date.now() - t0, count: 0, top3: [], listings: [] };

  let listings = rows
    .map((x) => {
      const priceEur = Math.round(Number(x.sale_price || x.price || 0)) || null;
      if (!priceEur || priceEur < 400) return null;
      const title = `${x.make || ''} ${x.model || ''} ${x.derivative || ''}`.replace(/\s+/g, ' ').trim();
      const year = parseYear(x.model_year || x.registration_date);
      const kmVal = Number(x.odometer_searchable_km ?? x.odometer_value ?? NaN);
      const mileageKm = Number.isFinite(kmVal) && kmVal >= 0 ? Math.round(kmVal) : null;
      const regPlate = x.registration_number ? String(x.registration_number).trim().toUpperCase() : null;
      const crashed = detectDamagedOrSalvage(title);
      return {
        marketplace,
        country: 'IE',
        id: `ie-${marketplace.split('.')[0]}-${x.id}`,
        title,
        variant: x.derivative || null,
        year,
        registration: x.registration_date ? String(x.registration_date).slice(0, 7).replace(/^(\d{4})-(\d{2})$/, '$2/$1') : (year ? String(year) : null),
        priceEur,
        priceFormatted: `€ ${priceEur.toLocaleString('en-US')}`,
        negotiable: false,
        mileageKm,
        mileageFormatted: mileageKm != null ? `${mileageKm.toLocaleString('en-US')} km` : null,
        cc: Number(x.engine_size || 0) || null,
        co2: Number(x.co2 || 0) > 0 && Number(x.co2) <= 600 ? Math.round(Number(x.co2)) : null,
        fuelType: x.fuel_type || null,
        gearbox: x.transmission_type || null,
        licensePlate: regPlate,
        sellerType: 'Dealer',
        sellerName: x.location?.friendly_name || dealerLabel,
        location: [x.location?.town, x.location?.county, 'Ireland'].filter(Boolean).join(', ') || 'Ireland',
        inspectedBadge: Boolean(regPlate),
        accidentFree: !crashed,
        crashed,
        damaged: crashed,
        thumbnail: x.default_image && /^https?:\/\//i.test(x.default_image) ? x.default_image : null,
        url: x.slug ? `https://${host}/used-cars/${x.slug}` : `https://${host}/used-cars`,
      };
    })
    .filter(Boolean)
    .filter((x) => isRelevantVehicleListing(x, query));

  if (minYear) listings = listings.filter((x) => !x.year || x.year >= Number(minYear));
  if (maxPrice) listings = listings.filter((x) => !x.priceEur || x.priceEur <= Number(maxPrice));
  if (maxKm) listings = listings.filter((x) => !x.mileageKm || x.mileageKm <= Number(maxKm));
  const ranked = scoreAndRankListings(listings, query);
  return { marketplace, tookMs: Date.now() - t0, count: ranked.length, top3: ranked.slice(0, 3), listings: ranked };
}

export const searchJoeDuffyIe = (query, opts = {}) => searchIrishDealerApi({ marketplace: 'joeduffy.ie', host: 'www.joeduffy.ie', dealerLabel: 'Joe Duffy Group Ireland', query, ...opts });
export const searchKearysIe = (query, opts = {}) => searchIrishDealerApi({ marketplace: 'kearys.ie', host: 'www.kearys.ie', dealerLabel: 'Kearys Motor Group Ireland', query, ...opts });

/**
 * IRELAND (RHD) — BeepBeep.ie (SIMI Official All-Ireland Dealer Stock JSON API — 80–122ms!)
 */
export async function searchBeepBeepIe(query, { minYear = '', maxPrice = '', maxKm = '' } = {}) {
  const t0 = Date.now();
  const { makeSlug, baseModelSlug, vehicleType } = parseMakeModelQuery(query);
  if (vehicleType === 'motorcycle' || vehicleType === 'truck' || vehicleType === 'quad') {
    return { marketplace: 'beepbeep.ie', tookMs: 0, count: 0, top3: [], listings: [] };
  }
  const map = { vw: 'Volkswagen', volkswagen: 'Volkswagen', bmw: 'BMW', 'mercedes-benz': 'Mercedes-Benz', mini: 'MINI', mg: 'MG', byd: 'BYD', seat: 'SEAT' };
  const ieMake = map[makeSlug] || makeSlug.split('-').map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
  const sp = new URLSearchParams({ makes: ieMake, page: '1' });
  if (baseModelSlug) sp.set('models', baseModelSlug.charAt(0).toUpperCase() + baseModelSlug.slice(1));
  const res = await fetchJsonFast(`https://www.beepbeep.ie/vehicle-stock?${sp.toString()}`, {
    timeoutMs: 5500,
    retries: 0,
    priority: 'high',
    deadlineMs: t0 + 7000,
  });
  const rows = Array.isArray(res.json?.data) ? res.json.data : [];
  if (rows.length === 0) return { marketplace: 'beepbeep.ie', tookMs: Date.now() - t0, count: 0, top3: [], listings: [] };

  let listings = rows
    .map((x) => {
      const priceEur = Math.round(Number(x.price || 0)) || null;
      if (!priceEur || priceEur < 400) return null;
      const title = `${x.make || ''} ${x.model || ''} ${x.trim || ''}`.replace(/\s+/g, ' ').trim();
      const year = parseYear(x.year);
      const kmVal = Number(x.mileage ?? NaN);
      const mileageKm = Number.isFinite(kmVal) && kmVal >= 0 ? Math.round(kmVal) : null;
      const crashed = detectDamagedOrSalvage(title);
      return {
        marketplace: 'beepbeep.ie',
        country: 'IE',
        id: `ie-bb-${x.id}`,
        title,
        variant: x.trim?.trim() || null,
        year,
        registration: year ? String(year) : null,
        priceEur,
        priceFormatted: `€ ${priceEur.toLocaleString('en-US')}`,
        negotiable: false,
        mileageKm,
        mileageFormatted: mileageKm != null ? `${mileageKm.toLocaleString('en-US')} km` : null,
        cc: Number(x.engine_size || 0) || null,
        fuelType: x.fuel_type || null,
        gearbox: x.transmission || null,
        sellerType: 'Dealer',
        sellerName: x.seller?.name || 'SIMI Approved Dealer (Ireland)',
        location: x.seller?.county || 'Ireland',
        inspectedBadge: true,
        accidentFree: !crashed,
        crashed,
        damaged: crashed,
        thumbnail: x.images?.[0]?.feed_url || null,
        url: `https://www.beepbeep.ie/used-cars/detail/${x.id}`,
      };
    })
    .filter(Boolean)
    .filter((x) => isRelevantVehicleListing(x, query));

  if (minYear) listings = listings.filter((x) => !x.year || x.year >= Number(minYear));
  if (maxPrice) listings = listings.filter((x) => !x.priceEur || x.priceEur <= Number(maxPrice));
  if (maxKm) listings = listings.filter((x) => !x.mileageKm || x.mileageKm <= Number(maxKm));
  const ranked = scoreAndRankListings(listings, query);
  return { marketplace: 'beepbeep.ie', tookMs: Date.now() - t0, count: ranked.length, top3: ranked.slice(0, 3), listings: ranked };
}

/**
 * MALTA (RHD) — MaltaPark.com (`c=181` Cars For Sale — 109–272ms Zero-WAF SSR, 249 Golfs + 1 i8!)
 */
export async function searchMaltaParkMt(query, { minYear = '', maxPrice = '', maxKm = '' } = {}) {
  const t0 = Date.now();
  const { rawWithoutBodyStyle, vehicleType } = parseMakeModelQuery(query);
  if (vehicleType === 'truck' || vehicleType === 'quad') {
    return { marketplace: 'maltapark.com', tookMs: 0, count: 0, top3: [], listings: [] };
  }
  const cleanQ = String(rawWithoutBodyStyle || query || '').trim();
  const res = await fetchTextFast(`https://www.maltapark.com/search?c=181&csrch=1&search=${encodeURIComponent(cleanQ)}`, {
    timeoutMs: 5500,
    retries: 0,
    priority: 'high',
    deadlineMs: t0 + 7000,
  });
  if (!res.ok || !res.text) return { marketplace: 'maltapark.com', tookMs: Date.now() - t0, count: 0, top3: [], listings: [] };

  const html = res.text;
  const headerMatches = [...html.matchAll(/<a[^>]+class="header"[^>]+href="(\/item\/details\/(\d+))"[^>]*>([\s\S]*?)<\/a>/gi)];
  // First 4 `.header` entries on MaltaPark are cross-make featured promos — organic search starts at index 4
  const organic = headerMatches.length > 4 ? headerMatches.slice(4) : headerMatches;
  let listings = organic
    .slice(0, 36)
    .map((m) => {
      const rel = m[1];
      const id = m[2];
      const title = m[3].replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/\s+/g, ' ').trim();
      const pre = html.slice(Math.max(0, m.index - 450), m.index);
      const post = html.slice(m.index, Math.min(html.length, m.index + 650));
      const priceM = post.match(/€\s*([\d,]{3,8})/);
      const priceEur = priceM ? parseDigits(priceM[1]) : null;
      if (!priceEur || priceEur < 400) return null;
      const imgM = pre.match(/<img[^>]+(?:data-src|src)="(https?:\/\/[^"]+\.(?:jpg|jpeg|webp|png))"/i);
      const kmM = `${title} ${post}`.match(/(\d{1,3}(?:,\d{3})+|\d{2,3}k)\s*(?:km|kms)/i);
      const mileageKm = kmM ? (/k$/i.test(kmM[1]) ? parseDigits(kmM[1]) * 1000 : parseDigits(kmM[1])) : null;
      const year = parseYear(title);
      const crashed = detectDamagedOrSalvage(title);
      return {
        marketplace: 'maltapark.com',
        country: 'MT',
        id: `mt-mp-${id}`,
        title,
        variant: null,
        year,
        registration: year ? String(year) : null,
        priceEur,
        priceFormatted: `€ ${priceEur.toLocaleString('en-US')}`,
        negotiable: false,
        mileageKm,
        mileageFormatted: mileageKm != null ? `${mileageKm.toLocaleString('en-US')} km` : null,
        sellerType: 'Private',
        sellerName: 'Malta Seller (maltapark.com)',
        location: 'Malta',
        inspectedBadge: false,
        accidentFree: !crashed,
        crashed,
        damaged: crashed,
        thumbnail: imgM ? imgM[1] : null,
        url: `https://www.maltapark.com${rel}`,
      };
    })
    .filter(Boolean)
    .filter((x) => isRelevantVehicleListing(x, query));

  if (minYear) listings = listings.filter((x) => !x.year || x.year >= Number(minYear));
  if (maxPrice) listings = listings.filter((x) => !x.priceEur || x.priceEur <= Number(maxPrice));
  if (maxKm) listings = listings.filter((x) => !x.mileageKm || x.mileageKm <= Number(maxKm));
  const ranked = scoreAndRankListings(listings, query);
  return { marketplace: 'maltapark.com', tookMs: Date.now() - t0, count: ranked.length, top3: ranked.slice(0, 3), listings: ranked };
}

/**
 * SPAIN — Wallapop Cars (`api.wallapop.com/api/v3/search` — 137ms Zero-WAF Structured JSON, 40/page!)
 */
export async function searchWallapopEs(query, { minYear = '', maxPrice = '', maxKm = '' } = {}) {
  const t0 = Date.now();
  const { rawWithoutBodyStyle, vehicleType } = parseMakeModelQuery(query);
  if (vehicleType === 'truck' || vehicleType === 'quad') {
    return { marketplace: 'wallapop.com', tookMs: 0, count: 0, top3: [], listings: [] };
  }
  const cleanQ = String(rawWithoutBodyStyle || query || '').replace(/\bvw\b/gi, 'volkswagen').trim();
  const catId = vehicleType === 'motorcycle' ? '14000' : '100';
  const url = `https://api.wallapop.com/api/v3/search?keywords=${encodeURIComponent(cleanQ)}&category_id=${catId}&source=search_box&latitude=40.4168&longitude=-3.7038`;
  const res = isResidentialProxyEnabled()
    ? await proxyFetchViaBrowser(url, {
        method: 'GET',
        headers: { 'X-DeviceOS': '0', Accept: 'application/json' },
        timeoutMs: 8000,
        parseJson: true,
      })
    : await fetchJsonFast(url, {
        timeoutMs: 5500,
        retries: 0,
        priority: 'high',
        deadlineMs: t0 + 7000,
        headers: { 'X-DeviceOS': '0', Accept: 'application/json' },
      });
  const items = res.json?.data?.section?.payload?.items || [];
  if (items.length === 0) return { marketplace: 'wallapop.com', tookMs: Date.now() - t0, count: 0, top3: [], listings: [] };

  let listings = items
    .map((x) => {
      const priceEur = Math.round(Number(x.price?.amount || 0)) || null;
      if (!priceEur || priceEur < 500) return null;
      const ta = x.type_attributes || {};
      const title = String(x.title || `${ta.brand || ''} ${ta.model || ''} ${ta.version || ''}`).replace(/\s+/g, ' ').trim();
      const desc = String(x.description || '');
      const year = parseYear(ta.year || title);
      const mileageKm = Number.isFinite(Number(ta.km)) && Number(ta.km) >= 0 ? Math.round(Number(ta.km)) : null;
      const descVins = extractVinsFromText(desc);
      const plateM = desc.match(/\bmatr[íi]cula\s*[:#-]*\s*(\d{4}\s?[B-DF-HJ-NP-TV-Z]{3})\b/i);
      const crashed = detectDamagedOrSalvage(`${title} ${desc}`);
      return {
        marketplace: 'wallapop.com',
        country: 'ES',
        id: `es-wp-${x.id}`,
        title,
        variant: ta.version || null,
        year,
        registration: year ? String(year) : null,
        priceEur,
        priceFormatted: `€ ${priceEur.toLocaleString('en-US')}`,
        negotiable: false,
        mileageKm,
        mileageFormatted: mileageKm != null ? `${mileageKm.toLocaleString('en-US')} km` : null,
        powerHp: Number(ta.horsepower || 0) || null,
        fuelType: ta.engine || null,
        gearbox: ta.gearbox || null,
        vin: descVins[0] || null,
        licensePlate: plateM ? plateM[1].replace(/\s+/g, '').toUpperCase() : null,
        sellerType: 'Private',
        sellerName: 'Spanish Seller (wallapop.com)',
        location: [x.location?.city, x.location?.region2, 'ES'].filter(Boolean).join(', ') || 'Spain',
        inspectedBadge: Boolean(descVins[0]),
        accidentFree: !crashed,
        crashed,
        damaged: crashed,
        thumbnail: x.images?.[0]?.urls?.medium || x.images?.[0]?.urls?.small || null,
        url: x.web_slug ? `https://es.wallapop.com/item/${x.web_slug}` : 'https://es.wallapop.com',
      };
    })
    .filter(Boolean)
    .filter((x) => isRelevantVehicleListing(x, query));

  if (minYear) listings = listings.filter((x) => !x.year || x.year >= Number(minYear));
  if (maxPrice) listings = listings.filter((x) => !x.priceEur || x.priceEur <= Number(maxPrice));
  if (maxKm) listings = listings.filter((x) => !x.mileageKm || x.mileageKm <= Number(maxKm));
  const ranked = scoreAndRankListings(listings, query);
  return { marketplace: 'wallapop.com', tookMs: Date.now() - t0, count: ranked.length, top3: ranked.slice(0, 3), listings: ranked };
}

/**
 * BELGIUM — Vroom.be (Zero-WAF Belgian Classifieds: 300 Golfs, 10 i8s + Car-Pass & Detail VINs!)
 */
export async function searchVroomBe(query, { minYear = '', maxPrice = '', maxKm = '', onStage1 = null } = {}) {
  const t0 = Date.now();
  const { makeSlug, baseModelSlug, modelSlug, mercedesBadge, bmwSeriesNum, vehicleType } = parseMakeModelQuery(query);
  if (vehicleType === 'motorcycle' || vehicleType === 'truck' || vehicleType === 'quad') {
    return { marketplace: 'vroom.be', tookMs: 0, count: 0, top3: [], listings: [] };
  }
  const vrMake = makeSlug === 'vw' ? 'volkswagen' : makeSlug;
  const vrMod = mercedesBadge ? `classe-${mercedesBadge.cls}` : bmwSeriesNum ? `serie-${bmwSeriesNum.series}` : baseModelSlug || modelSlug || '';
  const url = vrMod
    ? `https://www.vroom.be/fr/offres/${encodeURIComponent(vrMake)}/${encodeURIComponent(vrMod)}`
    : `https://www.vroom.be/fr/offres/${encodeURIComponent(vrMake)}`;
  const res = await fetchTextFast(url, { timeoutMs: 5500, retries: 0, priority: 'high', deadlineMs: t0 + 7500 });
  if (!res.ok || !res.text) return { marketplace: 'vroom.be', tookMs: Date.now() - t0, count: 0, top3: [], listings: [] };

  const articles = res.text.match(/<article\b[\s\S]*?<\/article>/gi) || [];
  let listings = articles
    .slice(0, 24)
    .map((art, idx) => {
      const hrefM = art.match(/href="(\/fr\/voitures-occasion\/[^"]+)"/i);
      if (!hrefM) return null;
      const adUrl = `https://www.vroom.be${hrefM[1]}`;
      const h3M = art.match(/<h3[^>]*>([\s\S]*?)<\/h3>/i);
      const pM = art.match(/<p[^>]*>([\s\S]*?)<\/p>/i);
      const txt = art.replace(/<svg[\s\S]*?<\/svg>/gi, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
      const titleMain = h3M ? h3M[1].replace(/<[^>]+>/g, '').trim() : '';
      const sub = pM ? pM[1].replace(/<[^>]+>/g, '').trim() : '';
      const title = `${titleMain} ${sub}`.replace(/\s+/g, ' ').trim() || 'Vehicle';
      const priceM = txt.match(/(\d[\d\s\u00a0\u202f]{2,8})\s*€/);
      const priceEur = priceM ? parseDigits(priceM[1]) : null;
      if (!priceEur || priceEur < 400) return null;
      const kmM = txt.match(/(\d[\d\s\u00a0\u202f]{1,7})\s*km\b/i);
      const year = parseYear(txt);
      const imgM = art.match(/<img[^>]+src="(https?:\/\/[^"]+)"/i);
      const crashed = detectDamagedOrSalvage(title);
      return {
        marketplace: 'vroom.be',
        country: 'BE',
        id: `be-vr-${hrefM[1].match(/-(\d{6,})$/)?.[1] || idx + 1}`,
        title,
        variant: sub || null,
        year,
        registration: year ? String(year) : null,
        priceEur,
        priceFormatted: `€ ${priceEur.toLocaleString('en-US')}`,
        negotiable: false,
        mileageKm: kmM ? parseDigits(kmM[1]) : null,
        mileageFormatted: kmM ? `${parseDigits(kmM[1]).toLocaleString('en-US')} km` : null,
        sellerType: 'Dealer',
        sellerName: 'Belgian Seller (vroom.be)',
        location: 'Belgium',
        inspectedBadge: false,
        accidentFree: !crashed,
        crashed,
        damaged: crashed,
        thumbnail: imgM ? imgM[1] : null,
        url: adUrl,
      };
    })
    .filter(Boolean)
    .filter((x) => isRelevantVehicleListing(x, query));

  if (minYear) listings = listings.filter((x) => !x.year || x.year >= Number(minYear));
  if (maxPrice) listings = listings.filter((x) => !x.priceEur || x.priceEur <= Number(maxPrice));
  if (maxKm) listings = listings.filter((x) => !x.mileageKm || x.mileageKm <= Number(maxKm));

  if (listings.length > 0 && typeof onStage1 === 'function') {
    const preRanked = scoreAndRankListings(listings, query);
    onStage1({ marketplace: 'vroom.be', stage: 1, enrichingDetails: true, tookMs: Date.now() - t0, count: listings.length, top3: preRanked.slice(0, 3), listings: preRanked });
  }
  await enrichPortalListingsWithDetails(null, listings, 8, { concurrency: 4, timeoutMs: 3200, deadlineMs: t0 + 10400, priority: 'medium' });
  const ranked = scoreAndRankListings(listings, query);
  return { marketplace: 'vroom.be', tookMs: Date.now() - t0, count: ranked.length, top3: ranked.slice(0, 3), listings: ranked };
}

/**
 * CROATIA — Index.hr Oglasi (125–354ms Zero-WAF Croatia #1 Open Classifieds: 250+ Golfs!)
 */
export async function searchIndexHr(query, { minYear = '', maxPrice = '', maxKm = '' } = {}) {
  const t0 = Date.now();
  const { rawWithoutBodyStyle, vehicleType } = parseMakeModelQuery(query);
  if (vehicleType === 'motorcycle' || vehicleType === 'truck' || vehicleType === 'quad') {
    return { marketplace: 'index.hr', tookMs: 0, count: 0, top3: [], listings: [] };
  }
  const cleanQ = String(rawWithoutBodyStyle || query || '').trim();
  const sq = JSON.stringify({ category: 'osobni-automobili', module: 'oglasi', text: cleanQ, page: 1 });
  const res = await fetchTextFast(`https://www.index.hr/oglasi/auto-moto/osobni-automobili/pretraga?searchQuery=${encodeURIComponent(sq)}`, {
    timeoutMs: 5500,
    retries: 0,
    priority: 'high',
    deadlineMs: t0 + 7000,
  });
  if (!res.ok || !res.text) return { marketplace: 'index.hr', tookMs: Date.now() - t0, count: 0, top3: [], listings: [] };

  const matches = [...res.text.matchAll(/<a[^>]+href="(\/oglasi\/auto-moto\/osobni-automobili\/oglas\/([^"]+))"[^>]*>([\s\S]*?)<\/a>/gi)];
  const seen = new Set();
  let listings = matches
    .slice(0, 32)
    .map((m, idx) => {
      const rel = m[1];
      const id = rel.match(/\/(\d+)\/?$/)?.[1] || String(idx + 1);
      if (seen.has(id)) return null;
      seen.add(id);
      const inner = m[3];
      const txt = inner.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
      const priceM = txt.match(/(\d[\d.]{2,8})\s*€/);
      const priceEur = priceM ? parseDigits(priceM[1]) : null;
      if (!priceEur || priceEur < 400) return null;
      const slugTitle = m[2].replace(/\/\d+$/, '').replace(/-/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()).trim();
      const hM = inner.match(/<h[234][^>]*>([\s\S]*?)<\/h[234]>/i);
      const title = (hM ? hM[1].replace(/<[^>]+>/g, '').trim() : slugTitle) || slugTitle;
      const yrM = txt.match(/\b((?:19|20)\d{2})\.\s*GOD\b/i);
      const kmM = txt.match(/(\d[\d.]{1,7})\s*KM\b/i);
      const kwM = txt.match(/(\d{2,3})\s*KW\b/i);
      const imgM = inner.match(/<img[^>]+src="([^"]+)"/i);
      const crashed = detectDamagedOrSalvage(`${title} ${txt}`);
      return {
        marketplace: 'index.hr',
        country: 'HR',
        id: `hr-ix-${id}`,
        title,
        variant: null,
        year: yrM ? Number(yrM[1]) : parseYear(title),
        registration: yrM ? yrM[1] : null,
        priceEur,
        priceFormatted: `€ ${priceEur.toLocaleString('en-US')}`,
        negotiable: false,
        mileageKm: kmM ? parseDigits(kmM[1]) : null,
        mileageFormatted: kmM ? `${parseDigits(kmM[1]).toLocaleString('en-US')} km` : null,
        powerHp: kwM ? Math.round(Number(kwM[1]) * 1.35962) : null,
        sellerType: /poslovni/i.test(txt) ? 'Dealer' : 'Private',
        sellerName: /poslovni/i.test(txt) ? 'Croatian Dealer (index.hr)' : 'Private Seller (index.hr)',
        location: 'Croatia',
        inspectedBadge: false,
        accidentFree: !crashed,
        crashed,
        damaged: crashed,
        thumbnail: imgM ? (imgM[1].startsWith('http') ? imgM[1] : `https://www.index.hr${imgM[1]}`) : null,
        url: `https://www.index.hr${rel}`,
      };
    })
    .filter(Boolean)
    .filter((x) => isRelevantVehicleListing(x, query));

  if (minYear) listings = listings.filter((x) => !x.year || x.year >= Number(minYear));
  if (maxPrice) listings = listings.filter((x) => !x.priceEur || x.priceEur <= Number(maxPrice));
  if (maxKm) listings = listings.filter((x) => !x.mileageKm || x.mileageKm <= Number(maxKm));
  const ranked = scoreAndRankListings(listings, query);
  return { marketplace: 'index.hr', tookMs: Date.now() - t0, count: ranked.length, top3: ranked.slice(0, 3), listings: ranked };
}

/**
 * Properly decodes Next.js App Router `self.__next_f.push([1,"..."])` string chunks via JSON.parse
 * so embedded quotes / backslashes inside vehicle titles never corrupt JSON extraction.
 */
function decodeNextFlightPayload(html) {
  if (!html) return '';
  const chunks = [];
  for (const m of html.matchAll(/self\.__next_f\.push\(\[1,"([\s\S]*?)"\]\)/g)) {
    try {
      chunks.push(JSON.parse(`"${m[1]}"`));
    } catch {}
  }
  return chunks.length > 0 ? chunks.join('') : html.replace(/\\"/g, '"');
}

/**
 * Balanced JSON array extractor for Next.js App Router `__next_f` decoded payloads.
 */
function extractBalancedJsonArrayAt(text, openBracketIdx) {
  if (openBracketIdx < 0 || text[openBracketIdx] !== '[') return [];
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = openBracketIdx; i < text.length; i++) {
    const ch = text[i];
    if (esc) { esc = false; continue; }
    if (ch === '\\') { esc = true; continue; }
    if (ch === '"') { inStr = !inStr; continue; }
    if (inStr) continue;
    if (ch === '[') depth++;
    else if (ch === ']') {
      depth--;
      if (depth === 0) {
        try { return JSON.parse(text.slice(openBracketIdx, i + 1)); } catch { return []; }
      }
    }
  }
  return [];
}

/**
 * DAT AUTOHUS (`autohus.de` — Germany's #1 Independent Used Car Supermarket, 100% Real German VINs + VAT Deductible!)
 */
export async function searchAutohusDe(query, { minYear = '', maxPrice = '', maxKm = '' } = {}) {
  const t0 = Date.now();
  const { vehicleType } = parseMakeModelQuery(query);
  if (vehicleType === 'motorcycle' || vehicleType === 'truck' || vehicleType === 'quad') {
    return { marketplace: 'autohus.de', tookMs: 0, count: 0, top3: [], listings: [] };
  }
  const res = await fetchTextFast('https://www.autohus.de/api/public/vehicles?limit=200', {
    timeoutMs: 5200,
    retries: 0,
    priority: 'high',
    deadlineMs: t0 + 9500,
    headers: {
      Accept: 'application/json',
      Referer: 'https://www.autohus.de/autosuche/',
      Origin: 'https://www.autohus.de',
    },
  });
  if (!res.ok || !res.text) {
    return { marketplace: 'autohus.de', tookMs: Date.now() - t0, count: 0, top3: [], listings: [] };
  }
  let vehicles = [];
  try { vehicles = JSON.parse(res.text)?.vehicles || []; } catch { vehicles = []; }

  let listings = vehicles
    .filter((v) => v && !v.platzhalter && Number(v.preis || v.preis_vk || 0) >= 500)
    .map((v) => {
      const priceEur = Math.round(Number(v.preis || v.preis_vk || 0));
      const vin = cleanVin(v.vin);
      const km = parseDigits(v.km);
      const ez = String(v.erstzulassung || '');
      const ezM = ez.match(/^(\d{2})\.(\d{2})\.(\d{4})$/);
      const year = ezM ? Number(ezM[3]) : parseYear(ez);
      const reg = ezM ? `${ezM[2]}/${ezM[3]}` : (year ? String(year) : null);
      const firstRegFull = ezM ? `${ezM[3]}-${ezM[2]}-${ezM[1]}` : null;
      const kw = Number(v.leistung_kw || 0);
      const ps = Number(v.leistung_ps || 0);
      const powerHp = ps > 0 ? Math.round(ps) : kw > 0 ? Math.round(kw * 1.35962) : null;
      const title = [v.hersteller, v.modell, v.variante].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
      const crashed = detectDamagedOrSalvage(title);
      const vatDeductible = /ausweisbar/i.test(String(v.besteuerung || ''));
      const stockId = v.preisschild || v.vin;
      return {
        marketplace: 'autohus.de',
        country: 'DE',
        id: `de-ah-${stockId}`,
        title,
        variant: v.variante || null,
        bodyType: v.aufbau || null,
        year,
        registration: reg,
        ...(firstRegFull ? { registrationFullDate: firstRegFull } : {}),
        priceEur,
        priceFormatted: `€ ${priceEur.toLocaleString('en-US')}`,
        negotiable: false,
        mileageKm: km || null,
        mileageFormatted: km ? `${km.toLocaleString('en-US')} km` : null,
        powerHp,
        fuelType: v.kraftstoff || null,
        gearbox: v.getriebe || null,
        sellerType: 'Dealer',
        sellerName: 'DAT Autohus DE',
        location: v.standort && v.standort !== 'Zulauf' ? `${v.standort}, Germany` : 'Germany',
        firstListedDate: v.eingetroffen || null,
        daysOnMarket: computeDaysOnMarket(v.eingetroffen),
        vin,
        vatDeductible,
        inspectedBadge: Boolean(vin),
        accidentFree: !crashed,
        crashed,
        damaged: crashed,
        thumbnail: v.photo_url || v.photo_urls?.[0] || null,
        url: `https://www.autohus.de/autosuche/${encodeURIComponent(String(stockId))}`,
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

  const ranked = scoreAndRankListings(listings, query);
  return { marketplace: 'autohus.de', tookMs: Date.now() - t0, count: ranked.length, top3: ranked.slice(0, 3), listings: ranked };
}

/**
 * RIDDERMARK BIL (`riddermarkbil.se` — Sweden's #1 Used Car Supermarket, 100% Structured VINs + SE Plates + Page 1-2!)
 */
export async function searchRiddermarkBilSe(query, { minYear = '', maxPrice = '', maxKm = '' } = {}) {
  const t0 = Date.now();
  const { makeSlug, rawWithoutBodyStyle, vehicleType } = parseMakeModelQuery(query);
  if (vehicleType === 'motorcycle' || vehicleType === 'truck' || vehicleType === 'quad') {
    return { marketplace: 'riddermarkbil.se', tookMs: 0, count: 0, top3: [], listings: [] };
  }
  const cleanQ = rawWithoutBodyStyle
    .replace(/\bvw\b/gi, 'volkswagen')
    .replace(/\bmb\b/gi, 'mercedes')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleanQ) return { marketplace: 'riddermarkbil.se', tookMs: 0, count: 0, top3: [], listings: [] };

  const parseCars = (txt) => {
    const m = txt.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
    if (!m) return [];
    try { return JSON.parse(m[1])?.props?.pageProps?.carsJson || []; } catch { return []; }
  };
  const stage1Deadline = t0 + 10200;
  const baseUrl = `https://www.riddermarkbil.se/kopa-bil/?search=${encodeURIComponent(cleanQ)}`;
  const r1 = await fetchTextFast(`${baseUrl}&page=1`, { timeoutMs: 5800, retries: 0, priority: 'high', deadlineMs: stage1Deadline });
  let cars = r1.ok && r1.text ? parseCars(r1.text) : [];
  if (cars.length >= 30 && Date.now() < stage1Deadline - 1800) {
    const r2 = await fetchTextFast(`${baseUrl}&page=2`, { timeoutMs: 4800, retries: 0, priority: 'page2', deadlineMs: stage1Deadline });
    if (r2.ok && r2.text) {
      const seen = new Set(cars.map((c) => String(c?.id || c?.vinNumber || '')));
      for (const c of parseCars(r2.text)) {
        const key = String(c?.id || c?.vinNumber || '');
        if (key && !seen.has(key)) { seen.add(key); cars.push(c); }
      }
    }
  }
  if (cars.length === 0) return { marketplace: 'riddermarkbil.se', tookMs: Date.now() - t0, count: 0, top3: [], listings: [] };

  const sekRate = getFxRate('SEK');
  let listings = cars
    .filter((c) => c && !c.isSold && Number(c.price || 0) >= 10000)
    .map((c) => {
      const rawSek = Number(c.price || 0);
      const priceEur = Math.round(rawSek / sekRate);
      const vin = cleanVin(c.vinNumber);
      const plate = c.licenseplate ? String(c.licenseplate).trim().toUpperCase() : null;
      const year = Number(c.modelYear || 0) || parseYear(c.carName || c.title);
      // Riddermark mileage is in Swedish mil (1 mil = 10 km)
      const milRaw = Number(c.mileage || 0);
      const mileageKm = milRaw > 0 ? milRaw * 10 : null;
      const hpM = String(c.carName || c.title || '').match(/(\d{2,4})\s*hk/i);
      const title = [c.make, c.model, c.modelDescription || c.title].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
      const crashed = Boolean(c.markedAsSalvage) || detectDamagedOrSalvage(title);
      const mkSlug = normalizeAscii(c.make || makeSlug || 'bil').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
      const url = plate
        ? `https://www.riddermarkbil.se/kopa-bil/${mkSlug}/${plate.toLowerCase()}/`
        : `https://www.riddermarkbil.se/kopa-bil/?search=${encodeURIComponent(cleanQ)}`;
      return {
        marketplace: 'riddermarkbil.se',
        country: 'SE',
        id: `se-rm-${c.id || plate || vin}`,
        title,
        variant: c.modelDescription || null,
        bodyType: c.carType || null,
        year,
        registration: year ? String(year) : null,
        priceEur,
        priceFormatted: `€ ${priceEur.toLocaleString('en-US')} (${rawSek.toLocaleString('en-US')} SEK)`,
        negotiable: false,
        mileageKm,
        mileageFormatted: mileageKm ? `${mileageKm.toLocaleString('en-US')} km` : null,
        powerHp: hpM ? Number(hpM[1]) : null,
        fuelType: c.fuelType || null,
        gearbox: c.gearboxType || null,
        sellerType: 'Dealer',
        sellerName: c.location?.name ? `Riddermark Bil ${c.location.name}` : 'Riddermark Bil SE',
        location: c.location?.name ? `${c.location.name}, Sweden` : 'Sweden',
        firstListedDate: c.publishedAt?.slice(0, 10) || null,
        daysOnMarket: computeDaysOnMarket(c.publishedAt),
        vin,
        licensePlate: plate,
        vatDeductible: Boolean(c.leasable),
        inspectedBadge: Boolean(vin),
        accidentFree: !crashed,
        crashed,
        damaged: crashed,
        thumbnail: c.coverImage || c.images?.[0] || null,
        url,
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

  const ranked = scoreAndRankListings(listings, query);
  return { marketplace: 'riddermarkbil.se', tookMs: Date.now() - t0, count: ranked.length, top3: ranked.slice(0, 3), listings: ranked };
}

/**
 * OCASIONPLUS (`ocasionplus.com` — Spain's #1 Used Car Supermarket, 100% Spanish Plates + Page 1-2 JSON!)
 */
export async function searchOcasionPlusEs(query, { minYear = '', maxPrice = '', maxKm = '' } = {}) {
  const t0 = Date.now();
  const { makeSlug, baseModelSlug, modelSlug, vehicleType } = parseMakeModelQuery(query);
  if (!makeSlug || vehicleType === 'motorcycle' || vehicleType === 'truck' || vehicleType === 'quad') {
    return { marketplace: 'ocasionplus.com', tookMs: 0, count: 0, top3: [], listings: [] };
  }
  const modSlugs = [...new Set([baseModelSlug, modelSlug].filter(Boolean))];
  const urlCandidates = modSlugs.map((m) => `https://www.ocasionplus.com/coches-segunda-mano/${encodeURIComponent(makeSlug)}/${encodeURIComponent(m)}`);
  if (urlCandidates.length === 0) {
    urlCandidates.push(`https://www.ocasionplus.com/coches-segunda-mano/${encodeURIComponent(makeSlug)}`);
  }
  const parseOpData = (txt) => {
    const un = decodeNextFlightPayload(txt);
    const idx = un.indexOf('"vehicleList":{"data":[');
    if (idx < 0) return [];
    const arrIdx = un.indexOf('[', idx);
    return extractBalancedJsonArrayAt(un, arrIdx);
  };
  let rows = [];
  let winningUrl = null;
  const stage1Deadline = t0 + 10200;
  for (const u of urlCandidates) {
    if (Date.now() > stage1Deadline - 700) break;
    const res = await fetchTextFast(u, { timeoutMs: 5500, retries: 0, priority: 'high', deadlineMs: stage1Deadline });
    if (!res.ok || !res.text) continue;
    const found = parseOpData(res.text);
    if (found.length > 0) {
      rows = found;
      winningUrl = u;
      break;
    }
  }
  if (winningUrl && rows.length >= 18 && Date.now() < stage1Deadline - 1800) {
    const r2 = await fetchTextFast(`${winningUrl}?page=2`, { timeoutMs: 4800, retries: 0, priority: 'page2', deadlineMs: stage1Deadline });
    if (r2.ok && r2.text) {
      const seen = new Set(rows.map((x) => String(x?.id || x?.carPlate || '')));
      for (const x of parseOpData(r2.text)) {
        const k = String(x?.id || x?.carPlate || '');
        if (k && !seen.has(k)) { seen.add(k); rows.push(x); }
      }
    }
  }
  if (rows.length === 0) return { marketplace: 'ocasionplus.com', tookMs: Date.now() - t0, count: 0, top3: [], listings: [] };

  let listings = rows
    .map((x) => {
      const priceEur = Math.round(Number(x.price?.cash || x.price?.withoutFinancing || x.price?.new || 0));
      if (!priceEur || priceEur < 500) return null;
      const plate = x.carPlate ? String(x.carPlate).trim().toUpperCase() : null;
      const regIso = x.characteristics?.registrationDate ? String(x.characteristics.registrationDate).slice(0, 10) : null;
      const year = regIso ? Number(regIso.slice(0, 4)) : parseYear(x.slug);
      const regDisp = regIso && regIso.length >= 7 ? `${regIso.slice(5, 7)}/${regIso.slice(0, 4)}` : (year ? String(year) : null);
      const mileageKm = Number(x.characteristics?.kms || 0) || null;
      const powerHp = Number(x.characteristics?.engine?.cv || 0) || null;
      const title = [x.brand, x.model, x.description?.short].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
      const crashed = detectDamagedOrSalvage(title);
      return {
        marketplace: 'ocasionplus.com',
        country: 'ES',
        id: `es-op-${x.id || plate}`,
        title,
        variant: x.description?.short || null,
        year,
        registration: regDisp,
        ...(regIso ? { registrationFullDate: regIso } : {}),
        priceEur,
        priceFormatted: `€ ${priceEur.toLocaleString('en-US')}`,
        negotiable: false,
        mileageKm,
        mileageFormatted: mileageKm ? `${mileageKm.toLocaleString('en-US')} km` : null,
        powerHp,
        fuelType: x.characteristics?.engine?.fuel || null,
        gearbox: x.characteristics?.engine?.transmission || null,
        sellerType: 'Dealer',
        sellerName: x.dealer?.city ? `OcasionPlus ${x.dealer.city}` : 'OcasionPlus ES',
        location: x.dealer?.city ? `${x.dealer.city}, Spain` : 'Spain',
        firstListedDate: x.publicationDate?.slice(0, 10) || null,
        daysOnMarket: computeDaysOnMarket(x.publicationDate),
        licensePlate: plate,
        vatDeductible: Number(x.price?.deductibleVat || 0) > 0,
        inspectedBadge: Boolean(plate),
        accidentFree: !crashed,
        crashed,
        damaged: crashed,
        thumbnail: x.images?.[0]?.thumb || x.images?.[0]?.url || null,
        url: x.slug ? `https://www.ocasionplus.com/coches-segunda-mano/${x.slug}` : winningUrl,
      };
    })
    .filter(Boolean)
    .filter((x) => isRelevantVehicleListing(x, query));

  if (minYear) listings = listings.filter((x) => !x.year || x.year >= Number(minYear));
  if (maxPrice) listings = listings.filter((x) => !x.priceEur || x.priceEur <= Number(maxPrice));
  if (maxKm) listings = listings.filter((x) => !x.mileageKm || x.mileageKm <= Number(maxKm));
  const ranked = scoreAndRankListings(listings, query);
  return { marketplace: 'ocasionplus.com', tookMs: Date.now() - t0, count: ranked.length, top3: ranked.slice(0, 3), listings: ranked };
}

/**
 * VIABOVAG.NL (`viabovag.nl` — Official Dutch BOVAG Dealer Network, 100% RDW Plates + Page 1-2 JSON!)
 */
export async function searchViaBovagNl(query, { minYear = '', maxPrice = '', maxKm = '', onStage1 = null } = {}) {
  const t0 = Date.now();
  const { makeSlug, baseModelSlug, modelSlug, mercedesBadge, bmwSeriesNum, vehicleType } = parseMakeModelQuery(query);
  if (!makeSlug || vehicleType === 'motorcycle' || vehicleType === 'truck' || vehicleType === 'quad') {
    return { marketplace: 'viabovag.nl', tookMs: 0, count: 0, top3: [], listings: [] };
  }
  const nlClass = mercedesBadge ? `${mercedesBadge.cls}-klasse` : bmwSeriesNum ? `${bmwSeriesNum.series}-serie` : null;
  const modSlugs = [...new Set([nlClass, baseModelSlug, modelSlug].filter(Boolean))];
  const urlCandidates = modSlugs.map((m) => `https://www.viabovag.nl/auto/merk-${encodeURIComponent(makeSlug)}/model-${encodeURIComponent(m)}`);
  if (urlCandidates.length === 0) {
    urlCandidates.push(`https://www.viabovag.nl/auto/merk-${encodeURIComponent(makeSlug)}`);
  }
  const parseVbResults = (txt) => {
    const un = decodeNextFlightPayload(txt);
    const mobIdx = un.indexOf('"mobilityType":"auto"');
    if (mobIdx < 0) return [];
    const resIdx = un.lastIndexOf('"results":[', mobIdx);
    if (resIdx < 0) return [];
    return extractBalancedJsonArrayAt(un, resIdx + '"results":'.length);
  };
  let rows = [];
  let winningUrl = null;
  const stage1Deadline = t0 + 10200;
  for (const u of urlCandidates) {
    if (Date.now() > stage1Deadline - 700) break;
    const res = await fetchTextFast(u, { timeoutMs: 5600, retries: 0, priority: 'high', deadlineMs: stage1Deadline });
    if (!res.ok || !res.text) continue;
    const found = parseVbResults(res.text);
    if (found.length > 0) {
      rows = found;
      winningUrl = u;
      break;
    }
  }
  if (winningUrl && rows.length >= 20 && Date.now() < stage1Deadline - 1800) {
    const r2 = await fetchTextFast(`${winningUrl}?page=2`, { timeoutMs: 4800, retries: 0, priority: 'page2', deadlineMs: stage1Deadline });
    if (r2.ok && r2.text) {
      const seen = new Set(rows.map((x) => String(x?.id || '')));
      for (const x of parseVbResults(r2.text)) {
        const k = String(x?.id || '');
        if (k && !seen.has(k)) { seen.add(k); rows.push(x); }
      }
    }
  }
  if (rows.length === 0) return { marketplace: 'viabovag.nl', tookMs: Date.now() - t0, count: 0, top3: [], listings: [] };

  let listings = rows
    .map((x) => {
      const priceEur = Math.round(Number(x.price || 0));
      if (!priceEur || priceEur < 500) return null;
      const v = x.vehicle || {};
      const year = Number(v.year || 0) || parseYear(x.title);
      const month = Number(v.month || 0);
      const reg = year ? (month >= 1 && month <= 12 ? `${String(month).padStart(2, '0')}/${year}` : String(year)) : null;
      const rawPlate = v.licensePlate ? String(v.licensePlate).replace(/[^A-Z0-9]/gi, '').toUpperCase() : '';
      const plate = rawPlate.length >= 5 && rawPlate.length <= 7 && /[A-Z]/.test(rawPlate) && /\d/.test(rawPlate) ? rawPlate : null;
      const mileageKm = Number(v.mileage || 0) || null;
      const title = String(x.title || [v.brand, v.model, v.commercialVersion].filter(Boolean).join(' ')).replace(/\s+/g, ' ').trim();
      const crashed = detectDamagedOrSalvage(title);
      return {
        marketplace: 'viabovag.nl',
        country: 'NL',
        id: `nl-vb-${x.id}`,
        title,
        variant: v.commercialVersion || null,
        bodyType: v.bodyType || null,
        year,
        registration: reg,
        priceEur,
        priceFormatted: `€ ${priceEur.toLocaleString('en-US')}`,
        negotiable: false,
        mileageKm,
        mileageFormatted: mileageKm ? `${mileageKm.toLocaleString('en-US')} km` : null,
        powerHp: Number(v.enginePower || 0) || null,
        fuelType: v.fuelType || null,
        gearbox: v.transmissionType || null,
        sellerType: 'Dealer',
        sellerName: x.company?.name || 'BOVAG Dealer NL',
        location: x.company?.city ? `${x.company.city}, NL` : 'Netherlands',
        licensePlate: plate,
        inspectedBadge: Boolean(plate || v.bovagWarranty),
        accidentFree: !crashed,
        crashed,
        damaged: crashed,
        thumbnail: x.imageUrl || null,
        url: x.url || (x.friendlyUriPart ? `https://www.viabovag.nl/auto/aanbod/${x.friendlyUriPart}` : winningUrl),
      };
    })
    .filter(Boolean)
    .filter((x) => isRelevantVehicleListing(x, query));

  if (minYear) listings = listings.filter((x) => !x.year || x.year >= Number(minYear));
  if (maxPrice) listings = listings.filter((x) => !x.priceEur || x.priceEur <= Number(maxPrice));
  if (maxKm) listings = listings.filter((x) => !x.mileageKm || x.mileageKm <= Number(maxKm));

  if (listings.length > 0 && typeof onStage1 === 'function') {
    const preRanked = scoreAndRankListings(listings, query);
    onStage1({ marketplace: 'viabovag.nl', stage: 1, enrichingDetails: true, tookMs: Date.now() - t0, count: listings.length, top3: preRanked.slice(0, 3), listings: preRanked });
  }

  // Parallel Dutch Government RDW OpenData enrichment on extracted BOVAG plates
  const rdwDeadline = t0 + 10800;
  await mapWithConcurrency(listings.filter((x) => x.licensePlate).slice(0, 12), 4, async (item) => {
    if (Date.now() > rdwDeadline - 500) return;
    const rdw = await lookupDutchRdwByKenteken(item.licensePlate, { fastSearch: true });
    if (rdw?.found) {
      item.rdwRegistry = rdw;
      if (rdw.co2Wltp || rdw.co2Nedc) item.co2 = rdw.co2Wltp || rdw.co2Nedc;
      if (rdw.displacementCc && !item.cc) item.cc = rdw.displacementCc;
      if (rdw.euroClass && !item.euroClass) item.euroClass = rdw.euroClass;
      if (rdw.catalogPriceEur && !item.catalogPriceEur) item.catalogPriceEur = rdw.catalogPriceEur;
      if (rdw.firstRegistrationDate) {
        item.registrationFullDate = rdw.firstRegistrationDate;
        item.year = Number(rdw.firstRegistrationDate.slice(0, 4)) || item.year;
      }
      if (rdw.isWokDamaged || rdw.isStolen) {
        item.crashed = true;
        item.damaged = true;
        item.accidentFree = false;
      }
    }
  });

  const ranked = scoreAndRankListings(listings, query);
  return { marketplace: 'viabovag.nl', tookMs: Date.now() - t0, count: ranked.length, top3: ranked.slice(0, 3), listings: ranked };
}

/**
 * CUSTOJUSTO.PT (`custojusto.pt` — Portugal's #2 Classifieds, Pure `__NEXT_DATA__` JSON, 40/page × 2 pages = 80 PT ads!)
 */
export async function searchCustoJustoPt(query, { minYear = '', maxPrice = '', maxKm = '' } = {}) {
  const t0 = Date.now();
  const { rawWithoutBodyStyle, vehicleType } = parseMakeModelQuery(query);
  if (vehicleType === 'motorcycle' || vehicleType === 'truck' || vehicleType === 'quad') {
    return { marketplace: 'custojusto.pt', tookMs: 0, count: 0, top3: [], listings: [] };
  }
  const cleanQ = rawWithoutBodyStyle
    .replace(/\bvw\b/gi, 'volkswagen')
    .replace(/\bmb\b/gi, 'mercedes')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleanQ) return { marketplace: 'custojusto.pt', tookMs: 0, count: 0, top3: [], listings: [] };

  const parseCjItems = (txt) => {
    const m = txt.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
    if (!m) return [];
    try { return JSON.parse(m[1])?.props?.pageProps?.listItems || []; } catch { return []; }
  };
  const stage1Deadline = t0 + 10200;
  const baseUrl = `https://www.custojusto.pt/portugal/veiculos/carros-usados/q/${encodeURIComponent(cleanQ)}`;
  const r1 = await fetchTextFast(baseUrl, { timeoutMs: 5800, retries: 0, priority: 'high', deadlineMs: stage1Deadline });
  let items = r1.ok && r1.text ? parseCjItems(r1.text) : [];
  if (items.length >= 35 && Date.now() < stage1Deadline - 1800) {
    const r2 = await fetchTextFast(`${baseUrl}?o=2`, { timeoutMs: 4800, retries: 0, priority: 'page2', deadlineMs: stage1Deadline });
    if (r2.ok && r2.text) {
      const seen = new Set(items.map((x) => String(x?.listID || '')));
      for (const x of parseCjItems(r2.text)) {
        const k = String(x?.listID || '');
        if (k && !seen.has(k)) { seen.add(k); items.push(x); }
      }
    }
  }
  if (items.length === 0) return { marketplace: 'custojusto.pt', tookMs: Date.now() - t0, count: 0, top3: [], listings: [] };

  let listings = items
    .map((x) => {
      const priceEur = Math.round(Number(x.price || 0));
      if (!priceEur || priceEur < 500) return null;
      const bodyClean = String(x.body || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
      const fullTxt = `${x.title || ''} ${bodyClean}`;
      const year = parseYear(x.params?.regdate) || parseYear(x.title);
      const kmM = fullTxt.match(/(\d{1,3}(?:[.\s]\d{3})+|\d{4,6})\s*km\b/i);
      const mileageKm = kmM ? parseDigits(kmM[1]) : null;
      const hpM = fullTxt.match(/(\d{2,4})\s*(?:cv|hp|ch)\b/i);
      const vin = extractVinsFromText(fullTxt)[0] || null;
      const crashed = detectDamagedOrSalvage(fullTxt);
      const loc = Array.isArray(x.locationNames) ? x.locationNames.filter(Boolean).join(', ') : (x.locationNames || '');
      return {
        marketplace: 'custojusto.pt',
        country: 'PT',
        id: `pt-cj-${x.listID}`,
        title: String(x.title || 'Vehicle').trim(),
        variant: null,
        year,
        registration: year ? String(year) : null,
        priceEur,
        priceFormatted: `€ ${priceEur.toLocaleString('en-US')}`,
        negotiable: false,
        mileageKm,
        mileageFormatted: mileageKm ? `${mileageKm.toLocaleString('en-US')} km` : null,
        powerHp: hpM ? Number(hpM[1]) : null,
        fuelType: x.params?.fuel || null,
        gearbox: x.params?.gearbox || null,
        sellerType: x.companyAd ? 'Dealer' : 'Private',
        sellerName: x.name || (x.companyAd ? 'Portuguese Dealer' : 'Private Seller PT'),
        location: loc ? `${loc}, Portugal` : 'Portugal',
        firstListedDate: x.listTime ? String(x.listTime).slice(0, 10) : null,
        daysOnMarket: computeDaysOnMarket(x.listTime),
        vin,
        inspectedBadge: Boolean(vin),
        accidentFree: !crashed,
        crashed,
        damaged: crashed,
        thumbnail: x.imageFullURL || null,
        url: x.url ? (x.url.startsWith('http') ? x.url : `https://www.custojusto.pt${x.url}`) : baseUrl,
      };
    })
    .filter(Boolean)
    .filter((x) => isRelevantVehicleListing(x, query));

  if (minYear) listings = listings.filter((x) => !x.year || x.year >= Number(minYear));
  if (maxPrice) listings = listings.filter((x) => !x.priceEur || x.priceEur <= Number(maxPrice));
  if (maxKm) listings = listings.filter((x) => !x.mileageKm || x.mileageKm <= Number(maxKm));
  const ranked = scoreAndRankListings(listings, query);
  return { marketplace: 'custojusto.pt', tookMs: Date.now() - t0, count: ranked.length, top3: ranked.slice(0, 3), listings: ranked };
}

/**
 * HR MOTOR (`hrmotor.com` — Major Spanish Multi-City Dealer Network, Schema.org Car + Spanish Plates!)
 */
export async function searchHrMotorEs(query, { minYear = '', maxPrice = '', maxKm = '' } = {}) {
  const t0 = Date.now();
  const { makeSlug, baseModelSlug, modelSlug, vehicleType } = parseMakeModelQuery(query);
  if (!makeSlug || vehicleType === 'motorcycle' || vehicleType === 'truck' || vehicleType === 'quad') {
    return { marketplace: 'hrmotor.com', tookMs: 0, count: 0, top3: [], listings: [] };
  }
  const modSlugs = [...new Set([baseModelSlug, modelSlug].filter(Boolean))];
  const urlCandidates = modSlugs.map((m) => `https://www.hrmotor.com/coches-segunda-mano/${encodeURIComponent(makeSlug)}/${encodeURIComponent(m)}`);
  if (urlCandidates.length === 0) {
    urlCandidates.push(`https://www.hrmotor.com/coches-segunda-mano/${encodeURIComponent(makeSlug)}`);
  }
  const stage1Deadline = t0 + 9800;
  let html = '';
  let winningUrl = null;
  for (const u of urlCandidates) {
    if (Date.now() > stage1Deadline - 700) break;
    const res = await fetchTextFast(u, { timeoutMs: 5500, retries: 0, priority: 'high', deadlineMs: stage1Deadline });
    if (res.ok && res.text && (res.text.includes('coche-segunda-mano/') || res.text.includes('getDataLayerTelefono'))) {
      html = res.text;
      winningUrl = u;
      break;
    }
  }
  if (!html) return { marketplace: 'hrmotor.com', tookMs: Date.now() - t0, count: 0, top3: [], listings: [] };

  // Map ID -> { title, plate, price } from embedded getDataLayerTelefono calls AND /coche-segunda-mano/ links
  const byId = new Map();
  for (const m of html.matchAll(/<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const parsed = JSON.parse(m[1]);
      const objs = Array.isArray(parsed) ? parsed : [parsed];
      for (const o of objs) {
        if (o?.['@type'] !== 'ItemList' || !Array.isArray(o.itemListElement)) continue;
        for (const el of o.itemListElement) {
          const it = el?.item || el;
          if (!it?.url) continue;
          const id = String(it.url).match(/\/(\d+)\/?$/)?.[1];
          if (!id) continue;
          byId.set(id, {
            id,
            title: String(it.name || '').trim(),
            url: it.url,
            priceEur: Math.round(Number(it.offers?.price || 0)) || null,
            mileageKm: Number(it.mileageFromOdometer?.value || 0) || null,
            fuelType: it.fuelType || null,
            gearbox: it.vehicleTransmission || null,
            bodyType: it.bodyType || null,
            powerHp: Number(it.vehicleEngine?.enginePower?.value || 0) || null,
            cc: Number(it.vehicleEngine?.engineDisplacement?.value || 0) || null,
            thumbnail: it.image || null,
            plate: null,
          });
        }
      }
    } catch {}
  }

  const hrefById = new Map();
  for (const m of html.matchAll(/https:\/\/www\.hrmotor\.com\/coche-segunda-mano\/([^"'\s<]+)\/(\d+)/g)) {
    hrefById.set(m[2], { url: m[0], slug: m[1] });
  }
  for (const m of html.matchAll(/getDataLayerTelefono\(\s*'[^']+'\s*,\s*'([^']+)'\s*,\s*'(\d+)'\s*,\s*'(\d+)'\s*\)/g)) {
    const [, rawLabel, rawPrice, id] = m;
    const parts = rawLabel.split('/').map((s) => s.trim());
    const plate = parts[1] && /^[0-9]{4}[A-Z]{3}$|^[A-Z]{1,2}[0-9]{4}[A-Z]{1,2}$/i.test(parts[1]) ? parts[1].toUpperCase() : null;
    const priceEur = Math.round(Number(rawPrice || 0)) || null;
    const existing = byId.get(id);
    if (existing) {
      if (plate) existing.plate = plate;
      if (!existing.priceEur && priceEur) existing.priceEur = priceEur;
    } else if (priceEur && priceEur >= 500) {
      const link = hrefById.get(id);
      const slugTitle = link?.slug
        ? link.slug.replace(/-/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())
        : parts[0];
      const hpM = slugTitle.match(/(\d{2,4})\s*cv\b/i);
      byId.set(id, {
        id,
        title: slugTitle || parts[0],
        url: link?.url || winningUrl,
        priceEur,
        mileageKm: null,
        fuelType: null,
        gearbox: /\bdsg\b|\baut/i.test(slugTitle) ? 'Automatic' : null,
        bodyType: null,
        powerHp: hpM ? Number(hpM[1]) : null,
        cc: null,
        thumbnail: null,
        plate,
      });
    }
  }

  let listings = [...byId.values()]
    .filter((x) => x.priceEur && x.priceEur >= 500)
    .map((x) => {
      const crashed = detectDamagedOrSalvage(x.title);
      return {
        marketplace: 'hrmotor.com',
        country: 'ES',
        id: `es-hr-${x.id}`,
        title: x.title,
        variant: null,
        bodyType: x.bodyType,
        year: parseYear(x.title),
        registration: parseYear(x.title) ? String(parseYear(x.title)) : null,
        priceEur: x.priceEur,
        priceFormatted: `€ ${x.priceEur.toLocaleString('en-US')}`,
        negotiable: false,
        mileageKm: x.mileageKm,
        mileageFormatted: x.mileageKm ? `${x.mileageKm.toLocaleString('en-US')} km` : null,
        powerHp: x.powerHp,
        cc: x.cc,
        fuelType: x.fuelType,
        gearbox: x.gearbox,
        sellerType: 'Dealer',
        sellerName: 'HR Motor ES',
        location: 'Spain',
        licensePlate: x.plate,
        inspectedBadge: Boolean(x.plate),
        accidentFree: !crashed,
        crashed,
        damaged: crashed,
        thumbnail: x.thumbnail,
        url: x.url,
      };
    })
    .filter((x) => isRelevantVehicleListing(x, query));

  if (minYear) listings = listings.filter((x) => !x.year || x.year >= Number(minYear));
  if (maxPrice) listings = listings.filter((x) => !x.priceEur || x.priceEur <= Number(maxPrice));
  if (maxKm) listings = listings.filter((x) => !x.mileageKm || x.mileageKm <= Number(maxKm));
  const ranked = scoreAndRankListings(listings, query);
  return { marketplace: 'hrmotor.com', tookMs: Date.now() - t0, count: ranked.length, top3: ranked.slice(0, 3), listings: ranked };
}

/**
 * CARDOEN (`cardoen.be` — Belgium's #1 Car Supermarket, Schema.org Car JSON-LD!)
 */
export async function searchCardoenBe(query, { minYear = '', maxPrice = '', maxKm = '' } = {}) {
  const t0 = Date.now();
  const { makeSlug, baseModelSlug, modelSlug, vehicleType } = parseMakeModelQuery(query);
  if (!makeSlug || vehicleType === 'motorcycle' || vehicleType === 'truck' || vehicleType === 'quad') {
    return { marketplace: 'cardoen.be', tookMs: 0, count: 0, top3: [], listings: [] };
  }
  const modSlugs = [...new Set([baseModelSlug, modelSlug].filter(Boolean))];
  const urlCandidates = modSlugs.map((m) => `https://www.cardoen.be/nl/auto-kopen/${encodeURIComponent(makeSlug)}/${encodeURIComponent(m)}`);
  urlCandidates.push(`https://www.cardoen.be/nl/auto-kopen/${encodeURIComponent(makeSlug)}`);

  const stage1Deadline = t0 + 9800;
  let items = [];
  for (const u of [...new Set(urlCandidates)]) {
    if (Date.now() > stage1Deadline - 700) break;
    const res = await fetchTextFast(u, { timeoutMs: 5500, retries: 0, priority: 'high', deadlineMs: stage1Deadline });
    if (!res.ok || !res.text) continue;
    for (const m of res.text.matchAll(/<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi)) {
      try {
        const j = JSON.parse(m[1]);
        if (j?.['@type'] === 'ItemList' && Array.isArray(j.itemListElement) && j.itemListElement.length > 0) {
          items = j.itemListElement;
          break;
        }
      } catch {}
    }
    if (items.length > 0) break;
  }
  if (items.length === 0) return { marketplace: 'cardoen.be', tookMs: Date.now() - t0, count: 0, top3: [], listings: [] };

  let listings = items
    .map((el, idx) => {
      const it = el?.item || el;
      const priceEur = Math.round(Number(it?.offers?.price || 0));
      if (!priceEur || priceEur < 500) return null;
      const title = String(it.name || '').replace(/\s+/g, ' ').trim();
      const id = String(it.url || '').match(/vehicleId=(\d+)|\/(\d+)\?/)?.slice(1).find(Boolean) || String(idx + 1);
      const hpM = title.match(/\b(\d{2,3})\s*(?:AT|MT|CV|PK|CH)\b/i);
      const gearbox = /\bAT\b|\bDSG\b|\bAUT/i.test(title) ? 'Automatic' : /\bMT\b|\bMAN/i.test(title) ? 'Manual' : null;
      const crashed = detectDamagedOrSalvage(title);
      return {
        marketplace: 'cardoen.be',
        country: 'BE',
        id: `be-cd-${id}`,
        title,
        variant: null,
        year: parseYear(title),
        registration: parseYear(title) ? String(parseYear(title)) : null,
        priceEur,
        priceFormatted: `€ ${priceEur.toLocaleString('en-US')}`,
        negotiable: false,
        mileageKm: null,
        mileageFormatted: null,
        powerHp: hpM ? Number(hpM[1]) : null,
        fuelType: /hybrid|phev|mhev|etsi/i.test(title) ? 'Hybrid' : /electr|ev\b/i.test(title) ? 'Electric' : /tdi|diesel|cdi|hdi/i.test(title) ? 'Diesel' : null,
        gearbox,
        sellerType: 'Dealer',
        sellerName: 'Cardoen Belgium',
        location: 'Belgium',
        inspectedBadge: true,
        accidentFree: !crashed,
        crashed,
        damaged: crashed,
        thumbnail: it.image || null,
        url: it.url || 'https://www.cardoen.be',
      };
    })
    .filter(Boolean)
    .filter((x) => isRelevantVehicleListing(x, query));

  if (minYear) listings = listings.filter((x) => !x.year || x.year >= Number(minYear));
  if (maxPrice) listings = listings.filter((x) => !x.priceEur || x.priceEur <= Number(maxPrice));
  if (maxKm) listings = listings.filter((x) => !x.mileageKm || x.mileageKm <= Number(maxKm));
  const ranked = scoreAndRankListings(listings, query);
  return { marketplace: 'cardoen.be', tookMs: Date.now() - t0, count: ranked.length, top3: ranked.slice(0, 3), listings: ranked };
}

/**
 * PAN-EU AUTOHERO CERTIFIED DEALER NETWORK (9 EU-27 Countries: DE, FR, IT, ES, NL, BE, AT, PL, SE!)
 * Parses SSR `window.__APOLLO_STATE__` `searchAdV9AdsV2` directly (zero WAF, exact CO2, accidents, pre-owners, VAT).
 */
async function searchAutoHeroPortal({ marketplace, pathPrefix, countryCode, countryName, defaultCurrency = 'EUR', query, minYear = '', maxPrice = '', maxKm = '' }) {
  const t0 = Date.now();
  const { makeSlug, baseModelSlug, modelSlug, vehicleType } = parseMakeModelQuery(query);
  if (!makeSlug || vehicleType === 'motorcycle' || vehicleType === 'truck' || vehicleType === 'quad') {
    return { marketplace, tookMs: 0, count: 0, top3: [], listings: [] };
  }
  const ahBrand = makeSlug === 'mercedes-benz' ? 'mercedes-benz' : makeSlug;
  const modSlugs = [...new Set([baseModelSlug, modelSlug].filter(Boolean))];
  const urls = [];
  for (const m of modSlugs) {
    urls.push(`https://www.autohero.com/${pathPrefix}/search/?brand=${encodeURIComponent(ahBrand)}&modelFamily=${encodeURIComponent(m)}`);
    urls.push(`https://www.autohero.com/${pathPrefix}/search/?brand=${encodeURIComponent(ahBrand)}&model=${encodeURIComponent(m)}`);
  }
  if (urls.length === 0) {
    urls.push(`https://www.autohero.com/${pathPrefix}/search/?brand=${encodeURIComponent(ahBrand)}`);
  }

  const parseApolloAds = (txt) => {
    const m = txt.match(/window\.__APOLLO_STATE__\s*=\s*("(?:[^"\\]|\\.)*")/);
    if (!m) return [];
    try {
      const rq = JSON.parse(JSON.parse(m[1]))?.ROOT_QUERY || {};
      const key = Object.keys(rq).find((k) => k.startsWith('searchAdV9AdsV2'));
      return key && Array.isArray(rq[key]?.data) ? rq[key].data : [];
    } catch {
      return [];
    }
  };

  let items = [];
  const stage1Deadline = t0 + 10800;
  for (const u of [...new Set(urls)]) {
    if (Date.now() > stage1Deadline - 700) break;
    const res = await fetchTextFast(u, { timeoutMs: 6000, retries: 0, priority: 'high', deadlineMs: stage1Deadline });
    if (!res.ok || !res.text) continue;
    const found = parseApolloAds(res.text);
    if (found.length > 0) {
      items = found;
      break;
    }
  }
  if (items.length === 0) return { marketplace, tookMs: Date.now() - t0, count: 0, top3: [], listings: [] };

  const fuelMap = { 1039: 'Petrol', 1040: 'Diesel', 1041: 'LPG', 1042: 'CNG', 1044: 'Electric', 1045: 'Hybrid', 1046: 'Hybrid', 1047: 'Plug-in Hybrid', 1048: 'Mild Hybrid' };
  const gearMap = { 1138: 'Manual', 1139: 'Automatic' };

  let listings = items
    .map((x) => {
      const minor = Number(x.offerPrice?.amountMinorUnits || 0);
      const div = Number(x.offerPrice?.conversionMajor || 100) || 100;
      const rawPrice = minor / div;
      if (!rawPrice || rawPrice < 500) return null;
      const curr = String(x.offerPrice?.currency || defaultCurrency).toUpperCase();
      const fx = curr === 'EUR' ? 1 : getFxRate(curr);
      const priceEur = Math.round(rawPrice / fx);
      const itemCc = normalizeEuCountryCode(x.countryCode) || countryCode;
      if (!EU27_COUNTRY_CODES.has(itemCc)) return null;
      const regRaw = String(x.registration || '');
      const regM = regRaw.match(/^(\d{4})(\d{2})(\d{2})/);
      const year = Number(x.firstRegistrationYear || x.builtYear || 0) || (regM ? Number(regM[1]) : null);
      const regDisp = regM ? `${regM[2]}/${regM[1]}` : (year ? String(year) : null);
      const firstRegFull = regM ? `${regM[1]}-${regM[2]}-${regM[3]}` : null;
      const mileageKm = Number(x.mileage?.distance || 0) || null;
      const powerHp = Number(x.horsePower || 0) || (x.kw ? Math.round(Number(x.kw) * 1.35962) : null);
      const co2 = Number(x.co2Value || 0) > 0 && Number(x.co2Value) <= 600 ? Number(x.co2Value) : (x.fuelType === 1044 ? 0 : null);
      const fuelType = fuelMap[x.fuelType] || (x.isPluginSystem ? 'Plug-in Hybrid' : null);
      const gearbox = gearMap[x.gearType] || null;
      const title = [x.manufacturer, x.model, x.subType, x.subTypeExtra].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
      const crashed = Number(x.numberOfAccidents || 0) > 0 || detectDamagedOrSalvage(title);
      const vatDeductible = Number(x.vatType) === 1054;
      const marginScheme = Number(x.vatType) === 1053;
      const thumb = x.mainImageUrl ? x.mainImageUrl.replace('{size}', '768x432-') : (x.ahMainImageUrl ? x.ahMainImageUrl.replace('{size}', '') : null);
      const listedIso = x.firstPublishedAt?.match(/^(\d{4})(\d{2})(\d{2})/) ? `${x.firstPublishedAt.slice(0, 4)}-${x.firstPublishedAt.slice(4, 6)}-${x.firstPublishedAt.slice(6, 8)}` : null;
      return {
        marketplace,
        country: itemCc,
        id: `${countryCode.toLowerCase()}-ah-${x.stockNumber || x.id}`,
        title,
        variant: [x.subType, x.subTypeExtra].filter(Boolean).join(' ') || null,
        year,
        registration: regDisp,
        ...(firstRegFull ? { registrationFullDate: firstRegFull } : {}),
        priceEur,
        priceFormatted: curr === 'EUR' ? `€ ${priceEur.toLocaleString('en-US')}` : `€ ${priceEur.toLocaleString('en-US')} (${Math.round(rawPrice).toLocaleString('en-US')} ${curr})`,
        negotiable: false,
        mileageKm,
        mileageFormatted: mileageKm ? `${mileageKm.toLocaleString('en-US')} km` : null,
        powerHp,
        co2,
        fuelType,
        gearbox,
        sellerType: 'Dealer',
        sellerName: `Autohero ${itemCc}`,
        location: x.esBranch?.city ? `${x.esBranch.city}, ${countryName}` : countryName,
        firstListedDate: listedIso,
        daysOnMarket: computeDaysOnMarket(listedIso),
        vatDeductible,
        marginScheme,
        inspectedBadge: true,
        accidentFree: !crashed,
        crashed,
        damaged: crashed,
        thumbnail: thumb,
        url: x.carUrlTitle && x.id ? `https://www.autohero.com/${pathPrefix}/${x.carUrlTitle}/id/${x.id}` : `https://www.autohero.com/${pathPrefix}/search/`,
      };
    })
    .filter(Boolean)
    .filter((x) => isRelevantVehicleListing(x, query));

  if (minYear) listings = listings.filter((x) => !x.year || x.year >= Number(minYear));
  if (maxPrice) listings = listings.filter((x) => !x.priceEur || x.priceEur <= Number(maxPrice));
  if (maxKm) listings = listings.filter((x) => !x.mileageKm || x.mileageKm <= Number(maxKm));
  const ranked = scoreAndRankListings(listings, query);
  return { marketplace, tookMs: Date.now() - t0, count: ranked.length, top3: ranked.slice(0, 3), listings: ranked };
}

export const searchAutoHeroDe = (q, opts = {}) => searchAutoHeroPortal({ marketplace: 'autohero.de', pathPrefix: 'de', countryCode: 'DE', countryName: 'Germany', defaultCurrency: 'EUR', query: q, ...opts });
export const searchAutoHeroFr = (q, opts = {}) => searchAutoHeroPortal({ marketplace: 'autohero.fr', pathPrefix: 'fr', countryCode: 'FR', countryName: 'France', defaultCurrency: 'EUR', query: q, ...opts });
export const searchAutoHeroIt = (q, opts = {}) => searchAutoHeroPortal({ marketplace: 'autohero.it', pathPrefix: 'it', countryCode: 'IT', countryName: 'Italy', defaultCurrency: 'EUR', query: q, ...opts });
export const searchAutoHeroEs = (q, opts = {}) => searchAutoHeroPortal({ marketplace: 'autohero.es', pathPrefix: 'es', countryCode: 'ES', countryName: 'Spain', defaultCurrency: 'EUR', query: q, ...opts });
export const searchAutoHeroNl = (q, opts = {}) => searchAutoHeroPortal({ marketplace: 'autohero.nl', pathPrefix: 'nl', countryCode: 'NL', countryName: 'Netherlands', defaultCurrency: 'EUR', query: q, ...opts });
export const searchAutoHeroBe = (q, opts = {}) => searchAutoHeroPortal({ marketplace: 'autohero.be', pathPrefix: 'nl-be', countryCode: 'BE', countryName: 'Belgium', defaultCurrency: 'EUR', query: q, ...opts });
export const searchAutoHeroAt = (q, opts = {}) => searchAutoHeroPortal({ marketplace: 'autohero.at', pathPrefix: 'at', countryCode: 'AT', countryName: 'Austria', defaultCurrency: 'EUR', query: q, ...opts });
export const searchAutoHeroPl = (q, opts = {}) => searchAutoHeroPortal({ marketplace: 'autohero.pl', pathPrefix: 'pl', countryCode: 'PL', countryName: 'Poland', defaultCurrency: 'PLN', query: q, ...opts });
export const searchAutoHeroSe = (q, opts = {}) => searchAutoHeroPortal({ marketplace: 'autohero.se', pathPrefix: 'se', countryCode: 'SE', countryName: 'Sweden', defaultCurrency: 'SEK', query: q, ...opts });

/**
 * PARUVENDU.FR (`paruvendu.fr` — France's #2 Classifieds, Page 1 + Page 2 = up to 50 FR listings in ~500ms!)
 */
export async function searchParuVenduFr(query, { minYear = '', maxPrice = '', maxKm = '' } = {}) {
  const t0 = Date.now();
  const { rawWithoutBodyStyle, vehicleType } = parseMakeModelQuery(query);
  if (vehicleType === 'motorcycle' || vehicleType === 'truck' || vehicleType === 'quad') {
    return { marketplace: 'paruvendu.fr', tookMs: 0, count: 0, top3: [], listings: [] };
  }
  const cleanQ = rawWithoutBodyStyle.replace(/\bvw\b/gi, 'volkswagen').replace(/\bmb\b/gi, 'mercedes').trim();
  if (!cleanQ) return { marketplace: 'paruvendu.fr', tookMs: 0, count: 0, top3: [], listings: [] };

  const parsePvCards = (html) => {
    const out = [];
    const parts = html.split('data-id="');
    for (let i = 1; i < parts.length; i++) {
      const seg = parts[i];
      const id = seg.match(/^(\d+)"/)?.[1];
      if (!id) continue;
      const chunk = seg.slice(0, 6800);
      const href = chunk.match(/href="(https:\/\/www\.paruvendu\.fr\/a\/voiture-occasion\/[^"]+)"/)?.[1];
      if (!href) continue;
      const noScript = chunk.replace(/<script[\s\S]*?<\/script>/gi, ' ');
      const txt = noScript.replace(/&nbsp;/g, ' ').replace(/&euro;/g, '€').replace(/<[^>]+>/g, ' | ').replace(/\s+/g, ' ').trim();
      const priceM = txt.match(/(\d{1,3}(?:\s\d{3})+|\d{4,6})\s*€/);
      const priceEur = priceM ? parseDigits(priceM[1]) : null;
      if (!priceEur || priceEur < 500) continue;
      const titleM = chunk.match(/title="([^"]{6,140})"/i) || noScript.match(/<h[23][^>]*>([\s\S]*?)<\/h[23]>/i);
      const rawTitle = (titleM ? titleM[1].replace(/<[^>]+>/g, ' ') : '').replace(/\s+/g, ' ').trim();
      const fallbackTitle = href.split('/').slice(5, 7).join(' ').replace(/-/g, ' ').trim();
      const title = rawTitle.length >= 4 ? rawTitle : fallbackTitle;
      const yearM = txt.match(/Ann[eé]e\s*((?:19|20)\d{2})/i) || title.match(/\b((?:19|20)\d{2})\b/);
      const year = yearM ? Number(yearM[1]) : null;
      const kmM = txt.match(/(\d{1,3}(?:[\s.]\d{3})+|\d{3,6})\s*km\b/i);
      const mileageKm = kmM ? parseDigits(kmM[1]) : null;
      const fuelM = txt.match(/\b(Diesel|Essence|Hybride|Électrique|Electrique|GPL)\b/i);
      const gearM = txt.match(/Bo[îi]te\s+(manuelle|automatique)/i);
      const locM = txt.match(/([A-Za-zÀ-ÿ'\- ]{2,32}\(\d{5}\))/);
      const imgM = chunk.match(/(https:\/\/img\.paruvendu\.fr\/[^"'\s)]+)/i);
      const isPro = /\|\s*Pro\s*\|/i.test(txt);
      const crashed = detectDamagedOrSalvage(`${title} ${txt}`);
      out.push({
        marketplace: 'paruvendu.fr',
        country: 'FR',
        id: `fr-pv-${id}`,
        title,
        variant: null,
        year,
        registration: year ? String(year) : null,
        priceEur,
        priceFormatted: `€ ${priceEur.toLocaleString('en-US')}`,
        negotiable: false,
        mileageKm,
        mileageFormatted: mileageKm ? `${mileageKm.toLocaleString('en-US')} km` : null,
        fuelType: fuelM ? fuelM[1] : null,
        gearbox: gearM ? (/auto/i.test(gearM[1]) ? 'Automatic' : 'Manual') : null,
        sellerType: isPro ? 'Dealer' : 'Private',
        sellerName: isPro ? 'French Dealer (ParuVendu)' : 'Private Seller FR',
        location: locM ? `${locM[1].trim()}, France` : 'France',
        inspectedBadge: false,
        accidentFree: !crashed,
        crashed,
        damaged: crashed,
        thumbnail: imgM ? imgM[1] : null,
        url: href,
      });
    }
    return out;
  };

  const stage1Deadline = t0 + 10600;
  const baseUrl = `https://www.paruvendu.fr/auto-moto/listefo/default/default?auto-typeRech=voiture&fulltext=${encodeURIComponent(cleanQ)}`;
  const r1 = await fetchTextFast(baseUrl, { timeoutMs: 5600, retries: 0, priority: 'high', deadlineMs: stage1Deadline });
  let raw = r1.ok && r1.text ? parsePvCards(r1.text) : [];
  if (raw.length >= 20 && Date.now() < stage1Deadline - 1800) {
    const r2 = await fetchTextFast(`${baseUrl}&p=2`, { timeoutMs: 4600, retries: 0, priority: 'page2', deadlineMs: stage1Deadline });
    if (r2.ok && r2.text) {
      const seen = new Set(raw.map((x) => x.id));
      for (const x of parsePvCards(r2.text)) {
        if (!seen.has(x.id)) { seen.add(x.id); raw.push(x); }
      }
    }
  }
  let listings = raw.filter((x) => isRelevantVehicleListing(x, query));
  if (minYear) listings = listings.filter((x) => !x.year || x.year >= Number(minYear));
  if (maxPrice) listings = listings.filter((x) => !x.priceEur || x.priceEur <= Number(maxPrice));
  if (maxKm) listings = listings.filter((x) => !x.mileageKm || x.mileageKm <= Number(maxKm));
  const ranked = scoreAndRankListings(listings, query);
  return { marketplace: 'paruvendu.fr', tookMs: Date.now() - t0, count: ranked.length, top3: ranked.slice(0, 3), listings: ranked };
}

/**
 * SPRZEDAJEMY.PL (`sprzedajemy.pl` — Poland's #3 Classifieds, 189ms Schema.org ItemList × 2 pages = 60 PL ads!)
 */
export async function searchSprzedajemyPl(query, { minYear = '', maxPrice = '', maxKm = '' } = {}) {
  const t0 = Date.now();
  const { makeSlug, baseModelSlug, modelSlug, vehicleType } = parseMakeModelQuery(query);
  if (!makeSlug || vehicleType === 'motorcycle' || vehicleType === 'truck' || vehicleType === 'quad') {
    return { marketplace: 'sprzedajemy.pl', tookMs: 0, count: 0, top3: [], listings: [] };
  }
  const modSlugs = [...new Set([baseModelSlug, modelSlug].filter(Boolean))];
  const urls = modSlugs.map((m) => `https://sprzedajemy.pl/motoryzacja/samochody-osobowe/${encodeURIComponent(makeSlug)}/${encodeURIComponent(m)}`);
  if (urls.length === 0) {
    urls.push(`https://sprzedajemy.pl/motoryzacja/samochody-osobowe/${encodeURIComponent(makeSlug)}`);
  }
  const parseSpLd = (txt) => {
    for (const m of txt.matchAll(/<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi)) {
      try {
        const j = JSON.parse(m[1]);
        if (j?.['@type'] === 'ItemList' && Array.isArray(j.itemListElement) && j.itemListElement.length > 0) {
          return j.itemListElement;
        }
      } catch {}
    }
    return [];
  };
  let rows = [];
  let winningUrl = null;
  const stage1Deadline = t0 + 10600;
  for (const u of urls) {
    if (Date.now() > stage1Deadline - 700) break;
    const res = await fetchTextFast(u, { timeoutMs: 5500, retries: 0, priority: 'high', deadlineMs: stage1Deadline });
    if (!res.ok || !res.text) continue;
    const found = parseSpLd(res.text);
    if (found.length > 0) {
      rows = found;
      winningUrl = u;
      break;
    }
  }
  if (winningUrl && rows.length >= 25 && Date.now() < stage1Deadline - 1800) {
    const r2 = await fetchTextFast(`${winningUrl}?offset=30`, { timeoutMs: 4600, retries: 0, priority: 'page2', deadlineMs: stage1Deadline });
    if (r2.ok && r2.text) {
      const seen = new Set(rows.map((x) => x.url).filter(Boolean));
      for (const x of parseSpLd(r2.text)) {
        if (x.url && !seen.has(x.url)) { seen.add(x.url); rows.push(x); }
      }
    }
  }
  if (rows.length === 0) return { marketplace: 'sprzedajemy.pl', tookMs: Date.now() - t0, count: 0, top3: [], listings: [] };

  const plnRate = getFxRate('PLN');
  let listings = rows
    .map((x, idx) => {
      const rawPrice = Number(x.price || 0);
      if (!rawPrice || rawPrice < 500) return null;
      const curr = String(x.priceCurrency || 'PLN').toUpperCase();
      const priceEur = curr === 'EUR' ? Math.round(rawPrice) : Math.round(rawPrice / plnRate);
      if (priceEur < 500) return null;
      const title = String(x.name || '').replace(/\s+/g, ' ').trim();
      const id = String(x.url || '').match(/nr(\d+)/)?.[1] || String(idx + 1);
      const year = parseYear(title);
      const kmM = title.match(/(\d{1,3}(?:[.\s]\d{3})+|\d{4,6})\s*(?:tys\.?\s*)?km\b/i);
      const mileageKm = kmM ? parseDigits(kmM[1]) : null;
      const hpM = title.match(/(\d{2,4})\s*(?:km|ps|hp)\b/i);
      const vin = extractVinsFromText(title)[0] || null;
      const crashed = detectDamagedOrSalvage(title);
      return {
        marketplace: 'sprzedajemy.pl',
        country: 'PL',
        id: `pl-sp-${id}`,
        title,
        variant: null,
        year,
        registration: year ? String(year) : null,
        priceEur,
        priceFormatted: curr === 'EUR' ? `€ ${priceEur.toLocaleString('en-US')}` : `€ ${priceEur.toLocaleString('en-US')} (${Math.round(rawPrice).toLocaleString('en-US')} PLN)`,
        negotiable: false,
        mileageKm,
        mileageFormatted: mileageKm ? `${mileageKm.toLocaleString('en-US')} km` : null,
        powerHp: hpM && Number(hpM[1]) <= 950 && !/tys/i.test(hpM[0]) ? Number(hpM[1]) : null,
        fuelType: /diesel|tdi|cdi|hdi/i.test(title) ? 'Diesel' : /benzyna|tsi|tfsi|mpi/i.test(title) ? 'Petrol' : /hybryd/i.test(title) ? 'Hybrid' : /elektr/i.test(title) ? 'Electric' : null,
        gearbox: /automat|dsg|tiptronic|s-tronic/i.test(title) ? 'Automatic' : null,
        sellerType: 'Private',
        sellerName: 'Sprzedajemy.pl Seller',
        location: 'Poland',
        vin,
        inspectedBadge: Boolean(vin),
        accidentFree: !crashed,
        crashed,
        damaged: crashed,
        thumbnail: x.image || null,
        url: x.url || winningUrl,
      };
    })
    .filter(Boolean)
    .filter((x) => isRelevantVehicleListing(x, query));

  if (minYear) listings = listings.filter((x) => !x.year || x.year >= Number(minYear));
  if (maxPrice) listings = listings.filter((x) => !x.priceEur || x.priceEur <= Number(maxPrice));
  if (maxKm) listings = listings.filter((x) => !x.mileageKm || x.mileageKm <= Number(maxKm));
  const ranked = scoreAndRankListings(listings, query);
  return { marketplace: 'sprzedajemy.pl', tookMs: Date.now() - t0, count: ranked.length, top3: ranked.slice(0, 3), listings: ranked };
}

/**
 * SAKA.FI (`saka.fi` — Finland's #2 Car Supermarket, 100% Finnish Plates `regNumber`, cc, power, VAT!)
 */
export async function searchSakaFi(query, { minYear = '', maxPrice = '', maxKm = '' } = {}) {
  const t0 = Date.now();
  const { makeSlug, baseModelSlug, modelSlug, vehicleType } = parseMakeModelQuery(query);
  if (!makeSlug || vehicleType === 'motorcycle' || vehicleType === 'truck' || vehicleType === 'quad') {
    return { marketplace: 'saka.fi', tookMs: 0, count: 0, top3: [], listings: [] };
  }
  const modSlugs = [...new Set([baseModelSlug, modelSlug].filter(Boolean))];
  const urls = modSlugs.map((m) => `https://www.saka.fi/vaihtoautot/${encodeURIComponent(makeSlug)}/${encodeURIComponent(m)}`);
  if (urls.length === 0) {
    urls.push(`https://www.saka.fi/vaihtoautot/${encodeURIComponent(makeSlug)}`);
  }
  const parseSakaHits = (txt) => {
    const un = decodeNextFlightPayload(txt);
    const idx = un.indexOf('"hits":[{"id":');
    if (idx < 0) return [];
    return extractBalancedJsonArrayAt(un, idx + '"hits":'.length);
  };
  let hits = [];
  let winningUrl = null;
  const stage1Deadline = t0 + 10800;
  for (const u of urls) {
    if (Date.now() > stage1Deadline - 700) break;
    const res = await fetchTextFast(u, { timeoutMs: 6000, retries: 0, priority: 'high', deadlineMs: stage1Deadline });
    if (!res.ok || !res.text) continue;
    const found = parseSakaHits(res.text);
    if (found.length > 0) {
      hits = found;
      winningUrl = u;
      break;
    }
  }
  if (hits.length === 0) return { marketplace: 'saka.fi', tookMs: Date.now() - t0, count: 0, top3: [], listings: [] };

  let listings = hits
    .map((h) => {
      const cf = h.custom_fields || {};
      const priceEur = Math.round(Number(cf.price || 0));
      if (!priceEur || priceEur < 500) return null;
      const plate = cf.regNumber ? String(cf.regNumber).trim().toUpperCase() : null;
      const year = Number(cf.year_model || 0) || parseYear(h.title || cf.type);
      const mileageKm = Number(cf.mileage || 0) || null;
      const powerHp = Number(cf.power || 0) || (Number(cf.power_kw || 0) ? Math.round(Number(cf.power_kw) * 1.35962) : null);
      const cc = Number(cf.cylinder_volume || 0) >= 500 ? Number(cf.cylinder_volume) : null;
      const title = [cf.make || h.title, cf.model && !(cf.make ? false : String(h.title || '').toLowerCase().includes(String(cf.model).toLowerCase())) ? cf.model : '', cf.type].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
      const crashed = detectDamagedOrSalvage(`${title} ${cf.marketing_text || ''}`);
      return {
        marketplace: 'saka.fi',
        country: 'FI',
        id: `fi-sk-${cf.alkaliId || h.id}`,
        title,
        variant: cf.type || null,
        bodyType: cf.body_type || null,
        year,
        registration: year ? String(year) : null,
        priceEur,
        priceFormatted: `€ ${priceEur.toLocaleString('en-US')}`,
        negotiable: false,
        mileageKm,
        mileageFormatted: mileageKm ? `${mileageKm.toLocaleString('en-US')} km` : null,
        powerHp,
        cc,
        fuelType: cf.fuel || null,
        gearbox: cf.transmission || null,
        sellerType: 'Dealer',
        sellerName: cf.location_name ? `Saka ${cf.location_name}` : 'Saka Finland',
        location: cf.location_name ? `${cf.location_name}, Finland` : 'Finland',
        firstListedDate: cf.year_month_added ? String(cf.year_month_added).slice(0, 10) : null,
        daysOnMarket: computeDaysOnMarket(cf.year_month_added),
        licensePlate: plate,
        vatDeductible: String(cf.is_vatdeductible) === 'true',
        inspectedBadge: Boolean(plate),
        accidentFree: !crashed,
        crashed,
        damaged: crashed,
        thumbnail: cf.image_url || cf.image_urls?.[0] || null,
        url: h.url || (cf.slug ? `https://saka.fi/fi/vaihtoauto/${cf.slug}` : winningUrl),
      };
    })
    .filter(Boolean)
    .filter((x) => isRelevantVehicleListing(x, query));

  if (minYear) listings = listings.filter((x) => !x.year || x.year >= Number(minYear));
  if (maxPrice) listings = listings.filter((x) => !x.priceEur || x.priceEur <= Number(maxPrice));
  if (maxKm) listings = listings.filter((x) => !x.mileageKm || x.mileageKm <= Number(maxKm));
  const ranked = scoreAndRankListings(listings, query);
  return { marketplace: 'saka.fi', tookMs: Date.now() - t0, count: ranked.length, top3: ranked.slice(0, 3), listings: ranked };
}

/**
 * AUTOVIA.SK (`autovia.sk` — Slovakia's #2 Auto Portal, Schema.org `@graph` Car ItemList × 2 pages = 40 SK ads!)
 */
export async function searchAutoviaSk(query, { minYear = '', maxPrice = '', maxKm = '' } = {}) {
  const t0 = Date.now();
  const { makeSlug, baseModelSlug, modelSlug, vehicleType } = parseMakeModelQuery(query);
  if (!makeSlug || vehicleType === 'motorcycle' || vehicleType === 'truck' || vehicleType === 'quad') {
    return { marketplace: 'autovia.sk', tookMs: 0, count: 0, top3: [], listings: [] };
  }
  const modSlugs = [...new Set([baseModelSlug, modelSlug].filter(Boolean))];
  const urls = modSlugs.map((m) => `https://www.autovia.sk/vysledky/osobne-vozidla/${encodeURIComponent(makeSlug)}/${encodeURIComponent(m)}/`);
  if (urls.length === 0) {
    urls.push(`https://www.autovia.sk/vysledky/osobne-vozidla/${encodeURIComponent(makeSlug)}/`);
  }
  const parseAvGraph = (txt) => {
    for (const m of txt.matchAll(/<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi)) {
      try {
        const j = JSON.parse(m[1]);
        const graph = Array.isArray(j?.['@graph']) ? j['@graph'] : [j];
        for (const node of graph) {
          const list = node?.mainEntity?.itemListElement || (node?.['@type'] === 'ItemList' ? node.itemListElement : null);
          if (Array.isArray(list) && list.length > 0 && list[0]?.item?.['@type'] === 'Car') {
            return list;
          }
        }
      } catch {}
    }
    return [];
  };
  let rows = [];
  let winningUrl = null;
  const stage1Deadline = t0 + 10600;
  for (const u of urls) {
    if (Date.now() > stage1Deadline - 700) break;
    const res = await fetchTextFast(u, { timeoutMs: 5600, retries: 0, priority: 'high', deadlineMs: stage1Deadline });
    if (!res.ok || !res.text) continue;
    const found = parseAvGraph(res.text);
    if (found.length > 0) {
      rows = found;
      winningUrl = u;
      break;
    }
  }
  if (winningUrl && rows.length >= 18 && Date.now() < stage1Deadline - 1800) {
    const r2 = await fetchTextFast(`${winningUrl}?page=2`, { timeoutMs: 4600, retries: 0, priority: 'page2', deadlineMs: stage1Deadline });
    if (r2.ok && r2.text) {
      const seen = new Set(rows.map((x) => x.item?.url).filter(Boolean));
      for (const x of parseAvGraph(r2.text)) {
        const u = x.item?.url;
        if (u && !seen.has(u)) { seen.add(u); rows.push(x); }
      }
    }
  }
  if (rows.length === 0) return { marketplace: 'autovia.sk', tookMs: Date.now() - t0, count: 0, top3: [], listings: [] };

  let listings = rows
    .map((el, idx) => {
      const it = el?.item || el;
      const priceEur = Math.round(Number(it?.offers?.price || 0));
      if (!priceEur || priceEur < 500) return null;
      const title = String(it.name || '').replace(/\s+/g, ' ').trim();
      const id = String(it.url || '').match(/\/([A-Za-z0-9_-]{6,})\/?$/)?.[1] || String(idx + 1);
      const year = parseYear(it.vehicleModelDate || it.description || title);
      const mileageKm = Number(it.mileageFromOdometer?.value || 0) || null;
      const kw = Number(it.vehicleEngine?.enginePower?.value || it.vehicleEngine?.enginePower || 0);
      const powerHp = kw > 0 ? Math.round(kw * 1.35962) : null;
      const cc = Number(it.vehicleEngine?.engineDisplacement?.value || it.vehicleEngine?.engineDisplacement || 0) || null;
      const crashed = detectDamagedOrSalvage(`${title} ${it.description || ''}`);
      const loc = it.seller?.address?.addressLocality || '';
      return {
        marketplace: 'autovia.sk',
        country: 'SK',
        id: `sk-av-${id}`,
        title,
        variant: null,
        bodyType: it.bodyType || null,
        year,
        registration: year ? String(year) : null,
        priceEur,
        priceFormatted: `€ ${priceEur.toLocaleString('en-US')}`,
        negotiable: false,
        mileageKm,
        mileageFormatted: mileageKm ? `${mileageKm.toLocaleString('en-US')} km` : null,
        powerHp,
        cc: cc && cc >= 500 ? cc : null,
        fuelType: it.vehicleEngine?.fuelType || null,
        gearbox: it.vehicleTransmission || null,
        sellerType: it.seller?.['@type'] === 'Organization' ? 'Dealer' : 'Private',
        sellerName: it.seller?.name || 'Autovia.sk Seller',
        location: loc ? `${loc}, Slovakia` : 'Slovakia',
        inspectedBadge: false,
        accidentFree: !crashed,
        crashed,
        damaged: crashed,
        thumbnail: it.image?.url || (typeof it.image === 'string' ? it.image : null),
        url: it.url || winningUrl,
      };
    })
    .filter(Boolean)
    .filter((x) => isRelevantVehicleListing(x, query));

  if (minYear) listings = listings.filter((x) => !x.year || x.year >= Number(minYear));
  if (maxPrice) listings = listings.filter((x) => !x.priceEur || x.priceEur <= Number(maxPrice));
  if (maxKm) listings = listings.filter((x) => !x.mileageKm || x.mileageKm <= Number(maxKm));
  const ranked = scoreAndRankListings(listings, query);
  return { marketplace: 'autovia.sk', tookMs: Date.now() - t0, count: ranked.length, top3: ranked.slice(0, 3), listings: ranked };
}

/**
 * Unified Search across all active European marketplaces (dynamic PORTAL_CATALOG),
 * computing Greek Customs & Landed Price (ν. 5222/2025 + ν. 5313/2026) on every listing.
 */
// Portals that natively expose structured VINs or high-frequency VIN fields.
// (coches.com intentionally sets registration.vin=null and exposes license plates instead.)
const VIN_CAPABLE_PORTALS = new Set([
  'sauto.cz',
  'autobazar.eu',
  'largus.fr',
  'fr.renew.auto',
  'de.renew.auto',
  'it.renew.auto',
  'es.renew.auto',
  'nl.renew.auto',
  'fr-be.renew.auto',
  'at.renew.auto',
  'ro.renew.auto',
  'instamotion.com',
  'autohus.de',
  'vroom.be',
  'blocket.se',
  'riddermarkbil.se',
  'dba.dk',
  'olx.pl',
  'olx.ro',
  'olx.pt',
  'olx.bg',
  'aaaauto.cz',
  'aaaauto.sk',
  'aaaauto.pl',
  'dasweltauto.at',
  'dasweltauto.cz',
  'dasweltauto.sk',
  'dasweltauto.ro',
  'dasweltauto.hu',
  'dasweltauto.hr',
  'dasweltauto.si',
  'dasweltauto.bg',
  'auto.bazos.cz',
  'auto.bazos.sk',
  'autodiiler.ee',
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

export const PORTAL_CATALOG = [
  // Greece (5 Zero-WAF Domestic GR Live Portals — Zero car.gr 403 / Zero Snapshots!)
  { id: 'xe.gr', label: 'GR — xe.gr (Live Χρυσή Ευκαιρία)', country: 'GR', badge: 'Live GR', keys: ['xegr', 'xe.gr'], fn: searchXeGr },
  { id: 'automarin.gr', label: 'GR — automarin.gr (Live GR Dealer)', country: 'GR', badge: 'Live GR', keys: ['automarin', 'automarin.gr'], fn: searchAutomarinGr },
  { id: 'stock-center.gr', label: 'GR — stock-center.gr (Autohellas/Hertz GR)', country: 'GR', badge: 'Live GR', keys: ['stockcenter', 'stock-center.gr'], fn: searchStockCenterGr },
  { id: 'sfakianakis-epiloges.gr', label: 'GR — sfakianakis-epiloges.gr (Live GR)', country: 'GR', badge: 'Live GR', keys: ['sfakianakis', 'sfakianakis-epiloges.gr'], fn: searchSfakianakisGr },
  { id: 'autodeal.one', label: 'GR — autodeal.one (Live GR JSON)', country: 'GR', badge: 'Live GR', keys: ['autodeal', 'autodeal.one'], fn: searchAutodealGr },
  // Pan-EU (Strictly EU-27 filtered — zero UK/CH/NO!)
  { id: 'autoscout24.com', label: 'EU-27 — AutoScout24', country: 'EU', badge: 'EU-27 + Detail VINs', keys: ['autoscout24', 'autoscout24.com'], fn: searchAutoScout24 },
  { id: 'carvago.com', label: 'EU-27 — Carvago Certified', country: 'EU', badge: 'EU-27 Certified', keys: ['carvago', 'carvago.com'], fn: searchCarvagoEu },
  // Germany (DE — Zero-WAF incl. AutoBild mobile.de Affiliate 961k + PKW 115k + Instamotion VINs!)
  { id: 'autobild.de', label: 'DE — autobild.de (mobile.de 961k Feed)', country: 'DE', badge: 'mobile.de Feed', keys: ['autobild', 'autobild.de'], fn: searchAutoBildDe },
  { id: 'pkw.de', label: 'DE — pkw.de (115k DE JSON API)', country: 'DE', badge: 'DE JSON', keys: ['pkw', 'pkw.de'], fn: searchPkwDe },
  { id: 'instamotion.com', label: 'DE — instamotion.com (DE Certified + VINs)', country: 'DE', badge: 'DE + VINs', keys: ['instamotion', 'instamotion.com'], fn: searchInstamotionDe },
  { id: 'autohus.de', label: 'DE — autohus.de (DAT Autohus 100% VINs)', country: 'DE', badge: '100% VINs', keys: ['autohus', 'autohus.de'], fn: searchAutohusDe },
  { id: 'autohero.de', label: 'DE — autohero.de (Certified DE)', country: 'DE', badge: 'DE Certified', keys: ['autoherode', 'autohero.de'], fn: searchAutoHeroDe },
  { id: 'de.renew.auto', label: 'DE — de.renew.auto (100% VINs)', country: 'DE', badge: '100% VINs', keys: ['renewde', 'de.renew.auto'], fn: searchRenewAutoDe },
  { id: 'kleinanzeigen.de', label: 'DE — kleinanzeigen.de (Live DE + VINs)', country: 'DE', badge: 'DE + VINs', keys: ['kleinanzeigen', 'kleinanzeigen.de'], fn: searchKleinanzeigenDe },
  // France (FR)
  { id: 'largus.fr', label: "FR — L'Argus (100% Search VINs)", country: 'FR', badge: '100% VINs', keys: ['largus', 'largus.fr'], fn: searchLArgusFr },
  { id: 'fr.renew.auto', label: 'FR — fr.renew.auto (100% VINs)', country: 'FR', badge: '100% VINs', keys: ['renewfr', 'fr.renew.auto'], fn: searchRenewAutoFr },
  { id: 'autohero.fr', label: 'FR — autohero.fr (Certified FR)', country: 'FR', badge: 'FR Certified', keys: ['autoherofr', 'autohero.fr'], fn: searchAutoHeroFr },
  { id: 'paruvendu.fr', label: 'FR — paruvendu.fr (France #2 Live)', country: 'FR', badge: 'FR #2 Market', keys: ['paruvendu', 'paruvendu.fr'], fn: searchParuVenduFr },
  { id: 'autouncle.fr', label: 'FR — autouncle.fr', country: 'FR', badge: 'FR Aggregator', keys: ['autounclefr', 'autouncle.fr'], fn: searchAutoUncleFr },
  // Netherlands (NL — RDW 8-Table Plates)
  { id: 'autotrack.nl', label: 'NL — autotrack.nl (RDW Plates)', country: 'NL', badge: 'RDW Plates', keys: ['autotrack', 'autotrack.nl'], fn: searchAutoTrackNl },
  { id: 'viabovag.nl', label: 'NL — viabovag.nl (BOVAG + RDW Plates)', country: 'NL', badge: 'RDW Plates', keys: ['viabovag', 'viabovag.nl'], fn: searchViaBovagNl },
  { id: 'autotrader.nl', label: 'NL — autotrader.nl (RDW Plates)', country: 'NL', badge: 'RDW Plates', keys: ['autotrader', 'autotrader.nl'], fn: searchAutoTraderNl },
  { id: 'marktplaats.nl', label: 'NL — marktplaats.nl (RDW)', country: 'NL', badge: 'RDW Plates', keys: ['marktplaats', 'marktplaats.nl'], fn: searchMarktplaatsNl },
  { id: 'gaspedaal.nl', label: 'NL — gaspedaal.nl', country: 'NL', badge: 'NL Aggregator', keys: ['gaspedaal', 'gaspedaal.nl'], fn: searchGaspedaalNl },
  { id: 'autouncle.nl', label: 'NL — autouncle.nl', country: 'NL', badge: 'NL Aggregator', keys: ['autounclenl', 'autouncle.nl'], fn: searchAutoUncleNl },
  { id: 'autohero.nl', label: 'NL — autohero.nl (Certified NL)', country: 'NL', badge: 'NL Certified', keys: ['autoheronl', 'autohero.nl'], fn: searchAutoHeroNl },
  { id: 'nl.renew.auto', label: 'NL — nl.renew.auto (100% VINs)', country: 'NL', badge: '100% VINs', keys: ['renewnl', 'nl.renew.auto'], fn: searchRenewAutoNl },
  // Belgium (BE — Car-Pass VHR)
  { id: '2dehands.be', label: 'BE — 2dehands.be (Car-Pass)', country: 'BE', badge: 'Car-Pass', keys: ['2dehands', '2dehands.be'], fn: search2dehandsBe },
  { id: '2ememain.be', label: 'BE — 2ememain.be (FR Car-Pass)', country: 'BE', badge: 'Car-Pass', keys: ['2ememain', '2ememain.be'], fn: search2ememainBe },
  { id: 'vroom.be', label: 'BE — vroom.be (Car-Pass + VINs)', country: 'BE', badge: 'Car-Pass + VINs', keys: ['vroom', 'vroom.be'], fn: searchVroomBe },
  { id: 'cardoen.be', label: 'BE — cardoen.be (Belgium Supermarket)', country: 'BE', badge: 'BE Dealer', keys: ['cardoen', 'cardoen.be'], fn: searchCardoenBe },
  { id: 'autohero.be', label: 'BE — autohero.be (Certified BE)', country: 'BE', badge: 'BE Certified', keys: ['autoherobe', 'autohero.be'], fn: searchAutoHeroBe },
  { id: 'fr-be.renew.auto', label: 'BE — fr-be.renew.auto (100% VINs)', country: 'BE', badge: '100% VINs', keys: ['renewbe', 'fr-be.renew.auto'], fn: searchRenewAutoBe },
  // Austria (AT — Zero-WAF)
  { id: 'dasweltauto.at', label: 'AT — dasweltauto.at (100% VINs)', country: 'AT', badge: '100% VINs', keys: ['dasweltautoat', 'dasweltauto.at'], fn: searchDasWeltAutoAt },
  { id: 'at.renew.auto', label: 'AT — at.renew.auto (100% VINs)', country: 'AT', badge: '100% VINs', keys: ['renewat', 'at.renew.auto'], fn: searchRenewAutoAt },
  { id: 'autohero.at', label: 'AT — autohero.at (Certified AT)', country: 'AT', badge: 'AT Certified', keys: ['autoheroat', 'autohero.at'], fn: searchAutoHeroAt },
  { id: 'gebrauchtwagen.at', label: 'AT — gebrauchtwagen.at', country: 'AT', badge: 'AT Market', keys: ['gebrauchtwagenat', 'gebrauchtwagen.at'], fn: searchGebrauchtwagenAt },
  { id: 'autouncle.at', label: 'AT — autouncle.at', country: 'AT', badge: 'AT Aggregator', keys: ['autouncleat', 'autouncle.at'], fn: searchAutoUncleAt },
  // Italy (IT) & Spain (ES — Zero-WAF Cloud-Verified Portals; AutoScout24 EU also queries IT & ES slices)
  { id: 'automobile.it', label: 'IT — automobile.it', country: 'IT', badge: 'IT Market', keys: ['automobileit', 'automobile.it'], fn: searchAutomobileIt },
  { id: 'autohero.it', label: 'IT — autohero.it (Certified IT)', country: 'IT', badge: 'IT Certified', keys: ['autoheroit', 'autohero.it'], fn: searchAutoHeroIt },
  { id: 'it.renew.auto', label: 'IT — it.renew.auto (100% VINs)', country: 'IT', badge: '100% VINs', keys: ['renewit', 'it.renew.auto'], fn: searchRenewAutoIt },
  { id: 'coches.com', label: 'ES — coches.com (ES Plates)', country: 'ES', badge: 'ES Plates', keys: ['coches', 'coches.com'], fn: searchCochesCom },
  { id: 'ocasionplus.com', label: 'ES — ocasionplus.com (100% ES Plates)', country: 'ES', badge: 'ES Plates', keys: ['ocasionplus', 'ocasionplus.com'], fn: searchOcasionPlusEs },
  { id: 'hrmotor.com', label: 'ES — hrmotor.com (ES Dealer + Plates)', country: 'ES', badge: 'ES Plates', keys: ['hrmotor', 'hrmotor.com'], fn: searchHrMotorEs },
  { id: 'autohero.es', label: 'ES — autohero.es (Certified ES)', country: 'ES', badge: 'ES Certified', keys: ['autoheroes', 'autohero.es'], fn: searchAutoHeroEs },
  { id: 'es.renew.auto', label: 'ES — es.renew.auto (100% VINs)', country: 'ES', badge: '100% VINs', keys: ['renewes', 'es.renew.auto'], fn: searchRenewAutoEs },
  // Sweden (SE — Car.info Registry), Denmark (DK — DMR Registry) & Finland (FI)
  { id: 'blocket.se', label: 'SE — blocket.se (VINs + SE Reg)', country: 'SE', badge: 'VINs + SE Reg', keys: ['blocket', 'blocket.se'], fn: searchBlocketSe },
  { id: 'riddermarkbil.se', label: 'SE — riddermarkbil.se (100% VINs + SE Reg)', country: 'SE', badge: '100% VINs', keys: ['riddermark', 'riddermarkbil', 'riddermarkbil.se'], fn: searchRiddermarkBilSe },
  { id: 'autohero.se', label: 'SE — autohero.se (Certified SE)', country: 'SE', badge: 'SE Certified', keys: ['autoherose', 'autohero.se'], fn: searchAutoHeroSe },
  { id: 'bytbil.com', label: 'SE — bytbil.com (SE Reg → VINs)', country: 'SE', badge: 'SE Reg → VINs', keys: ['bytbil', 'bytbil.com'], fn: searchBytbilSe },
  { id: 'autouncle.se', label: 'SE — autouncle.se', country: 'SE', badge: 'SE Aggregator', keys: ['autounclese', 'autouncle.se'], fn: searchAutoUncleSe },
  { id: 'dba.dk', label: 'DK — dba.dk (VINs + DK DMR)', country: 'DK', badge: 'VINs + DK DMR', keys: ['dba', 'dba.dk'], fn: searchDbaDk },
  { id: 'autouncle.dk', label: 'DK — autouncle.dk', country: 'DK', badge: 'DK Aggregator', keys: ['autouncledk', 'autouncle.dk'], fn: searchAutoUncleDk },
  { id: 'autotalli.com', label: 'FI — autotalli.com (FI Plates)', country: 'FI', badge: 'FI Plates', keys: ['autotalli', 'autotalli.com'], fn: searchAutotalliFi },
  { id: 'saka.fi', label: 'FI — saka.fi (Finland #2 + FI Plates)', country: 'FI', badge: 'FI Plates', keys: ['saka', 'saka.fi'], fn: searchSakaFi },
  { id: 'autouncle.fi', label: 'FI — autouncle.fi', country: 'FI', badge: 'FI Aggregator', keys: ['autounclefi', 'autouncle.fi'], fn: searchAutoUncleFi },
  // Baltics: Estonia (EE), Lithuania (LT) & Latvia (LV)
  { id: 'autodiiler.ee', label: 'EE — autodiiler.ee (EE VINs + Plates)', country: 'EE', badge: 'EE VINs + Plates', keys: ['autodiiler', 'autodiiler.ee'], fn: searchAutodiilerEe },
  { id: 'autoplius.lt', label: 'LT — autoplius.lt (Baltics #1)', country: 'LT', badge: 'LT #1 Market', keys: ['autoplius', 'autoplius.lt'], fn: searchAutopliusLt },
  { id: 'ss.com', label: 'LV — ss.com (Latvia #1)', country: 'LV', badge: 'LV #1 Market', keys: ['sscom', 'ss.com'], fn: searchSsComLv },
  // Ireland (IE RHD), Luxembourg (LU), Malta (MT RHD) & Cyprus (CY RHD)
  { id: 'windsor.ie', label: 'IE — windsor.ie (Ireland RHD)', country: 'IE', badge: 'IE Market', keys: ['windsor', 'windsor.ie'], fn: searchWindsorIe },
  { id: 'joeduffy.ie', label: 'IE — joeduffy.ie (IE Plates JSON)', country: 'IE', badge: 'IE Plates', keys: ['joeduffy', 'joeduffy.ie'], fn: searchJoeDuffyIe },
  { id: 'kearys.ie', label: 'IE — kearys.ie (IE Plates JSON)', country: 'IE', badge: 'IE Plates', keys: ['kearys', 'kearys.ie'], fn: searchKearysIe },
  { id: 'luxauto.lu', label: 'LU — luxauto.lu (Luxembourg #1)', country: 'LU', badge: 'LU #1 Market', keys: ['luxauto', 'luxauto.lu'], fn: searchLuxAutoLu },
  { id: 'mycar.lu', label: 'LU — mycar.lu (Luxembourg #2)', country: 'LU', badge: 'LU Market', keys: ['mycar', 'mycar.lu'], fn: searchMyCarLu },
  { id: 'maltapark.com', label: 'MT — maltapark.com (Malta #1 RHD)', country: 'MT', badge: 'MT #1 Market', keys: ['maltapark', 'maltapark.com'], fn: searchMaltaParkMt },
  { id: 'autotrader.com.cy', label: 'CY — autotrader.com.cy (Cyprus RHD)', country: 'CY', badge: 'CY Market', keys: ['autotradercy', 'autotrader.com.cy'], fn: searchAutotraderCy },
  // Poland (PL)
  { id: 'olx.pl', label: 'PL — olx.pl (Structured VINs)', country: 'PL', badge: 'Structured VINs', keys: ['olxpl', 'olx.pl'], fn: searchOlxPl },
  { id: 'otomoto.pl', label: 'PL — otomoto.pl (AES VINs)', country: 'PL', badge: 'Decrypted VINs', keys: ['otomoto', 'otomoto.pl'], fn: searchOtomotoPl },
  { id: 'aaaauto.pl', label: 'PL — aaaauto.pl (100% VINs)', country: 'PL', badge: '100% VINs', keys: ['aaaautopl', 'aaaauto.pl'], fn: searchAaaAutoPl },
  { id: 'motogratka.pl', label: 'PL — motogratka.pl (VINs)', country: 'PL', badge: 'VINs', keys: ['motogratka', 'motogratka.pl', 'gratka.pl'], fn: searchMotoGratkaPl },
  { id: 'sprzedajemy.pl', label: 'PL — sprzedajemy.pl (PL #3 Classifieds)', country: 'PL', badge: 'PL #3 Market', keys: ['sprzedajemy', 'sprzedajemy.pl'], fn: searchSprzedajemyPl },
  { id: 'autohero.pl', label: 'PL — autohero.pl (Certified PL)', country: 'PL', badge: 'PL Certified', keys: ['autoheropl', 'autohero.pl'], fn: searchAutoHeroPl },
  { id: 'autouncle.pl', label: 'PL — autouncle.pl', country: 'PL', badge: 'PL Aggregator', keys: ['autounclepl', 'autouncle.pl'], fn: searchAutoUnclePl },
  // Czechia (CZ)
  { id: 'sauto.cz', label: 'CZ — sauto.cz (VINs)', country: 'CZ', badge: 'VINs', keys: ['sautocz', 'sauto.cz'], fn: searchSautoCz },
  { id: 'aaaauto.cz', label: 'CZ — aaaauto.cz (100% VINs)', country: 'CZ', badge: '100% VINs', keys: ['aaaautocz', 'aaaauto.cz'], fn: searchAaaAutoCz },
  { id: 'dasweltauto.cz', label: 'CZ — dasweltauto.cz (100% VINs)', country: 'CZ', badge: '100% VINs', keys: ['dasweltautocz', 'dasweltauto.cz'], fn: searchDasWeltAutoCz },
  { id: 'auto.bazos.cz', label: 'CZ — auto.bazos.cz (VINs)', country: 'CZ', badge: 'VINs', keys: ['bazoscz', 'auto.bazos.cz'], fn: searchBazosCz },
  // Slovakia (SK)
  { id: 'autobazar.eu', label: 'SK — autobazar.eu (VINs)', country: 'SK', badge: 'VINs', keys: ['autobazar', 'autobazar.eu'], fn: searchAutobazarEu },
  { id: 'autovia.sk', label: 'SK — autovia.sk (Slovakia #2 Auto)', country: 'SK', badge: 'SK #2 Market', keys: ['autovia', 'autovia.sk'], fn: searchAutoviaSk },
  { id: 'aaaauto.sk', label: 'SK — aaaauto.sk (100% VINs)', country: 'SK', badge: '100% VINs', keys: ['aaaautosk', 'aaaauto.sk'], fn: searchAaaAutoSk },
  { id: 'dasweltauto.sk', label: 'SK — dasweltauto.sk (100% VINs)', country: 'SK', badge: '100% VINs', keys: ['dasweltautosk', 'dasweltauto.sk'], fn: searchDasWeltAutoSk },
  { id: 'auto.bazos.sk', label: 'SK — auto.bazos.sk (VINs)', country: 'SK', badge: 'VINs', keys: ['bazossk', 'auto.bazos.sk'], fn: searchBazosSk },
  // Romania (RO)
  { id: 'autovit.ro', label: 'RO — autovit.ro (AES VINs)', country: 'RO', badge: 'Decrypted VINs', keys: ['autovit', 'autovit.ro'], fn: searchAutovitRo },
  { id: 'olx.ro', label: 'RO — olx.ro (Structured VINs)', country: 'RO', badge: 'Structured VINs', keys: ['olxro', 'olx.ro'], fn: searchOlxRo },
  { id: 'dasweltauto.ro', label: 'RO — dasweltauto.ro (100% VINs)', country: 'RO', badge: '100% VINs', keys: ['dasweltautoro', 'dasweltauto.ro'], fn: searchDasWeltAutoRo },
  { id: 'ro.renew.auto', label: 'RO — ro.renew.auto (100% VINs)', country: 'RO', badge: '100% VINs', keys: ['renewro', 'ro.renew.auto'], fn: searchRenewAutoRo },
  { id: 'autouncle.ro', label: 'RO — autouncle.ro', country: 'RO', badge: 'RO Aggregator', keys: ['autounclero', 'autouncle.ro'], fn: searchAutoUncleRo },
  // Bulgaria (BG)
  { id: 'dasweltauto.bg', label: 'BG — dasweltauto.bg (100% VINs)', country: 'BG', badge: '100% VINs', keys: ['dasweltautobg', 'dasweltauto.bg'], fn: searchDasWeltAutoBg },
  { id: 'olx.bg', label: 'BG — olx.bg (Structured VINs)', country: 'BG', badge: 'Structured VINs', keys: ['olxbg', 'olx.bg'], fn: searchOlxBg },
  { id: 'mobile.bg', label: 'BG — mobile.bg', country: 'BG', badge: 'BG #1 Market', keys: ['mobilebg', 'mobile.bg'], fn: searchMobileBg },
  { id: 'auto.bg', label: 'BG — auto.bg', country: 'BG', badge: 'BG Market', keys: ['autobg', 'auto.bg'], fn: searchAutoBg },
  { id: 'cars.bg', label: 'BG — cars.bg', country: 'BG', badge: 'BG Market', keys: ['carsbg', 'cars.bg'], fn: searchCarsBg },
  // Portugal (PT)
  { id: 'standvirtual.com', label: 'PT — standvirtual.com (AES VINs)', country: 'PT', badge: 'Decrypted VINs', keys: ['standvirtual', 'standvirtual.com'], fn: searchStandvirtualPt },
  { id: 'custojusto.pt', label: 'PT — custojusto.pt (PT #2 Classifieds)', country: 'PT', badge: 'PT #2 Market', keys: ['custojusto', 'custojusto.pt'], fn: searchCustoJustoPt },
  { id: 'olx.pt', label: 'PT — olx.pt (Structured VINs)', country: 'PT', badge: 'Structured VINs', keys: ['olxpt', 'olx.pt'], fn: searchOlxPt },
  { id: 'autouncle.pt', label: 'PT — autouncle.pt', country: 'PT', badge: 'PT Aggregator', keys: ['autounclept', 'autouncle.pt'], fn: searchAutoUnclePt },
  // Hungary (HU), Croatia (HR) & Slovenia (SI)
  { id: 'dasweltauto.hu', label: 'HU — dasweltauto.hu (100% VINs)', country: 'HU', badge: '100% VINs', keys: ['dasweltautohu', 'dasweltauto.hu'], fn: searchDasWeltAutoHu },
  { id: 'dasweltauto.hr', label: 'HR — dasweltauto.hr (100% VINs)', country: 'HR', badge: '100% VINs', keys: ['dasweltautohr', 'dasweltauto.hr'], fn: searchDasWeltAutoHr },
  { id: 'index.hr', label: 'HR — index.hr (Croatia #1 Open)', country: 'HR', badge: 'HR #1 Market', keys: ['indexhr', 'index.hr'], fn: searchIndexHr },
  { id: 'auti.hr', label: 'HR — auti.hr (HR Market)', country: 'HR', badge: 'HR Market', keys: ['autihr', 'auti.hr'], fn: searchAutiHr },
  { id: 'dasweltauto.si', label: 'SI — dasweltauto.si (100% VINs)', country: 'SI', badge: '100% VINs', keys: ['dasweltautosi', 'dasweltauto.si'], fn: searchDasWeltAutoSi },
  { id: 'doberavto.si', label: 'SI — doberavto.si (AMZS + Avtolog)', country: 'SI', badge: 'AMZS SI', keys: ['doberavto', 'doberavto.si'], fn: searchDoberAvtoSi },
];

// 4 EU-27 Tier-1 portals gated strictly by datacenter IP (automatically activated ONLY when RESIDENTIAL_PROXY_URL is set!)
export const RESIDENTIAL_PROXY_PORTALS = [
  { id: 'car.gr', label: 'GR — car.gr (Greece #1 Live)', country: 'GR', badge: 'GR #1 Live', keys: ['cargr', 'car.gr'], fn: searchCarGr, insertBefore: 'xe.gr' },
  { id: 'willhaben.at', label: 'AT — willhaben.at (Austria #1 Live)', country: 'AT', badge: 'AT #1 Live', keys: ['willhaben', 'willhaben.at'], fn: searchWillhabenAt, insertBefore: 'dasweltauto.at' },
  { id: 'subito.it', label: 'IT — subito.it (Italy #2 + VINs)', country: 'IT', badge: 'IT + VINs', keys: ['subito', 'subito.it'], fn: searchSubitoIt, insertBefore: 'automobile.it' },
  { id: 'wallapop.com', label: 'ES — wallapop.com (Spain #2 Live)', country: 'ES', badge: 'ES #2 Live', keys: ['wallapop', 'wallapop.com'], fn: searchWallapopEs, insertBefore: 'coches.com' },
];

export function getActivePortalCatalog() {
  if (!isResidentialProxyEnabled()) return PORTAL_CATALOG;
  const merged = [...PORTAL_CATALOG];
  for (const rp of RESIDENTIAL_PROXY_PORTALS) {
    const idx = rp.insertBefore ? merged.findIndex((p) => p.id === rp.insertBefore) : -1;
    if (idx >= 0) merged.splice(idx, 0, rp);
    else merged.push(rp);
  }
  return merged;
}

/**
 * Strict central user-filter enforcement (minYear, maxPrice, maxKm) applied uniformly
 * across ALL 78 portals (Stage 1, post-Stage-2 detail enrichment, AND aggregation).
 * - Never lets unknown-year (`year: null`) used/oldtimer cars sneak past `minYear`
 *   (only verified brand-new unregistered stock with <=500 km / MY202x passes).
 * - Rejects classic/older generations (e.g. Corvette C1–C7 on `minYear >= 2020`, oldtimers)
 *   even if a seller entered a recent import/re-registration year.
 */
export function matchesUserFilters(item, query, { minYear = '', maxPrice = '', maxKm = '' } = {}) {
  if (!item) return false;
  const minY = Number(minYear) || 0;
  const maxP = Number(maxPrice) || 0;
  const maxK = Number(maxKm) || 0;
  if (!minY && !maxP && !maxK) return true;

  if (minY > 0) {
    const titleNorm = normalizeAscii(`${item.title || ''} ${item.variant || ''}`);
    if (minY >= 2005 && /\boldtimer\b/i.test(titleNorm)) return false;

    // Cross-check known generation boundaries for this model (prevents e.g. Corvette C3/C4/C7 with seller typo year 2022/2023)
    const parsed = parseMakeModelQuery(query || '');
    const modelGenMap =
      MODEL_GENERATION_RULES[parsed.baseModelSlug] ||
      MODEL_GENERATION_RULES[parsed.modelTokens?.[0]] ||
      null;
    if (modelGenMap) {
      let hasTooOldGen = false;
      let hasEligibleGen = false;
      for (const [gTok, gRule] of Object.entries(modelGenMap)) {
        if (gTok.length < 2) continue; // skip single-digit tokens like '7'/'8' to avoid matching '8-speed'
        const re = new RegExp(`(?<![a-z0-9])${gTok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-z0-9])`, 'i');
        if (re.test(titleNorm)) {
          if (gRule.maxYear < minY) hasTooOldGen = true;
          else hasEligibleGen = true;
        }
      }
      if (hasTooOldGen && !hasEligibleGen) return false;
    }

    // Cross-check factory VIN 10th-char model year when available (catches e.g. 2015 C7 listed with seller typo year 2025!)
    let vinFactoryYear =
      typeof item.decodedVin?.modelYear === 'number' && item.decodedVin.modelYear >= 1980 ? item.decodedVin.modelYear : 0;
    if (!vinFactoryYear && typeof item.vin === 'string' && /^[1-5][A-HJ-NPR-Z0-9]{16}$/i.test(item.vin.trim())) {
      const v = item.vin.trim().toUpperCase();
      const codes = 'ABCDEFGHJKLMNPRSTVWXY123456789';
      const idx = codes.indexOf(v[9]);
      if (idx >= 0) {
        const isPost2010 = /[A-Z]/.test(v[6]);
        vinFactoryYear = (isPost2010 ? 2010 : 1980) + idx;
      }
    }
    if (vinFactoryYear >= 1980 && vinFactoryYear < minY - 1) return false;

    let effYear =
      (typeof item.year === 'number' && item.year >= 1950 ? item.year : 0) ||
      parseYear(item.registration) ||
      vinFactoryYear ||
      parseYear(item.title) ||
      parseYear(item.variant) ||
      0;

    if (!effYear) {
      const regStr = String(item.registration || '').trim();
      const km = typeof item.mileageKm === 'number' ? item.mileageKm : null;
      const isBrandNewUnregistered =
        km !== null &&
        km <= 500 &&
        (/^-\s*\(first registration\)/i.test(regStr) ||
          /\b(?:neuwagen|brand\s*new|nuova|km\s*0|tageszulassung|nov[ey]\s+v[uo]z)\b/i.test(titleNorm) ||
          (km <= 100 && typeof item.priceEur === 'number' && item.priceEur >= 20000));
      if (isBrandNewUnregistered) {
        effYear = new Date().getFullYear();
      }
    }

    if (!effYear || effYear < minY) return false;
    if (!item.year) item.year = effYear;
  }

  if (maxP > 0) {
    if (typeof item.priceEur !== 'number' || item.priceEur <= 0 || item.priceEur > maxP) return false;
  }

  if (maxK > 0) {
    if (typeof item.mileageKm !== 'number' || item.mileageKm < 0 || item.mileageKm > maxK) return false;
  }

  return true;
}

function applyCentralFiltersToPortalResult(r, query, filters) {
  if (!r || !Array.isArray(r.listings)) return r;
  const hasFilter = Boolean(Number(filters?.minYear) || Number(filters?.maxPrice) || Number(filters?.maxKm));
  if (!hasFilter) return r;
  const filtered = r.listings.filter((x) => matchesUserFilters(x, query, filters));
  if (filtered.length === r.listings.length) return r;
  return {
    ...r,
    count: filtered.length,
    top3: filtered.slice(0, 3),
    listings: filtered,
  };
}

export function getActiveMarketplaceTasks(query, options = {}) {
  const source = (options.source || 'all').toLowerCase();
  const userFilters = { minYear: options.minYear || '', maxPrice: options.maxPrice || '', maxKm: options.maxKm || '' };
  const entries = [];

  const PORTAL_HARD_TIMEOUT_MS = 18000;
  const addSource = (matchKeys, marketName, fn) => {
    if (source === 'all' || matchKeys.includes(source)) {
      entries.push({
        marketplace: marketName,
        run: (extraOpts = {}) => {
          let lastStage1 = null;
          const wrappedStage1 = (s1) => {
            const cleanS1 = applyCentralFiltersToPortalResult(s1, query, userFilters);
            lastStage1 = cleanS1;
            if (typeof extraOpts.onStage1 === 'function') extraOpts.onStage1(cleanS1);
          };
          let timerId = null;
          const timeoutP = new Promise((resolve) => {
            timerId = setTimeout(() => {
              if (lastStage1) {
                resolve({ ...lastStage1, stage: 2, enrichingDetails: false, timedOutEnrichment: true });
              } else {
                console.warn(`[portal-timeout] ${marketName} exceeded ${PORTAL_HARD_TIMEOUT_MS / 1000}s without Stage 1`);
                resolve({
                  marketplace: marketName,
                  tookMs: PORTAL_HARD_TIMEOUT_MS,
                  count: 0,
                  top3: [],
                  listings: [],
                });
              }
            }, PORTAL_HARD_TIMEOUT_MS);
          });
          return Promise.race([
            fn(query, { ...options, ...extraOpts, ...(wrappedStage1 ? { onStage1: wrappedStage1 } : {}) }).catch((e) => {
              console.warn(`[portal-error] ${marketName}: ${e.message}`);
              return {
                marketplace: marketName,
                tookMs: 0,
                count: 0,
                top3: [],
                listings: [],
              };
            }),
            timeoutP,
          ]).then((rawRes) => {
            if (timerId) clearTimeout(timerId);
            const r = applyCentralFiltersToPortalResult(rawRes, query, userFilters);
            try {
              logPortalVinHealth(r, marketName);
            } catch {}
            return r;
          });
        },
      });
    }
  };

  for (const p of getActivePortalCatalog()) {
    addSource(p.keys, p.id, p.fn);
  }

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

export function computeAggregatePayload(query, results, t0, filters = {}) {
  const combinedRawAll = results.flatMap((r) => r.listings || []);
  const combinedEu = combinedRawAll.filter((x) => isEu27Listing(x));
  const nonEuFilteredCount = combinedRawAll.length - combinedEu.length;
  const hasFilters = Boolean(Number(filters?.minYear) || Number(filters?.maxPrice) || Number(filters?.maxKm));
  const combinedRaw = hasFilters ? combinedEu.filter((x) => matchesUserFilters(x, query, filters)) : combinedEu;
  const { deduped: combinedListings, removedCount: dedupedCount } = deduplicateListings(combinedRaw);
  const overallRanked = scoreAndRankListings(combinedListings, query);
  latestAggregatedListings = overallRanked;
  const eu27CountriesCovered = [...new Set(overallRanked.map((x) => x.country).filter((c) => EU27_COUNTRY_CODES.has(c)))].sort();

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

  const isGreekItem = (x) => x.country === 'GR' || x.marketplace === 'car.gr' || x.marketplace === 'xe.gr' || x.greekImport?.isDomesticGreek;
  // Strictly LIVE Greek listings only (zero static snapshots / zero fallbacks!)
  const grItems = overallRanked.filter((x) => (x.country === 'GR' || x.marketplace === 'car.gr' || x.marketplace === 'xe.gr') && !x.isSnapshot);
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

  const styleLabel = wantedBodyStyle === 'convertible' ? 'roadster / convertible' : wantedBodyStyle;
  const grBenchmarkNotes = [];
  if (wantedBodyStyle && grItems.length > 0 && grDomesticPrices.length === 0) {
    grBenchmarkNotes.push(
      `No Greek ad is confirmed as a ${styleLabel} (${grItems.length} Greek ad(s) found are other body styles or do not state it), so savings vs the Greek market are not shown.`
    );
  }
  const grBenchmark = {
    source: grItems.length === 0 ? 'none' : 'live',
    snapshotAsOf: null,
    listingsConsidered: grDomesticPrices.length,
    bodyStyleRequested: wantedBodyStyle,
    note: grBenchmarkNotes.join(' ') || null,
  };

  // Compact each listing's greekImport for fast network/SSE streaming (~80% payload size reduction!).
  // Full statutory breakdown (scenarios, warnings, statutoryCliffs, sensitivityDrivers) is fetched
  // on demand via /api/calculate-import (~15ms) when opening a vehicle's Dossier modal.
  const compactListings = overallRanked.map((item) => {
    applyArbitrageFields(item, grFloor, grMedian, isGreekItem(item));
    const gi = item.greekImport;
    if (!gi || typeof gi !== 'object') return item;
    const slimGi = {
      isDomesticGreek: gi.isDomesticGreek,
      isExactValuation: gi.isExactValuation,
      isSalvageOrDamaged: gi.isSalvageOrDamaged,
      registrationBanned: gi.registrationBanned,
      category: gi.category,
      categoryLabel: gi.categoryLabel,
      originCountry: gi.originCountry,
      originCountryName: gi.originCountryName,
      cc: gi.cc,
      co2: gi.co2,
      co2Cycle: gi.co2Cycle,
      fuel: gi.fuel,
      body: gi.body,
      seats: gi.seats,
      gvwKg: gi.gvwKg,
      euroLabel: gi.euroLabel,
      listPriceEur: gi.listPriceEur,
      listPriceSource: gi.listPriceSource,
      extrasEur: gi.extrasEur,
      ageDepPct: gi.ageDepPct,
      kmDepPct: gi.kmDepPct,
      taxableEur: gi.taxableEur,
      effectiveRatePct: gi.effectiveRatePct,
      registrationTaxEur: gi.registrationTaxEur,
      envTaxEur: gi.envTaxEur,
      shippingEur: gi.shippingEur,
      adminFeesEur: gi.adminFeesEur,
      roadTaxEur: gi.roadTaxEur,
      totalLandedGreeceEur: gi.totalLandedGreeceEur,
      vatRegime: gi.vatRegime,
      vatRegimeLabel: gi.vatRegimeLabel,
      regTaxRange: gi.regTaxRange,
      landedRange: gi.landedRange,
      listPriceRange: gi.listPriceRange,
      extrasRange: gi.extrasRange
        ? {
            low: gi.extrasRange.low,
            mid: gi.extrasRange.mid,
            high: gi.extrasRange.high,
            detectedItems: (gi.extrasRange.detectedItems || []).map((di) => ({ id: di.id, label: di.label, mid: di.mid })),
          }
        : undefined,
    };
    return { ...item, greekImport: slimGi };
  });

  const bodyStyleSummary = wantedBodyStyle
    ? {
        requested: wantedBodyStyle,
        confirmed: compactListings.filter((x) => x.bodyStyleMatch === 'confirmed').length,
        unconfirmed: compactListings.filter((x) => x.bodyStyleMatch === 'unconfirmed').length,
      }
    : null;

  return {
    query,
    lawVersion: LAW_VERSION,
    fxRatesAsOf,
    totalWallClockMs: Date.now() - t0,
    totalListingsReturned: compactListings.length,
    dedupedCount,
    eu27StrictMode: true,
    nonEuFilteredCount,
    eu27CountriesCovered,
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
          },
        ];
      })
    ),
    bestOverallAcrossEuropeTop5: compactListings.slice(0, 5),
    listings: compactListings,
  };
}

export async function searchAllMarketplaces(query, options = {}) {
  const t0 = Date.now();
  // Do NOT block 54 pure-HTTP EU-27 portals waiting for car.gr Chromium cold-start!
  const entries = getActiveMarketplaceTasks(query, options);
  const results = await Promise.all(entries.map((e) => e.run()));
  return computeAggregatePayload(query, results, t0, {
    minYear: options.minYear || '',
    maxPrice: options.maxPrice || '',
    maxKm: options.maxKm || '',
  });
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
      await closeResidentialProxyBrowser('cli-exit');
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

      // Enforce strict no-store/no-cache headers across HTML, SSE, search, and all API responses
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');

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
        const activeCatalog = getActivePortalCatalog();
        const proxyStatus = getResidentialProxyStatus();
        const activeChromiumCount = (isZeroChromium ? 0 : 1) + (proxyStatus.active ? 1 : 0);
        res.writeHead(200);
        res.end(
          JSON.stringify({
            status: 'ok',
            build: `v7.6-autohero-eu9-106-portals-${activeCatalog.length}-active-20-global-vin-sources`,
            cachingDisabled: true,
            eu27StrictMode: true,
            lawVersion: LAW_VERSION,
            portalCount: activeCatalog.length,
            portals: activeCatalog.map((p) => ({ id: p.id, label: p.label, country: p.country, badge: p.badge, vinCapable: VIN_CAPABLE_PORTALS.has(p.id) })),
            residentialProxy: proxyStatus,
            fxRatesAsOf,
            fxRates,
            nodeRssMb: Math.round(mem.rss / 1048576),
            nodeHeapUsedMb: Math.round(mem.heapUsed / 1048576),
            chromiumMemoryOptimization: {
              architecture:
                activeChromiumCount === 0
                  ? 'zero-chromium-native-worker-pool'
                  : proxyStatus.active && isZeroChromium
                    ? '1-tab-ultralean-residential-proxy-pool'
                    : '2-tab-cargr-chromium-pool',
              initDiagnostic: chromiumInitDiagnostic,
              carGrLastLiveStatus,
              chromiumProcesses: activeChromiumCount,
              chromiumRssMb: activeChromiumCount * 160,
              v8MaxOldSpaceMb: 384,
              physicalTabs: activeChromiumCount,
              virtualPortals: activeCatalog.length,
              rendererProcessLimit: activeChromiumCount,
              idleAutoSleepMinutes: proxyStatus.enabled ? proxyStatus.idleAutoSleepMinutes : 5,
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
            warmTabs: {
              ...Object.fromEntries(
                Object.entries(warmPages).map(([k, p]) => [k, Boolean(p && !p.isClosed())])
              ),
              residentialProxy: proxyStatus.active,
            },
          })
        );
        return;
      }

      if (reqUrl.pathname === '/api/portals') {
        const activeCatalog = getActivePortalCatalog();
        res.writeHead(200);
        res.end(
          JSON.stringify({
            ok: true,
            count: activeCatalog.length,
            residentialProxyEnabled: isResidentialProxyEnabled(),
            portals: activeCatalog.map((p) => ({
              id: p.id,
              label: p.label,
              country: p.country,
              badge: p.badge,
              vinCapable: VIN_CAPABLE_PORTALS.has(p.id),
            })),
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
        res.setHeader('Cache-Control', 'no-store');
        const vin = reqUrl.searchParams.get('vin') || '';
        const licensePlate = reqUrl.searchParams.get('plate') || '';
        const fallbackYear = reqUrl.searchParams.get('year') ? Number(reqUrl.searchParams.get('year')) : null;
        let decodeGuard = null;
        const dossier = await Promise.race([
          buildFreeVinHistoryDossier({
            vin,
            licensePlate,
            country: reqUrl.searchParams.get('country') || '',
            fallbackYear,
            activeListings: latestAggregatedListings,
          }),
          new Promise((resolve) => {
            decodeGuard = setTimeout(
              () => resolve({ ok: false, error: 'VIN registry lookup timed out — please retry.' }),
              11500
            );
          }),
        ]);
        if (decodeGuard) clearTimeout(decodeGuard);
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
        const isGr = item.country === 'GR' || item.marketplace === 'car.gr' || item.marketplace === 'xe.gr' || item.greekImport?.isDomesticGreek;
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

      if (reqUrl.pathname === '/api/vin-sweep') {
        res.setHeader('Cache-Control', 'no-store');
        let targets = [];
        if (req.method === 'POST') {
          const chunks = [];
          for await (const chunk of req) chunks.push(chunk);
          try {
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
            if (Array.isArray(body.items)) targets = body.items;
          } catch {}
        } else {
          const vin = reqUrl.searchParams.get('vin') || '';
          const plate = reqUrl.searchParams.get('plate') || '';
          const country = reqUrl.searchParams.get('country') || '';
          if (vin || plate) targets = [{ vin, licensePlate: plate, country }];
        }
        const results = await mapWithConcurrency(targets.slice(0, 60), 4, async (t) => {
          try {
            return await runPublicVinSweepItem({
              id: t.id || null,
              vin: t.vin || '',
              licensePlate: t.licensePlate || t.plate || '',
              country: t.country || '',
              fallbackYear: t.year || null,
              fallbackTitle: t.title || '',
              fallbackMake: t.make || '',
              fallbackModel: t.model || '',
              carPassUrl: t.carPassUrl || '',
              activeListings: latestAggregatedListings,
            });
          } catch (e) {
            return { ok: false, vin: t.vin || null, licensePlate: t.licensePlate || null, error: e.message };
          }
        });
        res.writeHead(200);
        res.end(JSON.stringify({ ok: true, count: results.length, results }, null, 2));
        return;
      }

      if (reqUrl.pathname === '/api/vin-sweep-stream') {
        let targets = [];
        if (req.method === 'POST') {
          const chunks = [];
          for await (const chunk of req) chunks.push(chunk);
          try {
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
            if (Array.isArray(body.items)) targets = body.items;
          } catch {}
        } else {
          // Default to all unique VINs/Plates from the latest aggregated EU-27 search!
          const seenKeys = new Set();
          for (const it of latestAggregatedListings) {
            const k = it.vin ? `v:${it.vin}` : it.licensePlate ? `p:${it.country}:${it.licensePlate}` : null;
            if (k && !seenKeys.has(k)) {
              seenKeys.add(k);
              targets.push({
                id: it.id,
                title: it.title || '',
                vin: it.vin || '',
                licensePlate: it.licensePlate || '',
                country: it.country || '',
                year: it.year || null,
                carPassUrl: it.carPassUrl || '',
              });
            }
          }
        }

        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
          'Access-Control-Allow-Origin': '*',
        });
        res.flushHeaders?.();

        let closed = false;
        req.on('close', () => { closed = true; });
        const sendEvt = (evt, data) => {
          if (closed) return;
          try { res.write(`event: ${evt}\ndata: ${JSON.stringify(data)}\n\n`); } catch { closed = true; }
        };

        const queue = targets.slice(0, 80);
        sendEvt('sweep_init', { total: queue.length });

        let completed = 0;
        let salvageAlerts = 0;
        let recallHits = 0;
        let registryMatches = 0;

        await mapWithConcurrency(queue, 4, async (t) => {
          if (closed) return;
          try {
            const sweep = await runPublicVinSweepItem({
              id: t.id || null,
              vin: t.vin || '',
              licensePlate: t.licensePlate || t.plate || '',
              country: t.country || '',
              fallbackYear: t.year || null,
              fallbackTitle: t.title || '',
              fallbackMake: t.make || '',
              fallbackModel: t.model || '',
              carPassUrl: t.carPassUrl || '',
              activeListings: latestAggregatedListings,
            });
            completed++;
            if (sweep.salvageCount > 0 || sweep.verdictLevel === 'CRITICAL') salvageAlerts++;
            if ((sweep.recallsCount || 0) > 0) recallHits++;
            if (sweep.rdwMatched || sweep.dkDmrMatched || sweep.siAvtologMatched || sweep.grOpenCarMatched || sweep.seMatched || sweep.carPassMatched) registryMatches++;
            sendEvt('sweep_item', {
              key: t.vin ? `vin:${t.vin.toUpperCase()}` : `plate:${t.country || ''}:${String(t.licensePlate || t.plate || '').replace(/[^A-Z0-9]/gi, '').toUpperCase()}`,
              itemId: t.id || null,
              completed,
              total: queue.length,
              salvageAlerts,
              recallHits,
              registryMatches,
              sweep: {
                vin: sweep.vin,
                licensePlate: sweep.licensePlate,
                verdictLevel: sweep.verdictLevel,
                verdictShort: sweep.verdictShort,
                salvageCount: sweep.salvageCount,
                stolenCount: sweep.stolenCount,
                recallsCount: sweep.recallsCount,
                criticalRecalls: sweep.criticalRecalls,
                ownerComplaintsCount: sweep.ownerComplaintsCount,
                rdwMatched: sweep.rdwMatched,
                dkDmrMatched: sweep.dkDmrMatched,
                siAvtologMatched: sweep.siAvtologMatched,
                grOpenCarMatched: sweep.grOpenCarMatched,
                seMatched: sweep.seMatched,
                carPassMatched: sweep.carPassMatched,
                sourcesCheckedCount: sweep.sourcesCheckedCount,
                totalSourcesInPipeline: sweep.totalSourcesInPipeline,
                salvagePhotosCount: sweep.salvagePhotosCount,
                salvagePhotoPreview: sweep.salvagePhotoPreview,
                auctionSummary: sweep.auctionSummary,
                registryHighlights: sweep.registryHighlights,
                checkedSources: sweep.checkedSources,
              },
            });
          } catch {
            completed++;
          }
        });

        sendEvt('sweep_done', { completed, total: queue.length, salvageAlerts, recallHits, registryMatches });
        if (!closed) res.end();
        return;
      }

      if (reqUrl.pathname === '/api/deep-research') {
        res.setHeader('Cache-Control', 'no-store');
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
        const openRouterKey = reqUrl.searchParams.get('openRouterKey') || process.env.OPENROUTER_API_KEY || '';
        const openRouterModel = reqUrl.searchParams.get('openRouterModel') || 'deepseek/deepseek-v4.1-flash';
        let researchGuard = null;
        const report = await Promise.race([
          runDeepVehicleResearch({
            vin,
            licensePlate,
            url: targetUrl,
            item: itemObj,
            activeListings: latestAggregatedListings,
            browserContext: null,
            openRouterKey,
            openRouterModel,
          }),
          new Promise((resolve) => {
            researchGuard = setTimeout(
              () => resolve({ ok: false, error: 'Worldwide VIN history scan exceeded 12s deadline — click Re-Scan Sources to retry.' }),
              12000
            );
          }),
        ]);
        if (researchGuard) clearTimeout(researchGuard);
        res.writeHead(report?.ok ? 200 : 504);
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
          listPriceEur: params.itemListPriceEur ? Number(params.itemListPriceEur) : undefined,
          decodedVin,
          category: params.category || undefined,
          priceEur: Number(params.priceEur || params.price || 45000),
          country: params.country || params.origin || 'DE',
          year: Number(params.year || decodedVin?.modelYear || 2018),
          registration: params.registration || '',
          registrationFullDate: params.registrationFullDate || undefined,
          crashed: params.crashed === '1' || params.crashed === 'true',
          damaged: params.crashed === '1' || params.crashed === 'true',
          marginScheme: params.marginScheme === '1' || params.marginScheme === 'true',
          vatDeductible: params.vatDeductible === '1' || params.vatDeductible === 'true',
          euroClass: params.euroClass || undefined,
          bodyType: params.bodyType || undefined,
          mileageKm: params.mileageKm !== undefined && params.mileageKm !== '' ? Number(params.mileageKm) : (params.km !== undefined && params.km !== '' ? Number(params.km) : null),
          co2: params.co2 !== undefined && params.co2 !== '' ? Number(params.co2) : decodedVin?.co2Gkm || undefined,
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
          mileageKm: params.mileageKm !== undefined && params.mileageKm !== '' ? Number(params.mileageKm) : undefined,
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
        const calc = calculateGreekImport(mockItem, params.q || resolvedTitle, overrides);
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

        // Do NOT block all 54 pure-HTTP EU-27 portals on Chromium cold-start; searchCarGr warms lazily on its own task!

        const resultsByMarket = new Map();
        const stage2DoneSet = new Set();
        let lastPartialEmitAt = 0;
        let hasEmittedFirstData = false;
        const PARTIAL_EMIT_MIN_INTERVAL_MS = 1800;

        // Throttled SSE payload emitter: avoids serializing/sending 50-100MB of duplicate partialPayloads
        // across 55 concurrent portals while keeping live progress instant (~180B ticks for empty/rapid portals).
        const emitPortalUpdate = (r, stage, enrichingDetails) => {
          if (clientClosed || streamEnded) return;
          const list = r.listings || [];
          const vinsCount = stage === 2 ? list.filter((x) => x.vin).length : 0;
          const platesCount = stage === 2 ? list.filter((x) => x.licensePlate).length : 0;
          const now = Date.now();
          const hasData = list.length > 0;
          const shouldIncludePayload =
            hasData && (!hasEmittedFirstData || now - lastPartialEmitAt >= PARTIAL_EMIT_MIN_INTERVAL_MS);

          let partial = null;
          if (shouldIncludePayload) {
            hasEmittedFirstData = true;
            lastPartialEmitAt = now;
            partial = computeAggregatePayload(q, Array.from(resultsByMarket.values()), t0, { minYear, maxPrice, maxKm });
            if (enrichingDetails && partial.marketplaces[r.marketplace]) {
              partial.marketplaces[r.marketplace].enrichingDetails = true;
            }
          }

          sendEvent('portal', {
            marketplace: r.marketplace,
            stage,
            enrichingDetails,
            tookMs: r.tookMs,
            count: r.count,
            vinsExtracted: vinsCount,
            platesExtracted: platesCount,
            error: r.error || null,
            completedPortals: stage2DoneSet.size,
            stage1LoadedPortals: resultsByMarket.size,
            totalPortals: entries.length,
            partialPayload: partial,
          });
        };

        const allTasksPromise = Promise.all(
          entries.map(async (entry) => {
            const r = await entry.run({
              onStage1: (stage1Res) => {
                if (stage2DoneSet.has(entry.marketplace) || clientClosed || streamEnded) return;
                resultsByMarket.set(entry.marketplace, stage1Res);
                emitPortalUpdate(stage1Res, 1, true);
              },
            });

            if (clientClosed || streamEnded) return;
            stage2DoneSet.add(r.marketplace);
            resultsByMarket.set(r.marketplace, r);
            emitPortalUpdate(r, 2, false);
          })
        );

        // Hard 22s overall SSE deadline so complete ALWAYS arrives cleanly well before client watchdog
        await Promise.race([
          allTasksPromise,
          new Promise((r) => setTimeout(r, 22000)),
        ]);

        const finalPayload = computeAggregatePayload(q, Array.from(resultsByMarket.values()), t0, { minYear, maxPrice, maxKm });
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
    const activeCatalog = getActivePortalCatalog();
    const proxyCfg = parseResidentialProxyConfig();
    console.log(
      `[Server] ${activeCatalog.length}-Marketplace EU Dashboard & Greek Customs Calculator live at http://0.0.0.0:${PORT}` +
        (proxyCfg ? ` (residential proxy scoped to 4 portals via ${proxyCfg.host}:${proxyCfg.port})` : ' (direct-only zero-WAF mode)')
    );
    refreshLiveFxRates(true).catch(() => {});
    prewarmEuSafetyGate();
    prewarmGermanKbaRecalls();
    const isCloudLinux = process.platform === 'linux' && !process.env.DISPLAY;
    if (!isCloudLinux || process.env.ENABLE_CARGR_CLOUD === '1') {
      ensureWarmSessions().catch((err) => {
        console.error('[WarmSessions] Initial warm-up error:', err.message);
      });
    } else {
      console.log(
        proxyCfg
          ? '[WarmSessions] Hybrid Cloud mode: 74 portals pure-HTTP direct + 4 portals lazy ultra-lean residential proxy (0.7KB boot on first search).'
          : '[WarmSessions] Pure-HTTP zero-WAF Cloud Linux mode active — zero headless Chromium RAM overhead.'
      );
    }
  });

  const gracefulShutdown = async (sig) => {
    console.log(`[Server] Received ${sig}, shutting down cleanly...`);
    await closeResidentialProxyBrowser(sig);
    if (browser) {
      try { await browser.close(); } catch {}
    }
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2500).unref();
  };
  process.on('SIGINT', () => gracefulShutdown('SIGINT'));
  process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
}
