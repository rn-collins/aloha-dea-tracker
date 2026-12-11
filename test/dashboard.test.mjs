// The dashboard is the product: if it renders an empty shell, the site is a
// stub no matter how healthy the API is. These tests run the real renderer
// against a fixture, with no Redis and no network.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { renderPage } from '../api/dashboard.js';
import { classify, correctStored } from '../api/_classify.js';

const doc = (over = {}) => ({
  title: 'Schedules of Controlled Substances',
  document_number: '2026-00001',
  publication_date: '2026-08-12',
  type: 'Rule',
  category: 'Final Rule',
  signal_tier: 'high',
  abstract: 'The Drug Enforcement Administration issues this order.',
  url: 'https://www.federalregister.gov/documents/2026/08/12/2026-00001/x',
  citation: '91 FR 52013',
  ...over,
});

const register = (over = {}) => ({
  ok: true,
  last_sweep: '2026-08-18T04:01:15.818Z',
  source_health: {
    status: 'stale', stale: true, last_success: '2026-08-18T04:01:15.818Z',
    cadence: 'Weekly · Mondays 09:00 UTC', error: null,
  },
  total_documents: 3,
  high_signal_count: 2,
  categories: { 'Final Rule': 1, 'Temporary Order': 1, 'General Notice': 1 },
  documents: [
    doc(),
    doc({ category: 'Temporary Order', title: 'Temporary Placement', citation: '91 FR 52014' }),
    doc({ category: 'General Notice', signal_tier: 'reference', title: 'Exempt Chemical Preparations' }),
  ],
  ...over,
});

test('high-signal documents are rendered into the HTML', () => {
  const html = renderPage(register());
  assert.equal((html.match(/class="doc-card"/g) || []).length, 2 + 1); // 2 cards + the client template
  assert.ok(html.includes('Schedules of Controlled Substances'));
  assert.ok(html.includes('Temporary Placement'));
  assert.ok(html.includes('91 FR 52013'));
  // reference-tier documents are counted but not shown in the default view
  assert.ok(!html.includes('Exempt Chemical Preparations'));
  assert.ok(!html.includes('Fetching DEA Federal Register data'));
});

test('stats and pills agree with the register', () => {
  const html = renderPage(register());
  assert.match(html, /id="stat-relevant">2</);
  assert.match(html, /id="stat-rules">1</);
  assert.match(html, /id="doc-section-label">High-signal \(2\)</);
  assert.ok(html.includes('All (3)'));
  assert.ok(html.includes('General Notice (1)'));
});

test('staleness is stated, not hidden', () => {
  const html = renderPage(register());
  assert.ok(html.includes('Data may be stale'));
  assert.ok(html.includes('health-banner stale'));
});

test('hostile record content cannot inject markup', () => {
  const html = renderPage(register({
    documents: [doc({ title: '<script>alert(1)</script>', abstract: '"><img src=x onerror=alert(1)>' })],
    high_signal_count: 1,
  }));
  assert.ok(!html.includes('<script>alert(1)</script>'));
  assert.ok(!html.includes('<img src=x'));
  assert.ok(html.includes('&lt;script&gt;'));
});

test('only federalregister.gov links survive', () => {
  const html = renderPage(register({
    documents: [
      doc({ url: 'https://evil.example/phish', title: 'Off-domain' }),
      doc({ url: 'javascript:alert(1)', title: 'Script URL' }),
      doc({ url: 'https://www.federalregister.gov/documents/ok', title: 'Good link' }),
    ],
    high_signal_count: 3,
  }));
  assert.ok(!html.includes('evil.example'));
  assert.ok(!html.includes('javascript:alert'));
  assert.ok(html.includes('https://www.federalregister.gov/documents/ok'));
  assert.equal((html.match(/href="#"/g) || []).length, 2);
});

test('an unreadable store degrades to the loading state instead of a blank page', () => {
  const html = renderPage(null);
  assert.ok(html.includes('Fetching DEA Federal Register data'));
  assert.ok(html.includes('Source health is loading'));
  assert.match(html, /id="stat-relevant">&mdash;</);
});

