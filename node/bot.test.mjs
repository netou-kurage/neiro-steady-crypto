import test from 'node:test';
import assert from 'node:assert/strict';
import { targetFraction } from './bot.mjs';

test('insufficient history (<60 closes) returns frac 0', () => {
  const closes = Array.from({ length: 59 }, (_, i) => 100 + i * 0.5);
  const res = targetFraction(closes, 0.06);
  assert.equal(res.frac, 0);
});

test('steady uptrend series returns frac > 0 and <= maxSymbolFrac', () => {
  const maxSymbolFrac = 0.06;
  const closes = Array.from({ length: 100 }, (_, i) => 100 * 1.001 ** i);
  const res = targetFraction(closes, maxSymbolFrac);
  assert.ok(typeof res.frac === 'number' && res.frac > 0, `expected frac > 0, got ${res.frac}`);
  assert.ok(res.frac <= maxSymbolFrac, `expected frac <= ${maxSymbolFrac}, got ${res.frac}`);
});

test('steady downtrend series returns frac 0', () => {
  const closes = Array.from({ length: 100 }, (_, i) => 100 * 0.999 ** i);
  const res = targetFraction(closes, 0.06);
  assert.equal(res.frac, 0);
});

test('flat series returns frac null (hold)', () => {
  const closes = Array.from({ length: 100 }, () => 100);
  const res = targetFraction(closes, 0.06);
  assert.equal(res.frac, null);
});
