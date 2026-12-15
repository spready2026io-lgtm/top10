#!/usr/bin/env node
'use strict';

/**
 * fetch-holdings.js
 * Fetches ETF holdings for 15 ETFs via public JSON/CSV/Excel APIs.
 *
 * Providers and methods:
 *   iShares  (ARTY, BAI, SOXX, IGV, IDEF, BILT) — Blackrock varnish JSON API
 *   Invesco  (IGPT, PSI, PTF, PBD, PBW, PRN) — dng-api.invesco.com JSON
 *   Invesco  (QQQ)                    — dng-api ticker-based JSON
 *   ARK      (ARKK)                   — public daily CSV
 *   Alger    (ALAI)                   — public daily CSV (with fallback)
 *   SPDR     (XSD)                    — public daily Excel
 *
 * Each holding is { ticker, name, weight } plus `shares` when the source
 * publishes a share count (most do). Shares feed scripts/build-moves.js, the
 * day-over-day buy/sell engine behind The Daily Conviction email. The output
 * also carries `meta[etf] = { src, total? }` so that engine can tell which
 * source produced a list and whether the list is complete or a top-N slice.
 */

const fs   = require('fs');
const path = require('path');
const XLSX = require('xlsx');

const OUT_PATH = path.join(__dirname, '..', 'lib', 'holdings-raw.json');
const SCAN_ERRORS_PATH = path.join(__dirname, '..', 'lib', 'scan-errors.json');