test('the first screen says who it is for and what changed this week', () => {
  const html = renderPage(register());
  assert.ok(html.includes('What did the DEA'));
  assert.ok(html.includes('lawyers, law students'));
  // fixture: sweep Aug 18, two high-signal documents published Aug 12
  assert.match(html, /class="week-num">2<\/span> <span>new high-signal actions/);
  assert.ok(html.includes('href="#fr-2026-00001"'));
  assert.ok(html.includes('Plus 1 registration and enforcement notice published'));
  assert.ok(html.includes('This week (3)'));
});

test('the description is honest about the weekly cadence', () => {
  const html = renderPage(register());
  assert.ok(!/real-time/i.test(html));
  assert.ok(html.includes('Checked every Monday at 09:00 UTC'));
  assert.ok(html.includes('Checked Tue Aug 18 04:01 UTC'));
});

test('the browser re-render uses the same card template as the server', () => {
  const html = renderPage(register());
  const script = html.slice(html.lastIndexOf('<script>'));
  assert.ok(script.includes('function docCardsHtml('));
  assert.ok(script.includes('function esc('));
  assert.ok(!/onclick=/.test(html));
});

test('maker links go to the RN Selected Work home page, never /work', () => {
  const html = renderPage(register());
  assert.ok(!html.includes('rn-selected-work.vercel.app/work'));
  assert.ok(html.includes('href="https://rn-selected-work.vercel.app/">by RN Collins</a>'));
});

