import { loadRegister } from './_register.js';
import { loadPreviewRegister } from './_preview.js';

// ---------------------------------------------------------------------------
// Shared templates.
//
// Every function in this block is self-contained (no module-level names) so
// that the server can call it AND inject its source into the browser script
// with Function.prototype.toString(). One template, two callers: the server-
// rendered list and the filtered list the browser draws can no longer drift.
// ---------------------------------------------------------------------------

function esc(v) {
  return String(v == null ? '' : v)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// Only federalregister.gov over https is linkable. The register is built from
// that API, so anything else in the field is corrupt data, not a destination.
function safeHref(value) {
  try {
    const url = new URL(value);
    const ok = url.protocol === 'https:' &&
      (url.hostname === 'federalregister.gov' || url.hostname.endsWith('.federalregister.gov'));
    return ok ? url.href : '#';
  } catch { return '#'; }
}

function badgeClassOf(cat) {
  return ({
    'Final Rule': 'badge-Rule',
    'Proposed Rule': 'badge-Proposed',
    'Notice of Intent': 'badge-Intent',
    'APQ / Quota': 'badge-APQ',
    'Temporary Order': 'badge-Temp',
    'Withdrawal': 'badge-Notice',
    'Registration': 'badge-Registration',
    'General Notice': 'badge-Notice',
  })[cat] || 'badge-Notice';
}

// Fixed to UTC: the server and the reader are rarely in the same timezone, and
// a date that changes between the served HTML and the re-render is a bug that
// only shows up for readers near midnight.
function fmtDay(d, opts) {
  const t = new Date(d);
  return Number.isNaN(t.getTime()) ? '' :
    t.toLocaleDateString('en-US', { timeZone: 'UTC', ...opts });
}

// "This week" is the seven days that the latest Monday sweep covered: the
// publication dates after (sweep - 7 days) up to and including the sweep day.
function weekWindow(lastSweep) {
  const t = new Date(lastSweep);
  if (!lastSweep || Number.isNaN(t.getTime())) return null;
  const to = t.toISOString().slice(0, 10);
  const from = new Date(t.getTime() - 7 * 864e5).toISOString().slice(0, 10);
  return { from, to };
}

function inWeek(doc, win) {
  return !!win && doc.publication_date > win.from && doc.publication_date <= win.to;
}

// A title never breaks between "Schedule" and its numeral.
function titleText(v) {
  return cleanText(v).replace(/\b(Schedules?) (?=[IV]+\b)/g, '$1\u00a0');
}

// Display only: the Federal Register's plain text keeps line-break spaces after
// hyphens ("7- Hydroxymitragynine"). Suspended hyphens ("3- and 5-year") stay.
function cleanText(v) {
  return String(v == null ? '' : v)
    .replace(/([0-9A-Za-z\])])- (?!(?:and|or|to|through)\b)(?=[0-9A-Za-z(\[])/g, '$1-')
    .replace(/\s+/g, ' ').trim();
}

// The sweep stores the first 300 characters. End a cut abstract on a whole
// word with one ellipsis.
function abstractText(v) {
  const raw = String(v == null ? '' : v);
  if (raw.length < 300) return cleanText(raw);
  const whole = /[\s.,;:)\]]$/.test(raw) ? raw : raw.replace(/\s+\S*$/, '');
  return cleanText(whole).replace(/[\s.,;:]+$/, '') + '…';
}

// A second tag beside the type. A withdrawal's says what was withdrawn, when
// the title names it. A correction keeps the type of what it corrects.
function docTag(doc) {
  const t = String(doc.title || '');
  if (doc.category === 'Withdrawal') {
    return /\bwithdrawal of (the )?notice of intent\b/i.test(t) ? 'Withdraws a notice of intent'
      : /\bwithdrawal of (the )?temporary (order|placement|scheduling)\b/i.test(t) ? 'Withdraws a temporary order' : '';
  }
  return /;\s*correction\.?\s*$/i.test(t) ? 'Correction' : '';
}

// Did this document put a substance in a schedule, move it, or take it out?
// 'yes' and 'no' need positive evidence; anything else is 'unknown'.
function schedulingEffect(doc) {
  const title = cleanText(doc.title).toLowerCase();
  const text = title + ' ' + cleanText(doc.abstract).toLowerCase();
  const moves = /\b(plac(e|es|ed|ing|ement)|re-?schedul\w*|de-?schedul\w*|transfer\w*|remov(e|es|ed|ing|al)|add(s|ed|ing|ition)?|listing|temporar\w*)\b/;
  if (doc.category === 'Withdrawal' || docTag(doc)) return 'unknown';
  if (['Proposed Rule', 'Notice of Intent', 'APQ / Quota', 'Registration'].includes(doc.category)) return 'no';
  if (['Final Rule', 'Temporary Order'].includes(doc.category) && /\bplacement of .+ (in|into) schedule [iv]+\b/.test(title)) return 'yes';
  if (doc.category === 'Final Rule' && /\b(registrations?|telemedicine|recordkeeping|reporting|fees?)\b/.test(title) && !moves.test(text)) return 'no';
  if (doc.category === 'General Notice' && !(moves.test(text) && /\bschedules? [iv]+\b/.test(text))) return 'no';
  return 'unknown';
}

// True only when the week has documents and every one is known not to schedule
// anything. An empty week says nothing: it could be a gap in the data.
function nothingScheduled(weekDocs) {
  return weekDocs.length > 0 && weekDocs.every((d) => schedulingEffect(d) === 'no');
}

function healthText(health) {
  const state = health.stale ? 'stale' : (health.status || 'unknown');
  const title = { healthy: 'Source healthy', stale: 'Data may be stale', failed: 'Source refresh failed' }[state] || 'Source health unavailable';
  const t = health.last_success ? new Date(health.last_success) : null;
  const detail = t && !Number.isNaN(t.getTime())
    ? 'Last sweep ' + fmtDay(t, { month: 'short', day: 'numeric' }) + ', ' + t.toLocaleTimeString('en-US', { timeZone: 'UTC', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }) + ' UTC'
    : 'No successful sweep recorded';
  return { state, title, detail: detail + (health.error ? '. The previous dataset is still shown.' : '') };
}

// The newest documents that did place a substance in a schedule.
function renderLatest(docs) {
  const rows = docs.filter((d) => schedulingEffect(d) === 'yes')
    .sort((a, b) => String(b.publication_date).localeCompare(String(a.publication_date))).slice(0, 3);
  if (!rows.length) return '';
  return '<h2 class="latest-title">Last substances scheduled</h2><ol class="latest-list">' + rows.map((d) =>
    '<li><a href="#fr-' + esc(d.document_number) + '"><span class="latest-date">' + fmtDay(d.publication_date, { month: 'short', day: 'numeric' }) + '</span><span>'
    + esc(titleText(d.title).replace(/^Schedules? of Controlled Substances?:\s*/i, '')) + '</span></a></li>').join('') + '</ol>';
}

function docCardsHtml(docs) {
  // "Schedules of Controlled Substances:" opens most scheduling titles; it
  // becomes a small kicker so the substance leads.
  const split = (t) => {
    const m = /^(Schedules? of Controlled Substances?):\s*/i.exec(String(t || ''));
    return m ? [m[1], String(t).slice(m[0].length)] : ['', String(t || '')];
  };
  const arrow = '<svg class="arr" width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="M3 9 9 3M4 3h5v5" fill="none" stroke="currentColor" stroke-width="1.7"/></svg>';
  return docs.map((doc) => {
    const [kicker, title] = split(titleText(doc.title));
    const day = fmtDay(doc.publication_date, { month: 'short', day: 'numeric', year: 'numeric' });
    const id = esc(doc.document_number);
    return '\n    <div class="doc-card" id="fr-' + id + '" role="listitem">'
    + '<span class="doc-type-badge ' + badgeClassOf(doc.category) + '">' + esc(doc.category) + '</span>'
    + '<div class="doc-body">'
    + (docTag(doc) ? '<span class="tag-corr">' + docTag(doc) + '</span>' : '')
    + (kicker ? '<span class="doc-kicker">' + esc(kicker) + '</span>' : '')
    + '<a class="doc-link" href="' + safeHref(doc.url) + '" target="_blank" rel="noopener noreferrer"><span class="doc-title-text">' + esc(title) + '</span><span class="sr-only"> (opens the Federal Register)</span></a>'
    + '<span class="doc-meta">' + esc(doc.citation) + ' &middot; ' + day + '</span>'
    + (doc.abstract ? '<p class="doc-abstract" id="ab-' + id + '">' + esc(abstractText(doc.abstract)) + '</p><button type="button" class="ab-more" aria-expanded="false" aria-controls="ab-' + id + '">Show more</button>' : '')
    + '</div>'
    + '<div class="doc-side" aria-hidden="true"><span class="side-cite">' + esc(doc.citation) + '</span><span class="side-date">' + day + '</span><span class="side-open">Open in FR ' + arrow + '</span></div>'
    + '</div>';
  }).join('');
}