// Network failures captured during this run (url + final error message). Mapped
// to tickers at the end so the scan report can show WHY an ETF dropped
// (HTTP 403 = IP block, timeout = transient, etc.).
const fetchFailures = [];

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// Parse a share count like "1,089,007", "67683.00000000" or 7067090. Returns
// undefined when the cell holds nothing usable, so the field is simply omitted.
function parseShares(v) {
  if (v === null || v === undefined) return undefined;
  const n = typeof v === 'number' ? v : parseFloat(String(v).replace(/[",$\s]/g, ''));
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

// Attach a parsed share count to a holding only when one exists.
function withShares(h, raw) {
  const sh = parseShares(raw);
  if (sh !== undefined) h.shares = sh;
  return h;
}

// One row per stock per fund. An issuer can list a position in several lots:
// on 2026-12-15 iShares gave BAI's Anthropic as one listed line and 11 lock-up
// lots, all under ANT, and scoreTheme counts a fund once per row, so one fund
// would have read as 12 holders. Lots of the same company are summed, as toRows
// does in build-moves.js. Two companies sharing a ticker are told apart by the
// first word of the name and left as they are.
const companyKey = name => String(name || '').trim().split(/[^A-Za-z0-9]+/)[0].toUpperCase();

function foldLots(holdings) {
  const byStock = new Map();
  for (const h of holdings) {
    const key = `${h.ticker}|${companyKey(h.name)}`;
    if (!byStock.has(key)) byStock.set(key, []);
    byStock.get(key).push(h);
  }
  return [...byStock.values()].map(lots => {
    if (lots.length === 1) return lots[0];
    const main = lots.reduce((a, b) => (b.weight > a.weight ? b : a));
    const out = { ...main, weight: parseFloat(lots.reduce((s, h) => s + h.weight, 0).toFixed(4)) };
    // A share count is the whole position or nothing: one lot without a count
    // would make the sum read as a smaller holding.
    if (lots.every(h => h.shares > 0)) out.shares = lots.reduce((s, h) => s + h.shares, 0);
    else delete out.shares;
    return out;
  });
}

// Per-ETF flag for sources that serve only a top-N slice of the fund
// (StockAnalysis serves the top 25). Lets the moves engine avoid reading
// "fell out of the top 25" as "sold the whole position".
const SOURCE_TRUNCATED = {};

// Share of this script's fund list that must come back for its output to be
// written. A normal CI day misses 7 of 101 (QQQ and the six Invesco funds
// fetch-holdings-playwright.js picks up; Wedbush's two were also missing
// 2026-10-15 to 2026-11-13, until its reader moved to the JSON feed), so
// 0.8 (81) leaves room for a bad day at one issuer and none
// for losing StockAnalysis, which serves 70 of the 101.
const MIN_FETCHED_SHARE = 0.8;

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36';

// Fetch with retry. Datacenter IPs (GitHub Actions) occasionally get a one-off
// WAF block, rate-limit, or network blip from a provider. Without retries a
// single failure drops that ETF for the whole day. A couple of backed-off
// retries recover it. Body is read by the caller, so we return the Response only
// on success and make a fresh request each attempt.
async function fetchWithRetry(url, headers = {}, attempts = 3) {
  let lastErr;
  for (let i = 1; i <= attempts; i++) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': UA, ...headers } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res;
    } catch (e) {
      lastErr = e;
      if (i < attempts) {
        console.warn(`    retry ${i}/${attempts - 1} for ${url} (${e.message})`);
        await sleep(1500 * i);
      }
    }
  }
  fetchFailures.push({ url, error: lastErr.message });
  throw lastErr;
}

async function fetchJSON(url, headers = {}) {
  const res = await fetchWithRetry(url, headers);
  return res.json();
}

async function fetchBuf(url, headers = {}) {
  const res = await fetchWithRetry(url, headers);
  return Buffer.from(await res.arrayBuffer());
}

async function fetchText(url, headers = {}) {
  const res = await fetchWithRetry(url, headers);
  return res.text();
}

function isEquityTicker(t) {
  return typeof t === 'string' && /^[A-Z]{1,5}$/.test(t.trim());
}

function parseCSVLine(line) {
  const result = [];
  let cur = '', inQ = false;
  for (const c of line) {
    if (c === '"') inQ = !inQ;
    else if (c === ',' && !inQ) { result.push(cur.trim()); cur = ''; }
    else cur += c;
  }
  result.push(cur.trim());
  return result;
}

// ── iShares (Blackrock varnish JSON API) ─────────────────────────────────────

const ISHARES_ETFS = [
  { ticker: 'ARTY', id: '297905' },
  { ticker: 'BAI',  id: '339081' },
  { ticker: 'SOXX', id: '239705' },
  { ticker: 'IGV',  id: '239771' },
  { ticker: 'IDEF', id: '343529' },  // iShares Defense Industrials Active ETF
  { ticker: 'BILT', id: '345073' },  // iShares Infrastructure Active ETF
];

// iShares gives a foreign listing its local code, and everything downstream
// reads a ticker as the US one. IDEF holds Airbus (AIR in Paris) and AAR (AIR in
// New York), so until 2026-12-15 the boards showed "AIRBUS GROUP, 2 funds" at
// AAR's price. A foreign row is dropped when a different company in the same
// fund holds that ticker on a US exchange, or when its ISIN is listed here. The
// list keeps Airbus out on the day AAR leaves the fund.
const FOREIGN_NAMESAKES = { NL0000235190: 'Airbus; AIR in New York is AAR' };

const isUSExchange = e => /^(nasdaq|nyse|new york|cboe)/i.test(e || '') && !/euronext/i.test(e);
const isUnlisted   = e => /^no market/i.test(e || '');

// rows: { holding, exchange, isin } as iShares lists them.
function dropForeignNamesakes(rows, etf) {
  const usName = new Map(rows.filter(r => isUSExchange(r.exchange)).map(r => [r.holding.ticker, companyKey(r.holding.name)]));
  return rows.filter(({ holding: h, exchange, isin }) => {
    if (isUSExchange(exchange) || isUnlisted(exchange)) return true;
    const us = usName.get(h.ticker);
    const clash = isin in FOREIGN_NAMESAKES || (us !== undefined && us !== companyKey(h.name));
    if (clash) console.log(`    ${etf}: left out ${h.name} (${h.ticker} on ${exchange}), not the US company with that ticker`);
    return !clash;
  }).map(r => r.holding);
}

async function fetchIShares({ ticker, id }) {
  const url = `https://www.ishares.com/varnish-api/blk-one01-product-data/product-data/api/v2/get-product-data?appSubType=ISHARES&appType=PRODUCT_PAGE&component=holdings.all&locale=en_US&targetSite=us-ishares&portfolioId=${id}`;
  console.log(`  [iShares] ${ticker}...`);
  try {
    const d  = await fetchJSON(url, { 'Referer': `https://www.ishares.com/us/products/${id}/` });
    const dp = d.componentsByNameMap?.holdings?.containersByNameMap?.all?.dataPointsByNameMap;
    if (!dp) throw new Error('dataPointsByNameMap not found');

    const tickers = dp.ticker?.formattedValue || [];
    const names   = dp.issueName?.formattedValue || [];
    const weights = dp.holdingPercent?.formattedValue || [];
    const asset   = dp.assetClass?.formattedValue || [];
    const units   = dp.unitsHeld?.value || [];
    const exchanges = dp.exchange?.formattedValue || [];
    const isins     = dp.isin?.formattedValue || [];

    const rows = [];
    for (let i = 0; i < tickers.length; i++) {
      const t = tickers[i];
      if (!t || t === '-' || !isEquityTicker(t)) continue;
      if (asset[i] && !asset[i].toLowerCase().includes('equity')) continue;
      const w = parseFloat(weights[i]);
      if (!w || w <= 0) continue;
      rows.push({
        holding: withShares({ ticker: t, name: (names[i] || t).trim(), weight: w }, units[i]),
        exchange: exchanges[i], isin: isins[i],
      });
    }
    const holdings = dropForeignNamesakes(rows, ticker);
    console.log(`    → ${holdings.length} equity holdings`);
    return holdings;
  } catch (e) {
    console.error(`    ✗ ${e.message}`);
    return null;
  }
}

// ── Invesco (dng-api.invesco.com JSON) ───────────────────────────────────────

// CUSIP lookup (stable, publicly registered fund identifiers)
const INVESCO_ETFS = [
  { ticker: 'QQQ',  id: 'QQQ',       idType: 'ticker' },
  { ticker: 'IGPT', id: '46137V639', idType: 'cusip'  },
  { ticker: 'PSI',  id: '46137V647', idType: 'cusip'  },
  { ticker: 'PTF',  id: '46137V811', idType: 'cusip'  },
  { ticker: 'PBD',  id: '46138G847', idType: 'cusip'  },
  { ticker: 'PBW',  id: '46137V134', idType: 'cusip'  },
  { ticker: 'PRN',  id: '46137V845', idType: 'cusip'  },
  { ticker: 'SPMO', id: 'SPMO',      idType: 'ticker' },
  { ticker: 'XMMO', id: 'XMMO',      idType: 'ticker' },
];

async function fetchInvesco({ ticker, id, idType }) {
  const url = `https://dng-api.invesco.com/cache/v1/accounts/en_US/shareclasses/${id}/holdings/fund?idType=${idType}&productType=ETF`;
  console.log(`  [Invesco] ${ticker}...`);
  try {
    const d = await fetchJSON(url, {
      'Accept': 'application/json, */*',
      'Referer': 'https://www.invesco.com/',
    });
    const rows = d.holdings;
    if (!Array.isArray(rows)) throw new Error('No holdings array');

    const holdings = rows
      .filter(r => r.securityTypeCode === 'COM' || r.securityTypeName?.toLowerCase().includes('stock'))
      .filter(r => isEquityTicker(r.ticker))
      .map(r => ({
        ticker: r.ticker.trim(),
        name:   (r.issuerName || r.ticker).trim(),
        weight: parseFloat((r.percentageOfTotalNetAssets || 0).toFixed(4)),
      }))
      .filter(r => r.weight > 0);

    console.log(`    → ${holdings.length} equity holdings`);
    return holdings;
  } catch (e) {
    console.error(`    ✗ ${e.message}`);
    return null;
  }
}

// ── ARK (public daily CSV) ───────────────────────────────────────────────────

async function fetchARK() {
  const url = 'https://assets.ark-funds.com/fund-documents/funds-etf-csv/ARK_INNOVATION_ETF_ARKK_HOLDINGS.csv';
  console.log(`  [ARK] ARKK...`);
  try {
    const text = await fetchText(url);
    const rows  = text.split(/\r?\n/).map(parseCSVLine);
    const hdrs  = rows[0].map(h => h.toLowerCase().trim());
    const tIdx  = hdrs.findIndex(h => h === 'ticker');
    const nIdx  = hdrs.findIndex(h => h === 'company');
    const wIdx  = hdrs.findIndex(h => h.includes('weight'));
    const sIdx  = hdrs.findIndex(h => h === 'shares');

    const holdings = rows.slice(1)
      .filter(r => isEquityTicker(r[tIdx]))
      .map(r => withShares({ ticker: r[tIdx].trim(), name: (r[nIdx] || r[tIdx]).trim(), weight: parseFloat(r[wIdx]) || 0 }, sIdx >= 0 ? r[sIdx] : undefined))
      .filter(r => r.weight > 0);

    console.log(`    → ${holdings.length} equity holdings`);
    return holdings;
  } catch (e) {
    console.error(`    ✗ ${e.message}`);
    return null;
  }
}

// ── Alger (public daily CSV) ─────────────────────────────────────────────────

const ALGER_ETFS = [
  {
    ticker: 'ALAI',
    urls: [
      'https://www.alger.com/AlgerETFDailyHoldings/Daily_Holdings_Alger_AI_Enablers_&_Adopters_ETF.csv',
      'https://www.alger.com/AlgerETFDailyHoldings/Daily_Holdings_Alger_AI_Enablers_%26_Adopters_ETF.csv',
    ],
  },
  {
    ticker: 'CNEQ',
    urls: [
      'https://www.alger.com/AlgerETFDailyHoldings/Daily_Holdings_Alger_Concentrated_Equity_ETF.csv',
    ],
  },
];

async function fetchAlgerETF({ ticker, urls }) {
  console.log(`  [Alger] ${ticker}...`);
  for (const url of urls) {
    try {
      const text = await fetchText(url);
      const rows  = text.split(/\r?\n/).map(parseCSVLine);
      const hdrs  = rows[0].map(h => h.toLowerCase().trim());
      const tIdx  = hdrs.findIndex(h => h === 'ticker' || h === 'symbol');
      const nIdx  = hdrs.findIndex(h => !h.includes('product') && (h.includes('description') || h.includes('security') || h.includes('name') || h.includes('holding')));
      const wIdx  = hdrs.findIndex(h => h.includes('weight') || h.includes('% of') || h.includes('pct'));
      const sIdx  = hdrs.findIndex(h => h === 'quantity' || h === 'shares');

      if (tIdx === -1) continue;

      const holdings = rows.slice(1)
        .filter(r => isEquityTicker(r[tIdx]))
        .map(r => withShares({
          ticker: r[tIdx].trim(),
          name:   nIdx >= 0 ? (r[nIdx] || r[tIdx]).trim() : r[tIdx].trim(),
          weight: wIdx >= 0 ? parseFloat(r[wIdx]) || 0 : 0,
        }, sIdx >= 0 ? r[sIdx] : undefined))
        .filter(r => r.ticker);

      console.log(`    → ${holdings.length} equity holdings`);
      return holdings;
    } catch {}
  }
  console.error(`    ✗ All Alger URLs failed for ${ticker}`);
  return null;
}

// ── SPDR (public daily Excel) ────────────────────────────────────────────────

async function fetchSPDR() {
  const url = 'https://www.ssga.com/library-content/products/fund-data/etfs/us/holdings-daily-us-en-xsd.xlsx';
  console.log(`  [SPDR] XSD...`);
  try {
    const buf  = await fetchBuf(url);
    const wb   = XLSX.read(buf, { type: 'buffer' });
    const ws   = wb.Sheets[wb.SheetNames[0]];
    const rows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' });

    let hIdx = -1;
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i].map(c => String(c).toLowerCase().trim());
      if (row.includes('ticker') || row.includes('symbol')) { hIdx = i; break; }
    }
    if (hIdx === -1) throw new Error('Header not found');

    const hdrs  = rows[hIdx].map(c => String(c).toLowerCase().trim());
    const tIdx  = hdrs.findIndex(h => h === 'ticker' || h === 'symbol');
    const nIdx  = hdrs.findIndex(h => h === 'name' || h.includes('security'));
    const wIdx  = hdrs.findIndex(h => h.includes('weight'));
    const sIdx  = hdrs.findIndex(h => h === 'shares held' || h === 'shares');

    const holdings = rows.slice(hIdx + 1)
      .filter(r => isEquityTicker(String(r[tIdx] || '')))
      .map(r => withShares({
        ticker: String(r[tIdx]).trim(),
        name:   nIdx >= 0 ? String(r[nIdx] || '').trim() : String(r[tIdx]).trim(),
        weight: parseFloat(String(r[wIdx] || 0)) || 0,
      }, sIdx >= 0 ? r[sIdx] : undefined))
      .filter(r => r.weight > 0);

    console.log(`    → ${holdings.length} equity holdings`);
    return holdings;
  } catch (e) {
    console.error(`    ✗ ${e.message}`);
    return null;
  }
}

