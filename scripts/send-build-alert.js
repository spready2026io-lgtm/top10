#!/usr/bin/env node
'use strict';

/**
 * send-build-alert.js
 * Emails the internal address when Vercel fails to build the production site.
 * A failed build leaves the previous version live, so nothing looks broken: on
 * 2026-12-15 a scrape passed, its data was committed, the build failed and only
 * a look at the page's own date showed it.
 *
 * Runs in build-alert.yml on GitHub's deployment_status event, which Vercel's
 * GitHub app sends for every deployment. No Vercel token is needed, and none is
 * used, so the build's own error is not quoted: the email links to it. Installs
 * nothing from package.json, like send-scrape-alert.js, whose mail code it uses.
 */

const fs = require('fs');
const { renderAlert, sendInternal, scrub, SITE_URL } = require('./send-scrape-alert');

// The team's project page. A deployment's page is this plus its id without "dpl_".
const VERCEL_PROJECT = 'https://vercel.com/spready2026io-5260s-projects/top10';

// The date stamp the home page shows, read from the live site, so the email says
// what visitors see and not what the repository holds. Null when it is not there.
function readStamp(html) {
  const m = String(html).match(/(?:January|February|March|April|May|June|July|August|September|October|November|December) \d{1,2}, \d{4} at \d{1,2}:\d{2} [AP]M ET/);
  return m ? m[0] : null;
}

// event: the deployment_status payload. commit: first line of the message of the
// commit that did not build.
function buildMail({ event, commit, stamp, test = false }) {
  const desc = event.deployment_status?.description || '';
  const id   = desc.match(/\bdpl_([A-Za-z0-9]+)/)?.[1];
  const sha  = (event.deployment?.sha || '').slice(0, 7) || 'unknown';
  const said = desc.split(/[\u2013\u2014:]/)[0].trim();
  return renderAlert({
    subject: `${test ? 'TEST: ' : ''}Stockscout website build FAILED, ` +
      (stamp ? `site still on ${stamp} data` : 'the last change is not live'),
    rows: [
      ['Not live yet', `${commit || 'commit message could not be read'} (${sha})`],
      ['Data on the site', stamp || 'Could not be read from the home page.'],
      ['Vercel says', said || 'Nothing beyond the failure.'],
      ['What to do', 'Open the build and read its last lines. If a download or a service did not answer, press Redeploy there. Otherwise the change itself needs a fix.'],
    ],
    link: { label: 'Open the failed build', url: id ? `${VERCEL_PROJECT}/${id}` : `${VERCEL_PROJECT}/deployments` },
  });
}

async function main() {
  const event = JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
  let stamp = null;
  try {
    const res = await fetch(SITE_URL, { signal: AbortSignal.timeout(20000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    stamp = readStamp(await res.text());
    if (!stamp) console.error('[build-alert] The home page carries no date stamp in the known format.');
  } catch (e) {
    console.error(`[build-alert] The home page could not be read: ${e.message}`);
  }
  const commit = (process.env.COMMIT_SUBJECT || '').trim();
  await sendInternal(buildMail({ event, commit, stamp, test: process.env.ALERT_TEST === 'true' }), 'build-alert');
}

module.exports = { readStamp, buildMail };

if (require.main === module) {
  main().catch(e => {
    console.log(`::error title=Build alert not sent::${scrub(e.message)}`);
    process.exit(1);
  });
}
