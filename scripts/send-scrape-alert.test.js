'use strict';

// The failed-scrape email. Run: node --test scripts/*.test.js

const test = require('node:test');
const assert = require('node:assert');
const { failureStreak, describeFailure, buildAlert } = require('./send-scrape-alert');

const ok = name => ({ name, conclusion: 'success' });
const jobs = [
  { id: 1, name: 'guard', conclusion: 'success', steps: [ok('Set up job')] },
  { id: 2, name: 'scrape', conclusion: 'failure', steps: [ok('Install dependencies'),
    { name: 'Fetch holdings + build data.ts', conclusion: 'failure' }, { name: 'Commit and push', conclusion: 'skipped' }] },
  { id: 3, name: 'alert', conclusion: null, steps: [] },
];
const annotations = [
  { annotation_level: 'warning', message: 'Node.js 20 is deprecated.' },
  { annotation_level: 'failure', title: '', message: 'Process completed with exit code 1.' },
  { annotation_level: 'failure', title: 'Holdings scrape below floor', message: '18 of 101 funds fetched, floor 81 (StockAnalysis 1 of 70).' },
];
const base = { streak: { count: 1, since: '2026-12-14T13:30:50Z' }, dataFrom: '2026-12-09T00:29:37Z', runUrl: 'https://github.com/x/y/actions/runs/1' };

test('the 14 December run reads as the step, the reason and the age of the data', () => {
  const d = describeFailure(jobs, annotations);
  assert.deepStrictEqual(d.steps, ['Fetch holdings + build data.ts']);
  assert.deepStrictEqual(d.reasons, ['Holdings scrape below floor: 18 of 101 funds fetched, floor 81 (StockAnalysis 1 of 70).']);
  const m = buildAlert({ ...base, ...d, streak: { count: 11, since: '2026-12-09T13:30:53Z' } });
  assert.strictEqual(m.subject, 'Stockscout scrape FAILED, site still on 9 Dec 2026 holdings, 11 runs in a row');
  assert.match(m.text, /Failures in a row: 11, since 9 Dec 2026/);
  assert.match(m.html, /18 of 101 funds fetched/);
});

test('a failure after the commit says the data is out', () => {
  const d = describeFailure([{ name: 'scrape', conclusion: 'failure', steps: [ok('Commit and push'), { name: 'Send daily report email', conclusion: 'failure' }] }], []);
  const m = buildAlert({ ...base, ...d, dataFrom: '2026-12-15T06:31:32Z' });
  assert.strictEqual(m.subject, 'Stockscout scrape FAILED, after the data was published');
  assert.match(m.text, /15 Dec 2026, published by this run/);
  assert.match(m.text, /The step gave none/);
});

test('the streak stops at the last good run', () => {
  const r = (conclusion, created_at) => ({ conclusion, created_at });
  assert.deepStrictEqual(failureStreak([r('failure', 'b'), r('timed_out', 'a'), r('success', 'z'), r('failure', 'y')], 'c'), { count: 3, since: 'a' });
  assert.deepStrictEqual(failureStreak([r('success', 'a')], 'c'), { count: 1, since: 'c' });
  assert.deepStrictEqual(failureStreak([], 'c'), { count: 1, since: 'c' });
});

test('with nothing readable the email still says it failed, and what it could not read', () => {
  const m = buildAlert({ ...base, ...describeFailure(null, null), streak: null, dataFrom: null, notes: ['The run\'s steps could not be read (GitHub API HTTP 503).'] });
  assert.match(m.subject, /FAILED, site still on an unknown date holdings/);
  for (const k of ['Failed at', 'Reason', 'Failures in a row']) assert.ok(m.text.includes(`${k}: Could not be read. Open the run.`), k);
  assert.ok(!/not updated by this run|gave none/.test(m.text));
  assert.match(m.text, /HTTP 503/);
});

test('a reason is escaped, a test says TEST, and no copy carries an em or en dash', () => {
  const m = buildAlert({ ...base, ...describeFailure(jobs, [{ annotation_level: 'failure', message: '<b>bad</b> & worse' }]), test: true });
  assert.ok(m.html.includes('&lt;b&gt;bad&lt;/b&gt; &amp; worse'));
  assert.ok(m.subject.startsWith('TEST: '));
  assert.ok(!/[\u2013\u2014]/.test(m.subject + m.text + m.html));
});
