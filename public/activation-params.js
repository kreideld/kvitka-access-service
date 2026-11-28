export const offers = new Map([
  ['women', { label: 'Women’s Health', scope: 'daily', durations: ['3m', '6m'] }],
  ['swelling', { label: 'Swelling & Body Balance', scope: 'rituals', durations: ['3m', '6m'] }],
  ['face-body-posture', { label: 'Face · Body · Posture', scope: 'practice', durations: ['3m', '6m'] }],
  ['neuro', { label: 'Neuro', scope: 'bellsPalsy', durations: ['3m', '6m'] }],
  ['full', { label: 'Full Access', scope: 'full', durations: ['14d', '1m', '6m'] }],
]);
const durationLabels = new Map([
  ['3m', '3 months'],
  ['6m', '6 months'],
  ['14d', '14 days'],
  ['1m', '1 month'],
]);
const durationMonths = new Map([['3m', 3], ['6m', 6], ['1m', 1]]);

// Expiry for a purchased duration, counted from the activation moment. Months
// are calendar months clamped to the end of short months (30 Nov + 3m → 28 Feb).
// Returns a UTC ISO timestamp, or null for an unknown duration.
export function durationToExpiry(duration, from = new Date()) {
  const date = new Date(from.getTime());
  if (duration === '14d') {
    date.setUTCDate(date.getUTCDate() + 14);
  } else {
    const months = durationMonths.get(duration);
    if (!months) return null;
    const day = date.getUTCDate();
    date.setUTCMonth(date.getUTCMonth() + months);
    if (date.getUTCDate() !== day) date.setUTCDate(0);
  }
  return date.toISOString();
}

// Both query parameters are required and case-sensitive. Returns the activation
// details, or null when the offer is unknown or the duration is not allowed for it.
export function parseActivationParams(searchParams) {
  const id = searchParams.get('offer');
  const duration = searchParams.get('duration');
  const offer = offers.get(id);
  if (!offer || !offer.durations.includes(duration)) return null;
  return { offer: id, label: offer.label, duration, durationLabel: durationLabels.get(duration) };
}