// ── Wedbush (IVES, IVEP: the fund page's JSON feed) ─────────────────────────
//
// Wedbush retired the latest-sod-holdings-<slug> CSV around 2026-10-15 (404
// since). Its fund pages now fill the holdings table from
// assets/feeds/feeds.php?fund=<TICKER>, which returns
// holdings: { asof: 'YYYY-MM-DD', rows: [[ticker, name, sedol, shares, marketValue, weightPct], ...] }.
// The site falls back to assets/feeds/seed.json when that fails; we do not,
// because the seed is weeks old and a stale fund is worse than a missing one.

const WEDBUSH_ETFS = [
  { ticker: 'IVES' },
  { ticker: 'IVEP' },
];

// Older than this and the feed is treated as broken, not as today's holdings.
const WEDBUSH_MAX_AGE_DAYS = 7;

// The feed's names are security descriptions with the par value on the end:
// "APPLE INC USD 0.00001", "MICROSOFT COM USD0.00000625", "BROADCOM INC NPV",
// "PRYSMIAN SPA EUR 1.0 ADR". Drop the par value and a trailing COM / COM STK
// so the name reads like the other issuers' (all caps, as Wedbush's CSV was).
function cleanWedbushName(s) {
  return String(s || '')
    .replace(/\s+(?:[A-Z]{3}\s?\d+(?:\.\d+)?|NPV)(?=(?:\s+ADR)?$)/, '')
    .replace(/\s+COM(?:\s+STK)?$/, '')
    .trim();
}

const CASH_TICKERS = new Set(['DTRXX', 'DTCXX', 'FGTXX', 'FGXXX', 'CASH', 'USD', 'OTHER']);

function isCashOrMoneyMarket(t) {
  return CASH_TICKERS.has(t) || /XX+$/.test(t); // catches FGXXX, DTRXX, VMFXX, etc.
}

async function fetchWedbush({ ticker }) {
  const url = `https://wedbushfunds.com/assets/feeds/feeds.php?fund=${encodeURIComponent(ticker)}`;
  console.log(`  [Wedbush] ${ticker}...`);
  try {
    const data = await fetchJSON(url);
    const h = data && data.holdings;
    if (!h || !Array.isArray(h.rows) || h.rows.length === 0) throw new Error('No holdings in feed');

    const asof = String(h.asof || '');
    const ageDays = (Date.now() - Date.parse(`${asof}T00:00:00Z`)) / 86400000;
    if (!Number.isFinite(ageDays)) throw new Error(`Unreadable as-of date "${asof}"`);
    if (ageDays > WEDBUSH_MAX_AGE_DAYS) throw new Error(`Feed is stale: as of ${asof}`);

    // Row: [ticker, name, sedol, shares, marketValue, weightPct]. Weight is
    // already a percent (the rows sum to 100).
    const holdings = h.rows
      .filter(r => Array.isArray(r) && r.length >= 6)
      .map(r => withShares({
        ticker: String(r[0] || '').trim(),
        name:   cleanWedbushName(r[1]) || String(r[0] || '').trim(),
        weight: parseFloat(r[5]) || 0,
      }, r[3]))
      .filter(r => r.weight > 0 && isEquityTicker(r.ticker) && !isCashOrMoneyMarket(r.ticker));

    console.log(`    → ${holdings.length} equity holdings (as of ${asof})`);
    return holdings.length > 0 ? holdings : null;
  } catch (e) {
    console.error(`    ✗ ${e.message}`);
    return null;
  }
}

// ── Tema (VOLT, RSHO — direct CSV) ───────────────────────────────────────────

