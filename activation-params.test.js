import test from 'node:test';
import assert from 'node:assert/strict';
import { parseActivationParams, offers } from './public/activation-params.js';

const parse = (search) => parseActivationParams(new URLSearchParams(search));
const durationLabels = { '3m': '3 months', '6m': '6 months', '14d': '14 days' };
const durations = {
  women: ['3m', '6m'],
  swelling: ['3m', '6m'],
  'face-body-posture': ['3m', '6m'],
  neuro: ['3m', '6m'],
  full: ['14d', '6m'],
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
  assert.equal(parse('offer=women&duration=year'), null);
  assert.equal(parse('offer=WOMEN&duration=6m'), null);
  assert.equal(parse('offer=women&duration=6M'), null);
});
