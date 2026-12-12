import { Redis } from '@upstash/redis';
import { classify } from './_classify.js';

const redis = new Redis({
  url: process.env.UPSTASH_REDIS_REST_URL,
  token: process.env.UPSTASH_REDIS_REST_TOKEN,
});

const FR_BASE = 'https://www.federalregister.gov/api/v1/documents.json';

async function fetchDEADocs() {
  const since = new Date();
  since.setDate(since.getDate() - 180);
  const params = new URLSearchParams();
  params.append('conditions[agencies][]', 'drug-enforcement-administration');
  params.append('conditions[publication_date][gte]', since.toISOString().split('T')[0]);
  for (const field of ['title', 'document_number', 'publication_date', 'type', 'abstract', 'action', 'html_url', 'citation']) {
    params.append('fields[]', field);
  }
  params.append('per_page', '1000');
  params.append('order', 'newest');

  const response = await fetch(`${FR_BASE}?${params}`, { signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw new Error(`FR API error: ${response.status}`);
  const data = await response.json();
  return { documents: data.results || [], total: Number(data.count) || (data.results || []).length };
}

function validSlackWebhook(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && ['hooks.slack.com', 'hooks.slack-gov.com'].includes(url.hostname);
  } catch { return false; }
}

export default async function handler(req, res) {
  if (!process.env.CRON_SECRET || req.headers.authorization !== `Bearer ${process.env.CRON_SECRET}`) {
    return res.status(401).json({ ok: false, error: 'Unauthorized' });
  }

  const attemptedAt = new Date().toISOString();
  await redis.set('dea:last_attempt', attemptedAt);
  try {
    const fetched = await fetchDEADocs();
    const allDocs = fetched.documents;
    const documents = allDocs.map(doc => {
      const classification = classify(doc);
      return {
        title: doc.title,
        document_number: doc.document_number,
        publication_date: doc.publication_date,
        type: doc.type,
        ...classification,
        abstract: (doc.abstract || '').slice(0, 300),
        url: doc.html_url,
        citation: doc.citation,
      };
    });

    const previousRaw = await redis.get('dea:documents');
    const previous = Array.isArray(previousRaw) ? previousRaw : (previousRaw ? JSON.parse(String(previousRaw)) : []);
    const previousNums = new Set(previous.map(doc => doc.document_number));
    const newHighSignal = documents.filter(doc => doc.signal_tier === 'high' && !previousNums.has(doc.document_number));

    await Promise.all([
      redis.set('dea:documents', documents),
      redis.set('dea:last_sweep', attemptedAt),
      redis.set('dea:last_success', attemptedAt),
      redis.set('dea:last_error', ''),
      redis.set('dea:total_found', fetched.total),
      redis.set('dea:source_health', { status:'healthy', checked_at:attemptedAt, last_success:attemptedAt, records_received:allDocs.length, total_available:fetched.total, error:null }),
    ]);

    const webhook = process.env.SLACK_WEBHOOK_URL;
    if (newHighSignal.length > 0 && validSlackWebhook(webhook)) {
      const top = newHighSignal[0];
      try {
        const alertResponse = await fetch(webhook, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            text: `*DEA Scheduling Monitor* — ${newHighSignal.length} new high-signal action${newHighSignal.length > 1 ? 's' : ''}\n*${top.category}:* ${top.title}\n${top.citation} · ${top.publication_date}\n${top.url}`
          })
        });
        if (!alertResponse.ok) console.warn(`Slack alert failed: ${alertResponse.status}`);
      } catch (alertError) {
        console.warn('Slack alert failed without interrupting the sweep:', alertError.message);
      }
    }

    const highSignalCount = documents.filter(doc => doc.signal_tier === 'high').length;
    res.json({
      ok: true,
      total_documents: documents.length,
      total_dea_docs_found: fetched.total,
      high_signal_count: highSignalCount,
      reference_count: documents.length - highSignalCount,
      scheduling_relevant: highSignalCount,
      new_high_signal_this_sweep: newHighSignal.length,
      documents,
    });
  } catch (err) {
    console.error(err);
    const lastSuccess = await redis.get('dea:last_success');
    const health = { status:'failed', checked_at:attemptedAt, last_success:lastSuccess || null, error:err.message };
    await Promise.all([redis.set('dea:last_error',err.message),redis.set('dea:source_health',health)]);
    res.status(503).json({ ok: false, error:'Federal Register refresh failed; the previous dataset was retained.', source_health:health });
  }
}