test('the 1970 archive scan is credited and described', () => {
  const html = renderPage(register());
  assert.ok(html.includes('src="/media/csa-1970-sec202.jpg"'));
  assert.match(html, /alt="Scanned page of Public Law 91-513/);
  assert.ok(html.includes('public domain (17 U.S.C. &sect;&nbsp;105)'));
  assert.ok(html.includes('id="q"'));
});

test('the page ends with the pitch linking to Selected Work', () => {
  const html = renderPage(register());
  assert.ok(html.includes('Need one of these for your beat, your team or your filings?'));
  assert.ok(html.includes("I’m RN Collins, a neuroscientist and law student, and I built this tracker."));
  assert.ok(html.includes('href="https://www.linkedin.com/in/rn-collins/" target="_blank" rel="noopener">Message me on LinkedIn</a>'));
  assert.ok(!/made by me|DMs are open/i.test(html)); // the client line stays off website copy
  assert.ok(html.includes('class="pitch-link" href="https://rn-selected-work.vercel.app/">See what I build'));
  assert.ok(!/creator-analyst/i.test(html));
  assert.ok(html.includes('https://github.com/rn-collins/aloha-dea-tracker'));
});

test('masthead, 7-day bars and status line', () => {
  const html = renderPage(register(), Date.parse('2026-08-19T00:00:00Z'));
  assert.ok(html.includes('Aloha DEA Tracker <a class="by"'));
  assert.ok(html.includes('<title>Aloha DEA Tracker: DEA Scheduling Monitor by RN Collins</title>'));
  assert.match(html, /<div class="bars" role="img" aria-label="DEA documents published per day, Wed, Aug 12: 3,/);
  assert.ok(html.includes('<span class="bar peak"><b>3</b>'));
  assert.ok(html.includes('<span class="st">Next: Mon Aug 24</span>'));
  // lead tape item is 7 days old: not fresh
  assert.ok(!html.includes('<li class="fresh">'));
  const fresh = renderPage(register(), Date.parse('2026-08-13T00:00:00Z'));
  assert.ok(fresh.includes('<li class="fresh">'));
});

test('filters are plain links and ?type= works without JavaScript', () => {
  const html = renderPage(register(), Date.now(), { type: 'All' });
  assert.ok(html.includes('<a class="cat-pill active" data-cat="All" href="/?type=All" aria-current="true">All (3)</a>'));
  assert.match(html, /id="doc-section-label">All DEA documents \(3\)</);
  assert.ok(html.includes('Exempt Chemical Preparations'));
  const bogus = renderPage(register(), Date.now(), { type: '<x>' });
  assert.match(bogus, /id="doc-section-label">High-signal \(2\)</);
});

test('the week panel says nothing was scheduled only when that is certain', () => {
  const line = 'No substance was scheduled this week.';
  // served markup only: the inline script carries the template's source
  const page = (documents) => renderPage(register({ documents, high_signal_count: documents.filter((d) => d.signal_tier === 'high').length })).split('<script>\n')[0];
  const tele = doc({ title: 'Special Registrations for Telemedicine and Limited State Telemedicine Registrations', abstract: 'The Ryan Haight Act generally requires an in-person medical evaluation.' });
  const none = page([tele]);
  assert.ok(none.includes('>' + line));
  assert.match(none, /class="week-num">1<\/span> <span>new high-signal action<\/span><\/p>/);
  // a placement, alone or beside a registration rule
  const placed = doc({ title: 'Schedules of Controlled Substances: Placement of Oveporexton in Schedule IV' });
  assert.ok(!page([placed]).includes('>' + line));
  const both = page([tele, placed]);
  assert.ok(!both.includes('>' + line));
  assert.match(both, /class="week-num">2<\/span> <span>new high-signal actions<\/span><\/p>/);
  // unclear: a listing, a correction, or a general notice that talks of placement
  for (const d of [
    doc({ title: 'Specific Listing for 3-Chloromethcathinone, A Currently Controlled Schedule I Substance' }),
    doc({ title: 'Schedules of Controlled Substances: Placement of X in Schedule I; Correction' }),
    doc({ category: 'General Notice', signal_tier: 'reference', title: 'Notice', abstract: 'This order places X in schedule I.' }),
  ]) assert.ok(!page([d]).includes('>' + line), d.title);
  assert.ok(!page([]).includes('>' + line), 'an empty week claims nothing');
  // proposals and notices of intent do not schedule anything yet
  assert.ok(page([doc({ category: 'Notice of Intent', title: 'Schedules of Controlled Substances: Temporary Placement of X in Schedule I' })]).includes('>' + line));
});

test('display text is tidied without touching the data', () => {
  const d = doc({ title: 'Schedules of Controlled Substances: Temporary Placement of 7- Hydroxymitragynine in Schedule I; Correction', abstract: ('Two 3- and 5-year terms. ' + 'word '.repeat(80)).slice(0, 299) + '.' });
  const before = JSON.stringify(d);
  const html = renderPage(register({ documents: [d], high_signal_count: 1 }));
  assert.ok(html.includes('7-Hydroxymitragynine') && !html.includes('7- Hydroxymitragynine'));
  assert.ok(html.includes('3- and 5-year'));
  assert.ok(html.includes('<span class="tag-corr">Correction</span>'));
  assert.ok(!/\.(…|&hellip;)<\/p>/.test(html));
  assert.equal(JSON.stringify(d), before);
});

test('tiles claim only the 180-day window', () => {
  const html = renderPage(register());
  assert.ok(!html.includes('open for public input'));
  assert.equal((html.match(/<div class="stat-sub">last 180 days<\/div>/g) || []).length, 3);
});

// Real DEA titles, action lines and (shortened) abstracts.
const withdrawnOrder = { type: 'Rule', title: 'Withdrawal of Temporary Placement of Mitragynine Pseudoindoxyl in Schedule I', action: 'Withdrawal of temporary order.',
  abstract: 'On August 26, 2026, the Drug Enforcement Administration (DEA) issued a temporary order to temporarily place mitragynine pseudoindoxyl in schedule I.' };
const withdrawnIntent = { type: 'Proposed Rule', title: 'Withdrawal of Notice of Intent to Temporarily Place 7-Hydroxymitragynine Above a Specified Threshold in Schedule I', action: 'Withdrawal of notice of intent.',
  abstract: 'On July 6, 2026, DEA issued a notice of intent to publish a temporary order to schedule 7-hydroxymitragynine in schedule I.' };

test('withdrawals have their own type, from the title or the action line', () => {
  const w = { category: 'Withdrawal', signal_tier: 'high' };
  assert.deepEqual(classify(withdrawnOrder), w);
  assert.deepEqual(classify(withdrawnIntent), w);
  assert.deepEqual(classify({ type: 'Proposed Rule', title: 'Schedules of Controlled Substances: Rescheduling of Marijuana; Withdrawal' }), w);
  // only the action line says it
  assert.deepEqual(classify({ type: 'Proposed Rule', title: 'Schedules of Controlled Substances: Placement of X in Schedule I', action: 'Withdrawal of proposed rule and withdrawal of notice of hearing.' }), w);
});

test('a mention of a withdrawal is not a withdrawal', () => {
  const order = { type: 'Rule', title: 'Schedules of Controlled Substances: Temporary Placement of MGM-15 and MGM-16 in Schedule I', action: 'Temporary amendment; temporary scheduling order.',
    abstract: 'DEA is issuing this temporary order. DEA is publishing a withdrawal of the August 26, 2026 temporary order elsewhere in this issue.' };
  assert.equal(classify(order).category, 'Temporary Order');
  for (const d of [
    { type: 'Notice', title: 'Mark Allen, D.D.S.; Rescission of Final Agency Action and Withdrawal of Order To Show Cause' },
    { type: 'Notice', title: 'Withdrawal of Order To Show Cause', abstract: 'The registrant handled schedule II controlled substances.' },
    { type: 'Rule', title: 'Dispensing of Narcotic Drugs To Relieve Acute Withdrawal Symptoms of Opioid Use Disorder', action: 'Final rule.' },
    { type: 'Rule', title: 'Technical Amendment to the Regulation Regarding Amendments to Applications', abstract: 'The provision regarding amendments to and withdrawal of registration applications also applies to renewal.' },
  ]) assert.notEqual(classify(d).category, 'Withdrawal', d.title);
});

test('stored withdrawals are relabelled on read', () => {
  const saved = (d, category) => correctStored({ ...d, action: undefined, category, signal_tier: 'high' }).category;
  assert.equal(saved(withdrawnOrder, 'Temporary Order'), 'Withdrawal');
  assert.equal(saved(withdrawnIntent, 'Notice of Intent'), 'Withdrawal');
});

test('withdrawals show what was withdrawn and count as nothing else', () => {
  const rows = [doc({ ...withdrawnOrder, ...classify(withdrawnOrder), document_number: 'a' }), doc({ ...withdrawnIntent, ...classify(withdrawnIntent), document_number: 'b' })];
  const html = renderPage(register({ documents: rows, categories: { Withdrawal: 2 }, high_signal_count: 2, total_documents: 2 })).split('<script>\n')[0];
  const week = html.split('id="this-week"')[1].split('id="source-health"')[0];
  const list = html.split('id="doc-list"')[1];
  for (const part of [week, list]) {
    assert.equal((part.match(/class="doc-type-badge badge-Notice"[^>]*>Withdrawal</g) || []).length, 2);
    assert.ok(part.includes('<span class="tag-corr">Withdraws a temporary order</span>'));
    assert.ok(part.includes('<span class="tag-corr">Withdraws a notice of intent</span>'));
  }
  assert.ok(html.includes('Withdrawal (2)'));
  assert.match(html, /id="stat-temp">0</);
  assert.ok(html.includes('incl. 0 notices of intent'));
  assert.ok(html.includes('<div class="latest" id="latest"></div>'));
  assert.ok(!html.includes('>No substance was scheduled this week.'));
});

test('the link card is set for both tag families and matches the file', async () => {
  const { readFile } = await import('node:fs/promises');
  const html = renderPage(register());
  for (const k of ['property="og:image', 'name="twitter:image']) {
    assert.ok(html.includes(`${k}" content="https://aloha-dea-tracker.vercel.app/og-card.png"`));
    assert.ok(html.includes(`${k}:width" content="1200"`));
    assert.ok(html.includes(`${k}:height" content="630"`));
    assert.ok(html.includes(`${k}:alt" content="Aloha DEA Tracker by RN Collins.`));
  }
  assert.ok(html.includes('name="twitter:card" content="summary_large_image"'));
  const png = await readFile(new URL('../og-card.png', import.meta.url));
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [1200, 630]);
  assert.ok(png.length < 1024 * 1024);
});

test('a schedule and its numeral stay on one line in titles', () => {
  const html = renderPage(register({ documents: [doc({ title: 'Schedules of Controlled Substances: Placement of Oveporexton in Schedule IV' })] }));
  assert.ok(html.includes('Placement of Oveporexton in Schedule IV'));
});

const intent = {
  type: 'Proposed Rule',
  title: 'Schedules of Controlled Substances: Temporary Placement of MGM-15 and MGM-16 in Schedule I',
  abstract: 'The Drug Enforcement Administration (DEA) is issuing this notice of intent to publish a temporary order to schedule two substances.',
};

test('a notice of intent is not classified as a temporary order', () => {
  assert.deepEqual(classify(intent), { category: 'Notice of Intent', signal_tier: 'high' });
  const order = { ...intent, type: 'Rule', abstract: 'The Administrator is issuing this temporary order to schedule two substances.' };
  assert.deepEqual(classify(order), { category: 'Temporary Order', signal_tier: 'high' });
});

test('stored records are corrected on read, and only those', () => {
  const stored = { ...intent, category: 'Temporary Order', signal_tier: 'high' };
  assert.equal(correctStored(stored).category, 'Notice of Intent');
  assert.equal(stored.category, 'Temporary Order');
  const order = doc({ category: 'Temporary Order', title: 'Temporary Placement' });
  assert.equal(correctStored(order), order);
  const final = doc({ abstract: intent.abstract });
  assert.equal(correctStored(final), final);
});

test('the notice of intent label and filter are rendered', () => {
  const html = renderPage(register({
    documents: [doc({ ...intent, category: 'Notice of Intent' }), doc({ category: 'Temporary Order', title: 'Temporary Placement' })],
    categories: { 'Notice of Intent': 1, 'Temporary Order': 1 },
    total_documents: 2,
  }));
  assert.match(html, /class="doc-type-badge badge-Intent"[^>]*>Notice of Intent</);
  assert.ok(html.includes('Notice of Intent (1)'));
  assert.match(html, /id="stat-temp">2</); // the tile says how many are notices
  assert.ok(html.includes('last 180 days, incl. 1 notice of intent'));
});

// A publication date is a calendar day, not a moment. Run in its own process
// so the timezone is set before any date is formatted.
test('publication dates do not shift for readers in Hawaii', () => {
  const script = `
    const { renderPage } = await import(${JSON.stringify(new URL('../api/dashboard.js', import.meta.url).href)});
    const html = renderPage({ source_health: {}, categories: {}, high_signal_count: 1, documents: [
      { title: 'T', category: 'Notice of Intent', signal_tier: 'high', publication_date: '2026-10-14', citation: '91 FR 65370' },
    ] });
    const opts = "{ month: 'short', day: 'numeric', year: 'numeric' }";
    const browser = html.split('<script>').pop().match(/function fmtDay\\(d, opts\\) \\{[\\s\\S]*?\\n\\}/)[0];
    console.log(JSON.stringify({
      offset: new Date('2026-10-14').getTimezoneOffset(),
      server: html.match(/91 FR 65370 &middot; ([^<]*)</)[1],
      browser: new Function(browser + '; return fmtDay("2026-10-14", ' + opts + ');')(),
    }));`;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, TZ: 'Pacific/Honolulu' }, encoding: 'utf8',
  });
  assert.deepEqual(JSON.parse(out), { offset: 600, server: 'Oct 14, 2026', browser: 'Oct 14, 2026' });
});
