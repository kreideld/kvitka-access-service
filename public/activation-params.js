export const offers = new Map([
  ['women', { label: 'Women’s Health', durations: ['3m', '6m'] }],
  ['swelling', { label: 'Swelling & Body Balance', durations: ['3m', '6m'] }],
  ['face-body-posture', { label: 'Face · Body · Posture', durations: ['3m', '6m'] }],
  ['neuro', { label: 'Neuro', durations: ['3m', '6m'] }],
  ['full', { label: 'Full Access', durations: ['14d', '6m'] }],
]);
const durationLabels = new Map([
  ['3m', '3 months'],
  ['6m', '6 months'],
  ['14d', '14 days'],
]);

// Both query parameters are required and case-sensitive. Returns the activation
// details, or null when the offer is unknown or the duration is not allowed for it.
export function parseActivationParams(searchParams) {
  const id = searchParams.get('offer');
  const duration = searchParams.get('duration');
  const offer = offers.get(id);
  if (!offer || !offer.durations.includes(duration)) return null;
  return { offer: id, label: offer.label, duration, durationLabel: durationLabels.get(duration) };
}