function pillHtml(cat, count, active) {
  const href = cat === 'High-signal' ? '/' : '/?type=' + encodeURIComponent(cat);
  return '<a class="cat-pill ' + (active ? 'active' : 'inactive') + '" data-cat="' + esc(cat) + '" href="' + esc(href) + '"' + (active ? ' aria-current="true"' : '') + '>' + esc(cat) + ' (' + count + ')</a>';
}

// One filter for the server (no-JS ?type= links) and the browser.
function filterDocs(docs, cat, query, win) {
  let out = cat === 'All' ? docs
    : cat === 'High-signal' ? docs.filter((d) => d.signal_tier === 'high')
    : cat === 'This week' ? docs.filter((d) => inWeek(d, win))
    : docs.filter((d) => d.category === cat);
  const terms = String(query || '').toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length) {
    out = out.filter((d) => {
      const raw = [d.title, d.abstract, d.citation, d.document_number, d.category].join(' ');
      const hay = (raw + ' ' + cleanText(raw)).toLowerCase();
      // Kratom compounds are named by their alkaloids in the Federal Register.
      return terms.every((t) => hay.includes(t) || (t === 'kratom' && hay.includes('mitragyn')));
    });
  }
  return out;
}

// "Checked Mon, Dec 7, 09:00 UTC · next check Mon, Dec 14". The cron runs
// Mondays at 09:00 UTC (vercel.json), which is Sunday 23:00 in Hawaiʻi, so the
// line stays in UTC rather than pretend to a local day.
function checkLine(lastSweep, now) {
  if (!lastSweep) return 'Awaiting first weekly check';
  const t = new Date(lastSweep);
  if (Number.isNaN(t.getTime())) return 'Awaiting first weekly check';
  const n = new Date(now);
  const next = new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate(), 9, 0, 0));
  const add = (8 - next.getUTCDay()) % 7; // days until Monday
  next.setUTCDate(next.getUTCDate() + add);
  if (next <= n) next.setUTCDate(next.getUTCDate() + 7);
  const day = (d) => d.toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' }).replace(/,/g, '');
  const hm = t.toLocaleTimeString('en-US', { timeZone: 'UTC', hour: '2-digit', minute: '2-digit', hour12: false });
  return '<span class="st">Checked ' + day(t) + ' ' + hm + ' UTC</span><span class="st-sep" aria-hidden="true"> · </span><span class="st">Next: ' + day(next) + '</span>';
}

// ---------------------------------------------------------------------------
// Server-only pieces.
// ---------------------------------------------------------------------------

const PRIMARY = ['This week', 'High-signal', 'All'];
const TYPE_ORDER = ['Final Rule', 'Proposed Rule', 'Notice of Intent', 'Temporary Order', 'Withdrawal', 'APQ / Quota', 'Registration', 'General Notice'];

function typeList(categories) {
  const available = Object.keys(categories || {});
  return [...TYPE_ORDER.filter((c) => available.includes(c)), ...available.filter((c) => !TYPE_ORDER.includes(c)).sort()];
}

function renderPills(reg, weekCount, activeCat) {
  const counts = { 'This week': weekCount, 'High-signal': reg.high_signal_count, 'All': reg.total_documents };
  const primary = PRIMARY.map((c) => pillHtml(c, counts[c], c === activeCat)).join('');
  const types = typeList(reg.categories).map((c) => pillHtml(c, reg.categories[c] || 0, c === activeCat)).join('');
  return { primary, types };
}

function renderTape(docs, now) {
  if (!docs.length) return '';
  // The lead item turns amber while it is under 72 hours old.
  const fresh = (d) => (now - Date.parse(d.publication_date + 'T00:00:00Z')) < 72 * 36e5;
  // Ticker labels drop the boilerplate the Federal Register puts on every
  // scheduling title, so the tape shows the substance, not the heading.
  const tapeTitle = (t) => cleanText(t)
    .replace(/^Schedules? of Controlled Substances?:\s*/i, '')
    .replace(/\s+/g, ' ');
  const items = docs.map((d, i) => `<li${i === 0 && fresh(d) ? ' class="fresh"' : ''}><span class="tape-cite">${esc(d.citation)}</span><span class="tape-cat ${badgeClassOf(d.category)}">${esc(d.category)}</span><span class="tape-title">${esc(tapeTitle(d.title))}</span><span class="tape-date">${fmtDay(d.publication_date, { month: 'short', day: 'numeric' })}</span></li>`).join('');
  // The list is drawn twice so the loop is seamless. The tape is decorative:
  // the same records are in the week panel and the register below.
  return `<div class="tape" aria-hidden="true"><ul class="tape-run">${items}${items}</ul></div>`;
}

function renderWeek(reg, win, weekHigh, weekAll, latestHigh) {
  if (!reg) {
    return `<p class="week-kicker">This week</p><p class="week-count">Loading this week's Federal Register check.</p>`;
  }
  if (!win) {
    return `<p class="week-kicker">This week</p><p class="week-count">The first weekly check has not run yet.</p>`;
  }
  const first = new Date(Date.parse(win.from + 'T12:00:00Z') + 864e5);
  const range = `${fmtDay(first, { month: 'short', day: 'numeric' })}&nbsp;to&nbsp;${fmtDay(win.to + 'T12:00:00Z', { month: 'short', day: 'numeric' })}`;
  const others = weekAll.length - weekHigh.length;
  const otherLine = others > 0
    ? `<p class="week-other">Plus ${others} registration and enforcement notice${others === 1 ? '' : 's'} published the same week. Use the <strong>This week</strong> filter below to see them.</p>`
    : '';
  // 7-day sparkline of DEA documents published per day in the window.
  const days = [];
  for (let i = 1; i <= 7; i++) days.push(new Date(Date.parse(win.from + 'T00:00:00Z') + i * 864e5).toISOString().slice(0, 10));
  const perDay = days.map((d) => weekAll.filter((x) => x.publication_date === d).length);
  const max = Math.max(1, ...perDay);
  const spark = '<div class="bars" role="img" aria-label="DEA documents published per day, ' + days.map((d, i) => fmtDay(d + 'T12:00:00Z', { weekday: 'short', month: 'short', day: 'numeric' }) + ': ' + perDay[i]).join(', ') + '">'
    + perDay.map((v, i) => '<span class="bar' + (v === max && v > 0 ? ' peak' : '') + '"><b>' + (v || '') + '</b><i style="height:' + (v ? Math.max(12, Math.round(v / max * 100)) : 4) + '%"></i><em>' + fmtDay(days[i] + 'T12:00:00Z', { weekday: 'narrow' }) + '</em></span>').join('')
    + '</div>';
  const verdict = nothingScheduled(weekAll) ? '<p class="week-verdict">No substance was scheduled this week.</p>' : '';
  const item = (d) => `<li><a href="#fr-${esc(d.document_number)}"><span class="doc-type-badge ${badgeClassOf(d.category)}">${esc(d.category)}</span>${docTag(d) ? `<span class="tag-corr">${docTag(d)}</span>` : ''}<span class="week-title">${esc(titleText(d.title))}</span><span class="week-meta">${esc(d.citation)} &middot; ${fmtDay(d.publication_date, { weekday: 'short', month: 'short', day: 'numeric' })}</span></a></li>`;

  if (weekHigh.length) {
    return `<div class="week-head"><p class="week-kicker">This week &middot; ${range}</p>${spark}</div>
      <p class="week-count"><span class="week-num">${weekHigh.length}</span> <span>new high-signal action${weekHigh.length === 1 ? '' : 's'}</span></p>${verdict}
      <ol class="week-list">${weekHigh.map(item).join('')}</ol>${otherLine}`;
  }
  return `<div class="week-head"><p class="week-kicker">This week &middot; ${range}</p>${spark}</div>
    <p class="week-count"><span class="week-num">0</span> <span>new high-signal actions</span></p>${verdict}
    ${latestHigh ? `<p class="week-other">Most recent high-signal action:</p><ol class="week-list">${item(latestHigh)}</ol>` : ''}${otherLine}`;
}