async function fetchTema(ticker = 'VOLT') {
  // CSV columns: holdings_date, ticker, cusip, proper_name, shares, market_value, percent_of_nav, is_cash, ...
  // percent_of_nav is a 0-1 decimal (e.g. 0.0796 = 7.96%)
  const url = `https://temaetfs.com/hubfs/Website/Holdings/${ticker}-holdings.csv`;
  console.log(`  [Tema] ${ticker}...`);
  try {
    const text = await fetchText(url);
    const rows = text.trim().split(/\r?\n/).map(parseCSVLine);
    const hdrs = rows[0].map(h => h.toLowerCase().trim());
    const tIdx = hdrs.findIndex(h => h === 'ticker' || h === 'symbol');
    const nIdx = hdrs.findIndex(h => h === 'proper_name' || h === 'name' || h.includes('security'));
    const wIdx = hdrs.findIndex(h => h === 'percent_of_nav' || h.includes('weight') || h.includes('pct'));
    const cIdx = hdrs.findIndex(h => h === 'is_cash');
    const sIdx = hdrs.findIndex(h => h === 'shares');
    if (tIdx === -1 || wIdx === -1) throw new Error('Missing columns');

    const holdings = rows.slice(1)
      .filter(r => !cIdx || r[cIdx] === '0' || r[cIdx] === '') // exclude cash rows
      .map(r => {
        const rawTick = (r[tIdx] || '').trim().split(/\s+/)[0]; // drop exchange suffix
        let weight = parseFloat(r[wIdx]) || 0;
        if (weight > 0 && weight < 1) weight = parseFloat((weight * 100).toFixed(4)); // 0-1 to %
        return withShares({
          ticker: rawTick,
          name:   nIdx >= 0 ? (r[nIdx] || rawTick).trim() : rawTick,
          weight,
        }, sIdx >= 0 ? r[sIdx] : undefined);
      })
      .filter(r => r.weight > 0 && isEquityTicker(r.ticker) && !isCashOrMoneyMarket(r.ticker));

    console.log(`    → ${holdings.length} equity holdings`);
    return holdings.length > 0 ? holdings : null;
  } catch (e) {
    console.error(`    ✗ ${e.message}`);
    return null;
  }
}

// ── First Trust (AIRR — HTML table parse) ────────────────────────────────────

async function fetchFirstTrust({ ticker }) {
  const url = `https://www.ftportfolios.com/Retail/Etf/EtfHoldings.aspx?Ticker=${ticker}`;
  console.log(`  [First Trust] ${ticker}...`);
  try {
    const html = await fetchText(url, { 'Accept': 'text/html' });

    // Find every row in the holdings table: <tr> containing a 1-5 char uppercase ticker
    // and a weight like "5.87" or "5.87%"
    const holdings = [];
    const rowRe = /<tr[\s\S]*?<\/tr>/gi;
    const cellRe = /<td[^>]*>([\s\S]*?)<\/td>/gi;
    const headRe = /<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi;
    const strip  = s => s.replace(/<[^>]*>/g, '').replace(/&amp;/g, '&').trim();

    // Header row: ["Security Name","Identifier","CUSIP","Classification","Shares / Quantity","Market Value","Weighting"]
    let sharesIdx = -1;
    for (const rowMatch of html.matchAll(rowRe)) {
      const heads = [...rowMatch[0].matchAll(headRe)].map(m => strip(m[1]).toLowerCase());
      if (heads.some(h => h.includes('weighting'))) { sharesIdx = heads.findIndex(h => h.startsWith('shares')); break; }
    }

    for (const rowMatch of html.matchAll(rowRe)) {
      const cells = [...rowMatch[0].matchAll(cellRe)].map(m => strip(m[1]));
      if (cells.length < 3) continue;

      const tickerCell = cells.find(c => /^[A-Z]{1,5}$/.test(c));
      if (!tickerCell) continue;

      const weightCell = cells.find(c => /^\d+\.\d+%?$/.test(c.trim()));
      if (!weightCell) continue;

      const nameCell = cells.find(c => c !== tickerCell && c.length > 3 && !/^\d/.test(c) && !c.includes('%'));
      const weight   = parseFloat(weightCell.replace('%', ''));

      if (weight > 0) {
        holdings.push(withShares({ ticker: tickerCell, name: nameCell || tickerCell, weight }, sharesIdx >= 0 ? cells[sharesIdx] : undefined));
      }
    }

    console.log(`    → ${holdings.length} equity holdings`);
    return holdings.length > 0 ? holdings : null;
  } catch (e) {
    console.error(`    ✗ ${e.message}`);
    return null;
  }
}

const FIRSTTRUST_ETFS = [
  { ticker: 'AIRR' },
];

// ── ProShares (QQQA — master daily holdings CSV) ─────────────────────────────
// Single file contains ALL ProShares ETFs. Filter by fund ticker, derive weight
// from Market Value column (col 9). Header at row 3.

const PROSHARES_ETFS = [
  { ticker: 'QQQA' },
];

