'use strict';

// The three shapes StockAnalysis serves a fund's holdings in. Each new one broke
// the daily scrape (2026-10-16, 2026-12-09). Run: node --test scripts/*.test.js

const test = require('node:test');
const assert = require('node:assert');
const { parseStockAnalysisRoot, foldLots, dropForeignNamesakes } = require('./fetch-holdings');

const dataPoints = {
  no:            { id: 'no', name: 'No.' },
  s:             { id: 's', name: 'Symbol', format: 'symbol' },
  n:             { id: 'n', name: 'Name' },
  holdingWeight: { id: 'holdingWeight', name: '% Weight', format: 'percentage2' },
  holdingShares: { id: 'holdingShares', name: 'Shares Held', format: 'integer' },
  price:         { id: 'price', name: 'Stock Price', format: 'formatQuoteNumber' },
};
const query = { columns: ['no', 's', 'n', 'holdingWeight', 'holdingShares', 'price'] };
const columnar = (columns, rows) => ({ count: 26, dataPoints, holdingsTable: { query, data: { columns, rows } } });

const NVDA = { ticker: 'NVDA', name: 'NVIDIA Corporation', weight: 15.41, shares: 66097337 };
const TSM  = { ticker: 'TSM', name: 'Taiwan Semiconductor', weight: 9.56, shares: 15793736 };

test('columnar holdingsTable: cells are read by data.columns, not query.columns', () => {
  const r = parseStockAnalysisRoot(columnar(['s', 'n', 'holdingWeight', 'holdingShares', 'price'], [
    ['$NVDA', 'NVIDIA Corporation', 15.41, 66097337, 123.62],
    ['$TSM', 'Taiwan Semiconductor', 9.56, 15793736, 323.2],
  ]), 'SMH');
  assert.deepStrictEqual(r.holdings, [NVDA, TSM]);
  assert.deepStrictEqual([r.total, r.served, r.shape], [26, 2, 'holdingsTable columnar']);
});

test('columnar holdingsTable: a reordered payload gives the same holdings', () => {
  const r = parseStockAnalysisRoot(columnar(['price', 'holdingShares', 'holdingWeight', 'n', 's'], [
    [123.62, 66097337, 15.41, 'NVIDIA Corporation', '$NVDA'],
  ]), 'SMH');
  assert.deepStrictEqual(r.holdings, [NVDA]);
});

test('columnar holdingsTable: swaps, foreign listings and short rows do not shift cells', () => {
  const r = parseStockAnalysisRoot(columnar(['s', 'n', 'holdingWeight', 'holdingShares', 'price'], [
    ['@KRX-005930', 'Samsung Electronics Co., Ltd.', 17.01, 16100458, 170500],
    ['=595112103.TRS', 'MICRON TECHNOLOGY, INC.-SWAP', 13.49, 2235533],
    ['$NVDA', 'NVIDIA Corporation', 15.41, 66097337],
  ]), 'DRAM');
  assert.deepStrictEqual(r.holdings, [NVDA]);
  assert.strictEqual(r.served, 3);
});

test('holdingsTable with row objects still reads', () => {
  const r = parseStockAnalysisRoot({ count: 26, dataPoints, holdingsTable: { query, data: [
    { no: 1, s: '$NVDA', n: 'NVIDIA Corporation', holdingWeight: 15.41, holdingShares: 66097337, price: 123.62 },
  ] } }, 'SMH');
  assert.deepStrictEqual(r.holdings, [NVDA]);
  assert.strictEqual(r.shape, 'holdingsTable');
});

test('the old holdings list still reads (CLSE, 2026-12-15)', () => {
  const r = parseStockAnalysisRoot({ count: 120, holdings: [
    { n: 'OTHER ASSETS AND LIABILITIES', as: '40.12%', sh: '351,611,854' },
    { n: 'NVIDIA Corporation', s: '$NVDA', as: '15.41%', sh: '66,097,337' },
  ] }, 'CLSE');
  assert.deepStrictEqual(r.holdings, [NVDA]);
});

