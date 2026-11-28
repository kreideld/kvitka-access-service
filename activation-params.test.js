import test from 'node:test';
import assert from 'node:assert/strict';
import { durationToExpiry, offers, parseActivationParams } from './public/activation-params.js';

const parse = (search) => parseActivationParams(new URLSearchParams(search));
const durationLabels = { '3m': '3 months', '6m': '6 months', '14d': '14 days', '1m': '1 month' };
const durations = {
  women: ['3m', '6m'],
  swelling: ['3m', '6m'],
  'face-body-posture': ['3m', '6m'],
  neuro: ['3m', '6m'],
  full: ['14d', '1m', '6m'],
};

test('Every offer lists its documented durations', () => {
  assert.deepEqual([...offers.keys()], Object.keys(durations));
  for (const [offer, allowed] of Object.entries(durations)) {
    assert.deepEqual(offers.get(offer).durations, allowed);
  }
});

test('Valid offer and duration pairs resolve to page labels', () => {
  for (const [offer, allowed] of Object.entries(durations)) {
    for (const duration of allowed) {
      assert.deepEqual(parse(`offer=${offer}&duration=${duration}`), {
        offer,
        label: offers.get(offer).label,
        duration,
        durationLabel: durationLabels[duration],
      });
    }
  }
});

test('Missing, unknown or mismatched parameters are rejected', () => {
  assert.equal(parse(''), null);
  assert.equal(parse('offer=women'), null);
  assert.equal(parse('duration=6m'), null);
  assert.equal(parse('offer=yoga&duration=6m'), null);
  assert.equal(parse('offer=women&duration=14d'), null);
  assert.equal(parse('offer=full&duration=3m'), null);
  assert.equal(parse('offer=women&duration=1m'), null);
  assert.equal(parse('offer=women&duration=year'), null);
  assert.equal(parse('offer=WOMEN&duration=6m'), null);
  assert.equal(parse('offer=women&duration=6M'), null);
});

test('Every offer resolves to the documented app scope', () => {
  const expected = {
    women: 'daily',
    swelling: 'rituals',
    'face-body-posture': 'practice',
    neuro: 'bellsPalsy',
    full: 'full',
  };
  for (const [offer, scope] of Object.entries(expected)) {
    assert.equal(offers.get(offer).scope, scope);
  }
});

test('Day durations add exact days and preserve the UTC time of day', () => {
  assert.equal(durationToExpiry('14d', new Date('2027-03-01T12:34:56.789Z')), '2027-03-15T12:34:56.789Z');
});

test('Month durations are calendar months that clamp to short-month ends', () => {
  assert.equal(durationToExpiry('1m', new Date('2026-11-27T10:00:00.000Z')), '2026-12-27T10:00:00.000Z');
  assert.equal(durationToExpiry('1m', new Date('2027-01-31T23:59:59.999Z')), '2027-02-28T23:59:59.999Z');
  assert.equal(durationToExpiry('3m', new Date('2026-11-27T10:00:00.000Z')), '2027-02-27T10:00:00.000Z');
  assert.equal(durationToExpiry('6m', new Date('2026-08-31T00:00:00.000Z')), '2027-02-28T00:00:00.000Z');
  assert.equal(durationToExpiry('3m', new Date('2027-01-31T23:59:59.999Z')), '2027-04-30T23:59:59.999Z');
  assert.equal(durationToExpiry('6m', new Date('2027-11-30T23:59:59.999Z')), '2028-05-30T23:59:59.999Z');
});

test('Unknown durations produce no expiry', () => {
  assert.equal(durationToExpiry('1y'), null);
  assert.equal(durationToExpiry('3M'), null);
  assert.equal(durationToExpiry(''), null);
  assert.equal(durationToExpiry(undefined), null);
});