// Split from the handler so the whole page can be rendered (and asserted)
// from a fixture, with no Redis and no network. `reg` is a loadRegister()
// payload, or null when the store could not be read.
export function renderPage(reg, now = Date.now(), view = {}) {
  const health = reg ? healthText(reg.source_health || {}) : { state: '', title: 'Source health is loading', detail: '' };

  const lastUpdated = !reg ? 'Loading...' : checkLine(reg.last_sweep, now);

  const cats = reg?.categories || {};
  const statRelevant = reg ? reg.high_signal_count : '&mdash;';
  const statRules = reg ? (cats['Final Rule'] || 0) : '&mdash;';
  const statProposed = reg ? (cats['Proposed Rule'] || 0) : '&mdash;';
  const statTemp = reg ? ((cats['Temporary Order'] || 0) + (cats['Notice of Intent'] || 0) + (cats['APQ / Quota'] || 0)) : '&mdash;';
  const statTempSub = reg ? `last 180 days, incl. ${cats['Notice of Intent'] || 0} notice${cats['Notice of Intent'] === 1 ? '' : 's'} of intent` : 'last 180 days';

  const docs = reg?.documents || [];
  const highDocs = docs.filter((d) => d.signal_tier === 'high');
  const win = reg ? weekWindow(reg.last_sweep) : null;
  const weekAll = docs.filter((d) => inWeek(d, win));
  const weekHigh = weekAll.filter((d) => d.signal_tier === 'high');
  const latestHigh = [...highDocs].sort((a, b) => String(b.publication_date).localeCompare(String(a.publication_date)))[0] || null;

  // ?type= and ?q= work without JavaScript: the server applies the same filter.
  const known = ['This week', 'High-signal', 'All', ...typeList(cats)];
  const activeCat = known.includes(view.type) ? view.type : 'High-signal';
  const q = String(view.q || '').slice(0, 80);
  const shown = filterDocs(docs, activeCat, q, win);
  const sectionLabel = !reg ? 'Recent Documents'
    : q ? `${esc(activeCat)} matching "${esc(q)}" (${shown.length})`
    : activeCat === 'All' ? `All DEA documents (${shown.length})` : `${esc(activeCat)} (${shown.length})`;
  const docListHtml = !reg
    ? '<div class="loading">Fetching DEA Federal Register data...</div>'
    : shown.length ? docCardsHtml(shown)
    : '<div class="no-results">No documents match this filter.</div>';
  const pills = reg ? renderPills(reg, weekAll.length, activeCat) : { primary: '', types: '' };
  const tapeHtml = renderTape(highDocs.slice(0, 12), now);
  const weekHtml = renderWeek(reg, win, weekHigh, weekAll, latestHigh);

  const desc = 'Weekly tracker of DEA Federal Register publications: scheduling actions, quota orders, temporary placements and proposed rules. Checked every Monday at 09:00 UTC.';
  const ogTitle = 'What did the DEA just schedule? | Aloha DEA Tracker, DEA Scheduling Monitor';
  const ogDesc = 'Every DEA scheduling move from the Federal Register, sorted and dated. Checked every Monday.';
  const ogAlt = 'Aloha DEA Tracker by RN Collins. Large headline: What did the DEA just schedule? Below it: Every DEA document in the Federal Register, checked every Monday. For lawyers, clinicians and reporters. Beside that, a scan of the 1970 Controlled Substances Act with the words five schedules, I to V, highlighted in mint.';
  const jsonLd = JSON.stringify({
    '@context': 'https://schema.org',
    '@graph': [
      { '@type': 'WebSite', name: 'DEA Scheduling Monitor', url: 'https://aloha-dea-tracker.vercel.app/', creator: { '@type': 'Person', name: 'RN Collins' } },
      {
        '@type': 'Dataset',
        name: 'DEA Federal Register publications, last 180 days',
        description: 'DEA documents from the Federal Register API, sorted into final rules, proposed rules, temporary orders, quota actions, registrations and general notices. Refreshed weekly on Mondays at 09:00 UTC.',
        url: 'https://aloha-dea-tracker.vercel.app/',
        isBasedOn: 'https://www.federalregister.gov/developers/documentation/api/v1',
        creator: { '@type': 'Person', name: 'RN Collins' },
      },
    ],
  }).replace(/</g, '\\u003c');

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Aloha DEA Tracker: DEA Scheduling Monitor by RN Collins</title>
<meta name="description" content="${desc}">
<meta name="robots" content="index, follow">
<meta name="theme-color" content="#0E1512">
<link rel="canonical" href="https://aloha-dea-tracker.vercel.app/">
<link rel="icon" href="/favicon.ico" sizes="32x32">
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png">
<link rel="manifest" href="/site.webmanifest">
<meta property="og:type" content="website">
<meta property="og:url" content="https://aloha-dea-tracker.vercel.app/">
<meta property="og:title" content="${ogTitle}">
<meta property="og:description" content="${ogDesc}">
<meta property="og:image" content="https://aloha-dea-tracker.vercel.app/og-card.png">
<meta property="og:image:type" content="image/png">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="${ogAlt}">
<meta property="og:site_name" content="RN Collins">
<meta property="og:locale" content="en_US">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:image" content="https://aloha-dea-tracker.vercel.app/og-card.png">
<meta name="twitter:image:width" content="1200">
<meta name="twitter:image:height" content="630">
<meta name="twitter:image:alt" content="${ogAlt}">
<meta name="twitter:title" content="${ogTitle}">
<meta name="twitter:description" content="${ogDesc}">
<script type="application/ld+json">${jsonLd}</script>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Big+Shoulders+Display:wght@700;800&family=Inter+Tight:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500&display=swap" rel="stylesheet">
<style>
  :root {
    --night: #0E1512; --panel: #141E1A; --panel-2: #18241F; --line: #2A3832;
    --text: #E8F0EC; --muted: #A9BDB3; --mint: #6EE7B7; --amber: #F5B841;
    --display: 'Big Shoulders Display', 'Arial Narrow', sans-serif;
    --body: 'Inter Tight', system-ui, -apple-system, 'Segoe UI', sans-serif;
    --mono: 'JetBrains Mono', ui-monospace, 'SFMono-Regular', Menlo, monospace;
  }
  *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
  html { -webkit-text-size-adjust: 100%; }
  body { font-family: var(--body); font-size: 17px; line-height: 1.55; background: var(--night); color: var(--text); min-height: 100vh;
    background-image: linear-gradient(rgba(110,231,183,.035) 1px, transparent 1px), linear-gradient(90deg, rgba(110,231,183,.035) 1px, transparent 1px);
    background-size: 32px 32px; }
  a { color: var(--mint); }
  [hidden] { display: none !important; }
  .sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0,0,0,0); white-space: nowrap; border: 0; }
  .skip-link { position: absolute; left: -9999px; width: 1px; height: 1px; overflow: hidden; }
  .skip-link:focus { position: fixed; left: 12px; top: 12px; width: auto; height: auto; padding: 10px 14px; background: var(--mint); color: var(--night); font-weight: 700; z-index: 100; }
  :focus-visible { outline: 3px solid var(--amber); outline-offset: 3px; }
  .page { max-width: 1120px; margin: 0 auto; padding: 0 40px; }

  /* Top bar */
  .topbar { display: flex; justify-content: space-between; align-items: center; gap: 16px; padding: 18px 0; border-bottom: 1px solid var(--line); flex-wrap: wrap; }
  .brand { font-family: var(--display); font-size: 22px; font-weight: 800; letter-spacing: .04em; text-transform: uppercase; color: var(--text); display: flex; align-items: center; gap: 10px; }
  .brand .by { font-family: var(--body); font-size: 15px; font-weight: 600; letter-spacing: 0; text-transform: none; color: var(--mint); text-decoration: none; } .brand .by:hover { text-decoration: underline; }
  .status-pill { display: flex; align-items: center; gap: 10px; font-family: var(--mono); font-size: 14px; color: var(--muted); }
  .pulse { width: 9px; height: 9px; border-radius: 50%; background: var(--mint); box-shadow: 0 0 0 0 rgba(110,231,183,.6); animation: pulse 2.4s ease-out infinite; flex-shrink: 0; }
  @keyframes pulse { 0% { box-shadow: 0 0 0 0 rgba(110,231,183,.55); } 70% { box-shadow: 0 0 0 9px rgba(110,231,183,0); } 100% { box-shadow: 0 0 0 0 rgba(110,231,183,0); } }

  /* Ticker */
  .ticker { display: flex; align-items: stretch; border-bottom: 1px solid var(--line); background: #0A100D; }
  .ticker-label { flex-shrink: 0; display: flex; align-items: center; padding: 0 16px; background: var(--mint); color: var(--night); font-family: var(--mono); font-size: 13px; font-weight: 500; letter-spacing: .08em; text-transform: uppercase; }
  .tape-slot { flex: 1; min-width: 0; display: flex; } .tape { overflow: hidden; flex: 1; min-width: 0; -webkit-mask-image: linear-gradient(90deg, transparent, #000 4%, #000 96%, transparent); mask-image: linear-gradient(90deg, transparent, #000 4%, #000 96%, transparent); }
  .tape-run { display: flex; width: max-content; list-style: none; animation: tape 90s linear infinite; }
  .ticker:hover .tape-run, .ticker.paused .tape-run { animation-play-state: paused; }
  @keyframes tape { from { transform: translateX(0); } to { transform: translateX(-50%); } }
  .tape-run li { display: flex; align-items: center; gap: 12px; padding: 12px 28px 12px 0; font-family: var(--mono); font-size: 14px; white-space: nowrap; }
  .tape-run li::after { content: ''; width: 6px; height: 6px; background: var(--line); margin-left: 16px; transform: rotate(45deg); }
  .tape-cite { color: var(--mint); }
  .tape-cat { padding: 2px 7px; border-radius: 3px; font-size: 12px; text-transform: uppercase; letter-spacing: .05em; }
  .tape-title { color: var(--text); }
  .tape-date { color: var(--muted); }
  .tape-toggle { flex-shrink: 0; width: 44px; min-height: 44px; display: grid; place-items: center; background: transparent; color: var(--muted); border: 0; border-left: 1px solid var(--line); cursor: pointer; }
  .tape-toggle .ico { width: 12px; height: 14px; border-left: 4px solid currentColor; border-right: 4px solid currentColor; }
  .tape-toggle[aria-pressed="true"] .ico { width: 0; height: 0; border-left: 12px solid currentColor; border-right: 0; border-top: 7px solid transparent; border-bottom: 7px solid transparent; }
  .tl-short { display: none; }
  .st { white-space: nowrap; }
  .tape-run li.fresh .tape-cite, .tape-run li.fresh .tape-title { color: var(--amber); }
  .tape-cat.badge-APQ { background: #1C3A33; color: #E8F5EE; }
  .tape-cat.badge-Rule { background: #173A2C; color: #E8F5EE; }
  .week-head { display: flex; justify-content: space-between; align-items: flex-end; gap: 12px; flex-wrap: wrap; }
  .bars { display: flex; gap: 6px; height: 64px; align-items: flex-end; }
  .bar { display: grid; grid-template-rows: 16px 1fr 16px; justify-items: center; width: 18px; height: 100%; }
  .bar b { font-family: var(--mono); font-size: 12px; font-weight: 500; color: var(--muted); line-height: 16px; }
  .bar i { align-self: end; width: 100%; background: #2C4A3E; border-radius: 2px 2px 0 0; display: block; }
  .bar.peak i { background: var(--mint); } .bar.peak b { color: var(--mint); }
  .bar em { font-family: var(--mono); font-style: normal; font-size: 12px; color: var(--muted); line-height: 16px; }
  .tape-toggle:hover { color: var(--text); }

  /* Hero */
  .hero { display: grid; grid-template-columns: minmax(0, 1.05fr) minmax(0, 1fr); grid-template-areas: "copy side" "latest side"; grid-template-rows: auto 1fr; gap: 36px 48px; padding: 56px 0 56px; align-items: start; }
  .hero > div:first-child { grid-area: copy; } .hero > .hero-side { grid-area: side; } .hero > .latest { grid-area: latest; }
  .latest:empty { display: none; }
  .latest-title { font-family: var(--mono); font-size: 14px; font-weight: 500; letter-spacing: .06em; text-transform: uppercase; color: var(--amber); padding-bottom: 10px; border-bottom: 1px solid var(--line); }
  .latest-list { list-style: none; } .latest-list a { display: grid; grid-template-columns: 64px minmax(0, 1fr); gap: 14px; align-items: baseline; padding: 12px 0; border-bottom: 1px solid var(--line); color: var(--text); text-decoration: none; font-weight: 600; line-height: 1.35; }
  .latest-list a:hover { color: var(--mint); } .latest-date { font-family: var(--mono); font-size: 14px; font-weight: 400; color: var(--muted); }
  .week-verdict { font-size: 18px; font-weight: 600; color: var(--amber); margin: -6px 0 16px; }
  .tag-corr { justify-self: start; font-family: var(--mono); font-size: 12px; letter-spacing: .05em; text-transform: uppercase; color: var(--text); border: 1px dashed var(--muted); border-radius: 3px; padding: 2px 7px; }
  .hero-side { display: grid; gap: 16px; min-width: 0; }
  .hero-side .health-banner, .hero-side .stats-row { margin-bottom: 0; }
  .for-line { font-size: 19px; line-height: 1.5; color: var(--muted); max-width: 36ch; margin-top: 22px; }
  .for-line strong { color: var(--text); font-weight: 600; }
  .hero h1 { font-family: var(--display); font-weight: 800; font-size: clamp(64px, 7.6vw, 112px); line-height: .88; letter-spacing: -.005em; text-transform: uppercase; }
  .hero h1 .hl { color: var(--mint); display: block; }
  .site-name { font-family: var(--mono); font-size: 14px; color: var(--amber); letter-spacing: .08em; text-transform: uppercase; margin-bottom: 18px; }
  .week { background: var(--panel); border: 1px solid var(--line); border-top: 3px solid var(--mint); border-radius: 6px; padding: 24px 26px; }
  .week-kicker { font-family: var(--mono); font-size: 13px; letter-spacing: .06em; text-transform: uppercase; color: var(--muted); }
  .week-count { font-family: var(--display); font-weight: 700; font-size: 34px; line-height: 1.05; text-transform: uppercase; margin: 10px 0 16px; display: flex; align-items: flex-end; gap: 14px; }
  .week-num { color: var(--mint); font-size: 72px; font-weight: 800; line-height: .9; margin-bottom: -2px; font-variant-numeric: tabular-nums; }
  .week-list { list-style: none; display: grid; gap: 10px; }
  .week-list a { display: grid; gap: 6px; padding: 14px 16px; background: var(--panel-2); border: 1px solid var(--line); border-radius: 4px; text-decoration: none; color: var(--text); }
  .week-list a:hover { border-color: var(--mint); }
  .week-list .doc-type-badge { justify-self: start; }
  .week-title { font-size: 18px; font-weight: 600; line-height: 1.35; }
  .week-meta { font-family: var(--mono); font-size: 14px; color: var(--muted); }
  .week-other { font-size: 16px; color: var(--muted); margin-top: 14px; }
  .week-other strong { color: var(--text); }

  /* Health strip */
  .health-banner { display: flex; flex-wrap: wrap; gap: 2px 12px; align-items: baseline; background: var(--panel); border: 1px solid var(--line); border-left: 4px solid var(--amber); border-radius: 4px; padding: 11px 16px; }
  .health-banner.healthy { border-left-color: var(--mint); }
  .health-title { font-weight: 600; font-size: 15px; } .health-detail { font-family: var(--mono); font-size: 13px; color: var(--muted); }

  /* Stats */
  .stats-row { display: grid; grid-template-columns: 1fr 1fr; gap: 1px; background: var(--line); border: 1px solid var(--line); border-radius: 6px; overflow: hidden; margin-bottom: 40px; }
  .stat-card { background: var(--panel); padding: 20px 22px; }
  .stat-label { font-family: var(--mono); font-size: 13px; letter-spacing: .05em; text-transform: uppercase; color: var(--muted); }
  .stat-value { font-family: var(--display); font-size: 56px; font-weight: 800; color: var(--mint); line-height: 1; margin: 8px 0 4px; font-variant-numeric: tabular-nums; }
  .stat-sub { font-size: 15px; color: var(--muted); }

  /* Archive band */
  .origin { display: grid; grid-template-columns: minmax(0, 1.15fr) minmax(0, 1fr); gap: 44px; align-items: center; margin: 8px 0 64px; }
  .scan { margin: 0; }
  .scan-frame { position: relative; background: #F3EFE4; border-radius: 4px; overflow: hidden; transform: rotate(-1.2deg); box-shadow: 0 30px 60px -24px rgba(0,0,0,.7), 0 0 0 1px rgba(255,255,255,.06); }
  .scan-frame img { display: block; width: 100%; height: auto; mix-blend-mode: multiply; }
  .hl-bar { position: absolute; background: rgba(110,231,183,.55); mix-blend-mode: multiply; transform-origin: left center; border-radius: 2px; }
  .scan figcaption { font-size: 14px; color: var(--muted); margin-top: 18px; line-height: 1.55; }
  .origin-text h2 { font-family: var(--display); font-weight: 800; font-size: clamp(40px, 4.6vw, 60px); line-height: .95; text-transform: uppercase; margin-bottom: 18px; }
  .origin-text blockquote { font-family: var(--display); font-weight: 700; font-size: 26px; line-height: 1.15; color: var(--mint); border-left: 3px solid var(--amber); padding-left: 16px; margin-bottom: 18px; text-transform: uppercase; letter-spacing: .01em; }
  .origin-text p:not(.site-name) { color: var(--muted); margin-bottom: 12px; }

  /* Search */
  .search { margin-bottom: 14px; max-width: 560px; }
  .search label { display: block; font-family: var(--mono); font-size: 13px; letter-spacing: .06em; text-transform: uppercase; color: var(--muted); margin-bottom: 6px; }
  .search input { width: 100%; font: inherit; font-size: 17px; color: var(--text); background: var(--panel); border: 1px solid var(--line); border-radius: 4px; padding: 12px 14px; min-height: 48px; }
  .search input::placeholder { color: #8FA399; }
  .search input:focus { border-color: var(--mint); outline: none; box-shadow: 0 0 0 3px rgba(110,231,183,.25); }

  /* Motion: load reveal, scroll-linked highlight, card rise */
  @keyframes rise { from { opacity: 0; transform: translateY(18px); } to { opacity: 1; transform: none; } }
  @keyframes draw { from { transform: scaleX(0); } to { transform: scaleX(1); } }
  .hero h1, .for-line, .week { animation: rise .7s cubic-bezier(.2,.7,.2,1) both; }
  .for-line { animation-delay: .12s; } .week { animation-delay: .22s; }
  .scan-frame.ready .hl-bar { animation: draw .9s cubic-bezier(.6,0,.2,1) .3s both; } .scan-frame.ready .hl-bar.b2 { animation-delay: 1s; }
  @supports (animation-timeline: view()) {
    .scan-frame.ready .hl-bar { animation-timeline: view(); animation-range: entry 40% cover 45%; animation-delay: 0s; animation-duration: auto; }
    .scan-frame.ready .hl-bar.b2 { animation-range: entry 70% cover 55%; animation-delay: 0s; }
    @keyframes rise-in { from { opacity: .001; transform: translateY(18px); } to { opacity: 1; transform: none; } }
    .motion .doc-card { animation: rise-in linear both; animation-timeline: view(); animation-range: entry 0% entry 30%; }
  }

  /* Register */
  .register-head { display: flex; justify-content: space-between; align-items: baseline; gap: 16px; flex-wrap: wrap; margin-bottom: 16px; }
  .register-head h2 { font-family: var(--display); font-weight: 800; font-size: 44px; line-height: 1; text-transform: uppercase; }
  .register-head p { font-size: 16px; color: var(--muted); }
  .filters { position: sticky; top: 0; z-index: 5; margin: 0 -12px 20px; padding: 10px 12px; background: var(--night); border-bottom: 1px solid var(--line); display: flex; align-items: flex-start; gap: 8px 20px; }
  .filters > .cat-row { flex-shrink: 0; }
  .cat-row { display: flex; flex-wrap: wrap; gap: 8px; }
  .cat-pill { text-decoration: none; display: inline-flex; align-items: center; font-family: var(--mono); font-size: 14px; padding: 9px 14px; min-height: 44px; border-radius: 4px; border: 1px solid var(--line); cursor: pointer; background: var(--panel); color: var(--text); }
  .cat-pill.active { background: var(--mint); color: var(--night); border-color: var(--mint); font-weight: 500; }
  .cat-pill:hover { border-color: var(--mint); }
  .more-types { flex: 1; min-width: 0; }
  .more-types summary { font-family: var(--mono); font-size: 14px; color: var(--mint); cursor: pointer; padding: 10px 0; min-height: 44px; display: inline-flex; align-items: center; }
  .more-types[open] summary { margin-bottom: 8px; }
  .section-label { font-family: var(--mono); font-size: 14px; letter-spacing: .06em; text-transform: uppercase; color: var(--muted); margin-bottom: 12px; }
  .doc-list { display: flex; flex-direction: column; border-top: 1px solid var(--line); margin-bottom: 40px; }
  .doc-card { position: relative; opacity: 1; display: grid; grid-template-columns: 96px minmax(0, 1fr) 168px; gap: 24px; align-items: start; padding: 22px 12px; border-bottom: 1px solid var(--line); color: inherit; scroll-margin-top: 96px; transition: translate .15s ease, box-shadow .15s ease, background .15s ease; }
  @media (hover: hover) { .doc-card:hover { background: rgba(110,231,183,.05); translate: 0 -2px; box-shadow: inset 3px 0 0 var(--amber), 0 12px 24px -16px rgba(0,0,0,.8); } .doc-card:hover .doc-title-text { color: var(--mint); } }
  .doc-card:active { translate: 0 0; background: rgba(245,184,65,.07); box-shadow: inset 3px 0 0 var(--amber); }
  .doc-card:has(.doc-link:focus-visible) .doc-title-text { color: var(--mint); }
  .doc-link { color: inherit; text-decoration: none; }
  .doc-link::after { content: ''; position: absolute; inset: 0; z-index: 1; }
  .doc-link:focus-visible { outline: none; } .doc-card:has(.doc-link:focus-visible) { outline: 3px solid var(--amber); outline-offset: -3px; }
  .doc-card .doc-type-badge { white-space: normal; line-height: 1.3; max-width: 96px; }
  .doc-kicker { font-family: var(--mono); font-size: 12px; letter-spacing: .05em; text-transform: uppercase; color: var(--muted); }
  .doc-side { display: grid; gap: 4px; justify-items: end; text-align: right; font-family: var(--mono); font-size: 14px; color: var(--muted); padding-top: 2px; }
  .side-cite { color: var(--text); } .side-open { color: var(--mint); display: inline-flex; align-items: center; gap: 6px; margin-top: 6px; }
  .doc-card .doc-meta { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0,0,0,0); }
  .ab-more { display: none; position: relative; z-index: 2; justify-self: start; background: none; border: 0; color: var(--mint); font-family: var(--mono); font-size: 14px; padding: 10px 0; min-height: 44px; cursor: pointer; text-decoration: underline; text-underline-offset: 3px; }
  .arr { flex-shrink: 0; }
  .fineprint { font-size: 14px; color: var(--muted); line-height: 1.6; max-width: 90ch; margin: -16px 0 56px; }
  .doc-card:target { background: rgba(245,184,65,.08); box-shadow: inset 4px 0 0 var(--amber); }
  .doc-body { display: grid; gap: 6px; min-width: 0; }
  .doc-type-badge { font-family: var(--mono); font-size: 12px; font-weight: 500; letter-spacing: .05em; text-transform: uppercase; padding: 4px 8px; border-radius: 3px; justify-self: start; white-space: nowrap; margin-top: 3px; }
  .badge-Rule { background: #12392C; color: var(--mint); }
  .badge-Proposed { background: transparent; color: var(--mint); box-shadow: inset 0 0 0 1px var(--mint); }
  .badge-APQ { background: #11313A; color: #7FD8E0; }
  .badge-Temp { background: #3A2C0E; color: var(--amber); }
  .badge-Intent { background: transparent; color: var(--amber); box-shadow: inset 0 0 0 1px var(--amber); }
  .badge-Registration, .badge-Notice { background: #1F2A25; color: #C9D6CF; }
  .doc-title-text { font-size: 19px; font-weight: 600; line-height: 1.35; overflow-wrap: anywhere; }
  .doc-meta { font-family: var(--mono); font-size: 14px; color: var(--muted); }
  .doc-abstract { font-size: 16px; color: var(--muted); line-height: 1.6; max-width: 72ch; }
  .no-results, .loading { padding: 40px 0; color: var(--muted); font-size: 17px; }


  /* Pitch */
  .pitch { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 40px; align-items: end; background: var(--panel); border: 1px solid var(--line); border-top: 3px solid var(--mint); border-radius: 6px; padding: 36px 40px 40px; margin-bottom: 48px; }
  .pitch h2 { font-family: var(--display); font-weight: 800; font-size: clamp(36px, 4.4vw, 60px); line-height: 1.08; text-transform: uppercase; color: var(--mint); margin-bottom: 18px; max-width: 18ch; }
  .pitch p { font-size: 18px; line-height: 1.6; margin-bottom: 12px; max-width: 64ch; }
  .pitch p + p { color: var(--muted); }
  .pitch-cta { display: flex; flex-direction: column; align-items: flex-start; gap: 6px; }
  .pitch-second { display: inline-flex; align-items: center; min-height: 44px; font-size: 16px; color: var(--mint); text-underline-offset: 3px; }
  .pitch-link { display: inline-flex; align-items: center; gap: 10px; min-height: 52px; padding: 14px 22px; background: var(--mint); color: var(--night); font-family: var(--mono); font-size: 15px; font-weight: 500; letter-spacing: .04em; text-transform: uppercase; text-decoration: none; border-radius: 4px; white-space: nowrap; transition: transform .15s ease, background .15s ease; }
  .pitch-link:hover { background: #8FF0C9; transform: translateY(-2px); }

  /* Footer */
  .site-footer { border-top: 1px solid var(--line); padding: 28px 0 48px; display: flex; justify-content: space-between; align-items: flex-start; gap: 24px; flex-wrap: wrap; }
  .footer-name { font-family: var(--display); font-size: 28px; font-weight: 800; text-transform: uppercase; line-height: 1; }
  .footer-creds { font-size: 15px; color: var(--muted); margin-top: 8px; line-height: 1.6; }
  .footer-contact { font-size: 16px; line-height: 2; text-align: right; }
  .footer-contact a { text-decoration: none; }
  .footer-contact a:hover { text-decoration: underline; }

  @media (prefers-reduced-motion: reduce) { *, *::before, *::after { animation: none !important; transition: none !important; scroll-behavior: auto !important; } .doc-card:hover, .doc-card:active { translate: none; } .pitch-link:hover { transform: none; } .tape { overflow-x: auto; } .tape-toggle { display: none; } }
  @media print { body { background: #fff; color: #000; } .ticker, .filters, .pulse { display: none; } .doc-card { break-inside: avoid; } a { color: #000; } }
  @media (max-width: 900px) { .origin { grid-template-columns: 1fr; gap: 24px; } .origin-text { order: -1; } .doc-card { grid-template-columns: 96px minmax(0, 1fr); } .doc-side { display: none; } .doc-card .doc-meta { position: static; width: auto; height: auto; overflow: visible; clip: auto; font-family: var(--mono); font-size: 14px; color: var(--muted); } .hero { grid-template-areas: "copy" "side" "latest"; grid-template-rows: none; grid-template-columns: 1fr; gap: 28px; padding: 28px 0 32px; } }
  @media (max-width: 480px) { .tl-long { display: none; } .tl-short { display: inline; } }
  @media (max-width: 640px) {
    .page { padding: 0 18px; }
    .ticker-label { padding: 0 10px; font-size: 12px; }
    .st-sep { display: none; } .status-pill #last-updated { display: flex; flex-direction: column; gap: 2px; }
    .brand { font-size: 20px; flex-wrap: wrap; row-gap: 0; }
    .hero h1 { font-size: clamp(48px, 14.5vw, 72px); }
    .for-line { font-size: 17px; margin-top: 16px; } .site-name { margin-bottom: 12px; font-size: 13px; }
    .week { padding: 20px 18px; }
    .stat-value { font-size: 48px; } .stat-card { padding: 16px; }
    .doc-card { grid-template-columns: 1fr; gap: 8px; padding: 18px 4px; }
    .doc-side { display: none; }
    .doc-card .doc-type-badge { white-space: nowrap; max-width: none; }
    .health-banner { padding: 11px 12px; gap: 2px 8px; } .health-detail { font-size: 12px; }
    .doc-card .doc-meta { position: static; width: auto; height: auto; overflow: visible; clip: auto; font-family: var(--mono); font-size: 14px; color: var(--muted); }
    .js .doc-abstract { max-height: 3.2em; overflow: hidden; }
    .js .doc-card.open .doc-abstract { max-height: none; }
    .js .ab-more { display: inline-block; }
    .pitch { grid-template-columns: 1fr; gap: 20px; padding: 26px 20px 28px; } .pitch p { font-size: 17px; }
    .filters { position: static; margin: 0 0 16px; padding: 0; border: 0; display: contents; }
    #cat-row { position: sticky; top: 0; z-index: 5; flex-wrap: nowrap; gap: 6px; margin: 0 -18px; padding: 8px 18px; background: var(--night); border-bottom: 1px solid var(--line); }
    #cat-row .cat-pill { font-size: 12px; padding: 8px 9px; white-space: nowrap; }
    .footer-contact { text-align: left; }
    .register-head h2 { font-size: 36px; }
    .scan-frame { transform: none; }
  }
</style>
</head>
<body>
<a class="skip-link" href="#main-content">Skip to main content</a>
<div class="ticker" id="ticker"${tapeHtml ? '' : ' hidden'}><span class="ticker-label"><span class="tl-long">Latest actions</span><span class="tl-short">Latest</span></span><div class="tape-slot" id="tape-slot">${tapeHtml}</div><button type="button" class="tape-toggle" id="tape-toggle" aria-pressed="false" aria-label="Pause the ticker" hidden><span class="ico" aria-hidden="true"></span></button></div>
<div class="page">
  <header class="topbar">
    <div class="brand"><span class="pulse" aria-hidden="true"></span>Aloha DEA Tracker <a class="by" href="https://rn-selected-work.vercel.app/">by RN Collins</a></div>
    <div class="status-pill" role="status"><span id="last-updated">${lastUpdated}</span></div>
  </header>

  <main id="main-content">
    <section class="hero" aria-labelledby="hero-title">
      <div>
        <p class="site-name">Federal Register &middot; DEA &middot; weekly</p>
        <h1 id="hero-title">What did the DEA <span class="hl">just schedule?</span></h1>
        <p class="for-line">For <strong>lawyers, law students, clinicians, researchers and reporters</strong> who follow drug scheduling: psychedelics, kratom compounds, telehealth prescribing and production quotas. Every DEA document in the Federal Register, sorted and dated, checked every Monday.</p>
      </div>
      <div class="latest" id="latest">${renderLatest(docs)}</div>
      <div class="hero-side">
      <div class="week" id="this-week" aria-label="What changed this week">${weekHtml}</div>

      <section class="health-banner ${health.state}" id="source-health" role="status"><span class="health-title">${health.title}</span> <span class="health-detail">${health.detail}</span></section>

      <div class="stats-row" role="region" aria-label="Summary statistics, last 180 days">
        <div class="stat-card">
          <div class="stat-label">High-signal actions</div>
          <div class="stat-value" id="stat-relevant">${statRelevant}</div>
          <div class="stat-sub">last 180 days</div>
        </div>
        <div class="stat-card">
          <div class="stat-label">Final rules</div>
          <div class="stat-value" id="stat-rules">${statRules}</div>
          <div class="stat-sub">last 180 days</div>
        </div>
        <div class="stat-card">
          <div class="stat-label">Proposed rules</div>
          <div class="stat-value" id="stat-proposed">${statProposed}</div>
          <div class="stat-sub">last 180 days</div>
        </div>
        <div class="stat-card">
          <div class="stat-label">Quotas + temporary</div>
          <div class="stat-value" id="stat-temp">${statTemp}</div>
          <div class="stat-sub" id="stat-temp-sub">${statTempSub}</div>
        </div>
      </div>
      </div>
    </section>

    <section class="origin" aria-labelledby="origin-title">
      <figure class="scan">
        <div class="scan-frame">
          <picture>
            <source srcset="/media/csa-1970-sec202.webp" type="image/webp">
            <img src="/media/csa-1970-sec202.jpg" width="1000" height="636" loading="eager" decoding="async" id="scan-img" alt="Scanned page of Public Law 91-513 from 1970, headed Schedules of Controlled Substances. Section 202(a) reads: There are established five schedules of controlled substances, to be known as schedules I, II, III, IV, and V. Below it, part (b) lists the findings required for Schedule I and Schedule II.">
          </picture>
          <span class="hl-bar" style="left:5.1%;top:14.4%;width:74.3%;height:4.5%" aria-hidden="true"></span>
          <span class="hl-bar b2" style="left:2.4%;top:18.2%;width:62.8%;height:4.5%" aria-hidden="true"></span>
        </div>
        <figcaption>Public Law 91-513, &sect;&nbsp;202, 84 Stat. 1236, 1247 (Oct. 27, 1970). Scan: U.S. Government Publishing Office, <a href="https://www.govinfo.gov/app/details/STATUTE-84/STATUTE-84-Pg1236" rel="noopener">govinfo.gov</a>. U.S. government work, public domain (17 U.S.C. &sect;&nbsp;105).</figcaption>
      </figure>
      <div class="origin-text">
        <p class="site-name">From the archive &middot; 1970</p>
        <h2 id="origin-title">Where the five schedules began</h2>
        <blockquote>&ldquo;There are established five schedules of controlled substances, to be known as schedules I, II, III, IV, and V.&rdquo;</blockquote>
        <p>Section 202 of the Controlled Substances Act, Title II of Public Law 91-513, signed October 27, 1970. The same section sets the findings a substance needs for each schedule, starting with Schedule I: high potential for abuse, no currently accepted medical use in treatment in the United States, and a lack of accepted safety under medical supervision.</p>
        <p>The scheduling actions in the register below add substances to these five schedules, move them between schedules, or take them out.</p>
      </div>
    </section>

    <section aria-labelledby="register-title">
      <div class="register-head">
        <h2 id="register-title">The register</h2>
        <p>Every DEA document from the last 180 days. Each entry opens on federalregister.gov.</p>
      </div>
      <div class="search" id="search-wrap" hidden>
        <label for="q">Search the register</label>
        <input type="search" id="q" name="q" value="${esc(q)}" autocomplete="off" spellcheck="false" placeholder="Try kratom, telemedicine or 91 FR 77660">
      </div>
      <nav class="filters" aria-label="Filter by document type">
        <div class="cat-row" id="cat-row">${pills.primary}</div>
        <details class="more-types" id="more-types"${pills.types ? '' : ' hidden'}${typeList(cats).includes(activeCat) ? ' open' : ''}><summary>More types</summary><div class="cat-row" id="cat-row-types">${pills.types}</div></details>
      </nav>

      <div class="section-label" id="doc-section-label">${sectionLabel}</div>
      <p class="sr-only" id="result-count" aria-live="polite"></p>
      <div class="doc-list" id="doc-list" role="list" aria-label="Documents">${docListHtml}</div>
      <p class="fineprint" role="note">The default High-signal view puts final rules, proposed scheduling rules, notices of intent, temporary orders, withdrawals and quota actions first. A notice of intent says DEA plans to issue a temporary order; the order itself is listed as a temporary order. A withdrawal takes back an earlier document. Registrations and general notices stay available as reference types. Counts cover the same 180-day DEA document set and add up to All. Source data comes directly from the Federal Register API (federalregister.gov), checked every Monday at 09:00 UTC. This tool finds documents for information only. It is not legal advice and not a complete legal or regulatory review. Consult a licensed attorney about specific regulatory questions.</p>
    </section>

    <section class="pitch" aria-labelledby="pitch-title">
      <div class="pitch-copy">
        <h2 id="pitch-title">Need one of these for your beat, your team or your filings?</h2>
        <p>I’m RN Collins, a neuroscientist and law student, and I built this tracker.</p>
        <p>I can build yours too: a tracker, a briefing tool, a small app or a plain-English guide, for newsrooms, compliance and policy teams, research groups, and businesses in cannabis, psychedelics or pharmacy.</p>
      </div>
      <div class="pitch-cta">
        <a class="pitch-link" href="https://rn-selected-work.vercel.app/">See what I build <svg class="arr" width="14" height="14" viewBox="0 0 12 12" aria-hidden="true"><path d="M3 9 9 3M4 3h5v5" fill="none" stroke="currentColor" stroke-width="1.7"/></svg></a>
        <a class="pitch-second" href="https://www.linkedin.com/in/rn-collins/" target="_blank" rel="noopener">Message me on LinkedIn</a>
      </div>
    </section>
  </main>

  <footer class="site-footer">
    <div>
      <div class="footer-name">RN Collins</div>
      <div class="footer-creds">
        Neuroscientist and law student<br>
        MS Anatomy &amp; Neurobiology, BU School of Medicine<br>
        JD Candidate, Northeastern University School of Law
      </div>
    </div>
    <div class="footer-contact">
      <a href="https://www.instagram.com/rn_collins/" target="_blank" rel="noopener">Message on Instagram</a><br>
      <a href="https://www.linkedin.com/in/rn-collins/" target="_blank" rel="noopener">Connect on LinkedIn</a><br>
      <a href="https://rn-selected-work.vercel.app/" target="_blank" rel="noopener">All tools and projects</a><br>
      <a href="https://github.com/rn-collins/aloha-dea-tracker" target="_blank" rel="noopener noreferrer">View source on GitHub</a>
    </div>
  </footer>
</div>

<script>
${esc.toString()}
${safeHref.toString()}
${badgeClassOf.toString()}
${fmtDay.toString()}
${weekWindow.toString()}
${inWeek.toString()}
${docCardsHtml.toString()}
${pillHtml.toString()}
${checkLine.toString()}
${filterDocs.toString()}
${cleanText.toString()}
${titleText.toString()}
${abstractText.toString()}
${docTag.toString()}
${schedulingEffect.toString()}
${nothingScheduled.toString()}
${healthText.toString()}
${renderLatest.toString()}
${renderWeek.toString()}
${renderTape.toString()}

let allDocs = [];
let activeFilter = 'High-signal';
let query = '';
let win = null;
const TYPE_ORDER = ${JSON.stringify(TYPE_ORDER)};

function renderDocs(docs) {
  const list = document.getElementById('doc-list');
  const label = document.getElementById('doc-section-label');
  const count = document.getElementById('result-count');
  if (!docs.length) {
    list.innerHTML = '<div class="no-results">No documents match this filter.</div>';
    label.textContent = activeFilter + ' (0)';
    count.textContent = 'No documents match ' + activeFilter + '.';
    return;
  }
  label.textContent = activeFilter === 'All' ? 'All DEA documents (' + docs.length + ')' : activeFilter + ' (' + docs.length + ')';
  count.textContent = 'Showing ' + docs.length + ' document' + (docs.length === 1 ? '' : 's') + ': ' + activeFilter + '.';
  list.innerHTML = docCardsHtml(docs);
}

function setFilter(cat) {
  activeFilter = cat;
  document.querySelectorAll('.cat-pill').forEach(p => {
    const isActive = p.dataset.cat === cat;
    p.classList.toggle('active', isActive);
    p.classList.toggle('inactive', !isActive);
    if (isActive) p.setAttribute('aria-current', 'true'); else p.removeAttribute('aria-current');
  });
  const filtered = filterDocs(allDocs, cat, query, win);
  renderDocs(filtered);
  if (query) {
    document.getElementById('doc-section-label').textContent = cat + ' matching "' + query + '" (' + filtered.length + ')';
    document.getElementById('result-count').textContent = filtered.length + ' match' + (filtered.length === 1 ? '' : 'es') + ' for ' + query + ' in ' + cat + '.';
  }
  // Shareable state: the address bar always reproduces this view.
  const params = new URLSearchParams();
  if (cat !== 'High-signal') params.set('type', cat);
  if (query) params.set('q', query);
  const qs = params.toString();
  history.replaceState(null, '', qs ? '?' + qs : location.pathname);
}

(function () {
  const params = new URLSearchParams(location.search);
  if (params.get('type')) activeFilter = params.get('type');
  query = (params.get('q') || '').slice(0, 80);
  const wrap = document.getElementById('search-wrap');
  const input = document.getElementById('q');
  wrap.hidden = false;
  input.value = query;
  let timer;
  input.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(() => { query = input.value.trim().slice(0, 80); if (allDocs.length) setFilter(activeFilter); }, 150);
  });
})();

document.documentElement.classList.add('js');
document.addEventListener('click', (e) => {
  const pill = e.target.closest('.cat-pill');
  if (pill && allDocs.length && !e.metaKey && !e.ctrlKey && !e.shiftKey) { e.preventDefault(); setFilter(pill.dataset.cat); return; }
  const more = e.target.closest('.ab-more');
  if (more) {
    const card = more.closest('.doc-card');
    const open = card.classList.toggle('open');
    more.setAttribute('aria-expanded', open ? 'true' : 'false');
    more.textContent = open ? 'Show less' : 'Show more';
  }
});

const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

// Register entries rise in only once the reader starts scrolling, so the
// list is never hidden on load, in print, or without JavaScript.
if (!reduceMotion) addEventListener('scroll', () => document.documentElement.classList.add('motion'), { once: true, passive: true });

// The highlighter bars draw only once the scan has decoded.
(function () {
  const img = document.getElementById('scan-img');
  if (!img) return;
  const frame = img.closest('.scan-frame');
  (img.decode ? img.decode() : Promise.resolve()).catch(() => {}).then(() => frame.classList.add('ready'));
})();

// Count up to this week's number.
function countUp() {
  const el = document.querySelector('.week-num');
  if (!el || reduceMotion) return;
  const target = Number(el.textContent);
  if (!Number.isFinite(target) || target < 1) return;
  const t0 = performance.now(), dur = 700;
  el.textContent = '0';
  const step = (t) => { const k = Math.min(1, (t - t0) / dur); el.textContent = String(Math.round(target * (1 - Math.pow(1 - k, 3)))); if (k < 1) requestAnimationFrame(step); };
  requestAnimationFrame(step);
}
countUp();

// Ticker pause control (WCAG 2.2.2). Shown only when JavaScript runs.
(function () {
  const btn = document.getElementById('tape-toggle');
  const ticker = document.getElementById('ticker');
  if (!btn || !ticker) return;
  btn.hidden = false;
  btn.addEventListener('click', () => {
    const paused = ticker.classList.toggle('paused');
    btn.setAttribute('aria-pressed', paused ? 'true' : 'false');
    btn.setAttribute('aria-label', paused ? 'Play the ticker' : 'Pause the ticker');
  });
})();

// Jumping from the week panel to an entry that the current filter hides:
// switch to All first so the anchor exists.
document.addEventListener('click', (e) => {
  const a = e.target.closest('.week-list a, .latest-list a');
  if (!a || !allDocs.length) return;
  const id = a.getAttribute('href').slice(1);
  if (!document.getElementById(id)) setFilter('All');
});

async function load() {
  try {
    const res = await fetch('/api/data');
    const data = await res.json();
    if (!data.ok) throw new Error(data.error);

    allDocs = data.documents || [];
    win = weekWindow(data.last_sweep);
    const health = healthText(data.source_health || {});
    const box = document.getElementById('source-health');
    box.className = 'health-banner ' + health.state;
    box.querySelector('.health-title').textContent = health.title;
    box.querySelector('.health-detail').textContent = health.detail;

    document.getElementById('stat-relevant').textContent = data.high_signal_count;
    document.getElementById('stat-rules').textContent = (data.categories?.['Final Rule'] || 0);
    document.getElementById('stat-proposed').textContent = (data.categories?.['Proposed Rule'] || 0);
    document.getElementById('stat-temp').textContent = (data.categories?.['Temporary Order'] || 0) + (data.categories?.['Notice of Intent'] || 0) + (data.categories?.['APQ / Quota'] || 0);
    document.getElementById('stat-temp-sub').textContent = 'last 180 days, incl. ' + (data.categories?.['Notice of Intent'] || 0) + ' notice' + (data.categories?.['Notice of Intent'] === 1 ? '' : 's') + ' of intent';
    document.getElementById('last-updated').innerHTML = checkLine(data.last_sweep, Date.now());

    const cats = data.categories || {};
    const available = Object.keys(cats);
    const types = [...TYPE_ORDER.filter(c => available.includes(c)), ...available.filter(c => !TYPE_ORDER.includes(c)).sort()];
    if (!['This week', 'High-signal', 'All', ...types].includes(activeFilter)) activeFilter = 'High-signal';
    if (types.includes(activeFilter)) document.getElementById('more-types').open = true;
    const weekCount = allDocs.filter(d => inWeek(d, win)).length;
    document.getElementById('cat-row').innerHTML =
      pillHtml('This week', weekCount, activeFilter === 'This week') +
      pillHtml('High-signal', data.high_signal_count, activeFilter === 'High-signal') +
      pillHtml('All', allDocs.length, activeFilter === 'All');
    document.getElementById('cat-row-types').innerHTML = types.map(c => pillHtml(c, cats[c] || 0, activeFilter === c)).join('');
    document.getElementById('more-types').hidden = !types.length;

    // Redraw the week panel too, so a page served while the store was
    // unreachable still shows what changed once the data arrives.
    const weekAll = allDocs.filter(d => inWeek(d, win));
    const weekHigh = weekAll.filter(d => d.signal_tier === 'high');
    const latestHigh = allDocs.filter(d => d.signal_tier === 'high').sort((a, b) => String(b.publication_date).localeCompare(String(a.publication_date)))[0] || null;
    document.getElementById('latest').innerHTML = renderLatest(allDocs);
    document.getElementById('this-week').innerHTML = renderWeek(data, win, weekHigh, weekAll, latestHigh);
    const slot = document.getElementById('tape-slot');
    if (!slot.firstElementChild) {
      const highs = allDocs.filter(d => d.signal_tier === 'high').slice(0, 12);
      slot.innerHTML = renderTape(highs, Date.now());
      document.getElementById('ticker').hidden = !highs.length;
    }

    setFilter(activeFilter);
  } catch (err) {
    // The document list is rendered on the server, so a failed refresh must
    // leave it alone. Blanking it here would delete the only copy the reader
    // has and replace real records with an error message.
    const list = document.getElementById('doc-list');
    if (!list.querySelector('.doc-card')) {
      list.innerHTML = '<div class="no-results">Unable to load the DEA source register. Please try again later.</div>';
    }
    const box = document.getElementById('source-health'); box.classList.add('failed'); box.querySelector('.health-title').textContent = 'Data endpoint unavailable'; box.querySelector('.health-detail').textContent = 'The tracker could not refresh Federal Register freshness. Documents shown were rendered with the page.';
    document.getElementById('last-updated').textContent = 'Refresh unavailable';
  }
}

load();
</script>
</body>
</html>`;

  return html;
}

export default async function handler(req, res) {
  // A Redis outage must not blank the page: fall back to the pre-render
  // placeholders and let the client script try the endpoint itself.
  let reg = null;
  try { reg = await loadRegister(); } catch { reg = null; }
  if (!reg) { try { reg = await loadPreviewRegister(); } catch { reg = null; } }

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=60, stale-while-revalidate=300');
  const query = req.query || {};
  const one = (v) => (Array.isArray(v) ? v[0] : v) || '';
  res.send(renderPage(reg, Date.now(), { type: one(query.type), q: one(query.q) }));
}
