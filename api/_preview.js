import { correctStored } from './_classify.js';
// Preview deployments have no Redis credentials (they are scoped to
// Production), so a branch preview would render an empty monitor. On preview
// ONLY, read the public production register instead, so reviewers see real
// data. Production never takes this path.
export async function loadPreviewRegister() {
  if (process.env.VERCEL_ENV !== 'preview') throw new Error('not a preview');
  const res = await fetch('https://aloha-dea-tracker.vercel.app/api/data', { signal: AbortSignal.timeout(8000) });
  const data = await res.json();
  if (!data.ok) throw new Error('production register unavailable');
  // Same read-time correction as the register loader, with counts rebuilt.
  data.documents = (data.documents || []).map(correctStored);
  data.categories = {};
  for (const d of data.documents) data.categories[d.category] = (data.categories[d.category] || 0) + 1;
  data.high_signal_count = data.documents.filter((d) => d.signal_tier === 'high').length;
  return data;
}
