// The DEA document classifier, shared by the weekly sweep (api/sweep.js) and
// the register loader (api/_register.js). The underscore keeps it out of
// Vercel's routing.

export const HIGH_SIGNAL = new Set(['Final Rule', 'Proposed Rule', 'Notice of Intent', 'Temporary Order', 'Withdrawal', 'APQ / Quota']);

export function textFor(doc) {
  return `${doc.title || ''} ${doc.abstract || ''}`.toLowerCase();
}

function isRegistration(text) {
  return /\b(application|notice)\b.*\b(registration|registrant)\b|\b(bulk manufacturer|manufacturer of controlled substances|importer of controlled substances|exporter of controlled substances)\b|\bregistration\b.*\b(application|action)\b/.test(text);
}

function isQuota(text) {
  return /\b(aggregate production quota|assessment of annual needs|annual production quota|manufacturing quota|import quota|quota adjustment|quota for)\b/.test(text);
}

// A notice of intent announces that DEA will publish a temporary order; it is
// not the order itself. The Federal Register files these as Proposed Rules or
// Rules, and their titles read "Temporary Placement of ...", so the abstract
// is what tells them apart: "...is issuing this notice of intent to publish a
// temporary order...".
export function isNoticeOfIntent(text) {
  return /\bnotice\s+of\s+intent\s+to\s+(publish|issue)\s+a\s+temporary\s+(scheduling\s+)?order\b/.test(text);
}

// A withdrawal takes back an earlier document. Its title or action line says so
// ("Withdrawal of ...", "...; Withdrawal"). The abstract is not used: an order
// that replaces a withdrawn one mentions the withdrawal there too.
export function isWithdrawal(doc) {
  const says = (v) => /^\s*withdrawal of\b|;\s*withdrawal\.?\s*$/i.test(String(v || ''));
  return says(doc.title) || says(doc.action);
}

function isTemporaryAction(text) {
  return /\btemporary (placement|scheduling|order|extension)\b|\btemporarily (place|placing|schedule|scheduling)\b/.test(text);
}

function hasSchedulingAction(text) {
  const subject = /\b(schedule (i|ii|iii|iv|v)|controlled substance|list i chemicals?|list ii chemicals?|drug code|scheduling action|placement in schedule|remove from schedule|reschedule|deschedule)\b/.test(text);
  const action = /\b(place|placing|placement|schedule|scheduling|control|controlled|remove|removal|reschedule|deschedule|designation|amend|amendment|order)\b/.test(text);
  return subject && action;
}

export function classify(doc) {
  const text = textFor(doc);
  let category = 'General Notice';

  // Strong title/abstract patterns take precedence over Federal Register document type.
  // Case notices about one registrant have the type Notice and stay out.
  if (isWithdrawal(doc) && doc.type !== 'Notice' && /\bschedul|\bcontrolled substances?\b|\blist i{1,2} chemical/.test(text)) category = 'Withdrawal';
  else if (isNoticeOfIntent(text)) category = 'Notice of Intent';
  else if (isRegistration(text)) category = 'Registration';
  else if (isQuota(text)) category = 'APQ / Quota';
  else if (isTemporaryAction(text)) category = 'Temporary Order';
  else if (doc.type === 'Rule' && hasSchedulingAction(text)) category = 'Final Rule';
  else if (doc.type === 'Proposed Rule' && hasSchedulingAction(text)) category = 'Proposed Rule';

  return {
    category,
    signal_tier: HIGH_SIGNAL.has(category) ? 'high' : 'reference',
  };
}


// Records stored before the "Notice of Intent" and "Withdrawal" types existed
// carry an older label. Correct them on read with the same tests the sweep now
// uses, so the register is accurate before the next Monday sweep rewrites the
// store.
export function correctStored(doc) {
  if (doc && HIGH_SIGNAL.has(doc.category) && doc.category !== 'Withdrawal' && isWithdrawal(doc)) {
    return { ...doc, category: 'Withdrawal', signal_tier: 'high' };
  }
  if (doc && doc.category === 'Temporary Order' && isNoticeOfIntent(textFor(doc))) {
    return { ...doc, category: 'Notice of Intent', signal_tier: 'high' };
  }
  return doc;
}
