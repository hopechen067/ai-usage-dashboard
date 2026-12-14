import assert from 'node:assert/strict';
import test from 'node:test';
import { calculateTurnCost, getModelSpec, isKnownModel, normalizeModelKey } from '../src/pricing.mjs';

function rates(model) {
  const spec = getModelSpec(model, null, {});
  return [spec.inputPer1M, spec.cacheWritePer1M, spec.cacheReadPer1M, spec.outputPer1M];
}

test('Claude model versions and effort suffixes resolve to the corresponding rates', () => {
  assert.equal(normalizeModelKey('Claude Opus 5.5 (High)'), 'claude-opus-5-5-high');
  assert.equal(normalizeModelKey('claude-sonnet-5.5-low'), 'claude-sonnet-5-5-low');
  assert.deepEqual(rates('claude-opus-5-high'), [5, 6.25, 0.5, 25]);
  assert.deepEqual(rates('claude-sonnet-5-high'), [2, 2.5, 0.2, 10]);
  assert.deepEqual(rates('claude-sonnet-4-6'), [3, 3.75, 0.3, 15]);
  assert.deepEqual(rates('claude-haiku-4-5'), [1, 1.25, 0.1, 5]);
  assert.deepEqual(rates('claude-fable-5'), [10, 12.5, 1, 50]);
  assert.deepEqual(rates('claude-fable-5-1'), [10, 12.5, 0.25, 50]);
  assert.deepEqual(rates('claude-fable-5-2'), [8, 10, 0.2, 40]);
});

test('Haiku 5.5 long-context prices apply to the full request above 100K input', () => {
  const request = {
    model: 'claude-haiku-5-5',
    inputTokens: 1000,
    cacheCreationTokens: 1000,
    cacheReadTokens: 98_000,
    outputTokens: 100
  };
  const standard = calculateTurnCost(request, {});
  const long = calculateTurnCost({ ...request, cacheReadTokens: 98_001 }, {});
  assert.equal(standard.pricingTier, 'standard');
  assert.equal(long.pricingTier, 'long-context');
  assert.ok(Math.abs(long.inputCost - standard.inputCost * 5) < 1e-12);
  assert.ok(Math.abs(long.cacheWriteCost - standard.cacheWriteCost * 5) < 1e-12);
  assert.ok(Math.abs(long.cacheReadCost - 98_001 / 1_000_000 * 0.05) < 1e-12);
  assert.ok(Math.abs(long.outputCost - standard.outputCost * 5) < 1e-12);
});

test('OpenAI aliases keep mini and nearby generations on their own price tiers', () => {
  assert.deepEqual(rates('gpt-4o-mini-2024-07-18'), [0.15, 0, 0.075, 0.6]);
  assert.deepEqual(rates('gpt-6-1-terra'), rates('gpt-6.1-terra'));
  assert.deepEqual(rates('gpt-5-6-luna (High)'), rates('gpt-5.6-luna'));
  assert.deepEqual(rates('gpt-5.6'), [5, 6.25, 0.5, 30]);
  const long = calculateTurnCost({ model: 'gpt-5.6', inputTokens: 272_001, outputTokens: 100 }, {});
  assert.equal(long.pricingTier, 'long-context');
  assert.ok(Math.abs(long.outputCost - 0.0045) < 1e-12);
});

test('GPT-6.3-Astra resolves to official rates, effort labels, and 272K long-context tier', () => {
  assert.equal(isKnownModel('gpt-6.3-astra (xHigh)'), true);
  assert.equal(normalizeModelKey('GPT 6.3 Astra'), 'gpt-6.3-astra');
  assert.equal(normalizeModelKey('gpt-6-3-astra-high'), 'gpt-6.3-astra');

  const spec = getModelSpec('gpt-6.3-astra (xHigh)', null, {});
  assert.equal(spec.label, 'GPT-6.3-Astra (xHigh)');
  assert.equal(spec.family, 'GPT-6.3');
  assert.equal(spec.quotaWeight, 4.0);
  assert.deepEqual(rates('gpt-6.3-astra (xHigh)'), [8, 10, 0.4, 40]);

  const standard = calculateTurnCost({
    model: 'gpt-6.3-astra (xHigh)',
    inputTokens: 100_000,
    cacheCreationTokens: 20_000,
    cacheReadTokens: 152_000,
    outputTokens: 10_000
  }, {});
  assert.equal(standard.pricingTier, 'standard');
  assert.ok(Math.abs(standard.inputCost - 0.8) < 1e-12);
  assert.ok(Math.abs(standard.cacheWriteCost - 0.2) < 1e-12);
  assert.ok(Math.abs(standard.cacheReadCost - 0.0608) < 1e-12);
  assert.ok(Math.abs(standard.outputCost - 0.4) < 1e-12);

  const long = calculateTurnCost({
    model: 'gpt-6.3-astra (xHigh)',
    inputTokens: 100_000,
    cacheCreationTokens: 20_000,
    cacheReadTokens: 152_001,
    outputTokens: 10_000
  }, {});
  assert.equal(long.pricingTier, 'long-context');
  assert.ok(Math.abs(long.inputCost - 1.6) < 1e-12);
  assert.ok(Math.abs(long.cacheWriteCost - 0.4) < 1e-12);
  assert.ok(Math.abs(long.cacheReadCost - 152_001 / 1_000_000 * 0.8) < 1e-12);
  assert.ok(Math.abs(long.outputCost - 0.6) < 1e-12);

  const fast = calculateTurnCost({
    model: 'gpt-6.3-astra',
    inputTokens: 1_000_000,
    outputTokens: 1_000_000,
    serviceTier: 'fast'
  }, {});
  assert.equal(fast.pricingTier, 'fast-long-context');
  assert.ok(Math.abs(fast.inputCost - 32) < 1e-12);
  assert.ok(Math.abs(fast.outputCost - 120) < 1e-12);
});

test('GPT-6.2 Ultrafast switches at Pacific midnight and older supported models use 6x', () => {
  const cost = (model, timestamp, serviceTier) =>
    calculateTurnCost({ model, timestamp, serviceTier, outputTokens: 1_000_000 }, {}).outputCost;
  const before = '2027-03-01T07:59:59.999Z';
  const after = '2027-03-01T08:00:00.000Z';
  assert.equal(cost('gpt-6.2-sol', before, 'ultrafast'), 3 * cost('gpt-6.2-sol', before, 'default'));
  assert.equal(cost('gpt-6.2-astra', after, 'ultrafast'), 6 * cost('gpt-6.2-astra', after, 'default'));
  assert.equal(cost('gpt-6.1-sol', before, 'ultrafast'), 6 * cost('gpt-6.1-sol', before, 'default'));
  assert.equal(cost('gpt-6-astra', before, 'ultrafast'), 6 * cost('gpt-6-astra', before, 'default'));
});

test('unrecognized names use finite fallback rates', () => {
  for (const model of ['constructor', '__proto__']) {
    assert.equal(isKnownModel(model), false);
    assert.equal(calculateTurnCost({ model, inputTokens: 1_000_000 }, {}).totalCostUsd, 2);
  }
});
