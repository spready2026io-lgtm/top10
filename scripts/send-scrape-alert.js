#!/usr/bin/env node
'use strict';

/**
 * send-scrape-alert.js
 * Emails the internal address when a holdings scrape fails. Both daily emails
 * run after the data commit, so a run that stops early sent nothing, and the
 * scrape failed 11 times between 9 and 14 December 2026 before anyone knew.
 *
 * Runs in the `alert` job of scrape-holdings.yml, which installs nothing from
 * package.json: the failure may be the install. SendGrid needs only fetch. GMX,
 * the fallback, needs nodemailer, which the job installs on its own.
 *
 * Needs GITHUB_TOKEN (actions: read, checks: read) and SENDGRID_API_KEY, or
 * GMX_USER + GMX_PASSWORD. Goes to REPORT_TO, else GMX_USER, as the scan report.
 * The repo and its logs are public, so no address is ever printed.
 */

const fs   = require('fs');
const path = require('path');
const { makeSender, makeGmxSender } = require('./send-daily-conviction');

const SITE_URL = 'https://stockscout.io';
const BAD = new Set(['failure', 'cancelled', 'timed_out']);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const day = iso => new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
const scrub = s => String(s).replace(/[^\s<>()"']+@[^\s<>()"']+/g, '<address>');

// The unbroken run of failures ending with this one. runs: newest first, this
// run left out. Returns { count, since } with this run counted.
function failureStreak(runs, thisStart) {
  let count = 1, since = thisStart;
  for (const r of runs) {
    if (!BAD.has(r.conclusion)) break;
    count++;
    since = r.created_at;
  }
  return { count, since };
}

// What failed, in words: the step of each failed job, and the reason the step
// gave through a "::error" line. The bare exit-code line says nothing. Either
// input is null when it could not be read, which is not the same as empty.
function describeFailure(jobs, annotations) {
  if (!jobs) return { steps: null, reasons: null, published: false };
  const steps = jobs.filter(j => BAD.has(j.conclusion)).map(j => {
    const s = (j.steps || []).find(x => BAD.has(x.conclusion));
    return s ? s.name : `the "${j.name}" job, before any step failed`;
  });
  const reasons = annotations && annotations
    .filter(a => a.annotation_level === 'failure' && !/^Process completed with exit code/.test(a.message || ''))
    .map(a => (a.title ? `${a.title}: ${a.message}` : a.message));
  const published = jobs.some(j => (j.steps || []).some(s => s.name === 'Commit and push' && s.conclusion === 'success'));
  return { steps, reasons, published };
}

// { subject, text, html } from a subject, [label, value] rows and one link.
// Shared with send-build-alert.js.
function renderAlert({ subject, rows, link }) {
  const text = `${subject}\n\n${rows.map(([k, v]) => `${k}: ${v}`).join('\n')}\n\n${link.label}: ${link.url}\nSite: ${SITE_URL}\n`;
  const html = `<!DOCTYPE html><html><head><meta charset="utf-8"></head>
<body style="margin:0;padding:24px 16px;background:#f8fafc;font-family:-apple-system,'Segoe UI',Arial,sans-serif;color:#0f172a;">
<div style="max-width:600px;margin:0 auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:10px;padding:22px 24px;">
<h1 style="font-size:18px;margin:0 0 16px;color:#b91c1c;">${esc(subject)}</h1>
<table style="width:100%;border-collapse:collapse;font-size:14px;line-height:1.5;">
${rows.map(([k, v]) => `<tr><td style="padding:8px 14px 8px 0;vertical-align:top;color:#475569;white-space:nowrap;">${esc(k)}</td><td style="padding:8px 0;vertical-align:top;overflow-wrap:anywhere;">${esc(v).replace(/\n/g, '<br>')}</td></tr>`).join('\n')}
</table>
<p style="margin:18px 0 0;font-size:14px;"><a href="${esc(link.url)}" style="color:#0f766e;font-weight:600;">${esc(link.label)}</a></p>
</div></body></html>`;
  return { subject, text, html };
}

function buildAlert({ steps, reasons, published, streak, dataFrom, runUrl, notes = [], test = false }) {
  const UNREAD = 'Could not be read. Open the run.';
  const where = steps?.length ? steps.join('; ') : UNREAD;
  const row = streak ? (streak.count > 1 ? `${streak.count}, since ${day(streak.since)}` : '1') : UNREAD;
  const data  = dataFrom ? day(dataFrom) : 'an unknown date';
  const subject = `${test ? 'TEST: ' : ''}Stockscout scrape FAILED` +
    (published ? ', after the data was published' : `, site still on ${data} holdings`) +
    (streak?.count > 1 ? `, ${streak.count} runs in a row` : '');
  const rows = [
    ['Failed at', where],
    ['Reason', !reasons ? UNREAD : reasons.length ? reasons.join('\n') : 'The step gave none. Open the run log.'],
    ['Holdings on the site', published ? `${data}, published by this run` : steps ? `${data}, not updated by this run` : data],
    ['Failures in a row', row],
    ...notes.map(n => ['Note', n]),
  ];
  return renderAlert({ subject, rows, link: { label: 'Open the failed run', url: runUrl } });
}

async function api(pathname) {
  const res = await fetch(`https://api.github.com/repos/${process.env.GITHUB_REPOSITORY}/${pathname}`, {
    headers: {
      Accept: 'application/vnd.github+json', 'User-Agent': 'stockscout-scrape-alert',
      ...(process.env.GITHUB_TOKEN ? { Authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {}),
    },
  });
  if (!res.ok) throw new Error(`GitHub API HTTP ${res.status} on ${pathname.split('?')[0]}`);
  return res.json();
}

// SendGrid, then GMX. Throws when neither took the message.
async function sendInternal(mail, tag) {
  const to = process.env.REPORT_TO || process.env.GMX_USER;
  if (!to) throw new Error('no internal address (REPORT_TO or GMX_USER)');

  const tried = [];
  for (const make of [makeSender, makeGmxSender]) {
    let name = make.name;
    try {
      const sender = make();
      if (!sender) { tried.push(`${name}: not configured`); continue; }
      name = sender.name;
      await sender.send({ to, ...mail });
      console.log(`[${tag}] Sent by ${name.split(' ')[0]}: ${mail.subject}`);
      return;
    } catch (e) {
      tried.push(`${name.split(' ')[0]}: ${scrub(e.message)}`);
      console.error(`[${tag}] ${tried.at(-1)}`);
    }
  }
  throw new Error(`no sender worked (${tried.join('; ')})`);
}

async function main() {
  const runId  = process.env.GITHUB_RUN_ID;
  const runUrl = `https://github.com/${process.env.GITHUB_REPOSITORY}/actions/runs/${runId}`;
  const notes  = [];
  // The email goes out even when a detail cannot be read; it then says so.
  const attempt = async (what, fallback, fn) => {
    try { return await fn(); }
    catch (e) {
      console.error(`[scrape-alert] ${what}: ${e.message}`);
      notes.push(`${what} could not be read (${e.message}).`);
      return fallback;
    }
  };

  const jobs = await attempt('The run\'s steps', null, async () => (await api(`actions/runs/${runId}/jobs`)).jobs);
  const annotations = !jobs ? null : await attempt('The failure reason', null, async () => {
    const failed = jobs.filter(j => BAD.has(j.conclusion));
    return (await Promise.all(failed.map(j => api(`check-runs/${j.id}/annotations`)))).flat();
  });
  const streak = await attempt('The run history', null, async () => {
    const branch = encodeURIComponent(process.env.GITHUB_REF_NAME || 'master');
    const { workflow_runs: runs } = await api(`actions/workflows/scrape-holdings.yml/runs?branch=${branch}&status=completed&per_page=60`);
    return failureStreak(runs.filter(r => String(r.id) !== String(runId)), new Date().toISOString());
  });
  const dataFrom = await attempt('The date of the last scan', null, async () =>
    JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'lib', 'scan-report.json'), 'utf8')).scanTimestamp);

  const mail = buildAlert({ ...describeFailure(jobs, annotations), streak, dataFrom, runUrl, notes, test: process.env.ALERT_TEST === 'true' });
  await sendInternal(mail, 'scrape-alert');
}

module.exports = { failureStreak, describeFailure, buildAlert, renderAlert, sendInternal, scrub, SITE_URL };

if (require.main === module) {
  main().catch(e => {
    console.log(`::error title=Scrape alert not sent::${scrub(e.message)}`);
    process.exit(1);
  });
}
