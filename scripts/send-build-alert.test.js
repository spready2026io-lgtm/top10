'use strict';

// The failed-build email. Run: node --test scripts/*.test.js

const test = require('node:test');
const assert = require('node:assert');
const { readStamp, buildMail } = require('./send-build-alert');

// As GitHub recorded the failed build of 2026-12-15.
const event = {
  deployment: { sha: '6447675fa89a5a1409108af1641928812287a237', environment: 'Production' },
  deployment_status: { state: 'failure', environment: 'Production',
    description: 'Deployment has failed \u2014 run this Vercel CLI command: npx vercel inspect dpl_DfM9iNfQfUnQxiHzVv7jVPdiBhGE --logs' },
};
const commit = 'data: ETF holdings update 2026-12-15';
const stamp = 'December 15, 2026 at 1:31 AM ET';

test('the 15 December build reads as what is stuck, what visitors see and where to look', () => {
  const m = buildMail({ event, commit, stamp });
  assert.strictEqual(m.subject, 'Stockscout website build FAILED, site still on December 15, 2026 at 1:31 AM ET data');
  assert.match(m.text, /Not live yet: data: ETF holdings update 2026-12-15 \(6447675\)/);
  assert.match(m.text, /Vercel says: Deployment has failed\n/);
  assert.match(m.text, /https:\/\/vercel\.com\/spready2026io-5260s-projects\/top10\/DfM9iNfQfUnQxiHzVv7jVPdiBhGE\n/);
  assert.ok(!/[\u2013\u2014]/.test(m.subject + m.text + m.html));
});

test('a missing stamp, id, commit or description is said, never guessed', () => {
  const m = buildMail({ event: { deployment: {}, deployment_status: {} }, commit: '', stamp: null });
  assert.strictEqual(m.subject, 'Stockscout website build FAILED, the last change is not live');
  assert.match(m.text, /commit message could not be read \(unknown\)/);
  assert.match(m.text, /Could not be read from the home page/);
  assert.match(m.text, /top10\/deployments\n/);
});

test('the stamp is read from the page as it is served', () => {
  assert.strictEqual(readStamp('<p>Updated <!-- -->December 15, 2026 at 1:53 AM ET</p>'), 'December 15, 2026 at 1:53 AM ET');
  assert.strictEqual(readStamp('<p>Updated today</p>'), null);
});

test('a commit message is escaped and a test says TEST', () => {
  const m = buildMail({ event, commit: '<script>x</script>', stamp, test: true });
  assert.ok(m.html.includes('&lt;script&gt;'));
  assert.ok(!m.html.includes('<script>'));
  assert.ok(m.subject.startsWith('TEST: '));
});