async function fetchProShares({ ticker }) {
  const url = 'https://accounts.profunds.com/etfdata/psdlyhld.csv';
  console.log(`  [ProShares] ${ticker}...`);
  try {
    const text = await fetchText(url);
    const rows = text.trim().split(/\r?\n/).map(parseCSVLine);

    // Find fund rows: col 0 matches ticker (may have quotes)
    const fundRows = rows.filter(r => {
      const ft = (r[0] || '').replace(/"/g, '').trim();
      return ft === ticker && (r[2] || '').replace(/"/g, '').trim().length > 0;
    });
    if (fundRows.length === 0) throw new Error(`No rows for ${ticker}`);

    // Col 9 = Market Value; sum for weight denominator
    const withMV = fundRows.map(r => {
      const t = (r[2] || '').replace(/"/g, '').trim();
      const n = (r[4] || '').replace(/"/g, '').trim();
      const mv = parseFloat(r[9]) || 0;
      return { ticker: t, name: n, mv, sh: r[7] };
    }).filter(r => r.mv > 0 && isEquityTicker(r.ticker) && !isCashOrMoneyMarket(r.ticker));

    const totalMV = withMV.reduce((s, r) => s + r.mv, 0);
    if (totalMV === 0) throw new Error('Zero total market value');

    const holdings = withMV.map(r => withShares({
      ticker: r.ticker,
      name: r.name,
      weight: parseFloat((r.mv / totalMV * 100).toFixed(4)),
    }, r.sh));

    console.log(`    → ${holdings.length} equity holdings`);
    return holdings.length > 0 ? holdings : null;
  } catch (e) {
    console.error(`    ✗ ${e.message}`);
    return null;
  }
}

// ── Fidelity (FDTX — HTML holdings table) ────────────────────────────────────
// research2.fidelity.com ETF screener returns a server-rendered HTML table
// with columns: Symbol | Company | Weight (%)

const FIDELITY_ETFS = [
  { ticker: 'FDTX' },
];

async function fetchFidelity({ ticker }) {
  const url = `https://research2.fidelity.com/fidelity/screeners/etf/etfholdings.asp?symbol=${ticker}&view=Holdings`;
  console.log(`  [Fidelity] ${ticker}...`);
  try {
    const html = await fetchText(url, {
      'Accept': 'text/html',
      'Referer': 'https://institutional.fidelity.com/',
    });

    const rowRe  = /<tr[\s\S]*?<\/tr>/gi;
    const cellRe = /<td[^>]*>([\s\S]*?)<\/td>/gi;
    const strip  = s => s.replace(/<[^>]*>/g, '').replace(/&#160;/g, ' ').replace(/&amp;/g, '&').trim();

    const holdings = [];
    for (const rowM of html.matchAll(rowRe)) {
      const cells = [...rowM[0].matchAll(cellRe)].map(m => strip(m[1]));
      if (cells.length < 3) continue;
      const t = cells[0].trim();
      const n = cells[1].trim();
      const w = parseFloat(cells[2]);
      if (!isEquityTicker(t) || isCashOrMoneyMarket(t) || !w || w <= 0) continue;
      holdings.push({ ticker: t, name: n, weight: w });
    }

    console.log(`    → ${holdings.length} equity holdings`);
    return holdings.length > 0 ? holdings : null;
  } catch (e) {
    console.error(`    ✗ ${e.message}`);
    return null;
  }
}

// ── WisdomTree (WCLD — direct document download) ─────────────────────────────
// WisdomTree's website blocks headless browsers, but the document-library
// CSV endpoint sometimes responds to plain HTTP with the right headers.
// Playwright fallback in fetch-holdings-playwright.js handles CI failures.

const WISDOMTREE_CSV_URLS = [
  'https://www.wisdomtree.com/document-library/etf-downloads/daily-holdings/WCLD.csv',
  'https://www.wisdomtree.com/-/media/us-media-files/documents/resource-library/product-documents/daily-holdings/WCLD.csv',
  'https://www.wisdomtree.com/-/media/us-media-files/documents/resource-library/product-documents/daily-holdings/wcld.csv',
];

async function fetchWisdomTree() {
  console.log('  [WisdomTree] WCLD...');
  for (const url of WISDOMTREE_CSV_URLS) {
    try {
      const text = await fetchText(url, {
        'Accept': 'text/csv,text/plain,*/*',
        'Referer': 'https://www.wisdomtree.com/investments/etfs/technology/wcld',
        'Origin': 'https://www.wisdomtree.com',
      });
      if (!text || text.trim().startsWith('<!') || text.trim().startsWith('<html')) continue;
      const rows = text.trim().split(/\r?\n/).map(parseCSVLine);
      if (rows.length < 2) continue;
      const hdrs = rows[0].map(h => h.toLowerCase().trim());
      const tIdx = hdrs.findIndex(h => h === 'ticker' || h === 'symbol');
      const nIdx = hdrs.findIndex(h => h === 'name' || h.includes('description') || h.includes('security'));
      const wIdx = hdrs.findIndex(h => h.includes('weight') || h.includes('% of'));
      if (tIdx === -1 || wIdx === -1) continue;

      const holdings = rows.slice(1)
        .filter(r => isEquityTicker(r[tIdx]))
        .map(r => ({
          ticker: r[tIdx].trim(),
          name:   nIdx >= 0 ? (r[nIdx] || r[tIdx]).trim() : r[tIdx].trim(),
          weight: parseFloat((r[wIdx] || '0').replace('%', '')) || 0,
        }))
        .filter(r => r.weight > 0);

      if (holdings.length > 0) {
        console.log(`    → ${holdings.length} equity holdings`);
        return holdings;
      }
    } catch {}
  }
  console.error('    ✗ All WisdomTree HTTP URLs failed (Playwright fallback will retry)');
  return null;
}

// ── StockAnalysis.com (HTTP fallback for blocked providers) ──────────────────
// SvelteKit __data.json endpoint serialises the top ~20–25 weighted holdings.
// Not a complete dataset for large ETFs, but covers the positions that drive
// scoring.  Used as a last-resort HTTP fallback for QQQ, WCLD, and GTEK.
//
// The page node's data is a devalue-flattened array. Decoded, its root holds
// `count` (the fund's full holdings count) and the served rows in one of three
// shapes. StockAnalysis moves funds between shapes in stages (the second from
// 2026-10-16, the third on 2026-12-09, when CLSE alone still had the first), so
// all three are read:
//   old  `holdings`: rows of { no, n: name, s: "$TICKER", as: "8.75%", sh: "44,321" }
//        (verified 2026-10-05)
//   new  `holdingsTable`: { query: { columns: [ids] }, data: [rows keyed by id] },
//        with each id labelled in `dataPoints[id].name`: "Symbol", "Name",
//        "% Weight", "Shares Held" (verified 2026-10-20 on SMH, SPY, CIBR, DRAM)
//   columnar `holdingsTable`: the same labels, but data: { columns: [ids],
//        rows: [[cells]] }. data.columns is the order of the cells and differs
//        from query.columns (no "no"); a row may stop early when its last cells
//        are empty (verified 2026-12-15 on SMH, SPY, CIBR, DRAM, FTEC, WCLD)
// US listings carry a "$" prefix; foreign ones ("!tyo/6857", "@KRX-005930",
// "=KRW") are skipped. There is no regex fallback any more: pairing a "$TICKER"
// with the next "x%" in the payload read a weight by position, and on the new
// shape it found nothing at all.

// The label StockAnalysis gives each column we read. A column is taken from the
// label, never from where it sits in the row or in query.columns, and only when
// its format matches what the label promises.
const SA_COLUMNS = {
  ticker: { label: 'Symbol',      format: f => f === 'symbol' },
  name:   { label: 'Name',        format: () => true },
  weight: { label: '% Weight',    format: f => typeof f === 'string' && f.startsWith('percentage') },
  shares: { label: 'Shares Held', format: f => f === 'integer' },
};

const SA_MAX_WEIGHT_SUM = 300;

// The served column ids and the rows keyed by id, from either holdingsTable
// shape. Throws, describing what came, on anything else.
function readSATable(table) {
  const { data } = table;
  if (Array.isArray(data)) {
    return { served: Array.isArray(table.query?.columns) ? table.query.columns : [], rows: data, shape: 'holdingsTable' };
  }
  if (Array.isArray(data?.columns) && Array.isArray(data?.rows)) {
    const served = data.columns;
    const rows = data.rows.map((cells, i) => {
      if (!Array.isArray(cells) || cells.length > served.length) {
        throw new Error(`holdingsTable: row ${i} does not fit its ${served.length} columns (${served.join(', ')})`);
      }
      return Object.fromEntries(served.map((id, c) => [id, cells[c]]));
    });
    return { served, rows, shape: 'holdingsTable columnar' };
  }
  const got = data && typeof data === 'object' ? `keys: ${Object.keys(data).join(', ')}` : String(data);
  throw new Error(`holdingsTable: data is in no known shape (${got})`);
}

// { ticker, name, weight, shares } -> column id, or null when no served column
// carries that label, more than one does, or its format is not the promised one.
function resolveSAColumns(served, dataPoints) {
  const ids = {};
  for (const [field, { label, format }] of Object.entries(SA_COLUMNS)) {
    const hits = served.filter(id => dataPoints?.[id]?.name === label);
    ids[field] = hits.length === 1 && format(dataPoints[hits[0]].format) ? hits[0] : null;
  }
  return ids;
}

// A weight cell is a number of percent (20.46) on the new shape and a string
// ("8.75%") on the old one.
function parseWeight(v) {
  const n = typeof v === 'number' ? v : parseFloat(String(v ?? '').replace('%', ''));
  return Number.isFinite(n) ? n : 0;
}

const isUSListing = s => typeof s === 'string' && /^\$[A-Z]{1,5}$/.test(s);

// The decoded root of whichever node carries the holdings, found by what it
// holds rather than by its index in `nodes`.
function findHoldingsRoot(nodes) {
  for (const node of nodes || []) {
    if (node?.type !== 'data' || !Array.isArray(node.data)) continue;
    const root = unflattenDevalue(node.data);
    if (root && typeof root === 'object' && ('holdingsTable' in root || 'holdings' in root)) return root;
  }
  return null;
}

// Rows from either shape, plus the fund's full count and how many rows were
// served. Throws, naming what is missing, rather than guess at a column.
function parseStockAnalysisRoot(root, ticker) {
  const total = Number.isFinite(root.count) && root.count > 0 ? root.count : null;

  if (root.holdingsTable) {
    const { served, rows, shape } = readSATable(root.holdingsTable);
    const col = resolveSAColumns(served, root.dataPoints);
    const missing = ['ticker', 'name', 'weight'].filter(f => !col[f]).map(f => `"${SA_COLUMNS[f].label}"`);
    if (missing.length) throw new Error(`holdingsTable: no column labelled ${missing.join(', ')} (served: ${served.join(', ')})`);
    if (!col.shares) console.warn(`    no "${SA_COLUMNS.shares.label}" column for ${ticker}: holdings kept, share counts left out`);
    const holdings = rows
      .filter(r => isUSListing(r?.[col.ticker]))
      .map(r => {
        const t = r[col.ticker].slice(1);
        const n = r[col.name];
        const h = { ticker: t, name: typeof n === 'string' && n.trim() ? n.trim() : t, weight: parseWeight(r[col.weight]) };
        return col.shares ? withShares(h, r[col.shares]) : h;
      });
    // A percent weight of one position stays within 100 either way, and a
    // fund's served rows stay within SA_MAX_WEIGHT_SUM even for a 130/30 book
    // with its cash line. A share count or a price under the weight label
    // breaks both at once.
    const ws = rows.map(r => parseWeight(r?.[col.weight]));
    const sum = ws.reduce((s, w) => s + Math.abs(w), 0);
    if (ws.some(w => Math.abs(w) > 100) || sum > SA_MAX_WEIGHT_SUM) {
      throw new Error(`"${SA_COLUMNS.weight.label}" column does not read as percent weights (sum ${sum.toFixed(1)})`);
    }
    return { holdings, total, served: rows.length, shape };
  }

  if (Array.isArray(root.holdings)) {
    const holdings = root.holdings
      .filter(r => isUSListing(r?.s))
      .map(r => withShares({
        ticker: r.s.slice(1),
        name:   typeof r.n === 'string' && r.n.trim() ? r.n.trim() : r.s.slice(1),
        weight: parseWeight(r.as),
      }, r.sh));
    return { holdings, total, served: root.holdings.length, shape: 'holdings' };
  }

  throw new Error(`neither holdingsTable nor holdings in the payload (keys: ${Object.keys(root).join(', ')})`);
}

// Minimal devalue decoder (the format SvelteKit uses for __data.json nodes).
function unflattenDevalue(data) {
  const cache = new Map();
  function hydrate(i) {
    if (i < 0) return i === -3 ? NaN : i === -4 ? Infinity : i === -5 ? -Infinity : i === -6 ? -0 : (i === -1 ? undefined : null);
    if (cache.has(i)) return cache.get(i);
    const v = data[i];
    if (v === null || typeof v !== 'object') { cache.set(i, v); return v; }
    if (Array.isArray(v)) {
      if (typeof v[0] === 'string') { const out = v[0] === 'Date' || v[0] === 'BigInt' ? v[1] : null; cache.set(i, out); return out; }
      const out = [];
      cache.set(i, out);
      for (const idx of v) out.push(hydrate(idx));
      return out;
    }
    const out = {};
    cache.set(i, out);
    for (const [k, idx] of Object.entries(v)) out[k] = hydrate(idx);
    return out;
  }
  return hydrate(0);
}

async function fetchStockAnalysis(ticker) {
  const url = `https://stockanalysis.com/etf/${ticker.toLowerCase()}/holdings/__data.json`;
  console.log(`  [StockAnalysis] ${ticker}...`);
  try {
    const d = await fetchJSON(url, {
      'Accept': 'application/json, */*',
      'Referer': 'https://stockanalysis.com/',
    });
    const root = findHoldingsRoot(d.nodes);
    if (!root) throw new Error('no node carries holdingsTable or holdings');
    const { holdings: rows, total, served, shape } = parseStockAnalysisRoot(root, ticker);

    const holdings = rows.filter(r => r.weight > 0 && isEquityTicker(r.ticker) && !isCashOrMoneyMarket(r.ticker));
    // Unknown counts are treated as a slice: the safe reading for exits.
    SOURCE_TRUNCATED[ticker] = !(total && served && total <= served);
    const note = total ? ` (top ${holdings.length} of ${total})` : '';
    console.log(`    → ${holdings.length} equity holdings${note} [${shape}]`);
    return holdings.length > 0 ? holdings : null;
  } catch (e) {
    console.error(`    ✗ ${e.message}`);
    return null;
  }
}

// ── VistaShares (AIS, POW — direct CSV endpoint found by inspection) ──────────
// URL discovered: vistashares.com/csv/top-holdings/?etf={TICKER}
// CSV columns: Date, Account, StockTicker, CUSIP, SecurityName, Shares, Price, MarketValue, Weightings, ..., MoneyMarketFlag

const VISTASHARES_ETFS = [
  { ticker: 'AIS' },
  { ticker: 'POW' },
];

// ── Meme theme — sourced via StockAnalysis (issuers block bots) ───────────────
// BUZZ = VanEck Social Sentiment ETF, MEME = Roundhill Meme Stock ETF.
const MEME_ETFS = ['BUZZ', 'MEME', 'RKNG'];

// ── New additions (2026-06-02) — all sourced via StockAnalysis ────────────────
// AI & ML:    AIFD (TCW), SPRX (Spear), AOTG (AOT)
// Broad Tech: FRWD (Nomura), BCTK (Baron), FWD (AB), CBSE (Clough), FCUS (Pinnacle)
// Previously failed Roundhill ETFs (same issuer as BUZZ/MEME/RKNG):
//   CHAT (AI & ML) — Roundhill Generative AI & Technology ETF
//   DRAM (Semiconductors) — Roundhill Memory ETF (launched Apr 2026; ~4 US equities after foreign filter)
//   MARS (Broad Tech) — Roundhill Space & Technology ETF (launched Mar 2026)
const NEW_SA_ETFS = ['AIFD', 'SPRX', 'AOTG', 'FRWD', 'BCTK', 'FWD', 'CBSE', 'FCUS', 'CHAT', 'DRAM', 'MARS', 'WGMI', 'SGRT',
  // Software theme (2026-07-24): XSW (SPDR), SKYY (First Trust), CLOU (Global X). IGV/WCLD already fetched above.
  'XSW', 'SKYY', 'CLOU',
  // Cyber theme (2026-07-24): CIBR (First Trust), HACK (Amplify), BUG (Global X), IHAK (iShares).
  'CIBR', 'HACK', 'BUG', 'IHAK',
  // ── Shuki's list, 2026-10-05. Every one probed from GitHub Actions that day:
  //    StockAnalysis serves each one's top 25 with names and share counts.
  // AI & ML
  'AIVC', 'TCAI', 'WTAI', 'LRNZ', 'EPAI', 'FAI', 'IQM', 'AGIQ', 'ANTW', 'AIHY', 'NCLD',
  // Semiconductors (DISK comes from Tema's own CSV below, full list)
  'SMH', 'SMHX',
  // Software, Cyber
  'FCLD', 'XDAT', 'WCBR',
  // Electrification
  'ELFY', 'AIPO',
  // Broad Tech (sector funds, active broad books, and the fold-ins with no 3-fund theme)
  'QTEC', 'PSCT', 'XNTK', 'TEK', 'FTEC', 'IDGT', 'WLDR', 'AIUP', 'TCV', 'LOUP', 'MNVT', 'FFF',
  'GRNY', 'GARY', 'CLSE', 'IDNA', 'IPO', 'NXTE', 'LUMA', 'EUV',
  // Energy (new theme)
  'CRAK', 'PXE', 'IBAT',
  // Crypto (new theme, with WGMI above)
  'DECO', 'STCE', 'TEKX',
  // Space & Defense (new theme, with MARS above and IDEF from iShares)
  'UFO', 'WAR'];

// ── Base index holdings for the portfolio builder core (SPY, QQQ) ─────────────
// QQQ already comes from the Invesco block above; SPY has no clean issuer API,
// so it is sourced via StockAnalysis (top weighted holdings — we show the top 5).
const BASE_INDEX_SA = ['SPY'];

async function fetchVistaShares({ ticker }) {
  const url = `https://www.vistashares.com/csv/top-holdings/?etf=${ticker}`;
  console.log(`  [VistaShares] ${ticker}...`);
  try {
    const text = await fetchText(url, {
      'Referer': `https://www.vistashares.com/etf/${ticker.toLowerCase()}/`,
    });
    if (!text || text.trim().startsWith('<!')) throw new Error('Received HTML instead of CSV');

    const rows = text.trim().split(/\r?\n/).map(parseCSVLine);
    const hdrs = rows[0].map(h => h.toLowerCase().trim());
    const tIdx = hdrs.findIndex(h => h === 'stockticker' || h === 'ticker' || h === 'symbol');
    const nIdx = hdrs.findIndex(h => h === 'securityname' || h === 'name' || h.includes('security'));
    const wIdx = hdrs.findIndex(h => h === 'weightings' || h === 'weight' || h.includes('weight'));
    const mmIdx = hdrs.findIndex(h => h === 'moneymarketflag');
    const sIdx  = hdrs.findIndex(h => h === 'shares');
    if (tIdx === -1 || wIdx === -1) throw new Error('Missing columns');

    const holdings = rows.slice(1)
      .filter(r => !r[mmIdx] || r[mmIdx].trim() === '') // exclude money market rows
      .map(r => {
        const rawTick = (r[tIdx] || '').replace(/"/g, '').trim().split(/\s+/)[0]; // drop exchange suffix
        const rawW    = (r[wIdx] || '0').replace('%', '').trim();
        return withShares({
          ticker: rawTick,
          name:   nIdx >= 0 ? (r[nIdx] || rawTick).replace(/"/g, '').trim() : rawTick,
          weight: parseFloat(rawW) || 0,
        }, sIdx >= 0 ? r[sIdx] : undefined);
      })
      .filter(r => r.weight > 0 && isEquityTicker(r.ticker) && !isCashOrMoneyMarket(r.ticker));

    console.log(`    → ${holdings.length} equity holdings`);
    return holdings.length > 0 ? holdings : null;
  } catch (e) {
    console.error(`    ✗ ${e.message}`);
    return null;
  }
}

// ── Main ──────────────────────────────────────────────────────────────────────

async function main() {
  console.log('=== fetch-holdings.js ===\n');
  const results = {};

  console.log('[iShares]');
  for (const etf of ISHARES_ETFS) {
    const h = await fetchIShares(etf);
    if (h) results[etf.ticker] = h;
    await sleep(1200);
  }

  console.log('\n[Invesco]');
  for (const etf of INVESCO_ETFS) {
    const h = await fetchInvesco(etf);
    if (h) results[etf.ticker] = h;
    await sleep(800);
  }

  console.log('\n[ARK]');
  const ark = await fetchARK();
  if (ark) results['ARKK'] = ark;

  console.log('\n[Alger]');
  for (const etf of ALGER_ETFS) {
    const h = await fetchAlgerETF(etf);
    if (h) results[etf.ticker] = h;
    await sleep(600);
  }

  console.log('\n[SPDR]');
  const spdr = await fetchSPDR();
  if (spdr) results['XSD'] = spdr;

  console.log('\n[WisdomTree]');
  const wcld = await fetchWisdomTree();
  if (wcld) results['WCLD'] = wcld;

  console.log('\n[Wedbush]');
  for (const etf of WEDBUSH_ETFS) {
    const h = await fetchWedbush(etf);
    if (h) results[etf.ticker] = h;
    await sleep(600);
  }

  console.log('\n[Tema]');
  const volt = await fetchTema('VOLT');
  if (volt) results['VOLT'] = volt;
  const rsho = await fetchTema('RSHO');
  if (rsho) results['RSHO'] = rsho;
  const disk = await fetchTema('DISK');   // Tema Memory ETF, Semiconductors (2026-10-05)
  if (disk) results['DISK'] = disk;

  console.log('\n[First Trust]');
  for (const etf of FIRSTTRUST_ETFS) {
    const h = await fetchFirstTrust(etf);
    if (h) results[etf.ticker] = h;
    await sleep(800);
  }

  console.log('\n[VistaShares]');
  for (const etf of VISTASHARES_ETFS) {
    const h = await fetchVistaShares(etf);
    if (h) results[etf.ticker] = h;
    await sleep(800);
  }

  console.log('\n[ProShares]');
  for (const etf of PROSHARES_ETFS) {
    const h = await fetchProShares(etf);
    if (h) results[etf.ticker] = h;
    await sleep(600);
  }

  console.log('\n[Fidelity]');
  for (const etf of FIDELITY_ETFS) {
    const h = await fetchFidelity(etf);
    if (h) results[etf.ticker] = h;
    await sleep(600);
  }

  // ── New ETFs (2026-06-02) — AI & ML + Broad Tech additions ──────────────────
  console.log('\n[New ETFs — StockAnalysis]');
  for (const ticker of NEW_SA_ETFS) {
    let h = null;
    for (let attempt = 1; attempt <= 3 && !h; attempt++) {
      if (attempt > 1) {
        console.log(`    ↻ retry ${attempt}/3 for ${ticker}`);
        await sleep(1500 * attempt);
      }
      h = await fetchStockAnalysis(ticker);
    }
    if (h) results[ticker] = h;
    else console.error(`    ✗✗ ${ticker} failed after 3 attempts`);
    await sleep(800);
  }

  // ── Meme theme (BUZZ, MEME) — sourced via StockAnalysis ──────────────────────
  // No clean issuer holdings API: VanEck (BUZZ) and Roundhill (MEME) both block
  // bots, but stockanalysis.com exposes the full weighted holdings list.
  // Retry up to 3× with backoff: the theme has only 2 ETFs, so a single transient
  // network failure would otherwise drop half the theme.
  console.log('\n[Meme ETFs]');
  for (const ticker of MEME_ETFS) {
    let h = null;
    for (let attempt = 1; attempt <= 3 && !h; attempt++) {
      if (attempt > 1) {
        console.log(`    ↻ retry ${attempt}/3 for ${ticker}`);
        await sleep(1500 * attempt);
      }
      h = await fetchStockAnalysis(ticker);
    }
    if (h) results[ticker] = h;
    else console.error(`    ✗✗ ${ticker} failed after 3 attempts — Meme theme will be incomplete`);
    await sleep(800);
  }

  // ── Base index (SPY) — sourced via StockAnalysis ─────────────────────────────
  console.log('\n[Base index — StockAnalysis]');
  for (const ticker of BASE_INDEX_SA) {
    let h = null;
    for (let attempt = 1; attempt <= 3 && !h; attempt++) {
      if (attempt > 1) {
        console.log(`    ↻ retry ${attempt}/3 for ${ticker}`);
        await sleep(1500 * attempt);
      }
      h = await fetchStockAnalysis(ticker);
    }
    if (h) results[ticker] = h;
    else console.error(`    ✗✗ ${ticker} failed after 3 attempts`);
    await sleep(800);
  }

  // ── StockAnalysis fallback — only runs for tickers that still failed above ──
  // Covers QQQ (Invesco API blocked in CI), WCLD (WisdomTree blocks all bots),
  // GTEK (Goldman Sachs blocks Playwright), ALAI (Alger blocks CI IPs).
  // AIS, POW (VistaShares) — datacenter IPs get HTTP 415 from CSV endpoint.
  // Yields top ~8–25 holdings each.
  // RSHO fetched above via Tema direct CSV. Others are fallbacks for primary scrapers.
  const saNeed = ['WCLD', 'GTEK', 'ALAI', 'AIS', 'POW', 'CNEQ', 'SPMO', 'XMMO'].filter(t => !results[t]);
  if (saNeed.length > 0) {
    console.log(`\n[StockAnalysis fallback] Missing: ${saNeed.join(', ')}`);
    for (const ticker of saNeed) {
      const h = await fetchStockAnalysis(ticker);
      if (h) results[ticker] = h;
      await sleep(800);
    }
  }

  for (const [etf, list] of Object.entries(results)) {
    const folded = foldLots(list);
    if (folded.length < list.length) console.log(`[Lots] ${etf}: ${list.length} rows folded to ${folded.length} stocks`);
    results[etf] = folded;
  }

  const fetched = Object.keys(results);
  const all = [...new Set([
    ...ISHARES_ETFS.map(e => e.ticker),
    ...INVESCO_ETFS.map(e => e.ticker),
    'ARKK', ...ALGER_ETFS.map(e => e.ticker), 'XSD',
    'WCLD', 'GTEK',
    ...WEDBUSH_ETFS.map(e => e.ticker),
    'VOLT',
    ...FIRSTTRUST_ETFS.map(e => e.ticker),
    ...VISTASHARES_ETFS.map(e => e.ticker),
    ...PROSHARES_ETFS.map(e => e.ticker),
    ...FIDELITY_ETFS.map(e => e.ticker),
    ...MEME_ETFS,
    'RSHO', 'DISK',
    ...NEW_SA_ETFS,
    ...BASE_INDEX_SA,
  ])];
  const failed = all.filter(t => !fetched.includes(t));

  console.log(`\n=== Summary ===`);
  console.log(`Fetched (${fetched.length}): ${fetched.join(', ')}`);
  if (failed.length) console.log(`Failed  (${failed.length}): ${failed.join(', ')}`);

  // Too few funds is a broken source, not a quiet day. On 2026-10-16
  // StockAnalysis changed its payload, this run fell from 98 funds to 28, and
  // four days of thin data were committed and mailed out with every run green.
  // Below the floor nothing is written and the run exits non-zero, so the
  // workflow stops before the commit and both emails: the site keeps the last
  // complete day, and the 13:50 UTC backup scrape gets a second try.
  const floor = Math.ceil(all.length * MIN_FETCHED_SHARE);
  const saList = [...new Set([...NEW_SA_ETFS, ...MEME_ETFS, ...BASE_INDEX_SA])];
  const saOk = saList.filter(t => results[t]).length;
  console.log(`Floor: ${fetched.length} of ${all.length} fetched, floor ${floor}. StockAnalysis block: ${saOk} of ${saList.length}.`);
  if (fetched.length < floor) {
    for (const f of fetchFailures) console.error(`  ${f.url}: ${f.error}`);
    // "::error" is a GitHub Actions workflow command: it shows on the run page.
    console.log(`::error title=Holdings scrape below floor::${fetched.length} of ${all.length} funds fetched, floor ${floor} ` +
      `(StockAnalysis ${saOk} of ${saList.length}). lib/holdings-raw.json left as it was. Missing: ${failed.join(' ')}`);
    process.exitCode = 1;
    return;
  }

  // Which kind of source produced each list. Issuer files are the full fund;
  // StockAnalysis is a top-25 slice unless the fund holds no more than that.
  const meta = {};
  for (const etf of fetched) {
    meta[etf] = etf in SOURCE_TRUNCATED
      ? { src: 'stockanalysis', truncated: SOURCE_TRUNCATED[etf] }
      : { src: 'issuer', truncated: false };
  }

  const out = { lastUpdated: new Date().toISOString().split('T')[0], etfsFetched: fetched, holdings: results, meta };
  fs.writeFileSync(OUT_PATH, JSON.stringify(out, null, 2));
  console.log(`\nWritten → ${OUT_PATH}`);

  // Map each failed ticker to its network error (when the URL carries the ticker)
  // so build-data-ts.js can fold the reason into scan-report.json. The full
  // failures list is kept too, for providers whose URL uses an opaque id.
  const errorsByTicker = {};
  for (const t of failed) {
    const re = new RegExp('[=/]' + t + '($|[&/.?])', 'i');
    const hit = fetchFailures.find(f => re.test(f.url));
    if (hit) errorsByTicker[t] = hit.error;
  }
  fs.writeFileSync(SCAN_ERRORS_PATH, JSON.stringify({
    generatedAt: new Date().toISOString(),
    byTicker:    errorsByTicker,
    failures:    fetchFailures,
  }, null, 2));
  console.log(`Written → ${SCAN_ERRORS_PATH} (${fetchFailures.length} fetch failures)`);
}

// Exported for scripts/build-moves.js, which borrows the StockAnalysis reader
// for funds whose primary source publishes no share counts.
module.exports = { fetchStockAnalysis, parseStockAnalysisRoot, foldLots, dropForeignNamesakes, SOURCE_TRUNCATED, fetchWedbush, cleanWedbushName };

if (require.main === module) {
  main().catch(e => { console.error(e); process.exit(1); });
}