test('an unknown shape throws and says what came', () => {
  assert.throws(() => parseStockAnalysisRoot({ dataPoints, holdingsTable: { query, data: { cells: [], order: [] } } }, 'SMH'),
    /no known shape \(keys: cells, order\)/);
  assert.throws(() => parseStockAnalysisRoot(columnar(['s', 'n'], [['$NVDA', 'NVIDIA Corporation', 15.41]]), 'SMH'),
    /row 0 does not fit its 2 columns/);
  assert.throws(() => parseStockAnalysisRoot(columnar(['s', 'n', 'price'], [['$NVDA', 'NVIDIA Corporation', 123.62]]), 'SMH'),
    /no column labelled "% Weight"/);
});

test('lots of one company become one row, so a fund counts once (BAI, 2026-12-15)', () => {
  const rows = [
    { ticker: 'NVDA', name: 'NVIDIA CORP', weight: 7, shares: 500 },
    { ticker: 'ANT', name: 'ANTHROPIC LKUP 11 Prvt', weight: 0.26, shares: 259109 },
    { ticker: 'ANT', name: 'ANTHROPIC CLASS A', weight: 6.46, shares: 5799167 },
  ];
  assert.deepStrictEqual(foldLots(rows), [
    rows[0],
    { ticker: 'ANT', name: 'ANTHROPIC CLASS A', weight: 6.72, shares: 6058276 },
  ]);
});

test('two companies on one ticker are not summed into one position', () => {
  const rows = [
    { ticker: 'AIR', name: 'AIRBUS GROUP', weight: 1.53, shares: 133956 },
    { ticker: 'AIR', name: 'AAR', weight: 0.36, shares: 62355 },
  ];
  assert.deepStrictEqual(foldLots(rows), rows);
});

test('a lot without a share count leaves the position without one', () => {
  const [h] = foldLots([
    { ticker: 'ANT', name: 'ANTHROPIC CLASS A', weight: 6.46, shares: 5799167 },
    { ticker: 'ANT', name: 'ANTHROPIC LKUP 1 Prvt', weight: 0.12 },
  ]);
  assert.deepStrictEqual(h, { ticker: 'ANT', name: 'ANTHROPIC CLASS A', weight: 6.58 });
});

// ── A foreign listing under a US company's ticker (IDEF, 2026-12-15) ─────────

const row = (ticker, name, exchange, isin = '-') => ({ holding: { ticker, name, weight: 1 }, exchange, isin });
const PARIS = 'Nyse Euronext - Euronext Paris';
const AIRBUS = row('AIR', 'AIRBUS GROUP', PARIS, 'NL0000235190');
const AAR = row('AIR', 'AAR', 'NYSE', 'US0003611052');
const names = rows => dropForeignNamesakes(rows, 'IDEF').map(h => h.name);

test('AIR is AAR, not Airbus, with or without AAR in the fund', () => {
  assert.deepStrictEqual(names([AIRBUS, AAR]), ['AAR']);
  assert.deepStrictEqual(names([AAR, AIRBUS]), ['AAR']);
  assert.deepStrictEqual(names([AIRBUS, row('RTX', 'RTX', 'NYSE')]), ['RTX']);
});

test('a new namesake inside one fund is caught without being listed', () => {
  assert.deepStrictEqual(names([row('SU', 'SCHNEIDER ELECTRIC', PARIS), row('SU', 'SUNCOR ENERGY INC', 'NYSE')]), ['SUNCOR ENERGY INC']);
});

test('foreign holdings without a clash, dual listings and unlisted lots all stay', () => {
  const rows = [
    row('HO', 'THALES SA', PARIS), row('TRP', 'TC ENERGY', 'Toronto Stock Exchange'), row('TRP', 'TC ENERGY CORP', 'NYSE'),
    row('ANT', 'ANTHROPIC CLASS A', 'NASDAQ'), row('ANT', 'ANTHROPIC LKUP 1 Prvt', 'NO MARKET (E.G. UNLISTED)'),
    row('LPTH', 'LIGHTPATH', 'Nyse Mkt Llc'),
  ];
  assert.strictEqual(names(rows).length, rows.length);
});

test('rows without an exchange are kept: a missing column never empties a fund', () => {
  assert.strictEqual(names([row('RTX', 'RTX', undefined), row('HO', 'THALES SA', undefined)]).length, 2);
});
